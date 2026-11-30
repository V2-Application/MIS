const express      = require('express');
const asyncHandler = require('express-async-handler');
const { getPool, sql } = require('../db/connection');
const { requireAuth }  = require('../middleware/auth');

const router = express.Router();

/* GET /api/prefs/table/:pageId  — load saved prefs for this user+page */
router.get('/:pageId', requireAuth, asyncHandler(async (req, res) => {
  const pool = await getPool();
  const r = await pool.request()
    .input('uid', sql.Int,            req.user.id)
    .input('pid', sql.NVarChar(100),  req.params.pageId)
    .query(`SELECT col_order, col_widths, hidden_cols
            FROM USER_TABLE_PREFS
            WHERE user_id = @uid AND page_id = @pid`);

  if (!r.recordset.length) return res.json({});

  const row = r.recordset[0];
  res.json({
    col_order:   row.col_order   ? JSON.parse(row.col_order)   : null,
    col_widths:  row.col_widths  ? JSON.parse(row.col_widths)  : null,
    hidden_cols: row.hidden_cols ? JSON.parse(row.hidden_cols) : null,
  });
}));

/* PUT /api/prefs/table/:pageId  — upsert prefs */
router.put('/:pageId', requireAuth, asyncHandler(async (req, res) => {
  const { col_order, col_widths, hidden_cols } = req.body;
  const pool = await getPool();
  await pool.request()
    .input('uid',    sql.Int,                req.user.id)
    .input('pid',    sql.NVarChar(100),      req.params.pageId)
    .input('order',  sql.NVarChar(sql.MAX),  JSON.stringify(col_order   ?? null))
    .input('widths', sql.NVarChar(sql.MAX),  JSON.stringify(col_widths  ?? null))
    .input('hidden', sql.NVarChar(sql.MAX),  JSON.stringify(hidden_cols ?? null))
    .query(`
      MERGE USER_TABLE_PREFS AS t
      USING (VALUES (@uid, @pid)) AS s(user_id, page_id)
        ON t.user_id = s.user_id AND t.page_id = s.page_id
      WHEN MATCHED THEN
        UPDATE SET col_order   = @order,
                   col_widths  = @widths,
                   hidden_cols = @hidden,
                   updated_at  = GETDATE()
      WHEN NOT MATCHED THEN
        INSERT (user_id, page_id, col_order, col_widths, hidden_cols)
        VALUES (@uid, @pid, @order, @widths, @hidden);
    `);
  res.json({ ok: true });
}));

module.exports = router;
