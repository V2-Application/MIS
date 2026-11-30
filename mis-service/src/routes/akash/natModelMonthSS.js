'use strict';
/* ============================================================================
   akash/natModelMonthSS.js — NAT MODEL : Month Sale & Stock
   ----------------------------------------------------------------------------
   The user picks a MONTH RANGE; the page answers, per STORE x MAJ_CAT x SSN x RNG_SEG and
   one block of columns per month (plus a RANGE AVG block):

       SALE-Q  SALE-V  GM-V  0001-STK-Q/V  0006-STK-Q/V  0017-STK-Q/V  TTL-STK-Q/V

   Asked for 2026-10-27, decided with the user: months across in blocks, AVERAGE
   stock, a TOTAL stock tag, computed LIVE from source on every Run.

   SOURCES — NOT the Day Wise Trend facts. DAY_WISE_ST_VAR_SALE holds one store
   (HA10) in 7 of the last 18 months and DAY_WISE_ST_VAR_STOCK keeps ~30 days, so
   a month range over them is wrong. Same rules as Verticle Day 18M (db-scripts
   398), which tie to SAP:
     store   AKS_SILVER.SLV_DIM_STORE (the Store Master page) — every store in it
     MAJ_CAT AKS_SILVER.SLV_DIM_PRODUCT (the Product Master page) — only its MAJ_CATs are
             computed; SEG / DIV / SUB_DIV / SSN come from it (user, 2026-11-03). The
             article -> MAJ_CAT link is still the article master below.
     product SILVER.VW_PRODUCT_MASTER          MAJ_CAT = MAJOR_CATEGORY_DESCRIPTION
                                               (blank -> 'UNMAPPED'), SSN = ZMC season
                                               (db-scripts/520, blank -> 'NA'), RNG_SEG =
                                               RANGE_SEGMENT (blank -> 'NA'),
                                               merchandise ARTICLE_TYPE list only
     sale    BRONZE.VBRP  FKART_ANA='FP', returns included (FKIMG negated on
             SHKZG='X'), SALE-V = NETWR, GM-V = NETWR - WAVWR
     stock   BRONZE.ET_STOCK_DATA LGORT 0001 / 0006 / 0017, LABST / LABST_DMBTR

   AVERAGE STOCK (per tag) = the row's stock summed over the days it HAD stock (> 0)
   / the number of those days — the KPI AVG_* rule, changed to this on the user's
   call 2026-10-27 (it was every day the store reported, a no-stock day counting
   as 0). Measured but never > 0 -> 0. Measured-ness stays per TAG: 0006 starts 30-Sep-25 and 0017 16-Jun-26, so a
   range or month straddling the start divides only by the measured days (dividing
   by all of them read 0006 at a third of its level over May..Oct-25). A tag with
   no measured day is NULL = not measured, never 0. Before Apr-2026 ET_STOCK_DATA
   has month-end readings only, so the average there IS the month-end reading.
   TTL = the three tag averages added. RANGE AVG stock is the same average over
   the whole range; RANGE AVG sale is the monthly average of the months the row billed in.

   LIVE, BUT ONE QUERY PER RUN. Run computes the long result once into
   AKS_SILVER.NAT_MSS_RESULT keyed by RUN_ID; the grid pages and the export read
   that, so paging does not re-scan VBRP. Rows older than a day are purged on the
   next Run. The run is a job + poll because one month measured ~172k rows and a
   range can take minutes on AKS_WH_L (AKS_WH_XS has a 300 s warehouse timeout).
   ========================================================================== */

const express = require('express');
const router  = express.Router();

const sf = require('../../db/snowflake');
const { requireAuth }       = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/rbac');

router.use(requireAuth);
const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const PERM = requirePermission('aks_state_ssn:view');

const T_RES   = `${sf.SCHEMA.SILVER}.NAT_MSS_RESULT`;
const LOAD_WH = process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L';
const RUN_TIMEOUT_S = 3600;
const MAX_MONTHS    = 24;
const MAX_RUNS      = 2;
const PAGE_MAX      = 500;

const PRODUCT_MASTER = 'V2RETAIL.SILVER.VW_PRODUCT_MASTER';
const STORE_MASTER   = `${sf.SCHEMA.SILVER}.SLV_MIS_STORE_MASTER`;
const VBRP           = 'V2RETAIL.BRONZE.VBRP';
const ET_STOCK       = 'V2RETAIL.BRONZE.ET_STOCK_DATA';

/* Same merchandise list as db-scripts/398 — non-merchandise types never sell. */
const ART_TYPES = ['1110','1111','1112','1113','1114','1115','1116','1120','1121','1122','1123','1124','1125',
  '1130','1131','1132','1133','1134','1135','1210','1211','1212','1213','1215','1220','1230',
  '1231','1232','1240','1241','1242','1243','1250','1251','1260','1264'];

const TAGS = ['0001', '0006', '0017'];

/* The block's columns, in order. `key` is the result-table column. The per-tag
   averages (S1/S6/S17) are still computed and stored but not shown — only the
   total average stock is. */
const MEASURES = [
  /* `div` (user, 2026-11-03): with the page's units toggle on (q.units, default on) the figure is
     shown / exported ÷ 1,000 (qty) or ÷ 1,00,000 (value, lakhs). Display only — every formula
     reads the raw figure. Labels stay plain (user: "in report columns do not mention that"). */
  { key: 'SALE_Q', label: 'SALE-Q', sale: true, div: 1000, dp: 2 },
  { key: 'SALE_V', label: 'SALE-V', sale: true, div: 100000, dp: 2 },
  { key: 'GM_V',   label: 'GM-V',   sale: true, div: 100000, dp: 2 },
  /* GM % and GP PSF are RATIOS: worked out at read time from the parts (row, block or
     footer), never stored and summed. RANGE AVG GM-V is already a monthly average,
     so its GP PSF is per month like the NAT Model's.
     month count first, so GP PSF stays a per-month figure like the NAT Model's AVG. */
  { key: 'GM_PCT', label: 'GM %',   dp: 1, pct: true, ratio: { num: 'GM_V', den: 'SALE_V', scale: 100 } },
  { key: 'ST_Q',   label: 'TTL-AVG-STK-Q', div: 1000, dp: 2 },
  { key: 'ST_V',   label: 'TTL-AVG-STK-V', div: 100000, dp: 2 },
  { key: 'FIX',      label: 'FIX', dp: 2 },
  { key: 'REV_AREA', label: 'REV AREA' },
  { key: 'GP_PSF', label: 'SSN GP PSF', dp: 1, ratio: { num: 'GM_V', den: 'REV_AREA' } },
  /* ST GP PSF (user, 2026-10-30): the store's whole GM-V ÷ day count ÷ the store's whole
     REV AREA — one figure per store, repeated on each of its rows. ST_GM_V / ST_REV_AREA are
     window totals over the run (see sourceSql); the Σ row uses every row's GM-V / REV AREA. */
  { key: 'ST_GP_PSF', label: 'ST GP PSF', dp: 1, ratio: { num: 'ST_GM_V', den: 'ST_REV_AREA' },
    foot: { num: 'GM_V', den: 'REV_AREA' } },
  /* SSN ACH% (user, 2026-10-30): SSN GP PSF ÷ ST GP PSF × 100. The day count cancels, so it
     is (GM-V ÷ REV AREA) ÷ (ST GM-V ÷ ST REV AREA), cross-multiplied into one ratio. The Σ
     row's SSN and ST GP PSF are the same figure, so its ACH% is 100. */
  { key: 'SSN_ACH', label: 'SSN ACH%', dp: 1, pct: true, ratio: { num: 'GM_V * ST_REV_AREA', den: 'REV_AREA * ST_GM_V', scale: 100 },
    foot: { num: 'GM_V', den: 'GM_V' } },
  /* Store contribution % (user, 2026-10-30): the row's share of its store's total, × 100.
     STOCK uses FIX (as asked), SALE uses SALE-V. The Σ row is every row over every row: 100. */
  { key: 'ST_STK_CONT', label: 'ST-SSN_STOCK_V_CONT %', dp: 1, pct: true, ratio: { num: 'FIX', den: 'ST_FIX', scale: 100 },
    foot: { num: 'FIX', den: 'FIX' } },
  { key: 'ST_SALE_CONT', label: 'ST-SSN_SALE_V_CONT%', dp: 1, pct: true, ratio: { num: 'SALE_V', den: 'ST_SALE_V', scale: 100 },
    foot: { num: 'SALE_V', den: 'SALE_V' } },
  /* ALGO weight + Initial auto contribution (user, 2026-11-02): the ARS Contribution %
     algorithm (ml-engine/app/ars_cont/algo.py, gr = 1) with the STORE as the group:
       SC   = SALE-V ÷ Σ positive SALE-V of the store (row sale ≤ 0 -> 0)
       ACH  = MAX(SSN GP PSF, 0) ÷ MAX(ST GP PSF, 0)
       ALGO = MIN(SC × (SC < 5% ? 5 : 3), MAX(SC × ACH, SC × 0.5, 0))
     ALGO is worked out per stored row in sourceSql (in % points) and SUMMED when grouped;
     INITIAL AUTO CONT% = ALGO ÷ Σ ALGO of the store × 100. */
  /* noFoot: ALGO is a share inside one store, so adding it across stores means nothing
     (425 stores read 42,500%) — the Σ row leaves it blank. */
  { key: 'ALGO', label: 'ALGO weight', dp: 2, pct: true, noFoot: true },
  { key: 'INIT_CONT', label: 'INITIAL AUTO CONT%', dp: 1, pct: true, ratio: { num: 'ALGO', den: 'ST_ALGO', scale: 100 },
    foot: { num: 'ALGO', den: 'ALGO' } },
];
/* Every GP PSF column (row, parent, each extra level) is per day when the tick is on. */
const isPerDay = key => /GP_PSF$/.test(String(key));
/* Display divisor per measure key (see MEASURES.div), and the view expression for it. */
const DIV = Object.fromEntries(MEASURES.filter(m => m.div).map(m => [m.key, m.div]));
const unitsOn = q => String(q?.units ?? '1') !== '0';
const shown = (m, expr, on) => (m.div && on ? `(${expr}) / ${m.div}` : expr);
const DIMS = ['ST_CD', 'MAJ_CAT', 'SSN', 'RNG_SEG'];
const TOTAL = 'TOTAL';

/* Column-wise source + formula, served to the Info page so it cannot drift from
   the SQL below. Edit both together. */
const COLUMN_DOCS = [
  { col: 'ST_CD', module: 'Store Master', table: 'AKS_SILVER.SLV_DIM_STORE', source: 'ST_CD',
    formula: 'Every store on the Store Master page (AKS_SILVER.SLV_DIM_STORE). Sale / stock of any plant not in it is dropped.' },
  { col: 'MAJ_CAT', module: 'Product Master', table: 'AKS_SILVER.SLV_DIM_PRODUCT (via SILVER.VW_PRODUCT_MASTER)', source: 'MAJ_CAT',
    formula: "The article (VBRP.MATNR / ET_STOCK_DATA.MATNR = ARTICLE_NUMBER, merchandise ARTICLE_TYPEs 1110…1264) gives its MAJOR_CATEGORY_DESCRIPTION; only MAJ_CATs on the Product Master page are computed — an article of any other MAJ_CAT is dropped." },
  { col: 'SSN', module: 'Product Master', table: 'AKS_SILVER.SLV_DIM_PRODUCT', source: 'SSN',
    formula: "The MAJ_CAT's season on the Product Master page: A / S / W / PW / OC / SSNL. A MAJ_CAT with no season (blank / NA) is left out of the run entirely — not computed." },
  { col: 'RNG_SEG', module: 'MIS Product Master', table: 'SILVER.VW_PRODUCT_MASTER', source: 'RANGE_SEGMENT',
    formula: "The article's range segment: E / V / P / SP / 1 / NA. Blank -> 'NA'. A 4th key: each Store × MAJ_CAT × SSN splits by it." },
  { col: 'Units', module: 'display', table: '—', source: '—',
    formula: "The units toggle on the page (on by default): SALE-Q and TTL-AVG-STK-Q shown ÷ 1,000; SALE-V, GM-V and TTL-AVG-STK-V shown ÷ 1,00,000 (lakhs) — on screen and in Excel; off = full figures. Display only: GM %, FIX, REV AREA, GP PSF, the CONT %s and ALGO are all worked out on the full numbers." },
  { col: 'STORE NAME', module: 'Store Master', table: 'AKS_SILVER.SLV_DIM_STORE', source: 'ST_NM',
    formula: 'Latest row per store. Shown next to ST_CD; (all) when Store is not in Group by.' },
  { col: 'OPENING DATE', module: 'Store Master', table: 'AKS_SILVER.SLV_DIM_STORE', source: 'OP_DATE',
    formula: 'Store opening date (YYYY-MM-DD), latest row per store. (all) when Store is not in Group by.' },
  { col: 'SEGMENT / DIVISION / SUB_DIVISION', module: 'Product Master', table: 'AKS_SILVER.SLV_DIM_PRODUCT', source: 'SEG, DIV, SUB_DIV',
    formula: "The MAJ_CAT's parents (each MAJ_CAT has exactly one). Display columns — they do not split rows. (all) when MAJ_CAT is not in Group by." },
  { col: 'SALE-Q', module: 'SAP billing', table: 'BRONZE.VBRP', source: 'FKIMG, SHKZG, FKDAT_ANA',
    formula: "Σ FKIMG over the month's billing days, × -1 when SHKZG = 'X' (returns included). FKART_ANA = 'FP' only." },
  { col: 'SALE-V', module: 'SAP billing', table: 'BRONZE.VBRP', source: 'NETWR',
    formula: 'Σ NETWR (already signed for returns).' },
  { col: 'GM-V', module: 'SAP billing', table: 'BRONZE.VBRP', source: 'NETWR, WAVWR',
    formula: 'Σ (NETWR − WAVWR).' },
  { col: 'TTL-AVG-STK-Q', module: 'SAP stock (ET)', table: 'BRONZE.ET_STOCK_DATA', source: 'LABST, LGORT 0001 / 0006 / 0017, STOCK_DATE',
    formula: "0001 average + 0006 average + 0017 average. Each location's AVERAGE = Σ this category's daily LABST on the days it HAD stock (> 0) ÷ the number of those days — days with no stock are left out, not counted as 0. Had no stock on any day (but the location was measured) → 0. A location not measured at all adds nothing (0006 starts 30-Sep-2025, 0017 starts 16-Jun-2026). Before Apr-2026 only the month-end reading exists, so it equals month-end stock. The per-location columns are not shown — only this total." },
  { col: 'TTL-AVG-STK-V', module: 'SAP stock (ET)', table: 'BRONZE.ET_STOCK_DATA', source: 'LABST_DMBTR',
    formula: 'Same as TTL-AVG-STK-Q, on LABST_DMBTR (stock value).' },
  { col: 'GM %', module: 'derived', table: '—', source: 'GM-V, SALE-V',
    formula: 'GM-V ÷ SALE-V × 100 (0 when SALE-V is 0). Worked out from the totals of the row / block / footer — never an average of percentages. Same as the NAT Model GM_PCT.' },
  { col: 'FIX', module: 'NAT Model algo', table: 'AKS_SILVER.SLV_DIM_PRODUCT', source: 'DENSITY_7FT, MAJ_CAT_ST',
    formula: 'TTL-AVG-STK-Q ÷ DENSITY_7FT, only when MAJ_CAT_ST is ACT or T-ACT (otherwise 0). Same as the NAT Model reference FIX (natModelDefs measureRefRowCols).' },
  { col: 'REV AREA', module: 'NAT Model algo', table: 'AKS_SILVER.SLV_DIM_STORE', source: 'APF',
    formula: "FIX × the store's APF (area per fixture). Same as the NAT Model REV_AREA." },
  { col: 'SSN GP PSF', module: 'derived', table: '—', source: 'GM-V, REV AREA',
    formula: 'GM-V ÷ REV AREA (0 when REV AREA is 0) — gross profit per sq ft per month. In RANGE AVG the GM-V is already the monthly average, so it stays a per-month figure like the NAT Model GP_PSF.' },
  { col: 'SSN GP PSF per day (tick)', module: 'derived', table: '—', source: 'GM-V, REV AREA, calendar days',
    formula: "GP PSF = (GM-V ÷ DAY COUNT) ÷ REV AREA; only GP PSF uses it. DAY COUNT = the period's calendar days: a month = its days (the current month counts to yesterday), a day = 1. RANGE AVG: unticked = the total days of the range, ticked = the average days per calendar month over the range, rounded to whole days (Day mode counts the picked days in each month). GM-V and the column name stay as they are; only GP PSF divides by the count (its GM-V is a per-period average). Group by and Σ totals divide by the same count." },
  { col: 'ST GP PSF', module: 'derived', table: '—', source: 'GM-V, REV AREA, calendar days',
    formula: "(the store's total GM-V ÷ DAY COUNT) ÷ the store's total REV AREA — every MAJ_CAT × SSN × RNG_SEG of the store in the run, summed per period, so each of the store's rows shows the same figure. Day count as SSN GP PSF. With Store not in Group by, the store is all stores. The Σ row = all filtered rows' GM-V ÷ days ÷ REV AREA. The quick search does not narrow the store total." },
  { col: 'SSN ACH%', module: 'derived', table: '—', source: 'SSN GP PSF, ST GP PSF',
    formula: 'SSN GP PSF ÷ ST GP PSF × 100 — how this MAJ_CAT × SSN × RNG_SEG earns per sq ft against its store as a whole. The day count cancels, so the Avg day count tick does not change it. 0 when either GP PSF is 0. The Σ row is 100.' },
  { col: 'ST-SSN_STOCK_V_CONT %', module: 'derived', table: '—', source: 'FIX',
    formula: "The row's FIX ÷ the store's total FIX (every MAJ_CAT × SSN × RNG_SEG of the store in the run, per period) × 100. Store left out of Group by -> all stores. 0 when the store has no FIX. The Σ row is 100." },
  { col: 'ST-SSN_SALE_V_CONT%', module: 'derived', table: '—', source: 'SALE-V',
    formula: "The row's SALE-V ÷ the store's total SALE-V (same store total as above) × 100. 0 when the store sold nothing. The Σ row is 100." },
  { col: 'ALGO weight', module: 'ARS Contribution % algo', table: '—', source: 'SALE-V, SSN GP PSF, ST GP PSF',
    formula: "Same as the ARS ALGO weight with the store as the group (gr = 1). SC = SALE-V ÷ Σ positive SALE-V of the store (0 when the row's SALE-V ≤ 0); ACH = MAX(SSN GP PSF, 0) ÷ MAX(ST GP PSF, 0) (0 when the store's is ≤ 0). cap = SC × (SC < 5% ? 5 : 3), adj = SC × ACH, floor = SC × 0.5, ALGO = MIN(cap, MAX(adj, floor, 0)) — a row earning more GP per sq ft than its store gets more than its sale share (up to 3×, 5× for small ones), never below half. Worked out on the rows on screen × period, inside the ALGO parent (Store by default — see PSF levels): the run is rolled up to the Group by first, then SC / ACH / ALGO are worked out on those rows. Shown in % points. Inside one store the ALGO weights do not add up to 100 (that is what INITIAL AUTO CONT% does), so the Σ row leaves it blank." },
  { col: 'INITIAL AUTO CONT%', module: 'ARS Contribution % algo', table: '—', source: 'ALGO weight',
    formula: "ALGO weight ÷ Σ ALGO weight of the store (same period, every MAJ_CAT × SSN × RNG_SEG of the store in the run) × 100 — the ALGO weights re-scaled so the store adds up to 100%. 0 when Σ is 0. Store left out of Group by -> all stores. The quick search does not narrow the Σ. The Σ row is 100." },
  { col: 'PSF levels / ALGO parent', module: 'derived', table: '—', source: 'GM-V, REV AREA, SALE-V, FIX',
    formula: "Set on the page (PSF levels), no re-run. A level = any combination of the key columns, e.g. ST + DIV + SSN or ST + SEG + SSN. One level is the ALGO PARENT (default Store): ST GP PSF becomes '<parent> GP PSF', and SSN ACH%, both CONT %s, ALGO weight and INITIAL AUTO CONT% are worked out inside the parent group instead of the store. Every other level adds a '<level> GP PSF' column = (Σ GM-V of the level ÷ DAY COUNT) ÷ Σ REV AREA of the level, the same figure on each of its rows. A level is read against Group by: a column of it that is not in the grouping reads (all) and is dropped (no column left = all rows). The quick search does not narrow the level / parent totals." },
  { col: 'RANGE AVG block', module: 'derived', table: '—', source: 'all months picked',
    formula: 'Sale (SALE-Q / SALE-V / GM-V) = the MONTHLY AVERAGE over the range: the mean of the months this row billed in (a month with no billing is skipped, as the NAT Model AVG does) — not the sum. Stock = the same average over the whole range (Σ daily stock on the days it had stock ÷ those days) — an average, never a sum of months. FIX / REV AREA follow that stock; GM % and GP PSF are worked out from the range totals.' },
  { col: 'Day mode', module: 'derived', table: '—', source: 'From / To DATE, from 1-Apr-2026, up to 365 days',
    formula: "Every column above at one-day width: SALE-Q / SALE-V / GM-V = that day's billing; TTL-AVG-STK = that day's stock reading of 0001 + 0006 + 0017 (0 when it held none); FIX / REV AREA / GM % / GP PSF from those. RANGE AVG (per day): sale averaged over the days the row billed (days with no billing skipped), stock averaged over the days it had stock (> 0). Daily stock exists only from 1-Apr-2026, so a day range cannot start earlier." },
  { col: 'Across / Down', module: '—', table: '—', source: '—',
    formula: 'Range avg only (the default) = just the RANGE AVG block, one row per store × category × season × range segment. Across = one block of columns per month / day, side by side, plus the range block. Down = one row per store × category × season × range segment × month / day (the range row last), same columns. Same numbers every way. Excel of Days across past 31 days needs a Store filter (it would be too many cells); Days down exports any range.' },
  { col: 'Group by', module: 'derived', table: 'AKS_SILVER.NAT_MSS_RESULT', source: 'any of Store / Store name / Opening date / Segment / Division / Sub-division / MAJ_CAT / SSN / RNG_SEG',
    formula: 'The run rolled up per period: SALE-Q / SALE-V / GM-V, TTL-AVG-STK-Q / V, FIX and REV AREA summed over the rows in the group; GM % and GP PSF re-worked from those sums. A dimension not picked reads (all). The Σ totals row follows the same rule.' },
  { col: 'Blank cells', module: '—', table: '—', source: '—',
    formula: 'No cell is blank: an empty value reads 0, on screen and in Excel — a month with no billing, a stock tag not measured, or a store × category × season × range segment with neither sale nor stock in that month. Only the Σ row of ALGO weight stays blank (a sum across stores means nothing).' },
  { col: 'Current month', module: '—', table: '—', source: '—',
    formula: 'Sale runs to yesterday (IST); stock averages the days loaded so far. The month header says MTD.' },
];

const esc = (s, len = 200) => String(s).slice(0, len).replace(/\\/g, '\\\\').replace(/'/g, "''");
const qid = name => `"${String(name).replace(/"/g, '""')}"`;
const actor = req => (req.user && (req.user.username || req.user.email)) || 'system';
const isMon = s => /^\d{4}-(0[1-9]|1[0-2])$/.test(String(s || ''));
const isDay = s => /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(String(s || ''))
  && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;

/* DAY grain (user, 2026-10-27): the same 9 measures per DAY instead of per month.
   ET_STOCK_DATA has daily readings only from 1-Apr-2026 (month-end before), so a day
   range may not start earlier. Up to 365 days. "Days across" may be that wide on
   screen; its Excel needs a store filter past ACROSS_XLSX_DAYS (it would be hundreds of
   millions of cells) — "Days down" exports any range. */
const DAY_MIN = '2026-04-01';
const MAX_DAYS = 365;
const ACROSS_XLSX_DAYS = 31;
const istYesterday = () => new Date(Date.now() + 5.5 * 3600 * 1000 - 24 * 3600 * 1000).toISOString().slice(0, 10);

/* Every 'YYYY-MM-DD' from..to inclusive. */
function dayList(from, to) {
  const out = [];
  for (let d = new Date(`${from}T00:00:00Z`); d.toISOString().slice(0, 10) <= to; d.setUTCDate(d.getUTCDate() + 1)) {
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
}

/* Every 'YYYY-MM' from..to inclusive. */
function monthList(from, to) {
  const out = [];
  let [y, m] = from.split('-').map(Number);
  const [y2, m2] = to.split('-').map(Number);
  while (y < y2 || (y === y2 && m <= m2)) {
    out.push(`${y}-${String(m).padStart(2, '0')}`);
    if (++m > 12) { m = 1; y++; }
  }
  return out;
}

function inList(vals) {
  return (Array.isArray(vals) ? vals : []).filter(v => v != null && String(v).trim() !== '')
    .slice(0, 2000).map(v => `'${esc(String(v).trim())}'`);
}

/* The one live query. Writes the long result (one row per MON x ST x MAJ x SSN x RNG_SEG,
   plus MON='TOTAL') for runId. */
/* One tag's average for the row: its stock over the days it HAD stock (> 0) ÷ those days.
   Measured but never > 0 in the period -> 0; tag not measured at all -> NULL. */
const TAG_COL = { '0001': 'S1', '0006': 'S6', '0017': 'S17' };
const DIM_PRODUCT = `${sf.SCHEMA.SILVER}.SLV_DIM_PRODUCT`;
const DIM_STORE   = `${sf.SCHEMA.SILVER}.SLV_DIM_STORE`;
/* The Product Master page, one row per MAJ_CAT (MK = upper-cased key). Blank SSN -> 'NA'. */
const DIM_PROD_MASTER = `(SELECT UPPER(TRIM(MAJ_CAT)) AS MK, MAX(TRIM(MAJ_CAT)) AS MAJ_CAT,
                                 MAX(NVL(NULLIF(TRIM(SSN), ''), 'NA')) AS SSN, MAX(TRIM(SEG)) AS SEG,
                                 MAX(TRIM(DIV)) AS DIV, MAX(TRIM(SUB_DIV)) AS SUB_DIV
                            FROM ${DIM_PRODUCT} WHERE NULLIF(TRIM(MAJ_CAT), '') IS NOT NULL GROUP BY 1)`;
const avg = (t, m) => `IFF(NVL(nd.N${t}, 0) = 0, NULL, IFF(NVL(k.D${t}, 0) > 0, k.${m}${t} / k.D${t}, 0))`;

function buildRunSql(runId, from, to, f, grain = 'month') {
  const st  = inList(f.ST_CD);
  const maj = inList(f.MAJ_CAT);
  const ssn = inList(f.SSN);
  const seg = inList(f.RNG_SEG);
  const pseg = inList(f.SEGMENT), pdiv = inList(f.DIVISION), psub = inList(f.SUB_DIVISION);
  const day = grain === 'day';
  /* The period a date falls in: its month, or the day itself. Everything below groups
     by it, so a "day" block is the month logic at one-day width — that day's sale, and
     its stock averaged over the days with stock > 0 in it (i.e. the day's own reading,
     0 when it had none). The TOTAL block then averages over those periods. */
  const per = col => `TO_CHAR(${col}, '${day ? 'YYYY-MM-DD' : 'YYYY-MM'}')`;
  const d1  = day ? `'${from}'::DATE` : `'${from}-01'::DATE`;
  /* Last day asked for (the To month's last day / the To date), but never past
     yesterday (IST): today is not billed. */
  const d2  = `LEAST(${day ? `'${to}'::DATE` : `LAST_DAY('${to}-01'::DATE)`},
                     DATEADD(day, -1, CONVERT_TIMEZONE('UTC','Asia/Kolkata',CURRENT_TIMESTAMP())::DATE))`;
  return `
INSERT INTO ${T_RES} (RUN_ID, MON, ST_CD, MAJ_CAT, SSN, RNG_SEG, SALE_Q, SALE_V, GM_V,
                      S1_Q, S1_V, S6_Q, S6_V, S17_Q, S17_V, ST_Q, ST_V, STK_DAYS, FIX, REV_AREA)
/* Article -> its MAJ_CAT (latest article-master row, merchandise types), then the Product
   Master row of that MAJ_CAT: a MAJ_CAT not in the Product Master is not computed. MAJ_CAT,
   SSN, SEG, DIV, SUB_DIV are the Product Master's; RNG_SEG stays per article. */
WITH art AS (
    SELECT TRY_TO_NUMBER(ARTICLE_NUMBER) AS AN, UPPER(TRIM(MAJOR_CATEGORY_DESCRIPTION)) AS MK,
           NVL(NULLIF(TRIM(RANGE_SEGMENT), ''), 'NA') AS RNG_SEG
      FROM ${PRODUCT_MASTER}
    QUALIFY ROW_NUMBER() OVER (PARTITION BY TRY_TO_NUMBER(ARTICLE_NUMBER)
                               ORDER BY ARTICLE_CREATION_DATE DESC NULLS LAST) = 1
        AND (ARTICLE_TYPE IN (${ART_TYPES.map(t => `'${t}'`).join(',')}) OR (TRIM(ARTICLE_TYPE) = '1233' AND UPPER(TRIM(SEGMENT)) = 'GM'))
),
pm AS (
    SELECT a.AN, d.MAJ_CAT, d.SSN, a.RNG_SEG, d.SEG AS P_SEG, d.DIV AS P_DIV, d.SUB_DIV AS P_SUB
      FROM art a JOIN ${DIM_PROD_MASTER} d ON d.MK = a.MK
),
pmf AS (
    SELECT * FROM pm WHERE SSN <> 'NA'   -- no season -> left out of the run (user, 2026-11-03)
    ${maj.length ? `AND MAJ_CAT IN (${maj.join(',')})` : ''}
    ${ssn.length ? `AND SSN IN (${ssn.join(',')})` : ''}
    ${seg.length ? `AND RNG_SEG IN (${seg.join(',')})` : ''}
    ${pseg.length ? `AND P_SEG IN (${pseg.join(',')})` : ''}
    ${pdiv.length ? `AND P_DIV IN (${pdiv.join(',')})` : ''}
    ${psub.length ? `AND P_SUB IN (${psub.join(',')})` : ''}
),
/* Stores = the Store Master page (AKS_SILVER.SLV_DIM_STORE), user 2026-11-03. */
st AS (
    SELECT DISTINCT TRIM(ST_CD) AS ST_CD
      FROM ${DIM_STORE}
     WHERE NULLIF(TRIM(ST_CD), '') IS NOT NULL
        ${st.length ? `AND TRIM(ST_CD) IN (${st.join(',')})` : ''}
),
v AS (
    SELECT COALESCE(TRY_TO_DATE(v.FKDAT_ANA, 'YYYYMMDD'), TRY_TO_TIMESTAMP(v.FKDAT_ANA)::DATE) AS DT,
           TRIM(v.WERKS) AS ST_CD, TRY_TO_NUMBER(v.MATNR) AS AN,
           IFF(NVL(v.SHKZG, '') = 'X', -1, 1) * TRY_TO_DECIMAL(TO_VARCHAR(v.FKIMG), 38, 3) AS Q,
           TRY_TO_DECIMAL(TO_VARCHAR(v.NETWR), 38, 2) AS V,
           TRY_TO_DECIMAL(TO_VARCHAR(v.WAVWR), 38, 2) AS W
      FROM ${VBRP} v
     WHERE v.FKART_ANA = 'FP'
),
salem AS (
    SELECT ${per('v.DT')} AS MON, v.ST_CD, p.MAJ_CAT, p.SSN, p.RNG_SEG,
           SUM(v.Q) AS SALE_Q, SUM(v.V) AS SALE_V, SUM(v.V - v.W) AS GM_V
      FROM v
      JOIN st  ON st.ST_CD = v.ST_CD
      JOIN pmf p ON p.AN = v.AN
     WHERE v.DT BETWEEN ${d1} AND ${d2}
     GROUP BY 1, 2, 3, 4, 5
),
/* RANGE block sale is the AVERAGE PER PERIOD (month, or day in Day mode), not the sum
   (user, 2026-10-27): the mean of the periods this row actually billed in — a period with
   no billing row is skipped, as the NAT Model's AVG blocks skip a month they have no row for. */
sale AS (
    SELECT * FROM salem
    UNION ALL
    SELECT '${TOTAL}', ST_CD, MAJ_CAT, SSN, RNG_SEG, AVG(SALE_Q), AVG(SALE_V), AVG(GM_V)
      FROM salem GROUP BY ST_CD, MAJ_CAT, SSN, RNG_SEG
),
sd AS (
    SELECT f.STOCK_DATE::DATE AS DT, TRIM(f.WERKS) AS ST_CD, p.MAJ_CAT, p.SSN, p.RNG_SEG, f.LGORT,
           SUM(f.LABST) AS Q, SUM(f.LABST_DMBTR) AS V
      FROM ${ET_STOCK} f
      JOIN st  ON st.ST_CD = TRIM(f.WERKS)
      JOIN pmf p ON p.AN = TRY_TO_NUMBER(f.MATNR)
     WHERE f.LGORT IN (${TAGS.map(t => `'${t}'`).join(',')})
       AND f.STOCK_DATE::DATE BETWEEN ${d1} AND ${d2}
     GROUP BY 1, 2, 3, 4, 5, 6
),
/* Which tags the feed measured on each day (across the stores in scope). 0006 starts
   30-Sep-25 and 0017 16-Jun-26, so a day before that is "not measured" for the tag. */
tgd AS (
    SELECT DT, ${TAGS.map(t => `MAX(IFF(LGORT = '${t}', 1, 0)) AS T${t}`).join(', ')}
      FROM sd GROUP BY DT
),
/* The average's denominators, per store, per month and over the range: ND = days the
   STORE reported; N<tag> = of those, the days that tag was measured. */
nd AS (
    SELECT NVL(${per('r.DT')}, '${TOTAL}') AS MON, r.ST_CD, COUNT(*) AS ND,
           ${TAGS.map(t => `SUM(g.T${t}) AS N${t}`).join(', ')}
      FROM (SELECT DISTINCT DT, ST_CD FROM sd) r
      JOIN tgd g ON g.DT = r.DT
     GROUP BY GROUPING SETS ((${per('r.DT')}, r.ST_CD), (r.ST_CD))
),
stk AS (
    SELECT NVL(${per('sd.DT')}, '${TOTAL}') AS MON, sd.ST_CD, sd.MAJ_CAT, sd.SSN, sd.RNG_SEG,
           /* Only days this row HAD stock (> 0) count — Q, V and the day count D alike. */
           ${TAGS.map(t => `SUM(IFF(sd.LGORT = '${t}' AND sd.Q > 0, sd.Q, 0)) AS Q${t}, `
                         + `SUM(IFF(sd.LGORT = '${t}' AND sd.Q > 0, sd.V, 0)) AS V${t}, `
                         + `COUNT_IF(sd.LGORT = '${t}' AND sd.Q > 0) AS D${t}`).join(',\n           ')}
      FROM sd
     GROUP BY GROUPING SETS ((${per('sd.DT')}, sd.ST_CD, sd.MAJ_CAT, sd.SSN, sd.RNG_SEG), (sd.ST_CD, sd.MAJ_CAT, sd.SSN, sd.RNG_SEG))
),
/* Every row of a reported store x month gets a stock answer: the row's own readings,
   or 0 where it has none (a sale-only row). A tag with no measured day is NULL. */
keys AS (
    SELECT MON, ST_CD, MAJ_CAT, SSN, RNG_SEG FROM sale
    UNION
    SELECT MON, ST_CD, MAJ_CAT, SSN, RNG_SEG FROM stk
),
res AS (
SELECT x.MON, x.ST_CD, x.MAJ_CAT, x.SSN, x.RNG_SEG,
       ROUND(NVL(s.SALE_Q, 0), 3) AS SALE_Q, ROUND(NVL(s.SALE_V, 0), 2) AS SALE_V, ROUND(NVL(s.GM_V, 0), 2) AS GM_V,
       ${TAGS.map(t => `ROUND(${avg(t, 'Q')}, 3) AS ${TAG_COL[t]}_Q, ROUND(${avg(t, 'V')}, 2) AS ${TAG_COL[t]}_V`).join(',\n       ')},
       /* TTL = the three tag averages added (an unmeasured tag adds nothing). */
       ROUND(IFF(nd.ND IS NULL, NULL, ${TAGS.map(t => `NVL(${avg(t, 'Q')}, 0)`).join(' + ')}), 3) AS ST_Q,
       ROUND(IFF(nd.ND IS NULL, NULL, ${TAGS.map(t => `NVL(${avg(t, 'V')}, 0)`).join(' + ')}), 2) AS ST_V,
       nd.ND AS STK_DAYS
  FROM keys x
  LEFT JOIN sale s ON s.MON = x.MON AND s.ST_CD = x.ST_CD AND s.MAJ_CAT = x.MAJ_CAT AND s.SSN = x.SSN AND s.RNG_SEG = x.RNG_SEG
  LEFT JOIN stk  k ON k.MON = x.MON AND k.ST_CD = x.ST_CD AND k.MAJ_CAT = x.MAJ_CAT AND k.SSN = x.SSN AND k.RNG_SEG = x.RNG_SEG
  LEFT JOIN nd     ON nd.MON = x.MON AND nd.ST_CD = x.ST_CD
),
/* The NAT Model reference block's FIX / REV AREA (natModelDefs.measureRefRowCols), on this
   page's average stock: FIX = TTL-AVG-STK-Q ÷ DENSITY_7FT, only for MAJ_CAT_ST ACT / T-ACT
   (else 0); REV AREA = FIX × store APF. Same masters the NAT Model reads. */
dp AS (
    SELECT UPPER(TRIM(MAJ_CAT)) AS MK, MAX(DENSITY_7FT) AS DENSITY_7FT, MAX(MAJ_CAT_ST) AS MAJ_CAT_ST
      FROM ${DIM_PRODUCT} GROUP BY 1
),
ds AS (
    SELECT TRIM(ST_CD) AS ST_CD, MAX(APF) AS APF FROM ${DIM_STORE} GROUP BY 1
)
SELECT ${Number(runId)}, r.MON, r.ST_CD, r.MAJ_CAT, r.SSN, r.RNG_SEG, r.SALE_Q, r.SALE_V, r.GM_V,
       ${TAGS.map(t => `r.${TAG_COL[t]}_Q, r.${TAG_COL[t]}_V`).join(', ')}, r.ST_Q, r.ST_V, r.STK_DAYS,
       ROUND(IFF(dp.MAJ_CAT_ST IN ('ACT', 'T-ACT'), DIV0(r.ST_Q, dp.DENSITY_7FT), 0), 4),
       ROUND(IFF(dp.MAJ_CAT_ST IN ('ACT', 'T-ACT'), DIV0(r.ST_Q, dp.DENSITY_7FT), 0) * NVL(ds.APF, 0), 3)
  FROM res r
  LEFT JOIN dp ON dp.MK = UPPER(TRIM(r.MAJ_CAT))
  LEFT JOIN ds ON ds.ST_CD = r.ST_CD`;
}

let _tableReady = false;
async function ensureTable() {
  if (_tableReady) return;
  await sf.query(`
    CREATE TABLE IF NOT EXISTS ${T_RES} (
      RUN_ID NUMBER(38,0), MON VARCHAR(7), ST_CD VARCHAR(20), MAJ_CAT VARCHAR(200), SSN VARCHAR(20),
      SALE_Q NUMBER(38,3), SALE_V NUMBER(38,2), GM_V NUMBER(38,2),
      S1_Q NUMBER(38,3), S1_V NUMBER(38,2), S6_Q NUMBER(38,3), S6_V NUMBER(38,2),
      S17_Q NUMBER(38,3), S17_V NUMBER(38,2), ST_Q NUMBER(38,3), ST_V NUMBER(38,2), STK_DAYS NUMBER(10,0)
    ) CLUSTER BY (RUN_ID)
      COMMENT = 'NAT Model > Month Sale & Stock: per-Run live result (natModelMonthSS.js). Rows older than a day are purged on the next Run.'`);
  // Added after the table first shipped (NAT Model reference-block FIX / REV AREA).
  await sf.query(`ALTER TABLE ${T_RES} ADD COLUMN IF NOT EXISTS FIX NUMBER(38,4)`);
  await sf.query(`ALTER TABLE ${T_RES} ADD COLUMN IF NOT EXISTS REV_AREA NUMBER(38,3)`);
  // Range segment as a 4th key (user, 2026-11-03).
  await sf.query(`ALTER TABLE ${T_RES} ADD COLUMN IF NOT EXISTS RNG_SEG VARCHAR(20)`);
  // MON holds a day ('YYYY-MM-DD') in Day mode; it shipped as VARCHAR(7).
  await sf.query(`ALTER TABLE ${T_RES} ALTER COLUMN MON SET DATA TYPE VARCHAR(10)`)
    .catch(e => console.warn('[aks-nat-mss] widen MON:', e.message));
  _tableReady = true;
}

/* In-memory job handles. A run is short-lived and tied to the person who started
   it; a restart loses the handle and the page simply asks for a new Run. */
const jobs = new Map();
let _active = 0;

router.post('/month-ss/run', PERM, asyncHandler(async (req, res) => {
  const { from, to } = req.body || {};
  const grain = String((req.body && req.body.grain) || 'month') === 'day' ? 'day' : 'month';
  const filters = (req.body && req.body.filters) || {};
  let months;                                   // the periods: months, or days in Day mode
  if (grain === 'day') {
    if (!isDay(from) || !isDay(to)) return res.status(400).json({ error: 'Pick a From and To date (YYYY-MM-DD).' });
    if (from > to) return res.status(400).json({ error: `From ${from} is after To ${to}.` });
    if (from < DAY_MIN) {
      return res.status(400).json({ error: `Day-wise stock starts ${DAY_MIN} (before that only month-end stock exists) — pick a From date on or after it, or use Month mode.` });
    }
    const last = istYesterday();
    if (from > last) return res.status(400).json({ error: `Nothing billed yet from ${from} — the latest day is ${last}.` });
    months = dayList(from, to < last ? to : last);
    if (months.length > MAX_DAYS) {
      return res.status(400).json({ error: `${months.length} days picked — the limit is ${MAX_DAYS}.` });
    }
  } else {
    if (!isMon(from) || !isMon(to)) return res.status(400).json({ error: 'Pick a From and To month (YYYY-MM).' });
    if (from > to) return res.status(400).json({ error: `From ${from} is after To ${to}.` });
    months = monthList(from, to);
    if (months.length > MAX_MONTHS) {
      return res.status(400).json({ error: `${months.length} months picked — the limit is ${MAX_MONTHS}.` });
    }
  }
  if (_active >= MAX_RUNS) {
    return res.status(503).json({ error: 'Two runs are already in progress. Retry in a minute.' });
  }

  await ensureTable();
  const runId = Date.now();
  const jobId = `natmss_${runId}`;
  const job = { status: 'running', runId, grain, from, to, months, filters, by: actor(req),
                startedAt: new Date().toISOString(), rows: 0, error: null, durationMs: null };
  jobs.set(jobId, job);
  _active++;
  res.json({ jobId, runId, grain, months });

  setImmediate(async () => {
    const t0 = Date.now();
    try {
      await sf.query(`DELETE FROM ${T_RES} WHERE RUN_ID < @cut`, { cut: Date.now() - 24 * 3600 * 1000 })
        .catch(e => console.error('[aks-nat-mss] purge failed:', e.message));
      await sf.query(buildRunSql(runId, from, to, filters, grain), {}, { warehouse: LOAD_WH, timeout: RUN_TIMEOUT_S });
      const n = await sf.queryOne(
        `SELECT COUNT(*) AS N FROM ${T_RES} WHERE RUN_ID = @run AND MON = '${TOTAL}'`, { run: runId });
      job.rows = Number(n?.N || 0);
      job.status = 'completed';
      job.durationMs = Date.now() - t0;
      console.log(`[aks-nat-mss] run=${runId} ${from}..${to} rows=${job.rows} in ${job.durationMs}ms by ${job.by}`);
    } catch (e) {
      job.status = 'failed';
      job.error = e.message;
      job.durationMs = Date.now() - t0;
      console.error('[aks-nat-mss] run FAILED:', e.message);
    } finally {
      _active--;
      setTimeout(() => jobs.delete(jobId), 24 * 3600 * 1000).unref?.();
    }
  });
}));

router.get('/month-ss/status/:jobId', PERM, asyncHandler(async (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Run not found — the service may have restarted. Press Run again.' });
  res.json(job);
}));

/* A run id the caller may read: one this process started (and so knows the months of). */
function runOf(req) {
  const runId = Number(req.query.run);
  for (const j of jobs.values()) if (j.runId === runId && j.status === 'completed') return j;
  return null;
}

/* A ratio measure for one block: the ratio of its parts, aggregated with `fn` (MAX for
   one row, SUM for the footer). GP PSF's range block uses GM-V per month. */
function ratioExpr(m, mon, months, fn, days) {
  const part = c => `${fn}(IFF(MON = '${mon}', ${c}, NULL))`;
  return ratioSql(m, part(m.ratio.num), part(m.ratio.den), days?.[mon]);
}
/* num ÷ den for a ratio measure; GP PSF is further ÷ the block's day count when the
   "GP PSF per day" tick is on (`days` given). Days is a SQL literal or expression. */
const ratioSql = (m, num, den, days) =>
  `ROUND(DIV0(${num}, ${den}) * ${m.ratio.scale || 1}${isPerDay(m.key) && days != null ? ` / NULLIF(${days}, 0)` : ''}, 2)`;

/* GP PSF per day (user, 2026-10-29): GP PSF = (GM-V ÷ DAY COUNT) ÷ REV AREA, every other
   column unchanged. DAY COUNT = calendar days: a month = its days (the current IST month
   counts to yesterday, as the run does), a day = 1, the RANGE block = the average days per
   period (its GM-V is a per-period average). null = tick off. */
/* GP PSF is always (GM-V ÷ day count) ÷ REV AREA (user, 2026-10-29: "checkbox calculate
   average or normal day count"). The tick picks the RANGE block's count: ticked = the
   average days per calendar month, unticked = the plain total days of the range. */
function gpDays(job, q) {
  const avgMode = String(q.gp_day || '') === '1';
  const y = new Date(Date.now() + 5.5 * 3600e3 - 86400e3).toISOString().slice(0, 10);
  const of = mon => {
    if (mon.length === 10) return 1;
    if (mon > y.slice(0, 7)) return 0;
    if (mon === y.slice(0, 7)) return Number(y.slice(8));
    const [yy, mm] = mon.split('-').map(Number);
    return new Date(Date.UTC(yy, mm, 0)).getUTCDate();
  };
  const days = Object.fromEntries(job.months.map(m => [m, of(m)]));
  /* RANGE block = average days per calendar month. Day mode counts the picked days in each
     month (user, 2026-10-29: "like month do avg in day also"), matching the page's badge. */
  let live = Object.values(days).filter(d => d > 0);
  if (job.grain === 'day') {
    const byMon = {};
    job.months.filter(d => d <= y).forEach(d => { byMon[d.slice(0, 7)] = (byMon[d.slice(0, 7)] || 0) + 1; });
    live = Object.values(byMon);
  }
  const total = live.reduce((a, b) => a + b, 0);
  // Whole days (user, 2026-10-29: "30.2 roundoff to 30").
  days[TOTAL] = !live.length ? 0 : avgMode ? Math.round(total / live.length) : total;
  return days;
}

/* Down layout: the day count per row, by its PERIOD. */
const daysCase = (days, col) => (days
  ? `CASE ${col} ${Object.entries(days).map(([k, v]) => `WHEN '${k}' THEN ${v}`).join(' ')} END`
  : null);


/* Wide SELECT: one row per ST x MAJ x SSN x RNG_SEG, one block per month + TOTAL.
   Aliases are '<MON>|<KEY>' so the page and the workbook read them back exactly. */
function wideSelect(months, days, on, ms) {
  const cols = [];
  for (const mon of [...months, TOTAL]) {
    for (const m of ms) {
      /* Every empty cell reads 0 (user, 2026-11-04: "instead of blank show 0 in view and
         export") — sale, stock and the ratios alike. Done here so grid, header filters,
         sort, Excel and Save all see the same 0. */
      const agg = m.ratio ? ratioExpr(m, mon, months, 'MAX', days)
                          : `MAX(IFF(MON = '${mon}', ${m.key}, NULL))`;
      cols.push(`NVL(${shown(m, agg, on)}, 0) AS ${qid(`${mon}|${m.key}`)}`);
    }
  }
  return cols.join(',\n       ');
}

/* Quick search as a condition on one stored row (its names / hierarchy joined in). TRUE when
   there is no search. A grouped row shows only its matching rows' sums; the parent / level
   totals are taken over every row, so a search never shrinks them. */
function searchCond(q) {
  const search = String(q.search || '').trim();
  if (!search) return 'TRUE';
  const s = esc(search, 100);
  return `(t.ST_CD ILIKE '%${s}%' OR t.MAJ_CAT ILIKE '%${s}%' OR t.SSN ILIKE '%${s}%' OR t.RNG_SEG ILIKE '%${s}%'
           OR sn.ST_NM ILIKE '%${s}%' OR mh.SEGMENT ILIKE '%${s}%' OR mh.DIVISION ILIKE '%${s}%' OR mh.SUB_DIVISION ILIKE '%${s}%')`;
}

/* ── THE VIEW: group by -> layout -> header filters ────────────────────────────
   One builder for the grid, its header-filter value lists and the Excel file, so the
   three always show the same rows.

   GROUP BY (any of ST_CD / MAJ_CAT / SSN / RNG_SEG): the stored rows rolled up per period — every
   stored measure SUMMED (sale, the average stock levels, FIX, REV AREA). A dimension
   left out reads '(all)'. GM % and GP PSF are then ratios of those sums, never a sum of
   ratios. With all four dims there is nothing to roll up and the rows are read as-is.

   ACROSS: one row per key, one block of columns per period + the range block.
   DOWN:   one row per key x period, the range row (PERIOD = TOTAL) last.

   HEADER FILTERS ({col: [values]}): a dimension / PERIOD by its text, a measure by its
   value (rounded to 4 places, as the cell carries it). Applied over the finished view,
   so a measure filter keeps whole rows. */
const STORED = ['SALE_Q', 'SALE_V', 'GM_V', 'ST_Q', 'ST_V', 'FIX', 'REV_AREA'];
const ALL = '(all)';
const ST_TOT = ['GM_V', 'REV_AREA', 'FIX', 'SALE_V'];   // store totals -> ST_GM_V, ST_REV_AREA, ST_FIX, ST_SALE_V
const parseGroupBy = q => {
  const want = new Set(String(q.group_by || '').split(',').map(x => x.trim().toUpperCase()).filter(d => VIEW_DIMS.includes(d)));
  if (!want.size) return [...VIEW_DIMS];
  for (const d of [...want]) (CARRY[d] || []).forEach(c => want.add(c));
  return VIEW_DIMS.filter(d => want.has(d));
};
/* ST_* columns (ST GP PSF, SSN ACH%, the CONT %s): the store's totals per period over the whole run,
   taken before the quick search so a search never shrinks a store's total. Store left out of
   Group by -> the store is every store. */
/* STORE NAME / OPENING DATE (user, 2026-11-03): ST_NM / OP_DATE of the Store Master page (SLV_DIM_STORE), next to ST_CD; '(all)' when
   Store is grouped out. */
const ST_NAMES = `(SELECT TRIM(ST_CD) AS ST_CD, MAX(TRIM(ST_NM)) AS ST_NM, TO_CHAR(MAX(OP_DATE), 'YYYY-MM-DD') AS ST_OP_DT
                     FROM ${DIM_STORE} GROUP BY 1)`;
/* SEGMENT / DIVISION / SUB_DIVISION (user, 2026-11-03): the MAJ_CAT's parents in the product
   master page (SLV_DIM_PRODUCT) — one row per MAJ_CAT, so they never split a stored row. */
const MAJ_HIER = `(SELECT MAJ_CAT, SEG AS SEGMENT, DIV AS DIVISION, SUB_DIV AS SUB_DIVISION FROM ${DIM_PROD_MASTER})`;
const HIER_COLS = ['ST_NM', 'ST_OP_DT', 'SEGMENT', 'DIVISION', 'SUB_DIVISION'];
/* The columns the grid / Group by carry, in order. Store name and opening date belong to
   the store; segment, division and sub-division to the MAJ_CAT. Group by can pick any of
   them (user, 2026-11-03: "in grouping column not showing"). */
const VIEW_DIMS = ['ST_CD', 'ST_NM', 'ST_OP_DT', 'SEGMENT', 'DIVISION', 'SUB_DIVISION', 'MAJ_CAT', 'SSN', 'RNG_SEG'];
/* Picking a key keeps the columns that hang off it (they cannot split it): Store keeps its
   name and opening date, MAJ_CAT its segment / division / sub-division, Division its segment.
   (A sub-division is not under one division in the master, so it carries nothing up.) */
const CARRY = { ST_CD: ['ST_NM', 'ST_OP_DT'], MAJ_CAT: ['SEGMENT', 'DIVISION', 'SUB_DIVISION'], DIVISION: ['SEGMENT'] };
/* ── PSF LEVELS / ALGO PARENT (user, 2026-11-04: "algorithm dynamic … division ssn, store seg
   ssn psf … columns combination it can anything") ─────────────────────────────────────────
   A LEVEL is any combination of the view's key columns (e.g. ST_CD+DIVISION+SSN). The page sends
   a list of them (q.psf_levels = 'ST_CD;ST_CD,DIVISION,SSN', ';' between levels) and marks one
   as the ALGO PARENT (q.algo_parent = 'ST_CD'). Default: one level, Store, as parent = the
   page as it was.
     - the PARENT drives the ST_* columns: <P> GP PSF, SSN ACH%, both CONT %s, ALGO weight and
       INITIAL AUTO CONT% are worked out inside the parent group (it was always the store).
     - every OTHER level adds one '<L> GP PSF' column = Σ GM-V ÷ days ÷ Σ REV AREA over the level.
   A level is read against the rows on screen (Group by): a column of it that is not in the
   grouping cannot split a row, so it is dropped (reads (all)); no column left = all rows.
   Decided with the user: the rows are rolled up to the Group by FIRST and SC / ACH / ALGO are
   worked out on those rows (they used to be worked out per store × MAJ_CAT × SSN × RNG_SEG and
   added up). */
const LV_SHORT = { ST_CD: 'ST', ST_NM: 'ST NM', ST_OP_DT: 'OP DT', SEGMENT: 'SEG', DIVISION: 'DIV',
                   SUB_DIVISION: 'SUB DIV', MAJ_CAT: 'MJ', SSN: 'SSN', RNG_SEG: 'RNG' };
const MAX_LEVELS = 8;
const normLevel = s => {
  const want = new Set(String(s || '').split(',').map(x => x.trim().toUpperCase()));
  return VIEW_DIMS.filter(d => want.has(d));
};
function parseLevels(q, gb) {
  const req = [];
  for (const part of String(q.psf_levels ?? 'ST_CD').split(';')) {
    const lv = normLevel(part);
    if (lv.length && !req.some(r => r.join() === lv.join())) req.push(lv);
  }
  if (!req.length) req.push(['ST_CD']);
  const want = normLevel(q.algo_parent ?? req[0].join(','));
  const preq = req.find(r => r.join() === want.join()) || req[0];
  const eff = lv => lv.filter(d => gb.includes(d));
  const id = lv => (lv.length ? lv.join('_') : 'ALL');
  const label = lv => (lv.length ? lv.map(d => LV_SHORT[d]).join('-') : 'ALL');
  const parent = { dims: eff(preq), asked: preq };
  parent.label = label(parent.dims);
  const extra = [];
  for (const r of req.slice(0, MAX_LEVELS)) {
    if (r === preq) continue;
    const dims = eff(r);
    const key = `LV_${id(dims)}`;
    if (dims.join() === parent.dims.join() || extra.some(e => e.key === key)) continue;
    extra.push({ dims, asked: r, key, label: label(dims) });
  }
  return { parent, extra };
}
/* The measures of one view: MEASURES with the parent's name in the ST_* labels (Store -> the
   labels as they always were), plus one GP PSF column per extra level after ST GP PSF. */
function measuresFor(q) {
  const { parent: P, extra } = parseLevels(q, parseGroupBy(q));
  const out = [];
  for (const m of MEASURES) {
    const label = {
      ST_GP_PSF: `${P.label} GP PSF`,
      ST_STK_CONT: `${P.label}-SSN_STOCK_V_CONT %`,
      ST_SALE_CONT: `${P.label}-SSN_SALE_V_CONT%`,
    }[m.key] || m.label;
    out.push({ ...m, label });
    if (m.key === 'ST_GP_PSF') {
      for (const L of extra) {
        out.push({ key: `${L.key}_GP_PSF`, label: `${L.label} GP PSF`, dp: 1, level: L.dims,
                   ratio: { num: `${L.key}_GM_V`, den: `${L.key}_REV_AREA` }, foot: { num: 'GM_V', den: 'REV_AREA' } });
      }
    }
  }
  return out;
}

/* ALGO (ARS algo.py, gr = 1) from a share SC and an achievement ACH, in % points. */
const algoSql = (sc, ach) => `LEAST(${sc} * IFF(${sc} < 0.05, 5, 3), GREATEST(${sc} * ${ach}, ${sc} * 0.5, 0)) * 100`;
/* One row per Group by key × period:
     r  the run's stored rows + names / hierarchy, IN_S = matches the quick search
     g  rolled up to the Group by: F_<col> = every row's sum (for parent / level totals),
        <col> = the matching rows' sum (what the row shows), HIT = any row matched
     w  parent totals (ST_*) and each level's GM-V / REV AREA over its partition, from F_
     a  SC / ACH / ALGO on the shown row; F_ALGO on the full row -> ST_ALGO = Σ inside the parent */
function sourceSql(runId, q, gb) {
  const { parent: P, extra } = parseLevels(q, gb);
  const over = dims => `OVER (PARTITION BY ${[...dims, 'MON'].join(', ')})`;
  const r = `(SELECT t.*, sn.ST_NM, sn.ST_OP_DT, mh.SEGMENT, mh.DIVISION, mh.SUB_DIVISION, ${searchCond(q)} AS IN_S
                FROM ${T_RES} t LEFT JOIN ${ST_NAMES} sn ON sn.ST_CD = t.ST_CD
                                LEFT JOIN ${MAJ_HIER} mh ON mh.MAJ_CAT = t.MAJ_CAT
               WHERE t.RUN_ID = ${Number(runId)})`;
  const g = `(SELECT ${VIEW_DIMS.map(d => (gb.includes(d) ? d : `'${ALL}' AS ${d}`)).join(', ')}, MON,
                     ${STORED.map(c => `SUM(${c}) AS F_${c}, SUM(IFF(IN_S, ${c}, NULL)) AS ${c}`).join(',\n                     ')},
                     MAX(IFF(IN_S, 1, 0)) AS HIT
                FROM ${r} GROUP BY ${[...gb, 'MON'].join(', ')})`;
  const w = `(SELECT g.*, ${ST_TOT.map(c => `SUM(F_${c}) ${over(P.dims)} AS ST_${c}`).join(', ')},
                     SUM(IFF(F_SALE_V > 0, F_SALE_V, 0)) ${over(P.dims)} AS ST_SALE_VP
                     ${extra.map(L => `, SUM(F_GM_V) ${over(L.dims)} AS ${L.key}_GM_V, SUM(F_REV_AREA) ${over(L.dims)} AS ${L.key}_REV_AREA`).join('')}
                FROM ${g} g)`;
  const share = pre => `IFF(NVL(${pre}SALE_V, 0) > 0, DIV0(${pre}SALE_V, ST_SALE_VP), 0)`;
  const ach = pre => `DIV0(GREATEST(NVL(DIV0(${pre}GM_V, ${pre}REV_AREA), 0), 0), GREATEST(NVL(DIV0(ST_GM_V, ST_REV_AREA), 0), 0))`;
  const a = `(SELECT w.*, ${algoSql(share(''), ach(''))} AS ALGO, ${algoSql(share('F_'), ach('F_'))} AS F_ALGO FROM ${w} w)`;
  return `SELECT ${VIEW_DIMS.join(', ')}, MON, ${STORED.join(', ')}, ALGO,
                 ${ST_TOT.map(c => `ST_${c}`).join(', ')}, SUM(F_ALGO) ${over(P.dims)} AS ST_ALGO
                 ${extra.map(L => `, ${L.key}_GM_V, ${L.key}_REV_AREA`).join('')}
            FROM ${a} a
         QUALIFY HIT = 1`;
}
/* DOWN layout: one row per ST x MAJ x SSN x RNG_SEG x PERIOD (the RANGE row, PERIOD = TOTAL,
   last for each key), the measures as plain columns; ratios from the row's own parts. */
function downSelect(days, on, ms) {
  // Empty cells read 0, as in the Across view (user, 2026-11-04).
  return ms.map(m => (m.ratio
    ? `NVL(${ratioSql(m, m.ratio.num, m.ratio.den, daysCase(days, 'MON'))}, 0) AS ${m.key}`
    : `NVL(${shown(m, m.key, on)}, 0) AS ${m.key}`)).join(', ');
}
// 'TOTAL' sorts after every 'YYYY-MM[-DD]', so each key's range row closes its group.
const DIM_LIST = VIEW_DIMS.join(', ');
const DOWN_ORDER = `${DIM_LIST}, PERIOD`;
/* The period blocks a view carries. RANGE ('Range avg only', user 2026-10-27) is the Across
   view with no month / day blocks — just the RANGE AVG block. */
const isRange = q => String(q.layout || '') === 'range';
const periodsOf = (job, q) => (isRange(q) ? [] : job.months);

function viewInner(job, q) {
  const days = gpDays(job, q);
  const src = `(${sourceSql(job.runId, q, parseGroupBy(q))}) s`;
  const on = unitsOn(q);
  const ms = measuresFor(q);
  return String(q.layout || '') === 'down'
    ? `SELECT ${DIM_LIST}, MON AS PERIOD, ${downSelect(days, on, ms)} FROM ${src}`
    : `SELECT ${DIM_LIST}, ${wideSelect(periodsOf(job, q), days, on, ms)} FROM ${src} GROUP BY ${DIM_LIST}`;
}
/* Every column the view can carry, and whether it is text. */
function viewCols(job, q) {
  const down = String(q.layout || '') === 'down';
  const m = new Map(VIEW_DIMS.map(d => [d, true]));
  const ms = measuresFor(q);
  if (down) { m.set('PERIOD', true); ms.forEach(x => m.set(x.key, false)); }
  else for (const mo of [...periodsOf(job, q), TOTAL]) ms.forEach(x => m.set(`${mo}|${x.key}`, false));
  return m;
}
/* WHERE over the view for the header filters, skipping `except` (a column's own list). */
function filterWhere(job, q, except) {
  let f = {};
  try { f = JSON.parse(q.filters || '{}') || {}; } catch (_) { f = {}; }
  const cols = viewCols(job, q);
  const parts = [];
  for (const [col, vals] of Object.entries(f)) {
    if (col === except || !cols.has(col) || !Array.isArray(vals) || !vals.length) continue;
    const isText = cols.get(col);
    const blank = vals.some(v => v == null || v === '' || v === '(blank)');
    const rest = vals.filter(v => !(v == null || v === '' || v === '(blank)')).slice(0, 2000);
    const ors = [];
    if (rest.length) {
      if (isText) ors.push(`${qid(col)} IN (${rest.map(v => `'${esc(String(v))}'`).join(',')})`);
      else {
        const nums = rest.map(Number).filter(Number.isFinite);
        if (nums.length) ors.push(`ROUND(${qid(col)}, 4) IN (${nums.map(n => String(Math.round(n * 1e4) / 1e4)).join(',')})`);
      }
    }
    if (blank) ors.push(`${qid(col)} IS NULL`);
    if (ors.length) parts.push(`(${ors.join(' OR ')})`);
  }
  return parts.length ? `WHERE ${parts.join(' AND ')}` : '';
}
function viewOrder(job, q) {
  const down = String(q.layout || '') === 'down';
  const base = down ? DOWN_ORDER : DIM_LIST;
  const dir = String(q.dir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  return viewCols(job, q).has(q.sort) ? `${qid(q.sort)} ${dir} NULLS LAST, ${base}` : base;
}

/* The Σ row's SELECT list over the view (grid and Save share it). Across = every block's column
   summed over the filtered rows; Down = the RANGE rows summed. Ratios re-worked from the sums. */
function totalsSql(job, q) {
  const down = String(q.layout || '') === 'down';
  const sumCol = (alias) => `SUM(${qid(alias)})`;
  const days = gpDays(job, q);
  const ratioOf = (m, pre, mo, cond = '') => {
    const raw = k => (DIV[k] && unitsOn(q) ? ` * ${DIV[k]}` : '');   // undo the display divisor
    const a = k => `(${cond ? `SUM(IFF(${cond}, ${qid(pre + k)}, NULL))` : sumCol(pre + k)}${raw(k)})`;
    const r = m.foot || m.ratio;
    return ratioSql(m, a(r.num), a(r.den), days?.[mo]);
  };
  const ms = measuresFor(q);
  return down
    ? ms.map(m => `${m.noFoot ? 'NULL' : m.ratio ? ratioOf(m, '', TOTAL, `PERIOD = '${TOTAL}'`) : `SUM(IFF(PERIOD = '${TOTAL}', ${m.key}, NULL))`} AS ${m.key}`).join(', ')
    : [...periodsOf(job, q), TOTAL].flatMap(mo => ms.map(m =>
        `${m.noFoot ? 'NULL' : m.ratio ? ratioOf(m, `${mo}|`, mo) : sumCol(`${mo}|${m.key}`)} AS ${qid(`${mo}|${m.key}`)}`)).join(', ');
}

router.get('/month-ss/data', PERM, asyncHandler(async (req, res) => {
  const job = runOf(req);
  if (!job) return res.status(404).json({ error: 'That run has expired — press Run again.' });
  const q = req.query;
  const down = String(q.layout || '') === 'down';
  const page  = Math.max(1, parseInt(q.page, 10) || 1);
  const limit = Math.min(PAGE_MAX, Math.max(1, parseInt(q.limit, 10) || 100));
  const view = `(${viewInner(job, q)}) w ${filterWhere(job, q)}`;
  /* Footer: Across = every block's column summed over the filtered rows; Down = the
     RANGE rows summed (adding every period's stock together would mean nothing).
     GM % and GP PSF are re-worked from those sums. */
  const days = gpDays(job, q);
  const totSql = totalsSql(job, q);
  const [cnt, rows, tot] = await Promise.all([
    sf.queryOne(`SELECT COUNT(*) AS N FROM ${view}`, {}, { timeout: 300 }),
    sf.query(`SELECT * FROM ${view} ORDER BY ${viewOrder(job, q)} LIMIT ${limit} OFFSET ${(page - 1) * limit}`, {}, { timeout: 300 }),
    sf.queryOne(`SELECT ${totSql} FROM ${view}`, {}, { timeout: 300 }),
  ]);
  res.json({ layout: down ? 'down' : isRange(q) ? 'range' : 'across', group_by: parseGroupBy(q), data: rows, totals: tot,
             total: Number(cnt?.N || 0), page, limit, months: periodsOf(job, q), measures: measuresFor(q), run: job, gp_days: days,
             levels: parseLevels(q, parseGroupBy(q)) });
}));

/* Values for one header filter's tick list: the column's distinct values in the view,
   narrowed by every OTHER column's filter (so a filter can always be widened again). */
router.get('/month-ss/values', PERM, asyncHandler(async (req, res) => {
  const job = runOf(req);
  if (!job) return res.status(404).json({ error: 'That run has expired — press Run again.' });
  const q = req.query;
  const col = String(q.col || '');
  if (!viewCols(job, q).has(col)) return res.status(400).json({ error: `Unknown column ${col}` });
  const fw = filterWhere(job, q, col);
  const s = String(q.q ?? q.search_values ?? '').trim();
  const like = s ? `${fw ? ' AND' : 'WHERE'} TO_VARCHAR(${qid(col)}) ILIKE '%${esc(s, 100)}%'` : '';
  const rows = await sf.query(`SELECT DISTINCT ${qid(col)} AS V FROM (${viewInner(job, q)}) w ${fw}${like}
                                ORDER BY 1 NULLS FIRST LIMIT 501`, {}, { timeout: 300 });
  res.json({ values: rows.slice(0, 500).map(r => (r.V == null ? '' : String(r.V))), capped: rows.length > 500 });
}));

router.get('/month-ss/info', PERM, asyncHandler(async (_req, res) => {
  res.json({ columns: COLUMN_DOCS, measures: MEASURES, tags: TAGS,
             sources: { PRODUCT_MASTER, STORE_MASTER, VBRP, ET_STOCK, RESULT: T_RES, WAREHOUSE: LOAD_WH } });
}));

/* Pick-lists for the optional filters (user, 2026-11-03): Store = the Store Master page
   (SLV_DIM_STORE); MAJ_CAT / SSN / Segment / Division / Sub division = the Product Master page
   (SLV_DIM_PRODUCT); RNG SEG = the range segments its MAJ_CATs' articles carry. The same tables
   the Run computes from, so a dropdown only offers values a Run can return. Blank / NA never listed. */
router.get('/month-ss/options', PERM, asyncHandler(async (_req, res) => {
  const ok = c => `NULLIF(${c}, '') IS NOT NULL AND UPPER(${c}) <> 'NA'`;
  const [stores, prod] = await Promise.all([
    sf.query(`SELECT DISTINCT TRIM(ST_CD) AS V FROM ${DIM_STORE} WHERE NULLIF(TRIM(ST_CD), '') IS NOT NULL ORDER BY 1`),
    sf.queryOne(`
      WITH d AS (SELECT * FROM ${DIM_PROD_MASTER} WHERE SSN <> 'NA'),
      art AS (
        SELECT UPPER(TRIM(MAJOR_CATEGORY_DESCRIPTION)) AS MK, TRIM(RANGE_SEGMENT) AS RNG_SEG
          FROM ${PRODUCT_MASTER}
        QUALIFY ROW_NUMBER() OVER (PARTITION BY TRY_TO_NUMBER(ARTICLE_NUMBER)
                                   ORDER BY ARTICLE_CREATION_DATE DESC NULLS LAST) = 1
            AND (ARTICLE_TYPE IN (${ART_TYPES.map(t => `'${t}'`).join(',')}) OR (TRIM(ARTICLE_TYPE) = '1233' AND UPPER(TRIM(SEGMENT)) = 'GM'))),
      pm AS (SELECT d.MAJ_CAT, d.SSN, d.SEG, d.DIV AS DIVN, d.SUB_DIV AS SUBD, r.RNG_SEG
               FROM d LEFT JOIN (SELECT DISTINCT MK, RNG_SEG FROM art) r ON r.MK = d.MK)
      SELECT ARRAY_UNIQUE_AGG(IFF(${ok('MAJ_CAT')}, MAJ_CAT, NULL)) AS MAJ_CAT,
             ARRAY_UNIQUE_AGG(SSN) AS SSN,
             ARRAY_UNIQUE_AGG(IFF(${ok('RNG_SEG')}, RNG_SEG, NULL)) AS RNG_SEG,
             ARRAY_UNIQUE_AGG(IFF(${ok('SEG')}, SEG, NULL)) AS SEGMENT,
             ARRAY_UNIQUE_AGG(IFF(${ok('DIVN')}, DIVN, NULL)) AS DIVISION,
             ARRAY_UNIQUE_AGG(IFF(${ok('SUBD')}, SUBD, NULL)) AS SUB_DIVISION
        FROM pm`, {}, { timeout: 300 }),
  ]);
  const list = v => (typeof v === 'string' ? JSON.parse(v) : v || []).filter(Boolean).sort();
  res.json({ ST_CD: stores.map(r => r.V).filter(Boolean),
             MAJ_CAT: list(prod?.MAJ_CAT), SSN: list(prod?.SSN), RNG_SEG: list(prod?.RNG_SEG),
             SEGMENT: list(prod?.SEGMENT), DIVISION: list(prod?.DIVISION), SUB_DIVISION: list(prod?.SUB_DIVISION) });
}));

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
/* A % measure goes to Excel as a fraction under '0.0%' (user, 2026-10-30: "in export show in
   percentage"), so the cell is a real percentage, not 33.8 that reads as a plain number. */
const xlVal = (m, v) => (v == null ? null : m.pct ? Number(v) / 100 : Number(v));
const xlFmt = (m, on) => (m.pct ? '0.0%' : m.div && on ? '#,##0.00' : null);
const pctFormat = (row, firstCol, meas, on = true) => {
  meas.forEach((m, i) => { const nf = xlFmt(m, on); if (nf) row.getCell(firstCol + i).numFmt = nf; });
};
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const monLabel = (mon, run) => {
  if (mon === TOTAL) {
    return run.grain === 'day' ? `RANGE AVG per day ${run.from}..${run.to}` : `RANGE AVG per month ${run.from}..${run.to}`;
  }
  if (mon.length === 10) {          // a day: 01-Oct-26 (Thu)
    const dd = new Date(`${mon}T00:00:00Z`);
    return `${mon.slice(8)}-${dd.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' })}-${mon.slice(2, 4)} (${DOW[dd.getUTCDay()]})`;
  }
  const d = new Date(`${mon}-01T00:00:00Z`);
  const lbl = d.toLocaleString('en-US', { month: 'short', year: '2-digit', timeZone: 'UTC' }).replace(' ', '-');
  const now = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 7);
  return mon === now ? `${lbl} (MTD)` : lbl;
};

/* Excel heading + width of each key column. */
const XL_DIM = {
  ST_CD: { key: 'ST_CD', head: 'STORE', w: 9 }, ST_NM: { key: 'ST_NM', head: 'STORE NAME', w: 24 },
  ST_OP_DT: { key: 'ST_OP_DT', head: 'OPENING DATE', w: 12 }, SEGMENT: { key: 'SEGMENT', head: 'SEGMENT', w: 8 },
  DIVISION: { key: 'DIVISION', head: 'DIVISION', w: 14 }, SUB_DIVISION: { key: 'SUB_DIVISION', head: 'SUB DIVISION', w: 12 },
  MAJ_CAT: { key: 'MAJ_CAT', head: 'MAJ CAT', w: 26 }, SSN: { key: 'SSN', head: 'SSN', w: 7 }, RNG_SEG: { key: 'RNG_SEG', head: 'RNG SEG', w: 8 },
};

router.get('/month-ss/export', PERM, asyncHandler(async (req, res) => {
  const job = runOf(req);
  if (!job) return res.status(404).json({ error: 'That run has expired — press Run again.' });
  const down = String(req.query.layout || '') === 'down';
  // Days across at all stores past a month would be hundreds of millions of cells.
  if (!down && !isRange(req.query) && job.grain === 'day' && job.months.length > ACROSS_XLSX_DAYS && !(job.filters?.ST_CD || []).length) {
    return res.status(400).json({ error: `Days across for ${job.months.length} days at all stores is too big for Excel. `
      + `Switch to Days down (any range exports), or Run with a Store filter.` });
  }
  const blocks = [...periodsOf(job, req.query), TOTAL];
  const MEAS = measuresFor(req.query);
  /* Key columns: only the ones in the grouping, as on screen (user, 2026-11-03: "in key show
     only those column when grouping"). No grouping = all of them. */
  const keys = parseGroupBy(req.query).map(k => XL_DIM[k]);
  const nk = keys.length;
  const fname = `nat_${job.grain === 'day' ? 'day' : 'month'}_sale_stock_${job.from}_to_${job.to}${down ? '_down' : isRange(req.query) ? '_range_avg' : ''}.xlsx`;
  let n = 0;
  if (down) {
    try {
      const ExcelJS = require('exceljs');
      res.setHeader('Content-Type', XLSX_MIME);
      res.setHeader('Content-Disposition', `attachment; filename="${fname}"`);
      res.setHeader('Cache-Control', 'no-store');
      const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: res, useStyles: true });
      const ws = wb.addWorksheet('Sale & Stock', { views: [{ state: 'frozen', xSplit: nk + 1, ySplit: 1 }] });
      ws.columns = [...keys.map(k => ({ width: k.w })), { width: 24 }, ...MEAS.map(() => ({ width: 12 }))];
      const h = ws.addRow([...keys.map(k => k.head), job.grain === 'day' ? 'DAY' : 'MONTH', ...MEAS.map(m => m.label)]);
      h.font = { bold: true }; h.commit();
      n = await sf.stream(`SELECT * FROM (${viewInner(job, req.query)}) w ${filterWhere(job, req.query)}
                            ORDER BY ${viewOrder(job, req.query)}`, {},
        row => {
          const r = ws.addRow([...keys.map(k => row[k.key]), monLabel(row.PERIOD, job),
                               ...MEAS.map(m => xlVal(m, row[m.key]))]);
          pctFormat(r, nk + 2, MEAS, unitsOn(req.query));
          r.commit();
        }, { timeout: 1800 });
      await ws.commit();
      await wb.commit();
      console.log(`[aks-nat-mss export] run=${job.runId} down ${n} rows`);
    } catch (err) {
      console.error('[aks-nat-mss export] error:', err.message);
      if (!res.headersSent) res.status(500).json({ error: 'Export failed: ' + err.message });
      else res.end();
    }
    return;
  }
  try {
    const ExcelJS = require('exceljs');
    res.setHeader('Content-Type', XLSX_MIME);
    res.setHeader('Content-Disposition', `attachment; filename="${fname}"`);
    res.setHeader('Cache-Control', 'no-store');
    const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: res, useStyles: true });
    /* Views in the addWorksheet options — ws.views afterwards is lost in the streaming writer. */
    const ws = wb.addWorksheet('Month Sale & Stock', { views: [{ state: 'frozen', xSplit: nk, ySplit: 2 }] });
    ws.columns = [
      ...keys.map(k => ({ key: k.key, width: k.w })),
      ...blocks.flatMap(mo => MEAS.map(m => ({ key: `${mo}|${m.key}`, width: 12 }))),
    ];
    const band = keys.map(() => '');
    const head = keys.map(k => k.head);
    for (const mo of blocks) for (const m of MEAS) { band.push(monLabel(mo, job)); head.push(m.label); }
    const r1 = ws.addRow(band); r1.font = { bold: true }; r1.commit();
    const r2 = ws.addRow(head); r2.font = { bold: true }; r2.commit();

    n = await sf.stream(`SELECT * FROM (${viewInner(job, req.query)}) w ${filterWhere(job, req.query)}
                          ORDER BY ${viewOrder(job, req.query)}`, {},
      row => {
        const out = keys.map(k => row[k.key]);
        for (const mo of blocks) for (const m of MEAS) out.push(xlVal(m, row[`${mo}|${m.key}`]));
        const r = ws.addRow(out);
        blocks.forEach((_, b) => pctFormat(r, nk + 1 + b * MEAS.length, MEAS, unitsOn(req.query)));
        r.commit();
      }, { timeout: 1800 });
    await ws.commit();
    await wb.commit();
    console.log(`[aks-nat-mss export] run=${job.runId} ${n} rows`);
  } catch (err) {
    console.error('[aks-nat-mss export] error:', err.message);
    if (!res.headersSent) res.status(500).json({ error: 'Export failed: ' + err.message });
    else res.end();
  }
}));

/* ── SAVED RESULTS (user, 2026-11-03) ─────────────────────────────────────────
   "when click on run and then group by or selection of column only that to save the result,
   create new tab where showing saved result". Decided with the user:
     - a FROZEN SNAPSHOT: the rows exactly as on screen at save time — same Group by, layout,
       K/L, header filters, search and sort, and ONLY the visible columns in their order. The
       numbers never move afterwards (masters or sales changing do not touch it).
     - shown on its own page, Month S&S Saved; everyone with the page's permission sees every
       saved result; only the person who saved it (or an admin) may delete it.
   Storage: one header row in NAT_MSS_SAVED, the rows in NAT_MSS_SAVED_ROWS as one VARIANT
   object per row ({column key: value}), RN = the on-screen order. */
const T_SAVED      = `${sf.SCHEMA.SILVER}.NAT_MSS_SAVED`;
const T_SAVED_ROWS = `${sf.SCHEMA.SILVER}.NAT_MSS_SAVED_ROWS`;
const SAVE_MAX_ROWS = 1000000;
const isAdmin = req => !!(req.user && (req.user.is_admin || (req.user.permissions || []).includes('*')));

let _savedReady = false;
async function ensureSavedTables() {
  if (_savedReady) return;
  await sf.query(`
    CREATE TABLE IF NOT EXISTS ${T_SAVED} (
      SAVE_ID NUMBER(38,0), NAME VARCHAR(200), CREATED_BY VARCHAR(200), CREATED_AT TIMESTAMP_NTZ,
      GRAIN VARCHAR(10), FROM_P VARCHAR(10), TO_P VARCHAR(10), LAYOUT VARCHAR(10), GROUP_BY VARCHAR(500),
      UNITS BOOLEAN, GP_DAY BOOLEAN, SEARCH VARCHAR(200), RUN_FILTERS VARIANT, VIEW_FILTERS VARIANT,
      COLUMNS VARIANT, PERIOD_LABELS VARIANT, TOTALS VARIANT, ROWS_N NUMBER(38,0)
    ) COMMENT = 'NAT Model > Month S&S Saved: one row per saved result (natModelMonthSS.js).'`);
  // PSF levels / ALGO parent the result was saved with (user, 2026-11-04).
  await sf.query(`ALTER TABLE ${T_SAVED} ADD COLUMN IF NOT EXISTS PSF_LEVELS VARCHAR(1000)`);
  await sf.query(`ALTER TABLE ${T_SAVED} ADD COLUMN IF NOT EXISTS ALGO_PARENT VARCHAR(500)`);
  await sf.query(`
    CREATE TABLE IF NOT EXISTS ${T_SAVED_ROWS} (
      SAVE_ID NUMBER(38,0), RN NUMBER(38,0), DATA VARIANT
    ) CLUSTER BY (SAVE_ID)
      COMMENT = 'NAT Model > Month S&S Saved: the frozen rows of each saved result, one VARIANT object per row.'`);
  _savedReady = true;
}

/* A saved column: only keys the view carries; label / group / format as the page showed them. */
function cleanColumns(job, q, cols) {
  const known = viewCols(job, q);
  const out = [];
  for (const c of Array.isArray(cols) ? cols : []) {
    const key = String(c?.key || '');
    if (!known.has(key) || out.some(o => o.key === key)) continue;
    out.push({ key, text: known.get(key), label: String(c.label || key).slice(0, 100),
               group: String(c.group || '').slice(0, 120), dp: Number.isFinite(c.dp) ? c.dp : 0,
               pct: !!c.pct, div: !!c.div, amber: !!c.amber });
  }
  return out;
}

router.post('/month-ss/save', PERM, asyncHandler(async (req, res) => {
  const b = req.body || {};
  const job = runOf({ query: { run: b.run } });
  if (!job) return res.status(404).json({ error: 'That run has expired — press Run again, then Save.' });
  const name = String(b.name || '').trim().slice(0, 200);
  if (!name) return res.status(400).json({ error: 'Give the saved result a name.' });
  // The view exactly as on screen.
  const q = {
    layout: String(b.layout || 'range'), group_by: String(b.group_by || ''), units: b.units === false ? '0' : '1',
    gp_day: b.gp_day ? '1' : '', search: String(b.search || ''), sort: String(b.sort || ''), dir: String(b.dir || ''),
    filters: typeof b.filters === 'string' ? b.filters : JSON.stringify(b.filters || {}),
    psf_levels: String(b.psf_levels ?? 'ST_CD'), algo_parent: String(b.algo_parent ?? ''),
  };
  if (!q.algo_parent) delete q.algo_parent;
  const cols = cleanColumns(job, q, b.columns);
  if (!cols.length) return res.status(400).json({ error: 'No columns to save — show at least one column.' });
  await ensureSavedTables();
  const view = `(${viewInner(job, q)}) w ${filterWhere(job, q)}`;
  const cnt = await sf.queryOne(`SELECT COUNT(*) AS N FROM ${view}`, {}, { timeout: 300 });
  const n = Number(cnt?.N || 0);
  if (!n) return res.status(400).json({ error: 'Nothing to save — the view has no rows.' });
  if (n > SAVE_MAX_ROWS) {
    return res.status(400).json({ error: `${n.toLocaleString('en-IN')} rows — the limit for a saved result is ${SAVE_MAX_ROWS.toLocaleString('en-IN')}. Group the rows (Group by) or filter, then Save.` });
  }
  const tot = await sf.queryOne(`SELECT ${totalsSql(job, q)} FROM ${view}`, {}, { timeout: 300 });
  const totals = Object.fromEntries(cols.filter(c => !c.text && tot && tot[c.key] != null).map(c => [c.key, Number(tot[c.key])]));
  const periodLabels = q.layout === 'down'
    ? Object.fromEntries([...job.months, TOTAL].map(mo => [mo, mo === TOTAL
      ? (job.grain === 'day' ? 'RANGE AVG / day' : 'RANGE AVG / month') : monLabel(mo, job)]))
    : {};
  const saveId = Date.now();
  const obj = cols.map(c => `'${esc(c.key)}', ${qid(c.key)}`).join(', ');
  await sf.query(`INSERT INTO ${T_SAVED_ROWS} (SAVE_ID, RN, DATA)
                  SELECT ${saveId}, ROW_NUMBER() OVER (ORDER BY ${viewOrder(job, q)}), OBJECT_CONSTRUCT_KEEP_NULL(${obj})
                    FROM ${view}`, {}, { warehouse: LOAD_WH, timeout: RUN_TIMEOUT_S });
  await sf.query(`INSERT INTO ${T_SAVED} (SAVE_ID, NAME, CREATED_BY, CREATED_AT, GRAIN, FROM_P, TO_P, LAYOUT, GROUP_BY,
                                          UNITS, GP_DAY, SEARCH, RUN_FILTERS, VIEW_FILTERS, COLUMNS, PERIOD_LABELS, TOTALS, ROWS_N,
                                          PSF_LEVELS, ALGO_PARENT)
                  SELECT @id, @name, @by, CONVERT_TIMEZONE('UTC', 'Asia/Kolkata', CURRENT_TIMESTAMP())::TIMESTAMP_NTZ,
                         @grain, @fromp, @top, @layout, @gb, @units, @gpday, @search,
                         PARSE_JSON(@rf), PARSE_JSON(@vf), PARSE_JSON(@cols), PARSE_JSON(@pl), PARSE_JSON(@tot), @n,
                         @lvls, @lvp`,
    { id: saveId, name, by: actor(req), grain: job.grain, fromp: job.from, top: job.to, layout: q.layout,
      gb: parseGroupBy(q).length === VIEW_DIMS.length ? '' : parseGroupBy(q).join(','),
      units: q.units !== '0', gpday: q.gp_day === '1', search: q.search,
      rf: JSON.stringify(job.filters || {}), vf: q.filters, cols: JSON.stringify(cols),
      pl: JSON.stringify(periodLabels), tot: JSON.stringify(totals), n,
      lvls: q.psf_levels, lvp: parseLevels(q, parseGroupBy(q)).parent.asked.join(',') });
  console.log(`[aks-nat-mss save] id=${saveId} "${name}" run=${job.runId} ${n} rows ${cols.length} cols by ${actor(req)}`);
  res.json({ saveId, name, rows: n });
}));

const parseV = v => (v == null ? null : typeof v === 'string' ? JSON.parse(v) : v);
const savedHead = r => ({
  saveId: Number(r.SAVE_ID), name: r.NAME, by: r.CREATED_BY, at: r.CREATED_AT, grain: r.GRAIN,
  from: r.FROM_P, to: r.TO_P, layout: r.LAYOUT, groupBy: r.GROUP_BY ? String(r.GROUP_BY).split(',') : [],
  units: !!r.UNITS, gpDay: !!r.GP_DAY, search: r.SEARCH || '', runFilters: parseV(r.RUN_FILTERS) || {},
  viewFilters: parseV(r.VIEW_FILTERS) || {}, rows: Number(r.ROWS_N || 0),
});

router.get('/month-ss/saved', PERM, asyncHandler(async (req, res) => {
  await ensureSavedTables();
  const rows = await sf.query(`SELECT SAVE_ID, NAME, CREATED_BY, CREATED_AT, GRAIN, FROM_P, TO_P, LAYOUT, GROUP_BY, UNITS,
                                      GP_DAY, SEARCH, RUN_FILTERS, VIEW_FILTERS, ROWS_N, ARRAY_SIZE(COLUMNS) AS NCOLS
                                 FROM ${T_SAVED} ORDER BY CREATED_AT DESC LIMIT 500`);
  const me = actor(req);
  res.json({ saved: rows.map(r => ({ ...savedHead(r), cols: Number(r.NCOLS || 0),
                                     canDelete: isAdmin(req) || r.CREATED_BY === me })) });
}));

async function savedOne(id) {
  const r = await sf.queryOne(`SELECT * FROM ${T_SAVED} WHERE SAVE_ID = @id`, { id: Number(id) });
  if (!r) return null;
  return { ...savedHead(r), columns: parseV(r.COLUMNS) || [], periodLabels: parseV(r.PERIOD_LABELS) || {},
           totals: parseV(r.TOTALS) || {} };
}
/* WHERE / ORDER BY over the frozen rows: quick search over the text columns, sort by any column. */
function savedQuery(head, q) {
  const parts = [`SAVE_ID = ${Number(head.saveId)}`];
  const search = String(q.search || '').trim();
  const text = head.columns.filter(c => c.text);
  if (search && text.length) {
    const sv = esc(search, 100);
    parts.push(`(${text.map(c => `DATA['${esc(c.key)}']::VARCHAR ILIKE '%${sv}%'`).join(' OR ')})`);
  }
  const col = head.columns.find(c => c.key === String(q.sort || ''));
  const dir = String(q.dir || '').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  const order = col
    ? `${col.text ? `DATA['${esc(col.key)}']::VARCHAR` : `DATA['${esc(col.key)}']::FLOAT`} ${dir} NULLS LAST, RN`
    : 'RN';
  return { where: parts.join(' AND '), order };
}

router.get('/month-ss/saved/:id', PERM, asyncHandler(async (req, res) => {
  await ensureSavedTables();
  const head = await savedOne(req.params.id);
  if (!head) return res.status(404).json({ error: 'That saved result no longer exists.' });
  const page  = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(PAGE_MAX, Math.max(1, parseInt(req.query.limit, 10) || 100));
  const { where, order } = savedQuery(head, req.query);
  const [cnt, rows] = await Promise.all([
    sf.queryOne(`SELECT COUNT(*) AS N FROM ${T_SAVED_ROWS} WHERE ${where}`, {}, { timeout: 300 }),
    sf.query(`SELECT DATA FROM ${T_SAVED_ROWS} WHERE ${where} ORDER BY ${order} LIMIT ${limit} OFFSET ${(page - 1) * limit}`, {}, { timeout: 300 }),
  ]);
  res.json({ head, data: rows.map(r => parseV(r.DATA)), total: Number(cnt?.N || 0), page, limit });
}));

router.delete('/month-ss/saved/:id', PERM, asyncHandler(async (req, res) => {
  await ensureSavedTables();
  const head = await savedOne(req.params.id);
  if (!head) return res.status(404).json({ error: 'That saved result no longer exists.' });
  if (!isAdmin(req) && head.by !== actor(req)) {
    return res.status(403).json({ error: `Only ${head.by} (who saved it) or an admin can delete this.` });
  }
  await sf.query(`DELETE FROM ${T_SAVED_ROWS} WHERE SAVE_ID = @id`, { id: head.saveId });
  await sf.query(`DELETE FROM ${T_SAVED} WHERE SAVE_ID = @id`, { id: head.saveId });
  console.log(`[aks-nat-mss save] deleted id=${head.saveId} "${head.name}" by ${actor(req)}`);
  res.json({ ok: true });
}));

/* Excel of a saved result: its columns in saved order, the group band above the names, the
   Σ row last; % as real percentages, divided qty / value with 2 places. */
router.get('/month-ss/saved/:id/export', PERM, asyncHandler(async (req, res) => {
  await ensureSavedTables();
  const head = await savedOne(req.params.id);
  if (!head) return res.status(404).json({ error: 'That saved result no longer exists.' });
  const cols = head.columns;
  const safe = String(head.name).replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 60) || 'saved';
  try {
    const ExcelJS = require('exceljs');
    res.setHeader('Content-Type', XLSX_MIME);
    res.setHeader('Content-Disposition', `attachment; filename="nat_mss_saved_${safe}.xlsx"`);
    res.setHeader('Cache-Control', 'no-store');
    const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: res, useStyles: true });
    const nText = cols.filter(c => c.text).length;
    const ws = wb.addWorksheet('Saved', { views: [{ state: 'frozen', xSplit: nText, ySplit: 2 }] });
    ws.columns = cols.map(c => ({ width: c.text ? Math.max(8, Math.min(28, c.label.length + 4)) : 12 }));
    const r1 = ws.addRow(cols.map(c => c.group)); r1.font = { bold: true }; r1.commit();
    const r2 = ws.addRow(cols.map(c => c.label)); r2.font = { bold: true }; r2.commit();
    const cell = (c, v) => (v == null || v === '' ? null : c.text ? (c.key === 'PERIOD' ? (head.periodLabels[v] || v) : v)
      : c.pct ? Number(v) / 100 : Number(v));
    const fmtRow = (r) => cols.forEach((c, i) => {
      const nf = c.pct ? '0.0%' : c.text ? null : c.dp ? `#,##0.${'0'.repeat(c.dp)}` : '#,##0';
      if (nf) r.getCell(i + 1).numFmt = nf;
    });
    const { order } = savedQuery(head, {});
    const n = await sf.stream(`SELECT DATA FROM ${T_SAVED_ROWS} WHERE SAVE_ID = ${head.saveId} ORDER BY ${order}`, {},
      row => { const d = parseV(row.DATA) || {}; const r = ws.addRow(cols.map(c => cell(c, d[c.key]))); fmtRow(r); r.commit(); },
      { timeout: 1800 });
    const t = ws.addRow(cols.map((c, i) => (i === 0 ? 'Σ' : c.text ? null : cell(c, head.totals[c.key]))));
    fmtRow(t); t.font = { bold: true }; t.commit();
    await ws.commit();
    await wb.commit();
    console.log(`[aks-nat-mss saved export] id=${head.saveId} ${n} rows`);
  } catch (err) {
    console.error('[aks-nat-mss saved export] error:', err.message);
    if (!res.headersSent) res.status(500).json({ error: 'Export failed: ' + err.message });
    else res.end();
  }
}));

module.exports = router;
module.exports.buildRunSql = buildRunSql;
