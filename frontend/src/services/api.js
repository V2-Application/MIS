import axios from 'axios';

const api = axios.create({ baseURL: '/api', withCredentials: true });

// ── Auth token injection ─────────────────────────────────────
// Token is stored in module scope, updated by AuthContext via setApiToken()
let _accessToken = null;
export function setApiToken(token) { _accessToken = token; }

/** The signed-in username, read from the access token itself (the server signed it, so it is the
 *  same name the server records as a report's owner). Pages used to read localStorage 'user',
 *  which nothing writes - so every saved report said "unknown" (security review 03-Dec-2026). */
export function currentUsername() {
  try {
    const b64 = String(_accessToken || '').split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, '=')))?.username || 'unknown';
  } catch { return 'unknown'; }
}

/** Reports saved before 03-Dec-2026 all carry this owner; anyone who may manage reports may edit them. */
export const LEGACY_OWNER = 'unknown';
/** A saved report this user may edit or delete: their own, or a legacy "unknown" one. */
export const isMine = (createdBy) => createdBy === LEGACY_OWNER || createdBy === currentUsername();

/* ── THE TOKEN HAS TO SURVIVE A DEV-SERVER MODULE SWAP ───────────────────────
   `_accessToken` lives in module scope and nowhere else. That is deliberate — it
   keeps the token out of localStorage and sessionStorage, where an XSS could
   read it — but it means RE-EVALUATING THIS MODULE SETS IT BACK TO null.

   In dev that happens every time this file is saved. AuthContext is not
   re-mounted by the update, so nothing calls setApiToken() again, and the
   interceptor below is written as `if (_accessToken)` — so it does not throw, it
   silently sends the request with NO Authorization header. The server answers
   {"error":"Authentication required"} while the sidebar still shows the signed-in
   user, which reads as a permissions bug and is not one.

   MEASURED 23-Sep-2026: this file was saved at 12:02:30, and an upload on SP
   Masters answered "Authentication required" at 12:05 on a perfectly live
   session. Restarting planning-service at 12:06 changed nothing, because nothing
   was wrong on that side of the wire.

   So the token is handed across the swap through import.meta.hot.data, which is
   in-memory and belongs to the dev server. `dispose` runs on the OUTGOING module
   with the current value in scope, and the new copy reads it back on init.

   PRODUCTION IS UNTOUCHED. Vite statically replaces import.meta.hot with
   undefined in a build, so this whole block is dropped and the token's only home
   is still module scope.

   This does NOT fix the other way the token can end up null: several tabs
   refreshing at once, where the refresh cookie is rotated per call and the
   losers are refused (see the comment in contexts/AuthContext.jsx). That one
   needs the request interceptor to wait on an in-flight refresh rather than
   firing header-less, and is a separate change. */
if (import.meta.hot) {
  _accessToken = import.meta.hot.data.token ?? null;
  import.meta.hot.dispose((data) => { data.token = _accessToken; });
}

/* "app" when running as the installed PWA (its own window), so Admin > Sessions can tell App from Browser. */
export const CLIENT_MODE = typeof window !== 'undefined'
  && (window.matchMedia?.('(display-mode: standalone)').matches || window.navigator.standalone === true) ? 'app' : 'browser';

api.interceptors.request.use(config => {
  if (_accessToken) config.headers.Authorization = `Bearer ${_accessToken}`;
  config.headers['X-Client-Mode'] = CLIENT_MODE;
  return config;
});

// ── 401 auto-refresh ─────────────────────────────────────────
let _refreshPromise = null;
let _onRefresh = null;  // set by AuthContext
export function setRefreshHandler(fn) { _onRefresh = fn; }

api.interceptors.response.use(
  res => res,
  async err => {
    const original = err.config;
    if (err.response?.status === 401 && !original._retried && _onRefresh) {
      original._retried = true;
      try {
        if (!_refreshPromise) {
          _refreshPromise = _onRefresh().finally(() => { _refreshPromise = null; });
        }
        const newToken = await _refreshPromise;
        setApiToken(newToken);
        original.headers.Authorization = `Bearer ${newToken}`;
        return api(original);
      } catch (refreshErr) {
        // Only a 401 from /refresh means the session is gone. A timeout, a
        // network error or a 5xx (the server waiting on a Snowflake login)
        // fails just this request; signing out over it bounced users to /login
        // with a valid session.
        if (refreshErr?.response?.status === 401) {
          setApiToken(null);
          window.location.href = '/login';
        }
        return Promise.reject(err);
      }
    }
    return Promise.reject(err);
  }
);

// ── Auth APIs ────────────────────────────────────────────
export const changePassword  = (current_password, new_password) =>
  api.post('/auth/change-password', { current_password, new_password });
// `origin` travels with the request so the mailed reset link opens where the
// person actually is — localhost, the LAN IP, or the public host — instead of a
// domain baked into the server's APP_URL. See resolveAppOrigin() in auth.js.
export const forgotPassword  = (username) =>
  api.post('/auth/forgot-password', {
    username,
    origin: typeof window !== 'undefined' ? window.location.origin : undefined,
  });
export const resetPassword   = (token, new_password) =>
  api.post('/auth/reset-password', { token, new_password });

// ── Upload APIs ──────────────────────────────────────────
export const previewUpload = (file) => {
  const fd = new FormData();
  fd.append('file', file);
  return api.post('/upload/preview', fd, { headers: { 'Content-Type': 'multipart/form-data' } });
};

export const uploadStoreMaster = (file, onProgress, mode = 'append') => {
  const fd = new FormData();
  fd.append('file', file);
  fd.append('mode', mode);
  return api.post('/upload/store-master', fd, {
    headers: { 'Content-Type': 'multipart/form-data' },
    onUploadProgress: e => onProgress && onProgress(Math.round((e.loaded * 100) / e.total)),
  });
};

export const deleteStoreMaster = () => api.delete('/upload/store-master');
export const getStoreMaster      = (params)         => api.get('/upload/store-master',         { params });
export const listNationalModelPeriods = () => api.get('/upload/national-model/periods');
// Ready-to-fill workbooks for the three SP Masters month-wise importers.
// VARIANT-INDEPENDENT on purpose: the template describes the FILE FORMAT, and both
// engines parse the file with the same ml-engine importer — only the destination
// differs. So the AKS page reuses this exact helper rather than getting a mirror
// route that would generate a byte-identical file.
// `kind` is one of gm_min_max | st_majcat_fix | bgt_data.
// SP Summary. The AKS twins live in akashApi.js; both hit the same route shape, so
// the page reaches them through spacePlanApi() and needs no variant branch of its own.
export const getSpacePlanSummaryMonths = (params) =>
  api.get('/saleplan/space-plan-summary/months', { params });
export const getSpacePlanSummaryDrill  = (params) =>
  api.get('/saleplan/space-plan-summary/drill', { params });
// The groupable levels, so the GROUP BY picker is populated from the server's own
// whitelist rather than a list retyped in the page.
export const getSpacePlanSummaryDims   = () => api.get('/saleplan/space-plan-summary/dims');
// The plan rows behind one matrix figure — same filters, same tables, no GROUP BY.
export const getSpacePlanSummaryDetail = (params) =>
  api.get('/saleplan/space-plan-summary/detail', { params });
// Values for a column filter, scoped to the current selection so the dropdown only
// offers values that would actually return rows.
export const getSpacePlanSummaryDistinct = (params) =>
  api.get('/saleplan/space-plan-summary/distinct', { params });

// ── User Table Preferences ───────────────────────────────
export const getTablePrefs  = (pageId)       => api.get(`/prefs/table/${pageId}`);
export const saveTablePrefs = (pageId, body) => api.put(`/prefs/table/${pageId}`, body);
// Home "Today" bar — data freshness light + admin-kept events (planning-service routes/home.js)
export const getHomeFreshness  = ()         => api.get('/home/freshness', { timeout: 130000 });
export const getHomeEvents     = (all = false) => api.get('/home/events', { params: all ? { all: 1 } : {} });
export const createHomeEvent   = (body)     => api.post('/home/events', body);
export const updateHomeEvent   = (id, body) => api.put(`/home/events/${id}`, body);
export const deleteHomeEvent   = (id)       => api.delete(`/home/events/${id}`);

// ── Named column presets (per logged-in user, per page) ──
// Backs the D-Report "Export cols" picker: saving under an existing name overwrites that preset.
export const getColPresets    = (pageId)             => api.get(`/prefs/col-presets/${pageId}`);
export const saveColPreset    = (pageId, name, cols) => api.put(`/prefs/col-presets/${pageId}`, { name, cols });
export const deleteColPreset  = (pageId, id)         => api.delete(`/prefs/col-presets/${pageId}/${id}`);
export const getSalePlanProductSeasons = ()   => api.get('/saleplan/product-seasons');
export const getMasterLists        = ()       => api.get('/saleplan/master-lists');
// Named, reusable reference periods (saved base-period definitions)
export const listMonthPlanRefPeriods  = ()             => api.get('/saleplan/month-plan-ref-periods');
export const saveMonthPlanRefPeriod   = (name, entries, source = 'LYSP')=> api.post('/saleplan/month-plan-ref-period', { name, entries, source });
export const deleteMonthPlanRefPeriod = (id)           => api.delete(`/saleplan/month-plan-ref-period/${id}`);

// ════════════════════════════════════════════════════════════════════════════
// Snowflake D-Weekly — purely-Snowflake sibling (D_WEEKLY_* tables). Mirrors the
// df-gandola functions above but hits /saleplan/sf-gandola-* + /sf-gandola-sync.
// ════════════════════════════════════════════════════════════════════════════
export const getSfGandolaParams       = ()           => api.get('/saleplan/sf-gandola-params');
export const getSfReportSplitLevels   = ()           => api.get('/saleplan/sf-gandola-report-split-levels', { timeout: 60000 });

// Snowflake > MIS — Variant Article Data (db-scripts/290). Same shape as the article report
// above, one rung finer: the key is the 13-digit VARIANT article, families TD / MTD / YTD.
export const getSfVarKpiParams  = ()        => api.get('/saleplan/sf-var-kpi-params');
export const getSfVarKpiResult  = (data, signal) => api.post('/saleplan/sf-var-kpi-result', data, { signal, timeout: 300000 });
export const getSfVarKpiSummary = (data, signal) => api.post('/saleplan/sf-var-kpi-summary', data, { signal, timeout: 300000 });
// Column subtotals over the WHOLE filtered result. Same cost as the grid's own count, so the
// page fires it alongside the rows rather than before them.
export const getSfVarKpiTotals   = (data, signal) => api.post('/saleplan/sf-var-kpi-totals', data, { signal, timeout: 900000 });
export const exportSfVarKpi     = (data, signal) => api.post('/saleplan/sf-var-kpi-export', data, { responseType: 'blob', signal, timeout: 1800000 });
// Runs both DAY-WISE loader procs for a date range (+ optional store). Synchronous and capped
// at 31 days server-side, so a 10-minute ceiling is generous rather than optimistic.
export const loadSfVarKpiDays    = (data)    => api.post('/saleplan/sf-var-kpi-load', data, { timeout: 600000 });
// Stores the nine KPI windows for ONE anchor date (db-scripts/309). All stores is ~24M rows,
// so this waits far longer than the day-wise loader does.
export const storeSfVarKpiWindows = (data)  => api.post('/saleplan/sf-var-kpi-store-load', data, { timeout: 3600000 });

// ── Snowflake MIS report BUILDER ─────────────────────────────────────────────────────────────
// Saved report DEFINITIONS over the same day-wise facts. `definition` on run/export is for the
// builder's live preview, before anything has been saved; `slug` is for a saved report.
export const getSfMisCatalogue = ()             => api.get('/saleplan/sf-mis-catalogue');
export const listSfMisReports  = (user)         => api.get('/saleplan/sf-mis-reports', { params: { user } });
export const saveSfMisReport   = (data)         => api.post('/saleplan/sf-mis-reports', data);
export const deleteSfMisReport = (id, user)     => api.delete(`/saleplan/sf-mis-reports/${id}`, { params: { user } });
export const runSfMisReport    = (data, signal) => api.post('/saleplan/sf-mis-run', data, { signal, timeout: 600000 });
export const exportSfMisReport = (data, signal) => api.post('/saleplan/sf-mis-export', data, { responseType: 'blob', signal, timeout: 1800000 });
export const exportSfMisGenArts = (data, signal) => api.post('/saleplan/sf-mis-gen-export', data, { responseType: 'blob', signal, timeout: 1800000 });
// Starts (or reports) today's stored copy of the report's view - the one slow build of the day.
export const prepareSfMisGenExport = (data) => api.post('/saleplan/sf-mis-gen-export-prepare', data, { timeout: 60000 });

// ── MIS Sale Trend / Stock Trend ─────────────────────────────────────────────────────────────
// The same day-wise facts as the builder above, read along the TIME axis: the range chopped into
// day / week / month / quarter / year buckets. `layout` picks pivot (a column per bucket) or long
// (a row per bucket) — both from one server-side aggregate, so the two can never disagree.
export const getSfMisTrendCatalogue = ()             => api.get('/saleplan/sf-mis-trend-catalogue');
export const runSfMisTrend          = (data, signal) => api.post('/saleplan/sf-mis-trend-run', data, { signal, timeout: 600000 });
export const sfMisTrendValues       = (data)         => api.post('/saleplan/sf-mis-trend-values', data, { timeout: 300000 });
export const exportSfMisTrend       = (data, signal) => api.post('/saleplan/sf-mis-trend-export', data, { responseType: 'blob', signal, timeout: 1800000 });

// MIS -> MAJCAT Month MIS: last N complete months x MAJ_CAT (Sale Q/V, GM V, GRC Q/V), cached server-side.
export const getSfMisMajcatMonth    = (months = 18, refresh = false) => api.get('/saleplan/sf-mis-majcat-month-data', { params: { months, refresh: refresh ? 1 : 0 }, timeout: 90000 });
export const exportSfMisMajcatMonth = (months = 18) => api.get('/saleplan/sf-mis-majcat-month-export', { params: { months }, responseType: 'blob', timeout: 240000 });


// Per-report FORMAT TEMPLATE. The sheet belongs to the business, so it is replaceable without a
// deploy: download what is live, upload a revision, and the next formatted export uses it — the
// builder re-reads the file per build, so nothing restarts. Keyed by SLUG because every MIS report
// has its own column set and therefore its own sheet.
export const getSfMisTemplate     = (slug, signal) => api.get(`/saleplan/sf-mis-template/${slug}`, { responseType: 'blob', signal, timeout: 120000 });
export const getSfMisTemplateInfo = (slug)         => api.get(`/saleplan/sf-mis-template/${slug}/info`);
export const uploadSfMisTemplate  = (slug, file, nameRow, dataRow) => {
  const fd = new FormData();
  fd.append('file', file);
  // The two row numbers travel WITH the file: only whoever holds the revised sheet knows where its
  // header ended up. The server validates them against the workbook before replacing anything.
  fd.append('nameRow', String(nameRow));
  fd.append('dataRow', String(dataRow));
  return api.post(`/saleplan/sf-mis-template/${slug}`, fd, { timeout: 300000 });
};
export const exportSfMisTemplateXlsx = (data, signal) => api.post('/saleplan/sf-mis-template-export', data, { responseType: 'blob', signal, timeout: 1800000 });
// Write the report to a FOLDER on the server - one file, or one per value of each chosen level.
// Not a browser download: these dumps feed a share other systems read directly, and a 600-file
// split cannot travel through one HTTP response without being bundled into an archive first.
// Returns a job id; poll it, because a wide split runs for minutes.
export const misDumpNow    = (data)  => api.post('/saleplan/sf-mis-dump-now', data, { timeout: 120000 });
export const misDumpStatus = (jobId) => api.get(`/saleplan/sf-gandola-report-dump/status/${jobId}`);
// SEVERAL saved reports in ONE workbook, a sheet each. A job, not a held-open download: start it,
// poll misDumpStatus until 'done', then collect the file once (it is deleted after it is sent).
export const startMisBook    = (data)  => api.post('/saleplan/sf-mis-book', data, { timeout: 120000 });
// The Inventory Reports twin: { sheets, as_of (blank = latest), units ('' = each report's own), book_name }.
// Polled and collected with misDumpStatus / downloadMisBook, the same as above.
export const startInvBook    = (data)  => api.post('/saleplan/sf-inv-book', data, { timeout: 120000 });
export const downloadMisBook = (jobId) => api.get(`/saleplan/sf-mis-book-file/${jobId}`, { responseType: 'blob', timeout: 1800000 });
// The distinct values of one report column, for the filter and split pickers. Answered by a probe
// grouped on that column alone, so it stays cheap however wide the report is.
export const misColumnValues = (data) => api.post('/saleplan/sf-mis-values', data, { timeout: 300000 });
// The same list read straight off the store / product master (cached) - seconds, not a report scan.
// `values: null` means the column has no master (DT, article no. ...): fall back to misColumnValues.
// `filters`: the other levels' picks - narrows the list to rows of the same master that carry them.
export const misMasterValues = (column, filters) => api.post('/saleplan/sf-mis-master-values', { column, filters: filters || undefined }, { timeout: 120000 });
// Space Plan > Gandola Report (DReport variant='splive'): the same five calls, on the SP Live
// table AKS_GOLD.GLD_SP_LIVE (planning-service routes/akash/gandolaReport.js).
export const getSpLiveReportParams      = ()           => api.get('/aks-spaceplan/gandola-report/params', { timeout: 120000 });

/* ── Snowflake MIS — MODULE MONITOR ──────────────────────────────────────────────────────────
   Scores every day of the two day-wise facts against the source rows that should have produced
   it, so a window built from one store's data cannot look like a whole one.

   getSfMisRangeHealth is the odd one out: it is called by the REPORT pages, not by the monitor,
   on every date change — which is the point, because that is where a short total is actually
   read. ml-engine caches it per range, so it is one Snowflake read per range per TTL however
   often the page asks. */
/* The weekly Purchase Plan's own filter values (its RDCs and categories), for the Dump Scheduler's
   Weekly Purchase Plan kind. The plan lives in the AKASH module, so this is the ONE call on this
   page that leaves /saleplan — it is the same endpoint the Purchase Plan page's Filter Output row
   reads, and it needs that page's permission: an account without it gets empty pickers and a save
   that still works, which is the same degradation the bin pickers have. */
export const getAksPpParams = ()          => api.get('/aks-pp/output-filters', { timeout: 60000 });
// Bin wise — the warehouse bin snapshot.
export const getSfBinParams = ()          => api.get('/saleplan/sf-bin-params', { timeout: 120000 });
export const getSfBinResult = (d, signal) => api.post('/saleplan/sf-bin-result', d, { signal, timeout: 300000 });
export const exportSfBin    = (d, signal) => api.post('/saleplan/sf-bin-export', d, { responseType: 'blob', signal, timeout: 1800000 });
// Bin Wise borrows the MIS template store under the reserved slug 'bin-wise', so the upload,
// download and info calls above serve this page unchanged - only the EXPORT differs, because the
// rows come from the bin engine rather than the report engine.
export const BIN_TPL_SLUG   = 'bin-wise';
export const getSfBinValues = (d, signal) => api.post('/saleplan/sf-bin-values', d, { signal, timeout: 300000 });
// Snowflake MIS > Product Master - the read-only window onto SILVER.VW_PRODUCT_MASTER.
// READ CALLS ONLY, and that is the whole API: the object is a VIEW over SAP, so there is no
// upload, no template and no delete to expose. /result and /export are POSTs because the filter
// payload is a tick-list per column, which would not survive a query string.
export const getSfProdMasterParams = (refresh) => api.get(`/saleplan/sf-prod-master-params${refresh ? '?refresh=1' : ''}`, { timeout: 300000 });
export const getSfProdMasterResult = (d, signal) => api.post('/saleplan/sf-prod-master-result', d, { signal, timeout: 300000 });
export const exportSfProdMaster = (d, signal) => api.post('/saleplan/sf-prod-master-export', d, { responseType: 'blob', signal, timeout: 1800000 });
export const getSfVertInvArtParams = (asOf) => api.get(`/saleplan/sf-vert-inv-art-params${asOf ? `?as_of=${asOf}` : ''}`, { timeout: 600000 });
export const getSfVertInvArtResult = (d, signal) => api.post('/saleplan/sf-vert-inv-art-result', d, { signal, timeout: 600000 });
export const buildSfVertInvArt = (d) => api.post('/saleplan/sf-vert-inv-art-build', d, { timeout: 600000 });
export const getSfInvDashParams = (asOf) => api.get(`/saleplan/sf-inv-dash-params${asOf ? `?as_of=${asOf}` : ''}`, { timeout: 900000 });
export const getSfInvDashData = (d, signal) => api.post('/saleplan/sf-inv-dash-data', d, { signal, timeout: 900000 });
export const buildSfInvDash = (d) => api.post('/saleplan/sf-inv-dash-build', d, { timeout: 900000 });
export const exportSfVertInvArt = (d, signal) => api.post('/saleplan/sf-vert-inv-art-export', d, { responseType: 'blob', signal, timeout: 1800000 });
// Snowflake MIS > Inventory Reports - saved reports over the Vertical Inventory (Article) slice, the
// MIS > Reports card list / builder. `user` is the localStorage username, as for the MIS reports.
export const getSfInvReportCatalogue = () => api.get('/saleplan/sf-inv-report-catalogue', { timeout: 600000 });
export const listSfInvReports = (user) => api.get(`/saleplan/sf-inv-reports?user=${encodeURIComponent(user || '')}`, { timeout: 120000 });
export const saveSfInvReport = (d) => api.post('/saleplan/sf-inv-reports', d, { timeout: 120000 });
export const deleteSfInvReport = (id, user) => api.delete(`/saleplan/sf-inv-reports/${encodeURIComponent(id)}?user=${encodeURIComponent(user || '')}`, { timeout: 120000 });
export const runSfInvReport = (d, signal) => api.post('/saleplan/sf-inv-report-run', d, { signal, timeout: 600000 });
export const sfVertInvArtValues = (d) => api.post('/saleplan/sf-vert-inv-art-values', d, { timeout: 600000 });
export const sfInvReportColValues = (d) => api.post('/saleplan/sf-inv-report-col-values', d, { timeout: 600000 });
// { slug, columns }: the combinations of those level columns that occur (what a folder dump cuts).
export const sfInvReportValues = (d) => api.post('/saleplan/sf-inv-report-values', d, { timeout: 600000 });
export const exportSfInvReport = (d, signal) => api.post('/saleplan/sf-inv-report-export', d, { responseType: 'blob', signal, timeout: 1800000 });
// Inventory Report templates + write to folder - the MIS Reports flow, own store (templates/INV).
export const getSfInvTemplate     = (slug) => api.get(`/saleplan/sf-inv-template/${slug}`, { responseType: 'blob', timeout: 120000 });
export const getSfInvTemplateInfo = (slug) => api.get(`/saleplan/sf-inv-template/${slug}/info`);
export const uploadSfInvTemplate  = (slug, file, nameRow, dataRow) => {
  const fd = new FormData();
  fd.append('file', file);
  fd.append('nameRow', String(nameRow));
  fd.append('dataRow', String(dataRow));
  return api.post(`/saleplan/sf-inv-template/${slug}`, fd, { timeout: 300000 });
};
export const exportSfInvTemplateXlsx = (d, signal) => api.post('/saleplan/sf-inv-template-export', d, { responseType: 'blob', signal, timeout: 1800000 });
export const invDumpNow = (d) => api.post('/saleplan/sf-inv-dump-now', d, { timeout: 120000 });
// Snowflake MIS > Day Wise Sale & Stock Trend - the LAST-30-DAYS workbook. The export takes
// fmt on the QUERY STRING and the scope in the body, so one call serves the xlsx (the workbook's
// own merged two-row header) and the csv (the same two rows, flat).
export const getSfDayTrendParams = () => api.get('/saleplan/sf-day-trend-params', { timeout: 300000 });
export const getSfDayTrendResult = (d, signal) => api.post('/saleplan/sf-day-trend-result', d, { signal, timeout: 600000 });
export const exportSfDayTrend = (d, fmt = 'xlsx') => api.post(`/saleplan/sf-day-trend-export?fmt=${fmt}`, d, { responseType: 'blob', timeout: 1800000 });
export const getSfDayTrendValues = (d, signal) => api.post('/saleplan/sf-day-trend-values', d, { signal, timeout: 300000 });
// Day Wise Trend REPORTS - saved definitions only; a run goes through the sf-day-trend-* calls above.
export const listSfDayTrendReports = (user) => api.get(`/saleplan/sf-day-trend-reports?user=${encodeURIComponent(user || '')}`, { timeout: 120000 });
export const saveSfDayTrendReport = (d) => api.post('/saleplan/sf-day-trend-reports', d, { timeout: 120000 });
export const deleteSfDayTrendReport = (id, user) => api.delete(`/saleplan/sf-day-trend-reports/${encodeURIComponent(id)}?user=${encodeURIComponent(user || '')}`, { timeout: 120000 });
// Snowflake MIS > TNA Report - BRONZE.SRM_TNA_REPORT, one row per pending PO line and one block
// of columns per production STAGE. Same four calls as the day-wise trend above, and the export
// carries fmt the same way.
export const getSfTnaParams = (refresh) => api.get(`/saleplan/sf-tna-params${refresh ? '?refresh=1' : ''}`, { timeout: 300000 });
export const getSfTnaResult = (d, signal) => api.post('/saleplan/sf-tna-result', d, { signal, timeout: 600000 });
export const getSfTnaValues = (d, signal) => api.post('/saleplan/sf-tna-values', d, { signal, timeout: 300000 });
export const exportSfTna = (d, fmt = 'xlsx') => api.post(`/saleplan/sf-tna-export?fmt=${fmt}`, d, { responseType: 'blob', timeout: 1800000 });
// TNA REPORTS - saved definitions only; a run goes through the sf-tna-* calls above.
export const listSfTnaReports = (user) => api.get(`/saleplan/sf-tna-reports?user=${encodeURIComponent(user || '')}`, { timeout: 120000 });
export const saveSfTnaReport = (d) => api.post('/saleplan/sf-tna-reports', d, { timeout: 120000 });
export const deleteSfTnaReport = (id, user) => api.delete(`/saleplan/sf-tna-reports/${encodeURIComponent(id)}?user=${encodeURIComponent(user || '')}`, { timeout: 120000 });
// PO VARIANT ARTICLE - its own tab over BRONZE.ST_VAR_PO (ml-engine sf_var_po.py), and its saved reports.
export const getSfVarPoParams = (refresh) => api.get(`/saleplan/sf-var-po-params${refresh ? '?refresh=1' : ''}`, { timeout: 300000 });
export const getSfVarPoResult = (d, signal) => api.post('/saleplan/sf-var-po-result', d, { signal, timeout: 600000 });
export const getSfVarPoValues = (d, signal) => api.post('/saleplan/sf-var-po-values', d, { signal, timeout: 300000 });
export const exportSfVarPo = (d, fmt = 'xlsx') => api.post(`/saleplan/sf-var-po-export?fmt=${fmt}`, d, { responseType: 'blob', timeout: 1800000 });
export const listSfVarPoReports = (user) => api.get(`/saleplan/sf-var-po-reports?user=${encodeURIComponent(user || '')}`, { timeout: 120000 });
export const saveSfVarPoReport = (d) => api.post('/saleplan/sf-var-po-reports', d, { timeout: 120000 });
export const deleteSfVarPoReport = (id, user) => api.delete(`/saleplan/sf-var-po-reports/${encodeURIComponent(id)}?user=${encodeURIComponent(user || '')}`, { timeout: 120000 });
export const getSfVarPoPendParams = (refresh) => api.get(`/saleplan/sf-var-po-pend-params${refresh ? '?refresh=1' : ''}`, { timeout: 300000 });
export const getSfVarPoPendResult = (d, signal) => api.post('/saleplan/sf-var-po-pend-result', d, { signal, timeout: 600000 });
export const getSfVarPoPendValues = (d, signal) => api.post('/saleplan/sf-var-po-pend-values', d, { signal, timeout: 300000 });
export const exportSfVarPoPend = (d, fmt = 'xlsx') => api.post(`/saleplan/sf-var-po-pend-export?fmt=${fmt}`, d, { responseType: 'blob', timeout: 1800000 });
export const listSfVarPoPendReports = (user) => api.get(`/saleplan/sf-var-po-pend-reports?user=${encodeURIComponent(user || '')}`, { timeout: 120000 });
export const saveSfVarPoPendReport = (d) => api.post('/saleplan/sf-var-po-pend-reports', d, { timeout: 120000 });
export const deleteSfVarPoPendReport = (id, user) => api.delete(`/saleplan/sf-var-po-pend-reports/${encodeURIComponent(id)}?user=${encodeURIComponent(user || '')}`, { timeout: 120000 });
// Allocation Reports - saved reports over the ARS allocation run (BRONZE.ARS_ST_GEN_CLR), always the latest session.
export const getSfAllocReportParams = () => api.get('/saleplan/sf-alloc-report-params', { timeout: 120000 });
export const getSfAllocReportResult = (d, signal) => api.post('/saleplan/sf-alloc-report-result', d, { signal, timeout: 600000 });
export const getSfAllocReportValues = (d, signal) => api.post('/saleplan/sf-alloc-report-values', d, { signal, timeout: 300000 });
export const exportSfAllocReport = (d, fmt = 'xlsx') => api.post(`/saleplan/sf-alloc-report-export?fmt=${fmt}`, d, { responseType: 'blob', timeout: 1800000 });
export const listSfAllocReports = (user) => api.get(`/saleplan/sf-alloc-reports?user=${encodeURIComponent(user || '')}`, { timeout: 120000 });
export const saveSfAllocReport = (d) => api.post('/saleplan/sf-alloc-reports', d, { timeout: 120000 });
export const deleteSfAllocReport = (id, user) => api.delete(`/saleplan/sf-alloc-reports/${encodeURIComponent(id)}?user=${encodeURIComponent(user || '')}`, { timeout: 120000 });
/* Snowflake MIS > SCM Report - the seven supply-chain views db-scripts/387 publishes in SILVER
   (scanning per hours, HU clearance, PRD, inbound in-transit, the Wazirpur dispatch register, V01
   stock, picking vs pending). ONE set of calls with `report` in the body rather than seven: the
   views are the same shape and differ only in a column catalogue, which the engine owns.

   getScmReports is the CATALOGUE and touches no warehouse, so it is cheap and unconditional;
   getScmParams scans the chosen view for its anchor values and tick-lists, and caches engine-side
   (refresh forces a rebuild). Every POST carries the same {report, anchor, col_filters, search}
   scope, so the grid, the totals strip and the file can never be showing three different
   selections. */
export const getScmReports  = ()                => api.get('/saleplan/sf-scm-reports', { timeout: 60000 });
export const getScmParams   = (report, refresh) => api.get('/saleplan/sf-scm-params', { params: { report, refresh: refresh ? 1 : undefined }, timeout: 300000 });
export const getScmResult   = (d, signal)       => api.post('/saleplan/sf-scm-result', d, { signal, timeout: 600000 });
export const getScmValues   = (d, signal)       => api.post('/saleplan/sf-scm-values', d, { signal, timeout: 300000 });
export const exportScm      = (d, fmt = 'csv')  => api.post(`/saleplan/sf-scm-export?fmt=${fmt}`, d, { responseType: 'blob', timeout: 1800000 });
export const scmDumpNow     = (d)               => api.post('/saleplan/sf-scm-dump-now', d, { timeout: 120000 });
/* User-added SCM views (db-scripts/392): the page's "Add view" editor. All four need
   sfwg_mis_scm:manage. Preview runs the SQL read-only; save CREATEs / ALTERs the view in SILVER. */
export const previewScmCustom = (d)            => api.post('/saleplan/sf-scm-custom/preview', d, { timeout: 300000 });
export const saveScmCustom    = (d)            => api.post('/saleplan/sf-scm-custom', d, { timeout: 300000 });
export const getScmCustom     = (slug)         => api.get(`/saleplan/sf-scm-custom/${encodeURIComponent(slug)}`, { timeout: 60000 });
export const deleteScmCustom  = (slug, drop)   => api.delete(`/saleplan/sf-scm-custom/${encodeURIComponent(slug)}`, { params: { drop_view: drop ? 1 : 0 }, timeout: 120000 });

/* ALLOCATION GAP REPORTS — the 27 workbooks filled from one ARS run.
   The catalogue is one pass-through read (report keys, titles, the question each asks, and which
   of its columns are fed from a substitute source) plus the sessions that can be reported on. It
   touches no warehouse beyond a MAX(SESSION_ID), so 60 s is generous. */
export const getAllocGapParams = ()  => api.get('/saleplan/sf-alloc-gap-params', { timeout: 60000 });
/* The gap count for all 27 in one sweep — ~23 s cold, then cached per session on the engine
   (a finished run's counts cannot change), so the long timeout is for the day's first caller. */
export const getAllocGapCounts = (session, refresh) =>
  api.get('/saleplan/sf-alloc-gap-counts',
          { params: { session: session || undefined, refresh: refresh ? 1 : undefined },
            timeout: 900000 });
export const getAllocGapPreview = (d, signal) =>
  api.post('/saleplan/sf-alloc-gap-preview', d, { signal, timeout: 900000 });
/* One workbook in its own template. Up to ~22 MB for the store x category reports. */
export const exportAllocGap = (report, session) =>
  api.get('/saleplan/sf-alloc-gap-export',
          { params: { report, session: session || undefined },
            responseType: 'blob', timeout: 1800000 });
/* ST-MJ line-item GAP dashboard. Summary answers {status:'building'} while the engine builds the
   day's rows in the background (~4-8 min cold), so the page polls rather than waiting. */
export const getStMjGapSummary = (d, signal) =>
  api.post('/saleplan/sf-stmj-gap-summary', d, { signal, timeout: 180000 });
export const getStMjGapRows = (d, signal) =>
  api.post('/saleplan/sf-stmj-gap-rows', d, { signal, timeout: 180000 });
export const exportStMjGap = (params) =>
  api.get('/saleplan/sf-stmj-gap-export', { params, responseType: 'blob', timeout: 1800000 });
export const exportSfBinXlsx = (d, signal) => api.post('/saleplan/sf-bin-template-export', d, { responseType: 'blob', signal, timeout: 1800000 });
export const binDumpNow     = (d)         => api.post('/saleplan/sf-bin-dump-now', d, { timeout: 120000 });
// One workbook whose TABS are the split values, rather than one file per value.
export const exportSfBinWorkbook = (d, signal) => api.post('/saleplan/sf-bin-workbook-export', d, { responseType: 'blob', signal, timeout: 1800000 });
/* Allocation — the ARS run, one row per store x variant article per SESSION. `session` picks the
   run; every other call carries the same {session, col_filters, search} scope so the grid, the
   strip and the file can never be showing three different selections. The export runs long by
   design: a whole session is 2.5M rows and it streams. */
// `level` picks the grain: var_art (store x variant), gen_clr (store x gen article x colour) or
// maj_cat (store x major category). Absent = var_art. Every POST below carries it in the body.
export const getSfAllocParams  = (level, session, refresh) => api.get('/saleplan/sf-alloc-params', { params: { level: level || undefined, session: session || undefined, refresh: refresh ? 1 : undefined }, timeout: 300000 });
export const getSfAllocResult  = (d, signal) => api.post('/saleplan/sf-alloc-result', d, { signal, timeout: 300000 });
export const getSfAllocTotals  = (d, signal) => api.post('/saleplan/sf-alloc-totals', d, { signal, timeout: 600000 });
export const getSfAllocSummary = (d, signal) => api.post('/saleplan/sf-alloc-summary', d, { signal, timeout: 600000 });
// One column's own vocabulary, for the header menu's tick-list — fetched when a menu is opened.
export const getSfAllocColValues = (d, signal) => api.post('/saleplan/sf-alloc-col-values', d, { signal, timeout: 300000 });
// One filter's values (the extract's own, or SM_* / PM_* master ones), narrowed by the other filters.
export const getSfAllocFilterValues = (d, signal) => api.post('/saleplan/sf-alloc-filter-values', d, { signal, timeout: 300000 });
export const exportSfAlloc     = (d, signal) => api.post('/saleplan/sf-alloc-export', d, { responseType: 'blob', signal, timeout: 3600000 });
// MIS dependencies — the objects behind sale, stock and the KPI windows.
export const getSfMisLineage    = ()  => api.get('/saleplan/sf-mis-lineage', { timeout: 120000 });
export const dropSfMisOrphanViews = () => api.post('/saleplan/sf-mis-lineage-drop-orphans', {}, { timeout: 120000 });
export const exportSfMisLineage = ()  => api.get('/saleplan/sf-mis-lineage-export', { responseType: 'blob', timeout: 120000 });
export const getSfMisMonitorOverview = (days = 60, refresh = false) => api.get('/saleplan/sf-mis-monitor-overview', { params: { days, refresh: refresh ? 1 : 0 }, timeout: 300000 });
export const getSfMisMonitorCoverage = (from, to, kind = 'both', refresh = false) => api.get('/saleplan/sf-mis-monitor-coverage', { params: { from, to, kind, refresh: refresh ? 1 : 0 }, timeout: 300000 });
export const getSfMisRangeHealth     = (from, to)               => api.get('/saleplan/sf-mis-monitor-range-health', { params: { from, to }, timeout: 300000 });
export const getSfMisMonitorGaps     = (from, to, kind = 'both') => api.get('/saleplan/sf-mis-monitor-gaps', { params: { from, to, kind }, timeout: 300000 });
export const getSfMisMonitorRuns     = (days = 30, limit = 200) => api.get('/saleplan/sf-mis-monitor-runs', { params: { days, limit }, timeout: 120000 });
export const clearSfMisMonitorCache  = ()                       => api.post('/saleplan/sf-mis-monitor-cache-clear', {}, { timeout: 30000 });
/* Loads one gap range through the SAME endpoint the "Load from proc" panel uses — see the
   server-side note. 15 min: the stock proc is ~19.7M rows a day. */
export const loadSfMisGap = (body) => api.post('/saleplan/sf-mis-monitor-load-gap', body, { timeout: 900000 });
export const getSyncStoreMasterCount  = () => api.get('/upload/sync-store-master-count');
export const getSpacePlanResultAgg   = (params)        => api.get('/saleplan/space-plan-result-agg',   { params });
export const getSpacePlanSavedExport = (params, signal) => api.get('/saleplan/space-plan-saved-export', { params, responseType:'blob', signal });

export default api;

// ── Space Plan ────────────────────────────────────────────
export const getSpacePlanAllMonths         = (lyspOnly = false) => api.get('/saleplan/space-plan-all-months' + (lyspOnly ? '?lysp_only=1' : ''));
export const getSpacePlanBgtMonths         = () => api.get('/saleplan/space-plan-bgt-months');
// Months the MONTH_PLAN budget source can cover. Resolved from the newest SAVED
// month-plan session per FY, the same pick the engine's _bgt_source_sql makes, so the
// months offered are the months a run will actually read.
export const getSpacePlanMpMonths          = () => api.get('/saleplan/space-plan-mp-months');
export const getSpacePlanActualMonths      = () => api.get('/saleplan/space-plan-all-months?actual_only=1');
export const postSpacePlanExport           = (data, signal) => api.post('/saleplan/space-plan-export', data, { timeout: 1800000, signal });
export const exportSpacePlanCsvFull        = (data, signal, onProgress) =>
  api.post('/saleplan/space-plan-export', data, {
    responseType: 'blob', timeout: 1800000, signal,
    onDownloadProgress: onProgress
      ? e => onProgress(e.loaded, e.total || Number(e.event?.target?.getResponseHeader?.('content-length')) || null)
      : undefined,
  });
export const getSpacePlanLastRun           = ()         => api.get('/saleplan/space-plan-last-run', { timeout: 120000 });
/* Every Fixture Core column's header and algorithm, with no run behind it — what the
   saved-plan preview uses, since it recomputes nothing and so has no layout of its own. */
export const getSpacePlanColumnDocs        = ()         => api.get('/saleplan/space-plan-column-docs');
export const postSpacePlanSave             = (data)     => api.post('/saleplan/space-plan-save', data, { timeout: 1800000 });
// `status` is an optional comma list, e.g. 'ACCEPTED' for live plans only. Omit for all.
export const getSpacePlanSaveLog           = (status)   => api.get('/saleplan/space-plan-save-log', { params: status ? { status } : {} });
export const getSpacePlanSaveJob           = (id)       => api.get(`/saleplan/space-plan-save-job/${id}`);
/* The latest run per month for the signed-in user — what Fixture Core reads on mount
   so a page refresh still knows which months are running. `all: 1` widens it past the
   caller. The browser-local batch queue only ever knew about its own tab. */
export const getSpacePlanSaveJobs          = (params)   => api.get('/saleplan/space-plan-save-jobs', { params });
export const deleteSpacePlanSaveLog        = (id)       => api.delete(`/saleplan/space-plan-save-log/${id}`);
export const getSpacePlanResult            = (params)   => api.get('/saleplan/space-plan-result', { params });
export const getSpacePlanResultPlanDates   = ()         => api.get('/saleplan/space-plan-result-plan-dates');
// One-measure view on a saved plan: store + product hierarchy plus a single data column.
export const getSpacePlanPresetView    = (params)         => api.get('/saleplan/space-plan-preset-view', { params });
// SP Report — levelled aggregation over a saved plan, plus the Custom view and its exports.
export const getSpacePlanReportAgg     = (params, signal) => api.get('/saleplan/space-plan-report-agg',    { params, signal });
export const getSpacePlanReportFields  = (params)         => api.get('/saleplan/space-plan-report-fields', { params });
export const getSpacePlanReportDistinct = (params) => api.get('/saleplan/space-plan-report-distinct', { params });
export const getSpacePlanReportCustom  = (params, signal) => api.get('/saleplan/space-plan-report-custom', { params, signal });
// One helper for both export routes: `custom` picks which. Long timeout — these are full scans.
export const exportSpacePlanReport     = ({ custom, ...params }) =>
  api.get(custom ? '/saleplan/space-plan-report-custom-export' : '/saleplan/space-plan-report-agg-export',
          { params, responseType: 'blob', timeout: 1800000 });
// Saved Fixture Core run configurations, one per plan month.
export const listSpacePlanMonthConfigs = ()      => api.get('/saleplan/space-plan-month-config');
export const getSpacePlanMonthConfig   = (month) => api.get(`/saleplan/space-plan-month-config/${encodeURIComponent(month)}`);
export const saveSpacePlanMonthConfig  = (cfg)   => api.post('/saleplan/space-plan-month-config', cfg);
export const deleteSpacePlanMonthConfig = (month) => api.delete(`/saleplan/space-plan-month-config/${encodeURIComponent(month)}`);
// Distinct values of one column across a WHOLE saved session, for the grid's value dropdown.
// `filters` (a JSON {COL:[vals]} string) narrows the options by the other columns' selections.
export const getSpacePlanResultDistinct = (params) => api.get('/saleplan/space-plan-result-distinct', { params });
// Parking / approval — a run is not a live plan until it is accepted on Review & Export.
// status is an optional comma list, e.g. 'PENDING,REJECTED'.
export const getSpacePlanParking = (status) =>
  api.get('/saleplan/space-plan-save-log', { params: status ? { status } : {} });
export const reviewSpacePlanSession = (id, action, note) =>
  api.post(`/saleplan/space-plan-review/${id}`, { action, note });
// Gap report — four benchmarks against a saved session's FINAL FIX WITH INC (PUR).
export const getSpacePlanGap    = (params, signal) => api.get('/saleplan/space-plan-gap', { params, signal });
export const exportSpacePlanGap = (params) =>
  api.get('/saleplan/space-plan-gap-export', { params, responseType: 'blob', timeout: 1800000 });
export const getSpacePlanResultExport      = (params, signal) => api.get('/saleplan/space-plan-result-export', { params, responseType: 'blob', signal });
export const getSpacePlanTableList             = ()               => api.get('/saleplan/sp-table-list');
export const getSpacePlanStoreFloor            = (params)         => api.get('/saleplan/space-plan-store-floor',        { params });
export const uploadSpacePlanStoreFloor         = (fd)             => api.post('/saleplan/space-plan-store-floor', fd,   { headers: { 'Content-Type': 'multipart/form-data' } });
export const downloadSpacePlanStoreFloorSample = ()               => api.get('/saleplan/space-plan-store-floor-sample', { responseType: 'blob' });
export const exportSpacePlanStoreFloor         = (params, signal) => api.get('/saleplan/space-plan-store-floor-export', { params, responseType: 'blob', signal, timeout: 120000 });
export const getSpacePlanMinMax                = (params)         => api.get('/saleplan/space-plan-min-max',             { params });
export const exportSpacePlanMinMax             = (params, signal) => api.get('/saleplan/space-plan-min-max-export',      { params, responseType: 'blob', signal, timeout: 120000 });
export const getSpacePlanModelCons             = (params)         => api.get('/saleplan/space-plan-model-cons',          { params });
export const exportSpacePlanModelCons          = (params, signal) => api.get('/saleplan/space-plan-model-cons-export',   { params, responseType: 'blob', signal, timeout: 120000 });
export const getSpacePlanStoreCat              = (params)         => api.get('/saleplan/space-plan-store-cat',           { params });
export const exportSpacePlanStoreCat           = (params, signal) => api.get('/saleplan/space-plan-store-cat-export',    { params, responseType: 'blob', signal, timeout: 120000 });

// ── Dump Scheduler (cron-driven SF D-Report / D-Gap file dumps) ──────
// The schedule builder also reuses getSfReportSplitLevels() above for its Level picker, so the
// scheduler and the D-Report page always offer the same levels.
// `owner` is the administrator's scope selector — 'mine', 'all', or a username.
// Everyone else gets their own schedules whatever they pass, so it is left off.
export const getDumpSchedules     = (owner)      =>
  api.get('/dump-scheduler/schedules', owner ? { params: { owner } } : undefined);
export const createDumpSchedule   = (body)       => api.post('/dump-scheduler/schedules', body);
export const updateDumpSchedule   = (id, body)   => api.put(`/dump-scheduler/schedules/${id}`, body);
export const deleteDumpSchedule   = (id)         => api.delete(`/dump-scheduler/schedules/${id}`);
// Files several schedules under one folder ('' = Unfiled). Touches FOLDER only.
export const moveDumpSchedulesToFolder = (ids, folder) => api.post('/dump-scheduler/schedules/folder', { ids, folder });
export const toggleDumpSchedule   = (id)         => api.post(`/dump-scheduler/schedules/${id}/toggle`);
export const runDumpScheduleNow   = (id)         => api.post(`/dump-scheduler/schedules/${id}/run-now`);
export const stopDumpSchedule     = (id)         => api.post(`/dump-scheduler/schedules/${id}/stop`);
export const getDumpScheduleRuns  = (id)         => api.get(`/dump-scheduler/schedules/${id}/runs`);
// `owner` narrows the feed the way it narrows the schedule list: 'mine', a username, or absent.
export const getDumpRecentRuns    = (limit = 50, owner) =>
  api.get('/dump-scheduler/runs', { params: owner ? { limit, owner } : { limit } });
export const getDumpDayStatus     = (days = 7, owner) =>
  api.get('/dump-scheduler/day-status', { params: owner ? { days, owner } : { days } });
export const previewDumpSchedule  = (payload)    => api.post('/dump-scheduler/preview', payload);
// Which SERVER answered this request — PROD and localhost share one database, so every run row
// carries the host that ran it and the page compares it against this. See db-scripts/100.
export const getDumpInstance      = ()           => api.get('/dump-scheduler/instance');
/**
 * Active logins, for the Owner picker.
 *
 * The scheduler's own endpoint rather than /admin/users: it needs no admin:view
 * and returns two columns instead of lockout state and permission counts. It
 * answers [] to anyone without admin:manage — who has no Owner picker to fill —
 * so the caller can treat empty as "no picker" without a second permission check.
 */
export const getDumpUsers         = ()           =>
  api.get('/dump-scheduler/users').then(r => (Array.isArray(r.data) ? r.data : [])).catch(() => []);
/**
 * Role NAMES, for the Dump Scheduler's "Visible to" picker.
 *
 * /admin/roles needs admin:view, which a scheduler user will not usually have,
 * so this resolves to an empty list rather than an error and the caller falls
 * back to offering the user their own roles — all they are allowed to assign
 * anyway.
 */
export const getAdminRoleNames    = ()           =>
  api.get('/admin/roles').then(r => (r.data || []).map(x => x.name)).catch(() => []);
export const getDumpFys           = ()           => api.get('/saleplan/report-dump-fys');
