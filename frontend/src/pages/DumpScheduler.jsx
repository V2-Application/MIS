import React, { useEffect, useState, useCallback, useRef, useMemo } from 'react';
import {
  CalendarClock, Plus, Play, Pencil, Copy, Trash2, Power, X, Square,
  CheckCircle, XCircle, Loader2, SkipForward, Clock, History, Activity, RefreshCw,
  ChevronDown, Search, FolderOpen, Filter, AlertTriangle,
} from 'lucide-react';
import toast from 'react-hot-toast';
// A failure that never reached the server has no response body to read; apiError names the
// transport cause (offline / dropped link / restart) instead of falling back to "Run failed".
import { apiError } from '../lib/apiError';
import MisBookSheets from '../components/MisBookSheets';
import { sheetsOf, syncSheets, sheetsProblem } from '../lib/misBook';
import {
  getDumpSchedules, createDumpSchedule, updateDumpSchedule, deleteDumpSchedule, moveDumpSchedulesToFolder,
  toggleDumpSchedule, runDumpScheduleNow, stopDumpSchedule, getDumpScheduleRuns,
  getDumpRecentRuns, getDumpDayStatus, previewDumpSchedule, getDumpFys, getSfReportSplitLevels, getSfGandolaParams,
  getDumpInstance, getAdminRoleNames, getDumpUsers, getDumpMailUsers,
  listSfMisReports, listSfInvReports, getSfVarKpiParams, getSfBinParams, getAksPpParams,
  misColumnValues, misMasterValues, sfInvReportColValues, sfInvReportValues, getSfBinValues,
  getScmValues, getSfVarPoValues, getSfVarPoPendValues,
  getSfDayTrendParams, getSfDayTrendValues, listSfDayTrendReports, listSfTnaReports,
  getSfTnaParams, getSfTnaValues, getSpLiveReportParams, getSfAllocParams, getSfAllocFilterValues,
  listSfVarPoPendReports, getSfVarPoPendParams, listSfVarPoReports, getSfVarPoParams,
  getScmReports, getScmParams,
  getAllocGapParams,
} from '../services/api';
/**
 * Why this page does not use services/permGate like the other 88:
 * its actions do not line up one-to-one with the generic view/export/manage/
 * delete set. "Run now" is dump_sched:sync, Enable/Disable and Duplicate are
 * :manage, and Edit is deliberately available without either so a schedule's
 * configuration can be read. GET /instance returns the four answers directly,
 * so the buttons and the endpoints cannot drift apart.
 */
const DENY = {
  run:    'Running a dump needs dump_sched:sync, which this account does not hold.',
  manage: 'Creating and editing schedules needs dump_sched:manage.',
  delete: 'Deleting a schedule needs dump_sched:delete.',
};

/* "Who can see this" on the schedule form (db-scripts/584). The owner picks one. */
const SHARE_MODES = [
  { key: 'private',  label: 'Private',  tip: 'Only you (the owner) and administrators can see this schedule.' },
  { key: 'users',    label: 'Users',    tip: 'Pick people by name, and whether each one can only view it or also run and edit it.' },
  { key: 'roles',    label: 'Roles',    tip: 'Everyone holding one of the picked roles can see, run and edit it.' },
  { key: 'everyone', label: 'Everyone', tip: 'Everybody who can open the Dump Scheduler sees it — view only, or run and edit too.' },
];

const DEFAULT_TZ = 'Asia/Kolkata';
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const WEEK_OPTS = Array.from({ length: 53 }, (_, i) => ({ value: String(i + 1), label: String(i + 1) }));
// Fiscal months in FISCAL order (APR = fiscal month 1) — same list/order as DReport.jsx's MONTH_ORDER,
// ml-engine's sf_monthly.FY_MONTHS and FY_MONTHS in routes/dumpScheduler.js. The D-Monthly views'
// period picker offers these instead of week numbers.
import { ownsViewKind, DEFAULT_VIEW_KIND } from '../config/appModule';
import { currentUsername } from '../services/api';
import RecipientPicker from '../components/RecipientPicker';
const FY_MONTHS = ['APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC', 'JAN', 'FEB', 'MAR'];
const MONTH_OPTS = FY_MONTHS.map(m => ({ value: m, label: m }));
// The report kinds a schedule can dump. 'plan'/'gap' are the D-Report / D-Gap dump and
// 'monthly_plan'/'monthly_gap' its month-grain sibling — all four are report-style dumps and keep
// Level / Parallel / period-split. The rest are the read-only Store Floor roll-ups, which take none
// of those (they emit ONE file per format for the whole period range — weeks, or months for the three
// month-grain roll-ups).
// Mirrors VIEW_KINDS in routes/dumpScheduler.js.
const VIEW_LABELS = {
  plan: 'D-Report',
  gap: 'D-Gap',
  monthly_plan: 'D-Monthly Report',
  monthly_gap: 'D-Monthly Gap',
  flr_segment: 'Store Floor Segment',
  month_plan: 'Month Wise Plan',
  flr_rev_division: 'Store Floor REV-Div',
  flr_rev_subdivision: 'Store Floor REV-Subdiv',
  // MONTH-grain twins of the three Store Floor roll-ups: store-plan shaped (no Level / Parallel /
  // split) but their period axis is MONTHS, so they are in BOTH sets below.
  month_flr_segment: 'Month Store Floor Segment',
  month_flr_rev_division: 'Month Store Floor REV-Div',
  month_flr_rev_subdivision: 'Month Store Floor REV-Subdiv',
  // D-Monthly Sub-Level Plan. Store-plan shaped and month-period, but with ONE extra field no other
  // view has: which of the eight sub-levels to dump (config.sublevel) — it stands in for Level.
  month_sublevel: 'Month Sub-Level Plan',
  // NOT a dump: runs the month-wise KPI loader procedures instead of writing files, so it carries
  // no Level / Format / Parallel / split / Dump folder at all — only FY and which CALENDAR month.
  month_kpi_load: 'Month KPI Load (no files)',
  // Same job at ARTICLE grain (db-scripts/269). A SEPARATE kind, not a flag: the maj-cat load is
  // minutes and feeds the plan, this one is ~20M rows a month and feeds a report only, so they want
  // different crons and one failing must not mark the other's schedule failed.
  month_art_kpi_load: 'Month ARTICLE KPI Load (no files)',
  // A saved MIS report. Neither week- nor month-period: it carries a DATE RULE resolved when the
  // schedule fires, so one schedule keeps producing current data instead of re-dumping frozen
  // dates. One report, one file - no Level, Parallel or period split.
  mis_report: 'MIS Report',
  // A saved Inventory Report (MIS -> Inventory Reports): a stock SNAPSHOT, so its rule picks one
  // as-of day (the latest ET reading, or yesterday) rather than a range.
  inv_report: 'Inventory Report',
  // The Vertical Inventory (Article) page's Rebuild, on a cron. Writes no files.
  vert_inv_build: 'Vertical Inventory + Dashboard Rebuild (no files)',
  // The day-wise LOADER on a cron - what "Load from proc" does by hand. Writes no files; it
  // refreshes the facts every MIS report is built from.
  mis_day_load: 'MIS Day-wise Load (no files)',
  // The MIS module HEALTH CHECK. Loads nothing and writes nothing: it scores the last N days of
  // both day-wise facts against their sources and FAILS this run when they are short, so the
  // alert is the red row in the history below rather than a notification system of its own.
  mis_health_check: 'MIS Health Check (no files)',
  // MIS Monitor > Data Freshness on a cron (14-Dec-2026): every source the reports read, a red run
  // when one is late / stale, and an optional summary email to the recipients kept in the schedule.
  mis_freshness_check: 'MIS Data Freshness Check (no files)',
  // The PO Variant Article "Load from proc" on a cron: PO + GRC procs over a rolling N-month
  // window (default 12), which is also what refreshes PENDING. Writes no files.
  mis_var_po_load: 'MIS PO Variant Load (no files)',
  mis_month_stock_load: 'MIS Month Stock Load (no files)',
  // Day Variant Art Ref Data (SP_AKS_DAY_VAR_REF_LOAD): the Auto Sale Sub-Grid's reference, D-1 daily.
  aks_day_var_ref_load: 'Day Variant Art Ref Load (no files)',
  // The 03:10-04:00 morning chain (user, 20-Nov-2026), formerly Snowflake tasks + an in-process cron.
  aks_open_stock_load: 'Open Stock Load - Store + DC (no files)',
  aks_day_ref_load: 'Day Ref Sale Load (no files)',
  aks_auto_sale_daily: 'Auto Sale -> Auto PR Daily (no files)',
  aks_ajay_pipeline: 'Auto Sale Plan (Ajay) Pipeline (no files)',
  mis_cc_rebuild: 'MIS Command Center Rebuild (no files)',
  // Report Snapshots: every active report of a group (default DAILY) - view -> static table (/report-snapshots).
  report_snapshot: 'Report Snapshots - daily batch (no files)',
  // The Bin Wise snapshot. NO period axis at all - not weeks, not months, not even a date rule:
  // it always writes the LATEST snapshot, resolved when the schedule fires.
  bin_wise: 'MIS Bin Wise',
  // The weekly Purchase Plan (AKS_GOLD.PURCHASE_PLAN) written to a folder - the cron'd twin of the
  // Purchase Plan page's Export CSV / Template buttons. It DUMPS; it does not run "Execute Purchase
  // Plan Generation". The one kind whose period axis is a CHOICE: rolling (the current fiscal week
  // + N ahead, resolved on every firing) or a fixed FY + week list.
  wk_purchase_plan: 'Weekly Purchase Plan',
  // Space Plan > Gandola Report: the SP Live plan (AKS_GOLD.GLD_SP_LIVE) - the cron'd twin of that
  // page's exports. FY + months like D-Monthly; Raw / STOCK / SALE / FORMAT / SP LAYOUT.
  gandola_report: 'Gandola Report (SP Live)',
  // The Day Wise Sale & Stock Trend workbook written to a folder. NO stored dates: it carries the
  // WIDTH of the window (days) and resolves the end of it from the latest loaded stock day on every
  // firing, so a nightly schedule follows the loads instead of re-writing the same columns.
  day_trend: 'MIS Day Wise Trend',
  // The SRM Time-and-Action extract written to a folder. The ONLY kind here with no period axis of
  // any sort - not weeks, not months, not a date rule, not even a window width: the table is a
  // snapshot of what is PENDING, replaced wholesale each load, so the whole of it is "now".
  tna: 'MIS TNA Report',
  // A saved Variant Article PO Pending report written to a folder. The report carries its grain,
  // filters, conditions, delivery-month blocks and To rule; blank To = the day it fires.
  var_po_pend: 'MIS PO Pending Report',
  // The same over a saved PO Variant report (delivery-month sheet or windows grid).
  var_po_report: 'MIS PO Variant Report',
  // Any one of the seven SCM views (db-scripts/387) written to a folder - the cron'd twin of the
  // SCM Report page's Export buttons. ONE kind with the report as a field, not seven: they are the
  // same shape and differ only in a column catalogue. NO stored dates either, and which anchor a
  // report has belongs to the VIEW: the latest run, a trailing window ending at the view's own
  // latest date, or no anchor at all. All three are resolved when the schedule fires.
  scm_report: 'MIS SCM Report',
  // The 27 allocation GAP workbooks, filled from one ARS run and written to a folder. Unlike every
  // other kind here, a schedule does not pick a slice of one report - it picks which QUESTIONS to
  // ask, and each answer is its own sheet in its own template with its own GAP formula. No period
  // axis at all (an allocation run is one instant, not a range) and no stored session unless
  // someone is deliberately re-cutting an old run.
  alloc_gap: 'Allocation Gap Reports',
  // The ST-MJ line-item GAP dashboard workbook (store / category / region sheets + the counted
  // rows), always for the latest stock day at the moment it fires.
  stmj_gap: 'ST-MJ Gap Dashboard',
  // BRONZE.ARS_ST_GEN_CLR - the Allocation > ARS Gen × Colour page's CSV, always the latest ARS
  // session when it fires, optionally one file per RDC / store / category.
  alloc_gen_clr: 'ARS Store × Gen × Colour',
};
// The one kind that produces no output files. Everything about the form and the run row that talks
// about files/levels/formats is hidden for it, rather than shown with values that do nothing.
const KPI_LOAD_VIEW = 'month_kpi_load';
const ART_KPI_LOAD_VIEW = 'month_art_kpi_load';
// Both proc-load kinds behave identically in this form — FY + one calendar month, nothing else —
// so every `isKpi` test below is membership of this set rather than equality with one kind.
const KPI_LOAD_VIEWS = new Set([KPI_LOAD_VIEW, ART_KPI_LOAD_VIEW]);
const MIS_VIEW = 'mis_report';
// The reports an MIS schedule dumps, in tab order: its sheet plan, else `slugs`, else the single
// `slug` of a schedule saved before multi-select.
const misSlugsOf = (c) => ((c && Array.isArray(c.sheets) && c.sheets.length) ? c.sheets.map(s => s.slug)
  : (c && Array.isArray(c.slugs) && c.slugs.length) ? c.slugs
  : (c && c.slug ? [c.slug] : []));
// Mirrors INV_VIEW / INV_DATE_RULES in routes/dumpScheduler.js.
const INV_VIEW = 'inv_report';
const INV_DATE_RULES = [
  { value: 'latest',    label: 'Latest stock reading' },
  { value: 'yesterday', label: 'Yesterday' },
];
const VIB_VIEW = 'vert_inv_build';
const MIS_LOAD_VIEW = 'mis_day_load';
const MIS_HEALTH_VIEW = 'mis_health_check';
const FRESH_VIEW = 'mis_freshness_check';
const VAR_PO_LOAD_VIEW = 'mis_var_po_load';
/* Day Wise Trend's Month mode stock: rebuilds BRONZE.MONTH_WISE_ST_VAR_STOCK for the running month
   and `monthsBack` months before it (db-scripts/525). Writes no files. */
const MONTH_STK_LOAD_VIEW = 'mis_month_stock_load';
/* Day Variant Art Ref Data (AKS_SILVER.SLV_FCT_DAY_VAR_REF): SP_AKS_DAY_VAR_REF_LOAD for the `daysBack`
   IST days ending yesterday — the page's Load from proc on a cron. Writes no files. */
const DAY_VAR_REF_LOAD_VIEW = 'aks_day_var_ref_load';
/* Auto Sale Plan (Ajay) pipeline: every Ajay level, generate only (routes/akash/autoSaleAjayPipeline.js) */
const AJAY_PIPE_VIEW = 'aks_ajay_pipeline';
const AJAY_PIPE_LANES = [['MAJ', 'MAJ CAT'], ['SZ', 'Size'], ['SEG', 'Segment'], ['VND', 'Vendor'], ['YRN', 'Fabric MVGR (Yarn)'],
  ['WVE', 'Fabric MVGR (Weave)'], ['FIT', 'Fit'], ['CLR', 'Colour'], ['GAC', 'Gen-Art × Colour']];
// The MIS Command Center daily build (snapshot + store x variant). No files.
const CC_REBUILD_VIEW = 'mis_cc_rebuild';
/* The morning chain (planning-service dumpScheduler/morningChain.js): Open Stock 03:10 -> Day Ref 03:15
   -> Auto Sale + Auto PR 03:20. Open Stock / Auto Sale take waitMinutes; Day Ref takes daysBack. */
const OPEN_STOCK_LOAD_VIEW = 'aks_open_stock_load';
const DAY_REF_LOAD_VIEW = 'aks_day_ref_load';
const AUTO_SALE_DAILY_VIEW = 'aks_auto_sale_daily';
// The kinds that WRITE NOTHING: two KPI loader procs, the day-wise loader and the health check.
// They have no format list and no period axis, so the Dumps column gives them their own summary
// rather than the general one's "— · WK —" (two em-dashes that read as unset settings instead of
// settings this kind does not have).
const NO_FILE_VIEWS = new Set(['report_snapshot', KPI_LOAD_VIEW, ART_KPI_LOAD_VIEW, MIS_LOAD_VIEW, MIS_HEALTH_VIEW, FRESH_VIEW, VAR_PO_LOAD_VIEW, MONTH_STK_LOAD_VIEW, DAY_VAR_REF_LOAD_VIEW, CC_REBUILD_VIEW, OPEN_STOCK_LOAD_VIEW, DAY_REF_LOAD_VIEW, AUTO_SALE_DAILY_VIEW, AJAY_PIPE_VIEW, 'vert_inv_build']);
// The View cell in a narrow column: the "(no files)" half of four of these labels is a whole extra
// line of wrapping in a table that already says NO FILES in the Dumps column next to it. The full
// label stays in the modal's kind picker, where it is the only place that fact is stated.
const shortView = (vk) =>
  (VIEW_LABELS[vk] || (vk ? String(vk).toUpperCase() : '—')).replace(/\s*\(no files\)$/, '');

// The modal's Report picker: thirty kinds as one wrapped cloud of pills was unreadable, so they are
// shown in four cards by what they ARE (weekly plan, monthly plan, MIS extract, file-less job). A
// kind missing here (a new one) still shows, in an "Other" card, rather than silently vanishing.
const PICKER_GROUPS = [
  { title: 'Weekly plans', views: ['plan', 'gap', 'flr_segment', 'flr_rev_division', 'flr_rev_subdivision', 'wk_purchase_plan'] },
  { title: 'Monthly plans', views: ['monthly_plan', 'monthly_gap', 'month_plan', 'month_sublevel',
    'month_flr_segment', 'month_flr_rev_division', 'month_flr_rev_subdivision', 'gandola_report'] },
  { title: 'MIS reports', views: ['mis_report', 'inv_report', 'bin_wise', 'day_trend', 'tna', 'var_po_pend', 'var_po_report', 'scm_report', 'alloc_gap', 'stmj_gap', 'alloc_gen_clr'] },
  { title: 'Morning chain · no files', views: ['aks_open_stock_load', 'aks_day_ref_load', 'aks_auto_sale_daily'] },
  { title: 'Loaders & checks · no files', views: ['month_kpi_load', 'month_art_kpi_load', 'mis_day_load',
    'mis_month_stock_load', 'aks_day_var_ref_load', 'aks_ajay_pipeline', 'mis_cc_rebuild', 'mis_health_check', 'mis_freshness_check', 'vert_inv_build', 'report_snapshot'] },
];
// Numbered section header for the schedule modal: the form is long, and without these the eye has
// nothing to tell "what it is" from "what it dumps" from "where and when".
function FormSection({ n, title, hint, right }) {
  return (
    <div className="flex items-center gap-2 border-b border-gray-200 pb-1.5 pt-2 first:pt-0">
      <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-blue-600 text-[10px] font-bold text-white">{n}</span>
      <span className="text-[13px] font-semibold text-gray-800">{title}</span>
      {hint && <span className="text-[11px] text-gray-400 truncate">{hint}</span>}
      {right && <span className="ml-auto text-[11px] text-gray-500 shrink-0">{right}</span>}
    </div>
  );
}
// Only the kinds this app owns (config/appModule.js); a group left empty is dropped.
const pickerGroups = () => {
  const seen = new Set(PICKER_GROUPS.flatMap(g => g.views));
  const rest = Object.keys(VIEW_LABELS).filter(v => !seen.has(v) && ownsViewKind(v));
  return [
    ...PICKER_GROUPS.map(g => ({ ...g, views: g.views.filter(v => VIEW_LABELS[v] && ownsViewKind(v)) })),
    ...(rest.length ? [{ title: 'Other', views: rest }] : []),
  ].filter(g => g.views.length);
};

/* ── Grouping the list ──────────────────────────────────────────────────────────
   Fifty-odd jobs in one flat list is a list nobody can find anything in. The page groups it by
   one of the GROUP_MODES below; 'type' is the default because "which report does it dump" is the
   question people arrive with. Several VIEW_KINDs are folded into one family there - the eight
   Store Floor roll-ups or the five file-less loaders each read as one thing to the person looking,
   and a group per kind would put most of them in a group of one. A kind missing from TYPE_FAMILY
   (a new one) still gets a group, under its own label. */
const TYPE_FAMILY = {
  plan: 'D-Report / D-Gap', gap: 'D-Report / D-Gap',
  monthly_plan: 'D-Monthly', monthly_gap: 'D-Monthly', month_sublevel: 'D-Monthly',
  flr_segment: 'Store Floor roll-ups', flr_rev_division: 'Store Floor roll-ups',
  flr_rev_subdivision: 'Store Floor roll-ups', month_flr_segment: 'Store Floor roll-ups',
  month_flr_rev_division: 'Store Floor roll-ups', month_flr_rev_subdivision: 'Store Floor roll-ups',
  month_plan: 'Store Floor roll-ups',
  mis_report: 'MIS Report', day_trend: 'MIS Day Wise Trend', inv_report: 'Inventory Report',
  tna: 'MIS TNA Report', scm_report: 'MIS SCM Report', bin_wise: 'MIS Bin Wise',
  var_po_pend: 'MIS PO Pending Report', var_po_report: 'MIS PO Variant Report',
  alloc_gap: 'Allocation Gap Reports', stmj_gap: 'ST-MJ Gap Dashboard', alloc_gen_clr: 'ARS Store × Gen × Colour', wk_purchase_plan: 'Weekly Purchase Plan',
  gandola_report: 'Gandola Report (SP Live)',
  month_kpi_load: 'Loaders & checks (no files)', month_art_kpi_load: 'Loaders & checks (no files)',
  vert_inv_build: 'Loaders & checks (no files)', mis_day_load: 'Loaders & checks (no files)',
  mis_health_check: 'Loaders & checks (no files)', mis_freshness_check: 'Loaders & checks (no files)', mis_var_po_load: 'Loaders & checks (no files)', mis_month_stock_load: 'Loaders & checks (no files)',
  aks_day_var_ref_load: 'Loaders & checks (no files)',
  aks_open_stock_load: 'Morning chain (no files)', aks_day_ref_load: 'Morning chain (no files)',
  aks_auto_sale_daily: 'Morning chain (no files)',
  aks_ajay_pipeline: 'Loaders & checks (no files)',
  mis_cc_rebuild: 'Loaders & checks (no files)',
  report_snapshot: 'Loaders & checks (no files)',
};
const GROUP_MODES = [
  { value: 'type',   label: 'Report type' },
  { value: 'grain',  label: 'Level (Store / DC / RDC)' },
  { value: 'folder', label: 'Folder' },
  { value: 'prefix', label: 'Name prefix' },
  { value: 'owner',  label: 'Owner' },
  { value: 'status', label: 'Status' },
  { value: 'time',   label: 'Run time' },
  { value: 'none',   label: 'No grouping' },
];
const SORT_MODES = [
  { value: 'name',    label: 'Name' },
  { value: 'next',    label: 'Next run' },
  { value: 'last',    label: 'Last run' },
  { value: 'failing', label: 'Failing first' },
];
const UNFILED = 'Unfiled';
// Status groups in the order they want attention.
const STATUS_GROUPS = ['Failing', 'Not run', 'Running', 'Paused', 'OK', 'Not run yet'];
const TIME_GROUPS = ['Night (00-06)', 'Morning (06-12)', 'Afternoon (12-17)', 'Evening (17-24)', 'Repeating / other'];
// The leading token of a name, which is how the jobs here are already named: ST-MJ-FIT-TR -> ST,
// DC-MJ-WEAVE-02-TR -> DC, MR-DC-VERTICAL-ALL-GRID -> MR.
const namePrefix = (n) => (String(n || '').trim().split(/[-_\s.]+/)[0] || '—').toUpperCase();
/* The LEVEL a report is cut at - Store, DC or RDC - read off its name, because that is where the
   people who build these put it: ST-MJ-FIT-TR, DC-MJ-TR, RDC-MJ-R-SEG-TR, and MR-DC-VERTICAL-ALL-GRID
   (MR = "MIS report", the level is the token after it). Only the first two tokens are read, so a
   name that merely ENDS in STORE (MONTHLY-STOCK-SALE-STORE) is not claimed for the Store level.
   Used as the sub-group under Report type, and as a grouping of its own. */
const GRAIN_ORDER = ['Store', 'DC', 'RDC', 'Company', 'Other'];
const GRAIN_TOKENS = { ST: 'Store', STR: 'Store', STORE: 'Store', DC: 'DC', RDC: 'RDC',
                       CO: 'Company', COMP: 'Company', COMPANY: 'Company' };
function grainOf(name) {
  const t = String(name || '').toUpperCase().split(/[-_\s.]+/).filter(Boolean).slice(0, 2);
  for (const x of t) if (GRAIN_TOKENS[x]) return GRAIN_TOKENS[x];
  return 'Other';
}
// Sub-group keys are "<group>\u0001<sub>" so one collapsed-list and one rail pick cover both levels.
const SUB_SEP = '\u0001';
// Bucket a cron by the hour it fires. Only a single fixed hour has a time of day; a */N or a list
// of hours runs across several buckets and gets its own.
function cronBucket(expr) {
  const p = String(expr || '').trim().split(/\s+/);
  const h = Number(p[1]);
  if (p.length < 5 || !/^\d+$/.test(p[1] || '') || !Number.isFinite(h)) return TIME_GROUPS[4];
  return h < 6 ? TIME_GROUPS[0] : h < 12 ? TIME_GROUPS[1] : h < 17 ? TIME_GROUPS[2] : TIME_GROUPS[3];
}
// Per-viewer page preferences (grouping, sort, collapsed groups). Browser storage can be missing or
// throw (private window, blocked site data) - the page then just opens on the defaults.
const PREF_KEY = 'dumpScheduler.prefs.v1';
function readPrefs() {
  try { return JSON.parse(window.localStorage.getItem(PREF_KEY) || '{}') || {}; } catch (_) { return {}; }
}
function writePrefs(p) {
  try { window.localStorage.setItem(PREF_KEY, JSON.stringify(p)); } catch (_) { /* per-viewer nicety only */ }
}

const BIN_VIEW = 'bin_wise';
/* What a bin dump may split (and filter) on - mirrors BIN_SPLIT_COLS in routes/dumpScheduler.js,
   itself a mirror of FILTER_COLS in ml-engine's sf_bin_report.py, which is the same tick-list the
   Bin Wise page offers. The short list is the point: LGPLA holds 347,067 distinct bins, so a split
   on it would order a third of a million files. */
const BIN_SPLIT_OPTS = ['WERKS', 'FLR', 'LGTYP', 'SEC', 'GND', 'AGING']
  .map(c => ({ value: c, label: c }));
/* ── CASCADE HELPERS for pickers whose list is narrowed SERVER-side ──────────────────────────────
   The other boxes' picks (never the box's own - a pick must not hide its siblings), as a stable
   key: the list is re-read whenever it changes, which is what cascades both ways. */
function othersKey(others, dim) {
  return JSON.stringify(Object.fromEntries(Object.entries(others || {})
    .filter(([k, v]) => k !== dim && (v || []).length).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))));
}
// The list as options, with every ticked value kept listed so it can be unticked.
function keepPicked(values, picked) {
  return [...new Set([...(values || []).map(String), ...(picked || []).map(String)])]
    .map(v => ({ value: v, label: v || '(blank)' }));
}
/* Once ANOTHER box has changed in this sitting, a tick the re-read list no longer holds is dead -
   it would sit in the saved filter matching nothing - so it is dropped. Never on opening a saved
   schedule (the first key is left alone), never from a list cut at its cap, never a stale list read
   for a different key, and never down to nothing: an emptied box would silently mean "All". */
function useNarrowPrune(key, loaded, value, onChange) {
  const first = useRef(key);
  useEffect(() => {
    if (!loaded || loaded.key !== key || loaded.truncated || key === first.current) return;
    first.current = null;   // after the first narrowing every later one prunes too
    const ok = new Set((loaded.values || []).map(String));
    const cur = value || [];
    const kept = cur.filter(v => ok.has(String(v)));
    if (kept.length && kept.length !== cur.length) onChange(kept);
    // value / onChange are read at the moment the list lands; re-running on them would loop.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, loaded]);
}

/* One dimension's value list for a Day Wise Trend schedule. Values come from the ENGINE, narrowed
   by the other filters already set - so picking a division leaves the category list at that
   division's categories rather than all 2,901, the same cascade the page's own panels use.

   The window it asks about is the schedule's own: `days` back from the latest loaded day. A filter
   is being chosen for a dump that will run tomorrow, so offering values from a window the schedule
   will never read would be worse than offering none. */
function DayTrendFilterValues({ dim, days, latest, others, value, onChange }) {
  const [loaded, setLoaded] = useState(null);   // { key, values, truncated } - the list AND what it was read for
  const [busy, setBusy] = useState(false);
  const key = othersKey(others, dim);
  useEffect(() => {
    if (!latest) return undefined;
    const to = latest;
    // last N days = To - N, as Excel subtracts dates (30 reads 31 days) - the runner's own rule
    const from = new Date(Date.parse(to) - Math.max(1, Math.min(parseInt(days, 10) || 30, DAY_TREND_MAX_DAYS)) * 864e5)
      .toISOString().slice(0, 10);
    const ac = new AbortController();
    setBusy(true);
    getSfDayTrendValues({ dim, from_date: from, to_date: to, filters: JSON.parse(key) }, ac.signal)
      .then(({ data }) => setLoaded({ key, values: data.values || [], truncated: !!data.truncated }))
      .catch(() => { /* an empty list still saves: no filter means the whole window */ })
      .finally(() => setBusy(false));
    return () => ac.abort();
  }, [dim, days, latest, key]);
  useNarrowPrune(key, loaded, value, onChange);
  return (
    <div>
      <label className="block text-[11px] font-medium text-gray-600 mb-1">{dim}</label>
      <MultiCheckDropdown options={keepPicked(loaded?.values, value)} selected={value} onChange={onChange}
        placeholder={busy ? 'loading…' : 'All'} />
    </div>
  );
}

/* "Pack values into Excel-size files" - the MIS Report kind's option, shared by every kind with a
   Level / Split by. Shown only once a level is chosen (there is nothing to pack without one). */
function PackRowsBox({ checked, onChange, level, cap = '1,000,000' }) {
  return (<>
    <label className="flex items-center gap-2 mt-2 text-xs text-gray-700 dark:text-gray-300">
      <input type="checkbox" checked={!!checked} onChange={e => onChange(e.target.checked)} />
      Pack values into Excel-size files
    </label>
    {!checked && (
      <p className="text-[10px] text-gray-400 mt-0.5">
        Off: one file per <span className="font-mono">{level}</span> value. On: fewer files — several
        whole values share a file, up to {cap} rows each (what one Excel sheet can open).
      </p>
    )}
    {checked && (
      <p className="text-[10px] text-gray-400 mt-0.5">
        Fills each file with whole <span className="font-mono">{level}</span> values until the next
        one would pass Excel&apos;s row limit ({cap} rows), then starts the next — a value is never
        half in one file and half in another. Files are named by the values inside, e.g.{' '}
        <span className="font-mono">__{level}_APPAREL-FOOTWEAR</span>. Further levels are not split
        on. A single value bigger than the limit on its own goes alone.
      </p>
    )}
  </>);
}

/* The picked values of one split level, for kinds whose values come from a plain list. */
function LevelValuesPicker({ col, options, value, onChange, loading, error, narrowKey, total }) {
  const picked = value || [];
  // Server-narrowed lists (MIS levels) pass the key they were read for; see useNarrowPrune.
  useNarrowPrune(narrowKey, narrowKey != null && !loading && !error
    ? { key: narrowKey, values: options || [] } : null, value, onChange);
  // A value saved earlier that has gone quiet stays listed, so it can be unticked.
  const opts = [...new Set([...(options || []), ...picked])].map(v => ({ value: v, label: v || '(blank)' }));
  return (
    <div className="mt-2">
      <label className="block text-[11px] font-medium text-gray-600 mb-1">
        <span className="font-mono">{col}</span> values
        {total != null && total > (options || []).length && (
          <span className="font-normal text-gray-400"> ({(options || []).length} of {total})</span>
        )}
      </label>
      <MultiCheckDropdown options={opts} selected={picked} onChange={onChange}
        placeholder={loading ? 'Loading values…' : 'All values'} />
      <p className="text-[10px] text-gray-400 mt-0.5">
        {error
          ? <span className="text-red-500">Could not list values: {error}</span>
          : picked.length
            ? `Only ${picked.length} ${col} value(s) are dumped; the rest are skipped.`
            : `Nothing ticked = every ${col} value.`}
      </p>
    </div>
  );
}

const DAY_TREND_VIEW = 'day_trend';
/* The width ceiling, mirroring MAX_DAYS in ml-engine's sf_day_trend.py and DAY_TREND_MAX_DAYS in
   routes/dumpScheduler.js: every day is its own block of columns and its own aggregates, so the
   sheet's width and the work grow together. */
const DAY_TREND_MAX_DAYS = 30;   // last N days = To - N, so 30 -> 31 day blocks, the engine's MAX_DAYS
/* Mirrors ARTICLE_DIMS in ml-engine and DAY_TREND_ARTICLE_DIMS in the route. Grouping by one of
   these is one row per article - 1.52 crore across the estate - so the form asks for a filter or a
   split before it will save, rather than letting a schedule fail every night at 2am. */
const DAY_TREND_ARTICLE_DIMS = ['VAR_ART', 'GEN_ART_NUMBER', 'GEN_ART_DESC', 'COLOR', 'SIZE_1'];
/* One dimension's value list for a TNA schedule. Same two-step as the day trend's panel above and
   for the same reason - the vocabulary is the engine's, not this page's - minus the window: the
   TNA extract has no period axis, so the values are simply what the snapshot holds, narrowed by
   the other filters already set. */
function TnaFilterValues({ dim, others, value, onChange }) {
  const [loaded, setLoaded] = useState(null);
  const [busy, setBusy] = useState(false);
  const key = othersKey(others, dim);
  useEffect(() => {
    const ac = new AbortController();
    setBusy(true);
    getSfTnaValues({ dim, filters: JSON.parse(key) }, ac.signal)
      .then(({ data }) => setLoaded({ key, values: data.values || [], truncated: !!data.truncated }))
      .catch(() => { /* an empty list still saves: no filter means the whole extract */ })
      .finally(() => setBusy(false));
    return () => ac.abort();
  }, [dim, key]);
  useNarrowPrune(key, loaded, value, onChange);
  return (
    <div>
      <label className="block text-[11px] font-medium text-gray-600 mb-1">{dim}</label>
      <MultiCheckDropdown options={keepPicked(loaded?.values, value)} selected={value} onChange={onChange}
        placeholder={busy ? 'loading…' : 'All'} />
    </div>
  );
}

/* One Optional Filter of the ARS Store × Gen × Colour kind: its values among the latest run's rows
   the OTHER filters leave - the extract's own columns, or the MIS store master (SM_*) / product
   master (PM_*) attributes of the stores and gen articles in it. Same cascade as the TNA kind. */
function AlcGcFilterValues({ dim, others, value, onChange }) {
  const [loaded, setLoaded] = useState(null);
  const [busy, setBusy] = useState(false);
  const key = othersKey(others, dim);
  useEffect(() => {
    const ac = new AbortController();
    setBusy(true);
    getSfAllocFilterValues({ level: 'ars_gen_clr', dim, filters: JSON.parse(key) }, ac.signal)
      .then(({ data }) => setLoaded({ key, values: data.values || [], truncated: !!data.truncated }))
      .catch(() => { /* an empty list still saves: no filter means the whole run */ })
      .finally(() => setBusy(false));
    return () => ac.abort();
  }, [dim, key]);
  useNarrowPrune(key, loaded, value, onChange);
  return (
    <div>
      <label className="block text-[11px] font-medium text-gray-600 mb-1">{dim}</label>
      <MultiCheckDropdown options={keepPicked(loaded?.values, value)} selected={value} onChange={onChange}
        placeholder={busy ? 'loading…' : 'All'} />
    </div>
  );
}

const TNA_VIEW = 'tna';
// A saved Variant Article PO Pending report. Mirrors VAR_PO_PEND_VIEW in routes/dumpScheduler.js.
const VAR_PO_PEND_VIEW = 'var_po_pend';
const VAR_PO_RPT_VIEW = 'var_po_report';
// Both PO report kinds share one form, one config shape and one runner.
const VPO_VIEWS = new Set([VAR_PO_PEND_VIEW, VAR_PO_RPT_VIEW]);
/* Any of the seven SCM views. Mirrors SCM_VIEW in routes/dumpScheduler.js; the seven SLUGS are NOT
   mirrored here - they arrive from ml-engine's own catalogue when this kind is chosen, together
   with each one's columns, tick-lists and anchor kind, because that is the list that would drift. */
const SCM_VIEW = 'scm_report';
/* DISPLAY ONLY, and only for the schedule LIST - the modal reads the real catalogue from the engine.
   The list renders dozens of rows before any modal is opened, and a row saying "MIS SCM Report"
   without naming which of the seven it dumps is the one thing a reader needs from that cell. A slug
   this map does not know falls through to the slug itself rather than to a blank, so an eighth
   report added to ml-engine shows up readably here before anyone touches this file. The engine's
   REPORTS map remains authoritative for everything that is not a caption. */
const SCM_LABELS = {
  msa_scanning: 'MSA Scanning Per Hours',
  hu_clearance: 'HU Clearance',
  prd_report: 'PRD Report',
  in_transit: 'Stock In Transit (in)',
  wazirpur_dispatch: 'Wazirpur Dispatch',
  v01_stock: 'V01 Stock',
  picking_vs_pending: 'Picking vs Pending',
  dh24_bin_mvmt: 'DH24 Bin Movement',
  grc_vs_putaway: 'GRC vs Putaway',
  rec4_purchase: 'REC-4 Purchase',
};
/* Which ANCHOR each report has, so the row can say what a config holding no dates will resolve to.
   Same display-only rule as SCM_LABELS: unknown falls through to a neutral phrase. */
const SCM_ANCHORS = {
  msa_scanning: 'date', hu_clearance: 'date', wazirpur_dispatch: 'date',
  dh24_bin_mvmt: 'date', grc_vs_putaway: 'date', rec4_purchase: 'date',
  prd_report: 'run', in_transit: 'run',
  v01_stock: 'none', picking_vs_pending: 'none',
};
const SCM_ANCHOR_NOTE = {
  run: 'the latest run loaded',
  date: "the report's window to the view's latest date",
  none: 'the current position',
};
const scmLabel = (slug) => SCM_LABELS[slug] || (slug ? String(slug) : '— no report picked —');
const scmAnchor = (slug) => SCM_ANCHORS[slug] || '';
/* The allocation GAP workbooks. Mirrors ALLOC_GAP_VIEW in routes/dumpScheduler.js. The 27 report
   KEYS are deliberately not mirrored here either — they arrive from ml-engine's own catalogue when
   this kind is chosen, with each one's title, the question it asks and which of its columns are
   fed from a substitute source. That last part is why the catalogue has to be live rather than a
   copy: a column that stops being a substitute should stop being labelled one on the same day. */
const ALLOC_GAP_VIEW = 'alloc_gap';
/* The ST-MJ GAP dashboard. Mirrors STMJ_GAP_VIEW in routes/dumpScheduler.js: a folder and whether
   to include the counted-rows sheet - no period (latest stock day at firing), no filters. */
const STMJ_GAP_VIEW = 'stmj_gap';
/* ARS Store × Gen × Colour (BRONZE.ARS_ST_GEN_CLR). Mirrors alloc_gen_clr in dump_sched_rules.py: a
   folder and an optional split column - no period, no session (always the latest run at firing). */
const ALC_GC_VIEW = 'alloc_gen_clr';
const ALC_GC_SPLITS = [
  { value: '', label: 'One file (whole run)' }, { value: 'RDC', label: 'One file per RDC' },
  { value: 'ST_CD', label: 'One file per store' }, { value: 'MAJ_CAT', label: 'One file per major category' },
  { value: 'SEG', label: 'One file per segment' }, { value: 'DIV', label: 'One file per division' },
  { value: 'SUB_DIV', label: 'One file per sub-division' },
];
const PP_VIEW = 'wk_purchase_plan';
/* Space Plan > Gandola Report. Mirrors GR_VIEW / GR_FORMATS / GR_LEVELS in routes/dumpScheduler.js.
   Report-shaped like D-Monthly (FY + months, filters, month-wise split) but with its OWN levels -
   optional, at most one, none = one file - and its own five formats. */
const GR_VIEW = 'gandola_report';
const GR_LEVEL_OPTS = [
  { value: 'RDC_CD',  label: 'RDC' },        { value: 'STATE',   label: 'State' },
  { value: 'ST_CD',   label: 'Store' },      { value: 'FL',      label: 'Floor' },
  { value: 'SEG',     label: 'Segment' },    { value: 'DIV',     label: 'Division' },
  { value: 'SUB_DIV', label: 'Sub Division' }, { value: 'MAJ_CAT', label: 'Category' },
];
/* PURCHASE_PLAN's grain is RDC x MAJ_CAT x WEEK, and the week is already the period axis, so these
   two ARE the split vocabulary - the same pair the page's Filter Output row offers. Mirrors
   PP_SPLIT_COLS in routes/dumpScheduler.js. They double as the filter vocabulary, because a split
   IS a filter re-run per value. */
const PP_SPLIT_OPTS = [
  { value: 'RDC_CD',  label: 'RDC' },
  { value: 'MAJ_CAT', label: 'Category' },
];
/* How far ahead a rolling schedule may reach - mirrors PP_MAX_AHEAD in routes/dumpScheduler.js.
   A quarter. Past that the plan is being dumped for weeks the weekly Transfer In plan has not been
   run for, which writes zeroes rather than failing. */
const PP_MAX_AHEAD = 12;
/* Kinds whose Level list is drawn from their OWN table rather than this page's store-report levels.
   Switching into or out of one of them clears the ticks - see setView. */
const OWN_LEVEL_VOCAB = new Set([BIN_VIEW, PP_VIEW, DAY_TREND_VIEW, TNA_VIEW, VAR_PO_PEND_VIEW, VAR_PO_RPT_VIEW, SCM_VIEW, GR_VIEW]);
/* Mirrors MIS_DATE_RULES in routes/dumpScheduler.js. Every one is anchored on IST YESTERDAY, not
   today: the facts are loaded a day behind, so a rule anchored on today would write an empty file
   every morning and look like a broken report. */
const MIS_DATE_RULES = [
  { value: 'yesterday',  label: 'Yesterday' },
  { value: 'last7',      label: 'Last 7 days' },
  { value: 'last30',     label: 'Last 30 days' },
  { value: 'mtd',        label: 'Month to date' },
  { value: 'last_month', label: 'Last month (whole)' },
];
// CALENDAR months — the loader proc takes 'JUL' meaning July, NOT a fiscal index. Deliberately a
// different list from the fiscal MONTHS used by every other view on this page.
const KPI_CAL_MONTHS = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'];
const STORE_PLAN_VIEWS = new Set(['flr_segment', 'flr_rev_division', 'flr_rev_subdivision', 'month_plan',
  'month_flr_segment', 'month_flr_rev_division', 'month_flr_rev_subdivision', 'month_sublevel']);
// The 8 sub-level dimensions — slugs mirror SUBLEVELS in routes/dumpScheduler.js (ml-engine's own
// sf_sublevel_month.LEVELS keys). Only the 'month_sublevel' view uses them.
// Output layout when a month doesn't fit one sheet — same three choices the Sub-Level page offers on
// download (mirrors SPLIT_MODES in routes/dumpScheduler.js). Sub-Level view only.
const SPLIT_OPTS = [
  { value: 'month',     label: 'One file per FY + month (recommended)' },
  { value: 'workbooks', label: 'Multiple files of equal size (~1.05M rows each)' },
  { value: 'sheets',    label: 'One file, multiple sheets' },
];
// Extra split: one file per value of a column, like the D-Monthly Report's Level dropdown.
// Mirrors LEVEL_SPLITS in routes/dumpScheduler.js. Sub-Level view only.
const LEVEL_SPLIT_OPTS = [
  { value: '',        label: 'none — no level split' },
  { value: 'rdc',     label: 'RDC' },
  { value: 'cluster', label: 'Cluster' },
  { value: 'sub_div', label: 'Sub Div' },
  { value: 'store',   label: 'Store' },
  { value: 'div',     label: 'Division' },
  { value: 'seg',     label: 'Segment' },
  { value: 'majcat',  label: 'Maj Cat' },
];
const SUBLEVEL_OPTS = [
  { value: 'fit',              label: 'FIT' },
  { value: 'sz',               label: 'SZ' },
  { value: 'clr',              label: 'CLR' },
  { value: 'vnd',              label: 'M_VND_CD' },
  { value: 'fabric_2',         label: 'FABRIC_2' },
  { value: 'fab_main_mvgr_1',  label: 'FAB_MAIN MVGR_1' },
  { value: 'fab_main_mvgr_2',  label: 'FAB_MAIN MVGR_2' },
  { value: 'seg',              label: 'SEG' },
];
// Views whose period axis is MONTHS (FY_MONTH), not weeks — mirrors MONTH_PERIOD_VIEWS in
// routes/dumpScheduler.js. Their CONFIG_JSON carries `months`, never `weeks`. NOTE month_plan is
// deliberately NOT here: it is the week→month roll-up, so weeks are what you request.
const MONTH_VIEWS = new Set(['monthly_plan', 'monthly_gap',
  'month_flr_segment', 'month_flr_rev_division', 'month_flr_rev_subdivision', 'month_sublevel', GR_VIEW]);

// Mirrors _resolveFormats / _resolveStorePlanFormats in planning-service/src/routes/saleplan.js.
const FORMATS_BY_VIEW = {
  plan: [
    { value: 'raw',   label: 'raw — plain CSV' },
    { value: 'stock', label: 'stock — MR-ST-STOCK-N-GND-PLAN .xlsx' },
    { value: 'sale',  label: 'sale — MR-ST-SALE-STOCK-N-GND-PLAN .xlsx' },
  ],
  gap: [
    { value: 'raw', label: 'raw — plain CSV (gap columns)' },
    { value: 'gap', label: 'gap — MR-ST-STOCK-N-GND-PLAN_GAP .xlsx' },
  ],
  // D-Monthly: both month templates exist (dReportClusterTemplate 'mth_stock' / 'mth_sale')…
  monthly_plan: [
    { value: 'raw',   label: 'raw — plain CSV' },
    { value: 'stock', label: 'stock — MR-ST-MTH-WISE-STOCK-N-GND-PLAN .xlsx' },
    { value: 'sale',  label: 'sale — MR-ST-SALE-STOCK-N-GND-PLAN .xlsx' },
  ],
  // …and no month GAP template at all, so the gap view is raw-only.
  monthly_gap: [
    { value: 'raw', label: 'raw — plain CSV (gap columns)' },
  ],
  // Plain SEG has no formatted template (dReportClusterTemplate has no 'seg' variant) — raw pair only.
  flr_segment: [
    { value: 'csv',  label: 'csv — STORE_FLR_SEGMENT .csv' },
    { value: 'xlsx', label: 'xlsx — STORE_FLR_SEGMENT .xlsx' },
  ],
  flr_rev_division: [
    { value: 'csv',      label: 'csv — STORE_FLR_REV_DIVISION .csv' },
    { value: 'template', label: 'template — MR-ST-STOCK-N-GND-PLAN_REV_DIV .xlsx' },
  ],
  flr_rev_subdivision: [
    { value: 'csv',      label: 'csv — STORE_FLR_REV_SUBDIVISION .csv' },
    { value: 'template', label: 'template — MR-ST-STOCK-N-GND-PLAN_REV_SUBDIV .xlsx' },
  ],
  // Month roll-up — no MR-… template exists at a month grain, so raw pair only.
  month_plan: [
    { value: 'csv',  label: 'csv — MONTH_WISE_PLAN .csv' },
    { value: 'xlsx', label: 'xlsx — MONTH_WISE_PLAN .xlsx' },
    { value: 'template', label: 'template — MR-ST-STOCK-N-GND-PLAN_MONTHLY .xlsx' },
  ],
  // Month-grain Store Floor roll-ups. The two REV levels build the client's own month sheets
  // ("MR-ST-REV-DIV-FLR-… / MR-ST-REV-SUB-DIV-…-MTH-WISE"), not the weekly REV ones — those carry
  // weekly row-4 names (LW4_*/STW_*) against the month labels (L30D_*/SSN_LM_*). Plain SEG still has
  // no template sheet at any grain, so it keeps the raw pair.
  month_flr_segment: [
    { value: 'csv',  label: 'csv — MONTH_STORE_FLR_SEGMENT .csv' },
    { value: 'xlsx', label: 'xlsx — MONTH_STORE_FLR_SEGMENT .xlsx' },
  ],
  month_flr_rev_division: [
    { value: 'csv',  label: 'csv — MONTH_STORE_FLR_REV_DIVISION .csv' },
    { value: 'xlsx', label: 'xlsx — MONTH_STORE_FLR_REV_DIVISION .xlsx' },
    { value: 'template', label: 'template — MR-ST-REV-DIV-FLR-MTH-WISE-STOCK-N-GND-PLAN .xlsx' },
  ],
  month_flr_rev_subdivision: [
    { value: 'csv',  label: 'csv — MONTH_STORE_FLR_REV_SUBDIVISION .csv' },
    { value: 'xlsx', label: 'xlsx — MONTH_STORE_FLR_REV_SUBDIVISION .xlsx' },
    { value: 'template', label: 'template — MR-ST-REV-SUB-DIV-MTH-WISE-STOCK-N-GND-PLAN .xlsx' },
  ],
  // Sub-Level: no raw xlsx (the router has no result-export-xlsx). ONE template sheet serves all
  // eight — its sub-level column is named per run, so the file comes out MR-ST-MJ-FIT-… etc.
  month_sublevel: [
    { value: 'csv',      label: 'csv — MONTH_SUBLEVEL_<SUB> .csv' },
    { value: 'template', label: 'template — MR-ST-MJ-<SUB>-MTH-WISE-STOCK-N-GND-PLAN .xlsx' },
  ],
  /* The same two exports the Purchase Plan page offers, and BOTH may be ticked: they are two
     orderings of one query, not two runs. The CSV is FY_YEAR, FY_WEEK, RDC_CD, MAJ_CAT; the sheet
     is RDC_CD, MAJ_CAT, then week, because its OTB column is a running balance that reads the row
     above it — see the wk_purchase note in utils/dReportClusterTemplate.js. */
  [PP_VIEW]: [
    { value: 'csv',      label: 'csv — PURCHASE_PLAN .csv' },
    { value: 'template', label: 'template — RDC-WISE-MJ-WK-PR-PO-REPORT .xlsx' },
  ],
  // The Gandola Report page's own Format list: STOCK / SALE are its own copies of the MR-ST month
  // sheets (SP Live merged with D-Monthly), FORMAT its uploaded template, SP LAYOUT the banded sheet.
  [GR_VIEW]: [
    { value: 'raw',      label: 'raw — GANDOLA_REPORT .csv' },
    { value: 'stock',    label: 'stock — MR-ST-MTH-WISE-STOCK-N-GND-PLAN .xlsx' },
    { value: 'sale',     label: 'sale — MR-ST-SALE-STOCK-N-GND-PLAN .xlsx' },
    { value: 'format',   label: 'format — the template uploaded on Gandola Report .xlsx' },
    { value: 'splayout', label: 'sp layout — GANDOLA-REPORT-SP-LAYOUT .xlsx' },
  ],
};

// ── Optional Filters ─────────────────────────────────────────────────────────
// Same narrowing the D-Report page offers, applied to the scheduled dump. `key` is the wire name
// the ml-engine filter builders read; `src` is the array in /sf-gandola/params that fills it.
// `obj` sources are [{cd, nm}] rather than plain strings.
const FILTER_DEFS = [
  { key: 'rdcs',     label: 'RDC',          src: 'rdcs',         obj: true },
  { key: 'states',   label: 'State',        src: 'states' },
  { key: 'statuses', label: 'Status',       src: 'statuses' },
  { key: 'clusters', label: 'Cluster',      src: 'clusters' },
  { key: 'st_cds',   label: 'Store',        src: 'stores',       obj: true },
  { key: 'maj_cats', label: 'Category',     src: 'categories' },
  { key: 'segs',     label: 'Segment',      src: 'segments' },
  { key: 'divs',     label: 'Division',     src: 'divisions' },
  { key: 'sub_divs', label: 'Sub Division', src: 'subDivisions' },
];
/* ── TWO-WAY CASCADE over the store and product hierarchies ───────────────────
   The params endpoints ship each hierarchy as distinct rows, `{ cols, rows }`, whose cols are the
   filter keys above (storeTree: rdcs/states/statuses/clusters/st_cds, productTree: segs/divs/
   sub_divs/maj_cats). A box offers only the values that co-exist with what is ticked in the OTHER
   boxes of its own hierarchy - so it narrows downward (RDC -> its stores) AND upward (a store ->
   its RDC, state, cluster). Its own ticks never narrow itself, or a picked RDC would hide its
   siblings. The two hierarchies never narrow each other. Keys the view does not offer are ignored,
   so a hidden stale value cannot shrink a visible box. No tree (older backend) = flat lists. */
const treeHas = (tree, key) => !!(tree && Array.isArray(tree.cols) && tree.cols.includes(key));
function cascadeAllowed(tree, key, filters, keys) {
  const ki = tree.cols.indexOf(key);
  const active = tree.cols
    .map((c, i) => [i, c !== key && keys.includes(c) && (filters[c] || []).length ? new Set(filters[c]) : null])
    .filter(([, s]) => s);
  const out = new Set();
  for (const r of tree.rows || []) {
    if (r[ki] == null) continue;
    if (active.every(([i, s]) => r[i] != null && s.has(String(r[i])))) out.add(String(r[ki]));
  }
  return out;
}
/* After `changedKey` changes, drop ticks in the other boxes of its hierarchy that no longer match
   any row - an unseen dead value must not sit in the saved filter. The box just edited is never
   touched. Values are offered only when they co-exist with every other box, so this never empties
   a box (which would silently widen it to "All"); the guard is belt and braces. */
function pruneCascade(trees, filters, changedKey, keys) {
  const tree = trees.find(t => treeHas(t, changedKey));
  if (!tree) return filters;
  const f = { ...filters };
  for (let pass = 0, changed = true; changed && pass < 6; pass++) {
    changed = false;
    for (const k of tree.cols) {
      if (k === changedKey || !keys.includes(k) || !(f[k] || []).length) continue;
      const ok = cascadeAllowed(tree, k, f, keys);
      const kept = f[k].filter(v => ok.has(String(v)));
      if (kept.length && kept.length !== f[k].length) { f[k] = kept; changed = true; }
    }
  }
  return f;
}

// Which filters each view's backend actually APPLIES — mirrors FILTER_KEYS_BY_VIEW in
// planning-service/src/routes/dumpScheduler.js, which drops anything else at save time. The
// roll-ups' _base_where only knows these five, so offering the rest would be a lie.
const ROLLUP_FILTER_KEYS = ['states', 'statuses', 'st_cds', 'segs', 'divs'];
const REPORT_FILTER_KEYS = FILTER_DEFS.map(f => f.key);
const FILTER_KEYS_BY_VIEW = {
  plan: REPORT_FILTER_KEYS,
  gap: REPORT_FILTER_KEYS,
  // sf_monthly.py reuses the SAME build_grid_filter / _cluster_clause / rdcs surface as sf_gandola.py.
  monthly_plan: REPORT_FILTER_KEYS,
  monthly_gap: REPORT_FILTER_KEYS,
  flr_segment: ROLLUP_FILTER_KEYS,
  flr_rev_division: ROLLUP_FILTER_KEYS,
  flr_rev_subdivision: ROLLUP_FILTER_KEYS,
  month_plan: ROLLUP_FILTER_KEYS,
  // sf_flr_rollup_month.py reuses the same _base_where builder as the weekly roll-ups.
  month_flr_segment: ROLLUP_FILTER_KEYS,
  month_flr_rev_division: ROLLUP_FILTER_KEYS,
  month_flr_rev_subdivision: ROLLUP_FILTER_KEYS,
  // Sub-Level reads through the same build_grid_filter / _cluster_clause surface as the report, minus
  // RDC — that one arrives as its own body arg upstream, not inside `filters`, which is all a
  // scheduled dump sends.
  month_sublevel: REPORT_FILTER_KEYS.filter(k => k !== 'rdcs'),
  /* Bin Wise shares NOT ONE key with the lists above: it filters on WERKS / FLR / LGTYP / SEC /
     GND / AGING, which live in config.colFilters and are picked in the form's own bin block. The
     entry is explicitly empty rather than absent because every read of this map falls back to the
     plan keys - leaving it out would offer a bin schedule nine store filters its dump cannot use. */
  [BIN_VIEW]: [],
  /* Same as Bin Wise: the Purchase Plan narrows on RDC_CD / MAJ_CAT, which live in config.colFilters
     and are picked in the form's own block below. Explicitly empty rather than absent, because every
     read of this map falls back to the plan keys. */
  [PP_VIEW]: [],
  // Gandola Report: the report filters minus cluster (a Space Plan row has none). Its VALUES come
  // from the Gandola Report's own params (SP Live + its store master), see grFilterOpts.
  [GR_VIEW]: REPORT_FILTER_KEYS.filter(k => k !== 'clusters'),
  /* Same again for the Day Wise Trend: it narrows on its OWN dimensions (any of the 143 the engine
     publishes), which live in config.colFilters and are picked in the form's own block below.
     Explicitly empty rather than absent, because every read of this map falls back to the plan
     keys - which this dump cannot apply. */
  [DAY_TREND_VIEW]: [],
  /* And the TNA extract: its own 30 dimensions, in config.colFilters, picked in the form's own
     block below. Explicitly empty for the same fallback reason as the three above. */
  [TNA_VIEW]: [],
  // A PO Pending report narrows through its own saved filters.
  [VAR_PO_PEND_VIEW]: [],
  [VAR_PO_RPT_VIEW]: [],
  // The PO Variant load filters nothing - it re-reads every PO and GRC in its window.
  [VAR_PO_LOAD_VIEW]: [],
  [MONTH_STK_LOAD_VIEW]: [],
  [DAY_VAR_REF_LOAD_VIEW]: [],
  [AJAY_PIPE_VIEW]: [],
  [CC_REBUILD_VIEW]: [],
  [FRESH_VIEW]: [],
  [OPEN_STOCK_LOAD_VIEW]: [],
  [DAY_REF_LOAD_VIEW]: [],
  [AUTO_SALE_DAILY_VIEW]: [],
  /* And the SCM views, which narrow on whichever tick-lists the CHOSEN report declares - so the
     vocabulary changes when the report does, which is exactly why it cannot be listed here.
     Explicitly empty for the same fallback reason as the four above. */
  [SCM_VIEW]: [],
  /* And the allocation GAP workbooks, which take no filters at all: a gap report is the whole
     population of the question it is named for, and narrowing it to one RDC would answer a
     different question than the sheet's title claims. Explicit for the same fallback reason as
     the four above. */
  [ALLOC_GAP_VIEW]: [],
  [STMJ_GAP_VIEW]: [],
  [ALC_GC_VIEW]: [],
};
const countFilters = (f) => Object.values(f || {}).reduce((n, v) => n + ((v || []).length ? 1 : 0), 0);

const STATUS_COLOR = {
  DONE:    'bg-green-100 text-green-700 border-green-200',
  FAILED:  'bg-red-100 text-red-700 border-red-200',
  RUNNING: 'bg-yellow-100 text-yellow-700 border-yellow-200',
  SKIPPED: 'bg-gray-100 text-gray-600 border-gray-200',
  // Waiting on the DUMP_MAX_CONCURRENCY slot — nothing is happening yet. Deliberately a PALER amber
  // with a DASHED border so it can't be mistaken for the solid yellow RUNNING pill at a glance
  // (amber-100 and yellow-100 are near-identical in Tailwind, so fill alone wouldn't separate them).
  QUEUED:  'bg-amber-50 text-amber-800 border-amber-300 border-dashed',
};
// The same five states as one solid dot, for the activity feed's timeline rail. A dot carries the
// status at a glance without a word of text, which is what lets the feed drop the DONE pill.
const DOT_COLOR = {
  DONE:    'bg-green-500',
  FAILED:  'bg-red-500',
  RUNNING: 'bg-yellow-500',
  SKIPPED: 'bg-gray-300',
  QUEUED:  'bg-amber-400',
};
const STATUS_ICON = {
  DONE:    <CheckCircle size={13} />,
  FAILED:  <XCircle size={13} />,
  RUNNING: <Loader2 size={13} className="animate-spin" />,
  SKIPPED: <SkipForward size={13} />,
  QUEUED:  <Clock size={13} />,          // static on purpose — a spinner would imply work in flight
};

// ── Queued dumps ─────────────────────────────────────────────────────────────
// Dumps run one at a time (DUMP_MAX_CONCURRENCY=1); a second one waits. The DB row and the
// in-memory live overlay can briefly disagree during the hand-off (the row flips to QUEUED before
// the overlay lands, or the overlay clears a beat before the row does), so EITHER signal on its own
// means "queued". Both fields are optional — an older backend sends neither and nothing changes.
const isQueued = (r) => r?.STATUS === 'QUEUED' || r?.liveQueued === true;
const isBusy   = (st) => st === 'RUNNING' || st === 'QUEUED';

function fmt(dt) {
  if (!dt) return '—';
  return new Date(dt).toLocaleString('en-IN', { dateStyle: 'short', timeStyle: 'short' });
}
function fmtNum(n) {
  if (n === null || n === undefined) return '—';
  return Number(n).toLocaleString('en-IN');
}
// Just the clock time — the activity feed groups by day, so repeating the date on all 30 rows
// (which is what a Started column does) is the same string printed thirty times.
function timeOnly(dt) {
  if (!dt) return '—';
  return new Date(dt).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' });
}
// "Today" / "Yesterday" / "Fri, 03 Sep" — the feed's day headers, and the only place the DATE of a
// run is written.
function dayLabel(dt) {
  const d = new Date(dt);
  if (isNaN(d)) return 'Unknown';
  const midnight = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((midnight(new Date()) - midnight(d)) / 86400000);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  return d.toLocaleDateString('en-IN', { weekday: 'short', day: '2-digit', month: 'short' });
}
// Coarse relative time for the schedules table: "2 h ago" / "in 16 h". A cron list is read as
// "when did this last go, when does it go next", and 06/09/26, 5:45 am makes you do that
// subtraction in your head on every row. The exact stamp stays on the tooltip.
function relTime(dt) {
  if (!dt) return '—';
  const t = new Date(dt).getTime();
  if (isNaN(t)) return '—';
  const diff = t - Date.now();
  const ahead = diff > 0;
  const m = Math.round(Math.abs(diff) / 60000);
  const say = m < 1 ? 'just now'
    : m < 60 ? `${m} min`
    : m < 60 * 36 ? `${Math.round(m / 60)} h`
    : `${Math.round(m / 1440)} d`;
  if (say === 'just now') return say;
  return ahead ? `in ${say}` : `${say} ago`;
}
// "today 07:15" / "yesterday 17:31" / "4 d ago" — the last-run line. For a daily job the useful
// question is "did it go TODAY", which "2 h ago" makes you work out against the clock.
function whenLabel(dt) {
  if (!dt) return '—';
  const d = new Date(dt);
  if (isNaN(d)) return '—';
  const day = dayLabel(d);
  if (day === 'Today' || day === 'Yesterday') return `${day.toLowerCase()} ${timeOnly(d)}`;
  return relTime(dt);
}
const isToday = (dt) => !!dt && dayLabel(dt) === 'Today';

// ── Did the job run for its slot? ─────────────────────────────────────────────
// PREV_RUN (from the server, same cron engine as NEXT_RUN) is the last time the job SHOULD have
// fired. A run at or after it — scheduled or Run now — means it is current; none means it missed
// that slot, however green its last pill is: a DONE from four days ago on a daily job is the case
// this exists for. Busy, paused and run-once jobs are left as they are, and a job created after
// its slot has not missed anything. GRACE covers a slot that has just passed and whose dump has
// not started yet (dumps run one at a time).
const SLOT_SKEW_MS = 5 * 60000;
const SLOT_GRACE_MS = 15 * 60000;
function slotState(s) {
  if (!s || !s.ENABLED || s.RUN_ONCE || !s.PREV_RUN || isBusy(s.LAST_STATUS)) return null;
  const slot = new Date(s.PREV_RUN).getTime();
  if (isNaN(slot)) return null;
  const made = s.CREATED_AT ? new Date(s.CREATED_AT).getTime() : NaN;
  if (!isNaN(made) && made > slot) return null;
  const last = s.LAST_RUN_AT ? new Date(s.LAST_RUN_AT).getTime() : NaN;
  if (!isNaN(last) && last >= slot - SLOT_SKEW_MS) {
    // Ran for its last slot, but that was before today and today's run is still ahead: the page is
    // read as "how is TODAY going", so yesterday's FAILED / DONE is not today's state.
    const next = s.NEXT_RUN ? new Date(s.NEXT_RUN).getTime() : NaN;
    if (!isToday(s.LAST_RUN_AT) && !isNaN(next) && isToday(s.NEXT_RUN)) return { kind: 'later', slot: next };
    return { kind: 'ran', slot };
  }
  if (Date.now() - slot < SLOT_GRACE_MS) return { kind: 'due', slot };
  return { kind: 'missed', slot };
}
// ONE state per job, so the chips never overlap. The Dump Scheduler is a once-a-day activity, so the
// question is "how did this job do on THIS day":
//  - Today (day = null): busy; else not run yet today / missed its slot = Not run (even when today's
//    time is still ahead: an old FAILED or DONE from yesterday is not today's result); else the
//    outcome of today's run.
//  - A past day (day = { key, by }): that day's latest run (by /dump-scheduler/day-status), or Not
//    run when the job was due that day and nothing ran. Jobs not due that day have no state.
function jobState(s, day) {
  if (!s) return null;
  if (day) {
    const d = day.by[String(s.ID)];
    if (!d) return null;
    if (isBusy(d.st)) return 'busy';
    if (d.st === 'FAILED') return 'failed';
    if (d.st === 'DONE') return 'done';
    if (!d.st && d.due) return 'missed';
    return null;
  }
  if (isBusy(s.LAST_STATUS)) return 'busy';
  // Paused: no run is due, so an old FAILED / DONE is not "how today is going" - the job counts
  // under Paused only (ST-MJ-VERTICAL-ALL-GRID showed under Failing for a run 2 days before).
  if (!s.ENABLED) return null;
  const k = slotState(s)?.kind;
  if (k && k !== 'ran') return 'missed';
  if (s.LAST_STATUS === 'FAILED') return 'failed';
  if (s.LAST_STATUS === 'DONE') return 'done';
  return null;
}
const isMissed  = (s, day) => jobState(s, day) === 'missed';
const isDoneNow = (s, day) => jobState(s, day) === 'done';
const isFailing = (s, day) => jobState(s, day) === 'failed';
const isBusyOn  = (s, day) => jobState(s, day) === 'busy';

function fmtDur(ms) {
  if (ms === null || ms === undefined) return '—';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}
// ── Live progress (RUNNING rows only) ────────────────────────────────────────
// /dump-scheduler/runs decorates rows that still have an in-memory job with liveFiles / liveSkipped /
// liveTotal / liveStaged / liveCurrent. EVERY one of them is optional (older backend, or a row that
// outlived a restart), so each is coerced through liveNum and any missing piece falls back to today's
// render.
// Note Number(null) === 0, so a plain Number() would turn "absent" into a real zero — hence the
// explicit null/'' guard.
function liveNum(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// What a row's pill should SAY. A row the overlay calls queued is queued even if its DB STATUS
// still reads RUNNING (and vice-versa) — see isQueued. Non-queued rows pass straight through, so
// they render exactly as before.
const effStatus = (r) => (isQueued(r) ? 'QUEUED' : r?.STATUS);

// ── Which server ran it ──────────────────────────────────────────────────────
// The production server and a developer's localhost share ONE database, so DUMP_SCHEDULE_RUN mixes
// runs from both. Each row carries HOST_NAME (the server that did the work) and, for MANUAL runs,
// ORIGIN_HOST (the address the Run button was pressed on). IS_STALE marks a RUNNING/QUEUED row whose
// owner has stopped heartbeating — its process is gone, but only that server may clear it, so we say
// so rather than draw it as live work.
// Rows written before this feature have no HOST_NAME; they render as a muted dash.
function HostCell({ r, me }) {
  const host = r.HOST_NAME;
  if (!host) return <span className="text-gray-300">—</span>;
  const mine = host === me;
  return (
    <>
      <span
        className={`inline-block px-1.5 py-0.5 rounded font-medium ${mine ? 'bg-gray-100 text-gray-600' : 'bg-violet-50 text-violet-700'}`}
        title={mine ? 'Ran on the server you are connected to' : `Ran on ${host} — a different server sharing this database`}>
        {host}
      </span>
      {r.ORIGIN_HOST && r.ORIGIN_HOST !== host && (
        <span className="block text-[10px] text-gray-400" title="Address the Run button was pressed on">
          via {r.ORIGIN_HOST}
        </span>
      )}
      {r.IS_STALE === 1 && (
        <span className="block text-[10px] text-amber-600"
          title={`No heartbeat from ${host} for over 5 minutes — that service was probably restarted or stopped. Only ${host} can clear this row.`}>
          no heartbeat
        </span>
      )}
    </>
  );
}

// The single muted sub-line under a live row's name/pill. The backend already puts
// "queued — N dump(s) ahead" in liveCurrent, so prefer that verbatim; only synthesise the position
// when liveCurrent is absent (older backend, or the overlay hasn't arrived yet). One or the other —
// never both, or the queue position would be printed twice.
function liveLine(r) {
  if (r?.liveCurrent) return r.liveCurrent;
  const pos = liveNum(r?.liveQueuePos);
  return pos > 0 ? `${fmtNum(pos)} dump(s) ahead` : null;
}

// FILES cell for Recent Activity. A store-level D-Report sits 5–15 min in the Snowflake unload with
// no files on disk, so a bare "0" reads as stuck: during the unload we show the staged CSV count,
// and once the total is known (unload finished) we show N / TOTAL with a slim bar.
//
// The build is resume-aware: flushFromFile skips any output file already on disk, so liveFiles counts
// ONLY newly written files and liveSkipped counts the pre-existing ones. Completion is therefore
// (liveFiles + liveSkipped) / liveTotal — showing liveFiles alone made a re-run into a half-full
// folder look like it had thrown the finished stores away and restarted from zero. The split stays
// visible on a muted sub-line so "new" and "skipped" remain distinguishable.
function FilesCell({ r }) {
  // Queued: nothing written, no total known yet. ROWS_SYNCED would print a bare "0" (and a stale
  // liveTotal a "0 / N"), both of which read as "started and produced nothing" — show no number.
  if (isQueued(r)) return <span className="text-gray-400">—</span>;

  const running = r.STATUS === 'RUNNING';
  const files   = running ? liveNum(r.liveFiles) : null;
  const skipped = running ? liveNum(r.liveSkipped) : null;
  const total   = running ? liveNum(r.liveTotal) : null;
  const staged  = running ? liveNum(r.liveStaged) : null;

  // Unload phase (or no live data at all) — count as today, staged as a muted sub-line.
  if (!(total > 0)) {
    return (
      <>
        {fmtNum(files !== null ? files : r.ROWS_SYNCED)}
        {staged > 0 && <span className="block text-[10px] text-gray-400">{fmtNum(staged)} staged</span>}
      </>
    );
  }

  // Build phase — liveFiles is fresher than ROWS_SYNCED (which lags up to 20s).
  const written = files !== null ? files : (liveNum(r.ROWS_SYNCED) ?? 0);
  const reused  = skipped !== null ? skipped : 0;
  const done    = written + reused;
  const pct     = Math.max(0, Math.min(100, Math.round((done / total) * 100)));
  return (
    <>
      {fmtNum(done)} / {fmtNum(total)}
      <span className="block text-[10px] text-gray-400">{pct}%</span>
      {reused > 0 && (
        <span className="block text-[10px] text-gray-400">
          {fmtNum(written)} new · {fmtNum(reused)} skipped
        </span>
      )}
      <span className="block mt-0.5 h-1 w-16 rounded-full bg-gray-200 overflow-hidden">
        <span className="block h-full rounded-full bg-blue-500" style={{ width: `${pct}%` }} />
      </span>
    </>
  );
}

// WHO cell. A run has two possible names against it and they mean different things:
//
//   TRIGGERED_BY    the person who pressed Run now      (MANUAL only, db-scripts/339)
//   OWNER_USERNAME  whose schedule fired                (the only answer a cron run has)
//
// So a SCHEDULED row shows the owner — correctly, and still correctly after the schedule is handed
// to somebody else, because it is read live from the schedule rather than frozen into the run.
//
// The third case is a MANUAL run from BEFORE the column existed. Nothing anywhere records who
// clicked it, and quietly printing the owner would invent an answer, so it is shown greyed with the
// reason on hover — the column fills in properly from the next run onwards.
//
// "you" rather than your own login name, for the same reason the Owner column does it: the point is
// telling your runs apart from other people's at a glance.
function UserCell({ r, myName }) {
  const mine = (n) => !!myName && String(n || '').trim().toLowerCase() === myName.trim().toLowerCase();
  const chip = (n, title) => (mine(n)
    ? <span className="px-1.5 py-0.5 rounded bg-blue-50 text-blue-700 font-medium" title={title || n}>you</span>
    : <span className="text-gray-600" title={title}>{n}</span>);

  if (r.TRIGGERED_BY) return chip(r.TRIGGERED_BY, `${r.TRIGGERED_BY} pressed Run now`);

  const owner = r.OWNER_USERNAME;
  if (!owner) return <span className="text-gray-300">—</span>;
  if (r.TRIGGER_TYPE === 'MANUAL') {
    return (
      <span className="text-gray-400 italic"
        title={`No record of who pressed Run now — this run predates per-user run tracking. `
          + `"${owner}" owns the schedule.`}>
        {owner}?
      </span>
    );
  }
  return chip(owner, `Ran on ${mine(owner) ? 'your' : `${owner}'s`} schedule`);
}

/* The failure note on a run row. Clamped to two lines and CLICKABLE, because the messages the
   backend writes are now sentences rather than "fetch failed" — a real one names the endpoint, the
   HTTP status and the Snowflake error underneath, which does not fit two lines and is exactly the
   part you need. A title tooltip alone was not enough: it is unselectable, so the query id could
   not be copied out to look up in QUERY_HISTORY. */
function ErrorNote({ msg }) {
  const [open, setOpen] = useState(false);
  const long = String(msg).length > 150;
  return (
    <div
      role={long ? 'button' : undefined}
      tabIndex={long ? 0 : undefined}
      onClick={long ? () => setOpen(o => !o) : undefined}
      onKeyDown={long ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setOpen(o => !o); } } : undefined}
      title={open ? '' : msg}
      className={`mt-1 max-w-3xl rounded-md bg-red-50 px-2 py-1 text-[11px] text-red-600 `
        + `${open ? 'whitespace-pre-wrap break-words select-text' : 'line-clamp-2'} `
        + `${long ? 'cursor-pointer' : ''}`}
    >
      {msg}
      {long && !open && <span className="ml-1 font-medium underline">more</span>}
    </div>
  );
}

// DB datetime -> the 'YYYY-MM-DDTHH:mm' value a datetime-local input expects (local wall clock).
function toLocalInput(dt) {
  if (!dt) return '';
  const d = new Date(dt);
  if (isNaN(d)) return '';
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}
// Compact summary of a monthly schedule's period list, in FISCAL order: "APR-JUN" for a contiguous
// run, "APR-JUN, OCT" for gaps. Deliberately NOT summarizeWeeks (month values are text, and an
// alphabetical/numeric walk would mangle them).
function summarizeMonths(months) {
  const set = new Set((months || []).map(m => String(m).trim().toUpperCase()));
  const ix = FY_MONTHS.map((m, i) => (set.has(m) ? i : -1)).filter(i => i >= 0);
  if (!ix.length) return '—';
  const out = [];
  let lo = ix[0], prev = ix[0];
  for (let i = 1; i <= ix.length; i++) {
    if (ix[i] === prev + 1) { prev = ix[i]; continue; }
    out.push(lo === prev ? FY_MONTHS[lo] : `${FY_MONTHS[lo]}-${FY_MONTHS[prev]}`);
    lo = prev = ix[i];
  }
  return out.join(', ');
}
// Compact "16-18, 22" summary of a week array (keeps the schedules table readable for 39 weeks).
function summarizeWeeks(weeks) {
  const ws = [...new Set((weeks || []).map(Number).filter(Number.isFinite))].sort((a, b) => a - b);
  if (!ws.length) return '—';
  const out = [];
  let lo = ws[0], prev = ws[0];
  for (let i = 1; i <= ws.length; i++) {
    if (ws[i] === prev + 1) { prev = ws[i]; continue; }
    out.push(lo === prev ? `${lo}` : `${lo}-${prev}`);
    lo = prev = ws[i];
  }
  return out.join(', ');
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, parseInt(v, 10) || lo));
const hm = (t) => (t || '09:00').split(':').map(x => parseInt(x, 10) || 0);   // [h, m]

// Compile builder state → { cronExpr, startAt, endAt, runOnce, timeoutMin }.
// (Task-Scheduler-style: One time / interval / recurring + validity window + timeout.)
function buildTrigger(f) {
  const timeoutMin = f.timeoutMin ? clamp(f.timeoutMin, 1, 100000) : null;
  let startAt = f.startDate || null;
  let endAt   = f.endDate || null;
  let runOnce = false;
  let cronExpr = '';

  if (f.freq === 'once') {
    runOnce = true;
    const d = f.onceAt ? new Date(f.onceAt) : null;
    if (d && !isNaN(d)) {
      cronExpr = `${d.getMinutes()} ${d.getHours()} ${d.getDate()} ${d.getMonth() + 1} *`;
      startAt = f.onceAt;
      endAt = new Date(d.getTime() + 60000).toISOString();  // caps preview to one occurrence
    }
  } else if (f.freq === 'minutes') {
    cronExpr = `*/${clamp(f.everyN, 1, 59)} * * * *`;
  } else if (f.freq === 'hourly') {
    const n = clamp(f.everyN, 1, 23), mi = clamp(f.minute, 0, 59);
    cronExpr = n === 1 ? `${mi} * * * *` : `${mi} */${n} * * *`;
  } else if (f.freq === 'daily') {
    const [h, m] = hm(f.time); cronExpr = `${m} ${h} * * *`;
  } else if (f.freq === 'weekly') {
    const [h, m] = hm(f.time);
    cronExpr = `${m} ${h} * * ${(f.days?.length ? [...f.days].sort((a, b) => a - b) : [1]).join(',')}`;
  } else if (f.freq === 'monthly') {
    const [h, m] = hm(f.time); cronExpr = `${m} ${h} ${clamp(f.dom, 1, 31)} * *`;
  } else if (f.freq === 'advanced') {
    cronExpr = (f.rawCron || '').trim();
  }
  return { cronExpr, startAt, endAt, runOnce, timeoutMin };
}

// Best-effort human summary of a cron expression (falls back to raw).
function describeCron(expr, runOnce) {
  if (!expr) return '—';
  const p = expr.trim().split(/\s+/);
  if (p.length !== 5) return expr;
  const [mi, ho, dom, , dow] = p;
  const at = (h, m) => `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  if (runOnce) return `Once at ${at(ho, mi)}`;
  const everyMin = /^\*\/(\d+)$/.exec(mi);
  if (everyMin && ho === '*' && dom === '*' && dow === '*') return `Every ${everyMin[1]} min`;
  const everyHr = /^\*\/(\d+)$/.exec(ho);
  if (everyHr && dom === '*' && dow === '*') return `Every ${everyHr[1]} h at :${String(mi).padStart(2, '0')}`;
  if (ho === '*' && dom === '*' && dow === '*') return mi === '*' ? 'Every minute' : `Hourly at :${String(mi).padStart(2, '0')}`;
  if (dom === '*' && dow === '*' && /^\d+$/.test(ho)) return `Daily at ${at(ho, mi)}`;
  if (dom === '*' && dow !== '*' && /^\d+$/.test(ho)) {
    const days = dow.split(',').map(d => DOW[+d] ?? d).join(', ');
    return `Weekly (${days}) at ${at(ho, mi)}`;
  }
  if (dow === '*' && /^\d+$/.test(dom) && /^\d+$/.test(ho)) return `Monthly on day ${dom} at ${at(ho, mi)}`;
  return expr;
}

// Inverse of buildTrigger for the common shapes → pre-fills the friendly Frequency/time on edit.
// Anything non-standard falls back to Advanced with the exact cron (lossless).
function parseCronToForm(expr) {
  const parts = String(expr || '').trim().split(/\s+/);
  if (parts.length !== 5) return { freq: 'advanced', rawCron: expr };
  const [mi, ho, dom, mon, dow] = parts;
  const pad = n => String(n).padStart(2, '0');
  const tm = (h, m) => `${pad(+h)}:${pad(+m)}`;
  let m;
  if ((m = /^\*\/(\d+)$/.exec(mi)) && ho === '*' && dom === '*' && mon === '*' && dow === '*')
    return { freq: 'minutes', everyN: +m[1] };
  if (/^\d+$/.test(mi) && (m = /^\*\/(\d+)$/.exec(ho)) && dom === '*' && mon === '*' && dow === '*')
    return { freq: 'hourly', everyN: +m[1], minute: +mi };
  if (/^\d+$/.test(mi) && ho === '*' && dom === '*' && mon === '*' && dow === '*')
    return { freq: 'hourly', everyN: 1, minute: +mi };
  if (/^\d+$/.test(mi) && /^\d+$/.test(ho) && dom === '*' && mon === '*' && dow === '*')
    return { freq: 'daily', time: tm(ho, mi) };
  if (/^\d+$/.test(mi) && /^\d+$/.test(ho) && dom === '*' && mon === '*' && dow !== '*')
    return { freq: 'weekly', time: tm(ho, mi), days: dow.split(',').map(Number).filter(n => !isNaN(n)) };
  if (/^\d+$/.test(mi) && /^\d+$/.test(ho) && /^\d+$/.test(dom) && mon === '*' && dow === '*')
    return { freq: 'monthly', time: tm(ho, mi), dom: +dom };
  return { freq: 'advanced', rawCron: expr };
}

const emptyForm = () => ({
  id: null, name: '', fileName: '', viewKind: DEFAULT_VIEW_KIND, freq: 'daily', time: '06:30', minute: 0,
  days: [1], dom: 1, everyN: 5, onceAt: '', startDate: '', endDate: '', timeoutMin: '',
  rawCron: '', timezone: DEFAULT_TZ, enabled: true, description: '',
  // The folder the list files this job under (DUMP_SCHEDULE.FOLDER); '' = Unfiled.
  folder: '',
  // The one server that fires this job on its cron (DUMP_SCHEDULE.RUN_HOST); '' = any server.
  runHost: '',
  // Display-only: name of the schedule this form was duplicated from (titles the modal).
  // Never sent to the API — handleSave builds the body field by field.
  copiedFrom: null,
  // Role names this schedule is additionally SHARED with. Empty = nobody beyond
  // its owner and the administrators.
  allowedRoles: [],
  // Who else sees it (db-scripts/584) — the OWNER's choice: 'private' | 'users' | 'roles' | 'everyone'.
  visibility: 'private',
  // visibility 'users': [{ username, access: 'view' | 'edit' }]
  sharedUsers: [],
  // visibility 'everyone': what everybody may do with it.
  everyoneAccess: 'view',
  // The caller's access to the row being edited ('owner' | 'edit' | 'view'); a new one is theirs.
  myAccess: 'owner',
  // Whose schedule this is. Only an administrator can change it — for everybody
  // else the server ignores what is sent and keeps the existing owner (a new
  // schedule is theirs). '' means deliberately unassigned: administrators only.
  owner: '',
  // source: roll-up views only — 'table' reads the roll-up's generated table, 'live' re-aggregates.
  // weeks / months: the period picker writes ONE of them depending on the view (see MONTH_VIEWS);
  // handleSave strips the one that doesn't apply so CONFIG_JSON never carries both.
  config: { fy: '', weeks: [], months: [], levels: [], formats: ['raw'], weekSplit: false, parallel: '', base: '', filters: {}, source: 'table' },
});

// Multi-select checkbox dropdown (search + All/Clear + a from–to range adder for weeks).
// `options` is [{value,label}]; `selected`/`onChange` use arrays of value strings.
function MultiCheckDropdown({ options, selected, onChange, placeholder, showRange = false }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const ref = useRef(null);
  useEffect(() => {
    const h = e => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, []);
  const sel = new Set((selected || []).map(String));
  const toggle = v => { const n = new Set(sel); n.has(String(v)) ? n.delete(String(v)) : n.add(String(v)); onChange([...n]); };
  const shown = q ? options.filter(o => o.label.toLowerCase().includes(q.trim().toLowerCase())) : options;
  const addRange = () => {
    const a = parseInt(from, 10), b = parseInt(to, 10);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return;
    const lo = Math.min(a, b), hi = Math.max(a, b);
    const n = new Set(sel);
    options.forEach(o => { const v = parseInt(o.value, 10); if (Number.isFinite(v) && v >= lo && v <= hi) n.add(String(o.value)); });
    onChange([...n]); setFrom(''); setTo('');
  };
  const summary = selected?.length
    ? (selected.length <= 2
        ? selected.map(v => options.find(o => String(o.value) === String(v))?.label || v).join(', ')
        : `${selected.length} selected`)
    : (placeholder || 'Select…');
  return (
    <div className="relative" ref={ref}>
      <button type="button" onClick={() => setOpen(v => !v)}
        className="w-full flex items-center justify-between gap-2 border border-gray-300 rounded-lg px-3 py-1.5 text-sm bg-white hover:bg-gray-50">
        <span className="truncate text-left">{summary}</span>
        <ChevronDown size={14} className={`shrink-0 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <div className="absolute z-50 top-full mt-1 left-0 w-full min-w-[16rem] bg-white border border-gray-200 rounded-xl shadow-2xl p-2">
          <div className="flex items-center gap-1.5 mb-1.5 px-2 border border-gray-200 rounded-md">
            <Search size={12} className="text-gray-400 shrink-0" />
            <input autoFocus value={q} onChange={e => setQ(e.target.value)} placeholder="Search…"
              className="flex-1 min-w-0 text-xs py-1.5 bg-transparent focus:outline-none" />
          </div>
          {showRange && (
            <div className="flex items-center gap-1 mb-1.5">
              <input value={from} onChange={e => setFrom(e.target.value)} placeholder="from"
                className="w-14 text-xs border border-gray-200 rounded px-1.5 py-1 focus:outline-none" />
              <span className="text-xs text-gray-400">–</span>
              <input value={to} onChange={e => setTo(e.target.value)} placeholder="to"
                className="w-14 text-xs border border-gray-200 rounded px-1.5 py-1 focus:outline-none" />
              <button type="button" onClick={addRange}
                className="text-[11px] px-2 py-1 rounded bg-sky-600 text-white hover:bg-sky-700">Add range</button>
            </div>
          )}
          <div className="flex justify-between pb-1.5 mb-1 border-b border-gray-100 text-[11px]">
            <button type="button" onClick={() => onChange([...new Set([...(selected || []), ...shown.map(o => String(o.value))])])}
              className="text-sky-600 hover:underline">{q ? `Select shown (${shown.length})` : 'All'}</button>
            <button type="button" onClick={() => onChange([])} className="text-gray-500 hover:underline">Clear</button>
          </div>
          <div className="max-h-52 overflow-y-auto space-y-0.5">
            {shown.length === 0 ? <div className="text-[11px] text-gray-400 py-1 text-center">no matches</div>
              : shown.map(o => (
                <label key={o.value} className="flex items-center gap-2 text-xs px-1 py-0.5 hover:bg-gray-50 rounded cursor-pointer">
                  <input type="checkbox" checked={sel.has(String(o.value))} onChange={() => toggle(o.value)} className="accent-sky-600 shrink-0" />
                  <span className="truncate">{o.label}</span>
                </label>
              ))}
          </div>
        </div>
      )}
    </div>
  );
}

export default function DumpScheduler() {
  const [schedules, setSchedules] = useState([]);
  const [modalOpen, setModalOpen] = useState(false);
  const [form, setForm]           = useState(emptyForm());
  const [saving, setSaving]       = useState(false);
  const [preview, setPreview]     = useState([]);
  const [fys, setFys]             = useState([]);
  const [levelOpts, setLevelOpts] = useState([]);
  const [filterOpts, setFilterOpts] = useState({}); // filterKey -> [{value,label}] for Optional Filters
  // Gandola Report's filter values: its OWN params, not /sf-gandola's - its RDC codes come from a
  // different store master (DW01, not CO), so the D-Report lists would offer values it cannot match.
  const [grFilterOpts, setGrFilterOpts] = useState(null);
  // First load has landed. Without it the table renders its "No schedules you can see" empty state
  // during the very first fetch, so the page opens by telling you there is nothing here and then
  // filling in — the one message that reads as a permissions problem rather than a spinner.
  const [loaded, setLoaded]       = useState(false);
  // Client-side narrowing of the list already fetched: a name/owner/kind search and a status chip.
  // Deliberately NOT a server round trip — the list is a few dozen rows that the live poll already
  // refreshes every 4s, and a query parameter would make every keystroke race that poll.
  const [q, setQ]                 = useState('');
  // Day tabs: '' = Today (live), else a past day 'YYYY-MM-DD' read from /dump-scheduler/day-status.
  const [dayKey, setDayKey] = useState('');
  const [dayData, setDayData] = useState({ days: [], status: {} });
  const dayCtx = useMemo(() => {
    if (!dayKey) return null;
    const by = {};
    for (const [id, per] of Object.entries(dayData.status || {})) if (per[dayKey]) by[id] = per[dayKey];
    return { key: dayKey, by };
  }, [dayKey, dayData]);
  const [statusFilter, setStatusFilter] = useState('all');   // all | failed | busy | paused
  // How the list is grouped and sorted, and which groups are folded - remembered per viewer.
  const [groupBy, setGroupBy]     = useState(() => {
    const g = readPrefs().groupBy; return GROUP_MODES.some(m => m.value === g) ? g : 'type';
  });
  const [sortBy, setSortBy]       = useState(() => {
    const s = readPrefs().sortBy; return SORT_MODES.some(m => m.value === s) ? s : 'name';
  });
  const [collapsed, setCollapsed] = useState(() => readPrefs().collapsed || {});  // { mode: [groupKey] }
  // Second level inside each group: the Store / DC / RDC level. On by default.
  const [subGrain, setSubGrain]   = useState(() => readPrefs().subGrain !== false);
  // The rail's pick: one group of the current mode, or null for all of them.
  const [railGroup, setRailGroup] = useState(null);
  // Ticked rows, for Move to folder.
  const [selected, setSelected]   = useState(() => new Set());
  const [moveTo, setMoveTo]       = useState('');
  const [moving, setMoving]       = useState(false);
  const [expanded, setExpanded]   = useState(null);  // scheduleId whose runs are shown
  const [runs, setRuns]           = useState([]);
  const [activity, setActivity]   = useState([]);    // global recent runs (log)
  // Host name of the planning-service that is answering us. Run rows from the OTHER server (same DB,
  // different machine) are labelled against it — see HostCell.
  const [me, setMe]               = useState('');
  /**
   * What this caller may do here, answered by the server (GET /instance) rather
   * than derived from permission strings in the browser.
   *
   * Every endpoint on this page used to sit behind one permission — data_ops:sync,
   * which also fires every reference-data sync in the app — so there was no way
   * to give somebody the scheduler without giving them all of that, and no way
   * to grant a read-only view. The rights are now dump_sched:view / :sync /
   * :manage / :delete (db-scripts/322), and asking the server keeps the buttons
   * and the endpoints from ever disagreeing about which is which.
   *
   * Optimistic default: a service that predates this returns no capability
   * block, and the buttons stay live exactly as they were.
   */
  const [can, setCan]             = useState({ run: true, manage: true, delete: true, anyRole: false, anyOwner: false });
  const [myRoles, setMyRoles]     = useState([]);
  const [allRoles, setAllRoles]   = useState([]);
  // Who is looking. Used to mark your own rows in the Owner column and to own a
  // duplicate you make of somebody else's schedule.
  const [myName, setMyName]       = useState('');
  // Owner-picker options. Empty for anyone who is not an administrator — the
  // endpoint answers [] rather than 403, so there is nothing to branch on here.
  const [users, setUsers]         = useState([]);
  /**
   * The administrator's scope selector: 'all' | 'mine' | a username.
   *
   * Only administrators see it, because it is the only case where it can change
   * anything: everybody else is already shown their own schedules and the ones
   * shared with their roles, and the server would ignore the parameter anyway.
   */
  const [scope, setScope]         = useState('all');
  const pollRef = useRef(null);
  // Read through a ref so loadSchedules keeps a stable identity. It is a dependency
  // of the mount effect and of the live poll, and rebuilding it on every scope
  // change would re-run both — re-fetching the FY, level and filter option lists
  // each time somebody flipped the selector.
  const scopeRef = useRef(scope);
  scopeRef.current = scope;

  const loadSchedules = useCallback(async () => {
    try {
      const s = scopeRef.current;
      const res = await getDumpSchedules(s === 'all' ? undefined : s);
      setSchedules(res.data);
      return res.data;
    }
    catch (_) { return []; }
    finally { setLoaded(true); }
  }, []);

  // Recent Activity follows the SAME scope selector as the table above it: switching to "My jobs"
  // and being handed everybody's runs underneath would make the selector a half-truth. Read through
  // scopeRef for the same reason loadSchedules does — it is a dependency of the mount effect and of
  // the live poll, and a new identity per scope change would re-run both.
  const loadActivity = useCallback(async () => {
    const sc = scopeRef.current;
    try { setActivity((await getDumpRecentRuns(30, sc === 'all' ? undefined : sc)).data); } catch (_) {}
  }, []);

  const loadDays = useCallback(async () => {
    const sc = scopeRef.current;
    try { setDayData((await getDumpDayStatus(7, sc === 'all' ? undefined : sc)).data || { days: [], status: {} }); } catch (_) {}
  }, []);
  useEffect(() => { loadDays(); }, [scope, dayKey, loadDays]);

  // Re-list when the administrator switches whose jobs they are looking at.
  useEffect(() => { loadSchedules(); loadActivity(); }, [scope, loadSchedules, loadActivity]);

  useEffect(() => {
    loadSchedules();
    loadActivity();
    getDumpInstance().then(r => {
      setMe(r.data?.host || '');
      if (r.data?.can) setCan(r.data.can);
      setMyRoles(Array.isArray(r.data?.roles) ? r.data.roles : []);
      setMyName(r.data?.username || '');
    }).catch(() => setMe(''));
    // Owner picker options. Resolves to [] for anyone who is not an administrator,
    // which is exactly the set of people who have no Owner picker.
    getDumpUsers().then(setUsers).catch(() => setUsers([]));
    // Role names for the "Visible to" picker. Only an administrator can read
    // /admin/roles, so anyone else just gets their own roles to choose from —
    // enough, since they may not assign a schedule to a role they lack anyway.
    getAdminRoleNames().then(setAllRoles).catch(() => setAllRoles([]));
    getDumpFys().then(r => setFys(Array.isArray(r.data) ? r.data : [])).catch(() => {});
    // Level options come from the SAME dynamic source the D-Report page uses, so the two toolbars
    // always agree. They serve the D-Monthly views too: /sf-monthly/report-split-levels literally
    // returns the D-Weekly list (both enumerate the same ST_MASTER / PRODUCT_MASTER).
    // PM: (Product Master) levels are excluded — the COPY-unload path rejects them
    // with HTTP 400, so a schedule built on one would fail every night.
    getSfReportSplitLevels()
      .then(r => {
        const list = (r.data?.levels || []).filter(l => !String(l.key).startsWith('PM:'));
        setLevelOpts(list.map(l => ({ value: l.key, label: l.group && l.group !== 'Common' ? `${l.label} (${l.group})` : l.label })));
      })
      .catch(() => setLevelOpts([]));
    // Optional-filter value lists — the SAME /sf-gandola/params the D-Report page fills its
    // Optional Filters from, so the two offer identical choices. Reused for the D-Monthly views as
    // well: /sf-monthly/params draws its store/category/hierarchy lists from the same D_WEEKLY_*
    // masters, so the VALUES are identical (only its period list differs, and that is not used here).
    // Non-fatal: on failure the filter section just shows empty dropdowns.
    getSfGandolaParams()
      .then(r => {
        const p = r.data || {};
        const opts = {};
        for (const f of FILTER_DEFS) {
          const list = Array.isArray(p[f.src]) ? p[f.src] : [];
          opts[f.key] = f.obj
            ? list.map(o => ({ value: String(o.cd), label: o.nm ? `${o.cd} — ${o.nm}` : String(o.cd) }))
            : list.map(v => ({ value: String(v), label: String(v) }));
        }
        opts._trees = [p.storeTree, p.productTree].filter(Boolean);   // for the two-way cascade
        setFilterOpts(opts);
      })
      .catch(() => setFilterOpts({}));
    getSpLiveReportParams()
      .then(r => {
        const p = r.data || {};
        const opts = {};
        for (const f of FILTER_DEFS) {
          const list = Array.isArray(p[f.src]) ? p[f.src] : [];
          opts[f.key] = f.obj
            ? list.map(o => ({ value: String(o.cd), label: o.nm ? `${o.cd} — ${o.nm}` : String(o.cd) }))
            : list.map(v => ({ value: String(v), label: String(v) }));
        }
        opts._trees = [p.storeTree, p.productTree].filter(Boolean);   // for the two-way cascade
        setGrFilterOpts(opts);
      })
      .catch(() => setGrFilterOpts({}));
  }, [loadSchedules, loadActivity]);

  // Poll while anything is RUNNING or QUEUED (a scheduled run, a manual run, or an open run list).
  // QUEUED counts: a waiting dump changes state without any help from this page, so stopping the
  // interval there would freeze the UI on "queued" and never show it start.
  useEffect(() => {
    const anyRunning = schedules.some(s => isBusy(s.LAST_STATUS))
      || runs.some(r => isBusy(r.STATUS) || isQueued(r))
      || activity.some(r => isBusy(r.STATUS) || isQueued(r));
    clearInterval(pollRef.current);
    if (anyRunning) {
      pollRef.current = setInterval(async () => {
        await loadSchedules();
        await loadActivity();
        if (expanded != null) {
          try { setRuns((await getDumpScheduleRuns(expanded)).data); } catch (_) {}
        }
      }, 4000);
    }
    return () => clearInterval(pollRef.current);
  }, [schedules, runs, activity, expanded, loadSchedules, loadActivity]);

  // Live "next 5 runs" preview as the builder changes.
  useEffect(() => {
    if (!modalOpen) return;
    const { cronExpr, startAt, endAt } = buildTrigger(form);
    if (!cronExpr) { setPreview([]); return; }
    const t = setTimeout(() => {
      previewDumpSchedule({ cronExpr, timezone: form.timezone, startAt, endAt })
        .then(r => setPreview(r.data.next || [])).catch(() => setPreview([]));
    }, 300);
    return () => clearTimeout(t);
  }, [form, modalOpen]);

  // Seed FY with a real value once the options load. A required <select> renders no empty option, so
  // the browser DISPLAYS options[0] while form.config.fy stays '' → the value looks chosen but never
  // reaches the backend, which then rejects with "Financial Year is required". Seeding commits the
  // shown default. New forms only (openEdit pre-fills fy, so this is skipped).
  useEffect(() => {
    if (!fys.length) return;
    setForm(f => (f.config.fy ? f : { ...f, config: { ...f.config, fy: fys[0] } }));
  }, [fys]);

  // A new schedule is yours. That is what the server does for everybody anyway;
  // seeding it here is so an administrator's Owner dropdown opens on their own
  // name instead of "unassigned", which would quietly create a job nobody but
  // administrators can see.
  const openCreate = () => { setForm({ ...emptyForm(), owner: myName || '' }); setPreview([]); setModalOpen(true); };
  // "<name> (copy)", or "(copy 2)", "(copy 3)"... so a second duplicate of the same row doesn't
  // collide. NAME has no unique constraint in DUMP_SCHEDULE, so two identical names would be
  // accepted and then be impossible to tell apart in this table or in Recent Activity.
  const copyName = (base) => {
    const taken = new Set(schedules.map(x => String(x.NAME || '').trim().toLowerCase()));
    const stem = String(base || '').trim().replace(/\s*\(copy(?:\s+\d+)?\)$/i, '');
    let name = `${stem} (copy)`;
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${stem} (copy ${n})`;
    return name.slice(0, 150);   // NAME is NVARCHAR(150)
  };
  // asCopy: same form, but with no id — Save then POSTs a NEW schedule instead of PUTting this one.
  const openEdit = (s, asCopy = false) => {
    // Pre-fill the friendly Frequency + time from the stored cron (falls back to Advanced for
    // non-standard crons), plus the validity window / timeout, so editing shows the real schedule.
    let config = {};
    try { config = s.CONFIG_JSON ? JSON.parse(s.CONFIG_JSON) : {}; } catch (_) {}
    const trig = s.RUN_ONCE
      ? { freq: 'once', onceAt: toLocalInput(s.START_AT) }
      : parseCronToForm(s.CRON_EXPR);
    setForm({
      ...emptyForm(),
      ...trig,                       // freq + time/days/dom/everyN/minute/onceAt
      rawCron: s.CRON_EXPR,          // keep exact cron for the Advanced fallback
      id: asCopy ? null : s.ID,
      copiedFrom: asCopy ? s.NAME : null,
      // A duplicate keeps the original's audience: copying a Planogram job and
      // silently making it visible to everyone would be the wrong default.
      allowedRoles: String(s.ALLOWED_ROLES || '').split(',').map(x => x.trim()).filter(Boolean),
      visibility: s.VISIBILITY || (String(s.ALLOWED_ROLES || '').trim() ? 'roles' : 'private'),
      sharedUsers: Array.isArray(s.SHARED_USERS)
        ? s.SHARED_USERS.map(x => ({ username: x.username, access: x.access === 'edit' ? 'edit' : 'view' }))
        : [],
      everyoneAccess: s.EVERYONE_ACCESS === 'edit' ? 'edit' : 'view',
      // A copy is the copier's own job; an edit carries the access the server reported.
      myAccess: asCopy ? 'owner' : (s.MY_ACCESS || 'owner'),
      // A DUPLICATE belongs to whoever made the copy, not to the original owner:
      // cloning somebody's job is how you make your own version of it, and
      // handing them a second nightly dump they never asked for is not. An EDIT
      // keeps the owner it has — only an administrator's picker changes that.
      owner: asCopy ? (myName || '') : (s.OWNER_USERNAME || ''),
      name: asCopy ? copyName(s.NAME) : s.NAME,
      // Optional output file name (CONFIG_JSON.fileName); blank = files are named after the schedule.
      fileName: config.fileName || '',
      viewKind: s.VIEW_KIND || 'plan',
      timezone: s.TIMEZONE || DEFAULT_TZ,
      // A copy lands PAUSED: it carries the original's cron, so enabling it blind would fire two
      // identical dumps at the same minute (the second one skipped as "already running"). The
      // Enabled toggle is right there in the modal once the name/period have been changed.
      enabled: asCopy ? false : !!s.ENABLED,
      description: s.DESCRIPTION || '',
      // A duplicate lands in the same folder as the original - it is usually a sibling job.
      folder: s.FOLDER || '',
      runHost: s.RUN_HOST || '',
      config: {
        /* SPREAD FIRST, then normalise the shared keys. This used to be a plain WHITELIST, which
           meant every kind-specific field fell off on Edit and Duplicate: a MIS schedule lost its
           `slug` and `dateRule`, a Sub-Level one its `sublevel`, the health check its `days`. The
           next Save then sent a config missing the one field that kind requires, so the server
           refused it ("Pick a saved MIS report") - and a Duplicate looked saved while pointing at
           nothing. Kinds are added to this page regularly; a whitelist has to be extended on every
           one of them and quietly breaks Edit until somebody notices. */
        ...config,
        fy: config.fy || '',
        calMonth: config.calMonth || 'CURRENT',
        weeks: (config.weeks || []).map(String),
        // Array-guarded: a PO Variant load saved by the first build stored its window as a NUMBER here.
        months: (Array.isArray(config.months) ? config.months : []).map(m => String(m).toUpperCase()),
        ...(s.VIEW_KIND === 'mis_var_po_load'
          ? { monthsBack: config.monthsBack ?? (typeof config.months === 'number' ? config.months : 12) } : {}),
        ...(s.VIEW_KIND === 'mis_month_stock_load' ? { monthsBack: config.monthsBack ?? 1 } : {}),
        ...(s.VIEW_KIND === 'aks_day_var_ref_load' ? { daysBack: config.daysBack ?? 1, runType: config.runType || 'ACT_SALE' } : {}),
        ...(s.VIEW_KIND === 'aks_ajay_pipeline' ? { monthCount: config.monthCount ?? 5, ajayLevels: Array.isArray(config.levels) ? config.levels : [] } : {}),
        ...(s.VIEW_KIND === 'mis_cc_rebuild' ? { waitMinutes: config.waitMinutes ?? 180 } : {}),
        ...(s.VIEW_KIND === 'mis_freshness_check'
          ? { emailTo: config.emailTo || '', emailCc: config.emailCc || '', onlyProblems: !!config.onlyProblems, failOnProblems: config.failOnProblems !== false } : {}),
        ...(s.VIEW_KIND === 'aks_open_stock_load' || s.VIEW_KIND === 'aks_auto_sale_daily' ? { waitMinutes: config.waitMinutes ?? 30 } : {}),
        ...(s.VIEW_KIND === 'aks_day_ref_load' ? { daysBack: config.daysBack ?? 10 } : {}),
        levels: config.levels || [],
        formats: config.formats || ['raw'],
        weekSplit: !!config.weekSplit,
        parallel: config.parallel ?? '',
        base: config.base || '',
        filters: config.filters && typeof config.filters === 'object' ? config.filters : {},
        source: config.source === 'live' ? 'live' : 'table',
      },
      startDate: toLocalInput(s.START_AT), endDate: toLocalInput(s.END_AT),
      timeoutMin: s.TIMEOUT_MIN || '',
    });
    setModalOpen(true);
  };

  // Login names are compared case-insensitively, the same way the server does —
  // auth lowercases them at login, but CREATED_BY (which seeded OWNER_USERNAME)
  // kept whatever casing the token carried.
  const isMine = (s) =>
    !!myName && String(s.OWNER_USERNAME || '').trim().toLowerCase() === myName.trim().toLowerCase();
  /** Roles this schedule is shared with, beyond its owner. */
  const ownerRoles = (s) =>
    String(s.ALLOWED_ROLES || '').split(',').map(x => x.trim()).filter(Boolean);
  /* The caller's access to ONE schedule (MY_ACCESS from the server: 'owner' | 'edit' | 'view').
     A server from before db-scripts/584 sends none — that was full access to anything listed. */
  const ACC_RANK = { view: 1, edit: 2, owner: 3 };
  const rowCan = (s, need) => (ACC_RANK[s.MY_ACCESS || 'owner'] || 0) >= ACC_RANK[need];
  const VIEW_ONLY_TIP = (s) => `Shared with you to view only — ask ${s.OWNER_USERNAME || 'the owner'} for edit access.`;
  const OWNER_ONLY_TIP = (s) => `Only the owner (${s.OWNER_USERNAME || 'unassigned'}) or an administrator can delete this.`;
  /** Who else sees a schedule, as the short line under its owner ('' = private). */
  const visOf = (s) => s.VISIBILITY || (ownerRoles(s).length ? 'roles' : 'private');
  const sharedUsersOf = (s) => (Array.isArray(s.SHARED_USERS) ? s.SHARED_USERS : []);
  const sharingLine = (s) => {
    switch (visOf(s)) {
      case 'roles':    return ownerRoles(s).length ? `+${ownerRoles(s).join(', ')}` : '';
      case 'users': {
        const n = sharedUsersOf(s).length;
        return n ? `+${n} user${n === 1 ? '' : 's'}` : '';
      }
      case 'everyone': return s.EVERYONE_ACCESS === 'edit' ? 'everyone · can edit' : 'everyone · view';
      default:         return '';
    }
  };
  const sharingTitle = (s) => {
    switch (visOf(s)) {
      case 'roles':    return `Shared with roles (can run & edit): ${ownerRoles(s).join(', ')}`;
      case 'users':    return `Shared with: ${sharedUsersOf(s)
        .map(x => `${x.username} (${x.access === 'edit' ? 'run & edit' : 'view'})`).join(', ')}`;
      case 'everyone': return `Visible to everyone who can open the Dump Scheduler (${
        s.EVERYONE_ACCESS === 'edit' ? 'can run & edit' : 'view only'})`;
      default:         return '';
    }
  };

  const setCfg = (key, val) => setForm(f => ({ ...f, config: { ...f.config, [key]: val } }));
  const setFilter = (key, vals) => setForm(f => {
    const next = { ...(f.config.filters || {}) };
    if (vals && vals.length) next[key] = vals; else delete next[key];   // empty → absent, not []
    return { ...f, config: { ...f.config, filters: next } };
  });
  /* The same thing for the Bin Wise dump, which narrows on the bin table's own columns and stores
     them under `colFilters` - the shape ml-engine's /sf-bin-report expects, and a different key
     from `filters` on purpose: the two vocabularies share no column, so one map holding both would
     send store-report keys to a bin query and bin keys to a store report. */
  const setColFilter = (key, vals) => setForm(f => {
    const next = { ...(f.config.colFilters || {}) };
    if (vals && vals.length) next[key] = vals; else delete next[key];   // empty → absent, not []
    return { ...f, config: { ...f.config, colFilters: next } };
  });

  // Picked values of the CURRENT levels only; an untouched level means all values.
  const levelValuesOf = (cfg, levels) => Object.fromEntries((levels || [])
    .map(l => [l, (cfg.levelValues || {})[l] || []]).filter(([, v]) => v.length));
  const handleSave = async () => {
    const { cronExpr, startAt, endAt, runOnce, timeoutMin } = buildTrigger(form);
    if (!form.name.trim()) return toast.error('Enter a name');
    if (!cronExpr) return toast.error(form.freq === 'once' ? 'Pick a date & time' : 'Set a schedule');
    // Sharing checks only matter to whoever may change sharing; the server keeps it for anyone else.
    if ((form.myAccess || 'owner') === 'owner' || can.anyOwner) {
      if (form.visibility === 'users' && !(form.sharedUsers || []).length) {
        return toast.error('Add at least one user to share with, or choose Private');
      }
      if (form.visibility === 'roles' && !(form.allowedRoles || []).length) {
        return toast.error('Pick at least one role to share with, or choose Private');
      }
    }
    /* Which of the seven is the ONE field an SCM schedule cannot be saved without, and the server
       refuses it by name anyway — caught here so the message arrives beside the empty picker rather
       than as a toast after a round trip. */
    if (form.viewKind === INV_VIEW && !misSlugsOf(form.config).length) {
      return toast.error('Pick which Inventory report(s) this schedule dumps');
    }
    if (form.viewKind === INV_VIEW && misSlugsOf(form.config).length > 1) {
      const bad = sheetsProblem(sheetsOf(form.config, invReports));
      if (bad) return toast.error(bad);
    }
    if (form.viewKind === MIS_VIEW && !misSlugsOf(form.config).length) {
      return toast.error('Pick at least one MIS report');
    }
    if (form.viewKind === MIS_VIEW && misSlugsOf(form.config).length > 1) {
      const bad = sheetsProblem(sheetsOf(form.config, misReports));
      if (bad) return toast.error(bad);
    }
    if (VPO_VIEWS.has(form.viewKind) && !(form.config.reportSlug || '').trim()) {
      return toast.error(`Pick which ${form.viewKind === VAR_PO_RPT_VIEW ? 'PO Variant' : 'PO Pending'} report this schedule dumps`);
    }
    if (form.viewKind === SCM_VIEW && !(form.config.report || '').trim()) {
      return toast.error('Pick which SCM report this schedule dumps');
    }
    setSaving(true);
    // Send exactly ONE period key. The form holds both arrays (so switching view keeps whatever was
    // typed), but a monthly schedule must never carry `weeks` — ml-engine's /sf-monthly rejects a
    // week number with HTTP 400, so an ambiguous config is a nightly failure waiting to happen.
    const { weeks, months, ...restCfg } = form.config;
    // The KPI load takes NEITHER period key — its scope is one calendar month (or CURRENT / ALL),
    // and sending levels/formats/base would store fields that cannot do anything.
    const config = KPI_LOAD_VIEWS.has(form.viewKind)
      ? { fy: restCfg.fy, calMonth: restCfg.calMonth || 'CURRENT' }
      // The MIS dump takes NEITHER period key and no FY: its scope is a date rule plus which
      // report. Sending levels/formats/weeks would store fields that cannot do anything.
      : form.viewKind === MIS_LOAD_VIEW
        ? { dateRule: restCfg.dateRule || 'yesterday', stores: restCfg.stores || [] }
      // The narrowest config in this form: one number, the trailing window to score. No date rule,
      // because the check always ends at yesterday - today is still being billed and is expected
      // to be short, so including it would fail every run by design.
      : form.viewKind === MIS_HEALTH_VIEW
        ? { days: Math.max(2, Math.min(parseInt(restCfg.days, 10) || 7, 90)) }
      : form.viewKind === FRESH_VIEW
        ? { emailTo: String(restCfg.emailTo || '').trim(), emailCc: String(restCfg.emailCc || '').trim(), onlyProblems: !!restCfg.onlyProblems,
            failOnProblems: restCfg.failOnProblems !== false }
      : form.viewKind === VAR_PO_LOAD_VIEW
        ? { monthsBack: Math.max(1, Math.min(parseInt(restCfg.monthsBack, 10) || 12, 26)) }
      : form.viewKind === MONTH_STK_LOAD_VIEW
        ? { monthsBack: Math.max(0, Math.min(parseInt(restCfg.monthsBack ?? 1, 10) || 0, 18)) }
      : form.viewKind === DAY_VAR_REF_LOAD_VIEW
        ? { daysBack: Math.max(1, Math.min(parseInt(restCfg.daysBack ?? 1, 10) || 1, 31)), runType: restCfg.runType || 'ACT_SALE' }
      : form.viewKind === AJAY_PIPE_VIEW
        ? { monthCount: Math.max(1, Math.min(parseInt(restCfg.monthCount ?? 5, 10) || 5, 13)), levels: Array.isArray(restCfg.ajayLevels) ? restCfg.ajayLevels : [] }
      : form.viewKind === CC_REBUILD_VIEW
        ? { waitMinutes: Math.max(0, Math.min(parseInt(restCfg.waitMinutes ?? 180, 10) || 0, 600)) }
      : form.viewKind === OPEN_STOCK_LOAD_VIEW || form.viewKind === AUTO_SALE_DAILY_VIEW
        ? { waitMinutes: Math.max(0, Math.min(parseInt(restCfg.waitMinutes ?? 30, 10) || 0, 300)) }
      : form.viewKind === DAY_REF_LOAD_VIEW
        ? { daysBack: Math.max(1, Math.min(parseInt(restCfg.daysBack ?? 10, 10) || 10, 31)) }
      : form.viewKind === VIB_VIEW
        ? { dateRule: restCfg.dateRule === 'yesterday' ? 'yesterday' : 'latest' }
      /* One inventory report, or several into ONE workbook laid out by `sheets` (tab order, tab
         name, Raw / Format per report), every tab at the same as-of day - the MIS kind's shape. */
      : form.viewKind === INV_VIEW
        ? (() => {
            const slugs = misSlugsOf(restCfg);
            const many = slugs.length > 1;
            return { slug: slugs[0] || '', slugs, dateRule: restCfg.dateRule || 'latest', base: restCfg.base,
                     levels: many ? [] : (restCfg.levels || []),
                     packRows: !many && (restCfg.levels || []).length ? !!restCfg.packRows : false,
                     levelValues: many ? {} : levelValuesOf(restCfg, restCfg.levels),
                     format: restCfg.format === 'template' ? 'template' : 'raw',
                     ...(many ? { sheets: sheetsOf(restCfg, invReports),
                                  bookName: (restCfg.bookName || '').trim() } : {}) };
          })()
      /* One report, or several into ONE workbook (a sheet each). `slugs` is the list in the order
         picked; `slug` stays its first entry so older readers of config.slug keep working. A level
         split only means something for one report, so it is not sent with several. */
      : form.viewKind === MIS_VIEW
        ? (() => {
            const slugs = misSlugsOf(restCfg);
            const many = slugs.length > 1;
            return { slug: slugs[0] || '', slugs, dateRule: restCfg.dateRule || 'yesterday',
                     format: restCfg.format || 'raw', base: restCfg.base,
                     levels: many ? [] : (restCfg.levels || []),
                     // Packing only means something with a level split on one report.
                     packRows: !many && (restCfg.levels || []).length ? !!restCfg.packRows : false,
                     // Picked values of the CURRENT levels only; an untouched level means all values.
                     levelValues: many ? {} : Object.fromEntries((restCfg.levels || [])
                       .map(l => [l, (restCfg.levelValues || {})[l] || []]).filter(([, v]) => v.length)),
                     // The workbook's layout: tab order, tab name and Raw / Format per report.
                     ...(many ? { sheets: sheetsOf(restCfg, misReports),
                                  bookName: (restCfg.bookName || '').trim() } : {}) };
          })()
      /* Bin Wise: no FY, no period key and NO DATE. The snapshot is resolved on every firing, so
         storing one would pin the schedule to the day it was created on - and the bin table holds
         a single day, so that schedule would start writing empty files the moment the extract
         moved forward. sheetPer only means something with a split, so it is not sent without one. */
      : form.viewKind === BIN_VIEW
        ? { base: restCfg.base, format: restCfg.format || 'raw',
            levels: restCfg.levels || [],
            sheetPer: (restCfg.levels || []).length ? !!restCfg.sheetPer : false,
            packRows: (restCfg.levels || []).length && !restCfg.sheetPer ? !!restCfg.packRows : false,
            colFilters: restCfg.colFilters && typeof restCfg.colFilters === 'object'
              ? restCfg.colFilters : {} }
      /* The weekly Purchase Plan. Only the CHOSEN week rule's fields are sent: a rolling schedule
         carries `ahead` and NO fy/weeks, a fixed one carries fy + weeks and no `ahead`. Sending
         both would store a week list the rolling run silently ignores — the one way this kind could
         look like it was dumping something it was not. No `parallel`: its runner has no Excel build
         threads to spend. */
      : form.viewKind === PP_VIEW
        ? { base: restCfg.base,
            weekRule: restCfg.weekRule === 'fixed' ? 'fixed' : 'rolling',
            ...(restCfg.weekRule === 'fixed'
              ? { fy: restCfg.fy, weeks }
              : { ahead: Math.max(0, Math.min(parseInt(restCfg.ahead, 10) || 0, PP_MAX_AHEAD)) }),
            formats: restCfg.formats || ['csv'],
            weekSplit: !!restCfg.weekSplit,
            levels: restCfg.levels || [],
            colFilters: restCfg.colFilters && typeof restCfg.colFilters === 'object'
              ? restCfg.colFilters : {} }
      /* The TNA extract: no FY, no period key and no date of any kind — the snapshot IS the scope,
         so there is nothing to resolve and nothing to freeze. Only the fields that shape the FILE
         are sent; everything else the form happens to be holding from another kind would be stored
         as settings this dump cannot read. */
      : form.viewKind === TNA_VIEW
        ? { base: restCfg.base, format: restCfg.format || 'xlsx',
            groupBy: restCfg.groupBy || [], measures: restCfg.measures || [],
            stages: restCfg.stages || [], stageCols: restCfg.stageCols || [],
            levels: restCfg.levels || [],
            packRows: (restCfg.levels || []).length ? !!restCfg.packRows : false,
            colFilters: restCfg.colFilters && typeof restCfg.colFilters === 'object'
              ? restCfg.colFilters : {},
            ...(restCfg.reportSlug ? { reportSlug: restCfg.reportSlug } : {}) }
      /* An SCM report: which of the seven, where, in what format, which columns, how to narrow and
         how to split — and NO dates of any kind. Each report's anchor (the latest run, a trailing
         window ending at the view's own latest date, or nothing at all) is resolved by ml-engine on
         every read, so a stored one would be wrong for all three anchor kinds and differently wrong
         for each. Only the fields that shape the FILE are sent; anything else the form is holding
         from another kind would be stored as settings this dump cannot read. */
      /* A PO Pending report: the report, where, which format and an optional ONE-column split.
         No dates - the report's own To rule is resolved when it fires. */
      : VPO_VIEWS.has(form.viewKind)
        ? { base: restCfg.base, format: restCfg.format || 'xlsx', reportSlug: restCfg.reportSlug,
            ...((restCfg.level || '').trim() ? {
              level: restCfg.level.trim(),
              levelValues: levelValuesOf(restCfg, [restCfg.level.trim()]),
              packRows: !!restCfg.packRows,
            } : {}) }
      : form.viewKind === SCM_VIEW
        ? { report: restCfg.report, base: restCfg.base, format: restCfg.format || 'csv',
            columns: restCfg.columns || [], levels: restCfg.levels || [],
            packRows: (restCfg.levels || []).length ? !!restCfg.packRows : false,
            search: restCfg.search || '',
            colFilters: restCfg.colFilters && typeof restCfg.colFilters === 'object'
              ? restCfg.colFilters : {} }
      /* The allocation GAP workbooks: where to write, which of the 27 questions to ask, and — only
         when someone is re-cutting an old run — which session. Nothing else. There is no period to
         send (an allocation run is one instant, not a range), no format (the template IS the
         format) and no filters (a gap report is the whole population of its question; narrowing it
         to one RDC would answer a different question than the sheet is named for).
         An EMPTY `reports` is meaningful and is sent as such: the runner reads it as all 27. The
         session is sent only when one was picked — an empty string stored as a session would
         freeze the schedule on whichever run was current the day it was saved, which is the exact
         failure the rolling anchors elsewhere on this page exist to avoid. */
      : form.viewKind === STMJ_GAP_VIEW
        ? { base: restCfg.base, withRows: restCfg.withRows !== false }
      : form.viewKind === ALC_GC_VIEW
        ? { base: restCfg.base, ...(restCfg.level ? { level: restCfg.level } : {}),
            colFilters: Object.fromEntries(Object.entries(restCfg.colFilters || {})
              .filter(([, v]) => (v || []).length)) }
      : form.viewKind === ALLOC_GAP_VIEW
        ? { base: restCfg.base, reports: restCfg.reports || [],
            ...((restCfg.session || '').trim() ? { session: restCfg.session.trim() } : {}) }
      : MONTH_VIEWS.has(form.viewKind) ? { ...restCfg, months } : { ...restCfg, weeks };
    const body = {
      name: form.name.trim(), fileName: (form.fileName || '').trim(),
      viewKind: form.viewKind, cronExpr, timezone: form.timezone,
      enabled: form.enabled, description: form.description, config,
      startAt, endAt, runOnce, timeoutMin,
      // Sharing (db-scripts/584). Only the list matching `visibility` is meaningful; the server
      // ignores all four for anyone who is not the owner or an administrator.
      visibility: form.visibility || 'private',
      allowedRoles: form.visibility === 'roles' ? (form.allowedRoles || []) : [],
      sharedUsers: form.visibility === 'users' ? (form.sharedUsers || []) : [],
      everyoneAccess: form.everyoneAccess === 'edit' ? 'edit' : 'view',
      folder: (form.folder || '').replace(/\s+/g, ' ').trim(),
      runHost: (form.runHost || '').trim(),
      // Sent only by an administrator. Omitting the key entirely is what tells the
      // server "leave the owner alone" — sending '' would mean "unassign it", and
      // a non-administrator saving an edit to a job shared with their role would
      // otherwise strip its owner off it.
      ...(can.anyOwner ? { owner: form.owner || '' } : {}),
    };
    try {
      if (form.id) { await updateDumpSchedule(form.id, body); toast.success('Schedule updated'); }
      else         { await createDumpSchedule(body);          toast.success('Schedule created'); }
      setModalOpen(false);
      await loadSchedules();
    } catch (err) {
      toast.error(apiError(err, 'Save'));
    } finally { setSaving(false); }
  };

  const handleToggle = async (s) => {
    try { await toggleDumpSchedule(s.ID); await loadSchedules(); }
    catch (err) { toast.error(apiError(err, 'Toggle')); }
  };
  const handleDelete = async (s) => {
    if (!window.confirm(`Delete schedule "${s.NAME}"?`)) return;
    try { await deleteDumpSchedule(s.ID); toast.success('Deleted'); if (expanded === s.ID) setExpanded(null); await loadSchedules(); }
    catch (err) { toast.error(apiError(err, 'Delete')); }
  };
  const handleRunNow = async (s) => {
    try {
      // The server answers only once the run's QUEUED row is written, so refreshing on the response
      // finds it; the busy row then starts the live poll below. No timer guessing.
      await runDumpScheduleNow(s.ID);
      toast.success('Run started');
      await Promise.all([loadSchedules(), loadActivity()]);
    } catch (err) { toast.error(apiError(err, 'Run now')); }
  };
  // Stop this schedule's in-flight dump. Files already written are kept; hitting Run ▶ later
  // RESUMES — the dump skips files that already exist (skip-existing), so no duplicates.
  const handleStop = async (s) => {
    const queued = s.LAST_STATUS === 'QUEUED';
    if (!window.confirm(queued
      ? `Cancel the queued "${s.NAME}" dump?\nIt is still waiting for a free slot, so nothing has been written yet.`
      : `Stop the running "${s.NAME}" dump?\nFiles already written are kept. Run ▶ later resumes and skips existing files (no duplicates).`)) return;
    try {
      const { data } = await stopDumpSchedule(s.ID);
      // Owned by the other server: its row is closed here and that server cancels on its next heartbeat.
      if (data?.remote) toast.success(`${data.message}. ${data.host} cancels it within ~20 s if it is still up.`);
      else toast.success(queued ? 'Cancelling… it will not start.' : 'Stopping… in-flight files finish, no new ones start. Run ▶ to resume.');
      await Promise.all([loadSchedules(), loadActivity()]);
    } catch (err) { toast.error(apiError(err, 'Stop')); }
  };
  const toggleRuns = async (s) => {
    if (expanded === s.ID) { setExpanded(null); setRuns([]); return; }
    setExpanded(s.ID);
    try { setRuns((await getDumpScheduleRuns(s.ID)).data); } catch (_) { setRuns([]); }
  };

  // scheduleId -> its live RUNNING run, so the schedules table can show the same breadcrumb next to
  // the RUNNING pill. Reuses the Recent Activity rows already on hand (ID DESC, so the first hit is
  // the current run) — no extra request, no second poll.
  const liveBySchedule = useMemo(() => {
    const m = {};
    for (const r of activity) {
      if ((isBusy(r.STATUS) || isQueued(r)) && r.SCHEDULE_ID != null && !(r.SCHEDULE_ID in m)) m[r.SCHEDULE_ID] = r;
    }
    return m;
  }, [activity]);

  // The status this schedule's row should show. LAST_STATUS is the DB's word; the live overlay can
  // be a beat ahead of it, so a RUNNING row whose live run says "queued" is shown as QUEUED. Any
  // other status passes through untouched.
  const rowStatus = (s) => {
    if (s.LAST_STATUS === 'QUEUED') return 'QUEUED';
    if (s.LAST_STATUS === 'RUNNING' && liveBySchedule[s.ID]?.liveQueued) return 'QUEUED';
    return s.LAST_STATUS;
  };

  // One-line "what this schedule dumps" summary for the table. Store-plan roll-ups carry no levels,
  // so show the report kind on the first line instead of an empty list.
  const dumpSummary = (s) => {
    let c = {};
    try { c = s.CONFIG_JSON ? JSON.parse(s.CONFIG_JSON) : {}; } catch (_) {}
    const vk = s.VIEW_KIND || 'plan';
    const misRule = (r) => MIS_DATE_RULES.find(x => x.value === (r || 'yesterday'))?.label || r;

    // A saved MIS report has no period axis at all — it carries a DATE RULE resolved when the
    // schedule fires. Its scope is "which report, over what window", so that is what is shown.
    if (vk === INV_VIEW) {
      const sl = misSlugsOf(c);
      return (
        <>
          <span className="block truncate font-mono text-[11px]" title={sl.join(', ')}>
            {sl.length > 1 ? `${sl.length} reports → 1 workbook` : (sl[0] || '—')}
          </span>
          <span className="block text-[10px] text-gray-400">
            {INV_DATE_RULES.find(x => x.value === (c.dateRule || 'latest'))?.label || c.dateRule}
            {` · ${c.format === 'template' ? 'format' : 'raw'}`}
            {c.units ? ` · ${c.units === 'raw' ? 'pcs / Rs' : 'K · Lakh'}` : ''}
            {(c.levels || []).length ? ` · by ${(c.levels || []).join(', ')}` : ''}
            {(c.levels || []).length && c.packRows ? ' · packed' : ''}
            {Object.keys(c.levelValues || {}).length
              ? ` · ${Object.entries(c.levelValues).map(([k, v]) => `${k}: ${v.join(', ')}`).join(' · ')}`
              : ''}
          </span>
        </>
      );
    }
    if (vk === MIS_VIEW) {
      const sl = misSlugsOf(c);
      return (
        <>
          <span className="block truncate font-mono text-[11px]" title={sl.join(', ')}>
            {sl.length > 1 ? `${sl.length} reports → 1 workbook` : (sl[0] || '—')}
          </span>
          <span className="block text-[10px] text-gray-400">
            {misRule(c.dateRule)} · {c.format || 'raw'}
            {(c.levels || []).length ? ` · by ${(c.levels || []).join(', ')}` : ''}
            {(c.levels || []).length && c.packRows ? ' · packed' : ''}
            {Object.keys(c.levelValues || {}).length
              ? ` · ${Object.entries(c.levelValues).map(([k, v]) => `${k}: ${v.join(', ')}`).join(' · ')}`
              : ''}
          </span>
        </>
      );
    }
    // The file-less kinds. Saying so explicitly is the point: the row still has a Files column and
    // a green DONE pill, and without this the reader is left looking for output that never existed.
    if (NO_FILE_VIEWS.has(vk)) {
      const scope = KPI_LOAD_VIEWS.has(vk)
        ? `${c.fy || 'current FY'} · ${c.calMonth || 'CURRENT'}`
        : vk === MIS_HEALTH_VIEW
          ? `last ${c.days || 7} days`
          : vk === FRESH_VIEW
          ? `every report source${c.emailTo ? ` · email ${c.onlyProblems ? 'on problems ' : 'daily '}to ${c.emailTo}${c.emailCc ? `, cc ${c.emailCc}` : ''}` : ' · no email'}`
          : vk === VAR_PO_LOAD_VIEW
          ? `PO + GRC, last ${c.monthsBack || (typeof c.months === 'number' ? c.months : 12)} months`
          : vk === MONTH_STK_LOAD_VIEW
          ? `month stock, this month + ${c.monthsBack ?? 1} before`
          : vk === DAY_VAR_REF_LOAD_VIEW
          ? `${c.runType || 'ACT_SALE'}, ${(c.daysBack ?? 1) === 1 ? 'yesterday (D-1)' : `last ${c.daysBack} days to D-1`}`
          : vk === AJAY_PIPE_VIEW
          ? `${(c.levels || []).length ? c.levels.join(' · ') : 'every level'} · ${c.monthCount ?? 5} months from yesterday's month · generate only`
          : vk === CC_REBUILD_VIEW
          ? `snapshot + store x variant · waits up to ${c.waitMinutes ?? 180} min for loads`
          : vk === OPEN_STOCK_LOAD_VIEW
          ? `Store + DC stock, newest BRONZE day · waits up to ${c.waitMinutes ?? 30} min`
          : vk === DAY_REF_LOAD_VIEW
          ? `ACT_SALE, last ${c.daysBack ?? 10} days to D-1`
          : vk === AUTO_SALE_DAILY_VIEW
          ? `Generate -> Live -> Auto PR · waits up to ${c.waitMinutes ?? 30} min for sale`
          : vk === VIB_VIEW
          ? `rebuild ${c.dateRule === 'yesterday' ? 'yesterday' : 'the latest stock reading'}`
          : `${misRule(c.dateRule)}${(c.stores || []).length ? ` · ${(c.stores || []).length} store(s)` : ' · all stores'}`;
      return (
        <>
          <span className="inline-block px-1.5 py-px rounded bg-gray-100 text-gray-500 text-[9px] font-semibold uppercase tracking-wide">
            no files
          </span>
          <span className="block text-[10px] text-gray-400">{scope}</span>
        </>
      );
    }
    // Sub-Level carries its dimension in the config, so name it — "Month Sub-Level Plan" alone
    // wouldn't say which of the eight this schedule dumps.
    const lvl = vk === 'month_sublevel'
      ? `${VIEW_LABELS[vk]} — ${SUBLEVEL_OPTS.find(o => o.value === c.sublevel)?.label || c.sublevel || '—'}`
      : STORE_PLAN_VIEWS.has(vk)
        ? (VIEW_LABELS[vk] || vk)
        // Bin levels are the table's own columns, not this page's levelOpts (which are store-report
        // levels), so they are shown as themselves.
        : vk === BIN_VIEW
          ? (((c.levels || []).join(' + ') || VIEW_LABELS[vk]) + (c.packRows ? ' · packed' : ''))
        // Same for the Purchase Plan's two columns — shown by their friendly names, and the kind's
        // own label when there is no split, since "—" would read as a missing setting rather than
        // "one file".
        : vk === PP_VIEW
          ? ((c.levels || []).map(l => PP_SPLIT_OPTS.find(o => o.value === l)?.label || l).join(' + ')
             || VIEW_LABELS[vk])
        // Gandola Report: its own level names, and "one file" rather than "—" with no split.
        : vk === GR_VIEW
          ? ((c.levels || []).map(l => GR_LEVEL_OPTS.find(o => o.value === l)?.label || l).join(' + ')
             || `${VIEW_LABELS[vk]} — one file`)
        /* The trend splits on its own dimensions, shown as themselves like the bin ones - and the
           kind's label when there is no split, since "—" would read as a missing setting rather
           than "one file". */
        : vk === DAY_TREND_VIEW
          ? (((c.levels || []).join(' + ') || VIEW_LABELS[vk]) + (c.packRows ? ' · packed' : '')
             + (c.format === 'csv' && c.fastCsv ? ' · fast csv' : ''))
        /* The TNA extract splits on its own dimensions too, and reads the same way. */
        : vk === TNA_VIEW
          ? (((c.levels || []).join(' + ') || VIEW_LABELS[vk]) + (c.packRows ? ' · packed' : ''))
        /* An SCM schedule names WHICH of the seven reports it dumps - "MIS SCM Report" alone would
           not say whether it is the PRD list or V01 stock - and then its split, like the rest. */
        : VPO_VIEWS.has(vk)
          ? ((c.level || VIEW_LABELS[vk])
             + ((c.levelValues || {})[c.level]?.length ? ` (${c.levelValues[c.level].length} picked)` : '')
             + (c.level && c.packRows ? ' · packed' : ''))
        : vk === SCM_VIEW
          ? `${scmLabel(c.report)}${(c.levels || []).length ? ` — ${(c.levels || []).join(' + ')}` : ''}${(c.levels || []).length && c.packRows ? ' · packed' : ''}`
        /* The gap schedule's "level" is HOW MANY QUESTIONS it asks. Naming the 27 would not fit and
           naming none of them would leave the cell blank, so the count is the caption - and "all 27"
           is spelled out rather than shown as 0, which would read as a broken schedule. */
        : vk === STMJ_GAP_VIEW
          ? 'Store + Category + Region sheets'
        : vk === ALC_GC_VIEW
          ? (ALC_GC_SPLITS.find(o => o.value === (c.level || ''))?.label || c.level)
        : vk === ALLOC_GAP_VIEW
          ? ((c.reports || []).length ? `${(c.reports || []).length} gap report(s)` : 'All 27 gap reports')
        : ((c.levels || []).map(l => levelOpts.find(o => o.value === l)?.label || l).join(', ') || '—');
    return (
      <>
        <span className="block">{lvl}</span>
        <span className="block text-[10px] text-gray-400">
          {/* Bin Wise carries a single `format` string and no period at all - "WK —" against a
              snapshot dump would be inventing an axis it does not have. */}
          {vk === SCM_VIEW ? (
            /* No period of any kind, and the line that would carry one says what will be resolved
               instead - which is the only honest thing to print for a config holding no dates. */
            <>
              {c.format || 'csv'} · {SCM_ANCHOR_NOTE[scmAnchor(c.report)] || 'resolved when it fires'}
              {(c.columns || []).length ? ` · ${(c.columns || []).length} column(s)` : ' · default columns'}
              {(c.levels || []).length ? ' · file per value' : ''}
            </>
          ) : vk === ALC_GC_VIEW ? (
            <>csv · latest ARS run when it fires</>
          ) : vk === STMJ_GAP_VIEW ? (
            <>xlsx · latest stock day when it fires{c.withRows === false ? '' : ' · with ST-MJ-DATA rows'}</>
          ) : vk === ALLOC_GAP_VIEW ? (
            /* No period here either, and the line that would carry one says which RUN this will
               report on — the one thing that decides what the numbers are. A pinned session is
               called out, because a nightly schedule carrying one is almost always a mistake. */
            <>
              xlsx · {(c.session || '').trim() ? `pinned ${c.session}` : 'latest run when it fires'}
              {' · one file per report'}
            </>
          ) : VPO_VIEWS.has(vk) ? (
            /* The report brings everything; its To date is resolved when it fires. */
            <>
              {c.format || 'xlsx'} · report <span className="font-mono">{c.reportSlug}</span>
              {c.level ? ' · file per value' : ''}
            </>
          ) : vk === TNA_VIEW && c.reportSlug ? (
            /* A saved TNA Report: its grain, stages and date window come from the report at fire time. */
            <>
              {c.format || 'xlsx'} · report <span className="font-mono">{c.reportSlug}</span>
              {(c.levels || []).length ? ' · file per value' : ''}
            </>
          ) : vk === TNA_VIEW ? (
            /* No period of any kind - the line that would carry one says what the dump IS instead:
               the snapshot, at whatever grain, with however many stage blocks. */
            <>
              {c.format || 'xlsx'} · the current snapshot
              {(c.groupBy || []).length ? ` · by ${(c.groupBy || []).join(' × ')}` : ' · per PO line'}
              {(c.stages || []).length ? ` · ${(c.stages || []).length} stage(s)` : ''}
              {(c.levels || []).length ? ' · file per value' : ''}
            </>
          ) : vk === DAY_TREND_VIEW && c.reportSlug ? (
            /* A saved Day Wise Trend Report: its grain and window come from the report at fire time. */
            <>
              {c.format || 'xlsx'} · report <span className="font-mono">{c.reportSlug}</span>
              {(c.levels || []).length ? ' · file per value' : ''}
            </>
          ) : vk === DAY_TREND_VIEW ? (
            /* No week and no month: the axis is a WINDOW whose end is resolved on every firing, so
               it prints as a width and not as dates that were never stored. */
            <>
              {c.format || 'xlsx'} · last {c.days || 30} day(s) to the latest load
              {(c.groupBy || []).length ? ` · by ${(c.groupBy || []).join(' × ')}` : ' · store × variant'}
              {(c.levels || []).length ? ' · file per value' : ''}
            </>
          ) : vk === BIN_VIEW ? (
            <>
              {c.format === 'template' ? 'format' : 'raw'} · latest snapshot
              {(c.levels || []).length
                ? (c.sheetPer ? ' · one workbook of tabs' : ' · file per value')
                : ''}
            </>
          ) : vk === PP_VIEW ? (
            /* A rolling schedule has no week list to print — saying "WK —" would read as an unset
               period rather than one resolved on every firing, which is the whole point of it. */
            <>
              {(c.formats || []).join('/') || '—'} ·{' '}
              {c.weekRule === 'fixed'
                ? `${c.fy || '—'} WK ${summarizeWeeks(c.weeks)}`
                : `current week${c.ahead ? ` +${c.ahead}` : ''}`}
              {c.weekSplit ? ' · split' : ''}
            </>
          ) : (<>
          {(c.formats || []).join('/') || '—'} ·{' '}
          {/* Period reads in the schedule's OWN grain: month names for D-Monthly, "WK 1-52" else. */}
          {MONTH_VIEWS.has(vk) ? summarizeMonths(c.months) : `WK ${summarizeWeeks(c.weeks)}`}
          {c.weekSplit ? ' · split' : ''}
          {STORE_PLAN_VIEWS.has(vk) && (c.source === 'live'
            ? <span title="Re-aggregates the roll-up on every run"> · live</span>
            : <span title="Reads the roll-up's generated table"> · stored</span>)}
          {vk === 'month_sublevel' && (c.levelSplit
            ? <span title={`One file per ${LEVEL_SPLIT_OPTS.find(o => o.value === c.levelSplit)?.label} value`}>
                {' '}· by {c.levelSplit}
              </span>
            : <span title={SPLIT_OPTS.find(o => o.value === (c.split || 'month'))?.label}>
                {' '}· {c.split || 'month'}
              </span>)}
          </>)}
          {(vk === BIN_VIEW || vk === PP_VIEW || vk === DAY_TREND_VIEW || vk === TNA_VIEW
            || vk === SCM_VIEW || vk === ALC_GC_VIEW)
            && countFilters(c.colFilters) > 0 && (
            <span className="text-sky-600" title={Object.entries(c.colFilters)
              .filter(([, v]) => (v || []).length)
              .map(([k, v]) => `${k}: ${v.join(', ')}`)
              .join('\n')}> · {countFilters(c.colFilters)} filter(s)</span>
          )}
          {countFilters(c.filters) > 0 && (
            <span className="text-sky-600" title={Object.entries(c.filters)
              .filter(([, v]) => (v || []).length)
              .map(([k, v]) => `${FILTER_DEFS.find(f => f.key === k)?.label || k}: ${v.join(', ')}`)
              .join('\n')}> · {countFilters(c.filters)} filter(s)</span>
          )}
        </span>
      </>
    );
  };

  // ── Row pieces, shared by the desktop table and the mobile card list ────────
  // Plain render functions rather than components declared in here: a component defined inside
  // another is a NEW type on every render, so React would unmount and remount the whole status
  // block on each 4s poll tick — losing the tooltip you were reading and flashing the row.
  const renderStatus = (s) => {
    if (dayCtx) {
      const d = dayCtx.by[String(s.ID)];
      if (!d) return <span className="text-gray-300 text-xs">not due</span>;
      const st = d.st || (d.due ? 'NOT RUN' : null);
      if (!st) return <span className="text-gray-300 text-xs">not due</span>;
      const notRun = st === 'NOT RUN';
      return (
        <>
          <span title={d.err || undefined}
            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium border ${notRun
              ? 'bg-amber-50 text-amber-800 border-amber-300' : (STATUS_COLOR[st] || 'bg-gray-100 text-gray-600')}`}>
            {notRun ? <AlertTriangle size={13} /> : STATUS_ICON[st]}{st}
          </span>
          <span className="block text-[10px] text-gray-400 mt-0.5" title={d.at ? fmt(d.at) : undefined}>
            {d.at ? `at ${timeOnly(d.at)}` : 'no run that day'}
          </span>
        </>
      );
    }
    const slot = slotState(s);
    // Missed its slot: that is the state, not the old outcome. The old outcome stays, smaller.
    if (slot && slot.kind !== 'ran') {
      // Not run today, whether its time has passed or is still ahead (amber vs grey "due" line).
      const ahead = slot.slot > Date.now();
      const when = `${isToday(slot.slot) ? 'today' : dayLabel(slot.slot).toLowerCase()} ${timeOnly(slot.slot)}`;
      return (
        <>
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium border bg-amber-50 text-amber-800 border-amber-300"
            title={ahead
              ? `Not run yet today — today's run is at ${fmt(slot.slot)}. Last run: ${s.LAST_STATUS} ${fmt(s.LAST_RUN_AT)}.`
              : `Due ${fmt(slot.slot)} and has not run since. Last run: ${s.LAST_RUN_AT ? `${s.LAST_STATUS} ${fmt(s.LAST_RUN_AT)}` : 'never'}.`}>
            <AlertTriangle size={13} />NOT RUN
          </span>
          <span className={`block text-[10px] mt-0.5 ${ahead ? 'text-slate-500' : 'text-amber-700'}`}>
            due {when}
          </span>
          <span className="block text-[10px] text-gray-400" title={s.LAST_RUN_AT ? fmt(s.LAST_RUN_AT) : undefined}>
            {s.LAST_RUN_AT ? `last ${String(s.LAST_STATUS || '').toLowerCase()} ${whenLabel(s.LAST_RUN_AT)}` : 'never run'}
          </span>
        </>
      );
    }
    if (!s.LAST_STATUS) return <span className="text-gray-300 text-xs">never run</span>;
    const st = rowStatus(s);
    // ONE sub-line for both RUNNING and QUEUED: the breadcrumb while it works,
    // "queued — N dump(s) ahead" while it waits.
    const line = isBusy(st) ? liveLine(liveBySchedule[s.ID]) : null;
    // Busy on the OTHER server: say so. Its progress breadcrumb lives in that process's memory, so
    // this row would otherwise sit at a bare RUNNING pill with no detail and no working Stop button.
    const elsewhere = isBusy(st) && s.LAST_HOST && me && s.LAST_HOST !== me ? s.LAST_HOST : null;
    return (
      <>
        <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium border ${STATUS_COLOR[st] || 'bg-gray-100 text-gray-600'}`}>
          {STATUS_ICON[st]}{st}
        </span>
        {elsewhere && (
          <span className="block text-[10px] text-violet-700"
            title={`Running on ${elsewhere}, a different server on this database. Open the Dump Scheduler there to watch or stop it.`}>
            on {elsewhere}
          </span>
        )}
        {line && (
          <span className="block text-[10px] text-gray-400 max-w-[14rem] truncate" title={line}>{line}</span>
        )}
      </>
    );
  };

  const renderActions = (s, { history = false } = {}) => (
    <div className="flex items-center gap-1.5">
      {/* Run history lives with the other actions so it is never scrolled out of view with the
          checkbox column on a wide table. The card layout has its own "Run history" link. */}
      {history && (
        <button onClick={() => toggleRuns(s)} title="Run history"
          className={`p-1.5 rounded-lg transition-colors ${expanded === s.ID ? 'text-blue-600 bg-blue-50' : 'text-gray-500 hover:text-blue-600 hover:bg-blue-50'}`}>
          <History size={14} />
        </button>
      )}
      {/* QUEUED counts as busy for BOTH buttons: Run ▶ would enqueue a second copy of a dump that
          is already waiting, and Stop is the only way to get a queued dump back out of the queue. */}
      <button onClick={() => handleRunNow(s)}
        title={!can.run ? DENY.run : !rowCan(s, 'edit') ? VIEW_ONLY_TIP(s) : 'Run now'}
        className="p-1.5 rounded-lg text-green-600 hover:bg-green-50 transition-colors disabled:opacity-40 disabled:hover:bg-transparent"
        disabled={isBusy(rowStatus(s)) || !can.run || !rowCan(s, 'edit')}>
        <Play size={14} />
      </button>
      {isBusy(rowStatus(s)) && (
        <button onClick={() => handleStop(s)}
          disabled={!can.run || !rowCan(s, 'edit')}
          title={!can.run ? DENY.run
            : !rowCan(s, 'edit') ? VIEW_ONLY_TIP(s)
            : s.LAST_HOST && me && s.LAST_HOST !== me
            ? `Running on ${s.LAST_HOST} — only that server can stop it`
            : rowStatus(s) === 'QUEUED'
              ? "Cancel (it hasn't started — nothing written yet)"
              : 'Stop (Run ▶ resumes & skips existing files — no duplicates)'}
          className="p-1.5 rounded-lg text-amber-600 hover:bg-amber-50 transition-colors disabled:opacity-40 disabled:hover:bg-transparent">
          <Square size={14} fill="currentColor" />
        </button>
      )}
      <button onClick={() => handleToggle(s)} disabled={!can.manage || !rowCan(s, 'edit')}
        title={!can.manage ? DENY.manage : !rowCan(s, 'edit') ? VIEW_ONLY_TIP(s) : (s.ENABLED ? 'Disable' : 'Enable')}
        className={`p-1.5 rounded-lg transition-colors disabled:opacity-40 disabled:hover:bg-transparent ${s.ENABLED ? 'text-blue-600 hover:bg-blue-50' : 'text-gray-400 hover:bg-gray-100'}`}>
        <Power size={14} />
      </button>
      {/* Edit stays available without :manage — it is the only way to READ a schedule's full
          configuration, and Save is disabled inside the modal. */}
      <button onClick={() => openEdit(s)}
        title={can.manage && rowCan(s, 'edit') ? 'Edit' : 'View configuration (read-only)'}
        className="p-1.5 rounded-lg text-gray-500 hover:bg-gray-100 transition-colors">
        <Pencil size={14} />
      </button>
      <button onClick={() => openEdit(s, true)} disabled={!can.manage}
        title={can.manage ? 'Duplicate (opens a copy — rename, then Save)' : DENY.manage}
        className="p-1.5 rounded-lg text-gray-500 hover:bg-gray-100 transition-colors disabled:opacity-40 disabled:hover:bg-transparent">
        <Copy size={14} />
      </button>
      <button onClick={() => handleDelete(s)} disabled={!can.delete || !rowCan(s, 'owner')}
        title={!can.delete ? DENY.delete : !rowCan(s, 'owner') ? OWNER_ONLY_TIP(s) : 'Delete'}
        className="p-1.5 rounded-lg text-red-500 hover:bg-red-50 transition-colors disabled:opacity-40 disabled:hover:bg-transparent">
        <Trash2 size={14} />
      </button>
    </div>
  );

  // Owner, as the cell and the card chip both draw it.
  const renderOwner = (s) => (
    <>
      {s.OWNER_USERNAME
        ? (isMine(s)
            ? <span className="px-1.5 py-0.5 rounded bg-blue-50 text-blue-700 font-medium" title={s.OWNER_USERNAME}>you</span>
            : <span className="text-gray-600">{s.OWNER_USERNAME}</span>)
        : <span className="text-amber-600" title="No owner — visible to administrators only. Set one in Edit.">unassigned</span>}
      {/* Somebody else's job you can see: say how much you may do with it. */}
      {s.MY_ACCESS && s.MY_ACCESS !== 'owner' && (
        <span className={`ml-1 px-1.5 py-0.5 rounded text-[10px] font-medium ${s.MY_ACCESS === 'edit'
          ? 'bg-emerald-50 text-emerald-700' : 'bg-gray-100 text-gray-600'}`}
          title={s.MY_ACCESS === 'edit' ? 'Shared with you: you can run and edit it' : 'Shared with you: view only'}>
          {s.MY_ACCESS === 'edit' ? 'can edit' : 'view only'}
        </span>
      )}
      {sharingLine(s) && (
        <span className="block text-[10px] text-gray-400 max-w-[12rem] truncate" title={sharingTitle(s)}>
          {sharingLine(s)}
        </span>
      )}
    </>
  );

  // The run history panel, shared by the expanded table row and the expanded card. The narrow
  // columns (server, completed, files) drop out below `sm` rather than pushing the whole thing into
  // a horizontal scroll: on a phone the useful three are status, when it started and why it failed.
  const renderRunHistory = (sched) => (
    <>
      <div className="text-xs font-semibold text-gray-600 mb-2">Run history</div>
      {runs.length === 0
        ? <div className="text-xs text-gray-400">No runs yet.</div>
        : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="text-gray-400">
                  {[['#', ''], ['User', ''], ['Trigger', 'hidden sm:table-cell'], ['Server', 'hidden md:table-cell'],
                    ['Status', ''], ['Started', ''], ['Completed', 'hidden lg:table-cell'],
                    ['Duration', ''], ['Files', 'hidden sm:table-cell'], ['Error', '']].map(([h, cls], i) => (
                    <th key={i} className={`px-2 py-1 text-left font-medium whitespace-nowrap ${cls}`}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {runs.map(r => (
                  <tr key={r.ID}>
                    <td className="px-2 py-1 text-gray-400 font-mono">{r.ID}</td>
                    {/* /schedules/:id/runs does not join the schedule — the owner is right here on
                        the row this history is expanded under. */}
                    <td className="px-2 py-1 whitespace-nowrap">
                      <UserCell r={{ ...r, OWNER_USERNAME: r.OWNER_USERNAME || sched.OWNER_USERNAME }} myName={myName} />
                    </td>
                    <td className="px-2 py-1 text-gray-500 hidden sm:table-cell">{r.TRIGGER_TYPE}</td>
                    <td className="px-2 py-1 whitespace-nowrap hidden md:table-cell"><HostCell r={r} me={me} /></td>
                    <td className="px-2 py-1">
                      <span className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full font-medium border ${STATUS_COLOR[effStatus(r)] || 'bg-gray-100 text-gray-600'}`}>
                        {STATUS_ICON[effStatus(r)]}{effStatus(r)}
                      </span>
                      {isQueued(r) && liveLine(r) && (
                        <span className="block text-[10px] text-gray-400 max-w-[14rem] truncate" title={liveLine(r)}>{liveLine(r)}</span>
                      )}
                    </td>
                    <td className="px-2 py-1 text-gray-500 whitespace-nowrap">{fmt(r.STARTED_AT)}</td>
                    <td className="px-2 py-1 text-gray-500 whitespace-nowrap hidden lg:table-cell">{fmt(r.COMPLETED_AT)}</td>
                    <td className="px-2 py-1 text-gray-500 whitespace-nowrap">
                      {fmtDur(r.DURATION_MS)}
                      {r.TIMING_INFO && <span className="block text-[10px] text-gray-400">{r.TIMING_INFO}</span>}
                    </td>
                    <td className="px-2 py-1 font-mono text-gray-600 hidden sm:table-cell">{isQueued(r) ? <span className="text-gray-400">—</span> : fmtNum(r.ROWS_SYNCED)}</td>
                    <td className="px-2 py-1 text-red-500 max-w-xs truncate" title={r.ERROR_MSG}>{r.ERROR_MSG || ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
    </>
  );

  // A group's header line: fold chevron, a tick-all box, the name, its size and what in it needs
  // looking at. The failing / running counts stay visible while the group is folded - that is the
  // whole point of them.
  const renderGroupHead = (g) => {
    const folded = isCollapsed(g.key);
    const allTicked = g.items.length > 0 && g.items.every(s => selected.has(s.ID));
    return (
      <div className={`flex items-center gap-2 min-w-0 ${g.depth ? 'pl-6' : ''}`}>
        <input type="checkbox" checked={allTicked} onChange={() => toggleSelectGroup(g.items)}
          title="Select every job in this group" className="h-3.5 w-3.5 shrink-0 rounded border-gray-300 accent-blue-600" />
        <button onClick={() => toggleGroup(g.key)} className="flex items-center gap-1.5 min-w-0 text-left group">
          <ChevronDown size={14} className={`shrink-0 text-gray-400 transition-transform ${folded ? '-rotate-90' : ''}`} />
          {groupBy === 'folder' && !g.depth && <FolderOpen size={13} className="shrink-0 text-amber-500" />}
          <span className={`text-xs truncate group-hover:text-blue-700 ${
            g.depth ? 'font-medium text-gray-600' : 'font-semibold text-gray-700'}`}>{g.label}</span>
          <span className="shrink-0 px-1.5 py-px rounded-full bg-white border border-gray-200 text-[10px] text-gray-500 tabular-nums">{g.items.length}</span>
        </button>
        {g.failed > 0 && (
          <span className="shrink-0 inline-flex items-center gap-1 text-[10px] font-medium text-red-600">
            <span className="h-1.5 w-1.5 rounded-full bg-red-500" />{g.failed} failing
          </span>
        )}
        {g.busy > 0 && (
          <span className="shrink-0 inline-flex items-center gap-1 text-[10px] font-medium text-blue-600">
            <span className="h-1.5 w-1.5 rounded-full bg-blue-500 animate-pulse" />{g.busy} running
          </span>
        )}
        {g.paused > 0 && <span className="shrink-0 text-[10px] text-gray-400">{g.paused} paused</span>}
      </div>
    );
  };

  // Why the list is empty — three different answers, and only one of them means "add one".
  // An empty list used to say "no schedules you can see" even when it was your own search that
  // emptied it, which sends people to an administrator over a typo.
  const emptyMessage = () => {
    if (schedules.length > 0) return (
      <>No job matches {q ? <>“<span className="font-medium">{q}</span>”</> : 'this filter'}.{' '}
        <button onClick={() => { setQ(''); setStatusFilter('all'); }} className="text-blue-600 hover:underline">Clear</button></>
    );
    if (scope === 'shared') return (
      <>Nobody has shared a schedule with you yet. Switch the selector to{' '}
        <span className="font-medium">All jobs</span> to see your own.</>
    );
    if (scope !== 'all') return (
      <>No schedules for <span className="font-medium">{scope === 'mine' ? myName || 'you' : scope}</span>.
        Switch the selector to <span className="font-medium">All jobs</span> to see the rest.</>
    );
    return (
      <>No schedules you can see. Click <span className="font-medium">New Schedule</span> to add one
        {can.anyOwner ? '' : ', or ask a schedule’s owner to share it with you'}.</>
    );
  };

  // ── The narrowed list, and the counts the chips above it show ───────────────
  // Counts are of what the SERVER returned (the scope selector's answer), not of what the chips
  // leave standing — a chip reading "2" that then filters the list down to 2 is the only way for
  // it to be readable as "there are 2 failing jobs" rather than "2 rows survive".
  const counts = useMemo(() => {
    let failed = 0, busy = 0, paused = 0, missed = 0, done = 0;
    for (const s of schedules) {
      if (isFailing(s, dayCtx)) failed++;
      if (isMissed(s, dayCtx)) missed++;
      if (isDoneNow(s, dayCtx)) done++;
      if (isBusyOn(s, dayCtx)) busy++;
      if (!s.ENABLED) paused++;
    }
    return { all: schedules.length, failed, busy, paused, missed, done };
  }, [schedules, dayCtx]);

  // ── Grouping ────────────────────────────────────────────────────────────────
  useEffect(() => { writePrefs({ groupBy, sortBy, collapsed, subGrain }); }, [groupBy, sortBy, collapsed, subGrain]);
  // Sub-grouping by level means nothing when the top level already IS the level, or there is none.
  const subOn = subGrain && groupBy !== 'grain' && groupBy !== 'none';
  // A rail pick belongs to one grouping; switching the grouping drops it rather than leaving the
  // list narrowed to a group the rail no longer shows.
  useEffect(() => { setRailGroup(null); }, [groupBy]);
  // Ticks survive a reload of the list only for rows that are still in it.
  useEffect(() => {
    setSelected(prev => {
      if (!prev.size) return prev;
      const ids = new Set(schedules.map(s => s.ID));
      const next = new Set([...prev].filter(id => ids.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [schedules]);

  /** The group a schedule falls in under the current mode. */
  const groupOf = useCallback((s) => {
    switch (groupBy) {
      case 'type':   return TYPE_FAMILY[s.VIEW_KIND || 'plan'] || shortView(s.VIEW_KIND || 'plan');
      case 'folder': return (s.FOLDER || '').trim() || UNFILED;
      case 'prefix': return namePrefix(s.NAME);
      case 'grain':  return grainOf(s.NAME);
      case 'owner':  return isMine(s) ? `You (${myName})` : (s.OWNER_USERNAME || '(unowned)');
      case 'status':
        if (isFailing(s, dayCtx)) return 'Failing';
        if (isBusyOn(s, dayCtx)) return 'Running';
        if (!s.ENABLED) return 'Paused';
        if (isMissed(s, dayCtx)) return 'Not run';
        return s.LAST_STATUS ? 'OK' : 'Not run yet';
      case 'time':   return cronBucket(s.CRON_EXPR);
      default:       return 'All jobs';
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groupBy, myName, dayCtx]);

  // Every folder already in use, for the modal's suggestions and the Move-to box.
  const folderNames = useMemo(() =>
    [...new Set(schedules.map(s => (s.FOLDER || '').trim()).filter(Boolean))]
      .sort((a, b) => a.localeCompare(b)), [schedules]);

  // Every server seen running or pinned, for the modal's Run on server suggestions:
  // schedules' last/pinned host, this server, and the hosts in the recent-runs log.
  const hostNames = useMemo(() =>
    [...new Set([
      ...schedules.flatMap(s => [s.LAST_HOST, s.RUN_HOST]),
      me,
      ...activity.map(r => r.HOST_NAME),
    ].map(h => (h || '').trim()).filter(Boolean))]
      .sort((a, b) => a.localeCompare(b)), [schedules, me, activity]);

  // Group order: the fixed orders where there is one, otherwise alphabetical with the catch-all last.
  const orderGroups = useCallback((keys) => {
    const fixed = groupBy === 'status' ? STATUS_GROUPS : groupBy === 'time' ? TIME_GROUPS
      : groupBy === 'grain' ? GRAIN_ORDER : null;
    if (fixed) return [...keys].sort((a, b) => fixed.indexOf(a) - fixed.indexOf(b));
    const last = new Set([UNFILED, '(unowned)', 'Loaders & checks (no files)']);
    return [...keys].sort((a, b) =>
      (last.has(a) - last.has(b)) || (b.startsWith('You (') - a.startsWith('You (')) || a.localeCompare(b));
  }, [groupBy]);

  // The rail: every group of the current mode over the WHOLE scoped list (like the chips, so a
  // count does not shrink as you type), with how many of each are failing / running.
  // With sub-grouping on, each group is followed by its levels (depth 1) - unless its only level is
  // "Other", which would be a child that just repeats its parent.
  const railGroups = useMemo(() => {
    const m = new Map();
    const bump = (g, s) => {
      g.n++;
      if (isFailing(s, dayCtx)) g.failed++;
      if (isBusyOn(s, dayCtx)) g.busy++;
    };
    for (const s of schedules) {
      const k = groupOf(s);
      const g = m.get(k) || { key: k, label: k, depth: 0, n: 0, failed: 0, busy: 0, subs: new Map() };
      bump(g, s);
      if (subOn) {
        const sk = grainOf(s.NAME);
        const sub = g.subs.get(sk) || { key: k + SUB_SEP + sk, label: sk, depth: 1, n: 0, failed: 0, busy: 0 };
        bump(sub, s);
        g.subs.set(sk, sub);
      }
      m.set(k, g);
    }
    const out = [];
    for (const k of orderGroups([...m.keys()])) {
      const g = m.get(k);
      out.push(g);
      const subs = GRAIN_ORDER.filter(x => g.subs.has(x));
      if (!(subs.length === 1 && subs[0] === 'Other')) for (const x of subs) out.push(g.subs.get(x));
    }
    return out;
  }, [schedules, groupOf, orderGroups, subOn, dayCtx]);

  // A status pill hides when its count falls to 0 (a Running job finishes). If that pill was the
  // active filter the list showed "0 of N" with no visible way out (14-Dec-2026) - fall back to All.
  useEffect(() => {
    if (statusFilter !== 'all' && loaded && !counts[statusFilter]) setStatusFilter('all');
  }, [statusFilter, counts, loaded]);

  const visibleSchedules = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return schedules.filter(s => {
      if (statusFilter === 'failed' && !isFailing(s, dayCtx)) return false;
      if (statusFilter === 'busy'   && !isBusyOn(s, dayCtx)) return false;
      if (statusFilter === 'paused' && s.ENABLED) return false;
      if (statusFilter === 'missed' && !isMissed(s, dayCtx)) return false;
      if (statusFilter === 'done'   && !isDoneNow(s, dayCtx)) return false;
      if (railGroup) {
        const k = groupOf(s);
        if (railGroup !== k && railGroup !== k + SUB_SEP + grainOf(s.NAME)) return false;
      }
      if (!needle) return true;
      // Searched against what the row SHOWS — name, owner, the friendly view label, its folder —
      // and what it DUMPS: the config carries the report slugs, levels and filter values, so
      // "vendor" finds ST-MJ-M-VND-TR by its MERGE_VENDOR_CODE split.
      return [s.NAME, s.OWNER_USERNAME, VIEW_LABELS[s.VIEW_KIND] || s.VIEW_KIND, TYPE_FAMILY[s.VIEW_KIND],
              s.FOLDER, s.DESCRIPTION, s.CONFIG_JSON]
        .some(v => String(v || '').toLowerCase().includes(needle));
    });
  }, [schedules, q, statusFilter, railGroup, groupOf, dayCtx]);

  // The visible list cut into its groups, each one sorted by the chosen key.
  const groupedSchedules = useMemo(() => {
    const ts = (d) => (d ? new Date(d).getTime() : NaN);
    const cmp = {
      name: (a, b) => String(a.NAME).localeCompare(String(b.NAME), undefined, { numeric: true }),
      // Paused jobs have no next run; they go to the bottom rather than the top.
      next: (a, b) => (ts(a.ENABLED ? a.NEXT_RUN : null) || Infinity) - (ts(b.ENABLED ? b.NEXT_RUN : null) || Infinity),
      last: (a, b) => (ts(b.LAST_RUN_AT) || 0) - (ts(a.LAST_RUN_AT) || 0),
      failing: (a, b) => (isFailing(b, dayCtx) - isFailing(a, dayCtx))
        || (isMissed(b, dayCtx) - isMissed(a, dayCtx))
        || (isBusyOn(b, dayCtx) - isBusyOn(a, dayCtx))
        || String(a.NAME).localeCompare(String(b.NAME), undefined, { numeric: true }),
    }[sortBy] || (() => 0);
    const m = new Map();
    for (const s of visibleSchedules) {
      const k = groupOf(s);
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(s);
    }
    /* Flattened into SECTIONS - a group header, then (with sub-grouping) one header per level under
       it. Only a `leaf` section draws rows; a parent's own items are there for its counts and its
       tick-all box. `parent` is what folding the group hides. */
    const section = (key, label, depth, items, leaf, parent) => ({
      key, label, depth, items, leaf, parent,
      failed: items.filter(x => isFailing(x, dayCtx)).length,
      busy: items.filter(x => isBusyOn(x, dayCtx)).length,
      paused: items.filter(s => !s.ENABLED).length,
    });
    const out = [];
    for (const k of orderGroups([...m.keys()])) {
      const items = m.get(k).sort(cmp);
      const bySub = new Map();
      if (subOn) for (const s of items) {
        const sk = grainOf(s.NAME);
        if (!bySub.has(sk)) bySub.set(sk, []);
        bySub.get(sk).push(s);
      }
      const subs = GRAIN_ORDER.filter(x => bySub.has(x));
      const split = subOn && !(subs.length === 1 && subs[0] === 'Other');
      out.push(section(k, k, 0, items, !split, null));
      if (split) for (const x of subs) out.push(section(k + SUB_SEP + x, x, 1, bySub.get(x), true, k));
    }
    return out;
  }, [visibleSchedules, groupOf, orderGroups, sortBy, subOn, dayCtx]);

  // A search opens every group that has a hit — a match hidden inside a folded group is a match
  // you were not shown.
  const isCollapsed = (key) => groupBy !== 'none' && !q.trim() && (collapsed[groupBy] || []).includes(key);
  // A level header is hidden when its group is folded; a row shows only when its section is open.
  const isHidden = (g) => !!g.parent && isCollapsed(g.parent);
  const toggleGroup = (key) => setCollapsed(c => {
    const cur = new Set(c[groupBy] || []);
    if (cur.has(key)) cur.delete(key); else cur.add(key);
    return { ...c, [groupBy]: [...cur] };
  });
  const setAllCollapsed = (fold) => setCollapsed(c => ({
    ...c, [groupBy]: fold ? groupedSchedules.map(g => g.key) : [] }));

  const toggleSelect = (id) => setSelected(prev => {
    const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n;
  });
  // Ticks / unticks a whole group at once: all on unless every one of them already is.
  const toggleSelectGroup = (items) => setSelected(prev => {
    const n = new Set(prev);
    const all = items.every(s => n.has(s.ID));
    for (const s of items) { if (all) n.delete(s.ID); else n.add(s.ID); }
    return n;
  });
  const handleMoveToFolder = async () => {
    if (!selected.size) return;
    const folder = moveTo.replace(/\s+/g, ' ').trim();
    setMoving(true);
    try {
      const r = await moveDumpSchedulesToFolder([...selected], folder);
      const { updated = 0, skipped = 0 } = r.data || {};
      toast.success(`${updated} job${updated === 1 ? '' : 's'} moved to ${folder || UNFILED}`
        + (skipped ? ` · ${skipped} not yours to change` : ''));
      setSelected(new Set()); setMoveTo('');
      await loadSchedules();
    } catch (err) {
      toast.error(apiError(err, 'Move'));
    } finally { setMoving(false); }
  };

  // Chips double as filters: clicking the one already applied clears it back to All.
  const chip = (key, label, n, tone) => {
    const on = statusFilter === key;
    return (
      <button key={key} onClick={() => setStatusFilter(on && key !== 'all' ? 'all' : key)}
        className={`px-2 py-0.5 rounded-full text-[11px] font-medium border transition-colors ${
          on ? tone.on : `${tone.off} hover:bg-gray-50`}`}>
        {label} <span className="tabular-nums opacity-70">{n}</span>
      </button>
    );
  };

  return (
    <div className="space-y-3">
      {/* Header. Stacks on a phone: the title block and the toolbar each want the full width
          below ~640px, and a side-by-side row there squeezes the New Schedule button to an ellipsis. */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <h1 className="text-base font-semibold text-gray-900 flex items-center gap-1.5"
            title={`Produce report files to a folder automatically on a cron schedule. Times are in ${DEFAULT_TZ}.`}>
            <CalendarClock size={15} className="text-blue-600 shrink-0" />
            Dump Scheduler
            {/* Which planning-service this page is talking to. PROD and localhost share one
                database, so a run's server matters as much as its status. */}
            {me && (
              <span className="px-1.5 py-0.5 rounded bg-gray-100 text-gray-600 text-[10px] font-medium"
                title="This page is served by this host. Runs stamped with another host belong to a different server on the same database — only that server can stop them.">
                {me}
              </span>
            )}
          </h1>
        </div>
        <div className="flex flex-wrap items-center gap-2 sm:shrink-0">
          {/* Search. Narrows the rows already on screen — see visibleSchedules. */}
          <label className="relative flex-1 min-w-[9rem] sm:flex-none sm:w-48">
            <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none" />
            <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search jobs…"
              className="w-full pl-7 pr-7 py-1.5 rounded-xl border border-gray-200 bg-white text-xs text-gray-700 placeholder:text-gray-400" />
            {q && (
              <button onClick={() => setQ('')} title="Clear search"
                className="absolute right-1.5 top-1/2 -translate-y-1/2 p-0.5 rounded text-gray-400 hover:text-gray-600">
                <X size={12} />
              </button>
            )}
          </label>
          {/* Scope selector. Everybody gets All / Mine / Shared with me now that owners share
              jobs with named users (db-scripts/584); administrators also get one person's list. */}
          {(
            <select value={scope} onChange={e => setScope(e.target.value)}
              title={can.anyOwner
                ? "Whose schedules to list. You see everybody's."
                : 'Your own schedules, the ones other people shared with you, or both.'}
              className="px-2.5 py-1.5 rounded-xl border border-gray-200 bg-white text-xs text-gray-700 max-w-[13rem]">
              <option value="all">All jobs</option>
              <option value="mine">My jobs{myName ? ` (${myName})` : ''}</option>
              <option value="shared">Shared with me</option>
              {can.anyOwner && users.filter(u => u.username !== myName).map(u => (
                <option key={u.username} value={u.username}>
                  {u.full_name ? `${u.full_name} (${u.username})` : u.username}
                </option>
              ))}
            </select>
          )}
          <button onClick={openCreate} disabled={!can.manage}
            title={can.manage ? undefined : DENY.manage}
            className="px-3 py-1.5 rounded-xl font-semibold text-white bg-blue-700 hover:bg-blue-800 transition-colors flex items-center gap-2 whitespace-nowrap disabled:opacity-40 disabled:hover:bg-blue-700">
            <Plus size={16} /> <span className="sm:inline">New Schedule</span>
          </button>
        </div>
      </div>

      {/* Status chips — a count of the list and a one-click narrowing of it. Hidden while the
          first fetch is in flight so the page does not open with a row of zeroes. */}
      {loaded && schedules.length > 0 && (
        <div className="flex flex-wrap items-center gap-1 border-b border-gray-200">
          {(dayData.days?.length ? dayData.days : [null]).map((k, i) => {
            const key = i === 0 ? '' : k;
            const on = dayKey === key;
            const label = i === 0 ? 'Today' : dayLabel(new Date(`${k}T00:00:00`));
            return (
              <button key={k || 'today'} onClick={() => setDayKey(key)}
                title={i === 0 ? 'Live: has each job run today?' : `How each job did on ${k}`}
                className={`px-3 py-1.5 -mb-px text-xs font-medium border-b-2 transition-colors ${on
                  ? 'border-red-600 text-red-700' : 'border-transparent text-gray-500 hover:text-gray-800'}`}>
                {label}
              </button>
            );
          })}
        </div>
      )}
      {loaded && schedules.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {chip('all', 'All', counts.all, {
            on: 'bg-gray-800 text-white border-gray-800',
            off: 'bg-white text-gray-600 border-gray-200' })}
          {counts.done > 0 && chip('done', 'Done', counts.done, {
            on: 'bg-green-600 text-white border-green-600',
            off: 'bg-white text-green-700 border-green-300' })}
          {counts.busy > 0 && chip('busy', 'Running', counts.busy, {
            on: 'bg-blue-600 text-white border-blue-600',
            off: 'bg-white text-blue-700 border-blue-200' })}
          {counts.failed > 0 && chip('failed', 'Failing', counts.failed, {
            on: 'bg-red-600 text-white border-red-600',
            off: 'bg-white text-red-600 border-red-200' })}
          {counts.missed > 0 && chip('missed', 'Not run', counts.missed, {
            on: 'bg-amber-600 text-white border-amber-600',
            off: 'bg-white text-amber-700 border-amber-300' })}
          {counts.paused > 0 && chip('paused', 'Paused', counts.paused, {
            on: 'bg-gray-600 text-white border-gray-600',
            off: 'bg-white text-gray-500 border-gray-200' })}
          {(statusFilter !== 'all' || q || railGroup) && (
            <span className="text-[11px] text-gray-400 ml-1">
              showing {visibleSchedules.length} of {counts.all}
            </span>
          )}
          {/* Grouping / sort controls, pushed right on a wide screen. */}
          <div className="w-full sm:w-auto sm:ml-auto flex flex-wrap items-center gap-1.5 text-[11px] text-gray-500">
            <label className="flex items-center gap-1">
              Group by
              <select value={groupBy} onChange={e => setGroupBy(e.target.value)}
                className="px-2 py-1 rounded-lg border border-gray-200 bg-white text-[11px] text-gray-700">
                {GROUP_MODES.map(m => <option key={m.value} value={m.value}>{m.label}</option>)}
              </select>
            </label>
            {groupBy !== 'grain' && groupBy !== 'none' && (
              <label className="flex items-center gap-1 cursor-pointer" title="Split each group into Store / DC / RDC, read from the job name (ST- / DC- / RDC-)">
                <input type="checkbox" checked={subGrain} onChange={e => setSubGrain(e.target.checked)}
                  className="h-3.5 w-3.5 rounded border-gray-300 accent-blue-600" />
                then by Level
              </label>
            )}
            <label className="flex items-center gap-1">
              Sort
              <select value={sortBy} onChange={e => setSortBy(e.target.value)}
                className="px-2 py-1 rounded-lg border border-gray-200 bg-white text-[11px] text-gray-700">
                {SORT_MODES.map(m => <option key={m.value} value={m.value}>{m.label}</option>)}
              </select>
            </label>
            {groupBy !== 'none' && (
              <>
                <button onClick={() => setAllCollapsed(false)} className="px-2 py-1 rounded-lg border border-gray-200 bg-white hover:bg-gray-50">Expand all</button>
                <button onClick={() => setAllCollapsed(true)} className="px-2 py-1 rounded-lg border border-gray-200 bg-white hover:bg-gray-50">Collapse all</button>
              </>
            )}
          </div>
        </div>
      )}

      {/* Selection bar — only while something is ticked. Files the ticked jobs under one folder
          ('' = back to Unfiled); the server skips any the caller may not change. */}
      {selected.size > 0 && (
        <div className="flex flex-wrap items-center gap-2 px-3 py-2 rounded-xl border border-blue-200 bg-blue-50 text-xs text-blue-900">
          <span className="font-medium">{selected.size} selected</span>
          <span className="text-blue-300">·</span>
          <FolderOpen size={13} className="text-blue-600" />
          <input value={moveTo} onChange={e => setMoveTo(e.target.value)} list="dump-sched-move-folders"
            maxLength={100} placeholder="Folder name — blank = Unfiled"
            onKeyDown={e => { if (e.key === 'Enter') handleMoveToFolder(); }}
            className="w-56 px-2 py-1 rounded-lg border border-blue-200 bg-white text-xs text-gray-700" />
          <datalist id="dump-sched-move-folders">
            {folderNames.map(f => <option key={f} value={f} />)}
          </datalist>
          <button onClick={handleMoveToFolder} disabled={moving || !can.manage}
            title={can.manage ? undefined : DENY.manage}
            className="px-2.5 py-1 rounded-lg bg-blue-700 text-white font-medium hover:bg-blue-800 disabled:opacity-50 flex items-center gap-1">
            {moving && <Loader2 size={12} className="animate-spin" />} Move to folder
          </button>
          <button onClick={() => setSelected(new Set())} className="text-blue-700 hover:underline ml-auto">Clear selection</button>
        </div>
      )}

      {/* ── Schedules ───────────────────────────────────────────────────────────
          TWO renderings of the same list, because ten columns cannot be made to fit a phone and a
          horizontally-scrolling table is the worst of both: the NAME scrolls out of view, so every
          value you scroll to belongs to a row you can no longer identify. Above `lg` the table;
          below it a card per schedule, built from the same renderStatus / renderOwner /
          renderActions pieces so the two cannot drift apart. */}
      <div className="flex items-start gap-3">
      {/* The rail — every group of the current Group by, with its size and how many are failing.
          A click narrows the list to that group; the same pick is a dropdown below `lg`. */}
      {loaded && groupBy !== 'none' && railGroups.length > 1 && (
        <aside className="hidden lg:block w-56 shrink-0 sticky top-2 bg-white rounded-xl border border-gray-200 shadow-sm overflow-hidden">
          <div className="px-3 py-2 border-b border-gray-100 text-[10px] font-semibold uppercase tracking-wider text-gray-400">
            {GROUP_MODES.find(m => m.value === groupBy)?.label}
          </div>
          <nav className="max-h-[calc(100vh-14.5rem)] overflow-y-auto py-1">
            {[{ key: null, n: counts.all, failed: counts.failed, busy: counts.busy }, ...railGroups].map(g => {
              const on = railGroup === g.key;
              return (
                <button key={g.key ?? '__all'} onClick={() => setRailGroup(on ? null : g.key)}
                  title={g.label || 'All jobs'}
                  className={`w-full flex items-center gap-1.5 ${g.depth ? 'pl-7 pr-3 py-1 text-[11px]' : 'px-3 py-1.5 text-xs'} text-left transition-colors ${
                    on ? 'bg-blue-50 text-blue-800 font-medium' : 'text-gray-700 hover:bg-gray-50'} ${
                    g.key === null ? 'border-b border-gray-100 mb-1' : ''}`}>
                  {groupBy === 'folder' && g.key !== null && !g.depth && <FolderOpen size={12} className="shrink-0 text-gray-400" />}
                  <span className={`truncate flex-1 ${g.depth ? 'text-gray-500' : ''}`}>{g.label ?? 'All jobs'}</span>
                  {g.busy > 0 && <span className="shrink-0 h-1.5 w-1.5 rounded-full bg-blue-500 animate-pulse" title={`${g.busy} running`} />}
                  {g.failed > 0 && (
                    <span className="shrink-0 px-1 rounded bg-red-50 text-red-600 text-[10px] font-semibold tabular-nums" title={`${g.failed} failing`}>
                      {g.failed}
                    </span>
                  )}
                  <span className="shrink-0 text-[10px] text-gray-400 tabular-nums">{g.n}</span>
                </button>
              );
            })}
          </nav>
        </aside>
      )}
      <div className="flex-1 min-w-0 space-y-2">
      {/* Below `lg` the rail is a dropdown. */}
      {loaded && groupBy !== 'none' && railGroups.length > 1 && (
        <select value={railGroup ?? ''} onChange={e => setRailGroup(e.target.value || null)}
          className="lg:hidden w-full px-2.5 py-1.5 rounded-xl border border-gray-200 bg-white text-xs text-gray-700">
          <option value="">All groups ({counts.all})</option>
          {railGroups.map(g => (
            <option key={g.key} value={g.key}>{g.depth ? '\u00a0\u00a0\u00a0— ' : ''}{g.label} ({g.n}{g.failed ? ` · ${g.failed} failing` : ''})</option>
          ))}
        </select>
      )}
      <div className="bg-white rounded-xl border border-gray-200 shadow-sm overflow-hidden">
        {/* Desktop: the table — SIX columns, not ten. The old one gave each fact its own column and
            every one of them then wrapped to two or three lines, so a row was a block of text with
            no shape. Facts that are read together are now in one cell (what it dumps under its
            name; when it next fires under its cron; how long ago it last ran under its status), and
            every cell but the first is a single line. Capped at 80vh so a long list scrolls INSIDE
            the card, with the header pinned. */}
        <div className="hidden lg:block overflow-auto max-h-[calc(100vh-12rem)]">
          <table className="w-full text-sm">
            <thead className="sticky top-0 z-10">
              <tr className="bg-gray-50 text-xs text-gray-500 uppercase tracking-wide">
                {['', 'Job', 'Owner', 'Schedule', 'Last run', 'Actions'].map((h, i) => (
                  <th key={i} className={`px-3 py-2.5 text-left font-semibold whitespace-nowrap border-b border-gray-200 ${h === 'Actions' ? 'sticky right-0 bg-gray-50' : ''}`}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {/* Skeleton, not the empty state: "No schedules you can see" reads as a permissions
                  problem, and showing it for the second the first fetch takes is simply untrue. */}
              {!loaded && Array.from({ length: 4 }).map((_, i) => (
                <tr key={`sk${i}`}>
                  <td colSpan={6} className="px-3 py-3">
                    <div className="h-4 rounded bg-gray-100 animate-pulse" style={{ width: `${85 - i * 12}%` }} />
                  </td>
                </tr>
              ))}
              {loaded && visibleSchedules.length === 0 && (
                <tr><td colSpan={6} className="px-3 py-8 text-center text-gray-400 text-xs">{emptyMessage()}</td></tr>
              )}
              {groupedSchedules.filter(g => !isHidden(g)).map(g => (
                <React.Fragment key={`g:${g.key}`}>
                  {groupBy !== 'none' && (
                    <tr className={g.depth ? 'bg-gray-50/40' : 'bg-gray-50/80'}>
                      <td colSpan={6} className="px-3 py-1.5">{renderGroupHead(g)}</td>
                    </tr>
                  )}
              {g.leaf && !isCollapsed(g.key) && g.items.map(s => (
                <React.Fragment key={s.ID}>
                  <tr className={`hover:bg-gray-50 ${!s.ENABLED ? 'opacity-55' : ''} ${selected.has(s.ID) ? 'bg-blue-50/50' : ''}`}>
                    <td className="px-3 py-2.5 align-top">
                      <div className="flex items-center gap-2">
                        <input type="checkbox" checked={selected.has(s.ID)} onChange={() => toggleSelect(s.ID)}
                          title="Select (for Move to folder)" className="h-3.5 w-3.5 rounded border-gray-300 accent-blue-600" />
                      </div>
                    </td>
                    {/* JOB — the name, then what it actually produces. The kind used to be a column
                        of its own two cells away from the levels it qualifies. */}
                    <td className="px-3 py-2.5 align-top max-w-[28rem]">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="font-medium text-gray-800 truncate" title={s.NAME}>{s.NAME}</span>
                        {s.RUN_ONCE ? <span className="shrink-0 px-1.5 py-0.5 rounded bg-purple-100 text-purple-700 text-[9px] font-semibold">ONCE</span> : null}
                        {s.FOLDER && groupBy !== 'folder' && (
                          <span className="shrink-0 inline-flex items-center gap-0.5 px-1.5 py-px rounded bg-amber-50 text-amber-700 text-[10px]" title="Folder">
                            <FolderOpen size={10} />{s.FOLDER}
                          </span>
                        )}
                      </div>
                      <div className="mt-1 flex items-start gap-1.5 min-w-0">
                        <span className="shrink-0 px-1.5 py-px rounded bg-gray-100 text-gray-500 text-[10px] font-medium whitespace-nowrap">
                          {shortView(s.VIEW_KIND || 'plan')}
                        </span>
                        <div className="min-w-0 text-[11px] text-gray-500 leading-snug">{dumpSummary(s)}</div>
                      </div>
                    </td>
                    {/* Owner. "you" rather than your own login name — the point of the column is
                        telling your jobs apart from other people's at a glance, and your username
                        repeated down the list does not. */}
                    <td className="px-3 py-2.5 align-top text-xs whitespace-nowrap">{renderOwner(s)}</td>
                    {/* SCHEDULE — when it fires and when that next is. The raw cron is on the
                        tooltip: same fact, in a form nobody reads at a glance, on every row. */}
                    <td className="px-3 py-2.5 align-top text-xs whitespace-nowrap">
                      <span title={s.CRON_EXPR} className="text-gray-600 border-b border-dotted border-gray-300">
                        {describeCron(s.CRON_EXPR, s.RUN_ONCE)}
                      </span>
                      <span className="block text-[10px] text-gray-400" title={s.ENABLED ? fmt(s.NEXT_RUN) : undefined}>
                        {s.ENABLED ? `next ${relTime(s.NEXT_RUN)}` : 'paused'}
                      </span>
                      {s.END_AT && <span className="block text-[10px] text-amber-600">expires {fmt(s.END_AT)}</span>}
                    </td>
                    {/* LAST RUN — the outcome and how long ago, together. They were two columns
                        apart, and the absolute stamp made you do the subtraction on every row. */}
                    <td className="px-3 py-2.5 align-top whitespace-nowrap">
                      {renderStatus(s)}
                      {!dayCtx && s.LAST_RUN_AT && !(slotState(s) && slotState(s).kind !== 'ran') && (
                        <span className="block text-[10px] text-gray-400 mt-0.5" title={fmt(s.LAST_RUN_AT)}>
                          {whenLabel(s.LAST_RUN_AT)}
                          {/* How long that run took - only for a finished run (a running one has no
                              duration yet; its progress shows in the status badge). */}
                          {!isBusy(s.LAST_STATUS) && s.LAST_DURATION_MS != null && (
                            <span className="text-gray-500"> · took {fmtDur(s.LAST_DURATION_MS)}</span>
                          )}
                        </span>
                      )}
                    </td>
                    <td className="px-3 py-2.5 align-top sticky right-0 bg-white shadow-[-6px_0_6px_-6px_rgba(0,0,0,0.12)]">{renderActions(s, { history: true })}</td>
                  </tr>
                  {expanded === s.ID && (
                    <tr className="bg-gray-50/60">
                      <td colSpan={6} className="px-4 py-3">{renderRunHistory(s)}</td>
                    </tr>
                  )}
                </React.Fragment>
              ))}
                </React.Fragment>
              ))}
            </tbody>
          </table>
        </div>

        {/* Phone / tablet: one card per schedule, same data, no horizontal scroll. */}
        <div className="lg:hidden divide-y divide-gray-100">
          {!loaded && Array.from({ length: 3 }).map((_, i) => (
            <div key={`skc${i}`} className="p-3 space-y-2">
              <div className="h-4 w-1/2 rounded bg-gray-100 animate-pulse" />
              <div className="h-3 w-2/3 rounded bg-gray-100 animate-pulse" />
            </div>
          ))}
          {loaded && visibleSchedules.length === 0 && (
            <div className="px-3 py-8 text-center text-gray-400 text-xs">{emptyMessage()}</div>
          )}
          {groupedSchedules.filter(g => !isHidden(g)).map(g => (
            <React.Fragment key={`gc:${g.key}`}>
              {groupBy !== 'none' && <div className={`px-3 py-1.5 ${g.depth ? 'bg-gray-50/40' : 'bg-gray-50/80'}`}>{renderGroupHead(g)}</div>}
          {g.leaf && !isCollapsed(g.key) && g.items.map(s => (
            <div key={s.ID} className={`p-3 ${!s.ENABLED ? 'opacity-60' : ''} ${selected.has(s.ID) ? 'bg-blue-50/50' : ''}`}>
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="font-medium text-gray-800 text-sm flex items-center gap-1.5">
                    <input type="checkbox" checked={selected.has(s.ID)} onChange={() => toggleSelect(s.ID)}
                      className="h-3.5 w-3.5 shrink-0 rounded border-gray-300 accent-blue-600" />
                    <span className="truncate">{s.NAME}</span>
                    {s.RUN_ONCE ? <span className="shrink-0 px-1.5 py-0.5 rounded bg-purple-100 text-purple-700 text-[9px] font-semibold">ONCE</span> : null}
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px] text-gray-500">
                    <span>{shortView(s.VIEW_KIND || 'plan')}</span>
                    <span className="text-gray-300">·</span>
                    <span className="inline-flex items-center gap-1">{renderOwner(s)}</span>
                  </div>
                </div>
                <div className="shrink-0 text-right">{renderStatus(s)}</div>
              </div>

              {/* Same grouping as the table: what it dumps sits under the name, and the two
                  timing facts are one line each rather than four labelled boxes. */}
              <div className="mt-1.5 text-[11px] text-gray-500 leading-snug">{dumpSummary(s)}</div>
              <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-gray-500">
                <span title={s.CRON_EXPR} className="border-b border-dotted border-gray-300">
                  {describeCron(s.CRON_EXPR, s.RUN_ONCE)}
                </span>
                <span className="text-gray-300">·</span>
                <span className="text-gray-400" title={s.ENABLED ? fmt(s.NEXT_RUN) : undefined}>
                  {s.ENABLED ? `next ${relTime(s.NEXT_RUN)}` : 'paused'}
                </span>
                {s.LAST_RUN_AT && (
                  <>
                    <span className="text-gray-300">·</span>
                    <span className="text-gray-400" title={fmt(s.LAST_RUN_AT)}>last {whenLabel(s.LAST_RUN_AT)}</span>
                  </>
                )}
              </div>

              <div className="mt-2.5 flex items-center justify-between gap-2">
                <button onClick={() => toggleRuns(s)}
                  className={`inline-flex items-center gap-1 text-[11px] font-medium transition-colors ${
                    expanded === s.ID ? 'text-blue-600' : 'text-gray-400 hover:text-blue-600'}`}>
                  <History size={13} /> Run history
                </button>
                {renderActions(s)}
              </div>

              {expanded === s.ID && (
                <div className="mt-2.5 rounded-lg bg-gray-50/60 p-2.5">{renderRunHistory(s)}</div>
              )}
            </div>
          ))}
            </React.Fragment>
          ))}
        </div>
      </div>
      </div>
      </div>

      {/* Recent Activity feed removed: run history is read per job, from the history icon on
          each row. The `activity` list is still loaded — it drives polling and the RUNNING pill. */}

      {modalOpen && (
        <ScheduleModal
          form={form} setForm={setForm} fys={fys} levelOpts={levelOpts}
          filterOpts={form.viewKind === GR_VIEW ? (grFilterOpts || {}) : filterOpts}
          preview={preview} saving={saving} setCfg={setCfg} setFilter={setFilter}
          setColFilter={setColFilter}
          onClose={() => setModalOpen(false)} onSave={handleSave}
          canManage={can.manage && form.myAccess !== 'view'} canAnyRole={can.anyRole} canAnyOwner={can.anyOwner}
          myRoles={myRoles} roleOptions={allRoles.length ? allRoles : myRoles}
          userOptions={users} myName={myName} folderOptions={folderNames} hostOptions={hostNames}
          shareAvailable={can.share !== false}
        />
      )}
    </div>
  );
}

// ── Run on server picker ────────────────────────────────────────────────────
// Free-text input with its own suggestion list (replaces a <datalist>, which in Chrome
// only suggested entries matching what was already typed, so a filled box showed one
// server). Typing filters by keyword anywhere in the name; when the box already holds
// a known server, focusing it lists every server. A name not in the list is kept as typed.
function HostCombo({ value, onChange, options = [], className = '' }) {
  const [open, setOpen] = useState(false);
  const [hi, setHi] = useState(-1);
  const boxRef = useRef(null);

  useEffect(() => {
    const close = e => { if (boxRef.current && !boxRef.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, []);

  const q = (value || '').trim().toLowerCase();
  const exact = options.some(o => o.toLowerCase() === q);
  const list = !q || exact ? options : options.filter(o => o.toLowerCase().includes(q));

  const pick = v => { onChange(v); setOpen(false); setHi(-1); };
  const onKey = e => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); setHi(h => Math.min(list.length - 1, h + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setHi(h => Math.max(-1, h - 1)); }
    else if (e.key === 'Enter' && open && hi >= 0 && list[hi]) { e.preventDefault(); pick(list[hi]); }
    else if (e.key === 'Escape') setOpen(false);
  };

  return (
    <div ref={boxRef} className="relative">
      <input value={value} maxLength={150} autoComplete="off" spellCheck={false}
        onChange={e => { onChange(e.target.value); setOpen(true); setHi(-1); }}
        onFocus={() => setOpen(true)} onKeyDown={onKey}
        placeholder="Type to search, e.g. DataCenter — blank = any server"
        className={`${className} pr-14`} />
      {value && (
        <button type="button" onClick={() => pick('')} title="Clear (any server)"
          className="absolute right-7 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600 text-sm leading-none">×</button>
      )}
      <button type="button" tabIndex={-1} onClick={() => setOpen(o => !o)} title="Show servers"
        className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600 text-[10px]">▼</button>
      {open && (
        <div className="absolute z-50 mt-1 w-full bg-white border border-gray-200 rounded-lg shadow-lg max-h-52 overflow-y-auto">
          <button type="button" onMouseDown={e => e.preventDefault()} onClick={() => pick('')}
            className={`w-full text-left px-3 py-1.5 text-xs hover:bg-gray-50 ${!value ? 'text-blue-600 font-medium' : 'text-gray-400'}`}>
            Any server
          </button>
          {list.length === 0 ? (
            <p className="px-3 py-1.5 text-xs text-gray-400">
              No known server matches — “{value.trim()}” will be saved as typed.
            </p>
          ) : list.map((h, i) => (
            <button key={h} type="button" onMouseDown={e => e.preventDefault()} onClick={() => pick(h)}
              className={`w-full text-left px-3 py-1.5 text-sm hover:bg-blue-50 hover:text-blue-700
                ${i === hi ? 'bg-blue-50 text-blue-700' : ''}
                ${h.toLowerCase() === q ? 'font-medium text-blue-700' : 'text-gray-700'}`}>
              {h}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// ── Create / Edit modal ─────────────────────────────────────────────────────
function ScheduleModal({ form, setForm, fys, levelOpts, filterOpts, preview, saving, setCfg, setFilter,
                         setColFilter, onClose, onSave,
                         canManage = true, roleOptions = [], myRoles = [], canAnyRole = false,
                         canAnyOwner = false, userOptions = [], myName = '', folderOptions = [], hostOptions = [],
                         shareAvailable = true }) {
  const set = (patch) => setForm(f => ({ ...f, ...patch }));
  // Sharing is the owner's call (or an administrator's) — a new schedule and a copy are the caller's own.
  const canShare = canManage && (canAnyOwner || (form.myAccess || 'owner') === 'owner');
  const [userQuery, setUserQuery] = useState('');
  const [shareErr, setShareErr] = useState('');
  const ownerKey = String(form.owner || myName || '').toLowerCase();
  const pickedKeys = new Set((form.sharedUsers || []).map(x => x.username.toLowerCase()));
  // Users who can still be added: not the owner, not already on the list.
  const pickable = userOptions.filter(u => {
    const k = u.username.toLowerCase();
    return k !== ownerKey && !pickedKeys.has(k);
  });
  const addShareUser = (raw) => {
    const q = String(raw || '').trim();
    if (!q) return;
    const ql = q.toLowerCase();
    // Match a login exactly, else a unique display-name match; with no user list, take the login as typed.
    const exact = userOptions.find(u => u.username.toLowerCase() === ql);
    const byName = userOptions.filter(u => (u.full_name || '').toLowerCase() === ql);
    const hit = exact || (byName.length === 1 ? byName[0] : null);
    const login = hit ? hit.username : (userOptions.length ? null : q);
    if (!login) { setShareErr(`No user called “${q}”.`); return; }
    if (login.toLowerCase() === ownerKey) { setShareErr('That is the owner — they already see it.'); return; }
    if (pickedKeys.has(login.toLowerCase())) { setShareErr(`${login} is already on the list.`); return; }
    setShareErr('');
    setUserQuery('');
    setForm(f => ({ ...f, sharedUsers: [...(f.sharedUsers || []), { username: login, access: 'view' }] }));
  };
  const { cronExpr } = buildTrigger(form);
  const isOnce = form.freq === 'once';
  const fmtOpts = FORMATS_BY_VIEW[form.viewKind] || FORMATS_BY_VIEW.plan;
  const isStorePlan = STORE_PLAN_VIEWS.has(form.viewKind);
  const isSubLevel = form.viewKind === 'month_sublevel';
  // D-Monthly views report on FY_MONTH, so the period picker offers the 12 fiscal months (APR…MAR)
  // where every other view offers week numbers, and the split checkbox reads "Month-wise split".
  // Same split as DReport.jsx's `sfm` variant (periodSel / periodBody / PERIOD_COL).
  const isMonth = MONTH_VIEWS.has(form.viewKind);
  // The KPI load writes no files: no Weeks/Months picker, no Level, no Format, no split/Parallel,
  // no Dump folder. Its whole scope is FY + one CALENDAR month (or CURRENT / ALL).
  const isKpi = KPI_LOAD_VIEWS.has(form.viewKind);
  const isMis = form.viewKind === MIS_VIEW;
  const isInv = form.viewKind === INV_VIEW;
  const isVib = form.viewKind === VIB_VIEW;
  const isMisLoad = form.viewKind === MIS_LOAD_VIEW;
  const isMisHealth = form.viewKind === MIS_HEALTH_VIEW;
  const isFresh = form.viewKind === FRESH_VIEW;
  const [mailUsers, setMailUsers] = useState([]);
  useEffect(() => { if (isFresh && !mailUsers.length) getDumpMailUsers().then(setMailUsers); }, [isFresh, mailUsers.length]);
  const isVarPoLoad = form.viewKind === VAR_PO_LOAD_VIEW;
  const isMonthStk = form.viewKind === MONTH_STK_LOAD_VIEW;
  const isDayVarRef = form.viewKind === DAY_VAR_REF_LOAD_VIEW;
  const isAjayPipe = form.viewKind === AJAY_PIPE_VIEW;
  const isCcRebuild = form.viewKind === CC_REBUILD_VIEW;
  const isChainWait = form.viewKind === OPEN_STOCK_LOAD_VIEW || form.viewKind === AUTO_SALE_DAILY_VIEW;
  const isDayRef = form.viewKind === DAY_REF_LOAD_VIEW;
  const isChain = isChainWait || isDayRef;
  const isBin = form.viewKind === BIN_VIEW;
  /* The weekly Purchase Plan dump. Report-shaped in its output (levels x formats x week split) but
     with a period axis of its own: `weekRule` picks between the current week resolved on every
     firing and an explicit FY + week list, so the FY/Weeks pair below is shown only for the latter. */
  const isPp = form.viewKind === PP_VIEW;
  const isGr = form.viewKind === GR_VIEW;
  const ppFixed = isPp && form.config.weekRule === 'fixed';
  /* The plan's OWN RDCs and categories, read from AKS_GOLD.PURCHASE_PLAN by the same call the
     Purchase Plan page's Filter Output row makes - never assumed - and fetched only when this kind
     is chosen. It needs the Purchase Plan permission, so an account without it gets empty pickers
     and a save that still works: no filters means the whole plan, which is what most schedules want. */
  const [ppOpts, setPpOpts] = useState(null);
  useEffect(() => {
    if (!isPp || ppOpts) return;
    getAksPpParams()
      .then(({ data }) => setPpOpts({ RDC_CD: data.rdcs || [], MAJ_CAT: data.majCats || [] }))
      .catch(() => setPpOpts({}));
  }, [isPp, ppOpts]);
  /* The bin table's OWN filter values (WERKS = DH24/DW01, the ten floors, ...). Read from the table
     by /sf-bin-params, never assumed - the same call the Bin Wise page makes - and fetched only
     when this kind is actually chosen, since it is useless to every other schedule. */
  const [binOpts, setBinOpts] = useState(null);
  useEffect(() => {
    if (!isBin || binOpts) return;
    getSfBinParams()
      .then(({ data }) => setBinOpts(data.options || {}))
      // Empty pickers, and the save still works: no filters means the whole snapshot, which is
      // what a bin dump is for.
      .catch(() => setBinOpts({}));
  }, [isBin, binOpts]);
  /* The Day Wise Trend, written to a folder. Its vocabulary - 143 dimensions, the stock-tag
     catalogue and the sale measures - is read from the engine when this kind is chosen, never
     mirrored here: a copy would drift the first time a master gained a column, and this form would
     then offer a dimension the dump cannot group by. */
  const isDayTrend = form.viewKind === DAY_TREND_VIEW;
  const [dtOpts, setDtOpts] = useState(null);
  useEffect(() => {
    if (!isDayTrend || dtOpts) return;
    getSfDayTrendParams()
      .then(({ data }) => setDtOpts(data))
      // Empty pickers and a save that still works: no picks means the workbook's own default
      // grain, which is what most schedules want.
      .catch(() => setDtOpts({}));
  }, [isDayTrend, dtOpts]);
  // Flattened for the dropdowns, which take a flat option list. The engine groups them (Fact /
  // Store master / Product master) and the group name rides in the label so a reader can tell
  // MAJ_CAT the fact stamp from a master column with a similar name.
  const dtDimOpts = useMemo(() => (dtOpts?.dims || []).flatMap(
    g => (g.cols || []).map(c => ({ value: c, label: `${c}  ·  ${g.label}` }))), [dtOpts]);
  // The saved Day Wise Trend Reports a schedule may dump instead of an inline grain.
  const [dtReports, setDtReports] = useState(null);
  useEffect(() => {
    if (!isDayTrend || dtReports) return;
    let me = '';
    try { me = currentUsername(); } catch { /* default */ }
    listSfDayTrendReports(me)
      .then(({ data }) => setDtReports(data.reports || []))
      .catch(() => setDtReports([]));
  }, [isDayTrend, dtReports]);
  const dtRep = !!form.config.reportSlug;
  /* For the kinds whose per-level values live in colFilters (Day Wise Trend, TNA, SCM, Bin Wise),
     a column that is a Level shows its values UNDER the Level only - Optional Filters is for the
     other columns. Same data, one place, as on the MIS Report kind. */
  const levelCols = useMemo(() => new Set(form.config.levels || []), [form.config.levels]);
  const nonLevelCf = useMemo(() => Object.fromEntries(Object.entries(form.config.colFilters || {})
    .filter(([k]) => !levelCols.has(k))), [form.config.colFilters, levelCols]);
  // Rebuild colFilters from the Optional Filters pick, keeping the Level columns' values as they are.
  const setFilterDims = (dims) => setForm(f => {
    const lv = new Set(f.config.levels || []);
    const next = Object.fromEntries(Object.entries(f.config.colFilters || {}).filter(([k]) => lv.has(k)));
    // Values already picked for dimensions that survive are kept; the rest are dropped outright -
    // a value list for a dimension nobody is filtering on would narrow the next run invisibly.
    dims.filter(d => !lv.has(d)).forEach(d => { next[d] = f.config.colFilters?.[d] || []; });
    return { ...f, config: { ...f.config, colFilters: next } };
  });
  // Split by for those kinds: a Level that is unticked takes its picked values with it (as on MIS
  // Report) instead of leaving them behind as a filter nobody asked for.
  const setSplitLevels = (v) => setForm(f => {
    const gone = (f.config.levels || []).filter(l => !v.includes(l));
    const cf = { ...(f.config.colFilters || {}) };
    gone.forEach(l => { delete cf[l]; });
    return { ...f, config: { ...f.config, levels: v, colFilters: cf } };
  });
  const clearNonLevelCf = () => setForm(f => {
    const lv = new Set(f.config.levels || []);
    return { ...f, config: { ...f.config, colFilters: Object.fromEntries(
      Object.entries(f.config.colFilters || {}).filter(([k]) => lv.has(k))) } };
  });
  const dtFilterDims = useMemo(() => Object.keys(nonLevelCf), [nonLevelCf]);
  /* The TNA extract, written to a folder. Its vocabulary - 30 dimensions, 13 measures, 37 stages
     and the six things a stage block can hold - is read from the engine when this kind is chosen,
     never mirrored here: a copy would drift the first time SRM added a stage, and this form would
     then offer one the dump cannot ask for. */
  const isTna = form.viewKind === TNA_VIEW;
  const [tnaOpts, setTnaOpts] = useState(null);
  useEffect(() => {
    if (!isTna || tnaOpts) return;
    getSfTnaParams()
      .then(({ data }) => setTnaOpts(data))
      // Empty pickers and a save that still works: no picks means the engine's own defaults, which
      // is what most schedules want.
      .catch(() => setTnaOpts({}));
  }, [isTna, tnaOpts]);
  // The saved TNA Reports a schedule may dump instead of an inline grain.
  const [tnaReports, setTnaReports] = useState(null);
  useEffect(() => {
    if (!isTna || tnaReports) return;
    let me = '';
    try { me = currentUsername(); } catch { /* default */ }
    listSfTnaReports(me)
      .then(({ data }) => setTnaReports(data.reports || []))
      .catch(() => setTnaReports([]));
  }, [isTna, tnaReports]);
  const tnaRep = !!form.config.reportSlug;
  /* A saved PO Pending report: the list of reports and the engine's filterable columns (the split
     vocabulary), both fetched only when this kind is chosen. */
  const isVpp = VPO_VIEWS.has(form.viewKind);
  const isVpoRpt = form.viewKind === VAR_PO_RPT_VIEW;
  const vppName = isVpoRpt ? 'PO Variant' : 'PO Pending';
  // Keyed by kind, so switching between the two PO kinds re-reads the right list.
  const [vppReports, setVppReports] = useState({});
  const [vppOptsBy, setVppOptsBy] = useState({});
  const vppOpts = vppOptsBy[form.viewKind] || null;
  useEffect(() => {
    if (!isVpp || vppReports[form.viewKind]) return;
    const vk = form.viewKind;
    let me = '';
    try { me = currentUsername(); } catch { /* default */ }
    (vk === VAR_PO_RPT_VIEW ? listSfVarPoReports(me) : listSfVarPoPendReports(me))
      .then(({ data }) => setVppReports(r => ({ ...r, [vk]: data.reports || [] })))
      .catch(() => setVppReports(r => ({ ...r, [vk]: [] })));
    // The split vocabulary: the PO Pending page's filterable columns, or the PO Variant page's dims.
    (vk === VAR_PO_RPT_VIEW ? getSfVarPoParams() : getSfVarPoPendParams())
      .then(({ data }) => setVppOptsBy(o => ({ ...o, [vk]: ((vk === VAR_PO_RPT_VIEW ? data.dims : data.filterGroups) || [])
        .flatMap(g => (g.cols || []).map(c => ({ value: c, label: `${c}  ·  ${g.label}` }))) })))
      .catch(() => setVppOptsBy(o => ({ ...o, [vk]: [] })));
  }, [isVpp, form.viewKind, vppReports]);
  const vppList = vppReports[form.viewKind] || null;
  /* The split column's values for a PO schedule, for its "which values" picker. Keyed kind|column
     so switching kind or column never shows another one's list. Read from the engine's own filter
     list (the whole PO book, not the chosen report's slice - the report's filters are applied when
     the schedule fires, so a value outside them simply gets no file). */
  const [vppValsBy, setVppValsBy] = useState({});
  const vppValKey = `${form.viewKind}|${form.config.level || ''}`;
  useEffect(() => {
    const col = form.config.level;
    if (!isVpp || !col || vppValsBy[vppValKey]) return;
    setVppValsBy(m => ({ ...m, [vppValKey]: { loading: true, values: [] } }));
    (form.viewKind === VAR_PO_RPT_VIEW ? getSfVarPoValues : getSfVarPoPendValues)({ dim: col })
      .then(({ data }) => setVppValsBy(m => ({ ...m, [vppValKey]: { values: data.values || [] } })))
      .catch(e => setVppValsBy(m => ({ ...m, [vppValKey]: { values: [],
        error: e.response?.data?.detail || e.response?.data?.error || e.message } })));
    // vppValsBy is read only to skip lists already asked for, so it stays out of the deps.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isVpp, vppValKey]);
  const vppLevelVals = vppValsBy[vppValKey] || { values: [] };
  const tnaDimOpts = useMemo(() => (tnaOpts?.dims || []).flatMap(
    g => (g.cols || []).map(c => ({ value: c, label: `${c}  ·  ${g.label}` }))), [tnaOpts]);
  /* Stages carry how many lines each has ever stamped, so a stage this extract never uses is
     visible as empty BEFORE it is ticked into a nightly dump of blank columns. */
  const tnaStageOpts = useMemo(() => (tnaOpts?.stages || []).map(s => ({
    value: s,
    label: `${tnaOpts?.stageLabels?.[s] || s}${tnaOpts?.stageUse?.[s] === 0 ? '  ·  unused' : ''}`,
  })), [tnaOpts]);
  /* An SCM REPORT, written to a folder. TWO fetches, and the split is the point:

       the CATALOGUE  (/sf-scm-reports) is the seven reports with their columns, tick-lists and
                      anchor kind. It touches no warehouse, so it is fetched as soon as this kind
                      is chosen and is what fills the report picker.
       the PARAMS     (/sf-scm-params) are the chosen report's actual VALUES - which stores, which
                      floors, which categories - and that IS a scan of the view, so it is fetched
                      only once a report has been picked, and re-fetched when the pick changes.

     Neither is mirrored in this file. The seven differ only in a column catalogue and this form
     re-shapes itself from whichever one is chosen, which is the whole reason there is one view
     kind here and not seven. */
  const isScm = form.viewKind === SCM_VIEW;
  const [scmCat, setScmCat] = useState(null);
  useEffect(() => {
    if (!isScm || scmCat) return;
    getScmReports()
      .then(({ data }) => setScmCat(data.reports || []))
      // An empty catalogue means an empty picker and a save the server will refuse by name, which
      // is a better failure than a form that offers seven reports it cannot confirm exist.
      .catch(() => setScmCat([]));
  }, [isScm, scmCat]);
  const scmReport = form.config.report || '';
  const scmSpec = useMemo(
    () => (scmCat || []).find(r => r.slug === scmReport) || null, [scmCat, scmReport]);
  /* The chosen report's tick-list VALUES. Keyed by slug so switching back and forth does not
     re-scan a view that was already read, and cleared of the previous report's values the moment
     the pick changes - a floor list from the V01 stock report has no meaning on the PRD report. */
  const [scmOpts, setScmOpts] = useState({});
  useEffect(() => {
    if (!isScm || !scmReport || scmOpts[scmReport]) return;
    getScmParams(scmReport)
      .then(({ data }) => setScmOpts(o => ({ ...o, [scmReport]: data })))
      // Empty pickers and a save that still works: no filters means the whole report, which is
      // what most schedules want.
      .catch(() => setScmOpts(o => ({ ...o, [scmReport]: { options: {} } })));
  }, [isScm, scmReport, scmOpts]);
  const scmParams = scmOpts[scmReport] || null;
  const scmColOpts = useMemo(
    () => (scmSpec?.columns || []).map(c => ({ value: c, label: c })), [scmSpec]);
  /* The split (and filter) vocabulary is the report's own FILTER columns, not all of them: a slice
     is taken by re-running with that value as a filter, so a level has to be something the engine
     can filter on - and it is what keeps a split off DEST_BIN's 8,618 values. */
  const scmLevelOpts = useMemo(
    () => (scmSpec?.filterCols || []).map(c => ({
      value: c,
      label: `${c}${scmParams?.options?.[c] ? `  ·  ${scmParams.options[c].length} values` : ''}`,
    })), [scmSpec, scmParams]);
  const scmFilterCols = useMemo(() => Object.keys(nonLevelCf), [nonLevelCf]);

  /* THE ALLOCATION GAP CATALOGUE. One read, once, when this kind is chosen: the 27 reports with
     their titles, the question each asks, and which of their columns are fed from a substitute
     source — plus the ARS sessions that can be reported on.

     Not mirrored in this file, for the same reason the SCM catalogue is not: it is a list that
     grows. The substitute flags are the stronger reason. A column fed from a stand-in should stop
     being labelled one the day the ARS grid starts publishing the real thing, and a copy here
     would go on saying so for as long as it took someone to notice.

     A failed read leaves an empty list and a form that can still be saved with no reports ticked,
     which the runner reads as "all of them" — the right default for a nightly schedule, and a
     better outcome than a form that refuses to save because a catalogue call timed out. */
  const isAllocGap = form.viewKind === ALLOC_GAP_VIEW;
  const isStMjGap = form.viewKind === STMJ_GAP_VIEW;
  const isAlcGc = form.viewKind === ALC_GC_VIEW;
  /* Its filter vocabulary - the extract's tick-lists, then the MIS store and product masters - read
     from the engine's level spec (allFilterGroups) when this kind is chosen, never mirrored here. */
  const [alcGcOpts, setAlcGcOpts] = useState(null);
  useEffect(() => {
    if (!isAlcGc || alcGcOpts) return;
    getSfAllocParams('ars_gen_clr')
      .then(({ data }) => setAlcGcOpts(data))
      .catch(() => setAlcGcOpts({}));
  }, [isAlcGc, alcGcOpts]);
  const alcGcDimOpts = useMemo(() => (alcGcOpts?.allFilterGroups || []).flatMap(
    g => (g.cols || []).map(c => ({ value: c, label: `${c}  ·  ${g.title}` }))), [alcGcOpts]);
  const [gapCat, setGapCat] = useState(null);
  useEffect(() => {
    if (!isAllocGap || gapCat) return;
    getAllocGapParams()
      .then(({ data }) => setGapCat({
        reports: data.reports || [],
        sessions: data.sessions || [],
        latest: data.latest || null,
        // A layout mismatch means the templates and the engine disagree about a column, which
        // surfaces as a workbook with its values one cell to the left. Worth saying in the form,
        // not only on the run row at 2am.
        problems: data.layoutProblems || [],
      }))
      .catch(() => setGapCat({ reports: [], sessions: [], latest: null, problems: [] }));
  }, [isAllocGap, gapCat]);
  const gapPicked = form.config.reports || [];
  /* Every store that EXISTS, not the ones already loaded: you schedule a load for a store
     precisely because it has no data yet. Same list the Load from proc panel offers. */
  const [allStores, setAllStores] = useState([]);
  useEffect(() => {
    if (!isMisLoad || allStores.length) return;
    getSfVarKpiParams()
      .then(({ data }) => setAllStores((data.allStores || data.stores || [])
        .map(v => ({ value: v, label: v }))))
      .catch(() => { /* the picker stays empty and the save still works - empty = all stores */ });
  }, [isMisLoad, allStores.length]);
  // Fetched only when the MIS kind is actually selected - most schedules are not MIS dumps, and
  // the list is useless to them.
  const [misReports, setMisReports] = useState([]);
  useEffect(() => {
    if (!isMis || misReports.length) return;
    let me = 'unknown';
    try { me = currentUsername(); } catch { /* default */ }
    listSfMisReports(me)
      .then(({ data }) => setMisReports(data.reports || []))
      .catch(() => { /* the picker shows "none yet" and the save is refused server-side */ });
  }, [isMis, misReports.length]);
  /* The values each chosen Level can take, for the "which values" pickers - keyed slug|column so
     switching reports never shows another report's list. Read off the STORE / PRODUCT MASTER
     (seconds, cached server-side), not the report: scanning the report took minutes. Only a column
     with no master (DT, article no.) falls back to the report's own values over the last 30 days. */
  /* Keyed slug|column|<the OTHER levels' picks>: the master list is narrowed by them (same master
     only - a store pick narrows ZONE, never MAJ_CAT), so the pickers cascade both ways. */
  const [misLevelVals, setMisLevelVals] = useState({});
  // Picked values of the CURRENT levels (MIS / Inventory keep them in config.levelValues).
  const lvPicks = Object.fromEntries((form.config.levels || [])
    .map(l => [l, (form.config.levelValues || {})[l] || []]));
  const misLvKey =(col) => `${form.config.slug}|${col}|${othersKey(lvPicks, col)}`;
  useEffect(() => {
    const slug = form.config.slug;
    if (!isMis || !slug || misSlugsOf(form.config).length > 1) return;
    const ymd = (d) => d.toISOString().slice(0, 10);
    const to = new Date(Date.now() - 86400000), from = new Date(Date.now() - 30 * 86400000);
    for (const col of form.config.levels || []) {
      const key = misLvKey(col);
      if (misLevelVals[key]) continue;
      const others = JSON.parse(othersKey(lvPicks, col));
      setMisLevelVals(m => ({ ...m, [key]: { loading: true, values: [] } }));
      misMasterValues(col, Object.keys(others).length ? others : undefined)
        .then(({ data }) => (Array.isArray(data.values)
          ? data
          // A fact-only column has no master to narrow on - its list is the report's, unnarrowed.
          : misColumnValues({ slug, column: col, from_date: ymd(from), to_date: ymd(to) })
            .then(r => ({ ...r.data, unnarrowed: true }))))
        .then(data => setMisLevelVals(m => ({ ...m, [key]: { values: data.values || [],
          unnarrowed: !!data.unnarrowed } })))
        .catch(e => setMisLevelVals(m => ({ ...m, [key]: { values: [],
          error: e.response?.data?.detail || e.response?.data?.error || e.message } })));
    }
    // misLevelVals is read only to skip lists already asked for, so it stays out of the deps.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isMis, form.config.slug, form.config.levels, form.config.slugs, form.config.levelValues]);
  const setLevelValues = (col, v) => setForm(f => ({ ...f, config: { ...f.config,
    levelValues: { ...(f.config.levelValues || {}), [col]: v } } }));
  const [invReports, setInvReports] = useState([]);
  useEffect(() => {
    if (!isInv || invReports.length) return;
    let me = 'unknown';
    try { me = currentUsername(); } catch { /* default */ }
    listSfInvReports(me)
      .then(({ data }) => setInvReports(data.reports || []))
      .catch(() => { /* the picker shows "none yet" and the save is refused server-side */ });
  }, [isInv, invReports.length]);
  /* The values each chosen Inventory Level can take - keyed slug|column like misLevelVals. Read with
     the report's own column-values call (its saved filters applied), the list its grid's header
     menu shows. A blank comes back as '' and is shown as the dump's own '(blank)' token. */
  const [invLevelVals, setInvLevelVals] = useState({});
  useEffect(() => {
    const slug = form.config.slug;
    if (!isInv || !slug || misSlugsOf(form.config).length > 1) return;
    for (const col of form.config.levels || []) {
      const key = `${slug}|${col}`;
      if (invLevelVals[key]) continue;
      setInvLevelVals(m => ({ ...m, [key]: { loading: true, values: [] } }));
      sfInvReportColValues({ slug, col })
        .then(({ data }) => setInvLevelVals(m => ({ ...m, [key]: {
          values: (data.values || []).map(v => (v === '' || v == null ? '(blank)' : String(v))) } })))
        .catch(e => setInvLevelVals(m => ({ ...m, [key]: { values: [],
          error: e.response?.data?.detail || e.response?.data?.error || e.message } })));
    }
    // invLevelVals is read only to skip lists already asked for, so it stays out of the deps.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isInv, form.config.slug, form.config.levels, form.config.slugs]);
  // Only the chosen report's own GROUP-BY columns can be levels - store / product hierarchy
  // included - exactly as for the MIS Report kind.
  const invLevelOpts = useMemo(() => {
    const r = invReports.find(x => x.slug === form.config.slug);
    return ((r && r.definition && r.definition.group_by) || [])
      .map(c => ({ value: c, label: /^(SM|PM):/.test(c) ? c.slice(3) : c }));
  }, [invReports, form.config.slug]);

  /* ── COMBINATION TREES: the two-way cascade for Inventory, SCM and Bin Wise ──────────────────
     Each of these engines can list the COMBINATIONS of a set of columns that actually occur - the
     very list a folder dump cuts its files by. Read once per column set, it is a tree like the
     store / product ones above, and cascadeAllowed / pruneCascade narrow every box against every
     other one in the browser with no further round trip.
       Inventory  the levels (two or more), picks in config.levelValues
       SCM        the levels + the columns chosen under "Filter on", picks in config.colFilters
       Bin Wise   all six bin columns (levels and filters alike), picks in config.colFilters
     A single column has nothing to cascade against, so no tree is read for it. */
  const [comboTrees, setComboTrees] = useState({});
  const comboCols = useMemo(() => {
    if (isInv && form.config.slug && misSlugsOf(form.config).length <= 1) return [...(form.config.levels || [])];
    if (isScm && scmReport) return [...new Set([...(form.config.levels || []), ...Object.keys(form.config.colFilters || {})])].sort();
    if (isBin) return BIN_SPLIT_OPTS.map(o => o.value);
    return [];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isInv, isScm, isBin, scmReport, form.config.slug, form.config.slugs, form.config.levels, form.config.colFilters]);
  const comboKey = comboCols.length >= 2
    ? `${form.viewKind}|${isInv ? form.config.slug : isScm ? scmReport : ''}|${comboCols.join(',')}` : '';
  useEffect(() => {
    if (!comboKey || comboTrees[comboKey] !== undefined) return;
    const cols = comboCols;
    setComboTrees(t => ({ ...t, [comboKey]: 'loading' }));
    const req = isInv ? sfInvReportValues({ slug: form.config.slug, columns: cols })
      : isScm ? getScmValues({ report: scmReport, split_cols: cols })
        : getSfBinValues({ columns: cols });
    req.then(({ data }) => setComboTrees(t => ({ ...t, [comboKey]: {
      cols,   // every engine answers in the column order it was asked for
      rows: (data.combos || []).map(r => r.map(v => (v == null || v === '' ? '(blank)' : String(v)))),
    } })))
      // No tree = the boxes are simply uncascaded, as before; the save still works.
      .catch(() => setComboTrees(t => ({ ...t, [comboKey]: null })));
    // comboTrees is read only to skip trees already asked for.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [comboKey]);
  const comboTree = comboKey && comboTrees[comboKey] && comboTrees[comboKey] !== 'loading'
    ? comboTrees[comboKey] : null;
  const comboPicks = isInv ? lvPicks : (form.config.colFilters || {});
  /* A box's options under the tree: the base list cut to what co-exists with the other boxes'
     picks, ticked values always kept. `base` null = the tree's own values (Inventory). */
  const comboOpts = (col, base) => {
    const picked = (comboPicks[col] || []).map(String);
    if (!treeHas(comboTree, col)) return base || [];
    const ok = cascadeAllowed(comboTree, col, comboPicks, comboTree.cols);
    const list = base ? base.map(String).filter(v => ok.has(v)) : [...ok].sort();
    return [...new Set([...list, ...picked])];
  };
  const comboTotal = (col, base) => (treeHas(comboTree, col)
    ? (base ? base.length : new Set(comboTree.rows.map(r => r[comboTree.cols.indexOf(col)])).size) : undefined);
  // Set one box, then drop the other boxes' ticks the change has made impossible.
  const setComboPick = (col, vals) => {
    if (isInv) {
      const next = { ...(form.config.levelValues || {}), [col]: vals };
      const pruned = comboTree ? pruneCascade([comboTree], next, col, comboTree.cols) : next;
      setCfg('levelValues', pruned);
      return;
    }
    const next = { ...(form.config.colFilters || {}) };
    if (vals && vals.length) next[col] = vals; else delete next[col];   // as setColFilter: empty → absent
    setCfg('colFilters', comboTree ? pruneCascade([comboTree], next, col, comboTree.cols) : next);
  };
  /* Only the chosen report's own GROUP-BY columns can be levels. Splitting on a column the report
     does not group by would give one file per value of something every row shares - and offering
     the full 160-column catalogue here would invite exactly that. */
  const misLevelOpts = useMemo(() => {
    const r = misReports.find(x => x.slug === form.config.slug);
    return ((r && r.definition && r.definition.group_by) || [])
      .map(c => ({ value: c, label: c }));
  }, [misReports, form.config.slug]);
  const filterKeys = FILTER_KEYS_BY_VIEW[form.viewKind] || FILTER_KEYS_BY_VIEW.plan;
  const activeFilters = countFilters(form.config.filters);
  /* Each Optional Filter box's options after the two-way cascade (see cascadeAllowed). A ticked
     value always stays listed - even one the cascade or a data change has hidden - so it can be
     unticked rather than applied invisibly. */
  const cascadeTrees = filterOpts?._trees || [];
  const cascadedFilterOpts = useMemo(() => {
    const filters = form.config.filters || {};
    const out = {};
    for (const f of FILTER_DEFS) {
      const base = filterOpts?.[f.key] || [];
      const tree = cascadeTrees.find(t => treeHas(t, f.key));
      const sel = (filters[f.key] || []).map(String);
      if (!tree) { out[f.key] = base; continue; }
      const ok = cascadeAllowed(tree, f.key, filters, filterKeys);
      const shown = base.filter(o => ok.has(o.value) || sel.includes(o.value));
      const have = new Set(shown.map(o => o.value));
      out[f.key] = [...shown, ...sel.filter(v => !have.has(v)).map(v => ({ value: v, label: v }))];
    }
    return out;
  }, [filterOpts, cascadeTrees, form.config.filters, filterKeys]);
  const setFilterCascade = (key, vals) => {
    const next = { ...(form.config.filters || {}) };
    if (vals && vals.length) next[key] = vals; else delete next[key];   // empty → absent, not []
    setCfg('filters', pruneCascade(cascadeTrees, next, key, filterKeys));
  };
  // How many values the cascade is hiding in a box - shown as "12 of 666" so a narrowed list is
  // never mistaken for the whole master.
  const cascadeNote = (key) => {
    const all = (filterOpts?.[key] || []).length, now = (cascadedFilterOpts[key] || []).length;
    return all && now < all ? ` (${now} of ${all})` : '';
  };
  // Optional Filters' own count: the Level columns' values are counted under the Level, not here.
  const activeColFilters = countFilters(nonLevelCf);

  const toggleDay = (d) => set({ days: form.days.includes(d) ? form.days.filter(x => x !== d) : [...form.days, d] });
  // Switching view changes which formats are legal — drop any that no longer apply (e.g. 'sale' has
  // no month template, so it goes when switching D-Report → D-Monthly Report). Switching into a
  // store-plan roll-up also clears Level/Parallel/Week-split: that dump ignores all three, and the
  // backend forces them off anyway, so leaving stale values in the form would just mislead.
  // weeks/months are deliberately LEFT ALONE — both live in the form so a mis-click doesn't lose a
  // 39-week selection, and handleSave sends only the one the chosen view's grain uses.
  const setView = (vk) => setForm(f => {
    // Drop filters the new view's backend doesn't apply, for the same reason.
    const allowed = FILTER_KEYS_BY_VIEW[vk] || [];
    const filters = {};
    for (const k of allowed) if ((f.config.filters || {})[k]?.length) filters[k] = f.config.filters[k];
    return {
      ...f, viewKind: vk,
      // Asked 19-Nov-2026: the gap dashboard goes out daily at 07:00 - offered as the default.
      ...(vk === STMJ_GAP_VIEW && f.viewKind !== STMJ_GAP_VIEW
        ? { freq: 'daily', time: '07:00', name: f.name || 'ST-MJ GAP DASHBOARD' } : {}),
      config: {
        ...f.config, filters,
        formats: (f.config.formats || []).filter(x => (FORMATS_BY_VIEW[vk] || []).some(o => o.value === x)),
        ...(STORE_PLAN_VIEWS.has(vk) ? { levels: [], parallel: '', weekSplit: false } : {}),
        /* Levels are the ONE field whose vocabulary changes completely with the kind: store-report
           levels (store / cluster / ...), a MIS report's own group-by columns, the bin table's six
           columns and the Purchase Plan's two share not a single name. Carrying 'store' into a bin
           schedule would show a tick nothing recognises and then be refused on save, so switching
           either INTO or OUT of one of those kinds starts the list over. */
        ...(OWN_LEVEL_VOCAB.has(vk) || OWN_LEVEL_VOCAB.has(f.viewKind) ? { levels: [] } : {}),
        /* The SCM kind's COLUMNS are per-report too, and for the same reason: HU_CREATION_DT means
           nothing on the V01 stock report. Leaving or entering this kind starts them over, and
           picking a different REPORT does the same in setScmReport below. */
        ...(vk === SCM_VIEW || f.viewKind === SCM_VIEW ? { columns: [], colFilters: {} } : {}),
        // ARS Gen × Colour filters (its own columns + SM_* / PM_*) mean nothing to any other kind.
        ...(vk === ALC_GC_VIEW || f.viewKind === ALC_GC_VIEW ? { colFilters: {}, level: '' } : {}),
        /* The gap kind's `reports` are ITS 27 keys and its `session` is an ARS run id; neither
           means anything to any other kind, and a session carried into, say, an SCM schedule would
           sit in the config as a setting that dump cannot read. Cleared on the way in as well as
           on the way out, so switching kinds twice cannot leave a half-populated pick behind. */
        ...(vk === ALLOC_GAP_VIEW || f.viewKind === ALLOC_GAP_VIEW
          ? { reports: [], session: '' } : {}),
      },
    };
  });

  /* Changing WHICH SCM report resets everything that belonged to the old one. A filter on STORE is
     meaningless on the V01 stock report, and a column list from one view would be refused by the
     other - so this clears rather than carrying them, the same rule setView follows for the kind. */
  const setScmReport = (slug) => setForm(f => ({
    ...f, config: { ...f.config, report: slug, columns: [], levels: [], colFilters: {} },
  }));

  const lbl = 'block text-[11px] font-medium text-gray-600 mb-1';
  const inp = 'w-full border border-gray-300 rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:border-blue-500';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4">
      <div className="w-full max-w-3xl bg-white rounded-xl shadow-2xl max-h-[90vh] overflow-y-auto">
        <div className="bg-gradient-to-r from-blue-700 to-blue-500 px-4 py-3 rounded-t-xl flex items-center justify-between sticky top-0">
          <h2 className="text-sm font-semibold text-white flex items-center gap-2">
            <CalendarClock size={15} /> {form.id ? 'Edit Schedule' : form.copiedFrom ? 'Duplicate Schedule' : 'New Schedule'}
          </h2>
          <button onClick={onClose} className="text-white/80 hover:text-white"><X size={16} /></button>
        </div>

        <div className="p-4 space-y-3">
          <FormSection n={1} title="Details" hint="name, folder and output file name" />
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          {/* Name */}
          <div>
            <label className={lbl}>Name</label>
            <input value={form.name} onChange={e => set({ name: e.target.value })}
              placeholder="e.g. Nightly STORE stock dump" className={inp} />
            {form.copiedFrom && (
              <p className="mt-1 text-[11px] text-blue-700">
                Copy of <span className="font-medium">{form.copiedFrom}</span> — everything below was carried over.
                It saves as a NEW schedule, and stays paused until you switch Enabled on.
              </p>
            )}
          </div>

          {/* Folder — how the list groups this job. Free text with the existing folders suggested,
              so a new folder is just a new name and an old one is one click. */}
          <div>
            <label className={lbl}>Folder <span className="font-normal text-gray-400">(optional)</span></label>
            <input value={form.folder || ''} onChange={e => set({ folder: e.target.value })}
              list="dump-sched-folders" maxLength={100}
              placeholder="e.g. Vendor reports — blank = Unfiled" className={inp} />
            <datalist id="dump-sched-folders">
              {folderOptions.map(f => <option key={f} value={f} />)}
            </datalist>
          </div>

          {/* Run on server — every planning-service instance fires every schedule unless this names
              one. Run now is not affected: it runs on whichever server answers the click. */}
          <div>
            <label className={lbl}>Run on server <span className="font-normal text-gray-400">(optional)</span></label>
            <HostCombo value={form.runHost || ''} onChange={v => set({ runHost: v })}
              options={hostOptions} className={inp} />
          </div>

          {/* File name — optional; blank = the files are named after the schedule's Name */}
          <div>
            <label className={lbl}>File name <span className="font-normal text-gray-400">(optional)</span></label>
            <input value={form.fileName || ''} onChange={e => set({ fileName: e.target.value })}
              placeholder={form.name.trim() || 'Same as the schedule name'} className={inp} maxLength={120} />
          </div>
          </div>
          <p className="-mt-1 text-[11px] text-gray-400">
            Output files are named <span className="font-medium">{(form.fileName || '').trim() || form.name.trim() || '<schedule name>'}</span>
            {' '}followed by the date / split value. Leave File name blank to use the schedule name.
          </p>

          {/* Report */}
          <FormSection n={2} title="Report" hint="what this schedule dumps"
            right={<>Selected: <span className="font-semibold text-blue-700">{VIEW_LABELS[form.viewKind] || '—'}</span></>} />
          <div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {pickerGroups().map(g => (
                <div key={g.title} className="rounded-lg border border-gray-200 bg-gray-50/60 p-1.5">
                  <div className="px-1.5 pb-1 text-[10px] font-semibold uppercase tracking-wide text-gray-500">
                    {g.title}
                  </div>
                  <div className="space-y-0.5">
                    {g.views.map(v => {
                      const on = form.viewKind === v;
                      return (
                        <button key={v} type="button" onClick={() => setView(v)}
                          className={`w-full flex items-center gap-2 px-2 py-1 rounded-md text-left text-xs transition-colors
                            ${on ? 'bg-blue-600 text-white font-medium' : 'text-gray-700 hover:bg-white'}`}>
                          <span className={`h-3 w-3 shrink-0 rounded-full border
                            ${on ? 'border-white bg-white ring-2 ring-inset ring-blue-600' : 'border-gray-400 bg-white'}`} />
                          {shortView(v)}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* FY + Weeks */}
          <FormSection n={3} title="Settings" hint="period, level, format and filters" />
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {isChainWait ? (
              <div>
                <label className={lbl}>Wait for data (minutes)</label>
                <input type="number" min={0} max={300}
                  value={form.config.waitMinutes ?? 30}
                  onChange={e => setCfg('waitMinutes', e.target.value)} className={inp} />
                <p className="text-[10px] text-gray-400 mt-0.5">
                  Uses the newest day BRONZE has (normally D-2 before ~05:20 IST). If that day is still being
                  written, it retries for this long, then fails so the run shows red. 0 = try once.
                </p>
              </div>
            ) : isDayRef ? (
              <div>
                <label className={lbl}>Days back</label>
                <input type="number" min={1} max={31}
                  value={form.config.daysBack ?? 10}
                  onChange={e => setCfg('daysBack', e.target.value)} className={inp} />
                <p className="text-[10px] text-gray-400 mt-0.5">
                  Loads Day Ref ACT_SALE for the window ending yesterday (IST). 10 also re-merges late corrections.
                </p>
              </div>
            ) : isCcRebuild ? (
              <div>
                <label className={lbl}>Wait for loads (minutes)</label>
                <input type="number" min={0} max={600}
                  value={form.config.waitMinutes ?? 180}
                  onChange={e => setCfg('waitMinutes', e.target.value)} className={inp} />
                <p className="text-[10px] text-gray-400 mt-0.5">
                  Builds yesterday (D-1). If the day's sale / stock loads have not landed yet, it retries
                  every 10 minutes for this long, then fails so the run shows red. 0 = try once.
                </p>
              </div>
            ) : isAjayPipe ? (
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className={lbl}>Months</label>
                  <input type="number" min={1} max={13}
                    value={form.config.monthCount ?? 5}
                    onChange={e => setCfg('monthCount', e.target.value)} className={inp} />
                  <p className="text-[10px] text-gray-400 mt-0.5">
                    From yesterday&apos;s month on (as-of = yesterday, worked out each time it fires). 5 = this month + the next 4.
                  </p>
                </div>
                <div>
                  <label className={lbl}>Levels <span className="font-normal text-gray-400">(none ticked = every level)</span></label>
                  <div className="flex flex-wrap gap-x-3 gap-y-1">
                    {AJAY_PIPE_LANES.map(([k, l]) => {
                      const on = (form.config.ajayLevels || []).includes(k);
                      return (
                        <label key={k} className="inline-flex items-center gap-1 text-[11px]">
                          <input type="checkbox" checked={on}
                            onChange={() => setCfg('ajayLevels', on ? (form.config.ajayLevels || []).filter(x => x !== k) : [...(form.config.ajayLevels || []), k])} />
                          {l}
                        </label>
                      );
                    })}
                  </div>
                </div>
              </div>
            ) : isDayVarRef ? (
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className={lbl}>Days back</label>
                  <input type="number" min={1} max={31}
                    value={form.config.daysBack ?? 1}
                    onChange={e => setCfg('daysBack', e.target.value)} className={inp} />
                  <p className="text-[10px] text-gray-400 mt-0.5">
                    Loads the window ending yesterday (current date − 1, IST), worked out each time it fires.
                    1 = yesterday only; a few days also picks up returns billed late.
                  </p>
                </div>
                <div>
                  <label className={lbl}>Run type</label>
                  <select value={form.config.runType || 'ACT_SALE'} onChange={e => setCfg('runType', e.target.value)} className={inp}>
                    {['ACT_SALE', 'LYSP_SALE', 'LYSM_SALE'].map(t => <option key={t} value={t}>{t}</option>)}
                  </select>
                  <p className="text-[10px] text-gray-400 mt-0.5">ACT_SALE is what the Auto Sale Sub-Grid reads.</p>
                </div>
              </div>
            ) : isMonthStk ? (
              <div>
                <label className={lbl}>Months back</label>
                <input type="number" min={0} max={18}
                  value={form.config.monthsBack ?? 1}
                  onChange={e => setCfg('monthsBack', e.target.value)} className={inp} />
                <p className="text-[10px] text-gray-400 mt-0.5">
                  Rebuilds the running month (to date) and this many months before it, worked out
                  each time it fires. 1 = this month and last, which also catches a late month-end file.
                </p>
              </div>
            ) : isVarPoLoad ? (
              <div>
                <label className={lbl}>Months back</label>
                <input type="number" min={1} max={26}
                  value={form.config.monthsBack ?? 12}
                  onChange={e => setCfg('monthsBack', e.target.value)} className={inp} />
                <p className="text-[10px] text-gray-400 mt-0.5">
                  {(() => {
                    const m = Math.max(1, Math.min(parseInt(form.config.monthsBack, 10) || 12, 26));
                    const d = new Date(); const f = new Date(d.getFullYear(), d.getMonth() - (m - 1), 1);
                    return `Loads ${String(f.getDate()).padStart(2, '0')}-${String(f.getMonth() + 1).padStart(2, '0')}-${f.getFullYear()} → today, worked out each time it fires. `;
                  })()}
                  POs raised before that keep the pending of their last load.
                </p>
              </div>
            ) : isFresh ? (
              <div className="space-y-2">
                <div>
                  <label className={lbl} htmlFor="fresh-to">Email the summary to (To)</label>
                  <RecipientPicker id="fresh-to" users={mailUsers} value={form.config.emailTo ?? ''}
                    onChange={v => setCfg('emailTo', v)} placeholder="Pick users or type an email (empty = no email)" />
                </div>
                <div>
                  <label className={lbl} htmlFor="fresh-cc">CC</label>
                  <RecipientPicker id="fresh-cc" users={mailUsers} value={form.config.emailCc ?? ''}
                    onChange={v => setCfg('emailCc', v)} placeholder="Pick users or type an email" />
                </div>
                <label className="flex items-center gap-2 text-[11px] text-gray-700">
                  <input type="checkbox" checked={!!form.config.onlyProblems}
                    onChange={e => setCfg('onlyProblems', e.target.checked)} />
                  Email only when a source is late, stale or could not be checked (untick to email every day, also when all is OK)
                </label>
                <label className="flex items-center gap-2 text-[11px] text-gray-700">
                  <input type="checkbox" checked={form.config.failOnProblems !== false}
                    onChange={e => setCfg('failOnProblems', e.target.checked)} />
                  Mark the run FAILED (red) when a source needs attention
                </label>
              </div>
            ) : isMisHealth ? (
              <div>
                <label className={lbl}>Days to score</label>
                <input type="number" min={2} max={90}
                  value={form.config.days ?? 7}
                  onChange={e => setCfg('days', e.target.value)} className={inp} />
                <p className="text-[10px] text-gray-400 mt-0.5">
                  The trailing window, ending YESTERDAY. Scoring only yesterday would pass every
                  day of a week in which nothing but yesterday ever loads — which is exactly how
                  the facts got into the state that made this check necessary.
                </p>
              </div>
            ) : isVib ? (
              <div>
                <label className={lbl}>As of<span className="text-red-500"> *</span></label>
                <select value={form.config.dateRule === 'yesterday' ? 'yesterday' : 'latest'}
                  onChange={e => setCfg('dateRule', e.target.value)} className={inp}>
                  {INV_DATE_RULES.map(r => <option key={r.value} value={r.value}>{r.label}</option>)}
                </select>
                <p className="text-[10px] text-gray-400 mt-0.5">
                  Which date to rebuild, resolved every time it fires. Set the time after the morning
                  feeds land, and before any Inventory Report dumps.
                </p>
              </div>
            ) : isMisLoad ? (
              <div>
                <label className={lbl}>Stores</label>
                <MultiCheckDropdown options={allStores} selected={form.config.stores || []}
                  onChange={v => setCfg('stores', v)} placeholder="ALL STORES" />
                <p className="text-[10px] text-gray-400 mt-0.5">
                  Leave empty for every store. Naming stores narrows the procs' own
                  delete-and-reinsert to those stores, so the rest are untouched.
                </p>
              </div>
            ) : isDayTrend ? (
              <div className="space-y-2">
                <div>
                  <label className={lbl}>Saved report</label>
                  <select value={form.config.reportSlug || ''} onChange={e => setCfg('reportSlug', e.target.value)}
                    className={inp}>
                    <option value="">None — pick the grain below</option>
                    {(dtReports || []).map(r => <option key={r.slug} value={r.slug}>{r.name}</option>)}
                  </select>
                  <p className="text-[10px] text-gray-400 mt-0.5">
                    A Day Wise Trend Report brings its own grain, stock tags, measures, filters and
                    days, read when the schedule fires — so editing the report changes the dump.
                    Format, split and extra filters below still apply.
                  </p>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  {!dtRep && (
                  <div>
                    <label className={lbl}>Days</label>
                    <input type="number" min={1} max={DAY_TREND_MAX_DAYS}
                      value={form.config.days ?? 30}
                      onChange={e => setCfg('days', e.target.value)} className={inp} />
                    <p className="text-[10px] text-gray-400 mt-0.5">
                      The WIDTH of the sheet, ending on the latest loaded stock day — resolved on
                      every firing, never stored, so this follows the loads instead of freezing on
                      the day it was created. Last N days = latest − N, as Excel subtracts dates, so
                      30 writes 31 days. Capped at {DAY_TREND_MAX_DAYS}: each day is its own block of columns.
                    </p>
                  </div>
                  )}
                  <div>
                    <label className={lbl}>Format</label>
                    <select value={form.config.format || 'xlsx'} onChange={e => setCfg('format', e.target.value)}
                      className={inp}>
                      <option value="xlsx">xlsx — the workbook, dates merged over each block</option>
                      <option value="csv">csv — the same two header rows, flat</option>
                    </select>
                    {form.config.format === 'csv' && (<>
                      <label className="flex items-center gap-2 mt-2 text-xs text-gray-700 dark:text-gray-300">
                        <input type="checkbox" checked={!!form.config.fastCsv}
                          onChange={e => setCfg('fastCsv', e.target.checked)} />
                        Fast CSV — Snowflake writes the files
                      </label>
                      <p className="text-[10px] text-gray-400 mt-0.5">
                        Minutes instead of an hour on big splits (ST-MJ-GEN-CLR-TR: ~7 min, was ~70).
                        Text is in quotes and decimals print Snowflake&apos;s way (1 not 1.0); NA,
                        the two header rows and the file per value stay the same. Row order inside a
                        file may differ.
                      </p>
                    </>)}
                  </div>
                </div>
                {!dtRep && (<>
                <div>
                  <label className={lbl}>Group by</label>
                  <MultiCheckDropdown options={dtDimOpts} selected={form.config.groupBy || []}
                    onChange={v => setCfg('groupBy', v)}
                    placeholder={dtOpts ? 'Store × Variant (the workbook)' : 'loading…'} />
                  <p className="text-[10px] text-gray-400 mt-0.5">
                    Leave empty for the workbook's own grain. An article-deep grain
                    (<span className="font-mono">{DAY_TREND_ARTICLE_DIMS.slice(0, 2).join(', ')}…</span>)
                    needs a filter or a split below — unfiltered it is about 1.52 crore rows and the
                    run would fail.
                  </p>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className={lbl}>Stock tags</label>
                    <MultiCheckDropdown options={(dtOpts?.stockTags || []).map(v => ({ value: v, label: v }))}
                      selected={form.config.stockTags || []}
                      onChange={v => setCfg('stockTags', v)}
                      placeholder={dtOpts ? '0001 + 0006' : 'loading…'} />
                  </div>
                  <div>
                    <label className={lbl}>Sale measures</label>
                    <MultiCheckDropdown
                      options={(dtOpts?.measures || []).map(v => ({ value: v, label: dtOpts?.measureLabels?.[v] || v }))}
                      selected={form.config.measures || []}
                      onChange={v => setCfg('measures', v)}
                      placeholder={dtOpts ? 'Sale Q / V + GM' : 'loading…'} />
                  </div>
                </div>
                </>)}
                <div>
                  <label className={lbl}>Split by</label>
                  <MultiCheckDropdown options={dtDimOpts} selected={form.config.levels || []}
                    onChange={setSplitLevels}
                    placeholder={dtOpts ? 'Nothing — one file' : 'loading…'} />
                  <p className="text-[10px] text-gray-400 mt-0.5">
                    {(form.config.levels || []).length
                      ? 'One file per value, and only combinations that OCCUR in the window get one '
                        + '— crossing two dimensions blindly would order files that are mostly empty.'
                      : 'Leave empty for ONE file. Split by store to get the sheet a store actually '
                        + 'reads — and a split counts as narrowing, so it makes an article-deep '
                        + 'grain legal on its own.'}
                  </p>
                  {/* The values of each split level - the same list (and the same colFilters entry)
                      as Optional Filters below, offered here beside the level it narrows. */}
                  {(form.config.levels || []).map(col => (
                    <div key={col} className="mt-2">
                      <DayTrendFilterValues dim={col} days={form.config.days ?? 30}
                        latest={dtOpts?.latest} others={form.config.colFilters}
                        value={form.config.colFilters?.[col] || []}
                        onChange={vals => setColFilter(col, vals)} />
                      <p className="text-[10px] text-gray-400 mt-0.5">Nothing ticked = every {col} value.</p>
                    </div>
                  ))}
                  {(form.config.levels || []).length > 0 && (
                    <PackRowsBox checked={form.config.packRows} level={form.config.levels[0]}
                      onChange={v => setCfg('packRows', v)} />
                  )}
                </div>
              </div>
            ) : isVpp ? (
              <div className="space-y-2">
                <div>
                  <label className={lbl}>Saved report<span className="text-red-500"> *</span></label>
                  <select value={form.config.reportSlug || ''} onChange={e => setCfg('reportSlug', e.target.value)}
                    className={inp}>
                    <option value="">{vppList ? `— pick a ${vppName} report —` : 'loading…'}</option>
                    {(vppList || []).map(r => <option key={r.slug} value={r.slug}>{r.name}</option>)}
                  </select>
                  <p className="text-[10px] text-gray-400 mt-0.5">
                    {isVpoRpt
                      ? 'The report brings its layout (delivery months or windows), columns, measures, '
                        + 'filters, conditions and dates, read when the schedule fires — so editing the '
                        + 'report changes the next dump. A report saved without dates runs as at that day.'
                      : 'The report brings its columns, filters, conditions, delivery-month blocks '
                        + '(CM … CM+12) and To date, read when the schedule fires — so editing the report '
                        + 'changes the next dump. A report saved without a To date runs as at that day.'}
                  </p>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className={lbl}>Format</label>
                    <select value={form.config.format || 'xlsx'} onChange={e => setCfg('format', e.target.value)}
                      className={inp}>
                      <option value="xlsx">xlsx</option>
                      <option value="csv">csv</option>
                    </select>
                  </div>
                  <div>
                    <label className={lbl}>Split by</label>
                    <select value={form.config.level || ''} onChange={e => setCfg('level', e.target.value)}
                      className={inp}>
                      <option value="">Nothing — one file</option>
                      {(vppOpts || []).map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                    </select>
                  </div>
                </div>
                <p className="text-[10px] text-gray-400">
                  {form.config.level
                    ? `One file per ${form.config.level} value${isVpoRpt ? '' : ' that has pending lines in the report'}.`
                    : 'Leave empty for ONE file. Split by store or vendor to give each its own sheet.'}
                </p>
                {form.config.level && (<>
                  <LevelValuesPicker col={form.config.level}
                    options={vppLevelVals.values} loading={vppLevelVals.loading} error={vppLevelVals.error}
                    value={(form.config.levelValues || {})[form.config.level] || []}
                    onChange={v => setLevelValues(form.config.level, v)} />
                  <PackRowsBox checked={form.config.packRows} level={form.config.level}
                    onChange={v => setCfg('packRows', v)} />
                </>)}
              </div>
            ) : isTna ? (
              <div className="space-y-2">
                <div>
                  <label className={lbl}>Saved report</label>
                  <select value={form.config.reportSlug || ''} onChange={e => setCfg('reportSlug', e.target.value)}
                    className={inp}>
                    <option value="">None — pick the grain below</option>
                    {(tnaReports || []).map(r => <option key={r.slug} value={r.slug}>{r.name}</option>)}
                  </select>
                  <p className="text-[10px] text-gray-400 mt-0.5">
                    A TNA Report brings its own grain, measures, stages, filters, conditions and date
                    window, read when the schedule fires — so editing the report changes the dump.
                    Format, split and extra filters below still apply.
                  </p>
                </div>
                <div>
                  <label className={lbl}>Format</label>
                  <select value={form.config.format || 'xlsx'} onChange={e => setCfg('format', e.target.value)}
                    className={inp}>
                    <option value="xlsx">xlsx — the sheet, stages merged over each block</option>
                    <option value="csv">csv — the same two header rows, flat</option>
                  </select>
                  <p className="text-[10px] text-gray-400 mt-0.5">
                    No dates anywhere on this kind: the extract is a snapshot of what is PENDING,
                    replaced whole on each load, so every run dumps the current position. The files
                    are stamped with the extract's own load date, not the run time.
                  </p>
                </div>
                {!tnaRep && (<>
                <div>
                  <label className={lbl}>Group by</label>
                  <MultiCheckDropdown options={tnaDimOpts} selected={form.config.groupBy || []}
                    onChange={v => setCfg('groupBy', v)}
                    placeholder={tnaOpts ? 'PO × Article × Store (the line itself)' : 'loading…'} />
                  <p className="text-[10px] text-gray-400 mt-0.5">
                    Leave empty for the PO line, where every column is its own value and the file is
                    the extract unchanged. Group above it and BUD / ACT / STATUS / DELAY become the
                    aggregate their header names.
                  </p>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className={lbl}>Measures</label>
                    <MultiCheckDropdown
                      options={(tnaOpts?.measures || []).map(v => ({ value: v, label: tnaOpts?.measureLabels?.[v] || v }))}
                      selected={form.config.measures || []}
                      onChange={v => setCfg('measures', v)}
                      placeholder={tnaOpts ? 'Qty, value, overdue, delay, risk' : 'loading…'} />
                  </div>
                  <div>
                    <label className={lbl}>Stage columns</label>
                    <MultiCheckDropdown
                      options={(tnaOpts?.stageCols || []).map(v => ({ value: v, label: `${v} — ${tnaOpts?.stageColNotes?.[v] || ''}` }))}
                      selected={form.config.stageCols || []}
                      onChange={v => setCfg('stageCols', v)}
                      placeholder={tnaOpts ? 'BUD / ACT / STATUS' : 'loading…'} />
                  </div>
                </div>
                <div>
                  <label className={lbl}>Stages</label>
                  <MultiCheckDropdown options={tnaStageOpts} selected={form.config.stages || []}
                    onChange={v => setCfg('stages', v)}
                    placeholder={tnaOpts ? 'Fabric in, cutting, stitching, dispatch' : 'loading…'} />
                  <p className="text-[10px] text-gray-400 mt-0.5">
                    One block of columns each, in the order the goods move through them. Stages
                    marked <span className="font-mono">unused</span> have never been stamped in this
                    extract — ticking one writes blank columns every night.
                  </p>
                </div>
                </>)}
                <div>
                  <label className={lbl}>Split by</label>
                  <MultiCheckDropdown options={tnaDimOpts} selected={form.config.levels || []}
                    onChange={setSplitLevels}
                    placeholder={tnaOpts ? 'Nothing — one file' : 'loading…'} />
                  <p className="text-[10px] text-gray-400 mt-0.5">
                    {(form.config.levels || []).length
                      ? 'One file per value, and only combinations that OCCUR in the extract get one '
                        + '— crossing two dimensions blindly would order files that are mostly empty.'
                      : 'Leave empty for ONE file. Split by vendor to give each one the sheet it is '
                        + 'actually chased on.'}
                  </p>
                  {(form.config.levels || []).map(col => (
                    <div key={col} className="mt-2">
                      <TnaFilterValues dim={col} others={form.config.colFilters}
                        value={form.config.colFilters?.[col] || []}
                        onChange={vals => setColFilter(col, vals)} />
                      <p className="text-[10px] text-gray-400 mt-0.5">Nothing ticked = every {col} value.</p>
                    </div>
                  ))}
                  {(form.config.levels || []).length > 0 && (
                    <PackRowsBox checked={form.config.packRows} level={form.config.levels[0]}
                      onChange={v => setCfg('packRows', v)} />
                  )}
                </div>
              </div>
            ) : isScm ? (
              <div className="space-y-2">
                <div>
                  <label className={lbl}>Report<span className="text-red-500"> *</span></label>
                  <select value={scmReport} onChange={e => setScmReport(e.target.value)}
                    className={inp}>
                    <option value="">— pick one of the seven SCM views —</option>
                    {(scmCat || []).map(r => (
                      <option key={r.slug} value={r.slug}>
                        {r.label}{r.tcode ? ` · ${r.tcode}` : ''}
                      </option>
                    ))}
                  </select>
                  <p className="text-[10px] text-gray-400 mt-0.5">
                    {!scmCat ? 'reading the catalogue…'
                      : !scmSpec
                        ? 'The columns, the tick-lists and what the dates resolve to all come from '
                          + 'whichever report is picked — so pick one first.'
                        : <>
                            <span className="font-mono">{scmSpec.table}</span> ·{' '}
                            {scmSpec.columns.length} columns.{' '}
                            {scmSpec.anchor === 'run'
                              ? <>NO date is stored: every run dumps the{' '}
                                  <span className="font-semibold">latest {scmSpec.anchorCol}</span>{' '}
                                  loaded, because the run IS the outstanding list and two runs in
                                  one file would count every open HU twice.</>
                              : scmSpec.anchor === 'date'
                                ? <>NO dates are stored: every run dumps the last{' '}
                                    {scmSpec.anchorDays || 30} day(s) of{' '}
                                    <span className="font-mono">{scmSpec.anchorCol}</span> ending at
                                    the <span className="font-semibold">view's own latest date</span>,
                                    not at today — which is what keeps this from writing empty files
                                    while a source feed is stalled.</>
                                : <>There is no date and no run to pick: the view is the{' '}
                                    <span className="font-semibold">current position</span>, dumped
                                    whole.</>}
                          </>}
                  </p>
                </div>
                <div>
                  <label className={lbl}>Columns</label>
                  <MultiCheckDropdown options={scmColOpts} selected={form.config.columns || []}
                    onChange={v => setCfg('columns', v)}
                    placeholder={scmSpec ? "The report's own defaults" : 'pick a report first'} />
                  <p className="text-[10px] text-gray-400 mt-0.5">
                    Leave empty for the report's defaults. Picked columns come out in the view's own
                    order, never the order they were ticked, so a file taken today lines up with one
                    taken after somebody re-ticked them.
                  </p>
                </div>
                <div>
                  <label className={lbl}>Split by</label>
                  <MultiCheckDropdown options={scmLevelOpts} selected={form.config.levels || []}
                    onChange={setSplitLevels}
                    placeholder={scmSpec ? 'Nothing — one file' : 'pick a report first'} />
                  <p className="text-[10px] text-gray-400 mt-0.5">
                    {(form.config.levels || []).length
                      ? 'One file per value, and only combinations that OCCUR get one — crossing two '
                        + 'levels blindly would order files that are mostly empty.'
                      : "Leave empty for ONE file. Only this report's filterable columns are "
                        + 'offered: a slice is taken by re-running with that value as a filter, '
                        + 'which is also what keeps a split off the 8,618 destination bins.'}
                  </p>
                  {(form.config.levels || []).map(col => (
                    <LevelValuesPicker key={col} col={col}
                      options={comboOpts(col, scmParams?.options?.[col] || [])} loading={!scmParams}
                      total={comboTotal(col, scmParams?.options?.[col] || [])}
                      value={form.config.colFilters?.[col] || []}
                      onChange={vals => setComboPick(col, vals)} />
                  ))}
                  {(form.config.levels || []).length > 0 && (
                    <PackRowsBox checked={form.config.packRows} level={form.config.levels[0]}
                      onChange={v => setCfg('packRows', v)} />
                  )}
                </div>
              </div>
            ) : isBin ? (
              <div>
                <label className={lbl}>Split by</label>
                <MultiCheckDropdown options={BIN_SPLIT_OPTS} selected={form.config.levels || []}
                  onChange={setSplitLevels} placeholder="Nothing - one file" />
                <p className="text-[10px] text-gray-400 mt-0.5">
                  {(form.config.levels || []).length
                    ? 'Only combinations that OCCUR on the snapshot get a file - crossing WERKS '
                      + 'with FLR orders 11 files, not 20.'
                    : 'Leave empty for ONE file holding the whole snapshot. These six are the only '
                      + 'columns worth splitting on: LGPLA holds 347,067 bins, which as a split '
                      + 'would be a third of a million files.'}
                </p>
                {(form.config.levels || []).map(col => (
                  <LevelValuesPicker key={col} col={col}
                    options={comboOpts(col, binOpts?.[col] || [])} loading={!binOpts}
                    total={comboTotal(col, binOpts?.[col] || [])}
                    value={form.config.colFilters?.[col] || []}
                    onChange={vals => setComboPick(col, vals)} />
                ))}
                {/* One workbook of tabs is already one file - nothing to pack. */}
                {(form.config.levels || []).length > 0 && !form.config.sheetPer && (
                  <PackRowsBox checked={form.config.packRows} level={form.config.levels[0]}
                    onChange={v => setCfg('packRows', v)} />
                )}
              </div>
            ) : isInv ? (
              <div>
                <label className={lbl}>Report(s)<span className="text-red-500"> *</span></label>
                <MultiCheckDropdown
                  options={invReports.map(r => ({ value: r.slug, label: r.name }))}
                  selected={misSlugsOf(form.config)}
                  onChange={v => setForm(f => ({ ...f, config: { ...f.config, slugs: v, slug: v[0] || '',
                    // Rows already in the plan keep their tab name, format and place; new ones append.
                    sheets: syncSheets(sheetsOf(f.config, invReports), v, invReports,
                                       f.config.format === 'template' ? 'template' : 'raw'),
                    // A level belongs to ONE report's group-by, so it goes when a second is added.
                    ...(v.length > 1 ? { levels: [] } : {}) } }))}
                  placeholder="— pick saved report(s) —" />
                <p className="text-[10px] text-gray-400 mt-0.5">
                  {!invReports.length
                    ? 'No saved Inventory reports yet — build one on MIS → Inventory Reports first.'
                    : misSlugsOf(form.config).length > 1
                      ? `${misSlugsOf(form.config).length} reports → ONE workbook, a sheet per report, all at the same as-of day.`
                      : 'Built on the MIS → Inventory Reports page. Pick two or more to get them in one workbook, a sheet each.'}
                </p>
                {misSlugsOf(form.config).length > 1 && (<>
                  <label className={`${lbl} mt-2`}>Workbook name</label>
                  <input value={form.config.bookName || ''} onChange={e => setCfg('bookName', e.target.value)}
                    placeholder="INV_REPORTS" className={inp} />
                  <p className="text-[10px] text-gray-400 mt-0.5">
                    The file is &lt;name&gt;_&lt;as-of&gt;.xlsx, in the dated subfolder.
                  </p>
                  <div className="mt-2">
                    <MisBookSheets kind="inv" rows={sheetsOf(form.config, invReports)} reports={invReports} compact
                      onChange={rows => setForm(f => ({ ...f, config: { ...f.config, sheets: rows,
                        slugs: rows.map(r => r.slug), slug: (rows[0] || {}).slug || '' } }))} />
                  </div>
                </>)}
              </div>
            ) : isMis ? (
              <div>
                <label className={lbl}>Report(s)<span className="text-red-500"> *</span></label>
                <MultiCheckDropdown
                  options={misReports.map(r => ({ value: r.slug, label: r.name }))}
                  selected={misSlugsOf(form.config)}
                  onChange={v => setForm(f => ({ ...f, config: { ...f.config, slugs: v, slug: v[0] || '',
                    // Rows already in the plan keep their tab name, format and place; new ones append.
                    sheets: syncSheets(sheetsOf(f.config, misReports), v, misReports,
                                       f.config.format === 'template' ? 'template' : 'raw'),
                    // A level belongs to ONE report's group-by, so it goes when a second is added.
                    ...(v.length > 1 ? { levels: [] } : {}) } }))}
                  placeholder="— pick saved report(s) —" />
                <p className="text-[10px] text-gray-400 mt-0.5">
                  {!misReports.length
                    ? 'No saved MIS reports yet — build one on MIS → Reports first.'
                    : misSlugsOf(form.config).length > 1
                      ? `${misSlugsOf(form.config).length} reports → ONE workbook, a sheet per report, in the order ticked.`
                      : 'Built on the MIS → Reports page. Pick two or more to get them in one workbook, a sheet each.'}
                </p>
                {misSlugsOf(form.config).length > 1 && (<>
                  <label className={`${lbl} mt-2`}>Workbook name</label>
                  <input value={form.config.bookName || ''} onChange={e => setCfg('bookName', e.target.value)}
                    placeholder="MIS_REPORTS" className={inp} />
                  <p className="text-[10px] text-gray-400 mt-0.5">
                    The file is &lt;name&gt;_&lt;from&gt;_to_&lt;to&gt;.xlsx, in the dated subfolder.
                  </p>
                  <div className="mt-2">
                    <MisBookSheets rows={sheetsOf(form.config, misReports)} reports={misReports} compact
                      onChange={rows => setForm(f => ({ ...f, config: { ...f.config, sheets: rows,
                        slugs: rows.map(r => r.slug), slug: (rows[0] || {}).slug || '' } }))} />
                  </div>
                </>)}
              </div>
            ) : isAlcGc ? (
              /* Only how to split it: the run is always the latest session at firing. */
              <div>
                <label className={lbl}>Split</label>
                <select value={form.config.level || ''} onChange={e => setCfg('level', e.target.value)}
                  className={inp}>
                  {ALC_GC_SPLITS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
                <p className="text-[10px] text-gray-400 mt-0.5">
                  CSV of BRONZE.ARS_ST_GEN_CLR, every column, for the latest ARS session loaded when it
                  fires — the same file as the Allocation › ARS Gen × Colour page’s Export.
                </p>
              </div>
            ) : isStMjGap ? (
              /* Nothing to pick but whether the 138k counted rows ride along: the period is the
                 latest stock day at firing, and the runner waits for the day's build if needed. */
              <div>
                <label className={lbl}>Workbook</label>
                <label className="flex items-center gap-2 text-xs text-gray-700 mt-1">
                  <input type="checkbox" checked={form.config.withRows !== false}
                    onChange={e => setCfg('withRows', e.target.checked)} />
                  Include the ST-MJ-DATA sheet (every counted store × category row, ~11 MB)
                </label>
                <p className="text-[10px] text-gray-400 mt-0.5">
                  Always the latest stock day when it fires. If that day's gap data is still being
                  built, the run waits for it (up to 45 min) before writing the file.
                </p>
              </div>
            ) : isAllocGap ? (
              /* WHICH QUESTIONS. There is no financial year here and no period of any kind: an
                 allocation run is one decision taken at one instant, so what a schedule chooses
                 is which of the 27 questions to ask of it. */
              <div>
                <label className={lbl}>Reports</label>
                <MultiCheckDropdown
                  options={(gapCat?.reports || []).map(r => ({
                    value: r.key,
                    label: `${r.title}${(r.substitutes || []).length
                      ? `  ·  ${r.substitutes.length} substituted col`
                        + `${r.substitutes.length > 1 ? 's' : ''}` : ''}`,
                  }))}
                  selected={gapPicked}
                  onChange={v => setCfg('reports', v)}
                  placeholder={gapCat ? `All ${gapCat.reports.length || 27} reports` : 'reading the catalogue…'} />
                <p className="text-[10px] text-gray-400 mt-0.5">
                  {!gapCat ? 'reading the catalogue…'
                    : gapPicked.length
                      ? `${gapPicked.length} of ${gapCat.reports.length} — one workbook each, in that report's own template.`
                      : `Leave empty for ALL ${gapCat.reports.length || 27} — one workbook each, in that report's own template. A full run is about 1.3 million rows and five minutes.`}
                </p>
                {gapCat?.problems?.length > 0 && (
                  <p className="text-[10px] text-red-600 mt-0.5">
                    Template layout mismatch — these would build with their values in the wrong
                    columns: {gapCat.problems.join(' | ')}
                  </p>
                )}
              </div>
            ) : isPp ? (
              <div>
                <label className={lbl}>Which weeks<span className="text-red-500"> *</span></label>
                <select value={form.config.weekRule || 'rolling'}
                  onChange={e => setCfg('weekRule', e.target.value)} className={inp}>
                  <option value="rolling">Rolling — the current week, every time it fires</option>
                  <option value="fixed">Fixed — a financial year and a week list</option>
                </select>
                <p className="text-[10px] text-gray-400 mt-0.5">
                  {ppFixed
                    ? 'Frozen: every run dumps exactly these weeks until somebody edits the '
                      + 'schedule. Right for a back-fill or a one-off, wrong for a weekly cron.'
                    : 'Resolved from the week calendar on every firing, so a schedule made in '
                      + 'week 23 still means "this week" in week 24. Crosses into the next '
                      + 'financial year on its own.'}
                </p>
                {ppFixed && (<>
                  <label className={`${lbl} mt-2`}>Financial Year<span className="text-red-500"> *</span></label>
                  <select value={form.config.fy || ''} onChange={e => setCfg('fy', e.target.value)} className={inp}>
                    {!fys.length && <option value="">— loading —</option>}
                    {fys.map(v => <option key={v} value={v}>{v}</option>)}
                  </select>
                </>)}
              </div>
            ) : (
            <div>
              <label className={lbl}>Financial Year<span className="text-red-500"> *</span></label>
              <select value={form.config.fy || ''} onChange={e => setCfg('fy', e.target.value)} className={inp}>
                {!fys.length && <option value="">— loading —</option>}
                {fys.map(v => <option key={v} value={v}>{v}</option>)}
              </select>
            </div>
            )}
            {/* The right-hand column of this row is a PERIOD, and the three kinds below have none:
                the health check scores a trailing window it picks itself, the TNA extract is a
                snapshot, and the day trend carries a width resolved at fire time. All three fell
                through to the general "Weeks" picker, which offered a fiscal-week list that their
                validate() never reads — a control that looked like a setting and was ignored. */}
            {isMisHealth || isFresh || isVarPoLoad || isMonthStk || isDayVarRef || isAjayPipe || isCcRebuild || isChain || isVpp || isTna || isDayTrend || isVib || isStMjGap || isAlcGc ? null : isAllocGap ? (
              /* WHICH RUN, and normally the answer is "whichever is latest when this fires".
                 Pinning one is for deliberately re-cutting an old run; on a nightly schedule it
                 freezes the job on the session that happened to be current the day it was saved,
                 which is the failure the rolling anchors elsewhere on this page exist to avoid. */
              <div>
                <label className={lbl}>Session</label>
                <select value={form.config.session || ''}
                  onChange={e => setCfg('session', e.target.value)} className={inp}>
                  <option value="">
                    Latest at each run{gapCat?.latest ? ` — now ${gapCat.latest}` : ''}
                  </option>
                  {(gapCat?.sessions || []).map(x => <option key={x} value={x}>{x}</option>)}
                </select>
                <p className="text-[10px] text-gray-400 mt-0.5">
                  {(form.config.session || '').trim()
                    ? 'PINNED — this schedule re-cuts the same run every time it fires. Right for a one-off back-cut, wrong for a nightly job.'
                    : 'No period on this row: an allocation run is one instant, not a range. The run is resolved when the schedule fires.'}
                </p>
              </div>
            ) : isScm ? (
              <div>
                <label className={lbl}>Format<span className="text-red-500"> *</span></label>
                <select value={form.config.format || 'csv'} onChange={e => setCfg('format', e.target.value)}
                  className={inp}>
                  <option value="csv">csv — streams, no row limit</option>
                  <option value="xlsx">xlsx — one sheet, capped at Excel's own 1,048,575 rows</option>
                </select>
                <p className="text-[10px] text-gray-400 mt-0.5">
                  No period of any kind on this row, because none of the seven has one that a
                  SCHEDULE can hold — see the note beside Report. V01 stock is 936,895 rows, so a
                  whole-view xlsx of it is close to the sheet limit: csv, or a split, for that one.
                </p>
              </div>
            ) : isBin ? (
              <div>
                <label className={lbl}>Format<span className="text-red-500"> *</span></label>
                <select value={form.config.format || 'raw'} onChange={e => setCfg('format', e.target.value)}
                  className={inp}>
                  <option value="raw">raw - plain CSV</option>
                  <option value="template">format - the Bin Wise uploaded template</option>
                </select>
                <p className="text-[10px] text-gray-400 mt-0.5">
                  With no template uploaded on the Bin Wise page this falls back to CSV and notes it
                  on the run, rather than failing a nightly schedule.
                </p>
                {/* Only meaningful with a split - one file is one file however you deliver it - and
                    the dump ignores it without one, so offering it would be a control that does
                    nothing. handleSave stores false when there is no split, for the same reason. */}
                {!!(form.config.levels || []).length && (<>
                  <label className={`${lbl} mt-2`}>Deliver split as</label>
                  <select value={form.config.sheetPer ? 'sheets' : 'files'}
                    onChange={e => setCfg('sheetPer', e.target.value === 'sheets')} className={inp}>
                    <option value="files">One file per value</option>
                    <option value="sheets">ONE workbook, a tab per value</option>
                  </select>
                  <p className="text-[10px] text-gray-400 mt-0.5">
                    A tab per value is one file to mail; loose files are what a share other systems
                    read wants.
                  </p>
                </>)}
              </div>
            ) : isInv ? (
              <div>
                <label className={lbl}>Date range<span className="text-red-500"> *</span></label>
                <select value={form.config.dateRule || 'latest'}
                  onChange={e => setCfg('dateRule', e.target.value)} className={inp}>
                  {INV_DATE_RULES.map(r => <option key={r.value} value={r.value}>{r.label}</option>)}
                </select>
                <p className="text-[10px] text-gray-400 mt-0.5">
                  Resolved every time the schedule fires, so it always covers current data. An inventory
                  report is one day's stock: the latest built reading (the 08:00 rebuild), or yesterday.
                </p>
                {misSlugsOf(form.config).length > 1 ? (
                  <p className="text-[10px] text-gray-400 mt-2">
                    Format is set per report in the Sheets list, and Level split is for a single
                    report — with several, each report is one whole sheet.
                  </p>
                ) : (<>
                <label className={`${lbl} mt-2`}>Format</label>
                <select value={form.config.format === 'template' ? 'template' : 'raw'}
                  onChange={e => setCfg('format', e.target.value)} className={inp}>
                  <option value="raw">raw — plain CSV</option>
                  <option value="template">format — the report's uploaded template (xlsx)</option>
                </select>
                <p className="text-[10px] text-gray-400 mt-0.5">
                  A report with no template uploaded falls back to CSV and notes it on the run.
                </p>
                <label className={`${lbl} mt-2`}>Level</label>
                <MultiCheckDropdown options={invLevelOpts} selected={form.config.levels || []}
                  onChange={v => setCfg('levels', v)}
                  placeholder={form.config.slug ? 'Whole report in one file' : 'Pick a report first'} />
                <p className="text-[10px] text-gray-400 mt-0.5">
                  {(form.config.levels || []).length
                    ? 'One file per value of the level, all into the same folder. Several levels mean '
                      + 'the COMBINATION — ZONE and MJ gives one file per zone-and-MJ that exists, not '
                      + 'zone files plus separate MJ files.'
                    : 'Leave empty for ONE file holding the whole report. Otherwise pick the column(s) '
                      + "to split by — only this report's own group-by columns can be levels."}
                </p>
                {(form.config.levels || []).map(col => {
                  const st = invLevelVals[`${form.config.slug}|${col}`] || { values: [] };
                  // Two or more levels: the combinations that occur, cascaded (see comboTree).
                  const tree = treeHas(comboTree, col);
                  return (
                    <LevelValuesPicker key={col} col={col}
                      options={tree ? comboOpts(col, null) : st.values}
                      total={tree ? comboTotal(col, null) : undefined}
                      loading={tree ? false : (st.loading || comboTrees[comboKey] === 'loading')}
                      error={st.error}
                      value={(form.config.levelValues || {})[col] || []}
                      onChange={v => setComboPick(col, v)} />
                  );
                })}
                {(form.config.levels || []).length > 0 && (
                  <PackRowsBox checked={form.config.packRows} level={form.config.levels[0]}
                    cap={form.config.format === 'template' ? '50,000' : '1,000,000'}
                    onChange={v => setCfg('packRows', v)} />
                )}
                </>)}
              </div>
            ) : isMis || isMisLoad ? (
              <div>
                <label className={lbl}>Date range<span className="text-red-500"> *</span></label>
                <select value={form.config.dateRule || 'yesterday'}
                  onChange={e => setCfg('dateRule', e.target.value)} className={inp}>
                  {MIS_DATE_RULES.map(r => <option key={r.value} value={r.value}>{r.label}</option>)}
                </select>
                <p className="text-[10px] text-gray-400 mt-0.5">
                  Resolved every time the schedule fires, so it always covers current data. Anchored
                  on yesterday — today's facts are not loaded yet.
                </p>
                {!isMisLoad && (<>
                {misSlugsOf(form.config).length > 1 ? (
                  <p className="text-[10px] text-gray-400 mt-2">
                    Format is set per report in the Sheets list (Raw or that report's template).
                  </p>
                ) : (<>
                <label className={`${lbl} mt-2`}>Format</label>
                <select value={form.config.format || 'raw'} onChange={e => setCfg('format', e.target.value)}
                  className={inp}>
                  <option value="raw">raw — plain CSV</option>
                  <option value="template">format — the report's uploaded template</option>
                </select>
                <p className="text-[10px] text-gray-400 mt-0.5">
                  A report with no template uploaded falls back to CSV and notes it on the run,
                  rather than failing a nightly schedule.
                </p>
                </>)}
                {misSlugsOf(form.config).length > 1 ? (
                  <p className="text-[10px] text-gray-400 mt-2">
                    Level split is for a single report — with several, each report is one whole sheet.
                  </p>
                ) : (<>
                <label className={`${lbl} mt-2`}>Level</label>
                <MultiCheckDropdown options={misLevelOpts} selected={form.config.levels || []}
                  onChange={v => setCfg('levels', v)}
                  placeholder={form.config.slug ? 'Whole report in one file' : 'Pick a report first'} />
                <p className="text-[10px] text-gray-400 mt-0.5">
                  {(form.config.levels || []).length
                    ? 'One file per value of the level, all into the same folder. Several levels '
                      + 'mean the COMBINATION — Store and Maj-Cat gives one file per store-and-'
                      + 'maj-cat that exists, not store files plus separate maj-cat files.'
                    : 'Leave empty for ONE file holding the whole report. Otherwise pick the '
                      + "column(s) to split by — only this report's own group-by columns can be levels."}
                </p>
                {(form.config.levels || []).map(col => {
                  const key = misLvKey(col);
                  const st = misLevelVals[key] || { loading: true, values: [] };
                  return (
                    <LevelValuesPicker key={col} col={col} options={st.values}
                      loading={st.loading} error={st.error}
                      // A fact-only column's list is not narrowed, so it must not prune either.
                      narrowKey={st.unnarrowed ? undefined : key}
                      value={(form.config.levelValues || {})[col] || []}
                      onChange={v => setLevelValues(col, v)} />
                  );
                })}
                {(form.config.levels || []).length > 0 && (<>
                  <label className="flex items-center gap-2 mt-2 text-xs text-gray-700 dark:text-gray-300">
                    <input type="checkbox" checked={!!form.config.packRows}
                      onChange={e => setCfg('packRows', e.target.checked)} />
                    Pack values into Excel-size files
                  </label>
                  {!form.config.packRows && (
                    <p className="text-[10px] text-gray-400 mt-0.5">
                      Off: one file per <span className="font-mono">{form.config.levels[0]}</span> value.
                      On: fewer files — several whole values share a file, up to 1,000,000 rows each
                      (5,000 for a template file) — what one Excel sheet can open.
                    </p>
                  )}
                  {form.config.packRows && (
                    <p className="text-[10px] text-gray-400 mt-0.5">
                      Fills each file with whole <span className="font-mono">{form.config.levels[0]}</span> values
                      until the next one would pass Excel's row limit (1,000,000 rows; 5,000 for a
                      template file), then starts the next — a value is never half in one file and half
                      in another. Files are named by the values inside, e.g.{' '}
                      <span className="font-mono">__{form.config.levels[0]}_APPAREL-FOOTWEAR</span>.
                      Further levels are not split on. A single value bigger than the limit on its own
                      is the one exception: it goes alone, as _part1 / _part2.
                    </p>
                  )}
                </>)}
                </>)}
                </>)}
              </div>
            ) : isKpi ? (
              <div>
                <label className={lbl}>Month<span className="text-red-500"> *</span></label>
                <select value={form.config.calMonth || 'CURRENT'} onChange={e => setCfg('calMonth', e.target.value)} className={inp}>
                  <option value="CURRENT">CURRENT — the month the run starts in</option>
                  <option value="ALL">ALL 12 months of the FY</option>
                  {KPI_CAL_MONTHS.map(m => <option key={m} value={m}>{m}</option>)}
                </select>
                <p className="text-[10px] text-gray-400 mt-0.5">
                  CALENDAR months (JUL = July), not fiscal. Keep <span className="font-mono">CURRENT</span> for a
                  daily job — a fixed month would stop refreshing the live month once the month rolled over.
                  For the first 3 days of a month <span className="font-mono">CURRENT</span> also re-runs the month
                  that just closed, so it ends up holding its own last day. ALL is 12x the work.
                </p>
              </div>
            ) : isPp ? (
              ppFixed ? (
                <div>
                  <label className={lbl}>Weeks<span className="text-red-500"> *</span></label>
                  <MultiCheckDropdown options={WEEK_OPTS} selected={form.config.weeks}
                    onChange={v => setCfg('weeks', v)} placeholder="Select weeks…" showRange />
                  <p className="text-[10px] text-gray-400 mt-0.5">
                    Fiscal weeks of the year above. A week the plan has not been generated for is
                    reported as “no rows” on the run — this dump never runs the generation itself.
                  </p>
                </div>
              ) : (
                <div>
                  <label className={lbl}>Weeks ahead</label>
                  <input type="number" min={0} max={PP_MAX_AHEAD}
                    value={form.config.ahead ?? 0}
                    onChange={e => setCfg('ahead', e.target.value)} className={inp} />
                  <p className="text-[10px] text-gray-400 mt-0.5">
                    0 = the current week alone. {PP_MAX_AHEAD} is the ceiling: past a quarter you are
                    dumping weeks the weekly Transfer In plan has not been run for, which writes
                    zeroes rather than failing.
                  </p>
                </div>
              )
            ) : isMonth ? (
              <div>
                <label className={lbl}>Months<span className="text-red-500"> *</span></label>
                <MultiCheckDropdown options={MONTH_OPTS} selected={form.config.months}
                  onChange={v => setCfg('months', v)} placeholder="Select months…" />
                <p className="text-[10px] text-gray-400 mt-0.5">Fiscal months (APR = month 1).</p>
              </div>
            ) : (
              <div>
                <label className={lbl}>Weeks<span className="text-red-500"> *</span></label>
                <MultiCheckDropdown options={WEEK_OPTS} selected={form.config.weeks}
                  onChange={v => setCfg('weeks', v)} placeholder="Select weeks…" showRange />
              </div>
            )}
          </div>

          {/* Sub-Level — the one store-plan view that needs a dimension chosen (it replaces Level). */}
          {isSubLevel && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className={lbl}>Sub-Level<span className="text-red-500"> *</span></label>
                <select value={form.config.sublevel || ''} onChange={e => setCfg('sublevel', e.target.value)} className={inp}>
                  <option value="">— select —</option>
                  {SUBLEVEL_OPTS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
                <p className="text-[10px] text-gray-400 mt-0.5">
                  One schedule dumps ONE sub-level, from the generated
                  <span className="font-mono"> ST_MAJ_CAT_&lt;SUB&gt;_PLAN</span> table — generate the
                  month(s) on the Sub-Level Plan page first.
                </p>
              </div>
              <div>
                <label className={lbl}>Split</label>
                <select value={form.config.split || 'month'} onChange={e => setCfg('split', e.target.value)}
                  disabled={!!form.config.levelSplit} className={`${inp} disabled:bg-gray-100 disabled:text-gray-400`}>
                  {SPLIT_OPTS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
                <p className="text-[10px] text-gray-400 mt-0.5">
                  {form.config.levelSplit
                    ? 'Not used with a Level split — the files are already one per level value.'
                    : (form.config.split || 'month') === 'month'
                      ? 'One csv/xlsx per month, each tagged with its month — smallest files, always openable.'
                      : (form.config.split === 'workbooks'
                        ? "Whole range cut into …_part1, _part2, … of one sheet's worth of rows each."
                        : "Whole range in ONE file; rows past Excel's limit continue on “02-ST-MJ (2)”, “(3)”, …. Biggest file.")}
                  {!form.config.levelSplit && ' ~0.7–3.4M rows per month per sub-level.'}
                </p>
              </div>
              <div>
                <label className={lbl}>Level</label>
                <select value={form.config.levelSplit || ''} onChange={e => setCfg('levelSplit', e.target.value)} className={inp}>
                  {LEVEL_SPLIT_OPTS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
                <p className="text-[10px] text-gray-400 mt-0.5">
                  Like the D-Monthly Report's Level: writes ONE file per value of this column
                  (…_STORE_HB05.xlsx, …) into the same folder. Overrides Split.
                </p>
              </div>
            </div>
          )}

          {/* Level + Format — the roll-ups have no Level (one file per format for the whole scope).
              Both are hidden entirely for the KPI load, which produces no files to shape. */}
          {/* isScm is excluded because both halves are wrong for it: its Level vocabulary is the
              chosen report's own filter columns (picked above) and its Format is one string, not a
              tick-list of the store-report's raw/stock/sale. */}
          {/* Day Wise Trend and TNA have their own Format + Split by above (same `levels` field), so
              the store-report Level / Format / Week-wise split / Parallel are hidden for them too. */}
          {!isKpi && !isMis && !isInv && !isVib && !isMisLoad && !isMisHealth && !isFresh && !isVarPoLoad && !isMonthStk && !isDayVarRef && !isAjayPipe && !isCcRebuild && !isChain && !isVpp && !isBin && !isScm && !isAllocGap && !isStMjGap && !isAlcGc && !isDayTrend && !isTna && (
          <div className={`grid ${isStorePlan ? 'grid-cols-1' : 'grid-cols-1 sm:grid-cols-2'} gap-3`}>
            {!isStorePlan && (
              <div>
                {/* Optional for the Purchase Plan — one file for the whole plan is a perfectly good
                    answer there (27k rows), where a store-report dump with no level would be one
                    unusable file. Its vocabulary is the plan's own two columns, not this page's
                    store-report levels. */}
                <label className={lbl}>Level{!isPp && !isGr && <span className="text-red-500"> *</span>}</label>
                <MultiCheckDropdown options={isPp ? PP_SPLIT_OPTS : isGr ? GR_LEVEL_OPTS : levelOpts} selected={form.config.levels}
                  onChange={v => setCfg('levels', isGr ? v.slice(-1) : v)}
                  placeholder={isPp || isGr ? 'Nothing — one file' : 'Select levels…'} />
                <p className="text-[10px] text-gray-400 mt-0.5">
                  {isGr
                    ? 'One Level at a time, as on the Gandola Report page — one file per value. Empty = one file.'
                    : isPp
                    ? ((form.config.levels || []).length
                      ? 'One file per value that OCCURS — RDC and Category together give one file '
                        + 'per RDC-and-category that has rows, not every combination of the two.'
                      : 'Leave empty for ONE file per period. RDC is 2 files; Category is up to 383.')
                    : 'One file per value of each level.'}
                </p>
              </div>
            )}
            <div>
              <label className={lbl}>Format<span className="text-red-500"> *</span></label>
              <MultiCheckDropdown options={fmtOpts} selected={form.config.formats}
                onChange={v => setCfg('formats', v)} placeholder="Select formats…" />
              {isStorePlan && (
                <p className="text-[10px] text-gray-400 mt-0.5">
                  One file per format for the whole {isMonth ? 'month range (…_JUL-MAR)' : 'week range (…_WK16-52)'}.
                  No Level, {isMonth ? 'Month' : 'Week'}-wise split or Parallel apply.
                </p>
              )}
            </div>
          </div>
          )}

          {/* Read source — the roll-ups keep their output in their own table (the report page's
              Generate tab writes it), so an unattended dump should copy that out rather than
              re-aggregating the whole range on every run. */}
          {/* Sub-Level is excluded: its upstream reader IS the generated-table reader, so there is no
              live re-aggregate to offer — showing the toggle would imply a choice that doesn't exist. */}
          {isStorePlan && !isSubLevel && (
            <div>
              <label className={lbl}>Read from</label>
              <div className="flex items-center rounded-lg border border-gray-300 overflow-hidden w-max">
                {[{ v: 'table', l: 'Generated table' }, { v: 'live', l: 'Live roll-up' }].map(o => (
                  <button key={o.v} type="button" onClick={() => setCfg('source', o.v)}
                    className={`px-3 py-1.5 text-xs font-medium transition
                      ${(form.config.source || 'table') === o.v ? 'bg-blue-600 text-white' : 'bg-white text-gray-600 hover:bg-gray-50'}`}>
                    {o.l}
                  </button>
                ))}
              </div>
              <p className="text-[10px] text-gray-400 mt-0.5">
                {(form.config.source || 'table') === 'live'
                  ? `Re-aggregates the latest saved maj-cat plan on every run — slow on a wide ${isMonth ? 'month' : 'week'} range.`
                  : `Copies out what Generate stored for these ${isMonth ? 'month(s)' : 'week(s)'} — fast. Generate them on the report page first, or the run fails with "nothing generated".`}
              </p>
            </div>
          )}


          {/* Period-wise split + Parallel — report-style views only (_runStorePlanDump ignores both).
              The stored flag is the same `weekSplit` boolean for both grains; only the wording and the
              upstream key differ (week_split / month_split), which the backend handles. */}
          {/* Parallel is Excel build threads for the report dump's per-store workbooks; the weekly
              Purchase Plan writes at most a few hundred small files out of one table and its runner
              ignores the setting, so it gets the split on its own rather than a control that does
              nothing. */}
          {/* isScm has neither: no period to split on, and its runner builds no Excel workbooks
              per store, so a thread count would be a control that does nothing. */}
          {!isStorePlan && !isKpi && !isMis && !isInv && !isVib && !isMisLoad && !isMisHealth && !isFresh && !isVarPoLoad && !isMonthStk && !isDayVarRef && !isAjayPipe && !isCcRebuild && !isChain && !isVpp && !isBin && !isScm && !isAllocGap && !isStMjGap && !isAlcGc && !isDayTrend && !isTna && (
            <div className={`grid ${isPp ? 'grid-cols-1' : 'grid-cols-1 sm:grid-cols-2'} gap-3 items-start`}>
              <label className="flex items-start gap-2 text-xs text-gray-600 pt-1">
                <input type="checkbox" checked={!!form.config.weekSplit}
                  onChange={e => setCfg('weekSplit', e.target.checked)} className="mt-0.5 accent-blue-600" />
                <span>
                  <span className="font-medium">{isMonth ? 'Month-wise split' : 'Week-wise split'}</span>
                  <span className="block text-[10px] text-gray-400">
                    {isMonth
                      ? <>ON: one file per month (…_APR). OFF: one file for the whole range (…_APR-MAR).
                          Splitting runs one query per month — check the timing on a small range first.</>
                      : isPp
                        ? <>ON: one file per week (…_WK23). OFF: one file for the whole range
                            (…_WK23-27), split by financial year if it crosses one.
                            {(form.config.formats || []).includes('template')
                              ? ' Note the sheet’s OTB column is a running balance ACROSS weeks — '
                                + 'a per-week file leaves it nothing to carry forward.'
                              : ''}</>
                      : <>ON: one file per week (…_WK16). OFF: one file for the whole range (…_WK16-52).
                          Splitting runs one query per week — check the timing on a small range first.</>}
                  </span>
                </span>
              </label>
              {!isPp && (
                <div>
                  <label className={lbl}>Parallel</label>
                  <input type="number" min={1} max={12} value={form.config.parallel ?? ''}
                    onChange={e => setCfg('parallel', e.target.value)} placeholder="auto (cores − 1)" className={inp} />
                  <p className="text-[10px] text-gray-400 mt-0.5">Excel build threads, 1–12.</p>
                </div>
              )}
            </div>
          )}

          {/* Optional Filters — same narrowing as the report page, applied to every scheduled run.
              Skipped when the kind has no filters of this vocabulary (Bin Wise, which has its own
              block below): a Filters panel with nothing in it reads as a broken picker. */}
          {filterKeys.length > 0 && (
          <details className="bg-gray-50 rounded-lg p-3" open={activeFilters > 0}>
            <summary className="text-xs font-medium text-gray-600 cursor-pointer select-none flex items-center gap-1.5">
              <Filter size={12} className="text-sky-500" />
              Optional Filters{activeFilters ? ` (${activeFilters})` : ''}
            </summary>
            <div className="mt-2 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-[10px] text-gray-400">
                  Narrow every run of this schedule. Leave empty to dump everything.
                </span>
                {activeFilters > 0 && (
                  <button type="button" onClick={() => setCfg('filters', {})}
                    className="text-[11px] text-sky-600 hover:underline flex items-center gap-0.5">
                    <X size={10} /> clear
                  </button>
                )}
              </div>
              <div className="grid grid-cols-2 gap-x-3 gap-y-2">
                {FILTER_DEFS.filter(f => filterKeys.includes(f.key)).map(f => (
                  <div key={f.key}>
                    <label className={lbl}>
                      {f.label}
                      <span className="text-[10px] font-normal text-gray-400">{cascadeNote(f.key)}</span>
                    </label>
                    <MultiCheckDropdown
                      options={cascadedFilterOpts[f.key] || []}
                      selected={form.config.filters?.[f.key] || []}
                      onChange={vals => setFilterCascade(f.key, vals)}
                      placeholder="All" />
                  </div>
                ))}
              </div>
              {activeFilters > 0 && (
                <p className="text-[10px] text-amber-600">
                  Filtered runs write the SAME filenames as an unfiltered dump — give this schedule
                  its own Dump folder so a filtered file is never mistaken for a full one.
                </p>
              )}
            </div>
          </details>
          )}

          {/* The Day Wise Trend narrows on its OWN 143 dimensions, so the filter row is a CHOICE of
              dimension followed by a value list per chosen one - the same two-step the page itself
              uses. A fixed grid like the two below cannot serve it: there is no short list to draw. */}
          {isDayTrend && (
            <details className="bg-gray-50 rounded-lg p-3" open={activeColFilters > 0}>
              <summary className="text-xs font-medium text-gray-600 cursor-pointer select-none flex items-center gap-1.5">
                <Filter size={12} className="text-sky-500" />
                Optional Filters{activeColFilters ? ` (${activeColFilters})` : ''}
              </summary>
              <div className="mt-2 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-[10px] text-gray-400">
                    Narrow every run of this schedule. Leave empty to dump the whole window.
                  </span>
                  {activeColFilters > 0 && (
                    <button type="button" onClick={clearNonLevelCf}
                      className="text-[11px] text-sky-600 hover:underline flex items-center gap-0.5">
                      <X size={10} /> clear
                    </button>
                  )}
                </div>
                <div>
                  <label className={lbl}>Filter on</label>
                  <MultiCheckDropdown options={dtDimOpts.filter(o => !levelCols.has(o.value))}
                    selected={dtFilterDims} onChange={setFilterDims}
                    placeholder={dtOpts ? 'No filter' : 'loading…'} />
                </div>
                {dtFilterDims.map(d => (
                  <DayTrendFilterValues key={d} dim={d} days={form.config.days ?? 30}
                    latest={dtOpts?.latest} others={form.config.colFilters}
                    value={form.config.colFilters?.[d] || []}
                    onChange={vals => setColFilter(d, vals)} />
                ))}
                {activeColFilters > 0 && (
                  <p className="text-[10px] text-amber-600">
                    Filtered runs write the SAME filenames as an unfiltered dump — give this schedule
                    its own Dump folder so a filtered file is never mistaken for a full one.
                  </p>
                )}
              </div>
            </details>
          )}

          {/* ARS Store × Gen × Colour narrows on the extract's own columns AND the MIS store master /
              product master attributes (SM_* / PM_*) - same two-step as the TNA block below. */}
          {isAlcGc && (
            <details className="bg-gray-50 rounded-lg p-3" open={activeColFilters > 0}>
              <summary className="text-xs font-medium text-gray-600 cursor-pointer select-none flex items-center gap-1.5">
                <Filter size={12} className="text-sky-500" />
                Optional Filters{activeColFilters ? ` (${activeColFilters})` : ''}
              </summary>
              <div className="mt-2 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-[10px] text-gray-400">
                    Narrow every run of this schedule — by the run’s own columns, the store master
                    (SM_*) or the product master (PM_*, matched on the gen article). Leave empty for
                    the whole run.
                  </span>
                  {activeColFilters > 0 && (
                    <button type="button" onClick={clearNonLevelCf}
                      className="text-[11px] text-sky-600 hover:underline flex items-center gap-0.5">
                      <X size={10} /> clear
                    </button>
                  )}
                </div>
                <div>
                  <label className={lbl}>Filter on</label>
                  <MultiCheckDropdown options={alcGcDimOpts}
                    selected={dtFilterDims} onChange={setFilterDims}
                    placeholder={alcGcOpts ? 'No filter' : 'loading…'} />
                </div>
                {dtFilterDims.map(d => (
                  <AlcGcFilterValues key={d} dim={d} others={form.config.colFilters}
                    value={form.config.colFilters?.[d] || []}
                    onChange={vals => setColFilter(d, vals)} />
                ))}
                {activeColFilters > 0 && (
                  <p className="text-[10px] text-amber-600">
                    Filtered runs write the SAME filenames as an unfiltered dump — give this schedule
                    its own Dump folder so a filtered file is never mistaken for a full one.
                  </p>
                )}
              </div>
            </details>
          )}

          {/* The TNA extract narrows on its OWN 30 dimensions — same two-step as the trend's block
              above (choose the dimensions, then a value list per chosen one), and for the same
              reason: there is no short fixed list to draw as a grid. */}
          {isTna && (
            <details className="bg-gray-50 rounded-lg p-3" open={activeColFilters > 0}>
              <summary className="text-xs font-medium text-gray-600 cursor-pointer select-none flex items-center gap-1.5">
                <Filter size={12} className="text-sky-500" />
                Optional Filters{activeColFilters ? ` (${activeColFilters})` : ''}
              </summary>
              <div className="mt-2 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-[10px] text-gray-400">
                    Narrow every run of this schedule. Leave empty to dump the whole extract.
                  </span>
                  {activeColFilters > 0 && (
                    <button type="button" onClick={clearNonLevelCf}
                      className="text-[11px] text-sky-600 hover:underline flex items-center gap-0.5">
                      <X size={10} /> clear
                    </button>
                  )}
                </div>
                <div>
                  <label className={lbl}>Filter on</label>
                  <MultiCheckDropdown options={tnaDimOpts.filter(o => !levelCols.has(o.value))}
                    selected={dtFilterDims} onChange={setFilterDims}
                    placeholder={tnaOpts ? 'No filter' : 'loading…'} />
                </div>
                {dtFilterDims.map(d => (
                  <TnaFilterValues key={d} dim={d} others={form.config.colFilters}
                    value={form.config.colFilters?.[d] || []}
                    onChange={vals => setColFilter(d, vals)} />
                ))}
                {activeColFilters > 0 && (
                  <p className="text-[10px] text-amber-600">
                    Filtered runs write the SAME filenames as an unfiltered dump — give this schedule
                    its own Dump folder so a filtered file is never mistaken for a full one.
                  </p>
                )}
              </div>
            </details>
          )}

          {/* The SCM views narrow on whichever tick-lists the CHOSEN report declares, so this block
              changes shape with the report rather than offering a fixed vocabulary.

              ONE FETCH, NOT ONE PER DIMENSION, which is the difference from the TNA and day-trend
              blocks above: /sf-scm-params already returns every filter column's values in a single
              pass over the view (the same call the SCM Report page's own panels use), so there is
              nothing to cascade and no per-dimension component. The values are read from the view,
              never assumed. */}
          {isScm && (
            <details className="bg-gray-50 rounded-lg p-3" open={activeColFilters > 0}>
              <summary className="text-xs font-medium text-gray-600 cursor-pointer select-none flex items-center gap-1.5">
                <Filter size={12} className="text-sky-500" />
                Optional Filters{activeColFilters ? ` (${activeColFilters})` : ''}
              </summary>
              <div className="mt-2 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-[10px] text-gray-400">
                    {scmSpec
                      ? 'Narrow every run of this schedule. Leave empty to dump the whole report.'
                      : 'Pick a report above — the tick-lists are its own.'}
                  </span>
                  {activeColFilters > 0 && (
                    <button type="button" onClick={clearNonLevelCf}
                      className="text-[11px] text-sky-600 hover:underline flex items-center gap-0.5">
                      <X size={10} /> clear
                    </button>
                  )}
                </div>
                {scmSpec && (
                  <div>
                    <label className={lbl}>Filter on</label>
                    <MultiCheckDropdown options={scmLevelOpts.filter(o => !levelCols.has(o.value))}
                      selected={scmFilterCols} onChange={setFilterDims}
                      placeholder={scmParams ? 'No filter' : 'loading…'} />
                  </div>
                )}
                {scmFilterCols.map(c => (
                  <div key={c}>
                    <label className={lbl}>{c}</label>
                    <MultiCheckDropdown
                      options={comboOpts(c, scmParams?.options?.[c] || []).map(v => ({ value: v, label: v }))}
                      selected={form.config.colFilters?.[c] || []}
                      onChange={vals => setComboPick(c, vals)}
                      placeholder={scmParams ? 'All' : 'loading…'} />
                  </div>
                ))}
                <div>
                  <label className={lbl}>Search</label>
                  <input value={form.config.search || ''}
                    onChange={e => setCfg('search', e.target.value)}
                    placeholder={scmSpec ? (scmSpec.searchCols || []).slice(0, 3).join(', ') : ''}
                    className={`${inp} text-xs`} />
                  <p className="text-[10px] text-gray-400 mt-0.5">
                    {scmSpec
                      ? <>Matches any of{' '}
                          <span className="font-mono">{(scmSpec.searchCols || []).join(', ')}</span>.
                          The tick-lists above are for the low-cardinality columns; this is for the
                          ones that have too many values to list — a bin, an HU, an invoice.</>
                      : 'Pick a report above to see what it searches.'}
                  </p>
                </div>
                {(activeColFilters > 0 || (form.config.search || '').trim()) && (
                  <p className="text-[10px] text-amber-600">
                    Filtered runs write the SAME filenames as an unfiltered dump — give this schedule
                    its own Dump folder so a filtered file is never mistaken for a full one.
                  </p>
                )}
              </div>
            </details>
          )}

          {/* Column filters — for the two kinds that narrow on their OWN table's columns rather than
              the store-report vocabulary above: Bin Wise (six columns) and the weekly Purchase Plan
              (RDC / Category). Both store them under config.colFilters, and in both cases the values
              are read from the table itself rather than assumed. */}
          {(isBin || isPp) && (
            <details className="bg-gray-50 rounded-lg p-3" open={activeColFilters > 0}>
              <summary className="text-xs font-medium text-gray-600 cursor-pointer select-none flex items-center gap-1.5">
                <Filter size={12} className="text-sky-500" />
                Optional Filters{activeColFilters ? ` (${activeColFilters})` : ''}
              </summary>
              <div className="mt-2 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-[10px] text-gray-400">
                    Narrow every run of this schedule. Leave empty to dump the whole
                    {isPp ? ' plan' : ' snapshot'}.
                  </span>
                  {activeColFilters > 0 && (
                    <button type="button" onClick={clearNonLevelCf}
                      className="text-[11px] text-sky-600 hover:underline flex items-center gap-0.5">
                      <X size={10} /> clear
                    </button>
                  )}
                </div>
                <div className="grid grid-cols-2 gap-x-3 gap-y-2">
                  {(isPp ? PP_SPLIT_OPTS : BIN_SPLIT_OPTS.filter(o => !levelCols.has(o.value))).map(f => (
                    <div key={f.value}>
                      <label className={lbl}>{f.label}</label>
                      <MultiCheckDropdown
                        options={(isPp ? (ppOpts?.[f.value] || []) : comboOpts(f.value, binOpts?.[f.value] || []))
                          .map(v => ({ value: v, label: v }))}
                        selected={form.config.colFilters?.[f.value] || []}
                        onChange={vals => (isPp ? setColFilter(f.value, vals) : setComboPick(f.value, vals))}
                        placeholder={(isPp ? ppOpts : binOpts) ? 'All' : 'loading...'} />
                    </div>
                  ))}
                </div>
                {activeColFilters > 0 && (
                  <p className="text-[10px] text-amber-600">
                    Filtered runs write the SAME filenames as an unfiltered dump — give this schedule
                    its own Dump folder so a filtered file is never mistaken for a full one.
                  </p>
                )}
              </div>
            </details>
          )}

          {/* Dump folder — nothing is written for the KPI load, so it is replaced by a note rather
              than shown as a required field that is ignored. */}
          <FormSection n={4} title="Output" hint="where the files are written" />
          {isChain ? (
            <div className="rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-[11px] leading-relaxed text-sky-900">
              <span className="font-semibold">No files.</span> Part of the morning chain:
              <span className="font-semibold"> Open Stock</span> (03:10, <span className="font-mono">SP_AKS_OPEN_STOCK_DAILY</span>: Store + DC Stock, then SYNC REV RNG SEG)
              → <span className="font-semibold">Day Ref sale</span> (03:15, <span className="font-mono">SP_AKS_DAY_REF_LOAD</span>)
              → <span className="font-semibold">Auto Sale</span> (03:20: Generate, approve to Live, then <span className="font-semibold">Auto PR</span>).
              Each step is safe to re-run: a day already loaded or planned is skipped. Change the time above to move a step.
            </div>
          ) : isCcRebuild ? (
            <div className="rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-[11px] leading-relaxed text-sky-900">
              <span className="font-semibold">No files.</span> Builds the MIS
              <span className="font-semibold"> Command Center</span> for yesterday: the category snapshot
              (<span className="font-mono">SP_MIS_CEO_BUILD</span>) and then the store x variant table
              (<span className="font-mono">SP_MIS_CEO_BUILD_ST_VAR</span>) behind its style / variant / grid
              drill and the Ask assistant. A day already built is skipped; Run now with no new data is safe.
            </div>
          ) : isAjayPipe ? (
            <div className="rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-[11px] leading-relaxed text-sky-900">
              <span className="font-semibold">No files.</span> Runs the Auto Sale Plan (Ajay) pipeline: MAJ CAT, then Size, Segment,
              Vendor, Fabric MVGR (Yarn / Weave), Fit, Colour and Gen-Art × Colour in turn - each with its Transfer In and Purchase -
              as-of yesterday, on Ajay&apos;s saved configuration. <span className="font-semibold">Generate only</span>: nothing is
              approved; the planner approves on Auto Sale Saved (Ajay). A level that fails does not stop the next; the run turns red
              if any level failed. Schedule daily at 07:00 (after the 06:00 Day Variant Art Ref load and the 06:30 BGT SALE V fetch).
            </div>
          ) : isDayVarRef ? (
            <div className="rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-[11px] leading-relaxed text-sky-900">
              <span className="font-semibold">No files.</span> Runs
              <span className="font-mono"> SP_AKS_DAY_VAR_REF_LOAD</span> — Day Ref Data&apos;s procedure at store × article × day —
              into <span className="font-mono">AKS_SILVER.SLV_FCT_DAY_VAR_REF</span> for the window ending yesterday. The Auto Sale
              Sub-Grid (Size … Colour, Gen-Art × Colour) reads its reference sale from this table, so schedule it daily at 06:00
              (after the sale feed lands). The same job as Day Variant Art Ref Data&apos;s Load from proc; idempotent, safe to re-run.
            </div>
          ) : isMonthStk ? (
            <div className="rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-[11px] leading-relaxed text-sky-900">
              <span className="font-semibold">No files.</span> Rebuilds
              <span className="font-mono"> BRONZE.MONTH_WISE_ST_VAR_STOCK</span> - the stock behind
              Day Wise Trend's <span className="font-semibold">Month</span> output - for each month in
              the window: the month's daily readings summed per store x article x stock tag, from
              ET_STOCK_DATA and the day-wise fact. Each month is deleted and re-inserted in one
              transaction, so it is safe to re-run; older months are left alone.
            </div>
          ) : isVarPoLoad ? (
            <div className="rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-[11px] leading-relaxed text-sky-900">
              <span className="font-semibold">Retired.</span> The PO Variant Article page now reads
              <span className="font-mono"> GOLD.VW_PO_PENDING_DAILY_SNAP</span> and
              <span className="font-mono"> GOLD.VW_GRC_DAILY_SNAP</span>, refreshed by Snowflake&apos;s own
              tasks (02:15 / 04:00 IST). A run of this schedule does nothing — disable or delete it.
            </div>
          ) : isFresh ? (
            <div className="rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-[11px] leading-relaxed text-sky-900">
              <span className="font-semibold">No files, and nothing loaded.</span> This runs the
              <span className="font-semibold"> MIS Monitor → Data Freshness</span> check: the newest data day and
              last change of every source the reports read (VBRP, ET_STOCK_DATA, the WH tables, PO / GRC
              snapshots, TNA, ARS, masters). Each late or stale table is written onto the run, and the run
              turns red when any needs attention. With recipients set, the same summary is emailed — from this
              one schedule, so it goes out once however many servers are running. Set it after the morning
              loads, e.g. 09:30.
            </div>
          ) : isMisHealth ? (
            <div className="rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-[11px] leading-relaxed text-sky-900">
              <span className="font-semibold">No files, and nothing loaded.</span> This scores every
              day of the trailing window against the source rows that should have produced it, and
              <span className="font-semibold"> fails this schedule</span> when they are short — so a
              red row here, and LAST STATUS in the list below, ARE the alert. The reason is written
              onto the run, naming which days fell short rather than only that something did.
              Pair it with a nightly <span className="font-mono">MIS Day-wise Load</span> and set it
              to fire afterwards: a check that only ran after a load could never report the load
              that did not run at all, which is the failure that matters most.
            </div>
          ) : isVib ? (
            <div className="rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-[11px] leading-relaxed text-sky-900">
              <span className="font-semibold">No files.</span> This is the Vertical Inventory (Article)
              page's <span className="font-semibold">Rebuild</span>: it re-reads ET_STOCK_DATA, LQUA, PTL,
              PRD, hub PRD, pick pending, MATDOC and LTAP for the chosen as-of date and replaces its stored
              slice in <span className="font-mono">BRONZE.MIS_VERT_INV_ART</span> (~1 minute, ~23M rows),
              then rebuilds the <span className="font-semibold">Inventory Dashboard</span> for the same date
              (<span className="font-mono">MIS_INV_DASH_OPT</span>, ~1 minute) from it. The page, the dashboard,
              every Inventory Report and their dumps then read that build.
            </div>
          ) : isMisLoad ? (
            <div className="rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-[11px] leading-relaxed text-sky-900">
              <span className="font-semibold">No files.</span> This runs the two day-wise loader
              procedures and refreshes
              <span className="font-mono"> DAY_WISE_ST_VAR_SALE</span> and
              <span className="font-mono"> _STOCK</span> — the facts every MIS report reads. Each
              proc DELETES the chosen days for the chosen stores and re-inserts them, so it is safe
              to re-run and leaves other days and stores alone. Sale is ~3.3 lakh rows a day and
              stock ~1.97 crore, so an all-store range takes a while — pair a nightly
              <span className="font-mono"> yesterday</span> load with the MIS dumps that read it.
            </div>
          ) : isKpi ? (
            <div className="rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-[11px] leading-relaxed text-sky-900">
              <span className="font-semibold">No files.</span> This schedule runs the two month-wise KPI
              loader procedures and upserts into
              <span className="font-mono"> MONTH_WISE_ST_MJ_FIX_KPI_DATA</span> — all 12 KPI families
              (the original 8, plus MTD and TD by storage location). It is idempotent on
              (MONTH_NO, MONTH_DATE, B_FY_YEAR, ST_CD, MAJ_CAT, KPI), so re-running refreshes in place.
              Progress in the run history counts PROCEDURES finished, not files.
            </div>
          ) : (
          <div>
            <label className={lbl}>Dump folder (UNC or local path)<span className="text-red-500"> *</span></label>
            <div className="relative">
              <FolderOpen size={13} className="absolute left-2.5 top-2.5 text-gray-400" />
              <input value={form.config.base || ''} onChange={e => setCfg('base', e.target.value)}
                placeholder="\\\\server\\share\\dumps" className={`${inp} pl-7 font-mono text-xs`} />
            </div>
            <p className="text-[10px] text-gray-400 mt-0.5">
              {isStMjGap
                ? <>Files land in a subfolder named for the stock day:{' '}
                    <span className="font-mono">&lt;folder&gt;/ST-MJ-GAP_&lt;YYYY-MM-DD&gt;/</span></>
                : isAlcGc
                ? <>Files land in a subfolder named for the ARS run:{' '}
                    <span className="font-mono">&lt;folder&gt;/ALC-GEN-CLR_&lt;session&gt;/</span></>
                : isAllocGap
                /* NOT a dated subfolder, and the difference matters. Two firings between two
                   allocation runs are the same numbers; filing them under two dates would say the
                   position changed when it did not. The run id is what these files are OF. */
                ? <>Files land in a subfolder named for the allocation run:{' '}
                    <span className="font-mono">&lt;folder&gt;/ALC-GAP_&lt;session&gt;/</span></>
                : <>Files land in a dated subfolder: &lt;folder&gt;/YYYY_MM_DD/</>}
            </p>
            {isBin && (
              <p className="text-[10px] text-sky-700 mt-1 leading-relaxed">
                <span className="font-semibold">Always the latest snapshot</span> — there is no date
                to pick. It is resolved on every firing, so this schedule follows the extract instead
                of freezing on the day it was created; the filenames carry the snapshot date it
                resolved to (<span className="font-mono">BIN_WISE_&lt;date&gt;…</span>).
              </p>
            )}
            {isVpp && (
              <p className="text-[10px] text-sky-700 mt-1 leading-relaxed">
                <span className="font-semibold">Pending as at the last PO Variant load</span>
                {isVpoRpt ? ", over the report's own dates (blank = the day it fires)."
                  : ", raised by the report's To date (blank = the day it fires), due by the end of CM+12."}
                {' '}The filenames carry the To date
                (<span className="font-mono">&lt;REPORT&gt;_&lt;to date&gt;…</span>).
              </p>
            )}
            {isTna && (
              <p className="text-[10px] text-sky-700 mt-1 leading-relaxed">
                <span className="font-semibold">Always the whole current snapshot</span> — there is
                no date to pick and no window to set. The extract holds what is PENDING and is
                replaced on each load, so every run is the position as at that load; the filenames
                carry the load's own date
                (<span className="font-mono">TNA_REPORT_&lt;load date&gt;…</span>), not the run time,
                so two firings between two loads cannot file the same numbers under two names.
              </p>
            )}
            {isScm && (
              <p className="text-[10px] text-sky-700 mt-1 leading-relaxed">
                <span className="font-semibold">No dates are stored, on any of the seven</span> — the
                anchor is resolved on every firing, so this schedule follows the data instead of
                freezing on the day it was created.{' '}
                {scmSpec?.anchor === 'run'
                  ? <>It writes the latest <span className="font-mono">{scmSpec.anchorCol}</span> loaded.</>
                  : scmSpec?.anchor === 'date'
                    ? <>It writes the last {scmSpec.anchorDays || 30} day(s) of{' '}
                        <span className="font-mono">{scmSpec.anchorCol}</span> ending at the view's
                        own latest date.</>
                    : scmSpec
                      ? 'It writes the current position, whole.'
                      : ''}{' '}
                Filenames carry the anchor they resolved to
                (<span className="font-mono">{scmSpec?.view || 'V_…'}_&lt;run or window&gt;…</span>),
                not the run time, so two firings between two loads cannot file the same numbers
                under two names.
              </p>
            )}
            {isPp && (
              <p className="text-[10px] text-sky-700 mt-1 leading-relaxed">
                <span className="font-semibold">It dumps, it does not generate.</span> This copies
                out whatever <span className="font-mono">PURCHASE_PLAN</span> holds for these weeks —
                it never runs “Execute Purchase Plan Generation”, which is a separate job that
                depends on the weekly Transfer In plan. Files are named
                <span className="font-mono"> PURCHASE_PLAN_&lt;FY&gt;_WK&lt;weeks&gt;</span> and
                <span className="font-mono"> RDC-WISE-MJ-WK-PR-PO-REPORT_&lt;FY&gt;_WK&lt;weeks&gt;</span>.
              </p>
            )}
          </div>
          )}

          {/* Frequency */}
          <FormSection n={5} title="Schedule" hint="when it runs" />
          <div>
            <label className={lbl}>Frequency</label>
            <div className="flex flex-wrap gap-1.5">
              {['once', 'minutes', 'hourly', 'daily', 'weekly', 'monthly', 'advanced'].map(fr => (
                <button key={fr} type="button" onClick={() => set({ freq: fr })}
                  className={`px-2.5 py-1 rounded-lg text-xs font-medium border capitalize transition-colors
                    ${form.freq === fr ? 'bg-blue-600 text-white border-blue-600' : 'bg-white text-gray-600 border-gray-300 hover:bg-gray-50'}`}>
                  {fr === 'minutes' ? 'Every N min' : fr}
                </button>
              ))}
            </div>
          </div>

          {/* Frequency detail */}
          <div className="bg-gray-50 rounded-lg p-3 space-y-2">
            {form.freq === 'once' && (
              <label className="flex items-center gap-2 text-xs text-gray-600">
                <Clock size={13} /> Run once at
                <input type="datetime-local" value={form.onceAt} onChange={e => set({ onceAt: e.target.value })}
                  className="border border-gray-300 rounded px-2 py-1 text-sm" />
              </label>
            )}
            {form.freq === 'minutes' && (
              <label className="flex items-center gap-2 text-xs text-gray-600">
                Every
                <input type="number" min={1} max={59} value={form.everyN}
                  onChange={e => set({ everyN: e.target.value })}
                  className="w-20 border border-gray-300 rounded px-2 py-1 text-sm" />
                minutes
              </label>
            )}
            {form.freq === 'hourly' && (
              <label className="flex items-center gap-2 flex-wrap text-xs text-gray-600">
                Every
                <input type="number" min={1} max={23} value={form.everyN}
                  onChange={e => set({ everyN: e.target.value })}
                  className="w-16 border border-gray-300 rounded px-2 py-1 text-sm" />
                hour(s), at minute
                <input type="number" min={0} max={59} value={form.minute}
                  onChange={e => set({ minute: e.target.value })}
                  className="w-16 border border-gray-300 rounded px-2 py-1 text-sm" />
              </label>
            )}
            {(form.freq === 'daily' || form.freq === 'weekly' || form.freq === 'monthly') && (
              <label className="flex items-center gap-2 text-xs text-gray-600">
                <Clock size={13} /> At time
                <input type="time" value={form.time} onChange={e => set({ time: e.target.value })}
                  className="border border-gray-300 rounded px-2 py-1 text-sm" />
              </label>
            )}
            {form.freq === 'weekly' && (
              <div className="flex flex-wrap gap-1">
                {DOW.map((d, i) => (
                  <button key={i} type="button" onClick={() => toggleDay(i)}
                    className={`px-2 py-1 rounded text-xs font-medium border transition-colors
                      ${form.days.includes(i) ? 'bg-blue-600 text-white border-blue-600' : 'bg-white text-gray-600 border-gray-300'}`}>
                    {d}
                  </button>
                ))}
              </div>
            )}
            {form.freq === 'monthly' && (
              <label className="flex items-center gap-2 text-xs text-gray-600">
                On day
                <input type="number" min={1} max={31} value={form.dom}
                  onChange={e => set({ dom: e.target.value })}
                  className="w-20 border border-gray-300 rounded px-2 py-1 text-sm" />
                of the month
              </label>
            )}
            {form.freq === 'advanced' && (
              <label className="block text-xs text-gray-600">
                Cron expression (min hour dom month dow)
                <input value={form.rawCron} onChange={e => set({ rawCron: e.target.value })}
                  placeholder="30 6 * * *"
                  className="mt-1 w-full font-mono border border-gray-300 rounded px-2 py-1 text-sm" />
              </label>
            )}
            <div className="text-[11px] text-gray-500 pt-1 border-t border-gray-200">
              Cron: <span className="font-mono text-gray-700">{cronExpr || '—'}</span>
            </div>
          </div>

          {/* Advanced settings — validity window + timeout (Task-Scheduler style) */}
          <details className="bg-gray-50 rounded-lg p-3">
            <summary className="text-xs font-medium text-gray-600 cursor-pointer select-none">Advanced settings</summary>
            <div className="mt-2 space-y-2">
              {!isOnce && (
                <>
                  <label className="flex items-center gap-2 text-xs text-gray-600">
                    <span className="w-28">Start (don't run before)</span>
                    <input type="datetime-local" value={form.startDate} onChange={e => set({ startDate: e.target.value })}
                      className="border border-gray-300 rounded px-2 py-1 text-sm" />
                    {form.startDate && <button type="button" onClick={() => set({ startDate: '' })} className="text-gray-400 hover:text-red-500"><X size={12} /></button>}
                  </label>
                  <label className="flex items-center gap-2 text-xs text-gray-600">
                    <span className="w-28">Expire (auto-disable)</span>
                    <input type="datetime-local" value={form.endDate} onChange={e => set({ endDate: e.target.value })}
                      className="border border-gray-300 rounded px-2 py-1 text-sm" />
                    {form.endDate && <button type="button" onClick={() => set({ endDate: '' })} className="text-gray-400 hover:text-red-500"><X size={12} /></button>}
                  </label>
                </>
              )}
              <label className="flex items-center gap-2 text-xs text-gray-600">
                <span className="w-28">Give up after no progress for</span>
                <input type="number" min={1} value={form.timeoutMin} onChange={e => set({ timeoutMin: e.target.value })}
                  placeholder="60" className="w-20 border border-gray-300 rounded px-2 py-1 text-sm" />
                minutes
              </label>
              <p className="text-[10px] text-gray-400">
                A stall timer, not a total time limit — it resets every time another file is written,
                so a dump that legitimately runs for hours is never cut short. It only trips if the
                dump goes silent (allow for the initial Snowflake unload before the first file).
              </p>
            </div>
          </details>

          {/* Next-run preview */}
          <div>
            <label className={lbl}>Next 5 runs</label>
            {preview.length === 0
              ? <div className="text-xs text-gray-400">Set a valid schedule to preview…</div>
              : <ul className="text-xs text-gray-600 space-y-0.5">
                  {preview.map((t, i) => <li key={i} className="font-mono">{fmt(t)}</li>)}
                </ul>}
          </div>

          <label className="flex items-center gap-2 text-xs text-gray-600">
            <input type="checkbox" checked={form.enabled} onChange={e => set({ enabled: e.target.checked })} />
            Enabled (start running on the schedule)
          </label>

          {/* ── Who this schedule belongs to ────────────────────────────────
              Everything in this list used to be visible to everyone who could
              open the page, so a planogram dump, a MIS health check and a
              monthly stock dump sat together with no way to tell whose was
              whose — or to stop the wrong person running one.

              A schedule now has an OWNER, who sees and runs it; administrators
              see everybody's; and the roles below hand it to a TEAM as well. */}
          <div className="mt-4 pt-3 border-t border-gray-100">
            <div className="flex items-baseline justify-between">
              <label className="text-xs font-semibold text-gray-700">Owner</label>
              <span className="text-[11px] text-gray-400">
                {canAnyOwner ? 'administrators can reassign' : 'you'}
              </span>
            </div>
            {canAnyOwner ? (
              <>
                <select value={form.owner || ''} onChange={e => set({ owner: e.target.value })}
                  disabled={!canManage}
                  className="mt-1 w-full px-2.5 py-1.5 rounded-lg border border-gray-300 text-sm disabled:opacity-50">
                  {/* Unassigned is a real choice, not a blank: it is what every row
                      db-scripts/324 could not seed an owner for already reads as,
                      and it means administrators only. */}
                  <option value="">— unassigned (administrators only) —</option>
                  {myName && !userOptions.some(u => u.username === myName) && (
                    <option value={myName}>{myName} (you)</option>
                  )}
                  {userOptions.map(u => (
                    <option key={u.username} value={u.username}>
                      {u.full_name ? `${u.full_name} (${u.username})` : u.username}
                      {u.username === myName ? ' — you' : ''}
                    </option>
                  ))}
                </select>
                <p className="text-[11px] text-gray-500 mt-1">
                  The owner sees this schedule in their own list and can run, edit and delete it.
                  You see it either way.
                </p>
              </>
            ) : (
              <p className="text-[11px] text-gray-500 mt-0.5">
                {form.owner && form.owner !== myName
                  ? <>Owned by <span className="font-medium">{form.owner}</span> — shared with you
                      {form.myAccess === 'view' ? ' to view only' : ''}. Saving leaves it theirs.</>
                  : <>This schedule is yours. Choose below who else can see it.</>}
              </p>
            )}
          </div>

          {/* WHO CAN SEE THIS (db-scripts/584) — the owner's choice, one of four. Only the owner
              and administrators can change it; anyone else sees it read-only, and the server
              ignores what they send. */}
          <div className="mt-3 pt-3 border-t border-gray-100">
            <div className="flex items-baseline justify-between">
              <label className="text-xs font-semibold text-gray-700">Who can see this</label>
              {!canShare && (
                <span className="text-[11px] text-gray-400">only the owner can change this</span>
              )}
            </div>
            <div role="radiogroup" aria-label="Who can see this"
              className="mt-1.5 grid grid-cols-2 sm:grid-cols-4 gap-1 p-1 rounded-lg bg-gray-100">
              {SHARE_MODES.map(m => {
                const on = (form.visibility || 'private') === m.key;
                // Users / Everyone need the db-scripts/584 columns; without them the server refuses.
                const unavailable = !shareAvailable && (m.key === 'users' || m.key === 'everyone');
                return (
                  <button type="button" key={m.key} role="radio" aria-checked={on}
                    disabled={!canShare || (unavailable && !on)} onClick={() => set({ visibility: m.key })}
                    title={unavailable ? 'Not available on this server yet (db-scripts/584 not applied)' : m.tip}
                    className={`px-2 py-1.5 rounded-md text-xs font-medium transition disabled:cursor-not-allowed
                      ${on ? 'bg-white text-blue-700 shadow-sm' : 'text-gray-600 hover:text-gray-900 disabled:hover:text-gray-600'}`}>
                    {m.label}
                  </button>
                );
              })}
            </div>
            <p className="text-[11px] text-gray-500 mt-1.5">
              {SHARE_MODES.find(m => m.key === (form.visibility || 'private'))?.tip}
            </p>

            {(form.visibility || 'private') === 'users' && (
              <div className="mt-2">
                {canShare && (
                  <div className="flex gap-1.5">
                    <input list="dump-share-users" value={userQuery}
                      onChange={e => {
                        const v = e.target.value;
                        // Picking from the datalist fills the exact login: add it straight away. Typing
                        // does not — "raj" must not be added while the user is on the way to "rajesh".
                        // A datalist pick arrives as insertReplacementText (Chrome) or with no inputType.
                        const it = e.nativeEvent?.inputType;
                        const picked = !it || it === 'insertReplacementText';
                        if (picked && pickable.some(u => u.username === v)) addShareUser(v); else setUserQuery(v);
                      }}
                      onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addShareUser(userQuery); } }}
                      placeholder={pickable.length ? 'Type a name or login to add…' : 'Type a login to add…'}
                      aria-label="Add a user to share with"
                      className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg border border-gray-300 text-sm" />
                    <datalist id="dump-share-users">
                      {pickable.map(u => (
                        <option key={u.username} value={u.username}>{u.full_name || u.username}</option>
                      ))}
                    </datalist>
                    <button type="button" onClick={() => addShareUser(userQuery)} disabled={!userQuery.trim()}
                      className="px-3 py-1.5 rounded-lg text-xs font-semibold border border-blue-600 text-blue-700 hover:bg-blue-50 disabled:opacity-40 disabled:hover:bg-transparent">
                      Add
                    </button>
                  </div>
                )}
                {shareErr && <p className="text-[11px] text-red-600 mt-1">{shareErr}</p>}
                {(form.sharedUsers || []).length ? (
                  <ul className="mt-2 divide-y divide-gray-100 rounded-lg border border-gray-200">
                    {(form.sharedUsers || []).map(x => {
                      const u = userOptions.find(o => o.username.toLowerCase() === x.username.toLowerCase());
                      return (
                        <li key={x.username} className="flex items-center gap-2 px-2.5 py-1.5">
                          <div className="flex-1 min-w-0">
                            <div className="text-sm text-gray-800 truncate">{u?.full_name || x.username}</div>
                            {u?.full_name && <div className="text-[11px] text-gray-400 truncate">{x.username}</div>}
                          </div>
                          <select value={x.access} disabled={!canShare}
                            aria-label={`Access for ${x.username}`}
                            onChange={e => set({ sharedUsers: form.sharedUsers.map(y =>
                              y.username === x.username ? { ...y, access: e.target.value } : y) })}
                            className="px-2 py-1 rounded-md border border-gray-300 text-xs disabled:opacity-60">
                            <option value="view">View</option>
                            <option value="edit">Run &amp; edit</option>
                          </select>
                          {canShare && (
                            <button type="button" title={`Stop sharing with ${x.username}`}
                              aria-label={`Remove ${x.username}`}
                              onClick={() => set({ sharedUsers: form.sharedUsers.filter(y => y.username !== x.username) })}
                              className="p-1 rounded text-gray-400 hover:text-red-600 hover:bg-red-50">
                              <X size={14} />
                            </button>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <p className="text-[11px] text-amber-600 mt-1.5">
                    Add at least one user, or choose Private.
                  </p>
                )}
                <p className="text-[11px] text-gray-400 mt-1.5">
                  View = see the job and its run history. Run &amp; edit = also run, stop, pause and edit it.
                  Only you and administrators can delete it or change this list.
                </p>
              </div>
            )}

            {(form.visibility || 'private') === 'everyone' && (
              <div className="mt-2 flex items-center gap-2">
                <span className="text-xs text-gray-600">Everyone can</span>
                <select value={form.everyoneAccess === 'edit' ? 'edit' : 'view'} disabled={!canShare}
                  aria-label="What everyone can do"
                  onChange={e => set({ everyoneAccess: e.target.value })}
                  className="px-2 py-1 rounded-md border border-gray-300 text-xs disabled:opacity-60">
                  <option value="view">View</option>
                  <option value="edit">Run &amp; edit</option>
                </select>
              </div>
            )}

            {(form.visibility || 'private') === 'roles' && (
            <>
            <p className="text-[11px] text-gray-500 mt-2 mb-2">
              Anyone holding a picked role can see, run and edit this schedule.
            </p>
            <div className="flex flex-wrap gap-1.5">
              {roleOptions.map(rn => {
                const on = (form.allowedRoles || []).includes(rn);
                const mine = myRoles.includes(rn);
                return (
                  <button type="button" key={rn} disabled={!canShare}
                    onClick={() => set({
                      allowedRoles: on
                        ? (form.allowedRoles || []).filter(x => x !== rn)
                        : [...(form.allowedRoles || []), rn],
                    })}
                    title={mine ? 'One of your own roles' : 'You do not hold this role'}
                    className={`text-[11px] px-2 py-1 rounded-lg border font-medium transition disabled:opacity-50
                      ${on ? 'bg-blue-700 border-blue-700 text-white'
                           : 'border-gray-300 text-gray-600 hover:border-blue-400'}`}>
                    {rn}{mine && <span className="ml-1 opacity-70">·</span>}
                  </button>
                );
              })}
              {!roleOptions.length && (
                <span className="text-[11px] text-gray-400">No roles available to choose from.</span>
              )}
            </div>
            {!(form.allowedRoles || []).length && (
              <p className="text-[11px] text-amber-600 mt-1.5">Pick at least one role, or choose Private.</p>
            )}
            </>
            )}
            {canAnyOwner && !form.owner && (form.visibility || 'private') === 'private' && (
              <p className="text-[11px] text-amber-600 mt-1.5">
                Unassigned and private — only administrators will see this schedule.
              </p>
            )}
          </div>
        </div>

        <div className="px-4 py-3 border-t border-gray-100 flex justify-end gap-2 sticky bottom-0 bg-white">
          <button onClick={onClose} className="px-3 py-1.5 rounded-lg text-sm font-medium border border-gray-300 text-gray-600 hover:bg-gray-50">
            Cancel
          </button>
          <button title={canManage ? undefined : DENY.manage} onClick={onSave} disabled={saving || !canManage}
            className="px-3 py-1.5 rounded-lg text-sm font-semibold text-white bg-blue-700 hover:bg-blue-800 disabled:opacity-50 flex items-center gap-2">
            {saving ? <><Loader2 size={15} className="animate-spin" /> Saving…</> : 'Save Schedule'}
          </button>
        </div>
      </div>
    </div>
  );
}
