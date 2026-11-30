'use strict';
/* ============================================================================
   akash/purchasePlan.js — AKASH SIR MODULE : Purchase Plan, WEEKLY (phase P4)
   ----------------------------------------------------------------------------
   Mirrors planning-service/src/routes/purchasePlan.js on Snowflake. The live
   file is untouched. Mounted at /api/aks-pp.

   Seven endpoints, all reads plus one TRUNCATE. The plan itself is computed by
   the Python ml-engine, which is not ported — see the note on /execute.

   Response shapes are the originals exactly:
     GET    /rdcs           -> [ { RDC_CD, RDC_NM }, ... ]
     POST   /execute        -> 501 (see below)
     GET    /output         -> { rows, total, page, pageSize }
     GET    /output-filters -> { fyYears, fyWeeks, rdcs, majCats }
     GET    /export-csv     -> text/csv attachment
     DELETE /reset          -> { ok, message }
     GET    /export-pivot   -> 501 (see below)
   ============================================================================ */

const express = require('express');
const router  = express.Router();

const sf = require('../../db/snowflake');
const { textColsOf } = require('./purchasePlanDump');
const { requireAuth }       = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/rbac');
const { registerReset }     = require('./aksReset');

router.use(requireAuth);
const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// The weekly Purchase Plan section permission (db-scripts/204).
const PERM = 'aks_trfin_out_week:view';

/* Replacing the sheet is an authoring action, not a reading one, so it takes the
   module's UPLOAD permission rather than PERM (which every viewer holds). */
const PP_TPL_PERM        = 'aks_tiw_upload:manage';
/* DEFAULTS ONLY. The live values are whatever the last upload declared, kept in a
   sidecar beside the template so a revision that moves its header does not need a
   deploy. These two are what the shipped 2026-08-24 sheet uses, and what a template
   with no sidecar is assumed to use. */
const PP_TPL_NAME_ROW    = 3;    // row carrying the raw column names
const PP_TPL_PATTERN_ROW = 11;   // row the data binds from (the formula/pattern row)
const PP_TPL_META_PATH   = () => PP_TPL_PATH + '.meta.json';

/* The rows the CURRENT template declares. Read per call, like the template itself:
   an upload takes effect on the next export with nothing restarted. A missing or
   unparseable sidecar falls back to the shipped defaults rather than failing the
   export — the worst case is the layout the file has always had. */
function ppTplRows() {
  try {
    const m = JSON.parse(require('fs').readFileSync(PP_TPL_META_PATH(), 'utf8'));
    const nameRow = Number(m.nameRow), dataRow = Number(m.dataRow);
    if (Number.isInteger(nameRow) && Number.isInteger(dataRow)
        && nameRow >= 1 && dataRow > nameRow) return { nameRow, dataRow };
  } catch (_) { /* no sidecar yet, or it is corrupt — defaults below */ }
  return { nameRow: PP_TPL_NAME_ROW, dataRow: PP_TPL_PATTERN_ROW };
}
/* Two names that must be present for the sheet to be the right one. Deliberately a
   SMALL set: the point is to catch "wrong file" and "names on the wrong row", not to
   freeze the layout — adding and removing columns is exactly what this uploader is for. */
const PP_TPL_REQUIRED    = ['RDC_CD', 'MAJ_CAT'];
const tplUpload = require('multer')({
  storage: require('multer').memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },   // the live sheet is 13 KB; 25 MB is generous
});

const SLV = sf.SCHEMA.SILVER;
const GLD = sf.SCHEMA.GOLD;
const PP  = `${GLD}.PURCHASE_PLAN`;

/* ── Filters ────────────────────────────────────────────────────────────────
   The original interpolates every filter value into the SQL
   (`FY_YEAR = ${parseInt(fyYear)}`, `RDC_CD = '${rdcCd.replace(/'/g,"''")}'`).
   Bound here instead — same four predicates, same semantics.
   ------------------------------------------------------------------------- */
/* Each filter takes one value or a comma list ('DW01,DW02') - the page's
   multi-select filter bar sends the list joined, as the Transfer In reader
   (transferIn.js planFilters) takes it. A single value is the one-item case, so
   the export routes that pass one value are unchanged. Plus the grid's
   Excel-style column filters (OutputGridPro), same JSON contract. */
function ppFilters(q) {
  const conds = [];
  const binds = {};
  const add = (col, key, raw, num) => {
    const vals = String(raw).split(',').map(v => v.trim()).filter(Boolean)
      .map(v => (num ? parseInt(v, 10) : v)).filter(v => !num || Number.isInteger(v));
    if (!vals.length) return;
    conds.push(`${col} IN (${vals.map((_, i) => `@${key}${i}`).join(', ')})`);
    vals.forEach((v, i) => { binds[`${key}${i}`] = v; });
  };
  if (q.fyYear) add('FY_YEAR', 'fy', q.fyYear, true);
  if (q.fyWeek) add('FY_WEEK', 'wk', q.fyWeek, true);
  if (q.rdcCd)  add('RDC_CD', 'rdc', q.rdcCd, false);
  if (q.majCat) add('MAJ_CAT', 'mc', q.majCat, false);
  conds.push(...colFilterClauses(q.colFilters, binds));
  return { where: conds.length ? 'WHERE ' + conds.join(' AND ') : '', binds };
}

// Grid columns that are not table columns: the client template's COMB is
// =MAJ-CAT, so /output returns it as an alias and sort / filter / distinct map it.
const COL_ALIAS = { COMB: 'MAJ_CAT' };
function safeCol(raw) {
  const c = String(raw || '').trim();
  if (!/^[A-Za-z0-9_+]+$/.test(c)) return null;
  return COL_ALIAS[c.toUpperCase()] || c;
}
function colFilterClauses(raw, binds) {
  let obj = {};
  try { obj = raw ? JSON.parse(raw) : {}; } catch { obj = {}; }
  const out = [];
  let i = 0;
  for (const [col, val] of Object.entries(obj || {})) {
    const c = safeCol(col);
    if (!c) continue;
    if (Array.isArray(val)) {
      const vals = val.filter(v => v != null && String(v) !== '').map(String);
      if (!vals.length) continue;
      const names = vals.map(v => { const p = `cf${i++}`; binds[p] = v; return '@' + p; });
      out.push(`${sf.q(c)}::VARCHAR IN (${names.join(', ')})`);
    } else if (val != null && String(val) !== '') {
      const p = `cf${i++}`;
      binds[p] = `%${String(val)}%`;
      out.push(`${sf.q(c)}::VARCHAR ILIKE @${p}`);
    }
  }
  return out;
}
const PP_ORDER = 'FY_YEAR, FY_WEEK, RDC_CD, MAJ_CAT';
function ppOrderBy(sortBy, sortDir) {
  const c = safeCol(sortBy);
  if (!c) return PP_ORDER;
  return `${sf.q(c)} ${String(sortDir).toLowerCase() === 'desc' ? 'DESC' : 'ASC'}, ${PP_ORDER}`;
}

/* ── GET /rdcs ─────────────────────────────────────────────────────────────
   Reads the store-master VIEW over the P1 dimension, not a second copy.
   ------------------------------------------------------------------------- */
router.get('/rdcs', requirePermission(PERM), asyncHandler(async (req, res) => {
  res.json(await sf.query(
    `SELECT DISTINCT RDC_CD, RDC_NM FROM ${SLV}.SLV_TRF_STORE_MASTER
     WHERE RDC_CD IS NOT NULL ORDER BY RDC_CD`));
}));

/* ── GET /output ───────────────────────────────────────────────────────────── */
router.get('/output', requirePermission(PERM), asyncHandler(async (req, res) => {
  const page     = Math.max(1, parseInt(req.query.page, 10) || 1);
  const pageSize = Math.min(1000, parseInt(req.query.pageSize, 10) || 100);
  const { where, binds } = ppFilters(req.query);
  const total = Number(await sf.scalar(`SELECT COUNT(*) FROM ${PP} ${where}`, binds));
  const rows = await sf.query(
    `SELECT *, MAJ_CAT AS COMB FROM ${PP} ${where}
     ORDER BY ${ppOrderBy(req.query.sortBy, req.query.sortDir)}
     LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}`, binds);
  res.json({ rows, total, page, pageSize });
}));

/* ── GET /output-distinct ─────────────────────────────────────────────────
   One column's values for the grid's value picker, scoped by the page filters
   and the OTHER column filters. Unknown column -> 400 naming the real ones. */
let _ppCols = null;
router.get('/output-distinct', requirePermission(PERM), asyncHandler(async (req, res) => {
  const c = safeCol(req.query.col);
  if (!c) return res.json({ values: [] });
  if (!_ppCols) _ppCols = new Set((await sf.columnsOf(GLD, 'PURCHASE_PLAN')).map(x => String(x.COLUMN_NAME).toUpperCase()));
  if (!_ppCols.has(c.toUpperCase())) {
    return res.status(400).json({ error: `PURCHASE_PLAN has no column "${c}".`, availableColumns: [..._ppCols].sort() });
  }
  const { where, binds } = ppFilters(req.query);
  const w = where ? `${where} AND ${sf.q(c)} IS NOT NULL` : `WHERE ${sf.q(c)} IS NOT NULL`;
  const rows = await sf.query(
    `SELECT DISTINCT ${sf.q(c)}::VARCHAR AS V FROM ${PP} ${w} ORDER BY V LIMIT 2000`, binds);
  res.json({ values: rows.map(x => x.V) });
}));

/* ── GET /output-filters ───────────────────────────────────────────────────── */
router.get('/output-filters', requirePermission(PERM), asyncHandler(async (req, res) => {
  const [yr, wk, rdc, cat] = await Promise.all([
    sf.query(`SELECT DISTINCT FY_YEAR FROM ${PP} ORDER BY FY_YEAR`),
    sf.query(`SELECT DISTINCT FY_WEEK FROM ${PP} ORDER BY FY_WEEK`),
    sf.query(`SELECT DISTINCT RDC_CD  FROM ${PP} WHERE RDC_CD IS NOT NULL ORDER BY RDC_CD`),
    sf.query(`SELECT DISTINCT MAJ_CAT FROM ${PP} ORDER BY MAJ_CAT`),
  ]);
  res.json({
    fyYears: yr.map(r => r.FY_YEAR),
    fyWeeks: wk.map(r => r.FY_WEEK),
    rdcs:    rdc.map(r => r.RDC_CD),
    majCats: cat.map(r => r.MAJ_CAT),
  });
}));

/* ── GET /export-csv ───────────────────────────────────────────────────────
   Streamed row-by-row. The original materialises the whole recordset and joins
   it into one string; holding a wide result in memory is what has OOM-killed
   this service before, and PURCHASE_PLAN is 38 columns wide.

   Header comes from the first row's keys, exactly as the original does, and an
   empty result is still a 404 with the same body.
   ------------------------------------------------------------------------- */
/* The client template's columns (TRF IN TEMPLATE.xlsb -> DC-TRF OUT PLAN): row 2
   raw column -> row 5 display header, in the sheet's order (M and R are spacers).
   Exported UNDER THE DISPLAY HEADER, as on the page (PP_TEMPLATE_COLS in
   PurchasePlanManagement.jsx). COMB and TRF-OUT have no raw name in the sheet:
   COMB is =MAJ-CAT and TRF-OUT is =TRF-OUT CW. Was SELECT *, which also dumped the
   engine's own columns (WEEK_ID, CW1..CW4_TRF_OUT_Q, CREATED_AT ...). */
const PP_EXPORT_COLS = [
  ['RDC_CD', 'RDC_CD'], ['RDC_NM', 'RDC_NM'], ['SEG', 'SEG'], ['DIV', 'DIV'], ['SUB_DIV', 'SUB-DIV'],
  ['MAJ_CAT', 'MAJ-CAT'], ['SSN', 'SSN'], ['FY', 'FY'], ['FY_WEEK', 'FY-WK'],
  ['WK_ST_DT', 'WK START DT'], ['WK_END_DT', 'WK END DT'], ['MAJ_CAT', 'COMB'],
  ['DC_STK_Q', 'DC-STK-Q'], ['GRT_STK_Q', 'GRT-STK-Q'], ['BIN_CAP_DC_TEAM', 'BIN CAP (DC TEAM)'],
  ['BIN_CAP', 'BIN CAP'], ['BGT_DISP_CL_Q', 'BGT-DISP CL-Q'], ['CW_SALE_Q', 'CW-BGT SALE-Q'],
  ['DC_OP_STK_Q', 'DC-OP STK-Q'], ['NT_ACT_DC_Q', 'NT-ACT DC-Q'], ['DC_CF_STK_Q', 'DC-CF STK-Q'],
  ['TTL_GRT_STK_Q', 'TTL-GRT STK-Q'], ['OP_GRT_STK_Q', 'OP-GRT STK-Q'], ['NT_ACT_GRT_Q', 'NT-ACT GRT-Q'],
  ['GRT_CONS_PCT', 'GRT CONS%'], ['GRT_CONS_Q', 'GRT CONS-Q'], ['DEL_PEND_Q', 'DEL PEND-Q'],
  ['PP_NET_BGT_CF_STK_Q', 'NET-BGT CF-STK-Q'], ['TTL_TRF_OUT_Q', 'TRF-OUT'], ['CW_TRF_OUT_Q', 'TRF-OUT CW'],
  ['TRF_OUT_NEXT4_Q', 'TRF-OUT NEXT 4 WEEK'], ['DC_MBQ', 'DC-MBQ'], ['BGT_ST_CL_MBQ', 'BGT-ST CL-MBQ'],
  ['BGT_ST_CL_STK_Q', 'BGT-ST CL-STK-Q'], ['NET_SSNL_CL_STK_Q', 'NET-SSNL CL-STK-Q'],
  ['BGT_DC_CL_MBQ', 'BGT-DC CL-MBQ'], ['BGT_DC_CL_STK_Q', 'BGT-DC CL-STK-Q'],
  ['BGT_PUR_Q_INIT', 'BGT PUR-Q (INITIAL)'], ['POS_PO_RAISED', 'POS PO TO BE RAISED'],
  ['NEG_PO_RAISED', 'NEG PO TO BE RAISED'], ['BGT_CO_CL_STK_Q', 'BGT-CO CL-STK-Q'],
  ['DC_STK_EXCESS_Q', 'DC-STK EXCESS-Q'], ['DC_STK_SHORT_Q', 'DC-STK SHORT-Q'],
  ['CO_STK_EXCESS_Q', 'ST-STK EXCESS-Q'], ['CO_STK_SHORT_Q', 'ST-STK SHORT-Q'],
];
const PP_EXPORT_SELECT = PP_EXPORT_COLS.map(([col, label]) => `${col} AS "${label}"`).join(', ');

router.get('/export-csv', requirePermission(PERM), asyncHandler(async (req, res) => {
  const { where, binds } = ppFilters(req.query);
  const filename = `PURCHASE_PLAN_${req.query.fyYear || 'all'}_W${req.query.fyWeek || 'all'}.csv`;

  let headers = null, wrote = 0, text = new Set();
  // Blank TEXT -> 'NA', numeric blank -> '' - the same rule as the scheduled dump's csvCell.
  const cell = (v, isText = false) => {
    if (v === null || v === undefined) return isText ? 'NA' : '';
    if (typeof v === 'string' && v.trim() === '') return 'NA';
    if (v instanceof Date) {
      return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
    }
    const s = String(v);
    // The original quotes only on a comma. Quotes and newlines are handled here
    // too: an unquoted embedded newline silently truncates the CSV.
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };

  await sf.stream(
    `SELECT ${PP_EXPORT_SELECT} FROM ${PP} ${where} ORDER BY FY_YEAR, FY_WEEK, RDC_CD, MAJ_CAT`,
    binds,
    (row) => {
      if (!headers) {
        headers = Object.keys(row);
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.write(headers.join(',') + '\r\n');
      }
      res.write(headers.map(h => cell(row[h], text.has(h))).join(',') + '\r\n');
      wrote++;
    }, { onColumns: (c) => { text = textColsOf(c); } });

  if (!wrote) return res.status(404).json({ error: 'No data to export' });
  res.end();
}));

/* ── Template manager: GET /template (download) · POST /template (replace) ──
   The formatted export pours rows into a sheet the BUSINESS owns, so the sheet has
   to be replaceable without a deploy. These two routes are that: download what is
   live, upload a revision, and the very next export uses it — dReportClusterTemplate
   re-reads the file on every build with no cache, so nothing needs restarting.

   The upload VALIDATES BEFORE IT REPLACES, and that is the whole point of the
   route rather than telling someone to copy a file onto the server. A sheet that
   does not meet the contract produces a silently wrong export, not an error: raw
   names live on ROW 3, so a workbook whose names sit anywhere else yields a file
   with correct headings and every data column blank. Cheaper to refuse it here.

   The previous file is archived beside it as <name>.<stamp>.bak before anything is
   written, and a failed validation leaves the live template untouched — the new
   bytes never reach it.
   ------------------------------------------------------------------------- */
const PP_TPL_PATH = require('path').join(
  __dirname, '..', '..', '..', 'templates', 'TRANSFER_PURCHASE', 'WEEKLY_PURCHASE',
  'RDC-WISE-MJ-WK-PR-PO-REPORT-2026-08-24.xlsx');
const PP_TPL_DOWNLOAD_NAME = 'RDC-WISE-MJ-WK-PR-PO-REPORT-TEMPLATE.xlsx';

router.get('/template', requirePermission(PERM), asyncHandler(async (req, res) => {
  const fs = require('fs');
  if (!fs.existsSync(PP_TPL_PATH)) {
    return res.status(404).json({ error: 'Template file is missing on the server.' });
  }
  res.setHeader('Content-Type',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${PP_TPL_DOWNLOAD_NAME}"`);
  fs.createReadStream(PP_TPL_PATH).pipe(res);
}));

/* What the live template declares, so the uploader can PRE-FILL its two row boxes
   instead of making someone guess or re-derive them from the file. */
router.get('/template/info', requirePermission(PERM), asyncHandler(async (req, res) => {
  const fs = require('fs');
  const rows = ppTplRows();
  let meta = {};
  try { meta = JSON.parse(fs.readFileSync(PP_TPL_META_PATH(), 'utf8')); } catch (_) { /* defaults */ }
  const exists = fs.existsSync(PP_TPL_PATH);
  res.json({
    exists,
    bytes: exists ? fs.statSync(PP_TPL_PATH).size : 0,
    nameRow: rows.nameRow,
    dataRow: rows.dataRow,
    // null until someone uploads — the shipped sheet has no sidecar.
    updatedAt:  meta.updatedAt  || null,
    updatedBy:  meta.updatedBy  || null,
    sourceFile: meta.sourceFile || null,
  });
}));

router.post('/template', requirePermission(PP_TPL_PERM), tplUpload.single('file'),
  asyncHandler(async (req, res) => {
    const fs = require('fs');
    const ExcelJS = require('exceljs');
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

    /* Validate the REPLACEMENT before touching the live file. Checks the three things
       the builder actually depends on; anything else about the sheet is the business's
       to change freely (colours, widths, headings, extra DRAG formulas). */
    const wb = new ExcelJS.Workbook();
    try {
      await wb.xlsx.load(req.file.buffer);
    } catch (e) {
      return res.status(400).json({ error: `Not a readable .xlsx workbook: ${e.message}` });
    }
    const ws = wb.worksheets[0];
    if (!ws) return res.status(400).json({ error: 'Workbook has no sheets.' });

    /* The two row numbers are declared BY THE UPLOAD, because only the person holding
       the revised sheet knows where its header ended up. Validated here rather than
       trusted: a nameRow pointing at a blank row would export every column empty, and
       a dataRow at or above it would overwrite the header with data. */
    const nameRow = Number(req.body?.nameRow ?? PP_TPL_NAME_ROW);
    const dataRow = Number(req.body?.dataRow ?? PP_TPL_PATTERN_ROW);
    if (!Number.isInteger(nameRow) || nameRow < 1) {
      return res.status(400).json({ error: 'Raw-column row must be a whole number, 1 or greater.' });
    }
    if (!Number.isInteger(dataRow) || dataRow <= nameRow) {
      return res.status(400).json({
        error: `Data-start row (${req.body?.dataRow}) must be a whole number BELOW the `
             + `raw-column row (${nameRow}) — the data is written from it downwards.`,
      });
    }

    const names = [];
    ws.getRow(nameRow).eachCell({ includeEmpty: false }, (c) => {
      const v = c.value;
      const t = (v && typeof v === 'object' && v.richText)
        ? v.richText.map(x => x.text).join('') : v;
      if (t != null) names.push(String(t).trim().toUpperCase());
    });
    const missing = PP_TPL_REQUIRED.filter(n => !names.includes(n));
    if (missing.length) {
      return res.status(400).json({
        error: `Row ${nameRow} must carry the raw column names and is missing `
             + `${missing.join(', ')}. Found ${names.length ? names.slice(0, 8).join(', ') : 'nothing'}`
             + `${names.length > 8 ? ' …' : ''}. Download the current template to see the layout.`,
      });
    }
    if (ws.rowCount < dataRow) {
      return res.status(400).json({
        error: `Row ${dataRow} is where data starts and every data row is copied from it, `
             + `but the sheet has only ${ws.rowCount} rows.`,
      });
    }

    // Archive, then replace. Order matters: a crash mid-write must not lose the original.
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    let archived = null;
    if (fs.existsSync(PP_TPL_PATH)) {
      archived = `${PP_TPL_PATH}.${stamp}.bak`;
      fs.copyFileSync(PP_TPL_PATH, archived);
    }
    fs.writeFileSync(PP_TPL_PATH, req.file.buffer);
    fs.writeFileSync(PP_TPL_META_PATH(), JSON.stringify({
      nameRow,
      dataRow,
      updatedAt: new Date().toISOString(),
      updatedBy: (req.user && req.user.username) || null,
      sourceFile: req.file.originalname || null,
    }, null, 2));

    res.json({
      ok: true,
      message: `Template replaced — raw columns on row ${nameRow}, data from row ${dataRow}. `
             + 'The next Export Format uses it, no restart needed.',
      nameRow,
      dataRow,
      namedColumns: names.length,
      archived: archived ? require('path').basename(archived) : null,
    });
  }));

/* ── GET /export-formatted ──────────────────────────────────────────────────
   The same rows as /export-csv, poured into the client's own sheet:
   templates/TRANSFER_PURCHASE/WEEKLY_PURCHASE/RDC-WISE-MJ-WK-PR-PO-REPORT. Same
   Raw-vs-Format pair the D-Monthly Report offers, driven by the same
   dReportClusterTemplate builder, so the sheet's headings, banding and DRAG
   formulas come from the client's file rather than being rebuilt here.

   THE ORDER BY IS PART OF THE OUTPUT, not a preference. Column AB (OTB) is a
   running balance that reads the row ABOVE it -
   =IF(AND($A11&$F11=$A10&$F10), MIN(AB10,0)+V11-Z11-AA11, ...) - so the rows
   must arrive grouped by RDC_CD, MAJ_CAT and ascending in week or the balance
   restarts mid-group and the column is quietly wrong. /export-csv orders by
   FY_YEAR, FY_WEEK first, which is right for a flat CSV and wrong here; hence a
   different ORDER BY rather than a shared one.

   Built in memory, unlike the D-Monthly formatted exports which stream to a temp
   file: PURCHASE_PLAN is RDC x category x week (27,576 rows measured), three
   orders of magnitude below the 295,039-row month sheet that forced streaming.

   EIGHT of the template's 22 named columns have no source in PURCHASE_PLAN and
   come out blank: SSN_TYP, AUTO-PR-Q (WK), TD_PO_RAISED_Q/_V, WTD_PO_RAISED_Q/_V,
   DEL_PND_V and GRC_VAL. Blank, not zero - a 0 would read as "nothing was raised"
   where the truth is "this figure is not in the plan table". The rest of the
   sheet's columns are the template's own formulas and resolve on open.
   ------------------------------------------------------------------------- */
router.get('/export-formatted', requirePermission(PERM), asyncHandler(async (req, res) => {
  const { buildTemplateWorkbook } = require('../../utils/dReportClusterTemplate');
  const { where, binds } = ppFilters(req.query);
  const fy = String(req.query.fyYear || '');

  let text = new Set();
  const cell = (v, isText = false) => {
    if (v === null || v === undefined) return isText ? 'NA' : '';
    if (typeof v === 'string' && v.trim() === '') return 'NA';
    if (v instanceof Date) {
      return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
    }
    const s = String(v);
    return /["\r\n,]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };

  let headers = null;
  const out = [];
  await sf.stream(
    `SELECT * FROM ${PP} ${where} ORDER BY RDC_CD, MAJ_CAT, FY_YEAR, FY_WEEK`,
    binds,
    (row) => {
      if (!headers) { headers = Object.keys(row); out.push(headers.join(',')); }
      out.push(headers.map(h => cell(row[h], text.has(h))).join(','));
    }, { onColumns: (c) => { text = textColsOf(c); } });

  if (!headers) return res.status(404).json({ error: 'No data to export' });

  const { nameRow, dataRow } = ppTplRows();
  /* dateCell A1 — the sheet titles itself from a Date there, formatted
     "PRPO-RDC-MJ-WK-REPORT"-yyyy/mm/dd. Left alone it stays the day the template was
     authored, so every export announced itself as the 2026-08-24 report. Stamped with
     the run date instead. */
  const buf = await buildTemplateWorkbook(out.join('\n'), fy, 'wk_purchase',
    { nameRow, patternRow: dataRow, dateCell: 'A1' });
  const name = `RDC-WISE-MJ-WK-PR-PO-REPORT_${fy || 'all'}_W${req.query.fyWeek || 'all'}.xlsx`;
  res.setHeader('Content-Type',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  res.end(Buffer.from(buf));
}));

/* ── /reset ────────────────────────────────────────────────────────────────
   Was a bare `DELETE /reset` running TRUNCATE with no body. Its weekly Transfer
   In twin, implemented the same way, was fired by an automated probe list and
   destroyed 3,064 rows (build-status §9). Same guard, same reasoning — see
   akash/aksReset.js.
   ------------------------------------------------------------------------- */
registerReset(router, {
  path: '/reset',
  perm: requirePermission(PERM),
  what: 'the weekly Purchase Plan',
  rebuild: 'POST /execute re-runs the Snowflake Purchase Plan engine for a week range. '
         + 'Note it aggregates TRF_IN_PLAN, so the weekly Transfer In plan must exist first.',
  targets: [{ table: PP, scopeCols: ['FY_YEAR', 'FY_WEEK', 'RDC_CD', 'MAJ_CAT'] }],
});

/* ============================================================================
   COMPUTE — WIRED TO THE SNOWFLAKE ENGINE ; PIVOT EXPORT STILL UNPORTED
   ----------------------------------------------------------------------------
   POST /execute now reaches ml-engine /aks/compute/purchase-plan
   (aks_purchase_plan.py) which reads AKS_SILVER and writes AKS_GOLD.PURCHASE_PLAN.

   The /aks prefix is appended and re-asserted by aksMlUrl(), not typed here:
   /compute/purchase-plan on the same port and process is the ORIGINAL pyodbc
   engine, and it answers 200 with SQL Server numbers. See akash/aksMlEngine.js.

   GET /export-pivot stays 501. ml-engine's /export/pivot has no /aks twin, so a
   proxy would build the pivot from SQL Server rows. /export-csv reads AKS_GOLD.
   ========================================================================== */
const { aksMlPost, aksMlUrl, aksMlBase } = require('./aksMlEngine');

router.post('/execute', requirePermission(PERM), asyncHandler(async (req, res) => {
  const body = req.body || {};
  // The original validates before dispatching, so a bad request is still a 400.
  if (!body.startWeekId || !body.endWeekId) {
    return res.status(400).json({ error: 'startWeekId and endWeekId are required' });
  }
  // 1 h, matching the TRF IN proxy. PP aggregates the 13.5 M-row TRF_IN_PLAN, and
  // it is the second leg of "Also run Purchase Plan after" — so it starts after a
  // ~15 min run. aksMlPost's 10 min default would abort a leg that was still going.
  return aksMlPost(res, '/compute/purchase-plan',
    { ...body, createdBy: body.createdBy || (req.user && req.user.username) || 'system' },
    { timeoutMs: 3_600_000 });
}));

router.get('/execute-engine', requirePermission(PERM), (req, res) => {
  res.json({
    engine: 'snowflake', target: 'V2RETAIL AKS_SILVER -> AKS_GOLD.PURCHASE_PLAN',
    base: aksMlBase(), route: aksMlUrl('/compute/purchase-plan'),
  });
});

router.get('/export-pivot', requirePermission(PERM), (req, res) => {
  res.status(501).json({
    error:
      'The pivot export is not available on the Snowflake mirror. ml-engine builds it at '
      + '/export/pivot, which reads SQL Server and has no /aks twin — proxying it would put '
      + 'DEMANFORCASTING numbers under an AKASH heading. Use /export-csv, which streams the '
      + 'same rows from AKS_GOLD.PURCHASE_PLAN.',
    mlRoute: '/export/pivot', blocked: true, alternative: '/export-csv',
  });
});

module.exports = router;
/* The template's live row layout, shared with the SCHEDULED dump (akash/purchasePlanDump.js) so
   both readers see the same upload. Exported rather than re-derived there because these are
   UPLOAD-TIME facts kept in a sidecar beside the sheet: a second copy of the defaults would keep
   pouring rows at row 11 after a revision moved the pattern, and the failure is a file with correct
   headings and blank data rather than an error. */
module.exports.tplRows = ppTplRows;
module.exports.TPL_PATH = PP_TPL_PATH;
