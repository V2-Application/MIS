import React, { useState, useRef, useCallback, useEffect, lazy, Suspense } from 'react';
import { Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { recordVisit } from './lib/recentPages';
import CommandPalette from './components/CommandPalette';
import HudToaster from './components/hud/HudToaster';
/* Both imported EAGERLY, not lazily. They have to work in the situation where a
   lazy chunk is the thing that failed, and together they are a couple of KB. */
import ErrorBoundary from './components/ErrorBoundary';
import NotFound from './pages/NotFound';
import { AuthProvider } from './contexts/AuthContext';
import { ThemeProvider } from './contexts/ThemeContext';
import { useTheme } from './contexts/useTheme';
import ProtectedRoute from './components/ProtectedRoute';
import HomeRoute from './components/HomeRoute';
import Sidebar from './components/Sidebar';
import Header from './components/Header';
import PageLoader from './components/shell/PageLoader';
import usePageEnter from './components/shell/usePageEnter';
import { armShellSound } from './components/shell/shellSound';
// three.js is ~150 kB of decoration. Loading it lazily keeps it out of the
// initial bundle entirely; it is only ever mounted in dark mode.
const ThreeBackground = lazy(() => import('./components/ThreeBackground'));
// V2Pulse module: one lazy chunk, registered unless VITE_FEATURE_V2PULSE=false (modules/v2pulse/nav.js).
import { V2PULSE_ON } from './modules/v2pulse/nav';
const V2PulseModule = lazy(() => import('./modules/v2pulse'));
import Login from './pages/Login';
import Unauthorized from './pages/Unauthorized';
const SfCommandCenter = lazy(() => import('./pages/SfCommandCenter'));
const SfBinReport = lazy(() => import('./pages/SfBinReport'));
const SfMisProductMaster = lazy(() => import('./pages/SfMisProductMaster'));
const SfVertInvArt = lazy(() => import('./pages/SfVertInvArt'));
const SfInvDashboard = lazy(() => import('./pages/SfInvDashboard'));
const SfInvReportManager = lazy(() => import('./pages/SfInvReports').then(m => ({ default: m.SfInvReportManager })));
const SfInvReportView = lazy(() => import('./pages/SfInvReports').then(m => ({ default: m.SfInvReportView })));
const SfMisDayTrend = lazy(() => import('./pages/SfMisDayTrend'));
const SfDayTrendReportManager = lazy(() => import('./pages/SfDayTrendReports').then(m => ({ default: m.SfDayTrendReportManager })));
const SfDayTrendReportView = lazy(() => import('./pages/SfDayTrendReports').then(m => ({ default: m.SfDayTrendReportView })));
const SfTnaReportManager = lazy(() => import('./pages/SfTnaReports').then(m => ({ default: m.SfTnaReportManager })));
const SfTnaReportView = lazy(() => import('./pages/SfTnaReports').then(m => ({ default: m.SfTnaReportView })));
const SfTnaReport = lazy(() => import('./pages/SfTnaReport'));
const SfVarPo = lazy(() => import('./pages/SfVarPo'));
const SfVarPoReportManager = lazy(() => import('./pages/SfVarPoReports').then(m => ({ default: m.SfVarPoReportManager })));
const SfVarPoReportView = lazy(() => import('./pages/SfVarPoReports').then(m => ({ default: m.SfVarPoReportView })));
const SfVarPoPend = lazy(() => import('./pages/SfVarPoPend'));
const SfVarPoPendReportManager = lazy(() => import('./pages/SfVarPoPendReports').then(m => ({ default: m.SfVarPoPendReportManager })));
const SfVarPoPendReportView = lazy(() => import('./pages/SfVarPoPendReports').then(m => ({ default: m.SfVarPoPendReportView })));
const SfAllocReportManager = lazy(() => import('./pages/SfAllocReports').then(m => ({ default: m.SfAllocReportManager })));
const SfAllocReportView = lazy(() => import('./pages/SfAllocReports').then(m => ({ default: m.SfAllocReportView })));
const SfScmReport = lazy(() => import('./pages/SfScmReport'));
const MisDispVsSale = lazy(() => import('./pages/MisDispVsSale'));
const MisFestSplit = lazy(() => import('./pages/MisFestSplit'));
const SfAllocGapReport = lazy(() => import('./pages/SfAllocGapReport'));
const SfStMjGap = lazy(() => import('./pages/SfStMjGap'));
import ResetPassword from './pages/ResetPassword';
import { toCss } from './lib/uiZoom';
import { PageModalProvider } from './lib/pageModal';
// Ask - the mobile / PWA app (/m). Its own full-screen layout, outside the desktop shell.
const MobileAsk = lazy(() => import('./pages/MobileAsk'));
const InstallApp = lazy(() => import('./pages/InstallApp'));

/** Shown while a route chunk is in flight: the V2 bag mark with a soft shimmer and
 *  "Opening page…" (static when motion is off). PageLoader carries role="status" itself. */
function RouteFallback() {
  return (
    <div className="flex h-full min-h-[240px] w-full items-center justify-center">
      <PageLoader />
    </div>
  );
}

// ── Route code-splitting ────────────────────────────────────────────────
// Every page below is fetched on first navigation rather than up front. This
// is what takes the initial bundle from ~4.7 MB down to the shell alone; the
// <Suspense> boundary around <Routes> renders the fallback while a chunk is
// in flight. Login / Unauthorized / ResetPassword stay eager because they
// render outside that boundary.
const SfVarKpiReport = lazy(() => import('./pages/SfVarKpiReport'));
const SfAllocReport = lazy(() => import('./pages/SfAllocReport'));
const GenArtExport = lazy(() => import('./pages/GenArtExport'));
const VariantArtExport = lazy(() => import('./pages/VariantArtExport'));
const SfMisReportManager = lazy(() => import('./pages/SfMisReports').then(m => ({ default: m.SfMisReportManager })));
const SfMisReportView = lazy(() => import('./pages/SfMisReports').then(m => ({ default: m.SfMisReportView })));
const SfMisSaleTrend = lazy(() => import('./pages/SfMisTrend').then(m => ({ default: m.SfMisSaleTrend })));
const SfMisStockTrend = lazy(() => import('./pages/SfMisTrend').then(m => ({ default: m.SfMisStockTrend })));
const SfMisMajcatMonth = lazy(() => import('./pages/SfMisMajcatMonth'));
const UserManagement = lazy(() => import('./pages/admin/UserManagement'));
const RoleManagement = lazy(() => import('./pages/admin/RoleManagement'));
const SessionManagement = lazy(() => import('./pages/admin/SessionManagement'));
const Welcome = lazy(() => import('./pages/Welcome'));
const DumpScheduler = lazy(() => import('./pages/DumpScheduler'));
const ReportSnapshots = lazy(() => import('./pages/ReportSnapshots'));
const CustomReportBuilder = lazy(() => import('./pages/CustomReportBuilder'));
// Command HUD design-system showcase (Phase 2). Any signed-in user: it shows no business data.
const DesignSystem = lazy(() => import('./pages/DesignSystem'));
const Aks = {
  // Plan Live 360 / Plan Store Live: read-only views over the four monthly plans, shown in MIS.
  AksPlanLive360: lazy(() => import('./pages/MisPlanPages').then(m => ({ default: m.MisPlanLive360 }))),
  AksPlanStoreLive: lazy(() => import('./pages/PlanStoreLive')),
  // The MIS team's own 24-column store master (AKS_SILVER.SLV_MIS_STORE_MASTER).
  MisStoreMaster: lazy(() => import('./pages/MisPlanPages').then(m => ({ default: m.MisStoreMaster }))),
};

const SIDEBAR_MIN = 180;
const SIDEBAR_MAX = 400;
const SIDEBAR_COLLAPSED_W = 56;

/** Every page route of the signed-in app. Rendered by AppLayout, and also inside the page pop-up
 *  (lib/pageModal.jsx) so a card can show a page without leaving the current one. */
function MainRoutes() {
  return (
          <Routes>
              <Route path='/'                         element={<HomeRoute><Welcome /></HomeRoute>} />
              <Route path='/sf-dump-scheduler'        element={<ProtectedRoute perm='dump_sched:view'><DumpScheduler /></ProtectedRoute>} />
              <Route path='/report-snapshots'         element={<ProtectedRoute perm='report_snap:view'><ReportSnapshots /></ProtectedRoute>} />
              <Route path='/custom-reports'           element={<ProtectedRoute perm='custom_report:view'><CustomReportBuilder /></ProtectedRoute>} />
              {/* Snowflake > MIS. The grain is the VARIANT article (ARTICLE_NUMBER — colour AND
                  size). Reads the SALE and STOCK variant tables (db-scripts/293-294) joined on a
                  union base, so sale and stock sit on one row. Its own permission because
                  size-level with GM is finer than what sfwg_dmart_kpi signed off on (db-scripts/291). */}
              <Route path='/sf-mis-variant-article'   element={<ProtectedRoute perm='sfwg_mis_var_kpi:view'><SfVarKpiReport /></ProtectedRoute>} />
              {/* The MIS report BUILDER and the saved reports it produces. One generic view serves
                  every saved report - the slug picks the definition, so a new report needs no route. */}
              <Route path='/sf-mis'         element={<ProtectedRoute perm='sfwg_mis_reports:view'><SfMisReportManager /></ProtectedRoute>} />
              {/* ST-MJ line-item GAP dashboard - the MRST dashboard workbook, off the ST-MJ engine. */}
              <Route path='/sf-stmj-gap'    element={<ProtectedRoute perm='sfwg_mis_stmj_gap:view'><SfStMjGap /></ProtectedRoute>} />
              <Route path='/gen-art-export' element={<ProtectedRoute perm='sfwg_mis_gen_export:view'><GenArtExport /></ProtectedRoute>} />
              {/* 18-Dec-2026: the old view-based Gen Art Export page was replaced by /gen-art-export. */}
              <Route path='/sf-mis-gen-export' element={<Navigate to='/gen-art-export' replace />} />
              <Route path='/variant-art-export' element={<ProtectedRoute perm='sfwg_mis_var_export:view'><VariantArtExport /></ProtectedRoute>} />
              <Route path='/sf-mis/:slug'   element={<ProtectedRoute perm='sfwg_mis_reports:view'><SfMisReportView /></ProtectedRoute>} />
              {/* The MODULE MONITOR. Same permission as the reports it guards, deliberately: anyone
                  who can read an MIS number must be able to see how much of it is actually loaded,
                  and a separate permission would let the two come apart. */}
              {/* MIS Monitor + Dependencies were folded into Home (14-Dec-2026); old bookmarks land there. */}
              <Route path='/sf-mis-monitor' element={<Navigate to='/' replace />} />
              <Route path='/sf-mis-command-center' element={<ProtectedRoute perm='sfwg_mis_ceo:view'><SfCommandCenter /></ProtectedRoute>} />
              <Route path='/sf-mis-lineage' element={<Navigate to='/' replace />} />
              {/* Sale / Stock TREND — the same day-wise facts read along the time axis, in either
                  layout. Same permission as the reports: it is the same data, differently shaped. */}
              <Route path='/sf-mis-sale-trend' element={<ProtectedRoute perm='sfwg_mis_sale_trend:view'><SfMisSaleTrend /></ProtectedRoute>} />
              <Route path='/sf-mis-majcat-month' element={<ProtectedRoute perm='sfwg_mis_majcat_month:view'><SfMisMajcatMonth /></ProtectedRoute>} />
              <Route path='/sf-mis-stock-trend' element={<ProtectedRoute perm='sfwg_mis_stock_trend:view'><SfMisStockTrend /></ProtectedRoute>} />
              <Route path='/sf-bin-report' element={<ProtectedRoute perm='sfwg_mis_bin:view'><SfBinReport /></ProtectedRoute>} />
              {/* The ARS allocation run at all three of its grains — ?level=var_art (store x
                  variant), gen_clr (store x gen article x colour) or maj_cat (store x major
                  category), absent = var_art. One route because it is one report zoomed: same
                  session, same filters, same export, and the level in the query string so a link
                  to a particular grain is a link. Same MIS permission as the rest of the group: it
                  is another read of the same warehouse, and gating it separately would mean a
                  second permission nobody has been granted. */}
              <Route path='/sf-alloc-report' element={<ProtectedRoute perm='sfwg_mis_alloc:view'><SfAllocReport /></ProtectedRoute>} />
              {/* ARS Gen × Colour - BRONZE.ARS_ST_GEN_CLR as loaded, latest session first. The same page
                  locked to that one grain (sf_ars_alloc.py ARS_GEN_CLR), its own Allocation nav entry. */}
              <Route path='/sf-alloc-gen-clr' element={<ProtectedRoute perm='sfwg_mis_alloc_gen_clr:view'><SfAllocReport fixedLevel='ars_gen_clr' title='ARS Store × Gen × Colour' /></ProtectedRoute>} />
              {/* The 27 gap workbooks over the SAME run the grid above reads, behind the SAME
                  permission. Deliberately not its own: it is the identical subject at a different
                  zoom — anyone who may see what the run decided may see what it left behind — and a
                  second permission would mean a db-script and a Role Management pass before the
                  page could be opened by the people it was built for. */}
              <Route path='/sf-alloc-gap' element={<ProtectedRoute perm='sfwg_mis_alloc_gap:view'><SfAllocGapReport /></ProtectedRoute>} />
              {/* Store Master, a second time. The SAME component the AKASH module mounts at
                  /aks/store-master — same grid, same filters, same export — because every MIS
                  number is sliced by store attributes and sending a reader into another module to
                  look one up is the whole friction this removes. NOT the same columns: the MIS
                  master is the MIS team's own 24-column workbook (db-scripts/377), where the AKASH
                  grid's 31 would match six.
                  variant='mis', not 'aks': it reads and WRITES AKS_SILVER.SLV_MIS_STORE_MASTER
                  through the 'mis-store-master' slug, so an MIS reader needs
                  nothing from the AKASH grants. It carries a full uploader — this is the MIS
                  module's OWN store master, a separate table from the planning master, and the two
                  are allowed to differ. The planning master keeps its single uploader at
                  /aks/store-master behind aks_md_store:view, which is what stops an MIS file from
                  moving a plan. Until 2026-09-10 this page was read-only, over a view.
                  ONE permission, matching the server exactly. anyPerm with aks_md_store would let an
                  AKASH-only user open a page whose every request the API then refuses. */}
              <Route path='/sf-mis-store-master' element={<ProtectedRoute perm='sfwg_mis_store_master:view'><Aks.MisStoreMaster /></ProtectedRoute>} />
              {/* Product Master, beside the Store Master and for the same reason: every MIS number
                  is sliced by article attributes too. READ-ONLY, and not by policy — it is a view
                  over SAP (SILVER.VW_PRODUCT_MASTER), the master this module already enriches every
                  report from, so there is no file to upload and no delete to guard. Its own page
                  rather than the AKASH master grid: that grid is built around an uploaded table's
                  Bronze/Silver pair, and this object has neither. NOT AKS_SILVER.SLV_DIM_PRODUCT,
                  the uploaded CATEGORY master at /aks/product-master. Same MIS permission as the
                  rest of the group — another read of the same warehouse. */}
              <Route path='/sf-mis-product-master' element={<ProtectedRoute perm='sfwg_mis_prod_master:view'><SfMisProductMaster /></ProtectedRoute>} />
              <Route path='/sf-mis-vert-inventory-article' element={<ProtectedRoute perm='sfwg_mis_vert_inv_art:view'><SfVertInvArt /></ProtectedRoute>} />
              <Route path='/sf-mis-inv-dashboard' element={<ProtectedRoute perm='sfwg_mis_inv_dash:view'><SfInvDashboard /></ProtectedRoute>} />
              <Route path='/sf-mis-inv-reports' element={<ProtectedRoute perm='sfwg_mis_inv_reports:view'><SfInvReportManager /></ProtectedRoute>} />
              <Route path='/sf-mis-inv-reports/:slug' element={<ProtectedRoute perm='sfwg_mis_inv_reports:view'><SfInvReportView /></ProtectedRoute>} />
              {/* Day Wise Sale & Stock Trend - the LAST-30-DAYS workbook: one row per store x
                  variant, seven columns per DAY. Its own page rather than a saved report because
                  the builder models dimensions x sale WINDOWS and this is days side by side.
                  Same MIS permission as the rest of the group. */}
              <Route path='/sf-mis-day-trend' element={<ProtectedRoute perm='sfwg_mis_day_trend:view'><SfMisDayTrend /></ProtectedRoute>} />
              <Route path='/sf-mis-day-trend-reports' element={<ProtectedRoute perm='sfwg_mis_day_trend_reports:view'><SfDayTrendReportManager /></ProtectedRoute>} />
              <Route path='/sf-mis-day-trend-reports/:slug' element={<ProtectedRoute perm='sfwg_mis_day_trend_reports:view'><SfDayTrendReportView /></ProtectedRoute>} />
              {/* TNA Report - BRONZE.SRM_TNA_REPORT, the SRM portal's Time-and-Action extract: one
                  row per pending PO line, one block of columns per production STAGE. The day-wise
                  trend's shape with stages on the second axis instead of days. Same MIS permission
                  as the rest of the group - another read of the same warehouse. */}
              <Route path='/sf-mis-tna' element={<ProtectedRoute perm='sfwg_mis_tna:view'><SfTnaReport /></ProtectedRoute>} />
              {/* TNA REPORTS - saved definitions over the TNA Report page (ml-engine sf_tna_report.py);
                  opening one is that page started on the definition. */}
              <Route path='/sf-mis-tna-reports' element={<ProtectedRoute perm='sfwg_mis_tna_reports:view'><SfTnaReportManager /></ProtectedRoute>} />
              <Route path='/sf-mis-tna-reports/:slug' element={<ProtectedRoute perm='sfwg_mis_tna_reports:view'><SfTnaReportView /></ProtectedRoute>} />
              {/* PO VARIANT ARTICLE - its own tab over BRONZE.ST_VAR_PO (db-scripts/515, ml-engine
                  sf_var_po.py), mixed into neither the Variant Article page nor the MIS builder; and
                  its saved reports (sf_var_po_report.py), each opened as that page. */}
              <Route path='/sf-mis-var-po' element={<ProtectedRoute perm='sfwg_mis_var_po:view'><SfVarPo /></ProtectedRoute>} />
              <Route path='/sf-mis-var-po-reports' element={<ProtectedRoute perm='sfwg_mis_var_po_reports:view'><SfVarPoReportManager /></ProtectedRoute>} />
              <Route path='/sf-mis-var-po-reports/:slug' element={<ProtectedRoute perm='sfwg_mis_var_po_reports:view'><SfVarPoReportView /></ProtectedRoute>} />
              <Route path='/sf-mis-var-po-pend' element={<ProtectedRoute perm='sfwg_mis_var_po_pend:view'><SfVarPoPend /></ProtectedRoute>} />
              <Route path='/sf-mis-var-po-pend-reports' element={<ProtectedRoute perm='sfwg_mis_var_po_pend_reports:view'><SfVarPoPendReportManager /></ProtectedRoute>} />
              <Route path='/sf-mis-var-po-pend-reports/:slug' element={<ProtectedRoute perm='sfwg_mis_var_po_pend_reports:view'><SfVarPoPendReportView /></ProtectedRoute>} />
              <Route path='/sf-alloc-reports' element={<ProtectedRoute perm='sfwg_mis_alloc_reports:view'><SfAllocReportManager /></ProtectedRoute>} />
              <Route path='/sf-alloc-reports/:slug' element={<ProtectedRoute perm='sfwg_mis_alloc_reports:view'><SfAllocReportView /></ProtectedRoute>} />
              {/* SCM REPORT - the seven supply-chain views db-scripts/387 publishes in SILVER
                  (scanning per hours, HU clearance, PRD, inbound in-transit, the Wazirpur dispatch
                  register, V01 stock, picking vs pending). ONE route with the report chosen on the
                  page rather than seven: the views are the same shape and differ only in a column
                  catalogue, which ml-engine publishes. Same MIS permission as the rest of the group -
                  another read of the same warehouse, and no uploader, since these are views over SAP
                  with no file behind them. */}
              <Route path='/sf-mis-scm' element={<ProtectedRoute perm='sfwg_mis_scm:view'><SfScmReport /></ProtectedRoute>} />
              {/* DISP VS SALE - BGT vs auto display and BGT vs auto sale gap (db-scripts/509) */}
              <Route path='/sf-mis-disp-vs-sale' element={<ProtectedRoute perm='sfwg_mis_disp_sale:view'><MisDispVsSale /></ProtectedRoute>} />
              <Route path='/admin/users'              element={<ProtectedRoute perm='admin_users:view'><UserManagement /></ProtectedRoute>} />
              <Route path='/admin/roles'              element={<ProtectedRoute perm='admin_roles:view'><RoleManagement /></ProtectedRoute>} />
              {/* Who is signed in, where - V2Pulse's Access console > Sessions, for MIS. Sign out needs admin:manage (server-checked). */}
              <Route path='/admin/sessions'           element={<ProtectedRoute perm='admin_sessions:view'><SessionManagement /></ProtectedRoute>} />
              <Route path='/aks/plan-live-360'          element={<ProtectedRoute perm='aks_plan360:view'><Aks.AksPlanLive360 /></ProtectedRoute>} />
              <Route path='/aks/plan-store-live'        element={<ProtectedRoute perm='aks_plan_store_live:view'><Aks.AksPlanStoreLive /></ProtectedRoute>} />
              {/* DAY WISE FESTIVAL SPLIT - V2Pulse PLN_FEST_SPLIT (PULSE.PLN_FEST_SPLIT), Plans folder permission */}
              <Route path='/mis/fest-split'             element={<ProtectedRoute perm='sfwg_mis_fest_split:view'><MisFestSplit /></ProtectedRoute>} />
              {/* CATCH-ALL, and it must stay LAST. Without it an unmatched path rendered an
                  empty <main> inside a working shell: no message, nothing to click, and
                  indistinguishable from a render crash. */}
              {V2PULSE_ON && <Route path='/v2pulse/*' element={<ProtectedRoute perm='v2pulse:view'><V2PulseModule /></ProtectedRoute>} />}
              <Route path='/design-system' element={<ProtectedRoute><DesignSystem /></ProtectedRoute>} />
              <Route path='*' element={<NotFound />} />
            </Routes>
  );
}

function AppLayout() {
  // Drives the page ErrorBoundary's resetKey - see below.
  const { pathname } = useLocation();
  useEffect(() => { recordVisit(pathname); }, [pathname]);
  // Page enter (slide + fade + blur, CSS only) and the optional route whoosh.
  const pageRef = useRef(null);
  usePageEnter(pageRef, pathname);
  // Sounds stay silent until a click / key - and only if the viewer turned them on.
  useEffect(() => armShellSound(), []);
  const { theme } = useTheme();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    // Tablet (md–lg): always icon-only; desktop: use saved preference
    if (typeof window !== 'undefined' && window.innerWidth >= 768 && window.innerWidth < 1024) return true;
    return localStorage.getItem('sidebar-collapsed') === 'true';
  });
  const [sidebarWidth, setSidebarWidth] = useState(() => {
    const saved = parseInt(localStorage.getItem('sidebar-width'));
    return (saved >= SIDEBAR_MIN && saved <= SIDEBAR_MAX) ? saved : 224;
  });
  const dragging = useRef(false);
  const dragStartX = useRef(0);
  const dragStartW = useRef(0);

  // Auto-manage sidebar based on screen size
  useEffect(() => {
    const handleResize = () => {
      const w = window.innerWidth;
      if (w < 768) {
        // Mobile: overlay mode — close overlay if open
        setSidebarOpen(false);
      } else if (w >= 768 && w < 1024) {
        // Tablet: always collapsed icon sidebar
        setSidebarOpen(false);
        setSidebarCollapsed(true);
      } else {
        // PC / Big screen: restore user preference
        setSidebarCollapsed(localStorage.getItem('sidebar-collapsed') === 'true');
      }
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  const onResizerMouseDown = useCallback((e) => {
    if (sidebarCollapsed) return;
    dragging.current = true;
    dragStartX.current = e.clientX;
    dragStartW.current = sidebarWidth;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  }, [sidebarCollapsed, sidebarWidth]);

  useEffect(() => {
    const onMouseMove = (e) => {
      if (!dragging.current) return;
      const delta = toCss(e.clientX - dragStartX.current);
      const newW = Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, dragStartW.current + delta));
      setSidebarWidth(newW);
    };
    const onMouseUp = () => {
      if (!dragging.current) return;
      dragging.current = false;
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      setSidebarWidth(w => { localStorage.setItem('sidebar-width', w); return w; });
    };
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
    return () => { window.removeEventListener('mousemove', onMouseMove); window.removeEventListener('mouseup', onMouseUp); };
  }, []);

  const effectiveWidth = sidebarCollapsed ? SIDEBAR_COLLAPSED_W : sidebarWidth;

  return (
    <PageModalProvider routes={MainRoutes}>
    <div className="flex h-screen overflow-hidden bg-base transition-colors">

      {/* Ambient animated backdrop — dark mode only, sits behind everything.
          Gated on the theme here (not just inside the component) so the three.js
          chunk is never even fetched while the user is in light mode. */}
      {/* V2 Retail fashion theme (30-Nov-2026): the neon particle field is retired - a fashion
          brand reads clean. Kept behind VITE_AMBIENT=1 for anyone who wants it back. */}
      {theme === 'dark' && import.meta.env.VITE_AMBIENT === '1' && (
        <Suspense fallback={null}><ThreeBackground /></Suspense>
      )}

      {/* Mobile overlay backdrop */}
      {sidebarOpen && (
        <div
          className="fixed inset-0 z-[65] bg-black/50 md:hidden"
          onClick={() => setSidebarOpen(false)}
        />
      )}

      {/* Sidebar — fixed overlay on mobile, sticky viewport-height on desktop */}
      <div
        style={{ width: effectiveWidth }}
        className={`
          fixed inset-y-0 left-0 z-[70] transition-transform duration-200 ease-in-out shrink-0
          md:sticky md:top-0 md:h-screen md:z-auto md:translate-x-0
          ${sidebarOpen ? 'translate-x-0' : '-translate-x-full'}
        `}
      >
        <Sidebar
          onClose={() => setSidebarOpen(false)}
          collapsed={sidebarCollapsed}
          onToggle={() => setSidebarCollapsed(v => { localStorage.setItem('sidebar-collapsed', !v); return !v; })}
          width={effectiveWidth}
        />
      </div>

      {/* Resize handle — only on PC+, only when expanded */}
      {!sidebarCollapsed && (
        <div
          onMouseDown={onResizerMouseDown}
          className="ck-resizer hidden lg:flex items-center justify-center w-2 -ml-1 shrink-0 cursor-col-resize group relative z-20 bg-transparent"
          title="Drag to resize sidebar"
        >
          <div className="relative h-8 w-[3px] rounded-full bg-brand/70 opacity-0 group-hover:opacity-100 transition-opacity duration-fast" />
        </div>
      )}

      {/* Main area */}
      <div className="flex-1 flex flex-col min-w-0">

        {/* Top bar — logo/menu on mobile, title + theme toggle on desktop */}
        <Header onMenuClick={() => setSidebarOpen(true)} />
        {/* Ctrl+K / ⌘K — jump to any page from anywhere. */}
        <CommandPalette />

        {/* Page content — tight padding so tables fill window edge-to-edge */}
        <main className="app-main flex-1 min-h-0 relative overflow-hidden">
          <div className="absolute inset-0 overflow-hidden p-3 md:p-4 flex flex-col">
          <div ref={pageRef} className="flex-1 min-h-0 flex flex-col overflow-y-auto">
          {/* PAGE boundary. Inside <main>, so a page that throws leaves the sidebar and
              header usable and you can navigate away. resetKey is the pathname: without
              it the boundary latches and every subsequent page looks broken too. */}
          <ErrorBoundary label="this page" resetKey={pathname}>
          <Suspense fallback={<RouteFallback />}>
          <MainRoutes />
          </Suspense>
          </ErrorBoundary>
          </div>
          </div>
        </main>
      </div>

      {/* Toaster renders outside .app-main, so the CSS remap can't reach it. It reads the
          design tokens straight off :root instead, which keeps it in step with the theme
          automatically rather than needing a hardcoded palette per mode. */}
      {/* Command HUD toasts (Phase 2): same position, duration and icon colours as before. */}
      <HudToaster />
    </div>
    </PageModalProvider>
  );
}

export default function App() {
  return (
    <ThemeProvider>
    <AuthProvider>
      <Routes>
        <Route path='/login'          element={<Login />} />
        <Route path='/unauthorized'   element={<Unauthorized />} />
        <Route path='/reset-password' element={<ResetPassword />} />
        {/* The WhatsApp install link (10-Dec-2026): public, no sign-in - how to install V2 Ask on Android / iPhone. */}
        <Route path='/install' element={
          <ErrorBoundary label="Install" resetKey="/install">
            <Suspense fallback={<RouteFallback />}><InstallApp /></Suspense>
          </ErrorBoundary>
        } />
        {/* ASK, the mobile app - the PWA's start_url (public/manifest.webmanifest). Outside AppLayout:
            no sidebar or header, the whole phone screen is the conversation. Same permission as the
            Command Center page whose assistant it is. */}
        <Route path='/m' element={
          <ErrorBoundary label="Ask" resetKey="/m">
            <Suspense fallback={<RouteFallback />}>
              <ProtectedRoute perm='sfwg_mis_ceo:view'><MobileAsk /></ProtectedRoute>
            </Suspense>
          </ErrorBoundary>
        } />
        {/* SHELL boundary. AppLayout renders the sidebar, the header and the nav tree,
            and a throw in any of them used to unmount the ENTIRE app to a blank page on
            every route - one nav leaf missing an `icon` was enough. This catches that and
            still offers a way out. It cannot reset on navigation, because the thing that
            navigates is inside it; its escape hatch is a hard reload. */}
        <Route path='/*'              element={<ErrorBoundary label="the app shell"><AppLayout /></ErrorBoundary>} />
      </Routes>
    </AuthProvider>
    </ThemeProvider>
  );
}
