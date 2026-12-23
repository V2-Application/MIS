/* Snowflake MIS — report builder and viewer.
 *
 * Two components, one file, because they share every helper and a definition is the only thing
 * that passes between them:
 *
 *   SfMisReportManager   list saved reports, and build or edit one
 *   SfMisReportView      run a saved report by its URL slug (the sidebar tabs land here)
 *
 * A definition is {group_by, windows, measures, stock_tags, filters}. Nothing is stored per
 * report — the server re-aggregates from the day-wise facts on every run, so a saved report can
 * never disagree with the source it came from.
 */
import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { useParams, useNavigate, Link } from 'react-router-dom';
import { Loader2, Plus, Trash2, Pencil, Copy, Download, Play, Save, Search,
         ChevronDown, ChevronRight, Users, Lock, BarChart3, LayoutGrid,
         Upload, FileSpreadsheet, FolderOpen, Filter, ArrowUp, ArrowDown,
         X, Database, Rows3, History, TrendingUp, Truck, CalendarRange, Scale, Palette, Zap, Layers, Shirt, Droplet, Grid3x3,
         Target } from 'lucide-react';
import toast from 'react-hot-toast';
import MisRangeHealth from '../components/MisRangeHealth';
import { BuilderHeader, BuilderIdentity, BuilderFrame } from '../components/ReportBuilder';
import { ReportListHeader, ReportListEmpty, ReportCard } from '../components/ReportList';
import { getSfMisCatalogue, misMasterValues, listSfMisReports, saveSfMisReport, deleteSfMisReport,
         runSfMisReport, exportSfMisReport, getSfMisTemplate, getSfMisTemplateInfo,
         uploadSfMisTemplate, exportSfMisTemplateXlsx, misDumpNow,
         misDumpStatus, misColumnValues, startMisBook, downloadMisBook } from '../services/api';
import { pageCan, pageDenyTitle } from '../services/permGate';
import { copyText } from '../lib/clipboard';
import { IN_OP, IS_LIST, LIKE_OPS, TXT_OPS, NUM_OPS, MAX_IN_VALUES, condLabel, splitConds,
         condsToDef, condsFromDef } from '../lib/misConds';
import MisConditions from '../components/MisConditions';
import ValuePicker from '../components/ValuePicker';
import MisBookSheets from '../components/MisBookSheets';
import { sheetRow, sheetsProblem } from '../lib/misBook';
import ColumnMenu from '../components/ColumnMenu';
import TreeGrid from '../components/TreeGrid';
import { ReportToolbar, RowsByChips, fullCls } from '../components/ReportToolbar';
import { currentUsername, isMine } from '../services/api';

const PAGE_SIZE = 200;
/* THE ONE DIMENSION THE REPORT PAGE CAN FILTER ON WITHOUT THE REPORT CARRYING IT.
   Every other filter on that page hangs off a column header, so it can only ever name a
   column the report prints. Article type is asked for against reports that do not group by
   it - "the same store x category sale, core articles only" - and a dimension filter goes
   into the INNER scan, so it needs no column of its own (see condsToDef).

   A const because three places name it: the picker, the layout-flip prune that must not drop
   it for not being a column, and the reset when the slug changes.

   Filtering on it BLANKS the Sale Plan and Month Plan blocks - neither plan is planned by
   article type, and the engine returns nothing rather than the unfiltered plan sitting beside
   filtered sale (PLAN_DIMS / MPLAN_DIMS in sf_mis_report.py). The picker's tooltip says so
   when the report actually has those columns. */
const QUICK_DIM = 'ART_TYPE';
/* The dated subfolder every dump writes into, mirroring _dateStamp() in the dump runner: the RUN
   date in the server's local time, YYYY_MM_DD. Only ever used to TELL somebody where the files
   went - the server picks the real name - so drifting by a midnight is a stale hint, not a bug. */
const dateStamp = (d = new Date()) => `${d.getFullYear()}_${String(d.getMonth() + 1).padStart(2, '0')}`
                                    + `_${String(d.getDate()).padStart(2, '0')}`;
const iso = (d) => d.toISOString().slice(0, 10);
// Yesterday in IST. The facts are loaded a day behind, so today is always empty and defaulting to
// it would make every new report open on a blank grid.
const IST_YDAY = () => iso(new Date(Date.now() + 5.5 * 3600e3 - 864e5));

// S_ sale, K_ stock, R_ Day Ref, P_ Sale Plan - all four are <prefix><tag>__<measure>.
// P_ BELONGS HERE. It was left out when the Sale Plan block was added, and the cost was silent:
// a plan column fell through every rule keyed off this - no header label, no en-IN grouping, no
// K/L divisor, and isVal read it as text - so P_MTD__SALE_PLAN_V printed as a raw float, left
// aligned, beside a sale column showing the same magnitude in lakhs.
const isMetric = (c) => (c.startsWith('S_') || c.startsWith('K_') || c.startsWith('R_')
                         || c.startsWith('P_') || c.startsWith('M_') || c.startsWith('G_')
                         || c.startsWith('O_') || c.startsWith('L_') || c.startsWith('D_')
                         || c.startsWith('W_') || c.startsWith('V_') || c.startsWith('A_') || c.startsWith('U_') || c.startsWith('N_') || c.startsWith('Y_') || c.startsWith('T_') || c.startsWith('C_') || c.startsWith('B_') || c.startsWith('I_')
                         || c.startsWith('X_') || c.startsWith('H_') || c.startsWith('J_') || c.startsWith('Z_')
                         || c.startsWith('Q_') || c.startsWith('TR_') || c.startsWith('TS_') || c.startsWith('TC_'))
                         && c.includes('__') && !isPvDate(c) && !isDcTrHv(c);
/* A count of DAYS, never of pieces or rupees - so the K/L divisor must leave it alone. Sale has
   three (SAL_DAYS, GM_DAYS, DATA_DAYS) and GRC has one, and all four are spelled the same way. */
const isDayCount = (c) => (c.startsWith('S_') || c.startsWith('G_'))
                          && c.split('__')[1]?.endsWith('DAYS');

/* A GRC column: G_<window>__<measure>, the goods-receipt ledger summed over one window. It is
   windowed exactly like sale, so it reads its left half from WIN_LABEL as S_ and R_ and P_ do.
   Coloured apart because it answers a different question over the same days - what CAME IN, not
   what went out - and a reader scanning a wide sheet should not have to read the prefix. */
const isGrcCol = (c) => c.startsWith('G_') && c.includes('__');
/* A PO column: O_PO__<measure>, the open order book. There is only ever the one period - see the
   PO block in sf_mis_report.py for why a window reading of that view does not exist. */
const isPoCol = (c) => c.startsWith('O_') && c.includes('__');
/* A PO / GRC (PO VARIANT) column: V_PV__<KPI>, the Variant Article page's KPIs off the PO Variant
   Article tables. The KPI name IS the label, as the user wrote it. The two store 311 dates are
   text, not measures - never right-aligned or K/L-scaled. */
const isPvCol = (c) => c.startsWith('V_PV__');
const PV_DATE_KPIS = new Set(['ST LAST GRC DATE', 'ST FIRST GRC DATE', 'F_GRC_DATE', 'L_GRC_DATE']);
const isPvDate = (c) => isPvCol(c) && PV_DATE_KPIS.has(c.slice(6));
/* GRC and PO measures that count ROWS rather than measuring pieces or rupees. They end in neither
   _Q nor _V, so the general divisor below would have read them as values and printed a
   35,244-line receipt count as 0.35 - the same trap TRF_OP_STK sprang on the month block. */
const COUNT_MEAS = new Set(['GRC_LINES', 'PO_LINES', 'PO_COUNT']);
const isCountCol = (c) => (isGrcCol(c) || isPoCol(c))
                          && COUNT_MEAS.has(c.slice(c.indexOf('__') + 2));

/* A MONTH PLAN column: M_<month>__<measure>, one of the four monthly plans read at one month.
   The double underscore is what makes this safe - no dimension in the catalogue carries one, and
   several product-master attributes (M_MACRO_MVGR, M_ACC_COL, M_BLT_MAIN_STYLE) start with M_. */
const isMonthCol = (c) => c.startsWith('M_') && c.includes('__');
const monthMeasOf = (c) => c.slice(c.indexOf('__') + 2);
/* Month measures that are NEITHER a value nor a quantity, so the K/L toggle must leave them alone.
   Cover Days is a day count; scaling it would print 21 days as 0.02 K. */
const MONTH_PLAIN = new Set(['TRF_COVER_DAY']);
/* A PLAN STORE LIVE column: L_<YYYYMM>[_<RDC>]__<measure>, from VW_PLAN_STORE_LIVE. Its months are
   DYNAMIC - 'ALL' / 'FWD' resolve against whatever the view holds at run time - so a month the
   next Sync adds simply appears as more columns. GANDOLA is a fixture COUNT, so the K/L divisor
   leaves it alone exactly as it leaves Cover Days. */
const isLiveCol = (c) => c.startsWith('L_') && c.includes('__');
/* A DISP VS SALE column: D_<YYYYMM>__<measure>, from VW_MIS_DISP_VS_SALE, on the same dynamic month
   axis. Its % measures arrive already x100 (recomputed on the group's totals by the engine), and
   fixture counts and density are small plain numbers - only the _Q / _V ones meet the K/L divisor. */
const isDvsCol = (c) => c.startsWith('D_') && c.includes('__');
const isDvsPct = (c) => isDvsCol(c) && c.endsWith('_PCT');
const isDvsPlain = (c) => isDvsCol(c) && !/_(Q|V)$/.test(c);
const LIVE_PLAIN = new Set(['GANDOLA']);
/* An AUTO SALE column: A_<YYYYMM>__<measure>, the approved Gen-Art Colour plan
   (VW_AUTO_GENCLR_SLIM_LIVE), on the same dynamic month axis. Store x gen article x NEW_COLOR_CODE -
   finer rows (article, raw COLOR, size ...) read blank. */
const isAsgCol = (c) => c.startsWith('A_') && c.includes('__');
/* An AUTO SALE LIVE column: U_<YYYYMM>__<measure>, the approved Auto Sale plan (VW_AUTO_SALE_LIVE),
   store x category, on the same dynamic month axis. Its value measures do not all end in _V
   (SALE_V_RXL_CAP, BGT_SALE_V_PD, BTM_UP_RXL ...), so they are named here for the K/L divisor. */
const isAusCol = (c) => c.startsWith('U_') && c.includes('__');
/* An AUTO SALE VENDOR column: N_<YYYYMM>__<measure>, the approved vendor grid (VW_AUTO_SALE_GRID_VND_LIVE),
   store x category x vendor. Same two measures as Auto Sale Live's RXL close, same K/L rule. */
const isVndCol = (c) => c.startsWith('N_') && c.includes('__');
/* An AUTO SALE YARN column: Y_<YYYYMM>__<measure>, the approved yarn grid (VW_AUTO_SALE_GRID_YRN_LIVE),
   store x category x M_FAB_MAIN_MVGR_2. Same measures and K/L rule as the vendor grid. */
const isYrnCol = (c) => c.startsWith('Y_') && c.includes('__');
/* An AUTO SALE FIT column: T_<YYYYMM>__<measure>, the approved fit grid
   (VW_AUTO_SALE_GRID_FIT_LIVE), store x category x M_FIT. Same measures and K/L rule as the vendor grid. */
const isFitCol = (c) => c.startsWith('T_') && c.includes('__');
/* An AUTO SALE COLOUR column: C_<YYYYMM>__<measure>, the approved colour grid
   (VW_AUTO_SALE_GRID_CLR_LIVE), store x category x COLOR_CODE. Same measures and K/L rule as the vendor grid. */
const isClrCol = (c) => c.startsWith('C_') && c.includes('__');
/* A BUDGET GRID column: B_<YYYYMM>_<LVL>__<measure>, the live grid budget sale + display at one of
   seven grid levels (VW_GRID_SALE_DISP_<LVL>_LIVE: RNG_SEG, MVGR1, MVGR2, SZ, FIT, CLR, VND),
   store x category x that level's value. Rupees; value = ends in _V. */
const GSD_LEVEL_LABEL = { RNG_SEG: 'Range Seg', MVGR1: 'Fab MVGR-1', MVGR2: 'Fab MVGR-2', SZ: 'Size',
  FIT: 'Fit', CLR: 'Colour', VND: 'Vendor' };
const isGsdCol = (c) => c.startsWith('B_') && c.includes('__');
/* An AUTO SALE (AJAY) column: I_<YYYYMM>_<LVL>__<measure>, the approved Auto Sale run
   (VW_AUTO_SALE_AJAY_AUTO_LIVE at Maj Cat, VW_AUTO_SALE_AJAY_GRID_AUTO_<LVL>_LIVE per grid level).
   Rupees; a value has VAL in its name, FIX is a fixture count (never K/L scaled), the rest pieces. */
const ASA_LEVEL_LABEL = { MJ: 'Maj Cat', SEG: 'Segment', SZ: 'Size', VND: 'Vendor', YRN: 'Yarn',
  WVE: 'Weave', FIT: 'Fit', CLR: 'Colour' };
const isAsaCol = (c) => c.startsWith('I_') && c.includes('__');
const AUS_VAL = new Set(['SALE_V_RXL_CAP', 'FINAL_V', 'AUTO_V', 'BTM_UP_RXL', 'BGT_SALE_V', 'BGT_SALE_V_PD',
  'TTL_MONTH_SALE_V', 'TTL_REM_SALE_V', 'AUTO_SALE_V_PD', 'REM_BGT_SALE_V', 'FINAL_REM_AVG_V', 'FINAL_MONTH_AVG_V']);
/* A DAY TREND column: W_<window>__<kpi>, the TD / L7D / L30D / MTD averages of the ST-MJ-TR day trend
   report. The _Q / _V averages meet the K/L divisor like any sale column; area, PSF and STR are
   plain numbers. */
const isDtwPlain = (c) => c.startsWith('W_') && c.includes('__') && !/_(Q|V)$/.test(c);
/* An RXL column: X_<window>__<measure>, the store x day RXL sale (VW_STORE_DAY_RXL_SALE) over one
   sale window, or X_CM__<measure> for the To date's calendar month (full / remaining). Values are
   rupees and meet the K/L divisor like sale; PSF is rupees per sq ft and is never divided. */
const RXL_PERIOD = 'CM';
/* A REPORT TREND column: TR_<window>__<kpi> (TR_NOW__ for the three without a window) - only dc-mj
   (SILVER.VW_DT_DC_MJ_TR on DIV x SUB_DIV x MAJ_CAT x SEG), st-mj (SILVER.VW_DT_ST_MJ_TR on
   ST_CD x MAJ_CAT x SEG) and st-mj-gen-clr (SILVER.VW_DT_ST_MJ_GEN_CLR_TR on ST_CD x GEN_ART_NUMBER x
   NEW_COLOR_CODE x MAJ_CAT x SEG) and dc-mj-gen-clr (SILVER.VW_DT_DC_MJ_GEN_CLR_TR, same keys less ST_CD; its TC_
   columns are DC-MJ's SILVER.VW_DT_DC_MJ_TR) have them, Day Wise Trend views read live. TS_ is a
   report's SECOND trend table - st-mj-gen-clr also reads ST-MJ's (SILVER.VW_DT_ST_MJ_TR on ST_CD x MAJ_CAT x SEG).
   Like W_: _Q / _V averages meet the K/L divisor; the rest are plain. */
/* dc-mj-gen-clr and st-mj-gen-clr only: H/V STATUS, a TEXT label (D / VV / V / N / H / HH / G / NA) - so, like E_, not in
   isMetric. A function declaration: isMetric sits above this line. */
function isDcTrHv(c) { return c === 'TR_NOW__HV_STATUS'; }
const isDcTrCol = (c) => /^T[RSC]_/.test(c) && c.includes('__');
const isDcTrPlain = (c) => isDcTrCol(c) && !/_(Q|V)$/.test(c);
/* st-mj-gen-clr, the st-mj-<attribute> and dc-mj-<attribute> reports, dc-mj-gen-clr: AVG SALE / GP PSF as a % of the same KPI of the row's category in the
   ST-MJ / DC-MJ trend (x 100). st-mj: its own as a % of the same category's in the DC-MJ trend. */
const isDcTrPct = (c) => isDcTrCol(c) && c.endsWith('_PSF_PCT');
const dcTrKpi = (k) => k === 'HV_STATUS' ? 'H/V STATUS' : k.replace(/_PCT$/, '%').replace(/_/g, '-');
const isRxlCol = (c) => c.startsWith('X_') && c.includes('__');
const isRxlPlain = (c) => isRxlCol(c) && c.endsWith('__RXL_PSF');
/* A SALE ACH column: H_MTD__MTD_SALE_ACH_QTY_PCT / _VAL - (MTD sale / MTD days x days in month) /
   the Plan Store Live month budget, already a PERCENT from the engine (73.2 = 73.2%), so it never
   meets the K/L divisor. Headed by its own name, "MTD SALE ACH QTY%", as the user asked. */
const isAchCol = (c) => c.startsWith('H_') && c.includes('__');
/* A GND column: J_NOW__GND_ACTUAL_NEW / _BIG_SIZE_GND (latest gondola entry per store x category)
   and J_NOW__FLR_INSTALLED_FIX / _FL_AREA (fixtures / sq ft of the division's space-plan floors,
   each store x floor counted once). Current snapshots - counts, fixtures and area, never K/L. */
const isGndCol = (c) => c.startsWith('J_') && c.includes('__');
/* An ALLOCATION column: Q_ALC__<measure> - the LATEST ARS run (BRONZE.ARS_ST_GEN_CLR, newest
   session) at store x gen article x NEW_COLOR_CODE, the row's own quantities summed. Units, never K/L. */
const isAlcCol = (c) => c.startsWith('Q_') && c.includes('__');
/* An ALLOC DISP column: Q_ADP__<measure> - VW_ALLOC_DESP_CUR_MONTH (Planning > Open Stock > Alloc
   Disp), the current month, per store x MAJ_CAT. Shares the Q_ family (plain numbers, never K/L). */
const isAdpCol = (c) => c.startsWith('Q_ADP__');
const ADP_LABEL = { DISP_Q: 'DISP Q', DISP_V: 'DISP V', FIXTURE: 'FIXTURE',
                    DISP_CONSIDERATION: 'DISP CONSIDERATION %', ACC_DENSITY: 'ACC DENSITY' };
const adpLabel = (m) => ADP_LABEL[m] || m;
/* A STORE FLOOR FAMILY column: Z_<window>__<kpi> - what the ST-FLR-TR day trend report
   (VW_DT_ST_FLR_TR, store x floor) shows for the floor the row sits on, repeated on every row of
   that floor. Like W_: _Q / _V averages meet the K/L divisor; area, PSF, STR and the NOW snapshot
   are plain numbers. */
const isFlfCol = (c) => c.startsWith('Z_') && c.includes('__');
const isFlfPlain = (c) => isFlfCol(c) && !/_(Q|V)$/.test(c);
/* ST-MJ GP PSF / floor GP PSF, already x100 from the engine (182.1 = 182.1%). The H/V labels are text. */
const isFlfPct = (c) => isFlfCol(c) && c.endsWith('__GP_PSF_ACH_PCT');
/* ARTICLE H/V: E_NOW__ARTICLE_HV - the GENERIC article's GP-PSF band vs its category (the Variant
   page's H/V button, sf_var_combined.hv_sql). A TEXT label (D / VV / V / N / H / HH / G / NA), so it
   is deliberately NOT in isMetric: left aligned, never K/L scaled, never totalled. */
const isAhvCol = (c) => c.startsWith('E_') && c.includes('__');
/* C-ART STATUS (E_NOW__C_ART_STATUS) shares the family: DISPER of the latest BRONZE.ZDISC_ARTL
   row per store x variant, as stored - also text. */
const ahvLabel = (m) => (String(m).endsWith('C_ART_STATUS') ? 'C-ART STATUS' : 'ARTICLE H/V');
const LIVE_MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const liveLabel = (mid) => `${LIVE_MON[Number(mid.slice(4)) - 1]}-${mid.slice(2, 4)}`;
/* The concrete months / RDCs a definition's Plan Store Live block is built on - the engine's
   _live_resolve, read off the catalogue so the condition list names the columns the run returns. */
/* PER RDC - the engine's _v2r_split_tags: a split tag gets one column pair per active DC plant
   (master ST_TYP 'DC', ST_STAT 'ACT'), named K_<tag>_<plant>__<measure>, right after the tag's own.
   Split tags are every plain V2R_* tag when the V2R switch is on, plus `rdc_split_tags`. */
const v2rSplitPlants = (cat) => [...new Set((cat.plants || [])
  .filter(p => p.typ === 'DC' && p.stat === 'ACT').map(p => p.cd))].sort();
function stockColsOf(d, cat) {
  const plants = v2rSplitPlants(cat);
  const named = new Set(d.rdc_split_tags || []);
  const out = [];
  for (const t of d.stock_tags || []) {
    for (const m of ['STOCK_V', 'STOCK_Q']) out.push(`K_${t}__${m}`);
    const split = !(cat.composites || {})[t] && !(cat.rules || []).includes(t)
      && (named.has(t) || (d.v2r_rdc_split && (cat.tagFamily || {})[t] === 'V2R'));
    if (split) for (const pl of plants) for (const m of ['STOCK_V', 'STOCK_Q']) out.push(`K_${t}_${pl}__${m}`);
  }
  return out;
}
function liveAxis(d, cat, kind = 'live') {
  const held = ((kind === 'dvs' ? cat.dvsMonths : kind === 'asg' ? cat.asgMonths : kind === 'aus' ? cat.ausMonths
    : kind === 'vnd' ? cat.vndMonths
    : kind === 'yrn' ? cat.yrnMonths
    : kind === 'fit' ? cat.fitMonths
    : kind === 'clr' ? cat.clrMonths
    : kind === 'gsd' ? cat.gsdMonths
    : kind === 'asa' ? cat.asaMonths : cat.liveMonths) || []).map(m => m.id);
  const now = new Date(Date.now() + 330 * 60000);
  const cm = now.getUTCFullYear() * 100 + now.getUTCMonth() + 1;
  const want = new Set();
  for (const t of (kind === 'dvs' ? d.dvs_months : kind === 'asg' ? d.asg_months : kind === 'aus' ? d.aus_months
    : kind === 'vnd' ? d.vnd_months
    : kind === 'yrn' ? d.yrn_months
    : kind === 'fit' ? d.fit_months
    : kind === 'clr' ? d.clr_months
    : kind === 'gsd' ? d.gsd_months
    : kind === 'asa' ? d.asa_months : d.live_months) || []) {
    if (t === 'ALL') held.forEach(m => want.add(m));
    else if (t === 'FWD') held.filter(m => Number(m) >= cm).forEach(m => want.add(m));
    else want.add(t);
  }
  const months = [...want].sort();
  if (kind !== 'live' || !d.live_rdc_split) return { months, rdcs: [null] };
  const scope = new Set();
  for (const v of (d.filters || {}).RDC_CD || []) scope.add(String(v).toUpperCase());
  for (const f of d.dim_filters || []) {
    if (f.col === 'RDC_CD' && f.op === 'eq' && f.v1) scope.add(String(f.v1).toUpperCase());
  }
  return { months, rdcs: (cat.liveRdcs || []).filter(r => !scope.size || scope.has(r)) };
}
/* A Day Ref column: SP_AKS_DAY_REF_LOAD's logic re-run at ARTICLE grain and aggregated to this
   report's own grouping, so it is a REAL total at any grain - store, division, colour, article -
   and adds up like every other measure here. Coloured apart because it comes from a different
   source (the proc's own VBRP / ET_STOCK_DATA read, on each store's own LY date) and answers a
   different question. */
const isRefCol = (c) => c.startsWith('R_') && c.includes('__');
const isRefPct = (c) => isRefCol(c) && c.endsWith('__LYSP_DAY_CONTRI');

const WIN_LABEL = {
  TD: 'TD', MTD: 'MTD', QTR: 'QTR', LAST_7DAYS: 'L7D', LAST_4WEEK: 'L4W', YTD: 'YTD',
  LAST_6MONTH: 'L6M', LYSP_SSN: 'LYSP SSN', LYSP_MONTH: 'LYSP MTH', RANGE: 'Range',
};
/* THE MONTH AXIS. Five tokens that move with the report's To date - so a saved report, a
   published view and a scheduled dump all read the month they are run in rather than the month
   they were built in - plus any month named outright as YYYYMM, for the report that really is
   about one month. `monthLabel` is what the picker, the header and the vertical sheet all name a
   month with, so there is one spelling of "Oct-2026" on the page. */
const MONTH_TOK_LABEL = {
  PM: 'Prev month', CM: 'This month', NM: 'Next month', M2: '+2 months', M3: '+3 months',
};
const MON_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
                  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthLabel = (t) => MONTH_TOK_LABEL[t]
  || (/^[0-9]{6}$/.test(t) ? `${MON_ABBR[Number(t.slice(4)) - 1]}-${t.slice(0, 4)}` : null);

const MEAS_LABEL = {
  SALE_V: 'Sale V', SALE_Q: 'Sale Q', GM_V: 'GM V', DISCOUNT_V: 'Disc V',
  AVG_SALE_V: 'Avg Sale V', AVG_SALE_Q: 'Avg Sale Q', AVG_GM_V: 'Avg GM V',
  AVG_STK_Q: 'Avg Stk Q', AVG_STK_V: 'Avg Stk V', AVG_AREA: 'Avg Area',
  SALE_PSF: 'Sale PSF', GP_PSF: 'GP PSF', STK_PSF: 'Stk PSF', STR: 'STR',
  SAL_DAYS: 'Sale Days', GM_DAYS: 'GM Days', DATA_DAYS: 'Data Days',
  STOCK_V: 'Stk V', STOCK_Q: 'Stk Q',
  /* Day Ref, named as the Day Ref Data page names them so the two agree on screen. The ACT
     family keeps a marker because it is the reference's OWN this-year figure, read straight from
     VBRP - it sits beside the report's Sale V, which comes from the day-wise fact, and on a day
     that fact is not fully backfilled the two legitimately differ. */
  ACT_SALE_Q: 'LY-Ref Act Qty', ACT_SALE_V: 'LY-Ref Act Val', ACT_GM_VAL: 'LY-Ref Act GM',
  ACT_AVG_STK_Q: 'LY-Ref Act Stk Q', ACT_AVG_STK_V: 'LY-Ref Act Stk V',
  LYSP_SALE_Q: 'LYSP Qty', LYSP_SALE_V: 'LYSP Val', LYSP_GM_VAL: 'LYSP GM',
  LYSP_AVG_STK_Q: 'LYSP Stk Q', LYSP_AVG_STK_V: 'LYSP Stk V',
  LYSM_SALE_Q: 'LYSM Qty', LYSM_SALE_V: 'LYSM Val', LYSM_GM_VAL: 'LYSM GM',
  LYSM_AVG_STK_Q: 'LYSM Stk Q', LYSM_AVG_STK_V: 'LYSM Stk V',
  LYSP_DAY_CONTRI: 'LYSP Day Contri %',
  /* MONTH PLAN, named exactly as Plan Live 360 heads the same columns (config/plan360Cols.js) -
     the two pages read the same snapshot, so they must not call one number two things. */
  SALE_W_Q: 'Sale Qty (W/STR)', SALE_W_V: 'Sale Val (W/STR)',
  SALE_WO_Q: 'Sale Qty (WO STR)', SALE_WO_V: 'Sale Val (WO STR)',
  SPACE_DISP_Q: 'Initial Disp Qty',
  TRF_SALE_Q: 'TRF Sale Qty', TRF_COVER_SALE_Q: 'Cover Sale Qty',
  TRF_DISP_CL_Q: 'Bgt Disp Cl Qty', TRF_OP_STK: 'Opening Stock',
  TRF_IN_STK_Q: 'Transfer In Qty', TRF_CL_STK: 'Closing Stock',
  TRF_SHORT_Q: 'Short Qty', TRF_EXCESS_Q: 'Excess Qty', TRF_COVER_DAY: 'Cover Days',
  PP_BGT_PUR_Q: 'Purchase Qty', PP_POS_PO_RAISED: 'PO Raised (+)',
  PP_NEG_PO_RAISED: 'PO Raised (-)', PP_DC_STK_Q: 'DC Stock',
  PP_DC_CL_STK_Q: 'DC Closing Stock', PP_TTL_TRF_OUT_Q: 'PP Trf Out Qty',
  PP_CM_TRF_OUT_Q: 'PP Cur Mth Trf Out', PP_DC_SHORT_Q: 'DC Short',
  PP_DC_EXCESS_Q: 'DC Excess', PP_DEL_PEND_Q: 'Delivery Pending',
  /* PLAN STORE LIVE, named as VW_PLAN_STORE_LIVE names them (db-scripts/506). */
  /* AUTO SALE (Gen-Art Colour): the approved run's sale quantity. */
  AUTO_SALE_QTY: 'Auto Sale Qty',
  /* AUTO SALE LIVE (store x category), named as the Auto Sale page heads them. */
  SALE_Q_RXL_CAP: 'Sale Q RXL Cap', SALE_V_RXL_CAP: 'Sale V RXL Cap', FINAL_Q: 'Final Q', FINAL_V: 'Final V',
  AUTO_Q: 'Auto Q', AUTO_V: 'Auto V', BTM_UP_RXL: 'Btm-Up RXL', ALGO_SALES_Q: 'Algo Sales Q',
  BGT_SALE_Q_PD: 'Bgt Sale Q PD', BGT_SALE_V_PD: 'Bgt Sale V PD',
  TTL_MONTH_SALE_Q: 'Ttl Month Sale Q', TTL_MONTH_SALE_V: 'Ttl Month Sale V',
  TTL_REM_SALE_Q: 'Ttl Rem Sale Q', TTL_REM_SALE_V: 'Ttl Rem Sale V',
  AUTO_SALE_Q_PD: 'Auto Sale Q PD', AUTO_SALE_V_PD: 'Auto Sale V PD',
  REM_BGT_SALE_Q: 'Rem Bgt Sale Q', REM_BGT_SALE_V: 'Rem Bgt Sale V',
  FINAL_REM_AVG_Q: 'Final Rem Avg Q', FINAL_REM_AVG_V: 'Final Rem Avg V',
  FINAL_MONTH_AVG_Q: 'Final Month Avg Q', FINAL_MONTH_AVG_V: 'Final Month Avg V',
  OP_STOCK: 'Op Stock', BGT_DISP_CL: 'Bgt Disp Cl', MBQ: 'MBQ', COVER_SALE_QTY: 'Cover Sale Qty',
  NT_ACT_QTY: 'NT Act Qty', NET_BGT_CF: 'Net Bgt CF', CM_SALE: 'CM Sale', CM1_SALE: 'CM1 Sale', CM2_SALE: 'CM2 Sale',
  TRF_IN_QTY: 'Trf In Qty', DC_MBQ: 'DC MBQ', BGT_CL_STOCK: 'Bgt Cl Stock', BGT_NT_ACT: 'Bgt NT Act',
  NET_CL_STOCK: 'Net Cl Stock', EXCESS: 'Excess', SHORT: 'Short',
  SALE_BGT_Q: 'Sale Bgt Q', SALE_BGT_V: 'Sale Bgt V', GANDOLA: 'Gandola', DISPLAY: 'Display', DISPLAY_V: 'Display V', ST_MODEL_FIX: 'St Model Fix',
  TRANSFER_QTY: 'Transfer Qty', PURCHASE_QTY: 'Purchase Qty',
  AUTO_FIX_L7D: 'Auto Fix L7D', AUTO_FIX_MTD: 'Auto Fix MTD', AUTO_FIX_L30D: 'Auto Fix L30D',
  /* DISP VS SALE, named as the Disp vs Sale page heads them. A gap is the first side less the
     second (Curr - Model, Bgt - Auto); a % is that gap over the second side. */
  CURR_FIX: 'Curr Fix', MODEL_FIX: 'Model Fix', LYSP_FIX: 'LYSP Fix', AUTO_FIX: 'Auto Fix',
  CURR_MODEL_GAP: 'Curr-Model Fix Gap', CURR_MODEL_GAP_PCT: 'Curr-Model Fix Gap %',
  CURR_AUTO_GAP: 'Curr-Auto Fix Gap', CURR_AUTO_GAP_PCT: 'Curr-Auto Fix Gap %',
  CURR_LYSP_GAP: 'Curr-LYSP Fix Gap', CURR_LYSP_GAP_PCT: 'Curr-LYSP Fix Gap %',
  FINAL_DENSITY: 'Density',
  CURR_DISP_Q: 'Curr Disp Q', MODEL_DISP_Q: 'Model Disp Q', LYSP_DISP_Q: 'LYSP Disp Q',
  AUTO_DISP_Q: 'Auto Disp Q', BGT_DISP_Q: 'Bgt Disp Q', BGT_DISP_V: 'Bgt Disp V',
  AUTO_SALE_VAL_TTL: 'Auto Sale V', AUTO_SALE_QTY_TTL: 'Auto Sale Q',
  L7D_AUTO_FIX: 'L7D Auto Fix', L7D_AUTO_QTY: 'L7D Auto Q', L7D_AUTO_VAL_ACP: 'L7D Auto V (ACP)',
  MTD_AUTO_FIX: 'MTD Auto Fix', MTD_AUTO_QTY: 'MTD Auto Q', MTD_AUTO_VAL_ACP: 'MTD Auto V (ACP)',
  L30D_AUTO_FIX: 'L30D Auto Fix', L30D_AUTO_QTY: 'L30D Auto Q', L30D_AUTO_VAL_ACP: 'L30D Auto V (ACP)',
  CURR_MODEL_DISP_GAP: 'Curr-Model Disp Gap', CURR_MODEL_DISP_GAP_PCT: 'Curr-Model Disp Gap %',
  CURR_AUTO_DISP_GAP: 'Curr-Auto Disp Gap', CURR_AUTO_DISP_GAP_PCT: 'Curr-Auto Disp Gap %',
  CURR_LYSP_DISP_GAP: 'Curr-LYSP Disp Gap', CURR_LYSP_DISP_GAP_PCT: 'Curr-LYSP Disp Gap %',
  DISP_GAP_Q: 'Bgt-Auto Disp Gap', DISP_GAP_PCT: 'Bgt-Auto Disp Gap %',
  BGT_SALE_Q: 'Bgt Sale Q', AUTO_SALE_Q: 'Auto Sale Q', SALE_GAP_Q: 'Sale Gap Q',
  SALE_GAP_Q_PCT: 'Sale Gap Q %', BGT_SALE_V: 'Bgt Sale V', AUTO_SALE_V: 'Auto Sale V',
  SALE_GAP_V: 'Sale Gap V', SALE_GAP_V_PCT: 'Sale Gap V %',
  /* GRC. Qty / Val are NET - the source signs its own reversals - and Gross and Returns are the
     same rows split by that sign, so the two always add back to the net. Named so the sheet says
     which is which without a legend. */
  /* RXL - the store x day RXL sale. Full / Remaining read the To date's calendar month. */
  RXL_SALE_V: 'RXL Sale V', RXL_PSF: 'RXL PSF',
  /* SALE ACH - run rate vs the month's sale budget. The user's own column names. */
  MTD_SALE_ACH_QTY_PCT: 'MTD SALE ACH QTY%', MTD_SALE_ACH_VAL_PCT: 'MTD SALE ACH VAL%',
  /* GND - the Variant page's GND button, same names. */
  GND_ACTUAL_NEW: 'GND ACTUAL_NEW', GND_BIG_SIZE_GND: 'GND BIG_SIZE_GND',
  FLR_INSTALLED_FIX: 'FLR INSTALLED_FIX', FLR_FL_AREA: 'FLR FL_AREA',
  /* HERO / VILLAIN - ST-MJ GP PSF vs its floor's (ST-MJ-H-V-ALGO.xlsx). The H/V ids are keyed whole
     (TD_L7D__HV) because both share the measure half 'HV'. */
  GP_PSF_ACH_PCT: 'GP-PSF ACH%', TD_L7D__HV: 'TD-7D-H/V', L7D_L30D__HV: '7D/30D-H/V',
  FINAL_AREA: 'Final Area',
  RXL_FM_V: 'RXL Full Month V', RXL_REM_V: 'RXL Remaining Month V',
  GRC_Q: 'GRC Qty', GRC_V: 'GRC Val',
  GRC_GRS_Q: 'GRC Gross Qty', GRC_GRS_V: 'GRC Gross Val',
  GRC_RET_Q: 'GRC Return Qty', GRC_RET_V: 'GRC Return Val',
  GRC_LINES: 'GRC Lines', GRC_DAYS: 'GRC Days',
  /* PO, all of it over the lines that are STILL OPEN - that view holds nothing else. 'Ordered' is
     therefore the ordered size of the open book, not what was ordered this year, and Ordered less
     Received is exactly Pending. */
  PO_PEND_Q: 'PO Pending Qty', PO_PEND_V: 'PO Pending Val',
  PO_ORD_Q: 'PO Ordered Qty', PO_ORD_V: 'PO Ordered Val',
  PO_GR_Q: 'PO Received Qty',
  PO_OVD_Q: 'PO Overdue Qty', PO_OVD_V: 'PO Overdue Val',
  PO_REL_Q: 'PO Released Qty', PO_UNREL_Q: 'PO Unreleased Qty',
  PO_LINES: 'PO Lines', PO_COUNT: 'PO Count',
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
  // The two PICK tags, named as they were asked for. Same display-only rename as PTL above:
  // the columns underneath stay K_MSA__STOCK_Q and friends, which is what the CSV carries and
  // what a saved definition names.
  MSA: { STOCK_Q: 'MSA_Q', STOCK_V: 'MSA_V' },
  GRT: { STOCK_Q: 'GRT_Q', STOCK_V: 'GRT_V' },
};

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

/* THE PLANT-TYPE SPLIT - a stock tag sliced by what KIND of location holds it, read from
   PLANT_TYPE on the FULL store master (SLV_DIM_STORE, all 705 plants; the 666-row planning view
   the other store dimensions come from knows no DCs and no hubs at all).

   It is a TAG here, not a separate concept: '0099_DC' picks in the Stock tags list like any other,
   saves in the definition like any other, and produces K_0099_DC__STOCK_V through the same
   K_<tag>__<measure> loop. Only the header needs to know, so that a column reads
   "0099 - DC - Stk V" rather than "0099_DC - Stk V".

   THE BUCKETS PARTITION THE TAG: STORE + DC + HUB + OTHER + UNMAPPED add back to plain 0099
   exactly, so picking the plain tag alongside them gives a total and its parts on one row. Group
   by MAJ_CAT with no store and the three tiers become three real columns - which is the reading
   this is for; on a store-grained report only one of them is filled per row. */
const PLANT_BUCKETS = ['STORE', 'DC', 'HUB', 'OTHER', 'UNMAPPED'];
// Anchored, and the bucket names are a closed set, so a tag that merely contains an underscore -
// LQ_B05, DH24_PRD, LQL_0001 - cannot be misread as a split.
const BUCKET_RE = new RegExp(`^(.+)_(${PLANT_BUCKETS.join('|')})$`);

/* COMPOSITE TAGS - one stock column that is the SUM of several others. TOTAL_STORE_STOCK is
   "everything that is effectively this store's stock": the ET LGORTs it physically holds, 0099 at
   STORES only (never the hub and DC copies of it), and the DC and hub PRD tags packed for it -
   the same definition TRF-IN uses for opening stock. The members are mutually exclusive, so the
   sum is a real total; the LQ_* / LQL_* families regroup the whole of LQUA and must never join
   it. It can read NEGATIVE, because the in-transit member is signed. */
const COMPOSITE_LABELS = { TOTAL_STORE_STOCK: 'Total Store Stock' };

/* RULE TAGS - LQ_V02 today - need no entry here and that is deliberate. A rule tag is one whose
   rows are picked by a rule rather than by a KPI name (LQ_V02 reads the LQUA storage type each
   row's own store code spells: HD22 -> LQ_D22), but it picks, saves and yields K_<tag>__<measure>
   exactly like a plain tag, so it arrives in `cat.stockTags` and falls through headLabel to
   "LQ_V02 - Stk Q" already correct. It is NOT a composite and must never be added to one - it is
   a slice of LQUA and overlaps the LQ_* tags it reads. The Variant Article Data page carries the
   full note in RULE_NOTES. */

/* WHICH V2R PLANTS COUNT — a pick, with the master's own answer as a one-click preset.

   V2R is a warehouse NUMBER: 4 DCs and 23 hubs, and the hubs hold two thirds of the stock. So the
   V2R_* columns need narrowing before they mean "the DC stock" — but WHICH plants are "ours" is a
   business question, so this picks rather than decides. "DCs" fills it with every plant the master
   types DC and does not mark IN-ACT (today DH24 / DW01 / DK04, which is what was asked for);
   "All" clears it, and an empty pick is every plant, exactly as before this existed.

   Each option carries what the master says, so DH26 reads "DC · IN-ACT" — the closed Jamalpur RDC
   — and nobody has to know that from memory.

   COLUMNS ONLY. The plants left out keep their rows, their sale and every other column; that is
   what makes this different from a condition on ST_CD, which would take them out of the sale too. */
export function V2rPlantPicker({ plants, value, onChange }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    const h = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, []);
  const dcs = (plants || []).filter(p => p.typ === 'DC' && p.stat !== 'IN-ACT').map(p => p.cd);
  const toggle = (cd) => onChange(value.includes(cd) ? value.filter(x => x !== cd) : [...value, cd]);
  const label = !value.length
    ? 'all 27 plants'
    : (value.length === dcs.length && dcs.every(d => value.includes(d))
        ? `the DCs (${dcs.join(' / ')})`
        : `${value.length} plant(s)`);
  return (
    <div className="relative" ref={ref}>
      <button type="button" onClick={() => setOpen(v => !v)}
        title={[
          'Narrows the V2R_* stock COLUMNS to the plants picked here. No rows are dropped — the '
            + 'plants left out keep their sale and every other column.',
          'Only V2R_* is affected: SDC_* is the stores’ own warehouse and V2S_* is six '
            + 'plants, so narrowing either to a DC would blank it rather than narrow it.',
        ].join('\n\n')}
        className={`flex items-center gap-1.5 text-xs px-2 py-1 rounded-lg border transition-colors
          ${value.length ? 'bg-sky-50 border-sky-300 text-sky-700' : 'bg-white border-gray-300 text-gray-600 hover:bg-gray-50'}`}>
        V2R stock: <span className="font-semibold">{label}</span>
        <ChevronDown size={12} className={open ? 'rotate-180 transition-transform' : 'transition-transform'} />
      </button>
      {open && (
        <div className="absolute z-50 bottom-full mb-1.5 left-0 w-72 bg-white border border-gray-200 rounded-xl shadow-2xl p-2">
          <div className="flex items-center gap-2 pb-1.5 mb-1.5 border-b border-gray-100">
            <button type="button" onClick={() => onChange(dcs)}
              className="text-[11px] text-sky-600 hover:underline">DCs</button>
            <button type="button" onClick={() => onChange([])}
              className="text-[11px] text-gray-500 hover:underline">All (no narrowing)</button>
            <span className="ml-auto text-[10px] text-gray-400">{value.length} picked</span>
          </div>
          <div className="max-h-56 overflow-y-auto space-y-0.5">
            {(plants || []).map(p => (
              <button key={p.cd} type="button" onClick={() => toggle(p.cd)}
                className="flex w-full items-center gap-2 text-[11px] px-1.5 py-1 rounded text-left hover:bg-gray-100">
                <span className={`w-3 h-3 shrink-0 rounded border ${value.includes(p.cd) ? 'bg-sky-500 border-sky-500' : 'border-gray-300'}`} />
                <span className="font-mono">{p.cd}</span>
                <span className="truncate text-gray-500">{p.nm}</span>
                <span className={`ml-auto shrink-0 ${p.typ === 'DC' ? 'text-emerald-600' : 'text-gray-400'}`}>
                  {p.typ}{p.stat === 'IN-ACT' ? ' · IN-ACT' : ''}
                </span>
              </button>
            ))}
            {!(plants || []).length && <p className="text-[11px] text-gray-400 px-1.5 py-1">no V2R plants loaded</p>}
          </div>
          <p className="text-[10px] text-gray-400 pt-1.5 mt-1.5 border-t border-gray-100">
            Columns only — the plants left out keep their rows and their sale.
          </p>
        </div>
      )}
    </div>
  );
}

/* WHICH PLANTS COUNT FOR ONE STOCK TAG, OR FOR A WHOLE FAMILY — the V2R picker, for any of them.
 *
 * WHY EVERY TAG NEEDS IT, not just V2R. A stock tag is a storage location, not a place: 0001 is
 * "the sales floor" at 700-odd plants, V2S_* is six, V2R_* is twenty-seven. So "0001 at the DCs"
 * and "V2R at the DCs" are the same question, and it was answerable for exactly one of them.
 *
 * COLUMNS ONLY, like the V2R pick and the stores-only switch: the plants left out keep their rows,
 * their sale and every other column. That is what makes this different from a condition on ST_CD,
 * which would take them out of the sale too.
 *
 * THE LIST IS THE MASTER'S, and it arrives with the catalogue — no fetch when the menu opens.
 * It used to be "the plants that carry THIS tag", read from the fact: a better list per tag, but
 * 92 MB scanned on a fresh Snowflake connection for every picker opened, which is seconds of
 * "reading the plants..." each time. 795 rows off the store master answer instantly, and a plant
 * that carries none of the tag simply returns nothing when it is picked.
 *
 * `scope` is {tag} or {family} — the two scopes a pick can be set at, and the reason this is one
 * component: the list, the menu and what a tick means are identical, only what the pick is
 * applied to differs.
 */
function TagPlantPicker({ scope, label, value, onChange, plants = [] }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const ref = useRef(null);

  useEffect(() => {
    const h = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, []);

  const dcs = plants.filter(p => p.typ === 'DC' && p.stat !== 'IN-ACT').map(p => p.cd);
  const toggle = (cd) => onChange(value.includes(cd) ? value.filter(x => x !== cd) : [...value, cd]);
  const ql = q.trim().toLowerCase();
  // Code, name and type all match: people hunt for "DH24", for "KOLKATA" and for "HUB".
  const shown = (ql ? plants.filter(p => `${p.cd} ${p.nm} ${p.typ}`.toLowerCase().includes(ql))
                    : plants).slice(0, 300);
  const count = value.length ? `${value.length} picked`
    : plants.length ? `all ${plants.length} plants` : 'all plants';

  return (
    <div className="relative" ref={ref}>
      <button type="button" onClick={() => setOpen(v => !v)}
        title={`Narrows the ${label} stock COLUMNS to the plants picked here. No rows are dropped `
             + '— the plants left out keep their sale and every other column.\n\n'
             + (scope.family
                 ? 'Set for the whole family: every tag in it, unless that tag has a pick of its '
                   + 'own, which wins.\n\n'
                 : '')
             + 'The list is every plant in the MIS store master.'}
        className={`flex items-center gap-1.5 text-xs px-2 py-1 rounded-lg border transition-colors
          ${value.length ? 'bg-sky-50 border-sky-300 text-sky-700'
                         : 'bg-white dark:bg-gray-800 border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700'}`}>
        <span className="font-mono">{label}</span>: <span className="font-semibold">{count}</span>
        <ChevronDown size={12} className={open ? 'rotate-180 transition-transform' : 'transition-transform'} />
      </button>
      {open && (
        <div className="absolute z-50 bottom-full mb-1.5 left-0 w-72 bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-xl shadow-2xl p-2">
          <div className="flex items-center gap-2 pb-1.5 mb-1.5 border-b border-gray-100 dark:border-gray-700">
            {dcs.length > 0 && (
              <button type="button" onClick={() => onChange(dcs)}
                className="text-[11px] text-sky-600 hover:underline">DCs</button>
            )}
            <button type="button" onClick={() => onChange([])}
              className="text-[11px] text-gray-500 hover:underline">All (no narrowing)</button>
            <span className="ml-auto text-[10px] text-gray-400">{value.length} picked</span>
          </div>
          {/* 795 plants is a search box, not a scroll. Code, name or type. */}
          <div className="flex items-center gap-1 px-0.5 pb-1.5 mb-1 border-b border-gray-100 dark:border-gray-700">
            <Search size={11} className="text-gray-400 shrink-0" />
            <input value={q} onChange={e => setQ(e.target.value)}
              placeholder={`${plants.length} plants — code, name or type`}
              className="w-full text-[11px] py-0.5 bg-transparent focus:outline-none" />
          </div>
          <div className="max-h-56 overflow-y-auto space-y-0.5">
            {shown.map(p => (
              <button key={p.cd} type="button" onClick={() => toggle(p.cd)}
                className="flex w-full items-center gap-2 text-[11px] px-1.5 py-1 rounded text-left hover:bg-gray-100 dark:hover:bg-gray-700">
                <span className={`w-3 h-3 shrink-0 rounded border ${value.includes(p.cd) ? 'bg-sky-500 border-sky-500' : 'border-gray-300 dark:border-gray-500'}`} />
                <span className="font-mono">{p.cd}</span>
                <span className="truncate text-gray-500">{p.nm}</span>
                <span className={`ml-auto shrink-0 ${p.typ === 'DC' ? 'text-emerald-600' : 'text-gray-400'}`}>
                  {p.typ}{p.stat === 'IN-ACT' ? ' · IN-ACT' : ''}
                </span>
              </button>
            ))}
            {/* A picked plant the master does not carry — an unmapped code from the fact, or one
                retired since. It still narrows the column, so it stays tickable rather than
                becoming a pick nobody can undo. */}
            {value.filter(cd => !plants.some(p => p.cd === cd)).map(cd => (
              <button key={`x-${cd}`} type="button" onClick={() => toggle(cd)}
                title="Picked, but not in the store master"
                className="flex w-full items-center gap-2 text-[11px] px-1.5 py-1 rounded text-left hover:bg-gray-100 dark:hover:bg-gray-700">
                <span className="w-3 h-3 shrink-0 rounded border bg-amber-400 border-amber-400" />
                <span className="font-mono italic text-amber-700 dark:text-amber-400">{cd}</span>
                <span className="ml-auto shrink-0 text-amber-600">not in master</span>
              </button>
            ))}
            {!plants.length && (
              <p className="text-[11px] text-gray-400 px-1.5 py-1">no plant list in the catalogue</p>
            )}
            {shown.length < (ql ? 1 : 0) && (
              <p className="text-[11px] text-gray-400 px-1.5 py-1">no match</p>
            )}
          </div>
          <p className="text-[10px] text-gray-400 pt-1.5 mt-1.5 border-t border-gray-100 dark:border-gray-700">
            Columns only — the plants left out keep their rows and their sale.
          </p>
        </div>
      )}
    </div>
  );
}

function headLabel(c) {
  if (isPvCol(c)) return c.slice(6);
  if (isAhvCol(c)) return ahvLabel(c);
  if (isDcTrHv(c)) return 'H/V STATUS';
  if (!isMetric(c)) return c;
  if (isDcTrCol(c)) {
    const j = c.indexOf('__'), w = c.slice(3, j), k = dcTrKpi(c.slice(j + 2));
    const p = c.startsWith('TS_') ? 'ST-MJ TR' : c.startsWith('TC_') ? 'DC-MJ TR' : 'TR';
    return w === 'NOW' ? `${p} · ${k}` : `${p} · ${w} · ${k}`;
  }
  const i = c.indexOf('__');
  const tag = c.slice(2, i), meas = c.slice(i + 2);
  // The measure's own name and nothing else - "MTD SALE ACH QTY%" already says MTD.
  if (isAchCol(c) || isGndCol(c)) return MEAS_LABEL[meas] || meas;
  if (isAdpCol(c)) return adpLabel(meas);
  if (isAlcCol(c)) return `ALC · ${meas}`;
  if (isFlfCol(c) && MEAS_LABEL[c.slice(2)]) return MEAS_LABEL[c.slice(2)];
  if (isFlfCol(c)) return `FLR · ${tag} · ${MEAS_LABEL[meas] || meas}`;
  if (c.startsWith('K_') && STOCK_HEAD_OVERRIDE[tag]?.[meas]) return STOCK_HEAD_OVERRIDE[tag][meas];
  if (c.startsWith('K_')) {
    // Composites first - a known literal set, so they never reach the bucket regex.
    if (COMPOSITE_LABELS[tag]) return `${COMPOSITE_LABELS[tag]} · ${MEAS_LABEL[meas] || meas}`;
    // The tag and its bucket named separately, so the tag stays readable as the tag this is a
    // slice of. A tag with no bucket falls through to the ordinary "<tag> - <measure>" below.
    const sp = BUCKET_RE.exec(tag);
    if (sp) return `${sp[1]} · ${sp[2]} · ${MEAS_LABEL[meas] || meas}`;
  }
  // R_ and P_ are windowed like S_, so they read their window label from the same map - without
  // it a plan column heads "LAST_7DAYS - SALE_PLAN_V" beside a sale column heading "L7D - Sale V".
  // A Month Plan column's left half is a MONTH, not a window - "Oct-2026 · Transfer In Qty".
  if (c.startsWith('M_')) return `${monthLabel(tag) || tag} · ${MEAS_LABEL[meas] || meas}`;
  // L_: "Oct-26 · DH24 · Sale Bgt V" - the RDC only when the report splits by it.
  // B_: "Dec-26 · Colour · Bgt Sale Q" - the month, then the grid level.
  if (isGsdCol(c)) return [liveLabel(tag.slice(0, 6)), GSD_LEVEL_LABEL[tag.slice(7)] || tag.slice(7),
    MEAS_LABEL[meas] || meas].join(' · ');
  if (isAsaCol(c)) return [liveLabel(tag.slice(0, 6)), ASA_LEVEL_LABEL[tag.slice(7)] || tag.slice(7),
    MEAS_LABEL[meas] || meas].join(' · ');
  if (c.startsWith('D_') || c.startsWith('A_') || c.startsWith('U_') || c.startsWith('N_') || c.startsWith('Y_') || c.startsWith('T_') || c.startsWith('C_') || c.startsWith('B_')) return `${liveLabel(tag.slice(0, 6))} · ${MEAS_LABEL[meas] || meas}`;
  if (c.startsWith('L_')) {
    return [liveLabel(tag.slice(0, 6)), tag.slice(7), MEAS_LABEL[meas] || meas]
      .filter(Boolean).join(' · ');
  }
  // G_ joins them: a GRC column is one measure of one window, so its left half is a window code
  // and has to read "MTD · GRC Val" rather than "MTD · GRC_V". O_ does NOT - its left half is
  // the literal PO, the block's one period - so it falls through to the tag branch and heads
  // "PO · PO Pending Val".
  // X_ is windowed too, except its one fixed period CM - the To date's calendar month.
  if (c.startsWith('X_') && tag === RXL_PERIOD) return `Month · ${MEAS_LABEL[meas] || meas}`;
  const left = (c.startsWith('S_') || c.startsWith('R_') || c.startsWith('P_')
                || c.startsWith('G_') || c.startsWith('X_'))
    ? (WIN_LABEL[tag] || tag) : tag;
  return `${left} · ${MEAS_LABEL[meas] || meas}`;
}

function fmtCell(c, v, scaled) {
  if (v === null || v === undefined || v === '') return '–';
  if (!isMetric(c)) return String(v);
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v);
  // A share, not a value: it arrives as a fraction and must never meet the K/L divisor below,
  // which would render 3.74% as '0.00 L'.
  if (isRefPct(c)) return `${(n * 100).toFixed(2)}%`;
  if (isDvsPct(c)) return `${n.toFixed(1)}%`;
  if (isAchCol(c) || isFlfPct(c) || isDcTrPct(c)) return `${n.toLocaleString('en-IN', { maximumFractionDigits: 1 })}%`;
  if (isGndCol(c) || isAlcCol(c)) return n.toLocaleString('en-IN', { maximumFractionDigits: 2 });
  if (!scaled || isDayCount(c) || isCountCol(c)
      || (isMonthCol(c) && MONTH_PLAIN.has(monthMeasOf(c)))
      || (isLiveCol(c) && LIVE_PLAIN.has(monthMeasOf(c))) || isDvsPlain(c) || isDtwPlain(c) || isFlfPlain(c) || isRxlPlain(c) || isDcTrPlain(c)) {
    return n.toLocaleString('en-IN', { maximumFractionDigits: 2 });
  }
  /* A month measure cannot be read by its suffix. TRF_OP_STK, TRF_CL_STK and PP_POS_PO_RAISED are
     QUANTITIES that do not end in _Q, and the general rule below would have divided each of them
     by a lakh - printing a 37,767,000-piece opening stock as 377.67. So the month columns decide
     on _V and default to quantity, which is what every other column in the block is. */
  if (isAusCol(c) || isVndCol(c) || isYrnCol(c) || isFitCol(c) || isClrCol(c)) {
    return (n / (AUS_VAL.has(monthMeasOf(c)) ? 100000 : 1000)).toLocaleString('en-IN', { maximumFractionDigits: 2 });
  }
  if (isAsaCol(c)) {
    const am = monthMeasOf(c);
    if (/_FIX$/.test(am)) return n.toLocaleString('en-IN', { maximumFractionDigits: 2 });
    return (n / (/VAL/.test(am) ? 100000 : 1000)).toLocaleString('en-IN', { maximumFractionDigits: 2 });
  }
  if (isMonthCol(c) || isLiveCol(c) || isDvsCol(c) || isAsgCol(c) || isGsdCol(c)) {
    // Live SALE_V_RXL_CAP (db-scripts/591) is a Rs value without the _V suffix.
    const isVal = /_V$/.test(c) || (isLiveCol(c) && AUS_VAL.has(monthMeasOf(c)));
    return (n / (isVal ? 100000 : 1000)).toLocaleString('en-IN', { maximumFractionDigits: 2 });
  }
  return (n / (/(_Q|-QTY)$/.test(c) ? 1000 : 100000)).toLocaleString('en-IN', { maximumFractionDigits: 2 });
}

/* == LAYOUT: the same report, turned ninety degrees =========================================
   horizontal  every value is its own COLUMN - S_/K_/R_/P_ - and headLabel names it. Nine windows
               x five measures is forty-five columns and a sideways scroll nobody finishes.
   vertical    the MEASURE runs DOWN the page and the WINDOWS run ACROSS it. The value columns are
               then plain window codes (TD, MTD, ...) plus AS_AT, where the stock tags go - a stock
               tag is a POSITION as at the To date and has no window to sit under, so repeating it
               beneath all nine would be one number stated nine times.

   THE CONSEQUENCE THE GRID HAS TO LIVE WITH. In vertical layout one column holds different KINDS
   of number depending on the row - a value, a quantity, a day count, a percentage - so a cell can
   no longer be formatted from its column header. vertRowKey rebuilds the WIDE column name the cell
   came from, which is exactly what isMetric / isDayCount / isRefPct and the K-vs-L divisor already
   know how to read. One set of formatting rules, both layouts. */
const VERT_BLOCK = 'BLOCK', VERT_MEAS = 'MEASURE', VERT_AS_AT = 'AS_AT';
/* STOCK on the vertical sheet is a SAP-style stock list: DATE | <grouping> | PLANT | SLOC | STK_Q |
   STK_V, one row per group per tag, empty tags left out (see VERT_STK_Q_COL in sf_mis_report.py).
   BLOCK / MEASURE and the window columns only appear when the report has more than stock. */
const VERT_DATE = 'DATE', VERT_PLANT = 'PLANT', VERT_SLOC = 'SLOC';
const VERT_STK = { STK_Q: 'K_X__STOCK_Q', STK_V: 'K_X__STOCK_V' };
const VERT_HEAD = { DATE: 'Date', PLANT: 'Plant', SLOC: 'SLOC', STK_Q: 'Stk Q', STK_V: 'Stk V',
                    AS_AT: 'As At' };
const BLOCK_LABEL = { SALE: 'Sale', STOCK: 'Stock', DAY_REF: 'Day Ref', SALE_PLAN: 'Sale Plan',
                      MONTH_PLAN: 'Month Plan', GRC: 'GRC', PO: 'PO', PV: 'PO / GRC (PO Variant)',
                      RXL: 'RXL' };
const BLOCK_PREFIX = { SALE: 'S_', DAY_REF: 'R_', SALE_PLAN: 'P_', GRC: 'G_', RXL: 'X_' };

/* The wide column name this vertical cell would have carried. The WINDOW is irrelevant to every
   format rule - none of them read it - so TD stands in whichever window column the cell is under. */
const vertRowKey = (block, measure) =>
  (block === 'STOCK' ? `K_${measure}`
    // WHICH month is as irrelevant here as which window - no format rule reads either - so CM
    // stands in for whichever month column the cell is under.
    : block === 'MONTH_PLAN' ? `M_CM__${measure}`
      // PO has ONE period and it is spelled out, so nothing stands in for anything here - this IS
      // the wide column name, and the cell sits under AS_AT beside the stock rows.
      : block === 'PO' ? `O_PO__${measure}`
        : block === 'PV' ? `V_PV__${measure}`
        : `${BLOCK_PREFIX[block] || 'S_'}TD__${measure}`);

/* What a MEASURE cell reads as. Same map the wide header uses, so "Sale V" is "Sale V" whichever
   way round the report is turned - a stock row's measure already carries its tag (0001__STOCK_Q),
   which is the wide name with its K_ stripped, so headLabel can name it by putting the K_ back. */
const vertMeasLabel = (block, measure) =>
  (block === 'STOCK' ? tagLabel(measure) : (MEAS_LABEL[measure] || measure));

/* The BLOCK / MEASURE tick-lists, derived from the DEFINITION rather than fetched.
   /values only knows dimensions, so asking it for these would 400 - and it need not be asked: the
   vocabulary is exactly the measure axis the engine builds its rows from, in the same order, so it
   can be read straight off the definition at no cost. */
function vertVocab(defn, col) {
  const d = defn || {};
  const rows = [];
  for (const m of d.measures || []) rows.push(['SALE', m]);
  for (const t of d.stock_tags || []) rows.push(['STOCK', t]);
  for (const m of d.ref_measures || []) rows.push(['DAY_REF', m]);
  // The PV dates stay off the turned sheets - see PV_PERIOD in sf_mis_report.py.
  for (const m of d.pv_measures || []) if (!PV_DATE_KPIS.has(m)) rows.push(['PV', m]);
  // Only RXL's windowed measures turn - the two month readings stay on the horizontal sheet.
  for (const m of d.rxl_measures || []) if (m === 'RXL_SALE_V' || m === 'RXL_PSF') rows.push(['RXL', m]);
  return [...new Set(rows.map(r => (col === VERT_BLOCK ? r[0] : r[1])))];
}

/* == THE PERIOD SHEET: periods down the page, measure kinds across it ========================
   The third turn, and the one a management sheet is written as by hand: TD / MTD / QTR, then each
   stock tag, then each plan month run DOWN column A, and QTY / VALUE / GM run across the top.

   THE SERVER DECIDES THE SHAPE, and that is deliberate. A merged column holds different KINDS of
   number down the page - QTY is pieces of sale on a window row and pieces of stock on a tag row -
   so a cell can no more be formatted from its header here than on the vertical sheet. The
   vertical sheet has vertRowKey rebuild the wide column name in the browser; doing that here
   would need a copy of the kind map AND of the merge/split rule in JavaScript, which is two
   implementations of one decision. So the run sends `period` instead:

     res.period.rows  {period: family}          which family each row belongs to
     res.period.cols  {column: {family: wide}}  the wide column name that cell came from

   and every format rule below reads that wide name exactly as it always has. See _period_meta in
   sf_mis_report.py. */
const PERIOD_COL = 'PERIOD';
/* The three merged columns, named as the sheet names them. Any OTHER column on a period sheet is
   a measure that could not merge - a discount, a day count, a percentage, or a kind that split
   because two picked measures wanted the same cell - and is headed by its measure label. */
const PERIOD_KINDS = new Set(['QTY', 'VALUE', 'GM']);
const FAM_LABEL = { WINDOW: 'window rows', STOCK: 'stock tag rows', MONTH: 'month rows',
                    PO: 'the PO row', PV: 'the PO / GRC (PO Variant) row' };
/* The PO block's one period, and the row label it carries down column A. It shares no spelling
   with a window code, a month token or a stock tag, which is what lets one label column hold all
   four vocabularies - see PO_PERIOD in sf_mis_report.py. */
const PO_PERIOD = 'PO';
const PV_PERIOD = 'PV';

/* What a STOCK TAG reads as on its own, with no measure beside it. headLabel names a tag as half
   of a wide column name (`0099 · DC · Stk V`); here the tag IS the row, so it is named by the
   same two rules with the measure half left off. */
const tagLabel = (t) => {
  if (COMPOSITE_LABELS[t]) return COMPOSITE_LABELS[t];
  const sp = BUCKET_RE.exec(t);
  return sp ? `${sp[1]} · ${sp[2]}` : t;
};
/* A period cell: a window code, a month token or a stock tag - three vocabularies that share no
   spelling, which is why one label column can carry all three. */
const periodLabel = (v) => (v === PO_PERIOD ? 'PO (open book)'
  : v === PV_PERIOD ? 'PO / GRC (PO Variant)'
  : WIN_LABEL[v] || monthLabel(v) || tagLabel(v));
/* A period column's header. The merged three keep the sheet's own words; everything else is a
   measure and reads as one. */
const periodHead = (c) => (PERIOD_KINDS.has(c) ? c : (MEAS_LABEL[c] || c));

/* The Layout switch. One component, two callers - the builder saves what it is set to, the report
   page overrides it for that visit only - so the two can never offer different words for the same
   thing. */
function LayoutToggle({ value, onChange, title }) {
  return (
    <div className="flex flex-col gap-1">
      <span className="text-[10px] uppercase tracking-wide text-gray-500">Layout</span>
      <div className="inline-flex rounded-lg border border-gray-300 dark:border-gray-600 overflow-hidden"
        title={title}>
        {[['horizontal', 'Horizontal'], ['vertical', 'Vertical'], ['period', 'Period']].map(([v, l]) => (
          <button key={v} type="button" onClick={() => onChange(v)}
            className={`px-3 py-1.5 text-xs font-semibold ${value === v
              ? 'bg-sky-600 text-white'
              : 'bg-white dark:bg-gray-800 hover:bg-gray-50 dark:hover:bg-gray-700'}`}>
            {l}
          </button>
        ))}
      </div>
    </div>
  );
}

const currentUser = () => {
  try {
    return currentUsername();
  } catch { return 'unknown'; }
};

/* Every dimension in the catalogue, flat. The catalogue groups them for the pickers ("Fact",
   "Store master", "Product master"); a condition only needs to know whether a name IS one. */
const flatDims = (cat) => Object.values(cat?.dims || {}).flat();

/* condsToDef / condsFromDef live in lib/misConds.js: the trend pages write conditions too,
   and one split between filters / dim_filters / col_filters is one place to get it right. */

/* RAW PATTERN, as opposed to Contains / Begins with / Ends with.
   Those three BUILD the pattern and escape whatever is inside it, which is what you want for
   "contains DM_01" and leaves no way to write a real one. These two hand the typed pattern to
   ILIKE untouched: HB%, DM_1, %KURTA%ST. A literal per-cent or underscore is written !% and !_. */

/* "Is none of" is the half an IN list cannot express, so it is always a condition on the finished
   column. "Is any of" stays split: on a group-by column it becomes a `filters` entry and prunes
   the scan; anywhere else it is a condition like any other. condsToDef() is where that is decided. */

/* A MEASURE in the report editor. NUM_OPS is the header's vocabulary for one and cannot carry a
   value list - the header would offer to tick the distinct values of a total, which is meaningless
   and a query nobody wants. Typed into a box it is perfectly reasonable: "one of these three
   article numbers", "not one of these two totals". */

/* Every operator, for a SAVED condition on a group-by column.

   The grid header can split text from numeric because it knows the column it was opened on. The
   editor cannot: a group-by column may be text (ST_CD, MAJ_CAT), a number (ARTICLE_NUMBER,
   GEN_ART_NUMBER) or a date (DT), and offering only the text set left "Between" unreachable on
   exactly the columns that need it most.

   Offering all of them is safe rather than sloppy: _col_where validates the operator AND the value
   at run time, so "Greater than" against a store code simply yields no clause. The engine accepts
   a number or a YYYY-MM-DD date for the comparison operators, so Between works on DT as well as on
   an article number. */

/* The header conditions, split into the two things the engine takes.
   `filters` stays a plain {COL: [values]} map because the export split reads it directly; the rest
   go as a list, which is the only shape a condition on a measure can have. */

/* The column header menu now lives in components/ColumnMenu.jsx — three grids hang one off
   every header (this page, the Trend pages and the ARS Allocation report), and one shared
   copy is the only way they stay the same menu. */

/* ── the grid, shared by the builder's preview and the saved-report view ────────────────────
   `onCond` is what turns the plain header into a filterable one. BOTH callers pass it now: the
   preview exists to check what the definition holds, and doing that without being able to sort or
   filter a column meant paging through millions of rows by eye.

   What a preview filter is NOT is part of the definition. It lives in the page's own state, the
   panel above says so, and only the CONDITIONS list below the grid is written on Save. */
function ResultGrid({ res, busy, scaled, onSort, sortCol, sortDir, conds, onCond, loadValues }) {
  if (busy) return <div className="p-8 text-center text-sm text-gray-400"><Loader2 size={16} className="inline animate-spin mr-2" />running…</div>;
  if (!res) return <div className="p-8 text-center text-sm text-gray-400">Nothing run yet.</div>;
  if (!res.rows?.length) {
    // A filter that leaves nothing looks exactly like a range that holds nothing, and the two need
    // very different reactions. The chips above the grid are still there to clear it from.
    return (
      <div className="p-8 text-center text-sm text-gray-400">
        {Object.keys(conds || {}).length
          ? 'No rows match the column filters. Clear one above to widen it.'
          : 'No rows for this range.'}
      </div>
    );
  }
  /* PERIOD: the value columns are everything to the RIGHT of PERIOD, found by position. VERTICAL
     names its label columns instead (vertLabels below): a stock-only sheet has no BLOCK / MEASURE
     to count from, and its STK_Q / STK_V sit between SLOC and the windows. */
  const lay = res.layout || 'horizontal';
  const vert = lay === 'vertical';
  const per = lay === 'period';
  const bi = vert ? res.columns.indexOf(VERT_BLOCK) : -1;
  const mi = vert ? res.columns.indexOf(VERT_MEAS) : -1;
  const pi = per ? res.columns.indexOf(PERIOD_COL) : -1;
  /* The vertical sheet's LABEL columns, by name: the grouping, DATE, BLOCK / MEASURE and the stock
     PLANT / SLOC. Everything else - STK_Q / STK_V, the windows, the months, AS_AT - is a value. */
  const vertLabels = new Set([...(res.definition?.group_by || res.keys || []), 'DT', VERT_DATE,
                              VERT_BLOCK, VERT_MEAS, VERT_PLANT, VERT_SLOC]);
  const isVal = (j) => (vert ? !vertLabels.has(res.columns[j]) : per ? j > pi : isMetric(res.columns[j]));
  const headOf = (c, j) => (vert ? (VERT_HEAD[c] || (vertLabels.has(c) ? c : (WIN_LABEL[c] || monthLabel(c) || c)))
    : per ? (j < pi ? c : j === pi ? 'Period' : periodHead(c))
    : headLabel(c));
  /* A PERIOD column's stand-in wide name, for the rules that are keyed off one: the Day Ref amber
     and the Month Plan violet, and the tooltip below. The first family is the one highest up the
     sheet, so a column that spans two takes its colour from the rows the reader meets first - and
     a merged QTY over sale and stock is a plain column either way, which is right: it is not a
     Day Ref column or a Month Plan column, it is both blocks' quantity. */
  const perRep = (c) => Object.values(res.period?.cols?.[c] || {})[0] || c;
  /* WHAT A MERGED COLUMN HOLDS, spelled out on hover - "QTY - window rows: Sale Q, stock tag rows:
     Stk Q". Without it the one thing the reader cannot see on a period sheet is which measure a
     cell actually is, and that is the whole question a merged column raises. */
  const perTitle = (c) => {
    const m = res.period?.cols?.[c];
    if (!m || !Object.keys(m).length) return c;
    const parts = Object.entries(m).map(([f, w]) =>
      `${FAM_LABEL[f] || f}: ${headLabel(w).split(' · ').pop()}`);
    return `${c}  —  ${parts.join(', ')}`;
  };
  // The label columns answer their own tick-lists; everything else still goes to the engine.
  const loadVals = !loadValues ? loadValues : (col) => (
    vert && (col === VERT_BLOCK || col === VERT_MEAS)
      ? Promise.resolve(vertVocab(res.definition, col))
      : vert && (col === VERT_PLANT || col === VERT_SLOC)
        ? Promise.resolve([...new Set(Object.values(res.vertical?.locs || {})
          .map(([p, sl]) => (col === VERT_PLANT ? p : sl)).filter(Boolean))])
      : vert && col === VERT_DATE
        ? Promise.resolve(res.vertical?.as_at ? [res.vertical.as_at] : [])
      : per && col === PERIOD_COL
        ? Promise.resolve(Object.keys(res.period?.rows || {}))
        : loadValues(col));

  return (
    <div className="overflow-auto max-h-[62vh]">
      <table className="min-w-full text-xs">
        <thead className="sticky top-0 bg-gray-50 dark:bg-gray-800 z-10">
          <tr>
            {res.columns.map((c, j) => {
              const meas = isVal(j);
              const cond = conds ? conds[c] : null;
              // Both are the column itself on every layout but the period sheet, where the
              // rules that read a wide column name are handed the stand-in instead.
              const ck = per ? perRep(c) : c;
              return (
                <th key={c}
                  title={per && j > pi ? perTitle(c)
                    : isRefCol(c)
                      ? `${c}  —  Day Ref: the SP_AKS_DAY_REF_LOAD logic (VBRP sale, `
                      + 'ET_STOCK_DATA 0001/0006 stock, each store’s own LY date) recomputed '
                      + 'at article grain and aggregated to this grouping. A real total.'
                    : isMonthCol(c)
                      ? `${c}  —  Month Plan: the whole of ${monthLabel(c.slice(2, c.indexOf('__')))
                        || 'that month'} from the Plan Live 360 snapshot, not a window of days. `
                        + 'Blank means that plan has no row for this key; 0 means it says zero.'
                    : isGrcCol(c)
                      ? `${c}  —  GRC: the goods-receipt ledger over this window’s days. Qty `
                      + 'and Val are NET — the source signs its own reversals and returns — and '
                      + 'Gross less Returns is exactly the net.'
                    : isAhvCol(c) && c.endsWith('C_ART_STATUS')
                      ? 'C-ART STATUS  —  DISPER of the latest ZDISC_ARTL row for this store x variant, as SAP '
                      + 'stores it: 0.3 / 0.5 / 0.7 = 30 / 50 / 70% off, 10..1900 = Rs off MRP, B1G1. Blank = no '
                      + 'markdown row. Grouped by ST_CD + ARTICLE_NUMBER it is that variant’s own status; on a '
                      + 'coarser row (MAJ_CAT x GEN_ART x colour, with or without ST_CD) it is ONE value — '
                      + 'the most recently updated store x variant status in the row.'
                    : isAhvCol(c)
                      ? 'ARTICLE H/V  —  the GENERIC article’s GP-PSF against its category’s over TD, last 7 days '
                      + 'and last 4 weeks (area = (sale qty + 0001/0006 stock qty) × store sq ft per fixture ÷ '
                      + 'category density). Rules in order: no 0001 stock → NA; all three GP-PSF < 6 → VV; TD '
                      + 'GP-PSF < 15 → NA; all three GP-ACH in one band → ≤25% D, ≤50% VV, ≤90% V, ≤125% N, '
                      + '≤170% H, ≤200% HH, >200% G; otherwise NA. With ST_CD grouped: the generic in that store '
                      + 'vs that store’s category; without: across all stores. Blank unless grouped by '
                      + 'GEN_ART_NUMBER or ARTICLE_NUMBER (plus article / store attributes only).'
                    : isAdpCol(c)
                      ? `${headLabel(c)}  —  Alloc Disp (VW_ALLOC_DESP_CUR_MONTH, Planning > Open Stock > Alloc Disp), `
                      + 'the current month (blank until it is uploaded), per store × MAJ_CAT. DISP Q / DISP V / FIXTURE are summed; DISP '
                      + 'CONSIDERATION and ACC DENSITY are averaged above store × category. The same on every '
                      + 'DATE row; blank when grouped below the category (article, colour, size …).'
                    : isAlcCol(c)
                      ? `${headLabel(c)}  —  the LATEST ARS allocation run (BRONZE.ARS_ST_GEN_CLR, newest `
                      + 'session), this row’s store × gen article × NEW_COLOR_CODE quantities summed. The same '
                      + 'run on every DATE row. It fills rows other measures produce; blank below the gen '
                      + 'article × colour (variant, COLOR, size, vendor, ART_TYPE …).'
                    : isGndCol(c)
                      ? `${headLabel(c)}  —  ` + (c.includes('__FLR_')
                        ? `${c.endsWith('_FIX') ? 'fixtures installed' : 'floor area (sq ft)'} on the `
                          + 'space-plan floors of each store × division (SLV_SP_STORE_FLOOR), each store × '
                          + 'floor counted once in the row - so a store row is every floor once.'
                        : `${c.endsWith('_NEW') ? 'gondolas of NEW stock' : 'big-size gondolas'} from each `
                          + 'store × category’s latest entry in RETAIL_HUB.GONDOLA_ACTUALS, summed.')
                      + ' A current snapshot, not as at the To date. It fills rows other measures produce; '
                      + 'blank below the category (article, colour, size …).'
                    : isDcTrHv(c)
                      ? 'H/V STATUS  —  from this row’s AVG GP PSF % (GEN-CLR trend ÷ its category’s trend: DC-MJ, or ST-MJ per store) for TD, L7D and '
                      + 'L30D. All three in one band: ≤25% D, ≤50% VV, ≤90% V, ≤125% N, ≤170% H, ≤200% HH, '
                      + '>200% G; otherwise, or when any of the three is blank, NA. ST-MJ-GEN-CLR checks two things first: '
                      + '0001 STOCK Q of 0 or less is NA, then AVG GP PSF below 6 for all of TD, L7D and L30D is VV. Not reliable where the '
                      + 'category’s GP PSF is negative.'
                    : isDcTrPct(c)
                      ? `${headLabel(c)}  —  this row’s ${dcTrKpi(c.slice(c.indexOf('__') + 2)).slice(0, -1)} in the `
                      + 'report’s own trend ÷ the same KPI of its category, × 100: ST-MJ-GEN-CLR divides by the '
                      + 'ST-MJ trend (ST_CD × MAJ_CAT × SEG), as do ST-MJ-RNG-SEG, -CLR, -FAB-MVGR1, -FAB-MVGR2, -FIT, -SZ, -MRP, -WEAVE_01, -WEAVE_02 and -MERGE-VND; ST-MJ, DC-MJ-GEN-CLR and the other DC-MJ-… reports by the DC-MJ trend (all stores, DIV × SUB_DIV × '
                      + 'MAJ_CAT × SEG). Blank where either trend has no such row or the category figure is 0; '
                      + 'where the category figure is negative the % is not meaningful.'
                    : isDcTrCol(c)
                      ? `${headLabel(c)}  —  Report trend: DC-MJ reads SILVER.VW_DT_DC_MJ_TR per `
                      + 'DIV × SUB_DIV × MAJ_CAT × SEG, ST-MJ reads SILVER.VW_DT_ST_MJ_TR per ST_CD × '
                      + 'MAJ_CAT × SEG, ST-MJ-GEN-CLR reads SILVER.VW_DT_ST_MJ_GEN_CLR_TR per ST_CD × '
                      + 'GEN_ART_NUMBER × NEW_COLOR_CODE × MAJ_CAT × SEG; "ST-MJ TR" columns on '
                      + 'ST-MJ-GEN-CLR read SILVER.VW_DT_ST_MJ_TR per ST_CD × MAJ_CAT × SEG; DC-MJ-GEN-CLR reads '
                      + 'SILVER.VW_DT_DC_MJ_GEN_CLR_TR per GEN_ART_NUMBER × NEW_COLOR_CODE × MAJ_CAT × SEG, and its '
                      + '"DC-MJ TR" columns SILVER.VW_DT_DC_MJ_TR per DIV × SUB_DIV × MAJ_CAT × SEG; ST-MJ-RNG-SEG, -CLR, -FAB-MVGR1, -FAB-MVGR2, -FIT, -SZ, -MRP, -WEAVE_01, -WEAVE_02 and '
                      + '-MERGE-VND read their own SILVER.VW_DT_ST_MJ_*_TR per ST_CD × DIV × SUB_DIV × MAJ_CAT × SEG × that attribute, and the other DC-MJ-… reports their own SILVER.VW_DT_DC_MJ_*_TR per MAJ_CAT × SEG × attribute (Day Wise Trend reports, '
                      + 'worked out live, their own '
                      + 'filters), repeated on each SSN row - an average / ratio, never re-added. Blank '
                      + 'where the trend has no such row, or when the run is not grouped by all the keys.'
                    : isFlfCol(c)
                      ? `${headLabel(c)}  —  Store floor family: the ST-FLR-TR day trend report `
                      + '(VW_DT_ST_FLR_TR, store × floor, its own filters) for the FLOOR this row sits on - '
                      + 'its FLR, else its store × division’s space-plan floor - the same value on every '
                      + 'row of that floor, never re-added. Copied once per loaded stock day. Blank below '
                      + 'store / category groupings, on DATE rows, or where the division has no floor.'
                    : isAchCol(c)
                      ? `${headLabel(c)}  —  the month’s RUN RATE against its sale budget: `
                      + `(MTD sale ${c.includes('_QTY') ? 'qty' : 'value'} ÷ MTD days × days in month) `
                      + '÷ the Plan Store Live month budget, for the month of the To date (or of each '
                      + 'DATE row). 100% = on pace to hit budget. Rolled up as Σ projection ÷ Σ budget '
                      + 'over the row’s budgeted store × categories, never an average of %s. Blank '
                      + 'below the category (article, colour, size, vendor …) or where there is no budget.'
                    : isRxlCol(c)
                      ? `${c}  —  RXL: the store x day RXL sale (VW_STORE_DAY_RXL_SALE) in rupees, `
                      + (c.startsWith(`X_${RXL_PERIOD}__`)
                        ? 'over the To date’s calendar month. '
                        : 'over this window’s days, the same days as the sale column. ')
                      + 'Store grain only - blank when grouped or filtered below the store.'
                    : isPvCol(c)
                      ? `${c.slice(6)}  —  PO / GRC (PO Variant): the Variant Article page's KPI off `
                      + 'the PO Variant Article tables, as at the To date. Pending PO and the dates '
                      + 'are blank when the report is grouped by DATE.'
                    : isPoCol(c)
                      ? `${c}  —  PO: the OPEN order book as it stands now, not a window. That `
                      + 'view holds only lines still pending, so a received line has left it — '
                      + 'which is why there is no “PO raised MTD” reading of it.'
                      : c}
                  className={`group px-2 py-1.5 font-semibold whitespace-nowrap border-b border-gray-200 dark:border-gray-700 ${meas ? 'text-right' : 'text-left'} ${isRefCol(ck) ? 'text-amber-700 dark:text-amber-300' : ''} ${isMonthCol(ck) ? 'text-violet-700 dark:text-violet-300' : ''} ${isGrcCol(ck) ? 'text-teal-700 dark:text-teal-300' : ''} ${isPoCol(ck) ? 'text-indigo-700 dark:text-indigo-300' : ''} ${cond ? 'bg-sky-50 dark:bg-sky-900/30' : ''}`}>
                  <div className={`flex items-center gap-1 ${meas ? 'justify-end' : ''}`}>
                    {/* The label keeps the one-click sort it always had; the caret beside it opens
                        the full menu. Losing the click would make every sort two actions. */}
                    <button type="button" onClick={() => onSort && onSort(c)}
                      className={onSort ? 'hover:text-sky-600' : 'cursor-default'}>
                      {headOf(c, j)}{sortCol === c ? (sortDir === 'desc' ? ' ▼' : ' ▲') : ''}
                    </button>
                    {onCond && (
                      <ColumnMenu col={c} meas={meas} sortCol={sortCol} sortDir={sortDir}
                        onSort={onSort} cond={cond} onCond={onCond} loadValues={loadVals} />
                    )}
                  </div>
                  {/* The condition is spelled out under the name, so a filtered grid says WHY it
                      is short without anyone having to reopen the menu to find out. */}
                  {cond && (
                    <p className="text-[9px] font-normal text-sky-700 dark:text-sky-300 truncate max-w-[170px]"
                      title={condLabel(cond)}>{condLabel(cond)}</p>
                  )}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {res.rows.map((r, i) => (
            <tr key={i} className="odd:bg-white even:bg-gray-50/60 dark:odd:bg-gray-900 dark:even:bg-gray-800/40">
              {r.map((v, j) => {
                const c = res.columns[j];
                const meas = isVal(j);
                const blank = v === null || v === undefined || v === '';
                /* A TURNED value cell is formatted from ITS ROW, not from the column it sits
                   in: "TD" holds a rupee value on one row, a quantity on the next and a day count
                   on the one after, and so does "QTY". The vertical sheet rebuilds the wide name
                   from its two label columns; the period sheet looks it up by the row's family,
                   which the server sent for exactly this. The label columns are spelled out
                   rather than printed raw, so the page reads "Sale V" where the CSV says SALE_V -
                   the same split the wide layout already has between its header and its file. */
                const fam = per ? res.period?.rows?.[r[pi]] : null;
                const text = vert && j === bi ? (BLOCK_LABEL[v] || v)
                  : vert && j === mi ? vertMeasLabel(r[bi], v)
                  : per && j === pi ? periodLabel(v)
                  : fmtCell(vert && meas ? (VERT_STK[c] || (bi >= 0 ? vertRowKey(r[bi], r[mi]) : c))
                    // A cell whose column has nothing on this row - the GM of a stock tag - is
                    // NULL, so the key it is formatted by never matters; `c` keeps it a string.
                    : per && meas ? (res.period?.cols?.[c]?.[fam] || c)
                      : c, v, scaled);
                return (
                  <td key={j}
                    className={`px-2 py-1 whitespace-nowrap ${meas ? 'text-right tabular-nums' : ''} ${blank ? 'text-gray-300 dark:text-gray-600' : ''}`}>
                    {text}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/* ── a checkbox list with search, for the dimension / measure pickers ─────────────────────── */
/* What one option READS as: a measure name, a window code, a month token, or itself. One
   function so the row, the search and the header cannot disagree about what an option is called. */
const optLabel = (o) => MEAS_LABEL[o] || WIN_LABEL[o] || monthLabel(o) || o;

/* `labelOf` and `cap` are for the callers whose options are DATA rather than catalogue entries
   — the allocation report ticks store codes, colours and skip families, where optLabel's measure
   and month spellings would rename a value and `cap` keeps a 982-value list from laying out a
   thousand rows the moment the panel opens. Defaults keep every other caller as it was. */
export function PickList({ title, groups, value, onChange, height = 'max-h-64',
                           labelOf = optLabel, note, cap = 0, footer = null, cols = '' }) {
  const [q, setQ] = useState('');
  const toggle = (o) => onChange(value.includes(o) ? value.filter(v => v !== o) : [...value, o]);
  const ql = q.trim().toLowerCase();

  /* ── DRAG TO SELECT ────────────────────────────────────────────────────────────────────────
     Press on a row and sweep down: every row the pointer crosses takes the SAME action the first
     one took. Start on an unpicked row and you are picking; start on a picked one and you are
     un-picking the sweep. "Paint what the first row did" rather than "always pick", because with
     141 stock tags in one panel undoing an over-long sweep matters as much as making it.

     THE LATEST PICKS LIVE IN A REF, not just in props. A sweep fires one mouseenter per row, each
     calling onChange, and the parent's re-render does not necessarily land before the next row is
     entered - so reading `value` from the closure would compute every row against the state as it
     was when the sweep began, and all but the last pick would be thrown away. The ref is updated
     the instant a row is painted, and re-synced from props only when no sweep is in flight.

     PAINT ORDER IS PICK ORDER, exactly as clicking one at a time would be. That is load-bearing
     for GROUP BY: _clean_def keeps the request's order there (it becomes the report's dimension
     order), while windows, measures and tags are re-sorted into catalogue order server-side. */
  const [dragging, setDragging] = useState(false);
  const drag = useRef(null);            // { select } while a sweep is in flight, else null
  const picks = useRef(value);
  const anchor = useRef(null);          // last row touched, for shift-click ranges
  if (!drag.current) picks.current = value;

  // A sweep ends wherever the button comes up - including outside the panel, or outside the
  // window. Without this, releasing off-list leaves the sweep armed and the next hover keeps
  // painting rows nobody pressed on.
  useEffect(() => {
    if (!dragging) return undefined;
    const end = () => { drag.current = null; setDragging(false); };
    window.addEventListener('mouseup', end);
    window.addEventListener('dragend', end);
    return () => { window.removeEventListener('mouseup', end); window.removeEventListener('dragend', end); };
  }, [dragging]);

  const paint = (o, select) => {
    const cur = picks.current;
    if (cur.includes(o) === select) return;      // already where the sweep wants it
    const next = select ? [...cur, o] : cur.filter(v => v !== o);
    picks.current = next;
    onChange(next);
  };

  /* Paint every row BETWEEN two, not just the one under the pointer.

     A sweep is driven by mouseenter, and the browser COALESCES pointer moves - a quick flick down
     a 24px-row list reports three positions, not the twelve rows it crossed, and painting only
     what is reported leaves a striped selection with holes in it. Measured here before this
     existed: a drag over six rows picked the 1st, 3rd and 6th.

     Spanning from the last row touched closes those holes, and it is the same walk shift-click
     needs - so both go through here and cannot disagree about what a range is. Indices come from
     shownAll, the rows CURRENTLY VISIBLE in display order, so a range obeys the search box instead
     of reaching through rows the reader cannot see. */
  const paintRange = (fromOpt, toOpt, select) => {
    const a = vis.indexOf(fromOpt);
    const b = vis.indexOf(toOpt);
    if (a === -1 || b === -1) { paint(toOpt, select); return; }
    for (const x of vis.slice(Math.min(a, b), Math.max(a, b) + 1)) paint(x, select);
  };

  /* All / Clear.

     "All" ADDS THE SEARCH MATCHES, not the whole catalogue. With a search active that is the only
     reading that makes sense - you typed "V0" to narrow to those tags, so All means those - and it
     is what keeps the button usable in GROUP BY, where picking all thirty dimensions at once is
     almost never what anyone wants.

     The result is rebuilt in CATALOGUE order rather than appended to the existing picks, because
     this order becomes the COLUMN order of the report. Appending would leave the columns in
     whatever sequence they happened to be clicked. */
  const flat = useMemo(() => Object.values(groups).flat(), [groups]);
  // Matched on the LABEL as well as the code, so typing "oct" finds 202610 and "cover" finds
  // TRF_COVER_SALE_Q - a search that only saw the raw code left the month list unsearchable,
  // since nobody thinks of October as 202610.
  const shownAll = useMemo(
    () => (ql ? flat.filter(o => `${o} ${labelOf(o)}`.toLowerCase().includes(ql)) : flat),
    [flat, ql, labelOf]);
  const allPicked = shownAll.length > 0 && shownAll.every(o => value.includes(o));
  const pickAll = () => onChange(flat.filter(o => value.includes(o) || shownAll.includes(o)));

  /* WHAT IS ACTUALLY DRAWN. `All` still means every match — picking 982 categories at once is one
     click either way — but only the first `cap` are laid out, and a sweep or a shift-range spans
     what the reader can SEE rather than reaching through rows that were never rendered. */
  const vis = useMemo(() => (cap ? shownAll.slice(0, cap) : shownAll), [shownAll, cap]);
  const visSet = useMemo(() => new Set(vis), [vis]);
  const hidden = shownAll.length - vis.length;

  return (
    <div className="flex flex-col border border-gray-200 dark:border-gray-700 rounded-xl overflow-hidden">
      {/* The title WRAPS rather than truncates: "PO / GRC (PO VA..." named no box at all. */}
      <div className="px-3 py-2 bg-gray-50 dark:bg-gray-800 border-b border-gray-200 dark:border-gray-700 flex items-start justify-between gap-2">
        <span title={note || title}
          className="min-w-0 text-xs font-semibold uppercase tracking-wide leading-snug text-gray-600 dark:text-gray-300 break-words">{title}</span>
        {/* The sweep has no affordance of its own - a list of rows looks click-only - so the
            count carries the hint. On the header rather than the rows: a title on 141 rows is 141
            tooltips fighting the pointer during the very drag it is describing. */}
        <span title="Click to pick. Drag down the list to pick several at once — starting on a picked row un-picks the sweep instead. Shift-click extends from the last row you touched."
          className={`text-[10px] tabular-nums shrink-0 cursor-help mt-px ${value.length ? 'font-semibold text-sky-600 dark:text-sky-400' : 'text-gray-500'}`}>{value.length} picked</span>
      </div>
      <div className="flex items-center gap-1.5 px-2 border-b border-gray-200 dark:border-gray-700">
        <Search size={12} className="text-gray-400 shrink-0" />
        <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search…"
          className="flex-1 min-w-0 text-xs py-1.5 bg-transparent focus:outline-none" />
        {/* Beside the search box, not in the header: these four panels are ~195px wide, so a title
            plus two actions plus a count crowds the header - and putting them here is also what
            makes "All obeys the search" discoverable rather than surprising. */}
        <button type="button" onClick={pickAll} disabled={allPicked || !shownAll.length}
          title={ql ? `Pick the ${shownAll.length} option(s) matching "${q.trim()}", keeping what is already picked`
                    : `Pick all ${flat.length} option(s)`}
          className="shrink-0 text-[10px] font-semibold text-sky-600 dark:text-sky-400 hover:underline disabled:opacity-35 disabled:no-underline disabled:cursor-default">
          {ql ? `All ${shownAll.length}` : 'All'}
        </button>
        <span className="shrink-0 text-[10px] text-gray-300 dark:text-gray-600">|</span>
        {/* Clear empties the whole section, search or no search - a "clear" that silently left
            hidden picks behind is how a report goes out with a column nobody chose. */}
        <button type="button" onClick={() => onChange([])} disabled={!value.length}
          title={ql ? `Clear all ${value.length} picked, including any hidden by the search`
                    : 'Clear everything picked here'}
          className="shrink-0 pr-1 text-[10px] font-semibold text-rose-600 dark:text-rose-400 hover:underline disabled:opacity-35 disabled:no-underline disabled:cursor-default">
          Clear
        </button>
      </div>
      {/* select-none: without it a sweep drag-highlights the label text instead of painting
          rows, which looks broken and puts the browser's selection in the way of the next click. */}
      <div className={`${height} flex-1 overflow-y-auto p-1.5 space-y-0.5 select-none`}>
        {Object.entries(groups).map(([grp, opts]) => {
          // The one list of drawn rows, kept in this group's own order — so the search, the
          // sweep and what is on screen cannot disagree about which rows exist.
          const shown = opts.filter(o => visSet.has(o));
          if (!shown.length) return null;
          return (
            <div key={grp}>
              {Object.keys(groups).length > 1 && (
                <p className="text-[10px] uppercase tracking-wide text-gray-400 px-1.5 pt-1.5 pb-0.5">{grp}</p>
              )}
              {/* `cols` lays a long list out in columns when the panel is wide - one tall
                  list of 160 names is the thing that made a wide panel useless. */}
              <div className={cols ? `grid gap-x-3 gap-y-0.5 ${cols}` : 'space-y-0.5'}>
              {shown.map(o => (
                <button key={o} type="button"
                  onMouseDown={e => {
                    if (e.button !== 0) return;            // right / middle click is not a pick
                    const select = !picks.current.includes(o);
                    // SHIFT extends from the last row touched, over what is CURRENTLY SHOWN - so a
                    // range obeys the search box rather than silently reaching through hidden rows.
                    if (e.shiftKey && anchor.current !== null) {
                      paintRange(anchor.current, o, select);
                      anchor.current = o;
                      return;
                    }
                    paint(o, select);
                    anchor.current = o;
                    drag.current = { select };
                    setDragging(true);
                  }}
                  onMouseEnter={() => {
                    if (!drag.current) return;
                    // From the last row touched, not just this one - see paintRange.
                    paintRange(anchor.current ?? o, o, drag.current.select);
                    anchor.current = o;
                  }}
                  // KEYBOARD ONLY. A real mouse click carries detail >= 1 and was already handled
                  // on mousedown; a click synthesised by Enter or Space carries detail 0. Checking
                  // that is what keeps the row reachable without a mouse and still not toggled
                  // twice with one - no flag to leave stuck in the wrong state.
                  onClick={e => { if (e.detail === 0) toggle(o); }}
                  title={labelOf(o)}
                  className={`flex w-full items-start gap-2 text-xs px-1.5 py-1 rounded text-left hover:bg-gray-100 dark:hover:bg-gray-700 ${value.includes(o) ? 'bg-sky-50 dark:bg-sky-950/40' : ''}`}>
                  <span className={`mt-0.5 w-3 h-3 shrink-0 rounded border ${value.includes(o) ? 'bg-sky-500 border-sky-500' : 'border-gray-300 dark:border-gray-500'}`} />
                  <span className="min-w-0 break-words leading-snug">{labelOf(o)}</span>
                </button>
              ))}
              </div>
            </div>
          );
        })}
        {hidden > 0 && (
          <p className="text-[10px] text-gray-400 px-1.5 py-1">
            {hidden} more — narrow with the box above
          </p>
        )}
      </div>
      {footer && (
        <div className="px-3 py-2 border-t border-gray-200 dark:border-gray-700 bg-gray-50/60 dark:bg-gray-800/60">{footer}</div>
      )}
    </div>
  );
}

/* A toolbar-sized multi-select. PickList above is a panel with its own search box and would
   dwarf a row of buttons, so the two exist side by side rather than one being made to do both. */
export function InlinePicker({ options, value, onChange, placeholder, width = 150 }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    const h = e => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, []);
  const toggle = (o) => onChange(value.includes(o) ? value.filter(v => v !== o) : [...value, o]);
  return (
    <div className="relative" ref={ref} style={{ width }}>
      <button type="button" onClick={() => setOpen(v => !v)} disabled={!options.length}
        className="flex w-full items-center justify-between gap-2 text-xs border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-2 bg-white dark:bg-gray-800 hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-40">
        <span className={`truncate ${value.length ? '' : 'text-gray-400'}`}>
          {value.length ? value.join(', ') : placeholder}
        </span>
        <ChevronDown size={12} className={`shrink-0 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <div className="absolute z-50 top-full mt-1 left-0 w-full min-w-[190px] bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-xl shadow-2xl p-1.5 max-h-64 overflow-y-auto">
          {value.length > 0 && (
            <button type="button" onClick={() => onChange([])}
              className="w-full text-[11px] text-rose-600 dark:text-rose-400 hover:underline text-left px-2 pb-1">
              clear {value.length} selected
            </button>
          )}
          {options.map(o => (
            <button key={o} type="button" onClick={() => toggle(o)}
              className="flex w-full items-center gap-2 text-xs px-2 py-1 rounded text-left hover:bg-gray-100 dark:hover:bg-gray-700">
              <span className={`w-3 h-3 shrink-0 rounded border ${value.includes(o) ? 'bg-sky-500 border-sky-500' : 'border-gray-300 dark:border-gray-500'}`} />
              <span className="truncate">{o}</span>
            </button>
          ))}
          {!options.length && <p className="text-[11px] text-gray-400 px-2 py-1">nothing to split by</p>}
        </div>
      )}
    </div>
  );
}

/* ══ ONE DIMENSION'S VALUE FILTER ════════════════════════════════════════════════
 *
 * The tick-list the TNA and Day Wise Trend pages carry, here in the builder. A filter picks the
 * VALUES of a dimension and is matched INSIDE the scan, so it narrows the rows and adds no column
 * — which is what "the same store x category sale, North cluster only" asks for, and what ticking
 * CLUSTER under Group by would get wrong by splitting every row instead.
 *
 * THE LIST IS NARROWED BY THE OTHER PANELS. The caller folds their picks into `load` and names
 * them in `cacheKey`, so picking a division leaves that division's categories in the category
 * list. Its OWN picks are excluded from that narrowing, or widening a choice already made would
 * need clearing it first — a tick-list that hid what you had just unticked leaves no way back.
 *
 * It keeps NO picks of its own. They live in the condition list, which is the definition's one
 * home for a filter (see setInRow below); this renders the vocabulary and says what is ticked.
 */
function DimFilterPanel({ dim, value, onChange, onRemove, load, cacheKey }) {
  const [opts, setOpts] = useState([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [q, setQ] = useState('');

  useEffect(() => {
    let alive = true;
    setBusy(true); setErr('');
    load()
      .then(v => { if (alive) { setOpts(v); setErr(''); } })
      .catch(e => { if (alive) { setOpts([]); setErr(e.message || String(e)); } })
      .finally(() => { if (alive) setBusy(false); });
    return () => { alive = false; };
    // cacheKey is everything the answer depends on — the date range, the fact being probed and the
    // OTHER panels' picks. `load` is a fresh closure on every render, so depending on it would
    // re-fetch every list on each keystroke in the report name.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cacheKey]);

  const ql = q.trim().toLowerCase();
  const matches = ql ? opts.filter(o => String(o).toLowerCase().includes(ql)) : opts;
  // 300 rows is as many as anyone reads. The search box is the way past it, and the note below
  // says so rather than leaving a list that quietly stops.
  const shown = matches.slice(0, 300);
  const over = value.length > MAX_IN_VALUES;

  return (
    <div className="border border-gray-200 dark:border-gray-700 rounded-xl overflow-hidden">
      <div className="flex items-center justify-between gap-2 px-2 py-1.5 bg-gray-50 dark:bg-gray-800 border-b border-gray-200 dark:border-gray-700">
        <span className="text-[11px] font-semibold uppercase tracking-wide text-gray-600 dark:text-gray-300 truncate"
          title={dim}>{dim}</span>
        <span className="flex items-center gap-1.5 shrink-0">
          {busy && <Loader2 size={11} className="animate-spin text-gray-400" />}
          <span className="text-[10px] text-gray-500 tabular-nums">{value.length} picked</span>
          <button type="button" onClick={onRemove} title={`Remove the ${dim} filter`}
            className="rounded p-0.5 hover:bg-gray-200 dark:hover:bg-gray-600"><X size={11} /></button>
        </span>
      </div>
      <div className="flex items-center gap-1 px-1.5 border-b border-gray-100 dark:border-gray-700">
        <Search size={11} className="text-gray-400 shrink-0" />
        <input value={q} onChange={e => setQ(e.target.value)}
          placeholder={`${opts.length} values`}
          className="w-full text-[11px] py-1 bg-transparent focus:outline-none" />
        {/* "All" takes the SEARCH MATCHES, not the whole list — the same rule PickList follows, and
            the only reading of it that is useful once a search is typed. */}
        {matches.length > 0 && (
          <button type="button" onClick={() => onChange([...new Set([...value, ...matches])])}
            className="text-[10px] text-sky-600 hover:underline shrink-0">all</button>
        )}
        {value.length > 0 && (
          <button type="button" onClick={() => onChange([])}
            className="text-[10px] text-rose-600 hover:underline shrink-0">clear</button>
        )}
      </div>
      <div className="max-h-40 overflow-y-auto p-1 space-y-0.5">
        {shown.map(v => (
          <button key={v} type="button"
            onClick={() => onChange(value.includes(v) ? value.filter(x => x !== v) : [...value, v])}
            className="flex w-full items-center gap-2 text-xs px-1.5 py-1 rounded text-left hover:bg-gray-100 dark:hover:bg-gray-700">
            <span className={`w-3 h-3 shrink-0 rounded border ${value.includes(v)
              ? 'bg-sky-500 border-sky-500' : 'border-gray-300 dark:border-gray-500'}`} />
            <span className="truncate" title={v}>{v}</span>
          </button>
        ))}
        {/* A value that is ticked but no longer in the list — another panel has narrowed it out, or
            the date range has. It still filters, so it is shown rather than silently dropped. */}
        {value.filter(v => !opts.includes(v)).map(v => (
          <button key={`x-${v}`} type="button" onClick={() => onChange(value.filter(x => x !== v))}
            title="Picked, but not among the values this range and the other filters leave"
            className="flex w-full items-center gap-2 text-xs px-1.5 py-1 rounded text-left hover:bg-gray-100 dark:hover:bg-gray-700">
            <span className="w-3 h-3 shrink-0 rounded border bg-amber-400 border-amber-400" />
            <span className="truncate italic text-amber-700 dark:text-amber-400">{v}</span>
          </button>
        ))}
        {busy && !opts.length && <p className="text-[11px] text-gray-400 px-1.5 py-1">loading…</p>}
        {!busy && !err && !matches.length && (
          <p className="text-[11px] text-gray-400 px-1.5 py-1">no values</p>
        )}
        {matches.length > shown.length && (
          <p className="text-[10px] text-amber-600 px-1.5 py-1">
            showing 300 of {matches.length} — type to narrow
          </p>
        )}
      </div>
      {err && (
        <p className="text-[10px] text-rose-600 dark:text-rose-400 px-2 py-1 border-t border-gray-100 dark:border-gray-700">
          could not load the list — {err}
        </p>
      )}
      {over && (
        <p className="text-[10px] text-amber-700 dark:text-amber-400 px-2 py-1 border-t border-gray-100 dark:border-gray-700">
          {value.length} picked — the engine keeps the first {MAX_IN_VALUES}. Filter on something
          above this instead.
        </p>
      )}
    </div>
  );
}

/* ══ ONE MEASURE'S FILTER ═════════════════════════════════════════════════════════════
 *
 * The same Filters row, a different control, because a measure is a different kind of thing. A
 * DIMENSION has a vocabulary you tick; a TOTAL does not exist until the grouping has happened, so
 * there is nothing to list and the only question you can ask of it is a comparison. Asking
 * /values for the distinct values of a sum would be a query nobody wants and the engine rejects
 * the column anyway.
 *
 * WHERE IT LANDS, and why it is not the same filter as a dimension's: this becomes a `col_filters`
 * entry, tested on the FINISHED column (a HAVING), while a dimension filter prunes the scan
 * before anything is totalled. "Stores whose MTD sale is over 10 lakh" is one row per store and
 * cannot be expressed as a tick-list — the same split the TNA page draws between its filters and
 * its conditions.
 *
 * The operator vocabulary is NUM_OPS, exactly as the Conditions panel offers it: one vocabulary
 * for the reader to learn, one validator on the engine side (_col_where).
 */
function MeasFilterPanel({ col, label, row, onChange, onRemove, stale }) {
  const needs2 = row.op === 'between';
  const needs0 = row.op === 'blank' || row.op === 'nonblank';
  const filled = needs0
    || (String(row.v1 ?? '') !== '' && (!needs2 || String(row.v2 ?? '') !== ''));

  return (
    <div className="border border-gray-200 dark:border-gray-700 rounded-xl overflow-hidden">
      <div className="flex items-center justify-between gap-2 px-2 py-1.5 bg-gray-50 dark:bg-gray-800 border-b border-gray-200 dark:border-gray-700">
        <span className="text-[11px] font-semibold uppercase tracking-wide text-gray-600 dark:text-gray-300 truncate"
          title={col}>{label}</span>
        <button type="button" onClick={onRemove} title={`Remove the ${label} filter`}
          className="shrink-0 rounded p-0.5 hover:bg-gray-200 dark:hover:bg-gray-600"><X size={11} /></button>
      </div>
      <div className="p-1.5 space-y-1.5">
        <select value={row.op} onChange={e => onChange({ op: e.target.value })}
          className="w-full text-[11px] border border-gray-300 dark:border-gray-600 rounded-lg px-1.5 py-1 bg-white dark:bg-gray-800">
          {NUM_OPS.map(([o, l]) => <option key={o} value={o}>{l}</option>)}
        </select>
        {!needs0 && (
          <div className="flex items-center gap-1.5">
            {/* A number, not text: a total is compared as one, and a typed thousands separator is
                the usual way a filter silently matches nothing. */}
            <input type="number" value={row.v1 ?? ''} onChange={e => onChange({ v1: e.target.value })}
              placeholder={needs2 ? 'from' : 'value'}
              className="w-full text-[11px] border border-gray-300 dark:border-gray-600 rounded-lg px-1.5 py-1 bg-white dark:bg-gray-800 tabular-nums" />
            {needs2 && (
              <input type="number" value={row.v2 ?? ''} onChange={e => onChange({ v2: e.target.value })}
                placeholder="to"
                className="w-full text-[11px] border border-gray-300 dark:border-gray-600 rounded-lg px-1.5 py-1 bg-white dark:bg-gray-800 tabular-nums" />
            )}
          </div>
        )}
        {/* WHAT IT WILL DO, said where it is typed. A half-filled row is not a filter, and a
            report that looks filtered and is not is the one outcome worth spelling out. */}
        <p className={`text-[10px] ${filled ? 'text-gray-400' : 'text-amber-600 dark:text-amber-400'}`}>
          {!filled ? 'no value yet — nothing is filtered until there is one'
            : 'tested on the finished total, after the grouping'}
        </p>
        {stale && (
          <p className="text-[10px] text-amber-700 dark:text-amber-400">
            this report no longer produces this column — the filter is ignored until it does
          </p>
        )}
      </div>
    </div>
  );
}

/* ══ THE BUILDER / MANAGER ════════════════════════════════════════════════════════════════ */
export function SfMisReportManager() {
  const nav = useNavigate();
  const [cat, setCat] = useState(null);
  const [reports, setReports] = useState([]);
  const [editing, setEditing] = useState(null);      // null = list view
  const [query, setQuery] = useState('');            // the list's search box - view state, never saved
  /* The Conditions panel edits ONE flat list; the definition stores two shapes. Keeping the flat
     list in its own state (rather than deriving it on every render) is what lets a half-typed row
     exist - you need a row with no column yet in order to pick one. condsToDef() folds it back
     into filters + dim_filters + col_filters at save time, and condsFromDef() unfolds all three
     when a report opens. */
  const [cond2, setCond2] = useState([]);
  // The builder section on screen (Rows / Sale / Stock ...). View state only, never saved.
  const [secId, setSecId] = useState('rows');
  /* The preview's OWN header conditions and sort - the same Excel menu the saved report has.
     They are NOT part of the definition and are never saved: they answer "does this report hold
     what I think it holds" while it is being written, which is the whole point of a preview. The
     saved CONDITIONS panel below the grid is where something permanent is typed. */
  const [pvConds, setPvConds] = useState({});
  const [pvSort, setPvSort] = useState({ col: null, dir: null });
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  // What the preview on screen was run with, so its download is that same report even if the
  // editor has been changed since.
  const [pvReq, setPvReq] = useState(null);
  const [pvDl, setPvDl] = useState(null);     // 'xlsx' | 'csv' while that file is being built
  const [scaled, setScaled] = useState(false);
  /* WHICH COLUMNS HAVE A FILTER PANEL — dimensions AND the report's own measure columns. Only the
     panels: what is TICKED or TYPED in them lives in cond2, the one home a filter has in a
     definition (see setInRow / setMeasRow). A panel with nothing in it yet is somebody part-way
     through choosing, which is exactly the state no derived list could hold. */
  const [filterCols, setFilterCols] = useState([]);
  const [showAddFilter, setShowAddFilter] = useState(false);
  const addFilterRef = useRef(null);
  /* One fetch per (column, range, fact, other filters), kept for the session: the panels are on
     screen the whole time a report is being built, and un-ticking then re-ticking a value must
     not cost a Snowflake query each way. */
  const filterValCache = useRef(new Map());
  const me = currentUser();
  /* MULTI-REPORT WORKBOOK. One row per ticked card - { slug, sheet, format } - and the ROW ORDER is
     the tab order (ticking appends; ▲▼ in the sheet list reorders), so the badge on each card shows
     its tab number. Sheet name and Raw / Format are per report. One From / To for the whole book:
     the sheets are meant to be read side by side, and tabs covering different ranges is how the
     wrong numbers get compared. */
  const [bookSheets, setBookSheets] = useState([]);
  const picked = bookSheets.map(r => r.slug);
  const [book, setBook] = useState(() => ({ from: IST_YDAY(), to: IST_YDAY(), name: '' }));
  const [bookBusy, setBookBusy] = useState(false);

  // The "add a filter" menu closes on a click anywhere else, like every other popover here.
  useEffect(() => {
    const h = (e) => {
      if (addFilterRef.current && !addFilterRef.current.contains(e.target)) setShowAddFilter(false);
    };
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, []);

  const load = useCallback(async () => {
    try {
      const [{ data: c }, { data: r }] = await Promise.all([
        getSfMisCatalogue(), listSfMisReports(me)]);
      setCat(c); setReports(r.reports || []);
    } catch (e) { toast.error(e.response?.data?.detail || e.message); }
  }, [me]);
  useEffect(() => { load(); }, [load]);

  const blank = () => ({
    reportId: null, name: '', slug: '', description: '', isShared: false, showInSidebar: true,
    definition: { group_by: ['ST_CD', 'MAJ_CAT'], windows: ['TD', 'MTD'],
                  measures: ['SALE_V', 'SALE_Q', 'GM_V'], stock_tags: [], ref_measures: [],
                  pv_measures: [],
                  live_measures: [], live_months: [], live_rdc_split: false,
                  dvs_measures: [], dvs_months: [], dtw_measures: [], flf_measures: [],
                  asg_measures: [], asg_months: [],
                  aus_measures: [], aus_months: [],
                  vnd_measures: [], vnd_months: [],
                  yrn_measures: [], yrn_months: [],
                  fit_measures: [], fit_months: [],
                  clr_measures: [], clr_months: [], gsd_measures: [], gsd_months: [], gsd_levels: [], asa_measures: [], asa_months: [], asa_levels: [], rxl_measures: [], ach_measures: [], gnd_measures: [], ahv_measures: [], alc_measures: [], adp_measures: [],
                  filters: {},
                  col_filters: [], dim_filters: [], tag_plants: {}, family_plants: {},
                  layout: 'horizontal' },
    from: IST_YDAY(), to: IST_YDAY(),
  });

  const setDef = (k, v) => setEditing(e => ({ ...e, definition: { ...e.definition, [k]: v } }));
  /* Two keys in ONE update. setDef reads the definition it was rendered with, so two calls in the
     same tick would see the same `editing` and the second would throw the first away - which is
     exactly what moving a V2R pick out of its legacy field and into family_plants does. */
  const setDefs = (patch) => setEditing(e => ({ ...e, definition: { ...e.definition, ...patch } }));

  /* Preview runs the definition INCLUDING the conditions currently being edited. It used to send
     `editing.definition` alone, which carries only the conditions of the last SAVE - so a preview
     of seven freshly-typed store conditions came back with every store in it and looked exactly
     like the engine ignoring them. The preview has to be the thing Save is about to write.

     `hdr` and `srt` are arguments rather than reads of state: setState is asynchronous, so a re-run
     fired from inside setPvConds would run the PREVIOUS filter and the grid would sit one click
     behind for ever. */
  const runPreview = async (hdr = pvConds, srt = pvSort) => {
    setPreviewBusy(true);
    try {
      const saved = condsToDef(cond2, flatDims(cat));
      const { filters: hf, colFilters: hc } = splitConds(hdr);
      // A header list on a column the report already scopes NARROWS it - it never widens it. Same
      // rule _resolve applies to a saved report, so the preview and the real thing agree.
      const filters = { ...saved.filters };
      for (const [k, v] of Object.entries(hf))
        filters[k] = filters[k] ? v.filter(x => filters[k].includes(x)) : v;
      const body = {
        definition: { ...editing.definition, ...saved, filters },
        // Lets the engine add a report's own extras (DC-MJ Trend) to the preview, as on a saved run.
        slug: editing.slug || undefined,
        col_filters: hc.length ? hc : undefined,
        sort_col: srt.col || undefined, sort_dir: srt.dir || undefined,
        from_date: editing.from, to_date: editing.to };
      const { data } = await runSfMisReport({ ...body, limit: PAGE_SIZE });
      setPreview(data); setPvReq(body);
    } catch (e) { toast.error(e.response?.data?.detail || e.message); }
    finally { setPreviewBusy(false); }
  };

  /* The whole previewed report (every row, not just the page on screen) as Excel or CSV. */
  const downloadPreview = async (fmt) => {
    if (!pvReq) return;
    setPvDl(fmt);
    const t = toast.loading(fmt === 'xlsx' ? 'Building Excel…' : 'Building CSV…');
    try {
      const { data } = await exportSfMisReport(pvReq, undefined, fmt);
      const lay = preview?.layout && preview.layout !== 'horizontal' ? `_${preview.layout}` : '';
      const url = URL.createObjectURL(data);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${pvReq.slug || 'report'}_preview${lay}_${pvReq.from_date}_to_${pvReq.to_date}.${fmt}`;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 20000);
      toast.success('Downloaded', { id: t });
    } catch (e) {
      // The error body arrives as a blob too, so it has to be read before it says anything.
      let msg = e.message;
      if (e.response?.data instanceof Blob) {
        try { const j = JSON.parse(await e.response.data.text()); msg = j.detail || j.error || msg; } catch { /* keep */ }
      }
      toast.error(msg, { id: t, duration: 12000 });
    } finally { setPvDl(null); }
  };

  const pvSetCond = (col, cond) => {
    const next = { ...pvConds };
    if (cond) next[col] = cond; else delete next[col];
    setPvConds(next);
    runPreview(next, pvSort);
  };
  /* Two callers, two shapes - the same contract the saved view's onSort has. The header LABEL
     sends only the column and means "toggle"; the menu's A→Z / Z→A buttons send the direction. */
  const pvOnSort = (col, dir) => {
    const next = { col,
      dir: dir || (pvSort.col === col && pvSort.dir === 'desc' ? 'asc' : 'desc') };
    setPvSort(next);
    runPreview(pvConds, next);
  };

  /* The tick-list values for the preview's menu. Asked for against the DEFINITION being edited,
     not a slug - the report may never have been saved - so the values offered are the ones this
     definition and its conditions actually produce. */
  const pvValCache = useRef(new Map());
  const pvLoadValues = useCallback(async (col) => {
    const defn = { ...editing.definition, ...condsToDef(cond2, flatDims(cat)) };
    const key = `${col}|${editing.from}|${editing.to}|${JSON.stringify(defn)}`;
    if (pvValCache.current.has(key)) return pvValCache.current.get(key);
    try {
      const { data } = await misColumnValues({ definition: defn, column: col,
                                               from_date: editing.from, to_date: editing.to });
      const vals = data.values || [];
      pvValCache.current.set(key, vals);
      return vals;
    } catch (e) {
      throw new Error(e.response?.data?.detail || e.response?.data?.error || e.message);
    }
    // Narrow deps, and OPTIONAL-CHAINED: this sits above the `if (!editing) return` that renders
    // the report LIST, so a dep array reading editing.definition outright would throw on every
    // render of that list. `editing` whole is no good either - it changes on every keystroke in the
    // name field, and rebuilding the callback for that re-runs the menu's fetch effect for nothing.
  }, [editing?.definition, editing?.from, editing?.to, cond2, cat]);

  /* THE ART TYPE VOCABULARY, for the picker panel beside Group by / Windows / Measures.

     Article type is the one product attribute people scope a report by rather than group it by
     ("the same store x category sale, core articles only"), so it gets a panel of its own instead
     of a condition row nobody finds. What it WRITES is still a condition - see artTypes below -
     because a filter has exactly one home in a definition and two would disagree the first time
     somebody edited one of them.

     One fetch per DATE RANGE and probe shape, cached for the session: the list is a grouped query
     and the panel is on screen the whole time the report is being built. A failure leaves the panel empty with the
     reason under it - a report can still be built without this, and losing the whole editor
     because a vocabulary probe timed out would be the worse trade.

     ABOVE THE EARLY RETURNS, like every other hook here - see the note above condCols. */
  const [artTypeOpts, setArtTypeOpts] = useState([]);
  const [artTypeErr, setArtTypeErr] = useState('');
  const artTypeCache = useRef(new Map());
  /* WHICH FACT the list is read from follows the report being built. An article type on a STOCK
     report need never have sold: the 15xx types - fixtures, UPS units, pamphlets, screws, the FA
     and CO divisions - are stocked in every store and have never been billed once, so a sale-only
     probe hid them from a panel filtering a report that would have shown their rows.
     Sale measures ask for the sale fact, stock tags for the stock fact, both for both. Only
     WHETHER there is a sale measure matters, not which one, so the shape below is what the cache
     is keyed on - toggling GM V for Sale Q is not a second fetch, and switching a report from
     sale to stock is. Tags are sorted for the same reason: re-ordering them is not a new list. */
  const artTags = [...new Set(editing?.definition?.stock_tags || [])].sort();
  const artSale = (editing?.definition?.measures || []).length > 0 || !artTags.length;
  const artShape = `${artSale ? 'S' : ''}|${artTags.join(',')}`;
  useEffect(() => {
    if (!editing) return undefined;
    const key = `${editing.from}|${editing.to}|${artShape}`;
    if (artTypeCache.current.has(key)) {
      setArtTypeOpts(artTypeCache.current.get(key)); setArtTypeErr('');
      return undefined;
    }
    let alive = true;
    setArtTypeErr('');
    /* A MINIMAL definition, not the one being edited: /values groups on the column it is asked
       for whatever else it is handed, and a half-built definition would be rejected by _clean_def
       for having no measures yet - which is exactly when somebody opens a new report. Minimal
       does NOT mean sale: no windows and no measures beside a tag list is the stock-only shape,
       which the engine reads as "scan the stock fact", and carrying nothing at all still falls
       back to sale (artSale above) so a brand-new report probes as it always did. */
    misColumnValues({ definition: { group_by: [QUICK_DIM],
                                    windows: artSale ? ['TD'] : [],
                                    measures: artSale ? ['SALE_V'] : [],
                                    stock_tags: artTags },
                      column: QUICK_DIM, from_date: editing.from, to_date: editing.to })
      .then(({ data }) => {
        const v = (data.values || []).map(String).filter(x => x.trim() !== '');
        artTypeCache.current.set(key, v);
        if (alive) setArtTypeOpts(v);
      })
      .catch((e) => {
        if (alive) setArtTypeErr(e.response?.data?.detail || e.response?.data?.error || e.message);
      });
    return () => { alive = false; };
    // artShape, not artTags/artSale: both are derived from it, and an array literal rebuilt on
    // every render would re-run this effect on every keystroke in the name field.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing?.from, editing?.to, artShape]);

  const save = async () => {
    if (!editing.name.trim()) { toast.error('Give the report a name'); return; }
    setBusy(true);
    try {
      const { data } = await saveSfMisReport({
        report_id: editing.reportId, name: editing.name, slug: editing.slug || undefined,
        description: editing.description,
        definition: { ...editing.definition, ...condsToDef(cond2, flatDims(cat)) },
        is_shared: editing.isShared, show_in_sidebar: editing.showInSidebar !== false, user: me });
      toast.success(`Saved "${data.name}"`);
      setEditing(null); setPreview(null);
      await load();
    } catch (e) { toast.error(e.response?.data?.detail || e.message); }
    finally { setBusy(false); }
  };

  const remove = async (r) => {
    if (!window.confirm(`Delete "${r.name}"?\n\nIt disappears from everyone's sidebar. The definition is kept, so it can be restored from the database if this was a mistake.`)) return;
    try {
      await deleteSfMisReport(r.reportId, me);
      toast.success('Deleted'); await load();
    } catch (e) { toast.error(e.response?.data?.detail || e.message); }
  };

  const togglePick = (r) => setBookSheets(p => (p.some(x => x.slug === r.slug)
    ? p.filter(x => x.slug !== r.slug) : [...p, sheetRow(r)]));

  /* Started as a server job and polled: several reports can take many minutes of Snowflake time,
     longer than any proxy will hold one request open. The file is collected once it is ready. */
  const exportBook = async () => {
    if (!picked.length) return;
    if (!book.from || !book.to || book.from > book.to) { toast.error('Pick a valid From / To'); return; }
    const bad = sheetsProblem(bookSheets);
    if (bad) { toast.error(bad); return; }
    setBookBusy(true);
    const t = toast.loading(`Starting a workbook of ${picked.length} report(s)…`);
    try {
      const { data } = await startMisBook({ sheets: bookSheets, from_date: book.from, to_date: book.to,
                                            book_name: book.name.trim() });
      const jobId = data.jobId;
      // Up to an hour of watching. The job carries on server-side regardless; this is only how
      // long the page waits to hand the file over.
      for (let i = 0; i < 1200; i++) {
        await new Promise(r => setTimeout(r, 3000));
        let j;
        try { ({ data: j } = await misDumpStatus(jobId)); } catch { continue; }
        if (j.status === 'done') {
          toast.loading('Downloading…', { id: t });
          const resp = await downloadMisBook(jobId);
          const cd = resp.headers?.['content-disposition'] || '';
          const fname = (/filename="([^"]+)"/.exec(cd) || [])[1]
            || `MIS_REPORTS_${book.from}_to_${book.to}.xlsx`;
          const url = URL.createObjectURL(resp.data);
          const a = document.createElement('a');
          a.href = url; a.download = fname;
          document.body.appendChild(a); a.click(); a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 20000);
          toast.success(`${j.sheets ?? picked.length} sheet(s), ${(j.rows ?? 0).toLocaleString('en-IN')} row(s)`,
                        { id: t, duration: 8000 });
          if (j.errors?.length) {
            toast(j.errors.slice(0, 4).join('\n'), { icon: '\u26a0\ufe0f', duration: 15000 });
          }
          return;
        }
        if (j.status === 'failed') {
          toast.error(j.error || 'Workbook failed', { id: t, duration: 12000 });
          return;
        }
        toast.loading(j.status === 'queued'
          ? 'Queued behind another dump…'
          : `Sheet ${Math.min((j.done || 0) + 1, j.total || picked.length)} of ${j.total || picked.length}`
            + `${j.current ? ` — ${j.current}` : ''}`, { id: t });
      }
      toast('Still building after an hour — try fewer reports or a shorter range.', { id: t, duration: 10000 });
    } catch (e) {
      // A blob error body (the download) has to be read before it says anything.
      let msg = e.response?.data?.error || e.message;
      if (e.response?.data instanceof Blob) {
        try { msg = JSON.parse(await e.response.data.text()).error || msg; } catch { /* keep */ }
      }
      toast.error(msg, { id: t, duration: 12000 });
    } finally { setBookBusy(false); }
  };

  /* Opening the editor is the ONLY moment cond2 may be seeded. Not a useEffect on `editing`:
     setEditing fires on every keystroke in the name field, so an effect would wipe a half-typed
     condition each time. */
  const openEditor = (e) => {
    /* Sale Plan, Month, Month Plan (360), GRC and PO (open) were removed from the builder
       (2026-10-26). A saved report that still lists them opens without them, so its next Save
       drops them for good - the engine already ignores them. */
    e = { ...e, definition: { ...e.definition, plan_measures: [], plan_months: [],
                              month_measures: [], grc_measures: [], po_measures: [] } };
    setEditing(e); setCond2(condsFromDef(e.definition)); setSecId('rows');
    /* A saved report's filters get their panels back, or a report scoped to seven stores would
       open looking unfiltered until somebody scrolled to the Conditions list. Read off the SAME
       flat list the Conditions panel edits, so a measure condition (col_filters) gets a panel
       too — `filters` alone would have brought back the dimension half only.

       A DIMENSION gets a panel only for "is any of", which is what its tick-list writes; a
       Contains or a Between on one is a condition the panel cannot express, and hijacking it
       would lose what somebody typed. ART_TYPE is left out throughout: it has a panel of its own
       beside Group by. */
    const rows = condsFromDef(e.definition);
    const dimNames = flatDims(cat);
    setFilterCols([...new Set(rows
      .filter(r => r.col && r.col !== QUICK_DIM
                && (dimNames.includes(r.col) ? r.op === IN_OP : !IS_LIST(r.op)))
      .map(r => r.col))]);
    // The preview's own filter and sort belong to the report being looked at, not to the editor -
    // carrying them into the next report opened would silently narrow a grid nobody had filtered.
    setPvConds({}); setPvSort({ col: null, dir: null }); setPreview(null);
  };

  const duplicate = (r) => openEditor({
    reportId: null, name: `${r.name} (copy)`, slug: '', description: r.description || '',
    isShared: false, showInSidebar: r.showInSidebar !== false, definition: r.definition,
    from: IST_YDAY(), to: IST_YDAY() });

  if (!cat) return <div className="p-8 text-sm text-gray-400"><Loader2 size={16} className="inline animate-spin mr-2" />loading…</div>;

  /* ── list view ───────────────────────────────────────────────────────────── */
  if (!editing) {
  const q = query.trim().toLowerCase();
  const shown = q ? reports.filter(r => `${r.name} ${r.slug} ${r.description || ''}`.toLowerCase().includes(q)) : reports;
  // What else the report carries beside sale and stock - one short phrase per block it uses.
  const blocksOf = (def) => [
    [(def.ref_measures || []).length, 'Day Ref'], [(def.dtw_measures || []).length, 'Day Trend'],
    [(def.pv_measures || []).length, 'PO / GRC'], [(def.live_measures || []).length, 'Plan Store Live'],
    [(def.dvs_measures || []).length, 'Disp vs Sale'], [(def.asg_measures || []).length, 'Auto Sale Gen-Clr'],
    [(def.aus_measures || []).length, 'Auto Sale Live'], [(def.vnd_measures || []).length, 'Auto Sale Vendor'],
    [(def.yrn_measures || []).length, 'Auto Sale Yarn'],
    [(def.fit_measures || []).length, 'Auto Sale Fit'],
    [(def.clr_measures || []).length, 'Auto Sale Colour'],
    [(def.gsd_levels || []).length && (def.gsd_measures || []).length, `Budget Grid (${(def.gsd_levels || []).map(l => GSD_LEVEL_LABEL[l] || l).join(', ')})`],
    [(def.asa_levels || []).length && (def.asa_measures || []).length, `Auto Sale Ajay (${(def.asa_levels || []).map(l => ASA_LEVEL_LABEL[l] || l).join(', ')})`],
    [(def.rxl_measures || []).length, 'RXL'],
    [(def.ach_measures || []).length, 'Sale ACH'],
    [(def.gnd_measures || []).length, 'GND'],
    [(def.flf_measures || []).length, 'Store Floor Family'],
    [(def.ahv_measures || []).length, 'Article H/V · C-ART'],
    [(def.alc_measures || []).length, 'Allocation (ARS)'],
    [(def.adp_measures || []).length, 'Alloc Disp'],
  ].filter(([n]) => n).map(([n, l]) => `${l} ${n}`).join(' · ') || 'none';
  return (
    <div className="p-4 md:p-6 space-y-5">
      <ReportListHeader icon={LayoutGrid} title="MIS Reports"
        description={'Choose what to group by and which measures to show. Nothing is stored per report - every run '
          + 're-aggregates from the day-wise sale and stock facts, so a saved report can never drift from its source.'}
        onNew={() => openEditor(blank())} canNew={pageCan('manage')} newTitle={pageCan('manage') ? 'Start a new MIS report' : pageDenyTitle('manage')}
        query={query} onQuery={setQuery} count={reports.length} />

      {!reports.length && <ReportListEmpty>No reports yet. <b>New report</b> starts one.</ReportListEmpty>}
      {reports.length > 0 && !shown.length && <ReportListEmpty>No report matches “{query}”.</ReportListEmpty>}

      {reports.length > 0 && (
        <div className={`sticky top-0 z-20 rounded-2xl border shadow-sm px-4 py-2.5 flex flex-wrap items-end gap-3 text-xs ${picked.length
          ? 'border-sky-300 bg-sky-50 dark:border-sky-800 dark:bg-sky-950/60'
          : 'border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-900'}`}>
          <div className="flex items-center gap-2 self-center">
            <FileSpreadsheet size={15} className="text-sky-600" />
            <span className="font-semibold">
              {picked.length ? `${picked.length} report(s) → one workbook, a sheet each` : 'Tick reports to export them into one workbook'}
            </span>
            <button type="button"
              onClick={() => setBookSheets(p => [...p, ...reports.filter(r => !p.some(x => x.slug === r.slug)).map(r => sheetRow(r))])}
              className="text-sky-600 hover:underline">All</button>
            {picked.length > 0 && (
              <button type="button" onClick={() => setBookSheets([])} className="text-gray-500 hover:underline">Clear</button>
            )}
          </div>
          {picked.length > 0 && (<>
            <label className="flex flex-col gap-0.5">
              <span className="text-[10px] text-gray-500">From</span>
              <input type="date" value={book.from} max={book.to || undefined}
                onChange={e => setBook(b => ({ ...b, from: e.target.value }))}
                className="border border-gray-300 dark:border-gray-700 rounded px-2 py-1 bg-white dark:bg-gray-900" />
            </label>
            <label className="flex flex-col gap-0.5">
              <span className="text-[10px] text-gray-500">To</span>
              <input type="date" value={book.to} min={book.from || undefined}
                onChange={e => setBook(b => ({ ...b, to: e.target.value }))}
                className="border border-gray-300 dark:border-gray-700 rounded px-2 py-1 bg-white dark:bg-gray-900" />
            </label>
            <label className="flex flex-col gap-0.5">
              <span className="text-[10px] text-gray-500">Workbook name</span>
              <input value={book.name} placeholder="MIS_REPORTS"
                onChange={e => setBook(b => ({ ...b, name: e.target.value }))}
                className="w-40 border border-gray-300 dark:border-gray-700 rounded px-2 py-1 bg-white dark:bg-gray-900" />
            </label>
            <button type="button" onClick={exportBook} disabled={bookBusy || !pageCan('export')}
              title={pageCan('export') ? undefined : pageDenyTitle('export')}
              className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3 py-1.5 font-semibold text-white hover:bg-sky-700 disabled:opacity-50">
              {bookBusy ? <Loader2 size={13} className="animate-spin" /> : <Download size={13} />}
              Export workbook
            </button>
            <div className="basis-full">
              <MisBookSheets rows={bookSheets} onChange={setBookSheets} reports={reports} compact />
            </div>
            <span className="basis-full text-[10px] text-gray-500">
              Tabs are written top to bottom — ▲▼ reorders, and the number on each card follows. Format
              uses that report's own uploaded template. Every report is exported whole, as saved — the
              filters on a report's own page are not applied here. To put this on a timer, use Dump
              Scheduler → MIS Report and pick several reports.
            </span>
          </>)}
        </div>
      )}

      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {shown.map(r => {
          const def = r.definition || {};
          return (
            <ReportCard key={r.reportId} report={r} href={`/sf-mis/${r.slug}`} icon={LayoutGrid}
              chips={{ title: 'Group by', items: (def.group_by || []).length ? def.group_by : ['grand total'] }}
              facts={[['Sale', `${(def.windows || []).length} window × ${(def.measures || []).length} measure`],
                      ['Stock tags', (def.stock_tags || []).length || 'none'],
                      ['Other KPIs', blocksOf(def)]]}
              mine={isMine(r.createdBy)}
              onOpen={() => nav(`/sf-mis/${r.slug}`)}
              onEdit={() => openEditor({ ...r, from: IST_YDAY(), to: IST_YDAY() })}
              onDuplicate={() => duplicate(r)} onDelete={() => remove(r)}
              onSelect={() => togglePick(r)} selected={picked.includes(r.slug)} selIndex={picked.indexOf(r.slug)}
              view={r.view} />
          );
        })}
      </div>
    </div>
  );
  }

  /* ── builder ─────────────────────────────────────────────────────────────── */
  const d = editing.definition;

  /* What a condition is allowed to name. Built from the definition being edited, NOT from a fixed
     list, so the choices track the windows, measures and tags currently ticked - you cannot write
     a condition on a column this report will not produce. Mirrors _cols_for on the engine side.

     A PLAIN CONST, NOT useMemo. This sits below two early returns (no catalogue yet, and the list
     view), so a hook here is called on some renders and not others - React counts hooks per render
     and tore the whole app down with a white screen. The work is a few dozen string joins; there
     was never anything to memoise. Any new hook belongs ABOVE those returns. */

  const condCols = (() => {
    const dims = (d.group_by || []).slice();
    // Every OTHER dimension in the catalogue. A condition on one of these narrows the report
    // without adding a column to it - which is the usual thing you want from a filter, and was
    // unreachable while the only conditions the engine could apply were on grouped columns.
    //
    // Kept in the catalogue's OWN groups (Fact / Store master / Product master) rather than
    // flattened: this is around 160 names, and someone hunting for CLUSTER thinks "store
    // attribute", not "the 47th option". `off` is the same list flat, for the membership tests.
    const offBy = Object.entries(cat.dims || {})
      .map(([g, cs]) => [g, (cs || []).filter(c => !dims.includes(c))])
      .filter(([, cs]) => cs.length);
    const off = offBy.flatMap(([, cs]) => cs);
    /* THE MEASURE COLUMNS THIS REPORT PRODUCES, in the blocks the panels above are named by.
       ONE builder for both readers: the Conditions dropdown wants them flat, the Filters picker
       wants them grouped, and two loops spelling `S_${w}__${m}` would be two chances to name a
       column the engine does not produce. Groups with nothing in them are left out entirely — an
       empty "Month Plan (360)" heading in the picker is a heading that answers nothing. */
    const measGroups = {};
    const cross = (name, left, right, fmt) => {
      const out = [];
      for (const a of left || []) for (const b of right || []) out.push(fmt(a, b));
      if (out.length) measGroups[name] = out;
    };
    cross('Sale', d.windows, d.measures, (w, m) => `S_${w}__${m}`);
    { const k = stockColsOf(d, cat); if (k.length) measGroups['Stock tags'] = k; }
    cross('Day Ref (LY)', d.windows, d.ref_measures, (w, m) => `R_${w}__${m}`);
    // Numeric KPIs only - a condition on the two dates would compare them as numbers.
    cross('PO / GRC (PO Variant)', [PV_PERIOD], (d.pv_measures || []).filter(m => !PV_DATE_KPIS.has(m)),
      (t, m) => `V_${t}__${m}`);
    {
      const { months, rdcs } = liveAxis(d, cat);
      const out = [];
      for (const mid of months) for (const r of rdcs) for (const m of d.live_measures || []) {
        out.push(`L_${mid}${r ? `_${r}` : ''}__${m}`);
      }
      if (out.length) measGroups['Plan Store Live'] = out;
    }
    cross('Disp vs Sale', liveAxis(d, cat, 'dvs').months, d.dvs_measures, (t, m) => `D_${t}__${m}`);
    cross('Auto Sale Gen-Clr', liveAxis(d, cat, 'asg').months, d.asg_measures, (t, m) => `A_${t}__${m}`);
    cross('Auto Sale Live', liveAxis(d, cat, 'aus').months, d.aus_measures, (t, m) => `U_${t}__${m}`);
    cross('Auto Sale Vendor', liveAxis(d, cat, 'vnd').months, d.vnd_measures, (t, m) => `N_${t}__${m}`);
    cross('Auto Sale Yarn', liveAxis(d, cat, 'yrn').months, d.yrn_measures, (t, m) => `Y_${t}__${m}`);
    cross('Auto Sale Fit', liveAxis(d, cat, 'fit').months, d.fit_measures, (t, m) => `T_${t}__${m}`);
    cross('Auto Sale Colour', liveAxis(d, cat, 'clr').months, d.clr_measures, (t, m) => `C_${t}__${m}`);
    // Same order as the engine (GSD_KEYS): level by level, then month, then KPI.
    for (const lv of (cat.gsdLevels || []).map(l => l.id).filter(l => (d.gsd_levels || []).includes(l))) {
      cross(`Budget Grid · ${GSD_LEVEL_LABEL[lv] || lv}`, liveAxis(d, cat, 'gsd').months, d.gsd_measures,
        (t, m) => `B_${t}_${lv}__${m}`);
    }
    for (const lv of (cat.asaLevels || []).map(l => l.id).filter(l => (d.asa_levels || []).includes(l))) {
      cross(`Auto Sale Ajay · ${ASA_LEVEL_LABEL[lv] || lv}`, liveAxis(d, cat, 'asa').months, d.asa_measures,
        (t, m) => `I_${t}_${lv}__${m}`);
    }
    if ((d.dtw_measures || []).length) measGroups['Day Trend'] = d.dtw_measures.map(m => `W_${m}`);
    {
      // Same order as the engine's _rxl_cols: the windowed pair per window, then the month two.
      const rx = d.rxl_measures || [];
      const out = [];
      for (const w of d.windows || []) for (const m of rx) {
        if (m === 'RXL_SALE_V' || m === 'RXL_PSF') out.push(`X_${w}__${m}`);
      }
      for (const m of rx) if (m === 'RXL_FM_V' || m === 'RXL_REM_V') out.push(`X_${RXL_PERIOD}__${m}`);
      if (out.length) measGroups.RXL = out;
    }
    // Sale ACH last, as the engine's _ach_cols: one column per picked measure, period MTD.
    if ((d.ach_measures || []).length) measGroups['Sale ACH'] = d.ach_measures.map(m => `H_MTD__${m}`);
    // GND after it, as the engine's _gnd_cols.
    if ((d.gnd_measures || []).length) measGroups.GND = d.gnd_measures.map(m => `J_NOW__${m}`);
    // Store floor family after it, as the engine's _flf_cols.
    if ((d.flf_measures || []).length) measGroups['Store Floor Family'] = d.flf_measures.map(m => `Z_${m}`);
    for (const trSet of ((cat.dctrSets || {})[String(editing.slug || '').trim().toLowerCase()] || [])) {
      const all = Object.values(trSet.measures || {}).flat();
      const tr = d[trSet.key] ? d[trSet.key].filter(m => all.includes(m)) : all;
      if (tr.length) measGroups[trSet.label] = tr.map(m => `${trSet.prefix}${m}`);
    }
    // Article H/V after it, as the engine's _ahv_cols.
    if ((d.ahv_measures || []).length) measGroups['Article H/V'] = d.ahv_measures.map(m => `E_NOW__${m}`);
    // Allocation (latest ARS run) last, as the engine's _alc_cols.
    if ((d.alc_measures || []).length) measGroups['Allocation (ARS)'] = d.alc_measures.map(m => `Q_ALC__${m}`);
    // Alloc Disp after it, as the engine's _adp_cols.
    if ((d.adp_measures || []).length) measGroups['Alloc Disp'] = d.adp_measures.map(m => `Q_ADP__${m}`);
    const meas = Object.values(measGroups).flat();
    return { dims, off, offBy, meas, measGroups,
             isDim: (c) => dims.includes(c) || off.includes(c) };
  })();

  /* The distinct values of one dimension, for a condition row's tick-list.

     A MINIMAL definition, not the one being edited: /values only ever groups on the column it
     was asked for (see _mis_values_body), and sending a half-built definition would have it
     rejected by _clean_def for having no measures yet - which is exactly the moment somebody is
     writing their first condition. The date range is the preview's, because that is the range
     the numbers on this screen are from.

     A plain function, not useCallback: this sits below the two early returns, and a hook here
     is called on some renders and not others - see the note above condCols. ValuePicker holds
     it in a ref for that reason. */
  /* THE ART TYPE PANEL'S VALUE - a VIEW over the condition list, not a second place to keep it.

     Ticking a type upserts one row, `ART_TYPE is any of a, b, c`, which condsToDef already files
     under `filters` - the shape the engine applies INSIDE the scan and the one an export split
     reads. So the panel, the Conditions list below it and the saved definition are the same fact
     seen three ways, and the plan warnings that read cond2 pick it up with no extra wiring.

     Only the "is any of" row is managed here. Somebody who writes `ART_TYPE contains 11` by hand
     means something this panel cannot express, and silently rewriting it would lose their filter. */
  const inRowAt = (col) => cond2.findIndex(c => c.col === col && c.op === IN_OP);
  const inRowVals = (col) => {
    const i = inRowAt(col);
    return (i < 0 ? '' : String(cond2[i].v1 ?? '')).split(',').map(v => v.trim()).filter(Boolean);
  };
  const setInRow = (col, vals) => {
    const i = inRowAt(col);
    if (!vals.length) { setCond2(i < 0 ? cond2 : cond2.filter((_, j) => j !== i)); return; }
    const row = { col, op: IN_OP, v1: vals.join(', '), v2: '' };
    setCond2(i < 0 ? [...cond2, row] : cond2.map((x, j) => (j === i ? { ...x, ...row } : x)));
  };
  const artTypeSel = inRowVals(QUICK_DIM);
  const setArtTypeSel = (vals) => setInRow(QUICK_DIM, vals);

  /* ══ THE FILTER PANELS ═══════════════════════════════════════════════════════════

     EVERY ACTIVE FILTER, read off cond2 rather than off d.filters — which is only ever the last
     SAVE, so a chip built from it would sit one edit behind everything on this screen. An "is any
     of" row on a DIMENSION is precisely what condsToDef files under `filters`, so what is shown
     here and what the engine applies are the same fact.

     The panels, the chips, the Art type picker, the Conditions list and the saved definition are
     therefore ONE filter seen five ways. A second store for the panels' picks would disagree with
     the Conditions list the first time somebody edited one of them. */
  const activeFilters = (() => {
    const dimNames = flatDims(cat);
    const out = {};
    for (const c of cond2) {
      if (c.op !== IN_OP || !dimNames.includes(c.col)) continue;
      const vals = String(c.v1 ?? '').split(',').map(v => v.trim()).filter(Boolean);
      if (vals.length) out[c.col] = vals;
    }
    return out;
  })();

  /* ONE MEASURE'S FILTER ROW, upserted by COLUMN whatever its operator — unlike a dimension's,
     which is found by "is any of" because a dimension may also carry a Contains typed in the
     Conditions list. A measure panel and a measure condition are therefore the same row seen
     twice, and editing either edits the other. */
  const measRowAt = (col) => cond2.findIndex(c => c.col === col && !IS_LIST(c.op));
  const measRow = (col) => {
    const i = measRowAt(col);
    return i < 0 ? { col, op: 'gte', v1: '', v2: '' } : cond2[i];
  };
  const setMeasRow = (col, patch) => {
    const i = measRowAt(col);
    setCond2(i < 0 ? [...cond2, { col, op: 'gte', v1: '', v2: '', ...patch }]
                   : cond2.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  };
  const dropMeasRow = (col) => {
    const i = measRowAt(col);
    if (i >= 0) setCond2(cond2.filter((_, j) => j !== i));
  };

  /* What the "add a filter" menu offers: every dimension in the catalogue, then this report's own
     measure columns in the blocks the panels above are named by.

     The MEASURES are the ones the current pick produces, never a fixed list — tick a window off
     and its columns leave the menu, the same rule the Conditions dropdown follows. ART_TYPE is the
     one dimension left out: it has a panel of its own beside Group by, and offering it twice would
     be two controls writing one filter. */
  /* STOCK IS LISTED FROM THE CATALOGUE, like the V2R plants are — every tag, whether or not this
     report carries it yet. The other blocks stay as the report produces them, and the asymmetry is
     the shape of the data, not an oversight: a stock column IS a tag (tag x Stk Q / Stk V and
     nothing else), while a sale, Day Ref or plan column is a WINDOW x MEASURE that the two panels
     above define together — offering every one of those crossings would be a thousand-row menu of
     columns nobody asked the report for.

     Picking one that is not ticked yet ADDS ITS TAG (see the picker's onChange): a filter tests a
     total, the total has to be a column, and _col_where drops a condition naming a column the run
     does not produce. */
  /* THE FAMILIES ON SCREEN: the ones this report's tags belong to, plus any that already carry a
     pick - so a saved narrowing can never be hidden by un-ticking the tag it was set for.

     The tag -> family map comes from the CATALOGUE (base.plant_family), not from prefix rules
     written again here: the rules that decide which tags a pick covers are the ones that write the
     SQL, and a second copy of them in JavaScript would drift the first time a warehouse number was
     added. A composite or pick tag has no family and appears only under its own picker. */
  const famOf = (t) => (cat.tagFamily || {})[t] || null;
  const stockFamilies = [...new Set([
    ...(d.stock_tags || []).map(famOf).filter(Boolean),
    ...Object.keys(d.family_plants || {}),
    ...((d.v2r_plants || []).length ? ['V2R'] : []),
  ])];
  /* V2R READS ITS LEGACY FIELD until this control is touched. Every report saved before family
     picks existed carries its V2R plants in `v2r_plants`, and the engine still applies that field
     where it always did - so showing it here is the difference between the picker telling the
     truth and a saved narrowing looking like it had been lost. */
  const familyPick = (f) => (d.family_plants || {})[f]
    || (f === 'V2R' ? (d.v2r_plants || []) : []);
  const setFamilyPick = (f, plants) => {
    const next = { ...(d.family_plants || {}) };
    if (plants.length) next[f] = plants; else delete next[f];
    // ONE HOME from here on: the pick moves into family_plants and the legacy field is emptied in
    // the same update, or the two would both apply and AND into their intersection.
    if (f === 'V2R') setDefs({ family_plants: next, v2r_plants: [] });
    else setDef('family_plants', next);
  };

  const stockFilterCols = (cat.stockTags || [])
    .flatMap(t => ['STOCK_V', 'STOCK_Q'].map(m => `K_${t}__${m}`));
  const filterPickGroups = {
    ...Object.fromEntries(Object.entries(cat.dims || {})
      .map(([g, cs]) => [g, (cs || []).filter(c => c !== QUICK_DIM)])
      .filter(([, cs]) => cs.length)),
    ...condCols.measGroups,
    ...(stockFilterCols.length ? { 'Stock tags': stockFilterCols } : {}),
  };

  /* EVERY MEASURE FILTER, for the chip row: a cond2 row on something that is not a dimension and
     is actually filled in. Half-typed rows are left out for the same reason condsToDef drops them
     — a chip for a filter that is not applied would be the one lie on this screen. */
  const measFilters = cond2.filter((c) => {
    // A LIST condition on a measure ("is any of these three totals") is left to the Conditions
    // panel: this control cannot express it, and a chip whose X removed a row no panel owns would
    // be a filter that vanished from the only place it could be edited.
    if (!c.col || condCols.isDim(c.col) || IS_LIST(c.op)) return false;
    if (c.op === 'blank' || c.op === 'nonblank') return true;
    if (String(c.v1 ?? '') === '') return false;
    return c.op !== 'between' || String(c.v2 ?? '') !== '';
  });
  /* The operator as a SYMBOL, for a chip that has to fit on one line. The words live in
     misConds (NUM_OPS) and are what the panel's own select shows; this is the short spelling of
     the same thing, never a second vocabulary — anything not in it falls back to the word. */
  const OP_SYM = { gte: '≥', gt: '>', lte: '≤', lt: '<', eq: '=', ne: '≠' };
  const measChip = (c) => (c.op === 'between' ? `${c.v1} – ${c.v2}`
    : c.op === 'blank' ? 'is blank' : c.op === 'nonblank' ? 'is not blank'
    : `${OP_SYM[c.op] || c.op} ${c.v1}`);

  /* ONE PANEL'S VOCABULARY, narrowed by the OTHER panels and never by its own picks.

     A MINIMAL definition, not the one being edited: /values groups on the column it is asked for
     whatever else it is handed, and a half-built definition would be rejected by _clean_def for
     having no measures yet — which is exactly when somebody adds their first filter. Which FACT
     is probed follows the report for the same reason the Art type panel's does: the 15xx article
     types are stocked everywhere and have never been billed, so a sale-only probe would hide them
     from a stock report's own filter (see artSale / artTags above).

     `filters` on that probe is what narrows the list — _mis_values_body keeps a definition's own
     scope on purpose — and this panel's column is dropped from it, or the list would collapse to
     the values already ticked and widening a choice would need clearing it first. */
  const filterValues = (col) => {
    const others = { ...activeFilters };
    delete others[col];
    const key = `${col}|${editing.from}|${editing.to}|${artShape}|${JSON.stringify(others)}`;
    if (filterValCache.current.has(key)) return Promise.resolve(filterValCache.current.get(key));
    return misColumnValues({
      definition: { group_by: [col],
                    windows: artSale ? ['TD'] : [], measures: artSale ? ['SALE_V'] : [],
                    stock_tags: artTags, filters: others },
      column: col, from_date: editing.from, to_date: editing.to })
      .then(({ data }) => {
        const vals = (data.values || []).map(String).filter(x => x.trim() !== '');
        filterValCache.current.set(key, vals);
        return vals;
      })
      .catch((e) => {
        throw new Error(e.response?.data?.detail || e.response?.data?.error || e.message);
      });
  };
  // The same key the cache is built on, minus the column: it is what each panel's fetch depends
  // on, and a fresh object per render would re-fetch every list on every keystroke.
  const filterScopeKey = `${editing.from}|${editing.to}|${artShape}`;

  const condValues = (col) => misColumnValues({
    definition: { group_by: [col], windows: ['TD'], measures: ['SALE_V'] },
    column: col, from_date: editing.from, to_date: editing.to,
  }).then(({ data }) => data.values || [])
    .catch((e) => {
      throw new Error(e.response?.data?.detail || e.response?.data?.error || e.message);
    });
  /* THE BUILDER'S SECTIONS - one per kind of KPI, each owning its pickers. Plain consts, not
     useMemo: this sits below the early returns (see the hooks note above condCols). */
  const WIDE = 'sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4';
  const liveMonthLabel = (o) => (cat.liveAuto || []).find(t => t.id === o)?.label
    || (/^[0-9]{6}$/.test(o) ? liveLabel(o) : o);
  const dtwLabel = (o) => MEAS_LABEL[o] || (o.endsWith('__GP_PSF_ACH_PCT') ? `${o.split('__')[0]} GP-PSF ACH%` : null)
    || MEAS_LABEL[o.split('__')[1]] || o;
  const rdcTags = (d.rdc_split_tags || []).filter(t => (d.stock_tags || []).includes(t));
  const stockNote = 'Every storage location and LQUA family, plus the totals and the picks. '
    + Object.keys(PICK_LABELS)
      .filter(t => (cat.stockTags || []).includes(t))
      .map(t => `${t} = ${(cat.picks?.[t] || []).join(' / ')} — the same rack under the `
        + 'storage type each DC names it by, as one column instead of two half-empty ones')
      .join('. ');
  const pair = (a, b) => <div className="grid gap-4 md:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">{a}{b}</div>;
  /* REPORT TREND - only the reports in the engine's TREND_SETS (sent as cat.dctrSets: slug -> its
     tables), one section per table, each saved under its own key. A definition without that key (the
     report before the section existed) means ALL of that table's KPIs, so the ticks start full. */
  const dctrSets = ((cat.dctrSets || {})[String(editing.slug || '').trim().toLowerCase()] || []).map(ts => {
    const all = Object.values(ts.measures || {}).flat();
    return { ...ts, sec: `dctr_${ts.key}`, val: d[ts.key] ? d[ts.key].filter(m => all.includes(m)) : all };
  });
  const dctrLabel = (o) => dcTrKpi(o.split('__')[1]);
  const sections = [
    { id: 'rows', label: 'Rows', icon: Rows3, count: (d.group_by || []).length,
      hint: 'What one row of the report is. Pick dimensions in the order the columns should appear.',
      body: <PickList title="Group by" groups={cat.dims} value={d.group_by}
              onChange={v => setDef('group_by', v)} height="max-h-[30rem]" cols={WIDE} /> },
    { id: 'sale', label: 'Sale', icon: BarChart3,
      count: (d.windows || []).length + (d.measures || []).length,
      hint: 'A sale column is one measure over one window - every window is crossed with every measure.',
      body: pair(
        <PickList title="Windows" groups={{ '': cat.windows }} value={d.windows}
          onChange={v => setDef('windows', v)} height="max-h-[30rem]" />,
        <PickList title="Measures" groups={{ '': cat.measures }} value={d.measures}
          onChange={v => setDef('measures', v)} height="max-h-[30rem]" cols="sm:grid-cols-2" />) },
    { id: 'stock', label: 'Stock', icon: Database,
      count: (d.stock_tags || []).length + rdcTags.length,
      hint: 'Stock as at the To date, one value and one quantity column per tag. Split a tag per RDC to read each DC on its own.',
      body: (
        <div className="space-y-4">
          <PickList title="Stock tags" groups={{ '': cat.stockTags }} value={d.stock_tags}
            onChange={v => setDef('stock_tags', v)} height="max-h-[24rem]" cols={WIDE} note={stockNote} />
          {/* PER RDC. Any picked stock tag read at each RDC plant on its own - "store code = RDC
              code" - one column pair per active DC, beside the tag's own pair. Ignores the
              stores-only switch, which is what lets ET tags like 0031-0044 (stock that lives at the
              DCs) show. */}
          {(d.stock_tags || []).length > 0 ? (
            <PickList title="Stock tags per RDC" groups={{ '': d.stock_tags || [] }} value={rdcTags}
              onChange={v => setDef('rdc_split_tags', v)} height="max-h-60" cols={WIDE}
              note={`One column per RDC: ${v2rSplitPlants(cat).join(', ') || 'none'}`} />
          ) : (
            <p className="rounded-xl border border-dashed border-gray-200 dark:border-gray-700 px-4 py-3 text-xs text-gray-500">
              Pick a stock tag above to split it per RDC.
            </p>
          )}
        </div>) },
    { id: 'ref', label: 'Day Ref (LY)', icon: History, count: (d.ref_measures || []).length,
      hint: "Last year's actuals, LYSP and LYSM on each store's own LY date, over the same windows as sale. Works at every grouping and totals.",
      body: <PickList title="Day Ref measures" groups={{ '': cat.refMeasures || [] }}
              value={d.ref_measures || []} onChange={v => setDef('ref_measures', v)}
              height="max-h-[30rem]" cols={WIDE} /> },
    { id: 'dtw', label: 'Day Trend', icon: TrendingUp, count: (d.dtw_measures || []).length,
      hint: cat.dtwNote || 'TD / L7D / L30D / MTD trend KPIs, filled at store x category.',
      body: <PickList title="Day Trend KPIs" groups={cat.dtwMeasures || {}} labelOf={dtwLabel}
              value={d.dtw_measures || []} onChange={v => setDef('dtw_measures', v)}
              height="max-h-[30rem]" cols={WIDE} /> },
    { id: 'flf', label: 'Store Floor Family', icon: TrendingUp, count: (d.flf_measures || []).length,
      hint: cat.flfNote || 'TD / L7D / L30D / MTD trend KPIs of the floor each row sits on, from the ST-FLR-TR day trend report.',
      body: <PickList title="Store Floor Family KPIs" groups={cat.flfMeasures || {}} labelOf={dtwLabel}
              value={d.flf_measures || []} onChange={v => setDef('flf_measures', v)}
              height="max-h-[30rem]" cols={WIDE} /> },
    ...dctrSets.map(ts => ({ id: ts.sec, label: ts.label, icon: TrendingUp, count: ts.val.length,
      hint: ts.note,
      body: <PickList title={`${ts.label} KPIs`} groups={ts.measures || {}} labelOf={dctrLabel}
              value={ts.val} onChange={v => setDef(ts.key, v)}
              height="max-h-[30rem]" cols={WIDE} /> })),
    { id: 'rxl', label: 'RXL', icon: Target, count: (d.rxl_measures || []).length,
      hint: cat.rxlNote || 'Store x day RXL sale, over the same windows as sale, plus the To date’s full and remaining month.',
      body: <PickList title="RXL KPIs" groups={cat.rxlMeasures || {}} labelOf={optLabel}
              value={d.rxl_measures || []} onChange={v => setDef('rxl_measures', v)}
              height="max-h-[30rem]" cols={WIDE} /> },
    { id: 'ach', label: 'Sale ACH', icon: Target, count: (d.ach_measures || []).length,
      hint: cat.achNote || 'MTD sale run rate vs the Plan Store Live month sale budget, at store x category and above.',
      body: <PickList title="Sale ACH KPIs" groups={cat.achMeasures || {}} labelOf={optLabel}
              value={d.ach_measures || []} onChange={v => setDef('ach_measures', v)}
              height="max-h-[30rem]" cols={WIDE} /> },
    { id: 'gnd', label: 'GND', icon: Target, count: (d.gnd_measures || []).length,
      hint: cat.gndNote || 'Latest gondola entry per store x category, and the fixtures / area of the division’s space-plan floors. Fills rows other measures produce.',
      body: <PickList title="GND KPIs" groups={cat.gndMeasures || {}} labelOf={optLabel}
              value={d.gnd_measures || []} onChange={v => setDef('gnd_measures', v)}
              height="max-h-[30rem]" cols={WIDE} /> },
    { id: 'ahv', label: 'Article H/V · C-ART', icon: Target, count: (d.ahv_measures || []).length,
      hint: cat.ahvNote || 'The generic article’s GP-PSF band vs its category (TD / 7D / 4W). Group by GEN_ART_NUMBER or ARTICLE_NUMBER; add ST_CD for a per-store label.',
      body: <PickList title="Article H/V" groups={cat.ahvMeasures || {}} labelOf={ahvLabel}
              value={d.ahv_measures || []} onChange={v => setDef('ahv_measures', v)}
              height="max-h-[30rem]" cols={WIDE} /> },
    { id: 'alc', label: 'Allocation (ARS)', icon: Truck, count: (d.alc_measures || []).length,
      hint: cat.alcNote || 'The latest ARS allocation run, store x gen article x NEW_COLOR_CODE. Fills rows other measures produce.',
      body: <PickList title="Allocation KPIs (latest ARS run)" groups={cat.alcMeasures || {}} labelOf={(o) => o}
              value={d.alc_measures || []} onChange={v => setDef('alc_measures', v)}
              height="max-h-[30rem]" cols={WIDE} /> },
    { id: 'adp', label: 'Alloc Disp', icon: Truck, count: (d.adp_measures || []).length,
      hint: cat.adpNote || 'Alloc Disp (VW_ALLOC_DESP_CUR_MONTH), the current month per store x MAJ_CAT. Fills rows other measures produce.',
      body: <PickList title="Alloc Disp KPIs (current month)" groups={cat.adpMeasures || {}} labelOf={adpLabel}
              value={d.adp_measures || []} onChange={v => setDef('adp_measures', v)}
              height="max-h-[30rem]" cols={WIDE} /> },
    { id: 'pv', label: 'PO / GRC', icon: Truck, count: (d.pv_measures || []).length,
      hint: cat.pvNote || 'Pending PO by delivery month and GRC by window, from the PO Variant Article tables, as at the To date.',
      body: <PickList title="PO / GRC (PO Variant)" groups={{ '': cat.pvMeasures || [] }}
              value={d.pv_measures || []} onChange={v => setDef('pv_measures', v)}
              height="max-h-[30rem]" cols={WIDE} /> },
    { id: 'live', label: 'Plan Store Live', icon: CalendarRange,
      count: (d.live_measures || []).length + (d.live_months || []).length,
      hint: cat.liveNote || 'Approved plans as at the last Plan Store Live Sync, one column set per month across.',
      body: pair(
        <PickList title="Plan Store Live KPIs" groups={{ '': cat.liveMeasures || [] }}
          value={d.live_measures || []} onChange={v => setDef('live_measures', v)} height="max-h-[26rem]" />,
        <PickList title="Months" height="max-h-[26rem]" cols="sm:grid-cols-2"
          groups={{ 'Auto (grows with the data)': (cat.liveAuto || []).map(t => t.id),
                    'Named month': (cat.liveMonths || []).map(m => m.id) }}
          labelOf={liveMonthLabel}
          value={d.live_months || []} onChange={v => setDef('live_months', v)}
          footer={(
            <label className="flex items-center gap-2 text-xs text-gray-700 dark:text-gray-300 cursor-pointer">
              <input type="checkbox" checked={!!d.live_rdc_split}
                onChange={e => setDef('live_rdc_split', e.target.checked)} />
              RDC across - one column set per RDC
            </label>
          )} />) },
    { id: 'dvs', label: 'Disp vs Sale', icon: Scale,
      count: (d.dvs_measures || []).length + (d.dvs_months || []).length,
      hint: cat.dvsNote || 'Fixture, display and sale gaps from the Disp vs Sale page, one column per month across.',
      body: pair(
        <PickList title="Disp vs Sale KPIs" groups={cat.dvsMeasures || {}}
          value={d.dvs_measures || []} onChange={v => setDef('dvs_measures', v)} height="max-h-[26rem]" />,
        <PickList title="Months" height="max-h-[26rem]" cols="sm:grid-cols-2"
          groups={{ 'Auto (grows with the data)': (cat.liveAuto || []).map(t => t.id),
                    'Named month': (cat.dvsMonths || []).map(m => m.id) }}
          labelOf={liveMonthLabel}
          value={d.dvs_months || []} onChange={v => setDef('dvs_months', v)} />) },
    { id: 'aus', label: 'Auto Sale Live', icon: Zap,
      count: (d.aus_measures || []).length + (d.aus_months || []).length,
      hint: cat.ausNote || 'The approved Auto Sale plan, store x category, one column set per month across.',
      body: pair(
        <PickList title="Auto Sale Live KPIs" groups={cat.ausMeasures || {}} labelOf={optLabel}
          value={d.aus_measures || []} onChange={v => setDef('aus_measures', v)} height="max-h-[26rem]" />,
        <PickList title="Months" height="max-h-[26rem]" cols="sm:grid-cols-2"
          groups={{ 'Auto (grows with the data)': (cat.liveAuto || []).map(t => t.id),
                    'Named month': (cat.ausMonths || []).map(m => m.id) }}
          labelOf={liveMonthLabel}
          value={d.aus_months || []} onChange={v => setDef('aus_months', v)} />) },
    { id: 'vnd', label: 'Auto Sale Vendor', icon: Truck,
      count: (d.vnd_measures || []).length + (d.vnd_months || []).length,
      hint: cat.vndNote || 'The approved Auto Sale vendor grid, store x category x vendor, one column set per month across.',
      body: pair(
        <PickList title="Auto Sale Vendor KPIs" groups={{ '': cat.vndMeasures || [] }} labelOf={optLabel}
          value={d.vnd_measures || []} onChange={v => setDef('vnd_measures', v)} height="max-h-[26rem]" />,
        <PickList title="Months" height="max-h-[26rem]" cols="sm:grid-cols-2"
          groups={{ 'Auto (grows with the data)': (cat.liveAuto || []).map(t => t.id),
                    'Named month': (cat.vndMonths || []).map(m => m.id) }}
          labelOf={liveMonthLabel}
          value={d.vnd_months || []} onChange={v => setDef('vnd_months', v)} />) },
    { id: 'yrn', label: 'Auto Sale Yarn', icon: Layers,
      count: (d.yrn_measures || []).length + (d.yrn_months || []).length,
      hint: cat.yrnNote || 'The approved Auto Sale yarn grid, store x category x M_FAB_MAIN_MVGR_2, one column set per month across.',
      body: pair(
        <PickList title="Auto Sale Yarn KPIs" groups={{ '': cat.yrnMeasures || [] }} labelOf={optLabel}
          value={d.yrn_measures || []} onChange={v => setDef('yrn_measures', v)} height="max-h-[26rem]" />,
        <PickList title="Months" height="max-h-[26rem]" cols="sm:grid-cols-2"
          groups={{ 'Auto (grows with the data)': (cat.liveAuto || []).map(t => t.id),
                    'Named month': (cat.yrnMonths || []).map(m => m.id) }}
          labelOf={liveMonthLabel}
          value={d.yrn_months || []} onChange={v => setDef('yrn_months', v)} />) },
    { id: 'fit', label: 'Auto Sale Fit', icon: Shirt,
      count: (d.fit_measures || []).length + (d.fit_months || []).length,
      hint: cat.fitNote || 'The approved Auto Sale fit grid, store x category x M_FIT, one column set per month across.',
      body: pair(
        <PickList title="Auto Sale Fit KPIs" groups={{ '': cat.fitMeasures || [] }} labelOf={optLabel}
          value={d.fit_measures || []} onChange={v => setDef('fit_measures', v)} height="max-h-[26rem]" />,
        <PickList title="Months" height="max-h-[26rem]" cols="sm:grid-cols-2"
          groups={{ 'Auto (grows with the data)': (cat.liveAuto || []).map(t => t.id),
                    'Named month': (cat.fitMonths || []).map(m => m.id) }}
          labelOf={liveMonthLabel}
          value={d.fit_months || []} onChange={v => setDef('fit_months', v)} />) },
    { id: 'clr', label: 'Auto Sale Colour', icon: Droplet,
      count: (d.clr_measures || []).length + (d.clr_months || []).length,
      hint: cat.clrNote || 'The approved Auto Sale colour grid, store x category x COLOR_CODE, one column set per month across.',
      body: pair(
        <PickList title="Auto Sale Colour KPIs" groups={{ '': cat.clrMeasures || [] }} labelOf={optLabel}
          value={d.clr_measures || []} onChange={v => setDef('clr_measures', v)} height="max-h-[26rem]" />,
        <PickList title="Months" height="max-h-[26rem]" cols="sm:grid-cols-2"
          groups={{ 'Auto (grows with the data)': (cat.liveAuto || []).map(t => t.id),
                    'Named month': (cat.clrMonths || []).map(m => m.id) }}
          labelOf={liveMonthLabel}
          value={d.clr_months || []} onChange={v => setDef('clr_months', v)} />) },
    { id: 'gsd', label: 'Budget Grid Sale + Disp', icon: Grid3x3,
      count: (d.gsd_levels || []).length + (d.gsd_measures || []).length + (d.gsd_months || []).length,
      hint: cat.gsdNote || 'The live budget grid - sale and display, quantity and value - at the grid levels you pick, one column set per level and month.',
      body: pair(
        <div className="grid gap-4">
          <PickList title="Grid level" groups={{ '': (cat.gsdLevels || []).map(l => l.id) }}
            labelOf={(o) => { const l = (cat.gsdLevels || []).find(x => x.id === o); return l ? `${l.label} · ${l.dim}` : o; }}
            value={d.gsd_levels || []} onChange={v => setDef('gsd_levels', v)} height="max-h-[18rem]" />
          <PickList title="Budget Grid KPIs" groups={{ '': cat.gsdMeasures || [] }} labelOf={optLabel}
            value={d.gsd_measures || []} onChange={v => setDef('gsd_measures', v)} height="max-h-[12rem]" />
        </div>,
        <PickList title="Months" height="max-h-[26rem]" cols="sm:grid-cols-2"
          groups={{ 'Auto (grows with the data)': (cat.liveAuto || []).map(t => t.id),
                    'Named month': (cat.gsdMonths || []).map(m => m.id) }}
          labelOf={liveMonthLabel}
          value={d.gsd_months || []} onChange={v => setDef('gsd_months', v)} />) },
    { id: 'asa', label: 'Auto Sale (Ajay)', icon: Zap,
      count: (d.asa_levels || []).length + (d.asa_measures || []).length + (d.asa_months || []).length,
      hint: cat.asaNote || 'The approved Auto Sale run - total auto sale and L7D / MTD / L30D auto fix, qty and value - at the levels you pick, one column set per level and month.',
      body: pair(
        <div className="grid gap-4">
          <PickList title="Level" groups={{ '': (cat.asaLevels || []).map(l => l.id) }}
            labelOf={(o) => { const l = (cat.asaLevels || []).find(x => x.id === o); return l ? `${l.label} · ${l.dim}` : o; }}
            value={d.asa_levels || []} onChange={v => setDef('asa_levels', v)} height="max-h-[18rem]" />
          <PickList title="Auto Sale KPIs" groups={{ '': cat.asaMeasures || [] }} labelOf={optLabel}
            value={d.asa_measures || []} onChange={v => setDef('asa_measures', v)} height="max-h-[18rem]" />
        </div>,
        <PickList title="Months" height="max-h-[26rem]" cols="sm:grid-cols-2"
          groups={{ 'Auto (grows with the data)': (cat.liveAuto || []).map(t => t.id),
                    'Named month': (cat.asaMonths || []).map(m => m.id) }}
          labelOf={liveMonthLabel}
          value={d.asa_months || []} onChange={v => setDef('asa_months', v)} />) },
    { id: 'asg', label: 'Auto Sale Gen-Clr', icon: Palette,
      count: (d.asg_measures || []).length + (d.asg_months || []).length,
      hint: cat.asgNote || 'The approved Auto Sale Gen-Art Colour plan, store x gen article x NEW_COLOR_CODE, one column per month across.',
      body: pair(
        <PickList title="Auto Sale Gen-Clr KPIs" groups={{ '': cat.asgMeasures || [] }} labelOf={optLabel}
          value={d.asg_measures || []} onChange={v => setDef('asg_measures', v)} height="max-h-[26rem]" />,
        <PickList title="Months" height="max-h-[26rem]" cols="sm:grid-cols-2"
          groups={{ 'Auto (grows with the data)': (cat.liveAuto || []).map(t => t.id),
                    'Named month': (cat.asgMonths || []).map(m => m.id) }}
          labelOf={liveMonthLabel}
          value={d.asg_months || []} onChange={v => setDef('asg_months', v)} />) },
    /* ART TYPE. A SCOPE picker, not a column picker - the only one that narrows the rows instead
       of adding something to them. It saves as a CONDITION (see artTypeSel), so it also shows in
       the Conditions list below. */
    { id: 'scope', label: 'Scope', icon: Filter, count: artTypeSel.length,
      hint: 'Narrow the report to some article types. Adds no column; nothing picked means every type.',
      body: <PickList title="Art type" groups={{ '': artTypeOpts }} value={artTypeSel}
              onChange={setArtTypeSel} height="max-h-[30rem]" cols={WIDE}
              footer={(
                <p className={`text-[11px] ${artTypeErr ? 'text-rose-600 dark:text-rose-400' : 'text-gray-500'}`}>
                  {artTypeErr ? `could not load the list — ${artTypeErr}`
                    : !artTypeOpts.length ? 'loading article types…'
                    : artTypeSel.length ? `Narrowed to ${artTypeSel.length} of ${artTypeOpts.length} article types.`
                    : `All ${artTypeOpts.length} article types.`}
                </p>
              )} /> },
  ];
  const sec = sections.find(s => s.id === secId) || sections[0];
  const drop = (k) => (o) => setDef(k, (d[k] || []).filter(x => x !== o));
  const summary = [
    { key: 'group_by', sec: 'rows', title: 'Group by', items: d.group_by || [], labelOf: (o) => o, remove: drop('group_by') },
    { key: 'windows', sec: 'sale', title: 'Windows', items: d.windows || [], labelOf: optLabel, remove: drop('windows') },
    { key: 'measures', sec: 'sale', title: 'Sale', items: d.measures || [], labelOf: optLabel, remove: drop('measures') },
    { key: 'stock_tags', sec: 'stock', title: 'Stock tags', items: d.stock_tags || [], labelOf: (o) => o, remove: drop('stock_tags') },
    { key: 'rdc_split_tags', sec: 'stock', title: 'Per RDC', items: rdcTags, labelOf: (o) => o, remove: drop('rdc_split_tags') },
    { key: 'ref_measures', sec: 'ref', title: 'Day Ref', items: d.ref_measures || [], labelOf: optLabel, remove: drop('ref_measures') },
    { key: 'dtw_measures', sec: 'dtw', title: 'Day Trend', items: d.dtw_measures || [], labelOf: (o) => `${o.split('__')[0]} · ${dtwLabel(o)}`, remove: drop('dtw_measures') },
    { key: 'flf_measures', sec: 'flf', title: 'Store Floor Family', items: d.flf_measures || [], labelOf: (o) => (MEAS_LABEL[o] || o.endsWith('__GP_PSF_ACH_PCT') ? dtwLabel(o) : `${o.split('__')[0]} · ${dtwLabel(o)}`), remove: drop('flf_measures') },
    ...dctrSets.map(ts => ({ key: ts.key, sec: ts.sec, title: ts.label, items: ts.val,
      labelOf: (o) => `${o.split('__')[0]} · ${dctrLabel(o)}`,
      remove: (o) => setDef(ts.key, ts.val.filter(x => x !== o)) })),
    { key: 'rxl_measures', sec: 'rxl', title: 'RXL', items: d.rxl_measures || [], labelOf: optLabel, remove: drop('rxl_measures') },
    { key: 'ach_measures', sec: 'ach', title: 'Sale ACH', items: d.ach_measures || [], labelOf: optLabel, remove: drop('ach_measures') },
    { key: 'gnd_measures', sec: 'gnd', title: 'GND', items: d.gnd_measures || [], labelOf: optLabel, remove: drop('gnd_measures') },
    { key: 'ahv_measures', sec: 'ahv', title: 'Article H/V · C-ART', items: d.ahv_measures || [], labelOf: ahvLabel, remove: drop('ahv_measures') },
    { key: 'alc_measures', sec: 'alc', title: 'Allocation (ARS)', items: d.alc_measures || [], labelOf: (o) => o, remove: drop('alc_measures') },
    { key: 'adp_measures', sec: 'adp', title: 'Alloc Disp', items: d.adp_measures || [], labelOf: adpLabel, remove: drop('adp_measures') },
    { key: 'pv_measures', sec: 'pv', title: 'PO / GRC', items: d.pv_measures || [], labelOf: (o) => o, remove: drop('pv_measures') },
    { key: 'live_measures', sec: 'live', title: 'Plan Store Live', items: d.live_measures || [], labelOf: optLabel, remove: drop('live_measures') },
    { key: 'live_months', sec: 'live', title: 'Plan Store Live months', items: d.live_months || [], labelOf: liveMonthLabel, remove: drop('live_months') },
    { key: 'dvs_measures', sec: 'dvs', title: 'Disp vs Sale', items: d.dvs_measures || [], labelOf: optLabel, remove: drop('dvs_measures') },
    { key: 'dvs_months', sec: 'dvs', title: 'Disp vs Sale months', items: d.dvs_months || [], labelOf: liveMonthLabel, remove: drop('dvs_months') },
    { key: 'aus_measures', sec: 'aus', title: 'Auto Sale Live', items: d.aus_measures || [], labelOf: optLabel, remove: drop('aus_measures') },
    { key: 'aus_months', sec: 'aus', title: 'Auto Sale Live months', items: d.aus_months || [], labelOf: liveMonthLabel, remove: drop('aus_months') },
    { key: 'vnd_measures', sec: 'vnd', title: 'Auto Sale Vendor', items: d.vnd_measures || [], labelOf: optLabel, remove: drop('vnd_measures') },
    { key: 'vnd_months', sec: 'vnd', title: 'Auto Sale Vendor months', items: d.vnd_months || [], labelOf: liveMonthLabel, remove: drop('vnd_months') },
    { key: 'yrn_measures', sec: 'yrn', title: 'Auto Sale Yarn', items: d.yrn_measures || [], labelOf: optLabel, remove: drop('yrn_measures') },
    { key: 'yrn_months', sec: 'yrn', title: 'Auto Sale Yarn months', items: d.yrn_months || [], labelOf: liveMonthLabel, remove: drop('yrn_months') },
    { key: 'fit_measures', sec: 'fit', title: 'Auto Sale Fit', items: d.fit_measures || [], labelOf: optLabel, remove: drop('fit_measures') },
    { key: 'fit_months', sec: 'fit', title: 'Auto Sale Fit months', items: d.fit_months || [], labelOf: liveMonthLabel, remove: drop('fit_months') },
    { key: 'clr_measures', sec: 'clr', title: 'Auto Sale Colour', items: d.clr_measures || [], labelOf: optLabel, remove: drop('clr_measures') },
    { key: 'clr_months', sec: 'clr', title: 'Auto Sale Colour months', items: d.clr_months || [], labelOf: liveMonthLabel, remove: drop('clr_months') },
    { key: 'gsd_levels', sec: 'gsd', title: 'Budget Grid levels', items: d.gsd_levels || [], labelOf: (o) => GSD_LEVEL_LABEL[o] || o, remove: drop('gsd_levels') },
    { key: 'gsd_measures', sec: 'gsd', title: 'Budget Grid', items: d.gsd_measures || [], labelOf: optLabel, remove: drop('gsd_measures') },
    { key: 'gsd_months', sec: 'gsd', title: 'Budget Grid months', items: d.gsd_months || [], labelOf: liveMonthLabel, remove: drop('gsd_months') },
    { key: 'asa_levels', sec: 'asa', title: 'Auto Sale Ajay levels', items: d.asa_levels || [], labelOf: (o) => ASA_LEVEL_LABEL[o] || o, remove: drop('asa_levels') },
    { key: 'asa_measures', sec: 'asa', title: 'Auto Sale Ajay', items: d.asa_measures || [], labelOf: optLabel, remove: drop('asa_measures') },
    { key: 'asa_months', sec: 'asa', title: 'Auto Sale Ajay months', items: d.asa_months || [], labelOf: liveMonthLabel, remove: drop('asa_months') },
    { key: 'asg_measures', sec: 'asg', title: 'Auto Sale Gen-Clr', items: d.asg_measures || [], labelOf: optLabel, remove: drop('asg_measures') },
    { key: 'asg_months', sec: 'asg', title: 'Auto Sale Gen-Clr months', items: d.asg_months || [], labelOf: liveMonthLabel, remove: drop('asg_months') },
    { key: 'art_type', sec: 'scope', title: 'Art type', items: artTypeSel, labelOf: (o) => o, remove: (o) => setArtTypeSel(artTypeSel.filter(x => x !== o)) },
  ];

  return (
    <div className="p-4 md:p-6 space-y-4">
      {/* PAGE HEADER + IDENTITY + THE BUILDER - the shared frame (components/ReportBuilder.jsx):
          the section rail (what kind of KPI), the active section's pickers at full width, and a
          summary of everything picked so far. Same PickList, same definition keys. */}
      <BuilderHeader listLabel="MIS Reports" onBack={() => { setEditing(null); setPreview(null); }}
        crumb={editing.reportId ? 'Edit report' : 'New report'} icon={LayoutGrid}
        title={editing.name || (editing.reportId ? 'Edit report' : 'New report')}
        subtitle="Pick what each row is, then the KPIs to show. Every run re-reads the source facts." />
      <BuilderIdentity value={editing} onChange={setEditing}
        namePlaceholder="e.g. Store × Maj-Cat daily sale" slugPlaceholder="store-majcat-daily" />
      <BuilderFrame sections={sections} summary={summary} secId={sec.id} onSec={setSecId} />

      {/* ── STOCK PLANTS ───────────────────────────────────────────────────────────
          One picker per stock tag the report carries: which plants that tag's columns count.

          A COLUMN NARROWING, NOT A FILTER, and it sits here rather than in Filters above for that
          reason: every plant keeps its rows, its sale and every other column, and only the stock
          this tag names is restricted. A condition on ST_CD would have taken the plants out of the
          sale as well, which is the thing that made this a separate control in the first place.

          Nothing picked = every plant, exactly as it was before this existed. */}
      {(d.stock_tags || []).length > 0 && (
        <div className="flex flex-wrap items-center gap-2 border border-gray-200 dark:border-gray-700 rounded-xl p-3">
          <span className="text-[11px] font-semibold uppercase tracking-wide text-gray-500 inline-flex items-center gap-1">
            <Database size={12} /> Stock plants
          </span>
          {/* THE FAMILY PICKERS FIRST, because they are what most people mean. Reading five V2S
              storage types and naming the same three plants five times is the work this exists to
              remove; the per-tag pickers below are for the one tag that differs. */}
          {stockFamilies.map(f => (
            <TagPlantPicker key={`fam-${f}`} scope={{ family: f }} label={`${f}_*`}
              plants={cat.plants || []}
              value={familyPick(f)} onChange={(plants) => setFamilyPick(f, plants)} />
          ))}
          {stockFamilies.length > 0 && (d.stock_tags || []).length > 0 && (
            <span className="text-gray-300 dark:text-gray-600">|</span>
          )}
          {(d.stock_tags || []).map(t => (
            <TagPlantPicker key={t} scope={{ tag: t }} label={t} plants={cat.plants || []}
              value={(d.tag_plants || {})[t] || []}
              onChange={(plants) => {
                // An EMPTY pick is deleted rather than stored: everywhere else an empty list means
                // "no narrowing", and a definition carrying {0001: []} would read as a narrowing
                // nobody set every time somebody opened it.
                const next = { ...(d.tag_plants || {}) };
                if (plants.length) next[t] = plants; else delete next[t];
                setDef('tag_plants', next);
              }} />
          ))}
          <p className="w-full text-[10px] text-gray-400">
            Saved with the report and applied to those columns on every run, export and scheduled
            dump. A family pick covers every tag in it —{' '}
            <span className="font-mono">ET</span> the storage locations,{' '}
            <span className="font-mono">V2R</span> / <span className="font-mono">V2S</span> /{' '}
            <span className="font-mono">SDC</span> the warehouses — and a tag's own pick{' '}
            <b className="font-semibold">replaces</b> its family's for that tag rather than
            narrowing it further, so two picks can never blank a column between them.
          </p>
        </div>
      )}

      {/* ── FILTERS ────────────────────────────────────────────────────────────────
          One panel per column, and the column decides which panel it gets:

            a DIMENSION  a tick-list of its real values, ANDed across dimensions and ORed within
                         one, matched INSIDE the scan — so it prunes what is totalled and adds no
                         column. The same contract the TNA and Day Wise Trend pages carry.
            a MEASURE    an operator and a number, tested on the FINISHED total (a HAVING), because
                         a total does not exist until the grouping has happened and has no value
                         list to tick. "Stores whose MTD sale is over 10 lakh" is that, and it
                         cannot be said any other way.

          WHY THEY ARE NOT JUST CONDITION ROWS. They ARE — every panel writes into the Conditions
          list below, and condsToDef files each row under `filters` or `col_filters` by that same
          rule. What the panels add is the VOCABULARY and the SHAPE: a condition row needs you to
          know the codes before you can type them, and "which clusters are there" is the first
          question anybody scoping a report actually has.

          Set here, the filter travels with the report — every run, export, published view and
          scheduled dump — unlike the preview grid's own header filters, which last one visit. */}
      <div className="border border-gray-200 dark:border-gray-700 rounded-xl p-3 space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[11px] font-semibold uppercase tracking-wide text-gray-500 inline-flex items-center gap-1">
            <Filter size={12} /> Filters
          </span>
          <div className="relative" ref={addFilterRef}>
            <button type="button" onClick={() => setShowAddFilter(v => !v)}
              className="inline-flex items-center gap-1 text-xs px-2 py-1 rounded-lg border border-dashed border-gray-400 dark:border-gray-500 hover:bg-gray-50 dark:hover:bg-gray-700">
              <Plus size={12} /> add a filter
            </button>
            {/* PickList draws no background of its own — inline it sits on the card behind it — so
                a floating copy needs one, or the panels below show straight through the popover. */}
            {showAddFilter && (
              <div className="absolute z-50 left-0 top-full mt-1.5 w-72 bg-white dark:bg-gray-800 rounded-xl shadow-2xl">
                {/* labelOf=headLabel so a measure reads as its column heading does — "MTD · Sale V",
                    not "S_MTD__SALE_V". The search box matches both spellings. */}
                <PickList title="Filter on" groups={filterPickGroups} value={filterCols}
                  height="max-h-72" labelOf={headLabel}
                  onChange={(next) => {
                    /* A STOCK COLUMN CARRIES ITS TAG IN. Every tag is offered here whether or not
                       the report carries it, so picking one may name a column the run does not
                       produce — and _col_where drops a condition on a column that is not there,
                       which reads exactly like the filter being ignored. Ticking the tag under
                       Stock tags is what makes the column exist, so it is done here rather than
                       left as a step to discover; the panel above shows it ticked.

                       ONE setDef with the whole list, not one per tag: setDef reads the definition
                       it was rendered with, so a second call in the same tick would overwrite the
                       first. Removing the filter later does NOT untick the tag — dropping columns
                       from a report because a filter went away is not something to do silently. */
                    const tags = [...(d.stock_tags || [])];
                    for (const c of next) {
                      if (!c.startsWith('K_')) continue;
                      const tag = c.slice(2, c.indexOf('__'));
                      if (tag && !tags.includes(tag)) tags.push(tag);
                    }
                    if (tags.length !== (d.stock_tags || []).length) setDef('stock_tags', tags);
                    setFilterCols(next);
                  }}
                  note={'Pick what to filter on; each gets its own panel below. A DIMENSION gets '
                      + 'a tick-list of its values and narrows the rows before they are totalled, '
                      + 'adding no column — tick it under Group by instead if you want it printed. '
                      + 'A MEASURE gets an operator and a number, tested on the finished total. '
                      + 'Every stock tag is offered here; filtering on one ticks it under Stock '
                      + 'tags, because a total has to be a column before it can be tested.'} />
              </div>
            )}
          </div>
          {Object.entries(activeFilters).map(([k, v]) => (
            <span key={k}
              className="inline-flex items-center gap-1 rounded-full bg-sky-50 dark:bg-sky-900/30 border border-sky-200 dark:border-sky-800 pl-2 pr-1 py-0.5 text-[11px]"
              title={v.join(', ')}>
              <b className="font-semibold">{k}</b>
              <span className="text-gray-500">{v.length === 1 ? v[0] : `${v.length} values`}</span>
              <button type="button" onClick={() => setInRow(k, [])}
                className="rounded-full p-0.5 hover:bg-sky-200 dark:hover:bg-sky-800"><X size={10} /></button>
            </span>
          ))}
          {measFilters.map((c) => (
            <span key={`m-${c.col}`}
              className="inline-flex items-center gap-1 rounded-full bg-violet-50 dark:bg-violet-900/30 border border-violet-200 dark:border-violet-800 pl-2 pr-1 py-0.5 text-[11px]"
              title={`${c.col} — tested on the finished total, after the grouping`}>
              <b className="font-semibold">{headLabel(c.col)}</b>
              <span className="text-gray-500 tabular-nums">{measChip(c)}</span>
              <button type="button" onClick={() => dropMeasRow(c.col)}
                className="rounded-full p-0.5 hover:bg-violet-200 dark:hover:bg-violet-800"><X size={10} /></button>
            </span>
          ))}
          {!filterCols.length && !Object.keys(activeFilters).length && !measFilters.length && (
            <span className="text-[11px] text-gray-400">
              none — the report returns every row. A filter narrows it for everyone who opens,
              exports or schedules it.
            </span>
          )}
        </div>

        {filterCols.length > 0 && (
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {/* WHICH PANEL a column gets is decided here and nowhere else — the same isDim test
                condsToDef uses to decide which field the row lands in, so the control somebody is
                given and the clause the engine writes can never disagree. */}
            {filterCols.map(col => (condCols.isDim(col) ? (
              <DimFilterPanel key={col} dim={col} value={inRowVals(col)}
                onChange={(v) => setInRow(col, v)}
                onRemove={() => {
                  // Removing the panel removes the filter. A panel closed with picks still in it
                  // would leave the report narrowed with nothing on screen saying so.
                  setFilterCols(x => x.filter(y => y !== col));
                  setInRow(col, []);
                }}
                load={() => filterValues(col)}
                /* The OTHER panels' picks, this one's excluded: they are what narrows this list,
                   and its own would collapse it to what is already ticked. */
                cacheKey={`${col}|${filterScopeKey}|${JSON.stringify(
                  Object.fromEntries(Object.entries(activeFilters).filter(([k]) => k !== col)))}`} />
            ) : (
              <MeasFilterPanel key={col} col={col} label={headLabel(col)} row={measRow(col)}
                onChange={(patch) => setMeasRow(col, patch)}
                onRemove={() => { setFilterCols(x => x.filter(y => y !== col)); dropMeasRow(col); }}
                /* A column this report no longer produces — a window or a measure was un-ticked
                   after the filter was set. _col_where drops it at run time, so the panel says so
                   rather than leaving somebody to wonder why nothing was filtered. */
                stale={!condCols.meas.includes(col)} />
            )))}
          </div>
        )}
        {(filterCols.length > 0 || Object.keys(activeFilters).length > 0
          || measFilters.length > 0) && (
          <p className="text-[10px] text-gray-400">
            Saved with the report, and every panel also appears as a row in{' '}
            <b className="font-semibold">Conditions</b> below — one filter, two places to read it.
            A dimension is matched inside the scan, so no column is added and the totals are of the
            filtered rows; several dimensions are ANDed and the values within one are ORed, and each
            list shows what the other filters and the preview dates leave. A measure is tested after
            the grouping, on the total as the report prints it — and filtering on a stock tag ticks
            it under <b className="font-semibold">Stock tags</b>, since the column has to exist
            before there is a total to test.
          </p>
        )}
      </div>

      {(d.live_measures || []).length > 0 && (
        <p className="text-[11px] text-gray-500">
          Plan Store Live columns read the approved plans as at the last Sync
          {cat.liveState?.syncedAt ? <> (<span className="font-semibold">{cat.liveState.syncedAt}</span>)</> : ''}
          {' '}· {liveAxis(d, cat).months.length} month(s) now
          {d.live_rdc_split ? ` × ${liveAxis(d, cat).rdcs.length} RDC(s)` : ''}.
          {' '}Sync on the Plan Store Live page to pick up newly approved months.
        </p>
      )}

      <div className="flex flex-wrap items-end gap-3 border border-gray-200 dark:border-gray-700 rounded-xl p-3">
        <label className="flex flex-col gap-1">
          <span className="text-[10px] uppercase tracking-wide text-gray-500">Preview from</span>
          <input type="date" value={editing.from} onChange={e => setEditing({ ...editing, from: e.target.value })}
            className="text-xs border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 bg-white dark:bg-gray-800" />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-[10px] uppercase tracking-wide text-gray-500">to</span>
          <input type="date" value={editing.to} onChange={e => setEditing({ ...editing, to: e.target.value })}
            className="text-xs border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 bg-white dark:bg-gray-800" />
        </label>
        {/* Saved WITH the report, so it opens the way management asked for it. The report page
            can still flip it for one visit without changing what the report means. */}
        <LayoutToggle value={editing.definition.layout || 'horizontal'}
          onChange={v => setDef('layout', v)}
          title={'Horizontal — one row per group, a column per window x measure.\n'
               + 'Vertical — one row per group PER MEASURE, with the windows as the columns.\n'
               + '   Stock reads as a list - DATE, PLANT, SLOC, Stk Q, Stk V - one row per tag,\n'
               + '   empty tags left out.\n'
               + 'Period — one row per group PER PERIOD (TD, MTD, each stock tag, each plan\n'
               + '   month), with QTY / VALUE / GM as the columns. A stock tag’s quantity shares\n'
               + '   the QTY column with sale, because a tag row and a window row never meet;\n'
               + '   two measures of one kind that DO share a row get a column each.\n\n'
               + 'The same numbers whichever way: all three are built from one aggregate in\n'
               + 'Snowflake. The published SILVER view stays horizontal whatever this is set to, '
               + 'so nothing reading it by column name breaks.'} />
        <button title={!pageCan('manage') ? pageDenyTitle('manage') : undefined} onClick={() => runPreview()} disabled={previewBusy || !pageCan('manage')}
          className="inline-flex items-center gap-1.5 rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-2 text-xs font-semibold hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-50">
          {previewBusy ? <Loader2 size={13} className="animate-spin" /> : <Play size={13} />} Preview
        </button>
        {/* A REPORT PROPERTY, NOT A CONDITION, and the distinction is the whole point: a condition
            removes ROWS, so ST_TYP = STORE would take the DCs out of the sale windows and the RDC
            totals as well. This leaves every plant's rows in and restricts the ET stock COLUMNS.
            Deliberately sits next to Save rather than in the CONDITIONS block for that reason. */}
        <label className="flex items-center gap-2 text-xs cursor-pointer ml-auto"
          title={'ET stock tags (0001 ... PSA1, 48 of them) count plants whose ST_TYP is STORE '
               + 'and nothing else.\n\nRows are NOT removed - the DCs, hubs and offices keep '
               + 'their rows, their sale figures and every other column.\n\nThe LQUA (LQ_*, '
               + 'LQL_*, LQB_*), PRD, PTL and HUBPRD tags are NOT affected: that stock lives at '
               + 'DCs and hubs by nature, so restricting it to STORE would blank it rather than '
               + 'move it.\n\nA plant-type split you picked yourself (0099_DC) is left alone.'}>
          <input type="checkbox" checked={!!editing.definition.store_only_stock}
            onChange={e => setDef('store_only_stock', e.target.checked)} />
          <span>ET stock: stores only <span className="text-gray-400">(columns only — no rows are dropped)</span></span>
        </label>
        {/* V2R PER RDC. Each picked V2R_* tag also gets one column pair per active DC plant, read
            off the row's own plant - so DK04 is its own column even though the master maps it under
            RDC_CD DH24. The combined V2R columns are unchanged beside them. */}
        <label className="flex items-center gap-2 text-xs cursor-pointer"
          title={'Adds V2R_<type>_<RDC> columns for every picked V2R tag, one per active DC plant '
               + 'carrying V2R stock (today ' + (v2rSplitPlants(cat).join(', ') || 'none') + ').\n\n'
               + 'A new RDC gets its columns automatically. The report\'s own V2R plant pick '
               + 'applies to the combined column only.'}>
          <input type="checkbox" checked={!!editing.definition.v2r_rdc_split}
            onChange={e => setDef('v2r_rdc_split', e.target.checked)} />
          <span>V2R per RDC <span className="text-gray-400">(one column set per DC)</span></span>
        </label>
        {/* The V2R plant pick USED TO LIVE HERE. It is one of the plant families now — see the
            STOCK PLANTS row above, where ET, SDC, V2R, V2S and the LQUA families each get the same
            control. Nothing about what it does changed; it stopped being the only tag that could
            be asked the question. The picker itself (V2rPlantPicker) stays exported for the Day
            Wise Trend, which has no stock-tag panel to hang a family row off. */}
        <label className="flex items-center gap-2 text-xs cursor-pointer">
          <input type="checkbox" checked={editing.isShared} disabled={!pageCan((editing.reportId ? 'edit' : 'manage'))}
            onChange={e => setEditing({ ...editing, isShared: e.target.checked })} />
          <span>Share with everyone <span className="text-gray-400">(otherwise only you see it)</span></span>
        </label>
        <label className="flex items-center gap-2 text-xs cursor-pointer">
          <input type="checkbox" checked={editing.showInSidebar !== false} disabled={!pageCan((editing.reportId ? 'edit' : 'manage'))}
            onChange={e => setEditing({ ...editing, showInSidebar: e.target.checked })} />
          <span>Show in sidebar <span className="text-gray-400">(off keeps it on this page only)</span></span>
        </label>
        <button onClick={save} disabled={busy || !pageCan((editing.reportId ? 'edit' : 'manage'))}
          title={pageCan((editing.reportId ? 'edit' : 'manage')) ? undefined : pageDenyTitle((editing.reportId ? 'edit' : 'manage'))}
          className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50">
          {busy ? <Loader2 size={13} className="animate-spin" /> : <Save size={13} />} Save
        </button>
      </div>

      {/* ── SAVED CONDITIONS ──────────────────────────────────────────────────────────────
          The report's own WHERE and HAVING, in the SAME words the grid header already uses -
          "Is any of", "Greater than or equal", "Between". Nobody types SQL, and there is one
          vocabulary to learn rather than two.

          Which field a row becomes is decided by what it names and how - see condsToDef:
            a DIMENSION, "is any of"   -> filters     : matched INSIDE the scan       (WHERE)
            a DIMENSION, anything else -> dim_filters : inside the scan too           (WHERE)
            a MEASURE                  -> col_filters : on the finished columns       (HAVING)
          That split is not cosmetic - a dimension condition shrinks what is aggregated, a measure
          condition can only be applied once the aggregate exists.

          ANY COLUMN, NOT JUST THE GROUPED ONES. A dimension condition goes into the scan against
          the raw column, so it needs no column in the output: "CLUSTER equals NORTH" narrows a
          report grouped on store and category without adding a CLUSTER column that would split
          every row. Only a MEASURE has to be one the report actually produces.

          The point of SAVING them: conditions set from the grid header live for that visit only,
          so the nightly MIS-MRST dump ran with none of them. These travel with the report - every
          run, every export, the folder write and the scheduler.

          The panel itself is shared with the two trend pages - see components/MisConditions.

          `loadValues` is what puts a tick-list of the real values beside an "is any of" row,
          over the PREVIEW date range - the range the numbers on this screen come from. */}
      <MisConditions
        rows={cond2} onChange={setCond2}
        groupedDims={condCols.dims} offBy={condCols.offBy}
        loadValues={condValues} valuesKey={`${editing.from}|${editing.to}`}
        measures={condCols.meas.map(m => ({ id: m, label: headLabel(m) }))}
        note="kept with the report — applied on every run, export and scheduled dump"
        emptyText={'No conditions — the report returns every row. Add one to keep it narrowed for '
                 + 'everyone who opens or schedules it. A condition may name any column in the '
                 + 'catalogue, grouped or not.'} />

      {/* The grand-total case is legitimate but rarely intended, so it is worth saying out loud
          rather than letting someone wonder why their report has one row. */}
      {!d.group_by.length && (
        <p className="text-xs text-amber-700 dark:text-amber-400 bg-amber-50 dark:bg-amber-900/30 rounded-lg px-3 py-2">
          Nothing selected under <b>Group by</b>, so this report will be a single grand-total row.
        </p>
      )}

      <div className="border border-gray-200 dark:border-gray-700 rounded-xl overflow-hidden">
        <div className="px-3 py-2 bg-gray-50 dark:bg-gray-800 border-b border-gray-200 dark:border-gray-700 flex items-center justify-between">
          <span className="text-xs font-semibold uppercase tracking-wide text-gray-600 dark:text-gray-300">
            Preview {preview ? `· ${preview.total.toLocaleString('en-IN')} rows` : ''}
            {Object.keys(pvConds).length > 0 && (
              <span className="ml-2 font-normal normal-case text-sky-600 dark:text-sky-400">
                narrowed by the column menu — not saved with the report
              </span>
            )}
          </span>
          {preview && (
            <div className="flex items-center gap-2">
              {[['xlsx', 'Excel'], ['csv', 'CSV']].map(([fmt, label]) => (
                <button key={fmt} type="button" onClick={() => downloadPreview(fmt)}
                  disabled={!!pvDl || previewBusy || !preview.total || !pageCan('export')}
                  title={!pageCan('export') ? pageDenyTitle('export')
                    : `Download all ${preview.total.toLocaleString('en-IN')} previewed rows as ${label}, with the column menu's filters and sort`
                      + (fmt === 'csv' ? ' - for reports too big for one Excel file' : '')}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-gray-300 dark:border-gray-600 px-2.5 py-1 text-[11px] font-semibold hover:bg-white dark:hover:bg-gray-700 disabled:opacity-50">
                  {pvDl === fmt ? <Loader2 size={12} className="animate-spin" /> : <Download size={12} />} {label}
                </button>
              ))}
              <label className="flex items-center gap-1.5 text-[11px] cursor-pointer">
                <input type="checkbox" checked={scaled} onChange={e => setScaled(e.target.checked)} /> K / L
              </label>
            </div>
          )}
        </div>
        <ResultGrid res={preview} busy={previewBusy} scaled={scaled}
          onSort={pvOnSort} sortCol={pvSort.col} sortDir={pvSort.dir}
          conds={pvConds} onCond={pvSetCond} loadValues={pvLoadValues} />
      </div>
    </div>
  );
}

/* ══ THE SAVED-REPORT VIEW (what the sidebar tabs open) ═══════════════════════════════════ */
export function SfMisReportView() {
  const { slug } = useParams();
  const [from, setFrom] = useState(IST_YDAY());
  const [to, setTo] = useState(IST_YDAY());
  const [res, setRes] = useState(null);
  const [busy, setBusy] = useState(false);
  const [page, setPage] = useState(1);
  const [sortCol, setSortCol] = useState('');
  const [sortDir, setSortDir] = useState('desc');
  /* The grid header's filters, one condition per column: {COL: {op, v1, v2, vals}}.
     Held on the PAGE, not in the saved report - see the ColumnMenu comment. splitConds turns them
     into the two things the engine takes, and everything that leaves this page (the run, all three
     exports and the folder write) is fed from that same split, so a download can never hold rows
     the grid was hiding. */
  const [conds, setConds] = useState({});
  const [scaled, setScaled] = useState(false);
  /* THIS VISIT'S layout, or null for "however the report was saved". Deliberately not written
     back: somebody turning a report on its side to read it must not change what that report means
     for everyone else, or for the schedule that dumps it overnight - the same rule the header
     filters have always followed. The saved layout is what comes back on the first run, and the
     toggle shows that until it is touched. */
  const [layout, setLayout] = useState(null);
  // The template's two row numbers are PRE-FILLED from whatever is live, so nobody has to
  // re-derive them from the file. 1 / 2 is the plain-header default when none exists yet.
  const [tpl, setTpl] = useState({ exists: false, nameRow: 1, dataRow: 2, updatedAt: null,
                                   updatedBy: null, mappedColumns: null });
  const [tplBusy, setTplBusy] = useState(false);
  // Raw until a template exists; a report without one must not sit on an export it cannot run.
  const [fmt, setFmt] = useState('raw');
  // Empty = one file for the whole report, which is what most exports want.
  const [levels, setLevels] = useState([]);
  // Remembered per browser: the same person dumps to the same share every time, and retyping a UNC
  // path is the kind of friction that stops a feature being used.
  const [folder, setFolder] = useState(() => {
    try { return localStorage.getItem('misDumpFolder') || ''; } catch { return ''; }
  });
  const [dumpBusy, setDumpBusy] = useState(false);
  /* The folder write keeps its OWN level choice, separate from the download's. They are different
     jobs with different limits - a browser tops out at a couple of dozen files, a folder does not -
     so sharing one selection would make choosing for one silently change the other. */
  const [folderLevels, setFolderLevels] = useState([]);
  const fileRef = useRef(null);
  const abort = useRef(null);
  /* The shared report toolbar (components/ReportToolbar.jsx), THIS VISIT ONLY like the layout
     toggle: `groupBy` is the "Rows by" chips - the saved grouping reordered or rolled up (null =
     as saved), sent to the engine as group_by, which accepts only a subset of the saved columns.
     Hidden columns are cut out of the grid on screen; the exports keep every column. */
  const [groupBy, setGroupBy] = useState(null);
  const [hiddenCols, setHiddenCols] = useState([]);
  const [showFilters, setShowFilters] = useState(true);
  const [full, setFull] = useState(false);
  // Tree (V2Pulse's explorer Tree): one engine run per opened level, the drill path as the levels
  const [mode, setMode] = useState('detail');
  const gridRef = useRef(null);

  const { filters, colFilters } = useMemo(() => splitConds(conds), [conds]);
  const filtered = Object.keys(conds).length;
  /* One phrasing of "what the filter is", so the two export buttons and their tooltips cannot end
     up describing it differently. Names the columns while there are few enough to read and counts
     them when there are not - a tooltip listing twelve column names is one nobody finishes. */
  const filterCols = Object.keys(conds);
  const filterWhat = filterCols.length <= 3 ? filterCols.join(', ')
                                            : `${filterCols.length} columns`;
  const filterNote = filtered
    ? `Filtered on ${filterWhat} — exports the ${(res?.total || 0).toLocaleString('en-IN')} row(s) the grid is showing, `
      + 'not the whole report.'
    : '';
  /* Whether this report has plan columns, for the ART TYPE picker's tooltip. The two plan
     blocks cannot resolve a product attribute and blank themselves when one is filtered on
     (PLAN_DIMS / MPLAN_DIMS), which is honest but worth saying BEFORE the filter is applied
     rather than leaving a column of dashes to be explained afterwards. */
  const planCols = ((res?.definition?.plan_measures || []).length
                  + (res?.definition?.month_measures || []).length) > 0;

  // Undefined rather than an empty object / list when nothing is filtered: the engine treats a
  // missing field as "no filter", and sending {} on every run would only make the body noisier.
  const scope = useMemo(() => ({
    filters: Object.keys(filters).length ? filters : undefined,
    col_filters: colFilters.length ? colFilters : undefined,
    group_by: groupBy || undefined,
  }), [filters, colFilters, groupBy]);

  const setCond = (col, cond) => {
    setConds(m => {
      const next = { ...m };
      if (cond) next[col] = cond; else delete next[col];
      return next;
    });
    // A filter changes which rows exist, so page 3 of the old result is meaningless.
    setPage(1);
  };

  /* The distinct values of one column, for the menu's tick-list.
     Cached per column AND per date range, because that is exactly what the answer depends on: the
     probe is a grouped query and reopening the same menu should not pay for it twice. */
  const valCache = useRef(new Map());
  const loadValues = useCallback(async (col) => {
    const key = `${slug}|${col}|${from}|${to}`;
    if (valCache.current.has(key)) return valCache.current.get(key);
    try {
      const { data } = await misColumnValues({ slug, column: col, from_date: from, to_date: to });
      const vals = data.values || [];
      valCache.current.set(key, vals);
      return vals;
    } catch (e) {
      throw new Error(e.response?.data?.detail || e.response?.data?.error || e.message);
    }
  }, [slug, from, to]);

  const run = useCallback(async (p = page) => {
    abort.current?.abort();
    const ac = new AbortController(); abort.current = ac;
    setBusy(true);
    try {
      const { data } = await runSfMisReport({
        slug, from_date: from, to_date: to, page: p, limit: PAGE_SIZE,
        sort_col: sortCol || undefined, sort_dir: sortDir,
        layout: layout || undefined, ...scope }, ac.signal);
      if (abort.current === ac) setRes(data);
    } catch (e) {
      if (e.name !== 'CanceledError') toast.error(e.response?.data?.detail || e.message);
    } finally {
      /* ONLY THE CURRENT RUN MAY TOUCH `busy`.

         Without this guard, opening a report showed "Nothing run yet." while a query was still
         running. Two runs always start - StrictMode invokes mount effects twice - and the second
         aborts the first. The first's rejection lands a moment LATER, and its finally then set
         busy=false even though the second request was still in flight. busy=false with res=null
         is exactly the "Nothing run yet." branch, so the page announced that nothing had happened
         while a 33s query was running. Refreshing appeared to fix it only because Snowflake's
         result cache made the second attempt ~7s, short enough to wait out. */
      if (abort.current === ac) setBusy(false);
    }
  }, [slug, from, to, page, sortCol, sortDir, scope, layout]);

  const loadTpl = useCallback(() => {
    getSfMisTemplateInfo(slug)
      .then(({ data }) => setTpl(t => ({ ...t, ...data })))
      // A template that will not load is not a reason to break the report; the panel just shows
      // "none uploaded" and the CSV export still works.
      .catch(() => setTpl(t => ({ ...t, exists: false })));
  }, [slug]);
  useEffect(() => { loadTpl(); }, [loadTpl]);
  useEffect(() => { if (!tpl.exists && fmt === 'template') setFmt('raw'); }, [tpl.exists, fmt]);

  // A different report has different columns, so a filter carried over from the last one would
  // be dropped by the engine and leave the header claiming a condition that is not being applied.
  useEffect(() => {
    setPage(1);
    // setConds({}) unconditionally would hand React a NEW object every time, and `conds` is a
    // dependency of the run effect below - so opening a report fired a second full query for no
    // reason. Reset only when there is something to reset.
    setConds(c => (Object.keys(c).length ? {} : c));
    setGroupBy(null); setHiddenCols([]);
    valCache.current.clear();
  }, [slug]);
  /* Flipping the layout RENAMES every value column - S_MTD__SALE_V becomes a row plus an MTD
     column - so a header filter or a sort on one of them stops naming anything that exists. The
     engine would drop it silently and the header would go on claiming a condition nobody was
     applying, so both are cleared with the turn. The grouping columns survive either way and are
     deliberately kept. */
  useEffect(() => {
    if (layout === null) return;
    setPage(1);
    setConds(c => {
      // QUICK_DIM survives on purpose: it is not a column in the result and never was, so the
      // "is this still a column?" test would drop a filter that is still perfectly applicable.
      const keep = Object.fromEntries(Object.entries(c)
        .filter(([k]) => k === QUICK_DIM || (res?.keys || []).includes(k)));
      return Object.keys(keep).length === Object.keys(c).length ? c : keep;
    });
    setSortCol(s => ((res?.keys || []).includes(s) ? s : ''));
    // eslint-disable-next-line
  }, [layout]);
  useEffect(() => { run(page); /* eslint-disable-next-line */ },
            [slug, from, to, page, sortCol, sortDir, conds, layout, groupBy]);

  /* The layout ON SCREEN. Not the same thing as the toggle's own state: that stays null until
     somebody touches it, and until then what is on screen is whatever the report was saved with
     and came back as. Two readers - the toggle and the raw CSV's filename. */
  const lay = layout || res?.layout || 'horizontal';

  // `dir` comes from the menu's own A→Z / Z→A buttons; the header label sends none and toggles,
  // which is the behaviour the grid has always had.
  const onSort = (c, dir) => {
    if (dir) { setSortCol(c); setSortDir(dir); }
    else if (sortCol === c) setSortDir(d => (d === 'desc' ? 'asc' : 'desc'));
    else { setSortCol(c); setSortDir('desc'); }
    setPage(1);
  };

  const save = (blob, filename) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    // Revoked late: Chrome reads the blob asynchronously, and revoking straight away can leave a
    // rapid sequence of downloads with empty files.
    setTimeout(() => URL.revokeObjectURL(url), 20000);
  };

  /* One workbook per value of the chosen level(s), downloaded in sequence.
     Each is a filtered export the engine re-aggregates, so a per-store file holds exactly what the
     report shows for that store - not a slice cut out of one big pull.
     Several levels mean the COMBINATION: ST_CD plus MAJ_CAT gives one file per store-and-maj-cat
     pair, not a set of store files plus a separate set of maj-cat files. Only the pairs that occur
     in the data are asked for, so no file comes back empty. Same rule as "split by" below. */
  const MAX_DOWNLOADS = 25;
  const doExportEach = async () => {
    const t = toast.loading(`Finding ${levels.join(' + ')} values…`);
    try {
      // One probe for all the levels at once: the engine groups on them together and hands back
      // the combinations that exist, which is also the count the cap and the confirm must quote.
      const { data: v } = await misColumnValues({ slug, columns: levels,
                                                  from_date: from, to_date: to });
      /* The probe is not filtered, so drop the combinations the header's value filters exclude.
         Asking for a file the page would show as empty is not what "one file per store" means -
         and the count below is what the cap and the confirm quote, so it has to be the real one. */
      const jobs = (v.combos || []).filter(
        c => levels.every((l, j) => !filters[l] || filters[l].includes(String(c[j]))));
      if (!jobs.length) {
        toast.error(`No ${levels.join(' + ')} values in this range`
                  + (filtered ? ' once the column filters are applied' : ''), { id: t });
        return;
      }
      if (jobs.length > MAX_DOWNLOADS) {
        toast.error(`${jobs.length} files is too many for a browser to download one by one — `
                  + 'use Write to folder for a split this size.', { id: t, duration: 12000 });
        return;
      }
      if (!window.confirm(`Download ${jobs.length} separate file(s), one per `
                        + `${levels.join(' + ')}?\n\n`
                        + 'Your browser will ask once to allow multiple downloads.')) {
        toast.dismiss(t); return;
      }
      for (let i = 0; i < jobs.length; i++) {
        const combo = jobs[i];
        const label = levels.map((l, j) => `${l}=${combo[j]}`).join(', ');
        toast.loading(`${i + 1}/${jobs.length} — ${label}`, { id: t });
        // The page's own value filters first, then this combination on top - one file per
        // store still means "the store, as the grid has it filtered".
        const fl = { ...filters };
        levels.forEach((l, j) => { fl[l] = [combo[j]]; });
        const safe = (val) => String(val ?? 'BLANK').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 40);
        // Every level in the name, so a store+maj-cat file says which pair it holds.
        const stem = levels.map((l, j) => `${l}_${safe(combo[j])}`).join('__');
        if (fmt === 'template') {
          const { data } = await exportSfMisTemplateXlsx({ slug, from_date: from, to_date: to,
                                                           filters: fl,
                                                           col_filters: colFilters });
          save(data, `${slug}_${stem}.xlsx`);
        } else {
          const { data } = await exportSfMisReport({ slug, from_date: from, to_date: to,
                                                     filters: fl, col_filters: colFilters,
                                                     layout: layout || undefined });
          save(data, `${slug}_${stem}.csv`);
        }
      }
      toast.success(`${jobs.length} file(s) downloaded`, { id: t, duration: 6000 });
    } catch (e) {
      toast.error(e.response?.data?.detail || e.response?.data?.error || e.message,
                  { id: t, duration: 10000 });
    }
  };

  const doExport = async () => {
    const t = toast.loading('Building CSV…');
    try {
      // The CSV is what is on screen, layout included - an export that came back the other way
      // round from the grid it was clicked on is not an export of that grid. The FORMATTED export
      // is not given the override: its template was mapped against the saved report's columns, and
      // pouring the turned result into it would leave every mapped cell blank.
      const { data } = await exportSfMisReport({ slug, from_date: from, to_date: to,
                                                 layout: layout || undefined, ...scope });
      /* The SHAPE is in the name, because three shapes of one report in one downloads folder is
         how the wrong one gets circulated. It reads the layout that came BACK rather than the
         toggle: the toggle is null until somebody touches it, which used to leave a report saved
         vertical exporting under the plain name. */
      const shape = lay === 'horizontal' ? '' : `_${lay}`;
      save(data, `${slug}${shape}_${from}_to_${to}.csv`);
      toast.success('Downloaded', { id: t });
    } catch (e) { toast.error(e.response?.data?.detail || e.message, { id: t }); }
  };

  const downloadTpl = async () => {
    const t = toast.loading('Downloading template…');
    try {
      const { data } = await getSfMisTemplate(slug);
      save(data, `${slug}-TEMPLATE.xlsx`);
      toast.success('Template downloaded', { id: t });
    } catch (e) {
      toast.error(e.response?.data?.error || 'No template uploaded for this report yet', { id: t });
    }
  };

  const uploadTpl = async (file) => {
    if (!file) return;
    setTplBusy(true);
    const t = toast.loading('Checking and saving template…');
    try {
      const { data } = await uploadSfMisTemplate(slug, file, tpl.nameRow, tpl.dataRow);
      toast.success(data.message || 'Template saved', { id: t, duration: 8000 });
      loadTpl();
    } catch (e) {
      // The server's message names the offending columns, so show it in full rather than a
      // generic failure - it is the only thing that tells someone how to fix the sheet.
      toast.error(e.response?.data?.error || e.message, { id: t, duration: 12000 });
    } finally {
      setTplBusy(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const exportFormatted = async () => {
    const t = toast.loading('Building formatted Excel…');
    try {
      const { data } = await exportSfMisTemplateXlsx({ slug, from_date: from, to_date: to,
                                                       ...scope });
      save(data, `${slug}_${from}_to_${to}.xlsx`);
      toast.success('Downloaded', { id: t });
    } catch (e) {
      toast.error(e.response?.data?.error || e.message, { id: t, duration: 10000 });
    }
  };

  const levelOpts = (res && res.definition && res.definition.group_by) || [];
  // A level that is no longer a dimension (the report was edited) must not stay selected and
  // silently split on a column the export cannot produce.
  useEffect(() => {
    setLevels(ls => ls.filter(l => levelOpts.includes(l)));
    setFolderLevels(ls => ls.filter(l => levelOpts.includes(l)));
  }, [res && res.definition]);   // eslint-disable-line react-hooks/exhaustive-deps

  /* Write to a folder on the server, and poll until it settles.
     Polled rather than awaited: a split across 666 stores runs for minutes, and a request held
     open that long dies at the proxy before the files are finished. */
  const doDump = async () => {
    const base = folder.trim();
    if (!base) { toast.error('Type the folder to write into'); return; }
    try { localStorage.setItem('misDumpFolder', base); } catch { /* private window */ }
    setDumpBusy(true);
    const t = toast.loading(folderLevels.length
      ? `Writing one file per ${folderLevels.join(' + ')}…` : 'Writing file…');
    try {
      const { data } = await misDumpNow({ slug, from_date: from, to_date: to,
                                          format: fmt, levels: folderLevels, base, ...scope });
      const jobId = data.jobId;
      // Poll to completion. 90 x 2s is three minutes of patience before handing the run back -
      // it keeps going server-side either way, so this is only about when to stop watching.
      for (let i = 0; i < 90; i++) {
        await new Promise(r => setTimeout(r, 2000));
        let j;
        try { ({ data: j } = await misDumpStatus(jobId)); } catch { continue; }
        if (j.status === 'done') {
          toast.success(`${j.files} file(s) written to ${base}`, { id: t, duration: 8000 });
          if (j.errors?.length) {
            toast(j.errors.slice(0, 3).join('\n'), { icon: '\u26a0\ufe0f', duration: 12000 });
          }
          return;
        }
        if (j.status === 'failed') {
          toast.error(j.error || 'Dump failed', { id: t, duration: 12000 });
          return;
        }
        toast.loading(`${j.current || 'working'} — ${j.files}/${j.total || '?'}`, { id: t });
      }
      toast(`Still running — ${base}. It carries on in the background.`,
            { id: t, duration: 10000 });
    } catch (e) {
      toast.error(e.response?.data?.error || e.message, { id: t, duration: 12000 });
    } finally { setDumpBusy(false); }
  };

  const totalPages = res ? Math.max(1, Math.ceil(res.total / PAGE_SIZE)) : 1;
  /* The grid's copy of the result without the columns ticked off in Columns. Grouping and label
     columns are never offered for hiding, so the layouts' index lookups (BLOCK / MEASURE /
     PERIOD) still find their columns. */
  const keyCols = new Set([...(res?.keys || []), ...(res?.definition?.group_by || []), 'DT',
    VERT_DATE, VERT_BLOCK, VERT_MEAS, VERT_PLANT, VERT_SLOC, PERIOD_COL]);
  const hideable = (res?.columns || []).filter(c => !keyCols.has(c));
  const gridRes = (!res || !hiddenCols.length) ? res : (() => {
    const keep = res.columns.map((c, j) => (hiddenCols.includes(c) ? -1 : j)).filter(j => j >= 0);
    return { ...res, columns: keep.map(j => res.columns[j]), rows: res.rows.map(r => keep.map(j => r[j])) };
  })();
  const savedGb = res?.savedGroupBy || res?.definition?.group_by || [];
  const curGb = groupBy || savedGb;   // the chips / radio follow a click at once, not the next result
  const setRowsBy = (v) => {
    setGroupBy(v.length === savedGb.length && v.every((x, i) => x === savedGb[i]) ? null : v);
    setPage(1);
    // A sort or header filter on a level that is no longer a column would name nothing.
    setSortCol(sc => (sc && savedGb.includes(sc) && !v.includes(sc) ? '' : sc));
    setConds(c => {
      const keep = Object.fromEntries(Object.entries(c).filter(([k]) => !(savedGb.includes(k) && !v.includes(k))));
      return Object.keys(keep).length === Object.keys(c).length ? c : keep;
    });
  };

  /* Tree: the rows of one level - the report re-grouped to the path down to that level (the engine's per-run
     group_by), filtered to the opened row's ancestors, always horizontal. Largest first by the first measure. */
  const treeFetch = async (depth, anc) => {
    const gb = curGb.slice(0, depth + 1);
    const f = { ...(scope.filters || {}) };
    Object.entries(anc).forEach(([k, v]) => { f[k] = [v ?? '']; });
    const { data } = await runSfMisReport({
      slug, from_date: from, to_date: to, page: 1, limit: 2000, layout: 'horizontal',
      group_by: gb, filters: Object.keys(f).length ? f : undefined, col_filters: scope.col_filters });
    const cols = data.columns || [];
    const keys = new Set(data.keys || gb);
    const ki = cols.indexOf(gb[gb.length - 1]);
    const meas = cols.filter(c => !keys.has(c));
    return {
      measures: meas.map(c => ({ id: c, label: headLabel(c) })),
      more: (data.total || 0) > (data.rows || []).length,
      rows: (data.rows || []).map(r => ({
        value: r[ki] == null ? '' : String(r[ki]), label: r[ki] == null ? '' : String(r[ki]),
        cells: Object.fromEntries(meas.map(c => [c, r[cols.indexOf(c)]])),
      })),
    };
  };

  return (
    <div className={`p-4 md:p-6 space-y-4 ${fullCls(full)}`}>
      {/* A saved report is re-aggregated from the day-wise facts at run time (db-scripts/304), so
          its numbers are only ever as complete as the days underneath them. A definition cannot go
          stale; the DATA can, and until this strip existed nothing said so. */}
      <MisRangeHealth from={from} to={to} />
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold flex items-center gap-2">
            <BarChart3 className="text-sky-600" size={24} /> {res?.name || slug}
          </h1>
          {res && (
            <p className="text-sm text-gray-500 mt-1">
              Grouped by <b>{(res.definition.group_by || []).join(' × ') || 'nothing — one grand-total row'}</b>
              {' · '}{res.total.toLocaleString('en-IN')} rows
              {filtered > 0 && <span className="text-sky-600 dark:text-sky-400">
                {' · '}filtered on {filtered} column{filtered > 1 ? 's' : ''}</span>}
            </p>
          )}
        </div>
        <Link to="/sf-mis" className="text-xs text-gray-500 hover:text-sky-600 shrink-0">All reports →</Link>
      </div>

      <div className="border border-gray-200 dark:border-gray-700 rounded-xl p-3 space-y-2 bg-white dark:bg-gray-900">
        <ReportToolbar
          presets={{
            storageKey: `mis.presets.misReport.${slug}`,
            builtin: savedGb.length ? [{ name: 'As saved', groupBy: null, layout: null, hiddenCols: [], scaled: false }] : [],
            snapshot: () => ({ groupBy, layout, hiddenCols, scaled, conds }),
            onApply: (p) => {
              setGroupBy(p.groupBy && p.groupBy.every(c => savedGb.includes(c)) ? p.groupBy : null);
              setLayout(p.layout || null); setHiddenCols(p.hiddenCols || []); setScaled(!!p.scaled);
              if (p.conds) setConds(p.conds);
              setPage(1);
            },
          }}
          jumpRef={gridRef}
          mode={mode} onMode={setMode} treeAvailable={savedGb.length > 0}
          treeNote='Tree needs a report grouped by at least one level'
          filterCount={filtered} filtersOpen={showFilters} onFilters={() => setShowFilters(v => !v)}
          onClearFilters={() => { setConds({}); setPage(1); }}
          unit={scaled ? 'KL' : 'R'} onUnit={u => setScaled(u === 'KL')}
          unitOptions={[{ key: 'R', label: '₹', title: 'Full numbers' }, { key: 'KL', label: 'K / L', title: 'Thousands / lakhs' }]}
          columns={hideable.map(c => ({ id: c, label: headLabel(c) }))}
          hiddenCols={hiddenCols} onHiddenCols={setHiddenCols}
          onExcel={pageCan('export') ? () => (tpl.exists ? exportFormatted() : doExport()) : undefined}
          excelTitle={tpl.exists ? 'Formatted export (the uploaded template)' : 'Export the whole report (CSV - upload a template for a formatted xlsx)'}
          full={full} onFull={() => setFull(f => !f)}
        rowsBy={!savedGb.length ? undefined : { levels: savedGb.map(c => ({ key: c, label: headLabel(c) })), value: curGb, onChange: setRowsBy, label: 'Drill path', grain: savedGb,
          filters: Object.fromEntries(Object.entries(conds).filter(([k, c]) => savedGb.includes(k) && c?.op === IN_OP && c.vals?.length).map(([k, c]) => [k, c.vals])),
          onFilters: (nf) => savedGb.forEach(k => { if (nf[k]?.length) setCond(k, { op: IN_OP, vals: nf[k] }); else if (conds[k]?.op === IN_OP) setCond(k, null); }),
          // the fast store / product master first (narrowed by the levels picked above); the report's own scan
          // only for columns with no master (dates, article numbers...)
          loadValues: async (k, sc) => {
            try {
              const { data } = await misMasterValues(k, Object.keys(sc || {}).length ? sc : undefined);
              if (Array.isArray(data?.values)) return data.values;
            } catch { /* fall back */ }
            return loadValues(k);
          } }}
        />
        
      </div>

      <div className="flex flex-wrap items-end gap-3 border border-gray-200 dark:border-gray-700 rounded-xl p-3">
        <label className="flex flex-col gap-1">
          <span className="text-[10px] uppercase tracking-wide text-gray-500">From date</span>
          <input type="date" value={from} onChange={e => { setFrom(e.target.value); setPage(1); }}
            className="text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 bg-white dark:bg-gray-800" />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-[10px] uppercase tracking-wide text-gray-500">To date</span>
          <input type="date" value={to} onChange={e => { setTo(e.target.value); setPage(1); }}
            className="text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 bg-white dark:bg-gray-800" />
        </label>
        <LayoutToggle value={lay} onChange={setLayout}
          title={'Horizontal — one row per group, a column per window x measure.\n'
               + 'Vertical — one row per group PER MEASURE, with the windows as the columns.\n'
               + '   Stock reads as a list - DATE, PLANT, SLOC, Stk Q, Stk V - one row per tag,\n'
               + '   empty tags left out.\n'
               + 'Period — one row per group PER PERIOD (TD, MTD, each stock tag, each plan\n'
               + '   month), with QTY / VALUE / GM as the columns. Hover a column to see which\n'
               + '   measure it holds on which rows.\n\n'
               + 'THIS VISIT ONLY. The report keeps the layout it was saved with, and so do the\n'
               + 'formatted export, the folder write and the nightly dump. The Raw CSV follows\n'
               + 'what is on screen.'} />
        {/* ART TYPE - the one filter this page can apply to a column the report need not print.
            It goes into the page's OWN conditions under ART_TYPE, so everything downstream of
            splitConds already carries it: the run, both exports and the folder write. THIS VISIT
            ONLY, like every other filter here - the saved report, the schedules and the nightly
            dump are untouched. */}
        <div className="flex flex-col gap-1">
          <span className="text-[10px] uppercase tracking-wide text-gray-500">Art type</span>
          <ValuePicker value={conds[QUICK_DIM]?.vals || []}
            onChange={vals => setCond(QUICK_DIM, vals.length ? { op: IN_OP, vals } : null)}
            load={() => loadValues(QUICK_DIM)}
            cacheKey={`${slug}|${from}|${to}`}
            placeholder="All ART TYPE" width={150}
            title={'Narrows THIS RUN to the article types ticked. The report need not group by\n'
                 + 'ART TYPE or carry it as a column at all - the filter is applied inside the\n'
                 + 'scan. Exports and the folder write follow it; the saved report, the schedule\n'
                 + 'and the nightly dump do not.'
                 + (planCols ? '\n\nThis report has Sale Plan / Month Plan columns. Neither plan is\n'
                             + 'planned by article type, so they come back BLANK while this filter\n'
                             + 'is on, rather than showing the unfiltered plan beside filtered sale.'
                             : '')} />
        </div>
        {/* One inline row, same shape as the Purchase Plan page: format picker, export, then the
            template manager. The two row numbers sit beside the Upload button rather than behind a
            disclosure, because they are the thing people get wrong and the server can only reject
            a bad pair after the upload. */}
        <div className="ml-auto flex flex-wrap items-end gap-2">
          <select value={fmt} onChange={e => setFmt(e.target.value)}
            title={tpl.exists ? 'Raw CSV, or the uploaded template'
                              : 'Upload a template to enable the formatted export'}
            className="text-xs border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-2 bg-white dark:bg-gray-800">
            <option value="raw">Raw</option>
            <option value="template" disabled={!tpl.exists}>
              Format{tpl.exists ? '' : ' — no template'}
            </option>
          </select>
          <span className="text-[11px] text-gray-500 shrink-0">one file per</span>
          <InlinePicker options={levelOpts} value={levels} onChange={setLevels}
            placeholder="— whole report —" width={148} />
          <button onClick={() => (levels.length ? doExportEach()
                                                : fmt === 'template' ? exportFormatted() : doExport())}
            disabled={busy || !res || !pageCan('export')}
            title={(filtered ? filterNote + '\n\n' : '')
              + (levels.length
                ? `One file per ${levels.join(' + ')} — the combination, so two levels give one `
                  + 'file per pair that exists, not two sets of files. Downloaded in sequence; your '
                  + 'browser asks once to allow several. For a large split use Write to folder.'
                : 'Downloads the whole report as one file. Set "one file per" to split it.')}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-semibold disabled:opacity-50 ${
              filtered
                ? 'border-violet-400 dark:border-violet-500 text-violet-700 dark:text-violet-300 bg-violet-50 dark:bg-violet-900/25 hover:bg-violet-100 dark:hover:bg-violet-900/40'
                : 'border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-800'}`}>
            {/* The Filter glyph, not just a word: the button sits in a busy toolbar and the shape
                reads before the label does. */}
            {filtered ? <Filter size={13} /> : <Download size={13} />}
            {levels.length ? `Export per ${levels.join(' + ')}`
                           : fmt === 'template' ? 'Export Format' : 'Export CSV'}
            {filtered > 0 && <span className="font-normal opacity-80">· filtered</span>}
          </button>
          <button onClick={downloadTpl} disabled={!tpl.exists || !pageCan('export')}
            title={!pageCan('export') ? pageDenyTitle('export') : (tpl.exists ? 'Download the template that is live for this report'
                              : 'No template uploaded for this report yet')}
            className="inline-flex items-center gap-1.5 rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-2 text-xs font-semibold hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-40">
            <Download size={13} /> Template
          </button>
          <label className="flex items-center gap-1.5">
            <span className="text-[11px] text-gray-500">Raw row</span>
            <input type="number" min="1" value={tpl.nameRow}
              title="The row carrying this report's raw column names"
              onChange={e => setTpl(t => ({ ...t, nameRow: Number(e.target.value) }))}
              className="w-16 text-xs border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-2 bg-white dark:bg-gray-800" />
          </label>
          <label className="flex items-center gap-1.5">
            <span className="text-[11px] text-gray-500">Data row</span>
            <input type="number" min="2" value={tpl.dataRow}
              title="The first row data is written to; its formatting is copied down"
              onChange={e => setTpl(t => ({ ...t, dataRow: Number(e.target.value) }))}
              className="w-16 text-xs border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-2 bg-white dark:bg-gray-800" />
          </label>
          <button onClick={() => fileRef.current?.click()} disabled={tplBusy || !pageCan('upload')}
            title={pageCan('upload') ? undefined : pageDenyTitle('upload')}
            className="inline-flex items-center gap-1.5 rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-2 text-xs font-semibold hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-50">
            {tplBusy ? <Loader2 size={13} className="animate-spin" /> : <Upload size={13} />}
            {tplBusy ? 'Checking…' : 'Upload Template'}
          </button>
          <input ref={fileRef} type="file" accept=".xlsx" className="hidden"
            onChange={e => uploadTpl(e.target.files?.[0])} />
        </div>
      </div>

      {/* Write to a folder. Separate from the download because the files never pass through the
          browser — a split of 600 stores would otherwise have to be zipped, which is exactly the
          bundling this avoids. */}
      <div className="flex flex-wrap items-center gap-2 border border-gray-200 dark:border-gray-700 rounded-xl p-2.5">
        <span className="text-[11px] font-semibold uppercase tracking-wide text-gray-500 shrink-0">
          Write to folder
        </span>
        <div className="relative flex-1 min-w-[240px]">
          <FolderOpen size={13} className="absolute left-2.5 top-2.5 text-gray-400" />
          <input value={folder} onChange={e => setFolder(e.target.value)}
            placeholder="\\\\server\\share\\dumps  or  D:\\dumps"
            className="w-full text-xs font-mono border border-gray-300 dark:border-gray-600 rounded-lg pl-7 pr-2 py-2 bg-white dark:bg-gray-800" />
        </div>
        <span className="text-[11px] text-gray-500 shrink-0">split by</span>
        <InlinePicker options={levelOpts} value={folderLevels} onChange={setFolderLevels}
          placeholder="Nothing — one file" width={168} />
        <button onClick={doDump} disabled={dumpBusy || !res || !pageCan('run')}
          title={!pageCan('run') ? pageDenyTitle('run') : filtered ? filterNote : 'Writes the whole report to the folder above.'}
          className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3 py-2 text-xs font-semibold text-white hover:bg-sky-700 disabled:opacity-50">
          {dumpBusy ? <Loader2 size={13} className="animate-spin" />
                    : filtered ? <Filter size={13} /> : <FolderOpen size={13} />}
          {dumpBusy ? 'Writing…' : 'Write to folder'}
          {!dumpBusy && filtered > 0 && <span className="font-normal opacity-85">· filtered</span>}
        </button>
        <p className="text-[11px] text-gray-500 basis-full">
          {folderLevels.length
            ? `One ${fmt === 'template' ? 'xlsx' : 'csv'} per ${folderLevels.join(' + ')}, `
              + 'as loose files — no zip. Several levels mean the combination: one file per '
              + 'pair that exists in the data, not one set of files per level.'
            : `One ${fmt === 'template' ? 'xlsx' : 'csv'} holding the whole report. `
              + 'Set "split by" to get one file per store, maj-cat and so on.'}
          {' '}Same job the Dump Scheduler runs, just triggered now and for the dates above.
          {' '}Files land in a dated subfolder — <b>{dateStamp()}\</b> inside the folder above,
          not the folder itself — so a re-run never writes over what an earlier one produced.
        </p>
      </div>

      {tpl.exists && (
        <p className="text-[11px] text-gray-400">
          Template: names on row {tpl.nameRow}, data from row {tpl.dataRow}
          {tpl.mappedColumns ? ` · ${tpl.mappedColumns} columns mapped` : ''}
          {tpl.updatedBy ? ` · last replaced by ${tpl.updatedBy}` : ''}
        </p>
      )}

      <div className="border border-gray-200 dark:border-gray-700 rounded-xl overflow-hidden">
        <div className="px-3 py-2 bg-gray-50 dark:bg-gray-800 border-b border-gray-200 dark:border-gray-700 flex items-center justify-between">
          <span className="text-xs text-gray-500">
            {res ? `${res.total.toLocaleString('en-IN')} rows · showing ${res.rows.length}` : ''}
          </span>
          <div className="flex items-center gap-1">
            <button onClick={() => setPage(p => Math.max(1, p - 1))} disabled={page <= 1 || busy}
              className="text-[11px] px-2 py-1 rounded border border-gray-300 dark:border-gray-600 disabled:opacity-40">Prev</button>
            <span className="text-[11px] text-gray-500 px-1">page {page} / {totalPages}</span>
            <button onClick={() => setPage(p => Math.min(totalPages, p + 1))} disabled={page >= totalPages || busy}
              className="text-[11px] px-2 py-1 rounded border border-gray-300 dark:border-gray-600 disabled:opacity-40">Next</button>
          </div>
        </div>
        {/* Every active condition, in one line, with the column it sits on. A filter set eight
            columns to the right is otherwise invisible until you scroll to it — which is how
            someone ends up reading a filtered grid as the whole report. */}
        {filtered > 0 && showFilters && (
          <div className="flex flex-wrap items-center gap-1.5 px-3 py-2 bg-sky-50/70 dark:bg-sky-900/20 border-b border-gray-200 dark:border-gray-700">
            <Filter size={12} className="text-sky-600 dark:text-sky-400 shrink-0" />
            {Object.entries(conds).map(([col, c]) => (
              <span key={col}
                className="inline-flex items-center gap-1 rounded-full bg-white dark:bg-gray-800 border border-sky-200 dark:border-sky-800 pl-2 pr-1 py-0.5 text-[11px]">
                <b className="font-semibold">{headLabel(col)}</b>
                <span className="text-gray-500 dark:text-gray-400">{condLabel(c)}</span>
                <button onClick={() => setCond(col, null)} title={`Clear the filter on ${col}`}
                  className="rounded-full p-0.5 hover:bg-gray-200 dark:hover:bg-gray-600">
                  <X size={10} />
                </button>
              </span>
            ))}
            <button onClick={() => { setConds({}); setPage(1); }}
              className="text-[11px] text-rose-600 dark:text-rose-400 hover:underline ml-1">
              clear all
            </button>
            <span className="text-[11px] text-violet-700 dark:text-violet-300 ml-auto inline-flex items-center gap-1">
              <Filter size={10} />
              Export and Write to folder carry these filters
              {res ? <> — <span className="font-semibold">{res.total.toLocaleString('en-IN')}</span> row(s)</> : null}
            </span>
          </div>
        )}
        <div ref={gridRef} className={mode === 'tree' ? 'overflow-auto max-h-[75vh]' : ''}>
          {mode === 'tree' ? (
            <TreeGrid
              levels={curGb.map(c => ({ key: c, label: headLabel(c) }))}
              resetKey={JSON.stringify([slug, from, to, curGb, scope.filters, scope.col_filters, scaled])}
              fmt={(c, v) => (v === null || v === undefined || v === '' ? '' : fmtCell(c, v, scaled))}
              fetchLevel={treeFetch} />
          ) : (
            <ResultGrid res={gridRes} busy={busy} scaled={scaled} onSort={onSort}
              sortCol={sortCol} sortDir={sortDir}
              conds={conds} onCond={setCond} loadValues={loadValues} />
          )}
        </div>
      </div>
    </div>
  );
}
