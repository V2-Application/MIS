'use strict';
/* ============================================================================
   pstProxyAccount.js — the PST service login (F3), created on startup
   ----------------------------------------------------------------------------
   PST (Option Grid Insight) reaches the plan APIs through one edge function that
   logs in as "pst-proxy" and names the planner in X-Acting-User
   (middleware/actingUser.js). This makes sure that login exists:

     1. role PST_PROXY (is_system = 1) with its seven permissions, as
        db-scripts/420_pst_proxy_role.sql describes (that script is the record;
        this is what applies it, because the database is not reachable from
        where the change was written);
     2. user pst-proxy with the PST_PROXY role.

   INSERT ONLY. An existing role, permission link or user is never changed, so
   an admin who rotates the password in User Management, or deactivates the
   user, keeps that change across restarts. The hash below is only the first
   password; the plain text is in PST's Supabase Vault
   (forecasthub_pst_proxy_password) and nowhere else. bcrypt, cost 12, of a
   40-character random password: it cannot be recovered from this hash.

   pst-proxy must hold PST_PROXY ONLY: its token's permissions are the ceiling
   for every acting planner. A warning is logged if it holds anything else.
   ============================================================================ */

const db = require('./authStore');
const { T, SEQ } = db;

const PROXY_USERNAME = 'pst-proxy';
const PROXY_EMAIL = 'pst-proxy@v2retail.local';
const PROXY_FIRST_HASH = '$2b$12$te7tF6Lw6vHn0XFhM4gZ6OyFWWM.AAm5cu..N5pEDarHT7GYU1bpu';

async function ensurePstProxyAccount() {
  // Ids are drawn up front: Snowflake has no IDENTITY to read back. A drawn id
  // that ends up unused (role/user already there) only leaves a sequence gap.
  const [roleId, userId] = await Promise.all([db.nextId(SEQ.ROLES), db.nextId(SEQ.USERS)]);
  const u = PROXY_USERNAME;
  const created = await db.transaction(async (tx) => {
    await tx.exec(
      `INSERT INTO ${T.ROLES} (id, name, description, is_system)
       SELECT @rid, 'PST_PROXY', 'Service login for PST (Option Grid Insight). Ceiling for acting planners. Not for people.', TRUE
       WHERE NOT EXISTS (SELECT 1 FROM ${T.ROLES} WHERE name = 'PST_PROXY')`, { rid: roleId });

    await tx.exec(
      `INSERT INTO ${T.ROLE_PERMS} (role_id, permission_id)
       SELECT r.id, p.id
       FROM ${T.ROLES} r
       JOIN ${T.PERMISSIONS} p
         ON (p.module = 'aks_pm_vetting' AND p.action IN ('view', 'edit', 'approve'))
         OR (p.module = 'aks_pm_saved'   AND p.action IN ('view', 'approve'))
         OR (p.module = 'aks_sp_saved'   AND p.action =  'view')
         OR (p.module = 'aks_plan360'    AND p.action =  'view')
       WHERE r.name = 'PST_PROXY'
         AND NOT EXISTS (SELECT 1 FROM ${T.ROLE_PERMS} x WHERE x.role_id = r.id AND x.permission_id = p.id)`);

    const n = await tx.exec(
      `INSERT INTO ${T.USERS} (id, username, email, full_name, password_hash, must_change_password)
       SELECT @id, @u, @e, 'PST service login (Option Grid Insight)', @h, FALSE
       WHERE NOT EXISTS (SELECT 1 FROM ${T.USERS} WHERE LOWER(username) = @u)`,
      { id: userId, u, e: PROXY_EMAIL, h: PROXY_FIRST_HASH });
    if (n) {
      await tx.exec(
        `INSERT INTO ${T.USER_ROLES} (user_id, role_id)
         SELECT @id, r.id FROM ${T.ROLES} r WHERE r.name = 'PST_PROXY'`, { id: userId });
    }
    return n > 0;
  });

  const row = await db.one(
    `SELECT (SELECT COUNT(*) FROM ${T.ROLE_PERMS} rp JOIN ${T.ROLES} r ON r.id = rp.role_id
              WHERE r.name = 'PST_PROXY') AS perms,
            (SELECT LISTAGG(r.name, ',') WITHIN GROUP (ORDER BY r.name) FROM ${T.USER_ROLES} ur
               JOIN ${T.USERS} usr ON usr.id = ur.user_id JOIN ${T.ROLES} r ON r.id = ur.role_id
              WHERE LOWER(usr.username) = @u) AS roles`, { u });
  row.created = created;
  if (row.created) console.log('[pst-proxy] created user pst-proxy with role PST_PROXY');
  if (Number(row.perms) !== 7) {
    console.warn(`[pst-proxy] PST_PROXY holds ${row.perms} permission(s), expected 7 (db-scripts 336/355/361 first)`);
  }
  if (row.roles && row.roles !== 'PST_PROXY') {
    console.warn(`[pst-proxy] pst-proxy holds roles ${row.roles}; it must hold PST_PROXY only`);
  }
  return row;
}

module.exports = { ensurePstProxyAccount, PROXY_USERNAME, PROXY_EMAIL };
