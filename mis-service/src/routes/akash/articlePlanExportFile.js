/* ============================================================================
   articlePlanExportFile.js — ticketed export download, mounted BEFORE the
   authenticated Article Planning router
   ----------------------------------------------------------------------------
   THIS EXISTS FOR ONE REASON: ORDER.

   articlePlan.js begins with router.use(requireAuth). Express runs a router-level
   use() for EVERY request that enters the router, whether or not any of its routes
   match — so exempting the download path inside that file does nothing: the 401
   has already been sent. Measured 2026-08-22: the download answered
   {"error":"Authentication required"} in 1.1ms, far too fast to have reached the
   handler, with a perfectly valid ticket in the query string.

   Exactly the same trap, and the same fix, as spacePlanExportFile.js — which
   solved it for the space-plan download. Mounted in index.js ahead of
   aksArticleRoutes, and it is the ONLY pre-auth route on /api/aks-article.

   WHY A TICKET AT ALL
   A 300MB CSV has to reach disk without passing through the JS heap, which needs a
   real browser navigation rather than fetch — and a navigation cannot send an
   Authorization header. Rather than teach requireAuth about ?token= (which would
   put session JWTs into URLs across the whole API, and so into history, referrers
   and access logs), this route takes a short-lived ticket minted by an
   authenticated call: two minutes, one run id, no permissions. Losing it costs one
   file, not a session.

   NO DATABASE WORK HAPPENS BEFORE THE TICKET IS VERIFIED.

   IF THERE IS NO TICKET IT CALLS next(). A header-authenticated caller — a script,
   or anything using the API directly — then falls through to the identical route
   inside articlePlan.js and is handled there under the normal permission check.
   This file adds a way in, it does not take one away.
   ========================================================================== */
const express = require('express');
const router  = express.Router();

const sf = require('../../db/snowflake');
const ap = require('./articlePlan');

const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

router.get('/execution/export/:runId', asyncHandler(async (req, res, next) => {
  // No ticket: not our business. Let the authenticated router answer it.
  if (!req.query.ticket) return next();

  try {
    ap.verifyExportTicket(req.query.ticket, req.params.runId);
  } catch (e) {
    return res.status(401).json({
      error: e.name === 'TokenExpiredError'
        ? 'this download link has expired — click Export again'
        : 'a valid download ticket is required',
    });
  }

  const loaded = await ap.loadRun(req.params.runId);
  if (!loaded) return res.status(404).json({ error: 'No such run.' });
  const { row, cols } = loaded;
  if (String(row.STATUS) !== 'done' || !row.RESULT_TABLE) {
    return res.status(409).json({ error: 'Run has no stored result. Execute again.' });
  }

  const format = String(req.query.format || 'csv').toLowerCase();
  const table  = ap.runTableName(row.RUN_ID);
  const src    = `SELECT * FROM ${ap.RESULT_SCHEMA}."${table}"`;
  const stamp  = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const fname  = `ARTICLE_PLAN_${stamp}_${String(row.RUN_ID).slice(0, 6)}`;
  const total  = Number(row.ROW_COUNT || 0);

  if (format === 'xlsx') {
    if (total > ap.XLSX_MAX_ROWS_EXPORT) {
      return res.status(413).json({
        error: `${total.toLocaleString('en-IN')} rows exceeds the .xlsx limit of `
             + `${ap.XLSX_MAX_ROWS_EXPORT.toLocaleString('en-IN')}. An .xlsx has to be built `
             + `entirely in memory (${cols.length} columns x this many rows). Use CSV — it is `
             + 'streamed and has no limit — or re-execute with "only rows with data" ticked.',
        rows: total, xlsxMaxRows: ap.XLSX_MAX_ROWS_EXPORT,
      });
    }
    const XLSX = require('xlsx');
    const aoa = [cols];
    await sf.stream(src, {}, r => { aoa.push(cols.map(c => ap.isoDate(r[c] ?? null))); });
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    ws['!cols'] = cols.map(h => ({ wch: Math.max(h.length + 2, 12) }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'ART PLAN');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${fname}.xlsx"`);
    return res.send(buf);
  }

  /* CSV, streamed. The column ORDER comes from the run log, not from SELECT * —
     that is the order the workbook expects and Snowflake gives no guarantee that a
     CTAS preserved it. */
  const cell = v => {
    if (v === null || v === undefined) return '';
    const t = String(ap.isoDate(v));
    return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
  };
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${fname}.csv"`);
  // UTF-8 BOM so Excel opens it in the right encoding on a double-click.
  res.write('﻿' + cols.join(',') + '\r\n');
  let n = 0;
  await sf.stream(src, {}, r => {
    n++;
    // Respect backpressure: sf.stream pauses the cursor when onRow returns a
    // promise, so a slow client cannot make this buffer the whole result in RAM.
    if (!res.write(cols.map(c => cell(r[c])).join(',') + '\r\n')) {
      return new Promise(resolve => res.once('drain', resolve));
    }
    return undefined;
  });
  res.end();
  console.log(`[aks-article] run ${row.RUN_ID} CSV streamed ${n} rows (ticketed)`);
}));

module.exports = router;
