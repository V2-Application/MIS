import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { Package, Loader2, Columns3, Download, ChevronDown, ChevronRight, ArrowUp, ArrowDown,
         Search, RefreshCw, Info, X, SlidersHorizontal, DatabaseZap } from 'lucide-react';
import toast from 'react-hot-toast';
import MisRangeHealth from '../components/MisRangeHealth';
import { getSfVarKpiParams, getSfVarKpiResult, getSfVarKpiSummary, exportSfVarKpi,
         loadSfVarKpiDays, storeSfVarKpiWindows, getSfVarKpiTotals } from '../services/api';
import { pageCan, pageDenyTitle } from '../services/permGate';

/* Snowflake MIS — VARIANT ARTICLE DATA, from the DAY-WISE facts (db-scripts/298).

     DAY_WISE_ST_VAR_SALE    DT x ST_CD x ARTICLE_NUMBER
     DAY_WISE_ST_VAR_STOCK   DT x ST_CD x ARTICLE_NUMBER x KPI(storage location)

   TWO SOURCES FOR SALE, AND THE PAGE SAYS WHICH IT USED.

   COMPUTED (the default shape, db-scripts/298): the window IS the From/To range — sale is summed
   across it, stock is the position at the end of it, and TD/MTD/QTR/YTD are presets that set those
   two dates. Cheap and answers any range, but a window is only right if every DAY inside it is in
   the day-wise fact. Measured 01-Sep-2026: only 30 and 31-Aug carried all stores, so TD read
   correctly and MTD/QTR/YTD read about ten times short.

   STORED (db-scripts/309): the nine windows materialised per ANCHOR DAY straight from VBRP, which
   holds full history. One load for a date and that date's MTD, QTR and YTD are correct with no
   backfill at all. It only covers anchors somebody loaded, so the page uses it when EVERY day in
   the range has it and falls back otherwise — never half and half, which would put two definitions
   of "correct" in one grid. `saleSource` on the response says which ran, and the badge shows it.

   SALE SUMS, STOCK DOES NOT. Adding stock across days would count the same shirt once per day it
   sat there — a stock-DAYS figure, not stock. Stock is taken at each store's latest reported day
   on or before the To date.

   THE BASE IS A UNION. A variant appears if it had EITHER sale in the range or stock at the end of
   it; only ~30% have both, so an inner join would hide the two populations this page exists for:
   holding stock without selling, and sold out. A blank cell means "no row on that side", rendered
   as a dash so it never reads as a measured zero. */

const PAGE_SIZE = 200;
// DT leads: both facts are stored per date, so a row is one DAY for one store x variant.
const KEY_COLS_ARR = ['DT', 'ST_CD', 'ARTICLE_NUMBER', 'GEN_ART_NUMBER', 'GEN_ART_DESC',
                      'COLOR', 'SIZE_1', 'MAJ_CAT', 'SEG'];
const STORE_ATTRS = ['RDC_CD', 'RDC_NM', 'HUB_CD', 'HUB_NM', 'CLUSTER', 'STATE', 'STATUS',
                     'AREA', 'BK_FLD_STATUS'];
// From SILVER.VW_PRODUCT_MASTER, which replaced BRONZE.DIM_PRODUCT as the product master
// (db-scripts/300). SSN is absent because that view carries no season column.
const PROD_ATTRS = ['DIV', 'SUB_DIV', 'MC_CODE', 'MC_DESC', 'MRP', 'REG_SEG', 'ART_TYPE',
                    'ART_STATUS', 'MACRO_MVGR', 'MAIN_MVGR', 'VENDOR_NAME'];
const LOC_FLAG = 'LOC_IN_MASTER';
// Sale arrives as S_<window>__<measure>, one group per window. The page recognises that SHAPE
// rather than listing the measures, so adding a window or a measure server-side needs no change
// here - which is what let the nine windows come back without touching this file's column logic.
// Fallback only. The live set comes from /params (`enrichCols`), so a column added to either
// master appears here without touching this file - STORE_ATTRS and PROD_ATTRS above are just what
// to assume before the first /params reply lands.
const KEY_COLS_FALLBACK = new Set([...KEY_COLS_ARR, LOC_FLAG, ...STORE_ATTRS, ...PROD_ATTRS]);
// Right-aligned like measures but never K/L-scaled: an MRP of 150 must not read as 0.00 L, and a
// store area in square feet is not a value in lakhs.
// Right-aligned like measures but never K/L-scaled: an MRP of 150 must not read as 0.00 L, and a
// store area in square feet is not a value in lakhs. APF, ASP and the reference-group
// numbers join them now that the full master is exposed.
const NUMERIC_ATTRS = new Set(['MRP', 'AREA', 'APF', 'ASP', 'ARTICLE_COST',
                               'REF_GRP_NEW', 'REF_GRP_OLD',
                               'VENDOR_CODE', 'MERGE_VENDOR_CODE', 'LOC_COUNT']);

/* Each entry is rendered only if /params published OPTIONS for it, so a key the server has
   stopped offering costs a dead constant rather than an empty dropdown. The two NEW_* ones come
   from VW_PRODUCT_MASTER since db-scripts/379 - SAP's colour and size rationalisation, joined
   into the view so every page that reads the master spells them the same way. */
const ENRICH_FILTERS = [LOC_FLAG, 'PLANT_TYPE', 'RDC_CD', 'HUB_CD', 'CLUSTER', 'STATE',
                        'BK_FLD_STATUS', 'DIV', 'SUB_DIV', 'REG_SEG', 'ART_TYPE', 'ART_STATUS',
                        'NEW_COLOR_DESC', 'NEW_SIZE_DESC', 'COLOR_CODE', 'NEW_COLOR_CODE',
                        'COLOR_MAP_DATE', 'SIZE_MAP_DATE', 'NOMINATION'];
const LABELS = {
  LOC_IN_MASTER: 'In store master', PLANT_TYPE: 'Plant type',
  RDC_CD: 'RDC', HUB_CD: 'HUB', BK_FLD_STATUS: 'Book-fold',
  SUB_DIV: 'SUB-DIV', REG_SEG: 'RNG SEG', ART_TYPE: 'ART TYPE', MC_CODE: 'MC CODE',
  MC_DESC: 'MC DESC', MACRO_MVGR: 'MACRO MVGR', MAIN_MVGR: 'MAIN MVGR', VENDOR_NAME: 'VENDOR',
  ARTICLE_NUMBER: 'VARIANT ART', GEN_ART_NUMBER: 'GEN ART', GEN_ART_DESC: 'ARTICLE DESC',
  COLOR: 'COLOUR', SIZE_1: 'SIZE',
  // The rationalised pair, off VW_PRODUCT_MASTER (db-scripts/379). Labelled "NEW" rather than
  // just "COLOUR" because both spellings are on the grid at once and the header is the only
  // thing telling them apart - COLOUR is what SAP stamped, NEW COLOUR is what it maps to.
  NEW_COLOR_DESC: 'NEW COLOUR', NEW_SIZE_DESC: 'NEW SIZE',
  COLOR_CODE: 'COLOUR CODE', NEW_COLOR_CODE: 'NEW COLOUR CODE',
  // Dated MAPS, not dated articles - one value on every row. "MAP" is in the header because
  // "COLOUR MAP DATE" beside a colour invites reading it as when the COLOUR changed.
  COLOR_MAP_DATE: 'COLOUR MAP DATE', SIZE_MAP_DATE: 'SIZE MAP DATE',
  // NOMINATED / NON-NOMINATED, off the article-creation portal (see NOM_TBL in sf_var_combined).
  NOMINATION: 'NOMINATED / NON-NOMINATED',
  ART_STATUS: 'ART STATUS', DT: 'DATE', LOC_COUNT: 'LOCATIONS',
  SALE_V: 'Sale V', SALE_Q: 'Sale Q', GM_V: 'GM V', DISCOUNT_V: 'Disc V', SALE_DAYS: 'Sale Days',
  AVG_SALE_V: 'Avg Sale V', AVG_SALE_Q: 'Avg Sale Q', AVG_GM_V: 'Avg GM V',
  SAL_DAYS: 'Sale Days', GM_DAYS: 'GM Days', DATA_DAYS: 'Data Days',
  STOCK_V: 'Stk V', STOCK_Q: 'Stk Q',
};
// Header prefix per window. Must match _WIN_LABELS in the route, or the grid and the CSV disagree.
const WIN_LABELS = {
  TD: 'TD', MTD: 'MTD', QTR: 'QTR', LAST_7DAYS: 'L7D', LAST_4WEEK: 'L4W', YTD: 'YTD',
  LAST_6MONTH: 'L6M', LYSP_SSN: 'LYSP SSN', LYSP_MONTH: 'LYSP MTH', RANGE: 'Range',
};
// What each window means, for the column tooltip. The server owns the actual date arithmetic
// (_window_ranges); this only describes it, so the two cannot silently disagree about numbers.
const WIN_NOTES = {
  TD: "that date itself — this row's own day",
  MTD: 'month to date, the 1st to that date',
  QTR: 'fiscal quarter to date',
  LAST_7DAYS: 'rolling 7 days ending on that date',
  LAST_4WEEK: 'rolling 28 days ending on that date',
  YTD: 'fiscal year to date, from 1 April',
  LAST_6MONTH: 'the six completed months before this one',
  LYSP_SSN: "last year's same quarter",
  LYSP_MONTH: "last year's same month",
  RANGE: 'the From-To range you selected',
};

/* A stock tag whose two columns get their OWN header text instead of the usual
   "<tag> · <measure>". Keyed by tag, then by measure.

   PTL is the case that asked for it: the columns are wanted as PTL_Q and PTL_V, not
   "PTL · Stk Q" / "PTL · Stk V". This renames the HEADER only - the underlying columns
   are still K_PTL__STOCK_Q / K_PTL__STOCK_V, one tag producing its quantity and its
   value exactly like every other tag. Adding literal PTL_Q / PTL_V tags instead would
   have produced four columns, three of them meaningless and all four empty, because the
   loader writes KPI='PTL'.

   CSV exports keep the RAW column names on purpose (see the note by MAX_LIMIT in
   sf_var_combined.py) - a header in a file is the column you can query against, and a
   label map that applied to both is how the screen and the file came to disagree once
   before. So this is deliberately display-only. */
const STOCK_HEAD_OVERRIDE = {
  PTL: { STOCK_Q: 'PTL_Q', STOCK_V: 'PTL_V' },
  // The pick tags, asked for as MSA_Q / MSA_V / GRT_Q / GRT_V — the same display-only rename PTL
  // gets. The columns underneath are still K_MSA__STOCK_Q and friends, which is what the CSV
  // carries and what a saved report names.
  MSA: { STOCK_Q: 'MSA_Q', STOCK_V: 'MSA_V' },
  GRT: { STOCK_Q: 'GRT_Q', STOCK_V: 'GRT_V' },
};
/* MSA PER RDC - MSA_DH24, MSA_DH24_F1, MSA_DH24_G1 and the same for DW01 / DK04 (RDC_PICK_PLANTS in
   sf_var_combined.py): the MSA pick, or the LQB_F1 / LQB_G1 bin tags, held to that one plant.
   Headed "MSA DH24 F1 Q" in the same spirit as MSA_Q above. */
const RDC_PICK_RE = /^MSA_([A-Z0-9]{4})(?:_(F1|G1))?$/;
const rdcPick = (t) => { const m = RDC_PICK_RE.exec(t); return m ? { rdc: m[1], bin: m[2] || '' } : null; };
const rdcPickHead = (t, raw) => {
  const p = rdcPick(t);
  return p && `MSA ${p.rdc}${p.bin ? ` ${p.bin}` : ''} ${raw === 'STOCK_Q' ? 'Q' : 'V'}`;
};
const rdcPickNote = (t, meas) => {
  const { rdc, bin } = rdcPick(t);
  return (bin
    ? `STOCK, ${rdc}'s ${bin} BINS — the LQB_${bin} bin-type tag (LAGP.LPTYP) at ${rdc} only. `
      + (bin === 'G1'
        ? `G1 counts on ANY storage type, so where ${rdc} also keeps G1 bins in its GRT rack (DK04 does) `
          + `this reads MORE than MSA ${rdc} — it is ${rdc}'s whole G1 bin stock, not G1 inside the MSA rack. `
        : `At DH24 and DW01, F1 + G1 sit just under the MSA rack; the rest is bins of neither type. `)
    : `STOCK, THE MSA RACK AT ${rdc} ONLY — the MSA column held to one plant, so the RDCs read side by `
      + 'side. On a store-level row it is filled only on that RDC’s own row; at Article level it is the '
      + 'article’s MSA at that RDC. ')
    + `A slice of LQUA: it overlaps the LQ_* tags, the LQL_* regrouping and the plain ET tags — never `
    + `total it with them. The position at the To date, in ${meas}.`;
};
/* ARTICLE LEVEL - LOC_COUNT is how many locations were rolled into the row. */
const LOC_COUNT = 'LOC_COUNT';

/* THE PLANT-TYPE SPLIT - K_<tag>_<bucket>__<measure>, e.g. K_0099_DC__STOCK_V.

   The server re-projects a stock tag across the network tiers its ST_CD belongs to, read from
   PLANT_TYPE on the FULL store master (AKS_SILVER.SLV_DIM_STORE, all 705 plants - NOT the 666-row
   planning view the rest of this page's store attributes come from, which knows no DCs and no hubs
   at all, so a split built off it would leave the DC column permanently empty).

   THE BUCKETS PARTITION THE TAG. Exactly one is filled on any row - a store row fills STORE and
   leaves DC and HUB blank - and they add back to the plain tag column to the paisa. Verified on
   06-Sep-2026: the five buckets and K_0099__STOCK_V both total Rs 70,31,28,831.44. OTHER and
   UNMAPPED exist to keep that true rather than because anyone wants to read them.

   Which means a SINGLE ROW is the wrong place to read them. They answer "how much of this
   article's 0099 is still sitting at the DC" - a question about a SET of rows - so they earn their
   keep in the subtotal strip, in a filtered view and in the CSV. The PLANT_TYPE column says which
   bucket a given row landed in. */
/* A LITERAL, not read from /params, even though the server publishes the same list there as
   `plantBuckets`. BUCKET_RE below is built at module load, long before the first /params reply
   lands, and the bucket set is a closed design decision rather than data. If the server ever
   gains a bucket, its column still renders - just as plain indigo "0099_NEW - Stk V" instead of
   "0099 - NEW - Stk V" in sky - so the two drifting costs a header, never a number. */
const PLANT_BUCKETS = ['STORE', 'DC', 'HUB', 'OTHER', 'UNMAPPED'];
const PLANT_COL = 'PLANT_TYPE';
// The bucket names are a CLOSED set, anchored at the end of the name, so this cannot mistake a tag
// that happens to contain an underscore - LQ_B05, DH24_PRD, LQL_0001 - for a split column.
const BUCKET_RE = new RegExp(`^K_(.+)_(${PLANT_BUCKETS.join('|')})__(.+)$`);
const splitParts = (c) => {
  const m = BUCKET_RE.exec(c);
  return m ? { tag: m[1], bucket: m[2], meas: m[3] } : null;
};
/* COMPOSITE TAGS - one stock column that is the SUM of several others.

   TOTAL_STORE_STOCK is "everything that is effectively this store's stock": what is physically in
   it (the ET LGORTs), what is in transit to it (0099 at STORES only, never the hub and DC copies),
   and what is packed for it upstream (the DC and hub PRD tags). It is the same definition
   SP_AKS_TRF_STORE_STOCK_FROM_STOCK_DATA uses for TRF-IN opening stock, which is why the members
   are not an arbitrary pick.

   THE MEMBERS ARE MUTUALLY EXCLUSIVE - no member regroups another - which is what makes the sum
   legitimate. The LQ_* / LQL_* families are complete regroupings of LQUA and must NEVER join it.

   IT CAN READ NEGATIVE. The in-transit member is signed and net negative, so a store with small
   other terms can total below zero. That is the data, not a defect.

   WHICH MEMBERS ARE ACTUALLY LOADED comes from /params (`composites`), because a member with no
   rows in the fact contributes zero and looks exactly like a member that contributed zero. The
   header names any that are missing rather than letting the total quietly read short. */
const COMPOSITE_LABELS = { TOTAL_STORE_STOCK: 'Total Store Stock' };
const isComposite = (t) => Object.prototype.hasOwnProperty.call(COMPOSITE_LABELS, t);

/* RULE TAGS - one stock column whose rows are picked by a RULE rather than by a KPI name.

   Every other stock tag reads the SAME KPI on every row. LQ_V02 reads a DIFFERENT one on each -
   the LQUA storage type the row's own store code spells, its last three characters:

       store HD22 -> LQ_D22        store HB05 -> LQ_B05        store U128 -> LQ_128

   WHICH IS WHY IT IS NOT A COMPOSITE. A fixed member list would have to name LQ_V01, and storage
   type V01 is a network-wide type held by 468 locations that collides by coincidence with the
   real store HV01 - listing it would drop the whole network's V01 stock onto every store row. The
   rule tests the row instead, so HV01 contributes its own 822 pcs and nobody else contributes
   anything. Same reason LQ_F01 stays off store HF01: that stock is stamped with a DC's code.

   The name is a tag name, not a real storage type - there is no LGTYP V02 in LQUA. It reads like
   one on purpose, so it sorts and reads beside the LQ_* tags it is drawn from.

   IT IS A SLICE OF LQUA, so it overlaps LQ_*, LQL_* and the plain ET tags exactly as they overlap
   each other. Never add it to another stock column. */
const RULE_LABELS = { LQ_V02: 'LQ_V02' };
const RULE_NOTES = {
  LQ_V02: "STOCK, THE STORE'S OWN LQUA STORAGE TYPE — for each row this reads the LQUA tag its "
    + 'own store code spells: store HD22 reads LQ_D22, HB05 reads LQ_B05, U128 reads LQ_128 — the '
    + 'last three characters of the code. Counted only where the store master types that location '
    + 'as a STORE and its status is not IN-ACT, which is what keeps the two OFFICE plants (RD04, '
    + 'RH01) and the closed stores out. A different KPI per row, so there is no single storage '
    + 'type this column reports and nothing to reconcile it against tag by tag. It is a slice of '
    + 'LQUA and OVERLAPS the LQ_* tags it is drawn from, the LQL_* regrouping of the same rows, '
    + 'and the plain ET tags — never total it with any of them.',
};
const isRule = (t) => Object.prototype.hasOwnProperty.call(RULE_LABELS, t);

/* PICK TAGS — MSA and GRT, one stock column for the SAME RACK AT EVERY DC.

   LQUA names a storage type per site: E<nn> is a DC's MSA rack and G<nn> its GRT rack (E01/G01
   DH24, E03/G03 DW01, E04/G04 DK04). The server matches them BY PATTERN - every LQ_E<nn> is MSA,
   every LQ_G<nn> is GRT - and sums them, so a new RDC's rack is in the column the day it loads,
   with no code change. Each storage type lives at one DC, so the sum is that DC's rack on a store
   row and every DC added once on a grouped row. /params lists the storage types it matched
   (`picks[tag].members`), which the header note shows. See PICK_TAGS in sf_var_combined.py.

   NOT LQB_GRT, which is a similar name for a different thing: the BIN GROUPS whose bins spell GRT.
   They are LQUA slices, so they overlap the LQ_* / LQL_* tags and the plain ET ones exactly as
   those overlap each other - never total one with them. */
const PICK_LABELS = { MSA: 'MSA', GRT: 'GRT' };
const isPick = (t) => Object.prototype.hasOwnProperty.call(PICK_LABELS, t);

const PLANT_NOTES = {
  STORE: 'a selling store',
  DC: 'a distribution centre',
  HUB: 'a hub',
  OTHER: 'a plant the master types as something other than store, DC or hub - NA, PLANT, the '
       + 'offices, and any plant type SAP adds later',
  UNMAPPED: 'a location the store master has no row for at all - closed stores and test plants',
};

/* REFERENCE columns, R__<measure>, from AKS_SILVER.SLV_FCT_DAY_REF - the same table the
   AKASH SIR MODULE > Day Ref Data page browses, so a value here ties back to that page cell
   for cell.

   THEY ARE CATEGORY NUMBERS, NOT ARTICLE NUMBERS. That table's grain is
   CAL_DATE x ST_CD x MAJ_CAT and it has no article column at all, so every variant of the same
   category on the same day carries the SAME figure. They answer "how is this variant's whole
   category doing today, and how did it do a year ago" - never "what did this article do".

   Which means they cannot be totalled down the column: adding them counts the category once per
   variant. The server never subtotals them and the header says so.

   Labels are lifted from the Day Ref Data page's own TABLE_COLS, so the two pages call the same
   number the same thing. */
const REF_LABELS = {
  LYSP_DATE: 'LYSP Date', LYSM_DATE: 'LYSM Date',
  ACT_SALE_Q: 'Act Qty', ACT_SALE_V: 'Act Val', ACT_GM_VAL: 'Act GM',
  ACT_AVG_STK_Q: 'Act Stk Q', ACT_AVG_STK_V: 'Act Stk V',
  LYSP_SALE_Q: 'LYSP Qty', LYSP_SALE_V: 'LYSP Val', LYSP_GM_VAL: 'LYSP GM',
  LYSP_AVG_STK_Q: 'LYSP Stk Q', LYSP_AVG_STK_V: 'LYSP Stk V',
  LYSM_SALE_Q: 'LYSM Qty', LYSM_SALE_V: 'LYSM Val', LYSM_GM_VAL: 'LYSM GM',
  LYSM_AVG_STK_Q: 'LYSM Stk Q', LYSM_AVG_STK_V: 'LYSM Stk V',
  LYSP_DAY_CONTRI: 'Day Contri %',
};
const REF_NOTES = {
  ACT: 'this year, as loaded by the Day Ref ACT SALE run',
  LYSP: "last year's same period — the exact day is in LYSP Date, and the gap is 354-385 days, "
      + 'set per store, never a flat 364',
  LYSM: "last year's same month — the exact day is in LYSM Date",
};

// A stock column is K_<tag>__<measure>; a sale column is S_<window>__<measure>; a category
// reference column is R__<measure>.
//
// Every window is anchored on the row's OWN date - MTD on the 27-Aug row means 1-27 Aug, and on
// the 28-Aug row it means 1-28 Aug. That makes TD the row's own day, and TD THE ONLY WINDOW SAFE
// TO TOTAL down a multi-day column. The rest are cumulative: adding the 27th's MTD to the 28th's
// counts 1-27 Aug twice.
const isStockCol = (c) => c.startsWith('K_') && c.includes('__');
const isSaleCol = (c) => c.startsWith('S_') && c.includes('__');
const isRefCol = (c) => c.startsWith('R__');
/* A__ - the Day Ref ACT measures computed PER ARTICLE, by running the loader proc's own logic
   (SAP_VBRP for sale, ET_STOCK_DATA at LGORT 0001/0006 for stock) and stopping one step before its
   final collapse to MAJ_CAT. Unlike the R__ columns these are this article's OWN numbers and they
   TOTAL - each is the row's own day, the same property that makes TD the one summable window.

   They sit beside the S_TD__ sale columns on purpose. Those read the day-wise fact, which is
   backfilled per date range and can be short; these read the billing document. Where the two
   disagree, that day's day-wise load is incomplete rather than the sale being wrong. */
const isArtCol = (c) => c.startsWith('A__');
/* GRC-TD/MTD/YTD-QTY/VAL and CM..CM+5-DEL-PEND-PO-QTY/VAL - the user's 18 PO / GRC KPIs, read
   from the PO Variant Article tables (BRONZE.ST_VAR_PO_GRC / ST_VAR_PO) with that page's formulas.
   The names ARE the headers. GRC windows are anchored on the row's own date like sale, so only
   GRC-TD totals down a multi-day column. Pending PO is as at the PO load and lands on the LAST day. */
const isGrcCol = (c) => /^GRC-(TD|MTD|YTD)-(QTY|VAL)$/.test(c);
const isPoCol = (c) => /^CM(\+\d+)?-DEL-PEND-PO-(QTY|VAL)$/.test(c);
/* STORE-HUB-SIT-QTY/VAL - what is on the road TO this row's location now, from
   GOLD.HUB_INTRANSIT_HU_ART (QTY / VALUE keyed on FINAL_DEST x ARTICLE). A live snapshot like the PO
   book, so it lands on the LAST day; with the button on it also adds its own rows there. */
const isSitCol = (c) => /^STORE-HUB-SIT-(QTY|VAL)$/.test(c);
/* STO_PEN_QTY - STO picking pending at the DC, from BRONZE.ZWM_PICKING_PEN_PRD_RFC_SF (PEN_QTY =
   DO_QTY - SCAN_QTY, keyed on PLANT x MATERIAL). A snapshot like SIT: LAST day only, adds rows.
   ST_STO_PEN_QTY - the same PEN_QTY keyed on the RECEIVING store (STORE x MATERIAL). */
const isStoCol = (c) => c === 'STO_PEN_QTY' || c === 'ST_STO_PEN_QTY';
/* MTD SALE ACH QTY% / VAL% - the row's CATEGORY run rate vs its Plan Store Live month budget:
   (MTD sale / MTD days x days in month) / budget, as a percent (73.2 = 73.2%). Server-side in
   sf_var_combined.ach_sql. Store level: that store x category. Article level: the category across
   the stores the filters keep. Subtotal: a ratio of sums over the grid's distinct store x category
   keys - never a sum of the repeated row %s - and blank on a multi-day range. */
const ACH_Q = 'MTD SALE ACH QTY%';
const ACH_V = 'MTD SALE ACH VAL%';
const isAchCol = (c) => c === ACH_Q || c === ACH_V;
/* GND - two current snapshots (sf_var_combined.gnd_sql / flf_sql), the same on every day:
   GND ACTUAL_NEW / GND BIG_SIZE_GND  latest GONDOLA_ACTUALS entry for this store x category;
   FLR INSTALLED_FIX / FLR FL_AREA     SLV_SP_STORE_FLOOR summed over the space-plan floors of this
                                       store x division (the FLR column).
   Counts, fixtures and sq ft - plain numbers, never K/L scaled. Article level: summed over the
   stores the row covers. Subtotal: each store x category / store x floor counted once. */
const GND_COLS = ['GND ACTUAL_NEW', 'GND BIG_SIZE_GND', 'FLR INSTALLED_FIX', 'FLR FL_AREA'];
const isGndCol = (c) => GND_COLS.includes(c);
/* ARTICLE H/V - the GENERIC article's GP-PSF vs its category's (sf_var_combined.hv_sql), one label
   per generic copied to all its variants. Text, never totalled. Colours: heroes green, villains red. */
const HV_COL = 'ARTICLE H/V';
const isHvCol = (c) => c === HV_COL;
/* C-ART STATUS - DISPER of the latest BRONZE.ZDISC_ARTL row per store x variant (sf_var_combined.
   cart_sql), shown as SAP stores it. Text, never totalled. Store level only. */
const CART_COL = 'C-ART STATUS';
const isCartCol = (c) => c === CART_COL;
const HV_TONE = {
  G: 'bg-emerald-600 text-white', HH: 'bg-emerald-500 text-white', H: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/50 dark:text-emerald-200',
  N: 'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-200',
  V: 'bg-rose-100 text-rose-800 dark:bg-rose-900/50 dark:text-rose-200', VV: 'bg-rose-500 text-white', D: 'bg-rose-700 text-white',
};
// The two reference DATES are text, not measures: they must not be right-aligned, K/L-scaled or
// dashed when empty like a number.
const isRefDate = (c) => isRefCol(c) && c.endsWith('_DATE');
const isRefPct = (c) => c === 'R__LYSP_DAY_CONTRI';
const isMetric = (c) => isStockCol(c) || isSaleCol(c) || isArtCol(c) || isGrcCol(c) || isPoCol(c)
                       || isSitCol(c) || isStoCol(c) || isAchCol(c) || isGndCol(c) || (isRefCol(c) && !isRefDate(c));
// Day counts are plain integers - scaling one to '0.00 L' would be nonsense.
const isDayCount = (c) => isSaleCol(c) && c.split('__')[1].endsWith('DAYS');

const iso = (d) => d.toISOString().slice(0, 10);
const IST_YDAY = () => iso(new Date(Date.now() + 5.5 * 3600e3 - 864e5));

/* The nine named windows, as PRESETS that set From/To — nothing is stored per window any more.
   Each is computed relative to the To date the reader has chosen, so "MTD" means month-to-date as
   of that day, not as of whenever a load last ran. The two LYSP ones look a year back. */
const PRESETS = [
  ['TD', 'the To date itself — a single day', (t) => [t, t]],
  ['MTD', "the To date's month, 1st → To", (t) => [t.slice(0, 8) + '01', t]],
  ['QTR', 'fiscal quarter (Apr-Jun / Jul-Sep / Oct-Dec / Jan-Mar) → To', (t) => {
    const [y, m] = t.split('-').map(Number);
    const qs = m >= 4 && m <= 6 ? 4 : m >= 7 && m <= 9 ? 7 : m >= 10 ? 10 : 1;
    return [`${y}-${String(qs).padStart(2, '0')}-01`, t];
  }],
  ['LAST_7DAYS', 'rolling 7 days ending at To', (t) => [iso(new Date(Date.parse(t) - 6 * 864e5)), t]],
  ['LAST_4WEEK', 'rolling 28 days ending at To', (t) => [iso(new Date(Date.parse(t) - 27 * 864e5)), t]],
  ['YTD', 'fiscal year to date: 1-Apr → To', (t) => {
    const [y, m] = t.split('-').map(Number);
    return [`${m >= 4 ? y : y - 1}-04-01`, t];
  }],
  ['LAST_6MONTH', 'the six completed months ending at the previous month end', (t) => {
    const [y, m] = t.split('-').map(Number);
    const end = new Date(Date.UTC(y, m - 1, 0));            // last day of the previous month
    const start = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - 5, 1));
    return [iso(start), iso(end)];
  }],
  ['LYSP_MONTH', "the same calendar month, last year", (t) => {
    const [y, m] = t.split('-').map(Number);
    return [iso(new Date(Date.UTC(y - 1, m - 1, 1))), iso(new Date(Date.UTC(y - 1, m, 0)))];
  }],
  ['LYSP_SSN', "last year's same season (the quarter, a year back)", (t) => {
    const [y, m] = t.split('-').map(Number);
    const qs = m >= 4 && m <= 6 ? 4 : m >= 7 && m <= 9 ? 7 : m >= 10 ? 10 : 1;
    return [iso(new Date(Date.UTC(y - 1, qs - 1, 1))), iso(new Date(Date.UTC(y - 1, qs + 2, 0)))];
  }],
];

/* LQUA BY WAREHOUSE NUMBER × STORAGE TYPE — SDC_V01, V2R_E01, V2S_V11 (db-scripts/380).

   The LQ_* tags key on the storage TYPE alone, and a type number is only unique WITHIN a
   warehouse, so one LQ_ tag can be three different things: LQ_V01 is the stores' own bins
   (SDC_V01, 441 plants), the DCs' V01 (V2R_V01, 27 plants) and V2S_V01 at once. These name the
   pair, so "what is in the stores' own bins" is a column rather than an inference.

   They are a THIRD full regrouping of LQUA, after LQ_ (type) and LQL_ (location) — each totals to
   the whole snapshot, so adding any two double-counts, and all three overlap the plain ET tags.

   OFF BY DEFAULT: 98 pairs is 196 columns, and the grid was measured at 279.6s with 141 tags
   against a 300s ceiling. Tick the ones you want in Stock tags and the grid asks for just those. */
const WHN_PREFIXES = ['SDC_', 'V2R_', 'V2S_'];
const isWhnTag = (t) => WHN_PREFIXES.some(p => t.startsWith(p));
const WHN_NAMES = { SDC: 'the stores (SDC)', V2R: 'the DCs (V2R)', V2S: 'V2S' };

const stockNote = (t) => (isWhnTag(t)
  ? `LQUA warehouse ${WHN_NAMES[t.slice(0, 3)] || t.slice(0, 3)}, storage type ${t.slice(4)} — `
    + `the bin stock LQ_${t.slice(4)} carries for this warehouse alone, valued VERME × MBEW.VERPR. `
    + `LQ_${t.slice(4)} is the same type across EVERY warehouse, so these add up to it and must `
    + 'never be totalled with it, nor with the LQL_ regrouping or the plain ET tags'
  : `store storage location ${t}, valued at LABST_DMBTR — the position at the `
    + `To date (each store's latest reported day on or before it), not a sum across the range`);

function MultiPicker({ label, options, value, onChange, width = 180 }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const ref = useRef(null);
  useEffect(() => {
    const h = e => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, []);
  useEffect(() => { if (!open) setQ(''); }, [open]);
  const shown = q ? options.filter(o => String(o).toLowerCase().includes(q.toLowerCase())) : options;
  const toggle = (o) => onChange(value.includes(o) ? value.filter(v => v !== o) : [...value, o]);
  return (
    <div className="relative" ref={ref} style={{ width }}>
      <button type="button" onClick={() => setOpen(v => !v)}
        className="flex w-full items-center justify-between gap-2 text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-2.5 py-1.5 bg-white dark:bg-gray-800 hover:bg-gray-50 dark:hover:bg-gray-700 transition">
        <span className="truncate">{value.length ? `${label}: ${value.length}` : `All ${label}`}</span>
        <ChevronDown size={13} className={`shrink-0 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <div className="absolute z-50 top-full mt-1.5 left-0 w-full min-w-[210px] bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-xl shadow-2xl p-2">
          <div className="flex items-center gap-1.5 mb-1.5 px-2 border border-gray-200 dark:border-gray-600 rounded-md">
            <Search size={12} className="text-gray-400 shrink-0" />
            <input autoFocus value={q} onChange={e => setQ(e.target.value)} placeholder="Search…"
              className="flex-1 min-w-0 text-xs py-1.5 bg-transparent focus:outline-none" />
          </div>
          {value.length > 0 && (
            <button type="button" onClick={() => onChange([])}
              className="w-full text-[11px] text-rose-600 dark:text-rose-400 hover:underline text-left px-2 pb-1">
              clear {value.length} selected
            </button>
          )}
          <div className="max-h-60 overflow-y-auto space-y-0.5">
            {shown.map(o => (
              <button key={o} type="button" onClick={() => toggle(o)}
                className="flex w-full items-center gap-2 text-xs px-2 py-1 rounded text-left hover:bg-gray-100 dark:hover:bg-gray-700">
                <span className={`w-3 h-3 shrink-0 rounded border ${value.includes(o) ? 'bg-sky-500 border-sky-500' : 'border-gray-300 dark:border-gray-500'}`} />
                <span className="truncate">{o}</span>
              </button>
            ))}
            {shown.length === 0 && <p className="text-[11px] text-gray-400 px-2 py-1">no match</p>}
          </div>
        </div>
      )}
    </div>
  );
}

export default function SfVarKpiReport() {
  const [meta, setMeta] = useState({ coverage: {}, stores: [], majCats: [], segs: [], sizes: [],
                                     colors: [], stockTags: [], enrichOpts: {}, storedAnchors: [] });
  const [kpiBusy, setKpiBusy] = useState(false);
  /* Column subtotals, over the WHOLE filtered result rather than the 200 rows on screen - which is
     the only version worth showing, and also why it is a separate call: it costs the same as the
     grid's own count, so it must never be in front of the rows. */
  const [totals, setTotals] = useState(null);
  const [totalsBusy, setTotalsBusy] = useState(false);
  const [totalsErr, setTotalsErr] = useState('');
  const [metaErr, setMetaErr] = useState('');
  const [loadingMeta, setLoadingMeta] = useState(true);

  const YDAY = IST_YDAY();
  const [fromDate, setFromDate] = useState(YDAY);
  const [toDate, setToDate] = useState(YDAY);

  const [showFilters, setShowFilters] = useState(false);
  const [stores, setStores] = useState([]);
  const [majCats, setMajCats] = useState([]);
  const [segs, setSegs] = useState([]);
  const [colors, setColors] = useState([]);
  const [sizes, setSizes] = useState([]);
  const [enrichSel, setEnrichSel] = useState({});
  const [stockTags, setStockTags] = useState([]);
  const [search, setSearch] = useState('');
  const [searchLive, setSearchLive] = useState('');

  const [res, setRes] = useState(null);
  const [summary, setSummary] = useState(null);
  const [busy, setBusy] = useState(false);
  const [page, setPage] = useState(1);
  const [sort, setSort] = useState({ col: null, dir: 'asc' });
  const [hidden, setHidden] = useState(new Set());
  const [showCols, setShowCols] = useState(false);
  const [scaled, setScaled] = useState(false);
  const [showNote, setShowNote] = useState(false);
  const [exporting, setExporting] = useState(false);
  const colRef = useRef(null);
  /* The in-flight run, so a superseded one can be aborted. Aborting matters more here than on a
     cheaper page: the ml-engine routes are wrapped in sf_cancel, which cancels the Snowflake
     query when the HTTP client goes away - but nothing tells it the client has gone unless the
     browser actually drops the request. Without these, changing a filter left the previous
     ~13-minute aggregate running to completion on AKS_WH_L with nobody to read it. */
  const abortLoad = useRef(null);
  const abortTotals = useRef(null);

  // Load-from-proc: one date range + an optional store, straight to the day-wise loaders.
  const [showLoad, setShowLoad] = useState(false);
  const [loadFrom, setLoadFrom] = useState(YDAY);
  const [loadTo, setLoadTo] = useState(YDAY);
  const [loadStores, setLoadStores] = useState([]);   // empty = every store
  const [loadBusy, setLoadBusy] = useState(false);

  const loadMeta = useCallback(async () => {
    setLoadingMeta(true);
    try {
      const { data } = await getSfVarKpiParams();
      setMeta(data);
      setMetaErr(data.error || '');
    } catch (e) {
      setMetaErr(e.response?.data?.detail || e.response?.data?.error || e.message);
    } finally {
      setLoadingMeta(false);
    }
  }, []);
  useEffect(() => { loadMeta(); }, [loadMeta]);

  useEffect(() => { const t = setTimeout(() => setSearch(searchLive.trim()), 400); return () => clearTimeout(t); },
    [searchLive]);

  const colFilters = useMemo(() => {
    const f = {};
    if (stores.length) f.ST_CD = stores;
    if (majCats.length) f.MAJ_CAT = majCats;
    if (segs.length) f.SEG = segs;
    if (colors.length) f.COLOR = colors;
    if (sizes.length) f.SIZE_1 = sizes;
    for (const k of ENRICH_FILTERS) if (enrichSel[k]?.length) f[k] = enrichSel[k];
    return f;
  }, [stores, majCats, segs, colors, sizes, enrichSel]);

  /* GRC AND PO, OFF BY DEFAULT. Each is one more scan of one SILVER view, and neither touches
     the sale or stock path - a page with both off builds exactly the query it built before they
     existed. So they are asked for rather than paid for on every load, which is the same bargain
     the A__ block already makes. */
  const [wantGrc, setWantGrc] = useState(false);
  const [wantPo, setWantPo] = useState(false);
  const [wantSit, setWantSit] = useState(false);
  const [wantSto, setWantSto] = useState(false);
  const [wantAch, setWantAch] = useState(false);
  const [wantGnd, setWantGnd] = useState(false);
  const [wantHv, setWantHv] = useState(false);
  const [wantCart, setWantCart] = useState(false);
  /* 'store' - a row per day x location x variant; 'article' - a row per day x variant, every
     location the store filters keep rolled into it (_build_article in sf_var_combined.py). */
  const [level, setLevel] = useState('store');
  // Turning a block on changes which COLUMNS exist, so page 3 of the old shape is meaningless -
  // the same reset the filters already do for the same reason.
  useEffect(() => { setPage(1); }, [fromDate, toDate, colFilters, search, stockTags,
                                    wantGrc, wantPo, wantSit, wantSto, wantAch, wantGnd, wantHv, wantCart, level]);

  const load = useCallback(async () => {
    if (!fromDate || !toDate) return;
    if (fromDate > toDate) { toast.error('From date is after To date'); return; }
    abortLoad.current?.abort();
    const ac = new AbortController(); abortLoad.current = ac;
    setBusy(true);
    try {
      const body = { from_date: fromDate, to_date: toDate,
                     stock_tags: stockTags.length ? stockTags : null,
                     page, limit: PAGE_SIZE, col_filters: colFilters, search: search || null,
                     sort_col: sort.col, sort_dir: sort.dir,
                     ref_grc: wantGrc, ref_po: wantPo, ref_sit: wantSit, ref_sto: wantSto, ref_ach: wantAch, ref_gnd: wantGnd, ref_hv: wantHv, ref_cart: wantCart, level };
      const [r, s] = await Promise.all([
        getSfVarKpiResult(body, ac.signal),
        getSfVarKpiSummary({ from_date: fromDate, to_date: toDate, col_filters: colFilters,
                             search: search || null }, ac.signal),
      ]);
      if (abortLoad.current !== ac) return;
      setRes(r.data);
      setSummary(s.data);
    } catch (e) {
      // A run we abandoned on purpose is not a failure, and must not blank the grid the
      // newer run is about to fill.
      if (e.name === 'CanceledError') return;
      toast.error(e.response?.data?.detail || e.response?.data?.error || e.message);
      setRes(null); setSummary(null);
    } finally {
      // Only the CURRENT run owns `busy` - an aborted one resolving later would otherwise
      // clear the spinner while its replacement is still fetching.
      if (abortLoad.current === ac) setBusy(false);
    }
  // The block flags belong here too: without them a toggle on page 1 changed no dep, so the grid
  // never re-fetched and kept serving the old columns until something else moved.
  }, [fromDate, toDate, stockTags, page, colFilters, search, sort, wantGrc, wantPo, wantSit, wantSto, wantAch, wantGnd, wantHv, wantCart, level]);
  useEffect(() => { load(); }, [load]);

  /* Subtotals, on their own effect and deliberately NOT inside load().

     It is one aggregate over the same joined base the grid counts, so it is comparably slow - put it
     in load()'s Promise.all and every page turn waits on it. Note `page` and `sort` are absent from
     the deps: a subtotal is over the whole filtered result, so paging and sorting cannot change it,
     and re-running it on a page turn would be pure cost for an identical answer. */
  const loadTotals = useCallback(async () => {
    if (!fromDate || !toDate || fromDate > toDate) return;
    abortTotals.current?.abort();
    const ac = new AbortController(); abortTotals.current = ac;
    setTotalsBusy(true); setTotalsErr('');
    try {
      const { data } = await getSfVarKpiTotals({
        from_date: fromDate, to_date: toDate,
        stock_tags: stockTags.length ? stockTags : null,
        // The subtotal row has to cover the blocks that are ON, or the GRC and PO columns sit
        // under a blank cell that reads as "no total for this" rather than "nobody asked".
        ref_grc: wantGrc, ref_po: wantPo, ref_sit: wantSit, ref_sto: wantSto, ref_ach: wantAch, ref_gnd: wantGnd, level,
        col_filters: colFilters, search: search || null }, ac.signal);
      if (abortTotals.current !== ac) return;
      setTotals(data);
    } catch (e) {
      if (e.name === 'CanceledError') return;
      setTotals(null);
      setTotalsErr(e.response?.data?.detail || e.response?.data?.error || e.message);
    } finally {
      if (abortTotals.current === ac) setTotalsBusy(false);
    }
  }, [fromDate, toDate, stockTags, colFilters, search, wantGrc, wantPo, wantSit, wantSto, wantAch, wantGnd, level]);
  useEffect(() => { loadTotals(); }, [loadTotals]);

  useEffect(() => {
    const h = e => { if (colRef.current && !colRef.current.contains(e.target)) setShowCols(false); };
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, []);

  /* Run both day-wise loaders. DELETE-then-INSERT over (range, store) is the procs' own behaviour,
     so with a store this rebuilds exactly that store's days and leaves every other store alone.
     Synchronous — the endpoint caps the range at 31 days, so there is nothing to poll. */
  const runLoad = async () => {
    if (!loadFrom || !loadTo) { toast.error('Pick both dates'); return; }
    if (loadFrom > loadTo) { toast.error('From date is after To date'); return; }
    const sts = loadStores.map(x => String(x).trim().toUpperCase()).filter(Boolean);
    // Name the stores when there are few enough to read, and count them when there are not: a
    // confirm listing 400 codes is one nobody reads, which defeats the point of asking.
    const who = !sts.length ? 'ALL stores'
      : sts.length <= 6 ? `store${sts.length > 1 ? 's' : ''} ${sts.join(', ')}`
      : `${sts.length} stores`;
    const days = Math.round((Date.parse(loadTo) - Date.parse(loadFrom)) / 864e5) + 1;
    if (!window.confirm(
      `Load ${days} day${days > 1 ? 's' : ''} (${loadFrom} → ${loadTo})`
      + ` for ${who}?\n\n`
      + `Existing rows for that range${sts.length ? ' at those stores' : ''} are DELETED and re-inserted. `
      + `${sts.length ? 'Other stores are untouched.' : ''}\n\n`
      + `Sale is ~334k rows a day; stock is ~19.7M a day, so a wide all-store range takes a while.`)) return;
    setLoadBusy(true);
    try {
      const { data } = await loadSfVarKpiDays({ from_date: loadFrom, to_date: loadTo, stores: sts });
      toast.success(data.messages?.sale || 'sale loaded');
      toast.success(data.messages?.stock || 'stock loaded');
      await loadMeta();
      await load();
    } catch (e) {
      toast.error(e.response?.data?.detail || e.response?.data?.error || e.message);
    } finally {
      setLoadBusy(false);
    }
  };

  /* Materialise the nine windows for ONE anchor date (db-scripts/309).

     The anchor is the TO DATE, not the load panel's range: the windows are anchored on a single day
     by definition, and the To date is the day whose MTD / QTR / YTD the reader is looking at. It
     reads VBRP directly, so this is the button that makes those three right without backfilling
     anything. All stores is ~24M rows and minutes of warehouse time, hence the confirm. */
  const runKpiStore = async () => {
    if (!toDate) { toast.error('Pick a To date'); return; }
    const sts = loadStores.map(x => String(x).trim().toUpperCase()).filter(Boolean);
    const who = !sts.length ? 'ALL stores'
      : sts.length <= 6 ? `store${sts.length > 1 ? 's' : ''} ${sts.join(', ')}`
      : `${sts.length} stores`;
    if (!window.confirm(
      `Compute and SAVE all nine KPI windows for ${toDate}, for ${who}?\n\n`
      + `Reads VBRP directly, so MTD / QTR / YTD come out right even where the day-wise fact has `
      + `no history for those days.\n\n`
      + `Any stored windows for ${toDate}${sts.length ? ' at those stores' : ''} are DELETED and rebuilt. `
      + `All stores is ~2.4 crore rows and takes minutes.`)) return;
    setKpiBusy(true);
    try {
      const { data } = await storeSfVarKpiWindows({ anchor_date: toDate, stores: sts });
      toast.success(data.message || 'KPI windows stored');
      await loadMeta();
      await load();
    } catch (e) {
      toast.error(e.response?.data?.detail || e.response?.data?.error || e.message);
    } finally {
      setKpiBusy(false);
    }
  };

  const cols = res?.columns || [];
  const visible = cols.filter(c => !hidden.has(c));
  const nFilters = stores.length + majCats.length + segs.length + colors.length + sizes.length
    + ENRICH_FILTERS.reduce((n, k) => n + (enrichSel[k]?.length || 0), 0);
  const toggleSort = (c) => setSort(s => ({ col: c, dir: s.col === c && s.dir === 'asc' ? 'desc' : 'asc' }));
  const nFmt = (n) => Number(n || 0).toLocaleString('en-IN');
  const pct = (a, b) => (b ? `${Math.round((a / b) * 100)}%` : '—');

  /* A dash is not a zero: it means there is no row on that side for this store and variant. With
     ~30% of keys carrying both sale and stock, that distinction is most of the report. */
  const fmtCell = (c, v) => {
    if (v === null || v === undefined || v === '') return isMetric(c) ? '—' : '';
    if (NUMERIC_ATTRS.has(c)) return Number(v).toLocaleString('en-IN', { maximumFractionDigits: 2 });
    // Already a percent from the server - never run through the K/L divisor.
    // Gondola counts, fixtures and sq ft - never through the K/L divisor.
    if (isGndCol(c)) return Number(v).toLocaleString('en-IN', { maximumFractionDigits: 2 });
    if (isAchCol(c)) {
      const p = Number(v);
      return Number.isFinite(p) ? `${p.toLocaleString('en-IN', { maximumFractionDigits: 1 })}%` : String(v);
    }
    // A share, not a value. It arrives as a fraction (0.028188) and must never be run through the
    // K/L divisor below, which would render 2.8% as '0.00 L'.
    if (isRefPct(c)) {
      const p = Number(v);
      return Number.isFinite(p) ? `${(p * 100).toFixed(2)}%` : String(v);
    }
    if (!isMetric(c)) return String(v);
    const n = Number(v);
    if (!Number.isFinite(n)) return String(v);
    if (!scaled || isDayCount(c)) return n.toLocaleString('en-IN', { maximumFractionDigits: 2 });
    const div = /(_Q|-QTY)$/.test(c) ? 1000 : 100000;
    return (n / div).toLocaleString('en-IN', { maximumFractionDigits: 2 });
  };
  const headLabel = (c) => {
    // "CAT" and not "REF": the reader needs to know these are their CATEGORY's numbers standing
    // beside the article's, which is the one thing that stops them being misread as the article's.
    // "ACT" for the article's own, "CAT" for its category's - the one distinction a reader has
    // to make about these columns, made in the first word of every header.
    if (isArtCol(c)) { const m = c.slice(3); return `ACT · ${(REF_LABELS[m] || m).replace(/^Act /, '')}`; }
    if (isRefCol(c)) { const m = c.slice(3); return `CAT · ${REF_LABELS[m] || m}`; }
    // The user's own KPI names, exactly as they asked for them.
    if (isPoCol(c) || isGrcCol(c) || isSitCol(c) || isStoCol(c)) return c;
    // CAT first, like the Day Ref block: it is the CATEGORY's achievement on a variant row.
    if (isAchCol(c)) return `CAT · ${c}`;
    if (!isStockCol(c) && !isSaleCol(c)) return LABELS[c] || c;
    const i = c.indexOf('__');
    const tag = c.slice(2, i);
    const raw = c.slice(i + 2);
    // Same override as the report builder uses, so the two pages cannot label one column
    // two different ways.
    if (isStockCol(c) && STOCK_HEAD_OVERRIDE[tag]?.[raw]) return STOCK_HEAD_OVERRIDE[tag][raw];
    if (isStockCol(c) && rdcPick(tag)) return rdcPickHead(tag, raw);
    // A split column names its TAG and its BUCKET separately, so "0099 - DC - Stk V" rather than
    // the raw "0099_DC - Stk V" - the tag has to stay readable as the tag it is a slice of.
    // Composites FIRST: their names are a known literal set, so they never reach the bucket
    // regex and cannot be mis-parsed by it.
    if (isStockCol(c) && isComposite(tag)) return `${COMPOSITE_LABELS[tag]} · ${LABELS[raw] || raw}`;
    const sp = isStockCol(c) && splitParts(c);
    if (sp) return `${sp.tag} · ${sp.bucket} · ${LABELS[sp.meas] || sp.meas}`;
    const meas = LABELS[raw] || raw;
    return `${isSaleCol(c) ? (WIN_LABELS[tag] || tag) : tag} · ${meas}`;
  };
  const headTitle = (c) => {
    if (isArtCol(c)) {
      return 'DAY REF, THIS ARTICLE — the reference loader’s own logic (SP_AKS_DAY_REF_LOAD: '
        + 'SAP_VBRP for sale, ET_STOCK_DATA at LGORT 0001/0006 for stock) run at article grain '
        + 'instead of collapsed to the category. This article’s own number, and it totals. '
        + 'Read it against TD Sale V beside it: that comes from the day-wise fact, which can be '
        + 'short on a day its backfill did not fully cover, while this comes from the billing '
        + 'document. A gap between them is a load gap, not a sale.';
    }
    if (isRefCol(c)) {
      const m = c.slice(3);
      const fam = REF_NOTES[m.split('_')[0]];
      const head = `CATEGORY REFERENCE — this row's MAJ_CAT in this store on this date, from `
        + `AKS_SILVER.SLV_FCT_DAY_REF (the Day Ref Data page).`;
      if (isRefDate(c)) {
        return `${head} The day this row's ${m.startsWith('LYSP') ? 'LYSP' : 'LYSM'} figures were `
          + 'read from. Set per store, so it is not the same offset for every row.';
      }
      const body = isRefPct(c)
        ? "This day's LYSP value as a share of the whole calendar month for the same store and "
          + 'category — so a month of it adds to 100%, and a partial range does not.'
        : `${fam ? fam.charAt(0).toUpperCase() + fam.slice(1) + '. ' : ''}`;
      return `${head} ${body} It is the CATEGORY's number, repeated on every variant in it — `
        + 'not this article\'s, and never safe to total down the column.';
    }
    if (isGrcCol(c)) {
      const w = c.split('-')[1];
      const note = WIN_NOTES[w];
      return 'GOODS RECEIVED — BRONZE.ST_VAR_PO_GRC (the PO Variant Article EKBE receipts), this '
        + `location and variant, by GRC date over ${note ? note : (WIN_LABELS[w] || w)}. NET: `
        + 'reversals and returns are signed negative. Goods receipt is overwhelmingly a DC '
        + 'activity — a blank on a store row is usually the estate, not a missing join.'
        + (w === 'TD' ? '' : ' This window is cumulative and anchored on the row\u2019s own date, so '
                            + 'it is NOT safe to total down a multi-day column; GRC-TD is.');
    }
    if (isPoCol(c)) {
      const band = c.split('-DEL-')[0];
      return `PENDING PO DELIVERING IN ${band} — BRONZE.ST_VAR_PO (the PO Variant Article page): `
        + 'MENGE - WEMNG on lines raised by the To date whose delivery date (EKET-EINDT) falls in '
        + `${band === 'CM' ? 'the To date month' : `the To date month + ${band.slice(3)}`}. Lines `
        + 'due before the current month are in no band. Pending is as at the last PO load, so on a '
        + 'multi-day range it is stamped on the LAST day only.';
    }
    if (c === 'ST_STO_PEN_QTY') {
      return 'STORE STO PICKING PENDING QTY — BRONZE.ZWM_PICKING_PEN_PRD_RFC_SF (PEN_QTY = DO_QTY - '
        + 'SCAN_QTY): ordered on an STO delivery for this store and not yet scanned at the DC, keyed on '
        + 'the RECEIVING store (STORE) and variant (MATERIAL). DC rows stay blank (bar DC-to-DC STOs). '
        + 'Same pieces as STO_PEN_QTY seen from the other end — do not add the two. A snapshot as at '
        + 'the last load, so on a multi-day range it is on the LAST day only, and it adds rows there '
        + 'for variants the store has not sold or held.';
    }
    if (isStoCol(c)) {
      return 'STO PICKING PENDING QTY — BRONZE.ZWM_PICKING_PEN_PRD_RFC_SF (PEN_QTY = DO_QTY - '
        + 'SCAN_QTY): ordered on an STO delivery and not yet scanned, keyed on the PICKING plant '
        + '(PLANT, in practice DH24 / DW01) and variant (MATERIAL). Store rows stay blank; on Article '
        + 'level it is the sum across DCs. A snapshot as at the last load, so on a multi-day range it '
        + 'is on the LAST day only, and it adds rows there for variants with no fact row.';
    }
    if (isSitCol(c)) {
      return `STORE-HUB IN-TRANSIT ${c.endsWith('QTY') ? 'QTY' : 'VALUE'} — GOLD.HUB_INTRANSIT_HU_ART `
        + `(${c.endsWith('QTY') ? 'QTY' : 'VALUE, qty x MAP'}): dispatched and not yet `
        + 'received, keyed on the RECEIVING location (FINAL_DEST) and variant (ARTICLE). On a store row it is '
        + 'what is on the way to that store; on a hub row (DW02, DM01 ...) it is what is heading to that hub, '
        + 'which is most of the total. A snapshot as at the last load, so on a multi-day range it '
        + 'is on the LAST day only, and it adds rows there for variants that only exist in transit.';
    }
    if (c === 'ST LAST GRC DATE' || c === 'ST FIRST GRC DATE') {
      const last = c === 'ST LAST GRC DATE';
      return `${last ? 'LATEST' : 'EARLIEST'} STORE 311 RECEIPT — VW_STORE_AGEING_311's `
        + `${last ? 'NEWEST' : 'OLDEST'}_311_IN_DT logic at this store and article: the `
        + `${last ? 'latest' : 'earliest'} BWART 311 receipt (MATDOC) in the 365 days up to the To `
        + 'date. Stores only, so DC rows are blank. The same on every day of the range. At article '
        + `level, the ${last ? 'latest' : 'earliest'} across the stores. Comes with the GRC button.`;
    }
    if (isCartCol(c)) {
      return `${c} — DISPER of the LATEST BRONZE.ZDISC_ARTL row (SAP markdown master) for this store `
        + 'and variant, exactly as SAP stores it: 0.3 / 0.5 / 0.7 = 30 / 50 / 70% off; 10 … 1900 = that many '
        + 'rupees off MRP; B1G1. Blank = the store × variant has no markdown row. The current master, so '
        + 'the same on every day of the range. Store level only. Never totalled.';
    }
    if (isHvCol(c)) {
      return `${c} — the GENERIC article's GP-PSF against its CATEGORY's, one label per generic copied to `
        + 'every variant. GP-PSF = GM ÷ area, area = (sale qty + 0001/0006 stock qty) × store sq ft per '
        + 'fixture ÷ category density (the Day Wise Trend MRST area). GP-ACH = article GP-PSF ÷ category '
        + 'GP-PSF, for TD, last 7 days and last 4 weeks (28 days), anchored on the row’s date. Rules in '
        + 'order: no 0001 stock → NA; all three GP-PSF < 6 → VV; TD GP-PSF < 15 → NA; all three GP-ACH '
        + 'in one band → ≤25% D, ≤50% VV, ≤90% V, ≤125% N, ≤170% H, ≤200% HH, >200% G; otherwise NA. '
        + 'Store level: the generic in that store vs that store’s category. Article level: across the '
        + 'kept stores. NA also where it cannot be worked out (DCs / hubs have no store area; a category '
        + 'with no density). Never totalled.';
    }
    if (isGndCol(c)) {
      const fl = c.startsWith('FLR ');
      return fl
        ? `${c} — ${c.endsWith('FIX') ? 'fixtures installed' : 'floor area (sq ft)'} on the floor(s) the `
          + 'space plan gives this row’s DIV in this store (the FLR column), from '
          + 'AKS_SILVER.SLV_SP_STORE_FLOOR, summed when the division spans several floors. The same on '
          + 'every variant of that division. Article level: summed over the stores the row covers. '
          + 'Subtotal: each store × floor counted once, so two divisions sharing a floor do not count '
          + 'it twice. A current snapshot, not as at the row’s date.'
        : `${c} — ${c.endsWith('NEW') ? 'gondolas of NEW stock' : 'big-size gondolas'} the store last `
          + 'reported for this row’s category (RETAIL_HUB.GONDOLA_ACTUALS, store × MC_DES, the latest '
          + 'submission). The same on every variant of that category. Article level: summed over the '
          + 'stores the row covers. Subtotal: each store × category counted once. Blank = the store has '
          + 'no entry for this category (about half of store × categories have none). A current snapshot.';
    }
    if (isAchCol(c)) {
      const q = c === ACH_Q;
      return `CAT · ${c} — this row's CATEGORY run rate against its month SALE BUDGET: `
        + `(MTD sale ${q ? 'qty' : 'value'} ÷ MTD days × days in month) ÷ the month's sale budget `
        + `${q ? 'qty' : 'value'} (Plan Store Live, SALE_BGT_${q ? 'Q' : 'V'}), for the month of the row's date. `
        + 'The budget exists per store × category, so every variant of a category shows the same '
        + 'value. Store level: that store × category. Article level: the category across all stores '
        + 'the filters keep. 100% = on pace to hit budget. Blank = no budget for that category. '
        + 'Subtotal = Σ projection ÷ Σ budget over the distinct store × categories in the grid '
        + '(single day only). Can be negative when returns outweigh sales.';
    }
    if (c === 'FLR') {
      return 'FLR — the floor(s) this row’s DIV sits on in this row’s store, from the space plan’s '
        + 'store × floor × division master (AKS_SILVER.SLV_SP_FLOOR_DIV). A division often spans '
        + 'floors, so it lists them all, e.g. "-1,0,1". Blank where the space plan has no row for the '
        + 'store or the division (DCs, and divisions it does not lay out). Store level only.';
    }
    if (c === LOC_COUNT) {
      return 'LOCATIONS — how many locations this article row rolls up: every store, DC and hub '
        + 'the store filters keep that had a sale or stock row for it. Article level only.';
    }
    if (c === PLANT_COL) {
      return 'PLANT TYPE — what this row’s location is, from PLANT_TYPE on the FULL store '
        + 'master (all 705 plants, not the 666-row planning view the other store columns come '
        + 'from). UNMAPPED means the master has no row for it at all. This is the column the '
        + 'STORE / DC / HUB stock splits bucket by.';
    }
    if (isStockCol(c)) {
      const tg = c.slice(2, c.indexOf('__'));
      if (isComposite(tg)) {
        const info = meta.composites?.[tg] || {};
        const mem = info.members || [];
        const miss = info.missing || [];
        return `${COMPOSITE_LABELS[tg]} — the SUM of ${mem.length} stock tags: `
          + `${mem.join(', ')}. Everything that is effectively this store's stock — what is in `
          + `it, what is in transit to it, and what is packed for it upstream — the same `
          + `definition TRF-IN uses for opening stock. The members do not overlap, so the sum is a `
          + `real total and not a double count; note it is 0099_STORE, never plain 0099, which `
          + `would drag the whole network's in-transit stock onto a store row. It can read `
          + `NEGATIVE: the in-transit member is signed. `
          + (miss.length
              ? `INCOMPLETE RIGHT NOW — ${miss.join(', ')} ${miss.length > 1 ? 'have' : 'has'} `
                + `no rows in the fact, so ${miss.length > 1 ? 'those terms are' : 'that term is'} `
                + `missing from this total.`
              : 'Every member is loaded.');
      }
      if (isRule(tg)) return RULE_NOTES[tg];
      if (rdcPick(tg)) return rdcPickNote(tg, c.endsWith('STOCK_Q') ? 'quantity' : 'value');
      if (isPick(tg)) {
        const info = meta.picks?.[tg] || {};
        const mem = info.members || [];
        const miss = info.missing || [];
        const meas = c.slice(c.indexOf('__') + 2) === 'STOCK_Q' ? 'quantity' : 'value';
        return `STOCK, THE ${tg} RACK AT WHICHEVER DC THIS ROW IS AT — every LQUA storage type `
          + `${tg === 'GRT' ? 'G' : 'E'}<nn>, the same rack named per site, found by pattern so a `
          + `new DC is included the day it loads (today: ${mem.join(', ') || 'none loaded'}). Each `
          + `storage type lives at one DC, so a row shows only its own DC's rack and the subtotal `
          + `counts every DC once. It `
          + `is a slice of LQUA and OVERLAPS the LQ_* tags it reads, the LQL_* regrouping of the `
          + `same rows and the plain ET tags — never total it with any of them. Not LQB_GRT, `
          + `which is a bin group, not a storage type. The position at the To date, in `
          + `${meas}. `
          + (miss.length
              ? `INCOMPLETE RIGHT NOW — ${miss.join(', ')} ${miss.length > 1 ? 'have' : 'has'} no `
                + `rows in the fact, so ${miss.length > 1 ? 'those sites are' : 'that site is'} `
                + `missing from this column.`
              : 'Both members are loaded.');
      }
      const sp = splitParts(c);
      if (sp) {
        return `STOCK, ${sp.tag} HELD AT ${sp.bucket} — the ${sp.tag} column beside it, kept only `
          + `where this row’s location is ${PLANT_NOTES[sp.bucket] || sp.bucket}. The buckets `
          + `partition the tag: exactly one is filled on any row, and STORE + DC + HUB + OTHER + `
          + `UNMAPPED add back to plain ${sp.tag} exactly. Blank here means this row is a different `
          + `plant type, not that there is no stock — read these in the subtotal strip or a `
          + `filtered view, never down a single row. ${stockNote(sp.tag)}.`;
      }
      return `STOCK — ${stockNote(c.slice(2, c.indexOf('__')))}`;
    }
    if (isSaleCol(c)) {
      const w = c.slice(2, c.indexOf('__'));
      const note = `SALE — ${WIN_NOTES[w] || w}, as at this row's own date.`;
      // TD is the row's own day, so it is the one column that adds up down the page.
      return w === 'TD' ? `${note} Safe to total down the column.`
        : `${note} Cumulative — do not total it down a multi-day column; use TD for that.`;
    }
    return c;
  };

  // Every non-measure column, straight from the server's own list so the two cannot drift.
  const keyCols = useMemo(() => new Set(
    (meta.enrichCols && meta.enrichCols.length)
      ? [...KEY_COLS_ARR, ...meta.enrichCols]
      : [...KEY_COLS_FALLBACK]), [meta.enrichCols]);

  const totalPages = res ? Math.max(1, Math.ceil(res.total / PAGE_SIZE)) : 1;
  const cov = meta.coverage || {};
  // Every day of the chosen range, so the strip can say how many of them have stored windows
  // rather than just whether the span overlaps - a range can straddle a stored day and a gap.
  const rangeDays = (() => {
    if (!fromDate || !toDate || fromDate > toDate) return [];
    const out = [];
    for (let t = Date.parse(fromDate); t <= Date.parse(toDate); t += 864e5) out.push(iso(new Date(t)));
    return out;
  })();
  const storedSet = new Set(meta.storedAnchors || []);
  const nStored = rangeDays.filter(d => storedSet.has(d)).length;

  return (
    <div className="p-6 space-y-4">
      <div>
        <h1 className="flex items-center gap-2 text-2xl font-bold text-gray-800 dark:text-gray-100">
          <Package className="text-violet-500" size={26} />
          Snowflake MIS — Variant Article Data
        </h1>
        <p className="mt-1 text-sm text-gray-500 dark:text-gray-400 max-w-4xl">
          <span className="font-semibold">Sale and stock on one row, per variant article</span>, from
          the day-wise facts. Pick any <span className="font-semibold">From / To</span> range — sale
          is summed across it, stock is the position at the end of it. The named windows are presets
          that set those dates, so any range works. Sale windows are read from the{' '}
          <span className="font-semibold">stored</span> KPI table where the range's days have been
          stored — which is what makes MTD / QTR / YTD right without a day-wise backfill — and{' '}
          <span className="font-semibold">computed</span> from the day-wise fact otherwise. The variant is
          the 13-digit article number, so a row is one colour in one size. The amber{' '}
          <span className="font-semibold">CAT ·</span> columns at the far right add the Day Ref
          reference for that row's whole category — Act, LYSP and LYSM sale, GM and average stock —
          so a variant can be read against what its category did then and now. Last of all, the
          blue <span className="font-mono">0099 · STORE / DC / HUB</span> columns split that tag by
          the row location's <span className="font-semibold">plant type</span>: one bucket is
          filled per row and the buckets add back to plain 0099 exactly, so they answer “how much
          of this is still at the DC” in the subtotal strip or the CSV, never down one row.
        </p>
        <button onClick={() => setShowNote(v => !v)}
          className="mt-2 inline-flex items-center gap-1.5 text-xs text-amber-700 dark:text-amber-400 hover:underline">
          <Info size={13} /> How to read these numbers {showNote ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        </button>
        {showNote && (
          <div className="mt-2 max-w-4xl rounded-xl border border-amber-300 dark:border-amber-700/60 bg-amber-50 dark:bg-amber-900/20 p-3 text-xs leading-relaxed text-amber-900 dark:text-amber-100">
            <p>
              <span className="font-semibold">A dash is not a zero.</span> It means there is no row
              on that side for this store and variant — no sale in the range, or no stock at the end
              of it. A <span className="font-mono">0</span> means a row exists and the measure is
              zero. Only about 30% of variants have both, so the one-sided rows are most of the report.
            </p>
            <p className="mt-1.5">
              <span className="font-semibold">Sale sums across the range; stock does not.</span>
              {' '}Adding stock over days would count the same shirt once per day it sat there — a
              stock-days figure, not stock. Stock is taken at each store's
              <span className="font-semibold"> latest reported day</span> on or before the To date,
              because the feed does not cover every store every day and pinning to one date would
              turn "no file" into "no stock".
            </p>
            <p className="mt-1.5">
              <span className="font-semibold">Sale Days</span> counts the days that actually sold in
              the range — the denominator for turning a range total into a per-day rate. It cannot be
              recovered from the totals afterwards, which is why it is stored beside them.
              <span className="font-semibold"> Disc V</span> is <span className="font-mono">−KZWI5</span>,
              carried on only ~0.17% of billing lines, so 0 is normal and not an error.
            </p>
            <p className="mt-1.5">
              <span className="font-semibold">The V-tags are gone from this page</span> — the day-wise
              stock fact carries the 13 store storage locations. Warehouse (LQUA) and PRD positions
              live in the month-wise tables.
            </p>
            <p className="mt-1.5">
              <span className="font-semibold">The teal ACT · columns are this article's own.</span>{' '}
              They run the Day Ref loader's own logic —{' '}
              <span className="font-mono">SP_AKS_DAY_REF_LOAD</span>: <span className="font-mono">SAP_VBRP</span>{' '}
              for sale, <span className="font-mono">ET_STOCK_DATA</span> at LGORT 0001/0006 for stock —
              and stop one step before it collapses to the category, which is where the article
              split it already computed gets thrown away. They <span className="font-semibold">do
              add up</span>. Read <span className="font-semibold">ACT · Val</span> against{' '}
              <span className="font-semibold">TD Sale V</span> beside it: TD comes from the day-wise
              fact, which is backfilled per date range and can be short, while ACT comes from the
              billing document. Measured at HB05 / M_JEANS on 12-Aug-2025 — VBRP Rs 38,738.78
              against the day-wise fact's Rs 36,264.52. A gap between them is a load gap, not a sale.
            </p>
            <p className="mt-1.5">
              <span className="font-semibold">The amber CAT · columns are the CATEGORY's LY numbers,
              not this article's</span> — and that is not a shortcut. Last year sold a different set
              of articles: measured at HB05 / M_JEANS, 57 articles sold on 01-Sep-2026 and 53 on its
              LYSP day, with <span className="font-semibold">none in common</span> (1 of 44 generic
              articles, 0 of 19 colours). A per-article LYSP would read 0 against everything now
              selling, so LY stays at the grain the comparison actually exists at. Every variant of
              a category on a day carries the same figure, so{' '}
              <span className="font-semibold">these do not add up</span> — the subtotal row leaves
              them blank on purpose. To compare LY at a rolled-up grain, use{' '}
              <span className="font-semibold">MIS → Reports</span>, where the same logic runs at
              article grain and aggregates to whatever you group by.
            </p>
            <p className="mt-1.5">
              <span className="font-semibold">A blank CAT · column is not a zero either.</span> Only
              about 43% of this grid's store × category keys have a Day Ref row — measured
              01-Sep-2026, the day-wise facts saw 410 stores and 529 categories, the reference table
              238 and 412. The missing side is DCs, hubs and store-categories the display plan does
              not cover. Separately, <span className="font-semibold">CAT · Act</span> reads 0 for
              dates the Day Ref <span className="font-mono">ACT SALE</span> run has not reached yet
              (all of Sep-2026 onward as at 05-Sep) — that is a load that has not run, not a day
              with no sale. <span className="font-semibold">LYSP Date</span> and{' '}
              <span className="font-semibold">LYSM Date</span> name the exact day each looked back
              to; the gap is 354–385 days and set per store, never a flat 364.
            </p>
            <p className="mt-1.5">
              <span className="font-semibold">Store and product hierarchy are joined on, never
              filtered by.</span> Locations absent from the store master — DCs and hubs — are kept and
              flagged <span className="font-mono">NO - DC/hub</span> rather than dropped; an inner
              join would delete a third of the stock value.
            </p>
          </div>
        )}
      </div>

      {metaErr && (
        <div className="rounded-xl border border-rose-300 dark:border-rose-700 bg-rose-50 dark:bg-rose-900/20 p-3 text-sm text-rose-700 dark:text-rose-300">
          {metaErr}
        </div>
      )}

      {/* ── dates + presets ─────────────────────────────────────────────── */}
      <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-3">
        <div className="flex flex-wrap items-end gap-3">
          <div>
            <label className="block text-[11px] font-semibold uppercase tracking-wide text-gray-500 mb-1">From date</label>
            <input type="date" value={fromDate} onChange={e => setFromDate(e.target.value)}
              className="text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-2.5 py-1.5 bg-white dark:bg-gray-800" />
          </div>
          <div>
            <label className="block text-[11px] font-semibold uppercase tracking-wide text-gray-500 mb-1">To date</label>
            <input type="date" value={toDate} onChange={e => setToDate(e.target.value)}
              className="text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-2.5 py-1.5 bg-white dark:bg-gray-800" />
          </div>

          <div>
            <label className="block text-[11px] font-semibold uppercase tracking-wide text-gray-500 mb-1">
              Variant / article no. / description
            </label>
            <div className="flex items-center gap-1.5 px-2 border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-800" style={{ width: 250 }}>
              <Search size={13} className="text-gray-400 shrink-0" />
              <input value={searchLive} onChange={e => setSearchLive(e.target.value)}
                placeholder="e.g. 1110008198001 or JEANS"
                className="flex-1 min-w-0 text-sm py-1.5 bg-transparent focus:outline-none" />
              {searchLive && (
                <button onClick={() => setSearchLive('')} className="text-gray-400 hover:text-gray-600"><X size={13} /></button>
              )}
            </div>
          </div>

          {/* LEVEL. Article rolls every location the store filters keep into one row per variant,
              so the per-RDC MSA columns read side by side. Store columns, PLANT_TYPE and the CAT
              block drop out; averages and day counts are recomputed for the article. */}
          <div className="flex rounded-lg border border-gray-300 dark:border-gray-600 overflow-hidden text-xs"
            title={'LEVEL — Store: one row per day × location × variant. Article: one row per '
              + 'day × variant, with every location the store filters keep added together (filter '
              + 'Plant type to DC for the article across the RDCs). At Article level the store columns, '
              + 'Plant type and the CAT block are not shown; averages and day counts are recomputed for '
              + 'the article, and are blank when the sale windows come from the stored table.'}>
            {[['store', 'Store'], ['article', 'Article']].map(([k, lab]) => (
              <button key={k} onClick={() => setLevel(k)} disabled={busy}
                className={`px-2.5 py-1.5 transition disabled:opacity-50 ${level === k ? 'bg-sky-600 text-white' : 'text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700'}`}>
                {lab}
              </button>
            ))}
          </div>
          <button onClick={() => setScaled(v => !v)} title="Quantities in thousands, values in lakhs"
            className={`text-xs px-2.5 py-1.5 rounded-lg border transition ${scaled ? 'bg-sky-500 text-white border-sky-500' : 'border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300'}`}>
            K / L
          </button>
          {/* GRC and PO. Each adds a block of columns on the far right and one scan to the
              query, so they are opt-in and say so on hover rather than being on for everyone. */}
          <button onClick={() => setWantGrc(v => !v)} disabled={busy}
            title={'GOODS RECEIVED \u2014 GRC-TD / MTD / YTD Qty and Val on the right, NET of '
              + 'reversals and returns, from the PO Variant Article GRC table (BRONZE.ST_VAR_PO_GRC). '
              + 'Off by default so nobody pays for the extra scan unasked.'}
            className={`text-xs px-2.5 py-1.5 rounded-lg border transition disabled:opacity-50 ${wantGrc ? 'bg-teal-600 text-white border-teal-600' : 'border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300'}`}>
            GRC
          </button>
          <button onClick={() => setWantPo(v => !v)} disabled={busy}
            title={'PENDING PO BY DELIVERY MONTH \u2014 CM \u2026 CM+5 DEL-PEND-PO Qty and Val, from '
              + 'the PO Variant Article table (BRONZE.ST_VAR_PO) as at its last load; on a '
              + 'multi-day range it lands on the last day only. Off by default.'}
            className={`text-xs px-2.5 py-1.5 rounded-lg border transition disabled:opacity-50 ${wantPo ? 'bg-violet-600 text-white border-violet-600' : 'border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300'}`}>
            PO
          </button>
          <button onClick={() => setWantSit(v => !v)} disabled={busy}
            title={'STORE-HUB IN-TRANSIT — SIT Qty and Val per receiving location and variant, '
              + 'from GOLD.HUB_INTRANSIT_HU_ART as at its last refresh; on a multi-day range it lands on '
              + 'the last day only, and adds rows there for variants only in transit. Off by default.'}
            className={`text-xs px-2.5 py-1.5 rounded-lg border transition disabled:opacity-50 ${wantSit ? 'bg-orange-600 text-white border-orange-600' : 'border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300'}`}>
            SIT
          </button>
          <button onClick={() => setWantSto(v => !v)} disabled={busy}
            title={'STO PICKING PENDING — STO_PEN_QTY per picking DC (PLANT) and ST_STO_PEN_QTY per '
              + 'receiving store (STORE), each per variant, from '
              + 'BRONZE.ZWM_PICKING_PEN_PRD_RFC_SF (PEN_QTY) as at its last load; on a multi-day range '
              + 'it lands on the last day only. Off by default.'}
            className={`text-xs px-2.5 py-1.5 rounded-lg border transition disabled:opacity-50 ${wantSto ? 'bg-rose-600 text-white border-rose-600' : 'border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300'}`}>
            STO
          </button>
          <button onClick={() => setWantAch(v => !v)} disabled={busy}
            title={'MTD SALE ACH QTY% / VAL% — each row’s CATEGORY run rate vs its Plan Store Live month '
              + 'budget: (MTD sale ÷ MTD days × days in month) ÷ month budget. Store level: that store × '
              + 'category; Article level: the category across the kept stores; subtotal: overall '
              + '(single day). Off by default.'}
            className={`text-xs px-2.5 py-1.5 rounded-lg border transition disabled:opacity-50 ${wantAch ? 'bg-lime-600 text-white border-lime-600' : 'border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300'}`}>
            ACH
          </button>
          <button onClick={() => setWantGnd(v => !v)} disabled={busy}
            title={'GND — GND ACTUAL_NEW and GND BIG_SIZE_GND (latest gondola entry per store × category, '
              + 'RETAIL_HUB.GONDOLA_ACTUALS) and FLR INSTALLED_FIX / FLR FL_AREA (fixtures and area of the '
              + 'space-plan floors of the row’s division, SLV_SP_STORE_FLOOR). Off by default.'}
            className={`text-xs px-2.5 py-1.5 rounded-lg border transition disabled:opacity-50 ${wantGnd ? 'bg-sky-600 text-white border-sky-600' : 'border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300'}`}>
            GND
          </button>
          <button onClick={() => setWantHv(v => !v)} disabled={busy}
            title={'ARTICLE H/V — the GENERIC article’s GP-PSF against its category’s, over TD, last 7 days '
              + 'and last 4 weeks. D / VV / V / N / H / HH / G when all three land in the same band, else NA. '
              + 'One label per generic, copied to all its variants. Adds ~30-60s (28-day scan). Off by default.'}
            className={`text-xs px-2.5 py-1.5 rounded-lg border transition disabled:opacity-50 ${wantHv ? 'bg-emerald-600 text-white border-emerald-600' : 'border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300'}`}>
            H/V
          </button>
          <button onClick={() => setWantCart(v => !v)} disabled={busy || level === 'article'}
            title={level === 'article'
              ? 'C-ART STATUS is per store × variant - switch to Store level to see it.'
              : 'C-ART STATUS — DISPER of the latest ZDISC_ARTL row per store × variant (SAP markdown '
                + 'master), as stored: 0.5 = 50% off, 250 = Rs 250 off MRP, B1G1. Store level only. Off by default.'}
            className={`text-xs px-2.5 py-1.5 rounded-lg border transition disabled:opacity-50 ${wantCart && level !== 'article' ? 'bg-amber-600 text-white border-amber-600' : 'border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300'}`}>
            C-ART
          </button>
          <button onClick={loadMeta} disabled={loadingMeta}
            className="flex items-center gap-1.5 text-xs px-2.5 py-1.5 rounded-lg border border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-50">
            {loadingMeta ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />} Refresh
          </button>

          <div className="ml-auto flex items-center gap-2">
            <div className="relative" ref={colRef}>
              <button onClick={() => setShowCols(v => !v)} disabled={!cols.length}
                className="flex items-center gap-1.5 text-xs px-2.5 py-1.5 rounded-lg border border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-50">
                <Columns3 size={13} /> Columns {cols.length ? `${visible.length}/${cols.length}` : ''}
              </button>
              {showCols && (
                <div className="absolute z-50 right-0 top-full mt-1.5 w-80 bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-xl shadow-2xl p-2">
                  <div className="flex flex-wrap gap-2 pb-1.5 border-b border-gray-100 dark:border-gray-700 mb-1.5">
                    <button onClick={() => setHidden(new Set())} className="text-[11px] text-sky-600 hover:underline">show all</button>
                    <button onClick={() => setHidden(new Set(cols.filter(c => !keyCols.has(c))))}
                      className="text-[11px] text-rose-600 hover:underline">keys only</button>
                    <button onClick={() => setHidden(new Set(cols.filter(isStockCol)))}
                      className="text-[11px] text-emerald-600 hover:underline">sale only</button>
                    <button onClick={() => setHidden(new Set(cols.filter(isSaleCol)))}
                      className="text-[11px] text-indigo-600 hover:underline">stock only</button>
                    {/* A TOGGLE, not a "…only" preset. The other three each replace the whole
                        hidden set, which is right for picking one family to look at; the
                        reference columns are read BESIDE whichever family you picked, so they
                        have to switch on and off without clearing it. */}
                    <button onClick={() => setHidden(h => {
                        const n = new Set(h);
                        const refs = cols.filter(isRefCol);
                        const off = refs.every(c => n.has(c));
                        refs.forEach(c => (off ? n.delete(c) : n.add(c)));
                        return n;
                      })}
                      className="text-[11px] text-amber-600 hover:underline">
                      {cols.some(isRefCol) && cols.filter(isRefCol).every(c => hidden.has(c)) ? 'show category ref' : 'hide category ref'}
                    </button>
                  </div>
                  <div className="max-h-72 overflow-y-auto space-y-0.5">
                    {cols.map(c => (
                      <button key={c} onClick={() => setHidden(h => { const n = new Set(h); n.has(c) ? n.delete(c) : n.add(c); return n; })}
                        className="flex w-full items-center gap-2 text-[11px] px-2 py-1 rounded text-left hover:bg-gray-100 dark:hover:bg-gray-700">
                        <span className={`w-3 h-3 shrink-0 rounded border ${hidden.has(c) ? 'border-gray-300 dark:border-gray-500' : 'bg-sky-500 border-sky-500'}`} />
                        <span className="truncate font-mono">{c}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
            <button onClick={async () => {
                setExporting(true);
                try {
                  // The two flags ride along, or the download quietly comes back without the
                  // columns the grid is showing - which reads as an export bug rather than as a
                  // flag that was not passed.
                  const { data } = await exportSfVarKpi({ from_date: fromDate, to_date: toDate,
                    stock_tags: stockTags.length ? stockTags : null, fmt: 'csv',
                    col_filters: colFilters, search: search || null,
                    sort_col: sort.col, sort_dir: sort.dir,
                    ref_grc: wantGrc, ref_po: wantPo, ref_sit: wantSit, ref_sto: wantSto, ref_ach: wantAch, ref_gnd: wantGnd, ref_hv: wantHv, ref_cart: wantCart, level });
                  const url = URL.createObjectURL(data);
                  const a = document.createElement('a');
                  a.href = url;
                  a.download = `VAR_SALE_STOCK_${level === 'article' ? 'ARTICLE_' : ''}${fromDate}_to_${toDate}.csv`;
                  a.click();
                  URL.revokeObjectURL(url);
                } catch (e) { toast.error(e.response?.data?.error || e.message); }
                finally { setExporting(false); }
              }} disabled={exporting || !res || !pageCan('export')}
              title={pageCan('export') ? undefined : pageDenyTitle('export')}
              className="flex items-center gap-1.5 text-xs px-2.5 py-1.5 rounded-lg bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-50">
              {exporting ? <Loader2 size={13} className="animate-spin" /> : <Download size={13} />} CSV
            </button>
          </div>
        </div>

        {/* Presets. They only SET the two dates, which is why a custom range is exactly as valid
            as a named one. The STORED table is keyed by anchor day, not by window name, so it
            serves a hand-picked range and a preset the same way. */}
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] uppercase tracking-wide font-semibold text-gray-500 mr-1">Windows</span>
          {PRESETS.map(([name, why, fn]) => {
            const [f, t] = fn(toDate || YDAY);
            const on = f === fromDate && t === toDate;
            return (
              <button key={name} onClick={() => { const [nf, nt] = fn(toDate || YDAY); setFromDate(nf); setToDate(nt); }}
                title={`${why} — ${f} → ${t}`}
                className={`text-[11px] px-2 py-1 rounded-md border transition ${on ? 'bg-violet-500 text-white border-violet-500' : 'border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700'}`}>
                {name}
              </button>
            );
          })}
          <span className="ml-2 text-[11px] text-gray-400">
            each sets From / To relative to the To date — nothing is stored per window
          </span>
        </div>

        {/* What days actually exist, per side. The two are loaded separately, so one can reach
            further back than the other; saying so beats a silently short range. */}
        <div className="mt-2 flex flex-wrap gap-4 text-[11px] text-gray-500 dark:text-gray-400">
          {['sale', 'stock'].map(k => cov[k] && (
            <span key={k}>
              <span className="font-semibold uppercase">{k}</span> loaded:{' '}
              {cov[k].days === 0
                ? <span className="text-amber-600 dark:text-amber-400">nothing yet</span>
                : <><span className="font-mono">{cov[k].minDt}</span>
                    {cov[k].minDt !== cov[k].maxDt && <> → <span className="font-mono">{cov[k].maxDt}</span></>}
                    {' '}· {cov[k].days} day{cov[k].days > 1 ? 's' : ''} · {nFmt(cov[k].rows)} rows
                    {' '}· {cov[k].stores} store{cov[k].stores > 1 ? 's' : ''}</>}
            </span>
          ))}
        </div>

        {/* WHICH SOURCE SERVED THE SALE COLUMNS, and whether the stored one covers this range.
            Not a footnote: while the day-wise fact is short of history the two sources give
            genuinely different MTD / QTR / YTD, and a reader comparing yesterday's screenshot to
            today's has no other way to tell which they are looking at. */}
        <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11px]">
          <span className="font-semibold uppercase text-gray-500 dark:text-gray-400">Sale windows</span>
          {res?.saleSource === 'stored' ? (
            <span className="rounded-md bg-violet-100 dark:bg-violet-900/40 text-violet-700 dark:text-violet-300 px-1.5 py-0.5 font-semibold"
              title="Read from the stored KPI table (db-scripts/309): computed from VBRP at load time, so MTD / QTR / YTD do not depend on the day-wise fact holding those days.">
              stored
            </span>
          ) : res?.saleSource === 'computed' ? (
            <span className="rounded-md bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-300 px-1.5 py-0.5 font-semibold"
              title="Re-aggregated from the day-wise fact. Every window is only as complete as the DAYS inside it that have been loaded.">
              computed
            </span>
          ) : null}
          <span className="text-gray-500 dark:text-gray-400">
            {/* WHILE /params IS IN FLIGHT WE KNOW NOTHING, so say that. storedAnchors starts empty,
                and treating empty-because-unloaded as empty-because-absent made this strip announce
                "no stored windows" for an anchor that was in fact fully stored - a false negative
                that reads exactly like the bug it is supposed to report. */}
            {loadingMeta && !(meta.storedAnchors || []).length
              ? <span className="inline-flex items-center gap-1"><Loader2 size={11} className="animate-spin" /> checking which days have stored windows…</span>
              : rangeDays.length === 0 ? null
              : nStored === rangeDays.length
                ? <>all {rangeDays.length} day{rangeDays.length > 1 ? 's' : ''} of this range have stored windows</>
                : nStored === 0
                  ? <>no stored windows for this range — <span className="text-amber-600 dark:text-amber-400">MTD / QTR / YTD are only as good as the days loaded into the day-wise fact</span></>
                  : <span className="text-amber-600 dark:text-amber-400">
                      only {nStored} of {rangeDays.length} days have stored windows, so the grid falls back to computed
                    </span>}
          </span>
          {cov.kpi && cov.kpi.days > 0 && (
            <span className="text-gray-400">
              · stored anchors: {cov.kpi.days} day{cov.kpi.days > 1 ? 's' : ''} · {nFmt(cov.kpi.rows)} rows
            </span>
          )}
        </div>

        <div className="mt-2 pt-2 border-t border-gray-100 dark:border-gray-700">
          <button onClick={() => setShowFilters(v => !v)}
            className="flex items-center gap-1.5 text-xs text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200">
            <SlidersHorizontal size={13} /> Filters
            {(nFilters + stockTags.length) > 0 && (
              <span className="rounded-full bg-violet-500 text-white px-1.5 py-0.5 text-[10px] font-semibold">{nFilters + stockTags.length}</span>
            )}
            {showFilters ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          </button>
          {showFilters && (
            <div className="mt-2 flex flex-wrap items-end gap-3">
              <MultiPicker label="Stores" options={meta.stores} value={stores} onChange={setStores} />
              <MultiPicker label="Maj-Cats" options={meta.majCats} value={majCats} onChange={setMajCats} width={200} />
              <MultiPicker label="Segments" options={meta.segs} value={segs} onChange={setSegs} width={130} />
              <MultiPicker label="Colours" options={meta.colors} value={colors} onChange={setColors} width={150} />
              <MultiPicker label="Sizes" options={meta.sizes} value={sizes} onChange={setSizes} width={130} />
              {/* Stock tags. Picking nothing means "the usual columns", which is every tag EXCEPT
                  the warehouse-number × storage-type family (SDC_/V2R_/V2S_) — 98 pairs is 196
                  columns and the grid is already wide. The hint under the picker says so, because
                  a column you have to ask for otherwise reads as a column that did not load. */}
              <MultiPicker label="Stock tags" options={meta.stockTags} value={stockTags} onChange={setStockTags} width={170} />
              {!stockTags.length && (meta.defaultOffTags?.length > 0) && (
                <span className="text-[11px] text-gray-400 max-w-[260px] leading-tight">
                  {meta.defaultOffTags.length} LQUA warehouse × type tags
                  (<span className="font-mono">SDC_V01</span>, <span className="font-mono">V2R_E01</span>…)
                  are not in the default — tick them above to add them.
                </span>
              )}
              {ENRICH_FILTERS.filter(k => (meta.enrichOpts?.[k] || []).length).map(k => (
                <MultiPicker key={k} label={LABELS[k] || k} options={meta.enrichOpts[k]}
                  value={enrichSel[k] || []} onChange={(v) => setEnrichSel(a => ({ ...a, [k]: v }))} width={150} />
              ))}
              {(nFilters + stockTags.length) > 0 && (
                <button onClick={() => { setStores([]); setMajCats([]); setSegs([]); setColors([]); setSizes([]); setStockTags([]); setEnrichSel({}); }}
                  className="text-xs px-2.5 py-1.5 rounded-lg border border-rose-300 dark:border-rose-700 text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-900/20">
                  Clear all
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      {/* ── load from proc ──────────────────────────────────────────────── */}
      <div className="rounded-xl border border-emerald-200 dark:border-emerald-800/60 bg-emerald-50/60 dark:bg-emerald-900/10 p-3">
        <button onClick={() => setShowLoad(v => !v)}
          className="flex items-center gap-1.5 text-xs font-semibold text-emerald-900 dark:text-emerald-300">
          <DatabaseZap size={13} /> Load from proc
          <span className="font-normal text-emerald-700/70 dark:text-emerald-400/70">
            — pick a date range, it deletes those days and re-inserts them
          </span>
          {showLoad ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        </button>
        {showLoad && (
          <div className="mt-2 flex flex-wrap items-end gap-2">
            <label className="flex flex-col gap-0.5">
              <span className="text-[9px] uppercase tracking-wide text-gray-500">From</span>
              <input type="date" value={loadFrom} onChange={e => setLoadFrom(e.target.value)} max={YDAY}
                className="text-xs border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 bg-white dark:bg-gray-800" />
            </label>
            <label className="flex flex-col gap-0.5">
              <span className="text-[9px] uppercase tracking-wide text-gray-500">To</span>
              <input type="date" value={loadTo} onChange={e => setLoadTo(e.target.value)} max={YDAY}
                className="text-xs border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 bg-white dark:bg-gray-800" />
            </label>
            {/* A div, NOT a label: <button> is a labelable element, so a wrapping <label> forwards
                the click to it and the dropdown toggles twice - opening and shutting on one press.
                The date fields above stay labels because an <input> gains nothing from the same
                treatment. */}
            <div className="flex flex-col gap-0.5">
              <span className="text-[9px] uppercase tracking-wide text-gray-500">Store (optional)</span>
              {/* allStores, not stores: this offers every store that EXISTS, since you pick one
                  here precisely because it has NOT been loaded yet. meta.stores is the
                  already-loaded list and belongs to the grid filter above. */}
              <div title="Leave empty for every store. With stores picked, only those stores' days are deleted and re-inserted.">
                <MultiPicker label="STORES" options={meta.allStores || meta.stores || []}
                  value={loadStores} onChange={setLoadStores} width={160} />
              </div>
            </div>
            <button title={!pageCan('manage') ? pageDenyTitle('manage') : undefined} onClick={runLoad} disabled={loadBusy || !pageCan('manage')}
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50">
              {loadBusy ? <Loader2 size={13} className="animate-spin" /> : <DatabaseZap size={13} />}
              {loadBusy ? 'Loading…' : 'Load from proc'}
            </button>
            {/* Deliberately beside the day-wise loader and not inside it: it takes the TO DATE,
                not the panel's From/To, because a window is anchored on ONE day. Sharing the store
                picker is intentional - "which stores" means the same thing to both. */}
            <button onClick={runKpiStore} disabled={kpiBusy || !pageCan('manage')}
              title={!pageCan('manage') ? pageDenyTitle('manage') : (`Computes and SAVES TD / MTD / QTR / L7D / L4W / YTD / L6M / LYSP for ${toDate} straight from VBRP, so those windows are right without backfilling the day-wise fact.`)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-violet-600 px-3 py-2 text-xs font-semibold text-white hover:bg-violet-700 disabled:opacity-50">
              {kpiBusy ? <Loader2 size={13} className="animate-spin" /> : <DatabaseZap size={13} />}
              {kpiBusy ? 'Storing…' : `Store KPI windows for ${toDate}`}
            </button>
            <p className="w-full text-[11px] text-gray-500 dark:text-gray-400">
              <span className="font-semibold text-violet-700 dark:text-violet-300">Store KPI windows</span> is
              the one to use when MTD / QTR / YTD look short: it computes those windows for the
              <span className="font-semibold"> To date</span> from VBRP and saves them, so they are right
              immediately — no day-wise backfill needed. The grid then reads the stored numbers for any
              range whose every day has them. ~2.4 crore rows for all stores.
            </p>
            <p className="w-full text-[11px] text-gray-500 dark:text-gray-400">
              Runs both day-wise loaders. Existing rows for the range{loadStores.length ? ' at those stores' : ''} are
              <span className="font-semibold"> deleted and re-inserted</span>, so it is safe to re-run
              {loadStores.length ? ' and leaves other stores alone' : ''}. Sale is ~3.3 lakh rows a day,
              stock ~1.97 crore — the range is capped at 31 days.
            </p>
          </div>
        )}
      </div>

      {/* ── is the range this page is about to total actually loaded? ────
          Sits ABOVE the totals on purpose. Every window here is a SUM over the
          From/To range of the day-wise facts, so a day loaded for one store is
          summed in as one store and the total below prints exactly like a whole
          one. Nothing else on this page can tell those two apart. */}
      <MisRangeHealth from={fromDate} to={toDate} className="mb-1" />

      {/* ── the split, and the range totals ─────────────────────────────── */}
      {summary && (
        <>
          <div className="grid gap-2" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(190px, 1fr))' }}>
            {[['Variants in scope', summary.unionKeys, 'sale in range OR stock at end', 'text-gray-800 dark:text-gray-100'],
              ['Sale and stock', summary.both, 'selling from stock it holds', 'text-emerald-600 dark:text-emerald-400'],
              ['Stock, no sale', summary.stockOnly, 'holding it, not selling it', 'text-amber-600 dark:text-amber-400'],
              ['Sale, no stock', summary.saleOnly, 'sold out, or sold from stock that moved', 'text-sky-600 dark:text-sky-400'],
            ].map(([label, n, why, cls]) => (
              <div key={label} className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-2.5">
                <div className="text-[11px] uppercase tracking-wide font-semibold text-gray-500">{label}</div>
                <div className={`mt-0.5 text-lg font-bold tabular-nums ${cls}`}>{nFmt(n)}</div>
                <div className="text-[11px] text-gray-400">
                  {label !== 'Variants in scope' && <span className="font-semibold">{pct(n, summary.unionKeys)} · </span>}{why}
                </div>
              </div>
            ))}
          </div>
          {summary.sale && (
            <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 px-3 py-2 flex flex-wrap gap-x-6 gap-y-1 text-xs">
              <span className="text-[11px] uppercase tracking-wide font-semibold text-gray-500">
                Range totals · {fromDate} → {toDate}
              </span>
              <span>Sale V <span className="font-semibold tabular-nums">{nFmt(Math.round(summary.sale.SALE_V || 0))}</span></span>
              <span>Sale Q <span className="font-semibold tabular-nums">{nFmt(Math.round(summary.sale.SALE_Q || 0))}</span></span>
              <span>GM V <span className="font-semibold tabular-nums">{nFmt(Math.round(summary.sale.GM_V || 0))}</span></span>
              <span>Disc V <span className="font-semibold tabular-nums">{nFmt(Math.round(summary.sale.DISCOUNT_V || 0))}</span></span>
              <span className="text-gray-400">{summary.sale.days} selling day{summary.sale.days === 1 ? '' : 's'} in range</span>
            </div>
          )}
        </>
      )}

      {/* ── grid ───────────────────────────────────────────────────────── */}
      <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 overflow-hidden">
        <div className="flex items-center justify-between px-3 py-2 border-b border-gray-100 dark:border-gray-700">
          <div className="text-xs text-gray-500 dark:text-gray-400">
            {busy ? <span className="flex items-center gap-1.5"><Loader2 size={13} className="animate-spin" /> loading…</span>
              : res ? <>{nFmt(res.total)} store × variant rows · showing {nFmt(res.rows.length)}</>
              : 'no data'}
          </div>
          {res && (
            <div className="flex items-center gap-1.5 text-xs">
              <button onClick={() => setPage(p => Math.max(1, p - 1))} disabled={page <= 1 || busy}
                className="px-2 py-1 rounded border border-gray-300 dark:border-gray-600 disabled:opacity-40">Prev</button>
              <span className="text-gray-500">page {nFmt(page)} / {nFmt(totalPages)}</span>
              <button onClick={() => setPage(p => Math.min(totalPages, p + 1))} disabled={page >= totalPages || busy}
                className="px-2 py-1 rounded border border-gray-300 dark:border-gray-600 disabled:opacity-40">Next</button>
            </div>
          )}
        </div>
        <div className="overflow-auto" style={{ maxHeight: '62vh' }}>
          <table className="min-w-full text-xs">
            <thead className="sticky top-0 z-10 bg-gray-50 dark:bg-gray-900">
              <tr>
                {visible.map(c => (
                  <th key={c} onClick={() => toggleSort(c)} title={headTitle(c)}
                    className={`px-2 py-2 whitespace-nowrap font-semibold border-b border-gray-200 dark:border-gray-700 cursor-pointer select-none hover:bg-gray-100 dark:hover:bg-gray-800 ${isMetric(c) ? 'text-right' : 'text-left'} ${
                      isSaleCol(c) ? 'text-emerald-700 dark:text-emerald-300'
                        // A shade off stock's indigo, not a colour of its own: a split column IS
                        // stock, but it is a SLICE of a tag rather than a tag, and it sits at the
                        // far right past the amber CAT block where a reader needs to see the
                        // block change without reading every header.
                        : isStockCol(c) && splitParts(c) ? 'text-sky-700 dark:text-sky-300'
                        : isStockCol(c) ? 'text-indigo-700 dark:text-indigo-300'
                        // Its own colour, because it is its own KIND of number: a category
                        // figure sitting on an article row. Sharing sale's green would invite
                        // exactly the reading the column must not get.
                        : isArtCol(c) ? 'text-teal-700 dark:text-teal-300'
                        : isRefCol(c) ? 'text-amber-700 dark:text-amber-300'
                        // GRC and PO each get their own, for the reason ACT got one: they are
                        // their own KIND of number - what came IN and what is ON ORDER - and
                        // sharing sale's green or stock's indigo would invite exactly the
                        // reading they must not get.
                        : isGrcCol(c) ? 'text-cyan-700 dark:text-cyan-300'
                        : isPoCol(c) ? 'text-fuchsia-700 dark:text-fuchsia-300'
                        : isSitCol(c) ? 'text-orange-700 dark:text-orange-300'
                        : isStoCol(c) ? 'text-rose-700 dark:text-rose-300'
                        : isAchCol(c) ? 'text-lime-700 dark:text-lime-300'
                        : isGndCol(c) ? 'text-sky-700 dark:text-sky-300'
                        : isHvCol(c) ? 'text-emerald-700 dark:text-emerald-300'
                        : isCartCol(c) ? 'text-amber-700 dark:text-amber-300'
                        : 'text-gray-700 dark:text-gray-200'}`}>
                    <span className="inline-flex items-center gap-1">
                      {headLabel(c)}
                      {sort.col === c && (sort.dir === 'asc' ? <ArrowUp size={10} /> : <ArrowDown size={10} />)}
                    </span>
                  </th>
                ))}
              </tr>
              {/* SUBTOTAL ROW. Inside <thead>, which is already sticky, so it pins with the header
                  as one block - no second sticky offset to keep in step with the header's height.
                  It scrolls sideways with the columns, which a summary strip above the grid cannot
                  do across 292 of them, and a total you have to scroll to find is one nobody reads. */}
              <tr className="bg-violet-50 dark:bg-violet-900/25">
                {visible.map((c, k) => {
                  const isFirst = k === 0;
                  const v = totals?.totals?.[c];
                  // A measure with no entry in the payload was SUPPRESSED, not zero: on a multi-day
                  // range the cumulative windows overlap and adding them counts days twice.
                  const suppressed = isMetric(c) && totals && !(c in (totals.totals || {}));
                  return (
                    <td key={c}
                      title={isFirst
                        ? `Subtotal over all ${nFmt(totals?.rows || 0)} rows matching the current filters — not just this page`
                        : suppressed && isRefCol(c)
                          ? `${headLabel(c)} is never totalled, on any range. It is a CATEGORY `
                            + 'figure repeated on every variant in that category, so adding the '
                            + 'column counts the category once per article. Read it across the '
                            + 'row, against this variant — or use the Day Ref Data page, where '
                            + 'the category IS the row.'
                        : suppressed && isAchCol(c)
                          ? `${headLabel(c)} has no subtotal over a ${totals?.days}-day range: each `
                            + 'day carries its own month-to-date, so combining days overlaps. Pick a '
                            + 'single To date for the overall ACH.'
                        : suppressed
                          ? `${headLabel(c)} cannot be totalled over a ${totals?.days}-day range. `
                            + (isStockCol(c)
                                ? 'Stock is a POSITION at each day, not a flow — adding two days of it '
                                  + 'counts the same garment twice, which is stock-days, not stock.'
                                : 'Each row carries its own window, so adding them down the column '
                                  + 'counts the same days twice (a cumulative window overlaps; Range is '
                                  + 'simply repeated on every row).')
                            + ' TD is the only column that adds up here — or pick a single day.'
                          : undefined}
                      className={`px-2 py-1.5 whitespace-nowrap font-semibold border-b-2 border-violet-200 dark:border-violet-800 ${
                        isMetric(c) ? 'text-right tabular-nums' : 'text-left'} ${
                        suppressed ? 'text-amber-500/70 dark:text-amber-400/60 font-normal'
                                   : 'text-violet-800 dark:text-violet-200'}`}>
                      {isFirst
                        ? (totalsBusy ? <span className="inline-flex items-center gap-1 font-normal text-violet-600 dark:text-violet-300"><Loader2 size={11} className="animate-spin" /> subtotal…</span>
                           : totalsErr ? <span className="font-normal text-amber-600 dark:text-amber-400">subtotal failed</span>
                           : <span>SUBTOTAL</span>)
                        : !isMetric(c) ? ''
                        : suppressed ? '—'
                        : (v === null || v === undefined) ? (totalsBusy ? '' : '—')
                        : fmtCell(c, v)}
                    </td>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {(res?.rows || []).map((r, i) => (
                <tr key={i} className="odd:bg-white even:bg-gray-50/60 dark:odd:bg-gray-800 dark:even:bg-gray-800/50">
                  {visible.map(c => {
                    const idx = cols.indexOf(c);
                    const blank = isMetric(c) && (r[idx] === null || r[idx] === undefined || r[idx] === '');
                    return (
                      <td key={c}
                        className={`px-2 py-1 whitespace-nowrap ${isMetric(c) || NUMERIC_ATTRS.has(c) ? 'text-right tabular-nums' : ''} ${blank ? 'text-gray-300 dark:text-gray-600' : ''} ${c === 'GEN_ART_DESC' ? 'max-w-[240px] truncate' : ''}`}
                        title={c === 'GEN_ART_DESC' ? String(r[idx] ?? '') : undefined}>
                        {isHvCol(c) && HV_TONE[r[idx]]
                          ? <span className={`inline-block min-w-[2rem] text-center px-1.5 rounded text-[11px] font-semibold ${HV_TONE[r[idx]]}`}>{r[idx]}</span>
                          : fmtCell(c, r[idx])}
                      </td>
                    );
                  })}
                </tr>
              ))}
              {!busy && res && res.rows.length === 0 && (
                <tr><td colSpan={visible.length || 1} className="px-3 py-6 text-center text-gray-400">
                  no rows for this range and filter
                </td></tr>
              )}
              {!res && !busy && (
                <tr><td colSpan={1} className="px-3 py-6 text-center text-gray-400">
                  Nothing loaded for this range — use “Load from proc” above.
                </td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
