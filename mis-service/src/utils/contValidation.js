'use strict';
/**
 * Validator for the contribution % workbooks (all EIGHT sub-levels: SEG, SZ, VND,
 * MVGR, YRN, WVE, FIT, CLR — store-level MTF_ST_CONT_<LVL>_W and RDC-level
 * MTF_CONT_<LVL>_W), shared by the MSSQL loader (workers/xlsxReadWorker.js) and the
 * Snowflake one (routes/akash/transferInMonth.js) so the two cannot drift.
 *
 * IT BLOCKS. A file with errors is never written: the caller refuses before the
 * insert, and every error names the SHEET, the EXCEL ROW and the COLUMN HEADER it
 * came from, so the fix is made in the workbook rather than guessed at.
 *
 * WHY IT EXISTS. `TRF & PUR ST-MAJ-SEG CONT%-V1.xlsx` loaded "successfully" and was
 * wrong: 765,413 rows for 380,608 distinct (ST_CD, MAJ_CAT, SUB_VALUE) keys, because
 * the whole key list is stacked four times over with different values from NOV on.
 * The Snowflake loader summed the repeats, so every 100% segment became 400%; the
 * MSSQL loader kept the last one, so three quarters of the file was silently
 * discarded. Neither said anything. A contribution is a SHARE OF 1.00 within a
 * store x category x month, and that is a property a loader can check.
 *
 * SEVERITY. An error is something no loader can resolve on the file's own terms:
 *   BAD_NUMBER      a month cell that is not a number
 *   NEGATIVE        a share below 0
 *   OVER_ONE        a share above 1.00 (a 62.1 that should have been 0.621)
 *   PARTIAL_KEY     some key columns filled and others blank
 *   DUP_CONFLICT    one key on two rows with DIFFERENT values — which one is the plan?
 *   GROUP_NOT_100   a store x category x month whose shares do not sum to 1.00
 *   NO_KEY_COLUMN / NO_VALUE_COLUMN / MONTH_OUT_OF_WINDOW  (header-level)
 * A warning is something with one obvious reading, reported and then loaded:
 *   DUP_IDENTICAL   the same key on two rows with the SAME values (the gender-split
 *                   files legitimately repeat keys across tabs) — collapses to itself
 *   BLANK_MONTH     an empty month cell; it lands as NULL, and if that breaks the
 *                   store x category total the GROUP_NOT_100 error says so anyway
 *
 * ONE ISSUE PER ROW, NOT PER CELL. A repeated key differs in up to twelve months at
 * once; counting each month separately turned 73,325 bad keys into 2,073,970
 * "errors" and a report nobody could act on. A duplicate is a fact about a ROW, so
 * it is raised once for that row, naming the first month that disagrees and how many
 * others do. Counts stay exact; the listed EXAMPLES are capped (maxIssues /
 * maxPerCode) and the cap is reported, so the number shown is never mistaken for the
 * total.
 */

const DEFAULTS = {
  /* 4 dp is what utils/xlsxToCsv.js rounds cell values to, so a group of N shares can
     drift by N x 0.00005 on rounding alone. 0.005 (half a percent) clears that for
     any realistic group while still catching a genuine 0.97 or a doubled 2.00. */
  tolerance: 0.005,
  maxIssues: 2000,          // examples RETAINED overall (counts stay exact)
  maxPerCode: 250,          // …and per check, so one noisy code cannot crowd out the rest
  maxGroupRows: 8,          // member rows remembered per store x category, for the 100% message
};

const SEVERITY = {
  BAD_NUMBER: 'error',
  NEGATIVE: 'error',
  OVER_ONE: 'error',
  PARTIAL_KEY: 'error',
  DUP_CONFLICT: 'error',
  GROUP_NOT_100: 'error',
  NO_KEY_COLUMN: 'error',
  NO_VALUE_COLUMN: 'error',
  MONTH_OUT_OF_WINDOW: 'error',
  DUP_IDENTICAL: 'warning',
  BLANK_MONTH: 'warning',
};

/* Worst first, so a capped list opens on the thing most worth fixing rather than on
   whatever happened to sit at the top of the sheet. */
const CODE_ORDER = ['NO_KEY_COLUMN', 'NO_VALUE_COLUMN', 'MONTH_OUT_OF_WINDOW', 'BAD_NUMBER',
  'OVER_ONE', 'NEGATIVE', 'DUP_CONFLICT', 'GROUP_NOT_100', 'PARTIAL_KEY',
  'DUP_IDENTICAL', 'BLANK_MONTH'];

/* A number that reads as it was written: 0.6867, not 0.6866999999999999. */
const num6 = (n) => (typeof n === 'number' && isFinite(n) ? String(Math.round(n * 1e6) / 1e6) : String(n));
const rowList = (rows) => rows.slice(0, 6).join(', ') + (rows.length > 6 ? `, …` : '');

function createContValidator(opts = {}) {
  const cfg = { ...DEFAULTS, ...opts };
  const keyCols = cfg.keyCols || ['ST_CD', 'MAJ_CAT', 'SUB_VALUE'];
  const subLabel = cfg.subLabel || 'sub-value';
  // The columns a group of shares must add up WITHIN: everything but the sub-value.
  // (ST_CD, MAJ_CAT) store-level; (RDC_CD, MAJ_CAT, SSN) RDC-level.
  const groupCols = keyCols.filter(c => c !== 'SUB_VALUE');

  const counts = Object.create(null);
  const perCode = Object.create(null);
  const issues = [];
  let truncated = false;

  let monthLabels = [];          // slot -> header text
  let rowsSeen = 0;
  const firstRowOf = new Map();  // key -> the Excel row it was first seen on
  const groupRows = new Map();   // group -> { sheet, rows: [] } for the 100% message
  let pending = null;            // the row being read: its duplicate verdict, if any

  function add(code, detail) {
    counts[code] = (counts[code] || 0) + 1;
    perCode[code] = (perCode[code] || 0) + 1;
    if (issues.length >= cfg.maxIssues || perCode[code] > cfg.maxPerCode) { truncated = true; return; }
    issues.push({ severity: SEVERITY[code] || 'error', code, ...detail });
  }

  function groupKeyOf(base) { return groupCols.map(c => String(base[c] ?? '')).join(' | '); }

  return {
    /* ── header ─────────────────────────────────────────────────────────── */
    headerMonths(labels) { monthLabels = labels || []; },

    headerIssue(code, sheet, message, column) {
      add(code, { sheet, row: 1, column: column || null, key: null, value: null, message });
    },

    monthOutOfWindow(sheet, column, monthLabel, anchorLabel) {
      add('MONTH_OUT_OF_WINDOW', {
        sheet, row: 1, column, key: null, value: null,
        message: `Column "${monthLabel}" is outside the 12-month window starting ${anchorLabel}. `
          + 'A stored row holds exactly twelve months; split the file or drop the extra months.',
      });
    },

    /* ── per row ────────────────────────────────────────────────────────── */

    /* Opens a keyed data row. Remembers where the key was first seen (so a repeat can
       point back at it) and which rows make up each store x category (so a total that
       misses 1.00 can name them). Must be paired with endRow(). */
    startRow(sheet, row, base, keyStr) {
      rowsSeen++;
      const gk = groupKeyOf(base);
      let g = groupRows.get(gk);
      if (!g) { g = { sheet, rows: [] }; groupRows.set(gk, g); }
      if (g.rows.length < cfg.maxGroupRows) g.rows.push(row);

      if (!firstRowOf.has(keyStr)) { firstRowOf.set(keyStr, row); pending = null; return false; }
      pending = { sheet, row, keyStr, firstRow: firstRowOf.get(keyStr), conflicts: [] };
      return true;
    },

    /* One month cell. `prev` is what this key's slot ALREADY held (undefined the first
       time) — how a repeat that restates the same number is told apart from one that
       contradicts it. The caller still writes the value exactly as before. */
    cell(sheet, row, keyStr, column, raw, numVal, prev) {
      if (raw == null || raw === '') {
        add('BLANK_MONTH', { sheet, row, column, key: keyStr, value: '', message: 'Empty month cell — it will load as NULL.' });
        return;
      }
      if (!isFinite(numVal)) {
        add('BAD_NUMBER', { sheet, row, column, key: keyStr, value: String(raw), message: `"${raw}" is not a number.` });
        return;
      }
      if (numVal < 0) {
        add('NEGATIVE', { sheet, row, column, key: keyStr, value: num6(numVal), message: 'A contribution cannot be negative.' });
      } else if (numVal > 1 + cfg.tolerance) {
        add('OVER_ONE', {
          sheet, row, column, key: keyStr, value: num6(numVal),
          message: `${num6(numVal)} is more than 100%. Shares are fractions of 1.00`
            + (numVal <= 100 ? ` — ${num6(numVal)} looks like a percentage that was never divided by 100.` : '.'),
        });
      }
      if (pending && prev !== undefined && prev !== numVal) {
        pending.conflicts.push({ column, prev, next: numVal });
      }
    },

    /* Closes the row and raises its duplicate verdict ONCE — conflicting if any month
       disagreed, otherwise a harmless restatement. */
    endRow() {
      if (!pending) return;
      const p = pending;
      pending = null;
      if (!p.conflicts.length) {
        add('DUP_IDENTICAL', {
          sheet: p.sheet, row: p.row, column: null, key: p.keyStr, value: null,
          message: `Repeats row ${p.firstRow} with the same values — the two collapse to one row.`,
        });
        return;
      }
      const c = p.conflicts[0];
      const more = p.conflicts.length - 1;
      add('DUP_CONFLICT', {
        sheet: p.sheet, row: p.row, column: c.column, key: p.keyStr,
        value: `${num6(c.prev)} → ${num6(c.next)}`,
        message: `This key is already on row ${p.firstRow}, where ${c.column} is ${num6(c.prev)}; `
          + `here it is ${num6(c.next)}`
          + (more ? ` (and ${more} other month${more > 1 ? 's' : ''} differ)` : '')
          + `. Only one can be the plan — a key (${keyCols.join(' + ')}) must appear once.`,
      });
    },

    partialKey(sheet, row, base, missing) {
      rowsSeen++;
      const have = keyCols.filter(c => base[c]).map(c => `${c}="${base[c]}"`).join(', ');
      add('PARTIAL_KEY', {
        sheet, row, column: missing.join(' + '), key: have || null, value: null,
        message: `${missing.join(' and ')} ${missing.length > 1 ? 'are' : 'is'} blank`
          + (have ? ` while ${have} ${have.includes(',') ? 'are' : 'is'} filled` : '')
          + '. A row needs every key column to be placed.',
      });
    },

    /* ── aggregate, over the FINAL collapsed rows ───────────────────────────
       Run on what would actually be stored, not on the file's raw lines, because
       that is what the plan reads. A group that is entirely zero/absent is a
       category nobody planned that month and is left alone; one that is partly
       filled and does not reach 1.00 is the defect this check exists for. */
    finishGroups(wideRows) {
      const sums = new Map();
      for (const r of wideRows) {
        const gk = groupCols.map(c => String(r[c] ?? '')).join(' | ');
        let g = sums.get(gk);
        if (!g) { g = { slots: new Float64Array(12), filled: new Array(12).fill(false) }; sums.set(gk, g); }
        for (let i = 0; i < 12; i++) {
          const v = r[`M${i}`];
          if (v == null || !isFinite(v)) continue;
          g.slots[i] += v;
          if (v !== 0) g.filled[i] = true;
        }
      }
      let groupsChecked = 0, groupsBad = 0;
      for (const [gk, g] of sums) {
        const src = groupRows.get(gk);
        for (let i = 0; i < 12; i++) {
          if (!g.filled[i]) continue;               // nothing planned here
          groupsChecked++;
          const total = g.slots[i];
          if (Math.abs(total - 1) <= cfg.tolerance) continue;
          groupsBad++;
          const col = monthLabels[i] || `M${i}`;
          add('GROUP_NOT_100', {
            sheet: src ? src.sheet : null,
            row: src && src.rows.length ? src.rows[0] : null,
            column: col, key: gk, value: num6(total),
            message: `The ${subLabel} shares for ${gk} add up to ${num6(total)} in ${col}, not 1.00 — `
              + `${total > 1 ? 'over' : 'under'}-planned by ${num6(Math.abs(total - 1))}`
              + (src && src.rows.length ? `. Rows ${rowList(src.rows)}.` : '.'),
          });
        }
      }
      return { groupsChecked, groupsBad };
    },

    /* ── report ─────────────────────────────────────────────────────────── */
    report(extra = {}) {
      let errors = 0, warnings = 0;
      for (const [code, n] of Object.entries(counts)) {
        if ((SEVERITY[code] || 'error') === 'error') errors += n; else warnings += n;
      }
      const rank = (c) => { const i = CODE_ORDER.indexOf(c); return i === -1 ? CODE_ORDER.length : i; };
      const ordered = issues.slice().sort((a, b) =>
        rank(a.code) - rank(b.code) || (a.row ?? 0) - (b.row ?? 0));
      return {
        ok: errors === 0,
        errors,
        warnings,
        counts,
        issues: ordered,
        truncated,
        maxIssues: cfg.maxIssues,
        tolerance: cfg.tolerance,
        keyCols,
        checked: { rows: rowsSeen, keys: firstRowOf.size, ...extra },
      };
    },
  };
}

/* The one-line headline an upload fails with. Everything else lives in the report,
   which the UI renders as a table; this is what lands in a log and a toast. */
function validationSummary(rep) {
  const LABEL = {
    NO_KEY_COLUMN: 'missing key column(s)',
    NO_VALUE_COLUMN: 'missing value column(s)',
    MONTH_OUT_OF_WINDOW: 'month column(s) outside the 12-month window',
    BAD_NUMBER: 'non-numeric value(s)',
    OVER_ONE: 'share(s) above 100%',
    NEGATIVE: 'negative share(s)',
    DUP_CONFLICT: 'repeated row(s) with conflicting values',
    GROUP_NOT_100: 'store x category x month total(s) not 100%',
    PARTIAL_KEY: 'row(s) with an incomplete key',
  };
  const parts = [];
  for (const c of CODE_ORDER) if (LABEL[c] && rep.counts[c]) parts.push(`${rep.counts[c].toLocaleString()} ${LABEL[c]}`);
  const f = rep.issues.find(i => i.severity === 'error');
  const where = f
    ? ` First: ${f.sheet ? `sheet "${f.sheet}", ` : ''}${f.row ? `row ${f.row}` : ''}`
      + `${f.column ? `, column ${f.column}` : ''} — ${f.message}`
    : '';
  return `Upload blocked — nothing was written. ${parts.join('; ')}.${where}`;
}

module.exports = { createContValidator, validationSummary, SEVERITY, CODE_ORDER };
