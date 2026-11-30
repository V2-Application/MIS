'use strict';
/* ============================================================================
   spReportHeaders.js — the display header for a saved plan column
   ----------------------------------------------------------------------------
   A per-save table is written in Fixture Core display order, so for MOST of its ~165
   columns the physical name IS the header the workbook prints: "INITIAL DISP-Q",
   "FINAL FIX WITH INC (PUR)", "BGT FLR ACH%".

   About forty are the exception. The engine's CURATED_COLS are stored under short,
   code-ish names and printed under friendly ones — ST_NM is "Store Name",
   INSTALLED_FIX is "Installed Fix", NAT_MODEL_VAL is "INPUT NAT MODEL". Without this
   map a report that is meant to read like the spreadsheet prints ST_TTL_FIX and
   STORE_FLOOR_BALANCE where the sheet says "ST TTL Fix" and "ST FLR BLNC".

   MIRRORS CURATED_HEADERS in ml-engine/app/routes/space_plan_compute.py, which is the
   authority — that dictionary is what writes the workbook's header row. It is small and
   stable (it changes only when a curated column is added, which also changes the export
   everyone reads), so it is mirrored rather than persisted per save: the alternative was
   a new column on every save log that older saves would not carry.

   IT ALSO SETTLES HEADER COLLISIONS. The report's own nine measures used curated short
   names of their own — "FINAL FIX (PUR)" for FINAL FIX WITH INC (PUR), "FINAL ALGO FIX"
   for FINAL ALGO FIX (ROFF) — and once a planner could add arbitrary columns those
   collided with the real ones: two different columns, both headed "FINAL ALGO FIX".
   Resolving every header through this one function makes each column read as the column
   it actually is.
   ============================================================================ */

const RPT_HEADERS = {
  PLAN_DT: 'Plan Date',
  ST_CD: 'Store',
  ST_NM: 'Store Name',
  ST_OP_DATE: 'Opening Date',
  FL: 'Floor',
  STAT: 'Stat',
  STATE: 'State',
  SEG: 'SEG',
  MODEL_STATUS: 'Model Status',
  DIV: 'DIV',
  SUB_DIV: 'Sub Div',
  // 'Category' in the exported workbook (row 3, column N). The engine's own
  // CURATED_HEADERS says 'MAJ CAT' — the sheet is the authority here, because the
  // point of this map is that the report reads like the sheet.
  MAJ_CAT: 'Category',
  SSN: 'Season',
  INSTALLED_FIX: 'Installed Fix',
  FL_AREA: 'FL Area',
  ST_AREA: 'ST Area',
  ST_TTL_FIX: 'ST TTL Fix',
  APF: 'APF',
  MIN_FIX: 'Min Fix',
  MAX_FIX: 'Max Fix',
  NAT_MODEL_VAL: 'INPUT NAT MODEL',
  REV_MIN_FIX_1: 'REV MIN-FIX 1',
  REV_MIN_FIX_2: 'REV MIN-FIX 2',
  REV_MAX_FIX_1: 'REV MAX-FIX 1',
  REV_MAX_FIX_2: 'REV MAX-FIX 2',
  STORE_DIV_MODEL: 'ST-FLR FIX',
  STORE_MIN_MAX_MODEL: 'NAT MODEL INT FIX-1',
  STORE_FINAL_ROFF_MODEL: 'ST-NAT MODEL',
  STORE_FLOOR_BALANCE: 'ST FLR BLNC',
  NEXT_4_TTL_BGT_SALE_BGT_Q: 'NEXT-4 TTL BGT SALE BGT-Q',
  DIM_KEY: 'Model Key',
  DIM_TYPE: 'Dim Type',
  ACP: 'ACP',
  ASP: 'ASP',
  DENSITY_7FT: 'Density 7ft',
  ACC_DENSITY: 'ACC Density',
  MAJ_CAT_ST: 'MAJ CAT ST',
  NON_GM_ST: 'Non GM Store',
  NON_GM_ST_CAT: 'Non GM ST Cat',
  MO_ST_ONLY: 'MO ST Only',
  MO_ST_CAT_LIST: 'MO ST Cat List',
  DIMAPUR_MODEL_ST: 'Dimapur Model ST',
  HIGH_ROI_CAT: 'High ROI Cat',
  BOOK_FOLD_CAT: 'Book Fold Cat',
};

/** The header the workbook prints over a physical column. Anything not curated is
 *  already spelled as its own header, so it is returned unchanged. */
function rptHeader(col) {
  if (!col) return col;
  return RPT_HEADERS[String(col).toUpperCase()] || col;
}

module.exports = { RPT_HEADERS, rptHeader };
