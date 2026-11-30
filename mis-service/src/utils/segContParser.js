'use strict';
/**
 * Pure (no-DB) parser for the multi-sheet SEG/sub-level contribution workbooks
 * (seg_cont%.xlsb, weave_cont%.xlsb, …).
 *
 * Extracted from routes/transferInPlanMonth.js so it can run inside a worker
 * thread (workers/xlsxReadWorker.js) — the raw workbook can expand to ~2.4 GB
 * and parsing it inline blocks the single Node event loop, freezing every other
 * request (login, any DB action) until it finishes. The helpers below are exact
 * copies of the route's private helpers; keep the two in sync if either changes.
 */
const XLSX = require('xlsx');

const HEADER_RENAMES = {
  'RDC':         'RDC_CD',
  'ST_OP_STK_Q': 'STK_QTY',
  'AVG_DENSITY': 'AVG_DENSITY',
  'ACC_DENSITY': 'ACC_DENSITY',
};

const MONTH_TO_NUM = { JAN:1,FEB:2,MAR:3,APR:4,MAY:5,JUN:6,JUL:7,AUG:8,SEP:9,OCT:10,NOV:11,DEC:12 };
const NUM_TO_MONTH = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'];

function roundLocalMidnight(d) {
  const shifted = d.getTime() - d.getTimezoneOffset() * 60000;
  const rounded = Math.round(shifted / 86400000) * 86400000;
  const u = new Date(rounded);
  return new Date(u.getUTCFullYear(), u.getUTCMonth(), u.getUTCDate());
}

function normaliseHeader(h) {
  let s = String(h || '')
    .replace(/[\n\r]+/g, ' ')
    .replace(/%/g, '')
    .trim()
    .replace(/[\s\-]+/g, '_')
    .replace(/_+/g, '_')
    .toUpperCase();
  return HEADER_RENAMES[s] || s;
}

function resolveMonthHeader(h) {
  if (h instanceof Date && !isNaN(h)) {
    const d = roundLocalMidnight(h);
    return { monthYear: `${NUM_TO_MONTH[d.getMonth()]}-${d.getFullYear()}`,
             monthDate: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01` };
  }
  const s = String(h == null ? '' : h).trim().toUpperCase();
  const m = s.match(/(?:\d{1,2}[_\-\/\s])?([A-Z]{3})[_\-\/\s](\d{2,4})/);
  if (m && MONTH_TO_NUM[m[1]]) {
    let yr = parseInt(m[2], 10); if (yr < 100) yr += 2000;
    return { monthYear: `${m[1]}-${yr}`, monthDate: `${yr}-${String(MONTH_TO_NUM[m[1]]).padStart(2, '0')}-01` };
  }
  const serial = Number(s);
  if (Number.isFinite(serial) && serial >= 1000 && serial <= 99999) {
    const d = new Date(Math.round((serial - 25569) * 86400000));
    return { monthYear: `${NUM_TO_MONTH[d.getUTCMonth()]}-${d.getUTCFullYear()}`,
             monthDate: `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-01` };
  }
  return null;
}

const BASE_KEY_MAP = {
  RDC_CD: 'RDC_CD', RDC: 'RDC_CD', RDC_NM: 'RDC_NM',
  ST_CD: 'ST_CD', ST: 'ST_CD', STORE: 'ST_CD', STORE_CD: 'ST_CD', ST_NM: 'ST_NM', STORE_NM: 'ST_NM',
  SEG: 'SEG', DIV: 'DIV', SUB_DIV: 'SUB_DIV', MAJCAT: 'MAJ_CAT', MAJ_CAT: 'MAJ_CAT', SSN: 'SSN',
};
function buildKeyMap(subValueAliases) {
  const km = { ...BASE_KEY_MAP };
  for (const a of (subValueAliases && subValueAliases.length ? subValueAliases : ['RNG_SEG', 'RNG'])) {
    km[normaliseHeader(a)] = 'SUB_VALUE';
  }
  return km;
}

// Parse SEG_CONT%.xlsx sheet into long records. Key/attr columns + 12 dated month columns → one row
// per (primaryKey, MAJ_CAT, SUB_VALUE, SSN, MONTH_YEAR) with CONT_PCT. opts.primaryKey selects the
// store/DC identifier: 'RDC_CD' (default) or 'ST_CD'.
//
// opts.onProgress(rowsDone, recordsDone) — optional; called every opts.progressEvery (default 50k)
//   scanned rows so a single huge sheet still reports live progress mid-parse.
// Returns { records, rowsScanned } (rowsScanned = data rows examined, for the UI "Rows" tile).
function parseSegContLong(ws, subValueAliases, opts = {}) {
  const primaryKey    = opts.primaryKey === 'ST_CD' ? 'ST_CD' : 'RDC_CD';
  const onProgress    = typeof opts.onProgress === 'function' ? opts.onProgress : null;
  const progressEvery = opts.progressEvery > 0 ? opts.progressEvery : 50000;

  const raw = XLSX.utils.sheet_to_json(ws, { header: 1, defval: null });
  if (raw.length < 2) return { records: [], rowsScanned: 0 };
  const KEY_MAP = buildKeyMap(subValueAliases);

  // Classify each header column ONCE, then split into attr/month index lists. The hot per-row loop
  // then touches only the columns that matter (ignored columns are dropped here, not re-tested on
  // every one of potentially millions of rows).
  const header    = raw[0] || [];
  const attrDefs  = [];   // { idx, target }
  const monthDefs = [];   // { idx, monthYear, monthDate }
  for (let j = 0; j < header.length; j++) {
    const mh = resolveMonthHeader(header[j]);
    if (mh) { monthDefs.push({ idx: j, monthYear: mh.monthYear, monthDate: mh.monthDate }); continue; }
    const target = KEY_MAP[normaliseHeader(header[j])];
    if (target) attrDefs.push({ idx: j, target });
  }

  const records     = [];
  const rowsScanned = raw.length - 1;
  for (let i = 1; i < raw.length; i++) {
    const arr = raw[i];
    if (arr) {
      const base = {};
      for (let a = 0; a < attrDefs.length; a++) {
        const d = attrDefs[a];
        const cell = arr[d.idx];
        base[d.target] = cell == null ? null : String(cell).trim();
      }
      if (base[primaryKey] && base.MAJ_CAT && base.SUB_VALUE) {
        base.SSN = base.SSN || '';
        const baseKeys = Object.keys(base);
        for (let m = 0; m < monthDefs.length; m++) {
          const md = monthDefs[m];
          const v  = arr[md.idx];
          if (v == null || v === '') continue;
          const num = parseFloat(v);
          if (isNaN(num)) continue;
          // Manual field copy (not object spread) — one fresh record per (row, month); this runs
          // millions of times, so avoiding the spread's overhead is worthwhile.
          const rec = {};
          for (let k = 0; k < baseKeys.length; k++) rec[baseKeys[k]] = base[baseKeys[k]];
          rec.MONTH_YEAR = md.monthYear;
          rec.MONTH_DATE = md.monthDate;
          rec.CONT_PCT   = num;
          records.push(rec);
        }
      }
    }
    if (onProgress && i % progressEvery === 0) onProgress(i, records.length);
  }
  return { records, rowsScanned };
}

// Parse a worksheet DIRECTLY into WIDE rows (one row per key with 12 fiscal-month slots M0..M11),
// accumulating into opts.map (shared across a multi-sheet workbook). Avoids ever materialising the
// long (one-row-per-month) intermediate — far less memory + no re-pivot.
//   opts.map        — Map<key, wideRow> to accumulate into (required)
//   opts.keyCols    — dedup key columns (e.g. ['ST_CD','MAJ_CAT','SUB_VALUE'] or with 'SSN')
//   opts.primaryKey — 'ST_CD' | 'RDC_CD' (the identifier that must be present)
//   opts.first      — 'YYYY-MM-DD' anchor of slot 0; if absent, derived from this sheet's min month
//   opts.onProgress(rowsDone, keys) — optional, every opts.progressEvery (default 50k) rows
// Each wide row carries all matched key + attribute columns plus M0..M11.
// Returns { first, rowsScanned, dropped, monthCount }.
function parseSegContWideSheet(ws, subValueAliases, opts = {}) {
  const primaryKey    = opts.primaryKey === 'ST_CD' ? 'ST_CD' : 'RDC_CD';
  const keyCols       = opts.keyCols && opts.keyCols.length ? opts.keyCols : [primaryKey, 'MAJ_CAT', 'SUB_VALUE'];
  const hasSsn        = keyCols.indexOf('SSN') !== -1;
  const map           = opts.map;
  const onProgress    = typeof opts.onProgress === 'function' ? opts.onProgress : null;
  const progressEvery = opts.progressEvery > 0 ? opts.progressEvery : 50000;
  /* utils/contValidation.js, when the caller passes one — the .xlsb reader validates
     on the same terms as the streaming one. sheet_to_json({header:1}) keeps one array
     per row of the sheet range, so the index IS the row (+1 for the header) and no
     extra column is needed to carry it. */
  const V             = opts.validator || null;
  const sheetName     = opts.sheetName || null;

  const raw = XLSX.utils.sheet_to_json(ws, { header: 1, defval: null });
  if (raw.length < 2) return { first: opts.first || null, rowsScanned: 0, dropped: 0, monthCount: 0 };
  const KEY_MAP = buildKeyMap(subValueAliases);

  const header    = raw[0] || [];
  const attrDefs  = [];   // { idx, target } — every matched key/attr column
  const monthDefs = [];   // { idx, monthDate, slot }
  for (let j = 0; j < header.length; j++) {
    const mh = resolveMonthHeader(header[j]);
    if (mh) { monthDefs.push({ idx: j, monthDate: mh.monthDate, label: mh.monthYear }); continue; }
    const target = KEY_MAP[normaliseHeader(header[j])];
    if (target) attrDefs.push({ idx: j, target });
  }

  // Anchor (slot 0) = caller's shared 'first', else the earliest month in this sheet.
  let first = opts.first || null;
  if (!first) { for (const md of monthDefs) if (!first || md.monthDate < first) first = md.monthDate; }
  if (!first) return { first: null, rowsScanned: 0, dropped: 0, monthCount: 0 };
  const fy = Number(String(first).slice(0, 4)), fm = Number(String(first).slice(5, 7));
  for (const md of monthDefs) {
    const y = Number(md.monthDate.slice(0, 4)), m = Number(md.monthDate.slice(5, 7));
    md.slot = (y - fy) * 12 + (m - fm);
  }
  if (V) {
    const labels = [];
    for (const md of monthDefs) if (md.slot >= 0 && md.slot <= 11) labels[md.slot] = md.label;
    V.headerMonths(labels);
    const missing = keyCols.filter(c => c !== 'SSN' && !attrDefs.some(d => d.target === c));
    if (missing.length) {
      V.headerIssue('NO_KEY_COLUMN', sheetName,
        'No column maps to ' + missing.join(', ') + '. Found: '
          + header.filter(h => h != null && String(h).trim() !== '').join(', '),
        missing.join(' + '));
    }
    if (!monthDefs.length) {
      V.headerIssue('NO_VALUE_COLUMN', sheetName,
        'No dated month column found (expected 12, e.g. 1-JUN-26 to 31-MAY-27).', null);
    }
    for (const md of monthDefs) {
      if (md.slot < 0 || md.slot > 11) V.monthOutOfWindow(sheetName, md.label, md.label, first.slice(0, 7));
    }
  }

  let dropped = 0;
  const rowsScanned = raw.length - 1;
  for (let i = 1; i < raw.length; i++) {
    const arr = raw[i];
    if (arr) {
      const base = {};
      for (let a = 0; a < attrDefs.length; a++) {
        const d = attrDefs[a];
        const cell = arr[d.idx];
        base[d.target] = cell == null ? null : String(cell).trim();
      }
      if (hasSsn) base.SSN = base.SSN || '';
      if (base[primaryKey] && base.MAJ_CAT && base.SUB_VALUE) {
        let key = '';
        for (let k = 0; k < keyCols.length; k++) key += (base[keyCols[k]] == null ? '' : base[keyCols[k]]) + '|';
        let row = map.get(key);
        if (!row) { row = base; map.set(key, row); }  // base already holds keys + attrs
        // startRow / cell / endRow: the duplicate verdict needs the whole row before
        // it can say whether a repeat contradicts the original or restates it.
        if (V) V.startRow(sheetName, i + 1, base, key);
        for (let m2 = 0; m2 < monthDefs.length; m2++) {
          const md = monthDefs[m2];
          if (md.slot < 0 || md.slot > 11) { dropped++; continue; }
          const v = arr[md.idx];
          if (V) V.cell(sheetName, i + 1, key, md.label, v, parseFloat(v), row['M' + md.slot]);
          if (v == null || v === '') continue;
          const num = parseFloat(v);
          if (!isNaN(num)) row['M' + md.slot] = num;
        }
        if (V) V.endRow();
      } else if (V) {
        // Only a PARTLY filled row is wrong; the sheet range runs past the data.
        const anyKey = keyCols.some(c => base[c]);
        const anyCell = arr.some(v => v != null && String(v).trim() !== '');
        if (anyKey || anyCell) V.partialKey(sheetName, i + 1, base, keyCols.filter(c => c !== 'SSN' && !base[c]));
      }
    }
    if (onProgress && i % progressEvery === 0) onProgress(i, map.size);
  }
  return { first, rowsScanned, dropped, monthCount: monthDefs.length };
}

/* ── Streaming variant: the SAME wide parse, fed from a CSV instead of a sheet ──
   WHY IT EXISTS. parseSegContWideSheet() needs a SheetJS worksheet, and building
   one means XLSX.read() holding the whole workbook. That is not merely slow on
   the real extracts, it is SILENTLY WRONG: SheetJS materialises a worksheet's XML
   as ONE STRING, and TRF & PUR ST-MAJ-SEG CONT%-V1.xlsx has an xl/worksheets/
   sheet1.xml of 607,963,159 bytes — past Node's ~512 MB maximum string length.
   XLSX.read does not throw for that; it returns a sheet with no '!ref' and no
   cells, which this module's callers then report as "No contribution rows found"
   on a file that is perfectly good. utils/xlsxToCsv.js walks the sheet XML as a
   stream and never builds that string.

   Everything below the header classification is a deliberate copy of
   parseSegContWideSheet: same key map, same slot arithmetic, same accumulate-into-
   opts.map so a multi-sheet workbook folds into one set of rows, same last-value-
   wins on a repeated (key, month). Only the row SOURCE differs.

   The CSV carries the UNDERLYING cell values, so a dated month header arrives as
   the Excel serial (46266) rather than "Sep-26"; resolveMonthHeader already reads
   both. Values are rounded to 4 dp by the streamer (its `dp` default). */
function parseSegContWideCsv(csvPath, subValueAliases, opts = {}) {
  const fs = require('fs');
  const csvParser = require('csv-parser');
  const primaryKey    = opts.primaryKey === 'ST_CD' ? 'ST_CD' : 'RDC_CD';
  const keyCols       = opts.keyCols && opts.keyCols.length ? opts.keyCols : [primaryKey, 'MAJ_CAT', 'SUB_VALUE'];
  const hasSsn        = keyCols.indexOf('SSN') !== -1;
  const map           = opts.map;
  const onProgress    = typeof opts.onProgress === 'function' ? opts.onProgress : null;
  const progressEvery = opts.progressEvery > 0 ? opts.progressEvery : 50000;
  const KEY_MAP       = buildKeyMap(subValueAliases);
  /* utils/contValidation.js, when the caller passes one. The CSV must then have been
     written with { rowNumbers: true } so field 0 is the sheet's own row number — an
     error that cannot name the cell it came from is not worth raising. */
  const V         = opts.validator || null;
  const sheetName = opts.sheetName || null;
  const rowOffset = V ? 1 : 0;         // field 0 is the row number when validating

  return new Promise((resolve, reject) => {
    let header = null;                 // { attrDefs, monthDefs } once the first line is seen
    let first = opts.first || null;
    let rowsScanned = 0, dropped = 0, monthCount = 0;
    let fy = 0, fm = 0;

    fs.createReadStream(csvPath)
      .pipe(csvParser({ headers: false }))
      .on('data', (rec) => {
        const arr = Object.values(rec);
        if (!header) {
          const attrDefs = [], monthDefs = [];
          for (let j = rowOffset; j < arr.length; j++) {
            const mh = resolveMonthHeader(arr[j]);
            if (mh) { monthDefs.push({ idx: j, monthDate: mh.monthDate, label: mh.monthYear }); continue; }
            const target = KEY_MAP[normaliseHeader(arr[j])];
            if (target) attrDefs.push({ idx: j, target });
          }
          // Anchor (slot 0) = the caller's shared `first` across sheets, else this
          // sheet's earliest month — identical to the worksheet parser.
          if (!first) { for (const md of monthDefs) if (!first || md.monthDate < first) first = md.monthDate; }
          if (first) {
            fy = Number(String(first).slice(0, 4));
            fm = Number(String(first).slice(5, 7));
            for (const md of monthDefs) {
              const y = Number(md.monthDate.slice(0, 4)), m = Number(md.monthDate.slice(5, 7));
              md.slot = (y - fy) * 12 + (m - fm);
            }
          }
          monthCount = monthDefs.length;
          header = { attrDefs, monthDefs };
          if (V) {
            const labels = [];
            for (const md of monthDefs) if (md.slot >= 0 && md.slot <= 11) labels[md.slot] = md.label;
            V.headerMonths(labels);
            const missing = keyCols.filter(c => c !== 'SSN' && !attrDefs.some(d => d.target === c));
            if (missing.length) {
              V.headerIssue('NO_KEY_COLUMN', sheetName,
                'No column maps to ' + missing.join(', ') + '. Found: '
                  + arr.slice(rowOffset).filter(Boolean).join(', '),
                missing.join(' + '));
            }
            if (!monthDefs.length) {
              V.headerIssue('NO_VALUE_COLUMN', sheetName,
                'No dated month column found (expected 12, e.g. 1-JUN-26 to 31-MAY-27).', null);
            }
            const anchorLabel = first ? first.slice(0, 7) : '?';
            for (const md of monthDefs) {
              if (md.slot < 0 || md.slot > 11) V.monthOutOfWindow(sheetName, md.label, md.label, anchorLabel);
            }
          }
          return;
        }
        if (!first) return;            // no dated column anywhere — nothing to place

        rowsScanned++;
        // The sheet's OWN row number, so an error points at the cell the user can see.
        const xlRow = V ? (Number(arr[0]) || null) : null;
        const base = {};
        for (let a = 0; a < header.attrDefs.length; a++) {
          const d = header.attrDefs[a];
          const cell = arr[d.idx];
          base[d.target] = cell == null || cell === '' ? null : String(cell).trim();
        }
        if (hasSsn) base.SSN = base.SSN || '';
        if (base[primaryKey] && base.MAJ_CAT && base.SUB_VALUE) {
          let key = '';
          for (let k = 0; k < keyCols.length; k++) key += (base[keyCols[k]] == null ? '' : base[keyCols[k]]) + '|';
          let row = map.get(key);
          if (!row) { row = base; map.set(key, row); }
          /* startRow/cell/endRow, in that order: the duplicate verdict needs every
             month of the row before it can say whether the repeat contradicts the
             original or merely restates it. */
          if (V) V.startRow(sheetName, xlRow, base, key);
          for (let m2 = 0; m2 < header.monthDefs.length; m2++) {
            const md = header.monthDefs[m2];
            if (md.slot < 0 || md.slot > 11) { dropped++; continue; }
            const v = arr[md.idx];
            if (V) V.cell(sheetName, xlRow, key, md.label, v, parseFloat(v), row['M' + md.slot]);
            if (v == null || v === '') continue;
            const num = parseFloat(v);
            if (!isNaN(num)) row['M' + md.slot] = num;
          }
          if (V) V.endRow();
        } else if (V) {
          /* A row is only WRONG if it is partly filled. Excel sheet ranges run well
             past the data (this file: 970,614 rows of range for 765,413 of data), and
             calling each of those 205,201 empty rows an error buries the real ones. */
          const anyKey = keyCols.some(c => base[c]);
          let anyCell = false;
          for (let i = rowOffset; i < arr.length && !anyCell; i++) {
            if (arr[i] != null && String(arr[i]).trim() !== '') anyCell = true;
          }
          if (anyKey || anyCell) {
            V.partialKey(sheetName, xlRow, base, keyCols.filter(c => c !== 'SSN' && !base[c]));
          }
        }
        if (onProgress && rowsScanned % progressEvery === 0) onProgress(rowsScanned, map.size);
      })
      .on('end', () => resolve({ first, rowsScanned, dropped, monthCount }))
      .on('error', reject);
  });
}

module.exports = { parseSegContLong, parseSegContWideSheet, parseSegContWideCsv };
