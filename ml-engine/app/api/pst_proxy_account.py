"""The PST service login (F3), made sure of on startup - port of mis-service/src/db/pstProxyAccount.js.

PST (Option Grid Insight) reaches the plan APIs as "pst-proxy" and names the planner in
X-Acting-User (security.py). This makes sure that login exists: role PST_PROXY (is_system) with
its seven permissions (db-scripts/420), and user pst-proxy holding it.

INSERT ONLY: an existing role, grant or user is never changed, so a password an admin rotated or
an account they deactivated stays that way across restarts. The hash is only the first password
(bcrypt 12 of a 40-character random one; the plain text is in PST's Supabase Vault).
"""
import logging

from . import authstore as db
from .authstore import SEQ, T

log = logging.getLogger(__name__)

PROXY_USERNAME = "pst-proxy"
PROXY_EMAIL = "pst-proxy@v2retail.local"
PROXY_FIRST_HASH = "$2b$12$te7tF6Lw6vHn0XFhM4gZ6OyFWWM.AAm5cu..N5pEDarHT7GYU1bpu"


def ensure_pst_proxy_account() -> dict:
    role_id, user_id = db.next_id(SEQ["ROLES"]), db.next_id(SEQ["USERS"])
    u = PROXY_USERNAME
    with db.transaction() as tx:
        db.exec_(f"""INSERT INTO {T['ROLES']} (id, name, description, is_system)
                     SELECT @rid, 'PST_PROXY', 'Service login for PST (Option Grid Insight). Ceiling for acting planners. Not for people.', TRUE
                      WHERE NOT EXISTS (SELECT 1 FROM {T['ROLES']} WHERE name = 'PST_PROXY')""", {"rid": role_id}, conn=tx)
        db.exec_(f"""INSERT INTO {T['ROLE_PERMS']} (role_id, permission_id)
                     SELECT r.id, p.id
                       FROM {T['ROLES']} r
                       JOIN {T['PERMISSIONS']} p
                         ON (p.module = 'aks_pm_vetting' AND p.action IN ('view', 'edit', 'approve'))
                         OR (p.module = 'aks_pm_saved'   AND p.action IN ('view', 'approve'))
                         OR (p.module = 'aks_sp_saved'   AND p.action =  'view')
                         OR (p.module = 'aks_plan360'    AND p.action =  'view')
                      WHERE r.name = 'PST_PROXY'
                        AND NOT EXISTS (SELECT 1 FROM {T['ROLE_PERMS']} x WHERE x.role_id = r.id AND x.permission_id = p.id)""",
                 conn=tx)
        n = db.exec_(f"""INSERT INTO {T['USERS']} (id, username, email, full_name, password_hash, must_change_password)
                         SELECT @id, @u, @e, 'PST service login (Option Grid Insight)', @h, FALSE
                          WHERE NOT EXISTS (SELECT 1 FROM {T['USERS']} WHERE LOWER(username) = @u)""",
                     {"id": user_id, "u": u, "e": PROXY_EMAIL, "h": PROXY_FIRST_HASH}, conn=tx)
        if n:
            db.exec_(f"""INSERT INTO {T['USER_ROLES']} (user_id, role_id)
                         SELECT @id, r.id FROM {T['ROLES']} r WHERE r.name = 'PST_PROXY'""", {"id": user_id}, conn=tx)
    row = db.one(f"""SELECT (SELECT COUNT(*) FROM {T['ROLE_PERMS']} rp JOIN {T['ROLES']} r ON r.id = rp.role_id
                               WHERE r.name = 'PST_PROXY') AS perms,
                            (SELECT LISTAGG(r.name, ',') WITHIN GROUP (ORDER BY r.name) FROM {T['USER_ROLES']} ur
                               JOIN {T['USERS']} usr ON usr.id = ur.user_id JOIN {T['ROLES']} r ON r.id = ur.role_id
                              WHERE LOWER(usr.username) = @u) AS roles""", {"u": u})
    row["created"] = n > 0
    if row["created"]:
        log.info("[pst-proxy] created user pst-proxy with role PST_PROXY")
    if int(row["perms"] or 0) != 7:
        log.warning("[pst-proxy] PST_PROXY holds %s permission(s), expected 7 (db-scripts 336/355/361 first)", row["perms"])
    if row["roles"] and row["roles"] != "PST_PROXY":
        log.warning("[pst-proxy] pst-proxy holds roles %s; it must hold PST_PROXY only", row["roles"])
    return row
