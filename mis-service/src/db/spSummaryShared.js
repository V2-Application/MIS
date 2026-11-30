'use strict';
/* ============================================================================
   spSummaryShared.js — the parts of SP Summary that must NOT differ per database
   ----------------------------------------------------------------------------
   Two routes serve the summary page: routes/spacePlan.js over DEMANFORCASTING and
   routes/akash/spacePlan.js over Snowflake. Their SQL genuinely differs — bracket
   versus double-quote quoting, ISNULL versus NVL, MIN versus ANY_VALUE — but three
   things must be IDENTICAL or the same page starts telling two stories:

     SUMMARY_LADDERS   which tier follows which
     SUMMARY_MEASURE   what is being summed
     summaryPivot      how long rows become the matrix, and where rounding happens

   They were duplicated in both routes first, which is exactly the setup where one
   side gets a fix and the other quietly does not. They live here instead, and each
   route keeps only its own dialect.
   ============================================================================ */

/** The drill ladders. A tier is only reachable once every tier above it has a value,
 *  which is what lets a route derive "the next tier" from the filters alone and keeps
 *  the client from having to know the hierarchy. */
const SUMMARY_LADDERS = {
  nat:   ['DIV', 'SUB_DIV', 'MAJ_CAT'],
  // THE STORE LENS OPENS ON THE STORE, not on the division: store -> division ->
  // floor -> sub-division -> category. That mirrors how ST_FLR_SUBDIVISION is actually
  // keyed (a store's floor holds its (DIV, SUB_DIV) placements), so each tier is a
  // question about the tier above it rather than a re-cut of the whole estate.
  //
  // Its first tier is therefore ~500 rows — every store — which is the point of the
  // lens and not a problem to design around: the rows come back pre-aggregated and
  // sorted by total, so the biggest stores are at the top.
  //
  // Grouping is per tier, so re-ordering a ladder changes what each tier ANSWERS and
  // never the figures: any complete path sums to the same number whichever way round
  // it runs. The ladder walk in the tests asserts exactly that.
  store: ['ST_CD', 'DIV', 'FL', 'SUB_DIV', 'MAJ_CAT'],
};

/** The measure, as it is physically spelled on a per-save table — spaces and
 *  parentheses included, because those tables are written in Fixture Core display
 *  order so the physical name IS the display header.
 *
 *  Verified on every accepted table on both databases (2026-09-10): all carry this
 *  exact spelling and none carries the FINAL_FIX_WITH_INC variant that RPT_MEASURES
 *  lists as an alternative, so no alts resolution is needed. */
const SUMMARY_MEASURE = 'FINAL FIX WITH INC (PUR)';

/** WHAT THE MATRIX ADDS UP — one, two or all three at once.
 *
 *  The page was built around a single column, FINAL FIX WITH INC (PUR), because that is
 *  the figure Space Plan is judged on. A planner reading it wants the display quantity
 *  beside it — the fixtures are what the quantity is planned INTO — and the value of
 *  that quantity, which is what a buyer actually signs off.
 *
 *  INITIAL DISP-V IS NOT A STORED COLUMN. It is the quantity times the average cost
 *  price, and it has to be computed ROW BY ROW — SUM(Q) * AVG(ACP) is a different and
 *  wrong number, because ACP varies per category and store. Hence `expr`, which
 *  multiplies inside the SUM.
 *
 *  `short` is what the grid prints under a month when more than one is on: a month
 *  column is ~70px, and "Final Fix with Inc (Pur)" does not fit under it.
 */
const SUMMARY_MEASURES = {
  FIX: {
    label: 'Final Fix with Inc (Pur)', short: 'FIX',
    cols: ['FINAL FIX WITH INC (PUR)'],
  },
  DISP_Q: {
    label: 'Initial Disp-Q', short: 'DISP-Q',
    cols: ['INITIAL DISP-Q'],
  },
  DISP_V: {
    label: 'Initial Disp-V', short: 'DISP-V',
    cols: ['INITIAL DISP-Q', 'ACP'],
    expr: true,
  },
};
const SUMMARY_MEASURE_KEYS = Object.keys(SUMMARY_MEASURES);

/** The measures a request asks for: `measures=FIX|DISP_Q`, in the canonical order above
 *  rather than the order they were ticked, so the columns under a month never reshuffle.
 *  Empty or unrecognised falls back to the one measure this page has always shown. */
function summaryMeasurePick(query) {
  const raw = String((query || {}).measures || '').trim();
  if (!raw) return ['FIX'];
  const want = new Set(raw.split(/[|,]/).map(s => s.trim().toUpperCase()).filter(Boolean));
  const picked = SUMMARY_MEASURE_KEYS.filter(k => want.has(k));
  return picked.length ? picked : ['FIX'];
}

/** A measure as an aggregate expression, with the caller's own identifier quoter —
 *  sf.q on Snowflake, [brackets] in T-SQL. The multiplication for DISP_V lives inside
 *  the SUM; COALESCE on the price so a row missing its ACP contributes nothing rather
 *  than turning the whole group NULL. */
function summaryMeasureExpr(key, q) {
  const m = SUMMARY_MEASURES[key] || SUMMARY_MEASURES.FIX;
  if (m.expr) return `SUM(${q(m.cols[0])} * COALESCE(${q(m.cols[1])}, 0))`;
  return `SUM(${q(m.cols[0])})`;
}

/** Every dimension a planner may group by, in the order the picker offers them.
 *
 *  All eleven are real columns on every accepted per-save table — verified on both
 *  databases 2026-09-11, 12/12 tables each. The WHITELIST is the security boundary as
 *  much as the UI one: a dim name reaches SQL as an identifier, which cannot be bound,
 *  so nothing outside this map is ever interpolated.
 *
 *  REV DIV / REV SUB-DIV sit beside their own division: they are the REVISED hierarchy
 *  the plan was actually built against, and coarser than the raw one (5 and 25 values
 *  against 13 and 56), which is what makes them the useful cut for a summary. */
const SUMMARY_DIMS = {
  ST_CD:       'Store',
  ST_NM:       'Store Name',
  STATE:       'State',
  ST_TTL_FIX:  'Store Fixture',
  FL:          'Floor',
  INSTALLED_FIX: 'Store Floor Fixture',
  SEG:         'Segment',
  DIV:         'Division',
  REV_DIV:     'Rev Division',
  SUB_DIV:     'Sub Division',
  REV_SUB_DIV: 'Rev Sub Division',
  MAJ_CAT:     'Maj Cat',
  SSN:         'Season',
};

/** The two dims that are NUMBERS on disk, not text.
 *
 *  ST_TTL_FIX is the store's total fixture count and INSTALLED_FIX the fixture on that
 *  floor — both FLOAT columns of the per-save tables, and both CONSTANT for the store
 *  (or the store and floor) they describe, which is what makes them groupable at all:
 *  grouping by one adds a column and no rows, where grouping by a real measure would
 *  give one group per distinct value.
 *
 *  Every other dim is compared and grouped as text — NVL(col, '') throughout — and
 *  Snowflake will not NVL a FLOAT with '': "Can not convert parameter '' of type
 *  [VARCHAR(0)] into expected type [FLOAT]". So a caller that turns a dim into SQL must
 *  cast these two first (TO_VARCHAR here, CAST(... AS varchar) in T-SQL). The cast is
 *  also what makes them render as 500 and 375 rather than 5.000000000000000e+02.
 *
 *  Not needed by the DEMANFORCASTING route: its rollup does not carry these columns, so
 *  its /dims endpoint — which filters to what the rollup HAS — simply never offers them. */
const SUMMARY_NUMERIC_DIMS = new Set(['ST_TTL_FIX', 'INSTALLED_FIX']);

/** The PHYSICAL column a dim key names, where the two differ.
 *
 *  The per-save tables are written in Fixture Core display order, so their column names
 *  ARE the display headers — spaces, hyphens and parentheses included. Two of the
 *  groupable dimensions are spelled "REV DIV" and "REV SUB-DIV" on disk, which cannot
 *  be dim KEYS: a key travels in the URL (group_by=REV_DIV, f_REV_DIV=GM) and is a
 *  property name in the JSON the page renders, and a space or a hyphen breaks both.
 *
 *  So the key is the identifier the API speaks and this is the column it reads. Every
 *  place a dim becomes SQL goes through summaryDimCol; every place it becomes a URL
 *  parameter, a response key or a cache key uses the dim key itself. Anything not
 *  listed here is spelled the same either way.
 *
 *  The DEMANFORCASTING route never needs this, because its rollup stores these columns
 *  under the KEY names — the mapping is applied once, when the rollup is landed. The
 *  Snowflake route reads the per-save tables directly, so it maps on every query. */
const SUMMARY_DIM_COL = {
  REV_DIV:     'REV DIV',
  REV_SUB_DIV: 'REV SUB-DIV',
};
const summaryDimCol = (key) => SUMMARY_DIM_COL[key] || key;

/** Dimension members SP Summary never shows.
 *
 *  FL = 'NA' is the placeholder floor, and it is PURE NOISE on this page. Measured on
 *  DEMANFORCASTING 2026-09-11: 177,623 rows of the rollup's 2,822,960 carry it — 6.3%
 *  of the table, across 492 of the 497 stores — and EVERY ONE OF THEM HAS VALUE = 0.
 *  Not null, not small: exactly zero, all 177,623. So they add a row per store to the
 *  store ladder and a row per combination to a grouped grid, all reading 0 or blank,
 *  and contribute nothing to any figure on the page.
 *
 *  HIDING THEM CANNOT MOVE A NUMBER, which is the only reason it is safe to do here
 *  rather than upstream. The grand total is 29,37,110 with them and 29,37,110 without.
 *  Anything with a real value stays — the other unusual floors ('-1', '0&1') all carry
 *  value and are left alone.
 *
 *  APPLIED IN THE QUERIES, NEVER IN THE ROLLUP. The rollup is a verbatim copy of the
 *  accepted plan and has to stay one, or "the rollup disagrees with the plan" stops
 *  meaning "it is stale". So the rows are still landed and still counted by
 *  ROW_COUNT — they are simply not read by this page.
 *
 *  Shared so both databases hide the same thing. A dim here is a KEY, checked against
 *  SUMMARY_DIMS, and its values are BOUND like any other filter value. */
const SUMMARY_EXCLUDE = {
  FL: ['NA'],
};

/** The columns a detail drill shows, in order.
 *
 *  Shared so both databases return the same shape and the page needs no per-variant
 *  column list. Every one is a real column on every per-save table; the measure is
 *  appended by the routes because its name needs dialect-specific quoting.
 *
 *  This is the identity of a plan row, not a re-selection of "interesting" fields:
 *  a planner checking a total needs to see exactly which rows carried it. */
const SUMMARY_DETAIL_COLS = [
  'ST_CD', 'ST_NM', 'STATE', 'FL', 'SEG',
  'DIV', 'REV_DIV', 'SUB_DIV', 'REV_SUB_DIV', 'MAJ_CAT', 'SSN',
];

/** How many GROUPED rows one page of a flat grid may return.
 *
 *  A flat grid groups by every chosen dim AT ONCE, so its row count is the product of
 *  the dims rather than one tier of a ladder. Measured on this database 2026-09-11:
 *  ST_CD alone is 497 rows, ST_CD+FL 1,688, ST_CD+DIV+FL 9,849, and all five store
 *  levels 271,348. The last is why this grid is PAGED at the server and never pivoted
 *  in the browser — a quarter of a million rows x 12 months is not a payload.
 *
 *  200 is the default page because that is about what fits a scroll box before a
 *  planner starts filtering instead of scrolling; 500 is the ceiling. */
const SUMMARY_FLAT_MAX = 500;
const SUMMARY_FLAT_DEFAULT = 200;

/** How many detail rows a page may return. A DIV row spans six figures of plan rows,
 *  so this is a hard ceiling rather than a hint. */
const SUMMARY_DETAIL_MAX = 500;

/** The ladder for a request: either a named preset or the planner's own GROUP BY.
 *
 *  `group_by=ST_CD,DIV,FL` wins over `mode`, so the two presets stay as one-click
 *  starting points while the picker can express anything — the levels ARE the group-by
 *  columns, in the order given, which is the whole point of letting them be chosen.
 *
 *  Returns { ladder, mode } or { error } so a caller answers 400 rather than silently
 *  falling back to a different grouping than the one asked for. Duplicates are dropped
 *  keeping first position: repeating a dim would add a tier that can only ever hold one
 *  row, and dropping it is friendlier than refusing the whole request. */
function summaryLadder(query) {
  const raw = String((query || {}).group_by || '').trim();
  if (raw) {
    const asked = raw.split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
    const bad = asked.filter(d => !SUMMARY_DIMS[d]);
    if (bad.length) {
      return { error: `not groupable: ${bad.join(', ')}`, allowed: Object.keys(SUMMARY_DIMS) };
    }
    const seen = new Set();
    const ladder = asked.filter(d => (seen.has(d) ? false : (seen.add(d), true)));
    if (!ladder.length) return { error: 'group_by named no usable dimension' };
    return { ladder, mode: 'custom' };
  }
  const mode = String((query || {}).mode || 'nat').toLowerCase();
  if (!SUMMARY_LADDERS[mode]) {
    return { error: 'mode must be nat or store, or pass group_by', expected: Object.keys(SUMMARY_LADDERS) };
  }
  return { ladder: SUMMARY_LADDERS[mode], mode };
}

/** The path already opened, in ladder order, from a request query.
 *
 *  Stops at the first tier with no value, so a stray ?fl= without ?st_cd= cannot skip
 *  a tier and silently widen the numbers. Returns the filters plus the tier that comes
 *  next (null at a leaf). */
function summaryPath(ladder, query) {
  const filters = [];
  for (const dim of ladder) {
    const v = (query || {})[dim.toLowerCase()];
    if (v === undefined || v === null || String(v) === '') break;
    filters.push({ dim, value: String(v) });
  }
  return { filters, next: ladder[filters.length] || null };
}

/** The dim filters for a DETAIL request.
 *
 *  Unlike summaryPath this is NOT ladder-ordered: a detail drill carries the values of
 *  whatever dims the grouped line was built from, and the line already knows them all,
 *  so there is no "next tier" to derive and no order to respect. Every key is checked
 *  against SUMMARY_DIMS before it can become an identifier.
 *
 *  Returns { filters } or { error }. An unknown dim is refused rather than ignored: a
 *  silently dropped filter would widen the detail beyond the rows the total came from,
 *  which is the one property this drill exists to guarantee. */
function summaryDetailFilters(query) {
  const filters = [];
  for (const [k, v] of Object.entries(query || {})) {
    const dim = String(k).toUpperCase();
    if (!SUMMARY_DIMS[dim]) continue;               // page/limit/plan_month/mode etc.
    if (v === undefined || v === null) continue;
    filters.push({ dim, value: String(v) });
  }
  return { filters };
}

/** Multi-value COLUMN FILTERS, from f_<DIM>=a|b|c.
 *
 *  A SEPARATE NAMESPACE from the drill path on purpose. The path already uses the
 *  bare dim name (?div=MENS) and means ONE value, the tier you opened; a column
 *  filter means "any of these" and must be able to coexist with it — you can be inside
 *  MENS and still filter STATE to three states. Sharing one namespace would make
 *  ?div=A|B ambiguous between the two.
 *
 *  Pipe-separated because a MAJ_CAT legitimately contains commas on this data. Values
 *  are returned for BINDING, never for interpolation; only the dim name becomes an
 *  identifier, and only after SUMMARY_DIMS.
 *
 *  Returns { filters } or { error }; an unknown dim is refused rather than ignored,
 *  because a silently dropped filter shows more data than was asked for. */
function summaryColFilters(query) {
  const filters = [];
  for (const [k, v] of Object.entries(query || {})) {
    if (!/^f_/i.test(k)) continue;
    const dim = String(k).slice(2).toUpperCase();
    if (!SUMMARY_DIMS[dim]) {
      return { error: `not filterable: ${String(k).slice(2)}`, allowed: Object.keys(SUMMARY_DIMS) };
    }
    const values = String(v).split('|').filter(x => x !== '');
    // An EMPTY list would mean "nothing matches", which is never what a cleared
    // filter intends, so it is dropped instead.
    if (values.length) filters.push({ dim, values });
  }
  return { filters };
}

/** The sort for the matrix rows: { key, dir }. `key` is a month label, 'TOTAL', or
 *  '__KEY__' for the tier member's own name.
 *
 *  Applied in summaryPivot, i.e. AFTER the pivot, and that is the only place it can
 *  be: the sortable columns are months, which are ROWS coming out of SQL and only
 *  become columns here. Sorting in SQL could not order by a month's value at all.
 *
 *  Defaults to TOTAL descending — how a planner reads a matrix, biggest first. */
function summarySort(query) {
  const key = String((query || {}).sort || '').trim();
  const dir = String((query || {}).dir || '').toLowerCase() === 'asc' ? 'asc' : 'desc';
  if (!key) return { key: 'TOTAL', dir: 'desc' };
  return { key, dir };
}

/** WHICH MONTHS THE MATRIX IS ASKED FOR: `months=SEP-26|OCT-26|...`, upper-cased.
 *
 *  Empty means EVERY accepted month, which is what an older page — or a request that
 *  has nothing to narrow — sends. The page opens on this month and the ones after it,
 *  because that is the plan still being worked on; the months already behind are one
 *  tick away in the picker rather than eleven columns in the way.
 *
 *  Month labels never reach SQL as text through this: they pick which accepted SAVES
 *  the query is built over, and each save's table name goes through SP_TABLE_RE (or its
 *  T-SQL twin) exactly as before. */
function summaryMonthPick(query) {
  const raw = String((query || {}).months || '').trim();
  if (!raw) return [];
  const out = new Set();
  for (const part of raw.split(/[|,]/)) {
    const m = part.trim().toUpperCase();
    if (m) out.add(m);
  }
  return [...out];
}

/** The accepted saves a request is over: every one of them, or only the months picked.
 *
 *  A pick that matches NOTHING returns nothing, and deliberately: the alternative —
 *  falling back to every month — would answer a narrowed question with the wide answer
 *  and look like the picker had been ignored. The endpoints already have a "nothing
 *  matches this selection" reply for that case. */
function summaryPickSaves(saves, picked) {
  if (!picked || !picked.length) return saves || [];
  const want = new Set(picked);
  return (saves || []).filter(s => want.has(String(s.PLAN_MONTH || '').trim().toUpperCase()));
}

/** One page of a flat grid: { limit, page, offset }. */
function summaryFlatPaging(query) {
  const q = query || {};
  const limit = Math.min(SUMMARY_FLAT_MAX,
    Math.max(1, parseInt(q.limit, 10) || SUMMARY_FLAT_DEFAULT));
  const page = Math.max(1, parseInt(q.page, 10) || 1);
  return { limit, page, offset: (page - 1) * limit };
}

/** Resolve a sort key against a flat grid's own columns.
 *
 *  A FLAT GRID SORTS IN SQL, and it has to: the rows are paged, so ordering after the
 *  fact would order one arbitrary page rather than the grid. That is the opposite of
 *  summarySort/summaryPivot, where the month columns exist only in JS — here they are
 *  built by conditional aggregation and so are real, orderable expressions.
 *
 *  Returns { kind, index } with kind 'dim' | 'month' | 'total' | 'key'. An unknown key
 *  falls back to TOTAL rather than erroring: a key can go stale simply by dropping the
 *  month or the level it named, and refusing the whole grid over a stale sort would
 *  strand the page.
 *
 *  NOTHING HERE REACHES SQL AS TEXT. The caller gets an index into its own dim and
 *  month arrays and builds a positional alias (D2, M7) from it, so a sort key — which
 *  is the one part of this a URL can set freely — never becomes an identifier. */
function summaryFlatSort(sort, dims, monthLabels, measures) {
  /* WHICH MEASURE A SORT MEANS, when a month carries several.
     The key is "SEP-26" or "TOTAL" as before, optionally with "#DISP_Q" on the end —
     the sub-column that was actually clicked. No suffix means the first measure, which
     is what a single-measure grid has always sorted by. The suffix is resolved to an
     INDEX here, like everything else in this function, so no part of a sort key ever
     reaches SQL as text. */
  const raw = String((sort || {}).key || 'TOTAL');
  const hash = raw.indexOf('#');
  const key = hash >= 0 ? raw.slice(0, hash) : raw;
  const mkeys = Array.isArray(measures) && measures.length ? measures : null;
  const wanted = hash >= 0 ? raw.slice(hash + 1).toUpperCase() : '';
  const mIdx = mkeys ? Math.max(0, mkeys.indexOf(wanted)) : 0;
  const outKey = mkeys && wanted && mkeys.includes(wanted) ? `${key}#${wanted}` : key;

  const dir = (sort || {}).dir === 'asc' ? 'asc' : 'desc';
  if (key === '__KEY__') return { kind: 'key', dir, key, measure: mIdx };
  if (key === 'TOTAL') return { kind: 'total', dir, key: outKey, measure: mIdx };
  const di = dims.indexOf(key.toUpperCase());
  if (di >= 0) return { kind: 'dim', index: di, dir, key: dims[di], measure: mIdx };
  const mi = monthLabels.indexOf(key);
  if (mi >= 0) return { kind: 'month', index: mi, dir, key: outKey, measure: mIdx };
  return { kind: 'total', dir: 'desc', key: 'TOTAL', measure: 0 };
}

/** SQL rows of a flat grid -> the payload the page renders.
 *
 *  The SQL already returns one row per group with the months as columns, so unlike
 *  summaryPivot there is nothing to transpose and nothing to sort — the server did
 *  both. This only renames the positional aliases back to real dim and month names and
 *  rounds once.
 *
 *  `footer` is the WHOLE selection's totals — { totals: { 'SEP-26': n, ... }, grand } —
 *  computed by its own GROUP BY PLAN_MONTH rather than by riding along as twelve window
 *  aggregates on the page query. Two things fall out of that: the page query loses
 *  twelve aggregate expressions, and the month columns become exactly the months the
 *  footer found, so a month with no rows under the current filter is absent rather than
 *  printed as a column of dots.
 *
 *  A cell that is null stays ABSENT, exactly as in summaryPivot: a group that did not
 *  exist in a month is not a group planned at zero.
 *
 *  ROUNDING HAPPENS ONCE, HERE. The SQL sums unrounded — see summaryPivot for what
 *  happens when it does not. */
function summaryFlatShape(sqlRows, dims, months, footer, meta) {
  const rows = sqlRows || [];
  const first = rows[0] || {};
  const totals = (footer || {}).totals || {};
  const keep = months
    .map((m, i) => ({ m, i }))
    .filter(({ m }) => totals[m.plan_month] !== undefined);

  /* ONE MEASURE OR SEVERAL, one shape each.
     With `meta.measures` a cell is an OBJECT keyed by measure — { FIX: 44, DISP_Q: 1180 }
     — and the SQL carries M{month}_{measure} and T{measure} aliases. Without it nothing
     changes: a cell is a number and the aliases are M{month} and TOTAL, which is what
     the single-measure caller (the T-SQL rollup) still sends. */
  const mk = Array.isArray(meta && meta.measures) && meta.measures.length ? meta.measures : null;
  const round = (v) => (v === null || v === undefined ? undefined : Math.round(Number(v)));
  const cellOf = (r, i) => {
    if (!mk) return round(r[`M${i}`]);
    const o = {};
    let any = false;
    mk.forEach((k, j) => {
      const v = round(r[`M${i}_${j}`]);
      if (v !== undefined) { o[k] = v; any = true; }
    });
    return any ? o : undefined;
  };
  const totalOf = (r) => {
    if (!mk) return round(r.TOTAL) || 0;
    const o = {};
    mk.forEach((k, j) => { o[k] = round(r[`T${j}`]) || 0; });
    return o;
  };

  const monthTotals = {};
  for (const { m } of keep) {
    const t = totals[m.plan_month];
    monthTotals[m.plan_month] = mk
      ? Object.fromEntries(mk.map(k => [k, Math.round(Number((t || {})[k] || 0))]))
      : Math.round(Number(t || 0));
  }

  const out = rows.map((r) => {
    const dimVals = {};
    dims.forEach((d, i) => { dimVals[d] = r[`D${i}`] == null ? '' : String(r[`D${i}`]); });
    const values = {};
    for (const { m, i } of keep) {
      const v = cellOf(r, i);
      if (v !== undefined) values[m.plan_month] = v;
    }
    return {
      // A composite key, because a flat row is identified by every dim at once. The
      // unit separator cannot occur in a dim value, so it cannot collide the way a
      // comma or a pipe could — MAJ_CAT values contain both.
      KEY_: dims.map(d => dimVals[d]).join('␟'),
      dims: dimVals,
      LABEL: r.LABEL || '',
      values,
      TOTAL: totalOf(r),
      ROW_COUNT: Number(r.ROW_COUNT || 0),
    };
  });

  const grand = (footer || {}).grand;
  return {
    ...meta,
    layout: 'flat',
    dims,
    // The PRIMARY measure names the grid, as it always did; the full list rides
    // alongside so the page knows how many columns sit under each month.
    measure: mk ? SUMMARY_MEASURES[mk[0]].label : SUMMARY_MEASURE,
    measures: mk ? mk.map(k => ({ key: k, ...SUMMARY_MEASURES[k] })) : undefined,
    months: keep.map(({ m }) => m),
    rows: out,
    month_totals: monthTotals,
    // The grand total and the row count are for the WHOLE selection, not this page —
    // a footer that only added up the visible page would disagree with the months grid
    // and make the paging look like missing data.
    grand_total: mk
      ? Object.fromEntries(mk.map(k => [k, Math.round(Number((grand || {})[k] || 0))]))
      : Math.round(Number(grand || 0)),
    total_rows: rows.length ? Number(first.N_GROUPS || 0) : 0,
    leaf: true,
    level: null,
  };
}

/** Long (month, key, value) rows -> the matrix the page renders.
 *
 *  A member missing from a month is left ABSENT rather than zero-filled: a category
 *  that did not exist in a month is not the same as one planned at zero, and the page
 *  shows the two differently.
 *
 *  ROUNDING HAPPENS ONCE, HERE, AND NEVER IN SQL. The first version rounded each tier
 *  member's SUM inside the query and then added those rounded values up, which made
 *  the numbers disagree with themselves: the months grid rounds one whole-table sum,
 *  so APR-27 came out 10 apart, and MENS read 7,20,622 at the DIV tier but 7,20,629
 *  once opened, because its seven sub-divisions had each been rounded first. The
 *  measure is a DECIMAL with real fractions, so summing rounded parts is simply a
 *  different calculation. Every SUM now crosses from SQL unrounded, is accumulated
 *  exactly, and is rounded only as the last step before serialising.
 *
 *  Displayed cells can still miss their row total by a unit or two — ordinary display
 *  rounding, unavoidable once each figure is an integer. What matters, and what holds,
 *  is that a total equals the total of the same underlying rows however it is reached.
 *
 *  Rows are ordered by row total descending, which is how a planner reads a matrix:
 *  biggest contributor first, regardless of which month it peaked in. */
function summaryPivot(flat, saves, meta) {
  const sort = meta.sort || { key: 'TOTAL', dir: 'desc' };
  const months = saves.map(s => ({
    plan_month: s.PLAN_MONTH,
    plan_dt: s.PLAN_DT,
    save_id: s.SAVE_ID,
    source_table: s.TABLE_NAME,
    saved_at: s.SAVED_AT,
  }));

  const byKey = new Map();
  const monthTotals = {};
  let grand = 0;
  for (const r of (flat || [])) {
    const key = String(r.KEY_ ?? '');
    const pm = String(r.PLAN_MONTH);
    const v = Number(r.VALUE || 0);
    let row = byKey.get(key);
    if (!row) {
      row = { KEY_: key, LABEL: r.LABEL || '', values: {}, ROW_COUNT: 0, TOTAL: 0 };
      byKey.set(key, row);
    }
    // A label only ever arrives on the store tier, and only via ANY_VALUE / MIN, so
    // the first non-empty one wins rather than the last.
    if (!row.LABEL && r.LABEL) row.LABEL = r.LABEL;
    row.values[pm] = (row.values[pm] || 0) + v;
    row.ROW_COUNT += Number(r.ROW_COUNT || 0);
    row.TOTAL += v;
    monthTotals[pm] = (monthTotals[pm] || 0) + v;
    grand += v;
  }

  const round = (o) => Object.fromEntries(
    Object.entries(o).map(([k, v]) => [k, Math.round(v)]));
  /* Sorted here because the sortable columns are MONTHS, which exist only after the
     pivot — SQL never sees them as columns and so could not order by one. A month a
     row has no value for sorts as -Infinity descending / +Infinity ascending, which
     keeps "missing" at the bottom either way rather than pretending it is zero. */
  const cmp = (a, b) => {
    if (sort.key === '__KEY__') {
      const c = String(a.KEY_).localeCompare(String(b.KEY_), undefined, { numeric: true });
      return sort.dir === 'asc' ? c : -c;
    }
    const pick = (r) => (sort.key === 'TOTAL' ? r.TOTAL : r.values[sort.key]);
    const av = pick(a), bv = pick(b);
    const miss = sort.dir === 'asc' ? Infinity : -Infinity;
    const x = av === undefined ? miss : av;
    const y = bv === undefined ? miss : bv;
    return sort.dir === 'asc' ? x - y : y - x;
  };
  const rows = [...byKey.values()]
    .sort(cmp)
    .map(r => ({ ...r, values: round(r.values), TOTAL: Math.round(r.TOTAL) }));

  return {
    ...meta,
    sort,
    measure: SUMMARY_MEASURE,
    months,
    rows,
    month_totals: round(monthTotals),
    grand_total: Math.round(grand),
    leaf: !meta.level,
  };
}

module.exports = {
  SUMMARY_MEASURES, SUMMARY_MEASURE_KEYS, summaryMeasurePick, summaryMeasureExpr,
  SUMMARY_LADDERS, SUMMARY_MEASURE, SUMMARY_DIMS,
  SUMMARY_DIM_COL, summaryDimCol, SUMMARY_EXCLUDE, SUMMARY_NUMERIC_DIMS,
  SUMMARY_DETAIL_COLS, SUMMARY_DETAIL_MAX,
  SUMMARY_FLAT_MAX, SUMMARY_FLAT_DEFAULT,
  summaryLadder, summaryPath, summaryPivot, summaryDetailFilters,
  summaryColFilters, summarySort,
  summaryMonthPick, summaryPickSaves,
  summaryFlatPaging, summaryFlatSort, summaryFlatShape,
};
