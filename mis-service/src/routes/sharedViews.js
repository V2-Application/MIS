const express      = require('express');
const asyncHandler = require('express-async-handler');
const { getPool, sql } = require('../db/connection');
const { requireAuth }  = require('../middleware/auth');

/* ============================================================================
   Shared views (user, 05-Nov-2026) — a grid / pivot set-up an ADMIN or
   SUPER_ADMIN saves for everyone (Transfer In / Purchase Plan monthly Saved
   Plans: Detail columns, filters, sort and the Pivot set-up, per sub-level).
   One row per view id; the page applies it when it opens. Anyone signed in
   reads, only the two admin roles write (db-scripts/544).

     GET /api/prefs/view/:viewId   -> { view, savedBy, savedAt } | {}
     PUT /api/prefs/view/:viewId   { view }   (ADMIN / SUPER_ADMIN)
   ============================================================================ */
const router = express.Router();
const SAVE_ROLES = ['ADMIN', 'SUPER_ADMIN'];
const MAX_JSON = 200 * 1024;

let ready = false;
async function ensureTable(pool) {
  if (ready) return;
  await pool.request().query(`
    IF OBJECT_ID('dbo.SHARED_VIEWS', 'U') IS NULL
      CREATE TABLE dbo.SHARED_VIEWS (
        view_id   NVARCHAR(150) NOT NULL PRIMARY KEY,
        view_json NVARCHAR(MAX) NOT NULL,
        saved_by  NVARCHAR(100) NULL,
        saved_at  DATETIME2     NOT NULL DEFAULT SYSDATETIME()
      );`);
  ready = true;
}

const canSave = user => Array.isArray(user?.roles) && user.roles.some(r => SAVE_ROLES.includes(r));

router.get('/:viewId', requireAuth, asyncHandler(async (req, res) => {
  const pool = await getPool();
  await ensureTable(pool);
  const r = await pool.request()
    .input('vid', sql.NVarChar(150), req.params.viewId)
    .query(`SELECT view_json, saved_by, CONVERT(VARCHAR(19), saved_at, 120) AS saved_at FROM dbo.SHARED_VIEWS WHERE view_id = @vid`);
  if (!r.recordset.length) return res.json({ canSave: canSave(req.user) });
  const row = r.recordset[0];
  let view = null;
  try { view = JSON.parse(row.view_json); } catch { view = null; }
  res.json({ view, savedBy: row.saved_by, savedAt: row.saved_at, canSave: canSave(req.user) });
}));

router.put('/:viewId', requireAuth, asyncHandler(async (req, res) => {
  if (!canSave(req.user)) return res.status(403).json({ error: 'Only ADMIN or SUPER_ADMIN can save a view' });
  const json = JSON.stringify(req.body?.view ?? null);
  if (json === 'null') return res.status(400).json({ error: 'view is required' });
  if (json.length > MAX_JSON) return res.status(413).json({ error: 'view is too large' });
  const pool = await getPool();
  await ensureTable(pool);
  const by = req.user.username || String(req.user.id);
  await pool.request()
    .input('vid',  sql.NVarChar(150),     req.params.viewId)
    .input('json', sql.NVarChar(sql.MAX), json)
    .input('by',   sql.NVarChar(100),     by)
    .query(`
      MERGE dbo.SHARED_VIEWS AS t
      USING (VALUES (@vid)) AS s(view_id) ON t.view_id = s.view_id
      WHEN MATCHED THEN UPDATE SET view_json = @json, saved_by = @by, saved_at = SYSDATETIME()
      WHEN NOT MATCHED THEN INSERT (view_id, view_json, saved_by) VALUES (@vid, @json, @by);`);
  res.json({ ok: true, savedBy: by });
}));

module.exports = router;
