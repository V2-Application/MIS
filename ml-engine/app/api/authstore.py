"""APP_AUTH lookups shared by the /api routes - the Python twin of mis-service/src/db/authStore.js
plus the helpers routes/auth.js exported (getUserPermissions, getUserRoles, audit).

Same tables, same SQL: user ids, role ids and permission names are identical whichever service
reads them, so a token issued by either side is valid on the other.
"""
import logging
from contextlib import contextmanager

from .. import sfdb
from .env import AUTH_SCHEMA

log = logging.getLogger(__name__)

T = {
    "USERS": f"{AUTH_SCHEMA}.AUTH_USERS",
    "ROLES": f"{AUTH_SCHEMA}.AUTH_ROLES",
    "PERMISSIONS": f"{AUTH_SCHEMA}.AUTH_PERMISSIONS",
    "ROLE_PERMS": f"{AUTH_SCHEMA}.AUTH_ROLE_PERMISSIONS",
    "USER_ROLES": f"{AUTH_SCHEMA}.AUTH_USER_ROLES",
    "REFRESH": f"{AUTH_SCHEMA}.AUTH_REFRESH_TOKENS",
    "RESET": f"{AUTH_SCHEMA}.AUTH_PASSWORD_RESET_TOKENS",
    "AUDIT": f"{AUTH_SCHEMA}.AUTH_AUDIT_LOG",
}

# Small lookups: the XS read warehouse, never the L compute one.
_WH = sfdb.READ_WH


def user_permissions(user_id: int) -> list[str]:
    rows = sfdb.query(
        f"""SELECT DISTINCT p.module || ':' || p.action AS perm
              FROM {T['USER_ROLES']} ur
              JOIN {T['ROLE_PERMS']} rp ON ur.role_id = rp.role_id
              JOIN {T['PERMISSIONS']} p ON rp.permission_id = p.id
             WHERE ur.user_id = @uid""", {"uid": user_id}, warehouse=_WH)
    return [r["perm"] for r in rows]


def user_roles(user_id: int) -> list[str]:
    rows = sfdb.query(
        f"""SELECT r.name FROM {T['USER_ROLES']} ur
              JOIN {T['ROLES']} r ON r.id = ur.role_id
             WHERE ur.user_id = @uid ORDER BY r.name""", {"uid": user_id}, warehouse=_WH)
    return [r["name"] for r in rows]


def active_user_by_email(email: str):
    """{id, username, full_name, permissions, roles} for exactly one active account, else None."""
    rows = sfdb.query(
        f"SELECT id, username, full_name FROM {T['USERS']} WHERE LOWER(email) = @e AND is_active = TRUE",
        {"e": email}, warehouse=_WH)
    if len(rows) != 1:
        return None
    u = rows[0]
    uid = int(u["id"])
    return {"id": uid, "username": u["username"], "full_name": u["full_name"],
            "permissions": user_permissions(uid), "roles": user_roles(uid)}


def audit(*, user_id=None, username=None, action, resource=None, ip=None, status, details=None) -> None:
    """Never raises: a failed audit insert must not fail the request it describes."""
    try:
        sfdb.execute(
            f"""INSERT INTO {T['AUDIT']} (user_id, username, action, resource, ip_address, status, details)
                SELECT @uid, @uname, @action, @resource, @ip, @status, @details""",
            {"uid": user_id, "uname": str(username)[:50] if username else None,
             "action": str(action)[:100], "resource": str(resource)[:255] if resource else None,
             "ip": str(ip)[:45] if ip else None, "status": str(status)[:20], "details": details},
            warehouse=_WH)
    except Exception as e:  # noqa: BLE001
        log.error("[audit] %s", e)


# ── authStore.js's query / one / exec / nextId / transaction ─────────────────
# Rows come back as plain dicts with lower-case keys (Snowflake answers UPPERCASE), exactly as
# authStore.js's lowerRow handed them to the Node routes.
SEQ = {
    "USERS": f"{AUTH_SCHEMA}.SEQ_AUTH_USERS",
    "ROLES": f"{AUTH_SCHEMA}.SEQ_AUTH_ROLES",
    "PERMISSIONS": f"{AUTH_SCHEMA}.SEQ_AUTH_PERMISSIONS",
    "REFRESH": f"{AUTH_SCHEMA}.SEQ_AUTH_REFRESH_TOKENS",
    "RESET": f"{AUTH_SCHEMA}.SEQ_AUTH_PASSWORD_RESET_TOKENS",
    "AUDIT": f"{AUTH_SCHEMA}.SEQ_AUTH_AUDIT_LOG",
}


def rows(sql: str, params: dict | None = None, conn=None) -> list[dict]:
    return [{str(k).lower(): v for k, v in r.items()}
            for r in sfdb.query(sql, params or {}, warehouse=_WH, conn=conn)]


def one(sql: str, params: dict | None = None, conn=None):
    r = rows(sql, params, conn)
    return r[0] if r else None


def exec_(sql: str, params: dict | None = None, conn=None) -> int:
    return sfdb.execute(sql, params or {}, warehouse=_WH, conn=conn)


def next_id(seq: str) -> int:
    return int(sfdb.scalar(f"SELECT {seq}.NEXTVAL AS ID", warehouse=_WH))


@contextmanager
def transaction():
    """One Snowflake transaction on a private connection; rolled back if the block raises."""
    conn = sfdb.connect(warehouse=_WH)
    try:
        sfdb.execute("BEGIN", conn=conn)
        try:
            yield conn
        except BaseException:
            try:
                sfdb.execute("ROLLBACK", conn=conn)
            except Exception:  # noqa: BLE001
                pass
            raise
        sfdb.execute("COMMIT", conn=conn)
    finally:
        try:
            conn.close()
        except Exception:  # noqa: BLE001
            pass
