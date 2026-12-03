/**
 * THE navigation tree — the single source of truth for what modules and
 * sub-modules this application has, and which permission gates each one.
 *
 * It used to live inside components/Sidebar.jsx, where it was reachable only by
 * the menu. Admin → Role Management then kept its own hand-written copy of the
 * same hierarchy (a PERM_TREE constant with ~120 module codes and labels), and
 * the two drifted: by the time this was split out the matrix was missing every
 * aks_*, sfwg_*, data_ops and state_ssn module — 60-odd permissions that
 * existed in the database and were granted to roles but had no cell in the
 * grid, so nobody could see or change them.
 *
 * Now both read this file: the sidebar renders it, and Role Management derives
 * its permission matrix from it (see config/permissionTree.js). Adding a page
 * here therefore adds it to the admin matrix automatically.
 *
 * Shape of a node:
 *   { label, icon, to?, end?, defaultOpen?,      — presentation
 *     perm? | anyPerm?,                          — the gate (anyPerm = ANY of)
 *     items? | children? | subChildren? }        — nesting, all equivalent
 *
 * `items` is used at section level, `children` / `subChildren` below it; they
 * differ only in which sidebar component renders them.
 */
import {
  Crown,
  LayoutDashboard, Store, Package,
  BarChart3, History, BookOpen, DatabaseZap, RefreshCw,
  CalendarDays, CalendarClock, CalendarRange, Building2, Rows3, TableProperties, Calculator, Server,
  IndianRupee, TrendingUp, Layers, Settings, Settings2, Warehouse, Layout,
  ShieldCheck, Users,
  UploadCloud, FileSpreadsheet, Database, ArrowRightLeft, Gauge, Plus, ListChecks, FileText, Zap,
  GitCompareArrows, Boxes, Play, Table2, LayoutGrid, LineChart, Activity, Share2,
  SlidersHorizontal, ListOrdered, Map as MapIcon,
  Truck, ClipboardList, PackageSearch, GraduationCap, Scale, ShoppingCart, PackageOpen, Workflow,
  MonitorSmartphone, Palette,
} from 'lucide-react';

export const GROUPS = [
  {
    items: [
      // Home is the landing page for every signed-in user, whatever their role.
      { to: '/', label: 'Home', icon: LayoutDashboard, end: true, perm: 'home:view' },
      // MIS — reporting views for MIS readers, sibling of the two engines rather than inside them.
      // 'Variant Article Data' is its OWN report (SfVarKpiReport): grain is the VARIANT article —
      // ARTICLE_NUMBER, so colour AND size — showing 9 sale windows beside 23 stock locations from
      // the two tables db-scripts/293-294 split apart. Separate permission (db-scripts/291) so an
      // MIS reader can hold this WITHOUT the D-Monthly reports and vice versa; size-level with GM
      // is finer than sfwg_dmart_kpi covers.
      // 'Reports' is the BUILDER and manager. The reports people save there are appended to this
      // group at runtime (see useMisReports below) - they cannot be listed here because they do not
      // exist until the API answers.
      // ONE PERMISSION PER PAGE (db-scripts/389). Until then all thirteen entries below rode the
      // single `sfwg_mis_var_kpi:view`, so Role Management drew ONE row for the whole section and
      // there was no way to hand somebody the TNA Report without also handing them the Allocation
      // run, the report builder and the two masters. Each page now names its own module and keeps
      // its own actions; `sfwg_mis_var_kpi` stays the Variant Article Data page's own code.
      // MIS pages at the TOP level of the menu (02-Dec-2026): the whole app is MIS, so the 'MIS' folder
      // that used to wrap them was one click of nothing. Each page keeps its own permission; the
      // folder's old anyPerm gate was only the union of those.
      ...[
        // Command Center (db-scripts/529): the leadership surface over the whole module, first in
        // the group. Its own permission - holding the analyst pages does not grant it.
        { to: '/sf-mis-command-center', label: 'Command Center', icon: Crown, perm: 'sfwg_mis_ceo:view' },
        // SUB-GROUPED (2026-10-27): twenty-odd flat links read as a wall, so the pages sit in
        // folders by subject. Routes, perms and labels are unchanged - only the nesting is new.
        // Saved reports are appended at runtime into their own 'Saved Reports' folder (Sidebar.jsx).
        { label: 'Report Builders', icon: LayoutGrid, defaultOpen: false, children: [
          { to: '/sf-mis', label: 'Reports', icon: LayoutGrid, perm: 'sfwg_mis_reports:view' },
          // ST-MJ line-item gap counts per store / category (MRST dashboard workbook).
          { to: '/sf-stmj-gap', label: 'ST-MJ Gap Dashboard', icon: LayoutGrid, perm: 'sfwg_mis_stmj_gap:view' },
          // Upload generic articles -> export only those from a report's VW_MIS_* view.
          { to: '/sf-mis-gen-export', label: 'Gen Art Export', icon: UploadCloud, perm: 'sfwg_mis_gen_export:view' },
          // Saved reports over that slice - the Reports card list / builder; each saved one is also a sidebar entry.
          { to: '/sf-mis-inv-reports', label: 'Inventory Reports', icon: LayoutGrid, perm: 'sfwg_mis_inv_reports:view' },
          // Saved reports over the Day Wise Trend - the Inventory Reports card list / builder; each saved one is also a sidebar entry.
          { to: '/sf-mis-day-trend-reports', label: 'Day Wise Trend Reports', icon: LayoutGrid, perm: 'sfwg_mis_day_trend_reports:view' },
          { to: '/sf-mis-var-po-reports', label: 'PO Variant Reports', icon: LayoutGrid, perm: 'sfwg_mis_var_po_reports:view' },
          { to: '/sf-mis-var-po-pend-reports', label: 'PO Pending Reports', icon: LayoutGrid, perm: 'sfwg_mis_var_po_pend_reports:view' },
          { to: '/sf-mis-tna-reports', label: 'TNA Reports', icon: LayoutGrid, perm: 'sfwg_mis_tna_reports:view' },
          { to: '/sf-alloc-reports', label: 'Allocation Reports', icon: LayoutGrid, perm: 'sfwg_mis_alloc_reports:view' },
        ] },
        { label: 'Sale & Stock', icon: LineChart, defaultOpen: false, children: [
          { to: '/sf-mis-variant-article', label: 'Variant Article Data', icon: Package, perm: 'sfwg_mis_var_kpi:view' },
          // Product Master — the article half of the same idea, and the master every MIS number is
          // already enriched from (SILVER.VW_PRODUCT_MASTER, one row per 13-digit article). READ-ONLY:
          // it is a VIEW over SAP, not a workbook, so there is nothing to upload and no delete. It is
          // NOT the uploaded master at /aks/product-master, which is one row per MAJ_CAT and drives
          // the plan engines — two masters, two grains, two modules, exactly like the store pair.
          // Day Wise Sale & Stock Trend - the LAST-30-DAYS workbook shape: one row per store x
          // variant, one block of seven columns per DAY (0001/0006 stock Q+V, then the day's sale
          // Q/V/GM), newest day first. Beside the two trend pages because it answers the same
          // question at the variant grain they answer at the group's.
          { to: '/sf-mis-day-trend', label: 'Day Wise Trend', icon: CalendarRange, perm: 'sfwg_mis_day_trend:view' },
          // The two TREND tabs. Same facts as everything else in this group, read along the TIME
          // axis instead of as nine windows anchored on one date: the range chopped into day /
          // week / month / quarter / year buckets, shown pivoted (a column per bucket) or
          // unpivoted (a row per bucket), and exportable in whichever shape is on screen.
          { to: '/sf-mis-sale-trend', label: 'Sale Trend', icon: LineChart, perm: 'sfwg_mis_sale_trend:view' },
          // MAJCAT Month MIS - fixed: last 18 complete months x MAJ_CAT, Sale Q/V, GM, GRC Q/V; Excel download.
          { to: '/sf-mis-majcat-month', label: 'MAJCAT Month MIS', icon: CalendarRange, perm: 'sfwg_mis_majcat_month:view' },
          { to: '/sf-mis-stock-trend', label: 'Stock Trend', icon: Warehouse, perm: 'sfwg_mis_stock_trend:view' },
          { to: '/sf-bin-report', label: 'Bin Wise', icon: Boxes, perm: 'sfwg_mis_bin:view' },
          // Disp vs Sale - the gap of BGT display (approved TRF IN) to auto display (auto fix x density) and
          // of BGT sale to auto sale, per store x MAJ_CAT x month off Auto Sale Live. Own permission (db-scripts/509).
          { to: '/sf-mis-disp-vs-sale', label: 'Disp vs Sale', icon: Scale, perm: 'sfwg_mis_disp_sale:view' },
        ] },
        { label: 'Inventory', icon: Warehouse, defaultOpen: false, children: [
          { to: '/sf-mis-vert-inventory-article', label: 'Vertical Inventory (Article)', icon: Rows3, perm: 'sfwg_mis_vert_inv_art:view' },
          // The same slice as charts (by ST_TYP / SEG / DIV / SRC, top plants and MJs, negatives, trend).
          { to: '/sf-mis-inv-dashboard', label: 'Inventory Dashboard', icon: LayoutDashboard, perm: 'sfwg_mis_inv_dash:view' },
        ] },
        { label: 'Purchase & Supply', icon: ShoppingCart, defaultOpen: false, children: [
          // PO Variant Article - BRONZE.ST_VAR_PO (db-scripts/515): purchase orders per site x variant, TD / LW / MTD /
          // YTD on the PO date plus the open book. Its OWN tab and its own permission, deliberately not a block of the
          // page above; PO Variant Reports are the saved definitions over it.
          { to: '/sf-mis-var-po', label: 'PO Variant Article', icon: ShoppingCart, perm: 'sfwg_mis_var_po:view' },
          { to: '/sf-mis-var-po-pend', label: 'Variant Article PO Pending', icon: PackageOpen, perm: 'sfwg_mis_var_po_pend:view' },
          // TNA Report - BRONZE.SRM_TNA_REPORT, the SRM portal's Time-and-Action extract: one row
          // per pending PO line, one block of columns per production STAGE. The Day Wise Trend's
          // shape with stages on the second axis instead of days, so it sits beside it.
          { to: '/sf-mis-tna', label: 'TNA Report', icon: ClipboardList, perm: 'sfwg_mis_tna:view' },
          // SCM Report - the seven supply-chain views db-scripts/387 publishes in SILVER: scanning
          // per hours, HU clearance, the PRD outstanding list, inbound stock in transit, the
          // Wazirpur dispatch register, V01 storage-type stock and picking vs pending. The SCM
          // team's own workbooks, reproduced in SQL over live SAP data.
          //
          // ONE ROW, SEVEN REPORTS, and for the same reason Allocation is one row for three grains:
          // they are the same page with a different view behind it - the columns, the tick-lists and
          // the date control are all read off whichever one is picked - and seven links to the same
          // path would all light up as the active route. They are NOT saved MIS reports either: a
          // report is dimensions x sale WINDOWS over the day-wise facts, and none of these seven has
          // a window or an article in it.
          { to: '/sf-mis-scm', label: 'SCM Report', icon: PackageSearch, perm: 'sfwg_mis_scm:view' },
        ] },
        { label: 'Plans', icon: Layers, defaultOpen: false, children: [
          // Plan Live 360 — moved here from AKASH SIR MODULE > Planning. It reads all four
          // monthly plans (Sale, Space, Transfer In, Purchase) on one key and writes none of
          // them, which is a reporting surface, not a planning step — so it belongs beside the
          // MIS reports rather than among the engines that produce the plans. The ROUTE is
          // unchanged (/aks/plan-live-360), so bookmarks and RBAC are untouched, and it keeps
          // its OWN permission (db-scripts/356) instead of the group's: holding the four
          // separate view rights does not imply the right to the combined surface, and an MIS
          // reader with sfwg_mis_var_kpi:view alone does not get it either. aks_plan360:view is
          // added to the group's anyPerm so whoever holds only that still sees the MIS group.
          { to: '/aks/plan-live-360', label: 'Plan Live 360', icon: Layers, perm: 'aks_plan360:view' },
          // Plan Store Live (db-scripts/505): the LIVE sale / Fixture Core / TRF / purchase per store x MAJ_CAT x month,
          // AKS_GOLD.VW_PLAN_STORE_LIVE, rebuilt by its Sync button. Same permission as Plan Live 360.
          { to: '/aks/plan-store-live', label: 'Plan Store Live', icon: Layers, perm: 'aks_plan_store_live:view' },
          // Day Wise Festival Split · ST-MJ (30-Nov-2026): the V2Pulse report PLN_FEST_SPLIT (MERCH › FESTIVAL PLAN),
          // read as is from PULSE.PLN_FEST_SPLIT. Same permission as the other two plan pages.
          { to: '/mis/fest-split', label: 'Day Wise Festival Split', icon: CalendarRange, perm: 'sfwg_mis_fest_split:view' },
        ] },
        { label: 'Allocation', icon: Truck, defaultOpen: false, children: [
          // The ARS allocation run, one session at a time. Its own tab rather than a saved report
          // because a run is a single decision, not a date range - the builder has nowhere to put
          // a report with no window.
          // ONE ENTRY, THREE GRAINS. The run publishes the same gap at store x variant, store x gen
          // article x colour and store x major category, and the page switches between them with
          // tabs (?level=var_art | gen_clr | maj_cat). They are not three nav items because they
          // are one report zoomed, sharing the session, the filters and the export - and because
          // three links to the same path would all light up as the active route.
          { to: '/sf-alloc-report', label: 'Allocation', icon: Truck, perm: 'sfwg_mis_alloc:view' },
          // ARS Store x Gen x Colour (03-Dec-2026) - BRONZE.ARS_ST_GEN_CLR, the raw ARS extract with
          // its own column names, on the latest session loaded. Asked for as its own entry, so it is
          // the Allocation page locked to that grain at its own path (no shared active route).
          { to: '/sf-alloc-gen-clr', label: 'ARS Gen × Colour', icon: Palette, perm: 'sfwg_mis_alloc_gen_clr:view' },
          // The 27 gap workbooks over the same run — its own nav item and not a tab of the page
          // above, because it answers a different question. That page is "what did the run decide";
          // this one is "which of the 27 things we check went wrong today", and it opens on a
          // ranked list rather than on a grid. Same permission: same subject, different zoom.
          { to: '/sf-alloc-gap', label: 'Allocation Gaps', icon: FileSpreadsheet,
            perm: 'sfwg_mis_alloc_gap:view' },
        ] },
        { label: 'Masters & Admin', icon: Database, defaultOpen: false, children: [
          // Store Master — the SAME page AKASH SIR MODULE mounts at /aks/store-master, because
          // every MIS number is sliced by store attributes and crossing into another module to look
          // one up was pure friction. It is NOT the same data and no longer the same columns: it
          // reads and writes AKS_SILVER.SLV_MIS_STORE_MASTER, the MIS team's own 24-column workbook
          // (ST-MASTER.xlsx sheet ST, db-scripts/377), through the 'mis-store-master' slug and this
          // permission. Nothing here reaches the planning master, in either direction.
          { to: '/sf-mis-store-master', label: 'Store Master', icon: Store, perm: 'sfwg_mis_store_master:view' },
          { to: '/sf-mis-product-master', label: 'Product Master', icon: Package, perm: 'sfwg_mis_prod_master:view' },
          { to: '/sf-mis-lineage', label: 'Dependencies', icon: Database, perm: 'sfwg_mis_lineage:view' },
          { to: '/sf-mis-monitor', label: 'Monitor', icon: Activity, perm: 'sfwg_mis_monitor:view' },
        ] },
      ],
      { to: '/sf-dump-scheduler',      label: 'Dump Scheduler',      icon: CalendarClock,
        perm: 'dump_sched:view' },
    ],
  },
  {
    // ONE PERMISSION PER PAGE (03-Dec-2026, ml-engine/scripts/rbac_page_actions.py): every page in
    // this tree names its own module, so Role Management can grant any one page - and every action
    // on it - without its siblings. The section shows when ANY of its pages can be opened.
    label: 'Admin', icon: ShieldCheck, anyPerm: ['admin_users:view', 'admin_roles:view', 'admin_sessions:view'], defaultOpen: false,
    items: [
      { to: '/admin/users', label: 'User Management', icon: Users,       perm: 'admin_users:view' },
      { to: '/admin/roles', label: 'Role Management', icon: ShieldCheck, perm: 'admin_roles:view' },
      { to: '/admin/sessions', label: 'Sessions', icon: MonitorSmartphone, perm: 'admin_sessions:view' },
    ],
  },
];

/**
 * Every routable page in the tree, in menu order, each with the full chain of
 * gates that must pass before it is reachable.
 *
 * Welcome uses this to pick a landing page for a user who has no dashboard
 * access. It used to consult a hand-written list of eleven LIVE pages, so a
 * user whose only grant was a mirror page (aks_pm_saved:view, say) matched
 * nothing and was shown "No Access" despite having a page they could open.
 * Deriving it here means a page added to the menu is a landing candidate
 * automatically — the same reason Role Management reads this file.
 *
 * Ancestor gates are ANDed in: a leaf inside a section the user cannot see is
 * not somewhere we may send them.
 */
export function flattenNavPages(groups = GROUPS) {
  const out = [];
  const walk = (nodes, gates) => {
    for (const node of nodes || []) {
      const own = [];
      if (node.perm)    own.push({ any: [node.perm] });
      if (node.anyPerm) own.push({ any: node.anyPerm });
      const chain = gates.concat(own);
      // '/' is Home, which is where the caller already is — never a target.
      if (node.to && node.to !== '/') out.push({ to: node.to, gates: chain });
      walk(node.items || node.children || node.subChildren, chain);
    }
  };
  walk(groups, []);
  return out;
}

/** First page in menu order that `has(perm)` says the user can actually open. */
export function firstAccessiblePage(has, groups = GROUPS) {
  const page = flattenNavPages(groups)
    .find(p => p.gates.every(g => g.any.some(perm => has(perm))));
  return page ? page.to : null;
}

export default GROUPS;
