'use strict';
/* ─────────────────────────────────────────────────────────────────────────────
   Auto Sale Gen-Art Colour — the "Template format" export layout.

   Reproduces sheet ST-GEN_CLR of the planners' working sheet
   "4.8 SALE& DISP NEW TEMPLATE-GEN_ART_CLR-RAM SIR-11-10-2026 MENS.xlsb":
     row 1      A1 = the run date
     row 104    the template's source-field names (STORE_CODE, LW_Sale_V, …)
     row 106    the block bands (PART-A (STORE-HIERACHY), ACT REF (…), (FINAL) AUTO SALE TTL, …)
     row 107    the column headings          row 108  the sub-headings / month labels
     row 109    totals (SUBTOTAL 9 — follows the AutoFilter, like the workbook's)
     row 112+   one row per store × gen-art × colour
   Rows 3-103 and 110-111 exist in the workbook only for its helper indices and drag
   formulas; they are written empty and hidden so the data still starts on row 112.

   The workbook (445 MB) cannot ship and its .xlsb cannot be read by ExcelJS, so the layout
   is declared here rather than loaded. Column letters match the workbook A..I; REV STS (not in
   the workbook, `extra`) is J, so the workbook's J..GZ are K..HA while a run's months fit its
   slots (M0..M+5); a longer horizon widens each month block, and the columns after it move
   right by the same amount — the headings say which month is which.

   Every column is an SQL expression over the plan table aliases the caller provides, so the
   export query returns the cells already in sheet order:
     refs   aliases whose store / product / reference columns are used (COALESCE in order)
     slots  one per month position: { label: 'OCT-2026', a: alias | null, i: chain index | null }
            a = null → a month the export does not carry (not planned / not approved): blank
   ───────────────────────────────────────────────────────────────────────────── */

const { createBook, excelDate } = require('./xlsxBookWriter');

const MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const qid = n => `"${String(n).replace(/"/g, '""')}"`;
const monthAt = (label, k) => {   // 'OCT-2026' + k months -> 'MAR-2027'
  const [m, y] = String(label).split('-');
  const d = new Date(Date.UTC(Number(y), MON.indexOf(m) + k, 1));
  return `${MON[d.getUTCMonth()]}-${d.getUTCFullYear()}`;
};
const yy = label => { const [m, y] = String(label).split('-'); return `${m}-${String(y).slice(-2)}`; };   // OCT-26
const SP = '      ';   // the workbook's month headings: 'OCT-26      AUTO'

/* the four reference windows, left to right; 17 columns each, then one empty column
   (L TO LW removed and AUTO FIX added in the 10-Nov-2026 review) */
const WINDOWS = [
  { k: 'LW', t: 'LW', src: 'LW' }, { k: 'MTD', t: 'MTD', src: 'MTD' },
  { k: 'L30', t: 'L-30D', src: 'LAST 30-DAYS' }, { k: 'LM', t: 'LM', src: 'LM' },
];
const STOCK = [
  ['STK_0001_Q', 'ST0001-QTY', ''], ['STK_0002_Q', 'ST0002-QTY', '0002_ST_STK_Q'], ['STK_0004_Q', 'ST0004-QTY', '0004_ST_STK_Q'],
  ['STK_0005_Q', 'ST0005-QTY', '0005_ST_STK_Q'], ['STK_0006_Q', 'ST0006-QTY', '0006_ST_STK_Q'], ['STK_0008_Q', 'ST0008-QTY', '0008_ST_STK_Q'],
  ['STK_0009_Q', 'ST0009-QTY', '0009_ST_STK_Q'], ['STK_INT_Q', 'INT-QTY', 'ST_IN_TR_STK_Q'], ['STK_PRD_DH24_Q', 'PRD-QTY', 'DH24_ST_PRD_STK_Q'],
  ['STK_PRD_DH26_Q', 'PRD-QTY', 'DH26_ST_PRD_STK_Q'], ['STK_PRD_DW01_Q', 'PRD-QTY', 'DW01_ST_PRD_STK_Q'], ['STK_STO_Q', 'STO-QTY', 'STO_STK_Q'],
  ['STK_TTL_Q', 'ST-TTL', ''],
];

/* number formats by kind */
const F = { qty: '#,##0.00', val: '#,##0', rate: '0.0000', pct: '0.0%', int: '0', date: 'dd-mmm-yyyy' };

/**
 * @param {object} o
 * @param {string[]} o.refs    plan-table aliases for the non-month columns, in priority order
 * @param {Array<{label:string,a:?string,i:?number}>} o.slots  month positions, slot 0 first
 * @param {string} o.runDate   'YYYY-MM-DD' (band labels)
 * @returns {{cols: object[], width: number}}
 *   cols[k] = { h104, h106, h107, h108, sql (null = blank), kind: 'text'|'num'|'date'|'code', fmt, sum, w }
 */
function buildLayout({ refs, slots, runDate }) {
  const S = slots.length;
  const ref = c => (refs.length === 1 ? `${refs[0]}.${qid(c)}` : `COALESCE(${refs.map(a => `${a}.${qid(c)}`).join(', ')})`);
  const at = s => slots[s] || { label: monthAt(slots[0].label, s), a: null, i: null };
  const mon = (s, base) => { const x = at(s); return x.a ? `${x.a}.${qid(`${base}${x.i}`)}` : null; };
  const cols = [];
  /* seg:pos — a column's place in its gap-delimited block. The working sheet's columns are the
     layout of a run that fits its slots, so a wider run's column finds its source (styles, width,
     the sheet's own heading) by key, the extra months of a block reusing the block's last slot. */
  let seg = 0; let pos = 0;
  const add = c => cols.push({ h104: '', h106: '', h107: '', h108: '', sql: null, kind: 'num', fmt: null, sum: false, w: 10, ...c,
    seg, pos: pos++ });
  const gap = () => { add({ w: 2 }); seg++; pos = 0; };
  const txt = (h107, sql, o = {}) => add({ h107, sql, kind: 'text', w: 12, ...o });

  /* PART-A — the store */
  txt('ST-CD', ref('ST_CD'), { h104: 'STORE_CODE', h106: 'PART-A (STORE-HIERACHY)', w: 11 });
  txt('ST-NM', ref('ST_NM'), { h104: 'STORE_NAME', w: 16 });
  add({ h107: 'OP DATE', sql: `TO_VARCHAR(${ref('OP_DATE')}, 'YYYY-MM-DD')`, kind: 'date', fmt: F.date, h104: 'DRAG', w: 11 });
  add({ h107: 'L-30\nDAYS', sql: ref('STORE_AGE'), fmt: F.int, h104: 'DRAG', w: 7 });
  add({ h107: 'MTD\nDAYS', sql: ref('MTD_DAYS'), fmt: F.int, h104: 'DRAG', w: 6 });
  add({ h107: 'L-7\nDAYS', sql: ref('LW_DAYS'), fmt: F.int, h104: 'DRAG', w: 6 });
  add({ h107: 'REM\nDAYS', sql: ref('REM_DAYS'), fmt: F.int, h104: 'DRAG', w: 6 });
  add({ h107: 'MNTH\nDAYS', sql: ref('MNTH_DAYS'), fmt: F.int, h104: 'DRAG', w: 6 });
  txt('STAT', ref('STAT'), { h104: 'DRAG', w: 7 });
  /* not in the working sheet: Auto Sale's REV STS, the status the calculation uses, shown beside STAT
     (user, 2026-10-26) — so the sheet's columns from J on sit one letter to the right */
  txt('REV STS', ref('REV_STS'), { h104: 'REV_STS', w: 7, extra: true });
  /* PART-B — the product */
  txt('SEG', ref('SEG'), { h104: 'SEG', h106: 'PART-B (PRODUCT HIERACHY)', w: 6 });
  txt('DIV', ref('DIV'), { h104: 'DIV', w: 8 });
  txt('OLD_SUB_DIV', ref('SUB_DIV'), { h104: 'DRAG', w: 8 });
  txt('NEW SUB DIV', ref('SUB_DIV'), { h104: 'SUB_DIV', w: 8 });
  txt('MC CD', ref('MC_CODE'), { h104: 'MC_CODE', kind: 'code', w: 11 });
  txt('MAJCAT', ref('MAJ_CAT'), { h104: 'MAJ_CAT', w: 14 });
  txt('GEN_ART', ref('GEN_ART_NUMBER'), { h104: 'GEN_ART_NUMBER', kind: 'code', w: 12 });
  txt('MC_DESC', ref('MAJ_CAT'), { h104: 'DRAG', w: 14 });
  txt('GEN_ART DESC', ref('GEN_ART_DESC'), { h104: 'GEN_ART_DESC', w: 30 });
  txt('CLR', ref('CLR'), { h104: 'COLOR', w: 10 });
  add({ h107: 'MRP', sql: ref('MRP'), fmt: F.val, h104: 'MRP', w: 7 });
  txt('M-VEND-CD', ref('M_VND_CD'), { h104: 'MERGE_VENDOR_CODE', kind: 'code', w: 9 });
  txt('M-VEND-NM', ref('M_VND_NM'), { h104: 'MERGE_VENDOR_NAME', w: 18 });
  txt('RNG\nSEG', ref('RNG_SEG'), { h104: 'REG_SEG', w: 6 });
  txt('MVGR', ref('MVGR'), { h104: 'MACRO_MVGR', w: 7 });
  txt('SSN', ref('SSN'), { h104: 'SSN', w: 6 });
  gap();
  /* density & cost */
  add({ h107: 'APF', sql: ref('APF'), fmt: F.qty, h104: 'DRAG', h106: 'DNSTY & COST', w: 7 });
  add({ h107: 'AVG\nDNSTY', sql: ref('AVG_DEN'), fmt: F.qty, h104: 'DRAG', w: 7 });
  add({ h107: 'PER PC AREA', sql: ref('PER_PC_AREA'), fmt: F.rate, h104: 'DRAG', w: 8 });
  gap();
  /* combination keys — the workbook's lookup keys */
  const cat = (...c) => `CONCAT_WS('', ${c.map(x => `COALESCE(${ref(x)}, '')`).join(', ')})`;
  txt('ST-MAJ', cat('ST_CD', 'MAJ_CAT'), { h104: 'DRAG', h106: 'COMBINATIONS', w: 16 });
  txt('NAT COMB', cat('MAJ_CAT', 'GEN_ART_NUMBER', 'CLR'), { h104: 'DRAG', w: 26 });
  txt('ST COMB', cat('ST_CD', 'MAJ_CAT', 'GEN_ART_NUMBER', 'CLR'), { h104: 'DRAG', w: 30 });
  txt('LVL UP COMB', cat('ST_CD', 'MAJ_CAT'), { h104: 'DRAG', w: 16 });
  gap();
  /* listing — 8 slots in the workbook (OCT..MAY) */
  for (let s = 0; s < Math.max(8, S); s++) {
    add({ h107: s === 0 ? 'LISTING' : '', h108: at(s).label.slice(0, 3), sql: mon(s, 'LISTED_'), fmt: F.int, w: 5 });
  }
  gap();
  add({ h108: 'B.EID', w: 6 });
  add({ h108: 'MUHRRAM', w: 6 });
  add({ h108: 'ST STS', w: 6 });
  add({ h107: 'ACC DEN', sql: ref('ACC_DEN'), fmt: F.qty, h104: 'DRAG', h106: 'BGT DISP ALGO WORKING', w: 7 });
  add({ h107: 'ACC\nDNSTY CONS%', sql: ref('ACC_PCT'), fmt: F.pct, w: 7 });
  add({ h107: 'ART MBQ', w: 6 });
  gap();

  /* the four reference windows */
  const ld = new Date(`${runDate}T00:00:00Z`);
  const refBand = `ACT REF (${String(ld.getUTCDate()).padStart(2, '0')}-${MON[ld.getUTCMonth()]}-${ld.getUTCFullYear()})`;
  const lm = new Date(Date.UTC(ld.getUTCFullYear(), ld.getUTCMonth() - 1, 1));
  const lmBand = `LM-ACT (${MON[lm.getUTCMonth()]}-${String(lm.getUTCFullYear()).slice(-2)})`;
  for (const w of WINDOWS) {
    const k = w.k; const t = w.t;
    const band = k === 'LW' ? refBand : k === 'LM' ? lmBand : '';
    add({ h106: band, h107: 'AVG 0001 STK', h108: `${t}\nVAL`, sql: ref('STK_0001_V'), fmt: F.val, sum: true, h104: k === 'LW' ? '0001_ST_STK_V' : '', w: 9 });
    add({ h108: `${t}\nQTY`, sql: ref('STK_0001_Q'), fmt: F.qty, sum: true, h104: k === 'LW' ? '0001_ST_STK_Q' : '', w: 8 });
    add({ h108: `${t}\nFIX`, sql: ref(`${k}_FIX`), fmt: F.rate, sum: true, h104: 'DRAG', w: 8 });
    add({ h107: 'SALE', h108: `${t}\nVAL`, sql: ref(`${k}_SALE_V`), fmt: F.val, sum: true, h104: w.src ? `${w.src}_${k === 'LM' ? 'SALE' : 'Sale'}_V` : '', w: 9 });
    add({ h108: `${t}\nQTY`, sql: ref(`${k}_SALE_Q`), fmt: F.qty, sum: true, h104: w.src ? `${w.src}_${k === 'LM' ? 'SALE' : 'Sale'}_Q` : '', w: 8 });
    add({ h107: 'ACT SALE (PD AVG)', h108: `${t}\nVAL`, sql: ref(`${k}_PD_V`), fmt: F.qty, sum: true, h104: 'DRAG', w: 9 });
    add({ h108: `${t}\nQTY`, sql: ref(`${k}_PD_Q`), fmt: F.rate, sum: true, h104: 'DRAG', w: 8 });
    add({ h108: `REV ${t}\nQTY`, sql: ref(`${k}_REV_Q`), fmt: F.rate, sum: true, w: 8 });
    add({ h107: 'GM', h108: `${t}\nGM-V`, sql: ref(`${k}_GM_V`), fmt: F.val, sum: true, h104: w.src ? `${w.src}_GM_V` : '', w: 9 });
    add({ h108: `${t}\nGM-%`, sql: ref(`${k}_GM_PCT`), fmt: F.pct, h104: 'DRAG', w: 7 });
    add({ h107: `${t}\nAREA`, sql: ref(`${k}_AREA`), fmt: F.rate, sum: true, h104: 'DRAG', w: 8 });
    add({ h107: `${t}\nPSF\n(MAJ)`, sql: ref(`${k}_PSF`), fmt: F.qty, h104: 'DRAG', w: 8 });
    add({ h107: `${t}\nPSF\n(ST)`, sql: ref(`${k}_ST_PSF`), fmt: F.qty, w: 8 });
    add({ h107: `${t}\nACH%`, sql: ref(`${k}_ACH_PCT`), fmt: F.pct, w: 7 });
    add({ h107: `${t}\nAUTO\nFIX`, sql: ref(`${k}_AUTO_FIX`), fmt: F.rate, sum: true, w: 8 });
    gap();
  }

  /* growth and the budget index (M+1 onwards) */
  add({ h106: 'PERIOD TO PERIOD GR% DGR% (FINAL)', h108: 'LW VS REM', sql: ref('LW_VS_REM'), fmt: F.pct, w: 8 });
  add({ h108: 'MTD VS REM', w: 8 });
  for (let s = 1; s <= Math.max(5, S - 1); s++) add({ h108: yy(at(s).label), sql: mon(s, 'IDX_'), fmt: F.pct, w: 8 });
  gap();
  /* month-plan budget value — 7 slots in the workbook (OCT..APR) */
  for (let s = 0; s < Math.max(7, S); s++) {
    add({ h106: s === 0 ? 'AUTO SALE_BGT_V-MAJ' : '', h108: yy(at(s).label), sql: mon(s, 'BGT_V_'), fmt: F.val, sum: true, w: 10 });
  }
  gap();
  for (let s = 0; s < Math.max(6, S); s++) {
    add({ h106: s === 0 ? 'DISP-QTY' : '', h108: yy(at(s).label), sql: mon(s, 'DISP_Q_'), fmt: F.qty, sum: true, w: 8 });
  }
  gap();
  /* (INT) rates: the remaining-days rate, then the average rate of every month */
  const s0 = at(0);
  const m0 = s0.a && s0.i === 0;   // slot 0 is its run's run-date month: the AUTO-REM columns apply
  add({ h106: '(INT)  AUTO SALE AVG', h108: `${yy(s0.label)}${SP}AUTO-REM`, sql: m0 ? `${s0.a}.BASE_RATE_REM` : null, fmt: F.rate, w: 10 });
  for (let s = 0; s < Math.max(6, S); s++) add({ h108: `${yy(at(s).label)}${SP}AUTO-AVG`, sql: mon(s, 'RATE_'), fmt: F.rate, w: 10 });
  gap();
  /* (FINAL) capped rates: slot 0 is the remaining-days rate */
  add({ h106: '(FINAL)  AUTO SALE AVG', h108: `${yy(s0.label)}${SP}${m0 || !s0.a ? 'AUTO-REM' : 'AUTO-AVG'}`, sql: mon(0, 'FINAL_RATE_'), fmt: F.rate, w: 10 });
  for (let s = 1; s <= Math.max(5, S - 1); s++) add({ h108: `${yy(at(s).label)}${SP}AUTO-AVG`, sql: mon(s, 'FINAL_RATE_'), fmt: F.rate, w: 10 });
  gap();
  /* (FINAL) quantities */
  add({ h106: '(FINAL)  AUTO SALE TTL', h108: `${yy(s0.label)}${SP}AUTO-REM`, sql: m0 ? `${s0.a}.AUTO_REM_Q` : null, fmt: F.qty, sum: true,
    h104: `${yy(s0.label)}${SP}AUTO-REM`, w: 10 });
  for (let s = 0; s < Math.max(6, S); s++) {
    add({ h108: `${yy(at(s).label)}${SP}AUTO`, sql: mon(s, 'AUTO_Q_'), fmt: F.qty, sum: true, h104: `${yy(at(s).label)}${SP}AUTO`, w: 10 });
  }
  gap();
  for (let s = 0; s < Math.max(6, S); s++) {
    add({ h106: s === 0 ? 'DISP QTY' : '', h108: `${yy(at(s).label)}${SP}MAJ DISP`, sql: mon(s, 'MAJ_DISP_'), fmt: F.qty, sum: true, w: 10 });
  }
  gap();
  /* the workbook's own check columns (not part of the plan) */
  add({ h107: 'CHECK', w: 6 }); add({ w: 4 });
  add({ h108: 'GAP-1', w: 6 }); add({ h108: 'AUTO OR ACT', w: 6 }); add({ h108: 'L 7D OR MTD', w: 6 });
  gap();
  /* store stock by location */
  STOCK.forEach(([c, h108, h104], k) => add({ h107: k === 0 ? 'ST STK QTY' : '', h108, sql: ref(c), fmt: F.qty, sum: true,
    h104: h104 || (k === 0 ? 'DRAG' : 'DRAG'), w: 8 }));
  gap();
  /* system columns the workbook does not have */
  txt('STATE', ref('STATE'), { h106: 'SYSTEM (not in the working sheet)', w: 12 });
  txt('GROWTH SRC', ref('GROWTH_SRC'), { h108: 'UPLOAD / DWC / DEFAULT', w: 9 });
  add({ h107: 'SSN FLOOR', sql: ref('SSN_FLOOR'), fmt: F.pct, w: 7 });
  return { cols, width: cols.length };
}

/* A1-style column letters, 1-based */
function colLetter(n) {
  let s = '';
  for (; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

const ROW = { runDate: 1, h104: 104, h106: 106, h107: 107, h108: 108, total: 109, data: 112 };
const MAX_ROWS = 1048576;

/**
 * Write the template workbook (utils/xlsxBookWriter.js — ExcelJS's per-cell objects cost ~20 s on
 * 38k rows of this width). `streamRows(onRow)` must call onRow(rowObject) for every data row, with
 * the row's cells as properties C1..Cn (sheet order); onRow returns a promise when it must wait.
 * `totals` = { N, C<k>: Σ } for the sum columns (cached results for the SUBTOTAL row).
 */
/* ── THE WORKING SHEET ITSELF. templates/AGC_ST-GEN_CLR_WORKING_SHEET.xlsx is the planners' own
   "4.8 SALE& DISP NEW TEMPLATE-GEN_ART_CLR-RAM SIR-11-10-2026 MENS.xlsb", sheet ST-GEN_CLR rows
   1-112 only (Excel COM: rows copied with their formats, merges, widths, heights and hidden flags,
   formulas turned to values; the 9 lakh data rows and the lookup sheets dropped — 445 MB → 24 KB).
   The export lays that header over the run's columns AS IS — its fonts, fills, borders, merged
   bands, widths, number formats (each column's data style = its row-112 style) and freeze at row
   111 — and replaces only what belongs to the run: A1, the month labels and the ACT REF / LM-ACT
   dates. Without the file it falls back to the plain header (writePlain). ── */
const fs = require('fs');
const path = require('path');
const WORKING_SHEET = path.join(__dirname, '..', '..', 'templates', 'AGC_ST-GEN_CLR_WORKING_SHEET.xlsx');
let _working = null;
async function workingSheet() {
  if (_working) return _working;
  if (!fs.existsSync(WORKING_SHEET)) return null;
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(WORKING_SHEET);
  const ws = wb.worksheets[0];
  const m = { maxCol: ws.columnCount, widths: [], hidden: [], rows: {}, merges: ws.model.merges || [] };
  for (let c = 1; c <= m.maxCol; c++) { const col = ws.getColumn(c); m.widths[c] = col.width; m.hidden[c] = !!col.hidden; }
  for (let r = 1; r <= ROW.data; r++) {
    const row = ws.getRow(r);
    const cells = {};
    row.eachCell({ includeEmpty: true }, (cell, c) => {
      let v = cell.value;
      if (v && typeof v === 'object' && v.richText) v = v.richText.map(x => x.text).join('');
      else if (v && typeof v === 'object' && !(v instanceof Date)) v = v.result ?? null;
      cells[c] = { v, st: cell.style };
    });
    m.rows[r] = { height: row.height, hidden: !!row.hidden, cells };
  }
  _working = m;
  return m;
}
const colNum = L => [...L].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);
const MONTHS3 = new Set(MON);
/* a heading cell that belongs to the run, not to the sheet: month labels, the reference dates.
   The sheet's IDX / BGT_V / DISP-QTY month headings are DATES (someone typed "Oct-26" and Excel
   read 26-Oct), so a date in a heading row is a month label too — replaced by the run's. */
const runLabel = v => v instanceof Date || (typeof v === 'string'
  && (/\b[A-Z]{3}-\d{2}\b/.test(v) || MONTHS3.has(v.trim()) || /^(ACT REF|LM-ACT)/.test(v.trim())));

async function writeTemplate({ dest, layout, runDate, title, totals, streamRows }) {
  const W = await workingSheet().catch(e => { console.error('[genClrTemplate] working sheet unreadable:', e.message); return null; });
  if (W) return writeOnWorkingSheet({ W, dest, layout, runDate, totals, streamRows });
  return writePlain({ dest, layout, runDate, title, totals, streamRows });
}

async function writeOnWorkingSheet({ W, dest, layout, runDate, totals, streamRows }) {
  const { cols } = layout;
  const n = cols.length;
  const perSheet = MAX_ROWS - ROW.data + 1;
  const total = Number(totals?.N || 0);
  const nSheets = Math.max(1, Math.ceil(total / perSheet));
  const book = createBook(dest, { zlibLevel: 3 });
  /* each column's source column in the sheet, by seg:pos in the layout of a run that fits its slots */
  const base = buildLayout({ refs: ['r0'], slots: [{ label: 'JAN-2000', a: null, i: null }], runDate }).cols;
  /* an `extra` column (REV STS) is not in the sheet: the sheet's column numbers skip it */
  let sc = 0;
  const keyIdx = new Map(base.flatMap(c => (c.extra ? [] : [[`${c.seg}:${c.pos}`, ++sc]])));
  const segLen = {};
  base.forEach(c => { segLen[c.seg] = (segLen[c.seg] || 0) + 1; });
  const src = cols.map(c => (c.extra ? 0 : keyIdx.get(`${c.seg}:${Math.min(c.pos, segLen[c.seg] - 1)}`) || 0));
  const dup = cols.map(c => c.pos >= segLen[c.seg]);
  const inSheet = k => src[k] && src[k] <= W.maxCol;
  /* styles (fonts, fills, borders, width): an extra column dresses like its left neighbour */
  const look = cols.map((c, k) => (c.extra && k ? src[k - 1] : src[k]));
  const cellAt = (r, k) => (look[k] && look[k] <= W.maxCol ? W.rows[r]?.cells[look[k]] : null);
  const plainHead = book.style({ font: { bold: true, sz: 8 }, fill: 'FFD9E1F2', border: true, align: { h: 'center', v: 'center', wrap: true } });
  const dataSt = cols.map((c, k) => {
    const st = cellAt(ROW.data, k)?.st;
    return st ? book.styleRaw(c.fmt && !st.numFmt ? { ...st, numFmt: c.fmt } : st) : (c.fmt ? book.style({ numFmt: c.fmt }) : 0);
  });
  const widths = cols.map((c, k) => (look[k] && look[k] <= W.maxCol ? { w: W.widths[look[k]] || 9, hidden: W.hidden[look[k]] } : c.w));
  /* the sheet's merged headings, moved onto the run's columns (a widened block widens its band) */
  const merges = [];
  for (const mg of W.merges) {
    const m = /^([A-Z]+)(\d+):([A-Z]+)(\d+)$/.exec(mg);
    if (!m || Number(m[4]) >= ROW.data) continue;
    const a = colNum(m[1]); const b = colNum(m[3]);
    const first = src.indexOf(a); const lastK = src.lastIndexOf(b);
    if (first < 0 || lastK < first) continue;
    merges.push(`${colLetter(first + 1)}${m[2]}:${colLetter(lastK + 1)}${m[4]}`);
    /* an extra column takes the vertical (one-column) heading merges of the column it dresses like */
    if (a === b) cols.forEach((c, k) => { if (c.extra && look[k] === a) merges.push(`${colLetter(k + 1)}${m[2]}:${colLetter(k + 1)}${m[4]}`); });
  }
  const keys = cols.map((_, k) => `C${k + 1}`);
  const kinds = cols.map(c => c.kind);
  const live = cols.map(c => !!c.sql);
  const asCell = v => (v instanceof Date ? excelDate(v) : v);
  const H_KEY = { [ROW.h104]: 'h104', [ROW.h106]: 'h106', [ROW.h107]: 'h107', [ROW.h108]: 'h108' };

  let sh = null; let sheetNo = 0; let r = 0; let last = 0;
  const openSheet = async () => {
    sheetNo++;
    const rowsHere = Math.min(perSheet, Math.max(0, total - (sheetNo - 1) * perSheet));
    last = ROW.data + Math.max(rowsHere, 1) - 1;
    sh = book.sheet(nSheets > 1 ? `ST-GEN_CLR (${sheetNo})` : 'ST-GEN_CLR', { widths, freeze: { y: ROW.data - 1 } });
    for (let rr = 1; rr < ROW.data; rr++) {
      const meta = W.rows[rr] || { cells: {} };
      const hKey = H_KEY[rr];
      const vals = cols.map((c, k) => {
        if (rr === ROW.runDate && k === 0) return excelDate(runDate);
        if (rr === ROW.total) {
          if (!c.sum || !c.sql) return null;
          const L = colLetter(k + 1);
          return { f: `SUBTOTAL(9,${L}${ROW.data}:${L}${last})`, v: nSheets === 1 ? Number(totals?.[keys[k]] || 0) : undefined };
        }
        if (rr === ROW.total + 1 || rr === ROW.data - 1) return null;   // the sheet's 2nd total and drag rows: the run's own
        if (!inSheet(k)) return hKey ? c[hKey] || null : null;
        const v = meta.cells[src[k]]?.v;
        if (hKey && (runLabel(v) || (dup[k] && c[hKey]))) return c[hKey] || null;
        return dup[k] ? null : asCell(v ?? null);
      });
      if (rr === ROW.runDate && nSheets > 1) vals[7] = `Part ${sheetNo} of ${nSheets} — Excel holds ${perSheet.toLocaleString('en-IN')} rows below row ${ROW.data - 1}`;
      const styles = cols.map((c, k) => {
        const st = cellAt(rr, k)?.st;
        if (st) return book.styleRaw(st);
        return hKey && !inSheet(k) && c[hKey] ? plainHead : 0;
      });
      if (!vals.some(v => v != null && v !== '') && !styles.some(Boolean) && !meta.hidden && !meta.height) continue;
      sh.row(rr, vals, { styles, keepBlank: true, ht: meta.height, hidden: meta.hidden });
    }
    r = 0;
  };
  const closeSheet = () => sh.end({ autoFilter: `A${ROW.h108}:${colLetter(n)}${last}`, merges });

  await openSheet();
  let rows = 0;
  await streamRows(row => {
    const roll = r >= perSheet ? (async () => { await closeSheet(); await openSheet(); })() : null;
    const write = () => {
      const vals = new Array(n);
      for (let k = 0; k < n; k++) {
        if (!live[k]) continue;
        const v = row[keys[k]];
        if (v == null) continue;
        vals[k] = kinds[k] === 'num' ? Number(v) : kinds[k] === 'date' ? excelDate(v)
          : kinds[k] === 'code' && /^\d{1,15}$/.test(v) ? Number(v) : String(v);
      }
      const wait = sh.row(ROW.data + r, vals, { styles: dataSt });
      r++; rows++;
      return wait;
    };
    return roll ? roll.then(write) : write();
  });
  await closeSheet();
  await book.finish();
  return rows;
}

async function writePlain({ dest, layout, runDate, title, totals, streamRows }) {
  const { cols } = layout;
  const n = cols.length;
  const perSheet = MAX_ROWS - ROW.data + 1;
  const total = Number(totals?.N || 0);
  const nSheets = Math.max(1, Math.ceil(total / perSheet));
  const book = createBook(dest, { zlibLevel: 3 });
  const dataSt = cols.map(c => (c.fmt ? book.style({ numFmt: c.fmt }) : 0));
  const totSt = cols.map(c => book.style({ numFmt: c.fmt || undefined, font: { bold: true }, fill: 'FFFFF2CC' }));
  const s104 = book.style({ font: { sz: 8, color: 'FF808080' } });
  const s106 = book.style({ font: { bold: true, sz: 10, color: 'FF1F3864' } });
  const s107 = book.style({ font: { bold: true, sz: 9, color: 'FFFFFFFF' }, fill: 'FF1F3864', border: true, align: { h: 'center', v: 'center', wrap: true } });
  const s108 = book.style({ font: { bold: true, sz: 9 }, fill: 'FFD9E1F2', border: true, align: { h: 'center', v: 'center', wrap: true } });
  const sDate = book.style({ numFmt: F.date, font: { bold: true } });
  const sTitle = book.style({ font: { bold: true, color: 'FF1F3864' } });
  const sBold = book.style({ font: { bold: true } });
  const kinds = cols.map(c => c.kind);
  const live = cols.map(c => !!c.sql);
  const keys = cols.map((_, k) => `C${k + 1}`);
  const widths = cols.map(c => c.w);
  const all = (st) => cols.map(() => st);

  let sh = null; let sheetNo = 0; let r = 0; let last = 0;   // r = data rows on the current sheet
  const openSheet = async () => {
    sheetNo++;
    const rowsHere = Math.min(perSheet, Math.max(0, total - (sheetNo - 1) * perSheet));
    last = ROW.data + Math.max(rowsHere, 1) - 1;
    sh = book.sheet(nSheets > 1 ? `ST-GEN_CLR (${sheetNo})` : 'ST-GEN_CLR',
      { widths, freeze: { x: 2, y: ROW.data - 1 }, outline: true });
    const r1 = [excelDate(runDate), title];
    const r1st = [sDate, sTitle];
    if (nSheets > 1) { r1[7] = `Part ${sheetNo} of ${nSheets} — Excel holds ${perSheet.toLocaleString('en-IN')} rows below row ${ROW.data - 1}`; r1st[7] = sBold; }
    sh.row(ROW.runDate, r1, { styles: r1st });
    for (let k = ROW.runDate + 1; k < ROW.h104; k++) sh.row(k, [], { hidden: true, outline: 1 });
    sh.row(ROW.h104, cols.map(c => c.h104), { styles: all(s104) });
    sh.row(ROW.h106, cols.map(c => c.h106), { styles: all(s106) });
    sh.row(ROW.h107, cols.map(c => c.h107 || ' '), { styles: all(s107), ht: 40, keepBlank: true });
    sh.row(ROW.h108, cols.map(c => c.h108 || ' '), { styles: all(s108), ht: 40, keepBlank: true });
    /* totals: SUBTOTAL(9) over this sheet's rows (follows the AutoFilter, as in the workbook); the
       cached value is the grand total on a single sheet, and Excel recalculates on open anyway */
    sh.row(ROW.total, cols.map((c, k) => {
      if (k === 0) return 'TOTAL';
      if (!c.sum || !c.sql) return null;
      const L = colLetter(k + 1);
      return { f: `SUBTOTAL(9,${L}${ROW.data}:${L}${last})`, v: nSheets === 1 ? Number(totals?.[keys[k]] || 0) : undefined };
    }), { styles: cols.map((c, k) => (k === 0 ? sBold : c.sum && c.sql ? totSt[k] : 0)) });
    sh.row(ROW.total + 1, [], { hidden: true });
    sh.row(ROW.data - 1, [], { hidden: true });
    r = 0;
  };
  const closeSheet = () => sh.end({ autoFilter: `A${ROW.h108}:${colLetter(n)}${last}` });

  await openSheet();
  let rows = 0;
  await streamRows(row => {
    const roll = r >= perSheet ? (async () => { await closeSheet(); await openSheet(); })() : null;
    const write = () => {
      const vals = new Array(n);
      for (let k = 0; k < n; k++) {
        if (!live[k]) continue;
        const v = row[keys[k]];
        if (v == null) continue;
        /* 'code': the workbook holds GEN_ART / MC CD / M-VEND-CD as numbers, so its lookups match */
        vals[k] = kinds[k] === 'num' ? Number(v) : kinds[k] === 'date' ? excelDate(v)
          : kinds[k] === 'code' && /^\d{1,15}$/.test(v) ? Number(v) : String(v);
      }
      const wait = sh.row(ROW.data + r, vals, { styles: dataSt });
      r++; rows++;
      return wait;
    };
    return roll ? roll.then(write) : write();
  });
  await closeSheet();
  await book.finish();
  return rows;
}

/* ── AUTO_TEMPLATE_ALGO — the planners' own ST-GEN_CLR template for the Saved / Live "Template format"
   export (user, 11-Nov-2026: "use the template, do not create your own format").
   templates/AUTO_TEMPLATE_ALGO.xlsx is their templates/AUTO_TEMPLATE_ALGO.xlsb saved as .xlsx by Excel
   (Node cannot read .xlsb; re-save it the same way when the .xlsb changes — the .xlsx is re-read
   whenever its file time changes).
     rows 1-111  written AS THE FILE HAS THEM: values, formulas (row 108's month labels and the
                 row 109 / 110 SUM / SUBTOTAL work off A1 and the data), styles, merges, row heights,
                 hidden rows and columns, widths, the freeze and the filter row. Only A1 changes: the
                 run date.
     row 103     the raw column names. Each named column is filled from that column of the Saved /
                 Live row; a column with no name stays blank (nothing of our own is added).
     row 112+    the data, one row per Saved / Live row, in row 112's style (its sample values are
                 not kept). Past Excel's last row the rows go on in a second sheet with the same header.
   The caller resolves the names (algoTemplate().names) to its columns and streams rows C1..Cn. ── */
const ALGO_TEMPLATE = path.join(__dirname, '..', '..', 'templates', 'AUTO_TEMPLATE_ALGO.xlsx');
const ALGO = { names: 103, data: 112 };
let _algo = null;
async function algoTemplate() {
  if (!fs.existsSync(ALGO_TEMPLATE)) return null;
  const mtime = fs.statSync(ALGO_TEMPLATE).mtimeMs;
  if (_algo && _algo.mtime === mtime) return _algo;
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(ALGO_TEMPLATE);
  const ws = wb.worksheets[0];
  const maxCol = ws.columnCount;
  const m = { mtime, sheet: ws.name, maxCol, widths: [], rows: {}, merges: [], names: [] };
  for (let c = 1; c <= maxCol; c++) { const col = ws.getColumn(c); m.widths.push({ w: col.width || 9, hidden: !!col.hidden }); }
  const text = v => (v && typeof v === 'object' && v.richText ? v.richText.map(x => x.text).join('') : v);
  for (let r = 1; r <= ALGO.data; r++) {
    const row = ws.getRow(r);
    const cells = {};
    row.eachCell({ includeEmpty: true }, (cell, c) => {
      let v = text(cell.value);
      if (cell.formula) v = { f: cell.formula, v: typeof cell.result === 'number' ? cell.result : undefined };
      else if (v instanceof Date) v = excelDate(v);
      else if (v && typeof v === 'object') v = null;   // an error value
      cells[c] = { v: r === ALGO.data ? null : v, st: cell.style };
    });
    m.rows[r] = { height: row.height, hidden: !!row.hidden, cells };
  }
  ws.getRow(ALGO.names).eachCell((cell, c) => {
    const name = String(text(cell.value) ?? '').trim().toUpperCase();
    if (name) m.names.push({ col: c, name });
  });
  m.merges = (ws.model.merges || []).filter(g => {
    const x = /^[A-Z]+(\d+):[A-Z]+(\d+)$/.exec(g);
    return x && Number(x[2]) < ALGO.data;
  });
  const view = (ws.views || []).find(v => v.state === 'frozen');
  m.freeze = { x: view?.xSplit || 0, y: view?.ySplit || 0 };
  const fdb = (wb.definedNames.model || []).find(d => d.name === '_xlnm._FilterDatabase');
  const fr = /\$?[A-Z]+\$?(\d+):/.exec(fdb?.ranges?.[0] || '');
  m.filterRow = fr ? Number(fr[1]) : ALGO.data - 1;
  _algo = m;
  return m;
}

/**
 * cols: [{ col: sheet column (1-based), key: 'C<k>', kind: 'num'|'date'|'code'|'text' }]
 * streamRows(onRow) calls onRow(row) with row[key] for every data row.
 */
async function writeAlgoTemplate({ dest, T, cols, runDate, total, streamRows }) {
  const n = T.maxCol;
  const perSheet = MAX_ROWS - ALGO.data + 1;
  const nSheets = Math.max(1, Math.ceil(Number(total || 0) / perSheet));
  const book = createBook(dest, { zlibLevel: 3 });
  const styleOf = (r, c) => { const st = T.rows[r]?.cells[c]?.st; return st && Object.keys(st).length ? book.styleRaw(st) : 0; };
  const dataSt = Array.from({ length: n }, (_, i) => styleOf(ALGO.data, i + 1));
  const lastCol = colLetter(n);
  let sh = null; let sheetNo = 0; let r = 0; let last = 0;
  const openSheet = async () => {
    sheetNo++;
    const rowsHere = Math.min(perSheet, Math.max(0, Number(total || 0) - (sheetNo - 1) * perSheet));
    last = ALGO.data + Math.max(rowsHere, 1) - 1;
    sh = book.sheet(nSheets > 1 ? `${T.sheet} (${sheetNo})` : T.sheet, { widths: T.widths, freeze: T.freeze });
    for (let rr = 1; rr < ALGO.data; rr++) {
      const meta = T.rows[rr] || { cells: {} };
      const vals = Array.from({ length: n }, (_, i) => meta.cells[i + 1]?.v ?? null);
      if (rr === 1) vals[0] = excelDate(runDate);
      const styles = Array.from({ length: n }, (_, i) => styleOf(rr, i + 1));
      if (!vals.some(v => v != null && v !== '') && !styles.some(Boolean) && !meta.hidden && !meta.height) continue;
      sh.row(rr, vals, { styles, keepBlank: true, ht: meta.height, hidden: meta.hidden });
    }
    r = 0;
  };
  const closeSheet = () => sh.end({ autoFilter: `A${T.filterRow}:${lastCol}${last}`, merges: T.merges });

  await openSheet();
  let rows = 0;
  await streamRows(row => {
    const roll = r >= perSheet ? (async () => { await closeSheet(); await openSheet(); })() : null;
    const write = () => {
      const vals = new Array(n);
      for (const c of cols) {
        const v = row[c.key];
        if (v == null || v === '') continue;
        vals[c.col - 1] = c.kind === 'num' ? Number(v) : c.kind === 'date' ? excelDate(v)
          : c.kind === 'code' && /^\d{1,15}$/.test(String(v)) ? Number(v) : String(v);
      }
      const wait = sh.row(ALGO.data + r, vals, { styles: dataSt });
      r++; rows++;
      return wait;
    };
    return roll ? roll.then(write) : write();
  });
  await closeSheet();
  await book.finish();
  return rows;
}

module.exports = { buildLayout, writeTemplate, colLetter, monthAt, ROW, WORKING_SHEET, algoTemplate, writeAlgoTemplate, ALGO_TEMPLATE };
