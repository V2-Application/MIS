'use strict';
/* ============================================================================
   akash/autoSale.js — AKASH SIR MODULE : Store x MAJ_CAT reference matrix
   ----------------------------------------------------------------------------
   Mounted under the EXISTING /api/aks-saleplan prefix, so every path reads
   /api/aks-saleplan/auto-sale/...

   What is left here serves Auto Sale New (AksAutoSaleNew.jsx):
     GET /auto-sale/blocks/defaults   the four fixed windows, as blocks
     GET /auto-sale/matrix-blocks     the matrix over user-defined blocks
     GET /auto-sale/matrix/distinct   one column's filter-menu values

   The AKS Auto Sale Plan (fixed-window /matrix, /windows, the KPI build, the
   plan compute and its /plan grids) was REMOVED 2026-09-26, on request, with
   its pages. Its Snowflake tables (SLV_STORE_MAJCAT_KPI, AKS_OPS.KPI_BUILD_LOG,
   AKS_GOLD.AUTO_SALE_PLAN, AKS_OPS.AUTO_SALE_PLAN_LOG) were left in place.
   The live SQL Server twin (routes/autoSale.js) is untouched.

   THE CLOCK. Every window is resolved in Asia/Kolkata in Node, never from
   Snowflake's CURRENT_DATE: the session time zone runs behind IST.
   ========================================================================== */
const express = require('express');
const router  = express.Router();

const sf = require('../../db/snowflake');
const { requireAuth }       = require('../../middleware/auth');
const { requirePermission, requireAny } = require('../../middleware/rbac');

const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

router.use(requireAuth);

const S = sf.SCHEMA.SILVER;

/* ── Permissions ─────────────────────────────────────────────────────────── */
const P_PLAN   = requirePermission('aks_asp_plan:view');    // the matrix (Auto Sale New)
// The matrix reads the Auto Sale Plan (Ajay) Execution page also makes — it has its own
// aks_asp_ajay:view since db-scripts/561, so either code may read these (20-Nov-2026).
const P_PLAN_OR_AJAY = requireAny(['aks_asp_plan:view', 'aks_asp_ajay:view']);

/* ── Tables ────────────────────────────────────────────────────────────────
   The name differences that bite: SQL Server's MTF_REVISED_DISP_QTY_LONG is
   SLV_MTF_REVISED_DISP_QTY here (no _LONG), and the day-reference table is
   SLV_FCT_DAY_REF, not AUTO_DISP_PLAN_Day_WISE_REF_DATA. */
/* The PLANNING store universe, like every other engine in this module — the
   same table minus any non-store plants a store-master upload brings in. */
const T_STORE   = `${S}.VW_DIM_STORE_PLANNING`;
const T_PROD    = `${S}.SLV_DIM_PRODUCT`;
const T_DAYREF  = `${S}.SLV_FCT_DAY_REF`;
const T_SALE_Q  = `${S}.SLV_MTF_SALE_QTY_LONG`;
const T_DISP_Q  = `${S}.SLV_MTF_DISP_QTY`;
const T_REV_Q   = `${S}.SLV_MTF_REVISED_DISP_QTY`;

const DISTINCT_CAP = 1000;

/* Values are interpolated into IN-lists and every one goes through here.
   Identifiers are NEVER interpolated from input — they are looked up in the
   column map built from INFORMATION_SCHEMA, which is a closed set. */
const esc = (s, len = 400) => String(s).slice(0, len).replace(/\\/g, '\\\\').replace(/'/g, "''");
/* Snowflake upper-cases unquoted identifiers, so a quoted one must already be
   upper-case to match. Everything in these schemas is. */
const qid = name => `"${String(name).replace(/"/g, '""')}"`;

/* SQL Server sorts NULL as the LOWEST value: ascending puts blanks first,
   descending puts them last. Snowflake's default is the opposite on DESC
   (NULLS FIRST), so sorting a measure "highest first" opens on a screen of
   empty cells — which is what the untouched port did. Stated explicitly so the
   mirrored grid behaves like the grid it mirrors. */
const nullsFor = dir => (dir === 'DESC' ? 'NULLS LAST' : 'NULLS FIRST');

/* ══════════════════════════════════════════════════════════════════════════
   WINDOW MATH — the T-SQL DECLARE block, moved into Node and pinned to IST
   ══════════════════════════════════════════════════════════════════════════ */

/** Today in Asia/Kolkata as 'YYYY-MM-DD', whatever the host's time zone is. */
function istToday() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
}

const pad   = n => String(n).padStart(2, '0');
const ymd   = d => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
/* Parsed as UTC midnight and only ever moved by whole days, so no DST or
   local-offset arithmetic can shift a date by one. */
const parse = s => new Date(`${s}T00:00:00Z`);
const addD  = (d, n) => new Date(d.getTime() + n * 86400000);
const addM  = (d, n) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, d.getUTCDate()));
const eom   = d => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0));
const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && !isNaN(Date.parse(s));
const asDate = s => (isDate(s) ? String(s) : null);

/**
 * Resolve the four reference windows plus the quantity month.
 *
 * Mirrors DAYREF_DATE_DECL in the SQL Server original exactly, including the
 * two easy-to-get-wrong bits:
 *   · L30D starts at end-29, not end-30 — BETWEEN is inclusive at both ends, so
 *     -30 would be 31 calendar days.
 *   · MTD ends at MIN(month-end, yesterday), so a past month gives the whole
 *     month and the current one stops at yesterday.
 */
function resolveWindows(q = {}) {
  const today = parse(istToday());
  const yest  = addD(today, -1);
  /* 1970-01-01 was a Thursday; +3 makes Monday 0, which is the DATEFIRST-proof
     trick the T-SQL used with its own epoch. */
  const dow   = ((Math.floor(today.getTime() / 86400000) + 3) % 7 + 7) % 7;

  const lwEnd    = q.lwEnd ? parse(q.lwEnd) : addD(addD(today, -dow), -1);
  const lwStart  = addD(lwEnd, -6);
  const l30End   = q.l30End ? parse(q.l30End) : yest;
  const l30Start = addD(l30End, -29);
  const mtdStart = q.mtdMonth ? parse(q.mtdMonth)
                              : new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1));
  const mtdEom   = eom(mtdStart);
  const mtdEnd   = mtdEom < yest ? mtdEom : yest;
  const l3mStart = addM(mtdStart, -3);
  const l3mEnd   = addD(mtdStart, -1);
  const scanStart = new Date(Math.min(+lwStart, +l30Start, +mtdStart, +l3mStart));
  const scanEnd   = new Date(Math.max(+lwEnd, +l30End, +mtdEnd, +l3mEnd, +yest));
  const qtyMonth = q.qtyMonth ? parse(q.qtyMonth)
                              : new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1));

  return {
    LW:   [ymd(lwStart),  ymd(lwEnd)],
    L30D: [ymd(l30Start), ymd(l30End)],
    MTD:  [ymd(mtdStart), ymd(mtdEnd)],
    L3M:  [ymd(l3mStart), ymd(l3mEnd)],
    scanStart: ymd(scanStart),
    scanEnd:   ymd(scanEnd),
    qtyMonth:  ymd(qtyMonth),
    today:     ymd(today),
  };
}

/** The per-window anchors a request may override. Anything malformed → null →
    the today-based default, so a junk query string degrades to "as of now". */
function windowsFromQuery(q) {
  return resolveWindows({
    lwEnd:    asDate(q.lwEnd),
    l30End:   asDate(q.l30End),
    mtdMonth: asDate(q.mtdMonth),
    qtyMonth: asDate(q.qtyMonth),
  });
}

/* ══════════════════════════════════════════════════════════════════════════
   THE MATRIX
   ══════════════════════════════════════════════════════════════════════════ */

const PERIODS  = ['LW', 'L30D', 'MTD', 'L3M'];
const MEASURES = ['ACT_SALE_Q', 'ACT_SALE_V', 'ACT_GM_VAL', 'ACT_AVG_STK_Q', 'ACT_AVG_STK_V'];

/* Revised-quantity rule, unchanged from SQL Server: at or above 30% GM the
   actual quantity stands; below it the quantity is scaled by
   SALE_V*0.70/(SALE_V-GM_V), floored at 30%. In the else branch GM% < 30%
   guarantees (V-GM) > 0.7V > 0, so the division is safe. No sale at all (V is
   NULL or 0) leaves the quantity alone rather than floor it to 30% of nothing. */
const REV_GM_THRESHOLD = 0.30;
const REV_VAL_FACTOR   = 0.70;
const REV_QTY_FLOOR    = 0.30;

function revQtyExpr(key) {
  const q  = `d.${qid(`${key}_ACT_SALE_Q`)}`;
  const v  = `d.${qid(`${key}_ACT_SALE_V`)}`;
  const gm = `d.${qid(`${key}_ACT_GM_VAL`)}`;
  const adj = `${v} * ${REV_VAL_FACTOR} / NULLIF(${v} - ${gm}, 0)`;
  return `CASE
        WHEN ${v} IS NULL OR ${v} = 0 THEN ${q}
        WHEN ${gm} / ${v} >= ${REV_GM_THRESHOLD} THEN ${q}
        ELSE ROUND(${q} * (CASE WHEN (${adj}) IS NULL OR (${adj}) < ${REV_QTY_FLOOR}
                                THEN ${REV_QTY_FLOOR} ELSE (${adj}) END), 2)
      END`;
}

const QTY_JOIN_COLS = [
  { out: 'SALE_QTY',     expr: 'sq."SALE_QTY"' },
  { out: 'DISP_QTY',     expr: 'dq."DISP_QTY"' },
  { out: 'REV_DISP_QTY', expr: 'rd."REV_DISP_QTY"' },
];

function qtyJoinSql(qtyMonth) {
  const m = `'${qtyMonth}'::DATE`;
  return `LEFT JOIN ${T_SALE_Q} sq ON sq.ST_CD = s.ST_CD AND sq.MAJ_CAT = p.MAJ_CAT AND sq.MONTH_DATE = ${m}
      LEFT JOIN ${T_DISP_Q} dq ON dq.ST_CD = s.ST_CD AND dq.MAJ_CAT = p.MAJ_CAT AND dq.MONTH_DATE = ${m}
      LEFT JOIN ${T_REV_Q}  rd ON rd.ST_CD = s.ST_CD AND rd.MAJ_CAT = p.MAJ_CAT AND rd.MONTH_DATE = ${m}`;
}

/**
 * Column metadata for the cross join, read from INFORMATION_SCHEMA so a column
 * added to either master shows up without a code change — the same property the
 * sys.columns lookup gives the SQL Server original.
 *
 * Collisions are aliased product-side (ASP and UPDATED_AT exist on both
 * masters), which is why the store column always wins its own name.
 *
 * Cached: the masters gain a column roughly never, and paying two catalogue
 * round trips on every page flip of a 315k-row grid is pure latency.
 */
let _metaCache = null;
async function getMasterCols() {
  if (_metaCache && Date.now() - _metaCache.at < 5 * 60 * 1000) return _metaCache.cols;

  const colsOf = async (fq) => {
    const [, schema, table] = fq.split('.');
    const rows = await sf.query(
      `SELECT COLUMN_NAME FROM ${sf.CFG.database}.INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = @sch AND TABLE_NAME = @tbl ORDER BY ORDINAL_POSITION`,
      { sch: schema, tbl: table });
    return rows.map(r => r.COLUMN_NAME);
  };

  const [storeCols, prodCols] = await Promise.all([colsOf(T_STORE), colsOf(T_PROD)]);
  const cols = { storeCols, prodCols };
  _metaCache = { at: Date.now(), cols };
  return cols;
}

/* The select list for a set of window KEYS. The fixed page passes PERIODS; the
   Auto Sale New page passes one key per user-defined block. Composing it is pure
   string work, so only the catalogue read above is cached. */
async function getMatrixMeta(keys = PERIODS) {
  const { storeCols, prodCols } = await getMasterCols();
  const storeSet = new Set(storeCols);

  const colMap   = {};   // outName -> { expr, base, raw }
  const outOrder = [];
  const used     = new Set();
  const sel      = [];

  for (const c of storeCols) {
    colMap[c] = { expr: `s.${qid(c)}`, base: 'store', raw: c };
    outOrder.push(c); used.add(c);
    sel.push(`s.${qid(c)}`);
  }
  for (const c of prodCols) {
    const out = storeSet.has(c) ? `PM_${c}` : c;
    colMap[out] = { expr: `p.${qid(c)}`, base: 'prod', raw: c };
    outOrder.push(out); used.add(out);
    sel.push(out === c ? `p.${qid(c)}` : `p.${qid(c)} AS ${qid(out)}`);
  }
  /* Period-major: each window's five actuals, then its revised quantity. Every computed
     (numeric) column reads 0, never blank, when the store x category has no row (user, 13-Oct-2026). */
  for (const period of keys) {
    for (const m of MEASURES) {
      const c   = `${period}_${m}`;
      const out = used.has(c) ? `DR_${c}` : c;
      colMap[out] = { expr: `d.${qid(c)}`, base: 'calc', raw: c };
      outOrder.push(out); used.add(out);
      sel.push(`COALESCE(d.${qid(c)}, 0) AS ${qid(out)}`);
    }
    const rev    = `${period}_REV_QTY`;
    const revOut = used.has(rev) ? `DR_${rev}` : rev;
    const revEx  = revQtyExpr(period);
    colMap[revOut] = { expr: revEx, base: 'calc', raw: rev };
    outOrder.push(revOut); used.add(revOut);
    sel.push(`COALESCE(${revEx}, 0) AS ${qid(revOut)}`);
  }
  for (const qc of QTY_JOIN_COLS) {
    const out = used.has(qc.out) ? `MQ_${qc.out}` : qc.out;
    colMap[out] = { expr: qc.expr, base: 'calc', raw: qc.out };
    outOrder.push(out); used.add(out);
    sel.push(`COALESCE(${qc.expr}, 0) AS ${qid(out)}`);
  }

  /* One representative product row per MAJ_CAT, lowest SSN — same tie-break as
     the original, so the same row supplies ASP and the hierarchy columns. */
  const ssnOrder = prodCols.includes('SSN') ? 'SSN' : 'MAJ_CAT';
  return { storeCols, prodCols, colMap, outOrder, selectList: sel.join(', '), ssnOrder };
}

function parseFilters(raw) {
  let f = {};
  try { if (raw) f = JSON.parse(raw) || {}; } catch { f = {}; }
  return (f && typeof f === 'object' && !Array.isArray(f)) ? f : {};
}

/* The paging / search / filter / sort half of the matrix, shared by the fixed
   four-window page and the block-driven Auto Sale New page. Only the day-ref CTE
   and the select list differ between them. */
async function serveMatrix(req, res, { meta, dCte, qtyMonth, extra }) {
  const exportAll = req.query.all === 'true' || req.query.all === '1';
  const page  = exportAll ? 1 : Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = exportAll ? 1000000 : Math.min(100000, Math.max(1, parseInt(req.query.limit, 10) || 100));
  const off   = (page - 1) * limit;
  const search  = (req.query.search || '').trim();
  const filters = parseFilters(req.query.filters);

  const clauses = [];
  let calcFilter = false;
  if (search) {
    const like = `'%${esc(search, 150)}%'`;
    clauses.push(`(s.ST_CD ILIKE ${like} OR s.ST_NM ILIKE ${like} OR p.MAJ_CAT ILIKE ${like})`);
  }
  for (const [col, vals] of Object.entries(filters)) {
    const m = meta.colMap[col];
    if (!m || !Array.isArray(vals) || vals.length === 0) continue;
    if (m.base === 'calc') calcFilter = true;
    const names = [];
    let hasBlank = false;
    for (const v of vals) {
      if (v === '' || v == null) { hasBlank = true; continue; }
      names.push(`'${esc(v)}'`);
    }
    const parts = [];
    if (names.length) parts.push(`TO_VARCHAR(${m.expr}) IN (${names.join(', ')})`);
    if (hasBlank)     parts.push(`(${m.expr} IS NULL OR TO_VARCHAR(${m.expr}) = '')`);
    if (parts.length) clauses.push(`(${parts.join(' OR ')})`);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';

  const dir     = String(req.query.dir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const sortCol = meta.colMap[req.query.sort];
  const orderBy = sortCol ? `ORDER BY ${sortCol.expr} ${dir} ${nullsFor(dir)}` : 'ORDER BY s.ST_CD, p.MAJ_CAT';

  const cteHead = `WITH P AS (
      SELECT *, ROW_NUMBER() OVER (PARTITION BY MAJ_CAT ORDER BY ${meta.ssnOrder}) AS RN
      FROM ${T_PROD}
    ), D AS (
      ${dCte}
    )`;
  const calcJoins = `LEFT JOIN D d ON d.ST_CD = s.ST_CD AND d.MAJ_CAT = p.MAJ_CAT
      ${qtyJoinSql(qtyMonth)}`;

  const countSql = `${cteHead}
    SELECT COUNT(*) AS TOTAL
    FROM ${T_STORE} s
    CROSS JOIN (SELECT * FROM P WHERE RN = 1) p
    ${calcFilter ? calcJoins : ''}
    ${where}`;

  const dataSql = `${cteHead}
    SELECT ${meta.selectList}
    FROM ${T_STORE} s
    CROSS JOIN (SELECT * FROM P WHERE RN = 1) p
    ${calcJoins}
    ${where}
    ${orderBy}
    LIMIT ${limit} OFFSET ${off}`;

  const t0 = Date.now();
  const [cnt, rows] = await Promise.all([
    sf.queryOne(countSql, {}, { timeout: 600 }),
    sf.query(dataSql, {}, { timeout: 600 }),
  ]);

  res.json({
    data: rows,
    total: Number(cnt?.TOTAL || 0),
    page, limit,
    columns: meta.outOrder,
    ...extra,
    elapsed_ms: Date.now() - t0,
  });
}

/* ══════════════════════════════════════════════════════════════════════════
   AUTO SALE NEW — the same matrix over user-defined reference BLOCKS
   ══════════════════════════════════════════════════════════════════════════
   The fixed page has four windows (LW / L30D / MTD / L3M) anchored on today.
   This one takes any number of blocks, each with its own From / To and its own
   "measured as", the way the Contribution % Execute editor does:

     agg 'total'            SUM over the window — exactly what the fixed page
                            prints, so a block set to the LW dates reproduces
                            the LW_* columns to the paisa.
     agg 'avg', basis 'day' SUM / the block's Days.
     agg 'avg', basis 'month'
                            SUM / the number of calendar months THAT measure was
                            above zero in, per store x category — a category that
                            sold in one month of three is averaged over one.

   The revised quantity is the same GM%-floor rule over the block's own Q / V /
   GM. It is a ratio of V to GM, so it reads the same on a total or an average.
   Blocks arrive as JSON in `blocks`; nothing in them reaches SQL except dates
   that passed isDate() and a prefix built only from [A-Z0-9_]. */
const MAX_BLOCKS = 24;

const spanDays = (a, b) => Math.round((parse(b) - parse(a)) / 86400000) + 1;
const spanMonths = (a, b) => {
  const [y0, m0] = a.split('-').map(Number);
  const [y1, m1] = b.split('-').map(Number);
  return (y1 - y0) * 12 + (m1 - m0) + 1;
};

/** The four fixed windows as blocks — what the page opens with. */
function defaultBlocks(w) {
  const mk = (code, [frm, to], basis) => ({ code, label: code, frm, to, agg: 'total', basis });
  return [mk('LW', w.LW, 'day'), mk('L30D', w.L30D, 'day'), mk('MTD', w.MTD, 'day'), mk('L3M', w.L3M, 'month')];
}

/** Validate + normalise the posted blocks. Throws a 400-shaped Error. */
function parseBlocks(raw) {
  let list;
  try { list = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { list = null; }
  if (!Array.isArray(list) || !list.length) {
    const e = new Error('At least one reference block is needed.'); e.status = 400; throw e;
  }
  if (list.length > MAX_BLOCKS) {
    const e = new Error(`${MAX_BLOCKS} blocks is the limit.`); e.status = 400; throw e;
  }
  const used = new Set();
  return list.map((b, i) => {
    const no = i + 1;
    const label = String(b?.label || '').trim().slice(0, 60) || `REF${no}`;
    const frm = asDate(b?.frm);
    const to  = asDate(b?.to);
    if (!frm || !to) {
      const e = new Error(`REF-${no} (${label}) needs both a From and a To date.`); e.status = 400; throw e;
    }
    if (to < frm) {
      const e = new Error(`REF-${no} (${label}) runs backwards (${frm} to ${to}).`); e.status = 400; throw e;
    }
    const agg   = String(b?.agg || 'total').toLowerCase().startsWith('a') ? 'avg' : 'total';
    const basis = String(b?.basis || 'day').toLowerCase().startsWith('m') ? 'month' : 'day';
    const d = spanDays(frm, to);
    const autoDays = basis === 'month' ? Math.max(Math.round(d / spanMonths(frm, to)), 1) : d;
    const days = Number.isFinite(Number(b?.days)) && Number(b.days) >= 1 ? Math.round(Number(b.days)) : autoDays;

    /* The column prefix: the block's name, upper-cased, anything outside
       [A-Z0-9_] folded to '_'. "L-7 DAY" becomes L_7_DAY_ACT_SALE_Q. Two blocks
       with the same name get _2, _3 rather than one silently overwriting the
       other's columns. */
    let base = label.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '') || `REF${no}`;
    if (/^[0-9]/.test(base)) base = `R_${base}`;
    base = base.slice(0, 40);
    let key = base; let n = 2;
    while (used.has(key)) key = `${base}_${n++}`;
    used.add(key);

    return { no, key, label, frm, to, agg, basis, days };
  });
}

function blockDayrefCte(blocks) {
  const aggs = blocks.flatMap(b => MEASURES.map((m) => {
    const inWin = `CAL_DATE BETWEEN '${b.frm}' AND '${b.to}'`;
    const sum = `SUM(CASE WHEN ${inWin} THEN ${m} END)`;
    let expr = sum;
    if (b.agg === 'avg' && b.basis === 'day') expr = `${sum} / ${b.days}`;
    if (b.agg === 'avg' && b.basis === 'month') {
      expr = `${sum} / NULLIF(COUNT(DISTINCT CASE WHEN ${inWin} AND ${m} > 0 `
        + `THEN DATE_TRUNC('MONTH', CAL_DATE) END), 0)`;
    }
    return `ROUND(${expr}, 2) AS ${qid(`${b.key}_${m}`)}`;
  })).join(',\n        ');
  const scanStart = blocks.reduce((a, b) => (b.frm < a ? b.frm : a), blocks[0].frm);
  const scanEnd   = blocks.reduce((a, b) => (b.to > a ? b.to : a), blocks[0].to);
  return `SELECT ST_CD, MAJ_CAT,
        ${aggs}
      FROM ${T_DAYREF}
      WHERE CAL_DATE BETWEEN '${scanStart}' AND '${scanEnd}'
      GROUP BY ST_CD, MAJ_CAT`;
}

/* GET /auto-sale/blocks/defaults — the four fixed windows, resolved in IST, as
   blocks. The editor seeds from this and from Reset. */
router.get('/auto-sale/blocks/defaults', P_PLAN_OR_AJAY, asyncHandler(async (req, res) => {
  const w = windowsFromQuery(req.query);
  res.json({ blocks: defaultBlocks(w), qtyMonth: w.qtyMonth, today: w.today, maxBlocks: MAX_BLOCKS });
}));

/* GET /auto-sale/matrix-blocks — the matrix over the posted blocks. Same row
   universe, same master columns, same three month-keyed quantity joins. */
router.get('/auto-sale/matrix-blocks', P_PLAN_OR_AJAY, asyncHandler(async (req, res) => {
  let blocks;
  try { blocks = parseBlocks(req.query.blocks); } catch (e) {
    return res.status(e.status || 400).json({ error: e.message });
  }
  const w    = windowsFromQuery(req.query);          // only qtyMonth is read from it
  const meta = await getMatrixMeta(blocks.map(b => b.key));
  const calcColumns = meta.outOrder.filter(c => meta.colMap[c].base === 'calc');
  await serveMatrix(req, res, {
    meta, dCte: blockDayrefCte(blocks), qtyMonth: w.qtyMonth,
    extra: { blocks, qtyMonth: w.qtyMonth, today: w.today, calcColumns },
  });
}));

/* GET /auto-sale/matrix/distinct — values for one column's filter menu.
   Computed columns have no distinct list worth showing (they are per-row
   aggregates over a user-chosen window), so they answer [] rather than make the
   user wait for 315k DISTINCT numbers. Same as SQL Server. */
router.get('/auto-sale/matrix/distinct', P_PLAN_OR_AJAY, asyncHandler(async (req, res) => {
  const meta = await getMatrixMeta();
  const m = meta.colMap[req.query.col];
  if (!m) return res.status(400).json({ error: `Bad column: ${req.query.col}` });
  if (m.base === 'calc') return res.json({ values: [], capped: false });

  const tbl    = m.base === 'store' ? T_STORE : T_PROD;
  const col    = qid(m.raw);
  const search = (req.query.search || '').trim();
  const where  = `WHERE ${col} IS NOT NULL`
    + (search ? ` AND TO_VARCHAR(${col}) ILIKE '%${esc(search, 150)}%'` : '');

  const rows = await sf.query(
    `SELECT DISTINCT ${col} AS V FROM ${tbl} ${where} ORDER BY ${col} LIMIT ${DISTINCT_CAP}`);
  res.json({
    values: rows.map(r => (r.V == null ? '' : String(r.V))),
    capped: rows.length === DISTINCT_CAP,
  });
}));

module.exports = router;
