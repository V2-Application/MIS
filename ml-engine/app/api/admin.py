"""/api/admin - users, roles, the permission catalogue and the audit log (the RBAC panel).

Line-for-line port of mis-service/src/routes/admin.js. Each admin page has its own module (admin_users / admin_roles / admin_sessions), one switch per action.
Snowflake enforces no UNIQUE and no ON DELETE CASCADE, so - as in Node - uniqueness rides inside
each INSERT/UPDATE (WHERE NOT EXISTS + affected-row count) and children are deleted explicitly,
in one transaction with their parent.
"""
import logging
import re
from datetime import date, datetime, timezone
from typing import Any

import pytz
from fastapi import APIRouter, Body, Depends, Request

from . import authstore as db
from . import devices, sessiontrack
from .auth import hash_password
from .authstore import SEQ, T, audit
from .common import js_number, parallel, parse_int
from .http import ApiError, client_ip
from .jsjson import JsJSONResponse, iso_z
from .security import require_any, require_permission

router = APIRouter()
# ONE MODULE PER ADMIN PAGE (03-Dec-2026, scripts/rbac_page_actions.py). These used to be admin:view /
# admin:manage for all three screens; each now has its own switches in Role Management.
users_view = require_permission("admin_users:view")
users_manage = require_permission("admin_users:manage")   # New user, Unlock
users_edit = require_permission("admin_users:edit")       # Edit, Reset password, Activate / Deactivate
users_delete = require_permission("admin_users:delete")
roles_view = require_permission("admin_roles:view")
roles_manage = require_permission("admin_roles:manage")   # New role, Clone, Save permissions
roles_edit = require_permission("admin_roles:edit")       # Rename / describe
roles_delete = require_permission("admin_roles:delete")
sessions_view = require_permission("admin_sessions:view")
sessions_manage = require_permission("admin_sessions:manage")
# The role list feeds User Management's role picker and the Dump Scheduler / Home share pickers too.
roles_list = require_any(["admin_roles:view", "admin_users:view", "admin:view"])

USERNAME_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{2,49}$")
USERNAME_RULE = ("Username must be 3-50 characters, start with a letter or digit, and contain only letters, "
                 "digits, dot, underscore or hyphen")


def _out(rows):
    """authStore.js re-wrapped timestamps as plain Dates, which res.json() printed as ISO-Z."""
    conv = lambda r: {k: (iso_z(v) if isinstance(v, datetime) else v) for k, v in r.items()}  # noqa: E731
    return [conv(r) for r in rows] if isinstance(rows, list) else conv(rows)


def _js_int(v):
    """Number(v) kept only when Number.isInteger: true->1, null->0, '' -> 0, '3' -> 3, junk -> dropped."""
    if isinstance(v, bool):
        return int(v)
    if v is None:
        return 0
    if isinstance(v, (int, float)):
        n = v
    elif isinstance(v, str):
        n = js_number(v)
    else:
        return None
    return int(n) if isinstance(n, (int, float)) and float(n).is_integer() else None


def _ids(v) -> list[int]:
    out = []
    for x in v if isinstance(v, list) else []:
        n = _js_int(x)
        if n is not None and n not in out:
            out.append(n)
    return out


def _id(raw: str) -> int:
    n = parse_int(raw)
    if n is None:
        raise ApiError(400, "Invalid user id")
    return n


def _body(body) -> dict:
    return body if isinstance(body, dict) else {}


def _me(user: dict):
    return {"user_id": user.get("id"), "username": user.get("username")}


# ── Grant ceiling (VAPT 03-Dec-2026) ──────────────────────────────────────────
# admin:manage used to be unlimited: any holder could give themselves SUPER_ADMIN or the PST_PROXY
# service role, take over a SUPER_ADMIN by changing its email or password, or build a role with
# permissions they never had. Now an admin can grant only what they hold, and only a SUPER_ADMIN
# can grant SUPER_ADMIN or change a SUPER_ADMIN's account.
SA_ROLE, PROXY_ROLE = "SUPER_ADMIN", "PST_PROXY"


def _is_sa(user: dict) -> bool:
    return SA_ROLE in (user.get("roles") or [])


def _in(ids: list[int]) -> str:
    return ",".join(str(int(i)) for i in ids) or "NULL"


def _perms_of_ids(pids: list[int]) -> set[str]:
    if not pids:
        return set()
    return {r["p"] for r in db.rows(f"SELECT module || ':' || action AS p FROM {T['PERMISSIONS']} "
                                     f"WHERE id IN ({_in(pids)})")}


def _check_perm_ceiling(user: dict, names: set[str]) -> None:
    if _is_sa(user):
        return
    missing = sorted(set(names) - set(user.get("permissions") or []))
    if missing:
        raise ApiError(403, {"error": "You can only grant permissions you hold yourself.", "missing": missing[:25]})


def _role_ids_of(uid: int) -> set[int]:
    return {int(r["role_id"]) for r in db.rows(f"SELECT role_id FROM {T['USER_ROLES']} WHERE user_id = @id", {"id": uid})}


def _is_sa_user(uid: int) -> bool:
    return bool(db.one(f"""SELECT 1 AS x FROM {T['USER_ROLES']} ur JOIN {T['ROLES']} r ON r.id = ur.role_id
                            WHERE ur.user_id = @id AND r.name = '{SA_ROLE}'""", {"id": uid}))


def _guard_target(user: dict, uid: int) -> None:
    if not _is_sa(user) and _is_sa_user(uid):
        raise ApiError(403, "Only a SUPER_ADMIN can change a SUPER_ADMIN account.")


def _check_role_grant(user: dict, target_id: int | None, new_ids: list[int]) -> None:
    """Refuse roles the caller may not hand out. Only ADDED roles are checked, so saving a user
    whose roles are unchanged (the PST service login included) keeps working."""
    current = _role_ids_of(target_id) if target_id is not None else set()
    added = [r for r in new_ids if r not in current]
    if not added:
        return
    if target_id is not None and target_id == user.get("id") and not _is_sa(user):
        raise ApiError(403, "You cannot add roles to your own account - ask another administrator.")
    roles = db.rows(f"""SELECT r.name, p.module || ':' || p.action AS p FROM {T['ROLES']} r
                          LEFT JOIN {T['ROLE_PERMS']} rp ON rp.role_id = r.id
                          LEFT JOIN {T['PERMISSIONS']} p ON p.id = rp.permission_id
                         WHERE r.id IN ({_in(added)})""")
    names = {r["name"] for r in roles}
    if PROXY_ROLE in names:
        raise ApiError(400, f"{PROXY_ROLE} is the PST service login's role and cannot be assigned here.")
    if SA_ROLE in names and not _is_sa(user):
        raise ApiError(403, f"Only a SUPER_ADMIN can grant {SA_ROLE}.")
    _check_perm_ceiling(user, {r["p"] for r in roles if r["p"]})


def _active_sa_count(excluding: int | None = None) -> int:
    r = db.one(f"""SELECT COUNT(DISTINCT u.id) AS cnt FROM {T['USER_ROLES']} ur
                     JOIN {T['ROLES']} r ON ur.role_id = r.id JOIN {T['USERS']} u ON ur.user_id = u.id
                    WHERE r.name = '{SA_ROLE}' AND u.is_active = TRUE AND u.id <> @x""",
               {"x": -1 if excluding is None else excluding})
    return int(r["cnt"]) if r else 0


def _end_sessions(uid: int, user: dict, request: Request, reason: str) -> None:
    try:
        sessiontrack.end_user_sessions(uid, actor=user, ip=client_ip(request), reason=reason)
    except Exception:  # noqa: BLE001 - the change is made; say so, and log the failed sign-out
        import logging
        logging.getLogger(__name__).exception("[admin] could not end the sessions of user %s", uid)


# ════════════════════════════ USERS ════════════════════════════
@router.get("/users")
def list_users(user: dict = Depends(users_view)):
    rows = db.rows(f"""
      SELECT u.id, u.username, u.email, u.full_name, u.is_active,
             u.last_login, u.last_ip, u.created_at, u.must_change_password,
             u.failed_attempts, u.locked_until,
             NULLIF(LISTAGG(r.name, ', ') WITHIN GROUP (ORDER BY r.name), '') AS roles,
             NULLIF(LISTAGG(TO_VARCHAR(r.id), ',') WITHIN GROUP (ORDER BY r.name), '') AS role_ids,
             COALESCE(MAX(pc.n), 0) AS perm_count
        FROM {T['USERS']} u
        LEFT JOIN {T['USER_ROLES']} ur ON u.id = ur.user_id
        LEFT JOIN {T['ROLES']} r       ON ur.role_id = r.id
        LEFT JOIN (
          SELECT ur2.user_id, COUNT(DISTINCT p.module || ':' || p.action) AS n
            FROM {T['USER_ROLES']} ur2
            JOIN {T['ROLE_PERMS']} rp2 ON rp2.role_id = ur2.role_id
            JOIN {T['PERMISSIONS']} p  ON p.id = rp2.permission_id
           GROUP BY ur2.user_id) pc ON pc.user_id = u.id
       GROUP BY u.id, u.username, u.email, u.full_name, u.is_active,
                u.last_login, u.last_ip, u.created_at, u.must_change_password,
                u.failed_attempts, u.locked_until
       ORDER BY u.created_at DESC""")
    now = datetime.now(timezone.utc)
    out = []
    for u in rows:
        lu = u["locked_until"]
        locked = bool(lu and (lu if lu.tzinfo else lu.replace(tzinfo=timezone.utc)) > now)
        r = _out(u)
        r["role_ids"] = [n for n in (_js_int(x) for x in u["role_ids"].split(",")) if n] if u["role_ids"] else []
        r["is_locked"] = locked
        out.append(r)
    return JsJSONResponse(out)


@router.get("/users/{uid}/permissions")
def user_permissions(uid: str, user: dict = Depends(users_view)):
    i = _id(uid)
    return JsJSONResponse(db.rows(f"""
      SELECT p.module, p.action, p.description,
             LISTAGG(r.name, ', ') WITHIN GROUP (ORDER BY r.name) AS granted_by
        FROM {T['USER_ROLES']} ur
        JOIN {T['ROLES']} r       ON r.id = ur.role_id
        JOIN {T['ROLE_PERMS']} rp ON rp.role_id = ur.role_id
        JOIN {T['PERMISSIONS']} p ON p.id = rp.permission_id
       WHERE ur.user_id = @uid
       GROUP BY p.module, p.action, p.description
       ORDER BY p.module, p.action""", {"uid": i}))


@router.post("/users/{uid}/unlock")
def unlock_user(uid: str, request: Request, user: dict = Depends(users_manage)):
    i = _id(uid)
    n = db.exec_(f"""UPDATE {T['USERS']} SET failed_attempts = 0, locked_until = NULL, updated_at = CURRENT_TIMESTAMP()
                      WHERE id = @id""", {"id": i})
    if not n:
        raise ApiError(404, "User not found")
    audit(**_me(user), action="UNLOCK_USER", resource=f"user:{i}", ip=client_ip(request), status="success")
    return JsJSONResponse({"message": "Account unlocked"})


@router.delete("/users/{uid}")
def delete_user(uid: str, request: Request, user: dict = Depends(users_delete)):
    i = _id(uid)
    if i == user.get("id"):
        raise ApiError(400, "You cannot delete your own account")
    target = db.one(f"SELECT username FROM {T['USERS']} WHERE id = @id", {"id": i})
    if not target:
        raise ApiError(404, "User not found")
    _guard_target(user, i)
    sa = db.one(f"""
      SELECT
        (SELECT COUNT(*) FROM {T['USER_ROLES']} ur JOIN {T['ROLES']} r ON r.id = ur.role_id
          WHERE ur.user_id = @id AND r.name = 'SUPER_ADMIN') AS is_sa,
        (SELECT COUNT(*) FROM {T['USER_ROLES']} ur JOIN {T['ROLES']} r ON r.id = ur.role_id
          JOIN {T['USERS']} u ON u.id = ur.user_id
          WHERE r.name = 'SUPER_ADMIN' AND u.is_active = TRUE) AS active_sa""", {"id": i})
    if int(sa["is_sa"]) > 0 and int(sa["active_sa"]) <= 1:
        raise ApiError(400, "Cannot delete the last SUPER_ADMIN")
    _end_sessions(i, user, request, "user deleted")      # before the rows go: their sids are read from them
    with db.transaction() as tx:
        for table in (T["USER_ROLES"], T["REFRESH"], T["RESET"]):
            db.exec_(f"DELETE FROM {table} WHERE user_id = @id", {"id": i}, conn=tx)
        db.exec_(f"DELETE FROM {T['USERS']} WHERE id = @id", {"id": i}, conn=tx)
    audit(**_me(user), action="DELETE_USER", resource=target["username"], ip=client_ip(request), status="success")
    return JsJSONResponse({"message": "User deleted"})


@router.post("/users")
def create_user(request: Request, body: Any = Body(None), user: dict = Depends(users_manage)):
    b = _body(body)
    username, email, full_name, password = b.get("username"), b.get("email"), b.get("full_name"), b.get("password")
    role_ids = b.get("role_ids", [])
    mcp = b.get("must_change_password", True)
    if not username or not email or not full_name or not password:
        raise ApiError(400, "username, email, full_name and password are required")
    if len(str(password)) < 8:
        raise ApiError(400, "Password must be at least 8 characters")
    uname, mail = str(username).strip().lower(), str(email).strip().lower()
    if not USERNAME_RE.match(uname):
        raise ApiError(400, USERNAME_RULE)
    _check_role_grant(user, None, _ids(role_ids))
    h = hash_password(password)
    new_id = db.next_id(SEQ["USERS"])
    with db.transaction() as tx:
        n = db.exec_(f"""INSERT INTO {T['USERS']} (id, username, email, full_name, password_hash, must_change_password)
                         SELECT @id, @username, @email, @full_name, @hash, @mcp
                          WHERE NOT EXISTS (SELECT 1 FROM {T['USERS']}
                                             WHERE LOWER(username) = @username OR LOWER(email) = @email)""",
                     {"id": new_id, "username": uname, "email": mail, "full_name": str(full_name).strip(),
                      "hash": h, "mcp": bool(mcp)}, conn=tx)
        if n:
            for rid in _ids(role_ids):
                db.exec_(f"INSERT INTO {T['USER_ROLES']} (user_id, role_id) SELECT @uid, @rid",
                         {"uid": new_id, "rid": rid}, conn=tx)
    if not n:
        raise ApiError(409, "Username or email already exists")
    audit(**_me(user), action="CREATE_USER", resource=username, ip=client_ip(request), status="success",
          details=f"role_ids={_ids(role_ids)}")
    return JsJSONResponse({"id": new_id, "message": "User created successfully"}, status_code=201)


@router.put("/users/{uid}")
def update_user(uid: str, request: Request, body: Any = Body(None), user: dict = Depends(users_edit)):
    b = _body(body)
    i = _id(uid)
    current = db.one(f"SELECT username, email, is_active FROM {T['USERS']} WHERE id = @id", {"id": i})
    if not current:
        raise ApiError(404, "User not found")
    _guard_target(user, i)
    old_roles = _role_ids_of(i)
    new_roles = _ids(b["role_ids"]) if isinstance(b.get("role_ids"), list) else None
    if new_roles is not None:
        _check_role_grant(user, i, new_roles)
        sa_row = db.one(f"SELECT id FROM {T['ROLES']} WHERE name = '{SA_ROLE}'")
        sa_id = int(sa_row["id"]) if sa_row else None
        if sa_id in old_roles and sa_id not in new_roles and _active_sa_count(excluding=i) < 1:
            raise ApiError(400, "Cannot remove SUPER_ADMIN from the last active SUPER_ADMIN")

    new_username = None
    username = b.get("username")
    if username is not None and str(username).strip() != "":
        cand = str(username).strip().lower()
        if not USERNAME_RE.match(cand):
            raise ApiError(400, USERNAME_RULE)
        if cand != current["username"].lower():
            if db.one(f"SELECT id FROM {T['USERS']} WHERE LOWER(username) = @u AND id <> @id LIMIT 1", {"u": cand, "id": i}):
                raise ApiError(409, f'Username "{cand}" is already taken')
            new_username = cand

    pw_hash = None
    password = b.get("password")
    if password is not None and str(password) != "":
        if len(str(password)) < 8:
            raise ApiError(400, "Password must be at least 8 characters")
        pw_hash = hash_password(str(password))

    is_active = b.get("is_active")
    if is_active is False or (type(is_active) in (int, float) and is_active == 0):
        sa = db.one(f"""SELECT 1 AS is_sa FROM {T['USER_ROLES']} ur JOIN {T['ROLES']} r ON ur.role_id = r.id
                         WHERE ur.user_id = @id AND r.name = 'SUPER_ADMIN'""", {"id": i})
        # Also when it is your own account: the last SUPER_ADMIN deactivating themselves locks everyone out.
        if sa and _active_sa_count(excluding=i) < 1:
            raise ApiError(400, "Cannot deactivate the last SUPER_ADMIN")

    fields, params = [], {"id": i}
    new_email = str(b["email"]).strip().lower() if b.get("email") is not None else None
    if "email" in b and b["email"] is not None:
        fields.append("email = @email"); params["email"] = new_email
    if "full_name" in b and b["full_name"] is not None:
        fields.append("full_name = @full_name"); params["full_name"] = str(b["full_name"]).strip()
    if "is_active" in b:
        fields.append("is_active = @is_active"); params["is_active"] = bool(is_active)
    if "must_change_password" in b:
        fields.append("must_change_password = @mcp"); params["mcp"] = bool(b["must_change_password"])
    if new_username:
        fields.append("username = @username"); params["username"] = new_username
    if pw_hash:
        fields.append("password_hash = @pwhash"); params["pwhash"] = pw_hash
    fields.append("updated_at = CURRENT_TIMESTAMP()")

    clash = []
    if new_username:
        clash.append("LOWER(o.username) = @username")
    if new_email:
        clash.append("LOWER(o.email) = @email")
    guard = (f" AND NOT EXISTS (SELECT 1 FROM {T['USERS']} o WHERE o.id <> @id AND ({' OR '.join(clash)}))"
             if clash else "")

    ok = True
    with db.transaction() as tx:
        if len(fields) > 1:
            ok = bool(db.exec_(f"UPDATE {T['USERS']} SET {', '.join(fields)} WHERE id = @id{guard}", params, conn=tx))
        if ok and new_roles is not None:
            db.exec_(f"DELETE FROM {T['USER_ROLES']} WHERE user_id = @id", {"id": i}, conn=tx)
            for rid in new_roles:
                db.exec_(f"INSERT INTO {T['USER_ROLES']} (user_id, role_id) SELECT @uid, @rid",
                         {"uid": i, "rid": rid}, conn=tx)
    if not ok:
        raise ApiError(409, "Username or email already exists")

    changed = []
    if new_username:
        changed.append(f"username {current['username']} -> {new_username}")
    if pw_hash:
        changed.append("password set by admin")
    deactivated = "is_active" in b and not bool(is_active) and bool(current.get("is_active"))
    if deactivated:
        changed.append("deactivated")
    if new_email and new_email != str(current.get("email") or "").lower():
        changed.append(f"email {current.get('email')} -> {new_email}")
    roles_removed = new_roles is not None and bool(old_roles - set(new_roles))
    if new_roles is not None and set(new_roles) != old_roles:
        changed.append(f"role_ids {sorted(old_roles)} -> {sorted(set(new_roles))}")
    # Signed out at once - refresh rows AND the access tokens they already hold (those used to keep
    # working for up to 8 h after a deactivation or a role being taken away).
    signed_out = bool(new_username or pw_hash or deactivated or roles_removed)
    if signed_out:
        _end_sessions(i, user, request, "; ".join(changed))
    audit(**_me(user), action="UPDATE_USER", resource=f"user:{i}", ip=client_ip(request), status="success",
          details="; ".join(changed) if changed else None)
    return JsJSONResponse({
        "message": (f"User updated ({'; '.join(changed)}). Existing sessions were signed out." if signed_out
                    else f"User updated ({'; '.join(changed)})." if changed else "User updated"),
        "username": new_username or current["username"],
    })


@router.post("/users/{uid}/reset-password")
def admin_reset_password(uid: str, request: Request, body: Any = Body(None), user: dict = Depends(users_edit)):
    i = parse_int(uid)
    pw = _body(body).get("new_password")
    if not pw or len(str(pw)) < 8:
        raise ApiError(400, "Password must be at least 8 characters")
    if i is None or not db.one(f"SELECT id FROM {T['USERS']} WHERE id = @id", {"id": i}):
        raise ApiError(404, "User not found")
    _guard_target(user, i)
    db.exec_(f"""UPDATE {T['USERS']} SET password_hash = @hash, must_change_password = TRUE, updated_at = CURRENT_TIMESTAMP()
                  WHERE id = @id""", {"id": i, "hash": hash_password(pw)})
    _end_sessions(i, user, request, "password reset by an administrator")
    audit(**_me(user), action="RESET_PASSWORD", resource=f"user:{'NaN' if i is None else i}", ip=client_ip(request),
          status="success")
    return JsJSONResponse({"message": "Password reset. User must change on next login."})


# ════════════════════════════ ROLES ════════════════════════════
def _insert_role(tx, rid: int, name, description) -> bool:
    return db.exec_(f"""INSERT INTO {T['ROLES']} (id, name, description)
                        SELECT @id, @name, @desc
                         WHERE NOT EXISTS (SELECT 1 FROM {T['ROLES']} WHERE name = @name)""",
                    {"id": rid, "name": str(name).strip().upper(),
                     "desc": str(description)[:255] if description else None}, conn=tx) > 0


def _grant(tx, role_id: int, ids: list[int]) -> None:
    ids = [i for i in ids if isinstance(i, int)]
    if not ids:
        return
    db.exec_(f"""INSERT INTO {T['ROLE_PERMS']} (role_id, permission_id)
                 SELECT @rid, v.pid FROM (VALUES {','.join(f'({i})' for i in ids)}) v(pid)
                 JOIN {T['PERMISSIONS']} p ON p.id = v.pid""", {"rid": role_id}, conn=tx)


def _role_id(raw: str):
    return parse_int(raw)


@router.get("/roles")
def list_roles(user: dict = Depends(roles_list)):
    rows = db.rows(f"""
      SELECT r.id, r.name, r.description, r.is_system, r.created_at,
             COALESCE(MAX(uc.n), 0) AS user_count,
             NULLIF(LISTAGG(p.module || ':' || p.action, ',') WITHIN GROUP (ORDER BY p.module, p.action), '') AS permissions
        FROM {T['ROLES']} r
        LEFT JOIN {T['ROLE_PERMS']} rp  ON r.id = rp.role_id
        LEFT JOIN {T['PERMISSIONS']} p  ON rp.permission_id = p.id
        LEFT JOIN (SELECT role_id, COUNT(*) AS n FROM {T['USER_ROLES']} GROUP BY role_id) uc ON uc.role_id = r.id
       GROUP BY r.id, r.name, r.description, r.is_system, r.created_at
       ORDER BY r.is_system DESC, r.name""")
    out = []
    for r in rows:
        o = _out(r)
        o["permissions"] = r["permissions"].split(",") if r["permissions"] else []
        out.append(o)
    return JsJSONResponse(out)


@router.post("/roles")
def create_role(request: Request, body: Any = Body(None), user: dict = Depends(roles_manage)):
    b = _body(body)
    name, description = b.get("name"), b.get("description")
    if not name:
        raise ApiError(400, "Role name is required")
    pids = _ids(b.get("permission_ids", []))
    _check_perm_ceiling(user, _perms_of_ids(pids))
    new_id = db.next_id(SEQ["ROLES"])
    with db.transaction() as tx:
        created = _insert_role(tx, new_id, name, description or None)
        if created:
            _grant(tx, new_id, pids)
    if not created:
        raise ApiError(409, "Role name already exists")
    audit(**_me(user), action="CREATE_ROLE", resource=name, ip=client_ip(request), status="success")
    return JsJSONResponse({"id": new_id, "message": "Role created"}, status_code=201)


@router.put("/roles/{rid}")
def update_role(rid: str, request: Request, body: Any = Body(None), user: dict = Depends(roles_edit)):
    i = _role_id(rid)
    b = _body(body)
    name, description = b.get("name"), b.get("description")
    role = db.one(f"SELECT name, is_system FROM {T['ROLES']} WHERE id = @id", {"id": i}) if i is not None else None
    if not role:
        raise ApiError(404, "Role not found")
    if role["is_system"] and name and str(name).strip().upper() != role["name"]:
        raise ApiError(400, "System roles cannot be renamed")
    fields, params = [], {"id": i}
    if name is not None:
        fields.append("name = @name"); params["name"] = str(name).strip().upper()
    if "description" in b:
        fields.append("description = @desc"); params["desc"] = description or None
    if not fields:
        raise ApiError(400, "Nothing to update")
    guard = (f" AND NOT EXISTS (SELECT 1 FROM {T['ROLES']} o WHERE o.id <> @id AND o.name = @name)"
             if "name" in params else "")
    if not db.exec_(f"UPDATE {T['ROLES']} SET {', '.join(fields)} WHERE id = @id{guard}", params):
        raise ApiError(409, "Role name already exists")
    audit(**_me(user), action="UPDATE_ROLE", resource=f"role:{i}", ip=client_ip(request), status="success")
    return JsJSONResponse({"message": "Role updated"})


@router.post("/roles/{rid}/clone")
def clone_role(rid: str, request: Request, body: Any = Body(None), user: dict = Depends(roles_manage)):
    i = _role_id(rid)
    b = _body(body)
    name, description = b.get("name"), b.get("description")
    if not name:
        raise ApiError(400, "New role name is required")
    src = db.one(f"SELECT name FROM {T['ROLES']} WHERE id = @id", {"id": i}) if i is not None else None
    if not src:
        raise ApiError(404, "Source role not found")
    _check_perm_ceiling(user, {r["p"] for r in db.rows(
        f"""SELECT p.module || ':' || p.action AS p FROM {T['ROLE_PERMS']} rp
              JOIN {T['PERMISSIONS']} p ON p.id = rp.permission_id WHERE rp.role_id = @id""", {"id": i})})
    new_id = db.next_id(SEQ["ROLES"])
    with db.transaction() as tx:
        created = _insert_role(tx, new_id, name, description or f"Cloned from {src['name']}")
        if created:
            db.exec_(f"""INSERT INTO {T['ROLE_PERMS']} (role_id, permission_id)
                         SELECT @dst, permission_id FROM {T['ROLE_PERMS']} WHERE role_id = @src""",
                     {"src": i, "dst": new_id}, conn=tx)
    if not created:
        raise ApiError(409, "Role name already exists")
    audit(**_me(user), action="CLONE_ROLE", resource=f"{src['name']} -> {name}", ip=client_ip(request), status="success")
    return JsJSONResponse({"id": new_id, "message": "Role cloned"}, status_code=201)


@router.put("/roles/{rid}/permissions")
def set_role_permissions(rid: str, request: Request, body: Any = Body(None), user: dict = Depends(roles_manage)):
    i = _role_id(rid)
    b = _body(body)
    pids = b.get("permission_ids", [])
    if not isinstance(pids, list):
        raise ApiError(400, "permission_ids must be an array")
    role = db.one(f"SELECT name, is_system FROM {T['ROLES']} WHERE id = @id", {"id": i}) if i is not None else None
    if not role:
        raise ApiError(404, "Role not found")
    ids = _ids(pids)
    if role["name"] in (SA_ROLE, PROXY_ROLE) and not _is_sa(user):
        raise ApiError(403, f"Only a SUPER_ADMIN can change the permissions of {role['name']}.")
    before = {r["p"] for r in db.rows(
        f"""SELECT p.module || ':' || p.action AS p FROM {T['ROLE_PERMS']} rp
              JOIN {T['PERMISSIONS']} p ON p.id = rp.permission_id WHERE rp.role_id = @id""", {"id": i})}
    after = _perms_of_ids(ids)
    _check_perm_ceiling(user, after - before)          # only what is ADDED must be the caller's own
    if role["name"] == "SUPER_ADMIN":
        need = db.rows(f"""SELECT id, module, action FROM {T['PERMISSIONS']}
                            WHERE (module = 'admin' OR module = 'admin_roles') AND action IN ('view','manage')""")
        missing = [f"{p['module']}:{p['action']}" for p in need if int(p["id"]) not in ids]
        if missing:
            raise ApiError(400, f"SUPER_ADMIN must keep {' and '.join(missing)} — it is the only way back into this screen.")
    with db.transaction() as tx:
        db.exec_(f"DELETE FROM {T['ROLE_PERMS']} WHERE role_id = @id", {"id": i}, conn=tx)
        _grant(tx, i, ids)
    audit(**_me(user), action="UPDATE_ROLE_PERMS", resource=f"role:{i} ({role['name']})", ip=client_ip(request),
          status="success", details=(f"{len(ids)} permission(s); added {sorted(after - before)}; "
                                     f"removed {sorted(before - after)}")[:4000])
    return JsJSONResponse({"message": "Role permissions updated", "count": len(ids)})


@router.delete("/roles/{rid}")
def delete_role(rid: str, request: Request, user: dict = Depends(roles_delete)):
    i = _role_id(rid)
    role = db.one(f"SELECT is_system, name FROM {T['ROLES']} WHERE id = @id", {"id": i}) if i is not None else None
    if not role:
        raise ApiError(404, "Role not found")
    if role["is_system"]:
        raise ApiError(400, "System roles cannot be deleted")
    with db.transaction() as tx:
        db.exec_(f"DELETE FROM {T['ROLE_PERMS']} WHERE role_id = @id", {"id": i}, conn=tx)
        db.exec_(f"DELETE FROM {T['USER_ROLES']} WHERE role_id = @id", {"id": i}, conn=tx)
        db.exec_(f"DELETE FROM {T['ROLES']} WHERE id = @id", {"id": i}, conn=tx)
    audit(**_me(user), action="DELETE_ROLE", resource=role["name"], ip=client_ip(request), status="success")
    return JsJSONResponse({"message": "Role deleted"})


# ════════════════════════════ PERMISSIONS / AUDIT LOG ════════════════════════════
@router.get("/permissions")
def list_permissions(user: dict = Depends(roles_view)):
    return JsJSONResponse(db.rows(f"SELECT id, module, action, description FROM {T['PERMISSIONS']} ORDER BY module, action"))


_IST = pytz.timezone("Asia/Kolkata")


def _js_date(s: str):
    """new Date(s) for the ISO shapes a page sends: date-only is UTC, a bare date-time is local
    (the Node process ran in Asia/Kolkata), an explicit Z/offset is kept. None when unparseable."""
    s = str(s).strip()
    try:
        if re.fullmatch(r"\d{4}-\d{2}-\d{2}", s):
            d = date.fromisoformat(s)
            return datetime(d.year, d.month, d.day, tzinfo=timezone.utc)
        dt = datetime.fromisoformat(s)
    except ValueError:
        return None
    return _IST.localize(dt) if dt.tzinfo is None else dt


@router.get("/audit-log")
def audit_log(request: Request, user: dict = Depends(users_view)):
    qp = request.query_params
    page = max(parse_int(qp.get("page")) or 1, 1)
    limit = min(max(parse_int(qp.get("limit")) or 50, 1), 200)
    offset = (page - 1) * limit
    since = None
    if qp.get("since"):
        since = _js_date(qp["since"])
        if since is None:
            raise ApiError(400, 'Invalid "since" date')
    filters = [(q, clause, name) for q, clause, name in (
        ("username", "username = @uname", "uname"),
        ("action", "action = @action", "action"),
        ("status", "status = @status", "status"),
        ("since", "created_at >= TO_TIMESTAMP_LTZ(@since)", "since"),
    ) if qp.get(q)]
    clause = f"WHERE {' AND '.join(f[1] for f in filters)}" if filters else ""
    params = {name: (iso_z(since) if q == "since" else str(qp[q])) for q, _, name in filters}
    data, cnt = parallel(
        lambda: db.rows(f"""SELECT id, user_id, username, action, resource, ip_address, status, details, created_at
                              FROM {T['AUDIT']} {clause}
                             ORDER BY created_at DESC, id DESC
                             LIMIT {limit} OFFSET {offset}""", params),
        lambda: db.one(f"SELECT COUNT(*) AS total FROM {T['AUDIT']} {clause}", params))
    return JsJSONResponse({"data": _out(data), "total": int(cnt["total"]), "page": page, "limit": limit})


@router.get("/audit-log/actions")
def audit_actions(user: dict = Depends(users_view)):
    return JsJSONResponse(db.rows(f"SELECT action, COUNT(*) AS n FROM {T['AUDIT']} GROUP BY action ORDER BY action"))


# ── Sessions: who is signed in, where (Admin > Sessions, 03-Dec-2026) ────────────────────────────
# A session = one live row of AUTH_REFRESH_TOKENS (not revoked, not expired). Last active, and app vs
# browser for sessions seen since the service started, come from memory (sessiontrack.py).
def _session_rows(me_sid):
    dev_col = ", t.device_hash" if devices.ensure() else ""
    rows = db.rows(f"""SELECT t.id, t.user_id, t.token_hash, t.ip_address, t.user_agent, t.created_at, t.expires_at{dev_col},
                              u.username, u.full_name, u.email, rl.roles
                         FROM {T['REFRESH']} t
                         LEFT JOIN {T['USERS']} u ON u.id = t.user_id
                         LEFT JOIN (SELECT ur.user_id, LISTAGG(r.name, ', ') WITHIN GROUP (ORDER BY r.name) AS roles
                                      FROM {T['USER_ROLES']} ur JOIN {T['ROLES']} r ON r.id = ur.role_id
                                     GROUP BY ur.user_id) rl ON rl.user_id = t.user_id
                        WHERE t.revoked_at IS NULL AND t.expires_at > CURRENT_TIMESTAMP()""")
    out = []
    my_dev = next((r.get("device_hash") for r in rows
                   if me_sid and sessiontrack.sid_of_hash(r.get("token_hash")) == me_sid), None)
    for r in rows:
        sid = sessiontrack.sid_of_hash(r.pop("token_hash"))
        dev = r.get("device_hash")
        ua = r.get("user_agent") or ""
        hit = sessiontrack.seen(sid) if sid else None
        mode = hit[2] if hit else ("app" if ua.startswith(sessiontrack.APP_UA_MARK) else "browser")
        signed_in = r["created_at"]
        last = datetime.fromtimestamp(hit[0], tz=timezone.utc) if hit else None
        out.append({
            "id": _js_int(r["id"]), "user_id": _js_int(r["user_id"]), "username": r.get("username"),
            "full_name": r.get("full_name"), "email": r.get("email"), "roles": r.get("roles"),
            "mode": mode, "user_agent": ua[len(sessiontrack.APP_UA_MARK):] if ua.startswith(sessiontrack.APP_UA_MARK) else ua,
            "ip": (hit[1] if hit and hit[1] else r.get("ip_address")),
            "signed_in": iso_z(signed_in) if isinstance(signed_in, datetime) else signed_in,
            "last_active": iso_z(last) if last else None,
            "expires_at": iso_z(r["expires_at"]) if isinstance(r["expires_at"], datetime) else r["expires_at"],
            "current": bool(me_sid) and sid == me_sid,
            # Device = this browser / app on one PC (devices.py). Short id so the page can show which
            # sessions share a system; None = signed in before device tracking (gets one at its next refresh).
            "device": dev[:8] if dev else None,
            "my_device": bool(dev) and dev == my_dev,
        })
    out.sort(key=lambda s: s["last_active"] or s["signed_in"] or "", reverse=True)
    return out


@router.get("/sessions")
def sessions(user: dict = Depends(sessions_view)):
    rows = _session_rows(user.get("sid"))
    app_rows = [s for s in rows if s["mode"] == "app"]
    br_rows = [s for s in rows if s["mode"] != "app"]
    return JsJSONResponse({
        "sessions": rows,
        "stats": {"users": len({s["user_id"] for s in rows}), "sessions": len(rows),
                  "app": len(app_rows), "app_users": len({s["user_id"] for s in app_rows}),
                  "browser": len(br_rows), "browser_users": len({s["user_id"] for s in br_rows})},
        "tracking_since": iso_z(sessiontrack.STARTED),
    })


@router.post("/sessions/{rid}/revoke")
def revoke_session(rid: str, request: Request, user: dict = Depends(sessions_manage)):
    sid_row = _js_int(rid)
    if sid_row is None:
        raise ApiError(400, "Invalid session id")
    rec = db.one(f"""SELECT t.token_hash, t.user_id, u.username FROM {T['REFRESH']} t
                       LEFT JOIN {T['USERS']} u ON u.id = t.user_id
                      WHERE t.id = @id AND t.revoked_at IS NULL""", {"id": sid_row})
    if not rec:
        raise ApiError(404, "That session has already ended")
    sid = sessiontrack.sid_of_hash(rec["token_hash"])
    if sid and sid == user.get("sid"):
        raise ApiError(400, "This is your own session - use Sign out instead")
    db.exec_(f"UPDATE {T['REFRESH']} SET revoked_at = CURRENT_TIMESTAMP() WHERE id = @id AND revoked_at IS NULL",
             {"id": sid_row})
    sessiontrack.revoke(sid)
    audit(user_id=user.get("id"), username=user.get("username"), action=sessiontrack.REVOKE_ACTION,
          resource=sid, ip=client_ip(request), status="success",
          details=f"Signed out {rec.get('username') or rec['user_id']} (session {sid_row})")
    return JsJSONResponse({"message": "Signed out"})


_REVOKE_ALL_MAX = 2000


@router.post("/sessions/revoke-all")
def revoke_all_sessions(request: Request, body: Any = Body(None), user: dict = Depends(sessions_manage)):
    """Sign out many sessions at once (09-Dec-2026): {"ids": [...]} = the rows the admin sees (the page's
    All / App / Browser and search filter), or no ids = every live session. The caller's own session is
    always kept. Each one is written to the audit log as SESSION_REVOKE, like a single sign-out, so the
    refusal of its access token also survives a restart."""
    ids = (body or {}).get("ids") if isinstance(body, dict) else None
    if ids is not None:
        if not isinstance(ids, list):
            raise ApiError(400, '"ids" must be a list')
        ids = sorted({i for i in (_js_int(x) for x in ids) if i is not None})
        if not ids:
            return JsJSONResponse({"message": "Nothing to sign out", "ended": 0})
        if len(ids) > _REVOKE_ALL_MAX:
            raise ApiError(400, f"At most {_REVOKE_ALL_MAX} sessions at once")
    where, params = "", {}
    if ids is not None:
        where = " AND t.id IN (" + ", ".join(f"@i{n}" for n in range(len(ids))) + ")"
        params = {f"i{n}": v for n, v in enumerate(ids)}
    live = db.rows(f"""SELECT t.id, t.token_hash, t.user_id, u.username FROM {T['REFRESH']} t
                         LEFT JOIN {T['USERS']} u ON u.id = t.user_id
                        WHERE t.revoked_at IS NULL{where}""", params)
    me_sid = user.get("sid")
    todo = []
    for r in live:
        sid = sessiontrack.sid_of_hash(r.get("token_hash"))
        if me_sid and sid == me_sid:
            continue
        todo.append((_js_int(r["id"]), sid, r.get("username") or r.get("user_id")))
    if not todo:
        return JsJSONResponse({"message": "Nothing to sign out", "ended": 0})

    ip = client_ip(request)
    for k in range(0, len(todo), 500):              # one UPDATE and one audit INSERT per 500 sessions
        part = todo[k:k + 500]
        db.exec_(f"UPDATE {T['REFRESH']} SET revoked_at = CURRENT_TIMESTAMP() "
                 f"WHERE revoked_at IS NULL AND id IN ({', '.join(f'@i{n}' for n in range(len(part)))})",
                 {f"i{n}": p[0] for n, p in enumerate(part)})
        for _, sid, _ in part:
            if sid:
                sessiontrack.revoke(sid)
        logged = [p for p in part if p[1]]
        if logged:
            sel = " UNION ALL ".join(
                f"SELECT @uid, @uname, @action, @r{n}, @ip, 'success', @d{n}" for n in range(len(logged)))
            ap = {"uid": user.get("id"), "uname": str(user.get("username") or "")[:50] or None,
                  "action": sessiontrack.REVOKE_ACTION, "ip": str(ip)[:45] if ip else None}
            for n, (rid, sid, who) in enumerate(logged):
                ap[f"r{n}"] = sid
                ap[f"d{n}"] = f"Signed out {who} (session {rid}) - sign out all"
            try:
                db.exec_(f"INSERT INTO {T['AUDIT']} (user_id, username, action, resource, ip_address, status, details) "
                         f"{sel}", ap)
            except Exception as e:  # noqa: BLE001 - the sessions are already ended; the log must not undo that
                logging.getLogger(__name__).error("[sessions] audit of sign-out-all failed: %s", e)
    users = len({p[2] for p in todo})
    return JsJSONResponse({"message": f"Signed out {len(todo)} session{'s' if len(todo) != 1 else ''}",
                           "ended": len(todo), "users": users})


# ── Blocked users / Unblock on Admin > Sessions (11-Dec-2026) ─────────────────────────────────
# A blocked user = an inactive account (User Management > Deactivate). The Sessions page lists them
# with Unblock. Blocking from this page is per SYSTEM, not per user (block_device below, devices.py) -
# the owner's call the same day. Unblock needs Sessions "manage" AND User Management "edit".
BLOCK_ACTION, UNBLOCK_ACTION = "BLOCK_USER", "UNBLOCK_USER"
_BLOCK_PERM = "admin_users:edit"


def _can_block(user: dict) -> bool:
    return _BLOCK_PERM in (user.get("permissions") or [])


def _require_block(user: dict) -> None:
    if not _can_block(user):
        raise ApiError(403, {"error": "Blocking needs User Management > Edit as well", "required": _BLOCK_PERM})


def _blocked_users() -> list[dict]:
    """Inactive accounts, with who blocked them, when and why (the latest Block, or a Deactivate in
    User Management, from the audit log)."""
    rows = db.rows(f"""
      SELECT u.id, u.username, u.full_name, u.email, rl.roles,
             a.username AS blocked_by, a.created_at AS blocked_at, a.action AS how, a.details
        FROM {T['USERS']} u
        LEFT JOIN (SELECT ur.user_id, LISTAGG(r.name, ', ') WITHIN GROUP (ORDER BY r.name) AS roles
                     FROM {T['USER_ROLES']} ur JOIN {T['ROLES']} r ON r.id = ur.role_id
                    GROUP BY ur.user_id) rl ON rl.user_id = u.id
        LEFT JOIN (SELECT resource, username, created_at, action, details
                     FROM {T['AUDIT']}
                    WHERE status = 'success' AND resource LIKE 'user:%'
                      AND (action = '{BLOCK_ACTION}' OR (action = 'UPDATE_USER' AND details ILIKE '%deactivated%'))
                  QUALIFY ROW_NUMBER() OVER (PARTITION BY resource ORDER BY created_at DESC, id DESC) = 1
                  ) a ON a.resource = 'user:' || TO_VARCHAR(u.id)
       WHERE u.is_active = FALSE
       ORDER BY a.created_at DESC NULLS LAST, u.username""")
    out = []
    for r in rows:
        at = r.get("blocked_at")
        details = r.get("details") or ""
        reason = details[len("Blocked: "):] if r.get("how") == BLOCK_ACTION and details.startswith("Blocked: ") else (
            "Deactivated in User Management" if r.get("how") == "UPDATE_USER" else None)
        out.append({"user_id": _js_int(r["id"]), "username": r.get("username"), "full_name": r.get("full_name"),
                    "email": r.get("email"), "roles": r.get("roles"), "blocked_by": r.get("blocked_by"),
                    "blocked_at": iso_z(at) if isinstance(at, datetime) else at, "reason": reason or None})
    return out


def _blocked_devices() -> list[dict]:
    if not devices.ensure():
        return []
    rows = db.rows(f"""SELECT device_hash, user_agent, ip_address, from_username, reason, blocked_by, blocked_at
                         FROM {devices.BLOCKED} WHERE unblocked_at IS NULL ORDER BY blocked_at DESC""")
    return [{"device_hash": r["device_hash"], "device": r["device_hash"][:8], "user_agent": r.get("user_agent"),
             "ip": r.get("ip_address"), "last_user": r.get("from_username"), "reason": r.get("reason"),
             "blocked_by": r.get("blocked_by"),
             "blocked_at": iso_z(r["blocked_at"]) if isinstance(r.get("blocked_at"), datetime) else r.get("blocked_at")}
            for r in rows]


@router.get("/sessions/blocked")
def blocked_users(user: dict = Depends(sessions_view)):
    return JsJSONResponse({"blocked": _blocked_users(), "devices": _blocked_devices(),
                           "can_block": _can_block(user), "device_tracking": devices.ensure()})


@router.post("/sessions/{rid}/block-device")
def block_device(rid: str, request: Request, body: Any = Body(None), user: dict = Depends(sessions_manage)):
    """Block the system a session is on: no sign-in from it under any account until unblocked, and every
    live session on it ends now (refresh rows revoked, access tokens refused, each in the audit log)."""
    if not devices.ensure():
        raise ApiError(503, "Device blocking is not available yet (the device table could not be created)")
    row_id = _js_int(rid)
    if row_id is None:
        raise ApiError(400, "Invalid session id")
    reason = str(_body(body).get("reason") or "").strip()[:200] or None
    rec = db.one(f"""SELECT t.device_hash, t.user_agent, t.ip_address, t.user_id, u.username
                       FROM {T['REFRESH']} t LEFT JOIN {T['USERS']} u ON u.id = t.user_id
                      WHERE t.id = @id""", {"id": row_id})
    if not rec:
        raise ApiError(404, "Session not found")
    dev = rec.get("device_hash")
    if not dev:
        raise ApiError(409, "This session started before systems were tracked. It gets its system id the next "
                            "time that user opens or reloads MIS - try again after that, or Sign out for now.")
    live = db.rows(f"""SELECT t.id, t.token_hash, t.user_id, u.username FROM {T['REFRESH']} t
                         LEFT JOIN {T['USERS']} u ON u.id = t.user_id
                        WHERE t.device_hash = @d AND t.revoked_at IS NULL""", {"d": dev})
    me_sid = user.get("sid")
    if me_sid and any(sessiontrack.sid_of_hash(r.get("token_hash")) == me_sid for r in live):
        raise ApiError(400, "That is the system you are using - you cannot block your own system")
    if not _is_sa(user) and any(r.get("user_id") is not None and _is_sa_user(int(r["user_id"])) for r in live):
        raise ApiError(403, "A SUPER_ADMIN is signed in on that system - only a SUPER_ADMIN can block it.")
    if db.one(f"SELECT 1 AS x FROM {devices.BLOCKED} WHERE device_hash = @d AND unblocked_at IS NULL", {"d": dev}):
        raise ApiError(409, "That system is already blocked")
    db.exec_(f"""INSERT INTO {devices.BLOCKED} (device_hash, user_agent, ip_address, from_user_id, from_username,
                                               reason, blocked_by)
                 SELECT @d, @ua, @ip, @uid, @uname, @reason, @by""",
             {"d": dev, "ua": (rec.get("user_agent") or "")[:500] or None, "ip": rec.get("ip_address"),
              "uid": rec.get("user_id"), "uname": rec.get("username"), "reason": reason,
              "by": str(user.get("username") or "")[:50] or None})
    ip = client_ip(request)
    for r in live:
        db.exec_(f"UPDATE {T['REFRESH']} SET revoked_at = CURRENT_TIMESTAMP() WHERE id = @id AND revoked_at IS NULL",
                 {"id": r["id"]})
        sid = sessiontrack.sid_of_hash(r.get("token_hash"))
        if sid:
            sessiontrack.revoke(sid)
            audit(**_me(user), action=sessiontrack.REVOKE_ACTION, resource=sid, ip=ip, status="success",
                  details=f"Signed out {r.get('username') or r.get('user_id')} (session {r['id']}) - system blocked")
    audit(**_me(user), action=devices.BLOCK_ACTION, resource=f"device:{dev[:8]}", ip=ip, status="success",
          details=(f"Blocked the system {rec.get('username') or ''} was using"
                   + (f": {reason}" if reason else ""))[:500])
    n = len(live)
    return JsJSONResponse({"message": f"System blocked. {n} session{'s' if n != 1 else ''} on it ended; "
                                      f"nobody can sign in from it until it is unblocked.", "ended": n})


@router.post("/sessions/devices/{dev}/unblock")
def unblock_device(dev: str, request: Request, user: dict = Depends(sessions_manage)):
    if not re.fullmatch(r"[0-9a-f]{64}", dev or ""):
        raise ApiError(400, "Invalid system id")
    if not devices.ensure():
        raise ApiError(503, "Device blocking is not available")
    n = db.exec_(f"""UPDATE {devices.BLOCKED} SET unblocked_at = CURRENT_TIMESTAMP(), unblocked_by = @by
                      WHERE device_hash = @d AND unblocked_at IS NULL""",
                 {"d": dev, "by": str(user.get("username") or "")[:50] or None})
    if not n:
        raise ApiError(404, "That system is not blocked")
    audit(**_me(user), action=devices.UNBLOCK_ACTION, resource=f"device:{dev[:8]}", ip=client_ip(request),
          status="success", details="Unblocked system")
    return JsJSONResponse({"message": "System unblocked - sign-in from it works again"})


@router.post("/sessions/users/{uid}/unblock")
def unblock_user(uid: str, request: Request, user: dict = Depends(sessions_manage)):
    _require_block(user)
    i = _id(uid)
    target = db.one(f"SELECT username, is_active FROM {T['USERS']} WHERE id = @id", {"id": i})
    if not target:
        raise ApiError(404, "User not found")
    _guard_target(user, i)
    if target["is_active"]:
        return JsJSONResponse({"message": f"{target['username']} is not blocked"})
    # Also clears a 5-bad-passwords lock, so "Unblock" means they can sign in right now.
    db.exec_(f"""UPDATE {T['USERS']} SET is_active = TRUE, failed_attempts = 0, locked_until = NULL,
                        updated_at = CURRENT_TIMESTAMP() WHERE id = @id""", {"id": i})
    audit(**_me(user), action=UNBLOCK_ACTION, resource=f"user:{i}", ip=client_ip(request), status="success",
          details=f"Unblocked ({target['username']})")
    return JsJSONResponse({"message": f"{target['username']} is unblocked and can sign in again"})
