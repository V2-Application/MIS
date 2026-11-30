'use strict';
/**
 * Pure (no-DB, no-Express) parser for a filled Month Plan VETTING template.
 *
 * Extracted from routes/akash/salePlan.js for the same reason segContParser.js
 * was: this is the validation layer somebody asked to be *proper*, it is where
 * a wrong answer silently vets the wrong scope, and a function buried in a route
 * handler cannot be tested without a Snowflake connection. Everything here is
 * arithmetic and string handling over an array of arrays; the route owns the
 * file reading, the database and the write.
 *
 * Two sheet shapes, detected from the header rather than declared:
 *
 *   LONG   one row per (scope, month).  FY_MONTH / MONTH names the month,
 *          VETT (L) holds the target, REASON and NOTE are per row.
 *   WIDE   one row per scope, a `SEP-26 VETT (L)` column per month. REASON and
 *          NOTE are per row and apply to every month filled on it.
 *
 * The LEVEL of each row is derived from WHICH HIERARCHY COLUMNS IT FILLED, so
 * one file can carry a segment target, some division corrections and a few
 * category pins — which is how a plan is actually reviewed. The filled columns
 * must be a CONTIGUOUS run from the left: SCOPE_KEY is the path pipe-joined, so
 * a hole in the middle would key against a different scope entirely, and that is
 * refused by name rather than guessed at.
 */

const MONTH_NAMES = ['', 'JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN',
                     'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const MONTH_NUM = Object.fromEntries(
  MONTH_NAMES.map((m, i) => [m, i]).filter(([m]) => m));

/* Display units the template and this parser agree on. `mult` converts a sheet
   number INTO rupees, which is what MONTH_PLAN_VET stores.

   This is the single most dangerous thing in the file. The grid works in lakhs
   when K/L is on, so the template exports lakhs and says so in the header. Get
   it wrong and every number is out by a factor of 100,000 — which is why a
   missing unit is a REFUSAL here and never a default. */
const UNITS = { L: { mult: 1e5, label: 'L' }, RS: { mult: 1, label: 'RS' } };
const unitOf = raw => UNITS[String(raw || '').trim().toUpperCase()] || null;

/**
 * Split a header cell into a normalised name and its unit suffix.
 * `VETT (L)` -> { name: 'VETT', unit: 'L' };  `VETT %` -> { name: 'VETT_PCT' }.
 */
function splitHeader(raw) {
  let s = String(raw == null ? '' : raw).replace(/[\n\r]+/g, ' ').trim();
  let unit = null;
  const u = s.match(/\(([^)]*)\)\s*$/);
  if (u) { unit = u[1]; s = s.slice(0, u.index); }
  const name = s.trim()
    .replace(/%/g, '_PCT')
    .replace(/[\s\-./]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .toUpperCase();
  return { name, unit };
}

// Every spelling of a hierarchy column the export or a planner might produce.
// MAJCAT vs MAJ_CAT is not hypothetical — see ref_aks_source_column_traps.
const PATH_ALIASES = {
  SEG: 'SEG', SEGMENT: 'SEG',
  DIV_CAT: 'DIV_CAT', DIV: 'DIV_CAT', DIVISION: 'DIV_CAT', DIV_CATEGORY: 'DIV_CAT',
  SUB_DIV: 'SUB_DIV', SUBDIV: 'SUB_DIV', SUB_DIVISION: 'SUB_DIV',
  MAJ_CAT: 'MAJ_CAT', MAJCAT: 'MAJ_CAT', MAJ_CATEGORY: 'MAJ_CAT', MAJOR_CATEGORY: 'MAJ_CAT',
  STATE: 'STATE',
  ST_CD: 'ST_CD', STORE: 'ST_CD', STORE_CD: 'ST_CD', STORE_CODE: 'ST_CD', ST: 'ST_CD',
};

// The two ladders as ordered path lists. A row that fills STATE or ST_CD is on
// the store ladder; anything else is on the product one.
const LADDER_PATHS = {
  cat:   ['SEG', 'DIV_CAT', 'SUB_DIV', 'MAJ_CAT'],
  store: ['STATE', 'ST_CD', 'SEG', 'DIV_CAT', 'SUB_DIV', 'MAJ_CAT'],
};

/* FY_MONTH is a CALENDAR month number; the fiscal year decides which of its two
   calendar years the month belongs to. April onwards is the first, January to
   March the second — the same rule the page's monthYearLabel() uses, so a header
   this writes parses back to the month the planner saw. */
function monthLabel(m, fy) {
  const parts = String(fy || '').split('-');
  const yy = (Number(m) >= 4)
    ? String(parts[0] || '').slice(-2)
    : String(parts[1] || parts[0] || '').slice(-2);
  return `${MONTH_NAMES[Number(m)] || m}-${yy}`;
}

/**
 * Classify the header row once.
 *
 * Doing this per row would re-test every column on every one of potentially
 * fifty thousand rows, and — worse — would let two rows disagree about what a
 * column means.
 */
function classifyHeader(head, clientUnit) {
  const pathIdx   = {};
  const monthCols = [];
  const ignored   = [];
  let valIdx = null, valUnit = null, pctIdx = null,
      reasonIdx = null, noteIdx = null, monthIdx = null, monthLabelIdx = null;

  for (let j = 0; j < head.length; j++) {
    const raw = head[j];
    if (raw == null || String(raw).trim() === '') continue;
    const { name, unit } = splitHeader(raw);

    // A wide month column, checked BEFORE the plain names so `SEP-26 VETT` is
    // never mistaken for the long shape's `VETT`.
    const wide = name.match(/^([A-Z]{3})_(\d{2,4})_VETT$/);
    if (wide && MONTH_NUM[wide[1]]) {
      monthCols.push({ idx: j, month: MONTH_NUM[wide[1]], yy: wide[2],
                       unit: unitOf(unit), label: `${wide[1]}-${wide[2]}` });
      continue;
    }
    // The wide shape's reference columns. Named explicitly so they land in
    // `ignored` as a deliberate skip rather than as an unrecognised column the
    // planner then goes looking for.
    if (/^([A-Z]{3})_(\d{2,4})_(ALGO|LY|BUDGET|BGT)$/.test(name)) { ignored.push(String(raw)); continue; }

    const p = PATH_ALIASES[name];
    if (p) { if (pathIdx[p] == null) pathIdx[p] = j; continue; }

    if (name === 'FY_MONTH') { monthIdx = j; continue; }
    if (name === 'MONTH')    { monthLabelIdx = j; continue; }
    if (name === 'VETT' || name === 'VET' || name === 'VET_V') {
      valIdx = j; valUnit = unitOf(unit); continue;
    }
    if (name === 'VETT_PCT' || name === 'VET_PCT' || name === 'GROWTH_PCT') { pctIdx = j; continue; }
    if (name === 'REASON' || name === 'REASON_CODE') { reasonIdx = j; continue; }
    if (name === 'NOTE' || name === 'NOTES')         { noteIdx = j; continue; }
    ignored.push(String(raw));
  }

  const shape = monthCols.length ? 'wide' : 'long';
  // Header wins on the unit; the client's K/L state is the fallback; no answer
  // at all is a refusal. See the UNITS comment.
  const unit = (shape === 'wide' ? monthCols.find(c => c.unit)?.unit : valUnit) || clientUnit || null;

  return { pathIdx, monthCols, ignored, shape, unit,
           valIdx, valUnit, pctIdx, reasonIdx, noteIdx, monthIdx, monthLabelIdx };
}

/**
 * Which level does this row's filled hierarchy columns name?
 *
 * @returns {{level, path, axis, depth}} or {{error}}
 */
function resolveLevel(filled, levelAt) {
  const axis  = (filled.STATE != null || filled.ST_CD != null) ? 'store' : 'cat';
  const order = LADDER_PATHS[axis];

  let depth = 0;
  while (depth < order.length && filled[order[depth]] != null) depth++;

  const beyond = order.slice(depth).find(c => filled[c] != null);
  if (beyond) {
    return { error: `${beyond} is filled but ${order[depth]} above it is blank. The hierarchy `
                  + `columns have to be a run from the left (${order.join(' -> ')}) — there is no `
                  + 'scope with a hole in the middle of its path.' };
  }
  if (!depth) return { error: 'No hierarchy columns filled — nothing to vet.' };

  const lvl = levelAt(axis, depth);
  if (!lvl) {
    return { error: `${depth} hierarchy column${depth === 1 ? '' : 's'} do not name a level on `
                  + `the ${axis === 'cat' ? 'product' : 'store'} ladder.` };
  }
  return { level: lvl.id, path: lvl.path, axis, depth };
}

const CLEAR_RE = /^(clear|clr|remove|delete|-)$/i;

/**
 * Parse a filled template into edits ready for the vet write path.
 *
 * @param {Array[]} aoa          sheet as an array of arrays, row 0 = header
 * @param {string}  fy           e.g. '2026-27', for month labels only
 * @param {string}  clientUnit   'L' | 'RS' — the unit the client was working in
 * @param {Function} levelAt     (axis, depth) => { id, path } | null
 * @returns {{fatal?, shape, unit, header, edits, invalid, counts}}
 */
function parseVetSheet({ aoa, fy, clientUnit, levelAt }) {
  const rows = Array.isArray(aoa) ? aoa : [];
  if (rows.length < 2) {
    return { fatal: 'That sheet has a header and no data rows.' };
  }

  const H = classifyHeader(rows[0] || [], unitOf(clientUnit));
  const seen = (rows[0] || []).filter(h => h != null && String(h).trim() !== '').map(String);

  if (!Object.keys(H.pathIdx).length) {
    return { fatal: 'No hierarchy columns found. At least one of '
                  + `${[...new Set(Object.values(PATH_ALIASES))].join(', ')} must be present — they `
                  + 'are what decides which scope each row vets.', header_seen: seen };
  }
  if (H.shape === 'long' && H.valIdx == null && H.pctIdx == null) {
    return { fatal: 'No VETT column found. The template\'s value column is named "VETT (L)" — if '
                  + 'you renamed or deleted it, download a fresh template and paste your numbers '
                  + 'into it.', header_seen: seen };
  }
  if (!H.unit) {
    return { fatal: 'The value column carries no unit, so it cannot be read. Its header must end '
                  + 'in (L) for lakhs or (RS) for rupees — download a fresh template to get it '
                  + 'right.', header_seen: seen };
  }

  const edits   = [];
  const invalid = [];
  let scanned = 0, untouched = 0;
  const cell = (arr, j) => (j == null ? null
    : (arr[j] == null ? null : String(arr[j]).trim()));

  for (let i = 1; i < rows.length; i++) {
    const arr   = rows[i] || [];
    const rowNo = i + 1;                      // 1-based; the header is row 1
    const bad   = reason => invalid.push({ row: rowNo, reason });
    if (!arr.length || arr.every(c => c == null || String(c).trim() === '')) continue;
    scanned++;

    const filled = {};
    for (const [p, j] of Object.entries(H.pathIdx)) {
      const v = cell(arr, j);
      if (v !== null && v !== '') filled[p] = v;
    }
    const lv = resolveLevel(filled, levelAt);
    if (lv.error) { bad(lv.error); continue; }
    const scopeKey = lv.path.map(c => filled[c]).join('|');

    const rawPct = cell(arr, H.pctIdx);
    const hasPct = rawPct !== null && rawPct !== '';
    const pct    = hasPct ? Number(String(rawPct).replace(/%/g, '').replace(/,/g, '')) : null;
    if (hasPct && !Number.isFinite(pct)) {
      bad(`VETT % "${rawPct}" is not a number. Use a plain number: -8 for 8% down.`);
      continue;
    }
    const reason = (cell(arr, H.reasonIdx) || '').toUpperCase();
    const note   = cell(arr, H.noteIdx) || '';

    // The month/value pairs this row carries: one in the long shape, one per
    // filled month column in the wide one.
    const cells = [];
    if (H.shape === 'wide') {
      for (const mc of H.monthCols) {
        cells.push({ month: mc.month, raw: cell(arr, mc.idx),
                     unit: mc.unit || H.unit, label: mc.label });
      }
    } else {
      let month = null;
      const rawM = cell(arr, H.monthIdx);
      if (rawM !== null && rawM !== '') month = parseInt(rawM, 10);
      if (!Number.isFinite(month)) {
        const m2 = (cell(arr, H.monthLabelIdx) || '').toUpperCase().match(/^([A-Z]{3})/);
        if (m2 && MONTH_NUM[m2[1]]) month = MONTH_NUM[m2[1]];
      }
      if (!Number.isFinite(month) || month < 1 || month > 12) {
        bad('No month on this row. Fill FY_MONTH with the month number, or MONTH with e.g. SEP-26.');
        continue;
      }
      cells.push({ month, raw: cell(arr, H.valIdx),
                   unit: H.valUnit || H.unit, label: monthLabel(month, fy) });
    }

    let used = 0, failed = false;
    const staged = [];
    for (const c of cells) {
      const isClear = c.raw !== null && CLEAR_RE.test(c.raw);
      const hasVal  = !isClear && c.raw !== null && c.raw !== '';
      // The wide shape's row-level % applies to every month; an explicit month
      // value overrides it for that month. Said on the template's notes sheet
      // and in the upload report, because a silent precedence rule between two
      // columns a planner filled is a number nobody chose.
      const usePct  = !isClear && !hasVal && hasPct;
      if (!isClear && !hasVal && !usePct) continue;
      used++;

      let vetV = null;
      if (hasVal) {
        const n = Number(String(c.raw).replace(/,/g, ''));
        if (!Number.isFinite(n)) {
          bad(`${c.label}: "${c.raw}" is not a number. Type a plain figure in ${c.unit.label}, `
            + 'or CLEAR to remove a vet.');
          failed = true; break;
        }
        if (n < 0) { bad(`${c.label}: a vetted value cannot be negative.`); failed = true; break; }
        vetV = n * c.unit.mult;
      }

      staged.push({
        row: rowNo, fy_month: c.month, vet_level: lv.level, scope_key: scopeKey,
        ...(isClear ? { clear: true } : (hasVal ? { vet_v: vetV } : { vet_pct: pct })),
        reason_code: reason, note,
      });
    }
    // A row is all-or-nothing: one unreadable month column must not let the rest
    // of that row through, or a planner fixes the reported cell and never learns
    // the neighbouring ones were already applied.
    if (failed) continue;
    if (!used) { untouched++; continue; }
    edits.push(...staged);
  }

  return {
    shape: H.shape,
    unit: H.unit.label,
    header: {
      hierarchy: Object.keys(H.pathIdx),
      months: H.shape === 'wide' ? H.monthCols.map(c => c.label) : ['from the MONTH column'],
      value: H.shape === 'wide' ? 'per-month VETT columns' : 'VETT',
      growth_pct: H.pctIdx != null,
      ignored: [...new Set(H.ignored)],
      seen,
    },
    edits,
    invalid,
    counts: { rows_scanned: scanned, rows_untouched: untouched, cells_filled: edits.length },
  };
}

module.exports = {
  parseVetSheet,
  // Exported for the template writer and for tests. The route builds its headers
  // from the SAME month labeller and unit table the parser reads them with, so a
  // template can always be round-tripped.
  MONTH_NAMES, MONTH_NUM, UNITS, unitOf, monthLabel,
  splitHeader, classifyHeader, resolveLevel, PATH_ALIASES, LADDER_PATHS,
};
