'use strict';
/* ============================================================================
   akash/spacePlan.js — AKASH SIR MODULE : Space Plan module (phase P3)
   ----------------------------------------------------------------------------
   Mirrors planning-service/src/routes/spacePlan.js (3,736 lines, 49 route
   registrations) against Snowflake instead of SQL Server. The live spacePlan.js
   is untouched.

   MOUNT PREFIX. The original is mounted under /api/saleplan, which is a
   historical accident — every one of its paths already begins with
   `space-plan-`, so it reads /api/saleplan/space-plan-result. The mirror gets
   its own clean prefix, /api/aks-spaceplan, and keeps the path segments byte
   for byte so a page can be pointed at either by swapping the base only.

   ══ WHAT IS AND IS NOT PORTED ═══════════════════════════════════════════════

   PORTED (47 of 49): every read, every grid, every upload, every export, the
   save/parking/review workflow, the month configuration, the gap report and the
   levelled + custom SP reports.

   NOT PORTED (2): POST /space-plan-export and GET /space-plan-last-run, the two
   endpoints that delegate to ml-engine/app/routes/space_plan_compute.py (3,159
   lines). That engine still reads SQL Server. Proxying to it from here would put
   SQL Server numbers under an AKASH heading, which the build-status doc calls
   out explicitly as worse than an empty state, so both return 501 with the
   reason. See the block above them.

   ══ THE FOUR TRANSLATION RULES THAT MATTER HERE ═════════════════════════════

   1. NO STRING INTERPOLATION OF VALUES. The original builds its WHERE clauses
      with a `sanStr` helper that escapes quotes and truncates. That is not
      carried over: every value is a named bind. Identifiers are whitelisted
      against INFORMATION_SCHEMA and then quoted with sf.q(), never interpolated
      from user input. The original's own comment admits the exposure — "sanStr
      escapes quotes but NOT `]`, so a user-supplied string must never reach the
      inside of a [bracket]" — and that is a rule you have to keep remembering.
      Here it is structural instead.

   2. PER-SAVE COLUMN NAMES ARE CASE-SENSITIVE IN SNOWFLAKE. A per-save table
      stores derived and reference columns under their DISPLAY header — "FINAL
      FIX WITH INC (PUR)", "JUL-TO-SEP(2025)LYSP Initial Algo (AutoFix)" — which
      can only be written as a quoted identifier, and a quoted identifier in
      Snowflake is case-sensitive forever. SQL Server does not care, so the
      original compares with .toUpperCase() and then interpolates the name it was
      given. Doing that here would produce "column does not exist" for every
      mixed-case column. Every lookup in this file therefore goes UPPER -> REAL
      through colIndex() and quotes the REAL name.

   3. ILIKE, not LIKE. MSSQL's default collation is case-insensitive, so a search
      for "ha10" matches "HA10" today. Plain LIKE in Snowflake would silently
      stop matching (build-status lesson 9).

   4. WITH (NOLOCK) is dropped everywhere. Snowflake is MVCC — a reader never
      blocks a writer, so there is nothing to hint.

   ══ RESULT-TABLE ADDRESSING, unchanged from the original ════════════════════

   A saved version is addressed one of two ways and both are still live:
     per-save   SP_SAVE_LOG.TABLE_NAME names a physical table in AKS_GOLD whose
                WHOLE CONTENT is that version. No row filter is applied.
     shared     TABLE_NAME is NULL. Rows live in AKS_GOLD.GLD_SP_RESULT and are
                filtered by SAVE_ID, or — for rows that predate versioning, all
                7,175 of which have SAVE_ID NULL — by PLAN_DT.
   resolveResultTable() decides which, exactly as the original does, and falls
   back to the shared table when the named one cannot be resolved.
   ============================================================================ */

const express = require('express');
const multer  = require('multer');
const XLSX    = require('xlsx');
const router  = express.Router();

const sf      = require('../../db/snowflake');
const fs      = require('fs');
const os      = require('os');
const path    = require('path');
const { createXlsxWriter } = require('../../utils/fastXlsxWriter');
const promote = require('../../db/aksPromote');
const ops     = require('../../db/aksOpsLog');
const { requireAuth }       = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/rbac');

// 20 MB, matching the original's multer limit exactly — these are small master
// files, not the 1 GB reference-data uploads that Master Data handles.
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

router.use(requireAuth);

const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const badRequest = (msg, status = 400) => { const e = new Error(msg); e.status = status; return e; };

// ── Fully-qualified table names, in one place ───────────────────────────────
const T = {
  // AKS_SILVER — inputs
  STORE_FLOOR:  `${sf.SCHEMA.SILVER}.SLV_SP_STORE_FLOOR`,
  MIN_MAX:      `${sf.SCHEMA.SILVER}.SLV_SP_MIN_MAX`,
  MODEL_CONS:   `${sf.SCHEMA.SILVER}.SLV_SP_MODEL_CONS`,
  STORE_CAT:    `${sf.SCHEMA.SILVER}.SLV_SP_STORE_CAT`,
  HIGH_ROI:     `${sf.SCHEMA.SILVER}.SLV_HIGH_ROI_CAT`,
  MONTH_CONFIG: `${sf.SCHEMA.SILVER}.SLV_SP_MONTH_CONFIG`,
  MTH_REF:      `${sf.SCHEMA.SILVER}.SLV_FCT_MTH_REF`,
  // The alternative LYSP source (LYSP_SOURCE='DAY18M', db-script 382). Day grain,
  // no LYSP_* columns, rolling eighteen months - loaded by the Verticle Day 18M
  // page from V2RETAIL.SILVER. Read here to report which months it can cover and
  // which stores it cannot.
  DAY18M:       `${sf.SCHEMA.SILVER}.SLV_ST_MJ_VERTICLE_DAY_18M`,
  SALE_BGT:     `${sf.SCHEMA.SILVER}.SLV_SALE_BGT`,
  // The alternative budget source (BGT_SOURCE='MONTH_PLAN', db-script 349). Owned by
  // the Month Plan module and read read-only; in GOLD because it is another engine's
  // output. Read here only to report which months it can cover.
  // VW_MONTH_PLAN_LIVE — the sale source Fixture Core reads for BGT_SOURCE='MONTH_PLAN'.
  // Since db-scripts/413 the view reads GLD_MONTH_PLAN_APPROVED (approved months only),
  // and it already carries SESSION_STATUS / SAVED_AT from the save log.
  MONTH_PLAN_LIVE: `${sf.SCHEMA.GOLD}.VW_MONTH_PLAN_LIVE`,
  MONTH_PLAN_LIVE_ST: `${sf.SCHEMA.GOLD}.VW_MONTH_PLAN_LIVE`,
  // Planning universe, not the raw table -- see db-script 337.
  DIM_STORE:    `${sf.SCHEMA.SILVER}.VW_DIM_STORE_PLANNING`,
  // Owned by Sale Plan (P2). Read for reference NAMES only, and its absence is
  // tolerated exactly as the original tolerates a missing MONTH_PLAN_REF_PERIOD.
  REF_PERIOD:   `${sf.SCHEMA.SILVER}.SLV_MONTH_PLAN_REF_PERIOD`,
  // AKS_GOLD — engine output
  RESULT:       `${sf.SCHEMA.GOLD}.GLD_SP_RESULT`,
  RESULT_REF:   `${sf.SCHEMA.GOLD}.GLD_SP_RESULT_REF`,
  MONTH_RESULT: `${sf.SCHEMA.GOLD}.GLD_SP_MONTH_RESULT`,
  // AKS_OPS — operational
  SAVE_LOG:     `${sf.SCHEMA.OPS}.SP_SAVE_LOG`,
  SAVE_JOB:     `${sf.SCHEMA.OPS}.SP_SAVE_JOB`,
  PERSAVE:      `${sf.SCHEMA.OPS}.SP_PERSAVE_TABLE`,
};
const RESULT_TABLE_BARE = 'GLD_SP_RESULT';

// ── Shared micro-helpers ────────────────────────────────────────────────────
const safeNum = (v, fb = 0) => (v == null || isNaN(Number(v)) ? fb : Number(v));
const toInt   = (v, fb = 0) => { const n = parseInt(v, 10); return isNaN(n) ? fb : n; };
const clampLimit = (v, dflt, max) => Math.min(max, Math.max(1, toInt(v, dflt)));

/** UPPER -> REAL column name for a table, plus a `have` set and a type map.
 *  This is rule 2 above: nothing in this file addresses a column by the name the
 *  caller typed, only by the name Snowflake actually stores. */
async function colIndex(fqTable) {
  const [schema, table] = splitFq(fqTable);
  const rows = await sf.columnsOf(schema, table);
  const real = new Map();
  const types = new Map();
  for (const r of rows) {
    real.set(r.COLUMN_NAME.toUpperCase(), r.COLUMN_NAME);
    types.set(r.COLUMN_NAME.toUpperCase(), String(r.DATA_TYPE).toUpperCase());
  }
  return {
    available: rows.map(r => r.COLUMN_NAME),
    have: new Set(real.keys()),
    real, types,
    /** Quoted identifier for a column, or null when the table does not have it. */
    q: name => {
      const r = real.get(String(name).toUpperCase());
      return r ? sf.q(r) : null;
    },
  };
}

function splitFq(fq) {
  const parts = String(fq).split('.');
  return parts.length >= 3 ? [parts[1], parts[2]] : [parts[0], parts[1]];
}

// Snowflake TEXT-ish types, for the "is this safely comparable as text" checks.
const TEXTY  = new Set(['TEXT', 'VARCHAR', 'CHAR', 'STRING']);
const NUMERY = new Set(['NUMBER', 'DECIMAL', 'NUMERIC', 'FLOAT', 'DOUBLE', 'REAL',
                        'INT', 'INTEGER', 'BIGINT', 'SMALLINT', 'TINYINT', 'BYTEINT']);

/* ════════════════════════════════════════════════════════════════════════════
   1. SP MASTERS — 5 grids, 5 uploads, 5 xlsb exports, 5 sample templates
   ----------------------------------------------------------------------------
   One MASTERS entry per table drives all four handlers, the way
   routes/akash/masterData.js does. The original hand-writes each of the twenty,
   which is why its five grids had already drifted into three different
   pagination shapes: store-floor / min-max / model-cons return
   { data, total, page, limit }, while floor-div / store-cat return a BARE ARRAY.
   That difference is PRESERVED — `paged: false` below — because the pages read
   the two shapes differently and "response JSON shapes must match exactly" is
   the rule, not "response shapes should be consistent".
   ------------------------------------------------------------------------- */
const MASTERS = {
  'space-plan-store-floor': {
    logical: 'SPACE_PLAN_STORE_FLOOR', table: T.STORE_FLOOR, perm: 'aks_sp_masters:view',
    paged: true, orderBy: ['ST_CD', 'FL'],
    // query-param -> column, matched with ILIKE (rule 3)
    filters: { st_cd: 'ST_CD' },
    sheet: 'SP Store Floor', sampleName: 'Store_Floor_Sample',
    // The upload writes ONLY these. STAT / STATE / OP_DT / ST_AREA were removed
    // from this file long ago and now come from ST_MASTER in the compute.
    //
    // C_ART / BS added 2026-08-17 (db-scripts 261/262). This table is now the SINGLE
    // store-floor master — BRONZE.SPACE_PLAN_STORE_FLOOR is a view over it — and the SF
    // D-Weekly engine reads C_ART / BS for ST_C_ART_FIX / ST_B_SZ_FIX. They MUST be
    // uploadable: the merge mode is REPLACE_ALL (TRUNCATE + insert), so a file that cannot
    // carry them would blank both columns and silently zero those plan columns. Not in
    // `required` — that list is the row KEY, and a file missing C_ART/BS should still load
    // its floors rather than 422.
    //
    // ST_TTL_FIX IS THE STORE TOTAL, repeated on every floor row of the store — not that
    // floor's total. Confirmed as the correct definition 2026-08-17. Every consumer already
    // assumes it: MAX(ST_TTL_FIX) GROUP BY ST_CD in auto_gandola_fast/bkfld/division, and
    // st_flr_fix_src = SFF.ST_TTL_FIX commented "store total, repeated per floor". APF is
    // derived from it below (deriveApf), so a per-floor value corrupts APF too.
    uploadCols: ['ST_CD', 'FL', 'INSTALLED_FIX', 'FL_AREA', 'ST_TTL_FIX', 'C_ART', 'BS'],
    required: ['ST_CD', 'FL'],
    sampleCols: ['ST_CD', 'FL', 'INSTALLED_FIX', 'FL_AREA', 'ST_TTL_FIX', 'C_ART', 'BS'],
    sampleKeys: ['ST_CD', 'FL'],
    sampleRows: [['HA10', 'GF', 120, 2500, 240, 8, 4], ['HA10', 'FF', 120, 2500, 240, 6, 3]],
    afterPromote: deriveApf,
  },
  'space-plan-min-max': {
    logical: 'SPACE_PLAN_MIN_MAX', table: T.MIN_MAX, perm: 'aks_sp_masters:view',
    paged: true, orderBy: ['DIV', 'SUB_DIV', 'SSN'],
    filters: { div: 'DIV', sub_div: 'SUB_DIV' },
    sheet: 'SP Min-Max', sampleName: 'MinMax_Sample',
    uploadCols: ['DIV', 'SUB_DIV', 'MAJ_CAT', 'SSN', 'MIN_FIX', 'MAX_FIX', 'REMARKS'],
    required: ['DIV', 'SUB_DIV', 'SSN'],
    sampleCols: ['DIV', 'SUB_DIV', 'MAJ_CAT', 'SSN', 'MIN_FIX', 'MAX_FIX', 'REMARKS'],
    sampleKeys: ['DIV', 'SUB_DIV', 'MAJ_CAT', 'SSN'],
    sampleRows: [
      ['MENS', 'FORMAL SHIRTS', 'MS', 'A', 2, 20, 'National standard'],
      ['MENS', 'CASUAL SHIRTS', 'MC', 'A', 2, 20, 'National standard'],
    ],
  },
  'space-plan-model-cons': {
    logical: 'SPACE_PLAN_MODEL_CONS', table: T.MODEL_CONS, perm: 'aks_sp_masters:view',
    paged: true, orderBy: ['ST_CD', 'SSN'],
    filters: { st_cd: 'ST_CD' },
    sheet: 'SP Model Cons', sampleName: 'ModelCons_Sample',
    uploadCols: ['ST_CD', 'SSN', 'MODEL_CONS_PCT'],
    required: ['ST_CD', 'SSN'],
    // MODEL_CONS_PCT defaults to 0.5 when blank, matching safe(v, 0.5) in the original.
    defaults: { MODEL_CONS_PCT: 0.5 },
    sampleCols: ['ST_CD', 'SSN', 'MODEL_CONS_PCT'],
    sampleKeys: ['ST_CD', 'SSN'],
    sampleRows: [['HA10', 'A', 0.5], ['HA10', 'W', 0.5]],
  },
  'space-plan-store-cat': {
    logical: 'SPACE_PLAN_STORE_CAT', table: T.STORE_CAT, perm: 'aks_sp_masters:view',
    paged: false, orderBy: ['ST_CD'],
    filters: { st_cd: 'ST_CD' },
    sheet: 'SP Store Cat', sampleName: 'StoreCat_Sample',
    uploadCols: ['ST_CD', 'NON_GM_ST', 'NON_GM_ST_CAT', 'MO_ST_ONLY', 'MO_ST_CAT_LIST',
                 'DIMAPUR_MODEL_ST', 'HIGH_ROI_CAT', 'BOOK_FOLD_ST', 'BOOK_FOLD_CAT',
                 'NON_STR_CAP_ST', 'BGT_STR'],
    required: ['ST_CD'],
    sampleCols: ['ST_CD', 'NON_GM_ST', 'NON_GM_ST_CAT', 'MO_ST_ONLY', 'MO_ST_CAT_LIST',
                 'DIMAPUR_MODEL_ST', 'HIGH_ROI_CAT', 'BOOK_FOLD_ST', 'BOOK_FOLD_CAT',
                 'NON_STR_CAP_ST', 'BGT_STR'],
    sampleKeys: ['ST_CD'],
    sampleRows: [['HA10', 0, null, 0, null, 0, null, 0, null, 0, null]],
  },
};

/** APF = ST_MASTER.AREA / ST_TTL_FIX, derived AFTER the load because ST_AREA no
 *  longer lives on the floor master. NULLIF guards a zero/blank ST_TTL_FIX,
 *  exactly as the original does.
 *
 *  NOTE THE TO_VARCHAR. The original is TRY_CONVERT(FLOAT, sm.AREA), and T-SQL's
 *  TRY_CONVERT accepts ANY source type — over a decimal(18,4) column it is simply
 *  a safety net that never fires. Snowflake's TRY_TO_DOUBLE / TRY_CAST accept
 *  VARCHAR input ONLY, so the direct translation fails outright with
 *  "Function TRY_CAST cannot be used with arguments of types NUMBER(18,4) and
 *  FLOAT" — a compile error, not a wrong number, but only at the moment someone
 *  uploads a floor file. TO_VARCHAR first keeps the TRY semantics for either type,
 *  so this survives AREA being numeric today and text tomorrow. */
async function deriveApf() {
  await sf.query(`
    UPDATE ${T.STORE_FLOOR} tgt
       SET APF = TRY_TO_DOUBLE(TO_VARCHAR(src.AREA)) / NULLIF(tgt.ST_TTL_FIX, 0)
      FROM ${T.DIM_STORE} src
     WHERE src.ST_CD = tgt.ST_CD`);
}

function masterCfg(slug) {
  const c = MASTERS[slug];
  if (!c) throw badRequest(`Unknown Space Plan master "${slug}"`, 404);
  return { slug, ...c, spec: promote.spec(c.logical) };
}

/** WHERE fragment + binds from a config's `filters` map. ILIKE, %value%. */
function masterWhere(c, query, idx) {
  const parts = [];
  const binds = {};
  let n = 0;
  for (const [param, col] of Object.entries(c.filters || {})) {
    const v = query[param];
    if (v === undefined || v === null || v === '') continue;
    const id = idx.q(col);
    if (!id) continue;              // column absent on this table — skip, do not 500
    parts.push(`${id} ILIKE @f${n}`);
    binds[`f${n}`] = `%${v}%`;
    n++;
  }
  // store-floor / model-cons / floor-div / store-cat all AND their filters; so
  // does min-max (its two are ANDed in the original). One rule, no drift.
  return { where: parts.length ? `WHERE ${parts.join(' AND ')}` : '', binds };
}

const orderList = (c, idx) =>
  c.orderBy.map(x => idx.q(x)).filter(Boolean).join(', ');

/* ── GET /:master — grid ─────────────────────────────────────────────────────
   Wrapped in the same try/catch-to-empty the original has: a missing table must
   render an empty grid, not a 500, because these pages are reachable before the
   first upload.
   ------------------------------------------------------------------------- */
async function handleMasterGrid(req, res) {
  const c = masterCfg(req.params.slug);
  const limit = c.paged ? clampLimit(req.query.limit, 1000, 20000) : null;
  const page  = c.paged ? Math.max(1, toInt(req.query.page, 1)) : 1;
  try {
    const idx = await colIndex(c.table);
    const { where, binds } = masterWhere(c, req.query, idx);
    const order = orderList(c, idx);
    if (!c.paged) {
      const rows = await sf.query(
        `SELECT * FROM ${c.table} ${where} ${order ? `ORDER BY ${order}` : ''}`, binds);
      return res.json(rows);                      // BARE ARRAY — see the note above
    }
    const offset = (page - 1) * limit;
    const [total, data] = await Promise.all([
      sf.scalar(`SELECT COUNT(*) FROM ${c.table} ${where}`, binds),
      sf.query(`SELECT * FROM ${c.table} ${where} ${order ? `ORDER BY ${order}` : ''}
                LIMIT ${limit} OFFSET ${offset}`, binds),
    ]);
    res.json({ data, total: Number(total), page, limit });
  } catch (err) {
    console.error(`[aks-sp/${c.slug}] grid: ${err.message}`);
    if (!c.paged) return res.json([]);
    res.json({ data: [], total: 0, page: 1, limit });
  }
}

/* ── POST /:master — upload ──────────────────────────────────────────────────
   parse -> COPY INTO AKS_BRONZE -> promote to AKS_SILVER SYNCHRONOUSLY -> assert
   -> only then 200. Identical contract to routes/akash/masterData.js; the
   original's TRUNCATE + bulk insert is expressed as the registry's REPLACE_ALL
   mode, which is the same behaviour with the uniqueness assertion added.

   Response is { loaded, message } exactly as the original, plus an additive
   `aks` block the live UI ignores.
   ------------------------------------------------------------------------- */
async function handleMasterUpload(req, res) {
  const c = masterCfg(req.params.slug);
  if (!req.file) return res.status(400).json({ error: 'file required' });

  const started  = Date.now();
  const fileName = req.file.originalname;
  const user     = (req.user && req.user.username) || null;

  const loadId = await ops.uploadStart({
    logicalTable: c.logical, module: 'space_plan',
    fileName, fileBytes: req.file.size, uploadedBy: user,
  });

  try {
    const rows = parseSheetObjects(req.file.buffer, fileName);
    if (!rows.length) throw badRequest('empty sheet');

    const bronzeIdx = await colIndex(`${sf.SCHEMA.BRONZE}.${c.spec.bronze}`);
    const cols = c.uploadCols.filter(x => bronzeIdx.have.has(x.toUpperCase()));
    if (cols.length !== c.uploadCols.length) {
      const miss = c.uploadCols.filter(x => !bronzeIdx.have.has(x.toUpperCase()));
      throw badRequest(
        `${c.spec.bronze} is missing column(s) ${miss.join(', ')} — apply ` +
        `db-scripts/220_aks_spaceplan_bronze.sql before uploading.`, 500);
    }

    // Value shaping, per-column, driven by the BRONZE column type rather than by
    // a hand-written sql.Decimal(18,4) per field. A BOOLEAN column fed the 1/0
    // the spreadsheet carries would land as a VARIANT-ish string through the CSV
    // path, so booleans are coerced explicitly.
    const shape = (col, raw) => {
      const t = bronzeIdx.types.get(col.toUpperCase()) || 'TEXT';
      let v = raw;
      if (v === undefined) v = null;
      if (typeof v === 'string') { v = v.trim(); if (v === '') v = null; }
      if (v === null && c.defaults && c.defaults[col] !== undefined) v = c.defaults[col];
      if (v === null) return null;
      if (t === 'BOOLEAN') return !!Number(v) || v === true || String(v).toUpperCase() === 'TRUE';
      if (NUMERY.has(t))   return isNaN(Number(v)) ? null : Number(v);
      if (t === 'DATE' || t.startsWith('TIMESTAMP')) return v instanceof Date ? v : v;
      return String(v);
    };
    // Header lookup is case-insensitive on BOTH sides: the original reads
    // `r.ST_CD ?? r.st_cd`, which misses "St_Cd". This normalises once.
    const pick = (row, col) => {
      const up = col.toUpperCase();
      for (const k of Object.keys(row)) if (normHeader(k) === up) return row[k];
      return undefined;
    };

    const now = new Date();
    const dataRows = [];
    let skipped = 0;
    for (const r of rows) {
      // The original skips a row whose key fields are blank, silently. Kept, but
      // counted, so a file that loads 3 of 3,000 rows says so.
      const missing = c.required.some(k => {
        const v = pick(r, k);
        return v === undefined || v === null || String(v).trim() === '';
      });
      if (missing) { skipped++; continue; }
      dataRows.push([
        ...cols.map(col => shape(col, pick(r, col))),
        loadId, now, fileName, user,
      ]);
    }
    if (!dataRows.length) {
      throw badRequest(
        `No usable rows: all ${rows.length} data row(s) are missing one of ` +
        `${c.required.join(' / ')}, which this file is keyed on.`);
    }

    const load = await sf.bulkLoad({
      table: `${sf.SCHEMA.BRONZE}.${c.spec.bronze}`,
      columns: [...cols.map(sf.q), 'LOAD_ID', 'LOAD_TS', 'SRC_FILE', 'LOADED_BY'],
      rows: dataRows,
    });

    let report, promoteId;
    try {
      report = await promote.promote(c.logical, { loadId, by: user });
      promoteId = await ops.promoteLog(report, { triggeredBy: 'upload', loadId, operator: user });
    } catch (perr) {
      promoteId = await ops.promoteLog(perr.report || { table: c.logical }, {
        triggeredBy: 'upload', loadId, operator: user, status: 'FAILED', error: perr.message,
      });
      const e = new Error(perr.message);
      e.status = 422; e.report = perr.report || null; e.promoteId = promoteId;
      throw e;
    }

    if (c.afterPromote) await c.afterPromote();

    await ops.uploadFinish(loadId, {
      status: 'SUCCESS', rowsParsed: rows.length, rowsLoaded: load.rowsLoaded,
      promoteId, startedMs: started,
    });

    res.json({
      loaded: load.rowsLoaded,
      message: `${load.rowsLoaded} rows loaded into ${c.spec.silver}`,
      aks: {
        loadId, promoteId, skippedRows: skipped,
        bronze: report.bronze, silver: report.silver, mode: report.mode,
        sourceRows: report.sourceRows, silverRowsAfter: report.silverRowsAfter,
        assertions: report.assertions, ms: Date.now() - started,
      },
    });
  } catch (err) {
    await ops.uploadFinish(loadId, { status: 'FAILED', error: err.message, startedMs: started });
    res.status(err.status || 500).json({
      error: err.message, loadId,
      ...(err.report ? { report: err.report } : {}),
      ...(err.promoteId ? { promoteId: err.promoteId } : {}),
    });
  }
}

/* ── GET /:master-export — xlsb, same sheet name and file name ─────────────
   ONE DELIBERATE FIX. The original applies `WHERE ST_CD LIKE '%search%'` to every
   one of the five exports, including SPACE_PLAN_MIN_MAX, which has no ST_CD
   column at all — so passing ?search= to the min-max export is a guaranteed 500
   today. Here the filter is applied only when the table actually has the column.
   ------------------------------------------------------------------------- */
async function handleMasterExport(req, res) {
  const c = masterCfg(req.params.slug);
  const idx = await colIndex(c.table);
  const search = req.query.search || '';
  const stCd = idx.q('ST_CD');
  const where = (search && stCd) ? `WHERE ${stCd} ILIKE @s` : '';
  const binds = (search && stCd) ? { s: `%${search}%` } : {};
  const order = orderList(c, idx);

  const rows = await sf.query(
    `SELECT * FROM ${c.table} ${where} ${order ? `ORDER BY ${order}` : ''}`, binds);
  sendXlsb(res, rows, c.sheet, `${c.sheet.replace(/ /g, '_')}.xlsb`);
}

/* ── GET /:master-sample — data-aware template ───────────────────────────────
   When the backing table already holds rows the template is pre-filled with the
   key column(s) only, one row per existing record; otherwise the illustrative
   sample rows. Same behaviour, same .xlsb, same sheet names.
   ------------------------------------------------------------------------- */
async function handleMasterSample(req, res) {
  const c = masterCfg(req.params.slug);
  let bodyRows = c.sampleRows;
  try {
    const idx = await colIndex(c.table);
    const keys = c.sampleKeys.map(k => idx.q(k)).filter(Boolean);
    if (keys.length === c.sampleKeys.length) {
      const d = await sf.query(
        `SELECT DISTINCT ${keys.join(', ')} FROM ${c.table} ORDER BY ${keys.join(', ')}`);
      if (d.length) {
        bodyRows = d.map(r => c.sampleCols.map(col =>
          (c.sampleKeys.includes(col) ? (r[col.toUpperCase()] ?? '') : '')));
      }
    }
  } catch (_) { /* table missing -> illustrative rows, as the original does */ }

  const ws = XLSX.utils.aoa_to_sheet([c.sampleCols, ...bodyRows]);
  ws['!cols'] = c.sampleCols.map(() => ({ wch: 18 }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, c.sampleName);
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsb' });
  res.setHeader('Content-Type', 'application/vnd.ms-excel.sheet.binary.macroEnabled.12');
  res.setHeader('Content-Disposition', `attachment; filename="${c.sampleName}.xlsb"`);
  res.send(buf);
}

for (const [slug, c] of Object.entries(MASTERS)) {
  router.get(`/${slug}`, requirePermission(c.perm),
    asyncHandler((req, res) => { req.params.slug = slug; return handleMasterGrid(req, res); }));
  router.post(`/${slug}`, requirePermission(c.perm), upload.single('file'),
    asyncHandler((req, res) => { req.params.slug = slug; return handleMasterUpload(req, res); }));
  router.get(`/${slug}-export`, requirePermission(c.perm),
    asyncHandler((req, res) => { req.params.slug = slug; return handleMasterExport(req, res); }));
  router.get(`/${slug}-sample`, requirePermission(c.perm),
    asyncHandler((req, res) => { req.params.slug = slug; return handleMasterSample(req, res); }));
}

/* ── GET /sp-table-list ────────────────────────────────────────────────────
   Shape held to the original's { id, label, rows, cols } — SpacePlanDataReview
   reads it and must not notice a difference. `status` and `physical` are ADDED,
   never substituted: `rows` stays the same number it has always been (0 for a
   table that cannot be counted), while `status` finally says WHY it is 0. See
   /sp-masters-status below for the three-state model and why a caught COUNT(*)
   is not an existence test.
   ------------------------------------------------------------------------- */
/* ── GET /last-load ─────────────────────────────────────────────────────────
   "Last loaded <when> · <file> · <user> · <rows>" for the Space Plan master
   uploaders, in ONE request, from AKS_OPS.PROMOTE_LOG — see aksOpsLog.lastLoads()
   for the reasoning and the timezone trap it contains. Keyed by the page's own
   slug, so the UI never has to learn Bronze/Silver logical names. */
router.get('/last-load', requirePermission('aks_sp_masters:view'), asyncHandler(async (req, res) => {
  const slugs = Object.keys(MASTERS).filter(s => MASTERS[s].logical);
  const byLogical = await ops.lastLoads(slugs.map(s => MASTERS[s].logical));
  const out = {};
  for (const s of slugs) {
    const info = byLogical[String(MASTERS[s].logical).toUpperCase()];
    if (info) out[s] = info;
  }
  res.json(out);
}));

router.get('/sp-table-list', requirePermission('aks_sp_masters:view'), asyncHandler(async (req, res) => {
  const list = [
    { id: 'store_floor', label: 'Store Floor Master',   fq: T.STORE_FLOOR },
    { id: 'min_max',     label: 'Min-Max Constraints',  fq: T.MIN_MAX     },
    { id: 'model_cons',  label: 'Model Consumption %',  fq: T.MODEL_CONS  },
    { id: 'store_cat',   label: 'Store Category Flags', fq: T.STORE_CAT   },
  ];
  const out = await Promise.all(list.map(async t => {
    const [rows, cols] = await Promise.all([
      sf.scalar(`SELECT COUNT(*) FROM ${t.fq}`).catch(() => 0),
      colIndex(t.fq).then(i => i.available.length).catch(() => 0),
    ]);
    // cols comes from INFORMATION_SCHEMA, so cols === 0 means the object is not
    // there — the one signal that separates "missing" from a genuine 0 rows.
    const status = cols === 0 ? 'missing' : Number(rows || 0) > 0 ? 'populated' : 'empty';
    return {
      id: t.id, label: t.label, rows: Number(rows || 0), cols,
      status, physical: bareFq(t.fq),
    };
  }));
  res.json(out);
}));

/* ════════════════════════════════════════════════════════════════════════════
   GET /sp-masters-status — the SP Masters page's card status
   ----------------------------------------------------------------------------
   WHY THIS EXISTS. The SP Masters card list is keyed by the SQL SERVER table
   name (SPACE_PLAN_NAT_MODEL, ST_MASTER, PRODUCT_MASTER, …) because that is
   what the live module reads. On the mirror those objects are named SLV_*, so a
   page that resolves the SOURCE name against Snowflake misses every single time
   and paints a fully populated table "missing": SLV_SP_NAT_MODEL holds 29,457
   rows and the card claimed a DDL gap. A confidently wrong "missing" on 29,457
   rows is worse than a blank screen — it makes a working module look broken and
   teaches users to distrust every status the mirror reports.

   Resolution therefore goes through aksPromote's registry, spec(logical).silver
   — the SAME map the uploader and the promote path use — so this status cannot
   drift from what the module actually reads. The source name is reported as
   `source` (provenance, for the label) and never queried.

   THREE STATES, NEVER COLLAPSED:
     missing    the object does not exist in Snowflake — a real DDL gap
     empty      it exists and holds 0 rows — correct, pending a portal upload
     populated  it exists and holds `rows` rows

   EXISTENCE COMES FROM INFORMATION_SCHEMA, NOT FROM A CAUGHT COUNT(*). Wrapping
   `SELECT COUNT(*)` in .catch(() => 0) is precisely what conflated the three:
   a missing table, an empty table, a permissions failure and a warehouse
   hiccup all land on the same 0. Existence is looked up in the catalogue in one
   query; COUNT(*) then runs only for objects already known to exist, and if it
   still fails the card says `unreadable` rather than lying "empty".

   TWO MORE STATES, BECAUSE COLLAPSING THEM WOULD BE THE SAME MISTAKE:
     not_mirrored  no Snowflake object exists BY DESIGN — SPACE_PLAN_ST_MAJCAT_FIX
                   has no registry entry because its importer writes SQL Server
                   and was never ported. Nothing is broken and no DDL is owed, so
                   reporting "missing" would invent a gap.
     unresolved    the registry has no entry for a card that should have one — a
                   wiring bug in THIS file, reported as such instead of being
                   silently shown as a data problem.
   ══════════════════════════════════════════════════════════════════════════ */

/** `V2RETAIL.AKS_SILVER.SLV_X` -> `AKS_SILVER.SLV_X`, the form worth showing a
 *  user: the database never varies, the schema is the part that tells them
 *  whether they are looking at an input (Silver) or engine output (Gold). */
function bareFq(fq) {
  const p = String(fq).split('.');
  return p.length >= 2 ? `${p[p.length - 2]}.${p[p.length - 1]}` : String(fq);
}

/* The cards, in the page's own order. `source` is the SQL Server name the live
   module reads and the key the page joins on; the Snowflake object is DERIVED,
   never listed here, so this table cannot drift out of step with the registry. */
const SP_MASTER_CARDS = [
  // Upload targets — maintained on this page.
  { source: 'SPACE_PLAN_STORE_FLOOR',             group: 'required'  },
  { source: 'SPACE_PLAN_MIN_MAX',                 group: 'required'  },
  { source: 'SPACE_PLAN_MODEL_CONS',              group: 'required'  },
  { source: 'SPACE_PLAN_STORE_CAT',               group: 'required'  },
  // Reference & input tables — read-only, maintained elsewhere.
  { source: 'SPACE_PLAN_NAT_MODEL',               group: 'reference' },
  { source: 'SPACE_PLAN_GM_MIN_MAX_MONTH',        group: 'reference' },
  { source: 'ST_MASTER',                          group: 'reference' },
  { source: 'PRODUCT_MASTER',                     group: 'reference' },
  { source: 'MASTER_HIGH_ROI_CAT',                group: 'reference' },
  { source: 'AUTO_DISP_PLAN_MONTH_WISE_REF_DATA', group: 'reference' },
  { source: 'SALE_BGT_DATA',                      group: 'reference' },
  { source: 'SPACE_STORE_MODEL_STATUS',           group: 'reference' },
  { source: 'ST_FLR_SUBDIVISION',                 group: 'reference' },
  // Engine OUTPUT. GOLD, so it has no Bronze->Silver registry entry; the fully
  // qualified name comes from T, the same constant every read in this file uses.
  { source: 'SPACE_PLAN_RESULT', group: 'reference', fq: T.RESULT, output: true },
  // Mirrored 2026-08-13: AKS_BRONZE.BRZ_SP_ST_MAJCAT_FIX / AKS_SILVER.SLV_SP_ST_MAJCAT_FIX
  // now exist, with a promote spec (REPLACE_SCOPE on MONTH_YEAR) and a
  // `sync-sp-majcat-fix` feed from DEMANFORCASTING — 4,087,076 rows loaded and the
  // uniqueness/not-null assertions passed. It resolves through the registry like every
  // other card, so the `notMirrored` flag is gone.
  // NOTE: the IMPORTER is still SQL-Server-only (an ml-engine route with no /aks twin),
  // which is why its upload panel stays hidden on the mirror. Mirrored data, not a
  // mirrored write path.
  { source: 'SPACE_PLAN_ST_MAJCAT_FIX', group: 'reference' },
];

router.get('/sp-masters-status', requirePermission('aks_sp_masters:view'), asyncHandler(async (req, res) => {
  // 1. Resolve every card to a physical Snowflake object, via the registry.
  const cards = SP_MASTER_CARDS.map(c => {
    if (c.notMirrored) return { ...c, target: null };
    try {
      const fq = c.fq || `${sf.SCHEMA.SILVER}.${promote.spec(c.source).silver}`;
      const p  = String(fq).split('.');
      return { ...c, target: { fq, schema: p[p.length - 2], object: p[p.length - 1] } };
    } catch (err) {
      return { ...c, target: null, resolveError: err.message };
    }
  });

  // 2. ONE catalogue read for existence + column count of every resolved object.
  //    Presence in INFORMATION_SCHEMA.COLUMNS is the existence test — a table
  //    cannot exist with zero columns — and it yields `cols` in the same pass.
  const targets = cards.filter(c => c.target).map(c => c.target);
  const meta = new Map();
  if (targets.length) {
    const binds = {};
    const pairs = targets.map((t, i) => {
      binds[`s${i}`] = t.schema;
      binds[`t${i}`] = t.object;
      return `(TABLE_SCHEMA = @s${i} AND TABLE_NAME = @t${i})`;
    });
    const rows = await sf.query(`
      SELECT TABLE_SCHEMA, TABLE_NAME, COUNT(*) AS COL_COUNT
        FROM ${sf.CFG.database}.INFORMATION_SCHEMA.COLUMNS
       WHERE ${pairs.join(' OR ')}
       GROUP BY TABLE_SCHEMA, TABLE_NAME`, binds);
    // Snowflake returns UPPERCASE keys.
    for (const r of rows) meta.set(`${r.TABLE_SCHEMA}.${r.TABLE_NAME}`, Number(r.COL_COUNT || 0));
  }

  // 3. COUNT(*) only for objects the catalogue confirms exist.
  const out = await Promise.all(cards.map(async c => {
    const base = { source: c.source, group: c.group, output: !!c.output };

    if (!c.target) {
      return {
        ...base, physical: null, schema: null, object: null,
        status: c.resolveError ? 'unresolved' : 'not_mirrored',
        rows: null, cols: null,
        detail: c.resolveError
          ? `Registry lookup failed: ${c.resolveError}`
          : 'No Snowflake object by design — this input is SQL-Server-only and its '
            + 'importer was never ported to the mirror.',
      };
    }

    const physical = bareFq(c.target.fq);
    const cols = meta.get(`${c.target.schema}.${c.target.object}`);
    if (cols === undefined) {
      return {
        ...base, physical, schema: c.target.schema, object: c.target.object,
        status: 'missing', rows: null, cols: null,
        detail: `${physical} does not exist in Snowflake — its DDL has not been run.`,
      };
    }

    let rows = null;
    let detail = null;
    try {
      rows = Number(await sf.scalar(`SELECT COUNT(*) FROM ${c.target.fq}`));
    } catch (err) {
      // The object EXISTS — the catalogue just said so. A failed count is an
      // error, not an empty table, and must not be rounded down to 0.
      detail = `${physical} exists but could not be counted: ${err.message}`;
    }
    const status = rows === null ? 'unreadable' : rows > 0 ? 'populated' : 'empty';
    if (status === 'empty') detail = `${physical} exists and is empty — pending a portal upload.`;
    return {
      ...base, physical, schema: c.target.schema, object: c.target.object,
      status, rows, cols, detail,
    };
  }));

  res.json({ variant: 'aks', count: out.length, tables: out });
}));

// ── File parsing ────────────────────────────────────────────────────────────
const normHeader = s => String(s).trim().toUpperCase()
  .replace(/[\s\-]+/g, '_').replace(/[[\]]/g, '');

/** Object-per-row parse, keyed by header text — the shape the original's
 *  XLSX.utils.sheet_to_json(ws, { defval: null }) produces. CSV is handled too:
 *  the original assumes xlsx and would return one empty row for a .csv. */
function parseSheetObjects(buf, fileName) {
  if (/\.csv$/i.test(fileName || '')) {
    // Normalise CR-only and CRLF to LF first. A CR-only file has no LF at all, so
    // a naive split yields ONE row of a million fields — that exact input took
    // planning-service down once (ref_gandola_upload_cr_crash).
    const text = buf.toString('utf8').replace(/^﻿/, '').replace(/\r\n?/g, '\n');
    const lines = text.split('\n').filter(l => l.trim() !== '');
    if (lines.length < 2) return [];
    const split = line => {
      const out = []; let cur = ''; let inQ = false;
      for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (inQ) {
          if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
          else if (ch === '"') inQ = false;
          else cur += ch;
        } else if (ch === '"') inQ = true;
        else if (ch === ',') { out.push(cur); cur = ''; }
        else cur += ch;
      }
      out.push(cur);
      return out;
    };
    const headers = split(lines[0]);
    return lines.slice(1).map(l => {
      const cells = split(l);
      const o = {};
      headers.forEach((h, i) => { o[h] = cells[i] === undefined || cells[i] === '' ? null : cells[i]; });
      return o;
    });
  }
  /* Lean read, same rows: only sheet one (the only sheet read) is parsed, and
     dense / cellHTML:false change storage, not values. cellText stays on:
     sheet_to_json below takes the object keys from the header cells' formatted
     text, and with cellDates:true SheetJS 0.18.5 drops the whole sheet when
     cellText is off and a cell uses a built-in number format the file does not
     define. */
  const wb = XLSX.read(buf, { type: 'buffer', cellDates: true, cellHTML: false, dense: true, sheets: 0 });
  const ws = wb.Sheets[wb.SheetNames[0]];
  if (!ws) return [];
  return XLSX.utils.sheet_to_json(ws, { defval: null });
}

/** .xlsb writer used by every master export, with the original's en-IN date
 *  formatting so export-parity (test level L6) compares like with like. */
function sendXlsb(res, rows, sheetName, fileName) {
  const fmt = v => (v instanceof Date ? v.toLocaleDateString('en-IN') : (v ?? ''));
  const out = rows.map(r => {
    const o = {};
    for (const [k, v] of Object.entries(r)) o[k] = fmt(v);
    return o;
  });
  const headers = out.length ? Object.keys(out[0]) : [];
  const ws = XLSX.utils.json_to_sheet(out, { header: headers });
  ws['!cols'] = headers.map(() => ({ wch: 16 }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, sheetName);
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsb' });
  res.setHeader('Content-Type', 'application/vnd.ms-excel.sheet.binary.macroEnabled.12');
  res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
  res.send(buf);
}

/* ════════════════════════════════════════════════════════════════════════════
   2. MONTH / FY SELECTORS
   ------------------------------------------------------------------------- */

/** GET /space-plan-month-fys — distinct FYs in the month reference data. */
router.get('/space-plan-month-fys', requirePermission('aks_sp_fixture:view'), asyncHandler(async (req, res) => {
  try {
    const rows = await sf.query(`
      SELECT DISTINCT FY_YEAR AS FY FROM ${T.MTH_REF}
      WHERE FY_YEAR IS NOT NULL ORDER BY FY DESC`);
    res.json(rows.map(r => r.FY));
  } catch (_) { res.json([]); }
}));

/** GET /space-plan-all-months
 *  lysp_only=1  -> only months with last-year data (the Space Plan computes from LYSP)
 *  actual_only=1 -> only months with current-year actuals
 *  neither       -> every month present
 *  NVL, not ISNULL. Column names verified: SLV_FCT_MTH_REF carries LYSP_SALE_V
 *  and ACT_SALE_V, plus MONTH_NAME / MONTH_DATE. */
router.get('/space-plan-all-months', requirePermission('aks_sp_fixture:view'), asyncHandler(async (req, res) => {
  const truthy = v => ['1', 'true', 'yes'].includes(String(v || '').toLowerCase());
  const having = truthy(req.query.lysp_only)   ? 'HAVING SUM(NVL(LYSP_SALE_V, 0)) > 0'
               : truthy(req.query.actual_only) ? 'HAVING SUM(NVL(ACT_SALE_V, 0)) > 0'
               : '';

  /* ── src=day18m — the months the OTHER LYSP source can answer ──────────────
     Same four fields the month-reference branch returns, so the picker binds to
     one shape, plus the three the day grain makes available and the month table
     cannot: how many DAYS the month actually holds, and the first and last of
     them. The page shows those because an eighteen-month ROLLING window has a
     part month at each end - 2026-09 held 16 days at the last load - and a
     planner averaging over it should see that before the run, not infer it from
     a number that came out low.

     FY IS SPELLED '2026-27' AND FY_MONTH IS THE CALENDAR MONTH NUMBER, because
     that is what the saved configs carry and what the engine folds back into a
     date span (_fy_month_span). Emitting fiscal numbering here would shift every
     saved selection by three months and the sheet would still look plausible. */
  if (String(req.query.src || '').toLowerCase() === 'day18m') {
    try {
      const rows = await sf.query(`
        SELECT CASE WHEN MONTH(DT) >= 4
                    THEN YEAR(DT) || '-' || RIGHT('0' || TO_VARCHAR(MOD(YEAR(DT) + 1, 100)), 2)
                    ELSE (YEAR(DT) - 1) || '-' || RIGHT('0' || TO_VARCHAR(MOD(YEAR(DT), 100)), 2)
               END                            AS FY,
               MONTH(DT)                      AS FY_MONTH,
               TO_CHAR(MIN(DT), 'Mon')        AS MONTH_NAME,
               DATE_TRUNC('MONTH', MIN(DT))   AS MONTH_DATE,
               COUNT(DISTINCT DT)             AS N_DAYS,
               MIN(DT)                        AS FROM_DT,
               MAX(DT)                        AS TO_DT,
               COUNT(*)                       AS N_ROWS
        FROM ${T.DAY18M}
        GROUP BY 1, 2
        ORDER BY FY DESC, FY_MONTH`);
      return res.json(rows);
    } catch (err) {
      /* The snapshot has never been loaded, or a Fetch is mid-transaction. Reported
         as "no months" exactly as the other branch is, so the picker empties rather
         than the page failing. */
      console.error(`[aks-sp/all-months day18m] ${err.message}`);
      return res.json([]);
    }
  }

  try {
    const rows = await sf.query(`
      SELECT FY_YEAR AS FY, FY_MONTH, MIN(MONTH_NAME) AS MONTH_NAME, MIN(MONTH_DATE) AS MONTH_DATE
      FROM ${T.MTH_REF}
      WHERE FY_YEAR IS NOT NULL
      GROUP BY FY_YEAR, FY_MONTH
      ${having}
      ORDER BY FY_YEAR DESC, FY_MONTH`);
    res.json(rows);
  } catch (err) {
    console.error(`[aks-sp/all-months] ${err.message}`);
    res.json([]);
  }
}));

/** GET /space-plan-lysp-coverage — what LYSP_SOURCE='DAY18M' can and cannot answer.
 *
 *  TWO QUESTIONS, AND THE PAGE BLOCKS THE RUN ON THE SECOND.
 *
 *  1. HOW FAR BACK. The day table is eighteen ROLLING months: the Verticle Day
 *     Fetch TRUNCATEs and reloads, so a day that has aged out of the source is
 *     gone from here too. A saved config naming a month before `from_dt` no
 *     longer resolves, and it fails by averaging over nothing rather than by
 *     raising - which is why the page reads this before the run.
 *
 *  2. WHICH STORES DISAPPEAR. Measured 2026-09-21: the planning universe holds
 *     666 stores, the month reference 443 and the day table 421. The 23 that the
 *     month reference has and the day table does not are NOT zeros - a store with
 *     no LYSP falls into space_plan.py's NEW/UPC peer-borrowing path (STAGE 03)
 *     and silently receives the STATE x DIV peer average instead of its own
 *     history. Nothing in the output says it happened, so it is said here.
 *
 *  Read-only, and recomputed per call rather than cached: the answer changes
 *  every time the Verticle Day page Fetches.
 */
router.get('/space-plan-lysp-coverage', requirePermission('aks_sp_fixture:view'), asyncHandler(async (req, res) => {
  try {
    const [span, missing] = await Promise.all([
      sf.queryOne(`
        SELECT MIN(DT)                                 AS FROM_DT,
               MAX(DT)                                 AS TO_DT,
               COUNT(DISTINCT DT)                      AS DAYS,
               COUNT(DISTINCT DATE_TRUNC('MONTH', DT)) AS MONTHS,
               COUNT(DISTINCT ST_CD)                   AS STORES,
               COUNT(DISTINCT MAJ_CAT)                 AS MAJ_CATS
        FROM ${T.DAY18M}`),
      sf.query(`
        SELECT p.ST_CD, p.ST_NM, p.STATE, p.STATUS
        FROM ${T.DIM_STORE} p
        WHERE p.ST_CD IN (SELECT DISTINCT ST_CD FROM ${T.MTH_REF})
          AND p.ST_CD NOT IN (SELECT DISTINCT ST_CD FROM ${T.DAY18M})
        ORDER BY p.STATE, p.ST_CD`),
    ]);
    const ymd = (d) => (d == null ? null : (d instanceof Date ? mcYmd(d) : String(d).slice(0, 10)));
    res.json({
      available: !!span,
      from_dt: ymd(span && span.FROM_DT),
      to_dt:   ymd(span && span.TO_DT),
      days:    Number((span && span.DAYS) || 0),
      months:  Number((span && span.MONTHS) || 0),
      stores:  Number((span && span.STORES) || 0),
      maj_cats: Number((span && span.MAJ_CATS) || 0),
      missing_stores: (missing || []).map(r => ({
        st_cd: r.ST_CD, st_nm: r.ST_NM || '', state: r.STATE || '', status: r.STATUS || '',
      })),
    });
  } catch (err) {
    /* Reported as UNAVAILABLE rather than as an empty coverage report. An empty
       `missing_stores` means "nothing is missing", and answering that when the
       question could not be asked is the one reply that would let a run through
       on a false all-clear. */
    console.error(`[aks-sp/lysp-coverage] ${err.message}`);
    res.json({ available: false, error: err.message, missing_stores: null });
  }
}));

/** GET /space-plan-bgt-months — FY/months available in the budget table. */
router.get('/space-plan-bgt-months', requirePermission('aks_sp_fixture:view'), asyncHandler(async (req, res) => {
  try {
    const rows = await sf.query(`
      SELECT FY_YEAR AS FY, FY_MONTH, MIN(MONTH_DATE) AS MONTH_DATE
      FROM ${T.SALE_BGT}
      WHERE FY_YEAR IS NOT NULL AND FY_MONTH IS NOT NULL
      GROUP BY FY_YEAR, FY_MONTH
      -- ORDER BY THE ALIAS, NOT MIN(MONTH_DATE). Snowflake resolves the MONTH_DATE inside an
      -- ORDER BY to the SELECT output alias, which is itself MIN(MONTH_DATE), so
      -- ORDER BY MIN(MONTH_DATE) compiles as MIN(MIN(...)) and is rejected outright:
      -- "Aggregate functions cannot be nested" [002082]. MSSQL resolves the same identifier
      -- to the BASE COLUMN, which is why the byte-identical query in routes/spacePlan.js:898
      -- over dbo.SALE_BGT_DATA has always worked and only this Snowflake twin returned nothing.
      -- The alias already IS the min, so the ordering is unchanged.
      ORDER BY MONTH_DATE`);
    res.json(rows);
  } catch (err) {
    // 500, NOT res.json([]). An empty 200 is INDISTINGUISHABLE from "the budget table is
    // empty", and that is precisely how the ORDER BY above stayed broken: the picker at
    // SpacePlanFixtureCore.jsx:2554 renders only when bgtOptions is non-empty, the STR CAP
    // month grid is built from the same feed, and ALGO FIX just reported "No BGT reference
    // ticked" — three quiet symptoms, no error anywhere. A status the caller can SEE is what
    // lets the page say "lookup failed" instead of silently dropping the control.
    // Safe to change: this endpoint has exactly one consumer (akashApi.js:791, read by this
    // page), and it is fetched inside a Promise.all whose entry has its own .catch, so a
    // rejection here degrades that one control and never the rest of the page.
    console.error(`[aks-sp/bgt-months] ${err.message}`);
    res.status(500).json({ error: 'budget-month lookup failed', detail: err.message });
  }
}));

/** GET /space-plan-mp-months — the months the MONTH_PLAN budget source can cover.
 *
 *  WHY THIS EXISTS. BGT_SOURCE='MONTH_PLAN' reads VW_MONTH_PLAN_LIVE, which does NOT
 *  hold the same months as the budget table: measured 2026-09-09 the budget runs
 *  JUL-26..MAR-27 and the view SEP-26..MAR-27. A month the view lacks is not a zero —
 *  the MIN CAP gate reads a missing row as a FAILED month and zeroes that row's NEXT-4
 *  entirely (space_plan.py STAGE 17). So the page checks the plan month against this
 *  list and says so BEFORE the run, instead of the planner finding a silently
 *  zero-capped plan afterwards.
 *
 *  SESSION_STATUS rides along because the view is the newest SAVED month-plan session,
 *  not the newest ACCEPTED one: a run can rest on a plan nobody has signed off, and
 *  that is worth showing rather than discovering from the save log later.
 *
 *  ORDER BY the ALIAS, never MIN(...) — see the bgt-months route above for what
 *  Snowflake does with ORDER BY MIN(<output alias>). */
router.get('/space-plan-mp-months', requirePermission('aks_sp_fixture:view'), asyncHandler(async (req, res) => {
  try {
    const rows = await sf.query(`
      SELECT FY,
             FY_MONTH,
             ANY_VALUE(MONTH_NAME)     AS MONTH_NAME,
             ANY_VALUE(MONTH_YEAR)     AS MONTH_YEAR,
             ANY_VALUE(SESSION_ID)     AS SESSION_ID,
             ANY_VALUE(SESSION_STATUS) AS SESSION_STATUS,
             MAX(SAVED_AT)             AS SAVED_AT,
             COUNT(*)                  AS ROW_COUNT
      FROM ${T.MONTH_PLAN_LIVE_ST}
      WHERE FY IS NOT NULL AND FY_MONTH IS NOT NULL
      GROUP BY FY, FY_MONTH
      -- FISCAL order, not calendar. FY_MONTH here is a CALENDAR number, so a plain
      -- ORDER BY FY_MONTH opens the list at JAN-27 and buries SEP-26 in the middle —
      -- the same Apr=1..Mar=12 fold the engine applies (_cal_to_fy).
      ORDER BY FY, ((FY_MONTH + 8) % 12 + 1)`);
    res.json(rows);
  } catch (err) {
    console.error(`[aks-sp/mp-months] ${err.message}`);
    res.status(500).json({ error: 'month-plan month lookup failed', detail: err.message });
  }
}));

/** GET /national-model-periods — the National Model period list.
 *
 *  WHY IT IS HERE AND NOT UNDER /aks-upload. The live page reads this from
 *  GET /api/upload/national-model/periods, which sits inside upload.js beside
 *  the National Model IMPORTER. On the mirror the importer cannot be offered at
 *  all — ml-engine's /nat-model/import opens a pyodbc connection to SQL Server
 *  and has no /aks twin — so mirroring the whole /national-model/* family under
 *  /aks-upload would imply an upload path that does not exist.
 *
 *  The PERIOD LIST, by contrast, is a plain read over a table the mirror already
 *  holds (SLV_SP_NAT_MODEL), and Fixture Core needs it for its period dropdown.
 *  So the read is served, here, next to the page that consumes it, and the
 *  import panel is hidden in the UI instead of being faked.
 *
 *  Shape is the original's exactly: [{ period, dim_type, rows, dimKeys, categories,
 *  loadedAt }] — loadedAt being MAX(CREATED_AT) for the period, which is when that
 *  month was last loaded, since a period is written as REPLACE_SCOPE.
 *  CONCAT with a NULL argument returns NULL in Snowflake (it does not in T-SQL's
 *  CONCAT), so MAJ_CAT is coalesced the same way the original's ISNULL does. */
router.get('/national-model-periods', requirePermission('aks_sp_fixture:view'), asyncHandler(async (req, res) => {
  try {
    const rows = await sf.query(`
      SELECT PERIOD,
             MAX(DIM_TYPE) AS DIM_TYPE,
             COUNT(*) AS N,
             COUNT(DISTINCT DIM_KEY) AS DIMKEYS,
             COUNT(DISTINCT CONCAT(DIV, '|', SUB_DIV, '|', COALESCE(MAJ_CAT, ''), '|', SSN)) AS CATS,
             /* When this period was last promoted. TO_CHAR, not the raw column: CREATED_AT
                is TIMESTAMP_NTZ — a wall clock with no zone — and the driver returns a bare
                NTZ as a Date built as UTC, which res.json() would then re-emit through
                toISOString() five and a half hours off. Text cannot be re-interpreted. */
             TO_CHAR(MAX(CREATED_AT), 'YYYY-MM-DD HH24:MI:SS') AS LOADED_AT
      FROM ${sf.SCHEMA.SILVER}.SLV_SP_NAT_MODEL
      GROUP BY PERIOD
      ORDER BY PERIOD`);
    res.json(rows.map(r => ({
      period: r.PERIOD, dim_type: r.DIM_TYPE, rows: Number(r.N),
      dimKeys: Number(r.DIMKEYS), categories: Number(r.CATS),
      loadedAt: r.LOADED_AT ? String(r.LOADED_AT) : null,
    })));
  } catch (e) {
    // Table missing / transient — empty list, never a 500. Same as the original.
    console.warn(`[aks-sp/national-model-periods] ${e.message}`);
    res.json([]);
  }
}));

/* ════════════════════════════════════════════════════════════════════════════
   3. THE COMPUTE — NOW WIRED TO THE SNOWFLAKE ENGINE
   ----------------------------------------------------------------------------
   HISTORY, kept because the reasoning still governs these two routes.

   These were 501 UNCONDITIONALLY. The original spacePlan.js proxies them to
   ml-engine /compute/space-plan — space_plan_compute.py, 3,159 lines, pyodbc,
   SQL Server. Proxying THERE from here would have worked and would have been
   wrong: SQL Server numbers under an AKASH heading, indistinguishable from a
   correct run. So the mirror failed closed instead.

   What changed is that the port landed. ml-engine now also serves

       POST /aks/space-plan            aks_space_plan_compute.py (1,864 lines)
       GET  /aks/space-plan/last-run

   reading V2RETAIL AKS_* through app/sfdb.py and writing AKS_GOLD. It was
   proven at 759,450 cells with zero differing against the MSSQL original. The
   engine existed and nothing reached it; that is what these two routes now do.

   THE ONE THING THAT MUST NOT SLIP. Both engines live on the same ml-engine
   process and port and answer with the same shapes, so the ONLY thing keeping
   this honest is the /aks path segment. It is not typed at a call site here:
   aksMlUrl() appends it and re-asserts it on the finished URL, so neither a
   typo nor a mis-set AKS_ML_ENGINE_URL can route a Fixture Core run at
   DEMANFORCASTING. See akash/aksMlEngine.js.

   NOTE ON THE PATH. The Snowflake Space Plan router is mounted at prefix /aks
   (not /aks/compute) so that its path mirrors the original's — the original is
   /compute/space-plan, the mirror is /aks/space-plan. Passing '/space-plan'
   below is therefore correct and NOT a missing /compute segment.
   ------------------------------------------------------------------------- */
const { aksMlPost, aksMlGet, aksMlUrl } = require('./aksMlEngine');
// Publishes INITIAL DISP-Q for every accepted month as AKS_GOLD.VW_SP_INITIAL_DISP_Q,
// so other teams read it from Snowflake instead of waiting on the MSSQL sync.
// See db-scripts/351_sp_initial_disp_q_view.sql.
const spInitialDispQ = require('../../db/spInitialDispQ');
// SP Live (db-scripts/508): the accepted plan per month, copied into ONE table.
const spLive = require('../../db/spLive');
// The ladders, the measure and the pivot are shared with the DEMANFORCASTING route,
// because the same page renders both and a difference there is a difference in what
// the planner is told. Only the SQL dialect stays local. See db/spSummaryShared.js.
const { rptHeader } = require('../../db/spReportHeaders');
const { SUMMARY_LADDERS, SUMMARY_MEASURE, SUMMARY_DIMS, summaryDimCol,
        SUMMARY_NUMERIC_DIMS,
        SUMMARY_EXCLUDE, SUMMARY_DETAIL_COLS, SUMMARY_DETAIL_MAX,
        summaryLadder, summaryPath, summaryPivot,
        summaryDetailFilters, summaryColFilters, summarySort,
        summaryMonthPick, summaryPickSaves,
        SUMMARY_MEASURES, summaryMeasurePick, summaryMeasureExpr,
        summaryFlatPaging, summaryFlatSort,
        summaryFlatShape } = require('../../db/spSummaryShared');

/** POST /space-plan-export — run Fixture Core (preview | .xlsx export | save).
 *  Body: { fy, months[], plan_dt?, st_cds?, states?, divs?, app_divs?,
 *          direct_save?, export_csv?, async_job?, preview_limit?, … }
 *  Same body the original takes; `saved_by` is stamped from the session exactly
 *  as the original does, because the engine keys its last-run snapshot on it. */
router.post('/space-plan-export', requirePermission('aks_sp_fixture:view'), asyncHandler(async (req, res) => {
  const body = req.body || {};
  const months = Array.isArray(body.months) ? body.months : [];
  // The original validates here rather than letting the engine answer
  // {ok:false}; keeping the 400 means the page's error path is unchanged.
  if (!body.fy || !months.length) return res.status(400).json({ error: 'fy and months required' });
  return aksMlPost(res, '/space-plan',
    { ...body, saved_by: (req.user && req.user.username) || 'system' },
    { fallbackName: `FixtureCore_${body.plan_dt || 'run'}.xlsx` });
}));

/** GET /space-plan-last-run — this user's most recent run, from the engine's
 *  own snapshot file. No recompute, no database access.
 *
 *  Unreachable engine degrades to { ok:false, reason } with HTTP 200, matching
 *  the original: the page then shows its empty state instead of an error toast.
 *  A 502 here would make "you have not run one yet" look like a broken page. */
router.get('/space-plan-last-run', requirePermission('aks_sp_fixture:view'), asyncHandler(async (req, res) => {
  const user = (req.user && req.user.username) || 'system';
  return aksMlGet(res, `/space-plan/last-run?user=${encodeURIComponent(user)}`, {
    timeoutMs: 120_000,
    onUnreachable: (e) => res.json({ ok: false, reason: String(e?.message || e) }),
  });
}));

/** GET /space-plan-formula-workbook/stores?save_id= — the stores in a save, for the
 *  Fixture Core Info export picker.
 *  GET /space-plan-formula-workbook?save_id=&st_cd= — one store of a saved plan as an
 *  .xlsx whose derived columns are live Excel formulas replicating the engine
 *  (ml-engine routes/aks_sp_formula_workbook.py). Read-only on the save. */
router.get('/space-plan-formula-workbook/stores', requirePermission('aks_sp_saved:view'), asyncHandler(async (req, res) => {
  const saveId = toInt(req.query.save_id, 0);
  if (!saveId) return res.status(400).json({ error: 'save_id required' });
  return aksMlGet(res, `/space-plan/formula-workbook/stores?save_id=${saveId}`, { timeoutMs: 120_000 });
}));
router.get('/space-plan-formula-workbook', requirePermission('aks_sp_saved:view'), asyncHandler(async (req, res) => {
  const saveId = toInt(req.query.save_id, 0);
  const st = String(req.query.st_cd || '').trim();
  if (!saveId || !/^[A-Za-z0-9_-]{1,20}$/.test(st)) return res.status(400).json({ error: 'save_id and st_cd required' });
  return aksMlGet(res, `/space-plan/formula-workbook?save_id=${saveId}&st_cd=${encodeURIComponent(st)}`,
    { timeoutMs: 300_000, fallbackName: `FixtureCore_Formulas_${st}_save${saveId}.xlsx` });
}));

/** GET /space-plan-engine — additive. Which engine this router will call, and
 *  whether it is up. The live module has no equivalent; it exists because
 *  "which database did that number come from" must be answerable without
 *  reading code (build-status §9). */
router.get('/space-plan-engine', requirePermission('aks_sp_fixture:view'), asyncHandler(async (req, res) => {
  const url = aksMlUrl('/space-plan/last-run?user=__probe__');
  let reachable = false, status = null;
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(8_000) });
    reachable = true; status = r.status;
  } catch (_) { /* reported as unreachable */ }
  res.json({ engine: 'snowflake', target: 'V2RETAIL AKS_*', url, reachable, status });
}));

/* ════════════════════════════════════════════════════════════════════════════
   4. PER-SAVE TABLE RESOLUTION
   ------------------------------------------------------------------------- */

// Identical to the original's guard. Underscores only — no hyphen, which is why
// the physical name uses SPACE_PLAN_JUL_SEP_20260810_091336 and not the
// hyphenated SAVE_NAME. A name that fails this test is never interpolated.
const SP_TABLE_RE = /^SPACE_PLAN_[0-9A-Za-z_]+$/;

/** Resolve the backing table for a saved version.
 *  Falls back to the shared result table on ANY failure, exactly as the original
 *  does, so a deleted per-save table degrades to "no rows" instead of a 500.
 *  Additionally verifies the table EXISTS: in SQL Server the subsequent query
 *  would 500 and be swallowed by a catch; here it would surface as a Snowflake
 *  compilation error, which is louder but less useful than the fallback. */
async function resolveResultTable(saveId) {
  if (!saveId) return { table: T.RESULT, bare: RESULT_TABLE_BARE, perSave: false };
  // SP Live: save_id 'live:OCT-26' reads that month out of AKS_GOLD.GLD_SP_LIVE. It has the
  // per-save column set, so it is treated as one; resultContext adds the month predicate.
  const lm = /^live:(.+)$/i.exec(String(saveId));
  if (lm) {
    const nm = spLive.normMonth(lm[1]);
    return { table: spLive.LIVE, bare: spLive.LIVE_BARE, perSave: true, liveMonth: nm ? nm.month : '#' };
  }
  try {
    const name = await sf.scalar(
      `SELECT TABLE_NAME FROM ${T.SAVE_LOG} WHERE ID = @id`, { id: toInt(saveId, 0) });
    if (name && SP_TABLE_RE.test(String(name).toUpperCase())) {
      if (await resultMeta(`exists:${String(name).toUpperCase()}`,
            () => sf.tableExists(sf.SCHEMA.GOLD, String(name)), v => v === true)) {
        return { table: `${sf.SCHEMA.GOLD}.${sf.q(name)}`, bare: String(name), perSave: true };
      }
    }
  } catch (_) { /* fall through to the shared table */ }
  return { table: T.RESULT, bare: RESULT_TABLE_BARE, perSave: false };
}

/* A SHORT MEMORY FOR RESULT-TABLE METADATA. Every saved-plan, report, gap and dropdown
   click resolved its table through two INFORMATION_SCHEMA lookups (tableExists +
   columnsOf, ~1 s each, never result-cached), about 2 s before its own query ran.
   A per-save table is created once and not altered after its load, so the answer is
   the same on the next click. Kept for 60 s only, so a table ALTERed while a save is
   still landing is re-read within a minute; only positive answers are kept; and the
   two DROP paths in this file forget the table at once. */
const RESULT_META_TTL_MS = 60 * 1000;
const _resultMeta = new Map();
async function resultMeta(key, load, keep = () => true) {
  const hit = _resultMeta.get(key);
  if (hit && Date.now() - hit.at < RESULT_META_TTL_MS) return hit.value;
  const value = await load();
  if (keep(value)) {
    if (_resultMeta.size > 500) _resultMeta.clear();
    _resultMeta.set(key, { at: Date.now(), value });
  }
  return value;
}
function forgetResultMeta(tableName) {
  const up = String(tableName || '').toUpperCase();
  for (const k of _resultMeta.keys()) {
    if (k.slice(k.indexOf(':') + 1) === up) _resultMeta.delete(k);
  }
}

/** Table + column index + the session predicate for a save.
 *  `session` is a WHERE fragment (leading ' AND ') plus its binds. Per-save
 *  tables need none: the whole table IS the version. */
async function resultContext(saveId, planDt) {
  const { table, bare, perSave, liveMonth } = await resolveResultTable(saveId);
  // Per-save tables only: the shared result table can gain columns through a migration.
  // The live table gains columns too (spLive adds them), so it is never cached either.
  const idx = (perSave && !liveMonth)
    ? await resultMeta(`cols:${String(bare).toUpperCase()}`,
        () => colIndex(table.includes('.') ? table : `${sf.SCHEMA.GOLD}.${table}`),
        v => v.available.length > 0)
    : await colIndex(table.includes('.') ? table : `${sf.SCHEMA.GOLD}.${table}`);
  let session = '';
  const binds = {};
  if (liveMonth) { session = ' AND PLAN_MONTH = @sess_lm'; binds.sess_lm = liveMonth; }
  else if (!perSave) {
    if (saveId)      { session = ' AND SAVE_ID = @sess_save'; binds.sess_save = toInt(saveId, 0); }
    else if (planDt) { session = ` AND TO_CHAR(PLAN_DT, 'YYYY-MM-DD') = @sess_dt`; binds.sess_dt = String(planDt).slice(0, 10); }
  }
  /* THE BAND EACH COLUMN BELONGS TO, as the plan itself was written.
     Fixture Core stores its banded header with every save — SP_SAVE_LOG.LAYOUT_JSON,
     [{band, cols:[physical names]}, ...] — so neither Node nor the page re-derives a
     layout that changes per save. It matches the exported workbook's merged band row
     exactly: PART_A ST-HIRY, PART_B PARTPRODUCT HIRY, PART-C, ... FINAL FIX & DISP.

     IT MUST COME FROM THE SAVE. Three of the bands are the ticked REFERENCES and carry
     the month in their names — "REF-1 LYSP SSN AVG (SEP-OCT-2025)" on one plan and
     something else on the next — so a hard-coded table would be right once and quietly
     wrong afterwards.

     Absent, callers fall back to their own band name: a missing label must not cost a
     column. */
  let bandOf = new Map();
  let bandIdx = new Map();
  let liveLayout = null;
  if (liveMonth) {
    try { liveLayout = await spLive.liveLayout(liveMonth); } catch (err) {
      console.warn(`[aks-sp/live] layout unreadable for ${liveMonth}: ${err.message}`);
    }
    let i = 0;
    for (const b of (liveLayout || [])) {
      for (const c of (b.cols || [])) {
        const up = String(c).toUpperCase();
        if (!bandOf.has(up)) { bandOf.set(up, b.band); bandIdx.set(up, i); }
        i += 1;
      }
    }
  } else try {
    const lr = await sf.query(
      `SELECT LAYOUT_JSON FROM ${T.SAVE_LOG}
       WHERE TABLE_NAME = @t AND LAYOUT_JSON IS NOT NULL
       ORDER BY SAVED_AT DESC, ID DESC LIMIT 1`, { t: bare });
    const raw = lr[0]?.LAYOUT_JSON;
    if (raw) {
      let i = 0;
      for (const b of (typeof raw === 'string' ? JSON.parse(raw) : raw) || []) {
        for (const c of (b.cols || [])) {
          const up = String(c).toUpperCase();
          if (!bandOf.has(up)) { bandOf.set(up, b.band); bandIdx.set(up, i); }
          i += 1;
        }
      }
    }
  } catch (err) {
    console.warn(`[aks-sp/report] band layout unreadable for ${bare}: ${err.message}`);
  }

  return { table, bare, perSave, liveMonth, liveLayout, idx, session, sessionBinds: binds, bandOf, bandIdx };
}

/** ORDER BY ST_CD, FL, DIV, SUB_DIV, SSN — the canonical result ordering, with
 *  each column dropped if the session does not have it. */
const resultOrder = idx =>
  ['ST_CD', 'FL', 'DIV', 'SUB_DIV', 'SSN'].map(c => idx.q(c)).filter(Boolean).join(', ');

/* ════════════════════════════════════════════════════════════════════════════
   5. SAVE — POST /space-plan-save
   ----------------------------------------------------------------------------
   The original writes the SAVE_LOG row first (OUTPUT INSERTED.ID gives the
   version key), then inserts the plan rows in batches of TEN through a
   hand-built multi-VALUES statement with ~171 named parameters per row. On
   Snowflake that pattern is the single easiest way to make the database look
   broken: per-statement latency is 100-300ms, so a 150,000-row save would be
   15,000 statements and over an hour. It becomes one staged gzip CSV + COPY INTO.

   TWO ORDERING FACTS, both load-bearing:

     * There is no OUTPUT INSERTED in Snowflake, so the version key is drawn from
       the sequence FIRST (SELECT SEQ.NEXTVAL) and inserted explicitly. Same
       value, one extra round trip, and the id is known before any row is written
       — which is strictly better, because the rows can carry it in the same COPY
       instead of being UPDATEd afterwards.

     * The save is stamped from the DATABASE clock, not the app process clock,
       preserving the reason the original does it: the app container may be UTC
       while the database is IST, and SAVED_AT is set by the server. One
       CURRENT_TIMESTAMP() read is used for both the row stamp and the name.

   ONE DELIBERATE FIX. The original's hard-coded column list carries 171 of the
   183 columns the table has, silently dropping NAT_MODEL_VAL, DIM_KEY, DIM_TYPE,
   MODEL_STATUS, STORE_DIV_MODEL, STORE_MIN_MAX_MODEL, STORE_FLOOR_BALANCE,
   STORE_FINAL_ROFF_MODEL, LYSP_STK_Q, LYSP_STK_V, LYSP_GM_V and
   NEXT_4_TTL_BGT_SALE_BGT_Q — all of which the Python save path DOES write, and
   several of which the saved-plan summary export then asks for by name and gets
   blank. Here the column set is the intersection of the table and the row keys,
   so a column that exists and is supplied is stored. The response shape is
   unchanged.
   ------------------------------------------------------------------------- */

// Rows arrive from the client as loosely-typed JSON. Coerce per the TARGET column
// type rather than guessing from the value: '0' into a BOOLEAN and '' into a
// NUMBER are both silent-wrong-value cases through a CSV load.
function shapeForColumn(type, v) {
  if (v === undefined || v === null || v === '') return null;
  const t = String(type || '').toUpperCase();
  if (t === 'BOOLEAN') {
    if (typeof v === 'boolean') return v;
    const s = String(v).trim().toUpperCase();
    if (s === 'TRUE' || s === 'Y' || s === 'YES') return true;
    if (s === 'FALSE' || s === 'N' || s === 'NO') return false;
    return Number(v) !== 0;
  }
  if (NUMERY.has(t)) { const n = Number(v); return Number.isFinite(n) ? n : null; }
  if (t === 'DATE') {
    if (v instanceof Date) return ymdLocal(v);
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v));
    return m ? m[0] : null;
  }
  if (t.startsWith('TIMESTAMP')) return v instanceof Date ? v : new Date(v);
  return String(v);
}

// Dates are formatted from LOCAL components. toISOString() on an IST box renders
// 2026-02-01 as 2026-01-31 — a day early on every date column. The original
// learned this the hard way; the same helper is used on the way in and out.
const ymdLocal = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-`
                    + `${String(d.getDate()).padStart(2, '0')}`;

router.post('/space-plan-save', requirePermission('aks_sp_fixture:view'), asyncHandler(async (req, res) => {
  const t0 = Date.now();
  const { rows, plan_dt, fy, months, st_cds, states, divs, period, plan_month, save_name } = req.body || {};
  const savedBy = (req.user && req.user.username) || 'system';
  if (!rows || !rows.length) return res.status(400).json({ error: 'rows required' });

  const planDt = plan_dt ? String(plan_dt).slice(0, 10) : ymdLocal(new Date());

  // ── database clock, once ──
  const now = new Date(await sf.scalar(`SELECT CURRENT_TIMESTAMP()::TIMESTAMP_NTZ AS SRV_NOW`));
  const pad = n => String(n).padStart(2, '0');
  const periodLbl  = (period && String(period).trim()) || 'current';
  const periodSafe = periodLbl.replace(/[^0-9A-Za-z]+/g, '-').replace(/^-+|-+$/g, '') || 'current';
  const autoName = `space_plan_${periodSafe}_${now.getFullYear()}${pad(now.getMonth() + 1)}`
                 + `${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const saveName = (String(save_name || '').split(/\s+/).filter(Boolean).join(' ').slice(0, 200)) || autoName;

  // ── version key from the sequence, before anything is written ──
  const saveId = Number(await sf.scalar(`SELECT ${sf.SCHEMA.OPS}.SEQ_SP_SAVE_ID.NEXTVAL AS ID`));

  const idx = await colIndex(T.RESULT);
  // Every column the table has that at least one supplied row mentions, plus the
  // four this handler stamps itself.
  const supplied = new Set();
  for (const r of rows.slice(0, 200)) for (const k of Object.keys(r)) supplied.add(k.toUpperCase());
  const STAMPED = ['PLAN_DT', 'SAVE_ID', 'SAVED_AT', 'SAVED_BY'];
  const cols = idx.available.filter(c => {
    const up = c.toUpperCase();
    return STAMPED.includes(up) || supplied.has(up);
  });
  if (!cols.length) {
    return res.status(422).json({
      error: `None of the supplied row keys match ${RESULT_TABLE_BARE}. Supplied: `
           + `${[...supplied].slice(0, 20).join(', ')}`,
    });
  }

  const stampValues = {
    PLAN_DT: planDt, SAVE_ID: saveId, SAVED_AT: now, SAVED_BY: savedBy,
  };
  const rowFor = r => cols.map(c => {
    const up = c.toUpperCase();
    if (up === 'SAVE_ID')  return saveId;
    if (up === 'SAVED_AT') return now;
    if (up === 'SAVED_BY') return savedBy;
    if (up === 'PLAN_DT')  return shapeForColumn('DATE', r.PLAN_DT || planDt);
    // The row may key a column by any case; resolve once per column per row.
    const v = (up in r) ? r[up] : findCi(r, up);
    return shapeForColumn(idx.types.get(up), v);
  });

  // ── SAVE_LOG row first: it is the registry, and the parking workflow reads it ──
  await sf.query(`
    INSERT INTO ${T.SAVE_LOG}
      (ID, PLAN_DT, FILTER_JSON, ROW_COUNT, DURATION_MS, SAVED_BY, SAVED_AT,
       SAVE_NAME, NAT_MODEL_PERIOD, PLAN_MONTH, STATUS)
    SELECT @id, TO_DATE(@dt), @filter, @n, 0, @by, @at, @name, @period, @month, 'PENDING'`,
    {
      id: saveId, dt: planDt,
      filter: JSON.stringify({ fy, months, st_cds: st_cds, states, divs,
                               with_floor: req.body.with_floor !== false }),
      n: rows.length, by: savedBy, at: now, name: saveName, period: periodLbl,
      // Every new save PARKS as PENDING — it is not a live plan until someone
      // accepts it on Review & Export. Matches the Python save path.
      month: (String(plan_month || '').split(/\s+/).filter(Boolean).join(' ').toUpperCase().slice(0, 30)) || null,
    });

  try {
    const load = await sf.bulkLoad({
      table: T.RESULT,
      columns: cols.map(sf.q),
      rows: rows.map(rowFor),
    });
    const durationMs = Date.now() - t0;
    await sf.query(
      `UPDATE ${T.SAVE_LOG} SET DURATION_MS = @ms, ROW_COUNT = @n WHERE ID = @id`,
      { ms: durationMs, n: load.rowsLoaded, id: saveId });
    console.log(`[aks-sp/save] ${load.rowsLoaded} rows saved as SAVE_ID ${saveId} in ${durationMs}ms`);
    // Response shape identical to the original.
    res.json({
      rows_saved: load.rowsLoaded, duration_ms: durationMs, save_id: saveId,
      aks: { columns: cols.length, save_name: saveName, stamped: STAMPED, unused: [...supplied].filter(u => !idx.have.has(u)).slice(0, 30) },
    });
  } catch (err) {
    // The SAVE_LOG row is already committed (and so would a per-save table be).
    // Mark it, do not silently leave a version claiming rows it does not have.
    await sf.query(
      `UPDATE ${T.SAVE_LOG} SET STATUS = 'REJECTED', ROW_COUNT = 0,
              REVIEW_NOTE = @n, REVIEWED_BY = 'system', REVIEWED_AT = CURRENT_TIMESTAMP()::TIMESTAMP_NTZ
       WHERE ID = @id`,
      { id: saveId, n: `save failed: ${err.message}`.slice(0, 500) }).catch(() => {});
    throw err;
  }
}));

/** Case-insensitive property read, for rows keyed 'Maj_Cat' rather than 'MAJ_CAT'. */
function findCi(obj, upperKey) {
  for (const k of Object.keys(obj)) if (k.toUpperCase() === upperKey) return obj[k];
  return undefined;
}

/* ════════════════════════════════════════════════════════════════════════════
   6. SAVE LOG / SAVE JOB / PARKING
   ------------------------------------------------------------------------- */

// PENDING     just saved, awaiting review on Review & Export
// ACCEPTED    the live plan for its month; what SP Saved Plans shows
// REJECTED    turned down; can be reverted to PENDING or deleted outright
// SUPERSEDED  was accepted, then a newer run for the same month was accepted
// A NULL STATUS means the row predates this workflow and is ACCEPTED everywhere.
const PARK_STATUSES = ['PENDING', 'ACCEPTED', 'REJECTED', 'SUPERSEDED'];

/* A save's floor mode, from FILTER_JSON.with_floor (written by the engine since the
   WITH / WITHOUT FLOOR option). Absent — every save before it — is WITH FLOOR. Shared
   by spInitialDispQ.js so the published view and these routes cannot disagree. */
const WITH_FLOOR_SQL = spInitialDispQ.WITH_FLOOR_SQL;

/** GET /space-plan-save-log — the version list.
 *  The original probes COL_LENGTH() for LAYOUT_JSON and the parking columns
 *  because older databases lack them. Here 222 creates all sixteen columns in one
 *  CREATE, so the probe is gone — but NVL(STATUS,'ACCEPTED') is KEPT, because it
 *  is not about the column existing, it is about pre-workflow ROWS still being
 *  readable as live plans. */
router.get('/space-plan-save-log', requirePermission('aks_sp_saved:view'), asyncHandler(async (req, res) => {
  try {
    const want = String(req.query.status || '').split(',')
      .map(s => s.trim().toUpperCase()).filter(Boolean)
      .filter(s => PARK_STATUSES.includes(s));
    const binds = {};
    const conds = [];
    if (want.length) {
      conds.push(`NVL(STATUS, 'ACCEPTED') IN (${want.map((_, i) => `@st${i}`).join(', ')})`);
      want.forEach((s, i) => { binds[`st${i}`] = s; });
    }
    // ?with_floor=1 / 0 narrows to one floor mode; absent = both.
    const wf = String(req.query.with_floor ?? '').trim();
    if (wf === '1' || wf === '0') conds.push(`${WITH_FLOOR_SQL} = ${wf === '1' ? 'TRUE' : 'FALSE'}`);
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const rows = await sf.query(`
      SELECT ID, TO_CHAR(PLAN_DT, 'YYYY-MM-DD') AS PLAN_DT, FILTER_JSON, ROW_COUNT, DURATION_MS,
             SAVED_BY, SAVED_AT, SAVE_NAME, NAT_MODEL_PERIOD, TABLE_NAME, LAYOUT_JSON,
             PLAN_MONTH, NVL(STATUS, 'ACCEPTED') AS STATUS, REVIEWED_BY, REVIEWED_AT, REVIEW_NOTE,
             ${WITH_FLOOR_SQL} AS WITH_FLOOR,
             BATCH_ID      -- db-script 419: the Fixture Core batch run a save belongs to
      FROM ${T.SAVE_LOG}
      ${where}
      ORDER BY SAVED_AT DESC`, binds);
    res.json(rows);
  } catch (err) {
    console.error(`[aks-sp/save-log] ${err.message}`);
    res.json([]);
  }
}));

/* ── GET /space-plan-save-jobs — the latest run per month, for this user ─────
   WHAT IT IS FOR. Fixture Core knew which months were running only from its own
   `sessionStorage` copy of the batch queue. sessionStorage is scoped per tab AND
   per origin, so a refresh in another tab, a different browser, or a different
   host showed "—" against a month that was mid-compute on the server. The run
   itself was never in doubt — it is a server-side job — the page just had no way
   to ask. This is that way.

   ONE ROW PER MONTH, NOT ONE PER JOB. The page renders one row per saved month
   setup, so it wants the CURRENT state of each month, not a job history: a month
   re-run three times should show the third run. ROW_NUMBER() over PLAN_MONTH
   ordered by ID picks it, and ID is a sequence, so "highest id" is "most recent"
   without relying on a clock.

   SCOPED TO THE CALLER BY DEFAULT. SAVED_BY is what the job was submitted as, so
   `mine` (the default) answers "what did I start". `all=1` widens it to everyone,
   for the case where two planners share a month.

   TIMESTAMPS ARE TO_CHAR'd, NOT RETURNED AS DATES. CREATED_AT / UPDATED_AT are
   TIMESTAMP_NTZ — a wall clock with no zone — and the driver hands a bare NTZ back
   as a Date built as UTC, which res.json() then re-emits through toISOString().
   Text cannot be re-interpreted. No CURRENT_TIMESTAMP() comparison appears here
   either: this account's session TIMEZONE is America/Los_Angeles while these rows
   are written on an IST clock, so a "created in the last N hours" window would
   silently exclude everything from today. Bounded by ID instead. */
router.get('/space-plan-save-jobs', requirePermission('aks_sp_fixture:view'), asyncHandler(async (req, res) => {
  const all  = String(req.query.all || '') === '1';
  const by   = (req.user && req.user.username) || 'system';
  const scan = clampLimit(req.query.scan, 400, 5000);   // how many recent job rows to consider
  try {
    /* Additive self-heal, the same shape connection.js runs at boot for SQL Server.
       PLAN_MONTH was added after this table shipped; an environment where 222 has
       not been re-applied would otherwise 500 on every page load. */
    await sf.ensureColumns(sf.SCHEMA.OPS, 'SP_SAVE_JOB', [{ name: 'PLAN_MONTH', type: 'VARCHAR(30)' }]);

    const rows = await sf.query(`
      SELECT PLAN_MONTH, ID, STATUS, PHASE, TOTAL_ROWS, SAVED_ROWS, TABLE_NAME, SAVE_ID,
             NAT_MODEL_PERIOD, MESSAGE, SAVED_BY, CREATED_AT_TXT, UPDATED_AT_TXT
        FROM (
          SELECT PLAN_MONTH, ID, STATUS, PHASE, TOTAL_ROWS, SAVED_ROWS, TABLE_NAME, SAVE_ID,
                 NAT_MODEL_PERIOD, MESSAGE, SAVED_BY,
                 TO_CHAR(CREATED_AT, 'YYYY-MM-DD HH24:MI:SS') AS CREATED_AT_TXT,
                 TO_CHAR(UPDATED_AT, 'YYYY-MM-DD HH24:MI:SS') AS UPDATED_AT_TXT,
                 ROW_NUMBER() OVER (PARTITION BY UPPER(PLAN_MONTH) ORDER BY ID DESC) AS RN
            FROM (SELECT * FROM ${T.SAVE_JOB} ORDER BY ID DESC LIMIT ${scan})
           WHERE PLAN_MONTH IS NOT NULL
             ${all ? '' : 'AND SAVED_BY = @by'}
        )
       WHERE RN = 1
       ORDER BY ID DESC`, all ? {} : { by });

    res.json({
      ok: true, scope: all ? 'all' : 'mine', by: all ? null : by,
      jobs: rows.map(j => ({
        planMonth: j.PLAN_MONTH,
        id: Number(j.ID),
        status: String(j.STATUS || '').toLowerCase(),
        phase: j.PHASE || '',
        saved: Number(j.SAVED_ROWS || 0),
        total: Number(j.TOTAL_ROWS || 0),
        saveId: j.SAVE_ID == null ? null : Number(j.SAVE_ID),
        tableName: j.TABLE_NAME || null,
        natModelPeriod: j.NAT_MODEL_PERIOD || null,
        message: j.MESSAGE || '',
        by: j.SAVED_BY || null,
        createdAt: j.CREATED_AT_TXT || null,
        updatedAt: j.UPDATED_AT_TXT || null,
      })),
    });
  } catch (e) {
    // A jobs strip is a convenience — it must never be what stops the page loading.
    console.warn(`[aks-sp/save-jobs] ${e.message}`);
    res.json({ ok: false, jobs: [], error: e.message });
  }
}));

/** GET /space-plan-save-job/:id — background save progress. */
router.get('/space-plan-save-job/:id', requirePermission('aks_sp_fixture:view'), asyncHandler(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) return res.status(400).json({ error: 'invalid id' });
  try {
    const row = await sf.queryOne(`
      SELECT ID, STATUS, PHASE, TOTAL_ROWS, SAVED_ROWS, TABLE_NAME, SAVE_ID,
             NAT_MODEL_PERIOD, MESSAGE, SAVED_BY, CREATED_AT, UPDATED_AT
      FROM ${T.SAVE_JOB} WHERE ID = @id`, { id });
    if (!row) return res.status(404).json({ error: 'job not found' });
    res.json(row);
  } catch (e) { res.status(500).json({ error: e.message }); }
}));

/** POST /space-plan-review/:id — accept / reject / revert.
 *  The original calls ensureParkingCols() first, which ALTERs five columns onto
 *  SPACE_PLAN_SAVE_LOG if a older database lacks them. Not needed here (222
 *  creates them), and the Snowflake equivalent would be sf.ensureColumns(). */
router.post('/space-plan-review/:id', requirePermission('aks_sp_review:view'), asyncHandler(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) return res.status(400).json({ error: 'invalid id' });
  const action = String((req.body && req.body.action) || '').toLowerCase();
  const note   = String((req.body && req.body.note) || '').slice(0, 500);
  const by     = (req.user && req.user.username) || 'system';
  if (!['accept', 'reject', 'revert'].includes(action)) {
    return res.status(400).json({ error: "action must be 'accept', 'reject' or 'revert'" });
  }

  const row = await sf.queryOne(
    `SELECT ID, PLAN_MONTH, NVL(STATUS,'ACCEPTED') AS STATUS, TABLE_NAME,
            ${WITH_FLOOR_SQL} AS WITH_FLOOR
     FROM ${T.SAVE_LOG} WHERE ID = @id`, { id });
  if (!row) return res.status(404).json({ error: 'session not found' });

  // Only a rejected run can be reverted; reverting anything else would silently
  // un-accept a live plan, which is not what the button says it does.
  if (action === 'revert' && row.STATUS !== 'REJECTED') {
    return res.status(422).json({ error: `Only a REJECTED run can be reverted — this one is ${row.STATUS}.` });
  }

  const next = action === 'accept' ? 'ACCEPTED' : action === 'reject' ? 'REJECTED' : 'PENDING';
  let superseded = [];

  if (next === 'ACCEPTED' && row.PLAN_MONTH) {
    // One live plan per month AND FLOOR MODE: archive whatever was accepted for this
    // month in the same mode before. A WITHOUT FLOOR accept must never supersede the
    // WITH FLOOR plan — that one is what VW_SP_INITIAL_DISP_Q publishes.
    const sameMode = `${WITH_FLOOR_SQL} = ${row.WITH_FLOOR === false ? 'FALSE' : 'TRUE'}`;
    const prev = await sf.query(
      `SELECT ID FROM ${T.SAVE_LOG}
       WHERE PLAN_MONTH = @m AND NVL(STATUS,'ACCEPTED') = 'ACCEPTED' AND ID <> @id AND ${sameMode}`,
      { m: row.PLAN_MONTH, id });
    superseded = prev.map(r => Number(r.ID));
    if (superseded.length) {
      await sf.query(
        `UPDATE ${T.SAVE_LOG} SET STATUS = 'SUPERSEDED'
         WHERE PLAN_MONTH = @m AND NVL(STATUS,'ACCEPTED') = 'ACCEPTED' AND ID <> @id AND ${sameMode}`,
        { m: row.PLAN_MONTH, id });
    }
  }

  await sf.query(`
    UPDATE ${T.SAVE_LOG}
       SET STATUS = @s, REVIEWED_BY = @by,
           REVIEWED_AT = CURRENT_TIMESTAMP()::TIMESTAMP_NTZ, REVIEW_NOTE = @n
     WHERE ID = @id`, { id, s: next, by, n: note || null });

  console.log(`[aks-sp/review] ${id} ${row.STATUS} -> ${next} by ${by}`
            + (superseded.length ? ` (superseded ${superseded.join(',')})` : ''));

  // REPUBLISH THE CROSS-TEAM VIEW. Every one of the four transitions moves it:
  // accept adds a month (and the supersede above removes the old table), reject and
  // revert-to-pending take one away. Awaited, so the view is already correct when the
  // page's next read lands — but deliberately NOT allowed to fail the response. The
  // status change is committed by this point, and a 500 here would tell a planner
  // their accept did not work when it did. A failure is logged and recoverable
  // through POST /space-plan-initial-disp-q/rebuild.
  const published = await spInitialDispQ.rebuildQuietly(`save ${id} -> ${next}`);
  // SP LIVE (db-scripts/508): the month's copy follows the newest accepted save. An accept
  // re-copies even the save already live; reject / revert fall back or remove the month.
  // Like the republish above, a failure is logged, never reported as a failed accept.
  const live = row.PLAN_MONTH
    ? await spLive.refreshQuietly(row.PLAN_MONTH, { force: next === 'ACCEPTED' })
    : null;

  res.json({ ok: true, id, status: next, previous: row.STATUS,
             plan_month: row.PLAN_MONTH, superseded,
             // null means the republish failed; the status change still stands.
             published: published ? published[spInitialDispQ.V_ACCEPTED] : null,
             live });
}));

/* ════════════════════════════════════════════════════════════════════════════
   INITIAL DISP-Q — the published view, as a page
   ----------------------------------------------------------------------------
   AKS_GOLD.VW_SP_INITIAL_DISP_Q is what another team reads out of Snowflake:
   INITIAL DISP-Q per (PLAN_MONTH, ST_CD, MAJ_CAT) for every month with a signed-off
   plan. db-scripts/351 carries the contract, db/spInitialDispQ.js generates the body,
   and the accept route rebuilds it. What was missing was any way to SEE it from the
   app — so the people who publish the numbers could not check what they had published
   without opening a Snowflake console.

   READ THE VIEW, NEVER THE PER-SAVE TABLES. A page that re-derived the same figure
   from AKS_OPS.SP_SAVE_LOG could disagree with the view while looking authoritative,
   which is the one failure this page exists to make impossible: what is on screen is,
   by construction, exactly what the consumer's SELECT returns. The view already
   carries SAVE_ID / SOURCE_TABLE / SAVED_AT, so provenance comes from it too.

   These are reads of accepted plans, so they sit on the same permission as the other
   read-only Space Plan pages (aks_sp_saved:view). The REBUILD below stays on
   aks_sp_review:view — republishing to another team is a vetting action, not a read.
   ═══════════════════════════════════════════════════════════════════════════ */
const DISPQ_VIEW = `${sf.SCHEMA.GOLD}.${spInitialDispQ.V_ACCEPTED}`;

/* Sortable columns, as a whitelist. The value is interpolated into ORDER BY, so it
   can only ever be one of these — never caller text. */
const DISPQ_SORT = new Set(['PLAN_MONTH', 'ST_CD', 'MAJ_CAT', 'INITIAL_DISP_Q', 'SAVE_ID', 'SAVED_AT']);

/* The filter clause shared by the grid, the count and the export, so a CSV can never
   contain rows the grid did not show. Binds everything; nothing is interpolated. */
function dispqWhere(q) {
  const w = [], b = {};
  const month = String(q.plan_month || '').trim().toUpperCase();
  if (month) { w.push('UPPER(PLAN_MONTH) = @m'); b.m = month; }
  const st = String(q.st_cd || '').trim().toUpperCase();
  if (st) { w.push('UPPER(ST_CD) = @st'); b.st = st; }
  // Category is a CONTAINS search — the codes are long (KI_T_B_SUIT_HS) and nobody
  // types them in full. Store code is an exact match because it is short and unique.
  const cat = String(q.maj_cat || '').trim().toUpperCase();
  if (cat) { w.push('UPPER(MAJ_CAT) LIKE @cat'); b.cat = `%${cat}%`; }
  // "Only rows with a quantity" — the view carries 0s (a category a store does not
  // display), and they are most of the table.
  if (String(q.nonzero || '') === '1') w.push('INITIAL_DISP_Q IS NOT NULL AND INITIAL_DISP_Q <> 0');
  return { sql: w.length ? `WHERE ${w.join(' AND ')}` : '', binds: b };
}

/** GET /space-plan-initial-disp-q — a page of the published view. */
router.get('/space-plan-initial-disp-q', requirePermission('aks_sp_saved:view'), asyncHandler(async (req, res) => {
  const page  = Math.max(1, toInt(req.query.page, 1));
  const limit = clampLimit(req.query.limit, 100, 1000);
  const { sql: where, binds } = dispqWhere(req.query);
  const col = String(req.query.sort_by || '').trim().toUpperCase();
  const dir = String(req.query.sort_dir || 'asc').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  /* A default order is not optional here. The view is a UNION ALL over ~13 per-save
     tables and returns rows in whatever order the arms produce, so an unordered page 2
     can repeat page 1. PLAN_MONTH, ST_CD, MAJ_CAT is stable and is also how a person
     reads it. */
  const orderBy = DISPQ_SORT.has(col)
    ? `${col} ${dir}, PLAN_MONTH, ST_CD, MAJ_CAT`
    : 'PLAN_MONTH, ST_CD, MAJ_CAT';
  try {
    const [rows, total] = await Promise.all([
      sf.query(`SELECT PLAN_MONTH, ST_CD, MAJ_CAT, INITIAL_DISP_Q, SAVE_ID, SOURCE_TABLE,
                       TO_CHAR(SAVED_AT, 'YYYY-MM-DD HH24:MI:SS') AS SAVED_AT
                  FROM ${DISPQ_VIEW} ${where}
                 ORDER BY ${orderBy}
                 LIMIT ${limit} OFFSET ${(page - 1) * limit}`, binds),
      sf.scalar(`SELECT COUNT(*) FROM ${DISPQ_VIEW} ${where}`, binds),
    ]);
    res.json({
      ok: true, view: DISPQ_VIEW, page, limit, total: Number(total || 0),
      rows: rows.map(r => ({
        planMonth: r.PLAN_MONTH, stCd: r.ST_CD, majCat: r.MAJ_CAT,
        initialDispQ: r.INITIAL_DISP_Q == null ? null : Number(r.INITIAL_DISP_Q),
        saveId: r.SAVE_ID == null ? null : Number(r.SAVE_ID),
        sourceTable: r.SOURCE_TABLE, savedAt: r.SAVED_AT,
      })),
    });
  } catch (e) {
    console.error(`[aks-sp/initial-disp-q] read failed: ${e.message}`);
    res.status(500).json({ error: e.message });
  }
}));

/** GET /space-plan-initial-disp-q/meta — what the view currently publishes.
 *
 *  One row per month, WITH the save it resolved to. That pairing is the point: the
 *  view only ever carries the latest ACCEPTED save per month, so a planner who has
 *  just run a month needs to see whether what is published is their run or the
 *  previous one — a question the grid alone cannot answer. */
router.get('/space-plan-initial-disp-q/meta', requirePermission('aks_sp_saved:view'), asyncHandler(async (req, res) => {
  try {
    const months = await sf.query(`
      SELECT PLAN_MONTH,
             COUNT(*)                  AS N_ROWS,
             COUNT(DISTINCT ST_CD)     AS N_STORES,
             COUNT(DISTINCT MAJ_CAT)   AS N_CATS,
             SUM(IFF(INITIAL_DISP_Q IS NOT NULL AND INITIAL_DISP_Q <> 0, 1, 0)) AS N_NONZERO,
             ROUND(SUM(INITIAL_DISP_Q), 2) AS TOTAL_Q,
             MAX(SAVE_ID)              AS SAVE_ID,
             MAX(SOURCE_TABLE)         AS SOURCE_TABLE,
             TO_CHAR(MAX(SAVED_AT), 'YYYY-MM-DD HH24:MI:SS') AS SAVED_AT
        FROM ${DISPQ_VIEW}
       GROUP BY PLAN_MONTH
       ORDER BY PLAN_MONTH`);
    /* Months that HAVE a plan but are not published — i.e. saved and never accepted.
       Shown because "my month is missing from the view" is the single most likely
       question this page gets, and the answer is nearly always "it was never
       accepted", which the grid cannot show by definition. */
    const pending = await sf.query(`
      SELECT PLAN_MONTH, MAX(ID) AS SAVE_ID,
             TO_CHAR(MAX(SAVED_AT), 'YYYY-MM-DD HH24:MI:SS') AS SAVED_AT,
             MAX(NVL(STATUS, 'ACCEPTED')) AS STATUS
        FROM ${sf.SCHEMA.OPS}.SP_SAVE_LOG
       WHERE PLAN_MONTH IS NOT NULL AND TABLE_NAME IS NOT NULL
         AND COALESCE(UPPER(TRIM(STATUS)), 'ACCEPTED') <> 'ACCEPTED'
         AND UPPER(TRIM(PLAN_MONTH)) NOT IN (SELECT UPPER(TRIM(PLAN_MONTH)) FROM ${DISPQ_VIEW})
       GROUP BY PLAN_MONTH
       ORDER BY PLAN_MONTH`);
    res.json({
      ok: true, view: DISPQ_VIEW,
      months: months.map(m => ({
        planMonth: m.PLAN_MONTH,
        rows: Number(m.N_ROWS), stores: Number(m.N_STORES), cats: Number(m.N_CATS),
        nonZero: Number(m.N_NONZERO), totalQ: m.TOTAL_Q == null ? null : Number(m.TOTAL_Q),
        saveId: Number(m.SAVE_ID), sourceTable: m.SOURCE_TABLE, savedAt: m.SAVED_AT,
      })),
      notPublished: pending.map(p => ({
        planMonth: p.PLAN_MONTH, saveId: Number(p.SAVE_ID),
        savedAt: p.SAVED_AT, status: p.STATUS,
      })),
    });
  } catch (e) {
    console.error(`[aks-sp/initial-disp-q] meta failed: ${e.message}`);
    res.status(500).json({ error: e.message });
  }
}));

/** GET /space-plan-initial-disp-q/export — the filtered view as CSV.
 *
 *  CSV and STREAMED, for the same reason the masters export is: unfiltered this view
 *  is ~2.9M rows, far past Excel's 1,048,576-row sheet limit, where an .xlsx would
 *  silently lose data. Rows are written in pages so the whole result never sits in
 *  the server's memory at once. */
router.get('/space-plan-initial-disp-q/export', requirePermission('aks_sp_saved:view'), asyncHandler(async (req, res) => {
  const { sql: where, binds } = dispqWhere(req.query);
  const month = String(req.query.plan_month || '').trim().toUpperCase();
  const name = `INITIAL_DISP_Q${month ? `_${month.replace(/[^A-Z0-9-]/g, '')}` : ''}.csv`;
  const esc = v => {
    if (v == null) return '';
    const s = String(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  res.write('﻿' + 'PLAN_MONTH,ST_CD,MAJ_CAT,INITIAL_DISP_Q,SAVE_ID,SOURCE_TABLE,SAVED_AT\r\n');
  const PAGE = 50000;
  try {
    for (let off = 0; ; off += PAGE) {
      const rows = await sf.query(`
        SELECT PLAN_MONTH, ST_CD, MAJ_CAT, INITIAL_DISP_Q, SAVE_ID, SOURCE_TABLE,
               TO_CHAR(SAVED_AT, 'YYYY-MM-DD HH24:MI:SS') AS SAVED_AT
          FROM ${DISPQ_VIEW} ${where}
         ORDER BY PLAN_MONTH, ST_CD, MAJ_CAT
         LIMIT ${PAGE} OFFSET ${off}`, binds);
      if (!rows.length) break;
      res.write(rows.map(r => [r.PLAN_MONTH, r.ST_CD, r.MAJ_CAT, r.INITIAL_DISP_Q,
        r.SAVE_ID, r.SOURCE_TABLE, r.SAVED_AT].map(esc).join(',')).join('\r\n') + '\r\n');
      if (rows.length < PAGE) break;
    }
    res.end();
  } catch (e) {
    // Headers are already sent, so the only honest signal left is a marker row in
    // the file itself — better than a truncated CSV that looks complete.
    console.error(`[aks-sp/initial-disp-q] export failed: ${e.message}`);
    res.write(`\r\n"EXPORT FAILED — ${String(e.message).replace(/"/g, "'")}"\r\n`);
    res.end();
  }
}));

/** POST /space-plan-initial-disp-q/rebuild — republish the cross-team views.
 *
 *  Normal use does not need this: the review route rebuilds on every
 *  accept/reject/revert. It exists for the cases nothing else covers — db-script 351
 *  was just applied (which resets both views to EMPTY by design), history was loaded
 *  straight into SP_SAVE_LOG, a STATUS was edited in the table, or an earlier
 *  automatic rebuild logged a failure.
 *
 *  Metadata only: CREATE OR REPLACE VIEW over the per-save tables, no rows copied, so
 *  it is safe to call at any time and safe while consumers are reading. Gated on the
 *  review permission because publishing a month to another team is a review action,
 *  not a fixture-editing one. */
router.post('/space-plan-initial-disp-q/rebuild', requirePermission('aks_sp_review:view'), asyncHandler(async (req, res) => {
  try {
    const out = await spInitialDispQ.rebuild();
    res.json({ ok: true, views: out });
  } catch (err) {
    console.error(`[aks-sp/initial-disp-q] rebuild failed: ${err.message}`);
    res.status(500).json({ error: 'rebuild failed', detail: err.message });
  }
}));

/** DELETE /space-plan-save-log/:id — delete a saved session.
 *  Three cases, exactly as the original:
 *    per-save table  -> DROP it, then delete the shared ref/month rows by SAVE_ID
 *    logical version -> delete by SAVE_ID from all three shared tables
 *    pre-version     -> delete by PLAN_DT + the FILTER_JSON store scope, and only
 *                       rows with SAVE_ID IS NULL, so a versioned save sharing the
 *                       plan date is never collaterally deleted.
 *  The store scope is bound, not interpolated. */
router.delete('/space-plan-save-log/:id', requirePermission('aks_sp_review:view'), asyncHandler(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) return res.status(400).json({ error: 'invalid id' });

  const row = await sf.queryOne(
    `SELECT TO_CHAR(PLAN_DT,'YYYY-MM-DD') AS PLAN_DT, FILTER_JSON, SAVE_NAME, TABLE_NAME, PLAN_MONTH
     FROM ${T.SAVE_LOG} WHERE ID = @id`, { id });
  if (!row) return res.status(404).json({ error: 'session not found' });

  const tblName = row.TABLE_NAME;
  if (tblName && SP_TABLE_RE.test(String(tblName).toUpperCase())) {
    // DROP TABLE IF EXISTS, not the original's IF OBJECT_ID(...) IS NOT NULL dance.
    await sf.query(`DROP TABLE IF EXISTS ${sf.SCHEMA.GOLD}.${sf.q(tblName)}`).catch(() => {});
    forgetResultMeta(tblName);
    await sf.query(
      `UPDATE ${T.PERSAVE} SET STATE = 'DROPPED',
              DROPPED_AT = CURRENT_TIMESTAMP()::TIMESTAMP_NTZ,
              UPDATED_AT = CURRENT_TIMESTAMP()::TIMESTAMP_NTZ
       WHERE TABLE_NAME = @t`, { t: String(tblName) }).catch(() => {});
    await sf.query(`DELETE FROM ${T.RESULT_REF} WHERE SAVE_ID = @id`, { id }).catch(() => {});
    await sf.query(`DELETE FROM ${T.MONTH_RESULT} WHERE SAVE_ID = @id`, { id }).catch(() => {});
  } else if (row.SAVE_NAME) {
    await sf.query(`DELETE FROM ${T.RESULT} WHERE SAVE_ID = @id`, { id });
    await sf.query(`DELETE FROM ${T.RESULT_REF} WHERE SAVE_ID = @id`, { id }).catch(() => {});
    await sf.query(`DELETE FROM ${T.MONTH_RESULT} WHERE SAVE_ID = @id`, { id }).catch(() => {});
  } else {
    let stCds = [];
    try { stCds = (jparse(row.FILTER_JSON, {}).st_cds) || []; } catch (_) { /* no scope */ }
    const scope = stCds.length
      ? { sql: ` AND ST_CD IN (${stCds.map((_, i) => `@s${i}`).join(', ')})`,
          binds: Object.fromEntries(stCds.map((s, i) => [`s${i}`, s])) }
      : { sql: '', binds: {} };
    const binds = { dt: row.PLAN_DT, ...scope.binds };
    await sf.query(
      `DELETE FROM ${T.RESULT}
       WHERE TO_CHAR(PLAN_DT,'YYYY-MM-DD') = @dt${scope.sql} AND SAVE_ID IS NULL`, binds);
    await sf.query(
      `DELETE FROM ${T.MONTH_RESULT}
       WHERE TO_CHAR(PLAN_DT,'YYYY-MM-DD') = @dt${scope.sql} AND SAVE_ID IS NULL`, binds).catch(() => {});
  }
  await sf.query(`DELETE FROM ${T.SAVE_LOG} WHERE ID = @id`, { id });
  // SP Live: if this was the month's live save, the next accepted one takes over (or the month goes).
  const live = row.PLAN_MONTH ? await spLive.refreshQuietly(row.PLAN_MONTH) : null;
  res.json({ ok: true, live });
}));

/* ── SP LIVE (db-scripts/508) — AKS_GOLD.GLD_SP_LIVE ─────────────────────────
   GET  /space-plan-live/months  the live months, one row each, plus the banded
                                 layout each one is read with
   POST /space-plan-live/sync    re-derive every month from SP_SAVE_LOG (the backfill;
                                 force=1 re-copies months that did not move) */
router.get('/space-plan-live/months', requirePermission('aks_sp_saved:view'), asyncHandler(async (req, res) => {
  const months = await spLive.liveMonths();
  const out = [];
  for (const m of months) {
    let layout = null;
    try { layout = await spLive.liveLayout(m.PLAN_MONTH); } catch (_) { layout = null; }
    out.push({ ...m, LAYOUT_JSON: layout });
  }
  res.json({ ok: true, months: out });
}));

router.post('/space-plan-live/sync', requirePermission('aks_sp_review:view'), asyncHandler(async (req, res) => {
  const force = String((req.body && req.body.force) ?? req.query.force ?? '') === '1' || req.body?.force === true;
  const results = await spLive.syncAll({ force });
  res.json({ ok: true, results });
}));

/* ════════════════════════════════════════════════════════════════════════════
   7. SAVED RESULT — browse, distinct values, plan dates, export, aggregate
   ------------------------------------------------------------------------- */

/** Build safe WHERE clauses from a {COLUMN: [values]} map.
 *  Column names are whitelisted against the RESOLVED table and then quoted with
 *  the REAL stored name (rule 2). Values are BOUND, never interpolated — the
 *  original escapes them with sanStr and interpolates, and its own comment
 *  concedes that a `]` would escape the bracket quoting.
 *  '(blank)' / '' / null select NULL-or-empty, as before.
 *  byCol keeps each column's clause addressable so the distinct-values query can
 *  apply every filter EXCEPT the column being listed. */
function parseColFilters(idx, raw, tag = 'cf') {
  const out = { clauses: [], binds: {}, applied: {}, ignored: [], byCol: {} };
  if (!raw) return out;
  let map;
  try { map = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch (_) { return out; }
  if (!map || typeof map !== 'object') return out;

  let n = 0;
  for (const [key, vals] of Object.entries(map)) {
    const id = idx.q(key);
    if (!id || !Array.isArray(vals) || !vals.length) {
      if (!id) out.ignored.push(key);
      continue;
    }
    const isBlank = v => v === null || v === '' || v === '(blank)';
    const hasBlank = vals.some(isBlank);
    const solid = vals.filter(v => !isBlank(v)).map(String);
    const parts = [];
    const binds = {};
    if (solid.length) {
      const names = solid.map((v, i) => { const b = `${tag}${n}_${i}`; binds[b] = v; return `@${b}`; });
      parts.push(`TO_VARCHAR(${id}) IN (${names.join(', ')})`);
    }
    if (hasBlank) parts.push(`(${id} IS NULL OR TO_VARCHAR(${id}) = '')`);
    if (!parts.length) continue;
    const clause = `(${parts.join(' OR ')})`;
    out.clauses.push(clause);
    Object.assign(out.binds, binds);
    const realName = idx.real.get(String(key).toUpperCase());
    out.byCol[realName] = clause;
    out.applied[realName] = vals;
    n++;
  }
  return out;
}

/** GET /space-plan-result — the saved-plan grid. */
router.get('/space-plan-result', requirePermission('aks_sp_saved:view'), asyncHandler(async (req, res) => {
  const { plan_dt, save_id, st_cd, div, state } = req.query;
  const limit = clampLimit(req.query.limit, 500, 20000);
  const page  = Math.max(1, toInt(req.query.page, 1));
  const offset = (page - 1) * limit;

  try {
    const ctx = await resultContext(save_id, plan_dt);
    const where = [`1=1${ctx.session}`];
    const binds = { ...ctx.sessionBinds };

    const like = (param, col) => {
      const id = ctx.idx.q(col);
      if (!param || !id) return;
      where.push(`${id} ILIKE @${col.toLowerCase()}`);
      binds[col.toLowerCase()] = `%${param}%`;
    };
    const eq = (param, col) => {
      const id = ctx.idx.q(col);
      if (!param || !id) return;
      where.push(`${id} = @${col.toLowerCase()}`);
      binds[col.toLowerCase()] = param;
    };
    like(st_cd, 'ST_CD');
    eq(div, 'DIV');
    eq(state, 'STATE');

    const cf = parseColFilters(ctx.idx, req.query.filters);
    where.push(...cf.clauses);
    Object.assign(binds, cf.binds);

    const whereSql = `WHERE ${where.join(' AND ')}`;
    // ?sort=<column>&dir=asc|desc — the Fixture Core header sort, over the WHOLE save
    // (sorting only the page on screen would show the wrong top rows). An unknown column
    // is ignored; the canonical order then breaks ties so paging stays stable.
    const sortId = req.query.sort ? ctx.idx.q(String(req.query.sort)) : null;
    const sortDir = String(req.query.dir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
    const order = [sortId ? `${sortId} ${sortDir} NULLS LAST` : '', resultOrder(ctx.idx)]
      .filter(Boolean).join(', ');
    const [total, data] = await Promise.all([
      sf.scalar(`SELECT COUNT(*) FROM ${ctx.table} ${whereSql}`, binds),
      sf.query(`SELECT * FROM ${ctx.table} ${whereSql}
                ${order ? `ORDER BY ${order}` : ''} LIMIT ${limit} OFFSET ${offset}`, binds),
    ]);
    res.json({
      data, total: Number(total), page, limit,
      applied_filters: cf.applied, ignored_filters: cf.ignored,
    });
  } catch (err) {
    console.error(`[aks-sp/result] ${err.message}`);
    res.json({ data: [], total: 0, page: 1, limit });
  }
}));

/** GET /space-plan-result-distinct — one column's distinct values across the
 *  WHOLE session, for a header filter dropdown. Capped, with a total so the UI
 *  can say when it truncated. */
router.get('/space-plan-result-distinct', requirePermission('aks_sp_saved:view'), asyncHandler(async (req, res) => {
  const { save_id, plan_dt, column, search } = req.query;
  if (!column) return res.status(400).json({ error: 'column required' });

  const ctx = await resultContext(save_id, plan_dt);
  const id = ctx.idx.q(column);
  if (!id) return res.status(404).json({ error: `Unknown column '${column}'` });
  const realName = ctx.idx.real.get(String(column).toUpperCase());

  const where = [`1=1${ctx.session}`];
  const binds = { ...ctx.sessionBinds };
  // Other columns' active filters narrow this list too, so the options reflect
  // what is actually reachable — minus this column's own filter.
  const others = parseColFilters(ctx.idx, req.query.filters, 'od');
  for (const [c, clause] of Object.entries(others.byCol)) {
    if (c.toUpperCase() !== realName.toUpperCase()) where.push(clause);
  }
  Object.assign(binds, others.binds);
  if (search) { where.push(`TO_VARCHAR(${id}) ILIKE @q`); binds.q = `%${search}%`; }

  const lim = clampLimit(req.query.limit, 500, 2000);
  try {
    const all = await sf.query(`
      WITH v AS (
        SELECT IFF(${id} IS NULL OR TO_VARCHAR(${id}) = '', NULL, TO_VARCHAR(${id})) AS VAL
        FROM ${ctx.table} WHERE ${where.join(' AND ')}
      )
      SELECT VAL, COUNT(*) AS N FROM v GROUP BY VAL
      ORDER BY IFF(VAL IS NULL, 1, 0), VAL`, binds);
    res.json({
      ok: true, column: realName,
      values: all.slice(0, lim).map(x => ({ value: x.VAL, count: Number(x.N) })),
      total: all.length,
      truncated: all.length > lim,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}));

/** GET /space-plan-result-plan-dates — distinct plan dates in the shared table. */
router.get('/space-plan-result-plan-dates', requirePermission('aks_sp_saved:view'), asyncHandler(async (req, res) => {
  try {
    const rows = await sf.query(`
      SELECT DISTINCT TO_CHAR(PLAN_DT, 'YYYY-MM-DD') AS PLAN_DT
      FROM ${T.RESULT} ORDER BY PLAN_DT DESC`);
    res.json(rows.map(r => r.PLAN_DT));
  } catch (_) { res.json([]); }
}));

/** GET /space-plan-result-export — the shared result table as .xlsb.
 *  Reads GLD_SP_RESULT unconditionally, as the original reads SPACE_PLAN_RESULT:
 *  this endpoint predates per-save tables and is not save-scoped. The per-save
 *  path is /space-plan-saved-export. */
router.get('/space-plan-result-export', requirePermission('aks_sp_saved:view'), asyncHandler(async (req, res) => {
  const { plan_dt, st_cd, div, state } = req.query;
  const idx = await colIndex(T.RESULT);
  const where = ['1=1'];
  const binds = {};
  if (plan_dt) { where.push(`PLAN_DT = TO_DATE(@dt)`);   binds.dt = String(plan_dt).slice(0, 10); }
  if (st_cd)   { where.push(`ST_CD ILIKE @sc`);          binds.sc = `%${st_cd}%`; }
  if (div)     { where.push(`DIV = @dv`);                binds.dv = div; }
  if (state)   { where.push(`STATE = @stt`);             binds.stt = state; }

  try {
    const rows = await sf.query(
      `SELECT * FROM ${T.RESULT} WHERE ${where.join(' AND ')}
       ORDER BY ${resultOrder(idx)}`, binds);
    // aoa_to_sheet, not json_to_sheet: the original uses the array form here so
    // NULLs stay NULL rather than becoming ''. Preserved.
    const headers = rows.length ? Object.keys(rows[0]) : [];
    const ws = XLSX.utils.aoa_to_sheet([headers, ...rows.map(r => headers.map(k => r[k] ?? null))]);
    if (headers.length) ws['!cols'] = headers.map(() => ({ wch: 16 }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Space Plan Result');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsb' });
    res.setHeader('Content-Type', 'application/vnd.ms-excel.sheet.binary.macroEnabled.12');
    res.setHeader('Content-Disposition',
      `attachment; filename="space_plan_result_${plan_dt || 'all'}.xlsb"`);
    res.send(buf);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}));

/* ── GET /space-plan-result-agg ─────────────────────────────────────────────
   The five metrics here are LEGACY GLD_SP_RESULT columns. A per-save table
   carries the curated Fixture Core set instead and has none of them, so asking
   for them unconditionally made the whole query fail — which the original's catch
   then reported as "no data", leaving the By Seg / By Store tabs permanently
   empty. Probe the resolved table and emit NULL for whatever it lacks. The real
   fixture measures live on /space-plan-report-agg.
   The catch does NOT swallow errors: the original's `res.json([])` here is why
   the dead tabs went unnoticed for so long.
   ------------------------------------------------------------------------- */
const AGG_LEGACY_METRICS = ['BGT_FIX_ADJ', 'FIX_SUBDIV', 'BAL_FIX_ADJ', 'LYSP_SALE_V', 'LYSP_SALE_Q'];

router.get('/space-plan-result-agg', requirePermission('aks_sp_saved:view'), asyncHandler(async (req, res) => {
  const { plan_dt, save_id, group_by = 'seg', seg, div, sub_div, maj_cat } = req.query;
  if (!plan_dt && !save_id) return res.status(400).json({ error: 'plan_dt or save_id required' });

  const ctx = await resultContext(save_id, plan_dt);
  const where = [`1=1${ctx.session}`];
  const binds = { ...ctx.sessionBinds };
  for (const [v, col] of [[seg, 'SEG'], [div, 'DIV'], [sub_div, 'SUB_DIV'], [maj_cat, 'MAJ_CAT']]) {
    const id = ctx.idx.q(col);
    if (!v || !id) continue;
    where.push(`${id} = @a_${col.toLowerCase()}`);
    binds[`a_${col.toLowerCase()}`] = v;
  }

  const missingMetrics = AGG_LEGACY_METRICS.filter(c => !ctx.idx.have.has(c));
  const metrics = AGG_LEGACY_METRICS
    .map(c => (ctx.idx.have.has(c) ? `SUM(NVL(${ctx.idx.q(c)},0)) AS ${sf.q(c)}` : `NULL AS ${sf.q(c)}`))
    .join(', ');

  // NVL(col,'') for every dimension, exactly as the original's ISNULL(col,'').
  const D = col => { const id = ctx.idx.q(col); return id ? `NVL(${id},'')` : `''`; };
  const dimSel = cols => cols.map(c => `${D(c)} AS ${sf.q(c)}`).join(', ');
  const dimGrp = cols => cols.map(D).join(', ');
  const cnt = (col, alias) => {
    const id = ctx.idx.q(col);
    return id ? `COUNT(DISTINCT ${id}) AS ${alias}` : `NULL AS ${alias}`;
  };

  let selectSql, groupSql, orderSql;
  switch (group_by) {
    case 'seg':
      selectSql = `${dimSel(['SEG'])}, ${metrics}, ${cnt('ST_CD', 'STORE_COUNT')}, ${cnt('MAJ_CAT', 'CAT_COUNT')}`;
      groupSql = `GROUP BY ${dimGrp(['SEG'])}`; orderSql = `ORDER BY ${D('SEG')}`; break;
    case 'div':
      selectSql = `${dimSel(['SEG', 'DIV'])}, ${metrics}, ${cnt('ST_CD', 'STORE_COUNT')}`;
      groupSql = `GROUP BY ${dimGrp(['SEG', 'DIV'])}`; orderSql = `ORDER BY ${D('DIV')}`; break;
    case 'subdiv':
      selectSql = `${dimSel(['SEG', 'DIV', 'SUB_DIV'])}, ${metrics}, ${cnt('ST_CD', 'STORE_COUNT')}`;
      groupSql = `GROUP BY ${dimGrp(['SEG', 'DIV', 'SUB_DIV'])}`; orderSql = `ORDER BY ${D('SUB_DIV')}`; break;
    case 'majcat':
      selectSql = `${dimSel(['SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT'])}, ${metrics}, ${cnt('ST_CD', 'STORE_COUNT')}`;
      groupSql = `GROUP BY ${dimGrp(['SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT'])}`; orderSql = `ORDER BY ${D('MAJ_CAT')}`; break;
    case 'store':
      selectSql = `${dimSel(['SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT', 'ST_CD'])}, MAX(${D('STATE')}) AS STATE, ${metrics}`;
      groupSql = `GROUP BY ${dimGrp(['SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT', 'ST_CD'])}`; orderSql = `ORDER BY ${D('ST_CD')}`; break;
    case 'store_flat':
      selectSql = `${dimSel(['ST_CD'])}, MAX(${D('STATE')}) AS STATE, ${metrics}, ${cnt('MAJ_CAT', 'CAT_COUNT')}`;
      groupSql = `GROUP BY ${dimGrp(['ST_CD'])}`; orderSql = `ORDER BY ${D('ST_CD')}`; break;
    default:
      return res.status(400).json({ error: 'invalid group_by' });
  }

  try {
    const rows = await sf.query(
      `SELECT ${selectSql} FROM ${ctx.table} WHERE ${where.join(' AND ')} ${groupSql} ${orderSql}`,
      binds);
    if (missingMetrics.length) res.set('X-SP-Missing-Metrics', missingMetrics.join(','));
    res.json(rows.map(upKeys));
  } catch (err) {
    console.error(`[aks-sp/result-agg] ${ctx.bare} group_by=${group_by}: ${err.message}`);
    res.status(500).json({ error: err.message, table: ctx.bare, group_by });
  }
}));

// Snowflake already returns UPPERCASE keys, so this is a no-op in practice — kept
// because the original response objects are upper-keyed and a future change to
// the driver's casing must not silently change the wire shape.
const upKeys = row => {
  const n = {};
  for (const k of Object.keys(row)) n[k.toUpperCase()] = row[k];
  return n;
};

/** 'YYYY-MM-DD' or null. Validated rather than sliced: TRY_TO_DATE turns anything
 *  it cannot read into NULL, so a mistyped date would reach the table as "no date"
 *  and the window would silently widen to whatever the other end allows. */
function mcIsoDate(v) {
  const s = String(v == null ? '' : v).trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(`${s}T00:00:00Z`);
  return (!Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s) ? s : null;
}

/** JSON.parse that also accepts an ALREADY-PARSED value.
 *  Required, not defensive: SLV_SP_MONTH_CONFIG's five columns are VARIANT, so
 *  the driver hands back an array/object, while SP_SAVE_LOG.FILTER_JSON is still
 *  VARCHAR and hands back a string. One helper for both. */
function jparse(s, dflt) {
  if (s === null || s === undefined) return dflt;
  if (typeof s === 'object') return s;
  try { const v = JSON.parse(s); return v ?? dflt; } catch (_) { return dflt; }
}

/* ════════════════════════════════════════════════════════════════════════════
   8. NARROW ONE-MEASURE VIEWS + THE SAVED-PLAN EXPORT
   ----------------------------------------------------------------------------
   Three buttons on the saved-plan toolbar produce a file with the SAME identity
   block — store detail, then product hierarchy, in Fixture Core order — followed
   by exactly ONE data column.
   `alts` covers the two table generations: a per-save table stores derived
   columns under their DISPLAY name ("REV DIV"), while the shared table uses the
   short key (REV_DIV). Both resolve through the column index, so both work and
   neither is guessed.
   ------------------------------------------------------------------------- */
const SAVED_PRESET_ID = [
  { band: 'A', header: 'Plan Date',    alts: ['PLAN_DT'] },
  { band: 'A', header: 'Store',        alts: ['ST_CD'] },
  { band: 'A', header: 'Store Name',   alts: ['ST_NM'] },
  { band: 'A', header: 'Opening Date', alts: ['ST_OP_DATE'] },
  { band: 'A', header: 'Floor',        alts: ['FL'] },
  { band: 'A', header: 'Stat',         alts: ['STAT'] },
  { band: 'A', header: 'State',        alts: ['STATE'] },
  { band: 'B', header: 'SEG',          alts: ['SEG'] },
  { band: 'B', header: 'DIV',          alts: ['DIV'] },
  { band: 'B', header: 'REV DIV',      alts: ['REV DIV', 'REV_DIV'] },
  { band: 'B', header: 'Sub Div',      alts: ['SUB_DIV'] },
  { band: 'B', header: 'REV SUB-DIV',  alts: ['REV SUB-DIV', 'REV_SUB_DIV'] },
  { band: 'B', header: 'Category',     alts: ['MAJ_CAT'] },
  { band: 'B', header: 'Season',       alts: ['SSN'] },
];
const SAVED_PRESET_BAND = { A: 'PART_A ST-HIRY', B: 'PART_B PARTPRODUCT HIRY' };
const SAVED_PRESETS = {
  final_fix:    { file: 'FinalFix',     header: 'FINAL FIX WITH INC (PUR)',
                  alts: ['FINAL FIX WITH INC (PUR)', 'FINAL_FIX_WITH_INC'] },
  initial_disp: { file: 'InitialDispQ', header: 'INITIAL DISP-Q',
                  alts: ['INITIAL DISP-Q', 'INITIAL_DISP_Q'] },
  final_disp:   { file: 'FinalDispQty', header: 'FINAL DISP QTY',
                  alts: ['FINAL DISP QTY', 'FINAL_DISP_QTY'] },
};

/** The first of `alts` the session actually has, as its REAL stored name. */
const pickAlt = (idx, alts) => {
  for (const a of alts || []) {
    const real = idx.real.get(String(a).toUpperCase());
    if (real) return real;
  }
  return null;
};

// The last calendar day of a plan month. 'AUG-26' -> 2026-08-31. Falls back to the
// plan date's own month for saves made before PLAN_MONTH existed. Built from
// string parts and Date.UTC day-0 (the last day of the previous month), so no
// local timezone can shift it.
const PM_MON3 = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
function planMonthEnd(planMonth, planDt) {
  let y = null, m = null;
  const pm = /^([A-Za-z]{3})[-\s]?(\d{2}|\d{4})$/.exec(String(planMonth || '').trim());
  if (pm) {
    const i = PM_MON3.indexOf(pm[1].toUpperCase());
    if (i >= 0) { m = i + 1; y = pm[2].length === 2 ? 2000 + Number(pm[2]) : Number(pm[2]); }
  }
  if (y === null) {
    const d = /^(\d{4})-(\d{2})/.exec(String(planDt || '').slice(0, 10));
    if (d) { y = Number(d[1]); m = Number(d[2]); }
  }
  if (y === null) return null;
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${y}-${String(m).padStart(2, '0')}-${String(last).padStart(2, '0')}`;
}

/** PLAN_MONTH / PLAN_DT for a save, and the opening-date cut-off they imply. */
async function presetPlanWindow(saveId, planDt) {
  let planMonth = null, dt = planDt || null;
  const lm = /^live:(.+)$/i.exec(String(saveId || ''));
  if (lm) {
    planMonth = spLive.normMonth(lm[1])?.month || null;
  } else if (saveId) {
    try {
      const r = await sf.queryOne(
        `SELECT PLAN_MONTH, TO_CHAR(PLAN_DT,'YYYY-MM-DD') AS PLAN_DT
         FROM ${T.SAVE_LOG} WHERE ID = @id`, { id: toInt(saveId, 0) });
      if (r) { planMonth = r.PLAN_MONTH || null; dt = r.PLAN_DT || dt; }
    } catch (_) { /* fall back to whatever the caller passed */ }
  }
  return { planMonth, planDt: dt, openBy: planMonthEnd(planMonth, dt) };
}

/* ── GET /space-plan-preset-view ────────────────────────────────────────────
   On-screen version of the three one-measure views. Stores that open AFTER the
   plan month ends are left out — a store that is not trading yet in the month
   being planned should not appear in that month's numbers. The cut-off comes from
   the save's own PLAN_MONTH, so AUG-26 shows stores opened on or before
   31-Aug-2026. open_all=1 lets a reviewer see what the cut-off removed.
   ------------------------------------------------------------------------- */
router.get('/space-plan-preset-view', requirePermission('aks_sp_saved:view'), asyncHandler(async (req, res) => {
  const { save_id, plan_dt, preset: presetKey, seg, div, sub_div, maj_cat, st_cd, open_all } = req.query;
  if (!save_id && !plan_dt) return res.status(400).json({ error: 'save_id or plan_dt required' });
  const preset = SAVED_PRESETS[String(presetKey || '').trim().toLowerCase()];
  if (!preset) return res.status(400).json({ error: 'unknown preset', valid: Object.keys(SAVED_PRESETS) });

  const ctx = await resultContext(save_id, plan_dt);
  const idCols = SAVED_PRESET_ID.map(c => ({ ...c, key: pickAlt(ctx.idx, c.alts) })).filter(c => c.key);
  const mKey = pickAlt(ctx.idx, preset.alts);
  if (!mKey) {
    return res.status(422).json({
      error: `This saved plan has no "${preset.header}" column. Re-run and save it to include that column.`,
      table: ctx.bare,
    });
  }

  const { planMonth, openBy } = await presetPlanWindow(save_id, plan_dt);
  const opDate = ctx.idx.q('ST_OP_DATE');
  const applyCut = !!opDate && !!openBy && String(open_all || '') !== '1';

  const where = [`1=1${ctx.session}`];
  const binds = { ...ctx.sessionBinds };
  if (applyCut) { where.push(`${opDate} <= TO_DATE(@openBy)`); binds.openBy = openBy; }
  for (const [v, col] of [[seg, 'SEG'], [div, 'DIV'], [sub_div, 'SUB_DIV'], [maj_cat, 'MAJ_CAT'], [st_cd, 'ST_CD']]) {
    const id = ctx.idx.q(col);
    if (!v || !id) continue;
    where.push(`${id} = @p_${col.toLowerCase()}`);
    binds[`p_${col.toLowerCase()}`] = v;
  }
  const whereSql = `WHERE ${where.join(' AND ')}`;

  const keys = [...idCols.map(c => c.key), mKey];
  const sel  = keys.map(sf.q).join(', ');
  const lim  = clampLimit(req.query.limit, 500, 5000);
  const off  = (Math.max(1, toInt(req.query.page, 1)) - 1) * lim;
  const order = resultOrder(ctx.idx);
  const stCdId = ctx.idx.q('ST_CD');

  try {
    const [total, data, stores] = await Promise.all([
      sf.scalar(`SELECT COUNT(*) FROM ${ctx.table} ${whereSql}`, binds),
      sf.query(`SELECT ${sel} FROM ${ctx.table} ${whereSql}
                ${order ? `ORDER BY ${order}` : ''} LIMIT ${lim} OFFSET ${off}`, binds),
      // How many stores the cut-off removed, so the page can say so rather than
      // silently showing fewer rows than the saved plan holds.
      (applyCut && stCdId)
        ? sf.queryOne(
            `SELECT COUNT(DISTINCT ${stCdId}) AS SHOWN,
                    (SELECT COUNT(DISTINCT ${stCdId}) FROM ${ctx.table}
                      WHERE 1=1${ctx.session}) AS TOTAL
             FROM ${ctx.table} ${whereSql}`, binds)
        : Promise.resolve(null),
    ]);

    const columns = [
      ...idCols.map(c => ({ band: SAVED_PRESET_BAND[c.band], header: c.header, key: c.key, kind: 'id' })),
      { band: preset.header, header: preset.header, key: mKey, kind: 'num' },
    ];
    res.json({
      ok: true, table: ctx.bare, per_save: ctx.perSave,
      preset: String(presetKey).toLowerCase(), measure: mKey,
      plan_month: planMonth, open_by: applyCut ? openBy : null,
      stores_shown: stores ? Number(stores.SHOWN) : null,
      stores_total: stores ? Number(stores.TOTAL) : null,
      columns, rows: data,
      total: Number(total), page: Math.max(1, toInt(req.query.page, 1)), limit: lim,
    });
  } catch (err) {
    console.error(`[aks-sp/preset-view] ${ctx.bare} ${presetKey}: ${err.message}`);
    res.status(500).json({ error: err.message, table: ctx.bare });
  }
}));

/* ── The Fixture Core summary column set ────────────────────────────────────
   Serves only as the DB-name -> header-label map on a per-save table (whose own
   physical column order IS the wanted order, because it is created in Fixture
   Core order and the saved grid is a SELECT *), and as a preferred-order hint on
   the shared table, which has no meaningful column order.
   ------------------------------------------------------------------------- */
const SAVED_SUMMARY_COLS = [
  ['PLAN_DT', 'Plan Date', 12], ['ST_CD', 'Store', 10], ['ST_NM', 'Store Name', 22],
  ['ST_OP_DATE', 'Opening Date', 14], ['FL', 'Floor', 8], ['STAT', 'Stat', 8],
  ['STATE', 'State', 14], ['SEG', 'SEG', 8], ['MODEL_STATUS', 'Model Status', 13],
  ['DIV', 'DIV', 10], ['REV_DIV', 'REV DIV', 10], ['SUB_DIV', 'Sub Div', 12],
  ['REV_SUB_DIV', 'REV SUB-DIV', 12], ['MAJ_CAT', 'Category', 24], ['SSN', 'Season', 10],
  ['LYSP_SALE_V', 'SP Sale V', 14], ['LYSP_SALE_Q', 'SP Sale Q', 14],
  ['LYSP_STK_Q', 'SP Stk Q (avg)', 14], ['LYSP_STK_V', 'SP Stk V (avg)', 14],
  ['LYSP_GM_V', 'SP GM V (avg)', 14], ['INSTALLED_FIX', 'Installed Fix', 14],
  ['FL_AREA', 'FL Area', 12], ['ST_AREA', 'ST Area', 12], ['ST_TTL_FIX', 'ST TTL Fix', 12],
  ['APF', 'APF', 10], ['MIN_FIX', 'Min Fix', 10], ['MAX_FIX', 'Max Fix', 10],
  ['NAT_MODEL_VAL', 'INPUT NAT MODEL', 15],
  ['REV_MIN_FIX_1', 'REV MIN-FIX 1', 13], ['REV_MAX_FIX_1', 'REV MAX-FIX 1', 13],
  ['REV_MIN_FIX_2', 'REV MIN-FIX 2', 13], ['REV_MAX_FIX_2', 'REV MAX-FIX 2', 13],
  // The two derived model columns are stored under a key that differs from their
  // header, and the two are CROSSED. Not a typo — verified against the original.
  ['NAT NEW MODEL', 'NAT MODEL', 12], ['NAT MODEL', 'FINAL NAT MODEL', 15],
  ['DIM_KEY', 'Model Key', 18], ['FINAL_FIX_ROFF', 'Floor Fix', 11],
  ['ACP', 'ACP', 10], ['ASP', 'ASP', 10], ['DENSITY_7FT', 'Density 7ft', 12],
  ['ACC_DENSITY', 'ACC Density', 12], ['MAJ_CAT_ST', 'MAJ CAT ST', 12],
  ['FINAL_FLR', 'Final Floor', 12], ['NON_GM_ST', 'Non GM Store', 12],
  ['NON_GM_ST_CAT', 'Non GM ST Cat', 16], ['MO_ST_ONLY', 'MO ST Only', 12],
  ['MO_ST_CAT_LIST', 'MO ST Cat List', 18], ['DIMAPUR_MODEL_ST', 'Dimapur Model ST', 16],
  ['HIGH_ROI_CAT', 'High ROI Cat', 16], ['BOOK_FOLD_CAT', 'Book Fold Cat', 16],
  ['STORE_DIV_MODEL', 'ST-FLR FIX', 15],
  ['STORE_MIN_MAX_MODEL', 'NAT MODEL INT FIX-1', 18],
  ['STORE_FINAL_ROFF_MODEL', 'ST-NAT MODEL', 16],
  ['STORE_FLOOR_BALANCE', 'ST FLR BLNC', 14],
];

/* ── GET /space-plan-saved-export ───────────────────────────────────────────
   type: full (default) | preset   format: xlsx (banded, exceljs) | csv
   exceljs, not the `xlsx` package: it can MERGE the band cells, which is what
   makes the saved-plan file match the Fixture Core download and the planners' V2
   workbook. WorkbookWriter streams straight into the response, so a 150k-row save
   is never assembled in memory — which means every header and all validation must
   be done BEFORE the first byte is written.
   ------------------------------------------------------------------------- */
router.get('/space-plan-saved-export', requirePermission('aks_sp_saved:view'),
  asyncHandler((req, res) => writeSavedExport(req.query, res)));

/* ── POST /space-plan-saved-export-ticket ────────────────────────────────────
   WHY A TICKET. A saved plan is a ~200-275 MB file that takes up to ~1.5 min to
   build the first time. Fetched with axios and saved from a blob, the save
   happens long after the click, so Chrome treats it as an AUTOMATIC download — it
   allows one per tab, then holds the rest behind a "download multiple files"
   prompt that is easy to miss (measured 2026-09-30: the file was built and sent,
   and Chrome's download history had no entry at all). A real link download
   started inside the click keeps the user gesture, but a navigation cannot carry
   the Authorization header. So, as for the NAT Model and Article exports, an
   authenticated call mints a two-minute ticket that CARRIES THE EXPORT PARAMETERS
   (the download URL is only ?ticket=, so nothing in it can be edited), and
   spacePlanSavedExportFile.js — mounted before this router's requireAuth —
   serves the file for it. */
const SAVED_EXPORT_TICKET_TTL_SEC = 120;
const SAVED_EXPORT_TICKET_TYP     = 'aks-sp-saved-dl';
const SAVED_EXPORT_PARAMS = ['plan_dt', 'save_id', 'format', 'seg', 'div', 'sub_div', 'maj_cat',
                             'st_cd', 'preset', 'open_all', 'filename'];

router.post('/space-plan-saved-export-ticket', requirePermission('aks_sp_saved:view'), asyncHandler(async (req, res) => {
  const src = { ...(req.query || {}), ...(req.body || {}) };
  const q = {};
  for (const k of SAVED_EXPORT_PARAMS) if (src[k] != null && src[k] !== '') q[k] = String(src[k]);
  if (!q.plan_dt && !q.save_id) return res.status(400).json({ error: 'plan_dt or save_id required' });
  const user = (req.user && req.user.username) || null;
  // A caller retrying a download it could not see start passes its job id back, so the
  // page keeps ONE progress record instead of starting a second.
  const reuse = req.body && req.body.job_id && savedExportProgress.get(String(req.body.job_id));
  const jid = reuse && reuse.u === user ? reuse.jid : newSavedExportJob(user);
  const ticket = require('jsonwebtoken').sign(
    { typ: SAVED_EXPORT_TICKET_TYP, q, u: user, jid },
    process.env.JWT_SECRET, { expiresIn: SAVED_EXPORT_TICKET_TTL_SEC });
  res.json({ ticket, job_id: jid, expiresInSeconds: SAVED_EXPORT_TICKET_TTL_SEC });
}));

/* GET /space-plan-saved-export-progress/:jid — the job record, for its own user only. */
router.get('/space-plan-saved-export-progress/:jid', requirePermission('aks_sp_saved:view'), (req, res) => {
  const p = savedExportProgress.get(String(req.params.jid));
  const user = (req.user && req.user.username) || null;
  if (!p || p.u !== user) return res.status(404).json({ error: 'No such export job.' });
  res.json({
    job_id: p.jid, state: p.state, error: p.error,
    rows: p.stat ? p.stat.rows : null, totalRows: p.totalRows,
    bytes: p.bytes, totalBytes: p.totalBytes,
    ageSec: Math.round((Date.now() - p.created) / 1000),
    idleSec: p.lastDataAt ? Math.round((Date.now() - p.lastDataAt) / 1000) : null,
  });
});

function verifySavedExportTicket(ticket) {
  const t = require('jsonwebtoken').verify(String(ticket || ''), process.env.JWT_SECRET);
  if (t.typ !== SAVED_EXPORT_TICKET_TYP || !t.q) throw new Error('wrong ticket type');
  return t;
}

// A caller-supplied download name reaches Content-Disposition, so only a plain name is accepted.
const SAVED_EXPORT_NAME_RE = /^[A-Za-z0-9 ._()-]{1,150}$/;

/** The saved-plan file for one request's parameters. `early`: send the file headers at
 *  once so the browser shows the download while the file is still being built (the
 *  ticketed link download); a failure after that point can only cut the download short,
 *  which is why the fetch path does not use it and still gets JSON errors. */
async function writeSavedExport(query, res, { early = false, progress = null } = {}) {
  const { plan_dt, save_id, format = 'xlsb', seg, div, sub_div, maj_cat, st_cd } = query;
  const req = { query };
  // `progress` is the job record the page polls (see savedExportProgress). Reaching this
  // line at all is the signal the page cares about most: the BROWSER asked for the file.
  const stage = (state, extra = {}) => { if (progress) Object.assign(progress, { state, at: Date.now() }, extra); };
  stage('started');
  if (!plan_dt && !save_id) return res.status(400).json({ error: 'plan_dt or save_id required' });
  const isCsv = String(format).toLowerCase() === 'csv';

  const ctx = await resultContext(save_id, plan_dt);
  const where = [`1=1${ctx.session}`];
  const binds = { ...ctx.sessionBinds };
  for (const [v, col] of [[seg, 'SEG'], [div, 'DIV'], [sub_div, 'SUB_DIV'], [maj_cat, 'MAJ_CAT'], [st_cd, 'ST_CD']]) {
    const id = ctx.idx.q(col);
    if (!v || !id) continue;
    where.push(`${id} = @e_${col.toLowerCase()}`);
    binds[`e_${col.toLowerCase()}`] = v;
  }

  const preset = SAVED_PRESETS[String(req.query.preset || '').trim().toLowerCase()];
  // A preset export is the FILE version of the on-screen preset view, so it must
  // carry the SAME opening-date cut-off — otherwise the download holds stores the
  // view deliberately hid. Only for presets: the full export keeps returning every
  // saved row, unchanged.
  let presetOpenBy = null;
  if (preset && String(req.query.open_all || '') !== '1') {
    const w = await presetPlanWindow(save_id, plan_dt);
    presetOpenBy = w.openBy;
    const opDate = ctx.idx.q('ST_OP_DATE');
    if (presetOpenBy && opDate) {
      where.push(`${opDate} <= TO_DATE(@openBy)`);
      binds.openBy = presetOpenBy;
    }
  }
  const whereSql = `WHERE ${where.join(' AND ')}`;

  // REV DIV / REV SUB-DIV are STORED columns on a per-save table; on the shared
  // table they are derived here with the same rule the Fixture Core run applies
  // (ml-engine attach_derived_columns): APP keeps DIV x SUB_DIV; GM collapses to
  // one 'GM' bucket, except DIV='LS' which stays its own division at both levels.
  const segId = ctx.idx.q('SEG'), divId = ctx.idx.q('DIV'), subId = ctx.idx.q('SUB_DIV');
  const revDivSql = (!ctx.perSave && segId && divId && subId) ? `,
    CASE WHEN UPPER(TRIM(NVL(${segId},''))) <> 'GM' THEN ${divId}
         WHEN UPPER(TRIM(NVL(${divId},''))) = 'LS'  THEN ${divId}
         ELSE ${segId} END AS REV_DIV,
    CASE WHEN UPPER(TRIM(NVL(${segId},''))) <> 'GM' THEN ${subId}
         WHEN UPPER(TRIM(NVL(${divId},''))) = 'LS'  THEN ${divId}
         ELSE ${segId} END AS REV_SUB_DIV` : '';

  const order = resultOrder(ctx.idx);
  const selectSql =
    `SELECT *${revDivSql} FROM ${ctx.table} ${whereSql} ${order ? `ORDER BY ${order}` : ''}`;
  // The rows are STREAMED below, not loaded, so the column list comes from the table
  // itself: SELECT * returns exactly these, in ORDINAL_POSITION order, plus the two
  // derived REV columns on the shared table.
  const allKeys = [...ctx.idx.available, ...(revDivSql ? ['REV_DIV', 'REV_SUB_DIV'] : [])];
  const keyIndex = new Map(allKeys.map(k => [k.toUpperCase(), k]));
  const realOf = n => keyIndex.get(String(n).toUpperCase()) || null;

  // The group bands this save was written with (the engine stores them on
  // SP_SAVE_LOG at save time). Present -> the file gets the banded two-row header
  // AND only the columns the layout names, in its order; absent -> plain header.
  let savedLayout = ctx.liveMonth ? ctx.liveLayout : null;
  if (ctx.perSave && save_id && !ctx.liveMonth) {
    try {
      const raw = await sf.scalar(`SELECT LAYOUT_JSON FROM ${T.SAVE_LOG} WHERE ID = @id`,
        { id: toInt(save_id, 0) });
      if (raw) savedLayout = jparse(raw, null);
    } catch (_) { savedLayout = null; }
  }
  // Only keep bands whose columns actually exist on this table, so a
  // layout/table mismatch degrades to fewer columns instead of blank ones.
  let bands = (savedLayout || [])
    .map(b => ({ band: b.band, cols: (b.cols || []).map(realOf).filter(Boolean) }))
    .filter(b => b.cols.length);
  // No first-reference copies after FINAL DENSITY (user, 12-Nov-2026): each reference only in its REF band.

  const headerMap = new Map(SAVED_SUMMARY_COLS.map(([k, h]) => [k.toUpperCase(), h]));
  const preferred = (ctx.perSave || bands.length)
    ? []
    : SAVED_SUMMARY_COLS.map(([k]) => realOf(k)).filter(Boolean);
  let keys = bands.length
    ? bands.flatMap(b => b.cols)
    : [...preferred, ...allKeys.filter(k => !preferred.includes(k))];
  let headers = keys.map(k => headerMap.get(k.toUpperCase()) || k);
  let colDefs = keys.map(k => ({ key: k, width: 16 }));
  let filename = `SpacePlan_${String(plan_dt || '').replace(/[^0-9A-Za-z]/g, '_')}.${isCsv ? 'csv' : 'xlsx'}`;

  if (preset) {
    const idCols = SAVED_PRESET_ID.map(c => ({ ...c, key: pickAlt(ctx.idx, c.alts) || realOf(c.alts[0]) }))
      .filter(c => c.key && keyIndex.has(String(c.key).toUpperCase()));
    const mKey = pickAlt(ctx.idx, preset.alts) || realOf(preset.alts[0]);
    if (!mKey) {
      return res.status(422).json({
        error: `This saved plan has no "${preset.header}" column, so that export cannot be built. `
             + 'Re-run and save the plan to include it.',
        table: ctx.bare,
      });
    }
    bands = [
      { band: SAVED_PRESET_BAND.A, cols: idCols.filter(c => c.band === 'A').map(c => c.key) },
      { band: SAVED_PRESET_BAND.B, cols: idCols.filter(c => c.band === 'B').map(c => c.key) },
      { band: preset.header,       cols: [mKey] },
    ].filter(b => b.cols.length);
    keys    = bands.flatMap(b => b.cols);
    headers = [...idCols.map(c => c.header), preset.header];
    colDefs = keys.map((k, i) => ({ key: k, width: i === keys.length - 1 ? 20 : 16 }));
    const stamp = String(save_id || plan_dt || '').replace(/[^0-9A-Za-z]/g, '_');
    filename = `SpacePlan_${preset.file}_${stamp}.${isCsv ? 'csv' : 'xlsx'}`;
  }

  // BOOLEAN columns come back as JS booleans; emit them as 1/0 so the file matches
  // the Fixture Core grid and the saved-plan grid instead of writing TRUE/FALSE.
  // Opening Date reads dd-mon-yyyy (02-feb-2026), matching the grid; other date
  // columns keep the sortable ISO form. Both from LOCAL components.
  const MON3_LC = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const dmy = v => {
    if (v instanceof Date) return `${String(v.getDate()).padStart(2, '0')}-${MON3_LC[v.getMonth()]}-${v.getFullYear()}`;
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v ?? ''));
    return m ? `${m[3]}-${MON3_LC[+m[2] - 1]}-${m[1]}` : (v ?? null);
  };
  const DMY_COLS = new Set(['ST_OP_DATE']);
  const fmtCell = (v, k) => (DMY_COLS.has(String(k).toUpperCase()) && v != null) ? dmy(v)
                          : (v instanceof Date) ? ymdLocal(v)
                          : (typeof v === 'boolean' ? (v ? 1 : 0) : (v ?? null));
  const toCells = r => keys.map(k => fmtCell(r[k], k));
  const bandCells = bands.flatMap(b => b.cols.map((_c, i) => (i === 0 ? b.band : null)));

  /* WHY THIS IS BUILT TO A FILE, AND CACHED. The export used to SELECT the whole
     plan into memory (~240k rows x ~166 cols ≈ 3 GB of JS objects, measured on save
     103100), copy it once more, and write it through ExcelJS — ~7 min, and often an
     out-of-memory death before the file finished. It now streams the rows straight
     into utils/fastXlsxWriter (flat memory, ~10x less CPU than ExcelJS) and keeps
     the result: a per-save table is written once by its save and never updated, so
     the file is a pure function of the table, its LAST_ALTERED and this request.
     The second click — by anyone — is served from disk. */
  const fmt = isCsv ? 'csv' : 'xlsx';
  let cachePath = null;
  if (ctx.perSave) {
    try {
      const db = String(sf.SCHEMA.GOLD).split('.')[0];
      const altered = await sf.scalar(
        `SELECT TO_VARCHAR(LAST_ALTERED) AS LA FROM ${db}.INFORMATION_SCHEMA.TABLES
         WHERE TABLE_SCHEMA = 'AKS_GOLD' AND TABLE_NAME = @t`, { t: ctx.bare });
      if (altered) {
        const key = require('crypto').createHash('sha1').update(JSON.stringify([
          ctx.bare, ctx.liveMonth || '', String(altered), fmt, seg, div, sub_div, maj_cat, st_cd,
          req.query.preset || '', req.query.open_all || '', presetOpenBy, SAVED_EXPORT_VERSION,
        ])).digest('hex');
        cachePath = path.join(SAVED_EXPORT_DIR, `${key}.${fmt}`);
      }
    } catch (_) { cachePath = null; }   // no key -> build uncached, never guess one
  }

  // The page names the file (FixtureCore_OCT-26_2026-10-01.xlsx); on a link download
  // only the server's Content-Disposition can, so a checked caller name wins.
  const wanted = String(query.filename || '');
  if (SAVED_EXPORT_NAME_RE.test(wanted) && wanted.toLowerCase().endsWith(`.${fmt}`)) filename = wanted;

  const setFileHeaders = () => {
    if (res.headersSent) return;
    res.setHeader('Content-Type', isCsv ? 'text/csv; charset=utf-8'
      : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  };
  // Piped rather than res.sendFile, because on the early path the headers are already out.
  const sendFile = (p, temp) => new Promise((resolve, reject) => {
    let size = null;
    try { size = fs.statSync(p).size; } catch (_) { /* chunked */ }
    if (!res.headersSent) {
      setFileHeaders();
      if (size != null) res.setHeader('Content-Length', size);
    }
    stage('sending', { bytes: 0, totalBytes: size });
    const cleanup = () => { if (temp) fs.promises.unlink(p).catch(() => {}); };
    const rs = fs.createReadStream(p);
    // lastDataAt: when the browser last took bytes. The read stream only pulls more while
    // the socket drains, so a gap here means the BROWSER stopped reading (a Save-As dialog
    // left open, a paused download) — the page shows that instead of "Downloading…".
    if (progress) rs.on('data', (c) => { progress.bytes += c.length; progress.lastDataAt = Date.now(); });
    rs.on('error', (e) => {
      cleanup();
      stage('error', { error: e.message });
      if (!res.headersSent) return reject(e);
      res.destroy(e); return resolve();
    });
    // 'finish' = every byte handed to the connection; a 'close' without it = the
    // browser dropped the download (cancelled, tab closed, network).
    res.on('finish', () => stage('done'));
    res.on('close', () => {
      if (progress && progress.state === 'sending') stage('aborted');
      rs.destroy(); cleanup(); resolve();
    });
    rs.pipe(res);
  });

  if (cachePath && fs.existsSync(cachePath)) {
    console.log(`[aks-sp/saved-export] cache hit ${ctx.bare} ${fmt} -> ${cachePath}`);
    return sendFile(cachePath, false);
  }

  // Link download: show it in the browser's download bar now, not after the build.
  if (early) { setFileHeaders(); res.flushHeaders(); }

  // Rows to write, for the page's progress bar only — never for the file itself, so a
  // failed count costs the percentage, not the export.
  let totalRows = null;
  if (progress) {
    try {
      totalRows = Number(await sf.scalar(`SELECT COUNT(*) AS N FROM ${ctx.table} ${whereSql}`, binds)) || null;
    } catch (_) { totalRows = null; }
  }

  // Two clicks on the same plan while it builds share ONE build. `stat` is that build's
  // live row count, shared with every page polling a job that joined it.
  const build = async (dest, stat = { rows: 0 }) => {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const tmp = `${dest}.${process.pid}.${Date.now()}.tmp`;
    const t0 = Date.now();
    const out = fs.createWriteStream(tmp);
    let n = 0;
    try {
      if (isCsv) {
        // Row 1 repeats each band label across its span (CSV cannot merge cells),
        // row 2 the headers. UTF-8 BOM so Excel reads accents correctly.
        const csvEsc = v => {
          if (v == null) return '';
          const s = String(v);
          return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
        };
        const done = new Promise((resolve, reject) => { out.on('finish', resolve); out.on('error', reject); });
        let chunk = '﻿';
        if (bands.length) chunk += bandCells.map(v => csvEsc(v ?? '')).join(',') + '\r\n';
        chunk += headers.map(csvEsc).join(',');
        n = await sf.stream(selectSql, binds, (r) => {
          stat.rows++;
          chunk += '\r\n' + toCells(r).map(csvEsc).join(',');
          if (chunk.length < 262144) return undefined;
          const ok = out.write(chunk); chunk = '';
          return ok ? undefined : new Promise(res2 => out.once('drain', res2));
        });
        out.end(chunk);
        await done;
      } else {
        const w = createXlsxWriter(out, {
          sheetName: 'Space Plan',
          colWidths: colDefs.map(c => c.width || 16),
          freezeRows: bands.length ? 2 : 1,
          headerFills: ['FFDDEBF7', 'FFF2F2F2'],
          // Merge each band across the band row, 1-based.
          merges: (() => {
            const m = []; let at = 1;
            for (const b of bands) { if (b.cols.length > 1) m.push([1, at, 1, at + b.cols.length - 1]); at += b.cols.length; }
            return m;
          })(),
        });
        if (bands.length) await w.headerRow(bandCells, { height: 26, fill: 0 });
        await w.headerRow(headers, { height: 34, fill: 1 });
        n = await sf.stream(selectSql, binds, (r) => { stat.rows++; return w.row(toCells(r)); });
        await w.finish();
      }
      fs.renameSync(tmp, dest);
      console.log(`[aks-sp/saved-export] built ${ctx.bare} ${fmt}: ${n} rows x ${keys.length} cols `
        + `in ${((Date.now() - t0) / 1000).toFixed(1)}s -> ${dest}`);
      return dest;
    } catch (e) {
      out.destroy();
      fs.promises.unlink(tmp).catch(() => {});
      throw e;
    }
  };

  const building = (stat) => stage('building', { stat, totalRows });
  try {
    if (cachePath) {
      let job = savedExportInflight.get(cachePath);
      if (!job) {
        const stat = { rows: 0 };
        job = { stat, p: build(cachePath, stat).finally(() => savedExportInflight.delete(cachePath)) };
        savedExportInflight.set(cachePath, job);
        pruneSavedExportCache();
      }
      building(job.stat);
      return await sendFile(await job.p, false);
    }
    const stat = { rows: 0 };
    building(stat);
    const tmpDest = path.join(os.tmpdir(), `aks_sp_saved_export_${process.pid}_${Date.now()}.${fmt}`);
    return await sendFile(await build(tmpDest, stat), true);
  } catch (e) {
    stage('error', { error: e.message });
    throw e;
  }
}

/* ── Export job progress — what the page polls while a link download runs ────
   A link download happens entirely in the browser, so the page cannot see it. The
   server can: it knows whether the browser ever asked for the file, how far the build
   is, and how many bytes went out. One record per ticket, in memory (this service is
   one process), dropped after 30 minutes.
     waiting  ticket minted, the browser has NOT requested the file yet
     started  the browser requested it            building  rows being written
     sending  bytes going to the browser          done      every byte sent
     aborted  the browser dropped the download    error     the build failed */
const savedExportProgress = new Map();   // jid -> record
const SAVED_EXPORT_PROGRESS_TTL_MS = 30 * 60 * 1000;

function newSavedExportJob(user) {
  const now = Date.now();
  for (const [k, v] of savedExportProgress) if (now - v.created > SAVED_EXPORT_PROGRESS_TTL_MS) savedExportProgress.delete(k);
  const jid = require('crypto').randomUUID();
  savedExportProgress.set(jid, { jid, u: user || null, state: 'waiting', created: now, at: now,
    stat: null, totalRows: null, bytes: 0, totalBytes: null, error: null });
  return jid;
}

// Bump when the file's CONTENT or layout changes, so cached files from the old
// writer are never served for the new one.
const SAVED_EXPORT_VERSION = 2;   // 2: REF-1 KPIs repeated after FINAL DENSITY
const SAVED_EXPORT_DIR = path.join(os.tmpdir(), 'aks_sp_saved_export');
const SAVED_EXPORT_KEEP = 20;                 // newest files kept on disk
const savedExportInflight = new Map();         // cachePath -> Promise<path>

function pruneSavedExportCache() {
  fs.promises.readdir(SAVED_EXPORT_DIR).then(async (names) => {
    const files = [];
    for (const n of names) {
      if (!/\.(xlsx|csv)$/.test(n)) continue;
      const p = path.join(SAVED_EXPORT_DIR, n);
      try { files.push({ p, t: (await fs.promises.stat(p)).mtimeMs }); } catch (_) { /* gone */ }
    }
    files.sort((a, b) => b.t - a.t);
    for (const f of files.slice(SAVED_EXPORT_KEEP)) fs.promises.unlink(f.p).catch(() => {});
  }).catch(() => { /* no dir yet */ });
}

function styleHeaderRow(row, argb) {
  row.eachCell({ includeEmpty: true }, cell => {
    cell.font = { bold: true };
    cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb } };
    cell.border = { top: { style: 'thin' }, left: { style: 'thin' },
                    bottom: { style: 'thin' }, right: { style: 'thin' } };
  });
}

/* ════════════════════════════════════════════════════════════════════════════
   9. GAP REPORT — the GAPs block from FixtureCore_2026-07-30_AUG-26_V2.xlsb
   ----------------------------------------------------------------------------
   Read from a SAVED session's own per-save table, never recomputed, so a gap
   report always reconciles with the plan that was signed off.

   The arithmetic is carried over verbatim, including both guards, because both
   were established against the workbook rather than reasoned about:
       "BGT"  = FINAL FIX WITH INC (PUR)
       GAP    = BGT - benchmark,  but 0 when BGT itself is 0
       GAP %  = GAP / benchmark,  but 0 when the benchmark is 0
   The BGT=0 guard rests on a single discriminating row (HA10/1/LU/L_D_JKT: BGT 0
   against a STR CAP of 0.3627, reported as 0 and not -0.3627). One row is thin
   evidence, which is exactly why it must not be quietly "improved" here.
   ------------------------------------------------------------------------- */
const GAP_BASE = 'FINAL FIX WITH INC (PUR)';

const GAP_SPECS = [
  { label: 'MODEL FIX',      bench: 'MIN ST-FITMENT MODEL FIX', gap: 'BGT VS MODEL FIX',     pct: 'BGT VS MODEL FIX %' },
  { label: 'AUTO FIX',       bench: '@AUTOFIX_BGT',             gap: 'BGT VS AUTO FIX',      pct: 'BGT VS AUTO FIX %' },
  { label: 'LYSP AUTO FIX',  bench: '@AUTOFIX_LYSP',            gap: 'BGT VS LYSP AUTO FIX', pct: 'BGT VS LYSP AUTO FIX%' },
  { label: 'STR CAP',        bench: 'STR FIX NEXT 4MNTH',       gap: 'BGT FIX VS STR CAP',   pct: null },
  { label: 'MIN FIX',        bench: 'MIN_FIX',                  gap: 'BGT VS MIN FIX',       pct: null },
  { label: 'MAX FIX',        bench: 'MAX_FIX',                  gap: 'BGT VS MAX FIX',       pct: null },
];

const GAP_ID_COLS = [
  { key: 'ST_CD', header: 'Store' }, { key: 'ST_NM', header: 'Store Name' },
  { key: 'FL', header: 'Floor' },    { key: 'SEG', header: 'SEG' },
  { key: 'DIV', header: 'DIV' },     { key: 'SUB_DIV', header: 'Sub Div' },
  { key: 'MAJ_CAT', header: 'MAJ CAT' }, { key: 'SSN', header: 'Season' },
];

const num = v => {
  if (v === null || v === undefined || v === '') return 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
// The workbook reports 0 — not blank — when a benchmark is 0, so a reader cannot
// mistake "no benchmark" for a real percentage.
const gapPct = (gap, compare) => (num(compare) === 0 ? 0 : gap / num(compare));
const gapVal = (base, compare) => (num(base) === 0 ? 0 : num(base) - num(compare));

/** Resolve the reference AutoFix column for a source (LYSP / ACT / BGT).
 *  Reference columns are stored under their DISPLAY header, which embeds the
 *  user's reference name (e.g. "JUL-TO-SEP(2025)LYSP Initial Algo (AutoFix)"), so
 *  the name is only knowable at run time — hence this lookup rather than a
 *  constant. A name can contain more than one source token ("JUL-SEP-BGT vs
 *  LYSP"), so prefer a column mentioning ONLY the source asked for. */
function findRefAutoFix(columns, source) {
  const suffix = 'Initial Algo (AutoFix)';
  const hits = columns.filter(c => c.endsWith(suffix));
  const src = String(source || '').toUpperCase();
  const others = ['LYSP', 'ACT', 'BGT', '3M', '4M', 'MC'].filter(s => s !== src);
  const has = (c, s) => c.toUpperCase().includes(s);
  return hits.find(c => has(c, src) && !others.some(o => has(c, o)))
      || hits.find(c => has(c, src))
      || null;
}

const gapBenchFor = (spec, refs) =>
  spec.bench === '@AUTOFIX_BGT'  ? (refs.bgtCol  || null) :
  spec.bench === '@AUTOFIX_LYSP' ? (refs.lyspCol || null) : spec.bench;

/** The value columns the gap needs from the saved table, plus identity. */
function gapSelectList(idx, refs) {
  const need = [...GAP_ID_COLS.map(c => c.key), GAP_BASE];
  for (const s of GAP_SPECS) { const c = gapBenchFor(s, refs); if (c) need.push(c); }
  const seen = new Set();
  const uniq = need.filter(c => (seen.has(c.toUpperCase()) ? false : seen.add(c.toUpperCase())));
  const kept = [], missing = [];
  for (const c of uniq) {
    const real = idx.real.get(c.toUpperCase());
    if (real) kept.push(real); else missing.push(c);
  }
  return { kept, missing };
}

async function gapContext(saveId) {
  const ctx = await resultContext(saveId, null);
  const refs = {
    lyspCol: findRefAutoFix(ctx.idx.available, 'LYSP'),
    bgtCol:  findRefAutoFix(ctx.idx.available, 'BGT'),
  };
  const { kept, missing } = gapSelectList(ctx.idx, refs);
  return { ...ctx, refs, kept, missing };
}

/** Build the gap rows + the band definition for the two-row header. */
function buildGapRows(rows, ctx) {
  const specs = GAP_SPECS.map(s => {
    const want = gapBenchFor(s, ctx.refs);
    return { ...s, col: want ? (ctx.idx.real.get(want.toUpperCase()) || null) : null };
  });
  const baseCol = ctx.idx.real.get(GAP_BASE.toUpperCase());

  // Identity, then the values being compared, then the GAPs block exactly as the
  // workbook has it. The benchmark values are shown because this is a standalone
  // report — without them a reader cannot see WHAT produced a gap.
  const bands = [
    { band: 'IDENTITY',        cols: GAP_ID_COLS.map(c => c.header) },
    { band: 'COMPARED VALUES', cols: ['BGT FIX', ...specs.map(s => s.label)] },
    { band: 'GAPs',            cols: specs.flatMap(s => (s.pct ? [s.gap, s.pct] : [s.gap])) },
  ];

  const out = rows.map(r => {
    const bgt = num(r[baseCol]);
    const o = {};
    for (const c of GAP_ID_COLS) {
      const real = ctx.idx.real.get(c.key);
      o[c.header] = (real ? r[real] : undefined) ?? '';
    }
    o['COMPARED VALUES|BGT FIX'] = bgt;
    for (const s of specs) {
      // A benchmark whose column is absent from this session stays NULL so it
      // reads as "not available" instead of a 0 that looks like a real,
      // fully-consumed benchmark.
      const has = !!s.col && r[s.col] !== undefined;
      const b = has ? num(r[s.col]) : null;
      o[`COMPARED VALUES|${s.label}`] = b;
      const g = has ? gapVal(bgt, b) : null;
      o[`GAPs|${s.gap}`] = g;
      if (s.pct) o[`GAPs|${s.pct}`] = has ? gapPct(g, b) : null;
    }
    return o;
  });

  const columns = [];
  for (const b of bands) {
    for (const c of b.cols) {
      const isId  = b.band === 'IDENTITY';
      const isPct = specs.some(s => s.pct === c);
      columns.push({ band: b.band, header: c, key: isId ? c : `${b.band}|${c}`,
                     kind: isId ? 'id' : (isPct ? 'pct' : 'num') });
    }
  }
  return { columns, rows: out };
}

/** Shared filter builder for both gap endpoints. */
function gapWhere(ctx, query) {
  const where = [`1=1${ctx.session}`];
  const binds = { ...ctx.sessionBinds };
  const add = (v, col, op) => {
    const id = ctx.idx.q(col);
    if (!v || !id) return;
    where.push(`${id} ${op} @g_${col.toLowerCase()}`);
    binds[`g_${col.toLowerCase()}`] = op === 'ILIKE' ? `%${v}%` : v;
  };
  add(query.st_cd, 'ST_CD', 'ILIKE');
  add(query.div,   'DIV',   '=');
  add(query.state, 'STATE', '=');
  return { whereSql: `WHERE ${where.join(' AND ')}`, binds };
}

function gapPrecheck(ctx) {
  if (!ctx.perSave) {
    return { status: 422, body: {
      error: 'That session has no per-save table, so a gap report cannot be built from it. '
           + 'Re-run and save the plan to create one.' } };
  }
  if (!ctx.idx.have.has(GAP_BASE.toUpperCase())) {
    return { status: 422, body: {
      error: `This session predates the gap columns — it has no "${GAP_BASE}". `
           + 'Re-run and save the plan to include the top-up passes.' } };
  }
  return null;
}

/** GET /space-plan-gap */
router.get('/space-plan-gap', requirePermission('aks_sp_saved:view'), asyncHandler(async (req, res) => {
  const { save_id } = req.query;
  if (!save_id) return res.status(400).json({ error: 'save_id required' });

  const ctx = await gapContext(save_id);
  const bad = gapPrecheck(ctx);
  if (bad) return res.status(bad.status).json(bad.body);

  const { whereSql, binds } = gapWhere(ctx, req.query);
  const sel = ctx.kept.map(sf.q).join(', ');
  const lim = clampLimit(req.query.limit, 500, 5000);
  const offset = (Math.max(1, toInt(req.query.page, 1)) - 1) * lim;
  const order = resultOrder(ctx.idx);

  try {
    const [total, data] = await Promise.all([
      sf.scalar(`SELECT COUNT(*) FROM ${ctx.table} ${whereSql}`, binds),
      sf.query(`SELECT ${sel} FROM ${ctx.table} ${whereSql}
                ${order ? `ORDER BY ${order}` : ''} LIMIT ${lim} OFFSET ${offset}`, binds),
    ]);
    const built = buildGapRows(data, ctx);

    // Totals over the WHOLE filtered session, not just this page — a page total
    // would be misleading on a 100k-row save.
    const sumCols = [GAP_BASE, ...GAP_SPECS.map(s => gapBenchFor(s, ctx.refs))]
      .filter(Boolean)
      .map(c => ctx.idx.real.get(String(c).toUpperCase()))
      .filter(Boolean);
    const uniqSum = [...new Set(sumCols)];
    const t = uniqSum.length
      ? await sf.queryOne(
          `SELECT ${uniqSum.map((c, i) => `SUM(NVL(${sf.q(c)},0)) AS S${i}`).join(', ')}
           FROM ${ctx.table} ${whereSql}`, binds)
      : {};
    const sumOf = name => {
      const real = name ? ctx.idx.real.get(String(name).toUpperCase()) : null;
      const i = real ? uniqSum.indexOf(real) : -1;
      return i < 0 ? null : num(t[`S${i}`]);
    };

    res.json({
      ok: true,
      table: ctx.bare,
      lysp_column: ctx.refs.lyspCol,
      bgt_column: ctx.refs.bgtCol,
      missing_columns: ctx.missing,
      columns: built.columns,
      rows: built.rows,
      total: Number(total),
      page: Math.max(1, toInt(req.query.page, 1)),
      limit: lim,
      totals: {
        bgt_fix: sumOf(GAP_BASE),
        benchmarks: GAP_SPECS.map(s => ({
          label: s.label,
          column: gapBenchFor(s, ctx.refs),
          total: sumOf(gapBenchFor(s, ctx.refs)),
        })),
      },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}));

/** GET /space-plan-gap-export — banded .xlsx over the whole session. */
router.get('/space-plan-gap-export', requirePermission('aks_sp_saved:view'), asyncHandler(async (req, res) => {
  const { save_id } = req.query;
  if (!save_id) return res.status(400).json({ error: 'save_id required' });

  const ctx = await gapContext(save_id);
  if (!ctx.perSave || !ctx.idx.have.has(GAP_BASE.toUpperCase())) {
    return res.status(422).json({ error: 'This session cannot produce a gap report.' });
  }
  const { whereSql, binds } = gapWhere(ctx, req.query);
  const order = resultOrder(ctx.idx);
  const data = await sf.query(
    `SELECT ${ctx.kept.map(sf.q).join(', ')} FROM ${ctx.table} ${whereSql}
     ${order ? `ORDER BY ${order}` : ''}`, binds);
  const built = buildGapRows(data, ctx);

  const filename = `SpacePlanGap_${String(save_id).replace(/[^0-9A-Za-z]/g, '')}.xlsx`;
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  await streamBandedXlsx(res, {
    sheet: 'Gap', columns: built.columns, rows: built.rows, grandTotal: null, notes: [],
  });
}));

/* ════════════════════════════════════════════════════════════════════════════
   10. BANDED FILE WRITERS — shared by the gap and report exports
   ----------------------------------------------------------------------------
   Both exports are built from the SAME {columns, rows} the JSON routes return, so
   a file can never disagree with the grid it was taken from.
   ------------------------------------------------------------------------- */

/** Merge ranges for the band row: consecutive columns sharing a band label. */
const rptBands = columns => {
  const out = [];
  for (const c of columns) {
    const last = out[out.length - 1];
    if (last && last.band === (c.band || '')) last.n += 1;
    else out.push({ band: c.band || '', n: 1 });
  }
  return out;
};

/** Stream a banded .xlsx straight into the response. EVERY header and all
 *  validation must already be done: once the first byte is written the response is
 *  committed and a later throw can no longer become a JSON 500. */
function streamBandedXlsx(res, { sheet, columns, rows, grandTotal, notes }) {
  const ExcelJS = require('exceljs');
  const bands = rptBands(columns);
  const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: res, useStyles: true });
  const ws = wb.addWorksheet(sheet, { views: [{ state: 'frozen', ySplit: 2 }] });
  ws.columns = columns.map(c => ({ width: c.kind === 'id' ? 18 : 16 }));

  const bandRow = ws.addRow(bands.flatMap(b => Array.from({ length: b.n }, (_, i) => (i === 0 ? b.band : null))));
  bandRow.height = 26;
  styleHeaderRow(bandRow, 'FFDDEBF7');
  let at = 1;
  for (const b of bands) { if (b.n > 1) ws.mergeCells(1, at, 1, at + b.n - 1); at += b.n; }
  bandRow.commit();

  const headRow = ws.addRow(columns.map(c => c.header));
  headRow.height = 30;
  styleHeaderRow(headRow, 'FFF2F2F2');
  headRow.commit();

  // null stays null so a "not applicable at this level" cell reads blank in Excel
  // rather than 0.
  const cell = (r, c) => {
    const v = r[c.key];
    if (v === null || v === undefined) return null;
    return c.kind === 'id' ? String(v) : Number(v);
  };
  for (const r of rows) {
    const row = ws.addRow(columns.map(c => cell(r, c)));
    row.eachCell({ includeEmpty: false }, (x, i) => {
      const c = columns[i - 1];
      if (!c || c.kind === 'id') return;
      x.numFmt = c.kind === 'pct' ? '0.0%' : '#,##0.00';
    });
    row.commit();
  }
  if (grandTotal) {
    const tr = ws.addRow(columns.map((c, i) => (i === 0 ? 'TOTAL' : cell(grandTotal, c))));
    tr.eachCell({ includeEmpty: true }, (x, i) => {
      const c = columns[i - 1];
      x.font = { bold: true };
      x.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF2CC' } };
      if (c && c.kind && c.kind !== 'id') x.numFmt = c.kind === 'pct' ? '0.0%' : '#,##0.00';
    });
    tr.commit();
  }
  for (const n of (notes || [])) ws.addRow([n]).commit();
  ws.commit();
  return wb.commit();
}

/** CSV with the band row on top and a BOM, matching space-plan-saved-export. */
function sendReportCsv(res, { columns, rows, grandTotal, notes }) {
  const q = v => {
    if (v === null || v === undefined) return '';
    const s = String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [
    rptBands(columns).flatMap(b => Array.from({ length: b.n }, (_, i) => (i === 0 ? q(b.band) : ''))).join(','),
    columns.map(c => q(c.header)).join(','),
    ...rows.map(r => columns.map(c => q(r[c.key])).join(',')),
  ];
  if (grandTotal) lines.push(columns.map((c, i) => (i === 0 ? 'TOTAL' : q(grandTotal[c.key]))).join(','));
  for (const n of (notes || [])) lines.push(q(n));
  res.send('﻿' + lines.join('\r\n'));
}

/* ════════════════════════════════════════════════════════════════════════════
   11. SAVED MONTH CONFIGURATIONS
   ----------------------------------------------------------------------------
   One row per plan month in SLV_SP_MONTH_CONFIG: LYS months, National Model
   period, store scope, the reference ids ticked as comparisons and the STR CAP
   3M/4M selections. Reference IDs point into SLV_MONTH_PLAN_REF_PERIOD, which
   stays the single source of truth and is owned by Sale Plan (P2).

   THE VARIANT COLUMNS ARE THE WHOLE DIFFERENCE FROM THE ORIGINAL. Five columns
   are VARIANT here, not NVARCHAR(MAX):
     * on WRITE, the bind is wrapped in PARSE_JSON. Without it the array lands as
       a VARIANT STRING — every read still "works" (jparse of a string), and every
       FLATTEN over the store scope silently returns ONE row holding the whole
       JSON text. That is the failure mode worth naming, because it does not throw.
     * on READ, the driver returns a JS array/object, not a string, which is why
       jparse() accepts both.
   ------------------------------------------------------------------------- */
const mcMonth = m => String(m || '').trim().toUpperCase().slice(0, 30);

// A DATE from the driver is midnight; format from LOCAL parts so a +ve offset
// cannot report the previous day (2026-07-01 -> 2026-06-30T18:30Z).
const mcYmd = d => {
  if (d === null || d === undefined) return null;
  const x = d instanceof Date ? d : new Date(d);
  if (isNaN(x)) return typeof d === 'string' ? d.slice(0, 10) : null;
  return ymdLocal(x);
};

/** id -> {id,name,source} for every saved reference.
 *  Absence is tolerated exactly as the original tolerates a missing
 *  MONTH_PLAN_REF_PERIOD: configs still list, just without names. That matters
 *  operationally right now — the table is created by P2, and P3 must not fail
 *  because P2 has not been applied in a given environment. */
async function mcRefIndex() {
  const out = new Map();
  try {
    const rows = await sf.query(`SELECT ID, NAME, SOURCE FROM ${T.REF_PERIOD}`);
    for (const x of rows) out.set(Number(x.ID), { id: Number(x.ID), name: x.NAME, source: x.SOURCE || 'LYSP' });
  } catch (_) { /* reference table absent */ }
  return out;
}

/** Shape one DB row into the DTO the page consumes, resolving reference ids
 *  against the live reference list so the caller can render chips AND be told
 *  which ids no longer exist. */
function mcShape(row, refById) {
  const cmpIds = jparse(row.CMP_REF_IDS_JSON, []);
  const resolve = id => {
    const r = refById.get(Number(id));
    return r ? { id: r.id, name: r.name, source: r.source } : null;
  };
  const refs = cmpIds.map(resolve);
  const nOrNull = v => (v === null || v === undefined ? null : Number(v));
  return {
    plan_month: row.PLAN_MONTH,
    plan_dt: row.PLAN_DT ? mcYmd(row.PLAN_DT) : null,
    period: row.PERIOD || '',
    fy: row.FY || '',
    months: jparse(row.MONTHS_JSON, []),
    cmp_ref_ids: cmpIds,
    calc_ref_id: nOrNull(row.CALC_REF_ID),
    algo_fix_refs: jparse(row.ALGO_FIX_REFS_JSON, []),
    // [{ bgt_id, lysp_id }] — which LYSP reference each BGT reference takes its GM V
    // margin from. Empty (every row before db-script 418) = the first LYSP reference.
    bgt_margin_refs: jparse(row.BGT_MARGIN_REFS_JSON, []),
    strcap_3m_id: nOrNull(row.STRCAP_3M_ID),
    strcap_4m_id: nOrNull(row.STRCAP_4M_ID),
    // MIN CAP gate; NULL on a row written before the column existed = fall back to latest MC.
    strcap_mc_id: nOrNull(row.STRCAP_MC_ID),
    // Which table feeds NEXT-4 / the MIN CAP gate. NULL (every row written before
    // db-script 349) is reported as SALE_BGT rather than null, so the UI shows the
    // source a run will actually use instead of an empty dropdown that means "budget".
    bgt_source: String(row.BGT_SOURCE || 'SALE_BGT').toUpperCase(),
    // Which feed supplies LYSP, and over what window. NULL (every row written
    // before db-script 382) reports as MTH_REF / MONTHS for the same reason
    // BGT_SOURCE reports as SALE_BGT: the UI should show the source a run will
    // actually use, not an empty control that happens to mean the default.
    lysp_source: String(row.LYSP_SOURCE || 'MTH_REF').toUpperCase(),
    lys_mode: String(row.LYS_MODE || 'MONTHS').toUpperCase(),
    lys_start_dt: row.LYS_START_DT ? mcYmd(row.LYS_START_DT) : null,
    lys_end_dt: row.LYS_END_DT ? mcYmd(row.LYS_END_DT) : null,
    // Floor mode. NULL — every row written before db-script 404 — is WITH FLOOR,
    // which is what those configs ran as. Only an explicit FALSE means without floor.
    with_floor: !(row.WITH_FLOOR === false || row.WITH_FLOOR === 0 || String(row.WITH_FLOOR).toUpperCase() === 'FALSE'),
    st_cds: jparse(row.ST_CDS_JSON, []),
    states: jparse(row.STATES_JSON, []),
    divs: jparse(row.DIVS_JSON, []),
    updated_by: row.UPDATED_BY || null,
    updated_at: row.UPDATED_AT || null,
    // Resolved for display, plus the ids that could not be resolved — a reference
    // deleted after the config was saved. Reported rather than dropped silently.
    refs: refs.filter(Boolean),
    missing_ref_ids: cmpIds.filter(id => !refById.has(Number(id))),
    strcap_3m: (refById.get(Number(row.STRCAP_3M_ID)) || {}).name || null,
    strcap_4m: (refById.get(Number(row.STRCAP_4M_ID)) || {}).name || null,
    strcap_mc: (refById.get(Number(row.STRCAP_MC_ID)) || {}).name || null,
  };
}

/** GET /space-plan-month-config */
router.get('/space-plan-month-config', requirePermission('aks_sp_fixture:view'), asyncHandler(async (req, res) => {
  try {
    const [rows, refs] = await Promise.all([
      // ORDER BY PLAN_MONTH sorted the month NAME as text — APR-27, AUG-27, DEC-26,
      // FEB-27 … — so the list came back with no month next to the one it follows and
      // a 2026 month wedged between two 2027 ones. Ordered by the date the setup
      // resolves to instead. PLAN_MONTH stays as the tiebreak so a row written before
      // PLAN_DT existed still lands somewhere fixed rather than moving between reads.
      sf.query(`SELECT * FROM ${T.MONTH_CONFIG} ORDER BY PLAN_DT NULLS LAST, PLAN_MONTH`),
      mcRefIndex(),
    ]);
    res.json(rows.map(r => mcShape(r, refs)));
  } catch (err) {
    console.error(`[aks-sp/month-config] ${err.message}`);
    res.json([]);        // table not created yet -> "no configs", not a 500
  }
}));

/** GET /space-plan-month-config/:month */
router.get('/space-plan-month-config/:month', requirePermission('aks_sp_fixture:view'), asyncHandler(async (req, res) => {
  const month = mcMonth(req.params.month);
  if (!month) return res.status(400).json({ error: 'month required' });
  try {
    const [row, refs] = await Promise.all([
      sf.queryOne(`SELECT * FROM ${T.MONTH_CONFIG} WHERE PLAN_MONTH = @m`, { m: month }),
      mcRefIndex(),
    ]);
    if (!row) return res.status(404).json({ error: 'no configuration for that month' });
    res.json(mcShape(row, refs));
  } catch (e) { res.status(500).json({ error: e.message }); }
}));

/** POST /space-plan-month-config — upsert by month.
 *  Snowflake MERGE, same shape as the original's, with PARSE_JSON on the five
 *  VARIANT columns. `SELECT @m AS PLAN_MONTH` with no FROM is valid in Snowflake,
 *  so the USING clause carries over unchanged. */
router.post('/space-plan-month-config', requirePermission('aks_sp_fixture:view'), asyncHandler(async (req, res) => {
  const b = req.body || {};
  const month = mcMonth(b.plan_month);
  if (!month) return res.status(400).json({ error: 'plan_month required' });

  const arr = v => JSON.stringify(Array.isArray(v) ? v : []);
  const int = v => (v === null || v === undefined || v === '' ? null : (parseInt(v, 10) || null));
  const by  = (req.user && req.user.username) || 'system';

  try {
    // db-script 404's column, added here too so a save never fails on an environment
    // where the script has not been applied yet. Idempotent; a no-op once it exists.
    await sf.ensureColumns(sf.SCHEMA.SILVER, 'SLV_SP_MONTH_CONFIG', [
      { name: 'WITH_FLOOR', type: 'BOOLEAN' },
      { name: 'BGT_MARGIN_REFS_JSON', type: 'VARIANT' },     // db-script 418
    ]);
    await sf.query(`
      MERGE INTO ${T.MONTH_CONFIG} t
      USING (SELECT @m AS PLAN_MONTH) s ON t.PLAN_MONTH = s.PLAN_MONTH
      WHEN MATCHED THEN UPDATE SET
        t.PLAN_DT = TRY_TO_DATE(@dt), t.PERIOD = @per, t.FY = @fy,
        t.MONTHS_JSON = PARSE_JSON(@mon), t.CMP_REF_IDS_JSON = PARSE_JSON(@cmp),
        t.CALC_REF_ID = @calc, t.STRCAP_3M_ID = @s3, t.STRCAP_4M_ID = @s4,
        t.STRCAP_MC_ID = @smc, t.BGT_SOURCE = @bsrc,
        t.LYSP_SOURCE = @lsrc, t.LYS_MODE = @lmode,
        t.LYS_START_DT = TRY_TO_DATE(@lfrom), t.LYS_END_DT = TRY_TO_DATE(@lto),
        t.WITH_FLOOR = TO_BOOLEAN(@wfl),
        t.ALGO_FIX_REFS_JSON = PARSE_JSON(@afx),
        t.BGT_MARGIN_REFS_JSON = PARSE_JSON(@bmr),
        t.ST_CDS_JSON = PARSE_JSON(@st), t.STATES_JSON = PARSE_JSON(@sta),
        t.DIVS_JSON = PARSE_JSON(@dv),
        t.UPDATED_BY = @by, t.UPDATED_AT = CURRENT_TIMESTAMP()::TIMESTAMP_NTZ
      WHEN NOT MATCHED THEN INSERT
        (PLAN_MONTH, PLAN_DT, PERIOD, FY, MONTHS_JSON, CMP_REF_IDS_JSON, CALC_REF_ID,
         ALGO_FIX_REFS_JSON, BGT_MARGIN_REFS_JSON,
         STRCAP_3M_ID, STRCAP_4M_ID, STRCAP_MC_ID, BGT_SOURCE,
         LYSP_SOURCE, LYS_MODE, LYS_START_DT, LYS_END_DT, WITH_FLOOR,
         ST_CDS_JSON, STATES_JSON, DIVS_JSON, UPDATED_BY, UPDATED_AT)
        VALUES (@m, TRY_TO_DATE(@dt), @per, @fy, PARSE_JSON(@mon), PARSE_JSON(@cmp), @calc,
                PARSE_JSON(@afx), PARSE_JSON(@bmr),
                @s3, @s4, @smc, @bsrc,
                @lsrc, @lmode, TRY_TO_DATE(@lfrom), TRY_TO_DATE(@lto), TO_BOOLEAN(@wfl),
                PARSE_JSON(@st), PARSE_JSON(@sta), PARSE_JSON(@dv), @by,
                CURRENT_TIMESTAMP()::TIMESTAMP_NTZ)`,
      {
        m: month,
        dt: b.plan_dt ? String(b.plan_dt).slice(0, 10) : null,
        per: b.period ? String(b.period).slice(0, 30) : null,
        fy: b.fy ? String(b.fy).slice(0, 10) : null,
        mon: arr(b.months), cmp: arr(b.cmp_ref_ids),
        calc: int(b.calc_ref_id), s3: int(b.strcap_3m_id), s4: int(b.strcap_4m_id),
        smc: int(b.strcap_mc_id),
        // Which table feeds the BGT columns. WHITELISTED, not passed through: this value
        // reaches the engine and selects a physical table, so an unrecognised string is
        // stored as NULL (= SALE_BGT, the historical default) rather than being written
        // and later resolved to an empty budget — an empty bgt_q_map fails every MIN CAP
        // season and zeroes NEXT-4 across the estate, which looks like an answer.
        bsrc: ['SALE_BGT', 'MONTH_PLAN'].includes(String(b.bgt_source || '').toUpperCase())
          ? String(b.bgt_source).toUpperCase() : null,
        /* WHITELISTED FOR THE SAME REASON, and defaulted the same way. This value
           selects a physical table inside the engine, so an unrecognised string is
           stored as NULL — which means MTH_REF, the feed every saved config has
           always used — rather than being written and later resolved to nothing.
           A run with no LYSP at all would give every store the peer average and
           still produce a full sheet, which looks like an answer. */
        lsrc: ['MTH_REF', 'DAY18M'].includes(String(b.lysp_source || '').toUpperCase())
          ? String(b.lysp_source).toUpperCase() : null,
        /* DATES IS ONLY MEANINGFUL ON A DAY GRAIN. Stored as NULL against MTH_REF
           rather than rejected, so switching the source back and forth does not
           throw away a window the planner typed — the engine applies the same rule
           (_lys_mode) and the two cannot drift. */
        lmode: (String(b.lys_mode || '').toUpperCase() === 'DATES'
                && String(b.lysp_source || '').toUpperCase() === 'DAY18M') ? 'DATES'
             : (String(b.lys_mode || '').toUpperCase() === 'MONTHS' ? 'MONTHS' : null),
        lfrom: mcIsoDate(b.lys_start_dt),
        lto: mcIsoDate(b.lys_end_dt),
        // Default WITH FLOOR: only an explicit false switches a month to without floor.
        wfl: b.with_floor === false ? 'FALSE' : 'TRUE',
        afx: JSON.stringify((Array.isArray(b.algo_fix_refs) ? b.algo_fix_refs : [])
          .filter(e => e && e.id != null && Number.isFinite(Number(e.id)))
          .map(e => ({
            id: Number(e.id),
            pct: (e.pct === null || e.pct === undefined || String(e.pct).trim() === ''
                  || !Number.isFinite(Number(e.pct)) || Number(e.pct) < 0) ? 100 : Number(e.pct),
          }))),
        // One LYSP reference per BGT reference; ids only, the engine is handed names.
        bmr: JSON.stringify((Array.isArray(b.bgt_margin_refs) ? b.bgt_margin_refs : [])
          .filter(e => e && Number.isFinite(Number(e.bgt_id)) && Number.isFinite(Number(e.lysp_id)))
          .filter((e, i, a) => a.findIndex(x => Number(x.bgt_id) === Number(e.bgt_id)) === i)
          .map(e => ({ bgt_id: Number(e.bgt_id), lysp_id: Number(e.lysp_id) }))),
        st: arr(b.st_cds), sta: arr(b.states), dv: arr(b.divs),
        by,
      });
    const [row, refs] = await Promise.all([
      sf.queryOne(`SELECT * FROM ${T.MONTH_CONFIG} WHERE PLAN_MONTH = @m`, { m: month }),
      mcRefIndex(),
    ]);
    console.log(`[aks-sp/month-config] saved ${month} by ${by}`);
    res.json({ ok: true, config: mcShape(row, refs) });
  } catch (e) { res.status(500).json({ error: e.message }); }
}));

/* ── POST /space-plan-month-config/:month/repair-from-source ────────────────
   Re-fetch ONE month's setup from SQL Server and write it over the mirror's copy.

   WHAT GOES WRONG, AND WHY IT NEEDS A BUTTON
   SPACE_PLAN_MONTH_CONFIG is Silver-only (aksRegistry.spaceplan.js): each side is
   written straight from its own UI and nothing promotes between them, so the two
   copies drift on purpose. That is fine until the REFERENCE LIST is rebuilt —
   references deleted and re-created pick up new ids — and a month setup that was
   not re-saved on this side is left pointing at ids that no longer exist anywhere.
   Observed live: SEP-26 and OCT-26 held ids 60/62/63/74/75/90 from a generation of
   MONTH_PLAN_REF_PERIOD that had been replaced by ids 119-158, while the other ten
   months were byte-identical across the mirror. The row rendered "3 missing" and
   the only way back was to re-pick every reference by hand.

   IT REPAIRS THE REFERENCES AND NOTHING ELSE, BY DEFAULT
   `fields` defaults to 'references' — the six reference columns, which are the
   ones a rebuilt reference list breaks. The rest of the row is REPORTED and left
   alone, because on a table that is meant to differ per side, a difference is not
   evidence of damage. The live dry run is the argument: OCT-26's store scope and
   BGT_SOURCE also differed from SQL Server, and copying those would have changed
   which stores the plan covers and which table feeds its budget — a silent change
   of result, under a button labelled "repair references". Pass fields='all' to
   take the whole row when that is genuinely what is wanted.

   IDS ARE REMAPPED THROUGH NAME, NEVER COPIED
   db-scripts/212 is explicit that the two REF_PERIOD ID columns are APP-ASSIGNED
   handles — "assigned by the inserting statement as COALESCE(MAX(id),0)+1 …
   nothing reconciles on them" — so a SQL Server id and a Snowflake id are only
   ever equal by coincidence. They happen to be aligned today (38 rows, 119-158,
   every name matching), and copying the numbers across would work today and
   silently repoint a reference the first time they diverge. So every id is
   resolved to its NAME in dbo.MONTH_PLAN_REF_PERIOD and looked back up in
   SLV_MONTH_PLAN_REF_PERIOD.

   IT REFUSES RATHER THAN WRITE A GUESS. If any referenced id is missing on the
   source, or its name has no twin on the mirror, nothing is written and the
   response names what could not be resolved — replacing one dangling id with a
   different dangling id would only move the problem somewhere harder to see.

   THE SQL SERVER READ IS THE POINT. Elsewhere in this module a round trip to SQL
   Server is a bug (see /ref-data-fys below): the AKASH pages are Snowflake-only and
   a cross-database read on page load contradicts that. Here the source system IS
   the subject of the request — user-initiated, one row, never touched unless the
   button is pressed.

   `dry_run` reports the mapping and the diff without writing. */
const MC_REF_FIELDS = ['cmp_ref_ids', 'calc_ref_id', 'algo_fix_refs',
                       'strcap_3m_id', 'strcap_4m_id', 'strcap_mc_id'];

/* A diff line a person can read. The store scope is ~666 codes: printed in full it
   buries every other line of the report, and the exact membership is not what the
   reader is deciding on — how many, and how many moved, is. */
const mcDiffVal = (v) => {
  if (!Array.isArray(v)) return v;
  if (v.length <= 12) return v;
  return { count: v.length, sample: v.slice(0, 6), truncated: true };
};

router.post('/space-plan-month-config/:month/repair-from-source',
  requirePermission('aks_sp_fixture:view'), asyncHandler(async (req, res) => {
    const month = mcMonth(req.params.month);
    if (!month) return res.status(400).json({ error: 'month required' });
    const body = req.body || {};
    const dryRun = body.dry_run === true || String(req.query.dry_run || '') === '1';
    const scope = String(body.fields || req.query.fields || 'references').toLowerCase();
    if (!['references', 'all'].includes(scope)) {
      return res.status(400).json({ error: `fields must be 'references' or 'all', got "${scope}"` });
    }

    const { getPool, sql } = require('../../db/connection');
    const pool = await getPool();

    const src = (await pool.request().input('m', sql.NVarChar, month).query(
      `SELECT * FROM dbo.SPACE_PLAN_MONTH_CONFIG WITH (NOLOCK) WHERE PLAN_MONTH = @m`)).recordset[0];
    if (!src) {
      return res.status(404).json({
        error: `SQL Server has no saved setup for ${month}, so there is nothing to copy. `
             + 'Re-pick the references on this page instead.',
      });
    }

    // id -> NAME on the source, NAME -> id on the mirror. Both read in full: these
    // are 38-row tables, and a per-id round trip would cost more than one scan.
    const [srcRefs, mirRefs] = await Promise.all([
      pool.request().query(`SELECT ID, NAME FROM dbo.MONTH_PLAN_REF_PERIOD WITH (NOLOCK)`),
      sf.query(`SELECT ID, NAME FROM ${T.REF_PERIOD}`),
    ]);
    const nameOfSrc  = new Map(srcRefs.recordset.map(r => [Number(r.ID), String(r.NAME).trim()]));
    const idOfMirror = new Map(mirRefs.map(r => [String(r.NAME).trim(), Number(r.ID)]));

    const unresolved = [];                    // [{ id, reason, name? }]
    const mapped     = [];                    // [{ from, to, name }] — for the response
    const remap = (id) => {
      if (id === null || id === undefined || id === '') return null;
      const n = Number(id);
      if (!Number.isFinite(n)) return null;
      const name = nameOfSrc.get(n);
      if (!name) { unresolved.push({ id: n, reason: 'not in dbo.MONTH_PLAN_REF_PERIOD' }); return null; }
      const to = idOfMirror.get(name);
      if (to === undefined) {
        unresolved.push({ id: n, name, reason: 'name has no row in SLV_MONTH_PLAN_REF_PERIOD' });
        return null;
      }
      mapped.push({ from: n, to, name });
      return to;
    };

    const jarr = (v) => { const x = jparse(v, []); return Array.isArray(x) ? x : []; };
    const cmp  = jarr(src.CMP_REF_IDS_JSON).map(remap);
    const afx  = jarr(src.ALGO_FIX_REFS_JSON)
      .filter(e => e && e.id != null)
      .map(e => ({
        id: remap(e.id),
        pct: (Number.isFinite(Number(e.pct)) && Number(e.pct) >= 0) ? Number(e.pct) : 100,
      }));
    const calc = remap(src.CALC_REF_ID);
    const s3   = remap(src.STRCAP_3M_ID);
    const s4   = remap(src.STRCAP_4M_ID);
    const smc  = remap(src.STRCAP_MC_ID);

    if (unresolved.length) {
      return res.status(409).json({
        error: `${month} cannot be repaired from SQL Server — ${unresolved.length} reference(s) `
             + 'there do not resolve on the mirror. Nothing was written.',
        unresolved,
      });
    }

    const before = await sf.queryOne(`SELECT * FROM ${T.MONTH_CONFIG} WHERE PLAN_MONTH = @m`, { m: month });
    const ymd = (d) => (d == null ? null : (d instanceof Date ? mcYmd(d) : String(d).slice(0, 10)));
    const next = {
      plan_dt: ymd(src.PLAN_DT),
      period: src.PERIOD ? String(src.PERIOD).slice(0, 30) : null,
      fy: src.FY ? String(src.FY).slice(0, 10) : null,
      months: jarr(src.MONTHS_JSON),
      cmp_ref_ids: cmp, calc_ref_id: calc, algo_fix_refs: afx,
      strcap_3m_id: s3, strcap_4m_id: s4, strcap_mc_id: smc,
      bgt_source: ['SALE_BGT', 'MONTH_PLAN'].includes(String(src.BGT_SOURCE || '').toUpperCase())
        ? String(src.BGT_SOURCE).toUpperCase() : null,
      st_cds: jarr(src.ST_CDS_JSON), states: jarr(src.STATES_JSON), divs: jarr(src.DIVS_JSON),
    };

    /* Every field that differs, whether or not this call writes it — `applied` says
       which. A repair that silently left four fields different from the source would
       send the reader back to a database console to find that out. */
    const num = (v) => (v == null ? null : Number(v));
    const asText = (v) => (v && typeof v === 'object' ? JSON.stringify(v) : String(v == null ? '' : v));
    const PAIRS = before ? [
      ['plan_dt',       ymd(before.PLAN_DT),                    next.plan_dt],
      ['period',        before.PERIOD || null,                  next.period],
      ['fy',            before.FY || null,                      next.fy],
      ['months',        jparse(before.MONTHS_JSON, []),         next.months],
      ['cmp_ref_ids',   jparse(before.CMP_REF_IDS_JSON, []),    next.cmp_ref_ids],
      ['calc_ref_id',   num(before.CALC_REF_ID),                next.calc_ref_id],
      ['algo_fix_refs', jparse(before.ALGO_FIX_REFS_JSON, []),  next.algo_fix_refs],
      ['strcap_3m_id',  num(before.STRCAP_3M_ID),               next.strcap_3m_id],
      ['strcap_4m_id',  num(before.STRCAP_4M_ID),               next.strcap_4m_id],
      ['strcap_mc_id',  num(before.STRCAP_MC_ID),               next.strcap_mc_id],
      ['bgt_source',    before.BGT_SOURCE || null,              next.bgt_source],
      ['st_cds',        jparse(before.ST_CDS_JSON, []),         next.st_cds],
      ['states',        jparse(before.STATES_JSON, []),         next.states],
      ['divs',          jparse(before.DIVS_JSON, []),           next.divs],
    ] : [];
    const refsOnly = scope === 'references' && !!before;
    const diff = PAIRS
      .filter(e => asText(e[1]) !== asText(e[2]))
      .map(e => ({
        field: e[0], from: mcDiffVal(e[1]), to: mcDiffVal(e[2]),
        applied: !refsOnly || MC_REF_FIELDS.includes(e[0]),
      }));
    const applied = diff.filter(d => d.applied);
    const skipped = diff.filter(d => !d.applied);

    if (dryRun) {
      return res.json({
        ok: true, dry_run: true, plan_month: month, fields: scope,
        changed: applied, left_alone: skipped,
        remapped: mapped.filter(x => x.from !== x.to),
      });
    }

    const by  = (req.user && req.user.username) || 'system';
    const arr = v => JSON.stringify(Array.isArray(v) ? v : []);
    /* A references-only repair updates six columns; `fields=all` updates the row.
       A row the mirror does not have yet is INSERTED in full either way — there is
       no existing scope to preserve, and a reference-only insert would leave a
       setup with no stores in it. */
    const REF_SET = `
        t.CMP_REF_IDS_JSON = PARSE_JSON(@cmp), t.CALC_REF_ID = @calc,
        t.ALGO_FIX_REFS_JSON = PARSE_JSON(@afx),
        t.STRCAP_3M_ID = @s3, t.STRCAP_4M_ID = @s4, t.STRCAP_MC_ID = @smc`;
    const FULL_SET = `${REF_SET},
        t.PLAN_DT = TRY_TO_DATE(@dt), t.PERIOD = @per, t.FY = @fy,
        t.MONTHS_JSON = PARSE_JSON(@mon), t.BGT_SOURCE = @bsrc,
        t.ST_CDS_JSON = PARSE_JSON(@st), t.STATES_JSON = PARSE_JSON(@sta),
        t.DIVS_JSON = PARSE_JSON(@dv)`;
    await sf.query(`
      MERGE INTO ${T.MONTH_CONFIG} t
      USING (SELECT @m AS PLAN_MONTH) s ON t.PLAN_MONTH = s.PLAN_MONTH
      WHEN MATCHED THEN UPDATE SET ${refsOnly ? REF_SET : FULL_SET},
        t.UPDATED_BY = @by, t.UPDATED_AT = CURRENT_TIMESTAMP()::TIMESTAMP_NTZ
      WHEN NOT MATCHED THEN INSERT
        (PLAN_MONTH, PLAN_DT, PERIOD, FY, MONTHS_JSON, CMP_REF_IDS_JSON, CALC_REF_ID,
         ALGO_FIX_REFS_JSON, STRCAP_3M_ID, STRCAP_4M_ID, STRCAP_MC_ID, BGT_SOURCE,
         ST_CDS_JSON, STATES_JSON, DIVS_JSON, UPDATED_BY, UPDATED_AT)
        VALUES (@m, TRY_TO_DATE(@dt), @per, @fy, PARSE_JSON(@mon), PARSE_JSON(@cmp), @calc,
                PARSE_JSON(@afx), @s3, @s4, @smc, @bsrc,
                PARSE_JSON(@st), PARSE_JSON(@sta), PARSE_JSON(@dv), @by,
                CURRENT_TIMESTAMP()::TIMESTAMP_NTZ)`,
      {
        m: month, dt: next.plan_dt, per: next.period, fy: next.fy,
        mon: arr(next.months), cmp: arr(next.cmp_ref_ids),
        calc: next.calc_ref_id, s3: next.strcap_3m_id, s4: next.strcap_4m_id,
        smc: next.strcap_mc_id, bsrc: next.bgt_source,
        afx: JSON.stringify(next.algo_fix_refs),
        st: arr(next.st_cds), sta: arr(next.states), dv: arr(next.divs), by,
      });

    const [row, refs] = await Promise.all([
      sf.queryOne(`SELECT * FROM ${T.MONTH_CONFIG} WHERE PLAN_MONTH = @m`, { m: month }),
      mcRefIndex(),
    ]);
    console.log(`[aks-sp/month-config] repaired ${month} from SQL Server by ${by} `
      + `(fields=${scope}, ${applied.length} changed, ${skipped.length} left alone, `
      + `${mapped.filter(x => x.from !== x.to).length} id(s) remapped)`);
    res.json({
      ok: true, plan_month: month, fields: scope,
      changed: applied, left_alone: skipped,
      remapped: mapped.filter(x => x.from !== x.to),
      config: mcShape(row, refs),
    });
  }));

/** DELETE /space-plan-month-config/:month
 *  Removes the CONFIGURATION only. Saved/parked plan sessions for that month are
 *  untouched — they live in SP_SAVE_LOG and their own per-save tables. */
router.delete('/space-plan-month-config/:month', requirePermission('aks_sp_fixture:view'), asyncHandler(async (req, res) => {
  const month = mcMonth(req.params.month);
  if (!month) return res.status(400).json({ error: 'month required' });
  try {
    // Snowflake DML does not report rowsAffected through this driver path, so the
    // count is read before the delete. The original returns `deleted`, and the UI
    // shows it, so it has to be a real number rather than a guess.
    const n = Number(await sf.scalar(
      `SELECT COUNT(*) FROM ${T.MONTH_CONFIG} WHERE PLAN_MONTH = @m`, { m: month }));
    await sf.query(`DELETE FROM ${T.MONTH_CONFIG} WHERE PLAN_MONTH = @m`, { m: month });
    res.json({ ok: true, deleted: n, plan_month: month });
  } catch (e) { res.status(500).json({ error: e.message }); }
}));

/* ════════════════════════════════════════════════════════════════════════════
   12. SP REPORT — a levelled report over a saved Space Plan
   ----------------------------------------------------------------------------
   Two drill chains:
      By Store   Store -> Floor -> SEG -> DIV -> SUB DIV -> MAJ CAT
      By Seg     SEG -> DIV -> SUB DIV -> MAJ CAT -> Store -> Floor

   THE THING THAT MAKES THIS NON-TRIVIAL, carried over unchanged because it is the
   part that is easy to get wrong and impossible to spot afterwards. Space Plan
   allocates and balances per FLOOR, and two of its headline measures are
   floor-grain constants repeated on every category row of that floor:
     * INSTALLED_FIX  read per (ST_CD, FL) from the floor master
     * FLR BLNC PUR   flr_installed(row) - SUM(FINAL FIX WITH INC (PUR)) per floor
   A plain SUM of either multiplies it by the number of categories on the floor.
   They are therefore aggregated in TWO STAGES: collapse to floor grain with MAX,
   then SUM across floors.

   NOTE ON BINDS. The composed statement repeats the scope/category fragments in
   up to four subqueries. snowflake.js rewrites each @name occurrence to its own
   positional bind with the same value, so one binds object serves the whole
   statement — which is why the fragments can stay strings.
   ------------------------------------------------------------------------- */
const RPT_DIMS = {
  ST_CD:   { header: 'Store',   entity: 'store' },
  FL:      { header: 'Floor',   entity: 'floor' },
  SEG:     { header: 'SEG',     entity: 'row'   },
  DIV:     { header: 'DIV',     entity: 'row'   },
  SUB_DIV: { header: 'Sub Div', entity: 'row'   },
  MAJ_CAT: { header: 'MAJ CAT', entity: 'row'   },
  SSN:     { header: 'Season',  entity: 'row'   },
};
// Dimensions that cut BELOW floor grain. Their presence in a level is what makes
// a floor-grain measure ambiguous, because a floor is not divisible between
// categories.
const RPT_CAT_DIMS = new Set(['SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT', 'SSN']);

// Each level carries its FULL dim path, so every row ships its ancestors and the
// client can build the next drill's filters without trusting a local breadcrumb.
const RPT_LEVELS = {
  store:        ['ST_CD'],
  floor:        ['ST_CD', 'FL'],
  store_seg:    ['ST_CD', 'FL', 'SEG'],
  store_div:    ['ST_CD', 'FL', 'SEG', 'DIV'],
  store_subdiv: ['ST_CD', 'FL', 'SEG', 'DIV', 'SUB_DIV'],
  store_majcat: ['ST_CD', 'FL', 'SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT'],
  seg:          ['SEG'],
  div:          ['SEG', 'DIV'],
  subdiv:       ['SEG', 'DIV', 'SUB_DIV'],
  majcat:       ['SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT'],
  seg_store:    ['SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT', 'ST_CD'],
  seg_floor:    ['SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT', 'ST_CD', 'FL'],
};

// `alts` lists candidate PHYSICAL names in preference order, so one query builder
// serves all three table generations. A measure whose alts all resolve to nothing
// is DROPPED from the response rather than returned as a misleading 0.
const RPT_MEASURES = [
  { key: 'FIX_PUR',   header: 'FINAL FIX (PUR)', band: 'FIXTURES', grain: 'row',
    alts: ['FINAL FIX WITH INC (PUR)', 'FINAL_FIX_WITH_INC'] },
  { key: 'ALGO_ROFF', header: 'FINAL ALGO FIX',  band: 'FIXTURES', grain: 'row',
    alts: ['FINAL ALGO FIX (ROFF)', 'FINAL_ALGO_FIX'] },
  { key: 'ST_NAT',    header: 'ST-NAT MODEL',    band: 'MODEL',    grain: 'row',
    alts: ['STORE_FINAL_ROFF_MODEL'] },
  { key: 'MIN_FIX',   header: 'MIN FIX',         band: 'MODEL',    grain: 'row',
    alts: ['MIN_FIX'] },
  // MAX_FIX is 9999 whenever a category has no min-max rule, so a raw SUM reads in
  // the tens of millions. Exclude the sentinel and COUNT it instead. This is
  // save-dependent — with a National Model period MAX_FIX comes from the master and
  // is 0 when unmatched — so the naive version looks fine on a modern save and
  // explodes on an older one.
  { key: 'MAX_FIX',   header: 'MAX FIX',         band: 'MODEL',    grain: 'row',
    alts: ['MAX_FIX'], sentinel: 9999 },
  { key: 'DISP_QTY',  header: 'FINAL DISP QTY',  band: 'DISPLAY',  grain: 'row',
    alts: ['FINAL DISP QTY', 'FINAL_DISP_QTY'] },
  { key: 'INST_FIX',  header: 'INSTALLED FIX',   band: 'FLOOR CAPACITY', grain: 'floor',
    alts: ['INSTALLED_FIX'] },
  // Derived, not read: the floor's fix across ALL categories. Shipped so that
  // INSTALLED - FIX (ALL CATS) = FLR BLNC reads true even when the fix column
  // shows a filtered subset, otherwise a drilled-in row looks like an error.
  { key: 'FIX_ALL',   header: 'FIX (ALL CATS)',  band: 'FLOOR CAPACITY', grain: 'floor', derived: true },
  { key: 'FLR_BLNC',  header: 'FLR BLNC',        band: 'FLOOR CAPACITY', grain: 'floor', derived: true },
];

const RPT_SCOPE_FILTERS = { st_cd: 'ST_CD', fl: 'FL', state: 'STATE', stat: 'STAT' };
const RPT_CAT_FILTERS   = { seg: 'SEG', div: 'DIV', sub_div: 'SUB_DIV', maj_cat: 'MAJ_CAT', ssn: 'SSN' };

// The dims that identify each entity, and the dims that sit BELOW it. A value
// belonging to an entity is only summable while the level does not cut below that
// entity — floors do not divide between categories, and a store's area does not
// divide between its floors.
const RPT_ENTITY_DIMS = { floor: ['ST_CD', 'FL'], store: ['ST_CD'] };
const RPT_FINER_THAN  = { floor: RPT_CAT_DIMS, store: new Set([...RPT_CAT_DIMS, 'FL']) };

/** How an entity-grain measure behaves at a level:
 *    exact   — the level does not cut below the entity, so entities partition the
 *              group and summing their values is correct.
 *    context — the group sits inside ONE entity, so its value is unambiguous but
 *              is a property of the entity, not of this row.
 *    reached — the level cuts below the entity without pinning one, so an entity
 *              belongs to many sibling rows. No per-row figure exists; report the
 *              entities REACHED instead.
 *  Row-grain measures are always exact. */
function grainFor(measure, levelDims) {
  const grain = measure.grain || 'row';
  if (grain === 'row') return 'exact';
  const finer  = RPT_FINER_THAN[grain];
  const entity = RPT_ENTITY_DIMS[grain];
  if (!finer || !entity) return 'exact';
  if (!levelDims.some(d => finer.has(d))) return 'exact';
  return entity.every(d => levelDims.includes(d)) ? 'context' : 'reached';
}

/** `col IN (...)` from a comma list, with '(blank)' meaning NULL or ''.
 *  EXACT match, never LIKE: in an aggregation `LIKE '%HA1%'` silently folds HA10
 *  and HA100 together and inflates the total. Values are bound. */
function rptIn(idx, col, raw, tag) {
  const id = idx.q(col);
  if (!id) return { sql: '', binds: {} };
  const vals = String(raw ?? '').split(',').map(s => s.trim()).filter(s => s !== '').slice(0, 300);
  if (!vals.length) return { sql: '', binds: {} };
  const blank = vals.some(v => v === '(blank)');
  const solid = vals.filter(v => v !== '(blank)');
  const parts = [];
  const binds = {};
  if (solid.length) {
    const names = solid.map((v, i) => { const b = `${tag}_${i}`; binds[b] = v; return `@${b}`; });
    parts.push(`TO_VARCHAR(${id}) IN (${names.join(', ')})`);
  }
  if (blank) parts.push(`(${id} IS NULL OR TO_VARCHAR(${id}) = '')`);
  return { sql: ` AND (${parts.join(' OR ')})`, binds };
}

/** Split the query string into the two filter groups the floor rule depends on. */
/* A FILTER ON ANY SAVED COLUMN — f_<physical column>=a|b|c.
   ----------------------------------------------------------------------------
   The nine named filters below (st_cd, div, maj_cat ...) stay as they are: they are the
   drill's own parameters and every existing link carries them. This is the general
   case, and it is what lets a planner filter the column they are actually looking at
   rather than the nine somebody chose in advance.

   PIPE-SEPARATED, matching SP Summary, because a MAJ_CAT legitimately contains commas
   on this data and a comma-separated list would split one category into two filters.

   THE COLUMN NAME IS CHECKED AGAINST THE SAVE, never trusted: anything not a real
   column of this table is dropped. Values are always bound. Both together are why a
   parameter whose NAME is user-supplied can be allowed to reach SQL at all.

   They join the CATEGORY where-clause, not the scope one, so filtering rows never moves
   a floor's capacity — INSTALLED FIX stays the floor's, which is the rule the whole
   report is built on. */
function rptColumnFilters(idx, q) {
  let sql = '';
  const binds = {};
  const applied = {};
  let n = 0;
  for (const [k, v] of Object.entries(q || {})) {
    if (!/^f_/i.test(k)) continue;
    const asked = String(k).slice(2);
    const real = idx.real.get(asked.toUpperCase());
    if (!real) continue;
    const vals = String(v ?? '').split('|').map(x => x.trim()).filter(x => x !== '');
    if (!vals.length) continue;
    // rptIn already handles the (blank) member and the 300-value cap; it splits on
    // commas, so the pipe list is re-joined for it.
    const r = rptIn(idx, real, vals.join(','), `fc${n++}`);
    if (!r.sql) continue;
    sql += r.sql;
    Object.assign(binds, r.binds);
    applied[real] = vals;
  }
  return { sql, binds, applied };
}

function rptFilters(idx, q) {
  let scope = '', cat = '';
  const applied = {};
  const binds = {};
  let n = 0;
  for (const [p, col] of Object.entries(RPT_SCOPE_FILTERS)) {
    if (!q[p]) continue;
    const r = rptIn(idx, col, q[p], `sc${n++}`);
    scope += r.sql; Object.assign(binds, r.binds);
    if (r.sql) applied[p] = q[p];
  }
  for (const [p, col] of Object.entries(RPT_CAT_FILTERS)) {
    if (!q[p]) continue;
    const r = rptIn(idx, col, q[p], `ct${n++}`);
    cat += r.sql; Object.assign(binds, r.binds);
    if (r.sql) applied[p] = q[p];
  }
  const cf = rptColumnFilters(idx, q);
  cat += cf.sql;
  Object.assign(binds, cf.binds);
  const colFilters = cf.applied;
  return { scope, cat, applied, binds, colFilters };
}

/** Which measures this table can actually serve. Derived ones need their inputs.
 *
 *  `want` — a Set of UPPERCASED physical column names — narrows it to the ones the
 *  planner kept. The nine fixed measures are a DEFAULT, not a fixture: the column
 *  picker ticks them to begin with and unticking one drops it, the same as any other
 *  column. They keep their special handling either way, which is the reason they are
 *  still resolved through this function rather than through classifyMeasure —
 *  INSTALLED FIX is floor-grain and needs rptFloorSub, MAX FIX must exclude its 9999
 *  "no rule" placeholder, and FIX (ALL CATS) / FLR BLNC are derived from the other two.
 *
 *  Pass nothing and every one of them comes back, so a caller that knows nothing about
 *  column picking still gets exactly the report it always got. */
function rptMeasureSet(idx, want = null) {
  const out = [];
  for (const m of RPT_MEASURES) {
    /* FIX (ALL CATS) and FLR BLNC are the report's own arithmetic, not saved columns —
       they have no name, so a planner choosing columns cannot ask for them and cannot
       drop them either. Once the column list is chosen they are left out: a list means
       what it says. They still appear for a caller that names no columns at all. */
    if (m.derived) { if (!want) out.push({ ...m, col: null }); continue; }
    const col = pickAlt(idx, m.alts);
    if (!col) continue;
    if (want && !want.has(col.toUpperCase())) continue;
    out.push({ ...m, col });
  }
  const byKey = k => out.find(m => m.key === k);
  const fixCol  = byKey('FIX_PUR')  ? byKey('FIX_PUR').col  : null;
  const instCol = byKey('INST_FIX') ? byKey('INST_FIX').col : null;
  return out.filter(m => {
    // The derived pair rides along with its inputs: FIX (ALL CATS) is the floor's fix
    // across every category and FLR BLNC is INSTALLED minus that, so neither means
    // anything once the column it is derived from has been dropped.
    if (m.key === 'FIX_ALL')  return !!fixCol;
    if (m.key === 'FLR_BLNC') return !!fixCol && !!instCol;
    return true;
  }).map(m => ({ ...m, fixCol, instCol }));
}

/* THE DEFAULT COLUMN SET — what the picker ticks on first open.
   ----------------------------------------------------------------------------
   The planner's own working set, in the workbook's column order. It is not the nine
   measures the report used to hardcode: those were a report's idea of what matters,
   and this is the list someone actually reads a plan with.

   THE REFERENCE COLUMNS CANNOT BE NAMED, only matched. Three of them are the
   "Initial Algo (AutoFix)" column of each ticked reference block, and a reference
   carries the month in its name — "LYSP SSN AVG (SEP-OCT-2025) Initial Algo (AutoFix)"
   on OCT-26, "LYSP SSN AVG (NOV-JAN-2025) ..." on NOV-26. A literal list would be right
   for one plan and silently short by three columns on every other, so they are matched
   by their suffix against whatever the save actually carries.

   Anything a given save does not have is simply skipped — an older save predating a
   column still opens, with one column fewer. */
const RPT_DEFAULT_COLS = [
  // PART_A ST-HIRY, then PART_B PARTPRODUCT HIRY. These are the row's identity as the
  // workbook states it — Store Name / Floor / Stat, then REV DIV / REV SUB-DIV /
  // Category — and they replace the report's own IDENTITY block, which said the same
  // things under different headings in a band the workbook does not have.
  'ST_NM', 'FL', 'STAT', 'REV DIV', 'REV SUB-DIV', 'MAJ_CAT',
  'INSTALLED_FIX', 'ST_TTL_FIX', 'FINAL DENSITY',
  'NAT_MODEL_VAL', 'NAT MODEL', 'STORE_FINAL_ROFF_MODEL', 'STORE_FLOOR_BALANCE',
  '__REF_INITIAL_ALGO__',
  'STR FIX NEXT 4MNTH', 'ALGO FIX', 'MODEL %',
  'FINAL ALGO FIX', 'FINAL ALGO FIX (ROFF)', 'ST-FLR BAL',
  'FINAL FIX WITH INC (PUR)', 'FLR BLNC PUR', 'INITIAL DISP-Q',
];
const RPT_REF_INITIAL_ALGO = /Initial Algo \(AutoFix\)\s*$/i;

/** The default set resolved against one save, in the workbook's own column order. */
function rptDefaultCols(idx) {
  const out = [];
  for (const want of RPT_DEFAULT_COLS) {
    if (want === '__REF_INITIAL_ALGO__') {
      // idx.available is in ORDINAL_POSITION order, so the reference blocks come out
      // REF-1, REF-2, REF-3 without being sorted.
      for (const c of idx.available) if (RPT_REF_INITIAL_ALGO.test(c)) out.push(c);
      continue;
    }
    const real = idx.real.get(want.toUpperCase());
    if (real) out.push(real);
  }
  return out;
}

/** The six dims that identify ONE saved plan row. A level carrying all of them pins a
 *  single row per group, which is the condition that makes a passthrough column safe. */
/* The band for a column the workbook's own layout does not name. A per-save table
   keeps every column the engine computed, including ones RETIRED from the Fixture
   Core layout — NON_GM_ST and MO_ST_ONLY on this data. They are still offerable,
   because someone may want to see them, but they are not part of the sheet and
   saying so is more use than the old placeholder heading 'SELECTED'. */
const RPT_BAND_UNLISTED = 'NOT IN THE WORKBOOK';

const RPT_ROW_GRAIN = ['ST_CD', 'FL', 'SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT'];
const rptIsRowGrain = (levelDims) => RPT_ROW_GRAIN.every(d => levelDims.includes(d));

/* PASSTHROUGH COLUMNS — a saved column shown AS ITSELF, not aggregated.
   ----------------------------------------------------------------------------
   The full table is one row per plan row — verified, its group count equals the saved
   table's row count exactly — and at that grain a group IS a row. So a column needs no
   aggregation rule to be displayed: MAX over a single row returns that row's value.
   That is what lets the report show the things it never could before:

     TEXT columns    Store Name, Stat, REV DIV, REV SUB-DIV, Category — dimensions that
                     are not part of the drill chain but belong on a plan row.
     ENTITY columns  Installed Fix, ST TTL Fix, ST FLR BLNC, FLR BLNC PUR — one value
                     per floor or per store, repeated down its rows. The workbook prints
                     exactly that repetition, and so does this.

   ONLY AT ROW GRAIN, AND REFUSED ANYWHERE ELSE. Group by Store and MAX(ST_NM) is "the
   alphabetically last store name" and MAX(INSTALLED_FIX) is one floor's capacity
   standing in for the whole store — both wrong, and wrong quietly. The level is checked
   rather than assumed, and a refusal says why.

   NO GRAND TOTAL. A passthrough column is a row attribute, not a measure: summing a
   floor's capacity down every category row of that floor multiplies it by the category
   count. The footer is left blank for them rather than filled with a number nobody
   should read. */
function rptPassthroughMeasures(idx, wanted, taken, bands, levelDims) {
  const out = [];
  const rejected = [];
  if (!wanted.length) return { pass: out, rejected };
  const rowGrain = rptIsRowGrain(levelDims);
  /* At a COARSER grain the level dims are already on screen as the identity block, so a
     passthrough for one of them would print the same value twice under two headings. At
     ROW grain there is no identity block — see buildReportColumns — so they are free to
     come through here, which is how Floor and Category reach PART_A and PART_B under
     the workbook's own headers instead of being suppressed as duplicates. */
  const seen = new Set([
    ...taken.map(m => String(m.col || '').toUpperCase()),
    ...(rowGrain ? [] : levelDims.map(d => String(d).toUpperCase())),
  ]);
  for (const raw of wanted) {
    const name = String(raw || '').trim();
    if (!name) continue;
    const real = idx.real.get(name.toUpperCase());
    if (!real) continue;                       // reported by rptExtraMeasures already
    const up = real.toUpperCase();
    if (seen.has(up)) continue;
    seen.add(up);
    if (!rowGrain) {
      rejected.push({ col: real, why: 'only available on the full table, one row per plan row' });
      continue;
    }
    const type = String(idx.types.get(up) || '').toUpperCase();
    out.push({
      key: `P${out.length}`, col: real, header: rptHeader(real), grain: 'pass',
      kind: NUMERY.has(type) ? 'num' : 'id',
      band: (bands.bandOf && bands.bandOf.get(up)) || RPT_BAND_UNLISTED,
    });
  }
  return { pass: out, rejected };
}

/* EXTRA COLUMNS THE PLANNER PICKED, on top of the fixed report measures.
   ----------------------------------------------------------------------------
   The By Store / By Seg report has always shown ONE fixed set of nine measures.
   A per-save table carries about 163 columns, and which of them matters depends
   entirely on what a planner is checking that day — so the report now takes
   ?measures=<physical column>,<...> and appends them.

   THEY ARE CLASSIFIED, NOT ASSUMED. Every extra goes through classifyMeasure, the
   same function the Custom picker uses, which is what decides that "MIN FLR-PSF ACH%"
   must be AVERAGED and "MAX FIX" must exclude its 9999 "no rule" placeholder. Without
   that, picking a percentage column returns 1,432,000 and looks like a bug in the
   plan rather than in the report.

   ROW-GRAIN ONLY. A floor- or store-grain column (INSTALLED_FIX, FL_AREA, ST_AREA)
   has one value repeated across every category row beneath it, so summing it at a
   level that cuts below the entity double-counts. The fixed measures handle their two
   floor-grain columns through rptFloorSub and the exact/context/reached machinery;
   generalising that to arbitrary columns is a different job, and quietly summing them
   here would be wrong. They are refused by name so the picker can say why, and the
   Custom view — which de-duplicates entity grains properly — still offers them.

   KEYS ARE POSITIONAL (X0, X1, ...). A measure key becomes a bare SQL alias, and these
   column names carry spaces, ampersands and parentheses. The real name travels as the
   header, which is what the grid and the export show. */
function rptExtraMeasures(idx, wanted, standard, bands = {}) {
  const takenCols = new Set(standard.map(m => String(m.col || '').toUpperCase()));
  const out = [];
  const rejected = [];
  const seen = new Set();
  for (const raw of wanted) {
    const name = String(raw || '').trim();
    if (!name) continue;
    const real = idx.real.get(name.toUpperCase());
    if (!real) { rejected.push({ col: name, why: 'not a column of this save' }); continue; }
    const up = real.toUpperCase();
    if (seen.has(up)) continue;
    seen.add(up);
    // Already on screen as one of the fixed measures — adding it again would put the
    // same number in two columns under two names.
    if (takenCols.has(up)) continue;
    const m = classifyMeasure(real, idx.types.get(up) || '');
    if (!m) { rejected.push({ col: real, why: 'not a numeric measure' }); continue; }
    if (m.grain !== 'row') {
      rejected.push({ col: real, why: `${m.grain}-grain — pick it in the Custom view` });
      continue;
    }
    // The column's own band — the heading the workbook prints over it. A single
    // invented "SELECTED" told a planner nothing about where a number comes from.
    // The band comes from the save's own layout; rptOrderByLayout applies it to the
    // whole list at once, so nothing is sorted here.
    const band = (bands.bandOf && bands.bandOf.get(up)) || RPT_BAND_UNLISTED;
    // classifyMeasure appends "(avg)" to a rate; keep that marker on the real header.
    const header = /\(avg\)$/.test(m.header) ? `${rptHeader(real)} (avg)` : rptHeader(real);
    out.push({ ...m, header, band, grain: 'row', key: `X${out.length}` });
  }
  return { extras: out, rejected };
}

/** The NA floor carries no fixtures, so its installed count must read 0 —
 *  mirroring flr_installed(). Without this, SUM(INST) - SUM(FIX) stops equalling
 *  SUM(FLR BLNC PUR) by exactly the NA floor's installed fix on every multi-floor
 *  store. */
const rptInstExpr = (idx, instCol) => {
  const fl = idx.q('FL');
  const ic = sf.q(instCol);
  return fl
    ? `MAX(CASE WHEN UPPER(TRIM(NVL(${fl},''))) = 'NA' THEN 0 ELSE NVL(${ic},0) END)`
    : `MAX(NVL(${ic},0))`;
};

const rptDimExpr = (idx, d) => { const id = idx.q(d); return id ? `NVL(${id},'')` : `''`; };

function rptRowMeasureSql(measures) {
  const parts = [];
  for (const m of measures) {
    // A passthrough column is carried, not aggregated — see rptPassthroughMeasures.
    if (m.grain === 'pass' && m.col) { parts.push(`MAX(${sf.q(m.col)}) AS ${m.key}`); continue; }
    if (m.grain !== 'row' || !m.col) continue;
    const c = sf.q(m.col);
    if (m.sentinel) {
      parts.push(`SUM(CASE WHEN NVL(${c},0) >= ${m.sentinel} THEN 0 ELSE NVL(${c},0) END) AS ${m.key}`);
      parts.push(`SUM(CASE WHEN NVL(${c},0) >= ${m.sentinel} THEN 1 ELSE 0 END) AS ${m.key}__SENT`);
    } else if (m.agg === 'AVG') {
      /* A TRUE ROW-LEVEL AVERAGE: carry the sum and the non-null count and divide once
         at the top. Averaging averages would weight a 3-row group the same as a
         3,000-row one. NULL is not zero here — a percentage a row never had must not
         drag the mean down — so the count only advances on a real value. */
      parts.push(`SUM(CASE WHEN ${c} IS NULL THEN 0 ELSE ${c} END) AS ${m.key}__S`);
      parts.push(`SUM(CASE WHEN ${c} IS NULL THEN 0 ELSE 1 END) AS ${m.key}__N`);
    } else {
      parts.push(`SUM(NVL(${c},0)) AS ${m.key}`);
    }
  }
  return parts;
}

/** Floor-grain subquery: ONE row per (ST_CD, FL). Deliberately applies the session
 *  and SCOPE filters but NOT the category filters, so a floor's installed capacity
 *  and balance describe the FLOOR and do not change when the user drills into a
 *  segment. */
function rptFloorSub(ctx, measures, scopeWhere) {
  const inst = measures.find(m => m.key === 'INST_FIX');
  const fix  = measures.find(m => m.key === 'FIX_PUR');
  const stored = ctx.idx.q('FLR BLNC PUR');
  const sel = [`${rptDimExpr(ctx.idx, 'ST_CD')} AS ST_CD`, `${rptDimExpr(ctx.idx, 'FL')} AS FL`];
  sel.push(inst ? `${rptInstExpr(ctx.idx, inst.col)} AS INST` : `CAST(NULL AS FLOAT) AS INST`);
  sel.push(fix  ? `SUM(NVL(${sf.q(fix.col)},0)) AS FIX_ALL` : `CAST(NULL AS FLOAT) AS FIX_ALL`);
  // Kept alongside as a cross-check: the engine already stored this per floor, so
  // SUM(INST) - SUM(FIX_ALL) must equal SUM(FLRBAL_STORED) at floor grain.
  sel.push(stored ? `MAX(NVL(${stored},0)) AS FLRBAL_STORED` : `CAST(NULL AS FLOAT) AS FLRBAL_STORED`);
  return `SELECT ${sel.join(', ')}
          FROM ${ctx.table} WHERE 1=1${ctx.session}${scopeWhere}
          GROUP BY ${rptDimExpr(ctx.idx, 'ST_CD')}, ${rptDimExpr(ctx.idx, 'FL')}`;
}

/** The full report query for one level. */
function buildReportSql(ctx, levelDims, measures, scopeWhere, catWhere, opts = {}) {
  const { offset = 0, limit = 500, paged = true } = opts;
  // The inner query must reach floor grain, so ST_CD and FL are appended when the
  // level omits them.
  const innerDims = [...levelDims];
  if (!innerDims.includes('ST_CD')) innerDims.push('ST_CD');
  if (!innerDims.includes('FL'))    innerDims.push('FL');

  const rowSql = rptRowMeasureSql(measures);
  const cutsBelowFloor = levelDims.some(d => RPT_CAT_DIMS.has(d));
  // When the level stays at or above floor grain AND no category filter is active,
  // the inner query is already the whole floor, so the extra scan is pointless.
  const needJoin = cutsBelowFloor || catWhere !== '';
  const inst = measures.find(m => m.key === 'INST_FIX');
  const fix  = measures.find(m => m.key === 'FIX_PUR');
  const stored = ctx.idx.q('FLR BLNC PUR');

  const innerFor = dims => {
    const sel = dims.map(d => `${rptDimExpr(ctx.idx, d)} AS ${sf.q(d)}`);
    sel.push('COUNT(*) AS ROW_CNT', ...rowSql);
    if (!needJoin) {
      sel.push(inst ? `${rptInstExpr(ctx.idx, inst.col)} AS INST` : `CAST(NULL AS FLOAT) AS INST`);
      sel.push(fix  ? `SUM(NVL(${sf.q(fix.col)},0)) AS FIX_ALL` : `CAST(NULL AS FLOAT) AS FIX_ALL`);
      sel.push(stored ? `MAX(NVL(${stored},0)) AS FLRBAL_STORED` : `CAST(NULL AS FLOAT) AS FLRBAL_STORED`);
    }
    return `SELECT ${sel.join(', ')}
            FROM ${ctx.table} WHERE 1=1${ctx.session}${scopeWhere}${catWhere}
            GROUP BY ${dims.map(d => rptDimExpr(ctx.idx, d)).join(', ')}`;
  };

  const joinSql = needJoin
    ? `LEFT JOIN ( ${rptFloorSub(ctx, measures, scopeWhere)} ) a ON a.ST_CD = f.ST_CD AND a.FL = f.FL`
    : '';
  const F = needJoin ? 'a' : 'f';     // where the floor-grain values come from

  const mode = grainFor({ grain: 'floor' }, levelDims);
  // exact   -> floors partition the group, so SUM the per-floor values.
  // context -> the group is inside ONE floor, so MAX is the floor's own value.
  // reached -> a floor spans sibling rows; report floors REACHED.
  const agg = mode === 'context' ? 'MAX' : 'SUM';

  const floorSel = [];
  if (inst || fix) {
    if (mode === 'reached') {
      if (inst) floorSel.push(`CAST(NULL AS FLOAT) AS INST_FIX`, `SUM(${F}.INST) AS INST_FIX_REACHED`);
      if (fix)  floorSel.push(`SUM(${F}.FIX_ALL) AS FIX_ALL_REACHED`);
      if (inst) floorSel.push(`CAST(NULL AS FLOAT) AS FLR_BLNC`);
      if (inst && fix) floorSel.push(`CASE WHEN SUM(${F}.INST) > 0 THEN SUM(f.FIX_PUR) / SUM(${F}.INST) ELSE NULL END AS FLR_OCC_PCT`);
    } else {
      if (inst) floorSel.push(`${agg}(${F}.INST) AS INST_FIX`);
      if (fix)  floorSel.push(`${agg}(${F}.FIX_ALL) AS FIX_ALL`);
      if (inst && fix) floorSel.push(`${agg}(${F}.INST) - ${agg}(${F}.FIX_ALL) AS FLR_BLNC`);
      floorSel.push(`${agg}(${F}.FLRBAL_STORED) AS FLR_BLNC_STORED`);
    }
  }

  const passMeas = measures.filter(m => m.grain === 'pass' && m.col)
    .map(m => `MAX(f.${m.key}) AS ${m.key}`);
  const outerMeas = measures.filter(m => m.grain === 'row' && m.col).flatMap(m => {
    if (m.sentinel) {
      return [`SUM(f.${m.key}) AS ${m.key}`, `SUM(f.${m.key}__SENT) AS ${m.key}__SENT`];
    }
    if (m.agg === 'AVG') {
      // The divide happens HERE and only here, over the whole level — see the inner
      // query for why the parts are carried up rather than the ratio.
      return [`CASE WHEN SUM(f.${m.key}__N) > 0 THEN SUM(f.${m.key}__S) / SUM(f.${m.key}__N) `
            + `ELSE NULL END AS ${m.key}`];
    }
    return [`SUM(f.${m.key}) AS ${m.key}`];
  });

  const counts = [`COUNT(*) AS FLOOR_COUNT`, `COUNT(DISTINCT f.ST_CD) AS STORE_COUNT`,
                  `SUM(f.ROW_CNT) AS ROW_COUNT`];
  const dimSel   = levelDims.map(d => `f.${sf.q(d)}`);

  /* SORT IS THE SERVER'S JOB HERE, and it has to be. The grid is one page of up to
     2,43,636 rows, and sorting the page in the browser would order a thousand arbitrary
     rows and call them the top — the answer would change with the page you happened to
     be on. So the ORDER BY moves into the query and paging follows it.

     The key is a COLUMN KEY, not a name: every column the report emits already carries
     one (ST_CD, X7, P2, FIX_PUR), the page sends back the key it drew, and anything not
     in that set is ignored. So a sort key never becomes SQL — it selects an expression
     the query already built.

     NO SORT IS A REAL STATE. Without one the rows come back in the plan's own order,
     which is what "as it is in the workbook" means; unsorting returns to it rather than
     to some other sort. */
  const sortKey = String(opts.sortKey || '');
  const sortDir = String(opts.sortDir || '').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  const sortable = new Set([
    ...levelDims,
    ...measures.filter(m => m.col || m.derived).map(m => m.key),
    'FLOOR_COUNT', 'STORE_COUNT', 'CAT_COUNT', 'ROW_COUNT',
  ]);
  const orderSql = sortKey && sortable.has(sortKey)
    // NULLS LAST either way: a row with no value belongs at the bottom whichever
    // direction was asked for, never at the top as if it were the smallest number.
    ? `ORDER BY ${sf.q(sortKey)} ${sortDir} NULLS LAST${levelDims.length ? `, ${dimSel.join(', ')}` : ''}`
    : (levelDims.length ? `ORDER BY ${dimSel.join(', ')}` : '');

  const sqlText = `
    SELECT ${[...dimSel, ...passMeas, ...outerMeas, ...floorSel, ...counts].join(', ')}
    FROM ( ${innerFor(innerDims)} ) f
    ${joinSql}
    GROUP BY ${dimSel.join(', ')}
    ${orderSql}${paged ? `\n    LIMIT ${Math.max(1, limit)} OFFSET ${Math.max(0, offset)}` : ''}`;

  const countSql = `
    SELECT COUNT(*) AS N FROM (
      SELECT ${dimSel.join(', ')} FROM ( ${innerFor(innerDims)} ) f GROUP BY ${dimSel.join(', ')}
    ) x`;

  // GRAND TOTAL. Its inner query groups by ST_CD, FL ONLY — dropping the level
  // dims. If it reused the level's grouping, a floor would land in one group per
  // segment and SUM(INST) would count it repeatedly. Values land in whichever
  // column names the level uses, so the footer lines up.
  const tInner = innerFor(['ST_CD', 'FL']);
  const tJoin  = needJoin
    ? `LEFT JOIN ( ${rptFloorSub(ctx, measures, scopeWhere)} ) a ON a.ST_CD = f.ST_CD AND a.FL = f.FL`
    : '';
  const tFloor = [];
  if (inst || fix) {
    const outName = mode === 'reached'
      ? { i: 'INST_FIX_REACHED', f: 'FIX_ALL_REACHED' }
      : { i: 'INST_FIX', f: 'FIX_ALL' };
    if (inst) tFloor.push(`SUM(${F}.INST) AS ${outName.i}`);
    if (fix)  tFloor.push(`SUM(${F}.FIX_ALL) AS ${outName.f}`);
    if (inst && fix) {
      tFloor.push(mode === 'reached'
        ? `CASE WHEN SUM(${F}.INST) > 0 THEN SUM(f.FIX_PUR) / SUM(${F}.INST) ELSE NULL END AS FLR_OCC_PCT`
        : `SUM(${F}.INST) - SUM(${F}.FIX_ALL) AS FLR_BLNC`);
    }
    tFloor.push(`SUM(${F}.FLRBAL_STORED) AS FLR_BLNC_STORED`);
  }
  // passMeas is NOT in the total: a row attribute has no meaningful grand total, and a
  // floor's capacity summed down its category rows is simply the wrong number.
  const totalSql = `
    SELECT ${[...outerMeas, ...tFloor, ...counts].join(', ')}
    FROM ( ${tInner} ) f ${tJoin}`;

  return { sql: sqlText, countSql, totalSql, mode, needJoin };
}

/** The wire columns for a level — same {band, header, key, kind} contract the gap
 *  report uses. */
function buildReportColumns(levelDims, measures, mode) {
  /* NO IDENTITY BLOCK AT ROW GRAIN.
     The level dims are how the rows are GROUPED; at one row per plan row that is an
     implementation detail, not a column set. Printing them added a band the workbook
     has no equivalent for and duplicated columns that belong in PART_A and PART_B —
     "Floor" appeared as an IDENTITY column while the workbook's own Floor was being
     suppressed as a duplicate of it, and "MAJ CAT" likewise against Category.

     They are still selected and still grouped by; they are simply not shown, and the
     passthrough columns carry the same values under the workbook's own headers and
     bands. At any coarser grain the identity block is what tells you what a line IS,
     so there it stays. */
  const cols = rptIsRowGrain(levelDims) ? [] : levelDims.map(d => ({
    band: 'IDENTITY', header: RPT_DIMS[d].header, key: d, kind: 'id', dim: d,
  }));
  for (const m of measures) {
    if (m.grain === 'pass') {
      cols.push({ band: m.band, header: m.header, key: m.key, kind: m.kind,
                  grain: 'pass', picked: true, col: m.col,
                  additive_across_rows: false, passthrough: true });
      continue;
    }
    if (m.grain === 'row') {
      cols.push({
        band: m.band, header: m.header, key: m.key,
        kind: m.kind === 'pct' ? 'pct' : 'num', grain: 'row',
        // An AVERAGED column is not a running total, so the footer and any per-level
        // subtotal must not present it as one.
        ...(m.agg === 'AVG' ? { additive_across_rows: false, avg: true } : {}),
        ...(m.band === 'SELECTED' ? { picked: true, col: m.col } : {}),
      });
      continue;
    }
    if (mode === 'reached') {
      if (m.key === 'INST_FIX') {
        cols.push({ band: m.band, header: 'INST FIX (FLOORS REACHED)', key: 'INST_FIX_REACHED',
                    kind: 'num', grain: 'floor', reached: true, additive_across_rows: false });
      } else if (m.key === 'FIX_ALL') {
        cols.push({ band: m.band, header: 'FIX (ALL CATS, FLOORS REACHED)', key: 'FIX_ALL_REACHED',
                    kind: 'num', grain: 'floor', reached: true, additive_across_rows: false });
      } else if (m.key === 'FLR_BLNC') {
        cols.push({ band: m.band, header: 'FLR OCC%', key: 'FLR_OCC_PCT', kind: 'pct',
                    grain: 'floor', reached: true, additive_across_rows: false });
      }
      continue;
    }
    cols.push({ band: m.band, header: m.header, key: m.key, kind: 'num', grain: 'floor',
                context: mode === 'context', additive_across_rows: mode !== 'context' });
  }
  /* NO COUNTS AT ROW GRAIN. One row per plan row means every one of these reads 1 —
     one floor, one store, one category, one row — four columns of the digit 1 down the
     whole grid. They earn their place only where a line covers several plan rows, so
     they are emitted only there. The whole-selection row count is still on screen: the
     pager says "rows 1-1,000 of 2,43,636".

     The SQL still computes them; it is the grand total's row count and the CAT_COUNT
     merge, and dropping four aggregates from a query that already carries a hundred
     would save nothing worth the risk. */
  if (!rptIsRowGrain(levelDims)) {
    cols.push({ band: 'COUNTS', header: 'Floors', key: 'FLOOR_COUNT', kind: 'num', additive_across_rows: false });
    cols.push({ band: 'COUNTS', header: 'Stores', key: 'STORE_COUNT', kind: 'num', additive_across_rows: false });
    cols.push({ band: 'COUNTS', header: 'Cats',   key: 'CAT_COUNT',   kind: 'num', additive_across_rows: false });
    cols.push({ band: 'COUNTS', header: 'Rows',   key: 'ROW_COUNT',   kind: 'num' });
  }
  return cols;
}

/** Everything /space-plan-report-agg needs, shared with its export so the file
 *  can never disagree with the grid. */
async function runReportAgg(query, { paged }) {
  const { save_id, plan_dt, group_by = 'seg' } = query;
  if (!save_id && !plan_dt) return { status: 400, body: { error: 'save_id or plan_dt required' } };
  const levelDims = RPT_LEVELS[group_by];
  if (!levelDims) {
    return { status: 400, body: { error: `invalid group_by "${group_by}"`, valid: Object.keys(RPT_LEVELS) } };
  }

  const ctx = await resultContext(save_id, plan_dt);
  const missingDims = levelDims.filter(d => !ctx.idx.have.has(d));
  if (missingDims.length) {
    return { status: 422, body: {
      error: `This session has no ${missingDims.join(', ')} column, so it cannot be grouped that way.`,
      table: ctx.bare } };
  }
  /* ?measures= IS THE WHOLE COLUMN LIST, not a set of extras.
     ----------------------------------------------------------------------------
     One list, one place: what the picker holds is what the report shows. The nine
     fixed measures are simply what the picker starts with, so unticking one drops it
     and ticking another adds it — there is no second, privileged class of column.

     Absent, the default set stands, so every existing caller, bookmark and the review
     export keep the report they have always had. The export shares this function,
     which is how a picked column reaches the spreadsheet without the export knowing
     anything about picking. */
  /* NO ?measures= MEANS THE DEFAULT SET, not "the nine the report used to hardcode".
     The picker ticks these on first open, so the grid a planner lands on and the list
     the picker shows are the same thing — which they were not while the server reported
     one set and rendered another. */
  const asked = String(query.measures || '').split(',').map(x => x.trim()).filter(Boolean);
  const wanted = asked.length ? asked : rptDefaultCols(ctx.idx);
  const want = wanted.length ? new Set(wanted.map(x => x.toUpperCase())) : null;

  const standard = rptMeasureSet(ctx.idx, want);
  const { extras, rejected } = rptExtraMeasures(ctx.idx, wanted, standard, ctx);
  /* Whatever the measure rules could not take — a text column, or one whose value
     belongs to a floor or a store — is carried through as itself, but only at the grain
     where that is honest. Fed the columns rptExtraMeasures REJECTED, so the two cannot
     both claim the same column. */
  const { pass, rejected: passRejected } = rptPassthroughMeasures(
    ctx.idx, rejected.map(r => r.col), [...standard, ...extras], ctx, levelDims);
  const passed = new Set(pass.map(m => String(m.col).toUpperCase()));
  // A level dim is already on screen in the identity block, so asking for it is
  // satisfied, not refused. Reporting it as "not a numeric measure" was true and
  // useless — MAJ_CAT is right there, headed MAJ CAT.
  const onScreen = new Set(levelDims.map(d => String(d).toUpperCase()));
  const stillRejected = [
    ...rejected.filter(r => !passed.has(String(r.col).toUpperCase())
                         && !onScreen.has(String(r.col).toUpperCase())
                         && !passRejected.some(x => x.col === r.col)),
    ...passRejected,
  ];
  const measures = rptOrderByLayout([...standard, ...extras, ...pass], ctx);
  if (!measures.length) {
    return { status: 422, body: {
      error: asked.length
        ? 'None of the chosen columns can be summarised for this session.'
        : 'This session carries none of the report measures.',
      table: ctx.bare, rejected } };
  }

  const { scope, cat, applied, binds: fBinds, colFilters } = rptFilters(ctx.idx, query);
  const lim = clampLimit(query.limit, 500, 5000);
  const off = (Math.max(1, toInt(query.page, 1)) - 1) * lim;
  const q = buildReportSql(ctx, levelDims, measures, scope, cat, {
    offset: off, limit: lim, paged,
    sortKey: query.sort, sortDir: query.dir,
  });
  const binds = { ...ctx.sessionBinds, ...fBinds };

  // CAT_COUNT cannot come from the main query: MAJ_CAT collapses inside the
  // floor-grain inner query unless it happens to be a level dim. So count it
  // separately over the base rows and merge.
  const dimSel  = levelDims.map(d => `${rptDimExpr(ctx.idx, d)} AS ${sf.q(d)}`).join(', ');
  const dimGrp  = levelDims.map(d => rptDimExpr(ctx.idx, d)).join(', ');
  const majCat  = ctx.idx.q('MAJ_CAT');
  const catExpr = majCat ? `COUNT(DISTINCT NVL(${majCat},'(none)'))` : 'NULL';
  const distSql = `SELECT ${dimSel}, ${catExpr} AS CAT_COUNT
                   FROM ${ctx.table} WHERE 1=1${ctx.session}${scope}${cat}
                   GROUP BY ${dimGrp}`;
  const distTotalSql = `SELECT ${catExpr} AS CAT_COUNT
                        FROM ${ctx.table} WHERE 1=1${ctx.session}${scope}${cat}`;

  try {
    const [main, cnt, tot, dist, distTot] = await Promise.all([
      sf.query(q.sql, binds),
      paged ? sf.query(q.countSql, binds) : Promise.resolve([{ N: 0 }]),
      sf.query(q.totalSql, binds),
      sf.query(distSql, binds),
      sf.query(distTotalSql, binds),
    ]);

    const keyOf = r => levelDims.map(d => String(r[d.toUpperCase()] ?? '')).join('');
    const catBy = new Map(dist.map(r => [keyOf(r), r.CAT_COUNT]));
    const rows = main.map(raw => {
      const r = upKeys(raw);
      r.CAT_COUNT = catBy.get(keyOf(r)) ?? null;
      return r;
    });
    const grand = tot.length ? upKeys(tot[0]) : {};
    grand.CAT_COUNT = distTot.length ? distTot[0].CAT_COUNT : null;

    const notes = [];
    if (q.mode === 'reached') {
      notes.push('A floor spans several rows at this level, so INSTALLED FIX and FLR BLNC have no '
               + 'per-row value. The floors each row reaches are reported instead.');
    } else if (q.mode === 'context') {
      notes.push('INSTALLED FIX and FLR BLNC describe the whole floor this row sits on, not the row.');
    }
    for (const r of stillRejected) notes.push(`"${r.col}" was not added: ${r.why}.`);
    for (const m of extras.filter(m => m.agg === 'AVG')) {
      notes.push(`${m.header} is an average of the rows in each line, not a total.`);
    }
    for (const m of measures.filter(m => m.sentinel && Number(grand[`${m.key}__SENT`] || 0) > 0)) {
      notes.push(`${m.header}: ${Number(grand[`${m.key}__SENT`]).toLocaleString()} rows carry the `
               + `${m.sentinel} "no rule" placeholder and are excluded from the total.`);
    }

    return { status: 200, body: {
      ok: true, table: ctx.bare, per_save: ctx.perSave, group_by, dims: levelDims,
      mode: q.mode, columns: buildReportColumns(levelDims, measures, q.mode),
      rows, grand_total: grand,
      total: Number(cnt[0].N), page: Math.max(1, toInt(query.page, 1)), limit: lim,
      truncated: Number(cnt[0].N) > off + rows.length,
      applied_filters: applied,
      col_filters: colFilters,
      measures_available: measures.map(m => m.key),
      sort: query.sort ? { key: String(query.sort), dir: String(query.dir || 'desc').toLowerCase() } : null,
      measures_missing: RPT_MEASURES.filter(m => !measures.some(x => x.key === m.key)).map(m => m.key),
      picked: [...extras.map(m => ({ col: m.col, header: m.header, key: m.key, agg: m.agg })),
               ...pass.map(m => ({ col: m.col, header: m.header, key: m.key, agg: 'AS-IS' }))],
      picked_rejected: stillRejected,
      row_grain: rptIsRowGrain(levelDims),
      // What the picker ticks on first open, and what it is showing now — the page
      // holds ONE list and these are the two ends of it.
      default_cols: rptDefaultCols(ctx.idx),
      shown_cols: measures.map(m => m.col).filter(Boolean),
      notes,
    } };
  } catch (err) {
    console.error(`[aks-sp/report-agg] ${ctx.bare} ${group_by}: ${err.message}`);
    return { status: 500, body: { error: err.message, table: ctx.bare, group_by } };
  }
}

/** GET /space-plan-report-agg */
router.get('/space-plan-report-agg', requirePermission('aks_sp_saved:view'), asyncHandler(async (req, res) => {
  const out = await runReportAgg(req.query, { paged: true });
  res.status(out.status).json(out.body);
}));

/** The saved columns that are NOT measures — the plan row's own descriptive fields.
 *
 *  Store Name, Stat, REV DIV, REV SUB-DIV and the rest: text, so classifyMeasure refuses
 *  them and always should, because there is no such thing as SUM(Store Name). They are
 *  offered anyway, because the full table is ONE ROW PER PLAN ROW and at that grain a
 *  dimension needs no aggregation — it is the row's own value, exactly as the workbook
 *  prints it. rptPassthroughMeasures is what carries them, and it refuses them at any
 *  coarser grain.
 *
 *  The blacklist still applies: DIM_KEY, SAVE_ID and the sort scratch columns are
 *  bookkeeping, not something to read. */
function rptTextCols(idx) {
  const out = [];
  for (const col of idx.available) {
    const up = col.toUpperCase();
    if (RPT_MEASURE_BLACKLIST.has(up)) continue;
    if (NUMERY.has(String(idx.types.get(up) || '').toUpperCase())) continue;
    out.push(col);
  }
  return out;
}

/* GET /space-plan-report-distinct — the values one column's filter offers.
   ----------------------------------------------------------------------------
   Scoped to the CURRENT selection, so the list only offers values that would actually
   return rows — except for the column being asked about, which is deliberately left out
   of its own WHERE. A filter whose own values were excluded from that scope could never
   be widened once narrowed.

   Capped, and it says so: ST_CD has 497 values and MAJ_CAT 474. Sorted, so a long list
   is scannable, and searchable so it does not have to be. */
router.get('/space-plan-report-distinct', requirePermission('aks_sp_saved:view'), asyncHandler(async (req, res) => {
  const { save_id, plan_dt, col } = req.query;
  if (!save_id && !plan_dt) return res.status(400).json({ error: 'save_id or plan_dt required' });
  if (!col) return res.status(400).json({ error: 'col required' });
  const LIMIT = 300;
  try {
    const ctx = await resultContext(save_id, plan_dt);
    const real = ctx.idx.real.get(String(col).toUpperCase());
    if (!real) return res.status(400).json({ error: `not a column of this save: ${col}`, table: ctx.bare });

    // Everything EXCEPT this column's own filter.
    const others = Object.fromEntries(Object.entries(req.query)
      .filter(([k]) => !(new RegExp(`^f_${String(col).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i')).test(k)));
    const { scope, cat, binds } = rptFilters(ctx.idx, others);
    const search = String(req.query.q || '').trim();
    if (search) binds.q = `%${search}%`;

    const id = ctx.idx.q(real);
    const rows = await sf.query(`
      SELECT NVL(TO_VARCHAR(${id}), '') AS V
      FROM ${ctx.table}
      WHERE 1=1${ctx.session}${scope}${cat}
        ${search ? `AND NVL(TO_VARCHAR(${id}), '') ILIKE @q` : ''}
      GROUP BY NVL(TO_VARCHAR(${id}), '')
      ORDER BY 1
      LIMIT ${LIMIT + 1}`, { ...ctx.sessionBinds, ...binds });
    const values = rows.map(r => r.V);
    res.json({ ok: true, col: real, header: rptHeader(real),
               values: values.slice(0, LIMIT), capped: values.length > LIMIT });
  } catch (err) {
    console.error(`[aks-sp/report-distinct] ${err.message}`);
    res.status(500).json({ error: err.message });
  }
}));

/** GET /space-plan-report-fields — see section 13 for the classification rules. */
router.get('/space-plan-report-fields', requirePermission('aks_sp_saved:view'), asyncHandler(async (req, res) => {
  const { save_id, plan_dt } = req.query;
  if (!save_id && !plan_dt) return res.status(400).json({ error: 'save_id or plan_dt required' });
  try {
    const ctx = await resultContext(save_id, plan_dt);
    const { dims, measures } = reportFields(ctx);
    // The Group by rule each column would roll up under (spacePlan.js §14), so the Group by
    // dialog can label it Σ / ÷ / w-avg / 1×floor before anything is run. Additive field.
    for (const m of measures) {
      try {
        const g = groupSpec(m, ctx.idx);
        m.group_rule = GRP_EXCLUDE.has(m.col.toUpperCase()) ? 'hidden' : g.rule;
        m.nice = grpNiceHeader(m.col);
        if (g.grain) m.group_grain = g.grain;
      } catch (_) { /* label only */ }
    }
    res.json({
      ok: true, table: ctx.bare, per_save: ctx.perSave,
      dims, measures,
      groups: {
        /* HOW EACH COLUMN MUST BE AGGREGATED — the picker groups by this, because a
           planner choosing "MIN FLR-PSF ACH%" needs to know it will be averaged and not
           summed. `text` is the exception: those are not measures at all, and they are
           offered because the full table is one row per plan row, where a dimension is
           simply the row's own value. */
        row:    measures.filter(m => m.grain === 'row' && m.agg === 'SUM').map(m => m.col),
        rate:   measures.filter(m => m.agg === 'AVG').map(m => m.col),
        floor:  measures.filter(m => m.grain === 'floor').map(m => m.col),
        store:  measures.filter(m => m.grain === 'store').map(m => m.col),
        capped: measures.filter(m => m.agg === 'SUM_NO_SENTINEL').map(m => m.col),
        text:   rptTextCols(ctx.idx),
      },
    });
  } catch (err) {
    console.error(`[aks-sp/report-fields] ${err.message}`);
    res.status(500).json({ error: err.message });
  }
}));

/* ════════════════════════════════════════════════════════════════════════════
   13. CUSTOM VIEW — classifying an arbitrary saved column
   ----------------------------------------------------------------------------
   A per-save table's columns are only knowable at run time — reference columns
   embed the user's reference name — so the Custom picker cannot be a static list.
   /space-plan-report-fields probes the session and tags each column with the
   aggregation that is CORRECT for it. That tagging is the whole point: without it
   a planner picks "MIN FLR-PSF ACH%" and gets 1,432,000.
   ------------------------------------------------------------------------- */
// Floor-grain: one value per (ST_CD, FL), repeated on every category row.
const RPT_FLOOR_COLS = new Set(['INSTALLED_FIX', 'FL_AREA', 'FLR BLNC PUR', 'ST-FLR BAL',
  'ST-FLR BAL P1', 'STORE_FLOOR_BALANCE', 'MIN FIX @ FLR', 'FLR FIX-DIFF',
  'FLR BLNC P1', 'FLR BLNC P2', 'FLR BLNC P3'].map(s => s.toUpperCase()));
// Store-grain: one value per ST_CD, repeated on every floor AND category row.
const RPT_STORE_COLS = new Set(['ST_AREA', 'ST_TTL_FIX', 'NEW_FIX_ST', 'OLD_FIX_ST']);
// 9999 is the "this category has no min-max rule" placeholder.
const RPT_SENTINEL_COLS = new Map([['MAX_FIX', 9999], ['REV_MAX_FIX_1', 9999],
  ['REV_MAX_FIX_2', 9999], ['MAX FIX REV', 9999]]);
// Rates and per-unit densities. Summing them is meaningless; averaged over rows.
const RPT_RATE_COLS = new Set(['ACP', 'ASP', 'DENSITY_7FT', 'BOOK_FOLD_DENSITY', 'FINAL DENSITY',
  'PER FIX STK-PSF', 'ACC_DENSITY', 'BGT STR P1', 'BGT STR PUR'].map(s => s.toUpperCase()));
// Text, or always emitted blank by the engine, so never a measure.
const RPT_MEASURE_BLACKLIST = new Set(['DIFF', 'B&M INPUT', 'REMARKS', 'BOOK-FOLD DENSITY',
  'SORT A TO Z P1', 'SORT P2', 'SORT A TO Z P3', 'SORT', 'DIM_KEY', 'DIM_TYPE',
  'MODEL_STATUS', 'NON_GM_ST_CAT', 'MO_ST_CAT_LIST', 'PLAN_DT', 'ST_OP_DATE',
  'SAVE_ID', 'SAVED_AT', 'SAVED_BY', 'ID'].map(s => s.toUpperCase()));
// Columns offered as Custom dimensions, beyond the drill dims.
const RPT_CUSTOM_DIM_COLS = [
  ['ST_CD', 'Store', 'store'], ['ST_NM', 'Store Name', 'store'], ['STATE', 'State', 'store'],
  ['STAT', 'Store Status', 'store'], ['FL', 'Floor', 'floor'],
  ['SEG', 'SEG', 'row'], ['DIV', 'DIV', 'row'], ['REV DIV', 'REV DIV', 'row'],
  ['REV_DIV', 'REV DIV', 'row'], ['SUB_DIV', 'Sub Div', 'row'],
  ['REV SUB-DIV', 'REV Sub Div', 'row'], ['REV_SUB_DIV', 'REV Sub Div', 'row'],
  ['MAJ_CAT', 'MAJ CAT', 'row'], ['SSN', 'Season', 'row'],
  ['MAJ_CAT_ST', 'MAJ CAT ST', 'row'], ['BOOK_FOLD_CAT', 'Book-Fold Cat', 'row'],
  ['HIGH_ROI_CAT', 'High ROI Cat', 'row'], ['DIM_TYPE', 'Model Dim', 'row'],
];

/** Classify one physical column into a Custom measure spec, or null.
 *  The numeric test is against SNOWFLAKE type names (NUMBER / FLOAT / ...), not
 *  T-SQL's (decimal / money / bit / ...). Getting this wrong would offer every
 *  text column as a measure and then fail at SUM() — or worse, coerce silently. */
function classifyMeasure(name, dataType) {
  const up = name.toUpperCase();
  if (RPT_MEASURE_BLACKLIST.has(up)) return null;
  if (!NUMERY.has(String(dataType || '').toUpperCase())) return null;
  const base = { col: name, header: name, kind: 'num', grain: 'row', agg: 'SUM' };
  if (RPT_SENTINEL_COLS.has(up)) {
    return { ...base, agg: 'SUM_NO_SENTINEL', sentinel: RPT_SENTINEL_COLS.get(up) };
  }
  if (RPT_FLOOR_COLS.has(up)) return { ...base, grain: 'floor', agg: 'MAX_SUM' };
  if (RPT_STORE_COLS.has(up)) return { ...base, grain: 'store', agg: 'MAX_SUM' };
  // A trailing % is the engine's own marker for a ratio; PSF / DENSITY likewise.
  if (up.includes('%')) return { ...base, kind: 'pct', agg: 'AVG', header: `${name} (avg)` };
  if (RPT_RATE_COLS.has(up) || up.includes('PSF') || up.includes('DENSITY')) {
    return { ...base, agg: 'AVG', header: `${name} (avg)`, rate: true };
  }
  return base;
}

/** Every dimension and measure this session can serve, tagged with the correct
 *  aggregation. */
function reportFields(ctx) {
  const seenDim = new Set();
  const dims = [];
  for (const [col, header, entity] of RPT_CUSTOM_DIM_COLS) {
    const real = ctx.idx.real.get(col.toUpperCase());
    if (!real || seenDim.has(header)) continue;
    seenDim.add(header);
    dims.push({ col: real, header, entity });
  }
  const measures = [];
  for (const col of ctx.idx.available) {
    const m = classifyMeasure(col, ctx.idx.types.get(col.toUpperCase()) || '');
    if (m) measures.push(m);
  }
  return { dims, measures };
}

/** The Custom query, as a plain function returning {status, body}, so the route and
 *  its export share one implementation instead of the export re-deriving the SQL. */
async function runReportCustom(query) {
  const bad = (code, error) => ({ status: code, body: { error } });
  const { save_id, plan_dt, group_cols = '', metric_cols = '' } = query;
  if (!save_id && !plan_dt) return bad(400, 'save_id or plan_dt required');

  const ctx = await resultContext(save_id, plan_dt);
  const { dims, measures } = reportFields(ctx);
  const dimByCol = new Map(dims.map(d => [d.col.toUpperCase(), d]));
  const metByCol = new Map(measures.map(m => [m.col.toUpperCase(), m]));

  const wantDims = String(group_cols).split(',').map(s => s.trim()).filter(Boolean)
    .map(c => dimByCol.get(c.toUpperCase())).filter(Boolean);
  const wantMets = String(metric_cols).split(',').map(s => s.trim()).filter(Boolean)
    .map(c => metByCol.get(c.toUpperCase())).filter(Boolean);
  if (!wantDims.length) return bad(400, 'pick at least one grouping column');
  if (!wantMets.length) return bad(400, 'pick at least one measure (a text column cannot be one)');

  const { scope, cat, applied, binds: fBinds } = rptFilters(ctx.idx, query);
  const binds = { ...ctx.sessionBinds, ...fBinds };
  const lim = clampLimit(query.limit, 500, 5000);
  const off = (Math.max(1, toInt(query.page, 1)) - 1) * lim;

  const dimCols = wantDims.map(d => d.col);
  const grainsNeeded = ['floor', 'store'].filter(g => wantMets.some(m => m.grain === g));

  /* ── ONE DEFECT NOT CARRIED OVER ────────────────────────────────────────────
     The original appends the entity keys to the INNER grouping (ST_CD for a
     store measure, ST_CD + FL for a floor one) and then SUMs the joined entity
     value in the outer query. That is right for a FLOOR measure, whose keys are
     exactly the inner grain, so each floor contributes once. It is WRONG for a
     STORE measure whenever FL is also in the inner grouping: the store joins to
     one inner row per floor, so SUM(ST_AREA) reports the area once per floor.
     Verified live on a 6-row fixture: grouping by Store and picking ST_AREA
     alongside INSTALLED_FIX reported 10,000 for a store whose area is 5,000.

     The original's own comment identifies this exact hazard — "pick INSTALLED_FIX
     (floor) and ST_AREA (store) together and a store's area gets summed once per
     floor — 2.6x over on a real session" — and fixes it for the GRAND TOTAL with
     one query per grain, while leaving the per-ROW values wrong. So this is not a
     new rule, it is the rule the original states applied where it was missed.

     The fix keeps the stated design and extends it to the rows: entity measures
     never touch the main query. Each grain gets its own side query over
     SELECT DISTINCT (group dims, entity keys), which is the de-duplication —
     every (group, entity) pair appears exactly once, so SUM across entities in a
     group is correct, and where the group pins a single entity SUM equals that
     entity's value (which is what mode 'context' means). Results are merged by
     the dim tuple in Node, the same pattern runReportAgg already uses for
     CAT_COUNT.
     Consequence for the main query: it groups by the chosen dims ONLY, so the row
     measures are also free of the duplication.
     ------------------------------------------------------------------------- */
  const innerDims = [...dimCols];

  // Parameterised by its grouping dims, because the GRAND TOTAL needs the same
  // measure list over a different grouping.
  const innerFor = dims => {
    const sel = dims.map(c => `${rptDimExpr(ctx.idx, c)} AS ${sf.q(c)}`);
    sel.push('COUNT(*) AS ROW_CNT');
    for (const m of wantMets) {
      if (m.grain !== 'row') continue;
      const c = sf.q(m.col);
      if (m.agg === 'SUM_NO_SENTINEL') {
        sel.push(`SUM(CASE WHEN NVL(${c},0) >= ${m.sentinel} THEN 0 ELSE NVL(${c},0) END) AS ${c}`);
        sel.push(`SUM(CASE WHEN NVL(${c},0) >= ${m.sentinel} THEN 1 ELSE 0 END) AS ${sf.q(m.col + '__SENT')}`);
      } else if (m.agg === 'AVG') {
        // A TRUE row-level average: carry the sum and the non-null count, then
        // divide once at the top. Averaging the inner averages would weight every
        // group equally regardless of size.
        sel.push(`SUM(CASE WHEN ${c} IS NULL THEN 0 ELSE ${c} END) AS ${sf.q(m.col + '__S')}`);
        sel.push(`SUM(CASE WHEN ${c} IS NULL THEN 0 ELSE 1 END) AS ${sf.q(m.col + '__N')}`);
      } else {
        sel.push(`SUM(NVL(${c},0)) AS ${c}`);
      }
    }
    return `SELECT ${sel.join(', ')}
            FROM ${ctx.table} WHERE 1=1${ctx.session}${scope}${cat}
            GROUP BY ${dims.map(c => rptDimExpr(ctx.idx, c)).join(', ')}`;
  };
  const inner = innerFor(innerDims);

  // Entity subqueries: scope filters only, so an entity's own value never moves
  // with a category drill.
  const entitySub = grain => {
    const keys = RPT_ENTITY_DIMS[grain];
    const sel = keys.map(k => `${rptDimExpr(ctx.idx, k)} AS ${k}`);
    for (const m of wantMets.filter(x => x.grain === grain)) {
      sel.push(m.col.toUpperCase() === 'INSTALLED_FIX'
        ? `${rptInstExpr(ctx.idx, m.col)} AS ${sf.q(m.col)}`
        : `MAX(NVL(${sf.q(m.col)},0)) AS ${sf.q(m.col)}`);
    }
    return `SELECT ${sel.join(', ')} FROM ${ctx.table}
            WHERE 1=1${ctx.session}${scope} GROUP BY ${keys.map(k => rptDimExpr(ctx.idx, k)).join(', ')}`;
  };
  /** SELECT DISTINCT (group dims, entity keys) — the de-duplication described
   *  above. Keys are aliased K_<name> so a key that is ALSO a group dim does not
   *  collide with itself. */
  const entityPairs = grain => {
    const keys = RPT_ENTITY_DIMS[grain];
    const sel = [
      ...dimCols.map(c => `${rptDimExpr(ctx.idx, c)} AS ${sf.q(c)}`),
      ...keys.map(k => `${rptDimExpr(ctx.idx, k)} AS K_${k}`),
    ];
    return `SELECT DISTINCT ${sel.join(', ')}
            FROM ${ctx.table} WHERE 1=1${ctx.session}${scope}${cat}`;
  };

  /** One side query per entity grain: the group dims plus that grain's measures,
   *  each summed once per distinct entity in the group. `withDims=false` drops the
   *  grouping entirely and produces the grand total for that grain. */
  const entityQuery = (grain, withDims) => {
    const keys = RPT_ENTITY_DIMS[grain];
    const mets = wantMets.filter(m => m.grain === grain);
    const on = keys.map(k => `e.${k} = d.K_${k}`).join(' AND ');
    const sel = mets.map(m => {
      // A 'reached' column gets its own alias so the footer lines up with the
      // header, exactly as the original does.
      const mode = grainFor(m, dimCols.map(x => x.toUpperCase()));
      const alias = mode === 'reached' ? sf.q(m.col + '__REACHED') : sf.q(m.col);
      return `SUM(e.${sf.q(m.col)}) AS ${alias}`;
    });
    const dims = withDims ? dimCols.map(c => `d.${sf.q(c)}`) : [];
    const src = withDims ? entityPairs(grain)
      : `SELECT DISTINCT ${keys.map(k => `${rptDimExpr(ctx.idx, k)} AS K_${k}`).join(', ')}
         FROM ${ctx.table} WHERE 1=1${ctx.session}${scope}${cat}`;
    return `SELECT ${[...dims, ...sel].join(', ')}
            FROM ( ${src} ) d
            LEFT JOIN ( ${entitySub(grain)} ) e ON ${on}
            ${withDims ? `GROUP BY ${dims.join(', ')}` : ''}`;
  };

  const outSel = dimCols.map(c => `f.${sf.q(c)}`);
  const cols = wantDims.map(d => ({ band: 'GROUP BY', header: d.header, key: d.col, kind: 'id' }));
  const notes = [];
  for (const m of wantMets) {
    const c = sf.q(m.col);
    if (m.grain === 'row') {
      if (m.agg === 'AVG') {
        outSel.push(`CASE WHEN SUM(f.${sf.q(m.col + '__N')}) > 0 `
                  + `THEN SUM(f.${sf.q(m.col + '__S')}) / SUM(f.${sf.q(m.col + '__N')}) ELSE NULL END AS ${c}`);
      } else {
        outSel.push(`SUM(f.${c}) AS ${c}`);
        if (m.agg === 'SUM_NO_SENTINEL') outSel.push(`SUM(f.${sf.q(m.col + '__SENT')}) AS ${sf.q(m.col + '__SENT')}`);
      }
      cols.push({ band: m.agg === 'AVG' ? 'RATES' : 'MEASURES', header: m.header, key: m.col,
                  kind: m.kind, grain: 'row', agg: m.agg });
      continue;
    }
    // Entity measures are NOT selected here — they come from the per-grain side
    // query. Only their column contract is decided at this point.
    const mode = grainFor(m, dimCols.map(x => x.toUpperCase()));
    if (mode === 'reached') {
      cols.push({ band: m.grain === 'floor' ? 'FLOOR CAPACITY' : 'STORE',
                  header: `${m.header} (${m.grain}s reached)`, key: `${m.col}__REACHED`,
                  kind: m.kind, grain: m.grain, reached: true, additive_across_rows: false });
      notes.push(`${m.col} belongs to a ${m.grain}, which spans several rows at this grouping — the `
               + `${m.grain}s each row reaches are totalled instead of a per-row figure.`);
    } else {
      cols.push({ band: m.grain === 'floor' ? 'FLOOR CAPACITY' : 'STORE', header: m.header,
                  key: m.col, kind: m.kind, grain: m.grain, context: mode === 'context',
                  additive_across_rows: mode !== 'context' });
      if (mode === 'context') notes.push(`${m.col} describes the whole ${m.grain} this row sits on, not the row.`);
    }
  }
  outSel.push('SUM(f.ROW_CNT) AS ROW_COUNT');
  cols.push({ band: 'COUNTS', header: 'Rows', key: 'ROW_COUNT', kind: 'num' });

  const grp = dimCols.map(c => `f.${sf.q(c)}`).join(', ');
  const sqlText = `
    SELECT ${outSel.join(', ')}
    FROM ( ${inner} ) f
    GROUP BY ${grp}
    ORDER BY ${grp}
    LIMIT ${lim} OFFSET ${off}`;
  const countSql = `SELECT COUNT(*) AS N FROM ( SELECT ${grp} FROM ( ${inner} ) f GROUP BY ${grp} ) x`;

  // GRAND TOTAL — ONE QUERY PER GRAIN, not one for everything. Each entity measure
  // must be de-duplicated at ITS OWN entity. A single total grouped at the finest
  // grain present is wrong the moment two grains are mixed: pick INSTALLED_FIX
  // (floor) and ST_AREA (store) together and a store's area gets summed once per
  // floor — 2.6x over on a real session.
  const totalQueries = [];
  const rowSel = wantMets.filter(m => m.grain === 'row').flatMap(m => {
    const c = sf.q(m.col);
    return m.agg === 'AVG'
      ? [`CASE WHEN SUM(f.${sf.q(m.col + '__N')}) > 0 `
         + `THEN SUM(f.${sf.q(m.col + '__S')}) / SUM(f.${sf.q(m.col + '__N')}) ELSE NULL END AS ${c}`]
      : m.agg === 'SUM_NO_SENTINEL'
        ? [`SUM(f.${c}) AS ${c}`, `SUM(f.${sf.q(m.col + '__SENT')}) AS ${sf.q(m.col + '__SENT')}`]
        : [`SUM(f.${c}) AS ${c}`];
  });
  totalQueries.push(`SELECT ${[...rowSel, 'SUM(f.ROW_CNT) AS ROW_COUNT'].join(', ')}
                     FROM ( ${innerFor(dimCols)} ) f`);
  for (const g of grainsNeeded) totalQueries.push(entityQuery(g, false));

  try {
    const [main, cnt, ...rest] = await Promise.all([
      sf.query(sqlText, binds),
      sf.query(countSql, binds),
      ...totalQueries.map(t => sf.query(t, binds)),
      ...grainsNeeded.map(g => sf.query(entityQuery(g, true), binds)),
    ]);
    const totParts  = rest.slice(0, totalQueries.length);
    const sideParts = rest.slice(totalQueries.length);

    // Merge the per-grain side results onto the paged rows by the dim tuple. Rows
    // the side query did not produce keep NULL for that measure, which reads as
    // "no entity value" rather than 0.
    const keyOf = r => dimCols.map(c => String(r[c.toUpperCase()] ?? '')).join('');
    const rows = main.map(upKeys);
    const byKey = new Map(rows.map(r => [keyOf(r), r]));
    for (const side of sideParts) {
      for (const raw of side) {
        const s = upKeys(raw);
        const target = byKey.get(keyOf(s));
        if (!target) continue;
        for (const [k, v] of Object.entries(s)) {
          if (!dimCols.some(c => c.toUpperCase() === k)) target[k] = v;
        }
      }
    }
    // A 'reached' entity measure keeps a NULL under its own name, so the client can
    // tell "not applicable at this grouping" from "not present in this session".
    for (const m of wantMets.filter(x => x.grain !== 'row')) {
      if (grainFor(m, dimCols.map(x => x.toUpperCase())) !== 'reached') continue;
      for (const r of rows) if (!(m.col.toUpperCase() in r)) r[m.col.toUpperCase()] = null;
    }

    const grand = Object.assign({}, ...totParts.map(p => (p[0] ? upKeys(p[0]) : {})));
    return { status: 200, body: {
      ok: true, table: ctx.bare, per_save: ctx.perSave,
      group_cols: dimCols, metric_cols: wantMets.map(m => m.col),
      columns: cols,
      rows,
      grand_total: grand,
      total: Number(cnt[0].N), page: Math.max(1, toInt(query.page, 1)), limit: lim,
      truncated: Number(cnt[0].N) > off + main.length,
      applied_filters: applied,
      notes: [...new Set(notes)],
    } };
  } catch (err) {
    console.error(`[aks-sp/report-custom] ${ctx.bare}: ${err.message}`);
    return { status: 500, body: { error: err.message, table: ctx.bare } };
  }
}

/** GET /space-plan-report-custom */
router.get('/space-plan-report-custom', requirePermission('aks_sp_saved:view'), asyncHandler(async (req, res) => {
  const out = await runReportCustom(req.query);
  res.status(out.status).json(out.body);
}));

/* ════════════════════════════════════════════════════════════════════════════
   14. GROUP BY WITH SUBTOTALS — SP Report's "Group by" (FL, REV DIV, …)
   ----------------------------------------------------------------------------
   The planner picks the grouping columns in order; the answer is the flat table a
   pivot gives in tabular form: one row per finest group, a subtotal row after each
   group at every level above, and a grand total. What makes it worth having is that
   EVERY column rolls up the way its meaning demands — decided per column from the
   engine's own formulas (aks_space_plan_compute.attach_compare_refs,
   space_plan_compute.attach_derived_columns), not from its name alone:

     sum        fixtures, quantities, values                        Σ rows
     sum_ns     MAX FIX family                                     Σ, 9999 excluded
     entity     floor / store values repeated down their rows      once per floor/store
     ratio      GM V% = GM V ÷ Sale V, GP PSF = GM V ÷ Rev Area      Σnum ÷ Σden
     share      Fix / Sale / AutoFix Cont%                          Σ ÷ the level above
     flr_ratio  St Flr GP PSF = floor GM V ÷ floor Rev Area          per floor, recomputed
     ach        Flr GP PSF ACH% = GP PSF ÷ MAX(3, St Flr × MIN ACH%)  recomputed
     wavg       densities, APF, PSF, bands, CONS% …                 weighted average
     avg        a rate with no weight column on this save           plain average

   THE ADDITIVE PARTS ARE QUERIED, THE RATIOS ARE DERIVED. SQL returns only sums
   (Σx, Σw·x, Σw, counts) at the finest grouping; subtotals add those leaf parts up
   in Node and every ratio and share is derived from the parts at its own level — so
   a subtotal's GM V% is its own ΣGM V ÷ ΣSale V, never an average of its children.
   The one thing that does NOT add up across groups is an entity value (a floor that
   spans three REV DIVs must still count once in its FL subtotal), so entity parts get
   one side query per level, de-duplicated by SELECT DISTINCT (group dims, entity
   keys) exactly as runReportCustom does.

   SHARES ARE OF THE PARENT. A leaf's Sale Cont% is its sale ÷ its subtotal's sale,
   a subtotal's is ÷ the level above, the grand total is 100% — so every block adds to
   100%, which is how the engine itself defines contribution (within the floor).
   ------------------------------------------------------------------------- */
const GRP_MAX_LEAVES = 20000;
const GRP_WEIGHT_FIX = ['FINAL FIX WITH INC (PUR)', 'FINAL_FIX_WITH_INC'];
const GRP_WEIGHT_QTY = ['FINAL DISP QTY', 'FINAL_DISP_QTY'];
const GRP_RATE_EXTRA = new Set(['APF']);
// Never shown under Group by (the plain table keeps them). FINAL DENSITY is a per-category
// master switch (normal vs book-fold density), and planners asked for it not to appear
// once rows are grouped.
const GRP_EXCLUDE = new Set(['FINAL DENSITY']);

/** A planner's name for a column: the saved-plan export's own header where it has one
 *  (NAT_MODEL_VAL -> INPUT NAT MODEL, STORE_FINAL_ROFF_MODEL -> ST-NAT MODEL), otherwise the
 *  physical name with underscores as spaces. Physical names that are already readable
 *  ("BGT SALE OCT-26 Fix", "FINAL ALGO FIX") are kept as they are. */
let _grpHeaderMap = null;
function grpNiceHeader(col) {
  if (!_grpHeaderMap) _grpHeaderMap = new Map(SAVED_SUMMARY_COLS.map(([k, h]) => [k.toUpperCase(), h]));
  const known = _grpHeaderMap.get(String(col).toUpperCase());
  if (known) return known;
  return /_/.test(col) && !/s/.test(col) ? col.replace(/_/g, ' ') : col;
}
// Reference-block suffixes, LONGEST / most specific first: " Ref GM V%" also ends in
// " GM V%", and " St Flr GP PSF" also ends in " GP PSF".
const GRP_REF_SUFFIX = [
  { sfx: ' Flr GP PSF ACH%', rule: 'ach' },
  { sfx: ' St Flr GP PSF',   rule: 'flr_ratio' },
  { sfx: ' AutoFix Cont%',   rule: 'share', base: ' Algo(FIN) (AutoFix)' },
  { sfx: ' Ref GM V%',       rule: 'wavg_ref' },
  { sfx: ' Fix Cont%',       rule: 'share', base: ' Fix' },
  { sfx: ' Sale Cont%',      rule: 'share', base: ' Sale V (avg)' },
  { sfx: ' GM V%',           rule: 'ratio', num: ' GM V (avg)', den: ' Sale V (avg)' },
  { sfx: ' GP PSF',          rule: 'ratio', num: ' GM V (avg)', den: ' Rev Area' },
];

/** How one classified measure rolls up under Group By. Falls back to the next safest
 *  rule when a component column is missing on this save, never to a wrong SUM. */
function groupSpec(m, idx) {
  const realOf = n => idx.real.get(String(n).toUpperCase()) || null;
  const pickAlt = alts => alts.map(realOf).find(Boolean) || null;
  const col = m.col;
  const kind = col.includes('%') ? 'pct' : 'num';
  const base = { col, header: col, kind };
  if (m.grain === 'floor' || m.grain === 'store') return { ...base, rule: 'entity', grain: m.grain };
  if (m.agg === 'SUM_NO_SENTINEL') return { ...base, rule: 'sum_ns', sentinel: m.sentinel };
  const fixW = pickAlt(GRP_WEIGHT_FIX);
  const up = col.toUpperCase();
  for (const r of GRP_REF_SUFFIX) {
    if (!up.endsWith(r.sfx.toUpperCase())) continue;
    const prefix = col.slice(0, col.length - r.sfx.length);
    if (r.rule === 'ratio') {
      const num = realOf(prefix + r.num), den = realOf(prefix + r.den);
      if (num && den) return { ...base, rule: 'ratio', num, den };
    } else if (r.rule === 'share') {
      const b = realOf(prefix + r.base);
      if (b) return { ...base, rule: 'share', share: b };
    } else if (r.rule === 'flr_ratio' || r.rule === 'ach') {
      const gm = realOf(prefix + ' GM V (avg)'), area = realOf(prefix + ' Rev Area');
      if (gm && area) {
        if (r.rule === 'flr_ratio') return { ...base, rule: 'flr_ratio', gm, area };
        return { ...base, rule: 'ach', gm, area, mfa: realOf('MIN FLR-PSF ACH%'), w: fixW };
      }
    } else if (r.rule === 'wavg_ref') {
      const w = realOf(prefix + ' Sale V (avg)');
      if (w) return { ...base, rule: 'wavg', w };
    }
    break;   // a reference column whose parts are missing: treat like any other rate
  }
  // APF (area per fixture) is a rate the shared classifier counts as a plain value — at
  // plan grain the two read the same, but summed under a grouping it is meaningless.
  if (m.agg === 'AVG' || GRP_RATE_EXTRA.has(up)) {
    // Prices are per unit, so weighted by the units displayed; every other rate here
    // (densities, APF, PSF, ACH / CONS bands, MODEL %, STR) is per fixture.
    const w = /^(ACP|ASP)$/i.test(col) ? pickAlt(GRP_WEIGHT_QTY) : fixW;
    return w ? { ...base, rule: 'wavg', w } : { ...base, rule: 'avg' };
  }
  return { ...base, rule: 'sum' };
}

const GRP_RULE_TEXT = (s) => ({
  sum:       'Σ Sum of the rows',
  sum_ns:    'Σ Sum, excluding the 9999 "no rule" placeholder (its rows are counted)',
  entity:    `Counted once per ${s.grain}, then summed — a ${s.grain} value repeats on every row of that ${s.grain}`,
  ratio:     `Recomputed bottom-up: Σ ${s.num} ÷ Σ ${s.den}`,
  share:     `Share of the level above: Σ ${s.share} ÷ the parent's Σ ${s.share}`,
  flr_ratio: 'Recomputed per floor: Σ floor GM V ÷ Σ floor Rev Area, over the floors in this group',
  ach:       'Recomputed: GP PSF ÷ MAX(3, St Flr GP PSF × MIN FLR-PSF ACH%)',
  wavg:      `Weighted average by ${s.w}`,
  avg:       'Average of the rows (no weight column on this save)',
}[s.rule] || '');

async function runReportGroup(query) {
  const bad = (code, error) => ({ status: code, body: { error } });
  const { save_id, plan_dt, group_cols = '', metric_cols = '' } = query;
  // Cont% base: "parent" (each block adds to 100% — what the subtotal rows read against) or
  // "total" (every row against the TOTAL — what the page sends when subtotals are hidden,
  // so the rows on screen add to 100% instead of each reading 100% of an unseen parent).
  const shareOfTotal = String(query.share_base || '').toLowerCase() === 'total';
  if (!save_id && !plan_dt) return bad(400, 'save_id or plan_dt required');

  const ctx = await resultContext(save_id, plan_dt);
  const { dims, measures } = reportFields(ctx);
  const dimByCol = new Map(dims.map(d => [d.col.toUpperCase(), d]));
  const metByCol = new Map(measures.map(m => [m.col.toUpperCase(), m]));
  const seen = new Set();
  const wantDims = String(group_cols).split(',').map(s => s.trim()).filter(Boolean)
    .map(c => dimByCol.get(c.toUpperCase())).filter(d => d && !seen.has(d.col) && seen.add(d.col));
  const specs = String(metric_cols).split(',').map(s => s.trim()).filter(Boolean)
    .map(c => metByCol.get(c.toUpperCase())).filter(Boolean)
    .filter(m => !GRP_EXCLUDE.has(m.col.toUpperCase()))
    .map(m => groupSpec(m, ctx.idx));
  if (!wantDims.length) return bad(400, 'pick at least one Group by column');
  if (!specs.length) return bad(400, 'pick at least one numeric column to show');

  const { scope, cat, applied, binds: fBinds } = rptFilters(ctx.idx, query);
  const binds = { ...ctx.sessionBinds, ...fBinds };
  const dimCols = wantDims.map(d => d.col);
  const n = dimCols.length;
  const dimSql = c => rptDimExpr(ctx.idx, c);

  // ── Additive parts, keyed so a column used twice (a weight, a numerator) is
  //    summed once. Aliases are generated: physical names carry %, spaces, brackets.
  const parts = new Map();                 // logical key -> { alias, sql }
  const part = (key, sql) => {
    if (!parts.has(key)) parts.set(key, { alias: `P${parts.size}`, sql });
    return parts.get(key).alias;
  };
  const q = c => sf.q(c);
  const S   = c => part(`s:${c}`,  `SUM(NVL(${q(c)},0))`);
  const CNT = c => part(`n:${c}`,  `COUNT(${q(c)})`);
  const WX  = (x, w) => part(`wx:${x}:${w}`, `SUM(CASE WHEN ${q(x)} IS NULL THEN 0 ELSE NVL(${q(w)},0) * ${q(x)} END)`);
  const WS  = (x, w) => part(`ws:${x}:${w}`, `SUM(CASE WHEN ${q(x)} IS NULL THEN 0 ELSE NVL(${q(w)},0) END)`);
  for (const s of specs) {
    if (s.rule === 'sum') s.p = { v: S(s.col) };
    else if (s.rule === 'sum_ns') {
      const c = q(s.col);
      s.p = { v: part(`ns:${s.col}`, `SUM(CASE WHEN NVL(${c},0) >= ${s.sentinel} THEN 0 ELSE NVL(${c},0) END)`),
              k: part(`nk:${s.col}`, `SUM(CASE WHEN NVL(${c},0) >= ${s.sentinel} THEN 1 ELSE 0 END)`) };
    } else if (s.rule === 'ratio') s.p = { num: S(s.num), den: S(s.den) };
    else if (s.rule === 'share') s.p = { v: S(s.share) };
    else if (s.rule === 'wavg') s.p = { wx: WX(s.col, s.w), ws: WS(s.col, s.w), sx: S(s.col), n: CNT(s.col) };
    else if (s.rule === 'avg') s.p = { sx: S(s.col), n: CNT(s.col) };
    else if (s.rule === 'ach') {
      s.p = { gm: S(s.gm), area: S(s.area) };
      if (s.mfa) Object.assign(s.p, s.w ? { mwx: WX(s.mfa, s.w), mws: WS(s.mfa, s.w) } : {}, { msx: S(s.mfa), mn: CNT(s.mfa) });
    }
  }

  const leafSql = `
    SELECT ${[...dimCols.map(c => `${dimSql(c)} AS ${q(c)}`), 'COUNT(*) AS ROW_CNT',
              ...[...parts.values()].map(p => `${p.sql} AS ${p.alias}`)].join(', ')}
    FROM ${ctx.table} WHERE 1=1${ctx.session}${scope}${cat}
    GROUP BY ${dimCols.map(dimSql).join(', ')}
    ORDER BY ${dimCols.map(dimSql).join(', ')}
    LIMIT ${GRP_MAX_LEAVES + 1}`;

  // ── Entity parts: per entity grain, one value per entity (MAX of a repeated value;
  //    INSTALLED_FIX through rptInstExpr so floor NA counts 0; floor GM V / Rev Area
  //    SUMMED over the whole floor for St Flr GP PSF), then summed once per distinct
  //    entity in each group. Scope filters only inside the entity, so an entity's own
  //    value never moves with a category filter — the runReportCustom rule.
  const ent = { floor: [], store: [] };    // [{ alias, sql }]
  const entAlias = new Map();
  const entPart = (grain, key, sql) => {
    if (!entAlias.has(key)) { const a = `E${entAlias.size}`; entAlias.set(key, a); ent[grain].push({ alias: a, sql }); }
    return entAlias.get(key);
  };
  for (const s of specs) {
    if (s.rule === 'entity') {
      s.e = { v: entPart(s.grain, `e:${s.col}`, s.col.toUpperCase() === 'INSTALLED_FIX'
        ? rptInstExpr(ctx.idx, s.col) : `MAX(NVL(${q(s.col)},0))`) };
    } else if (s.rule === 'flr_ratio' || s.rule === 'ach') {
      s.e = { fg: entPart('floor', `fg:${s.gm}`, `SUM(NVL(${q(s.gm)},0))`),
              fa: entPart('floor', `fa:${s.area}`, `SUM(NVL(${q(s.area)},0))`) };
    }
  }
  const entityQuery = (grain, levelDims) => {
    const keys = RPT_ENTITY_DIMS[grain];
    const sub = `SELECT ${[...keys.map(k => `${dimSql(k)} AS ${k}`), ...ent[grain].map(e => `${e.sql} AS ${e.alias}`)].join(', ')}
                 FROM ${ctx.table} WHERE 1=1${ctx.session}${scope}
                 GROUP BY ${keys.map(dimSql).join(', ')}`;
    const pairs = `SELECT DISTINCT ${[...levelDims.map(c => `${dimSql(c)} AS ${q(c)}`), ...keys.map(k => `${dimSql(k)} AS K_${k}`)].join(', ')}
                   FROM ${ctx.table} WHERE 1=1${ctx.session}${scope}${cat}`;
    const dsel = levelDims.map(c => `d.${q(c)}`);
    return `SELECT ${[...dsel, ...ent[grain].map(e => `SUM(e.${e.alias}) AS ${e.alias}`)].join(', ')}
            FROM ( ${pairs} ) d LEFT JOIN ( ${sub} ) e ON ${keys.map(k => `e.${k} = d.K_${k}`).join(' AND ')}
            ${dsel.length ? `GROUP BY ${dsel.join(', ')}` : ''}`;
  };
  const grains = ['floor', 'store'].filter(g => ent[g].length);
  const entJobs = [];                        // { level, grain, sql }
  for (let k = 0; k <= n; k++) for (const g of grains) entJobs.push({ level: k, grain: g, sql: entityQuery(g, dimCols.slice(0, k)) });

  let leafRaw, entRes;
  try {
    [leafRaw, ...entRes] = await Promise.all([sf.query(leafSql, binds), ...entJobs.map(j => sf.query(j.sql, binds))]);
  } catch (err) {
    console.error(`[aks-sp/report-group] ${ctx.bare}: ${err.message}`);
    return { status: 500, body: { error: err.message, table: ctx.bare } };
  }
  if (leafRaw.length > GRP_MAX_LEAVES) {
    return bad(413, `More than ${GRP_MAX_LEAVES.toLocaleString('en-IN')} groups at this grouping — `
      + 'use fewer Group by columns or filter the plan first.');
  }

  // ── Roll the leaf parts up to every level. Keys use a separator no value contains.
  const SEP = '\u0001';
  const leaves = leafRaw.map(upKeys);
  const U = dimCols.map(c => c.toUpperCase());
  const keyAt = (r, k) => U.slice(0, k).map(d => String(r[d] ?? '')).join(SEP);
  const aliases = [...parts.values()].map(p => p.alias);
  const levelParts = Array.from({ length: n }, () => new Map());   // k = 0..n-1
  for (const r of leaves) {
    for (let k = 0; k < n; k++) {
      const key = keyAt(r, k);
      let acc = levelParts[k].get(key);
      if (!acc) { acc = { ROW_CNT: 0 }; for (const a of aliases) acc[a] = 0; levelParts[k].set(key, acc); }
      acc.ROW_CNT += Number(r.ROW_CNT) || 0;
      for (const a of aliases) acc[a] += Number(r[a]) || 0;
    }
  }
  const entAt = Array.from({ length: n + 1 }, () => new Map());     // k -> key -> {E…}
  entJobs.forEach((j, i) => {
    for (const raw of entRes[i]) {
      const r = upKeys(raw);
      const key = keyAt(r, j.level);
      entAt[j.level].set(key, { ...(entAt[j.level].get(key) || {}), ...r });
    }
  });

  const num = v => (v == null ? 0 : Number(v) || 0);
  const div = (a, b) => (b ? a / b : null);
  // Rounded for the wire: a fraction keeps 6 places (0.329104 -> 32.9%), anything else
  // 4. Full float precision was most of a 38 MB response at Store -> FL -> REV DIV.
  const round = (v, kind) => (v == null || !Number.isFinite(v) ? null
    : (kind === 'pct' ? Math.round(v * 1e6) / 1e6 : Math.round(v * 1e4) / 1e4));
  /* COMPACT ROWS. values[] is aligned with columns[] instead of being an object keyed by
     physical name: 154 names like "BGT SSN AVG ( SEP-OCT-26) Flr GP PSF ACH%" repeated on
     11,000 rows was the other half of the size. sent[] (same alignment) carries the
     9999-placeholder count of a sum_ns column, null elsewhere — omitted when all null. */
  /* WHERE A FLOOR / STORE VALUE MAY APPEAR. A row grouped at level k is described by
     the first k Group-by columns. A floor value (INSTALLED_FIX, FLR BLNC …) is honest on
     that row only if the row is whole floors: either nothing in its grouping cuts below
     a floor (Store, State, Stat — the floors partition the row, so summing them once is
     exact), or the grouping pins ONE floor (ST_CD and FL both present). A row cut by
     REV DIV / DIV / SEG / MAJ CAT without Floor shares each floor with its siblings, so
     "MENS = floors 0 + 1" double-counts floor 1 against LADIES — it is left blank. A
     store value follows the same rule one level up. */
  const dimEntity = wantDims.map(d => d.entity);
  const dimUp = dimCols.map(c => c.toUpperCase());
  const entityShown = (grain, k) => {
    const ents = dimEntity.slice(0, k), ds = dimUp.slice(0, k);
    const cuts = grain === 'floor' ? ents.includes('row') : ents.some(e => e === 'row' || e === 'floor');
    const pins = grain === 'floor' ? (ds.includes('ST_CD') && ds.includes('FL')) : ds.includes('ST_CD');
    return !cuts || pins;
  };
  const valuesFor = (P, E, parentP, k) => {
    const o = valuesObj(P, E, parentP);
    for (const s of specs) if (s.rule === 'entity' && !entityShown(s.grain, k)) o[s.col] = null;
    const values = specs.map(s => round(o[s.col], s.kind));
    const sent = specs.map(s => (s.rule === 'sum_ns' ? o[`${s.col}__SENT`] : null));
    return sent.some(x => x) ? { values, sent } : { values };
  };
  const valuesObj = (P, E, parentP) => {
    const out = {};
    for (const s of specs) {
      const p = s.p || {}, e = s.e || {};
      let v = null;
      switch (s.rule) {
        case 'sum':    v = num(P[p.v]); break;
        case 'sum_ns': v = num(P[p.v]); out[`${s.col}__SENT`] = num(P[p.k]); break;
        case 'ratio':  v = div(num(P[p.num]), num(P[p.den])); break;
        case 'share':  v = parentP ? div(num(P[p.v]), num(parentP[p.v])) : (num(P[p.v]) ? 1 : null); break;
        case 'wavg':   v = num(P[p.ws]) ? num(P[p.wx]) / num(P[p.ws]) : div(num(P[p.sx]), num(P[p.n])); break;
        case 'avg':    v = div(num(P[p.sx]), num(P[p.n])); break;
        case 'entity': v = E && E[e.v] != null ? num(E[e.v]) : null; break;
        case 'flr_ratio': v = E ? div(num(E[e.fg]), num(E[e.fa])) : null; break;
        case 'ach': {
          const gp = num(P[p.area]) ? num(P[p.gm]) / num(P[p.area]) : 0;
          const st = E ? (div(num(E[e.fg]), num(E[e.fa])) || 0) : 0;
          const mfa = p.mws && num(P[p.mws]) ? num(P[p.mwx]) / num(P[p.mws])
            : (p.mn ? (div(num(P[p.msx]), num(P[p.mn])) ?? 1) : 1);
          v = gp / Math.max(3, st * mfa);
          break;
        }
        default: v = null;
      }
      out[s.col] = v;
    }
    return out;
  };

  // ── Flatten: leaves in order, a subtotal after each group closes, deepest first.
  //    dims[] is aligned with group_cols (a subtotal at level k carries the first k).
  const rows = [];
  const subtotal = (k, ref) => {
    const key = keyAt(ref, k);
    const P = levelParts[k].get(key);
    const parent = k > 0 ? (shareOfTotal ? levelParts[0].get('') : levelParts[k - 1].get(keyAt(ref, k - 1))) : null;
    rows.push({ type: 'subtotal', level: k, dims: U.slice(0, k).map(d => ref[d]),
                count: P.ROW_CNT, ...valuesFor(P, entAt[k].get(key), parent, k) });
  };
  let prev = null;
  for (const r of leaves) {
    if (prev) {
      let j;
      for (let k = 1; k < n; k++) if (keyAt(r, k) !== keyAt(prev, k)) { j = k; break; }
      if (j !== undefined) for (let k = n - 1; k >= j; k--) subtotal(k, prev);
    }
    const parent = shareOfTotal ? levelParts[0].get('') : levelParts[n - 1].get(keyAt(r, n - 1));
    rows.push({ type: 'leaf', level: n, dims: U.map(d => r[d]),
                count: Number(r.ROW_CNT) || 0, ...valuesFor(r, entAt[n].get(keyAt(r, n)), parent, n) });
    prev = r;
  }
  if (prev) for (let k = n - 1; k >= 1; k--) subtotal(k, prev);
  const gP = levelParts[0].get('') || { ROW_CNT: 0 };
  const grand = { type: 'grand', level: 0, dims: [], count: gP.ROW_CNT, ...valuesFor(gP, entAt[0].get(''), null, 0) };

  return { status: 200, body: {
    ok: true, table: ctx.bare, per_save: ctx.perSave,
    group_cols: wantDims.map(d => ({ col: d.col, header: d.header })),
    columns: specs.map(s => ({ key: s.col, header: grpNiceHeader(s.col), kind: s.kind, rule: s.rule, grain: s.grain || null,
                               rule_text: GRP_RULE_TEXT(s) })),
    rows, grand_total: grand, leaves: leaves.length,
    applied_filters: applied,
  } };
}

/** GET /space-plan-report-group — Group by with subtotal rows (section 14). */
router.get('/space-plan-report-group', requirePermission('aks_sp_saved:view'), asyncHandler(async (req, res) => {
  const out = await runReportGroup(req.query);
  /* GZIPPED HERE, not by a global compression middleware: nothing in this stack
     compresses, and a blanket one would also sit on the streamed file downloads. A
     grouped result is repetitive JSON that shrinks ~10x, and the browser and both
     proxies pass Content-Encoding through untouched. */
  if (/\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) {
    const buf = require('zlib').gzipSync(Buffer.from(JSON.stringify(out.body)), { level: 4 });
    res.status(out.status).set({ 'Content-Type': 'application/json; charset=utf-8',
                                 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' });
    return res.end(buf);
  }
  res.status(out.status).json(out.body);
}));

/* ── Report exports ────────────────────────────────────────────────────────
   Full-table scans, so capped at two at a time exactly as the original caps them
   — the Sale Plan exports have had that cap for a while and spacePlan.js
   originally lacked it.
   ------------------------------------------------------------------------- */
let _rptExports = 0;
const RPT_MAX_EXPORTS = 2;
const exportBusy = res => res.status(503).json({
  error: 'Two report exports are already running. Try again shortly.', retry_after_ms: 10000,
});

/** GET /space-plan-report-agg-export */
router.get('/space-plan-report-agg-export', requirePermission('aks_sp_saved:view'), asyncHandler(async (req, res) => {
  if (_rptExports >= RPT_MAX_EXPORTS) return exportBusy(res);
  const { save_id, plan_dt, group_by = 'seg', format = 'xlsx' } = req.query;
  _rptExports += 1;
  try {
    const inner = await runReportAgg({ ...req.query, page: 1 }, { paged: false });
    if (inner.status !== 200) return res.status(inner.status).json(inner.body);
    const { columns, rows, grand_total: grandTotal, notes } = inner.body;
    // Everything is in hand and validated; only NOW commit the response.
    const stamp = String(save_id || plan_dt).replace(/[^0-9A-Za-z]/g, '');
    if (String(format).toLowerCase() === 'csv') {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="SPReport_${group_by}_${stamp}.csv"`);
      return sendReportCsv(res, { columns, rows, grandTotal, notes });
    }
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="SPReport_${group_by}_${stamp}.xlsx"`);
    await streamBandedXlsx(res, { sheet: 'Report', columns, rows, grandTotal, notes });
  } catch (err) {
    console.error(`[aks-sp/report-agg-export] ${err.message}`);
    if (!res.headersSent) res.status(500).json({ error: err.message });
    else res.end();
  } finally { _rptExports -= 1; }
}));

/** GET /space-plan-report-group-export — the Group by table as a banded .xlsx / .csv.
 *  Same query as /space-plan-report-group (runReportGroup), so the file is exactly the
 *  grid: group columns first, then each metric under its Fixture Core band (from the
 *  save's LAYOUT_JSON), a subtotal row after each group when subtotals=1, and the TOTAL. */
router.get('/space-plan-report-group-export', requirePermission('aks_sp_saved:view'), asyncHandler(async (req, res) => {
  if (_rptExports >= RPT_MAX_EXPORTS) return exportBusy(res);
  const { save_id, plan_dt, format = 'xlsx' } = req.query;
  const withSub = String(req.query.subtotals || '') === '1';
  _rptExports += 1;
  try {
    const inner = await runReportGroup({ ...req.query, share_base: withSub ? 'parent' : 'total' });
    if (inner.status !== 200) return res.status(inner.status).json(inner.body);
    const { group_cols: dims, columns: mets, rows, grand_total: grand } = inner.body;
    let bandOf = new Map();
    try { bandOf = (await resultContext(save_id, plan_dt)).bandOf; } catch (_) { /* no bands — plain header */ }
    const columns = [
      ...dims.map((d, i) => ({ key: `D${i}`, header: d.header, kind: 'id', band: 'GROUP BY' })),
      ...mets.map((m, i) => ({ key: `M${i}`, header: m.header, kind: m.kind === 'pct' ? 'pct' : 'num',
                               band: bandOf.get(String(m.key).toUpperCase()) || '' })),
      { key: 'ROWS', header: 'Rows', kind: 'num', band: '' },
    ];
    // Compact server rows (dims[] / values[]) back to keyed objects, labelled as the CSV
    // on screen labels them: a subtotal names its own level and blanks the deeper ones.
    const toObj = r => {
      const o = { ROWS: r.count };
      dims.forEach((_d, i) => {
        o[`D${i}`] = r.type === 'subtotal'
          ? (i < r.level - 1 ? r.dims[i] : i === r.level - 1 ? `${r.dims[i] ?? ''} Subtotal` : null)
          : r.dims[i];
      });
      (r.values || []).forEach((v, i) => { o[`M${i}`] = v; });
      return o;
    };
    const out = rows.filter(r => withSub || r.type === 'leaf').map(toObj);
    const stamp = String(save_id || plan_dt).replace(/[^0-9A-Za-z]/g, '');
    const name = `FixtureCore_grouped_${dims.map(d => d.header).join('_')}_${stamp}`.replace(/[^\w.-]+/g, '_');
    if (String(format).toLowerCase() === 'csv') {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${name}.csv"`);
      return sendReportCsv(res, { columns, rows: out, grandTotal: toObj(grand) });
    }
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${name}.xlsx"`);
    await streamBandedXlsx(res, { sheet: 'Grouped', columns, rows: out, grandTotal: toObj(grand) });
  } catch (err) {
    console.error(`[aks-sp/report-group-export] ${err.message}`);
    if (!res.headersSent) res.status(500).json({ error: err.message });
    else res.end();
  } finally { _rptExports -= 1; }
}));

/** GET /space-plan-report-custom-export */
router.get('/space-plan-report-custom-export', requirePermission('aks_sp_saved:view'), asyncHandler(async (req, res) => {
  if (_rptExports >= RPT_MAX_EXPORTS) return exportBusy(res);
  const { save_id, plan_dt, format = 'xlsx' } = req.query;
  if (!save_id && !plan_dt) return res.status(400).json({ error: 'save_id or plan_dt required' });
  _rptExports += 1;
  try {
    // Exactly the query the grid ran — same function, just a bigger page.
    const inner = await runReportCustom({ ...req.query, page: 1, limit: 5000 });
    if (inner.status !== 200) return res.status(inner.status).json(inner.body);
    const { columns, rows, grand_total: grandTotal, notes } = inner.body;
    const stamp = String(save_id || plan_dt).replace(/[^0-9A-Za-z]/g, '');
    if (String(format).toLowerCase() === 'csv') {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="SPReportCustom_${stamp}.csv"`);
      return sendReportCsv(res, { columns, rows, grandTotal, notes });
    }
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="SPReportCustom_${stamp}.xlsx"`);
    await streamBandedXlsx(res, { sheet: 'Custom', columns, rows, grandTotal, notes });
  } catch (err) {
    console.error(`[aks-sp/report-custom-export] ${err.message}`);
    if (!res.headersSent) res.status(500).json({ error: err.message });
    else res.end();
  } finally { _rptExports -= 1; }
}));

/* ════════════════════════════════════════════════════════════════════════════
   14. PER-SAVE TABLE LIFECYCLE — create, sweep, retain
   ----------------------------------------------------------------------------
   Snowflake creates a per-save table almost for free (metadata only, and CLONE is
   metadata only too). The problem is not cost, it is that DDL AUTO-COMMITS: there
   is no transaction that can span "create the table" and "load 150,000 rows into
   it", so a save that dies in between leaves an empty table that NOTHING
   references — SP_SAVE_LOG never got its row, so TABLE_NAME never points at it and
   no sweep driven off SP_SAVE_LOG can ever find it.

   The order below is the fix, and the order is the whole design:
       1. register  INSERT SP_PERSAVE_TABLE  STATE='CREATING'   <- BEFORE the DDL
       2. DDL       CREATE TABLE IF NOT EXISTS ... (idempotent) -> STATE='CREATED'
       3. rows      bulkLoad                                    -> STATE='LOADED'
       4. registry  the SP_SAVE_LOG row that makes it reachable
   Anything not LOADED, and anything LOADED that no SP_SAVE_LOG row points at, is
   an orphan. AKS_OPS.V_SP_PERSAVE_ORPHAN reports all three kinds, including tables
   with no registry row at all (which is the case a purely row-based scheme
   cannot see).

   These two endpoints are ADDITIONS, not ports — the MSSQL original has no
   equivalent, which is exactly why per-save tables accumulate there with no
   policy. Retention itself is open decision D6 and is NOT decided here: the sweep
   only removes orphans, never a healthy save, and RETAIN_UNTIL is left NULL by
   the writer so nothing expires until someone sets a policy. The proposal is in
   the P3 report.
   ------------------------------------------------------------------------- */

/** Create a per-save table and return a lifecycle handle.
 *  Exported for the eventual Python engine port and usable from Node today.
 *  @param {string} tableName  SPACE_PLAN_<period>_<YYYYMMDD_HHMMSS>
 *  @param {Array<[string,string]>} colDefs  [[physicalName, snowflakeType], ...]
 *                              IN FIXTURE CORE ORDER — the saved grid is a
 *                              SELECT * over this table, so physical order IS
 *                              display order. Do not sort it.
 */
async function createPerSaveTable(tableName, colDefs, meta = {}) {
  if (!SP_TABLE_RE.test(String(tableName).toUpperCase())) {
    throw badRequest(`Refusing to create "${tableName}": it does not match the per-save name pattern.`);
  }
  if (!colDefs || !colDefs.length) throw badRequest('createPerSaveTable: colDefs is required');

  // 1. register FIRST. If the DDL then fails, this row is the only evidence.
  await sf.query(`
    INSERT INTO ${T.PERSAVE}
      (TABLE_NAME, SAVE_ID, STATE, COL_COUNT, NAT_MODEL_PERIOD, PLAN_MONTH,
       CREATED_BY, CREATED_AT, UPDATED_AT)
    SELECT @t, @sid, 'CREATING', @n, @period, @month, @by,
           CURRENT_TIMESTAMP()::TIMESTAMP_NTZ, CURRENT_TIMESTAMP()::TIMESTAMP_NTZ`,
    { t: tableName, sid: meta.saveId ?? null, n: colDefs.length,
      period: meta.period ?? null, month: meta.planMonth ?? null, by: meta.by ?? null });

  const setState = (state, extra = '', binds = {}) => sf.query(
    `UPDATE ${T.PERSAVE} SET STATE = @s, UPDATED_AT = CURRENT_TIMESTAMP()::TIMESTAMP_NTZ${extra}
     WHERE TABLE_NAME = @t AND STATE <> 'DROPPED'`, { t: tableName, s: state, ...binds });

  try {
    // 2. DDL, idempotent. IF NOT EXISTS rather than DROP-then-CREATE: a retry must
    //    not destroy a table whose rows the first attempt already landed.
    const body = colDefs.map(([n, t]) => `${sf.q(n)} ${t}`).join(', ');
    await sf.query(`CREATE TABLE IF NOT EXISTS ${sf.SCHEMA.GOLD}.${sf.q(tableName)} (${body})`);
    await setState('CREATED');
  } catch (err) {
    await setState('FAILED', ', ERROR_MSG = @e', { e: String(err.message).slice(0, 2000) }).catch(() => {});
    throw err;
  }

  return {
    table: `${sf.SCHEMA.GOLD}.${sf.q(tableName)}`,
    columns: colDefs.map(([n]) => n),
    /** Call after the rows are in. Until this is called the table is an orphan. */
    markLoaded: rowCount => setState('LOADED', ', ROW_COUNT = @rc, SAVE_ID = NVL(@sid, SAVE_ID)',
      { rc: rowCount ?? null, sid: meta.saveId ?? null }),
    markFailed: msg => setState('FAILED', ', ERROR_MSG = @e', { e: String(msg).slice(0, 2000) }),
  };
}

/** GET /space-plan-persave — what exists, what it costs, what is orphaned.
 *  The numbers a retention decision (D6) has to be made from. */
router.get('/space-plan-persave', requirePermission('aks_sp_review:view'), asyncHandler(async (req, res) => {
  const [footprint, orphans] = await Promise.all([
    sf.query(`SELECT * FROM ${sf.SCHEMA.OPS}.V_SP_PERSAVE_FOOTPRINT ORDER BY SAVED_AT DESC NULLS LAST`),
    sf.query(`SELECT * FROM ${sf.SCHEMA.OPS}.V_SP_PERSAVE_ORPHAN ORDER BY AGE_HOURS DESC`),
  ]);
  const totalBytes = footprint.reduce((a, r) => a + Number(r.BYTES || 0), 0);
  res.json({
    ok: true,
    tables: footprint.length,
    total_bytes: totalBytes,
    total_mb: Math.round(totalBytes / 1024 / 1024 * 10) / 10,
    footprint,
    orphans,
    // No policy is applied. Retention is open decision D6.
    retention_policy: null,
  });
}));

/** POST /space-plan-persave-sweep — drop orphaned per-save tables.
 *  Body: { min_age_hours?: 6, dry_run?: true }
 *  DEFAULTS TO A DRY RUN. A sweep that deletes by default is a sweep someone runs
 *  once by accident, and a per-save table is the signed-off plan.
 *  Never touches a table a live SP_SAVE_LOG row points at, and never one younger
 *  than min_age_hours — a save in flight has STATE='CREATING' for as long as its
 *  row load takes, and on a 150k-row save that is minutes, not seconds. */
router.post('/space-plan-persave-sweep', requirePermission('aks_sp_review:view'), asyncHandler(async (req, res) => {
  const b = req.body || {};
  const minAge = Math.max(1, safeNum(b.min_age_hours, 6));
  const dryRun = b.dry_run !== false;      // explicit false required to delete

  const candidates = await sf.query(
    `SELECT TABLE_NAME, STATE, REASON, ACTUAL_ROWS, AGE_HOURS, SAVE_ID
     FROM ${sf.SCHEMA.OPS}.V_SP_PERSAVE_ORPHAN
     WHERE AGE_HOURS >= @h
     ORDER BY AGE_HOURS DESC`, { h: minAge });

  const dropped = [];
  const skipped = [];
  for (const c of candidates) {
    // Belt and braces: the view already excludes referenced tables, but a save
    // could have completed between the view read and this loop.
    const stillReferenced = Number(await sf.scalar(
      `SELECT COUNT(*) FROM ${T.SAVE_LOG} WHERE TABLE_NAME = @t`, { t: c.TABLE_NAME }));
    if (stillReferenced > 0 && c.REASON !== 'NEVER_LOADED') {
      skipped.push({ table: c.TABLE_NAME, why: 'a save now references it' });
      continue;
    }
    if (!SP_TABLE_RE.test(String(c.TABLE_NAME).toUpperCase())) {
      skipped.push({ table: c.TABLE_NAME, why: 'name does not match the per-save pattern' });
      continue;
    }
    if (dryRun) { dropped.push({ table: c.TABLE_NAME, reason: c.REASON, age_hours: Number(c.AGE_HOURS), dropped: false }); continue; }
    await sf.query(`DROP TABLE IF EXISTS ${sf.SCHEMA.GOLD}.${sf.q(c.TABLE_NAME)}`);
    forgetResultMeta(c.TABLE_NAME);
    await sf.query(
      `UPDATE ${T.PERSAVE} SET STATE = 'DROPPED',
              DROPPED_AT = CURRENT_TIMESTAMP()::TIMESTAMP_NTZ,
              UPDATED_AT = CURRENT_TIMESTAMP()::TIMESTAMP_NTZ
       WHERE TABLE_NAME = @t`, { t: c.TABLE_NAME }).catch(() => {});
    dropped.push({ table: c.TABLE_NAME, reason: c.REASON, age_hours: Number(c.AGE_HOURS), dropped: true });
  }

  console.log(`[aks-sp/persave-sweep] ${dryRun ? 'DRY RUN — ' : ''}`
            + `${dropped.length} orphan(s), ${skipped.length} skipped, min_age=${minAge}h`);
  res.json({
    ok: true, dry_run: dryRun, min_age_hours: minAge,
    candidates: candidates.length, dropped, skipped,
    note: dryRun ? 'Nothing was dropped. Send {"dry_run": false} to actually drop.' : undefined,
  });
}));

/* ── GET /sp-schema-check ──────────────────────────────────────────────────
   Every table this module reads or writes, and whether the columns the routes
   address are actually there. The Master Data equivalent proved its worth: ten of
   fifteen guessed registry keys were wrong, and this is what says so before a
   user finds out.
   ------------------------------------------------------------------------- */
/* ════════════════════════════════════════════════════════════════════════════
   SPACE PLAN SUMMARY — the helicopter view of INITIAL DISP-Q
   ----------------------------------------------------------------------------
   Two endpoints behind the summary page that sits in front of Fixture Core:

     GET /space-plan-summary/months            every month, with its total
     GET /space-plan-summary/drill?…           one tier of the drill-down

   WHY NOT THE EXISTING SP REPORT. RPT_LEVELS / buildReportSql above already drill
   a saved plan by dimension, but they are scoped to ONE session and answer with a
   banded grid of ~20 measures. This page is the other shape: every month at once,
   ONE measure, and a tree the planner opens a tier at a time. Bending the report
   into that would have meant a level ladder it does not have and a measure set of
   one, so the two stay separate and each keeps its own reason to exist.

   WHICH SAVE EACH MONTH READS. The latest ACCEPTED save per PLAN_MONTH — the same
   rule as AKS_GOLD.VW_SP_INITIAL_DISP_Q, so a number on this page and a number
   another team reads out of that view can never disagree. A month whose newest save
   is still PENDING shows its accepted figures, not the pending ones.
   ------------------------------------------------------------------------- */


/** The rows whose per-save table carries SUMMARY_MEASURE, in the order given.
 *
 *  This used to be a JOIN to INFORMATION_SCHEMA.COLUMNS inside every summary query.
 *  That lookup is never result-cached and cost about 1 s of each 2-2.6 s call
 *  (measured 30-Sep). A table is created and loaded BEFORE its SP_SAVE_LOG row is
 *  written, so once it has the column it keeps it: positive answers are kept 60 s in
 *  the result-metadata memory, and both DROP paths in this file forget the table.
 *  Negative answers are checked again on every call, so nothing new is hidden.
 *  Same result as the join: the latest save per month, dropped when its table lacks
 *  the column (never replaced by an older save). */
async function summaryWithMeasure(rows) {
  const names = [...new Set(rows.map(r => String(r.TABLE_NAME)))];
  const has = new Set();
  const unknown = [];
  for (const n of names) {
    const hit = _resultMeta.get(`sumcol:${n}`);
    if (hit && Date.now() - hit.at < RESULT_META_TTL_MS && hit.value === true) has.add(n);
    else unknown.push(n);
  }
  if (unknown.length) {
    const binds = { col: SUMMARY_MEASURE };
    unknown.forEach((n, i) => { binds[`t${i}`] = n; });
    const found = await sf.query(`
      SELECT TABLE_NAME
      FROM ${sf.CFG.database}.INFORMATION_SCHEMA.COLUMNS
      WHERE TABLE_SCHEMA = 'AKS_GOLD' AND COLUMN_NAME = @col
        AND TABLE_NAME IN (${unknown.map((_, i) => `@t${i}`).join(', ')})`, binds);
    for (const f of found) {
      const n = String(f.TABLE_NAME);
      has.add(n);
      if (_resultMeta.size > 500) _resultMeta.clear();
      _resultMeta.set(`sumcol:${n}`, { at: Date.now(), value: true });
    }
  }
  return rows.filter(r => has.has(String(r.TABLE_NAME)));
}

/** The per-save table a PLAN_MONTH resolves to, or null.
 *
 *  Also returns the save it came from, so every response can say which plan produced
 *  its numbers — without that a planner comparing this page to SP Saved Plans has no
 *  way to tell which of a month's saves they are looking at.
 *
 *  The INFORMATION_SCHEMA join is not decoration: the earliest per-save tables predate
 *  the INITIAL DISP-Q column, and a month pointing at one of those must resolve to
 *  nothing rather than fail the request. */
async function summarySave(planMonth) {
  const rows = await sf.query(`
    SELECT l.PLAN_MONTH, l.TABLE_NAME, l.ID AS SAVE_ID,
           TO_CHAR(l.SAVED_AT, 'YYYY-MM-DD HH24:MI') AS SAVED_AT,
           l.SAVED_BY, TO_CHAR(l.PLAN_DT, 'YYYY-MM-DD') AS PLAN_DT, l.SAVE_NAME
    FROM (
      SELECT PLAN_MONTH, TABLE_NAME, ID, SAVED_AT, SAVED_BY, PLAN_DT, SAVE_NAME,
             ROW_NUMBER() OVER (PARTITION BY UPPER(TRIM(PLAN_MONTH))
                                ORDER BY SAVED_AT DESC, ID DESC) AS RN
      FROM ${T.SAVE_LOG}
      WHERE PLAN_MONTH IS NOT NULL AND TABLE_NAME IS NOT NULL
        AND COALESCE(UPPER(TRIM(STATUS)), 'ACCEPTED') = 'ACCEPTED'
        AND ${WITH_FLOOR_SQL} = TRUE
        AND UPPER(TRIM(PLAN_MONTH)) = UPPER(TRIM(@m))
    ) l
    WHERE l.RN = 1`, { m: String(planMonth || '') });
  const r = (await summaryWithMeasure(rows))[0];
  if (!r || !SP_TABLE_RE.test(String(r.TABLE_NAME))) return null;
  return r;
}

/* GET .../space-plan-summary/detail — one matrix cell or row, back to the plan rows
   behind it.

   THE SAME FILTERS AND THE SAME TABLES AS THE MATRIX, minus the GROUP BY. That is the
   whole design: the rows this returns ARE the rows the total was computed from, not a
   re-query of something similar, so the sum it reports back cannot drift from the cell
   the planner clicked. The response carries that sum precisely so the page can show it
   next to the figure it drilled from.

   Pass the dims the grouped line was built from (div=MENS&sub_div=MU&...). `plan_month`
   narrows it to ONE cell; without it the whole row is returned, across every accepted
   month. Paged, because a division row spans six figures of plan rows.

   Dim VALUES are bound. Dim NAMES are checked against SUMMARY_DIMS before becoming
   identifiers, and table names against SP_TABLE_RE. */
router.get('/space-plan-summary/detail', requirePermission('aks_sp_saved:view'), asyncHandler(async (req, res) => {
  const q = req.query || {};
  const { filters } = summaryDetailFilters(q);
  const planMonth = String(q.plan_month || '').trim();
  const limit = Math.min(SUMMARY_DETAIL_MAX,
    Math.max(1, parseInt(q.limit, 10) || 100));
  const page = Math.max(1, parseInt(q.page, 10) || 1);
  const offset = (page - 1) * limit;

  try {
    // The MONTHS PICKED, then the one cell's month if a single figure was clicked. A
    // row drilled with no plan_month sums exactly the columns the row showed, so the
    // panel's "matches the figure" badge stays honest under a narrowed matrix.
    let saves = summaryPickSaves(await summaryAcceptedSaves(), summaryMonthPick(q));
    if (planMonth) {
      saves = saves.filter(x => String(x.PLAN_MONTH).toUpperCase() === planMonth.toUpperCase());
    }
    if (!saves.length) {
      return res.json({ rows: [], total_rows: 0, total_value: 0, page, limit,
        filters, plan_month: planMonth || null, measure: SUMMARY_MEASURE, months: [],
        note: planMonth
          ? `No ACCEPTED save for ${planMonth}.`
          : `No ACCEPTED save carries "${SUMMARY_MEASURE}".` });
    }

    // The column filters travel with the dims. Without them the detail would show
    // rows the figure never counted and stop matching the figure it was drilled from.
    const cf = summaryColFilters(q);
    if (cf.error) return res.status(400).json(cf);
    const { where, binds } = aksSummaryWhere(filters, cf.filters);
    /* Aliased back to the dim KEY, so the rows the page renders carry one spelling
       whichever database served them — the live side's rollup already stores them that
       way, and without the alias a Snowflake detail row would arrive with a
       "REV SUB-DIV" property the column list does not name. */
    const cols = SUMMARY_DETAIL_COLS
      .map(c => (summaryDimCol(c) === c ? sf.q(c) : `${sf.q(summaryDimCol(c))} AS ${sf.q(c)}`))
      .join(', ');
    /* THE MEASURE THE FIGURE WAS CLICKED ON, not always Final Fix. A cell under
       Initial Disp-Q is drilled with measure=DISP_Q, and this panel's whole promise
       is that its own sum equals the figure above it — summing a different column
       would turn that badge red on a correct drill. Per ROW here, where the grid
       aggregates: Disp-V is the quantity times the price on the row itself. */
    const mKey = summaryMeasurePick(q)[0];
    const mDef = SUMMARY_MEASURES[mKey];
    const rowValue = mDef.expr
      ? `${sf.q(mDef.cols[0])} * COALESCE(${sf.q(mDef.cols[1])}, 0)`
      : sf.q(mDef.cols[0]);
    const arms = saves.map(x => `
      SELECT '${String(x.PLAN_MONTH).replace(/\\/g, '\\\\').replace(/'/g, "''")}' AS PLAN_MONTH, ${cols},
             ${rowValue} AS VALUE
      FROM AKS_GOLD.${sf.q(x.TABLE_NAME)}
      WHERE 1=1 ${where}`).join('\nUNION ALL\n');

    // The tally is over the WHOLE selection, not the page, so the page can prove the
    // drill matches the figure it came from even while showing 100 of 200,000 rows.
    const tally = await sf.query(
      `SELECT COUNT(*) AS N, SUM(VALUE) AS Q FROM (${arms}) d`, binds);
    const rows = await sf.query(`
      SELECT * FROM (${arms}) d
      ORDER BY PLAN_MONTH, ST_CD, DIV, SUB_DIV, MAJ_CAT
      LIMIT ${limit} OFFSET ${offset}`, binds);

    res.json({
      rows, page, limit, filters,
      plan_month: planMonth || null,
      total_rows: Number(tally[0]?.N || 0),
      total_value: Math.round(tally[0]?.Q || 0),
      measure: mDef.label,
      columns: [...SUMMARY_DETAIL_COLS],
      months: saves.map(x => x.PLAN_MONTH),
    });
  } catch (err) {
    console.error(`[aks-sp/summary-detail] ${err.message}`);
    res.status(500).json({ error: 'detail drill failed', detail: err.message });
  }
}));

// One tiny endpoint so the GROUP BY picker can populate before any drill has run,
// and so the list of groupable levels lives in ONE place (db/spSummaryShared.js)
// rather than being retyped in the page. Order is the order the picker offers.
/* GET /space-plan-summary/measures — what the matrix can add up.
   A LIST FROM THE SERVER, not a hard-coded three in the page: the SQL Server twin
   reads a rollup that carries one measure only, so the picker has to be told what
   this database can actually answer rather than assuming. */
router.get('/space-plan-summary/measures', requirePermission('aks_sp_saved:view'), asyncHandler(async (_req, res) => {
  res.json(Object.entries(SUMMARY_MEASURES)
    .map(([key, m]) => ({ key, label: m.label, short: m.short })));
}));

router.get('/space-plan-summary/dims', requirePermission('aks_sp_saved:view'), asyncHandler(async (_req, res) => {
  res.json(Object.entries(SUMMARY_DIMS).map(([key, label]) => ({ key, label })));
}));

/** Every month's accepted save, in plan order — the columns of the matrix.
 *
 *  Same resolution as summarySave, run once for all months instead of per month, so a
 *  drill issues ONE query over twelve tables rather than twelve round trips. */
async function summaryAcceptedSaves() {
  const rows = await sf.query(`
    SELECT l.PLAN_MONTH, l.TABLE_NAME, l.ID AS SAVE_ID,
           TO_CHAR(l.PLAN_DT, 'YYYY-MM-DD')          AS PLAN_DT,
           TO_CHAR(l.SAVED_AT, 'YYYY-MM-DD HH24:MI') AS SAVED_AT
    FROM (
      SELECT PLAN_MONTH, TABLE_NAME, ID, SAVED_AT, PLAN_DT,
             ROW_NUMBER() OVER (PARTITION BY UPPER(TRIM(PLAN_MONTH))
                                ORDER BY SAVED_AT DESC, ID DESC) AS RN
      FROM ${T.SAVE_LOG}
      WHERE PLAN_MONTH IS NOT NULL AND TABLE_NAME IS NOT NULL
        AND COALESCE(UPPER(TRIM(STATUS)), 'ACCEPTED') = 'ACCEPTED'
        AND ${WITH_FLOOR_SQL} = TRUE
    ) l
    WHERE l.RN = 1
    ORDER BY l.PLAN_DT`);
  return (await summaryWithMeasure(rows)).filter(r => SP_TABLE_RE.test(String(r.TABLE_NAME)));
}

/** GET /space-plan-summary/months — the grid: every month and its total.
 *
 *  READS THE PER-SAVE TABLES, NOT VW_SP_INITIAL_DISP_Q, and the first version of this
 *  did the opposite. Reading the view looked obviously right — it is the published
 *  cross-team surface and it already sums to a month total — but it made the grid
 *  disagree with the drill below, measured on OCT-26: grid 36,904,685 over 497 stores
 *  against the drill's 29,973,361 over 454. The view is GENERATED, so it reflects the
 *  accepted saves as they stood when it was last rebuilt; the drill resolves the
 *  accepted save NOW. Every save since the last rebuild moves them apart, and a
 *  summary page whose headline and its own drill-down disagree is worse than no page.
 *
 *  So both endpoints resolve through the same rule — latest ACCEPTED save per
 *  PLAN_MONTH — and cannot drift. The view keeps its job of serving other teams;
 *  rebuilding it stays the accept route's business.
 *
 *  One statement rather than a query per month: a UNION ALL over the resolved tables,
 *  which Snowflake plans as one job. Table names are interpolated because a name
 *  cannot be bound, and every one passes SP_TABLE_RE first. */
router.get('/space-plan-summary/months', requirePermission('aks_sp_saved:view'), asyncHandler(async (req, res) => {
  try {
    const saves = await sf.query(`
      SELECT l.PLAN_MONTH, l.TABLE_NAME, l.ID AS SAVE_ID, l.SAVED_BY, l.SAVE_NAME,
             TO_CHAR(l.PLAN_DT, 'YYYY-MM-DD')               AS PLAN_DT,
             TO_CHAR(l.SAVED_AT, 'YYYY-MM-DD HH24:MI')      AS SAVED_AT
      FROM (
        SELECT PLAN_MONTH, TABLE_NAME, ID, SAVED_AT, SAVED_BY, PLAN_DT, SAVE_NAME,
               ROW_NUMBER() OVER (PARTITION BY UPPER(TRIM(PLAN_MONTH))
                                  ORDER BY SAVED_AT DESC, ID DESC) AS RN
        FROM ${T.SAVE_LOG}
        WHERE PLAN_MONTH IS NOT NULL AND TABLE_NAME IS NOT NULL
          AND COALESCE(UPPER(TRIM(STATUS)), 'ACCEPTED') = 'ACCEPTED'
      ) l
      WHERE l.RN = 1
      ORDER BY l.PLAN_DT`);

    const usable = (await summaryWithMeasure(saves)).filter(s => SP_TABLE_RE.test(String(s.TABLE_NAME)));
    if (!usable.length) return res.json([]);

    // The SAME exclusion the drill applies, or the grid would count stores and rows
    // the drill below refuses to show.
    const { where: mExcl, binds: mBinds } = aksSummaryWhere([], []);
    // The measures the page is showing, each summed on its own — a card printing one
    // number while the matrix under it shows two is the disagreement this page exists
    // to avoid.
    const mk = summaryMeasurePick(req.query || {});
    const mSel = mk.map((k, j) => `${summaryMeasureExpr(k, (c) => sf.q(c))} AS V${j}`).join(', ');
    const arms = usable.map(s => `
      SELECT '${String(s.PLAN_MONTH).replace(/\\/g, '\\\\').replace(/'/g, "''")}' AS PLAN_MONTH,
             ${mSel},
             COUNT(*)                  AS ROW_COUNT,
             COUNT(DISTINCT ST_CD)     AS STORES,
             COUNT(DISTINCT MAJ_CAT)   AS CATEGORIES,
             COUNT(DISTINCT DIV)       AS DIVISIONS
      FROM AKS_GOLD.${sf.q(s.TABLE_NAME)}
      WHERE 1=1 ${mExcl}`).join('\nUNION ALL\n');
    const agg = new Map((await sf.query(arms, mBinds)).map(r => [String(r.PLAN_MONTH), r]));

    // Save metadata comes from the registry, the measures from the table, so a month
    // whose table is unreadable still lists with a null total instead of vanishing.
    res.json(usable.map(s => {
      const a = agg.get(String(s.PLAN_MONTH)) || {};
      return {
        PLAN_MONTH: s.PLAN_MONTH, PLAN_DT: s.PLAN_DT,
        // Rounded HERE, never in SQL — see summaryPivot for why that distinction
        // decides whether this grid agrees with its own drill.
        // The PRIMARY measure stays in VALUE, where every existing reader looks for
        // it; the rest ride alongside, keyed by measure.
        VALUE: a.V0 == null ? null : Math.round(a.V0),
        VALUES: Object.fromEntries(mk.map((k, j) =>
          [k, a[`V${j}`] == null ? null : Math.round(a[`V${j}`])])),
        ROW_COUNT: a.ROW_COUNT ?? null, STORES: a.STORES ?? null,
        CATEGORIES: a.CATEGORIES ?? null, DIVISIONS: a.DIVISIONS ?? null,
        SAVE_ID: s.SAVE_ID, SOURCE_TABLE: s.TABLE_NAME,
        SAVED_AT: s.SAVED_AT, SAVED_BY: s.SAVED_BY, SAVE_NAME: s.SAVE_NAME,
      };
    }));
  } catch (err) {
    // Loudly, not as an empty grid: an empty months list and a broken query look
    // identical on the page.
    console.error(`[aks-sp/summary-months] ${err.message}`);
    res.status(500).json({ error: 'summary months lookup failed', detail: err.message });
  }
}));

/* The WHERE for a summary read: the drill path (one value per tier) AND the column
   filters (any-of). Shared by the drill, the detail, the distinct endpoint and the flat
   grid, so all four see exactly the same rows — a detail that filtered differently
   would stop matching the figure it was drilled from, which is the one thing it exists
   to prove.

   The T-SQL twin is summaryWhere in routes/spacePlan.js. Same contract, different
   quoting and NVL for ISNULL — and one more difference worth naming: that side reads a
   ROLLUP whose columns are already named by the dim key, while this side reads the
   per-save tables, where two of them are spelled "REV DIV" and "REV SUB-DIV". So every
   dim here goes through summaryDimCol on its way into SQL.

   EVERYTHING IS BOUND. Only the dim NAME becomes an identifier, and only after
   SUMMARY_DIMS has passed it in the shared parsers. */
/** A dim as a SQL expression: the quoted physical column, cast to text when the column
 *  is a number. Everything downstream compares and groups dims as text — see
 *  SUMMARY_NUMERIC_DIMS for why the cast cannot be skipped — so every place a dim
 *  becomes SQL goes through here rather than quoting the column itself. */
const aksDimSql = (dim) => {
  const col = sf.q(summaryDimCol(dim));
  return SUMMARY_NUMERIC_DIMS.has(dim) ? `TO_VARCHAR(${col})` : col;
};

function aksSummaryWhere(pathFilters, colFilters) {
  const parts = [];
  const binds = {};
  let n = 0;
  /* The members SP Summary never reads — FL = 'NA', 177,623 all-zero rows on the live
     side and the same placeholder here. Bound like every other dim value, and carried
     by this builder so the drill, the detail and the distinct list cannot disagree
     about which rows exist. The months grid applies it separately. */
  for (const [dim, vals] of Object.entries(SUMMARY_EXCLUDE)) {
    const names = vals.map(v => { const k = `x${n++}`; binds[k] = v; return `@${k}`; });
    parts.push(`AND NVL(${aksDimSql(dim)}, '') NOT IN (${names.join(', ')})`);
  }
  /* ── A MONTH THE STORE WAS NOT OPEN FOR IS NOT PART OF ITS PLAN ───────────
     Fixture Core plans every store across every month, opening date included, so a
     store opening in October still carried a September row — and that row was summed
     into September's total as if it had traded. Measured on SEP-26: 98 stores that had
     not opened yet, 46,452 rows, and 47,541 of the month's 2,53,635 units — an 18%
     overstatement of a month that has to reconcile against the shops that are actually
     open.

     THE STORE'S OPENING MONTH COUNTS, the months before it do not: a store opening on
     the 20th of September trades that September, and one opening on the 1st of July
     trades that July. So the comparison is MONTH AGAINST MONTH, not date against date —
     DATE_TRUNC on both sides — which is also what keeps it stable if PLAN_DT is ever
     something other than the first of the month.

     A row with NO opening date is KEPT. There are none on this data (checked, 0 of
     243,636 per save), and dropping a store because its master row is incomplete would
     lose real plan to a data-entry gap.

     Carried by this builder, so the months grid, the drill, the flat grid's footer, the
     detail panel and the filter value lists all count the same rows — the months grid
     already reads its exclusions from here for exactly that reason. */
  parts.push(`AND (ST_OP_DATE IS NULL
                   OR DATE_TRUNC('month', ST_OP_DATE) <= DATE_TRUNC('month', PLAN_DT))`);
  for (const f of pathFilters) {
    const k = `p${n++}`;
    binds[k] = f.value;
    parts.push(`AND ${aksDimSql(f.dim)} = @${k}`);
  }
  for (const f of colFilters) {
    const names = f.values.map(v => { const k = `c${n++}`; binds[k] = v; return `@${k}`; });
    // NVL so a blank member is selectable as '' rather than being unreachable.
    parts.push(`AND NVL(${aksDimSql(f.dim)}, '') IN (${names.join(', ')})`);
  }
  return { where: parts.join(' '), binds };
}

/* GET /space-plan-summary/distinct — the values a column filter offers.

   THE SNOWFLAKE TWIN of the DEMANFORCASTING endpoint, and it exists because the page
   is one page: the filter buttons are gated on this helper being present, so without
   this route the AKS variant showed filter buttons that answered 404.

   Scoped to the CURRENT selection (path + the OTHER column filters), so the values on
   offer are ones that would actually return rows. The dim being asked about is left out
   of its own WHERE — a filter whose own values were excluded from that scope could
   never widen itself once narrowed.

   Capped, and it says so: MAJ_CAT has 474 values and ST_CD 497.

   MEMOISED, because a dropdown opens on a click and this is a twelve-arm UNION over the
   per-save tables — 2.5 s measured for 28 states. The live side answers the unscoped
   case from a precomputed table (db-scripts/354) because it HAS a rollup to precompute
   from; there is no rollup here, so the memo is the whole optimisation. Keyed on the
   accepted SAVE_IDs, so accepting a save invalidates every list that came from the old
   ones — that is the only event that can change the values. */
const aksDistinctCache = new Map();
const AKS_DISTINCT_CACHE_MAX = 200;
router.get('/space-plan-summary/distinct', requirePermission('aks_sp_saved:view'), asyncHandler(async (req, res) => {
  const q = req.query || {};
  const dim = String(q.dim || '').toUpperCase();
  if (!SUMMARY_DIMS[dim]) {
    return res.status(400).json({ error: `not filterable: ${q.dim}`, allowed: Object.keys(SUMMARY_DIMS) });
  }
  const picked = summaryLadder(q);
  const cf = summaryColFilters(q);
  if (cf.error) return res.status(400).json(cf);
  const { filters: pathFilters } = picked.error ? { filters: [] } : summaryPath(picked.ladder, q);
  const LIMIT = 300;

  try {
    // Scoped to the months on screen too: a filter list that offers a value only a
    // hidden month has would filter the grid down to nothing.
    const saves = summaryPickSaves(await summaryAcceptedSaves(), summaryMonthPick(q));
    if (!saves.length) return res.json({ dim, values: [], capped: false });

    const scopePath = pathFilters.filter(f => f.dim !== dim);
    const scopeCols = cf.filters.filter(f => f.dim !== dim);
    const search = String(q.q || '').trim();
    // The SAVE_IDs are the version stamp: they are what the values are read from, so a
    // key built on them can never serve a list from a save that is no longer accepted.
    const cacheKey = JSON.stringify([saves.map(x => x.SAVE_ID), dim, search,
      scopePath.map(f => [f.dim, f.value]), scopeCols.map(f => [f.dim, f.values])]);
    if (aksDistinctCache.has(cacheKey)) return res.json(aksDistinctCache.get(cacheKey));

    const { where, binds } = aksSummaryWhere(scopePath, scopeCols);
    if (search) binds.q = `%${search}%`;

    // The PHYSICAL column, because these are the per-save tables — see summaryDimCol —
    // and cast to text for the two numeric dims, so ILIKE and the '' default both work.
    const col = aksDimSql(dim);
    const arms = saves.map(x => `
      SELECT NVL(${col}, '') AS V
      FROM AKS_GOLD.${sf.q(x.TABLE_NAME)}
      WHERE 1=1 ${where}
        ${search ? `AND NVL(${col}, '') ILIKE @q` : ''}
      GROUP BY NVL(${col}, '')`).join('\nUNION ALL\n');
    // Grouped per arm first, then once more across them: twelve tables' worth of
    // distinct values is at most a few thousand rows by the time they meet.
    /* A NUMERIC DIM SORTS AS A NUMBER. The values travel as text, so plain ORDER BY V
       puts 1081 above 153 in a fixture-count list — technically sorted, useless to read
       and useless to scroll. TRY_TO_NUMBER, not TO_NUMBER: a value that somehow is not
       a number sorts last instead of failing the whole list. */
    const order = SUMMARY_NUMERIC_DIMS.has(dim) ? 'TRY_TO_NUMBER(V) NULLS LAST, V' : 'V';
    const rows = await sf.query(
      `SELECT V FROM (${arms}) u GROUP BY V ORDER BY ${order} LIMIT ${LIMIT + 1}`, binds);
    const values = rows.map(x => x.V);
    const payload = { dim, values: values.slice(0, LIMIT), capped: values.length > LIMIT };
    if (aksDistinctCache.size >= AKS_DISTINCT_CACHE_MAX) aksDistinctCache.clear();
    aksDistinctCache.set(cacheKey, payload);
    res.json(payload);
  } catch (err) {
    console.error(`[aks-sp/summary-distinct] ${err.message}`);
    res.status(500).json({ error: 'distinct lookup failed', detail: err.message });
  }
}));

/** Put every measure in the workbook's own column order, and give each the band the
 *  workbook prints over it.
 *
 *  WHY BOTH AT ONCE. The band strip merges RUNS of adjacent columns, so the order and
 *  the banding are one problem: FINAL FIX WITH INC (PUR) and FINAL DISP QTY both live
 *  under FINAL FIX & DISP, and if the fixed measures kept their old positions that band
 *  would print twice with half the sheet wedged between. Sorting everything by the
 *  layout makes every band contiguous by construction, and makes the grid read left to
 *  right exactly as the spreadsheet does.
 *
 *  A measure the layout does not name — the derived FIX (ALL CATS) and FLR BLNC, which
 *  are the report's own arithmetic and exist in no saved column — keeps its own band
 *  and sorts beside the column it is derived from, so INSTALLED / FIX / BLNC still read
 *  as one group.
 */
function rptOrderByLayout(measures, ctx) {
  const up = (v) => (v ? String(v).toUpperCase() : null);
  /* THE WORKBOOK'S HEADER WINS. The fixed nine carried private short names — "FINAL FIX
     (PUR)" for FINAL FIX WITH INC (PUR), "FINAL ALGO FIX" for FINAL ALGO FIX (ROFF) —
     which read fine when they were the only columns and collided the moment a planner
     could add the real ones: two different columns, both headed "FINAL ALGO FIX". Every
     column that has a physical column now takes that column's printed header, so each
     one reads as what it actually is. The derived pair has no column and keeps its own
     name. */
  measures = measures.map(m => (m.col
    // The "(avg)" marker survives: it says the column is a mean of its rows, which is
    // true at every level coarser than one row and is the difference between reading
    // 0.58 as a rate and reading it as a total.
    ? { ...m, header: rptHeader(m.col) + (/\(avg\)$/.test(m.header || '') ? ' (avg)' : '') }
    : m));
  /* A DERIVED COLUMN INHERITS FROM WHAT IT IS DERIVED FROM — both its place and its
     band. FIX (ALL CATS) and FLR BLNC exist in no saved column, so without an anchor
     they fell to the end of the grid; anchoring them on INSTALLED FIX put them in the
     right place but they KEPT their own band, which split PART-C into two runs with
     FLOOR CAPACITY wedged between. Taking the anchor's band as well makes the three
     read as the one group they are. */
  const anchorOf = (m) => ((m.key === 'FIX_ALL' || m.key === 'FLR_BLNC')
    ? (m.instCol || m.fixCol) : null);

  return measures
    .map(m => {
      const own = up(m.col);
      const anchor = up(anchorOf(m));
      const key = (own && ctx.bandIdx && ctx.bandIdx.has(own)) ? own : anchor;
      const at = key && ctx.bandIdx ? ctx.bandIdx.get(key) : undefined;
      const band = (key && ctx.bandOf && ctx.bandOf.get(key)) || m.band;
      // The nudge keeps a derived column just after its anchor rather than on top of it.
      const bump = own && at !== undefined && key === own ? 0
        : (m.key === 'FIX_ALL' ? 0.1 : m.key === 'FLR_BLNC' ? 0.2 : 0.3);
      return { ...m, band, _ord: at === undefined ? Infinity : at + bump };
    })
    .sort((a, b) => a._ord - b._ord)
    .map(({ _ord, ...m }) => m);
}

/* A FLAT GROUPED GRID: every chosen level as its own column, all at once.

   The Snowflake twin of spSummaryFlatGrid in routes/spacePlan.js, and the same reason
   for existing: the ladder answers "what is inside this?" one tier at a time, which is
   right for the two preset lenses and wrong for a chosen grouping. Pick Store and Floor
   and you want a Store column, a Floor column and the twelve months — not a list of
   stores to open one at a time.

   TWO STAGES, ONE STATEMENT. Each arm groups its own per-save table down to
   (month, dims) — so what crosses between the stages is groups, not plan rows — and the
   outer query turns the months into columns by conditional aggregation. That is what
   lets Snowflake do the ordering and the paging: there is no JS pivot that could sort a
   page it was never sent.

   EVERYTHING IS POSITIONAL. Dims become D0..Dn and months M0..Mn, so the only text
   interpolated is a dim name already through SUMMARY_DIMS and a table name already
   through SP_TABLE_RE; month labels come from the save log, and every filter value is
   bound. */
async function aksSummaryFlatGrid({ dims, mode, colFilters, sort, paging, monthPick, measures }) {
  const saves = summaryPickSaves(await summaryAcceptedSaves(), monthPick);
  if (!saves.length) return null;

  /* ONE AGGREGATE PER MEASURE, in the SAME pass over the same rows. Asking for
     Disp-Q beside Final Fix is one more SUM in a query that has already read the row,
     not a second trip: the scan and the grouping are the expensive parts and both are
     shared. Positional again — V0/V1 in the arms, M{month}_{measure} and T{measure}
     out — so a measure key never becomes SQL text. */
  const mk = (measures && measures.length) ? measures : ['FIX'];
  const mExpr = mk.map(k => summaryMeasureExpr(k, (c) => sf.q(c)));

  const { where, binds } = aksSummaryWhere([], colFilters);
  const footerBinds = { ...binds };   // the filters only — see the footer below
  // Physical column in, positional alias out — so the two REV dims need no special
  // case anywhere downstream, including in the JSON the page renders.
  const dimExpr = dims.map(d => `NVL(${aksDimSql(d)}, '')`);
  const dimSel = dimExpr.map((e, i) => `${e} AS D${i}`).join(', ');
  const dimGrp = dims.map((d, i) => `D${i}`).join(', ');
  const wantName = dims.includes('ST_CD');

  const lit = (v) => `'${String(v).replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
  const arms = saves.map((x, ai) => {
    binds[`pm${ai}`] = String(x.PLAN_MONTH);
    return `
      SELECT ${lit(x.PLAN_MONTH)} AS PLAN_MONTH, ${dimSel},
             ${wantName ? 'ANY_VALUE(ST_NM)' : "''"} AS NM_,
             ${mExpr.map((e, j) => `${e} AS V${j}`).join(', ')}, COUNT(*) AS RC
      FROM AKS_GOLD.${sf.q(x.TABLE_NAME)}
      WHERE 1=1 ${where}
      GROUP BY ${dimExpr.join(', ')}`;
  }).join('\nUNION ALL\n');

  // A NULL arm, not a 0 arm: SUM ignores NULLs, so a group absent from a month stays
  // absent instead of reading as planned-at-zero.
  const arm = (i, j) => `SUM(CASE WHEN PLAN_MONTH = @pm${i} THEN V${j} END)`;
  const monSel = saves
    .map((x, i) => mk.map((k, j) => `${arm(i, j)} AS M${i}_${j}`).join(', '))
    .join(', ');
  const totSel = mk.map((k, j) => `SUM(V${j}) AS T${j}`).join(', ');

  /* The ORDER BY, with a FULL DIM TIEBREAK in every case except the dim it is already
     ordering by. Without a total order, OFFSET paging over tied rows may repeat one
     group on the next page and drop another entirely — the grid would quietly lose rows
     rather than look wrong. */
  const fs = summaryFlatSort(sort, dims, saves.map(x => String(x.PLAN_MONTH)), mk);
  const dir = fs.dir.toUpperCase();
  const tie = dims.map((d, i) => `D${i}`).filter((_, i) => !(fs.kind === 'dim' && i === fs.index));
  let orderBy;
  if (fs.kind === 'key') {
    orderBy = dims.map((d, i) => `D${i} ${dir}`).join(', ');
  } else if (fs.kind === 'dim') {
    orderBy = [`D${fs.index} ${dir}`, ...tie].join(', ');
  } else {
    // NULLS LAST EITHER WAY, matching summaryPivot: a month a group has no value for
    // belongs at the bottom whichever direction was asked for.
    const col = fs.kind === 'total' ? `T${fs.measure}` : `M${fs.index}_${fs.measure}`;
    orderBy = [`${col} ${dir} NULLS LAST`, ...tie].join(', ');
  }

  const rows = await sf.query(`
    SELECT * FROM (
      SELECT ${dimGrp}, ANY_VALUE(NM_) AS LABEL, ${monSel},
             ${totSel}, SUM(RC) AS ROW_COUNT,
             COUNT(*) OVER () AS N_GROUPS
      FROM (${arms}) a
      GROUP BY ${dimGrp}
    ) g
    ORDER BY ${orderBy}
    LIMIT ${paging.limit} OFFSET ${paging.offset}`, binds);

  /* The footer is its own query and the SAME answer for every grouping — a month's
     total does not depend on how the rows beneath it are grouped, only on the filters —
     so it is twelve cheap per-arm sums rather than twelve more window aggregates on the
     expensive query. The months it finds also DEFINE the grid's columns, so a month
     with no rows under the current filter is absent rather than a column of dots. */
  const fArms = saves.map((x) => `
      SELECT ${lit(x.PLAN_MONTH)} AS PLAN_MONTH,
             ${mExpr.map((e, j) => `${e} AS V${j}`).join(', ')}
      FROM AKS_GOLD.${sf.q(x.TABLE_NAME)}
      WHERE 1=1 ${where}`).join('\nUNION ALL\n');
  const fRows = await sf.query(
    `SELECT PLAN_MONTH, ${mk.map((k, j) => `SUM(V${j}) AS V${j}`).join(', ')}
     FROM (${fArms}) f GROUP BY PLAN_MONTH
     HAVING SUM(V0) IS NOT NULL`, footerBinds);
  /* PER MONTH AND PER MEASURE. The footer strip, the row totals and the month cards
     each print their own measure's total, so one number standing in for all of them
     would be wrong in two columns out of three. */
  const totals = {};
  const grand = Object.fromEntries(mk.map(k => [k, 0]));
  for (const r of fRows) {
    const per = {};
    mk.forEach((k, j) => {
      const v = Number(r[`V${j}`] || 0);
      per[k] = v;
      grand[k] += v;
    });
    totals[String(r.PLAN_MONTH)] = per;
  }
  if (!Object.keys(totals).length) return null;

  const months = saves.map(x => ({
    plan_month: String(x.PLAN_MONTH), plan_dt: x.PLAN_DT,
    save_id: x.SAVE_ID, source_table: x.TABLE_NAME, saved_at: x.SAVED_AT,
  }));
  return summaryFlatShape(rows, dims, months, { totals, grand }, {
    mode, ladder: dims, path: [], col_filters: colFilters,
    sort: { key: fs.key, dir: fs.dir },
    page: paging.page, limit: paging.limit,
    measures: mk,
  });
}

/** GET /space-plan-summary/drill — one tier of the tree, ACROSS EVERY MONTH.
 *
 *  Query: mode = nat | store, then a value for each tier already opened (div, sub_div,
 *  st_cd, fl). The NEXT tier is whatever the ladder names after the last supplied
 *  filter, so the client sends where it is and never what to group by — the hierarchy
 *  lives in SUMMARY_LADDERS on this side only.
 *
 *  ONE ROW PER TIER MEMBER, ONE COLUMN PER MONTH. Open MENS and you get its
 *  sub-divisions down the side and all twelve months across, each cell the level-wise
 *  sum for that member in that month, plus a row total. That is why `plan_month` is NO
 *  LONGER REQUIRED and is ignored for grouping: a drill spans every accepted month at
 *  once, so asking for one would throw away the comparison the matrix exists to make.
 *
 *  Built as a UNION ALL over the accepted per-save tables — one arm per month, each
 *  already grouped to the tier — and PIVOTED IN JS. Pivoting here rather than in SQL
 *  keeps one code path for both databases (Snowflake PIVOT and T-SQL PIVOT disagree on
 *  syntax and on how they name unknown columns), and the pre-aggregated arms mean the
 *  rows crossing the wire are members x months, not raw plan rows.
 *
 *  Every filter is BOUND, never interpolated: these values are dimension members that
 *  reach the URL, and MAJ_CAT alone carries spaces, ampersands and quotes on this
 *  data. Only table names are interpolated, and only after SP_TABLE_RE. */
router.get('/space-plan-summary/drill', requirePermission('aks_sp_saved:view'), asyncHandler(async (req, res) => {
  const q = req.query || {};
  // Either a preset lens or the planner's own GROUP BY — resolved in one shared place,
  // so the levels and their order come from the request. An unusable group_by is a 400
  // rather than a quiet fall back to a different grouping than the one asked for.
  const picked = summaryLadder(q);
  if (picked.error) return res.status(400).json(picked);
  const { ladder, mode } = picked;
  const { filters, next } = summaryPath(ladder, q);
  const cf = summaryColFilters(q);
  if (cf.error) return res.status(400).json(cf);
  const sort = summarySort(q);
  // WHICH MONTHS ARE COLUMNS. Narrowing here rather than hiding columns on the page is
  // what keeps a row's TOTAL, the sort and the footer agreeing with what is on screen.
  const monthPick = summaryMonthPick(q);
  // WHAT EACH MONTH ADDS UP. One measure keeps the grid as it was; two or three
  // split every month into that many sub-columns, computed in the same pass.
  const measures = summaryMeasurePick(q);

  /* ?flat=1 — GROUP BY EVERY CHOSEN LEVEL AT ONCE rather than walking the ladder.
     The page sends it whenever the planner chose the levels themselves, because then
     the levels ARE the answer and not a route to it. The presets keep the ladder. */
  if (/^(1|true|yes)$/i.test(String(q.flat || ''))) {
    try {
      const grid = await aksSummaryFlatGrid({
        dims: ladder, mode, colFilters: cf.filters, sort,
        paging: summaryFlatPaging(q), monthPick, measures,
      });
      if (!grid) {
        return res.json({ layout: 'flat', mode, ladder, dims: ladder, level: null,
          measure: SUMMARY_MEASURE, months: [], rows: [], month_totals: {},
          grand_total: 0, total_rows: 0, path: [],
          note: `No ACCEPTED save carries "${SUMMARY_MEASURE}", or nothing matches this selection.` });
      }
      return res.json(grid);
    } catch (err) {
      console.error(`[aks-sp/summary-flat] ${err.message}`);
      return res.status(500).json({ error: 'grouped grid failed', detail: err.message });
    }
  }

  try {
    const saves = summaryPickSaves(await summaryAcceptedSaves(), monthPick);
    if (!saves.length) {
      return res.json({ mode, level: next, measure: SUMMARY_MEASURE, months: [],
        rows: [], month_totals: {}, grand_total: 0, path: filters,
        note: monthPick.length
          ? 'No ACCEPTED save for the months picked.'
          : `No ACCEPTED save carries "${SUMMARY_MEASURE}".` });
    }
    // The SAME builder the detail and the distinct endpoint use, so the three cannot
    // disagree about which rows a figure was computed from.
    const { where, binds } = aksSummaryWhere(filters, cf.filters);

    // ST_CD carries its name so the store tier reads "HA10 · AGRA" rather than a code
    // the planner has to recognise. Any other tier has no second column to show.
    const labelSel = next === 'ST_CD' ? `, ANY_VALUE(ST_NM) AS LABEL` : `, '' AS LABEL`;
    // A leaf has no tier left to group by, so every arm collapses to one row and the
    // matrix degenerates to a single month-by-month line — which is exactly what a
    // selected MAJ_CAT should show.
    // NO GROUP BY AT A LEAF. When every tier is filled in there is nothing left to
    // group by, and the previous `GROUP BY ''` was rejected outright by T-SQL:
    //   "Each GROUP BY expression must contain at least one column that is not an
    //    outer reference."
    // Snowflake accepts grouping by a constant, so the leaf worked there and failed
    // only on the live side — the kind of split that hides until someone drills all
    // the way down. A bare aggregate returns exactly the one row per month that a
    // leaf wants, so the clause is simply omitted on both.
    const keyExpr = next ? `NVL(${aksDimSql(next)}, '')` : `''`;
    const groupBy = next ? `GROUP BY ${keyExpr}` : '';

    const arms = saves.map(s => `
      SELECT '${String(s.PLAN_MONTH).replace(/\\/g, '\\\\').replace(/'/g, "''")}' AS PLAN_MONTH,
             ${keyExpr} AS KEY_${labelSel},
             SUM("${SUMMARY_MEASURE}") AS VALUE,
             COUNT(*) AS ROW_COUNT
      FROM AKS_GOLD.${sf.q(s.TABLE_NAME)}
      WHERE 1=1 ${where}
      ${groupBy}`).join('\nUNION ALL\n');

    const flat = await sf.query(arms, binds);
    res.json(summaryPivot(flat, saves,
      { mode, ladder, level: next, path: filters, col_filters: cf.filters, sort }));
  } catch (err) {
    console.error(`[aks-sp/summary-drill] ${err.message}`);
    res.status(500).json({ error: 'drill failed', detail: err.message });
  }
}));

router.get('/sp-schema-check', requirePermission('aks_sp_masters:view'), asyncHandler(async (req, res) => {
  const checks = [
    { fq: T.STORE_FLOOR,  needs: ['ST_CD', 'FL', 'INSTALLED_FIX', 'FL_AREA', 'ST_TTL_FIX', 'APF'] },
    { fq: T.MIN_MAX,      needs: ['DIV', 'SUB_DIV', 'MAJ_CAT', 'SSN', 'MIN_FIX', 'MAX_FIX', 'PERIOD'] },
    { fq: T.MODEL_CONS,   needs: ['ST_CD', 'SSN', 'MODEL_CONS_PCT'] },
    { fq: T.STORE_CAT,    needs: ['ST_CD', 'NON_GM_ST', 'BOOK_FOLD_CAT', 'BGT_STR'] },
    { fq: T.HIGH_ROI,     needs: ['MAJ_CAT', 'HIGH_ROI_CAT'] },
    { fq: T.MONTH_CONFIG, needs: ['PLAN_MONTH', 'MONTHS_JSON', 'CMP_REF_IDS_JSON', 'ST_CDS_JSON', 'STATES_JSON', 'DIVS_JSON'] },
    { fq: T.MTH_REF,      needs: ['FY_YEAR', 'FY_MONTH', 'MONTH_NAME', 'MONTH_DATE', 'LYSP_SALE_V', 'ACT_SALE_V'] },
    { fq: T.SALE_BGT,     needs: ['FY_YEAR', 'FY_MONTH', 'MONTH_DATE'] },
    // The alternative budget source. Owned by the Month Plan module, so its absence is
    // REPORTED, not fatal: BGT_SOURCE defaults to SALE_BGT and a run never touches this
    // unless a config asks for it. Named here so "MONTH_PLAN gave me nothing" is
    // answerable without going to Snowflake.
    { fq: T.MONTH_PLAN_LIVE, needs: ['FY', 'FY_MONTH', 'ST_CD', 'MAJ_CAT', 'WO_STR_FINAL_Q',
                                     'SESSION_ID'], optional: true },
    { fq: T.DIM_STORE,    needs: ['ST_CD', 'AREA'] },
    { fq: T.RESULT,       needs: ['PLAN_DT', 'ST_CD', 'FL', 'DIV', 'SUB_DIV', 'MAJ_CAT', 'SSN', 'SAVE_ID'] },
    { fq: T.RESULT_REF,   needs: ['SAVE_ID', 'REF_IDX'] },
    { fq: T.MONTH_RESULT, needs: ['SAVE_ID', 'FY', 'FY_MONTH'] },
    { fq: T.SAVE_LOG,     needs: ['ID', 'PLAN_DT', 'TABLE_NAME', 'LAYOUT_JSON', 'PLAN_MONTH', 'STATUS', 'SAVED_AT'] },
    { fq: T.SAVE_JOB,     needs: ['ID', 'STATUS', 'PHASE', 'TABLE_NAME', 'SAVE_ID'] },
    { fq: T.PERSAVE,      needs: ['TABLE_NAME', 'STATE', 'SAVE_ID', 'RETAIN_UNTIL'] },
    // Owned by P2. Reported, not required — mcRefIndex tolerates its absence.
    { fq: T.REF_PERIOD,   needs: ['ID', 'NAME', 'SOURCE'], optional: true },
  ];

  const out = [];
  let problems = 0;
  for (const c of checks) {
    const [schema, table] = splitFq(c.fq);
    let idx = null;
    try { idx = await colIndex(c.fq); } catch (_) { /* missing */ }
    const exists = !!(idx && idx.available.length);
    const missing = exists ? c.needs.filter(n => !idx.have.has(n.toUpperCase())) : c.needs;
    const ok = exists && !missing.length;
    if (!ok && !c.optional) problems++;
    out.push({ schema, table, exists, columns: exists ? idx.available.length : 0,
               missing, ok, optional: !!c.optional });
  }

  // The four registry keys the build cannot fix from inside P3. Surfaced here so
  // it is operationally visible instead of only living in a code comment.
  const REGISTRY_KEY_FIX = {
    SPACE_PLAN_STORE_CAT:  ['ST_CD'],
    SPACE_PLAN_MODEL_CONS: ['ST_CD', 'SSN'],
    SPACE_PLAN_MIN_MAX:    ['DIV', 'SUB_DIV', 'MAJ_CAT', 'SSN'],
  };
  const registry = [];
  for (const [logical, wantKey] of Object.entries(REGISTRY_KEY_FIX)) {
    const s = promote.spec(logical);
    const have = s.key.map(k => k.toUpperCase()).join(',');
    const want = wantKey.join(',');
    const idx = await colIndex(`${sf.SCHEMA.SILVER}.${s.silver}`).catch(() => null);
    registry.push({
      logical, registered_key: s.key, verified_key: wantKey,
      correct: have === want,
      key_columns_exist: idx ? s.key.every(k => idx.have.has(k.toUpperCase())) : null,
      impact: have === want ? null
            : 'The upload for this master will land in Bronze and then FAIL at the promote. '
            + 'Fix in planning-service/src/db/aksPromote.js — see aksRegistry.spaceplan.js.',
    });
  }
  const registryProblems = registry.filter(r => !r.correct).length;

  res.status(problems || registryProblems ? 207 : 200).json({
    ok: problems === 0 && registryProblems === 0,
    tables: out,
    table_problems: problems,
    registry_key_problems: registryProblems,
    registry,
  });
}));

module.exports = router;
// Exported for direct testing without standing up a session: the gap and report
// builders are pure (rows in -> columns + rows out), and the per-save lifecycle is
// the part a future Python port has to call.
module.exports.__gap = { GAP_BASE, GAP_SPECS, GAP_ID_COLS, buildGapRows, gapSelectList,
                         findRefAutoFix, gapBenchFor, gapVal, gapPct };
module.exports.__park = { PARK_STATUSES };
module.exports.__mc = { mcMonth, mcShape, mcRefIndex, jparse };
module.exports.__report = { RPT_LEVELS, RPT_MEASURES, RPT_DIMS, RPT_CAT_DIMS,
                            grainFor, rptIn, rptFilters, rptMeasureSet, buildReportSql,
                            buildReportColumns, classifyMeasure, reportFields,
                            runReportAgg, runReportCustom, rptBands };
module.exports.__persave = { SP_TABLE_RE, createPerSaveTable, resolveResultTable, resultContext };
module.exports.__masters = MASTERS;
// For spacePlanSavedExportFile.js, the pre-auth ticketed twin of /space-plan-saved-export.
module.exports.savedExport = {
  writeSavedExport, verifySavedExportTicket,
  progressFor: jid => (jid ? savedExportProgress.get(String(jid)) || null : null),
};
