/**
 * Admin routes — User & Role management (RBAC panel)
 * Every route requires requireAuth plus one of three permissions:
 *   admin:view   — read users, roles, the catalogue, the audit log, table schemas
 *   admin:manage — create/edit users and roles, reshape a table
 *   admin:delete — TRUNCATE / DROP TABLE / DROP COLUMN, which throw data away
 */
const express  = require('express');
const bcrypt   = require('bcrypt');
const asyncHandler = require('express-async-handler');
// Users, roles, permissions and the audit log live in Snowflake (db/authStore.js).
// TABLE MANAGEMENT below still administers the SQL Server app-data tables.
const { getPool, sql } = require('../db/connection');
const db = require('../db/authStore');
const { T, SEQ } = db;
const { requireAuth } = require('../middleware/auth');
const { requirePermission } = require('../middleware/rbac');
const { audit } = require('./auth');

const router   = express.Router();
const canView  = [requireAuth, requirePermission('admin:view')];
const canManage= [requireAuth, requirePermission('admin:manage')];
// Destroying app data is a step above editing its shape. Renaming a table or
// adding a column is admin:manage; TRUNCATE, DROP TABLE and DROP COLUMN throw
// data away, so they take admin:delete — which db-scripts/320 creates and seeds
// from admin:manage, so today's administrators keep it and it can now be taken
// away from someone who should only be able to reshape.
const canDelete= [requireAuth, requirePermission('admin:delete')];

function clientIp(req) {
  return (req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim();
}

// 3-50 chars, opens with a letter or digit, then letters/digits/. _ - only.
// Usernames are stored lower-case and are what people type to sign in, so
// spaces and @ are kept out: an address belongs in the email column.
const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{2,49}$/;
const USERNAME_RULE = 'Username must be 3-50 characters, start with a letter or digit, and contain only letters, digits, dot, underscore or hyphen';

// ════════════════════════════════════════════════════════════
// USERS
// ════════════════════════════════════════════════════════════

// GET /api/admin/users
router.get('/users', ...canView, asyncHandler(async (req, res) => {
  // perm_count is a pre-aggregated join rather than a correlated subquery,
  // which Snowflake does not support in the SELECT list.
  const users = await db.query(`
    SELECT u.id, u.username, u.email, u.full_name, u.is_active,
           u.last_login, u.last_ip, u.created_at, u.must_change_password,
           -- Surfaced so the admin screen can show a locked-out account and
           -- offer Unlock. Before this there was no way to clear a lockout
           -- except waiting 15 minutes or resetting the password.
           u.failed_attempts, u.locked_until,
           NULLIF(LISTAGG(r.name, ', ') WITHIN GROUP (ORDER BY r.name), '') AS roles,
           -- role_ids lets the edit dialog preselect roles by id instead of
           -- reverse-matching the display names, which silently dropped any
           -- role whose name contains ', ' (e.g. 'SALE PLANNER, VIEWER').
           NULLIF(LISTAGG(TO_VARCHAR(r.id), ',') WITHIN GROUP (ORDER BY r.name), '') AS role_ids,
           COALESCE(MAX(pc.n), 0) AS perm_count
    FROM ${T.USERS} u
    LEFT JOIN ${T.USER_ROLES} ur ON u.id = ur.user_id
    LEFT JOIN ${T.ROLES} r       ON ur.role_id = r.id
    LEFT JOIN (
      SELECT ur2.user_id, COUNT(DISTINCT p.module || ':' || p.action) AS n
        FROM ${T.USER_ROLES} ur2
        JOIN ${T.ROLE_PERMS} rp2 ON rp2.role_id = ur2.role_id
        JOIN ${T.PERMISSIONS} p  ON p.id = rp2.permission_id
       GROUP BY ur2.user_id) pc ON pc.user_id = u.id
    GROUP BY u.id, u.username, u.email, u.full_name, u.is_active,
             u.last_login, u.last_ip, u.created_at, u.must_change_password,
             u.failed_attempts, u.locked_until
    ORDER BY u.created_at DESC
  `);
  res.json(users.map(u => ({
    ...u,
    role_ids: u.role_ids ? u.role_ids.split(',').map(Number).filter(Boolean) : [],
    is_locked: !!(u.locked_until && new Date(u.locked_until) > new Date()),
  })));
}));

// GET /api/admin/users/:id/permissions — a user's EFFECTIVE permissions and
// which of their roles grants each one. The admin screen needs this to answer
// "why can this person export?", which the role list alone cannot.
router.get('/users/:id/permissions', ...canView, asyncHandler(async (req, res) => {
  const id = parseInt(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid user id' });
  res.json(await db.query(`
    SELECT p.module, p.action, p.description,
           LISTAGG(r.name, ', ') WITHIN GROUP (ORDER BY r.name) AS granted_by
    FROM ${T.USER_ROLES} ur
    JOIN ${T.ROLES} r              ON r.id = ur.role_id
    JOIN ${T.ROLE_PERMS} rp        ON rp.role_id = ur.role_id
    JOIN ${T.PERMISSIONS} p        ON p.id = rp.permission_id
    WHERE ur.user_id = @uid
    GROUP BY p.module, p.action, p.description
    ORDER BY p.module, p.action`, { uid: id }));
}));

// POST /api/admin/users/:id/unlock — clears a failed-login lockout.
router.post('/users/:id/unlock', ...canManage, asyncHandler(async (req, res) => {
  const id = parseInt(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid user id' });
  const n = await db.exec(
    `UPDATE ${T.USERS} SET failed_attempts = 0, locked_until = NULL, updated_at = CURRENT_TIMESTAMP()
     WHERE id = @id`, { id });
  if (!n) return res.status(404).json({ error: 'User not found' });
  await audit({ userId: req.user.id, username: req.user.username, action: 'UNLOCK_USER', resource: `user:${id}`, ip: clientIp(req), status: 'success' });
  res.json({ message: 'Account unlocked' });
}));

// DELETE /api/admin/users/:id
// Deactivating leaves the audit trail intact and is the right answer almost
// always, so this is the deliberate escape hatch for accounts created by
// mistake. It refuses the two cases that would lock everyone out.
router.delete('/users/:id', ...canManage, asyncHandler(async (req, res) => {
  const id = parseInt(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid user id' });
  if (id === req.user.id) return res.status(400).json({ error: 'You cannot delete your own account' });

  const target = await db.one(`SELECT username FROM ${T.USERS} WHERE id = @id`, { id });
  if (!target) return res.status(404).json({ error: 'User not found' });

  const sa = await db.one(`
    SELECT
      (SELECT COUNT(*) FROM ${T.USER_ROLES} ur JOIN ${T.ROLES} r ON r.id = ur.role_id
        WHERE ur.user_id = @id AND r.name = 'SUPER_ADMIN') AS is_sa,
      (SELECT COUNT(*) FROM ${T.USER_ROLES} ur JOIN ${T.ROLES} r ON r.id = ur.role_id
        JOIN ${T.USERS} u ON u.id = ur.user_id
        WHERE r.name = 'SUPER_ADMIN' AND u.is_active = TRUE) AS active_sa`, { id });
  if (Number(sa.is_sa) > 0 && Number(sa.active_sa) <= 1) {
    return res.status(400).json({ error: 'Cannot delete the last SUPER_ADMIN' });
  }

  // Children first — Snowflake has no ON DELETE CASCADE. The audit rows stay:
  // they are the record of what this account DID, and user_id is not a foreign
  // key, so history survives the account.
  await db.transaction(async (tx) => {
    for (const table of [T.USER_ROLES, T.REFRESH, T.RESET]) {
      await tx.exec(`DELETE FROM ${table} WHERE user_id = @id`, { id });
    }
    await tx.exec(`DELETE FROM ${T.USERS} WHERE id = @id`, { id });
  });

  await audit({ userId: req.user.id, username: req.user.username, action: 'DELETE_USER', resource: target.username, ip: clientIp(req), status: 'success' });
  res.json({ message: 'User deleted' });
}));

// POST /api/admin/users
router.post('/users', ...canManage, asyncHandler(async (req, res) => {
  const { username, email, full_name, password, role_ids = [], must_change_password = true } = req.body || {};

  if (!username || !email || !full_name || !password) {
    return res.status(400).json({ error: 'username, email, full_name and password are required' });
  }
  if (password.length < 8) {
    return res.status(400).json({ error: 'Password must be at least 8 characters' });
  }

  const hash = await bcrypt.hash(password, 12);

  // Snowflake does not enforce UNIQUE, so the insert carries its own check: it
  // writes nothing when the username or email is taken. User and roles go in
  // one transaction so a failed role insert cannot leave a role-less account.
  const userId = await db.nextId(SEQ.USERS);
  const uname = username.trim().toLowerCase(), mail = email.trim().toLowerCase();
  const created = await db.transaction(async (tx) => {
    const n = await tx.exec(
      `INSERT INTO ${T.USERS} (id, username, email, full_name, password_hash, must_change_password)
       SELECT @id, @username, @email, @full_name, @hash, @mcp
       WHERE NOT EXISTS (SELECT 1 FROM ${T.USERS}
                         WHERE LOWER(username) = @username OR LOWER(email) = @email)`,
      { id: userId, username: uname, email: mail, full_name: full_name.trim(), hash, mcp: !!must_change_password });
    if (!n) return false;
    for (const rid of [...new Set(role_ids.map(Number).filter(Number.isInteger))]) {
      await tx.exec(`INSERT INTO ${T.USER_ROLES} (user_id, role_id) SELECT @uid, @rid`, { uid: userId, rid });
    }
    return true;
  });
  if (!created) return res.status(409).json({ error: 'Username or email already exists' });

  await audit({ userId: req.user.id, username: req.user.username, action: 'CREATE_USER', resource: username, ip: clientIp(req), status: 'success' });
  res.status(201).json({ id: userId, message: 'User created successfully' });
}));

// PUT /api/admin/users/:id
router.put('/users/:id', ...canManage, asyncHandler(async (req, res) => {
  const id = parseInt(req.params.id);
  const { username, password, email, full_name, is_active, role_ids, must_change_password } = req.body || {};
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid user id' });

  const current = await db.one(`SELECT username FROM ${T.USERS} WHERE id = @id`, { id });
  if (!current) return res.status(404).json({ error: 'User not found' });

  // ── username ──
  // Validated and uniqueness-checked before anything is written, so a clash
  // cannot leave the roles rewritten but the rename rejected. The audit log
  // keeps the OLD name on the rows written before this point — that history is
  // deliberately not rewritten, so an admin who renames an account should say so
  // in the ticket, not expect the trail to follow.
  let newUsername = null;
  if (username !== undefined && username !== null && String(username).trim() !== '') {
    const candidate = String(username).trim().toLowerCase();
    if (!USERNAME_RE.test(candidate)) return res.status(400).json({ error: USERNAME_RULE });
    if (candidate !== current.username.toLowerCase()) {
      const dup = await db.one(
        `SELECT id FROM ${T.USERS} WHERE LOWER(username) = @u AND id <> @id LIMIT 1`, { u: candidate, id });
      if (dup) return res.status(409).json({ error: `Username "${candidate}" is already taken` });
      newUsername = candidate;
    }
  }

  // ── password ──
  // An EMPTY password means "leave it alone" — the edit form sends the field on
  // every save, and a blank box must not wipe the hash.
  let passwordHash = null;
  if (password !== undefined && password !== null && String(password) !== '') {
    if (String(password).length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
    passwordHash = await bcrypt.hash(String(password), 12);
  }

  // Prevent demoting the last SUPER_ADMIN
  if (is_active === false || is_active === 0) {
    const saCheck = await db.one(
      `SELECT 1 AS is_sa FROM ${T.USER_ROLES} ur
       JOIN ${T.ROLES} r ON ur.role_id = r.id
       WHERE ur.user_id = @id AND r.name = 'SUPER_ADMIN'`, { id });
    if (saCheck && req.user.id !== id) {
      // Count active super admins
      const saCount = await db.one(
        `SELECT COUNT(*) AS cnt FROM ${T.USER_ROLES} ur
         JOIN ${T.ROLES} r ON ur.role_id = r.id
         JOIN ${T.USERS} u ON ur.user_id = u.id
         WHERE r.name = 'SUPER_ADMIN' AND u.is_active = TRUE`);
      if (Number(saCount.cnt) <= 1) {
        return res.status(400).json({ error: 'Cannot deactivate the last SUPER_ADMIN' });
      }
    }
  }

  const fields = [];
  const params = { id };
  const newEmail = email !== undefined ? email.trim().toLowerCase() : undefined;
  if (email     !== undefined) { fields.push('email = @email');         params.email = newEmail; }
  if (full_name !== undefined) { fields.push('full_name = @full_name'); params.full_name = full_name.trim(); }
  if (is_active !== undefined) { fields.push('is_active = @is_active'); params.is_active = !!is_active; }
  if (must_change_password !== undefined) { fields.push('must_change_password = @mcp'); params.mcp = !!must_change_password; }
  if (newUsername)  { fields.push('username = @username');           params.username = newUsername; }
  // must_change_password is NOT forced here, unlike the reset-password route: an
  // admin setting a password in the edit form ticks that box themselves, and
  // handing someone a working password they can use as-is is the point.
  if (passwordHash) { fields.push('password_hash = @pwhash');        params.pwhash = passwordHash; }
  fields.push('updated_at = CURRENT_TIMESTAMP()');

  // Snowflake has no unique index to fall back on, so the clash check rides in
  // the UPDATE itself: it writes nothing if another account holds the new
  // username or email, which also covers a simultaneous rename.
  const clash = [];
  if (newUsername) clash.push('LOWER(o.username) = @username');
  if (newEmail)    clash.push('LOWER(o.email) = @email');
  const guard = clash.length
    ? ` AND NOT EXISTS (SELECT 1 FROM ${T.USERS} o WHERE o.id <> @id AND (${clash.join(' OR ')}))`
    : '';

  // User row, session revocation and role set are written together, so a
  // failure part-way cannot leave the account with no roles.
  const ok = await db.transaction(async (tx) => {
    if (fields.length > 1) {
      const n = await tx.exec(`UPDATE ${T.USERS} SET ${fields.join(', ')} WHERE id = @id${guard}`, params);
      if (!n) return false;
    }

    // A renamed or re-passworded account must not keep live sessions: the old
    // credentials are gone, so the refresh tokens minted under them go too. The
    // access token already issued survives its 8 hours — signing the person out
    // everywhere on the spot would need a token blacklist this app does not have.
    if (newUsername || passwordHash) {
      await tx.exec(
        `UPDATE ${T.REFRESH} SET revoked_at = CURRENT_TIMESTAMP()
         WHERE user_id = @uid AND revoked_at IS NULL`, { uid: id });
    }

    // Update roles if provided
    if (Array.isArray(role_ids)) {
      await tx.exec(`DELETE FROM ${T.USER_ROLES} WHERE user_id = @id`, { id });
      for (const rid of [...new Set(role_ids.map(Number).filter(Number.isInteger))]) {
        await tx.exec(`INSERT INTO ${T.USER_ROLES} (user_id, role_id) SELECT @uid, @rid`, { uid: id, rid });
      }
    }
    return true;
  });
  if (!ok) return res.status(409).json({ error: 'Username or email already exists' });

  const changed = [];
  if (newUsername)  changed.push(`username ${current.username} -> ${newUsername}`);
  if (passwordHash) changed.push('password set by admin');
  await audit({ userId: req.user.id, username: req.user.username, action: 'UPDATE_USER',
                      resource: `user:${id}`, ip: clientIp(req), status: 'success',
                      details: changed.length ? changed.join('; ') : null });

  res.json({
    message: changed.length
      ? `User updated (${changed.join('; ')}). Existing sessions were signed out.`
      : 'User updated',
    username: newUsername || current.username,
  });
}));

// POST /api/admin/users/:id/reset-password
router.post('/users/:id/reset-password', ...canManage, asyncHandler(async (req, res) => {
  const id = parseInt(req.params.id);
  const { new_password } = req.body || {};
  if (!new_password || new_password.length < 8) {
    return res.status(400).json({ error: 'Password must be at least 8 characters' });
  }

  const hash = await bcrypt.hash(new_password, 12);
  await db.exec(
    `UPDATE ${T.USERS} SET password_hash = @hash, must_change_password = TRUE, updated_at = CURRENT_TIMESTAMP()
     WHERE id = @id`, { id, hash });

  await audit({ userId: req.user.id, username: req.user.username, action: 'RESET_PASSWORD', resource: `user:${id}`, ip: clientIp(req), status: 'success' });
  res.json({ message: 'Password reset. User must change on next login.' });
}));

// ════════════════════════════════════════════════════════════
// ROLES
// ════════════════════════════════════════════════════════════

/** Insert a role unless the name is taken (Snowflake does not enforce UNIQUE). → inserted? */
async function insertRole(tx, id, name, description) {
  const n = await tx.exec(
    `INSERT INTO ${T.ROLES} (id, name, description)
     SELECT @id, @name, @desc
     WHERE NOT EXISTS (SELECT 1 FROM ${T.ROLES} WHERE name = @name)`,
    { id, name: String(name).trim().toUpperCase(), desc: description ? String(description).slice(0, 255) : null });
  return n > 0;
}

/**
 * Grant a set of permission ids to a role in one statement. Row-at-a-time
 * inserts are ~200ms each on Snowflake, and a full role is ~1,000 permissions.
 * The ids are validated integers, so they are inlined rather than bound.
 */
async function grantPermissions(tx, roleId, permissionIds) {
  const ids = permissionIds.filter(Number.isInteger);
  if (!ids.length) return;
  await tx.exec(
    `INSERT INTO ${T.ROLE_PERMS} (role_id, permission_id)
     SELECT @rid, v.pid FROM (VALUES ${ids.map(i => `(${i})`).join(',')}) v(pid)
     JOIN ${T.PERMISSIONS} p ON p.id = v.pid`, { rid: roleId });
}

// GET /api/admin/roles
router.get('/roles', ...canView, asyncHandler(async (req, res) => {
  const roles = await db.query(`
    SELECT r.id, r.name, r.description, r.is_system, r.created_at,
           -- How many accounts hold this role. Surfaced because a permission
           -- change does not reach a signed-in user until their next page load
           -- (permissions travel in the access token), and without a number here
           -- an administrator ticks a box, sees nothing happen for the person
           -- they are helping, and assumes the grant did not save.
           COALESCE(MAX(uc.n), 0) AS user_count,
           NULLIF(LISTAGG(p.module || ':' || p.action, ',') WITHIN GROUP (ORDER BY p.module, p.action), '') AS permissions
    FROM ${T.ROLES} r
    LEFT JOIN ${T.ROLE_PERMS} rp  ON r.id = rp.role_id
    LEFT JOIN ${T.PERMISSIONS} p  ON rp.permission_id = p.id
    LEFT JOIN (SELECT role_id, COUNT(*) AS n FROM ${T.USER_ROLES} GROUP BY role_id) uc ON uc.role_id = r.id
    GROUP BY r.id, r.name, r.description, r.is_system, r.created_at
    ORDER BY r.is_system DESC, r.name
  `);
  res.json(roles.map(r => ({
    ...r,
    permissions: r.permissions ? r.permissions.split(',') : [],
  })));
}));

// POST /api/admin/roles
router.post('/roles', ...canManage, asyncHandler(async (req, res) => {
  const { name, description, permission_ids = [] } = req.body || {};
  if (!name) return res.status(400).json({ error: 'Role name is required' });

  const roleId = await db.nextId(SEQ.ROLES);
  const pids = [...new Set(permission_ids.map(Number).filter(Number.isInteger))];
  const created = await db.transaction(async (tx) => {
    if (!(await insertRole(tx, roleId, name, description || null))) return false;
    await grantPermissions(tx, roleId, pids);
    return true;
  });
  if (!created) return res.status(409).json({ error: 'Role name already exists' });

  await audit({ userId: req.user.id, username: req.user.username, action: 'CREATE_ROLE', resource: name, ip: clientIp(req), status: 'success' });
  res.status(201).json({ id: roleId, message: 'Role created' });
}));

// PUT /api/admin/roles/:id — rename / re-describe a role.
router.put('/roles/:id', ...canManage, asyncHandler(async (req, res) => {
  const id = parseInt(req.params.id);
  const { name, description } = req.body || {};
  const role = await db.one(`SELECT name, is_system FROM ${T.ROLES} WHERE id = @id`, { id });
  if (!role) return res.status(404).json({ error: 'Role not found' });
  // System role names are load-bearing: auth.js and several db-scripts match on
  // 'SUPER_ADMIN' / 'ADMIN' by name, so renaming one would quietly break the
  // last-super-admin guards. Descriptions are free to change.
  if (role.is_system && name && name.trim().toUpperCase() !== role.name) {
    return res.status(400).json({ error: 'System roles cannot be renamed' });
  }

  const fields = [];
  const params = { id };
  if (name        !== undefined && name !== null) { fields.push('name = @name'); params.name = String(name).trim().toUpperCase(); }
  if (description !== undefined)                  { fields.push('description = @desc'); params.desc = description || null; }
  if (!fields.length) return res.status(400).json({ error: 'Nothing to update' });

  // The name clash check rides in the UPDATE (no unique index in Snowflake).
  const guard = params.name !== undefined
    ? ` AND NOT EXISTS (SELECT 1 FROM ${T.ROLES} o WHERE o.id <> @id AND o.name = @name)` : '';
  const n = await db.exec(`UPDATE ${T.ROLES} SET ${fields.join(', ')} WHERE id = @id${guard}`, params);
  if (!n) return res.status(409).json({ error: 'Role name already exists' });
  await audit({ userId: req.user.id, username: req.user.username, action: 'UPDATE_ROLE', resource: `role:${id}`, ip: clientIp(req), status: 'success' });
  res.json({ message: 'Role updated' });
}));

// POST /api/admin/roles/:id/clone — copy a role's whole permission set into a
// new one. Building a variant of an existing role by hand meant ticking up to
// 227 boxes; this is the "start from PLANNER and take two things away" path.
router.post('/roles/:id/clone', ...canManage, asyncHandler(async (req, res) => {
  const id = parseInt(req.params.id);
  const { name, description } = req.body || {};
  if (!name) return res.status(400).json({ error: 'New role name is required' });

  const src = await db.one(`SELECT name FROM ${T.ROLES} WHERE id = @id`, { id });
  if (!src) return res.status(404).json({ error: 'Source role not found' });

  const newId = await db.nextId(SEQ.ROLES);
  const created = await db.transaction(async (tx) => {
    if (!(await insertRole(tx, newId, name, description || `Cloned from ${src.name}`))) return false;
    await tx.exec(
      `INSERT INTO ${T.ROLE_PERMS} (role_id, permission_id)
       SELECT @dst, permission_id FROM ${T.ROLE_PERMS} WHERE role_id = @src`, { src: id, dst: newId });
    return true;
  });
  if (!created) return res.status(409).json({ error: 'Role name already exists' });

  await audit({ userId: req.user.id, username: req.user.username, action: 'CLONE_ROLE', resource: `${src.name} -> ${name}`, ip: clientIp(req), status: 'success' });
  res.status(201).json({ id: newId, message: 'Role cloned' });
}));

// PUT /api/admin/roles/:id/permissions — replaces the role's whole grant set.
router.put('/roles/:id/permissions', ...canManage, asyncHandler(async (req, res) => {
  const id = parseInt(req.params.id);
  const { permission_ids = [] } = req.body || {};
  if (!Array.isArray(permission_ids)) return res.status(400).json({ error: 'permission_ids must be an array' });

  const role = await db.one(`SELECT name, is_system FROM ${T.ROLES} WHERE id = @id`, { id });
  if (!role) return res.status(404).json({ error: 'Role not found' });

  const ids = [...new Set(permission_ids.map(Number).filter(Number.isInteger))];

  // SUPER_ADMIN is the recovery role. Saving it without admin:view+admin:manage
  // would lock every administrator out of this very screen with no way back in
  // except a manual SQL fix, so that particular own-foot shot is refused.
  if (role.name === 'SUPER_ADMIN') {
    const need = await db.query(
      `SELECT id, action FROM ${T.PERMISSIONS} WHERE module = 'admin' AND action IN ('view','manage')`);
    const missing = need.filter(p => !ids.includes(Number(p.id))).map(p => `admin:${p.action}`);
    if (missing.length) {
      return res.status(400).json({ error: `SUPER_ADMIN must keep ${missing.join(' and ')} — it is the only way back into this screen.` });
    }
  }

  // One transaction: the old delete-then-loop-insert left the role with NO
  // permissions at all if any insert failed part-way through.
  await db.transaction(async (tx) => {
    await tx.exec(`DELETE FROM ${T.ROLE_PERMS} WHERE role_id = @id`, { id });
    await grantPermissions(tx, id, ids);
  });

  await audit({
    userId: req.user.id, username: req.user.username, action: 'UPDATE_ROLE_PERMS',
    resource: `role:${id} (${role.name})`, ip: clientIp(req), status: 'success',
    details: `${ids.length} permission(s)`,
  });
  res.json({ message: 'Role permissions updated', count: ids.length });
}));

// DELETE /api/admin/roles/:id
router.delete('/roles/:id', ...canManage, asyncHandler(async (req, res) => {
  const id = parseInt(req.params.id);
  const role = await db.one(`SELECT is_system, name FROM ${T.ROLES} WHERE id = @id`, { id });
  if (!role) return res.status(404).json({ error: 'Role not found' });
  if (role.is_system) return res.status(400).json({ error: 'System roles cannot be deleted' });

  // SQL Server cascaded the grants and memberships off the role's foreign keys;
  // Snowflake has no cascade, so they are removed explicitly, together.
  await db.transaction(async (tx) => {
    await tx.exec(`DELETE FROM ${T.ROLE_PERMS} WHERE role_id = @id`, { id });
    await tx.exec(`DELETE FROM ${T.USER_ROLES} WHERE role_id = @id`, { id });
    await tx.exec(`DELETE FROM ${T.ROLES} WHERE id = @id`, { id });
  });
  await audit({ userId: req.user.id, username: req.user.username, action: 'DELETE_ROLE', resource: role.name, ip: clientIp(req), status: 'success' });
  res.json({ message: 'Role deleted' });
}));

// ════════════════════════════════════════════════════════════
// PERMISSIONS
// ════════════════════════════════════════════════════════════

// GET /api/admin/permissions
router.get('/permissions', ...canView, asyncHandler(async (req, res) => {
  res.json(await db.query(`SELECT id, module, action, description FROM ${T.PERMISSIONS} ORDER BY module, action`));
}));

// ════════════════════════════════════════════════════════════
// AUDIT LOG
// ════════════════════════════════════════════════════════════

// GET /api/admin/audit-log?page&limit&username&action&status&since
// The endpoint existed but nothing in the UI called it, and the query paired
// TOP with OFFSET/FETCH — which SQL Server rejects outright — so the first
// caller would have got a 500. Rewritten with real filters for the new
// Activity tab on User Management.
router.get('/audit-log', ...canView, asyncHandler(async (req, res) => {
  const page  = Math.max(parseInt(req.query.page) || 1, 1);
  const limit = Math.min(Math.max(parseInt(req.query.limit) || 50, 1), 200);
  const offset = (page - 1) * limit;

  // Filters are declared once and applied to both the page query and the count.
  const FILTERS = [
    { q: 'username', clause: 'username = @uname',    name: 'uname',  cast: String },
    { q: 'action',   clause: 'action = @action',     name: 'action', cast: String },
    { q: 'status',   clause: 'status = @status',     name: 'status', cast: String },
    { q: 'since',    clause: 'created_at >= TO_TIMESTAMP_LTZ(@since)', name: 'since',
      cast: (v) => new Date(v).toISOString() },
  ].filter(f => req.query[f.q]);
  if (req.query.since && Number.isNaN(new Date(req.query.since).getTime())) {
    return res.status(400).json({ error: 'Invalid "since" date' });
  }

  const clause = FILTERS.length ? `WHERE ${FILTERS.map(f => f.clause).join(' AND ')}` : '';
  const params = Object.fromEntries(FILTERS.map(f => [f.name, f.cast(req.query[f.q])]));

  // limit/offset are clamped integers, so they are inlined.
  const [data, cnt] = await Promise.all([
    db.query(`SELECT id, user_id, username, action, resource, ip_address, status, details, created_at
              FROM ${T.AUDIT}
              ${clause}
              ORDER BY created_at DESC, id DESC
              LIMIT ${limit} OFFSET ${offset}`, params),
    db.one(`SELECT COUNT(*) AS total FROM ${T.AUDIT} ${clause}`, params),
  ]);

  res.json({ data, total: Number(cnt.total), page, limit });
}));

// GET /api/admin/audit-log/actions — the distinct action names actually present,
// so the Activity filter offers real options instead of a hardcoded list that
// goes stale as new audited actions are added.
router.get('/audit-log/actions', ...canView, asyncHandler(async (req, res) => {
  res.json(await db.query(`SELECT action, COUNT(*) AS n FROM ${T.AUDIT} GROUP BY action ORDER BY action`));
}));

// ════════════════════════════════════════════════════════════
// TABLE MANAGEMENT — schema admin for APP DATA tables only.
// Auth/system tables (AUTH_*) are protected; views are read-only.
// Every identifier is validated against the catalog + a strict regex before
// it is ever placed in DDL (identifiers can't be parameterised in T-SQL).
// ════════════════════════════════════════════════════════════

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
// Reject anything that would touch auth/RBAC/system objects.
function isProtectedTable(name) {
  const n = String(name || '').toUpperCase();
  return n.startsWith('AUTH_') || n === 'SYSDIAGRAMS' || n.startsWith('__') || n.startsWith('SYS');
}
// Column type allow-list — validated before use in ALTER COLUMN.
function normaliseType(t) {
  const s = String(t || '').trim().toUpperCase().replace(/\s+/g, ' ');
  const ok =
    /^(INT|BIGINT|SMALLINT|TINYINT|BIT|DATE|DATETIME|DATETIME2|SMALLDATETIME|TIME|FLOAT|REAL|MONEY|UNIQUEIDENTIFIER)$/.test(s) ||
    /^(NVARCHAR|VARCHAR|CHAR|NCHAR|VARBINARY)\((\d{1,4}|MAX)\)$/.test(s) ||
    /^(DECIMAL|NUMERIC)\(\d{1,2},\d{1,2}\)$/.test(s) ||
    /^FLOAT\(\d{1,2}\)$/.test(s);
  return ok ? s : null;
}

// Resolve a table the caller may modify: must be a real base table (not a view), exist, not protected.
async function resolveManageableTable(pool, name) {
  if (!IDENT_RE.test(name)) return { error: 'Invalid table name.' };
  if (isProtectedTable(name)) return { error: 'That table is protected (auth/system) and cannot be modified here.' };
  const r = await pool.request().input('n', sql.NVarChar(128), name)
    .query(`SELECT name FROM sys.tables WHERE name = @n`);
  if (!r.recordset.length) return { error: `Base table not found (views are read-only): ${name}` };
  return { name: r.recordset[0].name };
}

// GET /api/admin/tables — list app-data tables (+ views, read-only) with row/column counts.
router.get('/tables', ...canView, asyncHandler(async (req, res) => {
  const pool = await getPool();
  const r = await pool.request().query(`
    SELECT t.name AS name, 'table' AS kind,
           (SELECT SUM(ps.row_count) FROM sys.dm_db_partition_stats ps WHERE ps.object_id = t.object_id AND ps.index_id IN (0,1)) AS rows,
           (SELECT COUNT(*) FROM sys.columns c WHERE c.object_id = t.object_id) AS cols
    FROM sys.tables t
    UNION ALL
    SELECT v.name, 'view', NULL,
           (SELECT COUNT(*) FROM sys.columns c WHERE c.object_id = v.object_id)
    FROM sys.views v
    ORDER BY name`);
  const list = r.recordset
    .filter(x => !isProtectedTable(x.name))
    .map(x => ({ name: x.name, kind: x.kind, rows: x.rows == null ? null : Number(x.rows), cols: x.cols, readOnly: x.kind === 'view' }));
  res.json(list);
}));

// GET /api/admin/tables/:table/columns — column structure (read-only; allowed for tables & views).
router.get('/tables/:table/columns', ...canView, asyncHandler(async (req, res) => {
  const { table } = req.params;
  if (!IDENT_RE.test(table) || isProtectedTable(table)) return res.status(400).json({ error: 'Invalid or protected table.' });
  const pool = await getPool();
  const r = await pool.request().input('t', sql.NVarChar(128), table).query(`
    SELECT c.name, ty.name AS base_type, c.max_length, c.precision, c.scale, c.is_nullable, c.column_id,
           CASE WHEN OBJECT_ID('dbo.' + @t, 'V') IS NOT NULL THEN 1 ELSE 0 END AS is_view
    FROM sys.columns c
    JOIN sys.types ty ON ty.user_type_id = c.user_type_id
    WHERE c.object_id = OBJECT_ID('dbo.' + @t)
    ORDER BY c.column_id`);
  if (!r.recordset.length) return res.status(404).json({ error: `Table/view not found: ${table}` });
  const fmt = (row) => {
    const t = row.base_type.toUpperCase();
    if (['NVARCHAR','NCHAR'].includes(t))  return `${t}(${row.max_length === -1 ? 'MAX' : row.max_length / 2})`;
    if (['VARCHAR','CHAR','VARBINARY','BINARY'].includes(t)) return `${t}(${row.max_length === -1 ? 'MAX' : row.max_length})`;
    if (['DECIMAL','NUMERIC'].includes(t)) return `${t}(${row.precision},${row.scale})`;
    return t;
  };
  res.json({
    table,
    readOnly: !!r.recordset[0].is_view,
    columns: r.recordset.map(c => ({ name: c.name, type: fmt(c), nullable: !!c.is_nullable })),
  });
}));

// POST /api/admin/tables/:table/rename  { newName }
router.post('/tables/:table/rename', ...canManage, asyncHandler(async (req, res) => {
  const pool = await getPool();
  const { name: table, error } = await resolveManageableTable(pool, req.params.table);
  if (error) return res.status(400).json({ error });
  const newName = String(req.body?.newName || '').trim();
  if (!IDENT_RE.test(newName)) return res.status(400).json({ error: 'Invalid new table name.' });
  if (isProtectedTable(newName)) return res.status(400).json({ error: 'New name is in a protected namespace.' });
  const exists = await pool.request().input('n', sql.NVarChar(128), newName).query(`SELECT 1 FROM sys.objects WHERE name = @n`);
  if (exists.recordset.length) return res.status(400).json({ error: `An object named ${newName} already exists.` });
  await pool.request().input('o', `dbo.${table}`).input('n', newName).query(`EXEC sp_rename @o, @n`);
  await audit({ userId: req.user.id, username: req.user.username, action: 'TABLE_RENAME', resource: `${table} -> ${newName}`, ip: clientIp(req), status: 'success' });
  res.json({ success: true, from: table, to: newName });
}));

// POST /api/admin/tables/:table/columns/:col/rename  { newName }
router.post('/tables/:table/columns/:col/rename', ...canManage, asyncHandler(async (req, res) => {
  const pool = await getPool();
  const { name: table, error } = await resolveManageableTable(pool, req.params.table);
  if (error) return res.status(400).json({ error });
  const col = req.params.col;
  const newName = String(req.body?.newName || '').trim();
  if (!IDENT_RE.test(col) || !IDENT_RE.test(newName)) return res.status(400).json({ error: 'Invalid column name.' });
  const colExists = await pool.request().input('t', sql.NVarChar(128), table).input('c', sql.NVarChar(128), col)
    .query(`SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.' + @t) AND name = @c`);
  if (!colExists.recordset.length) return res.status(404).json({ error: `Column not found: ${col}` });
  await pool.request().input('o', `dbo.${table}.${col}`).input('n', newName).query(`EXEC sp_rename @o, @n, 'COLUMN'`);
  await audit({ userId: req.user.id, username: req.user.username, action: 'COLUMN_RENAME', resource: `${table}.${col} -> ${newName}`, ip: clientIp(req), status: 'success' });
  res.json({ success: true, table, from: col, to: newName });
}));

// POST /api/admin/tables/:table/columns/:col/type  { newType }
router.post('/tables/:table/columns/:col/type', ...canManage, asyncHandler(async (req, res) => {
  const pool = await getPool();
  const { name: table, error } = await resolveManageableTable(pool, req.params.table);
  if (error) return res.status(400).json({ error });
  const col = req.params.col;
  if (!IDENT_RE.test(col)) return res.status(400).json({ error: 'Invalid column name.' });
  const newType = normaliseType(req.body?.newType);
  if (!newType) return res.status(400).json({ error: 'Unsupported column type. Use e.g. NVARCHAR(100), DECIMAL(18,6), INT, DATE, DATETIME.' });
  const colRow = await pool.request().input('t', sql.NVarChar(128), table).input('c', sql.NVarChar(128), col)
    .query(`SELECT c.is_nullable FROM sys.columns c WHERE c.object_id = OBJECT_ID('dbo.' + @t) AND c.name = @c`);
  if (!colRow.recordset.length) return res.status(404).json({ error: `Column not found: ${col}` });
  const nullSql = colRow.recordset[0].is_nullable ? 'NULL' : 'NOT NULL';
  try {
    await pool.request().query(`ALTER TABLE dbo.[${table}] ALTER COLUMN [${col}] ${newType} ${nullSql}`);
  } catch (e) {
    return res.status(400).json({ error: `Type change failed (data may not convert): ${e.message}` });
  }
  await audit({ userId: req.user.id, username: req.user.username, action: 'COLUMN_ALTER_TYPE', resource: `${table}.${col} -> ${newType}`, ip: clientIp(req), status: 'success' });
  res.json({ success: true, table, column: col, newType });
}));

// POST /api/admin/tables/:table/columns  { name, type, nullable } — add a new column.
router.post('/tables/:table/columns', ...canManage, asyncHandler(async (req, res) => {
  const pool = await getPool();
  const { name: table, error } = await resolveManageableTable(pool, req.params.table);
  if (error) return res.status(400).json({ error });
  const colName = String(req.body?.name || '').trim();
  if (!IDENT_RE.test(colName)) return res.status(400).json({ error: 'Invalid column name — use letters, digits and underscores, starting with a letter or underscore (no spaces or special characters).' });
  const newType = normaliseType(req.body?.type);
  if (!newType) return res.status(400).json({ error: 'Unsupported column type. Use e.g. NVARCHAR(100), DECIMAL(18,6), INT, DATE, DATETIME.' });
  const exists = await pool.request().input('t', sql.NVarChar(128), table).input('c', sql.NVarChar(128), colName)
    .query(`SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.' + @t) AND name = @c`);
  if (exists.recordset.length) return res.status(400).json({ error: `Column already exists: ${colName}` });
  // New columns are added NULL by default (safe on a populated table); NOT NULL only if explicitly asked.
  const nullSql = req.body?.nullable === false ? 'NOT NULL' : 'NULL';
  try {
    await pool.request().query(`ALTER TABLE dbo.[${table}] ADD [${colName}] ${newType} ${nullSql}`);
  } catch (e) {
    return res.status(400).json({ error: `Add column failed: ${e.message}` });
  }
  await audit({ userId: req.user.id, username: req.user.username, action: 'COLUMN_ADD', resource: `${table}.${colName} ${newType} ${nullSql}`, ip: clientIp(req), status: 'success' });
  res.json({ success: true, table, column: colName, type: newType, nullable: nullSql === 'NULL' });
}));

// DELETE /api/admin/tables/:table/columns/:col — drop a column (data in it is lost).
router.delete('/tables/:table/columns/:col', ...canDelete, asyncHandler(async (req, res) => {
  const pool = await getPool();
  const { name: table, error } = await resolveManageableTable(pool, req.params.table);
  if (error) return res.status(400).json({ error });
  const col = req.params.col;
  if (!IDENT_RE.test(col)) return res.status(400).json({ error: 'Invalid column name.' });
  const colExists = await pool.request().input('t', sql.NVarChar(128), table).input('c', sql.NVarChar(128), col)
    .query(`SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID('dbo.' + @t) AND name = @c`);
  if (!colExists.recordset.length) return res.status(404).json({ error: `Column not found: ${col}` });
  const cnt = await pool.request().input('t', sql.NVarChar(128), table)
    .query(`SELECT COUNT(*) AS n FROM sys.columns WHERE object_id = OBJECT_ID('dbo.' + @t)`);
  if ((cnt.recordset[0].n || 0) <= 1) return res.status(400).json({ error: 'Cannot drop the only remaining column.' });
  try {
    await pool.request().query(`ALTER TABLE dbo.[${table}] DROP COLUMN [${col}]`);
  } catch (e) {
    return res.status(400).json({ error: `Drop column failed (it may be part of a key, index, or default/constraint — remove those first): ${e.message}` });
  }
  await audit({ userId: req.user.id, username: req.user.username, action: 'COLUMN_DROP', resource: `${table}.${col}`, ip: clientIp(req), status: 'success' });
  res.json({ success: true, table, column: col });
}));

// POST /api/admin/tables/:table/truncate
router.post('/tables/:table/truncate', ...canDelete, asyncHandler(async (req, res) => {
  const pool = await getPool();
  const { name: table, error } = await resolveManageableTable(pool, req.params.table);
  if (error) return res.status(400).json({ error });
  try {
    await pool.request().query(`TRUNCATE TABLE dbo.[${table}]`);
  } catch (e) {
    return res.status(400).json({ error: `Truncate failed (table may be referenced by a foreign key): ${e.message}` });
  }
  await audit({ userId: req.user.id, username: req.user.username, action: 'TABLE_TRUNCATE', resource: table, ip: clientIp(req), status: 'success' });
  res.json({ success: true, table });
}));

// DELETE /api/admin/tables/:table  { confirm } — confirm must equal the table name.
router.delete('/tables/:table', ...canDelete, asyncHandler(async (req, res) => {
  const pool = await getPool();
  const { name: table, error } = await resolveManageableTable(pool, req.params.table);
  if (error) return res.status(400).json({ error });
  if (String(req.body?.confirm || '') !== table) {
    return res.status(400).json({ error: `Type the exact table name to confirm drop: ${table}` });
  }
  try {
    await pool.request().query(`DROP TABLE dbo.[${table}]`);
  } catch (e) {
    return res.status(400).json({ error: `Drop failed (table may be referenced by a foreign key or view): ${e.message}` });
  }
  await audit({ userId: req.user.id, username: req.user.username, action: 'TABLE_DROP', resource: table, ip: clientIp(req), status: 'success' });
  res.json({ success: true, dropped: table });
}));

module.exports = router;
