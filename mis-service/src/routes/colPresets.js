// Named column-selection presets, per USER per PAGE (USER_COL_PRESETS, db-script 253).
//
// Why server-side and not localStorage: the D-Report / D-Monthly "Export cols" picker slices ~175
// curated columns, and every team wants a different slice. Keyed on the JWT's user id, so a preset
// follows the person to any machine and two people sharing one Windows login never see each
// other's sets.
//
// Mounted under /api/prefs/col-presets — /api/prefs is ALREADY in the api-gateway proxy list, so
// no gateway change is needed for these paths.
const express      = require('express');
const asyncHandler = require('express-async-handler');
const { getPool, sql } = require('../db/connection');
const { requireAuth }  = require('../middleware/auth');

const router = express.Router();

// Create the table on first use, once per process. db-script 253 does the same thing; this just
// means a deployment that never ran it still works instead of 500-ing on every call.
let _ensured = null;
function ensureTable(pool) {
  if (!_ensured) {
    _ensured = pool.request().query(`
      IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name = 'USER_COL_PRESETS')
      CREATE TABLE USER_COL_PRESETS (
        id         INT IDENTITY(1,1) NOT NULL,
        user_id    INT               NOT NULL,
        page_id    NVARCHAR(100)     NOT NULL,
        name       NVARCHAR(100)     NOT NULL,
        cols       NVARCHAR(MAX)     NOT NULL,
        created_at DATETIME2         NOT NULL DEFAULT GETDATE(),
        updated_at DATETIME2         NOT NULL DEFAULT GETDATE(),
        CONSTRAINT PK_USER_COL_PRESETS PRIMARY KEY (id),
        CONSTRAINT UQ_USER_COL_PRESETS UNIQUE (user_id, page_id, name)
      );`).catch(e => { _ensured = null; throw e; });   // retry on the next call if it failed
  }
  return _ensured;
}

const pageIdOf = (req) => String(req.params.pageId || '').slice(0, 100);

/* GET /api/prefs/col-presets/:pageId — this user's presets for one page, newest-updated first */
router.get('/:pageId', requireAuth, asyncHandler(async (req, res) => {
  const pool = await getPool();
  await ensureTable(pool);
  const r = await pool.request()
    .input('uid', sql.Int,           req.user.id)
    .input('pid', sql.NVarChar(100), pageIdOf(req))
    .query(`SELECT id, name, cols, updated_at
            FROM USER_COL_PRESETS
            WHERE user_id = @uid AND page_id = @pid
            ORDER BY updated_at DESC`);
  res.json({
    presets: r.recordset.map(row => ({
      id: row.id,
      name: row.name,
      // A row whose JSON somehow got mangled degrades to an empty list rather than breaking the
      // whole picker for that user.
      cols: (() => { try { return JSON.parse(row.cols) || []; } catch { return []; } })(),
      updated_at: row.updated_at,
    })),
  });
}));

/* PUT /api/prefs/col-presets/:pageId — create, or overwrite the preset with the same name */
router.put('/:pageId', requireAuth, asyncHandler(async (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 100);
  const cols = Array.isArray(req.body?.cols) ? req.body.cols.map(String) : null;
  if (!name)  return res.status(400).json({ error: 'name is required' });
  if (!cols || !cols.length) return res.status(400).json({ error: 'cols must be a non-empty array' });
  const pool = await getPool();
  await ensureTable(pool);
  await pool.request()
    .input('uid',  sql.Int,               req.user.id)
    .input('pid',  sql.NVarChar(100),     pageIdOf(req))
    .input('name', sql.NVarChar(100),     name)
    .input('cols', sql.NVarChar(sql.MAX), JSON.stringify(cols))
    .query(`
      MERGE USER_COL_PRESETS AS t
      USING (VALUES (@uid, @pid, @name)) AS s(user_id, page_id, name)
        ON t.user_id = s.user_id AND t.page_id = s.page_id AND t.name = s.name
      WHEN MATCHED THEN
        UPDATE SET cols = @cols, updated_at = GETDATE()
      WHEN NOT MATCHED THEN
        INSERT (user_id, page_id, name, cols) VALUES (@uid, @pid, @name, @cols);`);
  res.json({ ok: true, name, count: cols.length });
}));

/* DELETE /api/prefs/col-presets/:pageId/:id — scoped to the caller, so nobody can delete another
   user's preset by guessing an id */
router.delete('/:pageId/:id', requireAuth, asyncHandler(async (req, res) => {
  const pool = await getPool();
  await ensureTable(pool);
  const r = await pool.request()
    .input('uid', sql.Int,           req.user.id)
    .input('pid', sql.NVarChar(100), pageIdOf(req))
    .input('id',  sql.Int,           Number(req.params.id) || 0)
    .query(`DELETE FROM USER_COL_PRESETS WHERE id = @id AND user_id = @uid AND page_id = @pid`);
  res.json({ ok: true, deleted: r.rowsAffected?.[0] || 0 });
}));

module.exports = router;
