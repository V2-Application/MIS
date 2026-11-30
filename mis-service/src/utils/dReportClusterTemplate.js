'use strict';
// ─────────────────────────────────────────────────────────────────────────────
// D-Report "Cluster Template (formatted)" export builder.
//
// Produces the management workbook `MR-ST-STOCK-N-GND-PLAN` (sheet 02-ST-MJ) by
// starting from the real Excel template (templates/mr_st_stock_gnd_plan_template.xlsx,
// a lossless .xlsx conversion of the shared .xlsb) and injecting data rows.
//
// Starting from the template preserves EXACTLY the shared format: the 13-row grouped
// header, column outline groups (group/ungroup), merged header cells, frozen panes
// (cols A–Q, rows 1–13), AutoFilter, widths and the peach filter band.
//
// Per row we honour the template's own "algo / drag formula" pattern, read live from
// its sample data row (row 14):
//   • columns that hold a FORMULA in the template  → we replicate the formula,
//     row-translated (e.g. L=TEXT(O#,"MMM"), N=L#&"-"&M#, R=VLOOKUP(...DATA...),
//     U=V#/J#, W=X#/V#, AF=AG#/AE#, AG=AE#*J#, and the per-REF STR checks).
//   • every other named column → the value from the D-Report plan query, matched by
//     the raw-name header (row 4) to the _report_spec column label.
// DATA!M:N (ST_CD → ST-FIX) is refreshed from the exported rows so R's VLOOKUP resolves.
// ─────────────────────────────────────────────────────────────────────────────
const path = require('path');
const ExcelJS = require('exceljs');

// Two management templates, selected by `which`. Both are lossless .xlsx conversions of the
// shared .xlsb files; each carries its own 13-row grouped header, column outline groups,
// merges, freeze/AutoFilter and drag formulas — all reused as-is (nothing hardcoded per layout).
//   'stock' → MR-ST-STOCK-N-GND-PLAN     (77 cols, STOCK refs; R=VLOOKUP into DATA!M:N for ST-FIX)
//   'sale'  → FRK-…-SALE-STOCK-N-GND-PLAN (70 cols, SALE refs; VLOOKUPs hit calendar / ASP-ACP)
//   'gap'   → MR-ST-STOCK-N-GND-PLAN_GAP   (gap-analysis layout; identity keys + DENSITY/ST_FIX,
//             DIV-FIX drag formula, the 9 AUTO-vs-* FIX gap cols; STK-gap block kept but empty)
const TEMPLATES = {
  stock: path.join(__dirname, '..', '..', 'templates', 'mr_st_stock_gnd_plan_template.xlsx'),
  sale:  path.join(__dirname, '..', '..', 'templates', 'frk_mr_st_sale_stock_gnd_plan_template.xlsx'),
  gap:   path.join(__dirname, '..', '..', 'templates', 'mr_st_stock_gnd_plan_gap_template.xlsx'),
  // MR-ST_FLR_DIV-STOCK-N-GND-PLAN — Store × FLR × Division layout (REV-DIV col, "FIX CONT% IN DIV"
  // ref blocks). Fed by the sf-flr-division report ('full' view). Same generic row-4/row-14 contract.
  flr_div: path.join(__dirname, '..', '..', 'templates', 'mr_st_flr_div_stock_gnd_plan_template.xlsx'),
  // Store Floor REV-DIVISION / REV-SUBDIVISION roll-up report templates (client "MR-ST-STOCK-N-GND-PLAN"
  // variant). NOTE: raw column names are on ROW 2 (not row 4) — see HEADER_ROWS below; data still from row 14.
  rev_div:    path.join(__dirname, '..', '..', 'templates', 'mr_st_stock_gnd_plan_rev_div_template.xlsx'),
  rev_subdiv: path.join(__dirname, '..', '..', 'templates', 'mr_st_stock_gnd_plan_rev_subdiv_template.xlsx'),
  // Month Wise Plan roll-up (FY × MONTH × ST × FLR × MAJ_CAT). The client's monthly template is the
  // SAME layout as the weekly 'stock' one (currently a byte-identical copy) — its row-4 raw names are
  // still the weekly ones, so four of them are re-pointed at the month-grain columns via ALIASES below.
  monthly:    path.join(__dirname, '..', '..', 'templates', 'mr_st_stock_gnd_plan_monthly_template.xlsx'),
  // D-MONTHLY (the month-grain AUTO GANDOLA engine, not the roll-up above) — the client's own
  // MR-ST-PLANNING-MTH-WISE sheet. Standard contract: raw names row 4, data row 14, sheet 02-ST-MJ.
  // Its row-4 names already use the month-worded report labels (L30D_*, SSN_LM_*, LYSP_SSN_*), so
  // all but two of its real columns resolve by name with no alias at all.
  mth_stock:  path.join(__dirname, '..', '..', 'templates', 'MR-ST-MJ-MTH-WISE-STOCK-N-GND-PLAN.xlsx'),
  // D-MONTHLY **SALE** sheet — the client's MR-ST-SALE-STOCK-N-GND-PLAN, the sale-side sibling of
  // mth_stock (same contract: sheet 02-ST-MJ, raw names row 4, data row 14). 78 named columns, of
  // which 68 match the D-Monthly report's labels verbatim; the rest are the template's own DRAG
  // formula columns plus one two-line heading aliased below. Unlike mth_stock it ships MACRO and
  // DATA sheets, so its VLOOKUPs resolve the same way the weekly 'stock' variant's do.
  mth_sale:   path.join(__dirname, '..', '..', 'templates', 'MR-ST-SALE-STOCK-N-GND-PLAN_2026-2027.xlsx'),
  // SPACE PLAN > GANDOLA REPORT's OWN copies of the two month sheets above (routes/akash/gandolaReport.js).
  // Duplicated, not shared: Gandola Report's Upload Template replaces these files, and that must never
  // change what D-Monthly exports. Same contract (sheet 02-ST-MJ, names row 4, data row 14) and aliases.
  spl_stock:  path.join(__dirname, '..', '..', 'templates', 'SPLIVE', 'GANDOLA-MR-ST-MTH-WISE-STOCK-N-GND-PLAN.xlsx'),
  spl_sale:   path.join(__dirname, '..', '..', 'templates', 'SPLIVE', 'GANDOLA-MR-ST-SALE-STOCK-N-GND-PLAN.xlsx'),
  // D-MONTHLY roll-up siblings of the sheet above, at ST × FLR × REV-DIV / REV-SUBDIV grain. Same
  // contract (sheet 02-ST-MJ, raw names row 4, data row 14) and the same month-worded family names
  // (LW_* / L30D_* / SSN_LM_* / LYSP_SSN_* / LYSP_MONTH_*), so the reference blocks resolve by name.
  // Neither carries a DATA sheet — every VLOOKUP in them is already a dead #REF! (dropped below).
  // NOTE the REV-SUBDIV filename: the client's file really is spelled "REV-SUB-DIVMTH" (no hyphen
  // before MTH). Do not "fix" it here — this string must match the file on disk, and the exported
  // workbook is named separately from _ROLLUP_TPL_BASE.
  mth_rev_div:    path.join(__dirname, '..', '..', 'templates', 'MR-ST-REV-DIV-FLR-MTH-WISE-STOCK-N-GND-PLAN.xlsx'),
  mth_rev_subdiv: path.join(__dirname, '..', '..', 'templates', 'MR-ST-REV-SUB-DIVMTH-WISE-STOCK-N-GND-PLAN.xlsx'),
  // D-MONTHLY Sub-Level Plan (ST × FLR × MAJ_CAT × <sub-level>). ONE template serves all eight
  // sub-levels: its column I is the sub-level dimension and is named AT BUILD TIME (see
  // DYNAMIC_COL) — row 4 ships blank there and the visible band says the placeholder "SUBLEVEL".
  mth_sublevel: path.join(__dirname, '..', '..', 'templates', 'MONTHLY', 'SUB-LEVEL',
                          'MR-ST-MJ-SUBLEVEL-MTH-WISE-STOCK-N-GND-PLAN.xlsx'),
  /* WEEKLY PURCHASE PLAN — the client's RDC-WISE-MJ-WK-PR-PO-REPORT. The first template here that
     does NOT follow the row-4 / row-14 contract: raw names are on ROW 3 and the pattern row is
     ROW 11 (see HEADER_ROWS / PATTERN_ROWS), and its sheet is 'RDC-MJ', which resolves through the
     existing `|| wb.worksheets[0]` fallback.

     Grain is RDC x MAJ_CAT x WEEK, not store x category, so it is fed by the weekly Purchase Plan
     export rather than a D-Report view. Column AB (OTB) is a RUNNING BALANCE reading the row ABOVE
     it — MIN(AB10,0)+V11-Z11-AA11, guarded by the (RDC,MAJ_CAT) key matching — so rows handed to it
     MUST be ordered by RDC_CD, MAJ_CAT, week or that column is silently wrong. The export route
     orders exactly that way. */
  wk_purchase: path.join(__dirname, '..', '..', 'templates', 'TRANSFER_PURCHASE', 'WEEKLY_PURCHASE',
                         'RDC-WISE-MJ-WK-PR-PO-REPORT-2026-08-24.xlsx'),
};
const SHEET = '02-ST-MJ';
const HEADER_ROW = 4;      // raw-name header (maps to _report_spec labels)
// Per-template raw-name header row override (default HEADER_ROW=4). The client's REV-DIV /
// REV-SUBDIV "MR-ST-STOCK-N-GND-PLAN" templates carry their raw column names on row 4 (same as
// the default) — row 2 is blank, so reading names from it produced an all-blank data export.
const HEADER_ROWS = { wk_purchase: 3 };
const _headerRow = (which) => HEADER_ROWS[which] || HEADER_ROW;
// Named columns whose template formula can't resolve in the REV roll-up variants (their input
// — density / the ST_FIX VLOOKUP — is not mapped in those templates), so the formula yields
// blank/0 or the wrong metric. Force them to take the report's own computed value instead, like
// every other roll-up column. (BGT FIX = IFERROR(BGT DISP-Q / density); ST-INSTALLED FIX =
// VLOOKUP ST_FIX — both wrong for a rollup that already computes these in SQL.)
const FORCE_DATA = {
  rev_div:    new Set(['BGT FIX', 'ST-INSTALLED FIX']),
  rev_subdiv: new Set(['BGT FIX', 'ST-INSTALLED FIX']),
  // Month REV roll-ups: same idea, different missing input. Their sheets still multiply by density
  // (BGT DISP-Q = BGT FIX × density, DISPLAY_STK W/O CAP = FINAL_FIX_ROUNDOFF W/O CAP × density),
  // but density is a MAJ-CAT attribute that does not survive the roll-up — there is no density
  // column at ST × FLR × REV-DIV grain, which is why the client dropped it from these sheets and
  // left those multiplications pointing at #REF!. The #REF! rule below already neutralises them;
  // these entries make the intent explicit and keep the columns on report data even if the client
  // later re-points the formula at some other cell. Both values are summed bottom-up in SQL.
  mth_rev_div:    new Set(['BGT FIX', 'BGT DISP-Q', 'DISPLAY_STK W/O CAP']),
  mth_rev_subdiv: new Set(['BGT FIX', 'BGT DISP-Q', 'DISPLAY_STK W/O CAP']),
  // Sub-Level: the sheet's BGT FIX is a VLOOKUP into a #REF! range and BGT DISP-Q / DISPLAY_STK
  // W/O CAP are <fixtures> × density. The sub-level plan already computes all three in SQL —
  // budgets as master × CONT, DISPLAY_STK W/O CAP as the engine's own value × CONT — so take the
  // data. (AD×J would agree with DISPLAY_STK W/O CAP by construction; using the value keeps the
  // column right even on a row whose density is missing, where the formula would collapse to 0.)
  mth_sublevel:   new Set(['BGT FIX', 'BGT DISP-Q', 'DISPLAY_STK W/O CAP']),
};
// ── Runtime-named column ─────────────────────────────────────────────────────
// A template column whose HEADING is only known per export. The Sub-Level sheet is one layout
// reused by all eight sub-levels (FIT / SZ / CLR / M_VND_CD / FABRIC_2 / FAB_MAIN MVGR_1|2 / SEG):
// column I holds whichever dimension was generated, so its row-4 raw name is written from
// `opts.subLevel` before column matching runs — which is what makes the generic
// "row-4 name === CSV header" contract resolve that column — and the placeholder text in the
// visible header band is replaced with the same label so the sheet reads "FIT", not "SUBLEVEL".
const DYNAMIC_COL = { mth_sublevel: { letter: 'I', placeholder: 'SUBLEVEL' } };
function _applyDynamicName(ws, which, label) {
  const cfg = DYNAMIC_COL[which];
  if (!cfg || !label) return null;
  const c = ws.getColumn(cfg.letter).number;
  ws.getRow(_headerRow(which)).getCell(c).value = label;
  for (let r = 1; r < _patternRow(which); r++) {          // visible band above the data region
    const cell = ws.getRow(r).getCell(c);
    if (typeof cell.value === 'string' && cell.value.trim().toUpperCase() === cfg.placeholder)
      cell.value = label;
  }
  return label;
}
// Per-template fallback mapping: template row-4 raw name → the report CSV column to read when the
// row-4 name itself is absent from the CSV header. Name matching stays the rule; this only covers
// columns the template inherited from a different grain.
//   'monthly': the month roll-up has no per-week columns, so the weekly identity/date columns take
//   their month-grain equivalents — WK NO shows the weeks that folded into the month (e.g.
//   "14,15,16,17"), and MTH (col 13, =TEXT(P,"MMM")) resolves off MONTH_STRT like it does off WK_STRT.
//   'mth_stock': the D-Monthly template needs only two — its other 43 real columns match the
//   report's labels exactly. MONTH_DATE is the month's start date: template col 11 is
//   =TEXT(L,"MMM-YY") off it, which is how the sheet renders its "MTH" label.
//   DISPLAY_BUDGET_VAL is deliberately NOT aliased — the display-budget master carries only
//   BGT_FIX and BGT_DISP_Q, so no display-budget VALUE exists anywhere in the data. That column is
//   empty in the client's own template too (no formula), so it stays blank rather than being fed
//   the sale-budget value, which would silently put the wrong metric under a display heading.
const ALIASES = {
  monthly: {
    'DENSITY': 'FINAL DENSITY',   // weekly single density col ← the month's carried FINAL DENSITY
    'FY_WEEK': 'WEEKS',           // "WK NO" ← LISTAGG of the month's weeks
    'WK_STRT': 'MONTH_STRT',
    'WK_END':  'MONTH_END',
  },
  mth_stock: {
    'DENSITY':    'FINAL DENSITY',
    'MONTH_DATE': 'MONTH_STRT',
  },
  // Month SALE sheet. Its only row-4 name that does not match a report label is column 29's
  // two-line heading "REV ROUNDOFF \nNAT FIX", which is the sheet's wording for the report's
  // REV NAT FIX ROUNDOFF (db-script 114). The key here must carry the newline exactly as the cell
  // does — _srcLabel matches on the raw cell text, not on a squashed form.
  mth_sale: {
    'REV ROUNDOFF \nNAT FIX': 'REV NAT FIX ROUNDOFF',
    'DENSITY':    'FINAL DENSITY',
    'MONTH_DATE': 'MONTH_STRT',
  },
  // Gandola Report's own copies read exactly like the sheets they were copied from.
  spl_stock: { 'DENSITY': 'FINAL DENSITY', 'MONTH_DATE': 'MONTH_STRT' },
  spl_sale: {
    'REV ROUNDOFF \nNAT FIX': 'REV NAT FIX ROUNDOFF',
    'DENSITY':    'FINAL DENSITY',
    'MONTH_DATE': 'MONTH_STRT',
  },
  // Month REV roll-ups. REV-DIV needs only the date column re-pointed — every other row-4 name it
  // carries matches its report label verbatim.
  mth_rev_div: { 'MONTH_DATE': 'MONTH_STRT' },
  // REV-SUBDIV needs one more. Its grain column is spelled SUB_DIV on row 4 (and "SUB DIV" in the
  // visible header band), but the roll-up emits the GM-transformed grain under the label
  // REV SUB-DIV and has no plain SUB_DIV column at all — so without this the sheet's one
  // subdivision column would come out empty. Scoped to this variant, so the maj-cat month sheet
  // (whose SUB_DIV really is the raw sub-division) is unaffected.
  mth_rev_subdiv: { 'MONTH_DATE': 'MONTH_STRT', 'SUB_DIV': 'REV SUB-DIV' },
  // Sub-Level sheet: same two as the maj-cat month sheet it was cut from. Its column I is named at
  // build time (DYNAMIC_COL) and needs no alias — the label written there IS the CSV header.
  mth_sublevel: { 'MONTH_DATE': 'MONTH_STRT', 'DENSITY': 'FINAL DENSITY' },
};
// Resolve which CSV column feeds a template column: exact row-4 name first, then the variant alias.
// Returns null when neither exists (→ the cell is left blank, as before).
function _srcLabel(which, name, labelIdx) {
  if (name && labelIdx.has(name)) return name;
  const a = ALIASES[which] && ALIASES[which][name];
  return a && labelIdx.has(a) ? a : null;
}
const PATTERN_ROW = 14;    // template's first sample data row — value/formula pattern source
// Per-template pattern-row override (default PATTERN_ROW=14). Every template in this registry but
// one puts its sample/formula row at 14; the weekly Purchase Plan sheet puts it at 11, above a
// second sample row of literals at 12 that the tail splice discards along with everything else
// below the pattern. Defaulting to 14 keeps every existing export byte-identical.
const PATTERN_ROWS = { wk_purchase: 11 };
const _patternRow = (which) => PATTERN_ROWS[which] || PATTERN_ROW;
const FILTER_ROW = 13;     // AutoFilter header row (the peach seed/filter band) — LAST-RESORT default

/* Where the filter band belongs, read from the TEMPLATE rather than assumed.
   13 was right only because every original sheet binds data at row 14 and puts its
   filter directly above it. The weekly Purchase Plan sheet binds at 12 and filters at
   11, so a hardcoded 13 moved its filter two rows DOWN, onto data.

   Measured on the three sheets that carry one: wk_purchase declares A11:AO12 (row 11),
   mth_stock declares A13:CD14 (row 13), and stock declares none. Preferring the
   template's own declaration therefore reproduces the old behaviour exactly where it
   was right and follows the sheet where it was not — and if someone moves the band in
   Excel, the export follows without a code change.

   ExcelJS hands back a STRING ref ("A11:AO12") when it reads one from a file and an
   object when code assigns it, so both shapes are handled. */
function _filterRowOf(ws, patternRow) {
  const af = ws && ws.autoFilter;
  if (typeof af === 'string') {
    const m = /^[A-Za-z$]+\$?(\d+)/.exec(af);
    if (m) return Number(m[1]);
  } else if (af && af.from && Number.isInteger(af.from.row)) {
    return af.from.row;
  }
  return Math.max(1, patternRow - 1);
}

// Columns whose values stay text (everything else is coerced to Number when possible).
const TEXT_LABELS = new Set([
  'ST_CD', 'ST_NM', 'CLUSTER', 'RDC_CD', 'RDC_NM', 'REF_ST_CD', 'STATUS', 'FLR',
  'SEG', 'DIV', 'REV-DIV', 'REV SUB-DIV', 'SUB_DIV', 'MAJ_CAT', 'SSN', 'FY_YEAR', 'REF_REMARKS',
  'REF_REMARKS W/O CAP',
]);
// Coerced to real Excel dates rather than left as text. Keyed on the TEMPLATE's row-4 name, so the
// month variants need their own entries: the mth_stock sheet's date column is `MONTH_DATE` (aliased
// to MONTH_STRT), and MONTH_STRT/MONTH_END appear raw in the month roll-up templates. Missing them
// wrote the ISO string "2026-06-28" under a d-mmm-yy numFmt, which also made the neighbouring
// =TEXT(L14,"MMM-YY") drag column echo the text instead of rendering JUN-26.
const DATE_LABELS = new Set(['WK_STRT', 'WK_END', 'MONTH_DATE', 'MONTH_STRT', 'MONTH_END']);

// Minimal RFC-4180 CSV parser (handles BOM, quoted fields, embedded commas/quotes, CRLF).
function parseCsv(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);   // strip UTF-8 BOM
  const rows = [];
  let field = '', row = [], inQ = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQ) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQ = false;
      } else field += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\r') { /* ignore, handle on \n */ }
    else if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else field += ch;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows;
}

// The Sub-Level report names its dimension column with the level's own label ('FIT', or
// 'SEG (SUB-LEVEL)' where a plain 'SEG' would collide with the SEG dimension column), and that
// column always sits immediately after SUB_LEVEL (sf_sublevel_month._COLS). Deriving the label from
// the CSV keeps that naming rule in ONE place — ml-engine — instead of restating it in every caller.
// Only the header line is parsed, so this is cheap on a multi-hundred-MB CSV.
function subLevelFromCsvHeader(csvText) {
  const nl = String(csvText || '').indexOf('\n');
  const header = parseCsv(nl < 0 ? String(csvText || '') : csvText.slice(0, nl + 1))[0] || [];
  const i = header.indexOf('SUB_LEVEL');
  return i >= 0 ? String(header[i + 1] || '').trim() : '';
}

// Generator twin of parseCsv — yields one row array at a time instead of building the whole table.
// Used by the streaming builder so a huge multi-week CSV never materialises as a giant row array.
function* iterCsvRows(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);   // strip UTF-8 BOM
  let field = '', row = [], inQ = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQ) {
      if (ch === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else inQ = false; }
      else field += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\r') { /* ignore, handle on \n */ }
    else if (ch === '\n') { row.push(field); yield row; row = []; field = ''; }
    else field += ch;
  }
  if (field.length || row.length) { row.push(field); yield row; }
}

/* Translate a formula captured from the pattern row so its cell references point at row `r`
   instead. Column-only ranges (DATA!$M:$N) and literals ("MMM", ,2,0) are untouched.

   TWO rows are shifted, not one: references to the PATTERN row become `r`, and references to the
   row ABOVE it become `r - 1`. The second case is what Excel's own fill-down does, and without it a
   running-balance formula silently stops running: the weekly Purchase Plan sheet's OTB column is
   =IF(AND($A11&$F11=$A10&$F10), MIN(AB10,0)+V11-Z11-AA11, ...), so every generated row would have
   compared its key against the blank row 10 and taken the ELSE branch for the whole export.

   Verified before changing this: of the 13 templates in TEMPLATES, ONLY wk_purchase has a formula
   referencing the row above its pattern row (AB11). So no existing export's output can move.

   One pass with an alternation rather than two sequential replaces — doing pat-1 and then pat
   separately can rewrite a cell twice when r - 1 happens to equal pat. */
function retargetFormula(formula, r, pat = PATTERN_ROW) {
  const re = new RegExp('([$]?[A-Z]{1,3}[$]?)(' + pat + '|' + (pat - 1) + ')(?![0-9])', 'g');
  return formula.replace(re, (_m, col, row) => col + (Number(row) === pat ? r : r - 1));
}

// `extraText` adds run-specific text columns — the Sub-Level sheet's runtime-named column I, whose
// values are dimension codes. Without it an SZ export would turn '32'/'34' into numbers while '2XL'
// stayed text, giving one column two types.
function coerce(label, raw, extraText) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (DATE_LABELS.has(label)) {
    const d = new Date(raw);
    return isNaN(d.getTime()) ? raw : d;
  }
  if (TEXT_LABELS.has(label) || (extraText && extraText.has(label))) return raw;
  const n = Number(raw);
  return Number.isNaN(n) ? raw : n;
}

/**
 * Build the formatted template workbook (MR-ST-…-GND-PLAN).
 * @param {string} csvText  CSV from ml-engine /df-gandola/report-export-part (header = _report_spec labels)
 * @param {string} fy       e.g. '2026-2027' (used to refresh the title year)
 * @param {string} which    'stock' (default) | 'sale' — which template to fill
 * @param {object} opts     { subLevel } — heading for the runtime-named column (mth_sublevel only)
 * @returns {Promise<Buffer>} .xlsx bytes
 */
async function buildTemplateWorkbook(csvText, fy, which = 'stock', opts = {}) {
/* Per-CALL row overrides. The weekly Purchase Plan sheet is business-owned and replaceable
   through the app, so which row carries the raw column names and which row the data binds
   from are UPLOAD-TIME facts, not source constants — a revision that moves its header down
   two rows must not need a deploy. opts.nameRow / opts.patternRow carry them; every existing
   caller passes neither and falls through to the static per-template maps unchanged. */
  const NAME_ROW_ = opts.nameRow    || _headerRow(which);
  const PAT_ROW_  = opts.patternRow || _patternRow(which);
  const templatePath = TEMPLATES[which] || TEMPLATES.stock;
  const table = parseCsv(csvText);
  if (!table.length) throw new Error('empty report CSV');
  const header = table[0].map(h => h.trim());
  const labelIdx = new Map(header.map((h, i) => [h, i]));
  const dataRows = table.slice(1).filter(r => r.length > 1 && r.some(v => v !== ''));

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(templatePath);
  const ws = wb.getWorksheet(SHEET) || wb.worksheets[0];   // fall back to first sheet if '02-ST-MJ' absent
  const FILTER_ROW_ = _filterRowOf(ws, PAT_ROW_);   // captured before any row splice

  // Name the runtime column BEFORE the header row is read, so it takes part in column matching.
  const dynName = _applyDynamicName(ws, which, opts.subLevel);
  const extraText = dynName ? new Set([dynName]) : null;

  // Column span differs per template (stock=77, sale=70) — auto-detect from the header + pattern rows.
  const nameRow = ws.getRow(NAME_ROW_);
  const patRow = ws.getRow(PAT_ROW_);
  const maxCol = Math.max(nameRow.cellCount, patRow.cellCount, 1);

  // ── Capture per-column pattern (name → formula | value, plus style/numFmt) ──
  const patHeight = patRow.height;
  let needsMN = false;   // does any drag formula read DATA!$M:$N (the ST-FIX lookup)? → refresh it
  const cols = [];       // index by 1..maxCol
  for (let c = 1; c <= maxCol; c++) {
    const nameCell = nameRow.getCell(c);
    const patCell = patRow.getCell(c);
    const name = nameCell.value == null ? '' : String(nameCell.value).trim();
    let formula = patCell && patCell.formula != null ? patCell.formula : null;
    // A pre-existing #REF! in the source .xlsb can never compute — drop it (leave the cell blank).
    if (formula && formula.includes('#REF!')) formula = null;
    // REV variants: some named cols ship a formula that can't resolve here — take report data instead.
    if (formula && FORCE_DATA[which] && FORCE_DATA[which].has(name)) formula = null;
    if (formula && /DATA!\$?M:\$?N/i.test(formula)) needsMN = true;
    cols[c] = {
      name,
      src: _srcLabel(which, name, labelIdx),   // CSV column feeding this template column (alias-aware)
      isFormula: formula != null,
      formula,
      // clone style so cells don't share a mutable reference
      style: JSON.parse(JSON.stringify(patCell.style || {})),
    };
  }

  // ── Drop the template's sample data rows (14…end); header rows 1–13 stay intact ──
  const toRemove = ws.rowCount - (PAT_ROW_ - 1);
  if (toRemove > 0) ws.spliceRows(PAT_ROW_, toRemove);

  // ── Write data rows ──
  const stFixByStore = new Map();   // ST_CD → ST_FIX (to refresh DATA!M:N when the template uses it)
  dataRows.forEach((rec, i) => {
    const r = PAT_ROW_ + i;
    const row = ws.getRow(r);
    if (patHeight) row.height = patHeight;
    for (let c = 1; c <= maxCol; c++) {
      const spec = cols[c];
      const cell = row.getCell(c);
      cell.style = spec.style;                       // borders / fill / numFmt / align
      if (spec.isFormula) {
        cell.value = { formula: retargetFormula(spec.formula, r, PAT_ROW_) };
      } else if (spec.src && spec.name !== 'DRAG') {
        // coerce keyed on the TEMPLATE name (not the source) so an aliased column keeps the
        // template's type rules — e.g. WK_STRT←MONTH_STRT is still parsed as a Date.
        cell.value = coerce(spec.name, rec[labelIdx.get(spec.src)], extraText);
      } else {
        cell.value = null;   // DRAG/unnamed (or dropped #REF!) slot — clear any residual template content
      }
    }
    // collect ST_CD → ST_FIX for the DATA lookup refresh
    if (labelIdx.has('ST_CD') && labelIdx.has('ST_FIX')) {
      const st = rec[labelIdx.get('ST_CD')];
      if (st && !stFixByStore.has(st)) stFixByStore.set(st, Number(rec[labelIdx.get('ST_FIX')]) || 0);
    }
    row.commit && row.commit();
  });

  const lastRow = PAT_ROW_ + dataRows.length - 1;

  // ── Robustly drop any residual template SAMPLE rows below the real data ──
  // The template ships with sample rows (14–15). ExcelJS `ws.rowCount` after readFile is
  // unreliable (reports 15 while actualRowCount is 9), so the initial spliceRows can leave a
  // sample row behind when the report has fewer rows than the samples (e.g. a single-store
  // filtered export showed a stray HC02/FW_K_SLIPPER). Remove bottom-up, which is reliable.
  for (let r = ws.rowCount; r > lastRow; r--) ws.spliceRows(r, 1);

  // ── AutoFilter: header on the filter band (row 13) down to the last data row ──
  ws.autoFilter = {
    from: { row: FILTER_ROW_, column: 1 },
    to: { row: Math.max(lastRow, FILTER_ROW_), column: maxCol },
  };

  // ── Refresh DATA!M:N (ST-CD → ST-FIX) ONLY when the template's R=VLOOKUP($A,DATA!$M:$N,…) uses it.
  //    The SALE template's VLOOKUPs hit the calendar / ASP-ACP ranges instead — leave its DATA intact.
  if (needsMN) {
    const dataWs = wb.getWorksheet('DATA');
    if (dataWs) {
      const dRows = dataWs.rowCount;
      for (let r = 2; r <= dRows; r++) {
        dataWs.getRow(r).getCell(13).value = null;   // M
        dataWs.getRow(r).getCell(14).value = null;   // N
      }
      let dr = 2;
      for (const [st, fix] of stFixByStore) {
        dataWs.getRow(dr).getCell(13).value = st;
        dataWs.getRow(dr).getCell(14).value = fix;
        dr++;
      }
    }
  }

  // ── Refresh the title year (B1) to the selected FY ──
  try {
    const titleCell = ws.getCell('B1');
    if (titleCell && typeof titleCell.value === 'string' && fy) {
      titleCell.value = titleCell.value.replace(/20\d\d-20\d\d/, fy);
    }
  } catch (_) { /* non-fatal */ }


  /* opts.dateCell — stamp the RUN date into a title cell.

     The weekly Purchase Plan sheet titles itself from a static date in A1: the cell holds
     a Date and its number format is "PRPO-RDC-MJ-WK-REPORT"-yyyy/mm/dd, so the heading a
     reader sees IS that value. Copied verbatim like the rest of the header band, it froze
     at the day the template was authored (2026-08-24) and every export claimed to be that
     report however long after it ran.

     Opt-in, because only the caller knows whether its template titles itself this way, and
     for every other sheet a date in row 1 may well be deliberate.

     Written as MIDNIGHT UTC of the IST calendar day, which is exactly how the template
     stores its own value. Excel keeps the date part, so a UTC-midnight value cannot drift
     across a day boundary the way a local-time timestamp would for a run just after
     midnight IST. The IST parts are read explicitly rather than through local getters so
     this holds in a worker thread whose TZ may not be set. */
  if (opts.dateCell) {
    const cell = ws.getCell(opts.dateCell);
    const src  = opts.reportDate instanceof Date ? opts.reportDate : new Date();
    const [Y, M, D] = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(src).split('-').map(Number);
    cell.value = new Date(Date.UTC(Y, M - 1, D));   // style, and so numFmt, is untouched
  }

  return wb.xlsx.writeBuffer();
}

// ── Theme-colour resolution (streaming writer only) ──────────────────────────
// The streaming WorkbookWriter emits ExcelJS's DEFAULT theme AND drops theme-indexed fills on
// value-less cells (the peach band). Both wreck the template's colours. So we resolve every
// {theme,tint} colour to an explicit {argb} using the TEMPLATE's own palette before applying it —
// explicit ARGB fills survive on empty cells and don't depend on the emitted theme.
function _parseThemePalette(twb) {
  try {
    const xml = twb.model && twb.model.themes && twb.model.themes.theme1;
    if (!xml || typeof xml !== 'string') return null;
    const scheme = xml.match(/<a:clrScheme[\s\S]*?<\/a:clrScheme>/);
    if (!scheme) return null;
    const names = ['dk1', 'lt1', 'dk2', 'lt2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink'];
    const byName = {};
    for (const n of names) {
      const el = scheme[0].match(new RegExp(`<a:${n}>([\\s\\S]*?)</a:${n}>`));
      if (!el) continue;
      const srgb = el[1].match(/<a:srgbClr val="([0-9A-Fa-f]{6})"/);
      const sys = el[1].match(/<a:sysClr[^>]*lastClr="([0-9A-Fa-f]{6})"/);
      byName[n] = (srgb && srgb[1]) || (sys && sys[1]) || null;
    }
    // theme-index → scheme element (Excel swaps dk/lt for indices 0..3)
    return ['lt1', 'dk1', 'lt2', 'dk2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink']
      .map(n => byName[n] || null);
  } catch (_) { return null; }
}
// OOXML tint on an RGB hex (via HSL luminance): tint>0 lightens toward white, tint<0 darkens.
function _applyTint(hex, tint) {
  if (!tint) return hex.toUpperCase();
  let r = parseInt(hex.substr(0, 2), 16) / 255, g = parseInt(hex.substr(2, 2), 16) / 255, b = parseInt(hex.substr(4, 2), 16) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  let h = 0, s = 0, l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = (g - b) / d + (g < b ? 6 : 0); else if (max === g) h = (b - r) / d + 2; else h = (r - g) / d + 4;
    h /= 6;
  }
  l = tint < 0 ? l * (1 + tint) : l * (1 - tint) + tint;
  let R, G, B;
  if (s === 0) { R = G = B = l; }
  else {
    const hue = (p, q, t) => { if (t < 0) t += 1; if (t > 1) t -= 1; if (t < 1 / 6) return p + (q - p) * 6 * t; if (t < 1 / 2) return q; if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6; return p; };
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q;
    R = hue(p, q, h + 1 / 3); G = hue(p, q, h); B = hue(p, q, h - 1 / 3);
  }
  const hx = x => Math.round(Math.min(1, Math.max(0, x)) * 255).toString(16).padStart(2, '0');
  return (hx(R) + hx(G) + hx(B)).toUpperCase();
}
function _resolveColor(col, palette) {
  if (!col || typeof col !== 'object' || col.argb || !('theme' in col) || !palette) return col;
  const base = palette[col.theme];
  return base ? { argb: 'FF' + _applyTint(base, col.tint || 0) } : col;
}
// Mutate a (cloned) style so theme-indexed colours become explicit ARGB.
function _resolveStyleColors(style, palette) {
  if (!style || !palette) return style;
  if (style.fill) {
    if (style.fill.fgColor) style.fill.fgColor = _resolveColor(style.fill.fgColor, palette);
    // For a SOLID fill only fgColor is visible; the automatic bgColor ({indexed:64}) is redundant AND
    // makes the streaming writer drop the fill on value-less cells (the peach band) — so strip it.
    if (style.fill.pattern === 'solid') delete style.fill.bgColor;
    else if (style.fill.bgColor) style.fill.bgColor = _resolveColor(style.fill.bgColor, palette);
    if (Array.isArray(style.fill.stops)) style.fill.stops.forEach(s => { if (s.color) s.color = _resolveColor(s.color, palette); });
  }
  if (style.font && style.font.color) style.font.color = _resolveColor(style.font.color, palette);
  if (style.border) for (const side of ['top', 'bottom', 'left', 'right', 'diagonal']) {
    if (style.border[side] && style.border[side].color) style.border[side].color = _resolveColor(style.border[side].color, palette);
  }
  return style;
}
// ─────────────────────────────────────────────────────────────────────────────
// STREAMING variant of buildTemplateWorkbook — for LARGE combined exports (e.g. a full WK14–52
// dump, hundreds of k rows). The in-memory builder above holds the whole workbook then serialises
// it via writeBuffer(), which blows V8's max-string-length (`Cannot create a string longer than
// 0x1fffffe8`) / OOMs past ~100–200k rows (that's why a multi-week template dump silently wrote 0
// files or crashed the service). This replays the template's structure (header rows 1–13 with
// values/styles/merges, frozen panes, column widths + outline groups, autofilter) into an ExcelJS
// stream.xlsx.WorkbookWriter, then STREAMS data rows and commits each so memory stays flat.
//
// INPUT — `csvInput` is either one CSV string, or an ARRAY / (async) ITERABLE of CSV strings that are
// concatenated in order (each carries its own header row; only the first one's header is read). An
// async iterable is how a caller feeds month-by-month without ever holding the whole selection: it
// fetches month N only when the builder asks for it, so peak memory is ONE month even for a whole FY.
//
// OUTPUT — one of:
//   opts.filename / opts.stream            a single workbook; rows past a sheet's limit spill onto
//                                          '02-ST-MJ (2)', '(3)', … in that same workbook.
//   opts.files(n) → path                   MULTIPLE workbooks: a new file is started every
//     (+ opts.maxRowsPerFile)               maxRowsPerFile rows (default = one full sheet per file).
// Returns { rows, sheets, files }.
//
// REV variants only: the writer can't clone the template's DATA sheet, so any column whose pattern
// formula references DATA! throws (rev_div/rev_subdiv have none — their two formula cols are forced
// to data via FORCE_DATA).
// ─────────────────────────────────────────────────────────────────────────────
async function buildTemplateWorkbookStreaming(csvInput, fy, which, opts = {}) {
  const NAME_ROW_ = opts.nameRow    || _headerRow(which);
  const PAT_ROW_  = opts.patternRow || _patternRow(which);
  const multiFile = typeof opts.files === 'function';
  if (!opts.filename && !opts.stream && !multiFile)
    throw new Error('buildTemplateWorkbookStreaming needs opts.filename, opts.stream or opts.files');
  // Normalise the input to an iterator of CSV strings and pull the first one — its header defines the
  // column mapping for every source that follows.
  const srcList = typeof csvInput === 'string' ? [csvInput] : csvInput;
  const srcIt = srcList[Symbol.asyncIterator] ? srcList[Symbol.asyncIterator]() : srcList[Symbol.iterator]();
  const firstSrc = await srcIt.next();
  if (firstSrc.done || !firstSrc.value) throw new Error('empty report CSV');
  const headIter = iterCsvRows(firstSrc.value);
  const firstRow = headIter.next();
  if (firstRow.done) throw new Error('empty report CSV');
  const header = firstRow.value.map(h => h.trim());
  const labelIdx = new Map(header.map((h, i) => [h, i]));

  // ── read the template once (small) to capture structure + row-14 pattern ──
  const twb = new ExcelJS.Workbook();
  await twb.xlsx.readFile(TEMPLATES[which] || TEMPLATES.stock);
  const tws = twb.getWorksheet(SHEET) || twb.worksheets[0];
  const FILTER_ROW_ = _filterRowOf(tws, PAT_ROW_);  // captured before any row splice
  // Runtime-named column — applied to the template sheet before the name row and the header band
  // are captured, so both the matcher and the replayed header carry the sub-level's own label.
  const dynName = _applyDynamicName(tws, which, opts.subLevel);
  const extraText = dynName ? new Set([dynName]) : null;
  const nameRow = tws.getRow(NAME_ROW_);
  const patRow = tws.getRow(PAT_ROW_);
  const maxCol = Math.max(nameRow.cellCount, patRow.cellCount, 1);
  const patHeight = patRow.height;
  const HEADER_LAST = PAT_ROW_ - 1;                     // header rows kept verbatim (1..13)
  const palette = _parseThemePalette(twb);                 // resolve theme colours → argb (see above)
  // Read a cell's EFFECTIVE style via individual getters (the composite `.style` misses row/column
  // -level fills like the peach band), then clone + resolve theme colours to argb.
  const readStyle = (tc) => {
    const st = {};
    if (tc.numFmt) st.numFmt = tc.numFmt;
    if (tc.font) st.font = tc.font;
    if (tc.alignment) st.alignment = tc.alignment;
    if (tc.border) st.border = tc.border;
    if (tc.fill && tc.fill.type) st.fill = tc.fill;
    return _resolveStyleColors(JSON.parse(JSON.stringify(st)), palette);
  };
  const hasAnyStyle = (tc) => !!(tc.numFmt || tc.font || tc.alignment || tc.border || (tc.fill && tc.fill.type));

  // per-column pattern — identical rules to buildTemplateWorkbook (incl. #REF! drop + FORCE_DATA)
  const cols = [];
  for (let c = 1; c <= maxCol; c++) {
    const nameCell = nameRow.getCell(c), patCell = patRow.getCell(c);
    const name = nameCell.value == null ? '' : String(nameCell.value).trim();
    let formula = patCell && patCell.formula != null ? patCell.formula : null;
    if (formula && formula.includes('#REF!')) formula = null;
    if (formula && FORCE_DATA[which] && FORCE_DATA[which].has(name)) formula = null;
    if (formula && /DATA!/i.test(formula))
      throw new Error(`streaming template unsupported for '${which}': column '${name}' references the DATA sheet`);
    cols[c] = { name, src: _srcLabel(which, name, labelIdx), isFormula: formula != null, formula, style: readStyle(patCell) };
  }

  // header rows 1..HEADER_LAST — capture values/styles/height/outline (title year refreshed on B1)
  const headerRows = [];
  for (let r = 1; r <= HEADER_LAST; r++) {
    const tr = tws.getRow(r);
    const cells = [];
    for (let c = 1; c <= maxCol; c++) {
      const tc = tr.getCell(c);
      if (tc.value == null && !hasAnyStyle(tc)) continue;
      let val = tc.value;
      if (r === 1 && c === 2 && typeof val === 'string' && fy) val = val.replace(/20\d\d-20\d\d/, fy);
      // Only '02-ST-MJ' is written to the streamed workbook — the template's DATA sheet is not
      // cloned. A header-band formula that VLOOKUPs into DATA! would therefore open as #REF!, so
      // freeze it to its cached result (the same "NA"/0 the template already displays).
      if (val && typeof val === 'object' && typeof val.formula === 'string' && /DATA!/i.test(val.formula))
        val = (val.result != null && typeof val.result !== 'object') ? val.result : '';
      cells.push({ c, value: val, style: readStyle(tc) });
    }
    headerRows.push({ height: tr.height, outlineLevel: tr.outlineLevel || 0, cells });
  }
  // header merges only (all rows ≤ HEADER_LAST); data region has none
  const merges = ((tws.model && tws.model.merges) || []).filter(rng => {
    const nums = (rng.match(/\d+/g) || []).map(Number);
    return nums.length > 0 && Math.max(...nums) <= HEADER_LAST;
  });
  // column widths + outline levels
  const colProps = [];
  for (let c = 1; c <= maxCol; c++) {
    const tc = tws.getColumn(c);
    colProps[c] = { width: tc.width, outlineLevel: tc.outlineLevel || 0, hidden: !!tc.hidden };
  }

  // ── stream out ──
  const p = tws.properties || {};
  // ── Sheet / workbook OVERFLOW ───────────────────────────────────────────────
  // Excel's 1,048,576-row ceiling is PER SHEET. Past it the builder either continues onto
  // '02-ST-MJ (2)', '(3)', … in the same workbook (single-output mode) or starts a NEW WORKBOOK
  // (opts.files mode) — each new sheet is a full clone of the 13-row header band, merges, widths,
  // outline groups and frozen panes, so every sheet reads exactly like the single-sheet case. Without
  // one of these the big D-Monthly sub-levels couldn't be exported at all (CLR 3.4M, M_VND_CD 1.9M,
  // SZ 1.4M, FABRIC_2 1.2M rows for a SINGLE month).
  const MAX_SHEET_DATA_ROWS = 1048576 - (PAT_ROW_ - 1);
  const maxRowsPerFile = multiFile
    ? Math.max(1, Math.min(Number(opts.maxRowsPerFile) || MAX_SHEET_DATA_ROWS, MAX_SHEET_DATA_ROWS * 1000))
    : Infinity;
  const outFiles = [];
  let ww = null, ws = null, sheetNo = 0, rowsInSheet = 0, rowsInFile = 0, totalSheets = 0;
  const openWriter = () => {
    const wopts = { useStyles: true, useSharedStrings: false };   // inline strings → flat memory
    if (multiFile) { const f = opts.files(outFiles.length + 1); outFiles.push(f); wopts.filename = f; }
    else if (opts.filename) wopts.filename = opts.filename;
    else wopts.stream = opts.stream;
    ww = new ExcelJS.stream.xlsx.WorkbookWriter(wopts);
    sheetNo = 0; rowsInFile = 0; ws = null;
  };
  const startSheet = () => {
    sheetNo += 1;
    const s = ww.addWorksheet(sheetNo === 1 ? SHEET : `${SHEET} (${sheetNo})`, {
      properties: { outlineLevelCol: p.outlineLevelCol, outlineLevelRow: p.outlineLevelRow,
                    defaultRowHeight: p.defaultRowHeight, defaultColWidth: p.defaultColWidth },
      views: tws.views,
    });
    for (let c = 1; c <= maxCol; c++) {
      const cp = colProps[c]; if (!cp) continue;
      const col = s.getColumn(c);
      if (cp.width != null) col.width = cp.width;
      if (cp.outlineLevel) col.outlineLevel = cp.outlineLevel;
      if (cp.hidden) col.hidden = true;
    }
    // header rows: set values/styles, add merges, then commit 1..HEADER_LAST in order
    for (let i = 0; i < headerRows.length; i++) {
      const hr = headerRows[i], row = s.getRow(i + 1);
      if (hr.height != null) row.height = hr.height;
      if (hr.outlineLevel) row.outlineLevel = hr.outlineLevel;
      // '' (not null) on styled-but-empty cells: the streaming writer skips a cell/row with no value,
      // dropping the peach band's fill — an empty string forces emission and still renders blank.
      for (const cell of hr.cells) { const cc = row.getCell(cell.c); cc.value = cell.value != null ? cell.value : ''; cc.style = cell.style; }
    }
    for (const rng of merges) { try { s.mergeCells(rng); } catch (_) { /* keep going */ } }
    for (let i = 0; i < headerRows.length; i++) s.getRow(i + 1).commit();
    rowsInSheet = 0; totalSheets += 1;
    return s;
  };
  // A sheet must be committed before the next one is added — the writer emits them in order.
  const finishSheet = (s, filled) => {
    const last = Math.max(PAT_ROW_ + filled - 1, FILTER_ROW_);
    s.autoFilter = { from: { row: FILTER_ROW_, column: 1 }, to: { row: last, column: maxCol } };
    s.commit();
  };
  const closeWriter = async () => {
    if (ws) finishSheet(ws, rowsInSheet);
    ws = null;
    await ww.commit();
    ww = null;
  };

  // data rows: stream from the CSV iterator(s) + commit each (memory stays flat — one source at a
  // time, and the writer never holds the finished rows).
  let dataCount = 0;
  let src = firstSrc.value;
  while (src != null) {
    const rowIter = iterCsvRows(src);
    rowIter.next();                       // this source's own header row — mapped once, above
    for (const rec of rowIter) {
      if (!(rec.length > 1 && rec.some(v => v !== ''))) continue;   // skip blank/trailing lines
      if (ww === null) openWriter();
      if (rowsInFile >= maxRowsPerFile) { await closeWriter(); openWriter(); }
      if (ws === null || rowsInSheet >= MAX_SHEET_DATA_ROWS) {
        if (ws) finishSheet(ws, rowsInSheet);
        ws = startSheet();
      }
      const r = PAT_ROW_ + rowsInSheet, row = ws.getRow(r);
      rowsInSheet++; rowsInFile++; dataCount++;
      if (patHeight) row.height = patHeight;
      for (let c = 1; c <= maxCol; c++) {
        const spec = cols[c], cell = row.getCell(c);
        if (spec.isFormula) { cell.value = { formula: retargetFormula(spec.formula, r, PAT_ROW_) }; }
        else if (spec.src && spec.name !== 'DRAG') {
          const v = coerce(spec.name, rec[labelIdx.get(spec.src)], extraText);
          cell.value = v == null ? '' : v;                 // '' (not null) so a styled cell keeps its style
        } else { cell.value = ''; }
        cell.style = spec.style;   // composite assignment — ~7× faster than setting each prop; the ''
                                   // fallback above keeps fills/borders on otherwise-empty cells.
      }
      row.commit();
      // Yield a macrotask every ~500 rows so a large build doesn't monopolise the single Node thread
      // and freeze the rest of planning-service (other pages/requests stall while the event loop is
      // blocked). setImmediate (not a bare await) is what lets pending HTTP requests actually run.
      if (dataCount % 200 === 0) await new Promise(res => setImmediate(res));
    }
    src = null;                           // drop the string before pulling the next source
    const nxt = await srcIt.next();
    if (nxt.done) break;
    src = nxt.value;
  }

  // A zero-row selection still gets the template's header sheet (unchanged behaviour).
  if (ww === null) openWriter();
  if (ws === null) ws = startSheet();
  await closeWriter();
  return { rows: dataCount, sheets: totalSheets, files: outFiles.slice() };
}

// ─────────────────────────────────────────────────────────────────────────────
// CSV twin of buildTemplateWorkbook — same STOCK/SALE column LAYOUT & ORDER, but
// emitted as a flat CSV (no Excel grouping / live formulas). A CSV can't hold live
// formulas, so the template's drag formulas are RESOLVED to values in JS:
//   • TEXT(WK_STRT,"MMM")            → 3-letter month
//   • L&"-"&M etc.                    → string concat
//   • IFERROR(a/b,0) / IFERROR(a*b,0) → arithmetic (0 on divide-by-zero / non-numeric)
//   • VLOOKUP(ST_CD, DATA!M:N)        → the row's ST_FIX (the only DATA range we can resolve)
//   • other VLOOKUPs (calendar / ASP) → their IFERROR fallback ("NA"/0), no data source outside the .xlsx
// Header = the template's raw-name row (row 4); computed/blank columns get a friendly
// name (below) or COL_<letter> so each maps back to its template column position.
// ─────────────────────────────────────────────────────────────────────────────
const _MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// Friendly headers for computed/DRAG columns that have no meaningful raw name (row 4 says "DRAG").
const FRIENDLY_HDR = {
  stock:   { L: 'MONTH', N: 'MONTH_WK', R: 'ST_FIX' },
  sale:    { L: 'MONTH' },
  gap:     { L: 'MONTH', N: 'MONTH_WK', S: 'DIV_FIX' },
  flr_div: { L: 'MONTH', N: 'MONTH_WK', R: 'ST_FIX' },
};
const _specCache = {};   // which → resolved column spec (template read once)

function _colLetter(c) { let s = ''; while (c > 0) { const m = (c - 1) % 26; s = String.fromCharCode(65 + m) + s; c = (c - m - 1) / 26; } return s; }

// Read a template once and capture its ordered column spec (kind / raw-name / formula / header).
async function getTemplateSpec(which = 'stock') {
  const key = which === 'sale' ? 'sale' : which === 'gap' ? 'gap' : which === 'flr_div' ? 'flr_div' : 'stock';
  if (_specCache[key]) return _specCache[key];
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(TEMPLATES[key] || TEMPLATES.stock);
  const ws = wb.getWorksheet(SHEET);
  const nameRow = ws.getRow(HEADER_ROW), patRow = ws.getRow(PATTERN_ROW);
  const maxCol = Math.max(nameRow.cellCount, patRow.cellCount, 1);
  const cols = [];              // 1-based
  const byLetter = {};
  for (let c = 1; c <= maxCol; c++) {
    const letter = _colLetter(c);
    const nameCell = nameRow.getCell(c), patCell = patRow.getCell(c);
    const name = nameCell.value == null ? '' : String(nameCell.value).trim();
    let formula = patCell && patCell.formula != null ? patCell.formula : null;
    if (formula && formula.includes('#REF!')) formula = null;   // dead #REF! → blank column
    const kind = formula ? 'formula' : (name && name !== 'DRAG') ? 'data' : 'blank';
    const header = (name && name !== 'DRAG') ? name : (FRIENDLY_HDR[key][letter] || `COL_${letter}`);
    const spec = { letter, name, kind, formula, header };
    cols[c] = spec; byLetter[letter] = spec;
  }
  return (_specCache[key] = { maxCol, cols, byLetter });
}

function _monthAbbr(v) {
  if (v === undefined || v === null || v === '') return '';
  const s = String(v).trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);       // ISO date from the report (most common)
  if (m) return _MONTHS[Number(m[2]) - 1] || '';
  const d = new Date(s);
  return isNaN(d.getTime()) ? '' : (_MONTHS[d.getUTCMonth()] || '');
}
function _num(v) { if (v === '' || v === null || v === undefined) return NaN; const n = Number(v); return Number.isNaN(n) ? NaN : n; }
function _str(v) { return v === null || v === undefined ? '' : String(v); }

// Split `s` on any single-char separator in `seps` at paren-depth 0 (quotes respected).
function _splitTop(s, seps) {
  const parts = [], ops = []; let depth = 0, inq = false, cur = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inq) { cur += ch; if (ch === '"') inq = false; continue; }
    if (ch === '"') { inq = true; cur += ch; continue; }
    if (ch === '(') { depth++; cur += ch; continue; }
    if (ch === ')') { depth--; cur += ch; continue; }
    if (depth === 0 && seps.includes(ch)) { parts.push(cur); ops.push(ch); cur = ''; continue; }
    cur += ch;
  }
  parts.push(cur);
  return { parts, ops };
}

// Evaluate one of the template's (small, known) formula shapes. `get(letter)` resolves a cell
// value (data / nested formula, memoized); `ctx.stFix` is the row's ST_FIX (for the M:N VLOOKUP).
function _evalExpr(expr, get, ctx) {
  expr = expr.trim();
  const cc = _splitTop(expr, ['&']);                        // string concat
  if (cc.parts.length > 1) return cc.parts.map(p => _str(_evalExpr(p, get, ctx))).join('');
  const mm = _splitTop(expr, ['/', '*']);                   // * and /
  if (mm.parts.length > 1) {
    let acc = _num(_evalExpr(mm.parts[0], get, ctx));
    if (Number.isNaN(acc)) throw new Error('nan');
    for (let k = 0; k < mm.ops.length; k++) {
      const rhs = _num(_evalExpr(mm.parts[k + 1], get, ctx));
      if (Number.isNaN(rhs)) throw new Error('nan');
      if (mm.ops[k] === '/') { if (rhs === 0) throw new Error('div0'); acc /= rhs; }
      else acc *= rhs;
    }
    return acc;
  }
  if (/^TEXT\(/i.test(expr)) {
    const inner = expr.slice(expr.indexOf('(') + 1, expr.lastIndexOf(')'));
    const a = _splitTop(inner, [',']);
    return _monthAbbr(_evalExpr(a.parts[0], get, ctx));
  }
  if (/^VLOOKUP\(/i.test(expr)) {
    if (/DATA!\$?M:\$?N/i.test(expr)) return ctx.stFix;      // ST_CD → ST_FIX (only resolvable range)
    throw new Error('vlookup');                              // calendar/ASP ranges → IFERROR fallback
  }
  if (/#REF!/.test(expr)) throw new Error('ref');
  if (/^".*"$/s.test(expr)) return expr.slice(1, -1).replace(/""/g, '"');
  if (/^-?\d+(?:\.\d+)?$/.test(expr)) return Number(expr);
  const lm = expr.match(/^\$?([A-Z]{1,3})\$?\d+$/);          // cell ref like $A14 / O14 / AG14
  if (lm) return get(lm[1]);
  throw new Error('unhandled:' + expr);
}

function _evalFormula(formula, get, ctx) {
  const s = formula.trim();
  if (/^IFERROR\(/i.test(s)) {
    const inner = s.slice(s.indexOf('(') + 1, s.lastIndexOf(')'));
    const { parts } = _splitTop(inner, [',']);
    const fb = parts.pop();
    const exprStr = parts.join(',');
    try {
      const v = _evalExpr(exprStr, get, ctx);
      if (v === '' || v === null || v === undefined || (typeof v === 'number' && !isFinite(v))) throw new Error('empty');
      return v;
    } catch (_) {
      try { return _evalExpr(fb.trim(), get, ctx); } catch (__) { return ''; }
    }
  }
  try { return _evalExpr(s, get, ctx); } catch (_) { return ''; }
}

function _csvField(v) {
  let s;
  if (v === null || v === undefined) s = '';
  else if (typeof v === 'number') s = Number.isFinite(v) ? String(Math.round(v * 1e6) / 1e6) : '';
  else s = String(v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

/**
 * Build the STOCK/SALE template layout as a CSV string (template column order, formulas resolved).
 * @param {string} csvText  CSV from ml-engine /df-gandola/report-export-part (header = _report_spec labels)
 * @param {string} fy       e.g. '2026-2027' (unused in the flat CSV; kept for signature parity)
 * @param {string} which    'stock' (default) | 'sale'
 * @returns {Promise<string>} CSV text (UTF-8; caller adds a BOM if needed)
 */
async function buildTemplateCsv(csvText, fy, which = 'stock') {
  const spec = await getTemplateSpec(which);
  const table = parseCsv(csvText);
  if (!table.length) throw new Error('empty report CSV');
  const header = table[0].map(h => h.trim());
  const labelIdx = new Map(header.map((h, i) => [h, i]));
  const stFixIdx = labelIdx.has('ST_FIX') ? labelIdx.get('ST_FIX') : -1;
  const dataRows = table.slice(1).filter(r => r.length > 1 && r.some(v => v !== ''));

  const out = [];
  out.push(spec.cols.slice(1).map(c => _csvField(c.header)).join(','));
  for (const rec of dataRows) {
    const memo = {};
    const ctx = { stFix: stFixIdx >= 0 ? (_num(rec[stFixIdx]) || 0) : 0 };
    const get = (letter) => {
      if (letter in memo) return memo[letter];
      memo[letter] = '';                                    // cycle guard
      const col = spec.byLetter[letter];
      let v = '';
      if (col) {
        if (col.kind === 'data') { const i = labelIdx.has(col.name) ? labelIdx.get(col.name) : -1; v = i >= 0 ? rec[i] : ''; }
        else if (col.kind === 'formula') v = _evalFormula(col.formula, get, ctx);
      }
      return (memo[letter] = v);
    };
    out.push(spec.cols.slice(1).map(c => _csvField(get(c.letter))).join(','));
  }
  return out.join('\r\n') + '\r\n';
}

// Split a report CSV into per-value groups on `colName` (e.g. CLUSTER), each re-serialized as
// its own CSV (header + that group's rows). Used to build one formatted workbook per cluster.
function splitCsvByColumn(csvText, colName) {
  const table = parseCsv(csvText);
  if (!table.length) return [];
  const header = table[0].map(h => h.trim());
  const ci = header.indexOf(colName);
  const rows = table.slice(1).filter(r => r.length > 1 && r.some(v => v !== ''));
  const groups = new Map();
  for (const r of rows) {
    const k = (ci >= 0 && r[ci] !== undefined && r[ci] !== '') ? String(r[ci]) : 'UNMAPPED';
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  const hdrLine = header.map(_csvField).join(',');
  return [...groups.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([key, rs]) => ({
    key,
    csvText: hdrLine + '\r\n' + rs.map(r => r.map(_csvField).join(',')).join('\r\n') + '\r\n',
  }));
}

// Backward-compatible alias (STOCK template) + the generic builder.
const buildClusterTemplateWorkbook = (csvText, fy) => buildTemplateWorkbook(csvText, fy, 'stock');

/* ─────────────────────────────────────────────────────────────────────────────
   streamTabsIntoTemplate — ONE WORKBOOK, ONE TAB PER VALUE, from an UPLOADED template.

   The generic sibling of buildTemplateWorkbookStreaming above. That one is driven by a named
   TEMPLATES spec: fixed header band, fixed column list, fixed pattern row. This one takes ANY
   workbook somebody uploaded plus the row its raw column names sit on, and maps a result's columns
   onto it BY NAME - which is what the MIS template store holds.

   IT EXISTS BECAUSE THE IN-MEMORY VERSION COULD NOT DO THE JOB. Building the workbook in memory and
   cloning each finished sheet cost about 26KB of heap per 40-column row: 7.1GB for a 420,804-row
   snapshot against an 8.2GB limit, and cloning went through JSON.stringify, which throws
   "Invalid string length" past roughly 60,000 rows. Streaming holds ~28MB regardless of row count.

   Every hard-won detail below is the same one buildTemplateWorkbookStreaming learned:
     - '' rather than null on styled-but-empty cells, or the writer skips the cell and the row and
       the template's banding disappears (this is what dropped a hidden grouped row);
     - merges declared while the header rows are still UNCOMMITTED, or mergeCells has nothing to
       merge and every merged title silently vanishes;
     - useSharedStrings false, so memory does not grow with distinct text;
     - a setImmediate yield every 200 rows, or a big build blocks the single Node thread and every
       other page of planning-service stalls behind it;
     - rows past a sheet's ceiling continue on 'NAME (2)', '(3)', … each a full clone of the header
       band, so no row is ever dropped for being past Excel's limit.

   INPUT   tabs   (async) iterable of { name, columns, rows, tokens }
   OUTPUT  opts.filename — one workbook. Returns { tabs, sheets, rows }.
   ───────────────────────────────────────────────────────────────────────────── */
async function streamTabsIntoTemplate(tabs, opts = {}) {
  const { templatePath, nameRow: NAME_ROW, dataRow: DATA_ROW = 0, filename } = opts;
  if (!templatePath) throw new Error('streamTabsIntoTemplate needs opts.templatePath');
  if (!filename && !opts.writer) throw new Error('streamTabsIntoTemplate needs opts.filename');

  // The template is read ONCE for the whole workbook, however many tabs there are.
  const twb = new ExcelJS.Workbook();
  await twb.xlsx.readFile(templatePath);
  const tws = twb.worksheets[0];
  if (!tws) throw new Error('the template workbook has no sheets');
  const palette = _parseThemePalette(twb);

  const readStyle = (tc) => {
    const st = {};
    if (tc.numFmt) st.numFmt = tc.numFmt;
    if (tc.font) st.font = tc.font;
    if (tc.alignment) st.alignment = tc.alignment;
    if (tc.border) st.border = tc.border;
    if (tc.fill && tc.fill.type) st.fill = tc.fill;
    return _resolveStyleColors(JSON.parse(JSON.stringify(st)), palette);
  };
  const hasAnyStyle = (tc) => !!(tc.numFmt || tc.font || tc.alignment || tc.border
                                 || (tc.fill && tc.fill.type));

  let maxCol = 0;
  tws.eachRow({ includeEmpty: true }, (r) => { maxCol = Math.max(maxCol, r.cellCount || 0); });
  maxCol = Math.max(maxCol, (tws.columnCount || 0), 1);

  // The last row that actually holds a VALUE. Not rowCount, which counts rows carrying only
  // formatting - Excel users border hundreds of rows past the content, and anchoring on that would
  // start the data a thousand rows below the table with a hole above it.
  let lastValue = 0;
  tws.eachRow({ includeEmpty: false }, (row, n) => {
    let has = false;
    row.eachCell({ includeEmpty: false }, (cell) => {
      const v = cell.value;
      if (v === null || v === undefined) return;
      if (typeof v === 'string' && v.trim() === '') return;
      has = true;
    });
    if (has) lastValue = n;
  });

  /* Two layouts, the same two the MIS template store already supports:
       DATA_ROW 0  APPEND  - the template is furniture through to its last real row and data goes
                             after it. No pattern row exists, so data cells carry the COLUMN style.
       DATA_ROW n  OVERWRITE - row n is the pattern: its per-cell styles are what every data row
                             wears, and the header band is everything above it. */
  const append = !DATA_ROW;
  const headerLast = append ? lastValue : DATA_ROW - 1;
  const patRow = append ? null : tws.getRow(DATA_ROW);
  // Where the data will begin - needed by freeze() below to tell a live subtotal from a leftover.
  const firstDataRow = append ? Math.max(headerLast + 1, (NAME_ROW || 1) + 1) : DATA_ROW;

  // Column mapping comes from the template's own name row, by name. Anything the template names
  // that the result does not produce is left alone - its labels and formulas survive.
  const tplNames = [];
  const nr = tws.getRow(NAME_ROW || 1);
  for (let c = 1; c <= maxCol; c++) {
    const v = nr.getCell(c).value;
    const t = (v && typeof v === 'object' && Array.isArray(v.richText))
      ? v.richText.map(x => x.text).join('') : v;
    tplNames[c] = t == null ? '' : String(t).trim().toUpperCase();
  }

  /* Header band captured once: values, styles, heights, outline levels, hidden flags.

     A FORMULA POINTING AT ANOTHER WORKBOOK is frozen to its cached result. Real templates are cut
     from a live workbook and their title band is full of them - `'[1]FRK-(DH24)'!$B$1` and the like.
     Copied as formulas they arrive as external links: Excel prompts about updating a workbook the
     recipient does not have, and the cells read #REF! until they do. The cached result is the value
     the template was already DISPLAYING, so freezing it is what the sheet looked like anyway.
     (buildTemplateWorkbookStreaming does the same for its DATA! references.) */
  /* A header formula is rewritten as a PLAIN, self-contained formula, or frozen when it cannot
     possibly resolve in the output.

     SHARED FORMULAS ARE THE REASON THIS EXISTS. Excel stores a run of sibling formulas once - the
     master holds the text and the rest carry only { sharedFormula: 'AF8' }. Copying that reference
     into a new sheet writes a shared record whose group was never registered, and Excel drops the
     lot on open: "Removed Records: Formula from /xl/worksheets/sheet1.xml". This template's
     subtotal row had 14 of them. cell.formula hands back the TRANSLATED text for such a cell
     (AG8 -> SUM(AG11:AG1048576)/1000), so writing that as an ordinary formula is both valid and
     identical in meaning.

     What still has to be frozen is anything pointing OUTSIDE this sheet - another workbook
     ('[1]FRK-(DH24)'!$B$1) or another sheet name - because the output carries neither. Frozen to
     the cached result, which is the value the template was already displaying. */
  const freeze = (cell) => {
    const v = cell.value;
    if (!v || typeof v !== 'object') return v;
    const shared = typeof v.sharedFormula === 'string';
    const raw = v.formula || v.sharedFormula;
    if (typeof raw !== 'string' && !shared) return v;

    // The translated, self-contained text - correct for a shared cell as well as a master.
    let f = null;
    try { f = cell.formula; } catch (_) { f = null; }
    if (typeof f !== 'string' || f === '') f = shared ? null : raw;

    /* A formula that reaches into the DATA REGION stays live - SUM(U11:U1048576) is a subtotal and
       has to recompute against the rows we are about to write. A formula that only touches cells in
       the FURNITURE band is frozen, because those cells stay as blank as the template left them:
       the real bin template's filter row carries leftovers like AF10+AG10+AH10 and MID(J10,2,1),
       which arrive as #VALUE! if copied as formulas. Frozen to the cached value, they show exactly
       what the template itself shows. */
    let reachesData = false;
    for (const m of String(f || '').matchAll(/[$]?[A-Z]{1,3}[$]?(\d+)/g)) {
      if (Number(m[1]) >= firstDataRow) { reachesData = true; break; }
    }
    const unresolvable = f == null || /\[\d+\]/.test(f) || /(^|[^A-Za-z0-9_$])'?[^'!]*'?!/.test(f)
                         || !reachesData;
    if (unresolvable) {
      const r = v.result;
      // An error result ('#N/A', '#REF!') has no value worth preserving - a title band showing
      // #N/A is never what anyone wanted, and the formula behind it is already gone.
      if (r === undefined || (r !== null && typeof r === 'object' && !(r instanceof Date))) return '';
      return r;
    }
    return v.result !== undefined ? { formula: f, result: v.result } : { formula: f };
  };
  const headerRows = [];
  for (let r = 1; r <= headerLast; r++) {
    const tr = tws.getRow(r);
    const cells = [];
    for (let c = 1; c <= maxCol; c++) {
      const tc = tr.getCell(c);
      if (tc.value == null && !hasAnyStyle(tc)) continue;
      cells.push({ c, value: freeze(tc), style: readStyle(tc) });
    }
    headerRows.push({ n: r, height: tr.height, outlineLevel: tr.outlineLevel || 0,
                      hidden: !!tr.hidden, cells });
  }
  // Only merges inside the header band: the data region has none, and a merge reaching into it
  // could not be declared anyway once those rows are committed.
  const merges = ((tws.model && tws.model.merges) || []).filter((rng) => {
    const nums = (rng.match(/\d+/g) || []).map(Number);
    return nums.length > 0 && Math.max(...nums) <= headerLast;
  });

  const colProps = [];
  for (let c = 1; c <= maxCol; c++) {
    const tc = tws.getColumn(c);
    colProps[c] = { width: tc.width, style: tc.style,
                    outlineLevel: tc.outlineLevel || 0, hidden: !!tc.hidden };
  }
  // Per-cell styles of the pattern row, in overwrite mode.
  /* THE PATTERN ROW'S FORMULAS, not just its styles.

     A real template computes columns from the data it is given: this one derives SEC, FLR, ROW and
     GND out of the bin code with MID(J10,2,1), LEFT(J10,1) and friends, and classifies with an IF.
     Copying only the row's STYLES left all nine of those columns blank in every data row - the
     sheet looked right and four of its dimensions were empty.

     A formula column WINS over a name match. If the template author put a formula in a column, that
     is what they want there, even when the report also produces a column of that name - the same
     rule buildTemplateWorkbookStreaming follows for its own pattern row. */
  const patStyle = [];
  const patFormula = [];
  if (patRow) {
    for (let c = 1; c <= maxCol; c++) {
      const pc = patRow.getCell(c);
      patStyle[c] = readStyle(pc);
      const pv = pc.value;
      if (pv && typeof pv === 'object' && (pv.formula || pv.sharedFormula)) {
        let f = null;
        try { f = pc.formula; } catch (_) { f = null; }
        // Only formulas that stay inside this sheet can be replayed per row.
        if (typeof f === 'string' && f !== '' && !/\[\d+\]/.test(f)
            && !/(^|[^A-Za-z0-9_$])'?[^'!]*'?!/.test(f)) patFormula[c] = f;
      }
    }
  }
  const patHeight = patRow ? patRow.height : null;

  const p = tws.properties || {};
  const startRow = firstDataRow;
  /* Excel's ceiling is PER SHEET. Past it the rows continue on 'NAME (2)' rather than being lost.
     Overridable so the spill can be TESTED without writing a million rows - the same knob
     buildTemplateWorkbookStreaming exposes as maxRowsPerFile. */
  const MAX_SHEET_DATA_ROWS = Math.max(1, Math.min(
    Number(opts.maxRowsPerSheet) || Infinity, 1048576 - (startRow - 1)));

  /* opts.writer: an ALREADY-OPEN WorkbookWriter owned by the caller, which then commits it. This is
     how one workbook carries tabs poured from DIFFERENT templates - the MIS multi-report export
     calls this once per report, each with its own template, into the same writer. opts.usedNames
     is shared across those calls so two reports cannot claim the same tab name. */
  const ownWriter = !opts.writer;
  const ww = opts.writer || new ExcelJS.stream.xlsx.WorkbookWriter({
    filename, useStyles: true, useSharedStrings: false,   // inline strings -> flat memory
  });

  const used = opts.usedNames || new Set();
  const sheetName = (label) => {
    let n = String(label == null || label === '' ? 'BLANK' : label)
      .replace(/[:\\/?*[\]]+/g, '-').trim().slice(0, 31) || 'BLANK';
    if (used.has(n.toUpperCase())) {
      let i = 2;
      while (used.has(`${n.slice(0, 28)}_${i}`.toUpperCase())) i++;
      n = `${n.slice(0, 28)}_${i}`;
    }
    used.add(n.toUpperCase());
    return n;
  };

  const startSheet = (name, tokens) => {
    const s = ww.addWorksheet(name, {
      properties: { outlineLevelCol: p.outlineLevelCol, outlineLevelRow: p.outlineLevelRow,
                    defaultRowHeight: p.defaultRowHeight, defaultColWidth: p.defaultColWidth },
      views: tws.views,
    });
    for (let c = 1; c <= maxCol; c++) {
      const cp = colProps[c]; if (!cp) continue;
      const col = s.getColumn(c);
      if (cp.width != null) col.width = cp.width;
      if (cp.style) col.style = cp.style;
      if (cp.outlineLevel) col.outlineLevel = cp.outlineLevel;
      if (cp.hidden) col.hidden = true;                 // the collapsed group, as uploaded
    }
    for (const hr of headerRows) {
      const row = s.getRow(hr.n);
      if (hr.height != null) row.height = hr.height;
      if (hr.outlineLevel) row.outlineLevel = hr.outlineLevel;
      if (hr.hidden) row.hidden = true;
      for (const cell of hr.cells) {
        const cc = row.getCell(cell.c);
        // '' not null: the streaming writer skips a valueless cell, and a row with no cells loses
        // its own attributes with it - which is how a hidden grouped row came out ungrouped.
        let v = cell.value != null ? cell.value : '';
        let st = cell.style;
        if (tokens) {
          v = _tokenise(v, tokens);
          /* AND THE NUMBER FORMAT. A title is often not text at all: the real bin template holds a
             DATE in B1 with the custom format "FRK-RDC-BIN-MVT-REPORT-"yyyy-mm-dd, so the words are
             in the format string and nothing in the cell's value can change them. Substituting only
             values left every tab claiming to be the FRK report. */
          if (st && typeof st.numFmt === 'string' && st.numFmt.includes('{')) {
            st = { ...st, numFmt: _tokenise(st.numFmt, tokens) };
          }
        }
        cc.value = v;
        cc.style = st;
      }
    }
    // Declared while those rows are still UNCOMMITTED. After commit there is nothing to merge and
    // every merged title disappears without an error.
    for (const rng of merges) { try { s.mergeCells(rng); } catch (_) { /* keep going */ } }
    for (const hr of headerRows) s.getRow(hr.n).commit();
    return s;
  };

  /* THE AUTOFILTER, set when the sheet is finished rather than when it is started - it has to span
     the rows that were actually written, or the dropdowns filter nothing.

     This was simply missing: the template declares <autoFilter ref="A10:AN10"> and the export
     carried no filter at all, so the row that has a dropdown on every column in the template had
     none in the file. Its FIRST row comes from the template (the filter row is not always the
     header row - here it is row 10 while the names are on row 3); its LAST row is the last row of
     data, so filtering covers the data instead of just the header. */
  const tplFilter = (() => {
    const af = tws.autoFilter;
    if (!af) return null;
    const ref = typeof af === 'string' ? af
      : (af.from && af.to
          ? `${_colLetter(af.from.column)}${af.from.row}:${_colLetter(af.to.column)}${af.to.row}`
          : null);
    if (!ref) return null;
    const m = /^([A-Z]+)(\d+):([A-Z]+)(\d+)$/.exec(String(ref).replace(/\$/g, ''));
    if (!m) return null;
    return { c1: m[1], r1: Number(m[2]), c2: m[3] };
  })();
  const finishSheet = (s, filled) => {
    if (tplFilter) {
      const last = Math.max(tplFilter.r1, startRow + filled - 1);
      s.autoFilter = `${tplFilter.c1}${tplFilter.r1}:${tplFilter.c2}${last}`;
    }
    s.commit();
  };

  let totalRows = 0, totalSheets = 0, tabCount = 0;
  const it = tabs[Symbol.asyncIterator] ? tabs[Symbol.asyncIterator]() : tabs[Symbol.iterator]();
  for (let nx = await it.next(); !nx.done; nx = await it.next()) {
    const tab = nx.value;
    if (!tab) continue;
    const idx = new Map((tab.columns || []).map((c, i) => [String(c).toUpperCase(), i]));
    // Which template column takes which result column. Built once per tab.
    const wire = [];
    for (let c = 1; c <= maxCol; c++) {
      if (tplNames[c] && idx.has(tplNames[c])) wire.push({ c, src: idx.get(tplNames[c]) });
    }

    // A nameless tab keeps the template's OWN sheet name - which is what a single-sheet export
    // wants: the same workbook people already know, not one renamed by the exporter.
    const base = sheetName(tab.name != null && tab.name !== '' ? tab.name : tws.name);
    let part = 0, ws = null, inSheet = 0;
    const open = () => {
      part += 1;
      ws = startSheet(part === 1 ? base : sheetName(`${base} (${part})`), tab.tokens);
      inSheet = 0; totalSheets += 1;
    };
    // A sheet must be committed before the next is added - the writer emits them in order - and
    // the autofilter can only be sized once its last row is known.
    const close = () => { if (ws) finishSheet(ws, inSheet); };
    open();
    tabCount += 1;

    /* `for await`, so tab.rows may be a plain array OR an async iterable. The async form is what
       lets a caller PAGE its source: the engine caps a fetch at 100,000 rows, and holding a
       216,376-row response as one JSON array would put ~200MB back into the heap that streaming
       just took out of it. Pulling a page at a time keeps both ends flat. */
    for await (const rec of (tab.rows || [])) {
      if (inSheet >= MAX_SHEET_DATA_ROWS) { close(); open(); }
      const r = startRow + inSheet;
      const row = ws.getRow(r);
      if (patHeight != null) row.height = patHeight;
      for (const { c, src } of wire) {
        if (patFormula[c]) continue;               // a formula column is not overwritten by a value
        const raw = rec[src];
        const cell = row.getCell(c);
        // tab.textCols: result columns that are CODES, not quantities (a plant 0001, an article
        // number) - written as the text they are rather than coerced to a number.
        const num = raw === '' || raw === null || raw === undefined
                    || (tab.textCols && tab.textCols.has(src)) ? null : Number(raw);
        cell.value = (num !== null && Number.isFinite(num) && String(raw).trim() !== '')
          ? num : (raw == null ? '' : raw);
        if (patStyle[c]) cell.style = patStyle[c];
      }
      // Retargeted from the pattern row to THIS row, so MID(J10,2,1) on row 4,712 reads J4712.
      for (let c = 1; c <= maxCol; c++) {
        if (!patFormula[c]) continue;
        const cell = row.getCell(c);
        cell.value = { formula: retargetFormula(patFormula[c], r, DATA_ROW) };
        if (patStyle[c]) cell.style = patStyle[c];
      }
      row.commit();
      inSheet += 1; totalRows += 1;
      // Yield so a large build does not monopolise the single Node thread and stall every other
      // request. setImmediate, not a bare await - only a macrotask lets pending HTTP work run.
      if (totalRows % 200 === 0) await new Promise((res) => setImmediate(res));
    }
    close();
  }

  if (ownWriter) await ww.commit();
  return { tabs: tabCount, sheets: totalSheets, rows: totalRows };
}

/* {TOKEN} substitution for a header cell. Plain strings and rich text both - a part-bolded title
   arrives as a run list, and skipping those would leave tokens showing in the cells people style
   most. An UNKNOWN token is left exactly as typed: a blank hides the typo, the literal shows it. */
function _tokenise(v, tokens) {
  const sub = (str) => String(str).replace(/\{([A-Za-z0-9_]+)\}/g, (whole, name) => {
    const k = name.toUpperCase();
    return Object.prototype.hasOwnProperty.call(tokens, k) ? tokens[k] : whole;
  });
  if (typeof v === 'string') return v.includes('{') ? sub(v) : v;
  if (v && typeof v === 'object' && Array.isArray(v.richText)) {
    return { richText: v.richText.map((x) => ({ ...x, text: sub(x.text || '') })) };
  }
  return v;
}

module.exports = { buildTemplateWorkbook, buildTemplateWorkbookStreaming, streamTabsIntoTemplate, buildTemplateCsv, getTemplateSpec, buildClusterTemplateWorkbook, splitCsvByColumn, parseCsv, subLevelFromCsvHeader, TEMPLATES };
