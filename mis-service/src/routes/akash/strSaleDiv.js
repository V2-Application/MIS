'use strict';
/* ============================================================================
   akash/strSaleDiv.js — Monthly Sale Plan > Configuration > STR SALE V tab
   ----------------------------------------------------------------------------
   Mounted under /api/aks-upload (an existing prefix, so no api-gateway edit):

     GET /month-plan-str-div   the MAJ_CAT list (SEG, DIV, SUB_DIV, MAJ_CAT) and
                               every saved divisor { MAJ_CAT, YEAR_MONTH, DIVISOR }
     PUT /month-plan-str-div   { cells: [{ MAJ_CAT, YEAR_MONTH, DIVISOR }] } —
                               a number saves the cell, blank / null clears it

   One divisor per MAJ_CAT x calendar month (db-scripts/520). The plan engine
   (ml-engine aks_month_plan_finals.py) reads it for the new STR_SALE_* columns:
     STR_SALE_Q = DISP-QTY / divisor x actual days of the month, STR_SALE_V = x ASP.
   A cell left blank uses the Str-Q Divisor of Algo Config (120).
   ============================================================================ */

const express = require('express');
const sf = require('../../db/snowflake');
const { requireAuth }       = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/rbac');

const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const router = express.Router();

const TBL = 'V2RETAIL.AKS_OPS.MONTH_PLAN_STR_DIV';
const RESULT = 'V2RETAIL.AKS_GOLD.GLD_MONTH_PLAN_RESULT';
const PERM = 'aks_pm_seasoncfg:view';   // the same right as the other reference tabs (Base 1..4, LW)
const YM = /^\d{4}-(0[1-9]|1[0-2])$/;

let catsMemo = null;   // { at, rows } — the category list changes only with a new plan
const CATS_TTL = 10 * 60 * 1000;

router.get('/month-plan-str-div', requireAuth, requirePermission(PERM), asyncHandler(async (req, res) => {
  if (!catsMemo || Date.now() - catsMemo.at > CATS_TTL || req.query.refresh === '1') {
    // The plan's own categories, with the hierarchy the plan carries for them.
    const rows = await sf.query(`
      SELECT MAJ_CAT, MAX(SEG) AS SEG, MAX(DIV_CAT) AS DIV, MAX(SUB_DIV) AS SUB_DIV
        FROM ${RESULT}
       WHERE NULLIF(TRIM(MAJ_CAT), '') IS NOT NULL
       GROUP BY MAJ_CAT`, {}, { timeout: 300 });
    catsMemo = { at: Date.now(), rows };
  }
  const cells = await sf.query(`SELECT MAJ_CAT, YEAR_MONTH, DIVISOR, UPDATED_BY, UPDATED_AT FROM ${TBL}`);
  const known = new Set(catsMemo.rows.map(r => r.MAJ_CAT));
  // a saved category the plan no longer has still shows, so its cells can be cleared
  const extra = [...new Set(cells.map(c => c.MAJ_CAT))].filter(m => !known.has(m))
    .map(m => ({ MAJ_CAT: m, SEG: null, DIV: null, SUB_DIV: null }));
  const cats = [...catsMemo.rows, ...extra].sort((a, b) =>
    String(a.SEG || '').localeCompare(String(b.SEG || '')) || String(a.DIV || '').localeCompare(String(b.DIV || ''))
    || String(a.SUB_DIV || '').localeCompare(String(b.SUB_DIV || '')) || String(a.MAJ_CAT).localeCompare(String(b.MAJ_CAT)));
  res.json({ cats, cells });
}));

router.put('/month-plan-str-div', requireAuth, requirePermission(PERM), asyncHandler(async (req, res) => {
  const cells = Array.isArray(req.body && req.body.cells) ? req.body.cells : [];
  const clean = [];
  for (const c of cells) {
    const mc = String((c && c.MAJ_CAT) || '').trim().toUpperCase();
    const ym = String((c && c.YEAR_MONTH) || '').trim();
    if (!mc || !YM.test(ym)) return res.status(400).json({ error: `Bad cell: ${mc || '?'} ${ym || '?'}` });
    const raw = c.DIVISOR;
    const d = raw === null || raw === undefined || raw === '' ? null : Number(raw);
    if (d !== null && !(Number.isFinite(d) && d > 0)) return res.status(400).json({ error: `${mc} ${ym}: the divisor must be a number above 0.` });
    clean.push({ MAJ_CAT: mc, YEAR_MONTH: ym, DIVISOR: d });
  }
  if (!clean.length) return res.json({ saved: 0, cleared: 0 });
  const user = (req.user && req.user.username) || 'system';
  const json = JSON.stringify(clean).replace(/'/g, "''");
  await sf.transaction(async (q) => {
    // every listed cell is replaced: deleted, then inserted again when it has a number
    await q(`DELETE FROM ${TBL} t USING (
               SELECT v.value:MAJ_CAT::VARCHAR AS MAJ_CAT, v.value:YEAR_MONTH::VARCHAR AS YEAR_MONTH
                 FROM TABLE(FLATTEN(INPUT => PARSE_JSON('${json}'))) v) s
             WHERE t.MAJ_CAT = s.MAJ_CAT AND t.YEAR_MONTH = s.YEAR_MONTH`);
    await q(`INSERT INTO ${TBL} (MAJ_CAT, YEAR_MONTH, DIVISOR, UPDATED_BY, UPDATED_AT)
             SELECT v.value:MAJ_CAT::VARCHAR, v.value:YEAR_MONTH::VARCHAR, v.value:DIVISOR::FLOAT,
                    '${user.replace(/'/g, "''")}', CURRENT_TIMESTAMP()::TIMESTAMP_NTZ
               FROM TABLE(FLATTEN(INPUT => PARSE_JSON('${json}'))) v
              WHERE v.value:DIVISOR IS NOT NULL AND NOT IS_NULL_VALUE(v.value:DIVISOR)`);
  });
  const saved = clean.filter(c => c.DIVISOR !== null).length;
  res.json({ saved, cleared: clean.length - saved });
}));

module.exports = router;
