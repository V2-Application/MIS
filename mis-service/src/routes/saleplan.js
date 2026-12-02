const express = require('express');
const router = express.Router();
const asyncHandler = require('express-async-handler');
const fs   = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { requireAuth } = require('../middleware/auth');
const { postJson, postStream, getJson, getStream, fetchCompat } = require('../utils/mlHttp');

// ── Require authentication on ALL saleplan routes ─────────────
router.use(requireAuth);
router.get('/sf-gandola-report-dump/status/:jobId', (req, res) => {
  const j = _dumpJobs.get(req.params.jobId);
  if (!j) return res.status(404).json({ error: 'unknown job' });
  res.json(j);
});
// Stop in-flight dump(s) — sets a cancel flag the worker checks between parts (in-flight
// parts finish, no new ones start). The run then settles as FAILED "Stopped by user".
// Body may carry a jobId to cancel one specific dump; with no jobId, cancels ALL running dumps.
router.post('/sf-gandola-report-dump/cancel', (req, res) => {
  const jobId = String(req.body?.jobId || '').trim();
  if (jobId) {
    const j = _dumpJobs.get(jobId);
    if (!j || !_dumpLocks.has(j.sig)) return res.status(409).json({ error: 'That report dump is not running' });
    j.cancel = true;
    return res.json({ ok: true, cancelled: [jobId] });
  }
  const active = [..._dumpLocks.values()];
  if (!active.length) return res.status(409).json({ error: 'No report dump is running' });
  for (const id of active) { const j = _dumpJobs.get(id); if (j) j.cancel = true; }
  res.json({ ok: true, cancelled: active });
});

// ── New Algo Week Plan — proxy to ml-engine /datav2/* (runs gandola SQL on the datav2 DB) ──
const _DATAV2_ML = () => process.env.ML_ENGINE_URL || 'http://localhost:8188';

/* Plain-language wording for a transport failure or a non-ok upstream response. Shared with the
   Dump Scheduler, which records whatever these calls throw straight onto the run row — see
   utils/errText.js for why "fetch failed" and "Internal Server Error" are not acceptable there. */
const _errText = require('../utils/errText');
// Flat FY list for the Report-Dump schedule's FY dropdown (optionsPath). Returns [] on any error
// so the dropdown degrades gracefully.
router.get('/report-dump-fys', asyncHandler(async (req, res) => {
  try {
    const r = await fetch(`${_DATAV2_ML()}/sf-gandola/params`, { signal: AbortSignal.timeout(60_000) });
    if (!r.ok) return res.json([]);
    const j = await r.json();
    res.json(Array.isArray(j?.fys) ? j.fys : []);
  } catch { res.json([]); }
}));

/* The FORMATTED bin export: the grid poured into the template uploaded against BIN_SLUG.

   CAPPED, AND IT SAYS SO RATHER THAN TRUNCATING. The MIS formatted export takes 5,000 rows because
   an aggregated report is that size; a bin snapshot is 420,804 rows, so the same silent cap would
   hand back a sheet holding 1.2% of the data with nothing on it saying so. This refuses instead,
   and names the number - the CSV path has no cap and is the right tool for the whole table. */
/* The engine caps a single fetch; rows are PAGED past it rather than clamped. This used to be a
   policy cap on the export itself - 100,000 rows - which meant a 216,376-row selection came back
   holding 100,000 with nothing saying so. Nothing here limits the export any more: the only
   ceiling left is Excel's own, and rows past a sheet's ceiling continue on a numbered sheet. */
router.post('/sf-bin-template-export', asyncHandler(async (req, res) => {
  const fs = require('fs'), os = require('os'), path = require('path');
  if (!fs.existsSync(misTplPath(BIN_SLUG))) {
    return res.status(404).json({ error: 'No template uploaded for Bin Wise yet.' });
  }
  const body = req.body || {};
  const tmp = path.join(os.tmpdir(), `bintpl_${process.pid}_${Date.now()}.xlsx`);
  let r;
  try {
    r = await _binTemplateFile(body, tmp);
  } catch (e) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) { /* nothing to clean */ }
    return res.status(e.status === 400 ? 400 : 500).json({ error: e.message });
  }
  const day = String(body.date || '').slice(0, 10) || 'latest';
  res.setHeader('Content-Type',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="BIN_WISE_${day}.xlsx"`);
  res.setHeader('Content-Length', String(fs.statSync(tmp).size));
  res.setHeader('X-Rows', String(r.rows));
  const rd = fs.createReadStream(tmp);
  res.on('close', () => {
    rd.destroy();
    try { fs.unlinkSync(tmp); } catch (_) { /* already gone */ }
  });
  rd.pipe(res);
}));

/* The whole selection poured into the template as ONE sheet, streamed.

   Shares _binRowPages and streamTabsIntoTemplate with the tabbed export, so a single-sheet
   download and one tab of a split workbook are produced by the same code - they cannot drift, and
   neither has a row limit beyond Excel's. */
async function _binTemplateFile(body, outPath) {
  const { streamTabsIntoTemplate } = require('../utils/dReportClusterTemplate');
  const head = await (await _misPost('/sf-bin-report/result',
    { ...body, page: 1, limit: 1 })).json();
  const day = String(head.date || body.date || '').slice(0, 10);

  const tokens = { DATE: day, ROWS: String(head.total || 0) };
  if (day) {
    const [y, m, d] = day.split('-');
    if (y && m && d) { tokens.DATE_DMY = `${d}-${m}-${y}`; tokens.DATE_MDY = `${m}-${d}-${y}`; }
  }
  /* A column token resolves only when the selection holds ONE value of it - otherwise 'ALL'. A
     whole-snapshot sheet covers both depots, so {SITE} must not claim either. */
  for (const col of ['WERKS', 'NAME1', 'LGTYP', 'FLR']) {
    const vals = (body.col_filters || {})[col];
    if (Array.isArray(vals) && vals.length === 1) tokens[col] = String(vals[0]);
  }
  if (!tokens.NAME1 && tokens.WERKS) {
    const ni = (head.columns || []).indexOf('NAME1');
    if (ni >= 0 && head.rows && head.rows[0]) tokens.NAME1 = String(head.rows[0][ni] || '');
  }
  tokens.SITE = tokens.NAME1 ? (tokens.NAME1.replace(/^RDC[-_\s]*/i, '') || tokens.NAME1) : 'ALL';
  if (!tokens.WERKS) tokens.WERKS = 'ALL';

  const tplRows = misTplRows(BIN_SLUG);
  async function* one() {
    yield { name: null, columns: head.columns || [],
            rows: _binRowPages(body, head.total), tokens };
  }
  return streamTabsIntoTemplate(one(), {
    templatePath: misTplPath(BIN_SLUG),
    nameRow: tplRows.nameRow, dataRow: tplRows.dataRow, filename: outPath,
  });
}

/* -- ONE WORKBOOK, ONE TAB PER VALUE ------------------------------------------------------------
   The third shape of a split. The other two are one file for everything, or one file per value;
   this is one file whose TABS are the values - which is what actually gets circulated, because a
   reviewer flips between DH24 and DW01 in one window instead of opening eleven attachments.

   STREAMED, via the same builder the D-Report template export uses (streamTabsIntoTemplate, beside
   buildTemplateWorkbookStreaming in utils/dReportClusterTemplate). Building it in memory is what
   this replaced, and it failed three ways: ~26KB of heap per 40-column row, so 7.1GB for the
   420,804-bin snapshot against an 8.2GB limit; cloning each finished sheet went through
   JSON.stringify, which throws past roughly 60,000 rows; and the artificial row caps needed to
   dodge both of those refused the very export the page exists for. Streaming holds a flat ~185MB
   for the whole snapshot, so the only limit left is Excel's own - and rows past a sheet's ceiling
   continue on 'DH24 (2)' instead of erroring.

   ROWS ARE PAGED out of the engine, which caps a single fetch at 100,000. A 216,376-row tab is
   pulled a page at a time and written as it arrives, so neither end ever holds the whole tab.    */
const BIN_PAGE_ROWS = 50000;

// One tab's rows, pulled page by page. Async so the writer consumes a page while the next is in
// flight, and so only one page is alive at a time.
async function* _binRowPages(body, expect) {
  let page = 1, seen = 0;
  for (;;) {
    const d = await (await _misPost('/sf-bin-report/result',
      { ...body, page, limit: BIN_PAGE_ROWS })).json();
    const rows = d.rows || [];
    for (const r of rows) yield r;
    seen += rows.length;
    if (rows.length < BIN_PAGE_ROWS) break;
    if (expect != null && seen >= expect) break;
    page += 1;
  }
  /* The planned count is what the refusal logic and the caller's report are based on, so a short
     read has to surface rather than produce a tab that merely looks complete - the exact failure
     that shipped when the engine silently clamped a 216,376-row fetch to 100,000. */
  if (expect != null && seen !== expect) {
    throw new Error(`expected ${expect.toLocaleString()} rows but the engine returned `
                  + `${seen.toLocaleString()} - refusing to write a short tab`);
  }
}

/* Build the workbook to `outPath`. Returns { tabs, sheets, rows }.
   Writes to a FILE rather than returning a buffer: the whole point is that the workbook is never
   all in memory at once, and a 39MB+ Buffer return would put it back. The route pipes the file. */
async function _binWorkbookFile({ date, col_filters, search, levels, useTemplate, outPath }) {
  const { streamTabsIntoTemplate } = require('../utils/dReportClusterTemplate');
  const lv = (levels || []).filter(Boolean);
  if (!lv.length) throw Object.assign(new Error('Choose what to split the sheets by.'), { status: 400 });

  // /values returns each combination WITH its row count, from one GROUP BY - so the tab sizes are
  // known before a row is fetched, and the report at the end is the real total.
  const plan = await (await _misPost('/sf-bin-report/values',
    { date, col_filters, search, columns: lv })).json();
  const combos = plan.combos || [];
  const counts = plan.counts || [];
  if (!combos.length) {
    throw Object.assign(new Error('No values to split on - nothing to put in the workbook.'),
                        { status: 400 });
  }

  const tplRows = misTplRows(BIN_SLUG);
  async function* tabs() {
    for (let i = 0; i < combos.length; i++) {
      const combo = combos[i];
      const cf = { ...(col_filters || {}) };
      lv.forEach((l, j) => { cf[l] = [combo[j]]; });
      const body = { date, search, col_filters: cf };

      // One cheap call for the column list and the resolved date; the rows themselves are paged.
      const head = await (await _misPost('/sf-bin-report/result',
        { ...body, page: 1, limit: 1 })).json();
      const day = String(head.date || date || '').slice(0, 10);
      const tokens = {};
      lv.forEach((l, j) => { tokens[l] = combo[j]; });
      // NAME1 is not a split level here, so SITE is derived from the row the head call returned -
      // one tab is one site, so the first row's depot is the tab's depot.
      const ni = (head.columns || []).indexOf('NAME1');
      const nm = ni >= 0 && head.rows && head.rows[0] ? String(head.rows[0][ni] || '') : '';
      if (nm) { tokens.NAME1 = nm; tokens.SITE = nm.replace(/^RDC[-_\s]*/i, '') || nm; }
      tokens.DATE = day;
      if (day) {
        const [y, m, d] = day.split('-');
        if (y && m && d) { tokens.DATE_DMY = `${d}-${m}-${y}`; tokens.DATE_MDY = `${m}-${d}-${y}`; }
      }
      tokens.SPLIT = combo.join(' ');
      tokens.SPLIT_BY = lv.join(' + ');
      tokens.ROWS = String(counts[i] != null ? counts[i] : '');

      yield { name: combo.join(' '), columns: head.columns || [],
              rows: _binRowPages(body, counts[i]), tokens };
    }
  }

  if (useTemplate) {
    return streamTabsIntoTemplate(tabs(), {
      templatePath: misTplPath(BIN_SLUG),
      nameRow: tplRows.nameRow, dataRow: tplRows.dataRow, filename: outPath,
    });
  }
  return _streamRawTabs(tabs(), outPath);
}

/* Raw tabs, streamed. No template, so this is a bold frozen header and the rows - but written
   through the same WorkbookWriter, because memory has to stay flat here too: the raw path is the
   one people reach for PRECISELY when the selection is too big for the formatted one. */
/* opts.writer / opts.used: write into a caller-owned WorkbookWriter (the caller commits it), with a
   tab-name set shared across calls - how the MIS multi-report workbook mixes raw and template tabs
   in one file. tab.textCols: column indexes that are codes and stay text. */
async function _streamRawTabs(tabs, outPath, opts = {}) {
  const ExcelJS = require('exceljs');
  const ww = opts.writer || new ExcelJS.stream.xlsx.WorkbookWriter({
    filename: outPath, useStyles: true, useSharedStrings: false,
  });
  const MAX = 1048576 - 1;                       // the header row takes one
  const used = opts.used || new Set();
  const name = (label) => {
    let n = String(label == null || label === '' ? 'BLANK' : label)
      .replace(/[:\\/?*[\]]+/g, '-').trim().slice(0, 31) || 'BLANK';
    if (used.has(n.toUpperCase())) {
      let i = 2;
      while (used.has(`${n.slice(0, 28)}_${i}`.toUpperCase())) i++;
      n = `${n.slice(0, 28)}_${i}`;
    }
    used.add(n.toUpperCase());
    return n;
  };
  let tabCount = 0, sheets = 0, rows = 0;
  for await (const tab of tabs) {
    const cols = tab.columns || [];
    let part = 0, ws = null, inSheet = 0;
    const open = () => {
      part += 1;
      ws = ww.addWorksheet(name(part === 1 ? tab.name : `${tab.name} (${part})`));
      ws.getRow(1).values = cols;
      ws.getRow(1).font = { bold: true };
      ws.getRow(1).commit();
      ws.views = [{ state: 'frozen', ySplit: 1 }];
      if (cols.length) {
        ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: cols.length } };
      }
      inSheet = 0; sheets += 1;
    };
    open();
    tabCount += 1;
    for await (const rec of (tab.rows || [])) {
      if (inSheet >= MAX) { ws.commit(); open(); }
      ws.addRow(rec.map((v, j) => {
        if (v === '' || v === null || v === undefined) return null;
        if (tab.textCols && tab.textCols.has(j)) return v;
        const n = Number(v);
        return Number.isFinite(n) && String(v).trim() !== '' ? n : v;
      })).commit();
      inSheet += 1; rows += 1;
      if (rows % 200 === 0) await new Promise((r) => setImmediate(r));
    }
    ws.commit();
  }
  if (!opts.writer) await ww.commit();
  return { tabs: tabCount, sheets, rows };
}

router.post('/sf-bin-workbook-export', asyncHandler(async (req, res) => {
  const { date, col_filters, search, levels, format } = req.body || {};
  const fs = require('fs'), os = require('os'), path = require('path');
  const useTemplate = format === 'template';
  if (useTemplate && !fs.existsSync(misTplPath(BIN_SLUG))) {
    return res.status(404).json({ error: 'No template uploaded for Bin Wise yet.' });
  }

  /* Built to a temp file, then piped. The whole point of streaming is that the workbook is never
     all in memory at once, so returning a Buffer would undo it - the same reason
     /sf-monthly-report-template-all-xlsx writes to os.tmpdir() and pipes. */
  const tmp = path.join(os.tmpdir(), `binwb_${process.pid}_${Date.now()}.xlsx`);
  let r;
  try {
    r = await _binWorkbookFile({ date, col_filters, search, levels, useTemplate, outPath: tmp });
  } catch (e) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) { /* nothing to clean */ }
    // Nothing has been written to res yet, so a clean status is still possible.
    if (e.status === 400) return res.status(400).json({ error: e.message });
    return res.status(500).json({ error: e.message });
  }

  const day = String(date || '').slice(0, 10) || 'latest';
  res.setHeader('Content-Type',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition',
    `attachment; filename="BIN_WISE_${day}_by_${(levels || []).join('_')}.xlsx"`);
  res.setHeader('Content-Length', String(fs.statSync(tmp).size));
  res.setHeader('X-Sheets', String(r.sheets));
  res.setHeader('X-Rows', String(r.rows));
  // Deleted on the way out either way: a client that aborts mid-download must not leave the temp
  // file behind, and 'close' fires for both a finished and an abandoned response.
  const rd = fs.createReadStream(tmp);
  res.on('close', () => {
    rd.destroy();
    try { fs.unlinkSync(tmp); } catch (_) { /* already gone */ }
  });
  rd.pipe(res);
}));

/* -- PACKED SPLIT, shared by the non-MIS folder dumps ------------------------------------------
   The same rule as the MIS dump's packRows (see _misPackPlan): instead of one file per value of
   the FIRST split level, whole values are packed into a file until the next one would push it past
   Excel's row ceiling, then the next file starts - a value is never half in one file and half in
   another, and further levels are not split on. Sizes are the engine's own per-value row counts
   from its /values call (fact rows, so an upper bound for a grouped sheet - a file never comes in
   over). A single value bigger than the ceiling on its own goes alone, noted on the run.

   `values` is a thunk returning the engine's { combos, counts } for [level] ONLY. An engine that
   sends no counts makes this return false, and the caller falls back to one file per value -
   packing on made-up sizes would be worse than not packing. */
const DUMP_PACK_ROWS = 1_000_000;

async function _dumpPacked(job, { level, values, write, cap = DUMP_PACK_ROWS }) {
  const v = await values();
  const combos = (v && v.combos) || [];
  const counts = v && v.counts;
  if (combos.length && (!Array.isArray(counts) || counts.length !== combos.length)) {
    job.errors.push(`${level}: the engine sent no row counts, so values could not be packed - `
      + 'one file per value instead');
    return false;
  }
  const packs = [];
  let cur = null;
  combos.forEach((row, i) => {
    const n = Number(counts[i]) || 0;
    if (cur && cur.rows + n > cap) { packs.push(cur); cur = null; }
    if (!cur) cur = { values: [], rows: 0 };
    cur.values.push(Array.isArray(row) ? row[0] : row);
    cur.rows += n;
  });
  if (cur) packs.push(cur);
  if (!packs.length) job.errors.push(`${level}: no values - nothing written`);
  job.total = packs.length;
  for (const pk of packs) {
    if (job.cancel) break;
    const label = `${level}=${pk.values.join(', ')}`.slice(0, 200);
    job.current = label;
    if (pk.rows > cap) {
      job.errors.push(`${level}=${pk.values[0]}: ~${pk.rows.toLocaleString()} rows - more than one `
        + `Excel sheet holds (${cap.toLocaleString()}), written alone`);
    }
    try {
      if (await write({ [level]: pk.values }, _misPackSuffix(level, pk.values))) job.files++;
    } catch (e) {
      // One bad pack must not abandon the rest; the run ends with the failures listed.
      job.errors.push(`${label}: ${e.message}`.slice(0, 300));
    }
  }
  return true;
}

/* -- Bin Wise DUMP --------------------------------------------------------------------------
   Writes the bin snapshot to a folder, split by any of the filter columns.

   ITS OWN RUNNER, NOT _runMisDump. That one is built around a SAVED REPORT: it fetches a
   definition by slug, merges dimension filters into it and asks the report engine for level
   combinations. Bin Wise has no definition and no windows - it is one day of one table - so
   threading it through would have meant a second meaning for every argument on a function the
   nightly schedules depend on. What is genuinely shared is shared: the job registry, the dump
   slot, the dated output folder, the staged-then-renamed write, and the template pourer.        */
async function _runBinDump(jobId, { date, base, levels, colFilters, search, format, sheetPer,
                                    packRows = false }) {
  const job = _dumpJobs.get(jobId);
  const fs = require('fs');
  const path = require('path');

  job.status = 'running';
  job.current = `bin ${date || 'latest snapshot'}`;

  // Dated subfolder and _ensureOutDir for the same reasons as the MIS dump: a re-run of the same
  // day must not overwrite silently, and a UNC EPERM needs explaining rather than a raw errno.
  const outDir = path.join(base, _dateStamp());
  _ensureOutDir(outDir);

  let useTemplate = format === 'template';
  if (useTemplate && !fs.existsSync(misTplPath(BIN_SLUG))) {
    job.errors.push('no format template uploaded for Bin Wise - wrote CSV instead');
    useTemplate = false;
  }

  // One probe: it resolves "latest snapshot" to a real date for the filenames, and proves the
  // table answers before any file is opened.
  const probe = await (await _misPost('/sf-bin-report/result',
    { date, col_filters: colFilters, search, page: 1, limit: 1 })).json();
  const day = probe.date || date || _dateStamp();

  const lv = (levels || []).filter(Boolean);

  /* ONE WORKBOOK OF TABS, when that is what was asked for. Handled before the per-file loop rather
     than inside it: the whole point is a single file, so there is nothing to iterate here - the
     builder does the split itself, and it is the SAME builder the download button uses, so a
     workbook mailed from the page and one written to the share are identical. */
  if (sheetPer && lv.length) {
    job.total = 1;
    const stem = `${_fileHead(job, 'BIN_WISE')}_${day}_by_${lv.join('_')}`;
    const outPath = path.join(outDir, `${stem}.xlsx`);
    const tmpPath = `${outPath}.part`;
    // Streamed directly into the staging file - no Buffer, so a whole-snapshot workbook costs the
    // same memory as a small one.
    const r = await _binWorkbookFile({ date: day, col_filters: colFilters, search,
                                       levels: lv, useTemplate, outPath: tmpPath });
    job.total = r.sheets || 1;
    if (job.cancel) {
      try { fs.unlinkSync(tmpPath); } catch (_) { /* nothing to clean */ }
      job.status = 'failed';
      job.error = 'Stopped by user - nothing written';
      return;
    }
    fs.renameSync(tmpPath, outPath);
    job.files = 1;
    job.status = 'done';
    job.current = '';
    return;
  }

  const write = async (extraFilters, suffix) => {
    const body = { date: day, search,
                   col_filters: { ...(colFilters || {}), ...(extraFilters || {}) } };
    const stem = `${_fileHead(job, 'BIN_WISE')}_${day}${suffix ? `__${suffix}` : ''}`;
    const outPath = path.join(outDir, `${stem}.${useTemplate ? 'xlsx' : 'csv'}`);
    // Staged then renamed INSIDE the same directory: a reader watching the folder must never see
    // a half-written file, and a cross-device rename would fail with EXDEV.
    const tmpPath = `${outPath}.part`;
    if (useTemplate) {
      // Streamed into the staging file, same as every other formatted path - no Buffer, so a
      // per-value file has no row limit either.
      await _binTemplateFile(body, tmpPath);
    } else {
      const pyRes = await _misPost('/sf-bin-report/export', body);
      await new Promise((resolve, reject) => {
        const out = fs.createWriteStream(tmpPath);
        Readable.fromWeb(pyRes.body).pipe(out).on('finish', resolve).on('error', reject);
      });
    }
    if (job.cancel) { try { fs.unlinkSync(tmpPath); } catch (_) { /* nothing to clean */ } return false; }
    fs.renameSync(tmpPath, outPath);
    return true;
  };

  if (!lv.length) {
    job.total = 1;
    if (await write(null, '')) job.files = 1;
  } else if (!(packRows && await _dumpPacked(job, {
    level: lv[0], write,
    values: async () => (await _misPost('/sf-bin-report/values',
      { date: day, col_filters: colFilters, search, columns: [lv[0]] })).json(),
  }))) {
    /* Only combinations that OCCUR get a file. Crossing WERKS with FLR blindly would order 20
       files where the data holds 11 - nine of them empty. */
    const combos = (await (await _misPost('/sf-bin-report/values',
      { date: day, col_filters: colFilters, search, columns: lv })).json()).combos || [];
    if (!combos.length) job.errors.push(`${lv.join(' + ')}: no values on this snapshot - nothing written`);
    job.total = combos.length;
    for (const combo of combos) {
      if (job.cancel) break;
      const label = lv.map((l, i) => `${l}=${combo[i]}`).join(', ');
      job.current = label;
      const f = {};
      lv.forEach((l, i) => { f[l] = [combo[i]]; });
      try {
        if (await write(f, lv.map((l, i) => `${_misSafe(l)}_${_misSafe(combo[i])}`).join('__'))) job.files++;
      } catch (e) {
        // One bad value must not abandon the rest; the run ends with the failures listed.
        job.errors.push(`${label}: ${e.message}`.slice(0, 300));
      }
    }
  }

  if (job.cancel) {
    job.status = 'failed';
    job.error = `Stopped by user - ${job.files} file(s) written`;
    return;
  }
  job.status = job.files ? 'done' : 'failed';
  if (!job.files) job.error = job.errors[0] || 'No files written';
  job.current = '';
}

/* The Bin Wise dump, startable without an HTTP request - so the Dump Scheduler can cron it
   exactly as it crons the MIS dump (module.exports.dumps.startBin). Rides the SAME _dumpJobs
   registry as every other dump, so status / cancel / progress / the stall watchdog needed no
   teaching about a new job kind.

   THE SNAPSHOT IS RESOLVED AT FIRE TIME, and a schedule stores no date at all. Same reasoning as
   the MIS dump's date rule: a cron carrying a fixed PUR_DATE would re-dump one frozen snapshot
   forever, and this table currently holds exactly one day - so a nightly schedule pinned to the
   day it was created on would go empty the moment the extract moved on. `date` stays for the
   on-demand button, which writes the snapshot on screen. Absent = whatever MAX(PUR_DATE) is at
   this moment, which _runBinDump's probe resolves.                                               */
function _startBinDumpInternal({ date = null, base, levels = [], colFilters = null,
                                 search = null, format = 'raw', sheetPer = false,
                                 packRows = false } = {}) {
  const _base = String(base || '').trim();
  if (!_base) throw new Error('Folder is required');
  const _levels = (Array.isArray(levels) ? levels : []).map(String).filter(Boolean);
  // Packing needs a split to pack, and means nothing for one workbook of tabs.
  const _pack = !!packRows && _levels.length > 0 && !sheetPer;
  const _cf = (colFilters && typeof colFilters === 'object' && !Array.isArray(colFilters))
    ? colFilters : {};
  const _fmt = format === 'template' ? 'template' : 'raw';

  /* Signature lock, same as the other dumps: an identical run already going hands back its job id
     rather than writing the same files twice. The filters and the split are part of the identity -
     the whole snapshot and the same snapshot filtered to one DC are different files. */
  // sheetPer is part of the identity: eleven csv files and one eleven-tab workbook are different
  // outputs, so sharing a signature would hand the second click the first job's id and write
  // nothing.
  const _sheetPer = !!sheetPer;
  const sig = `bin|${date || 'latest'}|${_fmt}|${_levels.join(',')}|${_base}`
            + `|${JSON.stringify(_cf)}|${String(search || '')}|${_sheetPer ? 'wb' : 'files'}`
            + `|${_pack ? 'pack' : 'each'}`;
  const existing = _dumpLocks.get(sig);
  if (existing) return { jobId: existing };

  const jobId = 'dump_' + Date.now() + '_' + (++_dumpSeq);
  _dumpJobs.set(jobId, { status: 'queued', files: 0, total: 1, error: null, current: '',
                         errors: [], startedAt: Date.now(), sig });
  _dumpLocks.set(sig, jobId);
  _withDumpSlot(() => _runBinDump(jobId, { date, base: _base, levels: _levels,
                                           colFilters: _cf, search, format: _fmt,
                                           sheetPer: _sheetPer, packRows: _pack }), jobId)
    .catch(e => { const j = _dumpJobs.get(jobId); if (j) { j.status = 'failed'; j.error = e.message; } })
    .finally(() => {
      _dumpLocks.delete(sig);
      setTimeout(() => _dumpJobs.delete(jobId), 60 * 60 * 1000);
    });
  return { jobId };   // same shape as every other starter; the scheduler destructures it
}

router.post('/sf-bin-dump-now', asyncHandler(async (req, res) => {
  const { date, base, levels, col_filters, search, format, sheet_per } = req.body || {};
  try {
    res.json(_startBinDumpInternal({ date, base, levels, colFilters: col_filters,
                                     search, format, sheetPer: sheet_per }));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
}));

/* ── DAY WISE SALE & STOCK TREND, written to a folder ─────────────────────────────────────────
   The cron'd twin of the page's Excel / CSV buttons: the LAST-30-DAYS workbook, one block of
   columns per day, at whatever grain the schedule picked.

   NO STORED DATES, and that is the whole reason this kind carries `days` instead of a range. The
   window is resolved on EVERY firing from the latest loaded stock day - the same rule the bin
   dump's latest-snapshot probe follows and the Purchase Plan's rolling weeks follow. A stored
   From/To would freeze a nightly schedule on the day it was created and start writing the same
   thirty columns for ever.

   A SPLIT IS A FILTERED RE-RUN, one file per combination that OCCURS. Crossing the split columns
   blindly would order files that are mostly empty, so the combinations come from the engine's own
   /values - exactly as the bin dump does it. It also keeps the grain honest: ml-engine refuses an
   article-deep grain with nothing narrowing it, and each split file carries its own value as a
   filter, which is why a schedule that splits by store needs no other filter to be legal. */
/* A dump's /params probe or saved-report lookup. mlHttp, not fetch: two day-trend dumps died at
   exactly 301 s on 2026-10-28 with a bare "The operation was aborted due to timeout" while a busy
   ml-engine was slow to answer - fetch cannot wait past 300 s, and its error never named what it was
   waiting on. And a non-2xx THROWS: the lookups used to read an error body as "no reports", so a
   Snowflake login failure on 2026-10-29 was filed as "report deleted or renamed". */
const DUMP_PARAMS_TIMEOUT_MS = 900_000;
async function _dumpGetJson(path, timeoutMs = DUMP_PARAMS_TIMEOUT_MS) {
  let r;
  try {
    r = await getJson(`${_DATAV2_ML()}${path}`, { totalMs: timeoutMs });
  } catch (e) {
    throw new Error(_errText.describeFetchFailure(
      e, `ml-engine ${path} at ${_DATAV2_ML()}`, timeoutMs));
  }
  if (!r.ok) throw new Error(_errText.describeBadResponse(r.status, r.text(), `ml-engine ${path}`));
  return r.json();
}
const _dumpParams = (path) => _dumpGetJson(path);
const _dumpReportDef = async (defsPath, slug) =>
  ((await _dumpGetJson(`${defsPath}?slugs=${encodeURIComponent(slug)}`, 120_000)).reports || [])[0];

/* THE DAY TREND LEVEL SPLIT IN ONE QUERY. ml-engine's /sf-day-trend/export-split runs the window's
   sale x stock build ONCE, ordered by the split columns, and sends every combination's finished file
   back in a single response - per file a JSON line {values, rows, size, error} and then exactly
   `size` bytes. This reads that stream straight to disk.

   WHY. The split used to call /export once per combination, each call rebuilding the whole window
   to keep one store's rows - 454 exports a week, ~15 credits on AKS_WH_L (Nov-2026 review).

   Every file is staged as .part and renamed only once the whole response has landed, so a break
   part-way leaves nothing behind - and THROWS, so the caller falls back to the per-combination
   path. Filenames are the per-combination path's own: the values are spelled as /values spells them.
   A combination that only meas_conds would empty gets no file, where the old path wrote a
   header-only one. Returns the number of files written. */
async function _dayTrendSliceExport(job, { body, ext, head, from, to, levels, outDir }) {
  const fs = require('fs');
  const path = require('path');
  const r = await postStream(`${_DATAV2_ML()}/sf-day-trend/export-split?fmt=${ext}`,
                             { ...body, split_by: levels }, { totalMs: MIS_POST_TIMEOUT_MS });
  if (!r.ok) throw new Error(await _mlBad(r, 'ml-engine /sf-day-trend/export-split'));

  const staged = [];                      // [{ tmp, final }]
  let metaBufs = [], want = -1, out = null, outErr = null, cur = null, written = 0;
  const write = (buf) => new Promise((resolve, reject) => {
    if (outErr) return reject(outErr);
    if (out.write(buf)) resolve(); else out.once('drain', resolve);
  });
  const closeOut = () => new Promise((resolve) => {
    if (!out) return resolve();
    const o = out; out = null; o.end(resolve);
  });
  const discard = () => {
    for (const { tmp } of staged) { try { fs.unlinkSync(tmp); } catch (_) { /* gone */ } }
  };
  const begin = async (meta) => {
    const vals = meta.values || [];
    const label = levels.map((l, i) => `${l}=${vals[i]}`).join(', ');
    job.current = label;
    if (meta.error) { job.errors.push(`${label}: ${meta.error}`.slice(0, 300)); return; }
    const suffix = levels.map((l, i) => `${_misSafe(l)}_${_misSafe(vals[i])}`).join('__');
    const final = path.join(outDir, `${head}_${from}_to_${to}__${suffix}.${ext}`);
    const tmp = `${final}.part`;
    staged.push({ tmp, final });
    job.total = staged.length;
    out = fs.createWriteStream(tmp);
    out.on('error', (e) => { outErr = e; });
  };

  try {
    for await (let chunk of r.stream) {
      if (job.cancel) break;
      while (chunk.length) {
        if (want < 0) {                                   // reading a header line
          const nl = chunk.indexOf(0x0A);
          if (nl < 0) { metaBufs.push(Buffer.from(chunk)); chunk = chunk.subarray(chunk.length); break; }
          const line = Buffer.concat([...metaBufs, chunk.subarray(0, nl)]).toString('utf8');
          metaBufs = [];
          chunk = chunk.subarray(nl + 1);
          cur = JSON.parse(line);
          want = Number(cur.size) || 0;
          await begin(cur);
          if (!want) { await closeOut(); want = -1; }
        } else {                                          // reading a file body
          const take = chunk.subarray(0, want);
          if (out) await write(take);
          want -= take.length;
          chunk = chunk.subarray(take.length);
          if (!want) { await closeOut(); want = -1; }
        }
      }
      if (outErr) throw outErr;
    }
    await closeOut();
    if (outErr) throw outErr;
    if (!job.cancel && (want >= 0 || metaBufs.length)) {
      throw new Error('the response ended part-way through a file');
    }
  } catch (e) {
    if (out) { try { out.destroy(); } catch (_) { /* closing anyway */ } }
    try { r.stream.destroy(); } catch (_) { /* already ended */ }
    discard();
    throw new Error(`single-pass Day Trend split failed (${_errText.explainError(e)})`);
  }
  if (job.cancel) { try { r.stream.destroy(); } catch (_) { /* ended */ } discard(); return 0; }
  for (const { tmp, final } of staged) { fs.renameSync(tmp, final); written++; }
  return written;
}

async function _runDayTrendDump(jobId, { base, days, groupBy, stockTags, measures,
                                         colFilters, levels, format, reportSlug,
                                         packRows = false }) {
  const job = _dumpJobs.get(jobId);
  const fs = require('fs');
  const path = require('path');

  job.status = 'running';
  job.current = 'resolving the latest loaded day';

  const outDir = path.join(base, _dateStamp());
  _ensureOutDir(outDir);

  /* One probe, and it does two jobs: it resolves "the latest loaded stock day" for the window and
     the filenames, and it proves the engine answers before a single file is opened. */
  // A GET, so it goes through the same fetch the export does rather than _misPost - there is no
  // body to send and /params is a read.
  const params = await _dumpParams('/sf-day-trend/params');
  const to = params.latest;
  if (!to) {
    job.status = 'failed';
    job.error = 'No stock day is loaded - nothing to trend';
    return;
  }
  /* A SAVED DAY WISE TREND REPORT, read now rather than when the schedule was made, so an edit to
     the report changes the next dump. Its saved filters are ANDed with the schedule's own. */
  let rep = null;
  if (reportSlug) {
    job.current = `reading report ${reportSlug}`;
    rep = await _dumpReportDef('/sf-day-trend-report/defs', reportSlug);
    if (!rep) {
      job.status = 'failed';
      job.error = `No Day Wise Trend Report '${reportSlug}' - it was deleted or renamed`;
      return;
    }
    const d = rep.definition || {};
    days = d.days || days;
    groupBy = d.group_by || [];
    stockTags = d.stock_tags || [];
    measures = d.measures || [];
    colFilters = { ...(colFilters || {}), ...(d.filters || {}) };
  }
  /* A MONTH report (definition.period = 'month') dumps one block per calendar month: the latest
     loaded day's month, to date, and the N-1 months before it - from the 1st of the oldest. */
  const period = rep && (rep.definition || {}).period === 'month' ? 'month' : 'day';
  let from;
  if (period === 'month') {
    const n = Math.max(1, Math.min(parseInt((rep.definition || {}).months, 10) || 3, (params.maxMonths || 18) + 1));
    const [y, m] = to.split('-').map(Number);
    const t = y * 12 + (m - 1) - (n - 1);
    from = `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, '0')}-01`;
  } else {
    /* "Last N days" = To - N, as Excel subtracts dates: 30 reads 31 days (ml-engine DEFAULT_DAYS). */
    const n = Math.max(1, Math.min(parseInt(days, 10) || 30, (params.maxDays || 31) - 1));
    from = new Date(Date.parse(to) - n * 864e5).toISOString().slice(0, 10);
  }
  const ext = format === 'csv' ? 'csv' : 'xlsx';

  const scope = { period, from_date: from, to_date: to,
                  group_by: (groupBy || []).length ? groupBy : null,
                  stock_tags: (stockTags || []).length ? stockTags : null,
                  measures: (measures || []).length ? measures : null };
  if (rep) {
    const d = rep.definition || {};
    scope.v2r_plants = (d.v2r_plants || []).length ? d.v2r_plants : null;
    scope.store_only = !!d.store_only;
    scope.stock_total = d.stock_total || 'add';
    if ((d.dim_filters || []).length) scope.dim_conds = d.dim_filters;
    if ((d.col_filters || []).length) scope.meas_conds = d.col_filters;
  }
  const lv = (levels || []).filter(Boolean);

  const write = async (extraFilters, suffix) => {
    const body = { ...scope,
                   filters: { ...(colFilters || {}), ...(extraFilters || {}) } };
    if (!Object.keys(body.filters).length) body.filters = null;
    const head = _fileHead(job, rep ? _misSafe(rep.slug.toUpperCase()) : 'DAY_WISE_SALE_STOCK_TREND');
    const stem = `${head}_${from}_to_${to}${suffix ? `__${suffix}` : ''}`;
    const outPath = path.join(outDir, `${stem}.${ext}`);
    /* Staged then renamed INSIDE the destination directory: a reader watching the share must never
       see a half-written file, and a rename across volumes fails with EXDEV. */
    const tmpPath = `${outPath}.part`;
    /* mlHttp, not fetch (_misPost): the export sends no headers until Snowflake has answered, and a
       store x MAJ_CAT window over the estate takes longer than fetch's fixed 5-minute headers
       timeout - the run failed at 5m10s with UND_ERR_HEADERS_TIMEOUT while the query kept going. */
    const pyRes = await postStream(`${_DATAV2_ML()}/sf-day-trend/export?fmt=${ext}`, body,
                                   { totalMs: MIS_POST_TIMEOUT_MS });
    if (!pyRes.ok) throw new Error(await _mlBad(pyRes, 'ml-engine /sf-day-trend/export'));
    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(tmpPath);
      pyRes.stream.pipe(out).on('finish', resolve).on('error', reject);
    });
    if (job.cancel) { try { fs.unlinkSync(tmpPath); } catch (_) { /* nothing to clean */ } return false; }
    fs.renameSync(tmpPath, outPath);
    return true;
  };

  if (!lv.length) {
    job.total = 1;
    job.current = `${from} .. ${to}`;
    if (await write(null, '')) job.files = 1;
  } else if (!(packRows && await _dumpPacked(job, {
    level: lv[0], write,
    values: async () => (await _misPost('/sf-day-trend/values',
      { period, from_date: from, to_date: to, columns: [lv[0]], filters: colFilters,
        dim_conds: scope.dim_conds || null,
        // The sheet's grain, so each value's count is the ROWS it becomes ([] = default grain),
        // not the store x article x day fact lines behind them (61M for SEG=GM).
        group_by: scope.group_by || [] })).json(),
  }))) {
    /* Cheap path first: ONE build, every combination's file cut from it (_dayTrendSliceExport).
       Any failure discards what it staged and falls through to the per-combination loop below,
       so the worst case is the old cost, never a missing dump. */
    let sliced = false;
    try {
      const body = { ...scope, filters: Object.keys(colFilters || {}).length ? colFilters : null };
      const head = _fileHead(job, rep ? _misSafe(rep.slug.toUpperCase()) : 'DAY_WISE_SALE_STOCK_TREND');
      const n = await _dayTrendSliceExport(job, { body, ext, head, from, to, levels: lv, outDir });
      job.files += n;
      sliced = true;
      if (!n && !job.cancel && !job.errors.length) {
        job.errors.push(`${lv.join(' + ')}: no values in this window - nothing written`);
      }
    } catch (e) {
      job.errors.push(`${e.message} - fell back to one export per value`.slice(0, 300));
      job.files = 0;
    }
    /* Only combinations that OCCUR get a file - see the note at the top. The counts come back with
       them, so a slice with no rows is reported rather than written as an empty sheet. */
    const v = sliced || job.cancel ? { combos: [] } : await (await _misPost('/sf-day-trend/values',
      { period, from_date: from, to_date: to, columns: lv, filters: colFilters,
        dim_conds: scope.dim_conds || null })).json();
    const combos = v.combos || [];
    if (!sliced && !job.cancel && !combos.length) job.errors.push(`${lv.join(' + ')}: no values in this window - nothing written`);
    if (!sliced) job.total = combos.length;
    for (const combo of combos) {
      if (job.cancel) break;
      const label = lv.map((l, i) => `${l}=${combo[i]}`).join(', ');
      job.current = label;
      const f = {};
      lv.forEach((l, i) => { f[l] = [combo[i]]; });
      try {
        if (await write(f, lv.map((l, i) => `${_misSafe(l)}_${_misSafe(combo[i])}`).join('__'))) job.files++;
      } catch (e) {
        // One bad value must not abandon the rest; the run ends with the failures listed.
        job.errors.push(`${label}: ${e.message}`.slice(0, 300));
      }
    }
  }

  if (job.cancel) {
    job.status = 'failed';
    job.error = `Stopped by user - ${job.files} file(s) written`;
    return;
  }
  job.status = job.files ? 'done' : 'failed';
  if (!job.files) job.error = job.errors[0] || 'No files written';
  job.current = '';
}

/* Startable without an HTTP request, so the Dump Scheduler can cron it exactly as it crons the bin
   and MIS dumps. Rides the SAME _dumpJobs registry, so status / cancel / progress / the stall
   watchdog need no special case. */
function _startDayTrendDumpInternal({ base, days = 30, groupBy = [], stockTags = [], measures = [],
                                      colFilters = null, levels = [], format = 'xlsx',
                                      reportSlug = '', packRows = false } = {}) {
  const _base = String(base || '').trim();
  if (!_base) throw new Error('Folder is required');
  const _lv = (Array.isArray(levels) ? levels : []).map(String).filter(Boolean);
  const _pack = !!packRows && _lv.length > 0;
  const _cf = (colFilters && typeof colFilters === 'object' && !Array.isArray(colFilters))
    ? colFilters : {};
  const _fmt = format === 'csv' ? 'csv' : 'xlsx';
  const _days = Math.max(1, Math.min(parseInt(days, 10) || 30, 31));
  const _gb = (Array.isArray(groupBy) ? groupBy : []).map(String).filter(Boolean);
  const _tg = (Array.isArray(stockTags) ? stockTags : []).map(String).filter(Boolean);
  const _ms = (Array.isArray(measures) ? measures : []).map(String).filter(Boolean);

  /* Signature lock, same as every other dump here: an identical run already going hands back its
     job id rather than writing the same files twice. The GRAIN, the tags and the measures are part
     of the identity - the same window at store x variant and at category are different files. The
     window itself is NOT, because it is resolved at run time from the latest loaded day: two runs
     started a minute apart are the same dump. */
  const _rs = String(reportSlug || '').trim().toLowerCase();
  const sig = `daytrend|${_rs}|${_days}|${_fmt}|${_gb.join(',')}|${_tg.join(',')}|${_ms.join(',')}`
            + `|${_lv.join(',')}|${_base}|${JSON.stringify(_cf)}|${_pack ? 'pack' : 'each'}`;
  const existing = _dumpLocks.get(sig);
  if (existing) return { jobId: existing };

  const jobId = 'dump_' + Date.now() + '_' + (++_dumpSeq);
  _dumpJobs.set(jobId, { status: 'queued', files: 0, total: 1, error: null, current: '',
                         errors: [], startedAt: Date.now(), sig });
  _dumpLocks.set(sig, jobId);
  _withDumpSlot(() => _runDayTrendDump(jobId, {
    base: _base, days: _days, groupBy: _gb, stockTags: _tg, measures: _ms,
    colFilters: _cf, levels: _lv, format: _fmt, reportSlug: _rs, packRows: _pack,
  }), jobId)
    .catch(e => { const j = _dumpJobs.get(jobId); if (j) { j.status = 'failed'; j.error = e.message; } })
    .finally(() => {
      _dumpLocks.delete(sig);
      setTimeout(() => _dumpJobs.delete(jobId), 60 * 60 * 1000);
    });
  return { jobId };   // same shape as every other starter; the scheduler destructures it
}

router.post('/sf-day-trend-dump-now', asyncHandler(async (req, res) => {
  const { base, days, group_by, stock_tags, measures, col_filters, levels, format, report_slug } = req.body || {};
  try {
    res.json(_startDayTrendDumpInternal({ base, days, groupBy: group_by, stockTags: stock_tags,
                                          measures, colFilters: col_filters, levels, format,
                                          reportSlug: report_slug }));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
}));

/* ── TNA REPORT, written to a folder ──────────────────────────────────────────────────────────
   The cron'd twin of the TNA page's Excel / CSV buttons: the SRM Time-and-Action extract at
   whatever grain the schedule picked, with whichever stage blocks it wants.

   NO DATES AT ALL, and unlike the day-wise trend that is not a resolved window - it is the shape
   of the source. SRM_TNA_REPORT is a SNAPSHOT of what is pending right now, replaced wholesale
   each load, so "the current TNA position" is the whole table and a stored range would only ever
   narrow it to a slice that ages. A schedule that wants a slice says so with a filter, which the
   form offers on any of the 30 dimensions.

   THE FILENAME CARRIES THE LOAD STAMP, not the run time. Two runs of a nightly schedule between
   two loads are the same snapshot, and naming them by the moment they ran would file the same
   numbers twice under two names; naming them by the load says which extract they are.

   A SPLIT IS A FILTERED RE-RUN, one file per combination that OCCURS - the combinations come from
   the engine's own /values, exactly as the bin and day-trend dumps do it, so a split never orders
   files for combinations that hold nothing. */
async function _runTnaDump(jobId, { base, groupBy, measures, stages, stageCols,
                                    colFilters, levels, format, reportSlug, packRows = false }) {
  const job = _dumpJobs.get(jobId);
  const fs = require('fs');
  const path = require('path');

  job.status = 'running';
  job.current = 'checking what is loaded';

  const outDir = path.join(base, _dateStamp());
  _ensureOutDir(outDir);

  /* One probe, two jobs: it stamps the files with the extract's own load date, and it proves the
     engine answers before a single file is opened. A GET, like the day trend's - there is no body
     to send and /params is a read. */
  const params = await _dumpParams('/sf-tna/params');
  const loaded = String(params?.stats?.loadedAt || '').slice(0, 10);
  if (!params?.stats?.rows) {
    job.status = 'failed';
    job.error = 'The TNA extract is empty - nothing to dump';
    return;
  }
  const stamp = loaded || _dateStamp();
  const ext = format === 'csv' ? 'csv' : 'xlsx';

  let scope = { group_by: (groupBy || []).length ? groupBy : null,
                measures: (measures || []).length ? measures : null,
                stages: (stages || []).length ? stages : null,
                stage_cols: (stageCols || []).length ? stageCols : null,
                // Explicitly no range: the snapshot IS the scope. See the note above.
                from_date: null, to_date: null };
  /* A SAVED TNA REPORT (/sf-mis-tna-reports), read now rather than when the schedule was made, so
     an edit to the report changes the next dump. It brings its whole scope - grain, measures,
     stages, conditions, search and its date window, which ml-engine resolves to two dates today -
     and its saved filters are ANDed with the schedule's own. */
  let rep = null;
  if (reportSlug) {
    job.current = `reading report ${reportSlug}`;
    rep = await _dumpReportDef('/sf-tna-report/defs', reportSlug);
    if (!rep) {
      job.status = 'failed';
      job.error = `No TNA Report '${reportSlug}' - it was deleted or renamed`;
      return;
    }
    const q = rep.request || {};
    scope = { group_by: q.group_by, measures: q.measures, stages: q.stages,
              stage_cols: q.stage_cols, conditions: q.conditions, search: q.search,
              date_basis: q.date_basis, from_date: q.from_date, to_date: q.to_date };
    colFilters = { ...(colFilters || {}), ...(q.filters || {}) };
  }
  const lv = (levels || []).filter(Boolean);

  const write = async (extraFilters, suffix) => {
    const body = { ...scope, filters: { ...(colFilters || {}), ...(extraFilters || {}) } };
    if (!Object.keys(body.filters).length) body.filters = null;
    const head = _fileHead(job, rep ? _misSafe(rep.slug.toUpperCase()) : 'TNA_REPORT');
    const stem = `${head}_${stamp}${suffix ? `__${suffix}` : ''}`;
    const outPath = path.join(outDir, `${stem}.${ext}`);
    /* Staged then renamed INSIDE the destination directory: a reader watching the share must never
       see a half-written file, and a rename across volumes fails with EXDEV. */
    const tmpPath = `${outPath}.part`;
    const pyRes = await _misPost(`/sf-tna/export?fmt=${ext}`, body);
    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(tmpPath);
      Readable.fromWeb(pyRes.body).pipe(out).on('finish', resolve).on('error', reject);
    });
    if (job.cancel) { try { fs.unlinkSync(tmpPath); } catch (_) { /* nothing to clean */ } return false; }
    fs.renameSync(tmpPath, outPath);
    return true;
  };

  if (!lv.length) {
    job.total = 1;
    job.current = `the whole extract as at ${stamp}`;
    if (await write(null, '')) job.files = 1;
  } else if (!(packRows && await _dumpPacked(job, {
    level: lv[0], write,
    values: async () => (await _misPost('/sf-tna/values',
      { columns: [lv[0]], filters: colFilters, date_basis: scope.date_basis,
        from_date: scope.from_date, to_date: scope.to_date, search: scope.search,
        // The sheet's grain, so each value's count is the rows it becomes ([] = the PO line).
        group_by: scope.group_by || [] })).json(),
  }))) {
    /* Only combinations that OCCUR get a file - see the note at the top. The counts come back with
       them, so a slice with no lines is reported rather than written as an empty sheet. */
    const v = await (await _misPost('/sf-tna/values',
      { columns: lv, filters: colFilters, date_basis: scope.date_basis, from_date: scope.from_date,
        to_date: scope.to_date, search: scope.search })).json();
    const combos = v.combos || [];
    if (!combos.length) job.errors.push(`${lv.join(' + ')}: no values in the extract - nothing written`);
    job.total = combos.length;
    for (const combo of combos) {
      if (job.cancel) break;
      const label = lv.map((l, i) => `${l}=${combo[i]}`).join(', ');
      job.current = label;
      const f = {};
      lv.forEach((l, i) => { f[l] = [combo[i]]; });
      try {
        if (await write(f, lv.map((l, i) => `${_misSafe(l)}_${_misSafe(combo[i])}`).join('__'))) job.files++;
      } catch (e) {
        // One bad value must not abandon the rest; the run ends with the failures listed.
        job.errors.push(`${label}: ${e.message}`.slice(0, 300));
      }
    }
  }

  if (job.cancel) {
    job.status = 'failed';
    job.error = `Stopped by user - ${job.files} file(s) written`;
    return;
  }
  job.status = job.files ? 'done' : 'failed';
  if (!job.files) job.error = job.errors[0] || 'No files written';
  job.current = '';
}

/* Startable without an HTTP request, so the Dump Scheduler can cron it exactly as it crons the
   bin, MIS and day-trend dumps. Rides the SAME _dumpJobs registry, so status / cancel / progress /
   the stall watchdog need no special case. */
function _startTnaDumpInternal({ base, groupBy = [], measures = [], stages = [], stageCols = [],
                                 colFilters = null, levels = [], format = 'xlsx',
                                 reportSlug = '', packRows = false } = {}) {
  const _base = String(base || '').trim();
  if (!_base) throw new Error('Folder is required');
  const _lv = (Array.isArray(levels) ? levels : []).map(String).filter(Boolean);
  const _pack = !!packRows && _lv.length > 0;
  const _cf = (colFilters && typeof colFilters === 'object' && !Array.isArray(colFilters))
    ? colFilters : {};
  const _fmt = format === 'csv' ? 'csv' : 'xlsx';
  const _gb = (Array.isArray(groupBy) ? groupBy : []).map(String).filter(Boolean);
  const _ms = (Array.isArray(measures) ? measures : []).map(String).filter(Boolean);
  const _st = (Array.isArray(stages) ? stages : []).map(String).filter(Boolean);
  const _sc = (Array.isArray(stageCols) ? stageCols : []).map(String).filter(Boolean);

  /* Signature lock, same as every other dump here: an identical run already going hands back its
     job id rather than writing the same files twice. Everything that changes the OUTPUT is in it -
     the grain, the measures, the stages and what each stage block holds. There is no window to
     include, because this kind has none. */
  const _rs = /^[a-z0-9][a-z0-9-]{1,60}$/.test(String(reportSlug || '').trim().toLowerCase())
    ? String(reportSlug).trim().toLowerCase() : '';
  const sig = `tna|${_fmt}|${_gb.join(',')}|${_ms.join(',')}|${_st.join(',')}|${_sc.join(',')}`
            + `|${_lv.join(',')}|${_base}|${JSON.stringify(_cf)}|${_rs}|${_pack ? 'pack' : 'each'}`;
  const existing = _dumpLocks.get(sig);
  if (existing) return { jobId: existing };

  const jobId = 'dump_' + Date.now() + '_' + (++_dumpSeq);
  _dumpJobs.set(jobId, { status: 'queued', files: 0, total: 1, error: null, current: '',
                         errors: [], startedAt: Date.now(), sig });
  _dumpLocks.set(sig, jobId);
  _withDumpSlot(() => _runTnaDump(jobId, {
    base: _base, groupBy: _gb, measures: _ms, stages: _st, stageCols: _sc,
    colFilters: _cf, levels: _lv, format: _fmt, reportSlug: _rs, packRows: _pack,
  }), jobId)
    .catch(e => { const j = _dumpJobs.get(jobId); if (j) { j.status = 'failed'; j.error = e.message; } })
    .finally(() => {
      _dumpLocks.delete(sig);
      setTimeout(() => _dumpJobs.delete(jobId), 60 * 60 * 1000);
    });
  return { jobId };   // same shape as every other starter; the scheduler destructures it
}

router.post('/sf-tna-dump-now', asyncHandler(async (req, res) => {
  const { base, group_by, measures, stages, stage_cols, col_filters, levels, format,
          report_slug } = req.body || {};
  try {
    res.json(_startTnaDumpInternal({ base, groupBy: group_by, measures, stages,
                                     stageCols: stage_cols, colFilters: col_filters,
                                     levels, format, reportSlug: report_slug }));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
}));

/* -- VARIANT ARTICLE PO PENDING / PO VARIANT REPORT dumps -------------------------------------------
   A SAVED report of either PO family written to a folder - the cron'd twin of that page's Excel / CSV
   buttons (2026-10-27, user: "add in dump scheduler as well", then the same for PO Variant Reports):

     pend  PO Pending Report   /sf-mis-var-po-pend-reports   ml-engine sf_var_po_pend(_report).py
     po    PO Variant Report   /sf-mis-var-po-reports        ml-engine sf_var_po(_report).py

   The two engines share the request contract this needs (filters, to_date, search; /values by
   `dim`; /export?fmt=), so ONE runner serves both - only the paths differ. The report is read at
   THIS firing, so an edit to it changes the next dump, and a report saved without dates runs at IST
   today - CM and the delivery-month blocks (or the TD / MTD / YTD windows) follow the calendar.

   THE FILENAME CARRIES THE TO DATE the engine resolved: the sheet IS "pending as at the load,
   raised by the To date", and two firings on one day are the same sheet.

   A SPLIT is one column (user: single split) and a filtered re-run per value the engine's /values
   lists for the report's filters. PO Pending lists only its own pending lines; PO Variant lists
   every line up to the To date, so a split there may write a sheet with no rows for a value outside
   the report's window. */
const _VPO_DUMP = {
  pend: { eng: '/sf-var-po-pend', defs: '/sf-var-po-pend-report', label: 'PO Pending Report',
          tag: 'varpopend' },
  po:   { eng: '/sf-var-po', defs: '/sf-var-po-report', label: 'PO Variant Report', tag: 'varpo' },
};

async function _runVarPoReportDump(jobId, { kind, base, reportSlug, level, format,
                                            levelValues = null, packRows = false }) {
  const job = _dumpJobs.get(jobId);
  const K = _VPO_DUMP[kind];
  const fs = require('fs');
  const path = require('path');

  job.status = 'running';
  job.current = 'checking what is loaded';
  const outDir = path.join(base, _dateStamp());
  _ensureOutDir(outDir);

  if (kind === 'pend') {
    const params = await _dumpParams(`${K.eng}/params`);
    if (!params?.openLines) {
      job.status = 'failed';
      job.error = 'GOLD.VW_PO_PENDING_DAILY_SNAP has no pending PO line - check Snowflake task GOLD.TASK_PO_PENDING_DAILY_SNAP';
      return;
    }
  }

  job.current = `reading report ${reportSlug}`;
  const rep = await _dumpReportDef(`${K.defs}/defs`, reportSlug);
  if (!rep) {
    job.status = 'failed';
    job.error = `No ${K.label} '${reportSlug}' - it was deleted or renamed`;
    return;
  }
  const q = { ...(rep.request || {}) };
  /* The split column's picked values (STORE: HA10, HB05 ...) narrow the whole dump, ANDed onto the
     report's own filters exactly like a filter would - so the split plan, packing included, only
     ever sees these values. Nothing picked = every value. */
  const picked = (level && levelValues && Array.isArray(levelValues[level])) ? levelValues[level] : [];
  if (picked.length) q.filters = { ...(q.filters || {}), [level]: picked };
  /* The To date as the engine would default it, so the file says which sheet it is. PO Variant
     defaults to IST YESTERDAY (sf_var_po._anchor): the snapshot is taken at 02:15 IST, so today's
     POs are never in it and a today anchor dumped TD PO RAISED blank (user 2026-11-12). PO Pending
     keeps IST today - its own default. */
  const istDay = (back) => new Date(Date.now() + 5.5 * 3600e3 - back * 86400e3).toISOString().slice(0, 10);
  const toDate = q.to_date || istDay(kind === 'po' ? 1 : 0);
  const scope = { ...q, to_date: toDate };
  const ext = format === 'csv' ? 'csv' : 'xlsx';

  const write = async (extraFilters, suffix) => {
    const filters = { ...(q.filters || {}), ...(extraFilters || {}) };
    const body = { ...scope, filters: Object.keys(filters).length ? filters : null };
    const head = _fileHead(job, _misSafe(rep.slug.toUpperCase()));
    const stem = `${head}_${toDate}${suffix ? `__${suffix}` : ''}`;
    const outPath = path.join(outDir, `${stem}.${ext}`);
    // Staged then renamed inside the destination: a reader must never see a half-written file.
    const tmpPath = `${outPath}.part`;
    const pyRes = await _misPost(`${K.eng}/export?fmt=${ext}`, body);
    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(tmpPath);
      Readable.fromWeb(pyRes.body).pipe(out).on('finish', resolve).on('error', reject);
    });
    if (job.cancel) { try { fs.unlinkSync(tmpPath); } catch (_) { /* nothing to clean */ } return false; }
    fs.renameSync(tmpPath, outPath);
    return true;
  };

  if (!level) {
    job.total = 1;
    job.current = `${rep.name} as at ${toDate}`;
    if (await write(null, '')) job.files = 1;
  } else if (!(packRows && await _dumpPacked(job, {
    level, write,
    // `columns` (not `dim`): the combinations WITH their row counts, under every filter - the
    // split column's own picked values included.
    values: async () => (await _misPost(`${K.eng}/values`,
      { columns: [level], filters: q.filters || null, to_date: toDate,
        from_date: q.from_date || null, months: q.months ?? null,
        // Count the ROWS each value becomes on the report's sheet (its own Group by), not the PO
        // lines behind them - lines would overstate it and pack every value alone.
        group_by: q.group_by ?? null, count_grain: true })).json(),
  }))) {
    // Each engine ignores the field it does not have (months / from_date).
    const v = await (await _misPost(`${K.eng}/values`,
      { dim: level, filters: q.filters || null, to_date: toDate, from_date: q.from_date || null,
        months: q.months ?? null, search: q.search || null })).json();
    if (v.truncated) {
      job.status = 'failed';
      job.error = `${level} has more than ${v.cap} values in this report - split on a coarser column`;
      return;
    }
    /* A filter panel's list leaves out its OWN column's filter (so a pick can be widened), which
       would hand back every value of the split column - keep only the picked ones. */
    const vals = (v.values || []).filter(x => !picked.length || picked.includes(x));
    if (!vals.length) job.errors.push(`${level}: no values in the report - nothing written`);
    job.total = vals.length;
    for (const val of vals) {
      if (job.cancel) break;
      job.current = `${level}=${val}`;
      try {
        if (await write({ [level]: [val] }, `${_misSafe(level)}_${_misSafe(val)}`)) job.files++;
      } catch (e) {
        // One bad value must not abandon the rest; the run ends with the failures listed.
        job.errors.push(`${level}=${val}: ${e.message}`.slice(0, 300));
      }
    }
  }

  if (job.cancel) {
    job.status = 'failed';
    job.error = `Stopped by user - ${job.files} file(s) written`;
    return;
  }
  job.status = job.files ? 'done' : 'failed';
  if (!job.files) job.error = job.errors[0] || 'No files written';
  job.current = '';
}

/* Startable without an HTTP request, so the Dump Scheduler can cron it. Rides the SAME _dumpJobs
   registry, so status / cancel / progress / the stall watchdog need no special case. */
function _startVarPoReportDumpInternal(kind, { base, reportSlug = '', level = '', format = 'xlsx',
                                               levelValues = null, packRows = false } = {}) {
  const K = _VPO_DUMP[kind];
  if (!K) throw new Error(`Unknown PO report kind '${kind}'`);
  const _base = String(base || '').trim();
  if (!_base) throw new Error('Folder is required');
  const _rs = String(reportSlug || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{1,60}$/.test(_rs)) throw new Error(`Pick a saved ${K.label}`);
  const _lv = String(level || '').trim().toUpperCase();
  const _fmt = format === 'csv' ? 'csv' : 'xlsx';
  const _pack = !!packRows && !!_lv;
  // Only the CURRENT split column's values; a list left from another column would narrow invisibly.
  const _vals = _lv && levelValues && typeof levelValues === 'object' && Array.isArray(levelValues[_lv])
    ? levelValues[_lv].map(String).filter(Boolean) : [];
  const _lvv = _vals.length ? { [_lv]: _vals } : null;

  const sig = `${K.tag}|${_fmt}|${_rs}|${_lv}|${_base}|${JSON.stringify(_lvv || {})}`
            + `|${_pack ? 'pack' : 'each'}`;
  const existing = _dumpLocks.get(sig);
  if (existing) return { jobId: existing };

  const jobId = 'dump_' + Date.now() + '_' + (++_dumpSeq);
  _dumpJobs.set(jobId, { status: 'queued', files: 0, total: 1, error: null, current: '',
                         errors: [], startedAt: Date.now(), sig });
  _dumpLocks.set(sig, jobId);
  _withDumpSlot(() => _runVarPoReportDump(jobId, {
    kind, base: _base, reportSlug: _rs, level: _lv, format: _fmt,
    levelValues: _lvv, packRows: _pack,
  }), jobId)
    .catch(e => { const j = _dumpJobs.get(jobId); if (j) { j.status = 'failed'; j.error = e.message; } })
    .finally(() => {
      _dumpLocks.delete(sig);
      setTimeout(() => _dumpJobs.delete(jobId), 60 * 60 * 1000);
    });
  return { jobId };
}

/* -- SCM REPORT dump ---------------------------------------------------------------------------
   Any one of the seven SCM views (db-scripts/387) written to a folder — the cron'd twin of the SCM
   Report page's Excel / CSV buttons.

   ONE RUNNER FOR ALL SEVEN, and `report` is a field rather than seven view kinds, because the
   seven are the same shape: a flat view, a tick-list of dimensions, a search box and an anchor.
   ml-engine's REPORTS map owns what differs (the columns, the filters, which anchor), so this side
   validates the report NAME against the engine's own catalogue and nothing else — a copy of seven
   column lists here would drift the first time a view gained a column.

   NO STORED DATES, EVER, and the anchor kind decides what that means:

     run    (PRD, inbound in-transit) the LATEST run loaded, resolved by ml-engine on this firing.
            A schedule holding 20260921 would re-dump that one day for ever.
     date   (scanning, HU clearance, Wazirpur) the report's own trailing window, ending at the
            view's MAX(date) rather than at today — which is what keeps the scanning report from
            dumping thirty empty columns while BRONZE.ZWM_HU_BIN is stalled.
     none   (V01 stock, picking vs pending) the current position, whole.

   In all three cases the dump sends no dates at all and lets _where() in sf_scm.py resolve them,
   so the page and the schedule can never disagree about what "now" is.

   THE FILENAME CARRIES THE ANCHOR, not the run time: ml-engine stamps the stem with the run or the
   window (V_PRD_REPORT_20260921), so two firings of a nightly schedule between two loads file the
   same numbers under the same name instead of twice under two.

   A SPLIT IS A FILTERED RE-RUN, one file per combination that OCCURS — the combinations come from
   the engine's own /values, exactly as the bin, day-trend and TNA dumps do it, so a split never
   orders files for combinations that hold nothing. */
async function _runScmDump(jobId, { report, base, columns, colFilters, search, levels, format,
                                    packRows = false }) {
  const job = _dumpJobs.get(jobId);
  const fs = require('fs');
  const path = require('path');

  job.status = 'running';
  job.current = 'checking what is loaded';

  const outDir = path.join(base, _dateStamp());
  _ensureOutDir(outDir);

  /* One probe, three jobs: it proves the engine answers before a file is opened, it gives the
     report's LABEL for the progress line, and its row count says whether the view holds anything
     at all. A GET, like the TNA and day-trend probes — /params is a read with no body. */
  const params = await (await fetch(
    `${_DATAV2_ML()}/sf-scm/params?report=${encodeURIComponent(report)}`,
    { signal: AbortSignal.timeout(300_000) })).json();
  if (params && params.detail) throw new Error(String(params.detail));
  if (!params || !params.stats || !params.stats.rows) {
    job.status = 'failed';
    job.error = `${params?.label || report} is empty - nothing to dump`;
    return;
  }
  const label = params.label || report;
  const view = params.table ? String(params.table).split('.').pop() : report.toUpperCase();
  const ext = format === 'xlsx' ? 'xlsx' : 'csv';

  /* NO from/to and NO runDate. Every anchor is resolved by ml-engine at read time — see the note
     at the top of this block for why a stored one would be wrong for all three kinds. */
  const scope = { report, columns: (columns || []).length ? columns : null,
                  search: search || null };
  const lv = (levels || []).filter(Boolean);

  const write = async (extraFilters, suffix) => {
    const body = { ...scope, col_filters: { ...(colFilters || {}), ...(extraFilters || {}) } };
    if (!Object.keys(body.col_filters).length) body.col_filters = null;
    const pyRes = await _misPost(`/sf-scm/export?fmt=${ext}`, body);
    /* The engine names the file after the anchor it resolved, which is the name we want — but the
       SPLIT suffix is ours, so the stem is rebuilt here from its Content-Disposition rather than
       guessed. A response without one (an older engine) falls back to the view name. */
    const cd = pyRes.headers.get('content-disposition') || '';
    const m = /filename="?([^";]+)"?/i.exec(cd);
    const engineStem = m ? m[1].replace(/\.(csv|xlsx)$/i, '') : view;
    const stem = `${_fileHead(job, engineStem)}${suffix ? `__${suffix}` : ''}`;
    const outPath = path.join(outDir, `${stem}.${ext}`);
    /* Staged then renamed INSIDE the destination directory: a reader watching the share must never
       see a half-written file, and a rename across volumes fails with EXDEV. */
    const tmpPath = `${outPath}.part`;
    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(tmpPath);
      Readable.fromWeb(pyRes.body).pipe(out).on('finish', resolve).on('error', reject);
    });
    if (job.cancel) { try { fs.unlinkSync(tmpPath); } catch (_) { /* nothing to clean */ } return false; }
    fs.renameSync(tmpPath, outPath);
    return true;
  };

  if (!lv.length) {
    job.total = 1;
    job.current = label;
    if (await write(null, '')) job.files = 1;
  } else if (!(packRows && await _dumpPacked(job, {
    level: lv[0], write,
    values: async () => (await _misPost('/sf-scm/values',
      { report, split_cols: [lv[0]], col_filters: colFilters, search: search || null })).json(),
  }))) {
    /* Only combinations that OCCUR get a file - see the note at the top. The counts come back with
       them, so a slice with no rows is reported rather than written as an empty sheet. */
    const v = await (await _misPost('/sf-scm/values',
      { report, split_cols: lv, col_filters: colFilters, search: search || null })).json();
    const combos = v.combos || [];
    if (!combos.length) job.errors.push(`${lv.join(' + ')}: no values in ${label} - nothing written`);
    job.total = combos.length;
    for (const combo of combos) {
      if (job.cancel) break;
      const text = lv.map((l, i) => `${l}=${combo[i]}`).join(', ');
      job.current = text;
      const f = {};
      lv.forEach((l, i) => { f[l] = [combo[i]]; });
      try {
        /* The LEVEL goes through _misSafe too: the 391 views publish the workbooks' own headers,
           and "BIN-TYPE (WALL/MSA)" raw in a filename is a subfolder that does not exist. */
        if (await write(f, lv.map((l, i) => `${_misSafe(l)}_${_misSafe(combo[i])}`).join('__'))) job.files++;
      } catch (e) {
        // One bad value must not abandon the rest; the run ends with the failures listed.
        job.errors.push(`${text}: ${e.message}`.slice(0, 300));
      }
    }
  }

  if (job.cancel) {
    job.status = 'failed';
    job.error = `Stopped by user - ${job.files} file(s) written`;
    return;
  }
  job.status = job.files ? 'done' : 'failed';
  if (!job.files) job.error = job.errors[0] || 'No files written';
  job.current = '';
}

/* Startable without an HTTP request, so the Dump Scheduler can cron it exactly as it crons the
   bin, MIS, day-trend and TNA dumps. Rides the SAME _dumpJobs registry, so status / cancel /
   progress / the stall watchdog need no special case. */
function _startScmDumpInternal({ report, base, columns = [], colFilters = null, search = null,
                                 levels = [], format = 'csv', packRows = false } = {}) {
  const _rep = String(report || '').trim().toLowerCase();
  if (!_rep) throw new Error('Report is required');
  const _base = String(base || '').trim();
  if (!_base) throw new Error('Folder is required');
  const _cols = (Array.isArray(columns) ? columns : []).map(String).filter(Boolean);
  const _lv = (Array.isArray(levels) ? levels : []).map(String).filter(Boolean);
  const _pack = !!packRows && _lv.length > 0;
  const _cf = (colFilters && typeof colFilters === 'object' && !Array.isArray(colFilters))
    ? colFilters : {};
  const _fmt = format === 'xlsx' ? 'xlsx' : 'csv';
  const _s = String(search || '').trim();

  /* Signature lock, same as every other dump here: an identical run already going hands back its
     job id rather than writing the same files twice. Everything that changes the OUTPUT is in it -
     which report, which columns, the narrowing and the split. There is no window to include,
     because the anchor is resolved on the engine side at read time. */
  const sig = `scm|${_rep}|${_fmt}|${_cols.join(',')}|${_lv.join(',')}|${_s}|${_base}`
            + `|${JSON.stringify(_cf)}|${_pack ? 'pack' : 'each'}`;
  const existing = _dumpLocks.get(sig);
  if (existing) return { jobId: existing };

  const jobId = 'dump_' + Date.now() + '_' + (++_dumpSeq);
  _dumpJobs.set(jobId, { status: 'queued', files: 0, total: 1, error: null, current: '',
                         errors: [], startedAt: Date.now(), sig });
  _dumpLocks.set(sig, jobId);
  _withDumpSlot(() => _runScmDump(jobId, {
    report: _rep, base: _base, columns: _cols, colFilters: _cf, search: _s || null,
    levels: _lv, format: _fmt, packRows: _pack,
  }), jobId)
    .catch(e => { const j = _dumpJobs.get(jobId); if (j) { j.status = 'failed'; j.error = e.message; } })
    .finally(() => {
      _dumpLocks.delete(sig);
      setTimeout(() => _dumpJobs.delete(jobId), 60 * 60 * 1000);
    });
  return { jobId };   // same shape as every other starter; the scheduler destructures it
}

router.post('/sf-scm-dump-now', asyncHandler(async (req, res) => {
  const { report, base, columns, col_filters, search, levels, format } = req.body || {};
  try {
    res.json(_startScmDumpInternal({ report, base, columns, colFilters: col_filters,
                                     search, levels, format }));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
}));

/* -- ALLOCATION GAP REPORTS dump -------------------------------------------------------------
   The 27 workbooks the allocation team reads, filled from one ARS session and written to a folder.

   A FILE PER REPORT, NOT A FILE PER SLICE. Every other dump in this file splits one report across
   a period or a level; this one has neither. The unit here is the QUESTION — "display given but
   nothing allocated", "MSA sitting in a size nobody budgets" — and each question is one sheet in
   its own template with its own GAP formula. So `reports` is the selection, the engine builds one
   workbook per entry, and job.total is simply how many were asked for.

   ONE SESSION, RESOLVED AT THIS FIRING. `config` carries no session unless someone pinned one:
   the runner asks /sf-alloc-gap/params at the moment it runs and takes the latest. That is what
   makes a nightly schedule follow the allocation runs instead of re-writing one frozen session
   for ever, and it is the same reasoning the bin and TNA dumps use for their own anchors.

   THE FOLDER IS STAMPED WITH THE SESSION, not the clock. Two firings between two allocation runs
   are the same numbers; naming them by the minute they ran would file one answer twice under two
   names, and the point of a gap report is to be able to say "this is what that run left behind".

   mlHttp's getStream, NOT fetch. The export sends no headers until the whole sheet is built, and
   the largest of these is a quarter of a million rows — measured at 71 s and 22 MB for EXCESS ALC,
   with the full set of 27 taking 295 s for 1.34 M rows. That is inside undici's 300 s cap only by
   luck, and an AbortSignal laid over fetch cannot raise it. */
async function _runAllocGapDump(jobId, { base, reports, session }) {
  const job = _dumpJobs.get(jobId);
  const fs = require('fs');
  const path = require('path');

  job.status = 'running';
  job.current = 'asking which session is loaded';

  /* One probe, two jobs: it settles which run these files are FOR, and it proves the engine
     answers before a single file is opened. */
  const params = await _mlCall('/sf-alloc-gap/params', { timeoutMs: 600_000 }).then(r => r.json());
  const ses = String(session || '').trim() || params.latest;
  if (!ses) {
    job.status = 'failed';
    job.error = 'No allocation session is loaded — there is nothing to report on';
    return;
  }
  /* A layout problem is a DEPLOYMENT problem — the templates and the code disagree about a
     column — and it would otherwise show up as a workbook with its values one cell to the left.
     Said once here rather than 27 times below. */
  if ((params.layoutProblems || []).length) {
    job.errors.push(`template layout: ${params.layoutProblems.join(' | ')}`.slice(0, 500));
  }

  const known = new Map((params.reports || []).map(r => [r.key, r]));
  const want = (reports && reports.length ? reports : [...known.keys()]).filter(k => known.has(k));
  const missing = (reports || []).filter(k => !known.has(k));
  if (missing.length) job.errors.push(`unknown report(s) skipped: ${missing.join(', ')}`);
  if (!want.length) {
    job.status = 'failed';
    job.error = 'No known reports selected';
    return;
  }

  const outDir = path.join(base, `${_fileHead(job, 'ALC-GAP')}_${_misSafe(ses)}`);
  _ensureOutDir(outDir);
  job.total = want.length;

  for (const key of want) {
    if (job.cancel) break;
    const rep = known.get(key);
    job.current = rep.title || key;
    const outPath = path.join(outDir, `${_misSafe(rep.file || key)}.xlsx`);
    /* Staged then renamed INSIDE the destination directory: a reader watching the share must
       never open a half-written workbook, and a rename across volumes fails with EXDEV. */
    const tmpPath = `${outPath}.part`;
    try {
      const res = await getStream(
        `${_DATAV2_ML()}/sf-alloc-gap/export`
        + `?report=${encodeURIComponent(key)}&session=${encodeURIComponent(ses)}`,
        { totalMs: 2 * 60 * 60 * 1000 });
      if (!res.ok) {
        throw new Error(_errText.describeBadResponse(res.status, await res.text(),
                                                     `ml-engine /sf-alloc-gap/export ${key}`));
      }
      await new Promise((resolve, reject) => {
        const out = fs.createWriteStream(tmpPath);
        res.stream.pipe(out).on('finish', resolve).on('error', reject);
      });
      if (job.cancel) { try { fs.unlinkSync(tmpPath); } catch (_) { /* nothing to clean */ } break; }
      fs.renameSync(tmpPath, outPath);
      job.files++;
    } catch (e) {
      /* One bad report must not abandon the other twenty-six. A gap report that cannot be built
         is itself worth knowing about, so the failure is recorded and the run carries on; the
         run row ends with the list. */
      try { fs.unlinkSync(tmpPath); } catch (_) { /* may never have been created */ }
      job.errors.push(`${rep.title || key}: ${e.message}`.slice(0, 300));
    }
    job.done = (job.done || 0) + 1;
  }

  if (job.cancel) {
    job.status = 'failed';
    job.error = `Stopped by user — ${job.files} file(s) written`;
    return;
  }
  job.status = job.files ? 'done' : 'failed';
  if (!job.files) job.error = job.errors[0] || 'No files written';
  job.current = '';
}

/* Startable without an HTTP request, so the Dump Scheduler can cron it exactly as it crons the
   bin, TNA, SCM and MIS dumps. Rides the SAME _dumpJobs registry, so status / cancel / progress
   and the stall watchdog need no special case for it. */
function _startAllocGapDumpInternal({ base, reports = [], session = null } = {}) {
  const _base = String(base || '').trim();
  if (!_base) throw new Error('Folder is required');
  const _rep = (Array.isArray(reports) ? reports : String(reports || '').split(','))
    .map(s => String(s).trim()).filter(Boolean);
  const _ses = String(session || '').trim() || null;

  /* Signature lock, same as every other dump here: an identical run already going hands back its
     job id rather than writing the same files twice. The SESSION goes in as the literal 'latest'
     when none was pinned, NOT as whatever is latest at this instant — a rolling schedule resolves
     its session inside the run, so baking today's id into the signature would let two firings
     minutes apart both proceed and race for the same filenames. */
  const sig = `allocgap|${_base}|${_rep.slice().sort().join(',')}|${_ses || 'latest'}`;
  const existing = _dumpLocks.get(sig);
  if (existing) return { jobId: existing };

  const jobId = 'dump_' + Date.now() + '_' + (++_dumpSeq);
  _dumpJobs.set(jobId, { status: 'queued', files: 0, done: 0, total: _rep.length || 27,
                         error: null, current: '', errors: [], startedAt: Date.now(), sig });
  _dumpLocks.set(sig, jobId);
  _withDumpSlot(() => _runAllocGapDump(jobId, { base: _base, reports: _rep, session: _ses }), jobId)
    .catch(e => { const j = _dumpJobs.get(jobId); if (j) { j.status = 'failed'; j.error = e.message; } })
    .finally(() => {
      _dumpLocks.delete(sig);
      setTimeout(() => _dumpJobs.delete(jobId), 60 * 60 * 1000);
    });
  return { jobId };   // same shape as every other starter; the scheduler destructures it
}

/* -- ST-MJ GAP DASHBOARD dump (ml-engine sf_stmj_gap.py) -------------------------------------
   One workbook (store / category / region sheets, optionally every counted row) for the LATEST
   stock day at this firing - the engine resolves the day, so no date is ever stored.

   IT WAITS FOR THE BUILD. The engine builds a stock day's gap data in the background (~4-8 min,
   started by its own auto-builder or by this call). /summary answers {status:'building'} until
   then, so the runner polls it for up to 45 min - inside the 60 min stall budget - and only then
   streams /export. Filed under the stock day, not the clock: two firings on one day are the
   same numbers. */
const STMJ_GAP_WAIT_MS = 45 * 60 * 1000;
async function _runStMjGapDump(jobId, { base, withRows }) {
  const job = _dumpJobs.get(jobId);
  const fs = require('fs');
  const path = require('path');
  job.status = 'running';
  job.current = 'checking the ST-MJ gap data';

  const deadline = Date.now() + STMJ_GAP_WAIT_MS;
  let s;
  for (;;) {
    if (job.cancel) { job.status = 'failed'; job.error = 'Stopped by user'; return; }
    s = await _mlCall('/sf-stmj-gap/summary',
                      { method: 'POST', body: { grain: 'zone' }, timeoutMs: 120_000 }).then(r => r.json());
    if (s.status === 'ready') break;
    if (Date.now() > deadline) {
      job.status = 'failed';
      job.error = `The ${s.as_of} gap data was still building after 45 min - nothing written`;
      return;
    }
    job.current = `waiting for the ${s.as_of} build (${s.elapsed || 0}s so far)`;
    await new Promise(r => setTimeout(r, 20_000));
  }

  const day = s.as_of;
  const outDir = path.join(base, `ST-MJ-GAP_${day}`);
  _ensureOutDir(outDir);
  const outPath = path.join(outDir, `${_misSafe(_fileHead(job, 'ST-MJ-GAP-DASHBOARD'))}_${day}.xlsx`);
  const tmpPath = `${outPath}.part`;   // staged then renamed: a reader never opens half a workbook
  job.total = 1;
  job.current = `writing the ${day} workbook`;
  try {
    const q = `?as_of=${encodeURIComponent(day)}&with_rows=${withRows === false ? 0 : 1}`;
    const res = await getStream(`${_DATAV2_ML()}/sf-stmj-gap/export${q}`, { totalMs: 30 * 60 * 1000 });
    if (!res.ok) {
      throw new Error(_errText.describeBadResponse(res.status, await res.text(),
                                                   'ml-engine /sf-stmj-gap/export'));
    }
    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(tmpPath);
      res.stream.pipe(out).on('finish', resolve).on('error', reject);
    });
    fs.renameSync(tmpPath, outPath);
    job.files = 1;
    job.done = 1;
    job.status = 'done';
    job.current = '';
  } catch (e) {
    try { fs.unlinkSync(tmpPath); } catch (_) { /* may never have been created */ }
    job.status = 'failed';
    job.error = e.message;
  }
}

function _startStMjGapDumpInternal({ base, withRows = true } = {}) {
  const _base = String(base || '').trim();
  if (!_base) throw new Error('Folder is required');
  const sig = `stmjgap|${_base}|${withRows === false ? 0 : 1}`;
  const existing = _dumpLocks.get(sig);
  if (existing) return { jobId: existing };
  const jobId = 'dump_' + Date.now() + '_' + (++_dumpSeq);
  _dumpJobs.set(jobId, { status: 'queued', files: 0, done: 0, total: 1, error: null, current: '',
                         errors: [], startedAt: Date.now(), sig });
  _dumpLocks.set(sig, jobId);
  _withDumpSlot(() => _runStMjGapDump(jobId, { base: _base, withRows }), jobId)
    .catch(e => { const j = _dumpJobs.get(jobId); if (j) { j.status = 'failed'; j.error = e.message; } })
    .finally(() => {
      _dumpLocks.delete(sig);
      setTimeout(() => _dumpJobs.delete(jobId), 60 * 60 * 1000);
    });
  return { jobId };
}

router.post('/sf-alloc-gap-dump-now', asyncHandler(async (req, res) => {
  const { base, reports, session } = req.body || {};
  try {
    res.json(_startAllocGapDumpInternal({ base, reports, session }));
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
}));

/* ── MIS report TEMPLATE manager ──────────────────────────────────────────────────────────────
   The same contract as the Purchase Plan template (routes/akash/purchasePlan.js): download what
   is live, upload a revision, and the very next formatted export uses it with nothing restarted.

   ONE DIFFERENCE, AND IT DRIVES THE DESIGN. The Purchase Plan has ONE template for ONE report
   with a fixed column set, so its file path is a constant. MIS reports are built by whoever needs
   them and every one has a different column set, so a template belongs to a REPORT: it is stored
   per slug under templates/MIS/, and validated against that report's OWN columns.

   NAME MATCHING IS BEST-EFFORT, NOT A GATE.
   Whichever names on the header row match the report get filled; anything else is left exactly as
   the sheet has it. Neither direction is an error: a business sheet showing six of forty measures
   is normal, and so is a sheet carrying its own labels, totals and formula columns that the report
   knows nothing about.

   That is a deliberate loosening of an earlier rule which REFUSED any header naming a column the
   report does not produce. The reasoning was that such a column exports blank under a correct
   heading - a real failure, and a quiet one. But it also refused every real-world template: the
   sheets people actually use carry spacer bands, merged title rows and their own computed columns,
   and the check turned all of those into a dead end. The blank-column risk is now REPORTED instead
   of enforced - the upload answers with how many names matched, how many were ignored, and which
   row of the workbook looks most like the header - so the person holding the sheet decides, with
   the numbers in front of them, rather than being blocked.

   The cells that are left alone are genuinely left alone: the pour only writes columns it matched,
   so a formula column in the template survives the export rather than being overwritten.        */
const MIS_TPL_DIR = require('path').join(__dirname, '..', '..', 'templates', 'MIS');
const misTplPath = (slug) => require('path').join(MIS_TPL_DIR, `${slug}.xlsx`);
const misTplMeta = (slug) => misTplPath(slug) + '.meta.json';
const MIS_SLUG_RE = /^[a-z0-9][a-z0-9-]{1,60}$/;

const misTplUpload = require('multer')({
  storage: require('multer').memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
});

/* dataRow 0 means APPEND: the template is kept exactly as uploaded and rows are added after
   whatever it already ends with. Anything above stays put - title bands, group headers, the
   subtotal rows people keep at the top, a sample row - none of it is written over.

   The alternative, a positive dataRow, still works and OVERWRITES from that row down, taking its
   style as the pattern for every data row. That suits a sheet whose body is a styled blank table.
   Append suits a sheet that is finished furniture, which is what real templates turn out to be. */
function misTplRows(slug) {
  // Read per call, like the file itself, so an upload takes effect on the next export. A missing
  // or unreadable sidecar falls back to the common layout rather than failing the export.
  try {
    const m = JSON.parse(require('fs').readFileSync(misTplMeta(slug), 'utf8'));
    if (Number.isInteger(m.nameRow) && Number.isInteger(m.dataRow)
        && (m.dataRow === 0 || m.dataRow > m.nameRow)) {
      return { nameRow: m.nameRow, dataRow: m.dataRow };
    }
  } catch (_) { /* defaults */ }
  return { nameRow: 1, dataRow: 0 };
}

/* The filled, upper-cased cell texts of one row. Rich text is flattened - a header cell that has
   been part-bolded arrives as a run list, not a string, and would otherwise never match. */
function _tplRowNames(ws, n) {
  const out = [];
  ws.getRow(n).eachCell({ includeEmpty: false }, (c) => {
    const v = c.value;
    const t = (v && typeof v === 'object' && v.richText)
      ? v.richText.map(x => x.text).join('') : v;
    if (t != null && String(t).trim() !== '') out.push(String(t).trim().toUpperCase());
  });
  return out;
}

/* WHICH ROW ACTUALLY HOLDS THE HEADER.

   A rejection that only says "row 3 is wrong" is a dead end: the person is looking at a formatted
   sheet where the raw names might be on row 1, row 8 or a hidden row, and the only way to find out
   was to guess and re-upload. The workbook is already open, so scan it and say.

   SCORED AS MATCHES MINUS STRANGERS, not matches alone. A title row or a band of business labels
   that happens to contain one real column name would otherwise tie with, or beat, the row that is
   genuinely the header. Three matches is the floor, so a stray cell reading WERKS somewhere in the
   sheet cannot be mistaken for a header row. */
function _tplBestHeaderRow(ws, valid) {
  let best = null;
  for (let n = 1; n <= Math.min(ws.rowCount, 40); n++) {
    const ns = _tplRowNames(ws, n);
    if (!ns.length) continue;
    const hit = ns.filter(x => valid.has(x)).length;
    const score = hit - (ns.length - hit);
    if (hit >= 3 && (!best || score > best.score)) best = { row: n, hit, of: ns.length, score };
  }
  return best;
}

function misCheckSlug(res, slug) {
  if (!MIS_SLUG_RE.test(String(slug || ''))) {
    res.status(400).json({ error: 'bad report URL' });
    return false;
  }
  return true;
}

/* The report's own column list, straight from the engine that will produce the export - never a
   second copy kept here. A duplicate would drift the moment someone edits the report, and the
   template would then validate against columns the export no longer has. */
/* Bin Wise is not a saved report - it is a fixed page over one table - but it wants the same
   template, formatted export and folder dump the saved reports have. It borrows the template STORE
   by owning a reserved slug, so upload / download / info / the archive-on-replace all work
   untouched. The slug is reserved rather than merely conventional: MIS_SLUG_RE would happily let
   somebody save a report called `bin-wise` and the two would then fight over one template file. */
const BIN_SLUG = 'bin-wise';

async function misReportColumns(slug) {
  if (slug === BIN_SLUG) {
    // Bin columns come from the bin engine, for the same reason the MIS ones come from the MIS
    // engine: a copy kept here would drift and the template would validate against columns the
    // export no longer produces.
    const j = await (await _misPost('/sf-bin-report/result', { page: 1, limit: 1 })).json();
    return { columns: j.columns || [], name: 'Bin Wise' };
  }
  let r;
  try {
    r = await fetch(`${_DATAV2_ML()}/sf-mis-report/run`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug, from_date: '2026-01-01', to_date: '2026-01-01', limit: 1 }),
      signal: AbortSignal.timeout(120_000),
    });
  } catch (e) {
    throw new Error(_errText.describeFetchFailure(
      e, `ml-engine /sf-mis-report/run at ${_DATAV2_ML()}`, 120_000));
  }
  if (!r.ok) {
    throw new Error(_errText.describeBadResponse(
      r.status, await r.text().catch(() => ''), 'ml-engine /sf-mis-report/run'));
  }
  const j = await r.json();
  return { columns: j.columns || [], name: j.name || slug };
}

router.post('/sf-mis-template/:slug', misTplUpload.single('file'), asyncHandler(async (req, res) => {
  const { slug } = req.params;
  if (!misCheckSlug(res, slug)) return;
  const fs = require('fs');
  const ExcelJS = require('exceljs');
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(req.file.buffer);
  } catch (e) {
    return res.status(400).json({ error: `Not a readable .xlsx workbook: ${e.message}` });
  }
  const ws = wb.worksheets[0];
  if (!ws) return res.status(400).json({ error: 'Workbook has no sheets.' });

  /* The two row numbers are declared BY THE UPLOAD, because only the person holding the revised
     sheet knows where its header ended up. Validated rather than trusted: a nameRow on a blank
     row exports every column empty, and a dataRow at or above it overwrites the header. */
  const nameRow = Number(req.body?.nameRow ?? 1);
  const dataRow = Number(req.body?.dataRow ?? 2);
  if (!Number.isInteger(nameRow) || nameRow < 1) {
    return res.status(400).json({ error: 'Column-name row must be a whole number, 1 or greater.' });
  }
  /* 0 = APPEND after whatever the sheet ends with, which is the normal case: the template is
     stored as uploaded and nothing in it is written over. A positive number still means "overwrite
     from here down". Only a number that would land ON or ABOVE the header is refused, because that
     would destroy the header the export depends on. */
  if (!Number.isInteger(dataRow) || dataRow < 0) {
    return res.status(400).json({
      error: `Data-start row (${req.body?.dataRow}) must be a whole number, or 0 to append after `
           + 'the end of the sheet.',
    });
  }
  if (dataRow !== 0 && dataRow <= nameRow) {
    return res.status(400).json({
      error: `Data-start row ${dataRow} is on or above the column-name row (${nameRow}), so it `
           + 'would overwrite the header. Use a row below it, or 0 to append at the end.',
    });
  }

  let report;
  try {
    report = await misReportColumns(slug);
  } catch (e) {
    return res.status(400).json({ error: `Could not read the report's columns: ${e.message}` });
  }
  const valid = new Set(report.columns.map(c => String(c).toUpperCase()));

  const rowNames = (n) => _tplRowNames(ws, n);
  const headerHint = () => {
    const b = _tplBestHeaderRow(ws, valid);
    if (!b || b.row === nameRow) return '';
    return ` Row ${b.row} looks like the header — it names ${b.hit} of this report's columns`
         + `${b.of > b.hit ? ` (of ${b.of} filled cells)` : ''}. Try Raw row ${b.row}`
         + `${dataRow <= b.row ? `, Data row ${b.row + 1} or below` : ''}.`;
  };

  const names = rowNames(nameRow);
  const unknown = names.filter(n => !valid.has(n));
  const matched = names.length - unknown.length;

  /* NOTHING HERE REFUSES THE UPLOAD any more. The counts are handed back so the shape of the
     result is visible before anyone opens the exported file - "24 matched, 17 left as they are" is
     the sentence that tells you whether the sheet is wired up, and a zero says it plainly rather
     than waiting for a blank workbook to say it for you. */
  const notes = [];
  if (!names.length) {
    notes.push(`Row ${nameRow} is empty, so nothing will be filled in.` + headerHint());
  } else if (!matched) {
    notes.push(`None of the ${names.length} name(s) on row ${nameRow} match a column `
             + `"${report.name}" produces, so the export will come out blank.` + headerHint());
  } else if (unknown.length) {
    notes.push(`${matched} column(s) will be filled. ${unknown.length} heading(s) on row `
             + `${nameRow} match nothing and are left as the sheet has them`
             + `${unknown.length <= 8 ? ` (${unknown.join(', ')})` : ''} — those columns stay `
             + 'as they are, so any labels or formulas in them survive.'
             + headerHint());
  }

  // Archive, then replace. Order matters: a crash mid-write must not lose the original.
  fs.mkdirSync(MIS_TPL_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  let archived = null;
  const p = misTplPath(slug);
  if (fs.existsSync(p)) {
    archived = `${p}.${stamp}.bak`;
    fs.copyFileSync(p, archived);
  }
  fs.writeFileSync(p, req.file.buffer);
  fs.writeFileSync(misTplMeta(slug), JSON.stringify({
    nameRow, dataRow,
    updatedAt: new Date().toISOString(),
    updatedBy: (req.user && req.user.username) || null,
    sourceFile: req.file.originalname || null,
    mappedColumns: names.length,
  }, null, 2));

  res.json({
    ok: true,
    // mappedColumns counts what will actually be FILLED, not how many cells the row holds - the
    // page prints this number, and counting headings would overstate a half-wired sheet.
    message: `Template saved for "${report.name}" — column names on row ${nameRow}, `
           + (dataRow === 0 ? 'rows appended after the end of the sheet'
                            : `data written from row ${dataRow} down`)
           + `, ${matched} of ${names.length} heading(s) matched. `
           + 'The next Export Format uses it, no restart needed.'
           + (notes.length ? ` — ${notes.join(' ')}` : ''),
    nameRow, dataRow, mappedColumns: matched,
    unmatched: unknown.slice(0, 40),
    headerRowGuess: _tplBestHeaderRow(ws, valid),
    archived: archived ? require('path').basename(archived) : null,
  });
}));

/* The formatted export: the report's rows poured into its own template.
   Columns are matched BY NAME on nameRow, so re-ordering columns in the sheet needs no code
   change — and a column the report stops producing is caught at upload, not here. */
router.post('/sf-mis-template-export', asyncHandler(async (req, res) => {
  const { slug, from_date, to_date, filters, col_filters } = req.body || {};
  if (!misCheckSlug(res, slug)) return;
  if (!require('fs').existsSync(misTplPath(slug))) {
    return res.status(404).json({ error: 'No template uploaded for this report yet.' });
  }
  // The SAME builder the dump uses, so a file downloaded here and one written to a folder by a
  // schedule are byte-identical rather than two implementations that drift.
  // filters travel through: a per-store workbook is the same formatted sheet, scoped.
  // col_filters are the grid header's own conditions, so a formatted download holds the rows the
  // page was showing rather than the unfiltered report.
  const buf = await _misTemplateBuffer(slug, { slug, from_date, to_date, filters, col_filters });
  res.setHeader('Content-Type',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition',
    `attachment; filename="${slug}_${from_date}_to_${to_date}.xlsx"`);
  res.end(Buffer.from(buf));
}));

/* ── INVENTORY REPORT TEMPLATES ──────────────────────────────────────────────────────────────
   The MIS Reports template flow (upload / download / Raw row + Data row / formatted export /
   write to folder) for the saved Inventory Reports. Their OWN store, templates/INV/<slug>.xlsx +
   .meta.json - an inventory report and an MIS report may share a URL, and must not share a
   template. The upload checks, the header-row guess and the pour are the MIS ones.

   A header may name a column by its grid LABEL (OP-STK-Q, CL-STK-V ...) or its raw name (OP_Q):
   the data handed to the pour carries both spellings. Numbers follow the report's units (or the
   page's): K · Lakh writes thousands of pieces and lakhs of rupees, as on screen.

   A formatted sheet holds at most INV_TPL_MAX rows - a 20-lakh-row xlsx is not a sheet anyone can
   open - so a bigger result is refused with the way out: split by a level, or export raw CSV. */
const INV_TPL_DIR = require('path').join(__dirname, '..', '..', 'templates', 'INV');
const invTplPath = (slug) => require('path').join(INV_TPL_DIR, `${slug}.xlsx`);
const invTplMeta = (slug) => invTplPath(slug) + '.meta.json';
const INV_TPL_MAX = 50_000;
// The columns ml-engine takes as a plain value filter (sf_vert_inv_art.FILTER_COLS). A level on any
// other Group-by column (ZONE, STATE, GEN_ART, a product-master column ...) is cut with a condition.
const INV_FILTER_COLS = new Set(['ST_TYP', 'ST_CD', 'SEG', 'DIV', 'SUB_DIV', 'MJ', 'ART_TYPE', 'CLR', 'SLOC', 'SRC']);

function invTplRows(slug) {
  try {
    const m = JSON.parse(require('fs').readFileSync(invTplMeta(slug), 'utf8'));
    if (Number.isInteger(m.nameRow) && Number.isInteger(m.dataRow)
        && (m.dataRow === 0 || m.dataRow > m.nameRow)) return { nameRow: m.nameRow, dataRow: m.dataRow };
  } catch (_) { /* defaults */ }
  return { nameRow: 1, dataRow: 0 };
}

// The engine's column keys -> the grid / CSV labels, for the header match.
const INV_LABELS = { ST_CD: 'ST_CD', ART: 'ARTICLE', ART_DESC: 'ARTICLE_DESC', OP_Q: 'OP-STK-Q',
  OP_V: 'OP-STK-V', IN_Q: 'IN-Q', OUT_Q: 'OUT-Q', CL_Q: 'CL-STK-Q', CL_V: 'CL-STK-V',
  NEG_Q: 'NEG-CL-STK-Q', NEG_V: 'NEG-CL-STK-V' };
// Father / child reports (a grid) add GRID_COL / GRID_VAL and a share % per measure (<m>_PCT, never scaled).
const _invLabel = (c) => INV_LABELS[c] || ({ GRID_COL: 'GRID', GRID_VAL: 'VALUE' })[c]
  || (String(c).endsWith('_PCT') && INV_LABELS[String(c).slice(0, -4)] ? `${INV_LABELS[String(c).slice(0, -4)]} %` : null)
  || (/^(PM|SM):/.test(String(c)) ? String(c).slice(3) : c);
const _INV_MEAS = new Set(['OP_Q', 'OP_V', 'IN_Q', 'OUT_Q', 'CL_Q', 'CL_V', 'NEG_Q', 'NEG_V']);

// A run result as the pour wants it: every column under its label AND its raw key, units applied.
function _invTplData(run, units) {
  const cols = run.columns || [];
  const kl = units === 'kl';
  const rows = (run.rows || []).map(r => {
    const v = r.map((x, i) => {
      const c = cols[i];
      if (!kl || !_INV_MEAS.has(c) || x === null || x === '') return x;
      return Math.round((Number(x) / (c.endsWith('_Q') ? 1000 : 100000)) * 1000) / 1000;
    });
    return [...v, ...v];
  });
  return { columns: [...cols.map(_invLabel), ...cols], rows, name: run.name };
}

async function _invTemplateBuffer(slug, body) {
  const run = await (await _misPostJson('/sf-inv-report/run',
    { ...body, slug, page: 1, limit: INV_TPL_MAX })).json();
  if ((run.total || 0) > INV_TPL_MAX) {
    throw new Error(`${Number(run.total).toLocaleString('en-IN')} rows is more than a formatted sheet holds `
      + `(${INV_TPL_MAX.toLocaleString('en-IN')}). Split it by a level (one file per store, MJ ...) or export raw CSV.`);
  }
  return _invTplFromRun(slug, run, body.units || (run.definition && run.definition.units) || 'kl');
}

// A { columns, rows, asOf, name } result - one /run, or one value's slice of a /split - poured into
// the report's template.
function _invTplFromRun(slug, run, units) {
  return _tplPour(slug, _invTplData(run, units),
    { DATE: run.asOf, AS_OF: run.asOf, REPORT: run.name || slug }, invTplPath(slug), invTplRows(slug));
}

async function invReportColumns(slug) {
  const run = await (await _misPostJson('/sf-inv-report/run', { slug, page: 1, limit: 1 })).json();
  const cols = run.columns || [];
  return { columns: [...cols.map(_invLabel), ...cols], name: run.name || slug };
}

router.post('/sf-inv-template/:slug', misTplUpload.single('file'), asyncHandler(async (req, res) => {
  const { slug } = req.params;
  if (!misCheckSlug(res, slug)) return;
  const fs = require('fs');
  const ExcelJS = require('exceljs');
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const wb = new ExcelJS.Workbook();
  try { await wb.xlsx.load(req.file.buffer); } catch (e) {
    return res.status(400).json({ error: `Not a readable .xlsx workbook: ${e.message}` });
  }
  const ws = wb.worksheets[0];
  if (!ws) return res.status(400).json({ error: 'Workbook has no sheets.' });
  const nameRow = Number(req.body?.nameRow ?? 1);
  const dataRow = Number(req.body?.dataRow ?? 0);
  if (!Number.isInteger(nameRow) || nameRow < 1) {
    return res.status(400).json({ error: 'Column-name row must be a whole number, 1 or greater.' });
  }
  if (!Number.isInteger(dataRow) || dataRow < 0) {
    return res.status(400).json({ error: 'Data-start row must be a whole number, or 0 to append after the end of the sheet.' });
  }
  if (dataRow !== 0 && dataRow <= nameRow) {
    return res.status(400).json({ error: `Data-start row ${dataRow} is on or above the column-name row (${nameRow}), `
      + 'so it would overwrite the header. Use a row below it, or 0 to append at the end.' });
  }
  let report;
  try { report = await invReportColumns(slug); } catch (e) {
    return res.status(400).json({ error: `Could not read the report's columns: ${e.message}` });
  }
  const valid = new Set(report.columns.map(c => String(c).toUpperCase()));
  const names = _tplRowNames(ws, nameRow);
  const unknown = names.filter(n => !valid.has(n));
  const matched = names.length - unknown.length;
  const best = _tplBestHeaderRow(ws, valid);
  const hint = best && best.row !== nameRow ? ` Row ${best.row} looks like the header (${best.hit} matching names) — try Raw row ${best.row}.` : '';
  const note = !names.length ? `Row ${nameRow} is empty, so nothing will be filled in.${hint}`
    : !matched ? `None of the ${names.length} name(s) on row ${nameRow} match a column of "${report.name}", so the export will come out blank.${hint}`
    : unknown.length ? `${unknown.length} heading(s) match nothing and are left as the sheet has them${unknown.length <= 8 ? ` (${unknown.join(', ')})` : ''}.${hint}` : '';
  fs.mkdirSync(INV_TPL_DIR, { recursive: true });
  const p = invTplPath(slug);
  let archived = null;
  if (fs.existsSync(p)) {
    archived = `${p}.${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.bak`;
    fs.copyFileSync(p, archived);
  }
  fs.writeFileSync(p, req.file.buffer);
  fs.writeFileSync(invTplMeta(slug), JSON.stringify({
    nameRow, dataRow, updatedAt: new Date().toISOString(),
    updatedBy: (req.user && req.user.username) || null, sourceFile: req.file.originalname || null,
    mappedColumns: matched,
  }, null, 2));
  res.json({ ok: true, nameRow, dataRow, mappedColumns: matched, unmatched: unknown.slice(0, 40),
    archived: archived ? require('path').basename(archived) : null,
    message: `Template saved for "${report.name}" — column names on row ${nameRow}, `
      + (dataRow === 0 ? 'rows appended after the end of the sheet' : `data written from row ${dataRow} down`)
      + `, ${matched} of ${names.length} heading(s) matched.` + (note ? ` — ${note}` : '') });
}));

router.post('/sf-inv-template-export', asyncHandler(async (req, res) => {
  const b = req.body || {};
  if (!misCheckSlug(res, b.slug)) return;
  if (!require('fs').existsSync(invTplPath(b.slug))) {
    return res.status(404).json({ error: 'No template uploaded for this report yet.' });
  }
  let buf;
  try {
    buf = await _invTemplateBuffer(b.slug, { as_of: b.as_of, col_filters: b.col_filters, search: b.search,
      dim_conds: b.dim_conds, meas_conds: b.meas_conds, sort_col: b.sort_col, sort_dir: b.sort_dir, units: b.units });
  } catch (e) { return res.status(400).json({ error: e.message }); }
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${String(b.slug).toUpperCase()}_${b.as_of || 'latest'}.xlsx"`);
  res.end(Buffer.from(buf));
}));

/* Write an inventory report to a folder NOW - the scheduler's inv_report job, with the page's as-of
   date, filters and header conditions, raw or template, optionally split. Polled via the shared
   /sf-gandola-report-dump/status/:jobId, like the MIS "Write to folder". */
router.post('/sf-inv-dump-now', asyncHandler(async (req, res) => {
  const b = req.body || {};
  if (!MIS_SLUG_RE.test(String(b.slug || ''))) return res.status(400).json({ error: 'bad report URL' });
  if (!String(b.base || '').trim()) return res.status(400).json({ error: 'Folder is required' });
  try {
    const { jobId } = module.exports.dumps.startInv({
      slug: b.slug, base: b.base, levels: Array.isArray(b.levels) ? b.levels : [],
      format: b.format === 'template' ? 'template' : 'raw', units: b.units, asOf: b.as_of,
      colFilters: b.col_filters, dimConds: b.dim_conds, measConds: b.meas_conds, search: b.search,
    });
    res.json({ jobId });
  } catch (e) { res.status(400).json({ error: e.message }); }
}));

// ── D-Report daily DUMP ───────────────────────────────────────────────────────
// Writes the Snowflake D-Report exports to a folder for a scheduled daily dump:
//   level ∈ {store (A:ST_CD), majcat (A:MAJ_CAT)} × format ∈ {raw, stock, sale}, week-split.
//   (Cluster-level was dropped: a whole-cluster formatted .xlsx is millions of rows in one
//    workbook and hangs. Store/majcat parts are small — the template's natural granularity.)
// raw  → WK_WISE_AUTO_DISPLAY_PLAN_<fy>_<LEVEL>_<key>.csv   (report-export-part CSV)
// stock→ MR-ST-STOCK-N-GND-PLAN_<fy>_<LEVEL>_<key>.xlsx      (buildTemplateWorkbook)
// sale → MR-ST-SALE-STOCK-N-GND-PLAN_<fy>_<LEVEL>_<key>.xlsx
// Files land in <base>/<YYYY_MM_DD>/ (dated folder auto-created). Reuses the exact
// part-builders behind the browser export. Runs in the background (jobId + status),
// so any caller can trigger + poll it.
const _dumpJobs = new Map();   // jobId -> { status, files, total, error, current, errors, startedAt, sig, cancel }
const _dumpLocks = new Map();  // signature "view::levels|formats@fy|periods|base" -> jobId
                               // (one in-flight dump per view+level+format+filter+FY+period+folder combo)
let _dumpSeq = 0;              // monotonic counter → unique jobId even for same-ms concurrent starts

// Global dump concurrency gate (counting semaphore, size = DUMP_MAX_CONCURRENCY, default 2). All dump
// kinds (report / gap / store-plan / majcat) share ONE Node process + ONE Snowflake warehouse (V2_WH).
// Before the COPY-unload rewrite, transfer was the bottleneck and even 2 concurrent dumps could blow
// past a caller's timeout, so this was a hard cap of 1. With unload, Snowflake does the query+split
// and Python downloads, so a small amount of parallelism is safe; tune via DUMP_MAX_CONCURRENCY. Extra
// dumps queue (the route still returns its jobId immediately). The per-signature _dumpLocks guard still
// blocks exact duplicates.
//
// A queued dump is a FIRST-CLASS state, not a running one. It used to be created with
// status:'running' before it owned a slot, so while it waited it reported running/0 files/0 total —
// indistinguishable from a wedged dump. The scheduler's pollDump saw zero progress the whole time and
// marked it FAILED "Dump stalled" after the stall budget (60 min default) WITHOUT IT EVER STARTING.
// With STOCK-STORE at ~55 min and STOCK-MAJCAT at ~58 min, anything queued behind them was doomed.
// So: the job starts 'queued', and _withDumpSlot flips it to 'running' at the instant it acquires —
// which is also the signal pollDump uses to hold its stall clock (see dumpScheduler/index.js).
const _DUMP_MAX_CONC = Math.max(1, Number(process.env.DUMP_MAX_CONCURRENCY) || 2);
let _dumpActive = 0;
const _dumpWaiters = [];
function _acquireDumpSlot() {
  if (_dumpActive < _DUMP_MAX_CONC) { _dumpActive++; return Promise.resolve(); }
  return new Promise(resolve => _dumpWaiters.push(resolve));   // woken by _releaseDumpSlot (slot handed over)
}
function _releaseDumpSlot() {
  const next = _dumpWaiters.shift();
  if (next) next();            // hand the active slot directly to the next waiter (count unchanged)
  else _dumpActive--;          // no one waiting → free the slot
}
// jobId is optional so non-dump callers (if any appear) still work; when given, the job's status and
// its queue breadcrumb are maintained across the wait → acquire transition.
function _withDumpSlot(fn, jobId = null) {
  const job = jobId ? _dumpJobs.get(jobId) : null;
  if (job && _dumpActive >= _DUMP_MAX_CONC) {
    // Depth is counted BEFORE we enqueue, so the first waiter reads "1 dump ahead", not "0".
    job.queuePos = _dumpWaiters.length + 1;
    job.current = `queued — ${job.queuePos} dump(s) ahead`;
  }
  return _acquireDumpSlot().then(async () => {
    // Don't resurrect a job that was Stopped while queued — dumps.cancel already settled it 'failed'.
    if (job && !job.cancel) { job.status = 'running'; job.queuePos = 0; job.current = ''; }
    try {
      if (job && job.cancel) return;    // cancelled while waiting: take the slot, hand it straight on
      return await fn();
    } finally { _releaseDumpSlot(); }   // inside try/finally so the skip path still frees the slot
  });
}

/* THE SCHEDULE'S OWN FILE NAME. The Dump Scheduler stamps job.fileName (the schedule's optional
   "File name", else the schedule's Name) through dumps.setFileName before the runner starts; it
   replaces the report's built-in head (BIN_WISE, the MIS slug, WK_WISE_AUTO_DISPLAY_PLAN, ...).
   Everything AFTER the head - period, level tag, split value - is kept, so two files of one run
   never share a name. Pages that write to a folder by hand never set it and keep the old names.
   `fmt` / `formats`: when one run writes several formats whose files share an extension (stock +
   sale workbooks, xlsx + template), the format is appended so they cannot overwrite each other. */
function _fileHead(job, dflt, fmt = null, formats = null) {
  const n = job && job.fileName;
  if (!n) return dflt;
  return fmt && Array.isArray(formats) && formats.length > 1 ? `${n}_${String(fmt).toUpperCase()}` : n;
}
function _cleanFileName(v) {
  return String(v == null ? '' : v)
    .replace(/[\\/:*?"<>|\r\n\t]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '')              // Windows refuses a name ending in a dot or space
    .slice(0, 120);
}

function _dateStamp() {
  const d = new Date();
  return `${d.getFullYear()}_${String(d.getMonth() + 1).padStart(2, '0')}_${String(d.getDate()).padStart(2, '0')}`;
}

// Free-space floor for the STAGING volume, checked once per level before the unload. Measured need
// is ~12.9 GB of staged CSV for one store-level pass (plus ~3.6 GB of .xlsx, which lands on the
// output base, not here); 15 GB leaves a small margin. Override with DUMP_MIN_FREE_GB.
const DUMP_MIN_FREE_GB = Math.max(0, Number(process.env.DUMP_MIN_FREE_GB) || 15);

// Create the dated output folder, translating Windows/UNC failures into something actionable.
//
// The output base is normally a UNC share (\\file\01-CENTRAL- REPORTS\...), and a dump that cannot
// create its dated folder there dies with a bare `EPERM: operation not permitted, mkdir '\\file\…'`.
// "operation not permitted" reads like a bug in this code, but on Windows libuv maps
// ERROR_ACCESS_DENIED onto UV_EPERM (verified: mkdir 'C:\Windows\System32\x' as a normal user also
// reports EPERM, not EACCES) — so EPERM here means one thing only: ACCESS DENIED. It is an identity
// problem, never a path problem. A wrong share name reports UNKNOWN and a missing parent reports
// ENOENT, so those are already distinguishable; what EPERM cannot tell you is WHICH identity was
// refused, and that is the one fact needed to fix it. Hence the probe + userInfo() below, whose
// output lands in DUMP_SCHEDULE_RUN.ERROR_MSG.
function _ensureOutDir(outDir) {
  const fs = require('fs');
  try {
    fs.mkdirSync(outDir, { recursive: true });
    return outDir;
  } catch (e) {
    if (e.code !== 'EPERM' && e.code !== 'EACCES') throw e;   // ENOENT/UNKNOWN are self-explanatory
    const m = /^\\\\([^\\]+)\\([^\\]+)/.exec(outDir);
    if (!m) throw e;                                   // local path — the raw errno is honest enough
    const [, host, share] = m;
    const shareRoot = `\\\\${host}\\${share}`;
    let who = 'unknown';
    try { who = `${process.env.USERDOMAIN || '?'}\\${require('os').userInfo().username}`; } catch { /* best effort */ }
    // Can this process even READ the share root? Read-yes/write-no is an ACL fix on the target
    // folder; read-no is an authentication fix (the account never reached the share as itself).
    let rootOk = false;
    try { rootOk = fs.statSync(shareRoot).isDirectory(); } catch { /* not readable either */ }
    throw new Error(
      `access denied creating '${outDir}' (${e.code}). planning-service is running as ${who}, and `
      + (rootOk
        ? `that account can READ ${shareRoot} but cannot WRITE the target folder — grant it Modify there.`
        : `that account cannot even read ${shareRoot} — it is hitting the share with no valid identity. `
          + `A scheduled task registered with -LogonType S4U gets a token with NO network credentials `
          + `and cannot decrypt saved Credential Manager entries either; re-register it with a stored `
          + `password (-LogonType Password) for a domain account that has Modify on the share.`)
      + ` Confirm with: powershell "Test-Path '${shareRoot}'" run AS THAT ACCOUNT, not as yourself.`);
  }
}

/* A non-ok ml-engine response, as ONE sentence somebody can act on. The engine's own reason
   (e.g. "…_PLAN does not exist yet — run Generate first") lives in the response body, so it is
   read out rather than discarded, which is what left failed dumps logging a bare "HTTP 400".
   This used to paste the body verbatim after "HTTP 500", which for an unhandled FastAPI error meant
   the whole message was `HTTP 500 — Internal Server Error` — the status twice and no cause. The
   body is now classified (utils/errText.js), so a suspended warehouse, a statement timeout, a
   dropped Snowflake link and a genuine bug read differently. `where` names the endpoint, which the
   old form never did either.
   Safe on both clients: r.text() is a string on postJson (buffered) and a promise on postStream. */
async function _mlBad(r, where) {
  let t = '';
  try { t = await r.text(); } catch (_) { /* body went with the socket */ }
  return _errText.describeBadResponse(r.status, t, where);
}

module.exports = router;

// ── In-process dump API (used by the Dump Scheduler) ──────────────────────────
// The HTTP dump routes sit behind requireAuth, so the scheduler calls these directly instead of
// POSTing over unauthenticated loopback: no auth hole, no HTTP timeouts, and cancel is immediate.
// `start` / `startStorePlan` throw with .code 'BAD_REQUEST' | 'DUP' (see _startReportDumpInternal /
// _startStorePlanDumpInternal). Both dump kinds share _dumpJobs/_dumpLocks, so ONE status/cancel
// pair covers them.

/* The report's rows poured into its template, as a buffer.
   One implementation for all three callers - the page's Export Format, the level-split zip, and
   the scheduled dump - so a formatted file is identical however it was produced. */
async function _misTemplateBuffer(slug, body) {
  const data = await (await _misPostJson('/sf-mis-report/run',
    { ...body, page: 1, limit: 5000 })).json();
  // A MIS report covers a RANGE, so it has no single date of its own to derive tokens from - the
  // range travels explicitly. {DATE} is the start, which is what a single-day report wants.
  return _tplPour(slug, data, { DATE: body.from_date, FROM: body.from_date, TO: body.to_date,
                                REPORT: data.name || slug });
}

/* The last row carrying a real value, ignoring rows that only carry formatting. What "the end of
   the sheet" means when appending. A formula counts: a subtotal row of formulas is content. */
function _lastValueRow(ws) {
  let last = 0;
  ws.eachRow({ includeEmpty: false }, (row, n) => {
    let has = false;
    row.eachCell({ includeEmpty: false }, (cell) => {
      const v = cell.value;
      if (v === null || v === undefined) return;
      if (typeof v === 'string' && v.trim() === '') return;
      if (typeof v === 'object' && Array.isArray(v.richText)
          && v.richText.map(x => x.text || '').join('').trim() === '') return;
      has = true;
    });
    if (has) last = n;
  });
  return last;
}

/* -- TEMPLATE TOKENS ---------------------------------------------------------------------------
   {SITE}, {DATE}, {WERKS} and so on, written anywhere in the sheet, resolved from the data that
   sheet actually holds.

   The need showed up the moment one workbook grew a tab per site: the template's title said
   FRK-RDC-BIN-MVT-REPORT, typed in by hand, so the DW01 tab claimed to be the FRK report. A title
   that lies is worse than no title - somebody circulates the tab and the wrong depot acts on it.

   RESOLVED FROM THE ROWS, NOT FROM THE FILTER. A token for a column becomes that value when the
   sheet holds exactly ONE of it, and 'ALL' when it holds several. That is the honest answer in
   both directions: it does not need to know how the split was requested, it cannot claim one site
   on a sheet covering two, and it labels a per-site tab correctly however that tab came about -
   split, filter, or a search that happened to leave one depot standing.

   An UNKNOWN token is left exactly as typed. A blank cell where {SIT} was meant to be {SITE} hides
   the mistake; the literal text shows it. */
function _tplTokens(data, extra) {
  const t = {};
  const cols = data.columns || [];
  const rows = data.rows || [];
  cols.forEach((c, i) => {
    // One pass, and it stops counting at two - "is it single-valued" needs no more than that, and
    // these sheets run to hundreds of thousands of rows.
    let first = null, many = false;
    for (const r of rows) {
      const v = r[i] == null ? '' : String(r[i]);
      if (first === null) first = v;
      else if (v !== first) { many = true; break; }
    }
    t[String(c).toUpperCase()] = many ? 'ALL' : (first === null ? '' : first);
  });

  // SITE is the depot as people say it: RDC-FRK is "FRK". Falls back to the whole name when it
  // carries no such prefix, so a differently-named site still resolves to something true.
  if (t.NAME1 && t.NAME1 !== 'ALL') t.SITE = t.NAME1.replace(/^RDC[-_\s]*/i, '') || t.NAME1;
  else if (t.NAME1) t.SITE = 'ALL';

  const day = String((data.date || (extra && extra.DATE) || '')).slice(0, 10);
  if (day) {
    t.DATE = day;
    const [y, m, d] = day.split('-');
    if (y && m && d) { t.DATE_DMY = `${d}-${m}-${y}`; t.DATE_MDY = `${m}-${d}-${y}`; }
  }
  t.ROWS = String(rows.length);
  return { ...t, ...(extra || {}) };   // an explicit token from the caller wins over a derived one
}

// Substitute in place. Strings and rich text both: a part-bolded title arrives as a run list, and
// skipping those would leave the tokens showing in exactly the cells people style most.
function _tplApplyTokens(ws, tokens) {
  const sub = (str) => String(str).replace(/\{([A-Za-z0-9_]+)\}/g, (whole, name) => {
    const k = name.toUpperCase();
    return Object.prototype.hasOwnProperty.call(tokens, k) ? tokens[k] : whole;
  });
  ws.eachRow({ includeEmpty: false }, (row) => {
    row.eachCell({ includeEmpty: false }, (cell) => {
      const v = cell.value;
      if (typeof v === 'string') {
        if (v.includes('{')) cell.value = sub(v);
      } else if (v && typeof v === 'object' && Array.isArray(v.richText)) {
        if (v.richText.some(x => String(x.text || '').includes('{'))) {
          cell.value = { richText: v.richText.map(x => ({ ...x, text: sub(x.text || '') })) };
        }
      }
    });
  });
}

/* Pour a { columns, rows } result into a slug's template. Split out from the MIS builder so the
   Bin Wise page pours into a template the SAME way rather than growing a second implementation -
   the two pages read different engines, but a formatted sheet is a formatted sheet. */
async function _tplPour(slug, data, extraTokens, file = null, rows = null) {
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file || misTplPath(slug));
  _tplPourInto(wb.worksheets[0], slug, data, extraTokens, rows);
  // Dragged formulas are written without a cached result - Excel must compute them on open.
  wb.calcProperties = { ...(wb.calcProperties || {}), fullCalcOnLoad: true };
  return wb.xlsx.writeBuffer();
}

/* A formula moved from one cell to another, relative references shifted ($-anchored ones kept).
   ExcelJS's slideFormula does the shifting; string literals are cut out first so a quoted text
   that looks like a reference ("A1") is never rewritten. */
function _tplSlideFormula(formula, fromCell, toCell) {
  const { slideFormula } = require('exceljs/lib/utils/shared-formula');
  return String(formula).split(/("(?:[^"]|"")*")/)
    .map((part, k) => (k % 2 ? part : slideFormula(part, fromCell, toCell)
      // A to-the-bottom range (U11:U1048576) must stay on Excel's last row, not slide past it.
      .replace(/([A-Z]{1,3}\$?)(\d{7,})/g, (m, c, r) => (Number(r) > 1048576 ? `${c}1048576` : m))))
    .join('');
}

/* Write a result into a worksheet that ALREADY carries the template's structure.

   Separated from _tplPour so the multi-tab builder can copy the template's structure into each tab
   and then pour straight in. The alternative - which shipped and broke - was to pour into a full
   copy of the template per value and clone the finished sheet across, and cloning goes through
   JSON.stringify: at around 60,000 rows that throws "Invalid string length", because the model of a
   sheet that size is a bigger string than V8 will hold. Copying the EMPTY template's structure
   instead keeps the clone tiny however many rows the data has, and reads the template once for the
   whole workbook rather than once per tab. */
function _tplPourInto(ws, slug, data, extraTokens, rows = null) {
  // `rows` lets another template store (the Inventory Reports, templates/INV) pour the same way.
  const { nameRow, dataRow } = rows || misTplRows(slug);

  /* Where the rows go. 0 = after the template's last row that actually HOLDS SOMETHING.

     Deliberately not ws.rowCount, which counts any row that merely exists - and Excel users
     routinely apply borders or fills hundreds of rows past the content, so a template styled down
     to row 1000 would drop the first data row at 1001 with a thousand-row hole above it. Trailing
     rows that are styled but empty were styled to RECEIVE data, so writing into them is right.

     A pattern row only exists in overwrite mode, and its style is what gets copied down. */
  const append = dataRow === 0;
  const startRow = append ? Math.max(_lastValueRow(ws) + 1, nameRow + 1) : dataRow;
  const patternRow = append ? 0 : dataRow;
  const idx = new Map(data.columns.map((c, i) => [String(c).toUpperCase(), i]));
  const colFor = [];
  ws.getRow(nameRow).eachCell({ includeEmpty: false }, (c, n) => {
    const v = c.value;
    const t = (v && typeof v === 'object' && v.richText)
      ? v.richText.map(x => x.text).join('') : v;
    const key = t == null ? '' : String(t).trim().toUpperCase();
    if (idx.has(key)) colFor.push({ col: n, src: idx.get(key) });
  });
  /* Row dataRow is the PATTERN row: every data row copies its style, so the sheet's own number
     formats and colours survive. Writing bare values would hand back an unformatted grid, which
     is the whole reason a template exists. */
  /* A blank TEXT cell is written 'NA' (= ISNULL(col,'NA')), as in the raw CSV. A column counts as
     numeric when any of its values is a number - its blanks stay empty, so the template's own
     formulas over it keep computing instead of turning into #VALUE!. */
  const numericSrc = new Set(colFor.map(c => c.src)
    .filter(src => data.rows.some(r => typeof r[src] === 'number')));
  /* THE PATTERN ROW'S UNMAPPED CELLS. A formula there is the sheet's algorithm (the client marks
     those columns DRAG on the name row) and is dragged down to every data row, relative refs
     shifted exactly as Excel's fill-down would. Anything else there is sample data from the sheet
     it was built on (a store code, 'ZONE-4') and is cleared - left alone it sat on the first data
     row only and read as that row's value. A DRAG column with no formula simply stays empty. */
  const mappedCols = new Set(colFor.map(c => c.col));
  const dragCols = [], sampleCols = [];
  if (patternRow) {
    ws.getRow(patternRow).eachCell({ includeEmpty: false }, (cell, n) => {
      if (mappedCols.has(n)) return;
      const f = cell.formula;
      if (f) dragCols.push({ col: n, formula: f, from: cell.address });
      else if (cell.value !== null && cell.value !== undefined) sampleCols.push(n);
    });
    sampleCols.forEach(n => { ws.getRow(patternRow).getCell(n).value = null; });
  }
  data.rows.forEach((row, i) => {
    const target = ws.getRow(startRow + i);
    dragCols.forEach(({ col, formula, from }) => {
      const cell = target.getCell(col);
      cell.value = { formula: i === 0 ? formula : _tplSlideFormula(formula, from, cell.address) };
    });
    // In append mode there is no pattern row to copy - the sheet's own COLUMN styles still apply
    // to the new cells, which is what "as is" means. Copying the last furniture row's style down
    // would paint every data row to look like a subtotal.
    if (patternRow && i > 0) {
      ws.getRow(patternRow).eachCell({ includeEmpty: true }, (cell, n) => {
        target.getCell(n).style = cell.style;
      });
    }
    colFor.forEach(({ col, src }) => {
      const v = row[src];
      const blank = v === null || v === undefined || (typeof v === 'string' && v.trim() === '');
      if (blank) { target.getCell(col).value = numericSrc.has(src) ? null : 'NA'; return; }
      const num = Number(v);
      target.getCell(col).value = Number.isFinite(num) ? num : v;
    });
  });
  /* AFTER the data is in, so a token resolves against the rows this sheet ended up holding. Done
     here rather than in the workbook builder so the single-sheet Export Format and every tab of a
     split workbook get the same substitution from one implementation. */
  _tplApplyTokens(ws, _tplTokens(data, extraTokens));
}

/* Run a MIS dump NOW, writing files into a folder.
   Same job the scheduler fires - dumps.startMis - just triggered by hand and with the page's own
   From / To instead of a date rule. Files land in the folder as loose .csv / .xlsx.

   A folder rather than a zip download, deliberately. One HTTP response carries one file, so
   handing back a split of 666 stores would mean bundling them into an archive the recipient then
   has to unpack - and these dumps exist to feed a share that other systems and people read
   directly. The browser gets a job id and polls; the files never travel through it.

   Returns immediately with that id: a 600-file split runs for minutes and a request held open
   that long dies at the proxy long before it finishes.                                          */
router.post('/sf-mis-dump-now', asyncHandler(async (req, res) => {
  const { slug, from_date, to_date, format, levels, base,
          filters, col_filters } = req.body || {};
  if (!MIS_SLUG_RE.test(String(slug || ''))) return res.status(400).json({ error: 'bad report URL' });
  if (!String(base || '').trim()) return res.status(400).json({ error: 'Folder is required' });
  try {
    const { jobId } = module.exports.dumps.startMis({
      slug, format: format === 'template' ? 'template' : 'raw',
      base, levels: Array.isArray(levels) ? levels : [],
      from: from_date, to: to_date,
      // What the page is filtered to. A SCHEDULE never sends these - it stores a rule, not a
      // view - so a nightly dump stays the whole report while "write it now" writes what is on
      // screen, which is the only reading of the button that is not a surprise.
      filters, colFilters: col_filters,
    });
    res.json({ jobId });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
}));

/* ── MIS report DUMP ──────────────────────────────────────────────────────────────────────────
   Writes a saved MIS report to the dump folder, so the Dump Scheduler can cron it like any other
   dump. Rides the SAME _dumpJobs registry as the report and store-plan dumps, so status, progress,
   cancel, the stall watchdog and the host-tracking all work unchanged - none of that had to be
   taught about a new job kind.

   THE DATE RULE IS RESOLVED AT FIRE TIME, NOT AT SAVE TIME.
   A cron'd dump carrying a fixed From/To would re-dump the same frozen dates forever, which is a
   one-off export on a timer rather than a recurring dump. The schedule stores a RULE and this
   resolves it on every run - the same reason the KPI load stores calMonth 'CURRENT' rather than
   the month it happened to be created in.

   Anchored on IST YESTERDAY, never today: the facts are loaded a day behind, so a rule anchored on
   today would dump an empty file every morning and look like a broken report.                    */
const _MIS_DATE_RULES = ['yesterday', 'last7', 'last30', 'mtd', 'last_month'];

function _misResolveRange(rule) {
  const istNow = new Date(Date.now() + 5.5 * 3600e3);
  const y = new Date(istNow.getTime() - 864e5);           // IST yesterday
  const iso = (d) => d.toISOString().slice(0, 10);
  const ymd = (d, days) => iso(new Date(d.getTime() - days * 864e5));
  switch (String(rule || 'yesterday')) {
    case 'last7':      return { from: ymd(y, 6),  to: iso(y) };
    case 'last30':     return { from: ymd(y, 30), to: iso(y) };   // yesterday - 30, as Excel subtracts: 31 days (user ask 2026-10-29)
    case 'mtd':        return { from: iso(new Date(Date.UTC(y.getUTCFullYear(), y.getUTCMonth(), 1))), to: iso(y) };
    case 'last_month': {
      const firstThis = new Date(Date.UTC(y.getUTCFullYear(), y.getUTCMonth(), 1));
      const lastPrev  = new Date(firstThis.getTime() - 864e5);
      const firstPrev = new Date(Date.UTC(lastPrev.getUTCFullYear(), lastPrev.getUTCMonth(), 1));
      return { from: iso(firstPrev), to: iso(lastPrev) };
    }
    default:           return { from: iso(y), to: iso(y) };
  }
}

/* A value, made safe for a filename. Store codes and maj-cats are tame, but a level can be any
   report column - a vendor name with a slash would otherwise create a directory, and a colon is
   illegal on Windows. Trimmed to keep the whole path under the limit. */
function _misSafe(v) {
  return String(v == null || v === '' ? 'BLANK' : v)
    .replace(/[\\/:*?"<>|\r\n\t]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60) || 'BLANK';
}

/* EVERY MIS read goes through here, so this is the ONE place that decides what a failure reads
   like — and the Dump Scheduler records whatever this throws, verbatim, on the run row.

   It used to throw `fetch failed` (undici's blanket message for any transport error, with the real
   ECONNREFUSED / ECONNRESET / UND_ERR_HEADERS_TIMEOUT hidden on e.cause) or `Internal Server Error`
   (FastAPI's default body, read back with r.text() and re-thrown as-is). Neither named the
   endpoint, the status or the Snowflake error underneath, so a failed nightly dump said literally
   nothing about why. utils/errText.js classifies both; see ml-engine/app/errors.py for the other
   half, which stops the 500 body from being generic in the first place. */
const MIS_POST_TIMEOUT_MS = 1_800_000;

/* The same two translations for any ONE-OFF ml-engine call, so a route that is not a MIS report
   post does not have to re-implement them. `path` is used as the label, which is why it is passed
   separately from the query string. */
/* mlHttp, NOT fetch, and that is the whole point of this helper.
 *
 * It used to call global fetch with `AbortSignal.timeout(timeoutMs)` - 1 h for the combined load,
 * 10 min for the health score - and those budgets were fiction: undici caps headersTimeout at
 * 300 s and an AbortSignal is only a TOTAL budget layered on top, so it cannot raise the cap.
 * Every call whose FIRST BYTE took over five minutes died at exactly 5m0Xs with
 * UND_ERR_HEADERS_TIMEOUT, and because these two run on a SCHEDULE that error became the run row.
 * Measured 21-Sep-2026 on DFS: MIS HEALTH CHECK failed at 5m 10s, an MIS report dump at 5m 07s.
 *
 * node:http has no default response timeout, so the caller's timeoutMs is now the real and only
 * budget. See utils/mlHttp.js, which was written for this exact failure on the gandola unload -
 * and which errText names in the UND_ERR_HEADERS_TIMEOUT message these runs were showing. */
async function _mlCall(path, { method = 'GET', body, query = '', timeoutMs = 600_000 } = {}) {
  const url = `${_DATAV2_ML()}${path}${query}`;
  let r;
  try {
    r = method === 'GET' ? await getJson(url, { totalMs: timeoutMs })
                         : await postJson(url, body, { totalMs: timeoutMs });
  } catch (e) {
    // mlHttp's own errors already name the endpoint and say whether the work started, which is
    // what describeFetchFailure was there to reconstruct from an undici code. Only the base URL is
    // missing, and on a box running two engines that is the one thing worth having.
    throw new Error(`${e.message} (at ${_DATAV2_ML()})`);
  }
  if (!r.ok) {
    throw new Error(_errText.describeBadResponse(r.status, r.text(), `ml-engine ${path}`));
  }
  return r;
}

/* The JSON half of _misPost, over mlHttp for the same reason as _mlCall above.
 *
 * _misPost stays on fetch because four of its callers pipe `pyRes.body` through
 * Readable.fromWeb - a different shape, and one mlHttp serves with postStream instead. This is for
 * the callers that only want the parsed JSON, where the response is a report run that can take
 * however long a report takes. */
async function _misPostJson(path, body, timeoutMs = MIS_POST_TIMEOUT_MS) {
  let r;
  try {
    r = await postJson(`${_DATAV2_ML()}${path}`, body, { totalMs: timeoutMs });
  } catch (e) {
    throw new Error(`${e.message} (at ${_DATAV2_ML()})`);
  }
  if (!r.ok) {
    throw new Error(_errText.describeBadResponse(r.status, r.text(), `ml-engine ${path}`));
  }
  return r;
}

/* fetchCompat, NOT fetch. Node's fetch drops any call that sends no headers within 300 s
   (UND_ERR_HEADERS_TIMEOUT), and the AbortSignal below cannot raise that limit. An export sends
   nothing until Snowflake has finished the query, so a store slice of a big report (ST-MJ-VAR-ART:
   HA10, HB05, Nov-2026) died at 5 min while its own budget allowed 30. fetchCompat returns the
   same Response and throws the same error shapes, so every caller of this helper runs unchanged.
   The signal is now the only limit. */
async function _misPost(path, body) {
  let r;
  try {
    r = await fetchCompat(`${_DATAV2_ML()}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(MIS_POST_TIMEOUT_MS),
    });
  } catch (e) {
    throw new Error(_errText.describeFetchFailure(
      e, `ml-engine ${path} at ${_DATAV2_ML()}`, MIS_POST_TIMEOUT_MS));
  }
  if (!r.ok) {
    const body = await r.text().catch(() => '');
    throw new Error(_errText.describeBadResponse(r.status, body, `ml-engine ${path}`));
  }
  return r;
}

/* The distinct COMBINATIONS of the chosen levels, WITHOUT pulling the whole report.
   The engine groups a throwaway definition on those columns alone - one row per combination,
   which is cheap - rather than reading every row of the real report and reducing it here.

   Only combinations that OCCUR are returned. Crossing 666 stores with 200 maj-cats would order
   133,200 files, nearly all of them empty; the store's own maj-cats are a few dozen each. */
async function _misLevelCombos(defn, levels, from, to) {
  const r = await _misPost('/sf-mis-report/values',
    { definition: defn, columns: levels, from_date: from, to_date: to });
  const j = await r.json();
  // Already ordered by the engine, so the files land in a predictable order and a re-run
  // overwrites the same names.
  return (j.combos || []).map(row => levels.map((_, i) => row[i]));
}

/* One output file. `filters` is merged into the saved definition, which is how a level slice is
   taken: the engine re-aggregates with that filter applied, so the file holds exactly the rows the
   report would show filtered to that value - never a client-side slice of a wider pull. */
/* `rowCap` (CSV only): roll over to a new file every rowCap data rows, header repeated, named
   <stem>_part1.csv, _part2.csv ... Used ONLY by the packed split for one level value that is
   bigger than an Excel sheet on its own - the one case where cutting a value is unavoidable.
   Returns the number of files written (a plain write returns true, which callers count as 1). */
async function _misWriteFile(job, { defn, slug, from, to, filters, colFilters, suffix,
                                    useTemplate, base, rowCap = 0 }) {
  const fs = require('fs');
  const path = require('path');
  const body = { definition: { ...defn, filters: { ...(defn.filters || {}), ...filters } },
                 from_date: from, to_date: to,
                 // Header conditions cannot live in the definition: they apply to the FINISHED
                 // columns, after the aggregation, so the engine takes them as their own field.
                 col_filters: colFilters || [] };

  const stem = `${_fileHead(job, slug)}_${from}_to_${to}${suffix ? `__${suffix}` : ''}`;
  const outPath = path.join(base, `${stem}.${useTemplate ? 'xlsx' : 'csv'}`);
  // Staged then renamed INSIDE the same directory: a reader watching the folder must never see a
  // half-written file, and a cross-device rename would fail with EXDEV.
  const tmpPath = `${outPath}.part`;

  if (!useTemplate && rowCap > 0) {
    const pyRes = await _misPost('/sf-mis-report/export', body);
    return _misCsvSplitWrite(job, pyRes.body, base, stem, rowCap);
  }

  if (useTemplate) {
    require('fs').writeFileSync(tmpPath, await _misTemplateBuffer(slug, body));
  } else {
    const pyRes = await _misPost('/sf-mis-report/export', body);
    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(tmpPath);
      /* A break HERE is the one failure _misPost cannot name. /sf-mis-report/export streams, so a
         Snowflake or network failure part-way through arrives after a 200 and after the headers —
         ml-engine cannot change the status any more, and the raw reject reads "terminated" or
         "aborted", which says nothing about the half-written file it leaves behind. */
      const die = (e) => {
        // Discarded rather than left as a .part, so the claim in the message is true and a
        // re-run's skip-existing check cannot mistake a truncated file for a finished one.
        try { out.destroy(); fs.unlinkSync(tmpPath); } catch (_) { /* already gone */ }
        reject(new Error(
          `ml-engine /sf-mis-report/export broke off part-way through writing `
          + `${path.basename(outPath)} (${_errText.explainError(e)}). The connection to ml-engine `
          + 'or Snowflake dropped mid-stream; the partial file was discarded.'));
      };
      Readable.fromWeb(pyRes.body).on('error', die)
        .pipe(out).on('finish', resolve).on('error', die);
    });
  }

  if (job.cancel) { try { fs.unlinkSync(tmpPath); } catch (_) { /* nothing to clean */ } return false; }
  fs.renameSync(tmpPath, outPath);
  return true;
}

/* The export CSV streamed into files of at most `cap` data rows each, the header line repeated at
   the top of every one. Rows are cut on a newline OUTSIDE quotes, so a quoted value that carries a
   line break is never split across two files. Every part is staged as .part and renamed only once
   the whole stream has landed - one part alone keeps the plain <stem>.csv name. */
async function _misCsvSplitWrite(job, webBody, base, stem, cap) {
  const fs = require('fs');
  const path = require('path');
  const staged = [];
  let out = null, outErr = null, header = null, headBufs = [], inQ = false, rows = 0;
  const write = (buf) => new Promise((resolve, reject) => {
    if (outErr) return reject(outErr);
    if (out.write(buf)) resolve(); else out.once('drain', resolve);
  });
  const close = () => new Promise((resolve) => {
    const o = out; out = null; rows = 0;
    o.end(resolve);
  });
  const open = async () => {
    const p = path.join(base, `${stem}_part${staged.length + 1}.csv.part`);
    staged.push(p);
    out = fs.createWriteStream(p);
    out.on('error', (e) => { outErr = e; });
    if (header) await write(header);
  };
  try {
    for await (const chunk of Readable.fromWeb(webBody)) {
      if (job.cancel) break;
      let start = 0;
      for (let i = 0; i < chunk.length; i++) {
        const b = chunk[i];
        if (b === 0x22) { inQ = !inQ; continue; }
        if (b !== 0x0A || inQ) continue;
        if (header === null) {
          header = Buffer.concat([...headBufs, chunk.subarray(start, i + 1)]);
          headBufs = [];
          start = i + 1;
          continue;
        }
        rows += 1;
        if (rows >= cap) {
          if (!out) await open();
          await write(chunk.subarray(start, i + 1));
          start = i + 1;
          await close();
        }
      }
      const rest = chunk.subarray(start);
      if (header === null) headBufs.push(Buffer.from(rest));
      else if (rest.length) { if (!out) await open(); await write(rest); }
      if (outErr) throw outErr;
    }
    // No newline at all (header only, unterminated) - still one file holding what came.
    if (header === null) { header = Buffer.concat(headBufs); }
    if (!staged.length) await open();
    if (out) await close();
    if (outErr) throw outErr;
  } catch (e) {
    if (out) { try { out.destroy(); } catch (_) { /* closing anyway */ } }
    for (const p of staged) { try { fs.unlinkSync(p); } catch (_) { /* already gone */ } }
    throw new Error(
      `ml-engine /sf-mis-report/export broke off part-way through writing ${stem} `
      + `(${_errText.explainError(e)}). The partial files were discarded.`);
  }
  if (job.cancel) {
    for (const p of staged) { try { fs.unlinkSync(p); } catch (_) { /* nothing to clean */ } }
    return 0;
  }
  if (staged.length === 1) {
    fs.renameSync(staged[0], path.join(base, `${stem}.csv`));
  } else {
    staged.forEach((p, i) => fs.renameSync(p, path.join(base, `${stem}_part${i + 1}.csv`)));
  }
  return staged.length;
}

/* ONE EXPORT, MANY FILES. The level split's cheap path: a single /sf-mis-report/export of the whole
   scope, sorted by the levels first (order_first), cut into one CSV per level combination as it
   streams past.

   WHY. The split used to send one export per combination - a store split is ~100 queries a run,
   each re-reading the FULL date range of DAY_WISE_ST_VAR_SALE (a 13-month window scans about half
   its partitions; the store filter cannot prune, the table is not clustered on it) to keep 1% of
   it, and each re-deduplicating VW_PRODUCT_MASTER. That was 36 credits a week, the largest line on
   AKS_WH_L (Nov-2026 review). One pass reads the range once.

   The rows in each file are the same rows, in the same order: the engine sorts on the levels and
   then on the report's own keys, and inside one combination the levels are constant. The file
   names are the same <stem>__<LEVEL>_<value> shape the per-combination path writes, with the value
   as the CSV carries it (a blank text cell reads NA).

   One difference: a combination that header conditions (colFilters) empty entirely gets no file,
   where the per-combination path wrote a header-only one - nothing in the stream names it.

   Returns the number of files written; THROWS on any failure, after discarding every staged file,
   so the caller can fall back to the per-combination path. A combination that turns up again after
   its run ended (two NULL-ish values both written NA, sorted apart) is appended to its own file
   rather than starting a second one.

   `expect` (the batched split, see _runMisDump): the combinations this export was asked for. Any
   of them the stream never named gets the header-only file the per-combination path would have
   written, so a batch yields exactly the per-combination file set. Done only when every file the
   stream DID name is one of `expect` under the same filename - if the CSV spells a value
   differently from /values (a number as 1.0 against 1), guessing which file is "missing" could
   write an empty twin of a real file, so it is skipped and noted instead.
   `keepTotal`: the caller owns job.total (one batch of many), so it is not reset to this export's
   own file count. */
async function _misSliceExport(job, { defn, slug, from, to, colFilters, levels, base,
                                      expect = null, keepTotal = false }) {
  const fs = require('fs');
  const path = require('path');
  const body = { definition: defn, from_date: from, to_date: to,
                 col_filters: colFilters || [], order_first: levels };
  const r = await postStream(`${_DATAV2_ML()}/sf-mis-report/export`, body,
                             { totalMs: MIS_POST_TIMEOUT_MS });
  if (!r.ok) throw new Error(await _mlBad(r, 'ml-engine /sf-mis-report/export'));

  const head = _fileHead(job, slug);
  const files = new Map();               // combo key -> { tmp, final }
  let out = null, outErr = null, curKey = null;
  let header = null, idx = null, headBufs = [], lineBufs = [], inQ = false;

  const write = (buf) => new Promise((resolve, reject) => {
    if (outErr) return reject(outErr);
    if (out.write(buf)) resolve(); else out.once('drain', resolve);
  });
  const close = () => new Promise((resolve) => {
    if (!out) return resolve();
    const o = out; out = null; o.end(resolve);
  });
  // The fields of one CSV line (Python's csv.writer: minimal quoting, "" escapes, \r\n endings).
  const fields = (s) => {
    const f = []; let cur = '', q = false;
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (q) {
        if (c === '"') { if (s[i + 1] === '"') { cur += '"'; i++; } else q = false; }
        else cur += c;
      } else if (c === '"') q = true;
      else if (c === ',') { f.push(cur); cur = ''; }
      else cur += c;
    }
    f.push(cur.replace(/\r$/, ''));
    return f;
  };
  const onLine = async (line) => {
    if (header === null) {
      header = line;
      const cols = fields(line.toString('utf8').replace(/^﻿/, ''));
      idx = levels.map(l => cols.indexOf(l));
      const miss = levels.filter((_, i) => idx[i] < 0);
      if (miss.length) throw new Error(`export has no column ${miss.join(', ')}`);
      return;
    }
    const f = fields(line.toString('utf8'));
    const vals = idx.map(i => f[i]);
    const key = vals.join('\u0001');
    if (key !== curKey) {
      await close();
      if (outErr) throw outErr;
      curKey = key;
      let ent = files.get(key);
      const fresh = !ent;
      if (fresh) {
        const suffix = levels.map((l, i) => `${_misSafe(l)}_${_misSafe(vals[i])}`).join('__');
        const stem = path.join(base, `${head}_${from}_to_${to}__${suffix}`);
        ent = { stem, suffix, parts: [`${stem}_part1.csv.part`], rows: 0 };
        files.set(key, ent);
        if (!keepTotal) job.total = files.size;
        job.current = levels.map((l, i) => `${l}=${vals[i]}`).join(', ');
      }
      out = fs.createWriteStream(ent.parts[ent.parts.length - 1], { flags: fresh ? 'w' : 'a' });
      out.on('error', (e) => { outErr = e; });
      if (fresh) await write(header);
    }
    /* Past Excel's sheet ceiling: roll this value over to its next _partN file, header repeated,
       so no file holds more rows than Excel can open. */
    const ent = files.get(curKey);
    if (ent.rows >= MIS_PACK_CSV_ROWS) {
      await close();
      if (outErr) throw outErr;
      ent.parts.push(`${ent.stem}_part${ent.parts.length + 1}.csv.part`);
      ent.rows = 0;
      out = fs.createWriteStream(ent.parts[ent.parts.length - 1]);
      out.on('error', (e) => { outErr = e; });
      await write(header);
    }
    ent.rows += 1;
    await write(line);
  };

  try {
    for await (const chunk of r.stream) {
      if (job.cancel) break;
      let start = 0;
      for (let i = 0; i < chunk.length; i++) {
        const b = chunk[i];
        if (b === 0x22) { inQ = !inQ; continue; }
        if (b !== 0x0A || inQ) continue;
        const piece = chunk.subarray(start, i + 1);
        const line = lineBufs.length ? Buffer.concat([...lineBufs, piece]) : piece;
        lineBufs = [];
        start = i + 1;
        await onLine(line);
      }
      if (start < chunk.length) lineBufs.push(Buffer.from(chunk.subarray(start)));
      if (outErr) throw outErr;
    }
    if (!job.cancel && lineBufs.length) {
      const last = Buffer.concat(lineBufs);
      lineBufs = [];
      if (last.toString('utf8').trim()) await onLine(last);
    }
    await close();
    if (outErr) throw outErr;
    if (header === null) throw new Error('export returned nothing, not even a header row');
  } catch (e) {
    if (out) { try { out.destroy(); } catch (_) { /* closing anyway */ } }
    try { r.stream.destroy(); } catch (_) { /* already ended */ }
    for (const { parts } of files.values()) {
      for (const p of parts) { try { fs.unlinkSync(p); } catch (_) { /* gone */ } }
    }
    throw new Error(`single-pass split of ${slug} failed (${_errText.explainError(e)})`);
  }
  if (job.cancel) {
    try { r.stream.destroy(); } catch (_) { /* already ended */ }
    for (const { parts } of files.values()) {
      for (const p of parts) { try { fs.unlinkSync(p); } catch (_) { /* gone */ } }
    }
    return 0;
  }
  // One part keeps the plain <stem>.csv name; an oversize value lands as <stem>_part1.csv, _part2 ...
  let written = 0;
  for (const { stem, parts } of files.values()) {
    if (parts.length === 1) fs.renameSync(parts[0], `${stem}.csv`);
    else parts.forEach((p, i) => fs.renameSync(p, `${stem}_part${i + 1}.csv`));
    written += parts.length;
    if (parts.length > 1) {
      job.errors.push(`${path.basename(stem)}: more rows than one Excel sheet holds - `
        + `written as ${parts.length} _part files`);
    }
  }
  if (Array.isArray(expect) && expect.length) {
    const sfx = (combo) => levels.map((l, i) => `${_misSafe(l)}_${_misSafe(combo[i])}`).join('__');
    const want = new Set(expect.map(sfx));
    const got = new Set([...files.values()].map(e => e.suffix));
    const stray = [...got].filter(s => !want.has(s));
    if (stray.length) {
      job.errors.push(`${slug}: ${stray.length} file name(s) from the export do not match the planned `
        + `values (e.g. ${stray[0]}) - no header-only files written for empty values`);
    } else {
      for (const s of want) {
        if (got.has(s)) continue;
        const p = path.join(base, `${head}_${from}_to_${to}__${s}.csv`);
        fs.writeFileSync(`${p}.part`, header);
        fs.renameSync(`${p}.part`, p);
        written += 1;
      }
    }
  }
  return written;
}

/* PACKED SPLIT. A level split with `packRows` on fills each file with WHOLE values of the FIRST
   level until the next one would push it past the row ceiling, then starts the next file - so a
   division is never half in one file and half in the next. Further levels are not split on: a
   packed file is a set of whole first-level values (whole DIVs, every SUB_DIV inside them).

   The ceiling is Excel's: 1,000,000 data rows for CSV (Excel's sheet holds 1,048,576, the margin
   absorbs the header and anything opening it into a template). A template file is capped at the
   5,000 rows the template path reads, so that is its ceiling.

   Sizes come from the engine's real report grouped by the level (`with_counts`), an upper bound,
   so a file never comes in over. A single value larger than the ceiling on its own goes alone and
   is cut into _part1/_part2 (CSV) - the one unavoidable split, noted on the run. */
const MIS_PACK_CSV_ROWS = 1_000_000;
const MIS_PACK_TEMPLATE_ROWS = 5000;

async function _misPackPlan(defn, level, from, to, colFilters, cap) {
  const r = await _misPost('/sf-mis-report/values',
    { definition: defn, columns: [level], from_date: from, to_date: to,
      col_filters: colFilters || [], with_counts: true });
  const j = await r.json();
  const combos = j.combos || [], counts = j.counts || [];
  const packs = [];
  let cur = null;
  combos.forEach((row, i) => {
    const n = Number(counts[i]) || 0;
    if (cur && cur.rows + n > cap) { packs.push(cur); cur = null; }
    if (!cur) cur = { values: [], rows: 0 };
    cur.values.push(row[0]);
    cur.rows += n;
  });
  if (cur) packs.push(cur);
  return packs;
}

// APPAREL-FOOTWEAR-KIDS; a list too long for a filename keeps its first and last value.
function _misPackSuffix(level, values) {
  const vs = values.map(_misSafe);
  let tail = vs.join('-');
  if (tail.length > 120) tail = `${vs[0]}-to-${vs[vs.length - 1]}_${vs.length}vals`;
  return `${_misSafe(level)}_${tail}`;
}

async function _runMisDump(jobId, { slug, dateRule, format, base, levels, fixed,
                                    filters, colFilters, packRows = false, singlePass = true,
                                    splitBatch = null }) {
  const job = _dumpJobs.get(jobId);
  // Values per export in the batched split (see BATCHED SPLIT below). Schedule config wins, then
  // MIS_SPLIT_BATCH, then 25. 1 = the old one-export-per-value behaviour.
  const batch = Math.max(1, Math.floor(Number(splitBatch ?? process.env.MIS_SPLIT_BATCH ?? 25)) || 1);
  const fs = require('fs');
  const path = require('path');
  // A schedule resolves its rule at THIS moment; an on-demand run carries the dates the page was
  // showing, so what lands in the folder is what the person was looking at.
  const { from, to } = fixed || _misResolveRange(dateRule);

  job.status = 'running';
  job.current = `${slug} ${from} -> ${to}`;

  /* A DATED SUBFOLDER, matching what the D-Report, D-Gap and D-Monthly dumps already do
     (path.join(base, _dateStamp())). This one wrote straight into `base`, so every night's files
     landed on top of the last - the same report for two different days is the same filename only
     when the date range repeats, but a re-run of the SAME day silently overwrote, and there was no
     way to see what a given morning had produced.

     _dateStamp() is the RUN date, not the data date, again for consistency with the other three.
     That is unambiguous here because the filename already carries the range it holds
     (store-majcat_2026-09-01_to_2026-09-01.csv), so the folder says WHEN it was produced and the
     file says WHAT is in it.

     _ensureOutDir, not fs.mkdirSync: on a UNC base an EPERM is an access-denied that needs
     explaining, not a raw errno - the scheduled task runs without network credentials. */
  const outDir = path.join(base, _dateStamp());
  _ensureOutDir(outDir);

  /* A template dump falls back to CSV rather than failing the run: a report whose template has not
     been uploaded yet is a configuration gap, not a reason for a nightly schedule to go red and
     stop producing the data someone is waiting on. Recorded in `errors` so it is visible. */
  let useTemplate = format === 'template';
  if (useTemplate && !fs.existsSync(misTplPath(slug))) {
    job.errors.push(`${slug}: no format template uploaded - wrote CSV instead`);
    useTemplate = false;
  }

  // The definition comes from the engine, never a copy kept here - reading it also proves the
  // report still exists before any file is written.
  //
  // /defs, NOT a one-row /run. The probe used to be a full /run (limit 1), which aggregates the
  // whole report on AKS_WH_L - several minutes and tens of GB spilled on the big ones - only to
  // read the definition back off the response. /defs is one read of the definition table. The
  // definition goes on to /values and /export, which clean it exactly as /run did.
  const rep = await _dumpReportDef('/sf-mis-report/defs', slug);
  if (!rep) throw new Error(`No MIS report '${slug}' - it was deleted or renamed`);
  const first = { definition: rep.definition || {} };
  /* An on-demand run carries the page's own dimension filters, merged into the definition HERE so
     the level split and every file inherit them - including _misLevelCombos, which then plans only
     the values that survive the filter instead of writing files the page would not show.
     The header CONDITIONS cannot be merged the same way: they apply after the aggregation, so they
     travel beside the definition and _misLevelCombos cannot narrow on them. A level whose slice is
     emptied by one of them still gets a file, holding just the header row. */
  const base_defn = first.definition || {};
  const defn = filters && Object.keys(filters).length
    ? { ...base_defn, filters: { ...(base_defn.filters || {}), ...filters } }
    : base_defn;

  const lv = (levels || []).filter(Boolean);
  if (!lv.length) {
    job.total = 1;
    if (await _misWriteFile(job, { defn, slug, from, to, filters: {}, colFilters, suffix: '',
                                   useTemplate, base: outDir })) job.files = 1;
  } else if (packRows) {
    const cap = useTemplate ? MIS_PACK_TEMPLATE_ROWS : MIS_PACK_CSV_ROWS;
    const level = lv[0];
    const packs = await _misPackPlan(defn, level, from, to, colFilters, cap);
    if (!packs.length) {
      job.errors.push(`${level}: no values in this range - nothing written`);
    }
    job.total = packs.length;
    for (const pk of packs) {
      if (job.cancel) break;
      const label = `${level}=${pk.values.join(', ')}`.slice(0, 200);
      job.current = label;
      const oversize = pk.rows > cap;
      if (oversize) {
        job.errors.push(useTemplate
          ? `${level}=${pk.values[0]}: ~${pk.rows.toLocaleString()} rows - more than one template `
            + `file holds (${cap.toLocaleString()}), so the file is cut at that`
          : `${level}=${pk.values[0]}: ~${pk.rows.toLocaleString()} rows - more than one Excel `
            + `sheet holds on its own, so it was written as _part files`);
      }
      try {
        const n = await _misWriteFile(job, {
          defn, slug, from, to, filters: { [level]: pk.values }, colFilters,
          suffix: _misPackSuffix(level, pk.values), useTemplate, base: outDir,
          rowCap: oversize && !useTemplate ? cap : 0,
        });
        job.files += n === true ? 1 : (n || 0);
      } catch (e) {
        job.errors.push(`${label}: ${e.message}`.slice(0, 300));
      }
    }
  } else {
    /* One file per COMBINATION of the chosen levels, all into the same folder. Picking Store and
       Maj-Cat gives one file per store-and-maj-cat that exists - not a set of store files plus a
       separate set of maj-cat files, which would be two different cuts of the same report and not
       what "split by store and maj-cat" means. */
    /* Cheap path first: ONE export, cut into the per-combination files as it streams (see
       _misSliceExport). Raw CSV only - a template file is built by the engine per slice. Any
       failure discards what it staged and falls through to the per-combination loop below, so
       the worst case is the old cost, never a missing dump. */
    let sliced = false;
    /* singlePass:false (a schedule's CONFIG_JSON) skips the cheap path and goes straight to the
       per-combination loop. It is for a report whose whole scope is too big for one export to
       finish. DUMP_SCHEDULE #89 (store-wise-var-article by ST_CD) read ~61 GB, never finished,
       and left a 2 h query on AKS_WH_L every day before falling back anyway (Nov-2026).
       Attempting the single pass there costs a timeout's worth of credits and buys nothing. */
    if (!singlePass) job.errors.push(`${lv.join(' + ')}: single-pass export off for this schedule - exported in batches of ${batch} value(s)`);
    if (!useTemplate && singlePass) {
      try {
        const n = await _misSliceExport(job, { defn, slug, from, to, colFilters, levels: lv,
                                               base: outDir });
        job.files += n;
        sliced = true;
        if (!n && !job.cancel) job.errors.push(`${lv.join(' + ')}: no rows in this range - nothing written`);
      } catch (e) {
        job.errors.push(`${e.message} - fell back to one export per value`.slice(0, 300));
        job.files = 0;
      }
    }
    const plan = sliced || job.cancel ? [] : await _misLevelCombos(defn, lv, from, to);
    if (!sliced && !job.cancel && !plan.length) {
      job.errors.push(`${lv.join(' + ')}: no values in this range - nothing written`);
    }
    if (!sliced) job.total = plan.length;

    /* BATCHED SPLIT - between the single pass (too big for one export to finish) and one export
       per value (the old cost). `batch` values of the FIRST level go into one export, sorted by
       the levels and cut into the same per-combination files by _misSliceExport.

       WHY. DUMP_SCHEDULE #89 (store-wise-var-article by ST_CD) ran ~470 one-store exports, each
       scanning ~43 GB of DAY_WISE_ST_VAR_SALE to keep one store: 12.5 h of AKS_WH_L and ~25 credits
       for one run (21-22 Nov 2026). The scan barely depends on how many stores are asked for, so
       25 stores per export reads the table ~19 times instead of ~470.

       SAME FILES. A combination's rows depend only on its own level values - the same assumption
       the single pass above already makes for every split - and the per-combination loop's
       empty-value header-only files are reproduced via `expect`. A batch that fails discards what
       it staged and its values fall through to the per-combination loop below, so the worst case
       is the old cost, never a missing or partial file. Template dumps keep the per-value path
       (the engine builds each workbook). batch <= 1 (schedule config `splitBatch: 1`) turns this
       off. */
    const handled = new Set();
    if (!sliced && !useTemplate && !job.cancel && batch > 1 && plan.length > 1) {
      const groups = new Map();            // first-level value -> its combos, in plan order
      plan.forEach((combo, i) => {
        const k = String(combo[0]);
        if (!groups.has(k)) groups.set(k, { value: combo[0], idx: [] });
        groups.get(k).idx.push(i);
      });
      const gs = [...groups.values()];
      for (let b = 0; b < gs.length && !job.cancel; b += batch) {
        const part = gs.slice(b, b + batch);
        const vals = part.map(g => g.value);
        const idx = part.flatMap(g => g.idx);
        const label = `${lv[0]} ${b + 1}-${b + part.length} of ${gs.length}`;
        job.current = label;
        const bdefn = { ...defn, filters: { ...(defn.filters || {}), [lv[0]]: vals } };
        try {
          const n = await _misSliceExport(job, { defn: bdefn, slug, from, to, colFilters, levels: lv,
                                                 base: outDir, expect: idx.map(i => plan[i]),
                                                 keepTotal: true });
          if (job.cancel) break;
          job.files += n;
          idx.forEach(i => handled.add(i));
        } catch (e) {
          job.errors.push(`${label}: ${e.message} - this batch falls back to one export per value`
            .slice(0, 300));
        }
      }
    }

    for (const [ci, combo] of plan.entries()) {
      if (handled.has(ci)) continue;
      if (job.cancel) break;
      const label = lv.map((l, i) => `${l}=${combo[i]}`).join(', ');
      job.current = label;
      // Named apart from the run's own `filters`, which is already folded into `defn` above -
      // one name for both would read as though this replaced the page's filters, not added to them.
      const comboFilters = {};
      lv.forEach((l, i) => { comboFilters[l] = [combo[i]]; });
      const suffix = lv.map((l, i) => `${_misSafe(l)}_${_misSafe(combo[i])}`).join('__');
      try {
        /* rowCap on CSV: a value bigger than one Excel sheet rolls over into _part1/_part2 files
           (a value that fits keeps its plain name - _misCsvSplitWrite names one part plainly). */
        const n = await _misWriteFile(job, { defn, slug, from, to, filters: comboFilters,
                                             colFilters, suffix,
                                             useTemplate, base: outDir,
                                             rowCap: useTemplate ? 0 : MIS_PACK_CSV_ROWS });
        job.files += n === true ? 1 : (n || 0);
        if (typeof n === 'number' && n > 1) {
          job.errors.push(`${label}: more rows than one Excel sheet holds - written as ${n} _part files`);
        }
      } catch (e) {
        // One bad value must not abandon the other 600 files; the run ends with the failures listed.
        job.errors.push(`${label}: ${e.message}`.slice(0, 300));
      }
    }
  }

  if (job.cancel) {
    job.status = 'failed';
    job.error = `Stopped by user - ${job.files} file(s) written`;
    return;
  }
  job.status = job.files ? 'done' : 'failed';
  if (!job.files) job.error = job.errors[0] || 'No files written';
  job.current = '';
}

function _startMisDumpInternal({ slug, dateRule = 'yesterday', format = 'raw', base,
                                levels = [], from = null, to = null,
                                filters = null, colFilters = null, packRows = false,
                                singlePass = true, splitBatch = null }) {
  if (!MIS_SLUG_RE.test(String(slug || ''))) throw new Error('bad report URL');
  if (!_MIS_DATE_RULES.includes(String(dateRule))) {
    throw new Error(`dateRule must be one of ${_MIS_DATE_RULES.join(', ')}`);
  }
  const _base = String(base || '').trim();
  if (!_base) throw new Error('base folder is required');
  /* Explicit dates win over the rule, and only the on-demand path sends them. A SCHEDULE must
     never carry fixed dates - it would re-dump the same range forever - so the rule stays the
     only thing stored, and this override exists purely for "run it now for what I am looking at". */
  const _fixed = (from && to) ? { from: String(from), to: String(to) } : null;
  if (_fixed && !(/^\d{4}-\d{2}-\d{2}$/.test(_fixed.from) && /^\d{4}-\d{2}-\d{2}$/.test(_fixed.to))) {
    throw new Error('from / to must be YYYY-MM-DD');
  }

  // Same signature-lock the other dumps use: one identical MIS dump at a time, so a slow schedule
  // overlapping its own next firing queues instead of writing the same file twice.
  const _levels = (Array.isArray(levels) ? levels : []).map(String).filter(Boolean);
  // Levels are part of the identity: the same report split by Store and split by Maj-Cat are two
  // different dumps and must not lock each other out.
  /* The page's filters are part of the identity too: an unfiltered dump and the same report
     filtered to one maj-cat write DIFFERENT files, so sharing a signature would make the second
     click hand back the first job's id and silently write nothing. */
  const _filters = (filters && typeof filters === 'object' && !Array.isArray(filters))
    ? filters : {};
  const _colFilters = Array.isArray(colFilters) ? colFilters : [];
  // Packing only means something with a level to pack on.
  const _packRows = !!packRows && _levels.length > 0;
  const sig = `mis|${slug}|${_fixed ? `${_fixed.from}..${_fixed.to}` : dateRule}`
            + `|${format}|${_levels.join(',')}|${_base}`
            + `|${JSON.stringify(_filters)}|${JSON.stringify(_colFilters)}`
            + `|${_packRows ? 'pack' : 'each'}`;
  const existing = _dumpLocks.get(sig);
  if (existing) return { jobId: existing };

  const jobId = 'dump_' + Date.now() + '_' + (++_dumpSeq);
  _dumpJobs.set(jobId, { status: 'queued', files: 0, total: 1, error: null, current: '',
                         errors: [], startedAt: Date.now(), sig });
  _dumpLocks.set(sig, jobId);
  _withDumpSlot(() => _runMisDump(jobId, { slug, dateRule, format, base: _base,
                                          levels: _levels, fixed: _fixed,
                                          filters: _filters, colFilters: _colFilters,
                                          packRows: _packRows,
                                          singlePass: singlePass !== false,
                                          splitBatch }), jobId)
    .catch(e => { const j = _dumpJobs.get(jobId); if (j) { j.status = 'failed'; j.error = e.message; } })
    .finally(() => {
      _dumpLocks.delete(sig);
      setTimeout(() => _dumpJobs.delete(jobId), 60 * 60 * 1000);
    });
  return { jobId };   // same shape as the other two starters; the scheduler destructures it
}

/* ── MIS MULTI-REPORT WORKBOOK ────────────────────────────────────────────────────────────────
   Several saved MIS reports, ONE .xlsx, ONE SHEET PER REPORT, all over the same From / To.
   Two callers share this one builder, so a workbook downloaded from the page and one a schedule
   drops in a folder are the same file: the page's "Export selected" (POST /sf-mis-book, then a
   download once the job settles) and the Dump Scheduler's MIS Report kind with 2+ reports picked.

   STREAMED END TO END. Each report's rows come off ml-engine's CSV export and go straight into
   that report's sheet through ExcelJS's streaming writer - never a whole report in memory, never a
   whole workbook in memory. A sheet past Excel's row ceiling carries on in 'NAME (2)'.

   A JOB, NOT A HELD-OPEN REQUEST, even for the page. Ten reports can take many minutes of
   Snowflake time and dfs sits behind Cloudflare, which drops a response that is silent for ~100 s
   - so the browser starts it, polls /sf-gandola-report-dump/status like "Write to folder" does,
   and then fetches the finished file.

   FORMAT: raw = header + rows per sheet. template = each report poured into ITS OWN uploaded
   template (they differ per report, so the workbook mixes several); a report with no template
   falls back to a raw sheet and says so on the run, as the single-report dump does.

   GROUP-BY COLUMNS STAY TEXT. They are codes - a plant 0001, an article number - and coercing
   them to numbers would write 1 for 0001. Everything else is written as a number where it is one.

   ONE BAD REPORT DOES NOT SINK THE BOOK. A report that cannot be read gets a sheet saying why, and
   one that breaks mid-stream ends with a marker row; both are listed on the run. The workbook is
   still written so the other reports arrive.                                                  */
const MIS_BOOK_MAX = 40;
// jobId -> { path, filename } for a page download. Kept out of the job itself so the status route,
// which returns the job whole, does not publish a server path.
const _misBookFiles = new Map();

/* THE SHEET PLAN: an ordered [{ slug, sheet, format }]. Order = tab order, `sheet` = the tab name
   the person typed (blank = the report's own name), `format` = 'raw' | 'template' PER REPORT.
   Also reads the older shape - `slugs` plus one `format` for all - so a schedule saved before
   per-sheet options keeps running. Names get Excel's rules (31 chars, none of : \ / ? * [ ]) and
   two sheets with the same name are REFUSED here, at save or start time, rather than quietly
   renamed '_2' - the person chose those names and a renamed tab is a surprise in a circulated file. */
const _misSheetName = (s) => String(s == null ? '' : s)
  .replace(/[:\\/?*[\]]+/g, '-').replace(/\s+/g, ' ').trim().slice(0, 31);

function _misBookPlan({ sheets, slugs, format }) {
  const fmtOf = (f) => (f === 'template' ? 'template' : 'raw');
  const src = Array.isArray(sheets) && sheets.length
    ? sheets.map(s => (s && typeof s === 'object' ? s : { slug: s }))
    : (Array.isArray(slugs) ? slugs : String(slugs || '').split(','))
        .map(s => ({ slug: s, format }));
  const plan = src
    .map(s => ({ slug: String(s.slug || '').trim().toLowerCase(),
                 sheet: _misSheetName(s.sheet),
                 format: fmtOf(s.format) }))
    .filter(s => s.slug);
  if (!plan.length) throw new Error('Pick at least one report');
  if (plan.length > MIS_BOOK_MAX) throw new Error(`At most ${MIS_BOOK_MAX} reports in one workbook`);
  const bad = plan.find(s => !MIS_SLUG_RE.test(s.slug));
  if (bad) throw new Error(`bad report URL: ${bad.slug}`);
  const seen = new Set();
  for (const s of plan) {
    if (!s.sheet) continue;                       // blank = report name, checked once it is known
    const k = s.sheet.toUpperCase();
    if (seen.has(k)) throw new Error(`Two sheets are both called "${s.sheet}" - sheet names must differ`);
    seen.add(k);
  }
  return plan;
}

/* THE TWO KINDS OF SAVED REPORT A WORKBOOK CAN HOLD. The runner below is written once; what differs
   is here:
     mis  MIS Reports       - a DATE RANGE (from / to); raw column names; templates/MIS.
     inv  Inventory Reports - ONE AS-OF DAY (a fixed date, or the latest ET reading / IST yesterday
                              resolved at run time); units K-Lakh or pcs-Rs; LABEL column names
                              (OP-STK-Q) with the raw keys (OP_Q) added so a template may name
                              either, exactly as the single-report pour allows; templates/INV.
   A book holds ONE kind: an MIS range and an inventory as-of are different questions, and a
   workbook mixing them would put two dates on tabs meant to be read side by side. */
const _invBookLabel = (c) => (/^(SM|PM):/.test(String(c)) ? String(c).slice(3) : _invLabel(c));
const _BOOK_KINDS = {
  mis: {
    label: 'MIS', defs: '/sf-mis-report/defs', exp: '/sf-mis-report/export',
    body: (slug, per) => ({ slug, from_date: per.from, to_date: per.to, col_filters: [] }),
    tplPath: (s) => misTplPath(s), tplRows: (s) => misTplRows(s),
    dimLabels: (d) => ((d.definition && d.definition.group_by) || []),
    aliases: () => [],
    tokens: (per, name) => ({ FROM: per.from, TO: per.to, DATE: per.from, REPORT: name }),
    period: (per) => `${per.from} -> ${per.to}`,
    stem: (per) => `${per.from}_to_${per.to}`,
  },
  inv: {
    label: 'Inventory', defs: '/sf-inv-report/defs', exp: '/sf-inv-report/export',
    body: (slug, per) => ({ slug, ...(per.asOf ? { as_of: per.asOf } : {}),
                            ...(per.units ? { units: per.units } : {}) }),
    tplPath: (s) => invTplPath(s), tplRows: (s) => invTplRows(s),
    // The export heads a store-master (SM:) column with its bare name too, not only PM: - see
    // via_export in sf_vert_inv_art.py - so both prefixes come off here.
    dimLabels: (d) => ((d.definition && d.definition.group_by) || []).map(_invBookLabel),
    // [rawKey, label] for every report column whose CSV header is a label.
    aliases: (d) => [...((d.definition && d.definition.group_by) || []),
                     ...((d.definition && d.definition.measures) || [])]
      .map(c => [c, _invBookLabel(c)]).filter(([c, l]) => c !== l),
    tokens: (per, name) => ({ DATE: per.asOf || '', AS_OF: per.asOf || '', REPORT: name }),
    period: (per) => `as of ${per.asOf || 'latest'}`,
    stem: (per) => `${per.asOf || 'latest'}`,
  },
};

async function _bookDefs(K, slugs) {
  const r = await _mlCall(K.defs,
    { query: `?slugs=${encodeURIComponent(slugs.join(','))}`, timeoutMs: 120_000 });
  return r.json().reports || [];
}

/* One report's export, as { columns, rows, asOf } where rows is an async iterable of arrays. The
   body is the same one that report's single-file CSV export sends, so a sheet holds exactly the
   rows that file would. A mid-stream break becomes a marker row rather than a throw - the writer is
   half-way through this sheet and a throw would leave the whole workbook unwritable. `asOf` is the
   day an inventory export actually read, taken from its filename, so the rest of the book can be
   pinned to it. */
async function _bookSource(job, K, slug, per) {
  const csv = require('csv-parser');
  const { pipeline } = require('stream');
  const r = await postStream(`${_DATAV2_ML()}${K.exp}`, K.body(slug, per), { totalMs: MIS_POST_TIMEOUT_MS });
  if (!r.ok) throw new Error(await _mlBad(r, `ml-engine ${K.exp}`));
  const cd = String((r.stream.headers || {})['content-disposition'] || '');
  const asOf = (/_(\d{4}-\d{2}-\d{2})(?:_K_LAKH)?\.csv/.exec(cd) || [])[1] || null;
  const parser = pipeline(r.stream, csv({ headers: false }), () => { /* surfaced by the iterator */ });
  const it = parser[Symbol.asyncIterator]();
  const head = await it.next();
  const columns = head.done ? []
    : Object.values(head.value).map((c, i) => (i === 0 ? String(c).replace(/^﻿/, '') : String(c)));
  async function* rows() {
    let n = 0;
    try {
      for (;;) {
        if (job.cancel) { r.stream.destroy(); return; }
        const x = await it.next();
        if (x.done) return;
        yield Object.values(x.value);
        // Keeps the scheduler's stall clock moving through one very large sheet.
        if (++n % 10000 === 0) job.staged = (job.staged || 0) + 1;
      }
    } catch (e) {
      const msg = `${slug}: export broke off after ${n} row(s) - ${_errText.explainError(e)}`;
      job.errors.push(msg.slice(0, 300));
      yield [`!! INCOMPLETE - ${msg}`];
    }
  }
  return { columns, rows: rows(), asOf };
}

/* Writes the workbook to outPath. Returns { sheets, rows }. `per` is the period and may be filled
   in along the way: an inventory book asked for the LATEST reading pins every later sheet to the
   day the first sheet actually read, so a new ET load landing mid-build cannot split the book
   across two days. */
async function _misBookWrite(job, { K, plan, per, outPath }) {
  const ExcelJS = require('exceljs');
  const fs = require('fs');
  const { streamTabsIntoTemplate } = require('../utils/dReportClusterTemplate');

  const defs = await _bookDefs(K, [...new Set(plan.map(p => p.slug))]);
  const bySlug = new Map(defs.map(d => [d.slug, d]));
  const ww = new ExcelJS.stream.xlsx.WorkbookWriter({
    filename: outPath, useStyles: true, useSharedStrings: false,
  });
  const used = new Set();                 // tab names across every report, raw and template alike
  let sheets = 0, rows = 0;
  job.total = plan.length;

  for (const { slug, sheet, format } of plan) {
    if (job.cancel) break;
    const d = bySlug.get(slug);
    // The tab: the name typed for it, else the report's own. `used` still de-duplicates, which
    // only ever bites a blank name that collides with a typed one - never two typed names, which
    // _misBookPlan has already refused.
    const name = sheet || _misSheetName((d && d.name) || slug);
    job.current = `${name} ${K.period(per)}`;
    try {
      if (!d) throw new Error(`no saved ${K.label} report with this URL (deleted or renamed?)`);
      const src = await _bookSource(job, K, slug, per);
      if (src.asOf && !per.asOf && K === _BOOK_KINDS.inv) per.asOf = src.asOf;
      const dims = new Set(K.dimLabels(d).map(c => String(c).toUpperCase()));
      const textCols = new Set();
      src.columns.forEach((c, i) => { if (dims.has(String(c).toUpperCase())) textCols.add(i); });

      let useTemplate = format === 'template';
      if (useTemplate && !fs.existsSync(K.tplPath(slug))) {
        job.errors.push(`${name}: no format template uploaded - wrote a raw sheet instead`);
        useTemplate = false;
      }
      /* The raw keys ride along ONLY for a template, whose header may name either spelling. A raw
         sheet carries the export's own header, once - duplicated columns would be noise there. */
      const al = useTemplate ? K.aliases(d)
        .map(([key, label]) => [key, src.columns.findIndex(c => String(c).toUpperCase() === String(label).toUpperCase())])
        .filter(([, i]) => i >= 0) : [];
      const tabRows = al.length
        ? (async function* () { for await (const rec of src.rows) yield rec.concat(al.map(([, i]) => rec[i])); })()
        : src.rows;
      const tab = { name, columns: [...src.columns, ...al.map(([key]) => key)], rows: tabRows, textCols,
                    tokens: K.tokens(per, name) };
      const r = useTemplate
        ? await streamTabsIntoTemplate([tab], { templatePath: K.tplPath(slug),
            ...K.tplRows(slug), writer: ww, usedNames: used })
        : await _streamRawTabs([tab], null, { writer: ww, used });
      sheets += r.sheets; rows += r.rows;
    } catch (e) {
      // The sheet still appears, carrying the reason: a tab silently missing from a circulated
      // workbook reads as "that report had no data", which is the wrong conclusion to hand anyone.
      const msg = _errText.explainError(e);
      job.errors.push(`${name}: ${msg}`.slice(0, 300));
      const r = await _streamRawTabs(
        [{ name, columns: ['ERROR'], rows: [[`Could not build this report: ${msg}`]] }],
        null, { writer: ww, used });
      sheets += r.sheets;
    }
    job.done = (job.done || 0) + 1;
  }
  await ww.commit();
  return { sheets, rows };
}

async function _runMisBook(jobId, { kind, plan, per, base, bookName, download }) {
  const job = _dumpJobs.get(jobId);
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const K = _BOOK_KINDS[kind];
  job.status = 'running';

  let outDir;
  if (download) {
    outDir = os.tmpdir();
  } else {
    // The same dated subfolder the single-report dumps write into.
    outDir = path.join(base, _dateStamp());
    _ensureOutDir(outDir);
  }
  // Staged under a job-unique name in the SAME directory and renamed at the end, so a reader
  // watching the folder never sees a half-written workbook. The final name is only known then: an
  // inventory book asked for the latest reading learns its as-of day from the first sheet.
  const tmpPath = path.join(outDir, `${_fileHead(job, bookName)}_${jobId}.xlsx.part`);
  try {
    const r = await _misBookWrite(job, { K, plan, per, outPath: tmpPath });
    job.sheets = r.sheets; job.rows = r.rows;
  } catch (e) {
    try { fs.unlinkSync(tmpPath); } catch (_) { /* never created */ }
    throw e;
  }
  if (job.cancel) {
    try { fs.unlinkSync(tmpPath); } catch (_) { /* nothing to clean */ }
    job.status = 'failed';
    job.error = 'Stopped by user - workbook discarded';
    return;
  }
  const filename = `${_fileHead(job, bookName)}_${K.stem(per)}.xlsx`;
  const outPath = download
    ? path.join(outDir, `misbook_${process.pid}_${jobId}.xlsx`)
    : path.join(outDir, filename);
  fs.renameSync(tmpPath, outPath);
  if (download) {
    _misBookFiles.set(jobId, { path: outPath, filename });
    // A download nobody collects must not sit in the temp dir for ever.
    setTimeout(() => {
      const f = _misBookFiles.get(jobId);
      _misBookFiles.delete(jobId);
      if (f) { try { fs.unlinkSync(f.path); } catch (_) { /* already collected */ } }
    }, 60 * 60 * 1000).unref();
  }
  job.files = 1;
  job.status = 'done';
  job.current = '';
}

/* kind 'mis':  dateRule (_MIS_DATE_RULES) or an explicit from + to.
   kind 'inv':  dateRule 'latest' | 'yesterday', or an explicit asOf; units '' (each report's own),
                'kl' or 'raw' for the whole book. */
function _startMisBookInternal({ kind = 'mis', sheets, slugs, dateRule, format = 'raw', base,
                                 bookName, from = null, to = null, asOf = null, units = '',
                                 download = false }) {
  if (!_BOOK_KINDS[kind]) throw new Error(`unknown workbook kind: ${kind}`);
  const plan = _misBookPlan({ sheets, slugs, format });
  const _base = String(base || '').trim();
  if (!download && !_base) throw new Error('base folder is required');
  const ymd = /^\d{4}-\d{2}-\d{2}$/;
  let per, rule;
  if (kind === 'inv') {
    rule = String(dateRule || 'latest');
    if (!_INV_DATE_RULES.includes(rule)) throw new Error(`dateRule must be one of ${_INV_DATE_RULES.join(', ')}`);
    if (asOf && !ymd.test(String(asOf))) throw new Error('as-of must be YYYY-MM-DD');
    const u = ['kl', 'raw'].includes(units) ? units : '';
    // Resolved HERE for 'yesterday' (IST); 'latest' stays null and the first sheet pins it.
    per = { asOf: asOf ? String(asOf) : _invResolveAsOf(rule), units: u };
  } else {
    rule = String(dateRule || 'yesterday');
    if (!_MIS_DATE_RULES.includes(rule)) throw new Error(`dateRule must be one of ${_MIS_DATE_RULES.join(', ')}`);
    const fixed = (from && to) ? { from: String(from), to: String(to) } : null;
    if (fixed && !(ymd.test(fixed.from) && ymd.test(fixed.to))) throw new Error('from / to must be YYYY-MM-DD');
    per = fixed || _misResolveRange(rule);
  }
  const _name = _misSafe(String(bookName || '').trim() || (kind === 'inv' ? 'INV_REPORTS' : 'MIS_REPORTS'));

  /* A download is never de-duplicated against another person's identical click: each wants its
     own file to collect. A folder dump is, exactly like the single-report dumps. */
  const sig = download ? `book-dl|${Date.now()}|${Math.random()}`
    : `book|${kind}|${JSON.stringify(plan)}|${JSON.stringify(per)}|${_name}|${_base}`;
  const existing = _dumpLocks.get(sig);
  if (existing) return { jobId: existing };

  const jobId = 'dump_' + Date.now() + '_' + (++_dumpSeq);
  _dumpJobs.set(jobId, { status: 'queued', files: 0, total: plan.length, done: 0, error: null,
                         current: '', errors: [], startedAt: Date.now(), sig });
  _dumpLocks.set(sig, jobId);
  _withDumpSlot(() => _runMisBook(jobId, { kind, plan, per, base: _base,
                                          bookName: _name, download }), jobId)
    .catch(e => { const j = _dumpJobs.get(jobId); if (j) { j.status = 'failed'; j.error = e.message; } })
    .finally(() => {
      _dumpLocks.delete(sig);
      setTimeout(() => _dumpJobs.delete(jobId), 60 * 60 * 1000);
    });
  return { jobId };
}

/* The page's "Export workbook": start it, hand back a job id. The browser polls
   /sf-gandola-report-dump/status/:jobId and then collects the file from /sf-mis-book-file. */
router.post('/sf-mis-book', asyncHandler(async (req, res) => {
  const { sheets, slugs, from_date, to_date, format, book_name } = req.body || {};
  if (!from_date || !to_date) return res.status(400).json({ error: 'From and To are required' });
  try {
    const { jobId } = _startMisBookInternal({
      kind: 'mis', sheets, slugs, from: from_date, to: to_date, format, bookName: book_name, download: true,
    });
    res.json({ jobId });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
}));

// The Inventory Reports twin. as_of blank = the latest ET reading; units blank = each report's own.
router.post('/sf-inv-book', asyncHandler(async (req, res) => {
  const { sheets, as_of, units, book_name } = req.body || {};
  try {
    const { jobId } = _startMisBookInternal({
      kind: 'inv', sheets, dateRule: 'latest', asOf: as_of || null, units, bookName: book_name,
      download: true,
    });
    res.json({ jobId });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
}));

/* Collect a finished workbook. One-shot: the temp file is deleted once it has been sent (or the
   client gave up), so a second click asks for a fresh export rather than a stale one. */
router.get('/sf-mis-book-file/:jobId', (req, res) => {
  const fs = require('fs');
  const f = _misBookFiles.get(req.params.jobId);
  if (!f || !fs.existsSync(f.path)) {
    return res.status(404).json({ error: 'That workbook is not ready, or was already downloaded.' });
  }
  _misBookFiles.delete(req.params.jobId);
  res.setHeader('Content-Type',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${f.filename}"`);
  res.setHeader('Content-Length', String(fs.statSync(f.path).size));
  const rd = fs.createReadStream(f.path);
  res.on('close', () => {
    rd.destroy();
    try { fs.unlinkSync(f.path); } catch (_) { /* already gone */ }
  });
  rd.pipe(res);
});

/* ── INVENTORY REPORT DUMP ────────────────────────────────────────────────────────────────────
   A saved Inventory Report (/sf-inv-report) written to the dump folder - the MIS dump's shape (same
   _dumpJobs registry, dated subfolder, level split into one file per combination, .part then rename)
   with ONE difference: an inventory report is a SNAPSHOT, so its date rule picks an AS-OF day, not a
   range. 'latest' (the default) is the newest ET_STOCK_DATA reading, resolved by ml-engine at THIS
   firing; 'yesterday' is IST yesterday. Either is built on first use by the engine itself. */
const _INV_DATE_RULES = ['latest', 'yesterday'];
const INV_SLUG_RE = /^[a-z0-9][a-z0-9-]{1,60}$/;

function _invResolveAsOf(rule) {
  if (rule !== 'yesterday') return null;             // null = let the engine pick the latest reading
  const istNow = new Date(Date.now() + 5.5 * 3600e3);
  return new Date(istNow.getTime() - 864e5).toISOString().slice(0, 10);
}

async function _invWriteFile(job, { slug, asOf, filters, suffix, base, units, useTemplate, scope }) {
  const fs = require('fs');
  const path = require('path');
  const { pipeline } = require('stream/promises');
  const outPath = path.join(base, `${_fileHead(job, String(slug).toUpperCase())}_${asOf}${suffix ? `__${suffix}` : ''}.${useTemplate ? 'xlsx' : 'csv'}`);
  const tmpPath = `${outPath}.part`;
  // The page's own filters first, then this level's value on top (same column = overlap).
  const cf = { ...((scope && scope.colFilters) || {}) };
  const levelConds = [];
  Object.entries(filters || {}).forEach(([k, v]) => {
    if (INV_FILTER_COLS.has(k)) { cf[k] = v; return; }
    // One value per file for a plain split; several for a PACKED file (whole values of the level).
    const vals = (v || []).filter(x => x !== '(blank)');
    if (vals.length) levelConds.push({ col: k, op: 'in', vals });
    else if ((v || []).length) levelConds.push({ col: k, op: 'blank' });
  });
  const dimConds = [...((scope && scope.dimConds) || []), ...levelConds];
  const body = { slug, as_of: asOf, col_filters: cf, ...(units ? { units } : {}),
                 ...(dimConds.length ? { dim_conds: dimConds } : {}),
                 ...(scope && scope.measConds ? { meas_conds: scope.measConds } : {}),
                 ...(scope && scope.search ? { search: scope.search } : {}) };
  if (useTemplate) {
    fs.writeFileSync(tmpPath, Buffer.from(await _invTemplateBuffer(slug, body)));
    if (job.cancel) { try { fs.unlinkSync(tmpPath); } catch (_) { /* gone */ } return false; }
    fs.renameSync(tmpPath, outPath);
    return true;
  }
  const r = await postStream(`${_DATAV2_ML()}/sf-inv-report/export`, body, { totalMs: MIS_POST_TIMEOUT_MS });
  if (!r.ok) throw new Error(await _mlBad(r, 'ml-engine /sf-inv-report/export'));
  try {
    await pipeline(r.stream, fs.createWriteStream(tmpPath));
  } catch (e) {
    try { fs.unlinkSync(tmpPath); } catch (_) { /* already gone */ }
    throw new Error(`ml-engine /sf-inv-report/export broke off part-way through writing `
      + `${path.basename(outPath)} (${_errText.explainError(e)}); the partial file was discarded.`);
  }
  if (job.cancel) { try { fs.unlinkSync(tmpPath); } catch (_) { /* nothing to clean */ } return false; }
  fs.renameSync(tmpPath, outPath);
  return true;
}

/* A level-split Inventory Report dump off ONE Snowflake read. ml-engine's /split runs the report
   once for every value, ordered by the levels, as NDJSON; that is spooled to a temp file first (a
   few minutes) so a slow template pour never holds a Snowflake result open for hours, then walked
   once: each run of equal keys is one file, written exactly as _invWriteFile writes it.
   Throws only while spooling - before any file exists - so the caller can fall back safely. */
async function _invSplitDump(jobId, job, { slug, asOf, lv, base, units, useTemplate, scope, defUnits, name }) {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const readline = require('readline');
  const { pipeline } = require('stream/promises');
  const body = { slug, as_of: asOf, columns: lv, col_filters: (scope && scope.colFilters) || {},
                 ...(units ? { units } : {}),
                 ...(scope && scope.dimConds ? { dim_conds: scope.dimConds } : {}),
                 ...(scope && scope.measConds ? { meas_conds: scope.measConds } : {}),
                 ...(scope && scope.search ? { search: scope.search } : {}) };
  const spool = path.join(os.tmpdir(), `inv_split_${jobId}.ndjson`);
  job.current = `reading every ${lv.join(' + ')} in one go`;
  try {
    const r = await postStream(`${_DATAV2_ML()}/sf-inv-report/split?mode=${useTemplate ? 'rows' : 'csv'}`,
      body, { totalMs: MIS_POST_TIMEOUT_MS });
    if (!r.ok) throw new Error(await _mlBad(r, 'ml-engine /sf-inv-report/split'));
    const stop = setInterval(() => { if (job.cancel) r.stream.destroy(new Error('stopped by user')); }, 2000);
    try {
      await pipeline(r.stream, fs.createWriteStream(spool));
    } finally {
      clearInterval(stop);
    }
    // A finished read ends on the {"end": true} trailer; without it the read broke off part-way.
    const size = fs.statSync(spool).size;
    const fd = fs.openSync(spool, 'r');
    const tail = Buffer.alloc(Math.min(size, 256));
    fs.readSync(fd, tail, 0, tail.length, size - tail.length);
    fs.closeSync(fd);
    if (!job.cancel && !/\{"end": true, "rows": \d+\}\s*$/.test(tail.toString('utf8'))) {
      throw new Error('ml-engine /sf-inv-report/split broke off before its last row');
    }
  } catch (e) {
    try { fs.unlinkSync(spool); } catch (_) { /* never made */ }
    if (job.cancel) return { ok: true };
    throw e;
  }

  const n = lv.length;
  const tplUnits = units || defUnits || 'kl';
  let head = null, key = null, vals = null, rows = [];
  const flush = async () => {
    const label = lv.map((l, i) => `${l}=${vals[i]}`).join(', ');
    job.current = label;
    const suffix = lv.map((l, i) => `${_misSafe(l)}_${_misSafe(vals[i])}`).join('__');
    const outPath = path.join(base, `${_fileHead(job, String(slug).toUpperCase())}_${asOf}__${suffix}.${useTemplate ? 'xlsx' : 'csv'}`);
    const tmpPath = `${outPath}.part`;
    try {
      if (useTemplate) {
        if (rows.length > INV_TPL_MAX) {
          throw new Error(`${rows.length.toLocaleString('en-IN')} rows is more than a formatted sheet holds `
            + `(${INV_TPL_MAX.toLocaleString('en-IN')}). Split it by a finer level or export raw CSV.`);
        }
        const run = { columns: head.columns, rows, asOf, name: name || slug };
        fs.writeFileSync(tmpPath, Buffer.from(await _invTplFromRun(slug, run, tplUnits)));
      } else {
        fs.writeFileSync(tmpPath, `${head.header_csv}\r\n${rows.join('\r\n')}\r\n`);
      }
      if (job.cancel) { try { fs.unlinkSync(tmpPath); } catch (_) { /* gone */ } return; }
      fs.renameSync(tmpPath, outPath);
      job.files++;
    } catch (e) {
      try { fs.unlinkSync(tmpPath); } catch (_) { /* never made */ }
      job.errors.push(`${label}: ${e.message}`.slice(0, 300));
    }
  };
  const rl = readline.createInterface({ input: fs.createReadStream(spool), crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (!line) continue;
      if (!head) { head = JSON.parse(line); continue; }
      const a = JSON.parse(line);
      if (!Array.isArray(a)) continue;   // the {"end": true} trailer
      const k = JSON.stringify(a.slice(0, n));
      if (k !== key) {
        if (key !== null) await flush();
        if (job.cancel) break;
        key = k; vals = a.slice(0, n); rows = [];
      }
      rows.push(useTemplate ? a.slice(n) : a[n]);
    }
    if (key !== null && !job.cancel) await flush();
  } finally {
    rl.close();
    try { fs.unlinkSync(spool); } catch (_) { /* already gone */ }
  }
  return { ok: true };
}

async function _runInvDump(jobId, { slug, dateRule, base, levels, units, format, asOfFixed, scope,
                                    packRows = false }) {
  const job = _dumpJobs.get(jobId);
  const path = require('path');
  job.status = 'running';
  const outDir = path.join(base, _dateStamp());
  _ensureOutDir(outDir);
  // Template falls back to CSV (noted on the run) rather than failing, as the MIS dump does.
  let useTemplate = format === 'template';
  if (useTemplate && !require('fs').existsSync(invTplPath(slug))) {
    job.errors.push(`${slug}: no format template uploaded - wrote CSV instead`);
    useTemplate = false;
  }
  // One probe: proves the report exists and pins the as-of date every file of this run uses, so a
  // split cannot straddle a build that lands mid-run. /as-of runs nothing; the older /run probe of
  // one row cost a grid report the whole estate's query twice (~2.7 min for ALL-GRID).
  const want = asOfFixed || _invResolveAsOf(dateRule);
  const first = await (await _misPostJson('/sf-inv-report/as-of', { slug, as_of: want })
    .catch(() => _misPostJson('/sf-inv-report/run', { slug, as_of: want, page: 1, limit: 1 }))).json();
  const asOf = first.asOf;
  job.current = `${slug} as of ${asOf}`;
  const lv = (levels || []).filter(Boolean);
  if (!lv.length) {
    job.total = 1;
    if (await _invWriteFile(job, { slug, asOf, filters: {}, suffix: '', base: outDir, units, useTemplate, scope })) job.files = 1;
  } else if (!(packRows && await _dumpPacked(job, {
    level: lv[0],
    // A formatted file holds INV_TPL_MAX rows (_invTemplateBuffer refuses more), a CSV one Excel sheet.
    cap: useTemplate ? INV_TPL_MAX : DUMP_PACK_ROWS,
    write: (f, suffix) => _invWriteFile(job, { slug, asOf, filters: f, suffix, base: outDir, units,
                                              useTemplate, scope }),
    values: async () => (await _misPostJson('/sf-inv-report/values',
      { slug, as_of: asOf, columns: [lv[0]], with_counts: true,
        col_filters: (scope && scope.colFilters) || {},
        ...(scope && scope.dimConds ? { dim_conds: scope.dimConds } : {}) })).json(),
  }))) {
    const j = await (await _misPostJson('/sf-inv-report/values',
      { slug, as_of: asOf, columns: lv, col_filters: (scope && scope.colFilters) || {},
        ...(scope && scope.dimConds ? { dim_conds: scope.dimConds } : {}) })).json();
    const plan = j.combos || [];
    if (!plan.length) job.errors.push(`${lv.join(' + ')}: no values on ${asOf} - nothing written`);
    job.total = plan.length;
    /* ONE read for every value, cut into files here (see sf_vert_inv_art.via_split). Only if that
       read fails BEFORE a file is written does the run fall back to one Snowflake run per value
       below - the old path, still correct, just ~13 s a value slower. */
    let split = { ok: false };
    if (plan.length) {
      try {
        split = await _invSplitDump(jobId, job, { slug, asOf, lv, base: outDir, units, useTemplate, scope,
                                                  defUnits: first.units, name: first.name });
      } catch (e) {
        job.errors.push(`one-read split failed (${e.message}) - writing one run per value instead`.slice(0, 300));
      }
    }
    for (const combo of (split.ok ? [] : plan)) {
      if (job.cancel) break;
      const label = lv.map((l, i) => `${l}=${combo[i]}`).join(', ');
      job.current = label;
      const filters = {};
      lv.forEach((l, i) => { filters[l] = [combo[i]]; });
      const suffix = lv.map((l, i) => `${_misSafe(l)}_${_misSafe(combo[i])}`).join('__');
      try {
        if (await _invWriteFile(job, { slug, asOf, filters, suffix, base: outDir, units, useTemplate, scope })) job.files++;
      } catch (e) {
        job.errors.push(`${label}: ${e.message}`.slice(0, 300));
      }
    }
  }
  if (job.cancel) { job.status = 'failed'; job.error = `Stopped by user - ${job.files} file(s) written`; return; }
  job.status = job.files ? 'done' : 'failed';
  if (!job.files) job.error = job.errors[0] || 'No files written';
  job.current = '';
}

function _startInvDumpInternal({ slug, dateRule = 'latest', base, levels = [], units = null, format = 'raw',
                                asOf = null, colFilters = null, dimConds = null, measConds = null, search = null,
                                levelValues = null, packRows = false }) {
  if (!INV_SLUG_RE.test(String(slug || ''))) throw new Error('bad report URL');
  if (!_INV_DATE_RULES.includes(String(dateRule))) {
    throw new Error(`dateRule must be one of ${_INV_DATE_RULES.join(', ')}`);
  }
  const _base = String(base || '').trim();
  if (!_base) throw new Error('base folder is required');
  const _levels = (Array.isArray(levels) ? levels : []).map(String).filter(Boolean);
  const _units = units === 'raw' || units === 'kl' ? units : null;   // null = the report's own units
  const _format = format === 'template' ? 'template' : 'raw';
  // An on-demand run ("Write to folder") pins the page's as-of date and carries its scope; a
  // schedule stores only the rule.
  const _asOf = /^\d{4}-\d{2}-\d{2}$/.test(String(asOf || '')) ? String(asOf) : null;
  const scope = { colFilters: colFilters && typeof colFilters === 'object' ? colFilters : null,
                  dimConds: Array.isArray(dimConds) && dimConds.length ? dimConds : null,
                  measConds: Array.isArray(measConds) && measConds.length ? measConds : null,
                  search: search ? String(search) : null };
  /* A schedule's picked values per level (ZONE: NORTH, SOUTH ...) narrow the WHOLE dump - the split
     plan and packing only ever see them. A level that is a filter column goes in as a filter; any
     other (store / product master, GEN_ART ...) as a condition, the same two routes _invWriteFile
     takes for one value. Only levels still chosen count; nothing picked = every value. */
  const _lvv = levelValues && typeof levelValues === 'object' ? levelValues : {};
  for (const l of _levels) {
    const vals = (Array.isArray(_lvv[l]) ? _lvv[l] : []).map(String).filter(Boolean);
    if (!vals.length) continue;
    if (INV_FILTER_COLS.has(l)) {
      scope.colFilters = { ...(scope.colFilters || {}), [l]: vals };
    } else {
      const nb = vals.filter(v => v !== '(blank)');
      scope.dimConds = [...(scope.dimConds || []),
        nb.length ? { col: l, op: 'in', vals: nb } : { col: l, op: 'blank' }];
    }
  }
  const _pack = !!packRows && _levels.length > 0;
  const sig = `inv|${slug}|${_asOf || dateRule}|${_levels.join(',')}|${_units || ''}|${_format}|${_base}|${JSON.stringify(scope)}`
            + `|${_pack ? 'pack' : 'each'}`;
  const existing = _dumpLocks.get(sig);
  if (existing) return { jobId: existing };
  const jobId = 'dump_' + Date.now() + '_' + (++_dumpSeq);
  _dumpJobs.set(jobId, { status: 'queued', files: 0, total: 1, error: null, current: '',
                         errors: [], startedAt: Date.now(), sig });
  _dumpLocks.set(sig, jobId);
  _withDumpSlot(() => _runInvDump(jobId, { slug, dateRule, base: _base, levels: _levels, units: _units,
                                          format: _format, asOfFixed: _asOf, scope,
                                          packRows: _pack }), jobId)
    .catch(e => { const j = _dumpJobs.get(jobId); if (j) { j.status = 'failed'; j.error = e.message; } })
    .finally(() => {
      _dumpLocks.delete(sig);
      setTimeout(() => _dumpJobs.delete(jobId), 60 * 60 * 1000);
    });
  return { jobId };
}

/* ── The day-wise LOAD, schedulable ───────────────────────────────────────────────────────────
   Runs the two day-wise loader procs - the same thing the "Load from proc" panel does on the
   Variant Article page - so the facts can refresh nightly instead of someone remembering to click.

   NOT A DUMP: it writes no files, so it carries no folder, levels or format. It rides _dumpJobs
   anyway, because status / progress / cancel / the stall watchdog are all keyed on that registry
   and a second registry would have to reimplement every one of them.

   The date rule is resolved HERE, at fire time, for the same reason the MIS dump resolves its
   own: a schedule holding fixed dates would reload the same days forever and never pick up
   yesterday. Both share _misResolveRange, so the dump and the load that feeds it can never
   disagree about what "yesterday" means.                                                       */
async function _runMisLoad(jobId, { dateRule, stores }) {
  const job = _dumpJobs.get(jobId);
  const { from, to } = _misResolveRange(dateRule);
  const who = (stores && stores.length) ? `${stores.length} store(s)` : 'all stores';

  job.status = 'running';
  // Two procs, sale then stock - progress counts PROCEDURES finished, not files, exactly as the
  // KPI load's run rows do.
  job.total = 2;
  job.current = `${from} -> ${to}, ${who}`;

  // _mlCall, not a bare fetch: this runs on a schedule, so whatever it throws IS the run row's
  // error message — "fetch failed" there names neither the endpoint nor the cause.
  const r = await _mlCall('/sf-var-combined/load', {
    method: 'POST',
    // triggered_by is what lets BRONZE.MIS_LOAD_RUN separate "the schedule ran" from "somebody
    // clicked Load" — the distinction the whole run log exists for, since a nightly load that
    // silently stopped firing looks identical to one nobody happened to run.
    // heal_days: before loading, re-fill the ET block of any of the previous 7 days that a
    // too-early night loaded without it (ml-engine _et_heal). Insert-only, so it is a no-op on a
    // clean week.
    body: { from_date: from, to_date: to, stores: stores || [],
            triggered_by: 'scheduled', operator: 'scheduler', heal_days: 7 },
    timeoutMs: 3_600_000,
  });
  const out = await r.json();

  // The procs report what they deleted and inserted; keep both lines on the run so a night that
  // loaded nothing is visible as such rather than just green.
  if (out.messages) {
    Object.values(out.messages).forEach(m => { if (m) job.errors.push(String(m).slice(0, 300)); });
  }
  Object.entries(out.etHealed || {}).forEach(([d, n]) =>
    job.errors.push(`ET healed ${d}: ${n} rows`));
  job.files = 2;
  // SAP's ET extract had not landed when this ran: the proc still says SUCCESS ("0 LGORT"), but
  // every store's stock is missing for these days and the Day Wise Trend coverage strip goes red.
  // Thrown so the run row turns red and the failure mail goes out; the next night's heal_days pass
  // fills the day once the file is in.
  if ((out.etMissing || []).length) {
    throw new Error(`ET store stock not loaded for ${out.etMissing.join(', ')} - ET_STOCK_DATA had not `
      + `landed yet; the next scheduled load will fill it (or load the day again once it lands)`);
  }
  job.status = 'done';
  job.current = '';
}

/* ── The MIS module HEALTH CHECK, schedulable ─────────────────────────────────────────────────
   Scores the last N days of both day-wise facts against the sources that should have produced
   them, and FAILS the run when they are short.

   Failing is the entire point, and it is why this is a scheduler job rather than a notification
   of its own: DUMP_SCHEDULE_RUN already records a status, a duration and an error per firing, the
   page already shows a red row and LAST_STATUS, and the stall watchdog already covers a check
   that hangs. A separate alerting path would have to re-earn all of that, and would be one more
   thing that can itself silently stop.

   It writes no files, so like _runMisLoad it carries no folder, levels or format — but it rides
   _dumpJobs for the same reason: status, cancel and the watchdog are keyed on that registry.

   The problems come back on job.errors, which the scheduler already persists, so the run history
   says WHICH days were short rather than only that something was.                              */
async function _runMisHealth(jobId, { days }) {
  const job = _dumpJobs.get(jobId);
  job.status = 'running';
  job.total = 1;
  job.current = `scoring the last ${days} days`;

  const r = await _mlCall('/sf-mis-monitor/health',
    { query: `?days=${encodeURIComponent(days)}`, timeoutMs: 600_000 });
  const out = await r.json();

  job.files = 1;
  (out.problems || []).forEach(p => job.errors.push(String(p).slice(0, 300)));
  if (!out.ok) {
    // Thrown, not flagged: a green run with a warning buried in a details pane is how a check
    // gets ignored. The message is the first problem plus a count, so LAST_STATUS and the run
    // row both say what is wrong without anyone opening anything.
    const n = (out.problems || []).length;
    const first = (out.problems || [])[0] || 'the day-wise facts are short';
    throw new Error(n > 1 ? `${first} (+${n - 1} more)` : first);
  }
  job.status = 'done';
  job.current = '';
}

function _startMisHealthInternal({ days = 7 } = {}) {
  let d = parseInt(days, 10);
  if (!Number.isFinite(d)) d = 7;
  d = Math.max(2, Math.min(d, 90));

  const sig = `mishealth|${d}`;
  const existing = _dumpLocks.get(sig);
  if (existing) return { jobId: existing };

  const jobId = 'dump_' + Date.now() + '_' + (++_dumpSeq);
  _dumpJobs.set(jobId, { status: 'queued', files: 0, total: 1, error: null, current: '',
                         errors: [], startedAt: Date.now(), sig });
  _dumpLocks.set(sig, jobId);
  _withDumpSlot(() => _runMisHealth(jobId, { days: d }), jobId)
    .catch(e => { const j = _dumpJobs.get(jobId); if (j) { j.status = 'failed'; j.error = e.message; } })
    .finally(() => {
      _dumpLocks.delete(sig);
      setTimeout(() => _dumpJobs.delete(jobId), 60 * 60 * 1000);
    });
  return { jobId };
}

function _startMisLoadInternal({ dateRule = 'yesterday', stores = [] }) {
  if (!_MIS_DATE_RULES.includes(String(dateRule))) {
    throw new Error(`dateRule must be one of ${_MIS_DATE_RULES.join(', ')}`);
  }
  const _stores = (Array.isArray(stores) ? stores : [])
    .map(v => String(v).trim().toUpperCase()).filter(Boolean);
  if (_stores.some(v => !/^[A-Z0-9_-]{1,20}$/.test(v))) throw new Error('bad store code');

  const sig = `misload|${dateRule}|${_stores.join(',')}`;
  const existing = _dumpLocks.get(sig);
  if (existing) return { jobId: existing };

  const jobId = 'dump_' + Date.now() + '_' + (++_dumpSeq);
  _dumpJobs.set(jobId, { status: 'queued', files: 0, total: 2, error: null, current: '',
                         errors: [], startedAt: Date.now(), sig });
  _dumpLocks.set(sig, jobId);
  _withDumpSlot(() => _runMisLoad(jobId, { dateRule, stores: _stores }), jobId)
    .catch(e => { const j = _dumpJobs.get(jobId); if (j) { j.status = 'failed'; j.error = e.message; } })
    .finally(() => {
      _dumpLocks.delete(sig);
      setTimeout(() => _dumpJobs.delete(jobId), 60 * 60 * 1000);
    });
  return { jobId };
}

async function _runVarPoLoad(jobId, { months }) {
  // RETIRED 2026-11-05: the PO Variant Article page now reads V2RETAIL.GOLD.VW_PO_PENDING_DAILY_SNAP
  // and VW_GRC_DAILY_SNAP, refreshed by Snowflake's own tasks (02:15 / 04:00 IST). Nothing to load,
  // so a schedule still pointing here finishes at once instead of calling the old procedures.
  const job = _dumpJobs.get(jobId);
  job.status = 'done';
  job.files = 0;
  job.current = '';
  job.note = 'skipped - PO/GRC now read from GOLD snapshot views (no load needed); disable this schedule';
  console.log(`[var-po-load] skipped (months=${months}) - source is the GOLD snapshot views`);
}

/* ── DAY WISE TREND MONTH STOCK, schedulable ──────────────────────────────────────────────────
   ml-engine /sf-day-trend/month-load for the running month and `monthsBack` before it: each month
   of BRONZE.MONTH_WISE_ST_VAR_STOCK deleted and re-inserted in one transaction. NOT A DUMP: it
   writes no files and rides _dumpJobs for status, cancel and the watchdog, like _runVarPoLoad. */
async function _runMonthStockLoad(jobId, { monthsBack }) {
  const job = _dumpJobs.get(jobId);
  job.status = 'running';
  job.total = monthsBack + 1;
  job.current = `month stock: this month + ${monthsBack} before`;
  const r = await _mlCall('/sf-day-trend/month-load',
    { method: 'POST', body: { months_back: monthsBack, triggered_by: 'scheduled' }, timeoutMs: 3_600_000 });
  const out = r.json() || {};
  const months = out.months || [];
  job.files = months.length;
  job.status = 'done';
  job.current = '';
  job.note = months.map(m => `${m.month}: ${Number((m.et || 0) + (m.other || 0)).toLocaleString('en-IN')} rows in ${m.secs}s`).join(', ');
  console.log(`[month-stock-load] ${job.note}`);
}

function _startMonthStockLoadInternal({ monthsBack = 1 } = {}) {
  let m = parseInt(monthsBack, 10);
  if (!Number.isFinite(m)) m = 1;
  m = Math.max(0, Math.min(m, 18));

  const sig = 'monthstockload';
  const existing = _dumpLocks.get(sig);
  if (existing) return { jobId: existing };

  const jobId = 'dump_' + Date.now() + '_' + (++_dumpSeq);
  _dumpJobs.set(jobId, { status: 'queued', files: 0, total: m + 1, error: null, current: '',
                         errors: [], startedAt: Date.now(), sig });
  _dumpLocks.set(sig, jobId);
  _withDumpSlot(() => _runMonthStockLoad(jobId, { monthsBack: m }), jobId)
    .catch(e => { const j = _dumpJobs.get(jobId); if (j) { j.status = 'failed'; j.error = e.message; } })
    .finally(() => {
      _dumpLocks.delete(sig);
      setTimeout(() => _dumpJobs.delete(jobId), 60 * 60 * 1000);
    });
  return { jobId };
}

/* ── COMMAND CENTER REBUILD, schedulable ──────────────────────────────────────────────────────
   The MIS Command Center's daily build: the category snapshot (SP_MIS_CEO_BUILD), then the store x
   variant table (SP_MIS_CEO_BUILD_ST_VAR). Moved here from the Snowflake tasks so it shows in this
   scheduler (30-Oct-2026). NOT forced: until the day's sale + stock loads have landed the snapshot
   answers WAITING, so this retries every 10 min for up to `waitMinutes` and then FAILS - the run row
   is the alert. No files; rides _dumpJobs for status, cancel and the watchdog like the loaders above. */
async function _runCcRebuild(jobId, { waitMinutes, force }) {
  const job = _dumpJobs.get(jobId);
  job.status = 'running';
  job.total = 2;
  const deadline = Date.now() + waitMinutes * 60_000;
  for (let attempt = 1; ; attempt += 1) {
    if (job.cancel) throw new Error('Stopped by user');
    job.current = attempt === 1 ? 'building the category snapshot, then the store x variant table'
      : `waiting for the sale / stock loads - try ${attempt}`;
    const r = await _mlCall('/sf-ceo/scheduled-build', { method: 'POST', body: { force, user: 'scheduler' }, timeoutMs: 3_600_000 });
    const out = r.json() || {};
    if (out.state === 'done') {
      job.files = 2;
      job.status = 'done';
      job.current = '';
      job.note = `Snapshot: ${out.snapshot} (${out.snapshotSeconds}s) · Detail: ${out.detail} (${out.detailSeconds}s)`;
      console.log(`[cc-rebuild] ${job.note}`);
      return;
    }
    if (out.state !== 'waiting') throw new Error(`Command Center build failed - snapshot: ${out.snapshot}; detail: ${out.detail || 'not run'}`);
    if (Date.now() + 10 * 60_000 > deadline) throw new Error(`Gave up after ${waitMinutes} min: ${out.snapshot}`);
    for (let i = 0; i < 60 && !job.cancel; i += 1) await new Promise((res) => setTimeout(res, 10_000));
  }
}

function _startCcRebuildInternal({ waitMinutes = 180, force = false } = {}) {
  let w = parseInt(waitMinutes, 10);
  if (!Number.isFinite(w)) w = 180;
  w = Math.max(0, Math.min(w, 600));
  const sig = 'ccrebuild';
  const existing = _dumpLocks.get(sig);
  if (existing) return { jobId: existing };
  const jobId = 'dump_' + Date.now() + '_' + (++_dumpSeq);
  _dumpJobs.set(jobId, { status: 'queued', files: 0, total: 2, error: null, current: '',
                         errors: [], startedAt: Date.now(), sig });
  _dumpLocks.set(sig, jobId);
  _withDumpSlot(() => _runCcRebuild(jobId, { waitMinutes: w, force: !!force }), jobId)
    .catch(e => { const j = _dumpJobs.get(jobId); if (j) { j.status = 'failed'; j.error = e.message; } })
    .finally(() => {
      _dumpLocks.delete(sig);
      setTimeout(() => _dumpJobs.delete(jobId), 60 * 60 * 1000);
    });
  return { jobId };
}

function _startVarPoLoadInternal({ months = 12 } = {}) {
  let m = parseInt(months, 10);
  if (!Number.isFinite(m)) m = 12;
  m = Math.max(1, Math.min(m, 26));                   // 26 months stays inside the endpoint's 800 days

  const sig = `varpoload|${m}`;
  const existing = _dumpLocks.get(sig);
  if (existing) return { jobId: existing };

  const jobId = 'dump_' + Date.now() + '_' + (++_dumpSeq);
  _dumpJobs.set(jobId, { status: 'queued', files: 0, total: 2, error: null, current: '',
                         errors: [], startedAt: Date.now(), sig });
  _dumpLocks.set(sig, jobId);
  _withDumpSlot(() => _runVarPoLoad(jobId, { months: m }), jobId)
    .catch(e => { const j = _dumpJobs.get(jobId); if (j) { j.status = 'failed'; j.error = e.message; } })
    .finally(() => {
      _dumpLocks.delete(sig);
      setTimeout(() => _dumpJobs.delete(jobId), 60 * 60 * 1000);
    });
  return { jobId };
}

/* ── VERTICAL INVENTORY (ARTICLE) REBUILD, schedulable ───────────────────────────────────────
   What the page's Rebuild button does, on a cron: re-reads every source for one as-of date and
   replaces its stored slice in BRONZE.MIS_VERT_INV_ART (~55 s, ~23M rows), so the page, every
   Inventory Report and their dumps read a morning build rather than whatever the first opener
   built before the feeds landed. NOT A DUMP: it writes no files; it rides _dumpJobs for status,
   cancel and the watchdog, like _runMisLoad. 'latest' = the newest ET_STOCK_DATA reading. */
const _VIB_DATE_RULES = ['latest', 'yesterday'];

async function _runVertInvBuild(jobId, { dateRule }) {
  const job = _dumpJobs.get(jobId);
  job.status = 'running';
  const asOf = _invResolveAsOf(dateRule);            // null = the engine's latest ET reading
  job.current = `rebuilding ${asOf || 'the latest ET reading'}`;
  job.total = 2;
  const r = await _mlCall('/sf-vert-inv-art/build',
    { method: 'POST', body: { as_of: asOf, user: 'scheduler' }, timeoutMs: 1_800_000 });
  const out = r.json();
  const b = (out && out.build) || {};
  job.files = 1;
  /* THEN the Inventory Dashboard (/sf-inv-dash) for the SAME date. Its stored slice
     (BRONZE.MIS_INV_DASH_OPT) is derived from the article slice and is only built when absent, so a
     dashboard date opened before this rebuild would otherwise keep the old stock. Chained here, in
     order, rather than a second schedule that could fire before the first had finished. */
  job.current = `Inventory Dashboard ${out.asOf}`;
  const r2 = await _mlCall('/sf-inv-dash/build',
    { method: 'POST', body: { as_of: out.asOf, user: 'scheduler' }, timeoutMs: 1_800_000 });
  const b2 = (r2.json() || {}).build || {};
  job.files = 2;
  job.status = 'done';
  job.current = '';
  job.note = `${out.asOf}: article ${Number(b.rows || 0).toLocaleString('en-IN')} rows in ${b.secs}s, `
    + `dashboard ${Number(b2.rows || 0).toLocaleString('en-IN')} rows in ${b2.secs}s`;
  console.log(`[vert-inv-build] ${job.note}`);
}

function _startVertInvBuildInternal({ dateRule = 'latest' } = {}) {
  if (!_VIB_DATE_RULES.includes(String(dateRule))) {
    throw new Error(`dateRule must be one of ${_VIB_DATE_RULES.join(', ')}`);
  }
  const sig = `vertinvbuild|${dateRule}`;
  const existing = _dumpLocks.get(sig);
  if (existing) return { jobId: existing };
  const jobId = 'dump_' + Date.now() + '_' + (++_dumpSeq);
  _dumpJobs.set(jobId, { status: 'queued', files: 0, total: 1, error: null, current: '',
                         errors: [], startedAt: Date.now(), sig });
  _dumpLocks.set(sig, jobId);
  _withDumpSlot(() => _runVertInvBuild(jobId, { dateRule }), jobId)
    .catch(e => { const j = _dumpJobs.get(jobId); if (j) { j.status = 'failed'; j.error = e.message; } })
    .finally(() => {
      _dumpLocks.delete(sig);
      setTimeout(() => _dumpJobs.delete(jobId), 60 * 60 * 1000);
    });
  return { jobId };
}


module.exports.dumps = {
  /* Name the files of a job a schedule just started (see _fileHead). Only a job that is still
     QUEUED and was created at or after `since` is touched: a DUP hand-back of somebody else's
     already-running dump must not be renamed half way through. Every starter defers its runner
     through _withDumpSlot's promise, so a job this call sees queued has not named a file yet. */
  setFileName: (jobId, name, since = 0) => {
    const j = _dumpJobs.get(jobId);
    const n = _cleanFileName(name);
    if (!j || !n || j.status !== 'queued' || (j.startedAt || 0) < since) return false;
    j.fileName = n;
    return true;
  },
  // A saved MIS report, written to the dump folder. Shares _dumpJobs with the two above, so
  // status / cancel / the stall watchdog work on it unchanged.
  // opts: { slug, dateRule, format: 'raw'|'template', base }
  startMis: (opts) => _startMisDumpInternal(opts),
  // Several saved MIS reports in ONE workbook, a sheet each (the scheduler's MIS kind, 2+ reports).
  startMisBook: (opts) => _startMisBookInternal(opts),
  // The Inventory Reports twin: one as-of day (rule 'latest' | 'yesterday'), units for the book.
  startInvBook: (opts) => _startMisBookInternal({ ...opts, kind: 'inv' }),
  // The same plan rules, for the scheduler's save-time validation - one implementation, not two.
  misBookPlan: (opts) => _misBookPlan(opts),
  startInv: (opts) => _startInvDumpInternal(opts),
  startVertInvBuild: (opts) => _startVertInvBuildInternal(opts),
  /* The Bin Wise snapshot, written to the dump folder. opts: { base, levels, colFilters, format,
     sheetPer } - and NO date: a schedule always takes the LATEST snapshot, resolved at fire time,
     for the same reason startMis stores a rule rather than a range. */
  startBin: (opts) => _startBinDumpInternal(opts),
  startDayTrend: (opts) => _startDayTrendDumpInternal(opts),
  /* The TNA extract, written to the dump folder. opts: { base, groupBy, measures, stages,
     stageCols, colFilters, levels, format } - and NO dates of any kind: SRM_TNA_REPORT is a
     snapshot of what is pending now, so the whole table IS the current position and a stored range
     would only narrow it to a slice that ages. */
  startTna: (opts) => _startTnaDumpInternal(opts),
  // A saved Variant Article PO Pending report. opts: { base, reportSlug, level, format }
  startVarPoPend: (opts) => _startVarPoReportDumpInternal('pend', opts),
  // A saved PO Variant report (the delivery-month sheet or the windows grid). Same opts.
  startVarPoReport: (opts) => _startVarPoReportDumpInternal('po', opts),
  /* Any of the seven SCM views to a folder. `report` picks which; every anchor (latest run,
     trailing window, or none at all) is resolved by ml-engine at read time, so the config holds
     no dates. */
  startScm: (opts) => _startScmDumpInternal(opts),
  /* The allocation GAP workbooks, one file per report, written to the dump folder. opts:
     { base, reports, session } — and the session is normally ABSENT: it is resolved to the latest
     ARS run inside the runner, so a nightly schedule follows the runs instead of re-writing one
     frozen session for ever. Pin one only to re-cut an old run. */
  startAllocGap: (opts) => _startAllocGapDumpInternal(opts),
  // The ST-MJ GAP dashboard workbook. opts: { base, withRows } - latest stock day at firing.
  startStMjGap: (opts) => _startStMjGapDumpInternal(opts),
  // The day-wise loader procs. Writes no files; shares the registry so status and cancel work.
  // opts: { dateRule, stores }
  startMisLoad: (opts) => _startMisLoadInternal(opts),
  // The MIS module health check. Loads nothing, writes nothing, and THROWS when the facts are
  // short — so the scheduler's own run history is the alert. opts: { days }
  startMisHealth: (opts) => _startMisHealthInternal(opts),
  // The PO Variant Article load (PO + GRC procs) over a rolling window. No files. opts: { months }
  startVarPoLoad: (opts) => _startVarPoLoadInternal(opts),
  startMonthStockLoad: (opts) => _startMonthStockLoadInternal(opts),
  // MIS Command Center daily build (snapshot + store x variant). No files. opts: { waitMinutes, force }
  startCcRebuild: (opts) => _startCcRebuildInternal(opts),
  status: (jobId) => _dumpJobs.get(jobId) || null,
  // true when the job existed and was still live (mirrors the cancel route's 409 condition)
  cancel: (jobId) => {
    const j = _dumpJobs.get(jobId);
    if (!j || !_dumpLocks.has(j.sig)) return false;
    j.cancel = true;
    // A QUEUED dump owns no slot yet, so the cancel flag alone would not be seen until it finally
    // acquired one — behind a 55-min dump that is a Stop button that appears to do nothing for
    // nearly an hour. Settle it now; _withDumpSlot sees the flag and hands the slot straight on
    // without running the dump (and without promoting it back to 'running').
    if (j.status === 'queued') {
      j.status = 'failed';
      j.error = 'Stopped by user — 0 file(s) written (never started; was queued)';
      j.current = '';
    }
    return true;
  },
};
/* The MIS template machinery, for another page's own template store to pour the same way:
   Space Plan > Gandola Report (routes/akash/gandolaReport.js, templates/SPLIVE). Same upload
   checks, the same "row N looks like the header" hint, the same pour. */
module.exports.tpl = {
  pour: _tplPour,                 // (slug, { columns, rows }, tokens, file, { nameRow, dataRow }) -> xlsx buffer
  rowNames: _tplRowNames,         // (ws, n) -> upper-cased cell texts of row n
  bestHeaderRow: _tplBestHeaderRow,
  upload: misTplUpload,           // multer, memory storage, 25 MB
};
