'use strict';
/* ============================================================================
   dayWisePivotPeriod.js — the COLUMN AXIS of the Day Wise Plan pivot
   ----------------------------------------------------------------------------
   Day Wise Plan's Pivot used to fold FY_MONTH across the top, inherited from
   Month Plan Saved whose rows ARE months. This page's rows are DAYS, so that
   summed ~30 values into one cell and the only way to see a date was to add it
   as a ROW dimension — which turns a pivot into a long flat list. The grid now
   offers Date or Month as the axis and sends its choice as ?period=.

   THIS TABLE IS SHARED BY BOTH BACKENDS ON PURPOSE. The same React page serves
   the live SQL Server route (routes/saleplan.js) and the Snowflake mirror
   (routes/akash/salePlan.js), and each has its own hand-written copy of the
   pivot export. A route that ignored ?period= would not fail — it would return
   a perfectly valid .xlsx folded on the OTHER axis than the screen the user
   pressed Excel on. One table, two dialects, no drift.

   It must also agree with PIVOT_PERIODS in frontend/src/pages/DayWisePlan.jsx,
   which is what produces the ?period= value.

   THE DAY AXIS SELECTS A STRING, NOT A DATE. A driver's DATE reaches JSON as a
   full timestamp whose text does not sort by day (and differs between mssql and
   Snowflake), while the pivot needs one stable key per day that also sorts. A
   formatted yyyy-mm-dd is both, and `dayLabelOf` derives the display label from
   it in JS so neither database owns a display format.
   ========================================================================= */

const DAY_LABEL_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
                          'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** '2026-09-01' -> '01 Sep (Tue)'. The weekday is the point of a day pivot. */
const dayLabelOf = iso => {
  const d = new Date(`${String(iso).slice(0, 10)}T00:00:00`);
  if (isNaN(d)) return String(iso);
  return `${String(d.getDate()).padStart(2, '0')} ${DAY_LABEL_MONTHS[d.getMonth()]} (${WEEKDAYS[d.getDay()]})`;
};

/** Rank of a CALENDAR month inside the fiscal year: Apr -> 0 … Mar -> 11. */
const fyMonthOrder = m => (Number(m) >= 4 ? Number(m) - 4 : Number(m) + 9);

const PERIODS = {
  date: {
    dims: ['CAL_DATE'],
    periodKey: 'CAL_DATE',
    labelKey:  'CAL_DATE_LABEL',        // filled in by labelRows() below
    // The KEY: what the period list returns and what the cell alias is named
    // after. Formatted, because a raw DATE is not one type across the paths
    // that carry it (JS Date / ISO string / epoch day count "20697").
    sfExpr:    `TO_VARCHAR(CAL_DATE, 'YYYY-MM-DD')`,
    mssqlExpr: `CONVERT(varchar(10), CAL_DATE, 23)`,
    // The MATCH: what each CASE arm compares. Deliberately NOT the formatted
    // key. One pivot is periods x metrics arms — 30 days x 6 metrics is 180 —
    // and every arm is evaluated per row, so matching on the formatted value
    // means 9,470,520 x 180 = 1.7 BILLION string conversions to answer a
    // question the DATE column answers directly. Measured on that session,
    // sorted page 1 of the 180-cell pivot: 7,261 ms -> 4,628 ms cold,
    // 575 ms -> 323 ms warm, byte-identical results.
    sfMatch:    { expr: 'CAL_DATE', lit: p => `DATE '${String(p).slice(0, 10)}'` },
    mssqlMatch: { expr: 'CAL_DATE', lit: p => `CONVERT(date,'${String(p).slice(0, 10)}')` },
    // yyyy-mm-dd sorts correctly as text; Number('2026-09-01') is NaN, so the
    // numeric comparator every other pivot uses would compare false forever
    // and leave the days in GROUP BY order.
    cmp: (a, b) => (String(a.num) < String(b.num) ? -1 : String(a.num) > String(b.num) ? 1 : 0),
    labelRows: rows => { for (const r of rows) r.CAL_DATE_LABEL = dayLabelOf(r.CAL_DATE); },
  },
  month: {
    dims: ['FY_MONTH', 'MONTH_YEAR'],
    periodKey: 'FY_MONTH',
    labelKey:  'MONTH_YEAR',
    // Already a number in the column, so key and match are the same thing.
    sfMatch:    { expr: 'FY_MONTH', lit: p => Number(p) },
    mssqlMatch: { expr: 'FY_MONTH', lit: p => Number(p) },
    // FY_MONTH is a CALENDAR number, so sorting it numerically lays a full
    // fiscal year out Jan-27, Feb-27, Mar-27, Apr-26 … — the same trap
    // frontend/src/lib/fiscalMonths.js was written for.
    cmp: (a, b) => fyMonthOrder(a.num) - fyMonthOrder(b.num),
    labelRows: () => {},
  },
  /* CALENDAR YEAR-MONTH (YYYYMM). Day Wise Plan Live stitches months from more
     than one FY (Oct-26 … Sep-27 is FY 2026-27 AND 2027-28), and on the `month`
     axis Sep-26 and Sep-27 are both FY_MONTH 9 — one column, two months summed.
     YYYYMM is unique across FYs and sorts in time order as a plain number. Same
     key as Month Plan Saved's multi-session pivot (PIVOT_YM in akash/salePlan.js). */
  ym: {
    dims: ['FY', 'FY_MONTH', 'MONTH_YEAR'],
    periodKey: 'FY_MONTH',
    labelKey:  'MONTH_YEAR',
    sfExpr:    `((CAST(LEFT(FY, 4) AS INT) + IFF(FY_MONTH < 4, 1, 0)) * 100 + FY_MONTH)`,
    mssqlExpr: `((CAST(LEFT(FY, 4) AS INT) + CASE WHEN FY_MONTH < 4 THEN 1 ELSE 0 END) * 100 + FY_MONTH)`,
    sfMatch:    { expr: `((CAST(LEFT(FY, 4) AS INT) + IFF(FY_MONTH < 4, 1, 0)) * 100 + FY_MONTH)`, lit: p => Number(p) },
    mssqlMatch: { expr: `((CAST(LEFT(FY, 4) AS INT) + CASE WHEN FY_MONTH < 4 THEN 1 ELSE 0 END) * 100 + FY_MONTH)`, lit: p => Number(p) },
    cmp: (a, b) => Number(a.num) - Number(b.num),
    labelRows: () => {},
  },
};

/** 202610 -> 'Oct-26'. */
const ymLabelOf = p => {
  const n = Number(p);
  if (!Number.isFinite(n)) return String(p);
  return `${DAY_LABEL_MONTHS[(n % 100) - 1] || n % 100}-${String(Math.floor(n / 100)).slice(2)}`;
};

/**
 * The row scope of every pivot read: one FY + optional session + months, or —
 * when the caller resolved several sessions itself (Day Wise Plan Live's
 * `scopes`) — that ready-made predicate instead. `scopeWhere` must already be
 * escaped SQL; the routes build it from mpdwScopeSql + mpdwColFilterSql.
 */
const scopeClause = ({ fy, sessionId, months, scopeWhere, dialect }) => (scopeWhere
  ? scopeWhere
  : `r.FY = '${dialect.esc(fy, 20)}'
      ${sessionId ? `AND r.SESSION_ID = '${dialect.esc(sessionId)}'` : ''}
      ${months.length ? `AND r.FY_MONTH IN (${months.map(Number).join(',')})` : ''}`);

/**
 * Resolve ?period=. Unknown or missing falls back to 'month', which is what
 * every caller did before this existed — an old bookmark keeps its old file.
 */
const resolvePivotPeriod = q => PERIODS[String(q || '').toLowerCase()] || PERIODS.month;

/* ════════════════════════════════════════════════════════════════════════════
   SERVER-SIDE PIVOT
   ----------------------------------------------------------------------------
   The Pivot grid was folded in the browser: it asked the -custom route for the
   period as a ROW dimension and turned it into columns in JS. On a day axis
   that is rows x 30, so Store Code x Category (315,684 combinations on the
   FY 2026-27 September session) meant fetching 9,470,520 rows to draw 315,684
   — refused by the row cap, and rightly: ~57M DOM cells.

   So the database pivots and pages instead, exactly as Month Plan Saved was
   changed to do on 2026-09-04 (measured there: 458 ms per page against ~90 s
   and an unresponsive tab):

     one SUM(CASE WHEN <period expr> = <p> THEN metric END) per period x metric,
     GROUP BY the row dimensions, ORDER BY, one page of rows.

   Cell aliases are "<period>__<METRIC>", which is the key the grid already
   reads, so the renderer needs no new shape.

   WHY THIS LIVES IN THE SHARED MODULE. Both backends have their own hand-written
   copy of this page's routes, and the two existing pivot builders
   (akash/salePlan.js planPivotSql, saleplan.js buildPivot) each hard-code a
   NUMERIC period: `= ${p}` unquoted, `periods.map(Number)`, and a /^(\d+)__/
   sort-key regex. A date period breaks all three. Rather than bend two live
   builders that serve four other pages, the day-wise shape is written once
   here and both routes hand it their dialect.
   ══════════════════════════════════════════════════════════════════════════ */

/** Largest page the client may ask for. */
const PIVOT_PAGE_MAX = 500;

/**
 * Ceiling on periods x metrics, i.e. the values in one pivot ROW.
 *
 * IT IS A COST CEILING, NOT A LAYOUT ONE. Each cell is its own
 * SUM(CASE WHEN <period> ...) arm evaluated against every source row, so the
 * query grows with the width of the grid. Measured on the 7-month
 * FY 2026-27 session (60,026,790 rows, 212 days, ST_CD x MAJ_CAT):
 *
 *     212 x 1 =   212 values/row   page 1 in    21 s
 *     212 x 3 =   636 values/row   page 1 in 1m 46 s
 *     212 x 6 = 1,272 values/row   CANCELLED at Snowflake's 300 s
 *                                  statement timeout — it cannot complete
 *
 * So a request past this cap is not "wide", it is unservable or close to it,
 * and refusing it in 200 ms beats timing out in five minutes. 366 keeps the
 * worst case near a minute; it still allows a full year of days at one metric
 * and two months of days at all six.
 *
 * THE SCREEN NO LONGER PAYS THIS. Both /month-plan-day-wise-pivot routes moved
 * to buildPivotLongSql, which asks for `metrics` aggregates instead of
 * `periods x metrics` and so costs the same whatever the width - the 1,272-cell
 * page in the table above now returns in 5.0 s instead of being cancelled. This
 * constant is now the WIDE builder's own default ceiling, and the wide builder
 * is only the .xlsx path (at PIVOT_EXPORT_CELL_CAP). Every number above still
 * describes what SUM(CASE) costs; it is kept because the export still spends it.
 */
const PIVOT_CELL_CAP = 366;

/**
 * The same ceiling for the .xlsx. It is higher than the grid's because a file
 * may be wider than a screen — but NOT 16,384 (Excel's column limit), which is
 * what it was first set to. That was the wrong question: the export runs the
 * same SUM(CASE) query the grid does, so a width the database cannot finish
 * produces a failed download rather than a wide spreadsheet, and at 1,272
 * values per row the measurement above says it cannot finish at all.
 *
 * 1,000 is the widest that still completes on the largest session measured
 * (636 values/row took 1m 46s for the aggregate). Past that, the honest answer
 * is the Month axis or fewer metrics, not a five-minute wait ending in a
 * cancelled statement.
 */
const PIVOT_EXPORT_CELL_CAP = 1_000;

/** Snowflake. Inside '...' a backslash is an escape character, so it is
 *  doubled before the quotes are; otherwise a value ending in a backslash
 *  closes the literal early. Cut first, then escape. */
const SF_DIALECT = {
  expr: 'sfExpr',
  match: 'sfMatch',
  nolock: '',
  esc: (v, n = 200) => String(v).slice(0, n).replace(/\\/g, '\\\\').replace(/'/g, "''"),
  page: (limit, offset) => `LIMIT ${limit} OFFSET ${offset}`,
};
/** SQL Server. Identifiers are double-quoted in both: the mssql driver runs
 *  with QUOTED_IDENTIFIER ON, so one alias syntax covers the pair. */
const MSSQL_DIALECT = {
  expr: 'mssqlExpr',
  match: 'mssqlMatch',
  nolock: 'WITH (NOLOCK)',
  // A backslash is plain text in T-SQL, so only quotes are doubled.
  esc: (v, n = 200) => String(v).slice(0, n).replace(/'/g, "''"),
  page: (limit, offset) => `OFFSET ${offset} ROWS FETCH NEXT ${limit} ROWS ONLY`,
};

/**
 * The period axis as SQL, for a given dialect.
 * The month axis pivots on the bare FY_MONTH column; the day axis pivots on the
 * formatted date, so its keys match what the -custom read and the .xlsx use.
 */
const periodExprFor = (period, dialect) => period[dialect.expr] || period.periodKey;

/** How one CASE arm tests for a period: `<column> = <typed literal>`. */
const periodMatch = (period, dialect, p) => {
  const m = period[dialect.match];
  return `${m.expr} = ${m.lit(p)}`;
};

/**
 * Build the period-list query: which columns this pivot will have.
 * `months` scopes the read (it is always FY_MONTH, whichever axis is chosen).
 */
/**
 * One pivot cell's aggregate. A metric is normally a column and is SUMmed. A
 * SHARE-OF-MONTH metric (Final Day %) is declared as { col, perLine } instead:
 * adding shares across stores and categories is meaningless (666 stores x 3% =
 * 2,000%), so it is SUM(share) / the number of distinct plan lines (store x
 * category x month) in the cell — the same rule the grouped view uses, so a
 * whole month reads 100% and one day reads its average share of the month.
 * `cond` (optional) restricts the cell to one period of the wide layout.
 */
function metricCellSql(cfg, cond = null) {
  const col = typeof cfg === 'object' ? cfg.col : cfg;
  const sum = cond ? `SUM(CASE WHEN ${cond} THEN COALESCE(${col},0) ELSE 0 END)` : `SUM(COALESCE(${col},0))`;
  if (typeof cfg !== 'object' || !cfg.perLine) return sum;
  const lines = cond ? `COUNT(DISTINCT CASE WHEN ${cond} THEN ${cfg.perLine} END)` : `COUNT(DISTINCT ${cfg.perLine})`;
  return `${sum} / NULLIF(${lines}, 0)`;
}

function pivotPeriodsSql({ table, fy, sessionId, months, period, dialect, scopeWhere }) {
  const pExpr = periodExprFor(period, dialect);
  return `
    SELECT ${pExpr} AS P
    FROM ${table} r ${dialect.nolock}
    WHERE ${scopeClause({ fy, sessionId, months, scopeWhere, dialect })}
    GROUP BY ${pExpr}
    ORDER BY ${pExpr}`;
}

/**
 * Snowflake only. For a DATE axis: each day's LYSP date, so the day's column
 * header can carry both. `table` must expose LYSP_DATE (the derived day-wise
 * table). LYS_DATE comes from each store's calendar, so a day can map to more
 * than one LY date across stores — MODE() names the one most rows use.
 */
function pivotDayLyspSql({ table, fy, sessionId, months, dialect, scopeWhere }) {
  return `
    SELECT TO_VARCHAR(r.CAL_DATE, 'YYYY-MM-DD') AS P,
           TO_VARCHAR(MODE(r.LYSP_DATE), 'YYYY-MM-DD') AS L
    FROM ${table} r
    WHERE ${scopeClause({ fy, sessionId, months, scopeWhere, dialect })}
    GROUP BY TO_VARCHAR(r.CAL_DATE, 'YYYY-MM-DD')`;
}

/**
 * Build one page of an already-pivoted grid, plus its grand totals.
 *
 * `periods` are the axis values in display order (from pivotPeriodsSql, then
 * ordered by the period's own comparator — FY_MONTH needs fiscal ranking).
 * Returns { error } instead of throwing, like every other builder here.
 */
function buildPivotPageSql(q, {
  table, fy, sessionId, months, period, dialect, dimCfg, metricCfg, periods, scopeWhere,
  cellCap = PIVOT_CELL_CAP, round = false,
}) {
  // The axis is supplied BY the pivot, so a caller that also lists it among
  // group_cols (the old client-side shape, or an old bookmark) gets it dropped
  // rather than doubled onto both axes.
  const skip = new Set([...period.dims, period.periodKey, period.labelKey]);
  const dimKeys = String(q.group_cols || '').split(',').map(x => x.trim().toUpperCase())
    .filter(x => dimCfg[x] && !skip.has(x));
  const metricKeys = String(q.metric_cols || '').split(',').map(x => x.trim().toUpperCase())
    .filter(x => metricCfg[x]);

  if (!dimKeys.length)    return { error: 'At least one valid group_col required' };
  if (!metricKeys.length) return { error: 'At least one valid metric_col required' };
  if (!periods.length)    return { error: 'No periods found for this selection' };

  const cells = periods.length * metricKeys.length;
  if (cells > cellCap) {
    // NAME THE COMBINATION THAT WOULD WORK. "Pick fewer months" is true and
    // useless: the reader cannot tell whether that means one fewer or five.
    // Every value here is already known, so the arithmetic is free.
    const unit = period === PERIODS.date ? 'day' : 'month';
    const fitMetrics = Math.floor(cellCap / periods.length);
    const fitPeriods = Math.floor(cellCap / metricKeys.length);
    const ways = [];
    if (fitMetrics >= 1) {
      ways.push(`${fitMetrics} metric${fitMetrics === 1 ? '' : 's'} across all ${periods.length} ${unit}s`);
    }
    if (fitPeriods >= 1 && period === PERIODS.date) {
      ways.push(`all ${metricKeys.length} metrics across about ${fitPeriods} days (roughly `
              + `${Math.max(1, Math.round(fitPeriods / 30))} month${fitPeriods >= 45 ? 's' : ''})`);
    }
    return {
      error: `${periods.length} ${unit} columns x ${metricKeys.length} metrics is ${cells} values `
           + `per row. A pivot that wide is not slow to draw — it is slow to COMPUTE: every value `
           + `is its own conditional sum over the whole plan, and past about ${cellCap} the query `
           + `runs for minutes or is cancelled by the database outright.`,
      hint: (ways.length ? `This scope fits ${ways.join(', or ')}. ` : '')
          + 'Switching the columns to Month is the fast answer — one column per month, seconds.',
      cells, cell_cap: cellCap,
    };
  }

  const dimSelect = [], groupBy = [];
  for (const k of dimKeys) {
    const { expr, maxOnly } = dimCfg[k];
    if (maxOnly) dimSelect.push(`MAX(${expr}) AS ${k}`);
    else { dimSelect.push(`${expr} AS ${k}`); groupBy.push(expr); }
  }
  if (!groupBy.length) return { error: 'No groupable dim columns found' };

  /* `round` (the exports): every cell rounded IN THE DATABASE, 2 decimals, a share
     metric (perLine) 6. Measured 23-Oct-2026 on Day Wise Plan Live (Oct + Nov,
     61 days x 2 metrics, 50 stores = 23,000 rows): the query answers in ~2 s, then
     the full-precision FLOATs crawl through the Node driver — 1.4M rows took 3.5 s
     as one integer column and 102 s as two FLOATs. Back to back, rounded 114 s /
     155 s vs 214 s unrounded. The grid shows 2 decimals; the file loses nothing
     a reader sees. */
  const cellSelect = [];
  for (const p of periods) {
    for (const m of metricKeys) {
      const cell = metricCellSql(metricCfg[m], periodMatch(period, dialect, p));
      const dp = typeof metricCfg[m] === 'object' && metricCfg[m].perLine ? 6 : 2;
      cellSelect.push(`${round ? `ROUND(${cell}, ${dp})` : cell} AS "${p}__${m}"`);
    }
  }

  const fromSql = `
    FROM ${table} r ${dialect.nolock}
    WHERE ${scopeClause({ fy, sessionId, months, scopeWhere, dialect })}`;

  // Sort: a "<period>__<METRIC>" cell, or a row dimension, else the dimensions.
  // The dimensions are ALWAYS appended as tiebreakers — without a total order,
  // paging can repeat or skip rows between pages.
  //
  // The cell pattern is deliberately NOT /^(\d+)__/ like the two numeric
  // builders: a day key is 2026-09-01. Membership in `periods` is what makes it
  // safe to interpolate, not the character class.
  const dir = String(q.sort_dir).toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  const sortCol = String(q.sort_col || '').trim();
  const cut = sortCol.lastIndexOf('__');
  const sortP = cut > 0 ? sortCol.slice(0, cut) : '';
  const sortM = cut > 0 ? sortCol.slice(cut + 2).toUpperCase() : '';
  let orderBy;
  if (sortM && metricCfg[sortM] && periods.some(p => String(p) === sortP)) {
    orderBy = `"${sortP}__${sortM}" ${dir}, ${groupBy.join(', ')}`;
  } else if (dimKeys.includes(sortCol.toUpperCase()) && !dimCfg[sortCol.toUpperCase()].maxOnly) {
    orderBy = `${dimCfg[sortCol.toUpperCase()].expr} ${dir}, ${groupBy.join(', ')}`;
  } else {
    orderBy = groupBy.join(', ');
  }

  const limit  = Math.min(PIVOT_PAGE_MAX, Math.max(1, Number(q.limit) || 200));
  const offset = Math.max(0, (Math.max(1, Number(q.page) || 1) - 1) * limit);

  // COUNT(*) OVER () rides along on the page query: the window is evaluated over
  // the whole grouped set before the page is cut, so the true row count is free.
  // A separate COUNT would be a third full aggregation, and these warehouses are
  // Small with max_cluster_count=1 — concurrent queries queue rather than spread
  // out, so fewer of them beats more.
  return {
    dimKeys, metricKeys, limit, offset,
    pageSql: `
    SELECT ${[...dimSelect, ...cellSelect].join(',\n           ')},
           COUNT(*) OVER () AS "_TOTAL_ROWS"${fromSql}
    GROUP BY ${groupBy.join(', ')}
    ORDER BY ${orderBy}
    ${dialect.page(limit, offset)}`,
    // The same grid with no page cut and no COUNT(*) OVER (): for the .xlsx,
    // which streams every row. One row per dimension combination, already
    // folded — NOT the dims x periods rows the old export pulled into memory.
    allSql: `
    SELECT ${[...dimSelect, ...cellSelect].join(',\n           ')}${fromSql}
    GROUP BY ${groupBy.join(', ')}
    ORDER BY ${orderBy}`,
    // Grand totals over EVERY group, not just the page on screen. This is a
    // second full aggregation of the same 9.47M rows, so the caller asks for it
    // once per configuration and keeps it while paging — otherwise every page
    // turn pays for a number that cannot change between pages.
    totalsSql: `
    SELECT ${cellSelect.join(',\n           ')}${fromSql}`,
  };
}


/* ============================================================================
   LONG FORM — the same pivot without the periods x metrics CASE arms
   ----------------------------------------------------------------------------
   buildPivotPageSql emits one conditional aggregate PER CELL, so its cost is
   periods x metrics: 212 days x 6 metrics = 1,272 arms, each evaluated over
   every one of the 60M source rows. That is what PIVOT_CELL_CAP exists to
   refuse, and on the 7-month session 1,272 arms is not slow but UNSERVABLE —
   cancelled at Snowflake's 300 s statement timeout.

   This shape asks the database for the same numbers in LONG form — one row per
   (dimension combo, period) carrying the metrics as plain columns — and folds
   it to wide in JS. There are then `metrics` aggregates instead of
   `periods x metrics`, so THE COST NO LONGER DEPENDS ON HOW MANY COLUMNS THE
   PIVOT HAS. Measured on that same 7-month session (60,026,790 rows, 212 days,
   319,130 combos), the 1,272-cell page that used to be cancelled:

       page 1 of 200   2.8 s   (37,156 long rows folded to 200 wide)
       grand totals    3.3 s   (212 long rows folded to 1)

   WHY THE PAGE IS TWO QUERIES, NOT ONE. The long rows carry no page order and
   no row count, so `keysSql` settles both — it is the narrow aggregate the old
   builder already ran, minus the cells — and `cellsSql` then re-derives the
   same page inside a CTE and joins it. The key aggregation therefore happens
   twice, which the 2.8 s above already includes: it is a GROUP BY over columns
   the scan reads anyway, and it buys a dialect-portable page (a 200-key
   `WHERE (a,b) IN ((..),(..))` is Snowflake-only, and 200 OR-ed AND pairs stop
   the join filter working).

   THE SORT STILL RANKS EVERY ROW. Sorting by a cell costs ONE conditional sum
   in keysSql — the sorted column — not 1,272.

   Cells are matched on the RAW period column and only FORMATTED on the way
   out, for the reason `sfMatch` exists: formatting 60M values to compare them
   as text is 1.7 billion string conversions, while formatting the 37K rows
   that survive the GROUP BY is free.
   ========================================================================= */

/** The pieces both long-form queries share: which dims group, which sort. */
function planPivotLong(q, { period, dimCfg, metricCfg, periods }) {
  const skip = new Set([...period.dims, period.periodKey, period.labelKey]);
  const dimKeys = String(q.group_cols || '').split(',').map(x => x.trim().toUpperCase())
    .filter(x => dimCfg[x] && !skip.has(x));
  const metricKeys = String(q.metric_cols || '').split(',').map(x => x.trim().toUpperCase())
    .filter(x => metricCfg[x]);

  if (!dimKeys.length)    return { error: 'At least one valid group_col required' };
  if (!metricKeys.length) return { error: 'At least one valid metric_col required' };
  if (!periods.length)    return { error: 'No periods found for this selection' };

  // maxOnly dims are attributes of the group, not part of its key, so they can
  // only come from keysSql - the cells query has nothing to join them on.
  const groupKeys = dimKeys.filter(k => !dimCfg[k].maxOnly);
  if (!groupKeys.length) return { error: 'No groupable dim columns found' };
  return { dimKeys, metricKeys, groupKeys };
}

/**
 * The long-form page: { keysSql, cellsSql, totalsSql } plus what the fold needs.
 * No cell cap - this shape does not have one to hit.
 */
function buildPivotLongSql(q, {
  table, fy, sessionId, months, period, dialect, dimCfg, metricCfg, periods, scopeWhere,
}) {
  const plan = planPivotLong(q, { period, dimCfg, metricCfg, periods });
  if (plan.error) return plan;
  const { dimKeys, metricKeys, groupKeys } = plan;

  const fromSql = `
    FROM ${table} r ${dialect.nolock}
    WHERE ${scopeClause({ fy, sessionId, months, scopeWhere, dialect })}`;

  const dimSelect = [], groupBy = [];
  for (const k of dimKeys) {
    const { expr, maxOnly } = dimCfg[k];
    if (maxOnly) dimSelect.push(`MAX(${expr}) AS ${k}`);
    else { dimSelect.push(`${expr} AS ${k}`); groupBy.push(expr); }
  }

  // Sorting by a cell needs that ONE cell computed on the keys query. Same
  // parse as the wide builder: membership in `periods` is what makes the
  // period safe to interpolate, not a character class.
  const dir = String(q.sort_dir).toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  const sortCol = String(q.sort_col || '').trim();
  const cut = sortCol.lastIndexOf('__');
  const sortP = cut > 0 ? sortCol.slice(0, cut) : '';
  const sortM = cut > 0 ? sortCol.slice(cut + 2).toUpperCase() : '';
  let sortSelect = '', orderBy;
  if (sortM && metricCfg[sortM] && periods.some(x => String(x) === sortP)) {
    sortSelect = `,
           ${metricCellSql(metricCfg[sortM], periodMatch(period, dialect, sortP))} AS "_SORT"`;
    orderBy = `"_SORT" ${dir}, ${groupBy.join(', ')}`;
  } else if (dimKeys.includes(sortCol.toUpperCase()) && !dimCfg[sortCol.toUpperCase()].maxOnly) {
    orderBy = `${dimCfg[sortCol.toUpperCase()].expr} ${dir}, ${groupBy.join(', ')}`;
  } else {
    orderBy = groupBy.join(', ');
  }

  const limit  = Math.min(PIVOT_PAGE_MAX, Math.max(1, Number(q.limit) || 200));
  const offset = Math.max(0, (Math.max(1, Number(q.page) || 1) - 1) * limit);

  // The page's keys, in order, with the true row count riding along.
  const keysSql = `
    SELECT ${dimSelect.join(',\n           ')}${sortSelect},
           COUNT(*) OVER () AS "_TOTAL_ROWS"${fromSql}
    GROUP BY ${groupBy.join(', ')}
    ORDER BY ${orderBy}
    ${dialect.page(limit, offset)}`;

  // The cells for exactly those keys. The CTE repeats the page so the two
  // agree by construction rather than by the caller passing 200 literals.
  const pKey   = periodExprFor(period, dialect);
  const pGroup = period[dialect.match].expr;
  const joinOn = groupKeys
    .map((k, i) => `pg."_K${i}" = ${dimCfg[k].expr}`).join(' AND ');
  const cellSelect = metricKeys
    .map((m, i) => `${metricCellSql(metricCfg[m])} AS "M${i}"`).join(',\n           ');
  const cellsSql = `
    WITH pg AS (
    SELECT ${groupKeys.map((k, i) => `${dimCfg[k].expr} AS "_K${i}"`).join(', ')}${sortSelect}${fromSql}
    GROUP BY ${groupBy.join(', ')}
    ORDER BY ${orderBy}
    ${dialect.page(limit, offset)}
    )
    SELECT ${groupKeys.map(k => `${dimCfg[k].expr} AS ${k}`).join(', ')},
           ${pKey} AS "_P",
           ${cellSelect}
    FROM ${table} r ${dialect.nolock}
    JOIN pg ON ${joinOn}
    WHERE ${scopeClause({ fy, sessionId, months, scopeWhere, dialect })}
    GROUP BY ${groupBy.join(', ')}, ${pGroup}`;

  // Grand totals over EVERY group: one row per period, folded to one wide row.
  const totalsSql = `
    SELECT ${pKey} AS "_P",
           ${cellSelect}${fromSql}
    GROUP BY ${pGroup}`;

  return { dimKeys, metricKeys, groupKeys, limit, offset, keysSql, cellsSql, totalsSql };
}

/** The wide cell name the grid reads. Identical to the wide builder's alias. */
const cellNameOf = (p, m) => `${p}__${m}`;

/**
 * Fold long cell rows onto the page's key rows.
 *
 * Every cell is filled, missing ones with 0, because the wide builder's
 * `ELSE 0` meant a combination with no rows for a period read 0 and not blank -
 * and the grid's formatting and its CSV both depend on that staying true.
 */
function foldPivotRows(keyRows, cellRows, { groupKeys, metricKeys, periods }) {
  const at = new Map();
  const rows = keyRows.map(r => {
    const out = { ...r };
    delete out._TOTAL_ROWS; delete out._SORT;
    for (const p of periods) for (const m of metricKeys) out[cellNameOf(p, m)] = 0;
    at.set(groupKeys.map(k => String(r[k] ?? '')).join('\u0001'), out);
    return out;
  });
  for (const c of cellRows) {
    const out = at.get(groupKeys.map(k => String(c[k] ?? '')).join('\u0001'));
    if (!out) continue;                       // a key the page did not ask for
    const p = String(c._P);
    metricKeys.forEach((m, i) => { out[cellNameOf(p, m)] = Number(c[`M${i}`]) || 0; });
  }
  return rows;
}

/** The same fold for the grand-total row: one object, every cell present. */
function foldPivotTotals(totalRows, { metricKeys, periods }) {
  const out = {};
  for (const p of periods) for (const m of metricKeys) out[cellNameOf(p, m)] = 0;
  for (const c of totalRows) {
    const p = String(c._P);
    metricKeys.forEach((m, i) => { out[cellNameOf(p, m)] = Number(c[`M${i}`]) || 0; });
  }
  return out;
}

/** Label a period value for the column header. */
const periodLabelOf = (period, p) =>
  (period === PERIODS.date ? dayLabelOf(p) : period === PERIODS.ym ? ymLabelOf(p) : String(p));

module.exports = {
  PERIODS, resolvePivotPeriod, dayLabelOf, fyMonthOrder,
  SF_DIALECT, MSSQL_DIALECT, PIVOT_PAGE_MAX, PIVOT_CELL_CAP, PIVOT_EXPORT_CELL_CAP,
  pivotPeriodsSql, pivotDayLyspSql, buildPivotPageSql, periodLabelOf,
  buildPivotLongSql, foldPivotRows, foldPivotTotals, cellNameOf,
};
