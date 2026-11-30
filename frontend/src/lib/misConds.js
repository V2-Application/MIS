// ============================================================================
// misConds.js - the MIS report condition vocabulary
// ----------------------------------------------------------------------------
// The operator sets each control offers, the "is any of / is none of" pair the
// engine treats specially, and the two readers a saved condition goes through:
// condLabel() for the header chip and splitConds() for the request. Shared by
// the MIS Reports page (which owns the controls) and the Trend page.
//
// WHY THIS IS NOT IN THE PAGE FILE: React Fast Refresh only hot-patches a module
// whose exports are ALL components. One plain value exported beside a component makes
// it bail, and Vite then remounts the whole app - every open grid re-fetches, every
// filled filter panel is lost - on each save of that file. Production serves this app
// with `npm run dev` (vite.config.js), so it hit real users, not just whoever was
// editing. See contexts/useAuth.js for the Vite log line.
// ============================================================================

/* ══ THE COLUMN HEADER MENU — sort and filter, the way a spreadsheet does it ══════════════════
 *
 * TWO FILTER SHAPES, AND THEY ARE NOT INTERCHANGEABLE.
 *
 *   "Is any of"   a tick-list of the column's own values. Becomes a `filters` entry, which the
 *                 engine applies in the INNER scan — it prunes the fact read, and it is also the
 *                 only shape an export split understands.
 *   everything    contains / begins with / >= / between / is blank … Becomes a `col_filters`
 *   else          entry, applied to the FINISHED result, because a measure does not exist until
 *                 after the aggregation and ILIKE is not a value list.
 *
 * Both are per-run and neither is written back to the saved definition: a filter one person set to
 * look at one store must not become what the report means for everyone else, or for the schedules
 * that dump it.
 *
 * ONE CONDITION PER COLUMN, like Excel. Stacking two on the same column is state nobody can read
 * off a header, and everything it would buy is already reachable by choosing another operator.
 */
export const IN_OP = 'in';

export const BLANK_OPS = [['nonblank', 'Is not blank'], ['blank', 'Is blank']];

export const LIKE_OPS = [['like', 'Matches pattern'], ['not_like', 'Does not match pattern']];

export const NOT_IN_OP = 'not_in';

export const IS_LIST = (op) => op === IN_OP || op === NOT_IN_OP;

export const LIST_OPS = [[IN_OP, 'Is any of'], [NOT_IN_OP, 'Is none of']];

export const TXT_OPS = [
  ...LIST_OPS, ['contains', 'Contains'], ['not_contains', 'Does not contain'],
  ['starts', 'Begins with'], ['ends', 'Ends with'], ...LIKE_OPS, ...BLANK_OPS,
];

export const NUM_OPS = [
  ['gte', 'Greater than or equal'], ['gt', 'Greater than'],
  ['lte', 'Less than or equal'], ['lt', 'Less than'],
  ['eq', 'Equals'], ['ne', 'Does not equal'], ['between', 'Between'], ...BLANK_OPS,
];

export const MEAS_OPS = [...NUM_OPS.filter(([o]) => o !== 'blank' && o !== 'nonblank'),
                  ...LIST_OPS, ...BLANK_OPS];

export const ALL_OPS = [
  ...LIST_OPS,
  ['between', 'Between'],
  ['gte', 'Greater than or equal'], ['gt', 'Greater than'],
  ['lte', 'Less than or equal'], ['lt', 'Less than'],
  ['eq', 'Equals'], ['ne', 'Does not equal'],
  ['contains', 'Contains'], ['not_contains', 'Does not contain'],
  ['starts', 'Begins with'], ['ends', 'Ends with'],
  ...LIKE_OPS,
  ...BLANK_OPS,
];

// The engine keeps at most 500 values from an "is any of" list. Silently returning the wrong rows
// is far worse than refusing the pick, so the cap is enforced here, where it can be explained.
export const MAX_IN_VALUES = 500;

export const opName = (op) => (ALL_OPS.find(([k]) => k === op) || NUM_OPS.find(([k]) => k === op)
                        || [op, op])[1];

export function condLabel(cond) {
  if (!cond) return '';
  if (IS_LIST(cond.op) && Array.isArray(cond.vals)) {
    const one = cond.vals.length === 1;
    if (cond.op === IN_OP) return one ? `= ${cond.vals[0]}` : `${cond.vals.length} values`;
    return one ? `≠ ${cond.vals[0]}` : `not ${cond.vals.length} values`;
  }
  if (cond.op === 'between') return `${cond.v1} – ${cond.v2}`;
  if (cond.op === 'blank' || cond.op === 'nonblank') return opName(cond.op);
  return `${opName(cond.op)} ${cond.v1}`;
}

export function splitConds(conds) {
  const filters = {};
  const colFilters = [];
  Object.entries(conds || {}).forEach(([col, c]) => {
    if (!c) return;
    // "Is none of" has no `filters` shape - an IN list cannot say NOT - so it travels with the
    // rest and is applied to the finished column.
    if (c.op === IN_OP) filters[col] = c.vals;
    else colFilters.push({ col, op: c.op, v1: c.v1, v2: c.v2, vals: c.vals });
  });
  return { filters, colFilters };
}

/* ══ THE CONDITION EDITOR'S OWN ROUND TRIP ═══════════════════════════════════════════════════
 *
 * The editor edits ONE flat list of {col, op, v1, v2} rows - that is the only shape a person can
 * read off a screen. The engine takes three fields, and which one a row lands in is decided by
 * what it names and how:
 *
 *   a DIMENSION, "is any of"   -> filters     : a plain value list, matched INSIDE the scan. The
 *                                               export split reads this map directly, which is
 *                                               why it keeps its own field.
 *   a DIMENSION, anything else -> dim_filters : inside the scan too, against the raw column
 *                                               (f.ST_CD, sm.CLUSTER, pv.SUB_DIVISION).
 *   a MEASURE                  -> col_filters : on the finished total, the only place one exists.
 *
 * `dims` IS THE WHOLE CATALOGUE, not the report's Group by. A dimension condition goes into the
 * scan, so it needs no column in the output: "CLUSTER equals NORTH" narrows a report grouped on
 * store and category without adding a CLUSTER column that would split every row.
 *
 * Lives here rather than in the page because two pages now write conditions - the report builder
 * and the two trend pages - and a second copy of this split is a second thing to get wrong.
 */
export function condsToDef(rows, dims = []) {
  const filters = {};
  const colFilters = [];
  const dimFilters = [];
  for (const r of rows || []) {
    const col = String(r.col || '').trim();
    if (!col) continue;                       // a row nobody finished picking a column for
    const isDim = dims.includes(col);
    const bucket = isDim ? dimFilters : colFilters;
    if (IS_LIST(r.op)) {
      const vals = String(r.v1 ?? '').split(',').map(v => v.trim()).filter(Boolean);
      if (!vals.length) continue;
      if (r.op === IN_OP && isDim) filters[col] = vals;
      else bucket.push({ col, op: r.op, vals });
    } else if (r.op === 'blank' || r.op === 'nonblank') {
      bucket.push({ col, op: r.op });
    } else if (r.op === 'between') {
      if (String(r.v1 ?? '') !== '' && String(r.v2 ?? '') !== '')
        bucket.push({ col, op: r.op, v1: r.v1, v2: r.v2 });
    } else if (String(r.v1 ?? '') !== '') {
      bucket.push({ col, op: r.op, v1: r.v1 });
    }
  }
  return { filters, col_filters: colFilters, dim_filters: dimFilters };
}

export function condsFromDef(defn) {
  const rows = [];
  for (const [col, vals] of Object.entries(defn?.filters || {}))
    rows.push({ col, op: IN_OP, v1: (vals || []).join(', '), v2: '' });
  // BOTH condition lists read back into the one flat list the panel edits. col_filters still
  // carries dimension conditions on every report saved before dim_filters existed; they come back
  // here like any other, and the next save files them under the field they now belong in.
  for (const f of [...(defn?.col_filters || []), ...(defn?.dim_filters || [])])
    // A list condition is stored as an array and edited as a comma-separated line - the same round
    // trip a `filters` entry makes two lines above.
    rows.push({ col: f.col, op: f.op, v2: f.v2 ?? '',
                v1: Array.isArray(f.vals) ? f.vals.join(', ') : (f.v1 ?? '') });
  return rows;
}

/* Everything a dimension condition can be, as ONE list of scan-side entries.

   condsToDef keeps "is any of" in its own `filters` map because the report's export split reads
   that map to decide its files. A page with no such split - the trend pages - wants the simpler
   thing: one array, every condition in it, ANDed in the same WHERE. Folding the map back in as
   `in` rows means the two pages send the same operators down the same validator, and a trend can
   never collide with the header tick-lists, which own `filters` there.
 */
export function dimCondsOnly(rows, dims = []) {
  const { filters, dim_filters: df } = condsToDef(rows, dims);
  return [...df, ...Object.entries(filters).map(([col, vals]) => ({ col, op: IN_OP, vals }))];
}
