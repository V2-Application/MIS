import axios from 'axios';

const api = axios.create({ baseURL: '/api', withCredentials: true });

// ── Auth token injection ─────────────────────────────────────
// Token is stored in module scope, updated by AuthContext via setApiToken()
let _accessToken = null;
export function setApiToken(token) { _accessToken = token; }
export function getApiToken() { return _accessToken; }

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

api.interceptors.request.use(config => {
  if (_accessToken) config.headers.Authorization = `Bearer ${_accessToken}`;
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
      } catch (_) {
        // Refresh failed → redirect to login
        setApiToken(null);
        window.location.href = '/login';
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

export const updateStoreMasterOpDate = (file, onProgress) => {
  const fd = new FormData();
  fd.append('file', file);
  return api.post('/upload/store-master/update-op-date', fd, {
    headers: { 'Content-Type': 'multipart/form-data' },
    onUploadProgress: e => onProgress && onProgress(Math.round((e.loaded * 100) / e.total)),
  });
};

export const uploadProductMaster = (file, onProgress, mode = 'append') => {
  const fd = new FormData();
  fd.append('file', file);
  fd.append('mode', mode);
  return api.post('/upload/product-master', fd, {
    headers: { 'Content-Type': 'multipart/form-data' },
    onUploadProgress: e => onProgress && onProgress(Math.round((e.loaded * 100) / e.total)),
  });
};

export const deleteProductMaster = () => api.delete('/upload/product-master');

export const getUploadLogs = () => api.get('/upload/logs');

// ── Master Data APIs ─────────────────────────────────────
export const getMasterTableList  = ()               => api.get('/upload/master-table-list');
export const getStoreMaster      = (params)         => api.get('/upload/store-master',         { params });
export const getProductMaster    = (params)         => api.get('/upload/product-master',        { params });
export const exportStoreMaster   = (params, signal) => api.get('/upload/store-master-export',   { params, responseType: 'blob', signal, timeout: 120000 });
export const exportProductMaster = (params, signal) => api.get('/upload/product-master-export', { params, responseType: 'blob', signal, timeout: 120000 });
export const getDashboardStats   = ()               => api.get('/upload/stats');

// ── New Table Management APIs ────────────────────────────
export const detectNewTable = (file) => {
  const fd = new FormData(); fd.append('file', file);
  return api.post('/upload/new-table/detect', fd, { headers: { 'Content-Type': 'multipart/form-data' }, timeout: 1800000 });
};
export const createNewTable = (file, spec, onProgress) => {
  const fd = new FormData();
  if (file) fd.append('file', file);
  fd.append('spec', JSON.stringify(spec));
  return api.post('/upload/new-table/create', fd, {
    headers: { 'Content-Type': 'multipart/form-data' },
    timeout: 1800000,
    onUploadProgress: e => onProgress && e.total && onProgress(Math.round((e.loaded * 100) / e.total)),
  });
};
export const uploadToTable = (file, tableName, mode, onProgress) => {
  const fd = new FormData();
  fd.append('file', file);
  fd.append('tableName', tableName);
  fd.append('mode', mode || 'insert');
  return api.post('/upload/new-table/upload', fd, {
    headers: { 'Content-Type': 'multipart/form-data' },
    timeout: 1800000,
    onUploadProgress: e => onProgress && e.total && onProgress(Math.round((e.loaded * 100) / e.total)),
  });
};
export const listUserTables   = ()     => api.get('/upload/new-table/list');
export const listAllTables    = ()     => api.get('/upload/new-table/all-tables');
// `months` = fiscal months this file covers (array or comma string). PERIOD is stored as the
// month, so a quarter can be split across two files without the second replacing the first.
export const importNationalModel = (file, months, mode, onProgress) => {
  const fd = new FormData(); fd.append('file', file);
  fd.append('months', Array.isArray(months) ? months.join(',') : (months || ''));
  fd.append('mode', mode || 'replace');
  return api.post('/upload/national-model', fd, {
    headers: { 'Content-Type': 'multipart/form-data' }, timeout: 600000,
    onUploadProgress: e => onProgress && e.total && onProgress(Math.round((e.loaded * 100) / e.total)),
  });
};
export const listNationalModelPeriods = () => api.get('/upload/national-model/periods');
// GM MIN/MAX month-wise master — the source of all four GM columns in Fixture Core.
export const importGmMinMax = (file, onProgress) => {
  const fd = new FormData(); fd.append('file', file);
  return api.post('/upload/gm-min-max', fd, {
    headers: { 'Content-Type': 'multipart/form-data' }, timeout: 600000,
    onUploadProgress: e => onProgress && e.total && onProgress(Math.round((e.loaded * 100) / e.total)),
  });
};
export const listGmMinMaxMonths = () => api.get('/upload/gm-min-max/months');
// ST-MAJ CAT FIX master — the SUMMARY sheet of the V-0060 ST-MAJ_CAT DISP workbook,
// unpivoted to one row per store x category x month.
export const importStMajCatFix = (file, onProgress) => {
  const fd = new FormData(); fd.append('file', file);
  return api.post('/upload/st-majcat-fix', fd, {
    headers: { 'Content-Type': 'multipart/form-data' }, timeout: 1_800_000,
    onUploadProgress: e => onProgress && e.total && onProgress(Math.round((e.loaded * 100) / e.total)),
  });
};
export const listStMajCatFixMonths = () => api.get('/upload/st-majcat-fix/months');
// Month-wise store-floor LAYOUT master (MONTH ST-FLR MASTER) — the wide MONTH-WISE sheet
// unpivoted to one row per store x sub-division x month in ST_FLR_SUBDIVISION.
export const importStFlrSubdivMonth = (file, onProgress) => {
  const fd = new FormData(); fd.append('file', file);
  return api.post('/saleplan/st-flr-subdivision-month', fd, {
    headers: { 'Content-Type': 'multipart/form-data' }, timeout: 1_800_000,
    onUploadProgress: e => onProgress && e.total && onProgress(Math.round((e.loaded * 100) / e.total)),
  });
};
export const listStFlrSubdivMonths = () => api.get('/saleplan/st-flr-subdivision-months');
export const getStFlrSubdivMonth   = (params) => api.get('/saleplan/st-flr-subdivision-month', { params });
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

export const downloadSpMasterTemplate = (kind, { fy, months } = {}) =>
  api.get('/upload/space-plan-master/template', {
    params: { kind, ...(fy ? { fy } : {}), ...(months ? { months } : {}) },
    responseType: 'blob',
  });

export const downloadNationalModelTemplate = (shape) =>
  api.get('/upload/national-model/template', { params: { shape }, responseType: 'blob', timeout: 120000 });
export const downloadTableTemplate = (name) => api.get(`/upload/new-table/template/${encodeURIComponent(name)}`, { responseType: 'blob', timeout: 120000 });
// Whole table as CSV, streamed server-side — no row ceiling, so it also covers the
// multi-million-row reference tables that would blow past Excel's sheet limit.
export const exportTableCsv = (name, params) =>
  api.get(`/upload/new-table/export/${encodeURIComponent(name)}`, { params, responseType: 'blob', timeout: 1800000 });
export const getTableData     = (name, params) => api.get(`/upload/new-table/data/${encodeURIComponent(name)}`, { params });
/* The values a column actually holds, over the WHOLE table — what the preview's header
   funnel offers. Filtering the fetched page instead would search 100 rows of millions. */
export const getTableDistinct = (name, params) => api.get(`/upload/new-table/distinct/${encodeURIComponent(name)}`, { params });
export const getUserTableCols = (name) => api.get(`/upload/new-table/columns/${encodeURIComponent(name)}`);
export const dropUserTable    = (name) => api.delete(`/upload/new-table/${encodeURIComponent(name)}`);
export const getTablePrimaryKey = (name) => api.get(`/upload/new-table/primary-key/${encodeURIComponent(name)}`);
// columns: [] drops the PK. Rejects duplicates / >900-byte keys before altering anything.
export const setTablePrimaryKey = (name, columns) =>
  api.put(`/upload/new-table/primary-key/${encodeURIComponent(name)}`, { columns }, { timeout: 600000 });

// ── User Table Preferences ───────────────────────────────
export const getTablePrefs  = (pageId)       => api.get(`/prefs/table/${pageId}`);
export const saveTablePrefs = (pageId, body) => api.put(`/prefs/table/${pageId}`, body);
// Home "Today" bar — data freshness light + admin-kept events (planning-service routes/home.js)
export const getHomeFreshness  = ()         => api.get('/home/freshness', { timeout: 130000 });
export const getHomeEvents     = (all = false) => api.get('/home/events', { params: all ? { all: 1 } : {} });
export const createHomeEvent   = (body)     => api.post('/home/events', body);
export const updateHomeEvent   = (id, body) => api.put(`/home/events/${id}`, body);
export const deleteHomeEvent   = (id)       => api.delete(`/home/events/${id}`);
// Admin-saved shared views (grid / pivot set-up for everyone) — planning-service routes/sharedViews.js
export const getSharedView  = (viewId)       => api.get(`/prefs/view/${encodeURIComponent(viewId)}`);
export const saveSharedView = (viewId, view) => api.put(`/prefs/view/${encodeURIComponent(viewId)}`, { view });

// ── Named column presets (per logged-in user, per page) ──
// Backs the D-Report "Export cols" picker: saving under an existing name overwrites that preset.
export const getColPresets    = (pageId)             => api.get(`/prefs/col-presets/${pageId}`);
export const saveColPreset    = (pageId, name, cols) => api.put(`/prefs/col-presets/${pageId}`, { name, cols });
export const deleteColPreset  = (pageId, id)         => api.delete(`/prefs/col-presets/${pageId}/${id}`);

// ── Sale Plan Config APIs ────────────────────────────────
export const getSalePlanConfigs      = ()     => api.get('/saleplan/configs');
export const getSalePlanAlgoParams   = ()     => api.get('/saleplan/algo-params');
export const saveSalePlanAlgoParams  = (data) => api.post('/saleplan/algo-params', data);
export const getSalePlanProductSeasons = ()   => api.get('/saleplan/product-seasons');

// ── Sale Plan / Explorer APIs ────────────────────────────
export const getWeeks              = ()       => api.get('/saleplan/weeks');
export const getMasterLists        = ()       => api.get('/saleplan/master-lists');
export const getCurrentFy          = ()       => api.get('/saleplan/current-fy');
export const postRefDataExploreAgg = (data)   => api.post('/saleplan/ref-data-explore-agg', data);
export const getRefDataCache       = ()        => api.get('/saleplan/ref-data-cache');
export const clearRefDataCache       = ()        => api.delete('/saleplan/ref-data-cache');
export const deleteRefDataCacheEntry = (idx)    => api.delete(`/saleplan/ref-data-cache/${idx}`);
export const postRefExploreExport  = (data, signal)   => api.post('/saleplan/ref-explore-export', data, { responseType: 'blob', signal });

// ── Ref Data Sync APIs ───────────────────────────────────
export const syncRefData          = (fy, fy_week) => api.post('/upload/sync-ref-data', { fy, fy_week: fy_week || null });
export const getSyncRefDataFys    = ()       => api.get('/upload/sync-ref-data-fys');
export const getSyncRefDataWeeks  = (fy)     => api.get('/upload/sync-ref-data-weeks', { params: { fy } });
export const getSyncRefDataStatus = ()            => api.get('/upload/sync-ref-data-status');
export const getSyncRefDataCount  = ()            => api.get('/upload/sync-ref-data-count');

// ── Monthly Plan Explorer ────────────────────────────────
export const getMonthPlanAllMonths    = ()     => api.get('/saleplan/month-plan-all-months');
export const getMonthPlanRefConfig    = ()     => api.get('/saleplan/month-plan-ref-config');
export const saveMonthPlanRefConfig   = (rows) => api.post('/saleplan/month-plan-ref-config', rows);
// Named, reusable reference periods (saved base-period definitions)
export const listMonthPlanRefPeriods  = ()             => api.get('/saleplan/month-plan-ref-periods');
export const saveMonthPlanRefPeriod   = (name, entries, source = 'LYSP')=> api.post('/saleplan/month-plan-ref-period', { name, entries, source });
export const deleteMonthPlanRefPeriod = (id)           => api.delete(`/saleplan/month-plan-ref-period/${id}`);
export const getWeekPlanRefConfig     = ()     => api.get('/saleplan/week-plan-ref-config');
export const saveWeekPlanRefConfig    = (rows) => api.post('/saleplan/week-plan-ref-config', rows);
export const getReferenceSeasonConfig  = ()     => api.get('/saleplan/reference-season-config');
export const saveReferenceSeasonConfig = (body) => api.post('/saleplan/reference-season-config', body);
export const postMonthPlanAgg      = (data) => api.post('/saleplan/month-plan-agg', data);
export const postMonthPlanExport   = (data, signal) => api.post('/saleplan/month-plan-export', data, { responseType: 'blob', signal });
export const postMonthPlanSave     = (data) => api.post('/saleplan/month-plan-save', data, { timeout: 1800000 });
export const postMonthPlanSaveRows   = (data) => api.post('/saleplan/month-plan-save-rows', data, { timeout: 1800000 });
export const postMonthPlanStage      = (data) => api.post('/saleplan/month-plan-stage',     data, { timeout: 1800000 });
export const postMonthPlanStageFromDb = (data) => api.post('/saleplan/month-plan-stage-from-db', data, { timeout: 120000 });
export const postMonthPlanCommit     = (data) => api.post('/saleplan/month-plan-commit',    data, { timeout: 60000 });
// Background generation job (run server-side, poll for status)
export const postMonthPlanGenerateJob = (data) => api.post('/saleplan/month-plan-generate-job', data);
export const getMonthPlanJob          = (id)   => api.get(`/saleplan/month-plan-job/${id}`);
export const listMonthPlanJobs        = ()     => api.get('/saleplan/month-plan-jobs');
// Unified background-jobs feed + controls (header notification bell)
export const listAllJobs              = ()           => api.get('/saleplan/jobs');
export const cancelJob                = (kind, id)   => api.post(`/saleplan/jobs/${kind}/${encodeURIComponent(id)}/cancel`);
export const deleteJob                = (kind, id)   => api.delete(`/saleplan/jobs/${kind}/${encodeURIComponent(id)}`);
export const clearFinishedJobs        = ()           => api.delete('/saleplan/jobs');
// Weekly Sale (Display) Plan — build KPI dataset from frontend reference week-sets
export const buildWeekDisplayKpi      = (data)       => api.post('/saleplan/week-display-kpi-build', data, { timeout: 600000 });
// New Algo Week Plan — gandola SQL processor on the separate datav2 DB
export const getDatav2Tables          = ()           => api.get('/saleplan/datav2-tables');
export const getDatav2Params          = ()           => api.get('/saleplan/datav2-params');
export const previewDatav2Table       = (table)      => api.post('/saleplan/datav2-preview', { table, limit: 20 });
export const runDatav2DisplayPlan     = (data)       => api.post('/saleplan/datav2-run', data, { timeout: 1800000 });
export const deleteDatav2DisplayPlan  = (data)       => api.post('/saleplan/datav2-delete', data);
// Read-only viewer of ST_FLR_MAJ_CAT_AUTO_GANDOLA (datav2)
export const getDatav2ResultParams    = ()           => api.get('/saleplan/datav2-result-params');
export const getDatav2Result          = (data)       => api.post('/saleplan/datav2-result', data, { timeout: 120000 });
export const exportDatav2Result       = (data, signal) => api.post('/saleplan/datav2-result-export', data, { responseType: 'blob', signal, timeout: 1800000 });
// D-Weekly Plan — AUTO GANDOLA on the DEMANFORCASTING DB (pure-Python pipeline)
export const getDfGandolaParams       = ()           => api.get('/saleplan/df-gandola-params');
export const runDfGandola             = (data)       => api.post('/saleplan/df-gandola-run', data, { timeout: 1800000 });
export const deleteDfGandola          = (data)       => api.post('/saleplan/df-gandola-delete', data);
export const exportDfGandola          = (data, signal) => api.post('/saleplan/df-gandola-result-export', data, { responseType: 'blob', signal, timeout: 1800000 });
export const exportDfGandolaReport    = (data, signal) => api.post('/saleplan/df-gandola-report-export', data, { responseType: 'blob', signal, timeout: 1800000 });
// Background report export — build server-side as a job, poll, then stream-download the ready file
export const startDfReportExport      = (data)       => api.post('/saleplan/df-gandola-report-export-start', data, { timeout: 60000 });
export const getDfReportExportStatus  = (jobId)      => api.get('/saleplan/df-gandola-report-export-status', { params: { job_id: jobId }, timeout: 60000 });
export const dfReportExportFileUrl    = (jobId, part) => `/api/saleplan/df-gandola-report-export-file?job_id=${encodeURIComponent(jobId)}${part ? `&part=${part}` : ''}`;
// Dynamic split levels (Store/Product Master columns) for the D-Report Level dropdown
export const getDfReportSplitLevels   = ()           => api.get('/saleplan/df-gandola-report-split-levels', { timeout: 60000 });
// Unified single-download D-Report export (combined file / split ZIP / formatted ZIP) — one blob
export const downloadDfReport         = (data, signal) => api.post('/saleplan/df-gandola-report-download', data, { responseType: 'blob', signal, timeout: 1800000 });
// Progressive 'rdc_week' export — fetch the per-RDC-week part plan, then pull each part CSV one-by-one
export const getDfReportExportPlan    = (data)       => api.post('/saleplan/df-gandola-report-export-plan', data, { timeout: 120000 });
// One part's CSV (raw or STOCK/SALE template layout) — for the client-orchestrated progressive export (live i/N)
export const getDfReportPartCsv       = (data, signal) => api.post('/saleplan/df-gandola-report-part-csv', data, { responseType: 'arraybuffer', signal, timeout: 1800000 });
export const downloadDfReportPart     = (data, signal) => api.post('/saleplan/df-gandola-report-export-part', data, { responseType: 'blob', signal, timeout: 1800000 });
// Progressive parallel Excel export — one .xlsx per RDC-week-group, built + downloaded on demand
export const downloadDfReportXlsxPart = (data, signal) => api.post('/saleplan/df-gandola-report-export-xlsx-part', data, { responseType: 'blob', signal, timeout: 1800000 });
// Cluster Template (formatted) — one MR-ST-STOCK-N-GND-PLAN workbook per cluster, built from the shared Excel template
export const downloadDfReportTemplatePart = (data, signal) => api.post('/saleplan/df-gandola-cluster-template-xlsx-part', data, { responseType: 'blob', signal, timeout: 1800000 });
export const runAllDfGandola          = (data)       => api.post('/saleplan/df-gandola-run-all', data);
export const runBatchDfGandola        = (data)       => api.post('/saleplan/df-gandola-run-batch', data);
export const getDfGandolaRunAllStatus = (id)         => api.get(`/saleplan/df-gandola-run-all-status/${id}`);
export const getDfReportData          = (data)       => api.post('/saleplan/df-gandola-result', data, { timeout: 120000 });
// D-Weekly Saved — browse auto-snapshotted AUTO GANDOLA runs (session history)
export const getDfGandolaSavedLog        = ()           => api.get('/saleplan/df-gandola-saved-log');
export const deleteDfGandolaSaved        = (ids)        => api.post('/saleplan/df-gandola-saved-delete', { ids });
export const getDfGandolaSavedResult     = (data)       => api.post('/saleplan/df-gandola-saved-result', data, { timeout: 300000 });
export const getDfGandolaSavedColValues  = (data)       => api.post('/saleplan/df-gandola-saved-col-values', data, { timeout: 120000 });
export const getDfGandolaSavedAgg        = (data)       => api.post('/saleplan/df-gandola-saved-agg', data, { timeout: 300000 });
export const getDfGandolaSavedCustom     = (data)       => api.post('/saleplan/df-gandola-saved-custom', data, { timeout: 300000 });
export const exportDfGandolaSaved        = (data, signal) => api.post('/saleplan/df-gandola-saved-export', data, { responseType: 'blob', signal, timeout: 1800000 });
// Background export of a whole saved session — start returns a job_id; poll with
// getDfReportExportStatus and download via dfReportExportFileUrl (shared export-job endpoints).
export const startDfSavedExport          = (data)       => api.post('/saleplan/df-gandola-saved-export-start', data, { timeout: 120000 });
export const cancelDfSavedExport         = (jobId)      => api.post('/saleplan/df-gandola-saved-export-cancel', { job_id: jobId }, { timeout: 30000 });
export const exportDfGandolaSavedCustom  = (data, signal) => api.post('/saleplan/df-gandola-saved-custom-export', data, { responseType: 'blob', signal, timeout: 1800000 });

// ════════════════════════════════════════════════════════════════════════════
// Snowflake D-Weekly — purely-Snowflake sibling (D_WEEKLY_* tables). Mirrors the
// df-gandola functions above but hits /saleplan/sf-gandola-* + /sf-gandola-sync.
// ════════════════════════════════════════════════════════════════════════════
export const getSfGandolaParams       = ()           => api.get('/saleplan/sf-gandola-params');
export const runSfGandola             = (data)       => api.post('/saleplan/sf-gandola-run', data, { timeout: 1800000 });
export const deleteSfGandola          = (data)       => api.post('/saleplan/sf-gandola-delete', data);
export const exportSfGandola          = (data, signal) => api.post('/saleplan/sf-gandola-result-export', data, { responseType: 'blob', signal, timeout: 1800000 });
export const exportSfGandolaReport    = (data, signal) => api.post('/saleplan/sf-gandola-report-export', data, { responseType: 'blob', signal, timeout: 1800000 });
export const startSfReportExport      = (data)       => api.post('/saleplan/sf-gandola-report-export-start', data, { timeout: 60000 });
export const getSfReportExportStatus  = (jobId)      => api.get('/saleplan/sf-gandola-report-export-status', { params: { job_id: jobId }, timeout: 60000 });
export const sfReportExportFileUrl    = (jobId, part) => `/api/saleplan/sf-gandola-report-export-file?job_id=${encodeURIComponent(jobId)}${part ? `&part=${part}` : ''}`;
export const getSfReportSplitLevels   = ()           => api.get('/saleplan/sf-gandola-report-split-levels', { timeout: 60000 });
export const downloadSfReport         = (data, signal) => api.post('/saleplan/sf-gandola-report-download', data, { responseType: 'blob', signal, timeout: 1800000 });
export const getSfReportExportPlan    = (data)       => api.post('/saleplan/sf-gandola-report-export-plan', data, { timeout: 120000 });
export const getSfReportPartCsv       = (data, signal) => api.post('/saleplan/sf-gandola-report-part-csv', data, { responseType: 'arraybuffer', signal, timeout: 1800000 });
export const downloadSfReportPart     = (data, signal) => api.post('/saleplan/sf-gandola-report-export-part', data, { responseType: 'blob', signal, timeout: 1800000 });
export const downloadSfReportXlsxPart = (data, signal) => api.post('/saleplan/sf-gandola-report-export-xlsx-part', data, { responseType: 'blob', signal, timeout: 1800000 });
export const downloadSfReportTemplatePart = (data, signal) => api.post('/saleplan/sf-gandola-cluster-template-xlsx-part', data, { responseType: 'blob', signal, timeout: 1800000 });
export const runAllSfGandola          = (data)       => api.post('/saleplan/sf-gandola-run-all', data);
export const runBatchSfGandola        = (data)       => api.post('/saleplan/sf-gandola-run-batch', data);
export const getSfGandolaRunAllStatus = (id)         => api.get(`/saleplan/sf-gandola-run-all-status/${id}`);
export const getSfReportData          = (data)       => api.post('/saleplan/sf-gandola-result', data, { timeout: 120000 });
export const getSfGandolaSavedLog        = ()           => api.get('/saleplan/sf-gandola-saved-log');
export const deleteSfGandolaSaved        = (ids)        => api.post('/saleplan/sf-gandola-saved-delete', { ids });
export const getSfGandolaSavedResult     = (data)       => api.post('/saleplan/sf-gandola-saved-result', data, { timeout: 300000 });
export const getSfGandolaSavedColValues  = (data)       => api.post('/saleplan/sf-gandola-saved-col-values', data, { timeout: 120000 });
export const getSfGandolaSavedAgg        = (data)       => api.post('/saleplan/sf-gandola-saved-agg', data, { timeout: 300000 });
export const getSfGandolaSavedCustom     = (data)       => api.post('/saleplan/sf-gandola-saved-custom', data, { timeout: 300000 });
export const exportSfGandolaSaved        = (data, signal) => api.post('/saleplan/sf-gandola-saved-export', data, { responseType: 'blob', signal, timeout: 1800000 });
export const startSfSavedExport          = (data)       => api.post('/saleplan/sf-gandola-saved-export-start', data, { timeout: 120000 });
export const cancelSfSavedExport         = (jobId)      => api.post('/saleplan/sf-gandola-saved-export-cancel', { job_id: jobId }, { timeout: 30000 });
export const exportSfGandolaSavedCustom  = (data, signal) => api.post('/saleplan/sf-gandola-saved-custom-export', data, { responseType: 'blob', signal, timeout: 1800000 });
// Snowflake D-Weekly — KPI View (read-only; runs the SP_ST_MAJ_CAT_SAL_STK_FIX_KPI* procs as an async job)
export const getSfKpiParams    = ()        => api.get('/saleplan/sf-kpi-params');
export const startSfKpiRun     = (data)    => api.post('/saleplan/sf-kpi-run-start', data, { timeout: 60000 });
export const getSfKpiRunStatus = (jobId)   => api.get(`/saleplan/sf-kpi-run-status/${jobId}`);
export const cancelSfKpiRun    = (jobId)   => api.post('/saleplan/sf-kpi-run-cancel', { job_id: jobId }, { timeout: 30000 });
export const getSfKpiResult    = (data)    => api.post('/saleplan/sf-kpi-result', data, { timeout: 300000 });
export const getSfKpiAgg       = (data)    => api.post('/saleplan/sf-kpi-agg', data, { timeout: 300000 });
export const saveSfKpi         = (data)    => api.post('/saleplan/sf-kpi-save', data, { timeout: 300000 });
export const getSfKpiSavedLog  = ()        => api.get('/saleplan/sf-kpi-saved-log');
export const deleteSfKpiSaved  = (ids)     => api.post('/saleplan/sf-kpi-saved-delete', { session_ids: ids });
export const exportSfKpi       = (data, signal) => api.post('/saleplan/sf-kpi-export', data, { responseType: 'blob', signal, timeout: 1800000 });
// Snowflake D-Monthly — Article KPI report (read-only; reads MONTH_WISE_ST_ART_FIX_KPI_DATA, no run)
export const getSfArtKpiParams  = ()        => api.get('/saleplan/sf-art-kpi-params');
export const getSfArtKpiResult  = (data)    => api.post('/saleplan/sf-art-kpi-result', data, { timeout: 300000 });
export const getSfArtKpiSummary = (data)    => api.post('/saleplan/sf-art-kpi-summary', data, { timeout: 300000 });
export const exportSfArtKpi     = (data, signal) => api.post('/saleplan/sf-art-kpi-export', data, { responseType: 'blob', signal, timeout: 1800000 });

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
// Snowflake D-Weekly — Sub-Level Plan (read-only; distributes the saved plan across a sub-level by CONT%)
export const getSfSubLevelLevels = ()            => api.get('/saleplan/sf-sublevel-levels');
// Live compute straight off the saved maj-cat plan × CONT (no generated table). Not used by the
// page any more — Report View reads the generated table — kept for ad-hoc/one-off pulls.
export const getSfSubLevelResult = (data)        => api.post('/saleplan/sf-sublevel-result', data, { timeout: 300000 });
export const exportSfSubLevel    = (data, signal) => api.post('/saleplan/sf-sublevel-result-export', data, { responseType: 'blob', signal, timeout: 1800000 });
// Generate — writes each sub-level into its own ST_MAJ_CAT_<SUB>_PLAN table (async job)
export const generateSfSubLevel          = (data) => api.post('/saleplan/sf-sublevel-generate', data, { timeout: 120000 });
export const getSfSubLevelGenerateStatus = (id)   => api.get(`/saleplan/sf-sublevel-generate-status/${id}`);
export const getSfSubLevelGeneratedSummary = ()   => api.get('/saleplan/sf-sublevel-generated-summary', { timeout: 180000 });
// Report View tab — reads back the generated table
export const getSfSubLevelPlanResult = (data)         => api.post('/saleplan/sf-sublevel-plan-result', data, { timeout: 300000 });
export const exportSfSubLevelPlan    = (data, signal) => api.post('/saleplan/sf-sublevel-plan-export', data, { responseType: 'blob', signal, timeout: 1800000 });
// LEGACY snapshot path (no longer used by the page; kept for old saved snapshots)
export const saveSfSubLevel          = (data)        => api.post('/saleplan/sf-sublevel-save', data, { timeout: 1800000 });
export const getSfSubLevelSavedLog   = ()            => api.get('/saleplan/sf-sublevel-saved-log');
export const deleteSfSubLevelSaved   = (ids)         => api.post('/saleplan/sf-sublevel-saved-delete', { ids });
export const getSfSubLevelSavedResult = (data)       => api.post('/saleplan/sf-sublevel-saved-result', data, { timeout: 300000 });
export const exportSfSubLevelSaved   = (data, signal) => api.post('/saleplan/sf-sublevel-saved-export', data, { responseType: 'blob', signal, timeout: 1800000 });
// ── Snowflake D-Monthly — Sub-Level Plan (month-grain twin of the sf-sublevel-* set above) ──
// Same 6 shapes/timeouts; the request body carries `months: ['APR',…]` where the weekly one sends
// `weeks: [1,…]`. There is NO `-params` (the page borrows getSfMonthlyParams) and no legacy saved-*.
export const getSfMonthSubLevelLevels     = ()             => api.get('/saleplan/sf-month-sublevel-levels');
export const getSfMonthSubLevelResult     = (data)         => api.post('/saleplan/sf-month-sublevel-result', data, { timeout: 300000 });
export const exportSfMonthSubLevel        = (data, signal) => api.post('/saleplan/sf-month-sublevel-result-export', data, { responseType: 'blob', signal, timeout: 1800000 });
export const getSfMonthSubLevelPlanResult = (data)         => api.post('/saleplan/sf-month-sublevel-plan-result', data, { timeout: 300000 });
export const exportSfMonthSubLevelPlan    = (data, signal) => api.post('/saleplan/sf-month-sublevel-plan-export', data, { responseType: 'blob', signal, timeout: 1800000 });
// Formatted MR-ST-MJ-<SUB>-MTH-WISE-STOCK-N-GND-PLAN workbook off the Report View selection. The
// sheet's sub-level column is named server-side from the CSV, so no extra argument is needed here.
export const exportSfMonthSubLevelTemplate = (data, signal) => api.post('/saleplan/sf-month-sublevel-template-xlsx', data, { responseType: 'blob', signal, timeout: 1800000 });
// Row count for the whole selection WITHOUT loading the grid — plan-result already returns `total`
// (COUNT(*) over the same WHERE), so limit:1 makes it a cheap pre-flight for the split prompt.
export const countSfMonthSubLevelPlan = (data) => api.post('/saleplan/sf-month-sublevel-plan-result', { ...data, limit: 1 }, { timeout: 300000 });
// Snowflake D-Weekly — Gandola Bulk Upload (writes D_WEEKLY_* tables in Snowflake)
export const uploadSfGandolaTable    = (table, file, onProgress, mode = 'replace') => {
  const fd = new FormData();
  fd.append('file', file);
  fd.append('mode', mode);
  return api.post(`/sf-gandola-sync/upload/${table}`, fd, {
    headers: { 'Content-Type': 'multipart/form-data' },
    onUploadProgress: e => onProgress && e.total && onProgress(Math.round((e.loaded * 100) / e.total)),
    timeout: 600000,
  });
};
export const getSfGandolaUploadStatus  = (jobId)               => api.get(`/sf-gandola-sync/upload/status/${jobId}`);
export const confirmSfGandolaUploadColumns = (jobId, payload)  => api.post(`/sf-gandola-sync/upload/confirm-columns/${jobId}`, payload);
export const cancelSfGandolaUpload     = (jobId)               => api.post(`/sf-gandola-sync/upload/cancel/${jobId}`);
export const getSfGandolaTableData     = (table, params)       => api.get(`/sf-gandola-sync/table/${table}/data`, { params, timeout: 120000 });
export const getSfGandolaTableDistinct = (table, col, search)  => api.get(`/sf-gandola-sync/table/${table}/distinct`, { params: { col, search } });
export const getSfGandolaTableColumns  = (table)               => api.get(`/sf-gandola-sync/table/${table}/columns`);
// Trim leading/trailing spaces on every text column in place (fixes rows loaded before trim-on-load).
// Pass 'all' to clean every D_WEEKLY_* table at once.
export const trimSfGandolaTable        = (table)               => api.post(`/sf-gandola-sync/table/${table}/trim`, {}, { timeout: 300000 });
// Two-way Store Master sync: MSSQL ST_MASTER ⇄ Snowflake ST_MASTER. Returns { jobId };
// poll with getSfGandolaUploadStatus(jobId) (shares the upload job store).
// One-way Product Master hierarchy sync: MSSQL PRODUCT_MASTER → Snowflake PRODUCT_MASTER
// (refreshes SEG/DIV/SUB_DIV/SSN by MAJ_CAT; preserves the density columns). Returns { jobId }.
// Rebuild a month-grain table from its week-grain source (MAX of each month's weeks). Async —
// returns { jobId }, poll with getSfGandolaUploadStatus.
export const deriveSfGandolaTable      = (table)               => api.post(`/sf-gandola-sync/derive/${table}`, {});
// Populate a table by running its Snowflake loader proc (month-wise KPI data). Async — { jobId }.
export const procLoadSfGandolaTable    = (table, body)         => api.post(`/sf-gandola-sync/proc-load/${table}`, body);
// Scoped DELETE on a proc-loaded table — { scope: 'month'|'range'|'loadDate'|'all', ... }.
// Synchronous (one statement, seconds even at 47M rows), so it returns the outcome directly
// rather than a jobId. 5-minute ceiling because a cold warehouse has to resume first.
export const truncateSfGandolaScoped   = (table, body)         => api.post(`/sf-gandola-sync/proc-truncate/${table}`, body, { timeout: 300000 });
// The fiscal years the loader procs can be run for — DIM_CALENDAR.FY_YEAR, i.e. exactly the
// values their `WHERE FY_YEAR = :P_FY_YEAR` month spine can match. Long form, '2026-2027'.
export const getSfGandolaCalendarFys   = ()                    => api.get('/sf-gandola-sync/calendar-fys');

// ════════════════════════════════════════════════════════════════════════════
// Snowflake D-Monthly — month-grain sibling of the Snowflake D-Weekly family.
// Mirrors the sf-gandola-* functions above one-for-one (same sub-path after the
// prefix, same method / timeouts / responseType) but hits /saleplan/sf-monthly-*.
// The run unit is a fiscal MONTH (3-letter APR…MAR) instead of a fiscal week, so
// callers send { fy, month } / { months: [...] } where the weekly path sends
// { fy, week } / { weeks: [...] }. Used by the variant='sfm' pages.
// ════════════════════════════════════════════════════════════════════════════
export const getSfMonthlyParams        = ()           => api.get('/saleplan/sf-monthly-params');
export const runSfMonthly              = (data)       => api.post('/saleplan/sf-monthly-run', data, { timeout: 1800000 });
export const deleteSfMonthly           = (data)       => api.post('/saleplan/sf-monthly-delete', data);
export const exportSfMonthlyReport     = (data, signal) => api.post('/saleplan/sf-monthly-report-export', data, { responseType: 'blob', signal, timeout: 1800000 });
export const runAllSfMonthly           = (data)       => api.post('/saleplan/sf-monthly-run-all', data);
export const runBatchSfMonthly         = (data)       => api.post('/saleplan/sf-monthly-run-batch', data);
export const getSfMonthlyRunAllStatus  = (id)         => api.get(`/saleplan/sf-monthly-run-all-status/${id}`);
export const getSfMonthlyReportData    = (data)       => api.post('/saleplan/sf-monthly-result', data, { timeout: 120000 });
export const getSfMonthlyReportSplitLevels = ()       => api.get('/saleplan/sf-monthly-report-split-levels', { timeout: 60000 });
export const getSfMonthlyReportExportPlan  = (data)   => api.post('/saleplan/sf-monthly-report-export-plan', data, { timeout: 120000 });
export const getSfMonthlyReportPartCsv = (data, signal) => api.post('/saleplan/sf-monthly-report-part-csv', data, { responseType: 'arraybuffer', signal, timeout: 1800000 });
// Space Plan > Gandola Report (DReport variant='splive'): the same five calls, on the SP Live
// table AKS_GOLD.GLD_SP_LIVE (planning-service routes/akash/gandolaReport.js).
export const getSpLiveReportParams      = ()           => api.get('/aks-spaceplan/gandola-report/params', { timeout: 120000 });
export const getSpLiveReportData        = (data)       => api.post('/aks-spaceplan/gandola-report/result', data, { timeout: 300000 });
export const getSpLiveReportSplitLevels = ()           => api.get('/aks-spaceplan/gandola-report/split-levels');
export const getSpLiveReportExportPlan  = (data)       => api.post('/aks-spaceplan/gandola-report/export-plan', data, { timeout: 120000 });
export const getSpLiveReportPartCsv     = (data, signal) => api.post('/aks-spaceplan/gandola-report/part-csv', data, { responseType: 'arraybuffer', signal, timeout: 1800000 });
// Workbook formats: template = 'stock' | 'sale' (MR-ST month sheets) | 'format' (the uploaded template) | 'splayout'.
export const getSpLiveTemplatePart = (data, signal) => api.post('/aks-spaceplan/gandola-report/template-part', data, { responseType: 'blob', signal, timeout: 1800000 });
export const getSpLiveTemplateAll  = (data, signal) => api.post('/aks-spaceplan/gandola-report/template-all', data, { responseType: 'blob', signal, timeout: 1800000 });
// Gandola Report's own template per Format (kind = 'stock' | 'sale' | 'format') — the MIS Reports
// flow: download, Raw row / Data row, Upload Template. STOCK / SALE are its own copies of the MR-ST sheets.
export const getSpLiveTemplate     = (kind) => api.get('/aks-spaceplan/gandola-report/template', { params: { kind }, responseType: 'blob', timeout: 120000 });
export const getSpLiveTemplateInfo = (kind) => api.get('/aks-spaceplan/gandola-report/template/info', { params: { kind } });
export const uploadSpLiveTemplate  = (kind, file, nameRow, dataRow) => {
  const fd = new FormData();
  fd.append('kind', kind);
  fd.append('file', file);
  fd.append('nameRow', String(nameRow));
  fd.append('dataRow', String(dataRow));
  return api.post('/aks-spaceplan/gandola-report/template', fd, { timeout: 300000 });
};
export const downloadSfMonthlyReportTemplatePart = (data, signal) => api.post('/saleplan/sf-monthly-cluster-template-xlsx-part', data, { responseType: 'blob', signal, timeout: 1800000 });
// Download All (STOCK Format) — one whole-scope MR-ST-MTH-WISE-STOCK-N-GND-PLAN workbook.
// Server streams it to a temp file and pipes it back (the in-memory builder OOMs at this size),
// so allow a long timeout.
export const downloadSfMonthlyReportTemplateAll = (data, signal) => api.post('/saleplan/sf-monthly-report-template-all-xlsx', data, { responseType: 'blob', signal, timeout: 1800000 });// Background export-job endpoints (shared by the Report + Saved pages)
// Rebuild All — one job that regenerates the plan, the three Store Floor roll-ups and every
// Sub-Level for a whole FY. Returns a job_id immediately; poll the status.
export const sfMonthlyRebuildAll       = (data)  => api.post('/saleplan/sf-monthly-rebuild-all', data, { timeout: 60000 });
export const sfMonthlyRebuildAllStatus = (jobId) => api.get(`/saleplan/sf-monthly-rebuild-all-status/${jobId}`);
export const sfMonthlyRebuildAllCancel = (jobId) => api.post(`/saleplan/sf-monthly-rebuild-all-cancel/${jobId}`);export const getSfMonthlyReportExportStatus = (jobId) => api.get('/saleplan/sf-monthly-report-export-status', { params: { job_id: jobId }, timeout: 60000 });
export const sfMonthlyReportExportFileUrl   = (jobId, part) => `/api/saleplan/sf-monthly-report-export-file?job_id=${encodeURIComponent(jobId)}${part ? `&part=${part}` : ''}`;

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
export const loadSfVarPo = (d) => api.post('/saleplan/sf-var-po-load', d, { timeout: 600000 });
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
export const allocGapDumpNow   = (d) => api.post('/saleplan/sf-alloc-gap-dump-now', d, { timeout: 120000 });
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
export const getSfAllocValues  = (d, signal) => api.post('/saleplan/sf-alloc-values', d, { signal, timeout: 300000 });
// One column's own vocabulary, for the header menu's tick-list — fetched when a menu is opened.
export const getSfAllocColValues = (d, signal) => api.post('/saleplan/sf-alloc-col-values', d, { signal, timeout: 300000 });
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
export const getSfMisMonitorHealth   = (days = 7)               => api.get('/saleplan/sf-mis-monitor-health', { params: { days }, timeout: 300000 });
export const clearSfMisMonitorCache  = ()                       => api.post('/saleplan/sf-mis-monitor-cache-clear', {}, { timeout: 30000 });
/* Loads one gap range through the SAME endpoint the "Load from proc" panel uses — see the
   server-side note. 15 min: the stock proc is ~19.7M rows a day. */
export const loadSfMisGap = (body) => api.post('/saleplan/sf-mis-monitor-load-gap', body, { timeout: 900000 });

// D-Monthly Saved — browse auto-snapshotted monthly runs
export const getSfMonthlySavedLog       = ()           => api.get('/saleplan/sf-monthly-saved-log');
export const deleteSfMonthlySaved       = (ids)        => api.post('/saleplan/sf-monthly-saved-delete', { ids });
export const getSfMonthlySavedResult    = (data)       => api.post('/saleplan/sf-monthly-saved-result', data, { timeout: 300000 });
export const getSfMonthlySavedColValues = (data)       => api.post('/saleplan/sf-monthly-saved-col-values', data, { timeout: 120000 });
export const getSfMonthlySavedAgg       = (data)       => api.post('/saleplan/sf-monthly-saved-agg', data, { timeout: 300000 });
export const getSfMonthlySavedCustom    = (data)       => api.post('/saleplan/sf-monthly-saved-custom', data, { timeout: 300000 });
export const exportSfMonthlySavedCustom = (data, signal) => api.post('/saleplan/sf-monthly-saved-custom-export', data, { responseType: 'blob', signal, timeout: 1800000 });
export const startSfMonthlySavedExport  = (data)       => api.post('/saleplan/sf-monthly-saved-export-start', data, { timeout: 120000 });
export const cancelSfMonthlySavedExport = (jobId)      => api.post('/saleplan/sf-monthly-saved-export-cancel', { job_id: jobId }, { timeout: 30000 });

// ── STATE-SSN MODEL CONT% — the STATE x SSN seasonal contribution plane ───────
// Endpoint names mirror the df-* planes so this block reads like every other one,
// but the plane is not a df-* sibling: its period axis is one PERIOD string (no
// FY/week), it has no engine run, and it is editable — /save posts MANUAL W CONT%
// overrides and the engine re-derives that state's six rows.
// The Excel import goes through /upload (multer writes the file, planning-service
// hands ml-engine the path) exactly as the National Model import does.
export const importStateSsnModel      = (file, period, reconcileOnly, onProgress) => {
  const fd = new FormData(); fd.append('file', file);
  fd.append('period', period || '');
  fd.append('reconcileOnly', reconcileOnly ? '1' : '0');
  return api.post('/upload/state-ssn-model', fd, {
    headers: { 'Content-Type': 'multipart/form-data' }, timeout: 1800000,
    onUploadProgress: e => onProgress && e.total && onProgress(Math.round((e.loaded * 100) / e.total)),
  });
};
export const getStateSsnParams        = ()           => api.get('/saleplan/state-ssn-model-params');
export const getStateSsnPeriods       = ()           => api.get('/saleplan/state-ssn-model-periods');
export const getStateSsnResult        = (data)       => api.post('/saleplan/state-ssn-model-result', data, { timeout: 300000 });
export const getStateSsnColValues     = (data)       => api.post('/saleplan/state-ssn-model-col-values', data, { timeout: 60000 });
export const getStateSsnSummary       = (data)       => api.post('/saleplan/state-ssn-model-summary', data, { timeout: 120000 });
export const saveStateSsnModel        = (data)       => api.post('/saleplan/state-ssn-model-save', data, { timeout: 300000 });
export const recomputeStateSsnModel   = (data)       => api.post('/saleplan/state-ssn-model-recompute', data, { timeout: 600000 });
export const exportStateSsnResult     = (data, signal) => api.post('/saleplan/state-ssn-model-result-export', data, { responseType: 'blob', signal, timeout: 1800000 });
export const exportStateSsnXlsx       = (data, signal) => api.post('/saleplan/state-ssn-model-result-export-xlsx', data, { responseType: 'blob', signal, timeout: 1800000 });

// ── AKASH SIR MODULE — the SNOWFLAKE twin of the block above ──────────────────
// Different tables (V2RETAIL.AKS_BRONZE/AKS_SILVER/AKS_GOLD, db-scripts 319-323),
// different permission (aks_state_ssn:view), different prefix (/aks-state-ssn).
// It is NOT a drop-in replacement for the getStateSsn* calls: the two planes have
// not been reconciled row for row, so a component must read from one or the other,
// never mix them. The `Aks` in every name is what keeps a call site honest.
//
// THERE IS NO UPLOAD. Both planes derive from GOLD.V_GND_PLAN_BASE through the SQL
// build views (db-scripts/325, /326), so a "load" is a period-scoped rebuild rather
// than a file. The multipart importAksStateSsn/importAksStateMajcat helpers that used
// to live here were removed with the Excel importers — the routes they posted to no
// longer exist, so a leftover call would 404 rather than fail loudly.
export const buildAksStateSsn         = (period)     => api.post('/aks-state-ssn/ssn/build', { period }, { timeout: 600000 });
export const buildAksStateMajcat      = (period)     => api.post('/aks-state-ssn/majcat/build', { period }, { timeout: 600000 });
export const getAksStateSsnPeriods    = ()           => api.get('/aks-state-ssn/ssn/periods');
export const getAksStateSsnRows       = (params)     => api.get('/aks-state-ssn/ssn/rows', { params, timeout: 300000 });
export const validateAksStateSsn      = (period)     => api.post('/aks-state-ssn/ssn/validate', { period }, { timeout: 300000 });
export const getAksStateMajcatPeriods = ()           => api.get('/aks-state-ssn/majcat/periods');
export const getAksStateMajcatRows    = (params)     => api.get('/aks-state-ssn/majcat/rows', { params, timeout: 300000 });
export const validateAksStateMajcat   = (period)     => api.post('/aks-state-ssn/majcat/validate', { period }, { timeout: 300000 });
// The maj-cat plane's own check: each (STATE, SSN) group's maj-cat rows must sum
// back to the STATE-SSN fix they were renormalised onto.
export const getAksStateMajcatRollup  = (params)     => api.get('/aks-state-ssn/majcat/season-rollup', { params, timeout: 300000 });
export const getAksStateSsnRuns       = (params)     => api.get('/aks-state-ssn/runs', { params });
// MANUAL W CONT% — the one input with no warehouse source, held in the editable
// Silver table SLV_STATE_SSN_MANUAL_OVERRIDE. Saving does NOT recompute: the plane
// picks the override up on the next build, so the UI must build after saving.
// The workbook's REF-n reference blocks, from Snowflake (db-scripts/331). Six blocks
// x 14 measures per (STATE, SSN). Display only — nothing computes from them.
export const getAksStateSsnReference  = (params)     => api.get('/aks-state-ssn/state-ssn-model/reference', { params, timeout: 300000 });
// NATIONAL MAJ_CAT MODEL — the four model views (db-scripts/333). Its own table,
// loaded from the planners' workbook; nothing here writes.
export const getAksNatModelPeriods = ()       => api.get('/aks-state-ssn/nat-model/periods');
export const getAksNatModelNational = (params) => api.get('/aks-state-ssn/nat-model/national', { params, timeout: 300000 });
export const getAksNatModelState    = (params) => api.get('/aks-state-ssn/nat-model/state',    { params, timeout: 300000 });
export const getAksNatModelPuja     = (params) => api.get('/aks-state-ssn/nat-model/puja',     { params, timeout: 300000 });
export const getAksNatModelWinter   = (params) => api.get('/aks-state-ssn/nat-model/winter',   { params, timeout: 300000 });
// ── NAT MODEL STUDIO (db-scripts/345) ───────────────────────────────────────────
// Named runs over the STATE x MAJ_CAT plane. Each run materialises its own result
// table and is exported wide (product hierarchy + all reference blocks + algo cols).
//
// IT DOES NOT BUILD THE PLANE. Building lives in ml-engine and is reached through
// buildAksStateMajcat above; runNatModel 409s with needsBuild:true when the plane is
// empty for the period. The page orchestrates build-then-run so the allocation logic
// keeps exactly one writer. See planning-service/src/routes/akash/natModelRun.js.
export const getNatModelShapes   = ()        => api.get('/aks-nat-model/shapes');
export const getNatModelPeriods  = ()        => api.get('/aks-nat-model/periods');
/* WHICH WEEKS AN END DATE MEANS, for the week-anchored algos (LW / LW4 / LYSP_WK).
   Answered by the server rather than worked out in the page, because the window rule
   belongs to the run — see measureRefCteWeek — and a range the form computed itself
   could disagree with the one the model reads. */
export const getNatModelWeekWindow = (end, weeks) =>
  api.get('/aks-nat-model/week-window', { params: { end, weeks } });
// Model TYPES are data, not code (db-scripts/346). A type is one (band, level) pair:
// band = which numbers (STATE / STATE_PUJA / WINTER), level = what a row is. The four
// built-ins are merged in by the server and cannot be deleted - saved runs name them.
export const createNatModelDef   = (data)    => api.post('/aks-nat-model/shapes', data);
/* Saves the current SETUP — months and references — onto an existing model
   type. The shape (band, grain, source) is not editable this way; that is
   what creating a type is for. See PATCH /shapes/:defId. */
export const updateNatModelDef   = (defId, data) => api.patch(`/aks-nat-model/shapes/${defId}`, data);
export const deleteNatModelDef   = (defId)   => api.delete(`/aks-nat-model/shapes/${defId}`);
/* Bands are user-defined too (db-scripts/370): a band is a name over a DIM_TYPE the
   dimension carries plus an optional season set. The built-in three are served by
   /shapes like any other and simply cannot be deleted. */
export const createNatModelBand  = (data)    => api.post('/aks-nat-model/bands', data);
export const deleteNatModelBand  = (bandId)  => api.delete(`/aks-nat-model/bands/${bandId}`);
/* Measure references (db-scripts/372): a NAMED SET OF MONTHS whose sale, GM and stock
   are averaged and carried beside the model, one four-column block each. The Fixture
   Core reference, which is where the shape and the LYSP / ACT vocabulary come from.
   They replaced the single measure-month picker: one month is just a reference with one
   month in it. */
export const createNatModelMeasureRef = (data)  => api.post('/aks-nat-model/measure-refs', data);
export const deleteNatModelMeasureRef = (refId) => api.delete(`/aks-nat-model/measure-refs/${refId}`);
// The column reference the Info page renders. Served rather than written in the UI so a
// formula is documented next to the SQL that implements it - and the shape test asserts
// every emittable column has an entry and every entry is emittable, so it cannot drift.
export const getNatModelColumns  = (params)  => api.get('/aks-nat-model/columns', { params });
// Which months the measure block can serve. Read from what EXISTS, not generated from
// the calendar: offering an unbuilt month would return a sheet of NULLs (db-scripts/348).
export const getNatModelMeasureMonths = () => api.get('/aks-nat-model/measure-months');
export const getNatModelCount    = (params)  => api.get('/aks-nat-model/preview-count', { params, timeout: 300000 });
export const runNatModel         = (data)    => api.post('/aks-nat-model/run', data, { timeout: 120000 });
export const getNatModelRunStatus= (runId)   => api.get(`/aks-nat-model/run/status/${runId}`);
export const getNatModelRuns     = (params)  => api.get('/aks-nat-model/runs', { params });
/* ── REFERENCE BLOCKS IN NUMBERED ORDER, ON THE WAY IN ────────────────────
   A planner names references REF_1, REF_2, REF_3 and reads the blocks in that
   order. The order a sheet was BUILT in is the order its reference ids happened
   to sit in, which came out REF_4, REF_3, REF_2, REF_1.

   THE SERVICE ORDERS THEM TOO, in loadRun, and that is the fix that reaches the
   Excel and CSV exports. This one exists because a run's column list is STORED:
   every sheet built before the service was fixed still holds the old order, a
   cached preview response still carries it, and a base sheet is built by
   natModelBaseGrain, which has its own column assembly. Doing it here as well
   makes the grid right whatever reached the browser.

   COLUMNS AND CELLS MOVE TOGETHER, and that is the whole risk in this function.
   `rows` are POSITIONAL arrays aligned to `columns`, so reordering the headers
   alone would put every reference number under the wrong values — a far worse bug
   than the one being fixed. A single permutation is built once and applied to
   both, and a sheet already in order is returned untouched.

   ONLY THE REFERENCE POSITIONS MOVE. The grain columns, MODEL_FIX, CONT_PCT and
   everything else keep their index, so a block lands exactly where a block was. */
export const orderRefBlocks = (data) => {
  const cols = data && data.columns;
  if (!Array.isArray(cols) || !cols.length) return data;

  const at = [];                      // the positions reference columns occupy
  const byPrefix = new Map();         // REF_n -> the indices of its own columns
  cols.forEach((c, i) => {
    const m = /^(REF_(\d+))_/.exec(String(c));
    if (!m) return;
    at.push(i);
    if (!byPrefix.has(m[1])) byPrefix.set(m[1], { n: Number(m[2]), idx: [] });
    byPrefix.get(m[1]).idx.push(i);
  });
  /* One block cannot be out of order with itself; none means this is not a sheet
     with references on it. */
  if (byPrefix.size < 2) return data;

  const flat = [...byPrefix.values()]
    .sort((a, b) => a.n - b.n)
    .reduce((acc, g) => acc.concat(g.idx), []);
  if (flat.every((src, k) => src === at[k])) return data;   // already in sequence

  const perm = cols.map((_, i) => i);
  at.forEach((pos, k) => { perm[pos] = flat[k]; });
  return {
    ...data,
    columns: perm.map(i => cols[i]),
    rows: Array.isArray(data.rows)
      ? data.rows.map(r => (Array.isArray(r) ? perm.map(i => r[i]) : r))
      : data.rows,
  };
};

export const getNatModelPreview  = (runId, params) =>
  api.get(`/aks-nat-model/run/${runId}/preview`, { params, timeout: 300000 })
    /* Wrapped at the ONE call both the Studio and the Report go through, so
       neither page can be left showing a different order from the other. */
    .then(r => ({ ...r, data: orderRefBlocks(r.data) }));
export const deleteNatModelRun   = (runId)   => api.delete(`/aks-nat-model/run/${runId}`);
// The report view's shape and its totals. Totals are aggregated over the WHOLE
// result table server-side — the preview only returns a page, so summing what is
// on screen would put a confident wrong number at the foot of the report.
export const getNatModelReport   = (runId)   => api.get(`/aks-nat-model/run/${runId}/report`, { timeout: 300000 });
// The store combinations that EXIST, for the AUTO_MODEL_FIX rule builder — read
// from the 666-row store master, not from the seven-million-row plan base.
export const getNatModelStoreCombos = (keys) =>
  api.get('/aks-nat-model/store-combos', { params: { keys: keys.join('|') } });

// The download. A hidden anchor, NOT window.location — a same-tab navigation cancels
// any in-flight XHR on the page. NO download attribute, so the server's
// Content-Disposition filename wins and the file is named for the run. And NO
// responseType:'blob': axios would buffer the whole file in the JS heap with no
// progress, which is why "Export CSV" once looked like it did nothing. Copied
// deliberately from articleApi.exportRun in akashApi.js.
export const exportNatModelRun = async (runId, format = 'csv', levels = []) => {
  const { data } = await api.post(`/aks-nat-model/run/${runId}/export-ticket`);
  const base = api.defaults.baseURL || '';
  // One sheet per level, .xlsx only — a CSV has one sheet by definition.
  const lv = (format === 'xlsx' && levels.length)
    ? `&levels=${encodeURIComponent(levels.join('|'))}` : '';
  const url = `${base}/aks-nat-model/run/${runId}/export`
            + `?format=${encodeURIComponent(format)}&ticket=${encodeURIComponent(data.ticket)}${lv}`;
  const a = document.createElement('a');
  a.href = url; a.rel = 'noopener';
  document.body.appendChild(a); a.click(); a.remove();
  return data;   // { rows, columns, expiresInSeconds }
};

/* ── OPEN THE RUN IN DESKTOP EXCEL, WITHOUT A FILE ON DISK ──────────────────
   `ms-excel:ofv|u|<url>` is Office's URI scheme: Windows hands the URL to Excel
   and EXCEL fetches it. Nothing lands in Downloads and there is no Save dialog —
   the workbook opens straight in the app, which is the whole point of this over
   exportNatModelRun's anchor.

   THE URL MUST BE ABSOLUTE. Excel is a different process with no notion of the
   page's origin, so a baseURL of '/api' would reach it as a path it cannot
   resolve. Built off window.location.origin, which in dev is the Vite server and
   in production the gateway — either way a host Excel can open over HTTP.

   TICKETED, BECAUSE EXCEL CANNOT SEND A HEADER. The ticket is the same two-minute
   one-run token the download uses (natModelRunExportFile.js). That lifetime is
   why this OPENS a workbook rather than creating a refreshable connection: by the
   time anyone presses Refresh the ticket is long dead. Excel's own "Refresh" is
   not what this offers — reopening from the page is.

   THE URL ENDS IN .xlsx AND CARRIES NO QUERY STRING, and both of those are
   requirements rather than taste. Office resolves the verb by READING the URL
   before it fetches anything: pointed at `/export?format=xlsx` it answered "Office
   doesn't recognize the command it was given", because the extension was in a
   query parameter it never reads and the `?`/`&` sat inside a command argument
   that is delimited by `|`. The ticket and the filename are path segments for
   exactly that reason — see the matching route in natModelRunExportFile.js.

   RESOLVES TO false WHEN NOTHING HANDLED IT. A protocol nobody registered — no
   desktop Excel, or a Mac or Linux box — fails silently at the OS level: the
   browser reports no error and the page keeps its focus. That is what the caller
   needs to know to offer the plain download instead, so it is detected here by
   watching for the blur that a successful hand-off causes. */
export const openNatModelRunInExcel = async (runId, name = '') => {
  const { data } = await api.post(`/aks-nat-model/run/${runId}/export-ticket`);
  const base = api.defaults.baseURL || '';
  const root = /^https?:\/\//i.test(base) ? base
             : `${window.location.origin}${base.startsWith('/') ? '' : '/'}${base}`;
  /* The tab's name in Excel. Reduced to what the route accepts — letters,
     digits, spaces, dot, dash, underscore — so a model called "WINTER/NON PUJA"
     cannot put a slash in the path and silently 404. */
  const file = `${(String(name || 'NAT_MODEL').replace(/[^A-Za-z0-9 ._-]+/g, '_').slice(0, 100)
                  || 'NAT_MODEL')}.xlsx`;
  const url = `${root}/aks-nat-model/run/${runId}/xlsx`
            + `/${encodeURIComponent(data.ticket)}/${encodeURIComponent(file)}`;

  const handed = new Promise((resolve) => {
    const ok = () => { cleanup(); resolve(true); };
    const cleanup = () => {
      window.removeEventListener('blur', ok);
      document.removeEventListener('visibilitychange', vis);
      clearTimeout(timer);
    };
    const vis = () => { if (document.hidden) ok(); };
    window.addEventListener('blur', ok);
    document.addEventListener('visibilitychange', vis);
    const timer = setTimeout(() => { cleanup(); resolve(false); }, 2500);
  });

  /* An iframe, not window.location: navigating the tab to an unhandled protocol
     leaves the page on an error in some browsers, and this one has a grid on it
     that would be thrown away. */
  const f = document.createElement('iframe');
  f.style.display = 'none';
  f.src = `ms-excel:ofv|u|${url}`;
  document.body.appendChild(f);
  const opened = await handed;
  setTimeout(() => f.remove(), 10000);
  return { ...data, opened, url };
};

// ── NAT Model · Verticle Day 18M ───────────────────────────────────────────
// The day-grain snapshot of V2RETAIL.SILVER.VW_ST_MJ_VERTICLE_DAY_18M. Fetch
// truncates AKS_SILVER.SLV_ST_MJ_VERTICLE_DAY_18M and reloads it from the view;
// it returns a job id IMMEDIATELY (30M rows is minutes of warehouse time) and the
// page polls the status. See planning-service/src/routes/akash/natModelVerticleDay.js.
export const fetchNatVerticleDay       = ()             => api.post('/aks-nat-model/verticle-day/fetch');
export const getNatVerticleDayStatus   = (jobId)        => api.get(`/aks-nat-model/verticle-day/fetch/status/${jobId}`);
export const getNatVerticleDayInfo     = ()             => api.get('/aks-nat-model/verticle-day/info', { timeout: 300000 });
export const getNatVerticleDayLogs     = ()             => api.get('/aks-nat-model/verticle-day/logs');
export const getNatVerticleDayData     = (params)       => api.get('/aks-nat-model/verticle-day/data', { params, timeout: 300000 });
export const getNatVerticleDayDistinct = (col, search)  =>
  api.get('/aks-nat-model/verticle-day/data/distinct', { params: { col, search }, timeout: 120000 });
/* Pivoted .xlsx — one column per day in the window, one row per store x maj-cat,
   for the single `measure` asked for. A blob rather than the ticket-and-navigate
   dance the Studio export uses: pivoting collapses a 40-day range from 1.38M rows
   to 106k, so this file is tens of MB and passing it through the heap is fine.
   Half-hour timeout — the window can be 400 days and the scan is the whole table
   for those days. */
export const exportNatVerticleDay = (params) =>
  api.get('/aks-nat-model/verticle-day/data/export',
          { params, responseType: 'blob', timeout: 1800000 });

/* NAT Model > Month Sale & Stock — live ST x MAJ_CAT x SSN per month (VBRP + ET_STOCK_DATA).
   Run is a job: POST returns a jobId, poll status, then page/export by run id. */
export const runNatMonthSS        = (body)   => api.post('/aks-nat-model/month-ss/run', body);
export const getNatMonthSSStatus  = (jobId)  => api.get(`/aks-nat-model/month-ss/status/${jobId}`);
export const getNatMonthSSData    = (params) => api.get('/aks-nat-model/month-ss/data', { params, timeout: 300000 });
export const getNatMonthSSInfo    = ()       => api.get('/aks-nat-model/month-ss/info');
export const getNatMonthSSOptions = ()       => api.get('/aks-nat-model/month-ss/options', { timeout: 300000 });
export const exportNatMonthSS     = (run, view = {}) =>
  api.get('/aks-nat-model/month-ss/export', { params: { run, ...view }, responseType: 'blob', timeout: 1800000 });
// One header filter's tick list over the current view (layout, group by, other filters).
export const getNatMonthSSValues  = (params) => api.get('/aks-nat-model/month-ss/values', { params, timeout: 300000 });
// Saved results: a frozen snapshot of the view (Month S&S Saved page).
export const saveNatMonthSS        = (body)   => api.post('/aks-nat-model/month-ss/save', body, { timeout: 1800000 });
export const listNatMonthSSSaved   = ()       => api.get('/aks-nat-model/month-ss/saved');
export const getNatMonthSSSaved    = (id, params) => api.get(`/aks-nat-model/month-ss/saved/${id}`, { params, timeout: 300000 });
export const deleteNatMonthSSSaved = (id)     => api.delete(`/aks-nat-model/month-ss/saved/${id}`);
export const exportNatMonthSSSaved = (id)     => api.get(`/aks-nat-model/month-ss/saved/${id}/export`, { responseType: 'blob', timeout: 1800000 });

export const getAksStateSsnOverrides  = (period)     => api.get('/aks-state-ssn/state-ssn-model/overrides', { params: { period } });
export const saveAksStateSsnOverrides = (data)       => api.post('/aks-state-ssn/state-ssn-model/overrides', data, { timeout: 300000 });

// Store Division Plan — independent Store × Division engine (DEMANFORCASTING)
export const getDivisionParams        = ()           => api.get('/saleplan/df-division-params');
export const runDivision              = (data)       => api.post('/saleplan/df-division-run', data, { timeout: 1800000 });
export const runAllDivision           = (data)       => api.post('/saleplan/df-division-run-all', data);
export const runBatchDivision         = (data)       => api.post('/saleplan/df-division-run-batch', data);
export const getDivisionRunAllStatus  = (id)         => api.get(`/saleplan/df-division-run-all-status/${id}`);
export const getDivisionResult        = (data)       => api.post('/saleplan/df-division-result', data, { timeout: 300000 });
export const getDivisionAgg           = (data)       => api.post('/saleplan/df-division-agg', data, { timeout: 120000 });
export const getDivisionColValues     = (data)       => api.post('/saleplan/df-division-col-values', data, { timeout: 60000 });
export const exportDivisionResult     = (data, signal) => api.post('/saleplan/df-division-result-export', data, { responseType: 'blob', signal, timeout: 1800000 });
export const exportDivisionXlsx       = (data, signal) => api.post('/saleplan/df-division-result-export-xlsx', data, { responseType: 'blob', signal, timeout: 1800000 });
export const exportDivisionSplit      = (data, signal) => api.post('/saleplan/df-division-result-split-export', data, { responseType: 'blob', signal, timeout: 1800000 });
export const getDivisionSavedLog      = ()           => api.get('/saleplan/df-division-saved-log');
export const deleteDivisionSaved      = (ids)        => api.post('/saleplan/df-division-saved-delete', { ids });
export const getDivisionCustom        = (data)       => api.post('/saleplan/df-division-saved-custom', data, { timeout: 300000 });
export const exportDivisionCustom     = (data, signal) => api.post('/saleplan/df-division-saved-custom-export', data, { responseType: 'blob', signal, timeout: 1800000 });

// Store FLR Subdivision Plan — independent Store × Floor × Sub-Division engine (DEMANFORCASTING)
export const getSubdivParams          = ()           => api.get('/saleplan/df-subdiv-params');
export const runSubdiv                = (data)       => api.post('/saleplan/df-subdiv-run', data, { timeout: 1800000 });
export const runAllSubdiv             = (data)       => api.post('/saleplan/df-subdiv-run-all', data);
export const runBatchSubdiv           = (data)       => api.post('/saleplan/df-subdiv-run-batch', data);
export const getSubdivRunAllStatus    = (id)         => api.get(`/saleplan/df-subdiv-run-all-status/${id}`);
export const getSubdivResult          = (data)       => api.post('/saleplan/df-subdiv-result', data, { timeout: 300000 });
export const getSubdivAgg             = (data)       => api.post('/saleplan/df-subdiv-agg', data, { timeout: 120000 });
export const getSubdivColValues       = (data)       => api.post('/saleplan/df-subdiv-col-values', data, { timeout: 60000 });
export const exportSubdivResult       = (data, signal) => api.post('/saleplan/df-subdiv-result-export', data, { responseType: 'blob', signal, timeout: 1800000 });
export const exportSubdivXlsx         = (data, signal) => api.post('/saleplan/df-subdiv-result-export-xlsx', data, { responseType: 'blob', signal, timeout: 1800000 });
export const exportSubdivSplit        = (data, signal) => api.post('/saleplan/df-subdiv-result-split-export', data, { responseType: 'blob', signal, timeout: 1800000 });
export const getSubdivSavedLog        = ()           => api.get('/saleplan/df-subdiv-saved-log');
export const deleteSubdivSaved        = (ids)        => api.post('/saleplan/df-subdiv-saved-delete', { ids });
export const getSubdivCustom          = (data)       => api.post('/saleplan/df-subdiv-saved-custom', data, { timeout: 300000 });
export const exportSubdivCustom       = (data, signal) => api.post('/saleplan/df-subdiv-saved-custom-export', data, { responseType: 'blob', signal, timeout: 1800000 });

// Store Seg Plan — independent Store × Segment engine (DEMANFORCASTING)
export const getSegParams             = ()           => api.get('/saleplan/df-seg-params');
export const runSeg                   = (data)       => api.post('/saleplan/df-seg-run', data, { timeout: 1800000 });
export const runAllSeg                = (data)       => api.post('/saleplan/df-seg-run-all', data);
export const runBatchSeg              = (data)       => api.post('/saleplan/df-seg-run-batch', data);
export const getSegRunAllStatus       = (id)         => api.get(`/saleplan/df-seg-run-all-status/${id}`);
export const getSegResult             = (data)       => api.post('/saleplan/df-seg-result', data, { timeout: 300000 });
export const getSegAgg                = (data)       => api.post('/saleplan/df-seg-agg', data, { timeout: 120000 });
export const getSegColValues          = (data)       => api.post('/saleplan/df-seg-col-values', data, { timeout: 60000 });
export const exportSegResult          = (data, signal) => api.post('/saleplan/df-seg-result-export', data, { responseType: 'blob', signal, timeout: 1800000 });
export const exportSegXlsx            = (data, signal) => api.post('/saleplan/df-seg-result-export-xlsx', data, { responseType: 'blob', signal, timeout: 1800000 });
export const exportSegSplit           = (data, signal) => api.post('/saleplan/df-seg-result-split-export', data, { responseType: 'blob', signal, timeout: 1800000 });
export const getSegSavedLog           = ()           => api.get('/saleplan/df-seg-saved-log');
export const deleteSegSaved           = (ids)        => api.post('/saleplan/df-seg-saved-delete', { ids });
export const getSegCustom             = (data)       => api.post('/saleplan/df-seg-saved-custom', data, { timeout: 300000 });
export const exportSegCustom          = (data, signal) => api.post('/saleplan/df-seg-saved-custom-export', data, { responseType: 'blob', signal, timeout: 1800000 });

// ════════════════════════════════════════════════════════════════════════════
// Snowflake Store-Hierarchy — Division / FLR Subdivision / Seg (purely Snowflake,
// native stored procedures over D_WEEKLY_* tables). Mirror the df-* blocks above.
// ════════════════════════════════════════════════════════════════════════════
export const getSfDivisionParams        = ()           => api.get('/saleplan/sf-division-params');
export const runSfDivision              = (data)       => api.post('/saleplan/sf-division-run', data, { timeout: 1800000 });
export const runAllSfDivision           = (data)       => api.post('/saleplan/sf-division-run-all', data);
export const runBatchSfDivision         = (data)       => api.post('/saleplan/sf-division-run-batch', data);
export const getSfDivisionRunAllStatus  = (id)         => api.get(`/saleplan/sf-division-run-all-status/${id}`);
export const getSfDivisionResult        = (data)       => api.post('/saleplan/sf-division-result', data, { timeout: 300000 });
export const getSfDivisionAgg           = (data)       => api.post('/saleplan/sf-division-agg', data, { timeout: 120000 });
export const getSfDivisionColValues     = (data)       => api.post('/saleplan/sf-division-col-values', data, { timeout: 60000 });
export const exportSfDivisionResult     = (data, signal) => api.post('/saleplan/sf-division-result-export', data, { responseType: 'blob', signal, timeout: 1800000 });
export const exportSfDivisionXlsx       = (data, signal) => api.post('/saleplan/sf-division-result-export-xlsx', data, { responseType: 'blob', signal, timeout: 1800000 });
export const exportSfDivisionSplit      = (data, signal) => api.post('/saleplan/sf-division-result-split-export', data, { responseType: 'blob', signal, timeout: 1800000 });
export const getSfDivisionSavedLog      = ()           => api.get('/saleplan/sf-division-saved-log');
export const deleteSfDivisionSaved      = (ids)        => api.post('/saleplan/sf-division-saved-delete', { ids });
export const getSfDivisionCustom        = (data)       => api.post('/saleplan/sf-division-saved-custom', data, { timeout: 300000 });
export const exportSfDivisionCustom     = (data, signal) => api.post('/saleplan/sf-division-saved-custom-export', data, { responseType: 'blob', signal, timeout: 1800000 });

export const getSfSubdivParams          = ()           => api.get('/saleplan/sf-subdiv-params');
export const runSfSubdiv                = (data)       => api.post('/saleplan/sf-subdiv-run', data, { timeout: 1800000 });
export const runAllSfSubdiv             = (data)       => api.post('/saleplan/sf-subdiv-run-all', data);
export const runBatchSfSubdiv           = (data)       => api.post('/saleplan/sf-subdiv-run-batch', data);
export const getSfSubdivRunAllStatus    = (id)         => api.get(`/saleplan/sf-subdiv-run-all-status/${id}`);
export const getSfSubdivResult          = (data)       => api.post('/saleplan/sf-subdiv-result', data, { timeout: 300000 });
export const getSfSubdivAgg             = (data)       => api.post('/saleplan/sf-subdiv-agg', data, { timeout: 120000 });
export const getSfSubdivColValues       = (data)       => api.post('/saleplan/sf-subdiv-col-values', data, { timeout: 60000 });
export const exportSfSubdivResult       = (data, signal) => api.post('/saleplan/sf-subdiv-result-export', data, { responseType: 'blob', signal, timeout: 1800000 });
export const exportSfSubdivXlsx         = (data, signal) => api.post('/saleplan/sf-subdiv-result-export-xlsx', data, { responseType: 'blob', signal, timeout: 1800000 });
export const exportSfSubdivSplit        = (data, signal) => api.post('/saleplan/sf-subdiv-result-split-export', data, { responseType: 'blob', signal, timeout: 1800000 });
export const getSfSubdivSavedLog        = ()           => api.get('/saleplan/sf-subdiv-saved-log');
export const deleteSfSubdivSaved        = (ids)        => api.post('/saleplan/sf-subdiv-saved-delete', { ids });
export const getSfSubdivCustom          = (data)       => api.post('/saleplan/sf-subdiv-saved-custom', data, { timeout: 300000 });
export const exportSfSubdivCustom       = (data, signal) => api.post('/saleplan/sf-subdiv-saved-custom-export', data, { responseType: 'blob', signal, timeout: 1800000 });

export const getSfSegParams             = ()           => api.get('/saleplan/sf-seg-params');
export const runSfSeg                   = (data)       => api.post('/saleplan/sf-seg-run', data, { timeout: 1800000 });
export const runAllSfSeg                = (data)       => api.post('/saleplan/sf-seg-run-all', data);
export const runBatchSfSeg              = (data)       => api.post('/saleplan/sf-seg-run-batch', data);
export const getSfSegRunAllStatus       = (id)         => api.get(`/saleplan/sf-seg-run-all-status/${id}`);
export const getSfSegResult             = (data)       => api.post('/saleplan/sf-seg-result', data, { timeout: 300000 });
export const getSfSegAgg                = (data)       => api.post('/saleplan/sf-seg-agg', data, { timeout: 120000 });
export const getSfSegColValues          = (data)       => api.post('/saleplan/sf-seg-col-values', data, { timeout: 60000 });
export const exportSfSegResult          = (data, signal) => api.post('/saleplan/sf-seg-result-export', data, { responseType: 'blob', signal, timeout: 1800000 });
export const exportSfSegXlsx            = (data, signal) => api.post('/saleplan/sf-seg-result-export-xlsx', data, { responseType: 'blob', signal, timeout: 1800000 });
export const exportSfSegSplit           = (data, signal) => api.post('/saleplan/sf-seg-result-split-export', data, { responseType: 'blob', signal, timeout: 1800000 });
export const getSfSegSavedLog           = ()           => api.get('/saleplan/sf-seg-saved-log');
export const deleteSfSegSaved           = (ids)        => api.post('/saleplan/sf-seg-saved-delete', { ids });
export const getSfSegCustom             = (data)       => api.post('/saleplan/sf-seg-saved-custom', data, { timeout: 300000 });
export const exportSfSegCustom          = (data, signal) => api.post('/saleplan/sf-seg-saved-custom-export', data, { responseType: 'blob', signal, timeout: 1800000 });

// Store × FLR × Division — floor-keeping Division grain (subdiv engine coarsened SUB_DIV→DIV).
export const getSfFlrDivisionParams        = ()           => api.get('/saleplan/sf-flr-division-params');
export const runSfFlrDivision              = (data)       => api.post('/saleplan/sf-flr-division-run', data, { timeout: 1800000 });
export const runAllSfFlrDivision           = (data)       => api.post('/saleplan/sf-flr-division-run-all', data);
export const runBatchSfFlrDivision         = (data)       => api.post('/saleplan/sf-flr-division-run-batch', data);
export const getSfFlrDivisionRunAllStatus  = (id)         => api.get(`/saleplan/sf-flr-division-run-all-status/${id}`);
export const getSfFlrDivisionResult        = (data)       => api.post('/saleplan/sf-flr-division-result', data, { timeout: 300000 });
export const getSfFlrDivisionAgg           = (data)       => api.post('/saleplan/sf-flr-division-agg', data, { timeout: 120000 });
export const getSfFlrDivisionColValues     = (data)       => api.post('/saleplan/sf-flr-division-col-values', data, { timeout: 60000 });
export const exportSfFlrDivisionResult     = (data, signal) => api.post('/saleplan/sf-flr-division-result-export', data, { responseType: 'blob', signal, timeout: 1800000 });
export const exportSfFlrDivisionXlsx       = (data, signal) => api.post('/saleplan/sf-flr-division-result-export-xlsx', data, { responseType: 'blob', signal, timeout: 1800000 });
export const exportSfFlrDivisionSplit      = (data, signal) => api.post('/saleplan/sf-flr-division-result-split-export', data, { responseType: 'blob', signal, timeout: 1800000 });
export const getSfFlrDivisionSavedLog      = ()           => api.get('/saleplan/sf-flr-division-saved-log');
export const deleteSfFlrDivisionSaved      = (ids)        => api.post('/saleplan/sf-flr-division-saved-delete', { ids });
export const getSfFlrDivisionCustom        = (data)       => api.post('/saleplan/sf-flr-division-saved-custom', data, { timeout: 300000 });
export const exportSfFlrDivisionCustom     = (data, signal) => api.post('/saleplan/sf-flr-division-saved-custom-export', data, { responseType: 'blob', signal, timeout: 1800000 });
// Formatted MR-ST_FLR_DIV-STOCK-N-GND-PLAN template export — single combined .xlsx + per-cluster ZIP.
export const exportSfFlrDivisionTemplate      = (data, signal) => api.post('/saleplan/sf-flr-division-template-xlsx', data, { responseType: 'blob', signal, timeout: 1800000 });
export const exportSfFlrDivisionTemplateSplit = (data, signal) => api.post('/saleplan/sf-flr-division-template-split', data, { responseType: 'blob', signal, timeout: 1800000 });

// Store × FLR × REV-DIV — read-only roll-up of the maj-cat SF D-Weekly plan (no run/saved).
export const getSfFlrRevDivisionParams   = ()             => api.get('/saleplan/sf-flr-rev-division-params');
export const getSfFlrRevDivisionResult   = (data)         => api.post('/saleplan/sf-flr-rev-division-result', data, { timeout: 300000 });
export const exportSfFlrRevDivisionResult = (data, signal) => api.post('/saleplan/sf-flr-rev-division-result-export', data, { responseType: 'blob', signal, timeout: 1800000 });
export const exportSfFlrRevDivisionXlsx  = (data, signal) => api.post('/saleplan/sf-flr-rev-division-result-export-xlsx', data, { responseType: 'blob', signal, timeout: 1800000 });
export const exportSfFlrRevDivisionSplit = (data, signal) => api.post('/saleplan/sf-flr-rev-division-result-split-export', data, { responseType: 'blob', signal, timeout: 1800000 });

// Store × FLR × REV-SUBDIV — read-only roll-up of the maj-cat SF D-Weekly plan (no run/saved).
export const getSfFlrRevSubdivisionParams   = ()             => api.get('/saleplan/sf-flr-rev-subdivision-params');
export const getSfFlrRevSubdivisionResult   = (data)         => api.post('/saleplan/sf-flr-rev-subdivision-result', data, { timeout: 300000 });
export const exportSfFlrRevSubdivisionResult = (data, signal) => api.post('/saleplan/sf-flr-rev-subdivision-result-export', data, { responseType: 'blob', signal, timeout: 1800000 });
export const exportSfFlrRevSubdivisionXlsx  = (data, signal) => api.post('/saleplan/sf-flr-rev-subdivision-result-export-xlsx', data, { responseType: 'blob', signal, timeout: 1800000 });
export const exportSfFlrRevSubdivisionSplit = (data, signal) => api.post('/saleplan/sf-flr-rev-subdivision-result-split-export', data, { responseType: 'blob', signal, timeout: 1800000 });

// Store × FLR × SEG — read-only roll-up of the maj-cat SF D-Weekly plan (plain SEG grain, no run/saved).
export const getSfFlrSegParams   = ()             => api.get('/saleplan/sf-flr-segment-params');
export const getSfFlrSegResult   = (data)         => api.post('/saleplan/sf-flr-segment-result', data, { timeout: 300000 });
export const exportSfFlrSegResult = (data, signal) => api.post('/saleplan/sf-flr-segment-result-export', data, { responseType: 'blob', signal, timeout: 1800000 });
export const exportSfFlrSegXlsx  = (data, signal) => api.post('/saleplan/sf-flr-segment-result-export-xlsx', data, { responseType: 'blob', signal, timeout: 1800000 });
export const exportSfFlrSegSplit = (data, signal) => api.post('/saleplan/sf-flr-segment-result-split-export', data, { responseType: 'blob', signal, timeout: 1800000 });

// Month Wise Plan — FY × MONTH × ST × FLR × MAJ_CAT time roll-up of the saved maj-cat SF plan.
export const getSfMonthPlanParams   = ()             => api.get('/saleplan/sf-month-plan-params');
export const getSfMonthPlanResult   = (data)         => api.post('/saleplan/sf-month-plan-result', data, { timeout: 300000 });
export const exportSfMonthPlanResult = (data, signal) => api.post('/saleplan/sf-month-plan-result-export', data, { responseType: 'blob', signal, timeout: 1800000 });
export const exportSfMonthPlanXlsx  = (data, signal) => api.post('/saleplan/sf-month-plan-result-export-xlsx', data, { responseType: 'blob', signal, timeout: 1800000 });
export const exportSfMonthPlanSplit = (data, signal) => api.post('/saleplan/sf-month-plan-result-split-export', data, { responseType: 'blob', signal, timeout: 1800000 });
// Formatted "MR-ST-STOCK-N-GND-PLAN_MONTHLY" template export (single .xlsx, month grain).
export const exportSfMonthPlanTemplate = (data, signal) => api.post('/saleplan/sf-month-plan-template-xlsx', data, { responseType: 'blob', signal, timeout: 1800000 });

// ════════════════════════════════════════════════════════════════════════════
// Snowflake D-Monthly store-hierarchy roll-ups — month-grain twins of the three
// sf-flr-{segment,rev-division,rev-subdivision}-* sets above. Identical route
// shapes / methods / timeouts / responseType; the request body carries
// `months: ['APR',…]` instead of `weeks: [1,…]` (the ml-engine rejects weeks
// with HTTP 400). REV-DIVISION / REV-SUBDIVISION also get a formatted-template
// export, built from the client's own month sheets ("MR-ST-MTH-WISE-STOCK-N-GND-
// PLAN - REV-DIV/REV-SUBDIV.xlsx"); SEGMENT has no template sheet at any grain.
// ════════════════════════════════════════════════════════════════════════════
export const getSfMonthFlrSegmentParams    = ()             => api.get('/saleplan/sf-month-flr-segment-params');
export const getSfMonthFlrSegmentResult    = (data)         => api.post('/saleplan/sf-month-flr-segment-result', data, { timeout: 300000 });
export const exportSfMonthFlrSegmentResult = (data, signal) => api.post('/saleplan/sf-month-flr-segment-result-export', data, { responseType: 'blob', signal, timeout: 1800000 });
export const exportSfMonthFlrSegmentXlsx   = (data, signal) => api.post('/saleplan/sf-month-flr-segment-result-export-xlsx', data, { responseType: 'blob', signal, timeout: 1800000 });
export const exportSfMonthFlrSegmentSplit  = (data, signal) => api.post('/saleplan/sf-month-flr-segment-result-split-export', data, { responseType: 'blob', signal, timeout: 1800000 });

export const getSfMonthFlrRevDivisionParams    = ()             => api.get('/saleplan/sf-month-flr-rev-division-params');
export const getSfMonthFlrRevDivisionResult    = (data)         => api.post('/saleplan/sf-month-flr-rev-division-result', data, { timeout: 300000 });
export const exportSfMonthFlrRevDivisionResult = (data, signal) => api.post('/saleplan/sf-month-flr-rev-division-result-export', data, { responseType: 'blob', signal, timeout: 1800000 });
export const exportSfMonthFlrRevDivisionXlsx   = (data, signal) => api.post('/saleplan/sf-month-flr-rev-division-result-export-xlsx', data, { responseType: 'blob', signal, timeout: 1800000 });
export const exportSfMonthFlrRevDivisionSplit  = (data, signal) => api.post('/saleplan/sf-month-flr-rev-division-result-split-export', data, { responseType: 'blob', signal, timeout: 1800000 });
export const exportSfMonthFlrRevDivisionTemplate = (data, signal) => api.post('/saleplan/sf-month-flr-rev-division-template-xlsx', data, { responseType: 'blob', signal, timeout: 1800000 });

export const getSfMonthFlrRevSubdivisionParams    = ()             => api.get('/saleplan/sf-month-flr-rev-subdivision-params');
export const getSfMonthFlrRevSubdivisionResult    = (data)         => api.post('/saleplan/sf-month-flr-rev-subdivision-result', data, { timeout: 300000 });
export const exportSfMonthFlrRevSubdivisionResult = (data, signal) => api.post('/saleplan/sf-month-flr-rev-subdivision-result-export', data, { responseType: 'blob', signal, timeout: 1800000 });
export const exportSfMonthFlrRevSubdivisionXlsx   = (data, signal) => api.post('/saleplan/sf-month-flr-rev-subdivision-result-export-xlsx', data, { responseType: 'blob', signal, timeout: 1800000 });
export const exportSfMonthFlrRevSubdivisionSplit  = (data, signal) => api.post('/saleplan/sf-month-flr-rev-subdivision-result-split-export', data, { responseType: 'blob', signal, timeout: 1800000 });
export const exportSfMonthFlrRevSubdivisionTemplate = (data, signal) => api.post('/saleplan/sf-month-flr-rev-subdivision-template-xlsx', data, { responseType: 'blob', signal, timeout: 1800000 });

// STORE-LESS month roll-up — MONTH × FLR × MAJ-CAT across all ~666 stores, i.e. the D-Monthly
// report with the store dropped and every column kept. Same three shapes as the roll-ups above;
// there is deliberately NO split export (a per-RDC / per-cluster ZIP needs a store on the row) and
// no formatted template (no store-less client sheet exists).
export const getSfMonthFlrMajCatParams    = ()             => api.get('/saleplan/sf-month-flr-majcat-params');
export const getSfMonthFlrMajCatResult    = (data)         => api.post('/saleplan/sf-month-flr-majcat-result', data, { timeout: 300000 });
export const exportSfMonthFlrMajCatResult = (data, signal) => api.post('/saleplan/sf-month-flr-majcat-result-export', data, { responseType: 'blob', signal, timeout: 1800000 });
export const exportSfMonthFlrMajCatXlsx   = (data, signal) => api.post('/saleplan/sf-month-flr-majcat-result-export-xlsx', data, { responseType: 'blob', signal, timeout: 1800000 });

// RDC-wise month roll-up — MONTH × RDC_CD × MAJ-CAT: the store is replaced by the RDC it is served
// from and the floor is dropped, so only two rows (DH24 / DW01) exist per maj-cat per month. Same
// three shapes as its Floor MajCat sibling; no split export (a per-RDC ZIP of a one-row-per-RDC
// report is meaningless) and no formatted template (no RDC-grain client sheet exists).
export const getSfMonthRdcMajCatParams    = ()             => api.get('/saleplan/sf-month-rdc-majcat-params');
export const getSfMonthRdcMajCatResult    = (data)         => api.post('/saleplan/sf-month-rdc-majcat-result', data, { timeout: 300000 });
export const exportSfMonthRdcMajCatResult = (data, signal) => api.post('/saleplan/sf-month-rdc-majcat-result-export', data, { responseType: 'blob', signal, timeout: 1800000 });
export const exportSfMonthRdcMajCatXlsx   = (data, signal) => api.post('/saleplan/sf-month-rdc-majcat-result-export-xlsx', data, { responseType: 'blob', signal, timeout: 1800000 });

// Snowflake Planogram Accessory BOM/MBQ — pure-Snowflake engine (PLANOGRAM_* in V2RETAIL.BRONZE).
// levels: CO (article -> PR) | DC (per DC) | ST (per store) | MODEL | DQ_* exception views.
export const getSfPlanogramBomParams  = ()             => api.get('/saleplan/sf-planogram-bom-params');
export const runSfPlanogramBom        = (data)         => api.post('/saleplan/sf-planogram-bom-run', data, { timeout: 1800000 });
export const getSfPlanogramBomResult  = (data)         => api.post('/saleplan/sf-planogram-bom-result', data, { timeout: 300000 });
export const exportSfPlanogramBomCsv  = (data, signal) => api.post('/saleplan/sf-planogram-bom-result-export', data, { responseType: 'blob', signal, timeout: 1800000 });
export const exportSfPlanogramBomXlsx = (data, signal) => api.post('/saleplan/sf-planogram-bom-result-export-xlsx', data, { responseType: 'blob', signal, timeout: 1800000 });
export const exportSfPlanogramBomTemplate = (data, signal) => api.post('/saleplan/sf-planogram-bom-template-xlsx', data, { responseType: 'blob', signal, timeout: 1800000 });

// Planogram Bulk Upload — feed the PLANOGRAM_* input tables (National Model / fixtures / stock / masters).
export const listPlanogramTables  = ()          => api.get('/sf-planogram-upload/tables');
export const uploadPlanogramTable = (slug, file) => {
  const fd = new FormData(); fd.append('file', file);
  return api.post(`/sf-planogram-upload/upload/${slug}`, fd, { timeout: 600000 });
};
export const getPlanogramPreview  = (slug)       => api.get(`/sf-planogram-upload/table/${slug}/preview`);
export const getPlanogramSample   = (slug)       => api.get(`/sf-planogram-upload/table/${slug}/sample`, { responseType: 'blob' });

// Formatted "MR-ST-STOCK-N-GND-PLAN" template export (single .xlsx) for the REV-DIV / REV-SUBDIV rollups.
export const exportSfFlrRevDivisionTemplate    = (data, signal) => api.post('/saleplan/sf-flr-rev-division-template-xlsx', data, { responseType: 'blob', signal, timeout: 1800000 });
export const exportSfFlrRevSubdivisionTemplate = (data, signal) => api.post('/saleplan/sf-flr-rev-subdivision-template-xlsx', data, { responseType: 'blob', signal, timeout: 1800000 });

// ── Roll-up Generate → store the aggregation in the roll-up's own Snowflake table ────────────
// One set per roll-up (SEG / REV-DIV / REV-SUBDIV / Month). `generate` starts a background job and
// returns a job_id; poll `-generate-status`. Every read/export above then reads that table when the
// request body carries `source:'table'` (omit it and they re-aggregate live, exactly as before).
const _genApi = (pfx) => ({
  generate:  (data)   => api.post(`/saleplan/${pfx}-generate`, data, { timeout: 120000 }),
  genStatus: (jobId)  => api.get(`/saleplan/${pfx}-generate-status/${jobId}`),
  genSummary: ()      => api.get(`/saleplan/${pfx}-generated-summary`, { timeout: 180000 }),
});
export const sfFlrSegGen            = _genApi('sf-flr-segment');
export const sfFlrRevDivisionGen    = _genApi('sf-flr-rev-division');
export const sfFlrRevSubdivisionGen = _genApi('sf-flr-rev-subdivision');
export const sfMonthPlanGen         = _genApi('sf-month-plan');
// Month-grain roll-ups + the month Sub-Level Plan use the very same three shapes; their period
// list is `months`, which only changes the request body the page builds, not these signatures.
export const sfMonthFlrSegmentGen         = _genApi('sf-month-flr-segment');
export const sfMonthFlrRevDivisionGen     = _genApi('sf-month-flr-rev-division');
export const sfMonthFlrRevSubdivisionGen  = _genApi('sf-month-flr-rev-subdivision');
export const sfMonthFlrMajCatGen          = _genApi('sf-month-flr-majcat');
export const sfMonthRdcMajCatGen          = _genApi('sf-month-rdc-majcat');
export const sfMonthSubLevelGen           = _genApi('sf-month-sublevel');

// ════════════════════════════════════════════════════════════════════════════
// Snowflake Bookfold × Maj-Cat — national-grain plan (no store). One engine; the two
// pages (Normal / Bookfold MajCat Plan) pass a pinned bk_fld filter in the request body.
// ════════════════════════════════════════════════════════════════════════════
export const getSfBkfldMajCatParams       = ()           => api.get('/saleplan/sf-bkfld-majcat-params');
export const runSfBkfldMajCat             = (data)       => api.post('/saleplan/sf-bkfld-majcat-run', data, { timeout: 1800000 });
export const runAllSfBkfldMajCat          = (data)       => api.post('/saleplan/sf-bkfld-majcat-run-all', data);
export const runBatchSfBkfldMajCat        = (data)       => api.post('/saleplan/sf-bkfld-majcat-run-batch', data);
export const getSfBkfldMajCatRunAllStatus = (id)         => api.get(`/saleplan/sf-bkfld-majcat-run-all-status/${id}`);
export const getSfBkfldMajCatResult       = (data)       => api.post('/saleplan/sf-bkfld-majcat-result', data, { timeout: 300000 });
export const getSfBkfldMajCatAgg          = (data)       => api.post('/saleplan/sf-bkfld-majcat-agg', data, { timeout: 120000 });
export const getSfBkfldMajCatColValues    = (data)       => api.post('/saleplan/sf-bkfld-majcat-col-values', data, { timeout: 60000 });
export const exportSfBkfldMajCatResult    = (data, signal) => api.post('/saleplan/sf-bkfld-majcat-result-export', data, { responseType: 'blob', signal, timeout: 1800000 });
export const exportSfBkfldMajCatXlsx      = (data, signal) => api.post('/saleplan/sf-bkfld-majcat-result-export-xlsx', data, { responseType: 'blob', signal, timeout: 1800000 });
export const exportSfBkfldMajCatSplit     = (data, signal) => api.post('/saleplan/sf-bkfld-majcat-result-split-export', data, { responseType: 'blob', signal, timeout: 1800000 });
export const getSfBkfldMajCatSavedLog     = ()           => api.get('/saleplan/sf-bkfld-majcat-saved-log');
export const deleteSfBkfldMajCatSaved     = (ids)        => api.post('/saleplan/sf-bkfld-majcat-saved-delete', { ids });
export const getSfBkfldMajCatCustom       = (data)       => api.post('/saleplan/sf-bkfld-majcat-saved-custom', data, { timeout: 300000 });
export const exportSfBkfldMajCatCustom    = (data, signal) => api.post('/saleplan/sf-bkfld-majcat-saved-custom-export', data, { responseType: 'blob', signal, timeout: 1800000 });

export const postMonthPlanExportRows = (data, signal) => api.post('/saleplan/month-plan-export-rows', data, { responseType: 'blob', signal, timeout: 600000 });
export const getMonthPlanSaveLog         = ()                    => api.get('/saleplan/month-plan-save-log');
export const updateMonthPlanSessionEnd   = (sessionId, genEnd)  => api.put(`/saleplan/month-plan-session-end/${sessionId}`, { gen_end: genEnd });
export const getMonthPlanResult       = (params)         => api.get('/saleplan/month-plan-result',        { params });
export const getMonthPlanResultAgg    = (params)         => api.get('/saleplan/month-plan-result-agg',    { params });
export const getMonthPlanResultExport    = (params, signal) => api.get('/saleplan/month-plan-result-export', { params, responseType: 'blob', signal });
export const getMonthPlanResultColValues = (params)         => api.get('/saleplan/month-plan-result-col-values', { params });
export const getMonthPlanResultCustom       = (params)         => api.get('/saleplan/month-plan-result-custom',        { params });
export const getMonthPlanResultPivot        = (params)         => api.get('/saleplan/month-plan-result-pivot',         { params });
export const getMonthPlanResultCustomExport = (params, signal) => api.get('/saleplan/month-plan-result-custom-export', { params, responseType: 'blob', signal });
// signal: only a real AbortSignal — the pivot modal passes { onProgress } in this slot (16-Nov-2026)
export const getMonthPlanResultPivotExport  = (params, signal) => api.get('/saleplan/month-plan-result-pivot-export',  { params, responseType: 'blob', signal: signal instanceof AbortSignal ? signal : undefined });
export const deleteMonthPlanSaveLog      = (id)            => api.delete(`/saleplan/month-plan-save-log/${id}`);
export const deleteMonthPlanSaveLogBulk  = (ids)           => api.delete('/saleplan/month-plan-save-log', { data: { ids } });

// ── Weekly Plan Save/Result APIs ─────────────────────────────
export const postWeekPlanSaveRows       = (data)          => api.post('/saleplan/week-plan-save-rows',          data, { timeout: 1800000 });
export const postWeekPlanStage          = (data)          => api.post('/saleplan/week-plan-stage',              data, { timeout: 1800000 });
export const postWeekPlanStageFromDb    = (data)          => api.post('/saleplan/week-plan-stage-from-db',      data, { timeout: 120000 });
export const postWeekPlanCommit         = (data)          => api.post('/saleplan/week-plan-commit',             data, { timeout: 60000 });
export const postWeekPlanExportRows     = (data, signal)  => api.post('/saleplan/week-plan-export-rows',        data, { responseType: 'blob', signal, timeout: 600000 });
export const getWeekPlanSaveLog         = ()              => api.get('/saleplan/week-plan-save-log');
export const deleteWeekPlanSaveLog      = (id)            => api.delete(`/saleplan/week-plan-save-log/${id}`);
export const getWeekPlanResult          = (params)        => api.get('/saleplan/week-plan-result',              { params });
export const getWeekPlanResultAgg       = (params)        => api.get('/saleplan/week-plan-result-agg',          { params });
export const getWeekPlanResultExport    = (params, sig)   => api.get('/saleplan/week-plan-result-export',       { params, responseType: 'blob', signal: sig });
export const postWeekPlanResultExport   = (data, sig)     => api.post('/saleplan/week-plan-result-export',      data,   { responseType: 'blob', signal: sig, timeout: 600000 });
export const getWeekPlanResultColValues = (params)        => api.get('/saleplan/week-plan-result-col-values',   { params });
// Weekly twins of the Monthly Plan APIs (mirror the month-plan-* signatures exactly).
export const getWeekPlanAllWeeks        = ()              => api.get('/saleplan/week-plan-all-weeks');
export const postWeekPlanAgg            = (data)          => api.post('/saleplan/week-plan-agg', data);
export const postWeekPlanExport         = (data, signal)  => api.post('/saleplan/week-plan-export', data, { responseType: 'blob', signal });
export const postWeekPlanSave           = (data)          => api.post('/saleplan/week-plan-save', data, { timeout: 1800000 });
export const updateWeekPlanSessionEnd   = (sessionId, body) => api.put(`/saleplan/week-plan-session-end/${sessionId}`, body);
export const getWeekPlanResultCustom        = (params)        => api.get('/saleplan/week-plan-result-custom',        { params });
export const getWeekPlanResultPivot         = (params)        => api.get('/saleplan/week-plan-result-pivot',         { params });
export const getWeekPlanResultCustomExport  = (params, signal) => api.get('/saleplan/week-plan-result-custom-export', { params, responseType: 'blob', signal });
export const getWeekPlanResultPivotExport   = (params, signal) => api.get('/saleplan/week-plan-result-pivot-export',  { params, responseType: 'blob', signal });
export const deleteWeekPlanSaveLogBulk      = (ids)           => api.delete('/saleplan/week-plan-save-log', { data: { ids } });
export const listWeekPlanRefPeriods     = ()             => api.get('/saleplan/week-plan-ref-periods');
export const saveWeekPlanRefPeriod      = (name, entries, source = 'LYSP') => api.post('/saleplan/week-plan-ref-period', { name, entries, source });
export const deleteWeekPlanRefPeriod    = (id)           => api.delete(`/saleplan/week-plan-ref-period/${id}`);

// ── Month-Wise Ref Data ──────────────────────────────────
export const getMonthRefData       = (params) => api.get('/saleplan/month-ref-data',   { params });
export const getMonthRefFys        = ()        => api.get('/saleplan/month-ref-fys');
export const getMonthRefStores     = ()        => api.get('/saleplan/month-ref-stores');
export const getMonthRefCats       = ()        => api.get('/saleplan/month-ref-cats');
export const syncMonthRefData      = (fy)      => api.post('/upload/sync-month-ref-data', { fy });
export const getSyncMonthRefFys    = ()        => api.get('/upload/sync-month-ref-fys');
export const getSyncMonthRefStatus = ()        => api.get('/upload/sync-month-ref-status');
export const getSyncMonthRefCount  = ()        => api.get('/upload/sync-month-ref-count');

// ── Day-Wise Ref Data ────────────────────────────────────
export const getDayRefData         = (params) => api.get('/saleplan/day-ref-data',   { params });
export const getDayRefFys          = ()        => api.get('/saleplan/day-ref-fys');
export const getDayRefStores       = ()        => api.get('/saleplan/day-ref-stores');
export const getDayRefCats         = ()        => api.get('/saleplan/day-ref-cats');
export const syncDayRefData        = (fy)      => api.post('/upload/sync-day-ref-data', { fy });
export const getSyncDayRefFys      = ()        => api.get('/upload/sync-day-ref-fys');
export const getSyncDayRefStatus   = ()        => api.get('/upload/sync-day-ref-status');
export const getSyncDayRefCount    = ()        => api.get('/upload/sync-day-ref-count');

// ── Day Wise Contribution (day ref ⨝ store calendar) ─────
export const getDayWiseContribution      = (params)         => api.get('/saleplan/day-wise-contribution', { params });
export const getDayWiseContributionDistinct = (params)      => api.get('/saleplan/day-wise-contribution/distinct', { params });
export const generateDayWiseContribution = (body)           => api.post('/saleplan/day-wise-contribution-generate', body, { timeout: 600000 });
export const exportDayWiseContribution   = (params, signal) => api.get('/saleplan/day-wise-contribution-export', { params, responseType: 'blob', signal, timeout: 600000 });
export const exportDayWiseContributionCsv = (params, signal) => api.get('/saleplan/day-wise-contribution-export-csv', { params, responseType: 'blob', signal, timeout: 1800000 });

// ── Day Wise Plan (saved month plan ⨝ day contribution) ──
export const getMonthPlanDayWise            = (params)         => api.get('/saleplan/month-plan-day-wise', { params });
export const getMonthPlanDayWiseAgg         = (params)         => api.get('/saleplan/month-plan-day-wise-agg', { params });
export const getMonthPlanDayWiseColValues   = (params)         => api.get('/saleplan/month-plan-day-wise-col-values', { params });
export const getMonthPlanDayWiseCustom      = (params)         => api.get('/saleplan/month-plan-day-wise-custom', { params });
// One page of an already-pivoted grid, folded in SQL. Replaced the browser
// folding the period into columns itself, which a DAY axis made impossible.
export const getMonthPlanDayWisePivot       = (params, signal) => api.get('/saleplan/month-plan-day-wise-pivot', { params, signal });
export const generateMonthPlanDayWise       = (body)           => api.post('/saleplan/month-plan-day-wise-generate', body, { timeout: 600000 });
export const getMonthPlanDayWiseExport       = (params, signal) => api.get('/saleplan/month-plan-day-wise-export', { params, responseType:'blob', signal, timeout: 600000 });
// No row ceiling: the .xlsx route refuses past Excel's per-sheet limit, and this
// is what the user falls back to. 30 min, because a multi-million-row CSV is the
// case it exists for.
export const getMonthPlanDayWiseExportCsv    = (params, signal) => api.get('/saleplan/month-plan-day-wise-export-csv', { params, responseType:'blob', signal, timeout: 1800000 });
export const getMonthPlanDayWiseCustomExport = (params, signal) => api.get('/saleplan/month-plan-day-wise-custom-export', { params, responseType:'blob', signal, timeout: 600000 });
export const getMonthPlanDayWisePivotExport  = (params, signal) => api.get('/saleplan/month-plan-day-wise-pivot-export', { params, responseType:'blob', signal, timeout: 600000 });

// ── Dynamic Sale Plan (day-wise rolled up to a chosen granularity) ──
// Reads the saved day-wise plan and rolls it up to gran = day|week|month|quarter|year.
// Reuses getMonthPlanDayWiseColValues for Detail-style filter dropdowns.
export const getDynamicSalePlanAgg    = (params)         => api.get('/saleplan/dynamic-sale-plan-agg', { params });
export const getDynamicSalePlanExport = (params, signal) => api.get('/saleplan/dynamic-sale-plan-export', { params, responseType:'blob', signal, timeout: 600000 });

// ── Ref Data Browse ──────────────────────────────────────
export const getRefData = (params) => api.get('/upload/ref-data', { params });

// ── Store Calendar Browse ────────────────────────────────
export const getStoreCalendar        = (params) => api.get('/upload/store-calendar',        { params });
export const exportStoreCalendar     = (params, signal) => api.get('/upload/store-calendar-export', { params, responseType: 'blob', signal });
export const uploadStoreCalendar     = (file, onProgress, mode = 'append') => { const fd = new FormData(); fd.append('file', file); fd.append('mode', mode); return api.post('/upload/store-calendar', fd, { headers: { 'Content-Type': 'multipart/form-data' }, onUploadProgress: e => onProgress && onProgress(Math.round((e.loaded * 100) / e.total)) }); };

// ── Store Month DISP ────────────────────────────────────────
export const uploadStoreMonthDisp = (file, onProgress, mode = 'append', field = 'qty') => { const fd = new FormData(); fd.append('file', file); fd.append('mode', mode); fd.append('field', field); return api.post('/upload/store-month-disp', fd, { headers: { 'Content-Type': 'multipart/form-data' }, onUploadProgress: e => onProgress && onProgress(Math.round((e.loaded * 100) / e.total)) }); };
export const deleteStoreMonthDisp         = (month)          => api.delete('/upload/store-month-disp', { params: { month } });
export const getStoreMonthDisp            = (params)         => api.get('/upload/store-month-disp',        { params });
export const exportStoreMonthDisp         = (params, signal) => api.get('/upload/store-month-disp-export', { params, responseType: 'blob', signal, timeout: 120000 });
export const downloadStoreMonthDispSample = (signal) => api.get('/upload/store-month-disp-sample', { responseType: 'blob', signal });

// ── Store Week DISP ──────────────────────────────────────────
export const uploadStoreWeekDisp          = (file, onProgress) => { const fd = new FormData(); fd.append('file', file); return api.post('/upload/store-week-disp', fd, { headers: { 'Content-Type': 'multipart/form-data' }, onUploadProgress: e => onProgress && onProgress(Math.round((e.loaded * 100) / e.total)) }); };
export const getStoreWeekDispProgress     = (jobId) => api.get(`/upload/store-week-disp/progress/${jobId}`);
export const getStoreWeekDisp             = (params)         => api.get('/upload/store-week-disp',        { params });
export const exportStoreWeekDisp          = (params, signal) => api.get('/upload/store-week-disp-export', { params, responseType: 'blob', signal, timeout: 120000 });
export const downloadStoreWeekDispSample      = (signal) => api.get('/upload/store-week-disp-sample', { responseType: 'blob', signal });
export const syncStoreWeekDisp                = (fy) => api.post('/upload/sync-store-week-disp', { fy: fy || null });
export const getSyncStoreWeekDispStatus       = () => api.get('/upload/sync-store-week-disp-status');
export const getSyncStoreWeekDispFys          = () => api.get('/upload/sync-store-week-disp-fys');

// ── Store Master Sync APIs ───────────────────────────────
export const syncStoreMaster          = () => api.post('/upload/sync-store-master');
export const getSyncStoreMasterStatus = () => api.get('/upload/sync-store-master-status');
export const getSyncStoreMasterCount  = () => api.get('/upload/sync-store-master-count');

// ── Store RXL ────────────────────────────────────────────
export const deleteStoreRxl     = (month)              => api.delete('/upload/store-rxl', { params: { month } });
export const deleteAllStoreRxl  = ()                   => api.delete('/upload/store-rxl', { params: { all: true } });
export const uploadStoreRxl = (file, onProgress, mode = 'append', field = 'rxl') => {
  const fd = new FormData();
  fd.append('file', file);
  fd.append('mode', mode);
  fd.append('field', field);
  return api.post('/upload/store-rxl', fd, {
    headers: { 'Content-Type': 'multipart/form-data' },
    onUploadProgress: e => onProgress && onProgress(Math.round((e.loaded * 100) / e.total)),
  });
};
export const getStoreRxl             = (params)         => api.get('/upload/store-rxl',             { params });
export const exportStoreRxl          = (params, signal) => api.get('/upload/store-rxl-export',      { params, responseType: 'blob', signal, timeout: 120000 });
export const downloadStoreRxlSample  = (signal)         => api.get('/upload/store-rxl-sample',      { responseType: 'blob', signal });
export const downloadStoreWeekRxlSample = (signal)      => api.get('/upload/store-week-rxl-sample', { responseType: 'blob', signal });

// ── Store Week RXL ───────────────────────────────────────
export const uploadStoreWeekRxl = (file, onProgress) => {
  const fd = new FormData();
  fd.append('file', file);
  return api.post('/upload/store-week-rxl', fd, {
    headers: { 'Content-Type': 'multipart/form-data' },
    onUploadProgress: e => onProgress && onProgress(Math.round((e.loaded * 100) / e.total)),
  });
};
export const getStoreWeekRxl   = (params)         => api.get('/upload/store-week-rxl',        { params });
export const exportStoreWeekRxl = (params, signal) => api.get('/upload/store-week-rxl-export', { params, responseType: 'blob', signal, timeout: 120000 });

// ── Store Calendar Sync APIs ─────────────────────────────
export const syncCalendar          = (fy) => api.post('/upload/sync-calendar', { fy: fy || null });
export const getSyncCalendarStatus = ()   => api.get('/upload/sync-calendar-status');
export const getSyncCalendarCount  = ()   => api.get('/upload/sync-calendar-count');
export const getSyncCalendarFys    = ()   => api.get('/upload/sync-calendar-fys');

// ── OPT PR Input Tables ──────────────────────────────────
const optPrUpload = (route, file, onProgress) => {
  const fd = new FormData(); fd.append('file', file);
  return api.post(route, fd, { headers: { 'Content-Type': 'multipart/form-data' }, onUploadProgress: e => onProgress && onProgress(Math.round((e.loaded * 100) / e.total)) });
};
export const uploadOptPrDcGrtStk           = (file, onProg) => optPrUpload('/upload/opt-pr/dc-grt-stk', file, onProg);
export const getOptPrTableList            = ()               => api.get('/upload/opt-pr-table-list');
export const getOptPrDcGrtStk            = (params)         => api.get('/upload/opt-pr/dc-grt-stk',             { params });
export const exportOptPrDcGrtStk         = (params, signal) => api.get('/upload/opt-pr/dc-grt-stk-export',      { params, responseType: 'blob', signal, timeout: 120000 });
export const uploadOptPrGrtConsPct         = (file, onProg) => optPrUpload('/upload/opt-pr/grt-cons-pct', file, onProg);
export const getOptPrGrtConsPct           = (params)         => api.get('/upload/opt-pr/grt-cons-pct',             { params });
export const exportOptPrGrtConsPct        = (params, signal) => api.get('/upload/opt-pr/grt-cons-pct-export',      { params, responseType: 'blob', signal, timeout: 120000 });
// ── BGT Data (SALE V-Q.xlsx → SALE_BGT_DATA, loaded by ml-engine) ──
export const uploadBgtData = (file, onProgress) => {
  const fd = new FormData(); fd.append('file', file);
  return api.post('/upload/bgt-data', fd, {
    headers: { 'Content-Type': 'multipart/form-data' }, timeout: 600000,
    onUploadProgress: e => onProgress && onProgress(Math.round((e.loaded * 100) / e.total)),
  });
};
export const getBgtDataProgress = (jobId)  => api.get(`/upload/bgt-data/progress/${jobId}`);
export const getBgtData         = (params) => api.get('/upload/bgt-data', { params });

export const uploadOptPrGrtConsideration   = (file, onProg, mode = 'upsert') => {
  const fd = new FormData(); fd.append('file', file); fd.append('mode', mode);
  return api.post('/upload/opt-pr/grt-consideration', fd, {
    headers: { 'Content-Type': 'multipart/form-data' },
    onUploadProgress: e => onProg && onProg(Math.round((e.loaded * 100) / e.total)),
  });
};
export const getOptPrGrtConsideration      = (params)         => api.get('/upload/opt-pr/grt-consideration',           { params });
export const exportOptPrGrtConsideration   = (params, signal) => api.get('/upload/opt-pr/grt-consideration-export',    { params, responseType: 'blob', signal, timeout: 120000 });
export const deleteOptPrGrtConsideration   = ()               => api.delete('/upload/opt-pr/grt-consideration',        { timeout: 120000 });
export const uploadOptPrStoreMonthDisp     = (file, onProg) => optPrUpload('/upload/opt-pr/store-month-disp', file, onProg);
export const getOptPrStoreMonthDispProgress = (jobId) => api.get(`/upload/opt-pr/store-month-disp/progress/${jobId}`);
export const getOptPrStoreMonthDisp        = (params)         => api.get('/upload/opt-pr/store-month-disp',        { params });
export const exportOptPrStoreMonthDisp     = (params, signal) => api.get('/upload/opt-pr/store-month-disp-export', { params, responseType: 'blob', signal, timeout: 120000 });
export const uploadOptPrStoreMonthSale     = (file, onProg) => optPrUpload('/upload/opt-pr/store-month-sale', file, onProg);
export const getOptPrStoreMonthSaleProgress = (jobId) => api.get(`/upload/opt-pr/store-month-sale/progress/${jobId}`);
export const getOptPrStoreMonthSale        = (params)         => api.get('/upload/opt-pr/store-month-sale',        { params });
export const exportOptPrStoreMonthSale     = (params, signal) => api.get('/upload/opt-pr/store-month-sale-export', { params, responseType: 'blob', signal, timeout: 120000 });
export const uploadOptPrStStk              = (file, onProg) => optPrUpload('/upload/opt-pr/st-stk', file, onProg);
// Refresh OPT_PR_ST_STK from the TRF-IN Monthly Store Sub-Stock (SEG) snapshot — one MERGE
// on the server, no file. Upsert only: stores the snapshot does not cover keep their value.
export const syncOptPrStStk = () => api.post('/upload/opt-pr/st-stk/sync', {}, { timeout: 600000 });
export const getOptPrStStkProgress         = (jobId) => api.get(`/upload/opt-pr/st-stk/progress/${jobId}`);
export const getOptPrStStk                = (params)         => api.get('/upload/opt-pr/st-stk',        { params });
export const exportOptPrStStk             = (params, signal) => api.get('/upload/opt-pr/st-stk-export', { params, responseType: 'blob', signal, timeout: 120000 });

// ── OPT PR Calculation ───────────────────────────────────
export const getOptPrColumns     = ()              => api.get('/saleplan/opt-pr-columns');
export const getOptPrSummary     = (body = {})     => api.post('/saleplan/opt-pr-summary', body);
export const getOptPrMonths      = ()              => api.get('/saleplan/opt-pr-months');
export const getOptPrInputCounts = ()              => api.get('/saleplan/opt-pr-input-counts');
export const getOptPrRngSegs     = ()              => api.get('/saleplan/opt-pr-rng-segs');
export const runOptPr            = (body)          => api.post('/saleplan/opt-pr-run', body);
export const exportOptPr         = (body, signal)  => api.post('/saleplan/opt-pr-export',     body, { responseType: 'blob', signal });
export const exportOptPrRaw       = (body, signal)  => api.post('/saleplan/opt-pr-export-raw', body, { responseType: 'blob', signal });
export const saveOptPr            = (body, signal)  => api.post('/saleplan/opt-pr-save',        body, { signal });
export const getOptPrSaveLog      = ()              => api.get('/saleplan/opt-pr-save-log');
export const downloadOptPrAlgoDoc  = ()              => api.get('/saleplan/opt-pr-algo-doc', { responseType: 'blob' });
export const getOptPrResultMonths  = ()              => api.get('/saleplan/opt-pr-result-months');
export const getOptPrResultAgg     = (params)        => api.get('/saleplan/opt-pr-result-agg',    { params });
export const getOptPrResultDetail  = (params)        => api.get('/saleplan/opt-pr-result-detail', { params });
export const getOptPrResultExport  = (params, signal) => api.get('/saleplan/opt-pr-result-export', { params, responseType:'blob', signal });

// ── CO Option PR (Stage 2) ───────────────────────────────
export const getCoOptPrColumns = ()     => api.get('/saleplan/co-opt-pr-columns');
// Why is a picker empty? -> { ready, required, missing:[], empty:[] }
export const getOptPrInputStatus = ()   => api.get('/saleplan/opt-pr-input-status');
export const getCoOptPrRdcs    = ()     => api.get('/saleplan/co-opt-pr-rdcs');
export const getCoOptPrMajCats = ()     => api.get('/saleplan/co-opt-pr-maj-cats');
export const runCoOptPr        = (body)  => api.post('/saleplan/co-opt-pr-run', body);
export const saveCoOptPr       = (body)  => api.post('/saleplan/co-opt-pr-save', body);
export const getCoOptPrSaved   = (params) => api.get('/saleplan/co-opt-pr-saved', { params });
// Options + Option PR on one row, joined from the STORED results — no compute.
export const getCoOptPrSummary = (params) => api.get('/saleplan/co-opt-pr-summary', { params });
// Min Qty · MAJ-CAT tab: the min-adjustment rule over the STORED Option PR lines — read-only.
export const getCoOptPrMinQtySummary = (body) => api.post('/saleplan/co-opt-pr-minqty-summary', body, { timeout: 300000 });
// "Open in Excel" without a download: parks a CSV behind a 10-minute link Excel opens itself
// (planning-service routes/xlOpen.js). Returns { path } — relative to this origin.
// A { name, sheet } body is a whole styled sheet (the vetting STORE sheet with every
// MAJ CAT is ~3 lakh rows, ~60 MB of JSON to upload), so it gets 10 minutes.
export const createXlLink = (body) => api.post('/aks-opt-pr/xl-open', body, { timeout: body?.sheet ? 600000 : 120000 });
// The same route, { name, sheet } -> a coloured .xlsx (bands, number formats) as a download.
export const downloadXlSheet = (body) => api.post('/aks-opt-pr/xl-open/download', body, { timeout: 600000, responseType: 'blob' });
// The CO executions, newest first: one row per Option PR run plus the Options run it was
// computed against. Drives the session list on the Saved page.
export const getCoOptPrSessions = (params) => api.get('/saleplan/co-opt-pr-sessions', { params });
export const getSpacePlanResultAgg   = (params)        => api.get('/saleplan/space-plan-result-agg',   { params });
export const getSpacePlanSavedExport = (params, signal) => api.get('/saleplan/space-plan-saved-export', { params, responseType:'blob', signal });

export const startOptPrNetworkImport       = ()      => api.post('/upload/opt-pr/import-network');
export const getOptPrNetworkImportProgress = (jobId) => api.get(`/upload/opt-pr/import-network/progress/${jobId}`);

// ── OPT PR Store Week DISP ───────────────────────────────────────
export const uploadOptPrStoreWeekDisp       = (file, onProg) => { const fd = new FormData(); fd.append('file', file); return api.post('/upload/opt-pr/store-week-disp', fd, { headers: { 'Content-Type': 'multipart/form-data' }, onUploadProgress: e => onProg && onProg(Math.round((e.loaded*100)/e.total)) }); };
export const getOptPrStoreWeekDispProgress  = (jobId) => api.get(`/upload/opt-pr/store-week-disp/progress/${jobId}`);
export const getOptPrStoreWeekDisp          = (params)         => api.get('/upload/opt-pr/store-week-disp',        { params });
export const exportOptPrStoreWeekDisp       = (params, signal) => api.get('/upload/opt-pr/store-week-disp-export', { params, responseType: 'blob', signal, timeout: 120000 });

// ── OPT PR Store Week SALE ───────────────────────────────────────
export const uploadOptPrStoreWeekSale       = (file, onProg) => { const fd = new FormData(); fd.append('file', file); return api.post('/upload/opt-pr/store-week-sale', fd, { headers: { 'Content-Type': 'multipart/form-data' }, onUploadProgress: e => onProg && onProg(Math.round((e.loaded*100)/e.total)) }); };
export const getOptPrStoreWeekSaleProgress  = (jobId) => api.get(`/upload/opt-pr/store-week-sale/progress/${jobId}`);
export const getOptPrStoreWeekSale          = (params)         => api.get('/upload/opt-pr/store-week-sale',        { params });
export const exportOptPrStoreWeekSale       = (params, signal) => api.get('/upload/opt-pr/store-week-sale-export', { params, responseType: 'blob', signal, timeout: 120000 });

// ── OPT PR ACC DENSITY ──────────────────────────────────────────
export const uploadOptPrAccDensity          = (file, onProg) => { const fd = new FormData(); fd.append('file', file); return api.post('/upload/opt-pr/acc-density', fd, { headers: { 'Content-Type': 'multipart/form-data' }, onUploadProgress: e => onProg && onProg(Math.round((e.loaded*100)/e.total)) }); };
export const getOptPrAccDensityProgress     = (jobId) => api.get(`/upload/opt-pr/acc-density/progress/${jobId}`);
export const getOptPrAccDensity             = (params)         => api.get('/upload/opt-pr/acc-density',        { params });
export const exportOptPrAccDensity          = (params, signal) => api.get('/upload/opt-pr/acc-density-export', { params, responseType: 'blob', signal, timeout: 120000 });

// ── OPT PR MAJ SEG PR ───────────────────────────────────────────
export const uploadOptPrMajSegPr            = (file, onProg) => { const fd = new FormData(); fd.append('file', file); return api.post('/upload/opt-pr/maj-seg-pr', fd, { headers: { 'Content-Type': 'multipart/form-data' }, onUploadProgress: e => onProg && onProg(Math.round((e.loaded*100)/e.total)) }); };
export const getOptPrMajSegPrProgress       = (jobId) => api.get(`/upload/opt-pr/maj-seg-pr/progress/${jobId}`);
export const getOptPrMajSegPr               = (params)         => api.get('/upload/opt-pr/maj-seg-pr',        { params });
export const exportOptPrMajSegPr            = (params, signal) => api.get('/upload/opt-pr/maj-seg-pr-export', { params, responseType: 'blob', signal, timeout: 120000 });

export default api;

// ── Planogram ──────────────────────────────────────────────
export const getPlanogramNationalModel    = (params) => api.get('/saleplan/planogram/national-model', { params });
export const getPlanogramStoreBom         = (params) => api.get('/saleplan/planogram/store-bom', { params });
export const getPlanogramStoreBomSummary  = (params) => api.get('/saleplan/planogram/store-bom-summary', { params });
export const getPlanogramDcBomSummary     = (params) => api.get('/saleplan/planogram/dc-bom-summary', { params });
export const getPlanogramCoBomSummary     = (params) => api.get('/saleplan/planogram/co-bom-summary', { params });

// ── Transfer In Plan APIs ─────────────────────────────────────────
export const uploadTrfTable       = (table, file, onProgress, mode = 'replace') => {
  const fd = new FormData();
  fd.append('file', file);
  fd.append('mode', mode);
  return api.post(`/trfin/upload/${table}`, fd, {
    headers: { 'Content-Type': 'multipart/form-data' },
    onUploadProgress: e => onProgress && onProgress(Math.round((e.loaded * 100) / e.total)),
    timeout: 300000,
  });
};
export const getTrfRefTable       = (table, params)  => api.get(`/trfin/ref/${table}`, { params });
export const getTrfRefDistinct    = (table, col, search) => api.get(`/trfin/ref/${table}/distinct`, { params: { col, search } });
export const getTrfWeeks          = ()                => api.get('/trfin/weeks');
export const getTrfMajCats        = ()                => api.get('/trfin/majcats');
export const getTrfStores         = ()                => api.get('/trfin/stores');
export const getTrfRdcs           = ()                => api.get('/trfin/rdcs');
export const executeTrfPlan       = (body)            => api.post('/trfin/execute', body, { timeout: 600000 });
export const getTrfOutput         = (params)          => api.get('/trfin/output', { params, timeout: 30000 });
export const getTrfOutputFilters  = ()                => api.get('/trfin/output-filters');
export const exportTrfCsv         = (params, signal)  => api.get('/trfin/export-csv', { params, responseType: 'blob', signal, timeout: 600000 });
export const resetTrfPlan         = ()                => api.delete('/trfin/reset');
export const syncTrfTable         = (table)           => api.post(`/trfin/sync/${table}`);
export const getSyncStatus        = (jobId)           => api.get(`/trfin/sync-status/${jobId}`);

// SF SP execution (Snowflake stored procedures)
export const executeTrfSF         = (body)            => api.post('/trfin/execute-sf',      body, { timeout: 300000 });
export const executeFullRun       = (body)            => api.post('/trfin/execute-full',     body, { timeout: 300000 });
export const executePpSF          = (body)            => api.post('/trfin/execute-pp-sf',   body, { timeout: 300000 });
export const executeSubLevel      = (body)            => api.post('/trfin/execute-sublevel', body, { timeout: 300000 });
export const getExecuteStatus     = (jobId)           => api.get(`/trfin/execute-status/${jobId}`);
export const getLiveStatus        = ()                => api.get('/trfin/live-status');
export const getTrfOutputSF       = (params)          => api.get('/trfin/output-sf',          { params });
export const getPpOutputSF        = (params)          => api.get('/trfin/output-pp-sf',        { params });
export const getSubLevelOutput    = (params)          => api.get('/trfin/output-sublevel',     { params });
export const getSubLevelPpOutput  = (params)          => api.get('/trfin/output-sublevel-pp',  { params });
export const getInputStatus       = ()                => api.get('/trfin/input-status');
export const resetSubLevel          = ()               => api.delete('/trfin/reset-sublevel');
export const resetSubLevelByLevel   = (level)          => api.delete('/trfin/reset-sublevel-level', { params: { level } });
export const getSubLevelOutputStatus= ()               => api.get('/trfin/output-status-by-level');
export const exportSubLevelCsv      = (params, signal) => api.get('/trfin/export-sublevel-csv',    { params, responseType: 'blob', timeout: 600000, signal });
export const exportSubLevelPpCsv    = (params, signal) => api.get('/trfin/export-sublevel-pp-csv', { params, responseType: 'blob', timeout: 600000, signal });
export const exportTrfPivot         = (params, signal) => api.get('/trfin/export-pivot',           { params, responseType: 'blob', timeout: 600000, signal });
export const exportSubLevelPivot    = (params, signal) => api.get('/trfin/export-sublevel-pivot',  { params, responseType: 'blob', timeout: 600000, signal });

// ── Purchase Plan APIs ────────────────────────────────────────────
export const getPpRdcs            = ()                => api.get('/pp/rdcs');
export const executePurchasePlan  = (body)            => api.post('/pp/execute', body, { timeout: 600000 });
export const getPpOutput          = (params)          => api.get('/pp/output', { params, timeout: 30000 });
export const getPpOutputFilters   = ()                => api.get('/pp/output-filters');
export const exportPpCsv          = (params, signal)  => api.get('/pp/export-csv', { params, responseType: 'blob', signal, timeout: 600000 });
export const exportPpPivot        = (params, signal)  => api.get('/pp/export-pivot', { params, responseType: 'blob', signal, timeout: 600000 });
export const resetPurchasePlan    = ()                => api.delete('/pp/reset');
export const exportPlanogramStep          = (step, params) => api.get(`/saleplan/planogram/${step}/export`, { params, responseType: 'blob' });

// ── Planogram Auto-Pipeline ────────────────────────────────
export const getPlanogramPipelineStatus   = ()      => api.get('/saleplan/planogram/pipeline-status');
export const runPlanogramPipeline         = ()      => api.post('/saleplan/planogram/run');
export const getPlanogramRunProgress      = (jobId) => api.get(`/saleplan/planogram/run/progress/${jobId}`);

// ── Planogram Upload (input staging tables) ───────────────
const plgUpload = (endpoint) => (file, onProgress) => {
  const fd = new FormData(); fd.append('file', file);
  return api.post(`/upload/${endpoint}`, fd, {
    headers: { 'Content-Type': 'multipart/form-data' },
    onUploadProgress: e => onProgress && onProgress(Math.round((e.loaded * 100) / e.total)),
  });
};
export const uploadPlanogramNM              = plgUpload('planogram/nm-upload');
export const uploadPlanogramStBom           = plgUpload('planogram/st-bom-upload');
export const uploadPlanogramStBomSummary    = plgUpload('planogram/st-bom-summary-upload');
export const uploadPlanogramDcBomSummary    = plgUpload('planogram/dc-bom-summary-upload');
export const uploadPlanogramCoBomSummary    = plgUpload('planogram/co-bom-summary-upload');
export const getPlanogramUploadNM           = (p) => api.get('/upload/planogram/nm-upload',            { params: p });
export const getPlanogramUploadStBom        = (p) => api.get('/upload/planogram/st-bom-upload',        { params: p });
export const getPlanogramUploadStBomSummary = (p) => api.get('/upload/planogram/st-bom-summary-upload',{ params: p });
export const getPlanogramUploadDcBomSummary = (p) => api.get('/upload/planogram/dc-bom-summary-upload',{ params: p });
export const getPlanogramUploadCoBomSummary = (p) => api.get('/upload/planogram/co-bom-summary-upload',{ params: p });

// ── Space Plan ────────────────────────────────────────────
export const getSpacePlanAllMonths         = (lyspOnly = false) => api.get('/saleplan/space-plan-all-months' + (lyspOnly ? '?lysp_only=1' : ''));
export const getSpacePlanBgtMonths         = () => api.get('/saleplan/space-plan-bgt-months');
// Months the MONTH_PLAN budget source can cover. Resolved from the newest SAVED
// month-plan session per FY, the same pick the engine's _bgt_source_sql makes, so the
// months offered are the months a run will actually read.
export const getSpacePlanMpMonths          = () => api.get('/saleplan/space-plan-mp-months');
export const getSpacePlanActualMonths      = () => api.get('/saleplan/space-plan-all-months?actual_only=1');
export const postSpacePlanExport           = (data, signal) => api.post('/saleplan/space-plan-export', data, { timeout: 1800000, signal });
// onProgress(loadedBytes, totalBytesOrNull) — this export reaches ~143 MB, so the caller
// needs something to show; without it the button sits on a spinner with no sign of life.
// Export jobs: progress that outlives the page. The list is keyed to the signed-in user
// server-side (from the token, not a parameter), so any tab or device sees the same job.
// Queue an export. Returns { job_id } immediately — the work happens server-side and the
// job strip tracks it, so the browser holds nothing open and closing the tab costs nothing.
export const startSpacePlanExport = (data) =>
  api.post('/saleplan/space-plan-export-start', data, { timeout: 60_000 });
export const listSpacePlanExportJobs = (limit = 8) =>
  api.get('/saleplan/space-plan-export-jobs', { params: { limit } });
// Two steps, because a 161 MB file must reach disk without passing through the JS heap.
// That needs a real browser navigation, and a navigation cannot send an Authorization
// header — so an authenticated call mints a two-minute, single-job ticket first, and the
// navigation carries that instead. Session JWTs never appear in a URL.
export const getSpacePlanExportTicket = (id) =>
  api.get(`/saleplan/space-plan-export-job/${id}/ticket`);
export const spacePlanExportJobFileUrl = (id, ticket) =>
  `${api.defaults.baseURL || ''}/saleplan/space-plan-export-job/${id}/file?t=${encodeURIComponent(ticket)}`;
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
export const uploadSpacePlanMinMax             = (fd)             => api.post('/saleplan/space-plan-min-max', fd,        { headers: { 'Content-Type': 'multipart/form-data' } });
export const downloadSpacePlanMinMaxSample     = ()               => api.get('/saleplan/space-plan-min-max-sample',      { responseType: 'blob' });
export const exportSpacePlanMinMax             = (params, signal) => api.get('/saleplan/space-plan-min-max-export',      { params, responseType: 'blob', signal, timeout: 120000 });
export const getSpacePlanModelCons             = (params)         => api.get('/saleplan/space-plan-model-cons',          { params });
export const uploadSpacePlanModelCons          = (fd)             => api.post('/saleplan/space-plan-model-cons', fd,     { headers: { 'Content-Type': 'multipart/form-data' } });
export const downloadSpacePlanModelConsSample  = ()               => api.get('/saleplan/space-plan-model-cons-sample',   { responseType: 'blob' });
export const exportSpacePlanModelCons          = (params, signal) => api.get('/saleplan/space-plan-model-cons-export',   { params, responseType: 'blob', signal, timeout: 120000 });
export const getSpacePlanStoreCat              = (params)         => api.get('/saleplan/space-plan-store-cat',           { params });
export const uploadSpacePlanStoreCat           = (fd)             => api.post('/saleplan/space-plan-store-cat', fd,      { headers: { 'Content-Type': 'multipart/form-data' } });
export const downloadSpacePlanStoreCatSample   = ()               => api.get('/saleplan/space-plan-store-cat-sample',    { responseType: 'blob' });
export const exportSpacePlanStoreCat           = (params, signal) => api.get('/saleplan/space-plan-store-cat-export',    { params, responseType: 'blob', signal, timeout: 120000 });

// ── Monthly Transfer In & Purchase Plan APIs ──────────────────────
export const uploadMtfTable       = (table, file, onProgress, mode = 'replace', fyYear) => {
  const fd = new FormData();
  fd.append('file', file);
  fd.append('mode', mode);
  if (fyYear != null) fd.append('fy_year', String(fyYear));
  return api.post(`/trfin-month/upload/${table}`, fd, {
    headers: { 'Content-Type': 'multipart/form-data' },
    onUploadProgress: e => onProgress && onProgress(Math.round((e.loaded * 100) / e.total)),
    timeout: 300000,
  });
};
export const getMtfRef            = (table, params)  => api.get(`/trfin-month/ref/${table}`, { params });
export const getMtfLong           = (table, params)  => api.get(`/trfin-month/long/${table}`, { params, timeout: 120000 });
export const getMtfRefDistinct    = (table, col, search, f)  => api.get(`/trfin-month/ref/${table}/distinct`,  { params: { col, search, ...(f && Object.keys(f).length ? { filters: JSON.stringify(f) } : {}) } });
export const getMtfLongDistinct   = (table, col, search, f)  => api.get(`/trfin-month/long/${table}/distinct`, { params: { col, search, ...(f && Object.keys(f).length ? { filters: JSON.stringify(f) } : {}) } });
export const deleteMtfLongMonth   = (table, month)   => api.delete(`/trfin-month/long/${table}`, { params: { month } });
export const truncateMtfTable     = (table)          => api.delete(`/trfin-month/truncate/${table}`);
export const getMtfUploadProgress = (jobId)          => api.get(`/trfin-month/upload-progress/${jobId}`);
export const generateMtfSegQty    = (body = {})      => api.post('/trfin-month/generate-seg-qty', body);
export const getMtfSegGenStatus   = (jobId)          => api.get(`/trfin-month/generate-seg-qty/status/${jobId}`);
export const getMtfMonths         = ()                => api.get('/trfin-month/months');
export const getMtfMajCats        = ()                => api.get('/trfin-month/majcats');
export const getMtfStores         = ()                => api.get('/trfin-month/stores');
export const getMtfRdcs           = ()                => api.get('/trfin-month/rdcs');
export const executeMtfPlan       = (body)            => api.post('/trfin-month/execute',    body, { timeout: 60000 });
export const getMtfJobStatus      = (jobId)           => api.get(`/trfin-month/execute-status/${jobId}`);
export const executeMtfPP         = (body)            => api.post('/trfin-month/execute-pp', body, { timeout: 600000 });
export const getMtfOutput         = (params)          => api.get('/trfin-month/output',         { params, timeout: 30000 });
export const getMtfOutputFilters  = (params)          => api.get('/trfin-month/output-filters', { params });
export const getMtfOutputDistinct = (params)          => api.get('/trfin-month/output-distinct', { params, timeout: 30000 });
export const exportMtfCsv         = (params, signal)  => api.get('/trfin-month/export-csv',     { params, responseType: 'blob', signal, timeout: 600000 });
export const exportMtfXlsx        = (params, signal)  => api.get('/trfin-month/export-xlsx',    { params, responseType: 'blob', signal, timeout: 600000 });
export const resetMtfPlan         = ()                => api.delete('/trfin-month/reset');
export const getMtfPPOutput       = (params)          => api.get('/trfin-month/output-pp',         { params, timeout: 30000 });
export const getMtfPPOutputFilters= (params)          => api.get('/trfin-month/output-pp-filters', { params });
export const getMtfPPOutputDistinct=(params)          => api.get('/trfin-month/output-pp-distinct', { params, timeout: 30000 });
export const exportMtfPPCsv       = (params, signal)  => api.get('/trfin-month/export-pp-csv',     { params, responseType: 'blob', signal, timeout: 600000 });
export const exportMtfPPXlsx      = (params, signal)  => api.get('/trfin-month/export-pp-xlsx',  { params, responseType: 'blob', signal, timeout: 600000 });
export const resetMtfPP           = ()                => api.delete('/trfin-month/reset-pp');
export const getMtfLiveStatus     = ()                => api.get('/trfin-month/live-status');
export const importMtfPrData      = ()                => api.post('/trfin-month/import-prdata', {}, { timeout: 300000 });
export const getMtfOutputYears    = ()                => api.get('/trfin-month/output-years');
export const getMtfOutputAgg      = (params)          => api.get('/trfin-month/output-agg',     { params, timeout: 30000 });
export const getMtfOutputCustom   = (params)          => api.get('/trfin-month/output-custom',  { params, timeout: 30000 });
export const getMtfPPOutputYears  = ()                => api.get('/trfin-month/output-pp-years');
export const getMtfPPOutputAgg    = (params)          => api.get('/trfin-month/output-pp-agg',    { params, timeout: 30000 });
export const getMtfPPOutputCustom = (params)          => api.get('/trfin-month/output-pp-custom', { params, timeout: 30000 });
export const getMtfRevisedDispQty       = (params) => api.get('/trfin-month/revised-disp-qty',        { params, timeout: 30000 });
export const getMtfRevisedDispQtySaved  = (params) => api.get('/trfin-month/revised-disp-qty/saved',  { params, timeout: 30000 });
export const saveMtfRevisedDispQty      = ()       => api.post('/trfin-month/revised-disp-qty/save', {}, { timeout: 120000 });

// ── Auto Sale (Store × MAJ_CAT KPIs from DataV2 — truncate + reload) ─────────
export const generateAutoSale     = (body = {})    => api.post('/auto-sale/generate', body);
export const getAutoSaleStatus    = (jobId)        => api.get(`/auto-sale/generate/status/${jobId}`);
export const getAutoSaleLogs      = ()             => api.get('/auto-sale/logs');
export const getAutoSaleInfo      = ()             => api.get('/auto-sale/info');
export const getAutoSaleData      = (params)       => api.get('/auto-sale/data', { params, timeout: 120000 });
export const getAutoSaleDistinct  = (col, search)  => api.get('/auto-sale/data/distinct', { params: { col, search } });
export const getAutoSaleMatrix         = (params)      => api.get('/auto-sale/matrix', { params, timeout: 120000 });
export const getAutoSaleMatrixDistinct = (col, search) => api.get('/auto-sale/matrix/distinct', { params: { col, search } });
export const computeAutoSale           = (body = {})   => api.post('/auto-sale/compute', body);
export const getAutoSaleComputeStatus  = (jobId)       => api.get(`/auto-sale/compute/status/${jobId}`);
export const getAutoSalePlan           = (params)      => api.get('/auto-sale/plan', { params, timeout: 120000 });
export const getAutoSalePlanDistinct   = (col, search, month) => api.get('/auto-sale/plan/distinct', { params: { col, search, month } });

// ── Gandola Inputs Sync (3 AUTO GANDOLA input tables from DataV2 — truncate + reload) ──
export const generateGandolaSync   = (body = {}) => api.post('/gandola-sync/generate', body);
export const getGandolaSyncStatus  = (jobId)     => api.get(`/gandola-sync/generate/status/${jobId}`);
export const getGandolaSyncLogs    = ()          => api.get('/gandola-sync/logs');
export const getGandolaSyncInfo    = ()          => api.get('/gandola-sync/info');
export const getGandolaSyncFys     = ()          => api.get('/gandola-sync/fys');
export const getGandolaSyncWeeks   = (fy)        => api.get('/gandola-sync/weeks', { params: { fy } });

// ── Snowflake KPI Data Sync (DataV2 → Snowflake ST_MAJ_CAT_SAL_STK_FIX_KPI_DATA) ──
export const generateSfGandolaKpiSync  = (body = {}) => api.post('/sf-gandola-sync/kpi/generate', body);
export const getSfGandolaKpiSyncStatus = (jobId)     => api.get(`/sf-gandola-sync/kpi/generate/status/${jobId}`);
export const getSfGandolaKpiSyncLogs   = ()          => api.get('/sf-gandola-sync/kpi/logs');
export const getSfGandolaKpiSyncInfo   = ()          => api.get('/sf-gandola-sync/kpi/info');
export const cancelSfGandolaKpiSync    = ()          => api.post('/sf-gandola-sync/kpi/cancel', {});
export const getSfKpiBuildFys          = ()          => api.get('/sf-gandola-sync/kpi/fys');
export const getSfKpiBuildWeeks        = (fy)        => api.get('/sf-gandola-sync/kpi/weeks', { params: { fy } });

// ── Gandola Bulk Upload (manual Excel/CSV load for the 3 AUTO GANDOLA input tables) ──
export const uploadGandolaTable      = (table, file, onProgress, mode = 'replace') => {
  const fd = new FormData();
  fd.append('file', file);
  fd.append('mode', mode);
  return api.post(`/gandola-sync/upload/${table}`, fd, {
    headers: { 'Content-Type': 'multipart/form-data' },
    onUploadProgress: e => onProgress && e.total && onProgress(Math.round((e.loaded * 100) / e.total)),
    timeout: 600000,
  });
};
export const getGandolaUploadStatus  = (jobId)               => api.get(`/gandola-sync/upload/status/${jobId}`);
export const getGandolaTableData     = (table, params)       => api.get(`/gandola-sync/table/${table}/data`, { params, timeout: 120000 });
export const getGandolaTableDistinct = (table, col, search)  => api.get(`/gandola-sync/table/${table}/distinct`, { params: { col, search } });

// ── Weekly Cont% — Display (single-metric upload → WEEK_WISE_DISP_Q_WIDE / _V_WIDE) ──
// metric = 'Q' (DISP-Q) or 'V' (DISP-V); each upload replaces only that metric's table.
export const uploadWeeklyContDisp   = (metric, file, onProgress) => {
  const fd = new FormData();
  fd.append('file', file);
  fd.append('metric', metric);
  return api.post('/weekly-cont/upload', fd, {
    headers: { 'Content-Type': 'multipart/form-data' },
    onUploadProgress: e => onProgress && e.total && onProgress(Math.round((e.loaded * 100) / e.total)),
    timeout: 600000,
  });
};
export const getWeeklyContUploadStatus = (jobId)               => api.get(`/weekly-cont/upload/status/${jobId}`);
export const getWeeklyContData         = (metric, params)      => api.get('/weekly-cont/data', { params: { ...params, metric }, timeout: 120000 });
export const getWeeklyContDistinct     = (metric, col, search) => api.get('/weekly-cont/distinct', { params: { metric, col, search } });

// ── Contribution (month-wise) — one file per dimension → CONT_<DIM> (ml-engine streaming load) ──
export const uploadContMonth        = (dim, file, onProgress) => {
  const fd = new FormData();
  fd.append('file', file);
  fd.append('dim', dim);
  return api.post('/cont-month/upload', fd, {
    headers: { 'Content-Type': 'multipart/form-data' },
    onUploadProgress: e => onProgress && e.total && onProgress(Math.round((e.loaded * 100) / e.total)),
    timeout: 600000,
  });
};
export const getContMonthUploadStatus = (jobId)          => api.get(`/cont-month/upload/status/${jobId}`);
export const getContMonthData         = (dim, params)    => api.get('/cont-month/data', { params: { ...params, dim }, timeout: 120000 });

// ── Contribution Execution (Sale + Display + Contribution, per Store×MajCat×dim-value) ──
export const getContExecOptions   = ()        => api.get('/cont-month/exec/options');
export const runContExec          = (params)  => api.get('/cont-month/exec/run', { params, timeout: 300000 });
// Run-All: background compute of selected weeks × dimensions into CONT_EXEC_RESULT
export const runContExecAll       = (body)    => api.post('/cont-month/exec/run-all', body);
export const getContExecAllStatus = (jobId)   => api.get(`/cont-month/exec/run-all/status/${jobId}`);
export const getContExecResult    = (params)  => api.get('/cont-month/exec/result', { params, timeout: 120000 });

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

// ── Monthly Sub-Level Plans (SEG / MVGR / SZ / VND) ───────────────
export const executeMtfSubLevel       = (body)            => api.post('/trfin-month/execute-sublevel', body, { timeout: 600000 });
export const getMtfSubLevelJobStatus  = (jobId)           => api.get(`/trfin-month/execute-sublevel-status/${jobId}`);
export const getMtfSubInputStatus     = ()                => api.get('/trfin-month/input-status-sub');
export const getMtfSubOutputStatus    = ()                => api.get('/trfin-month/output-status-sublevel-by-level');
export const getMtfSubOutput          = (params)          => api.get('/trfin-month/output-sublevel',    { params, timeout: 30000 });
export const getMtfSubDistinct        = (params)          => api.get('/trfin-month/output-sublevel-distinct',    { params, timeout: 30000 });
export const getMtfSubPPDistinct      = (params)          => api.get('/trfin-month/output-sublevel-pp-distinct', { params, timeout: 30000 });
export const getMtfSubPPOutput        = (params)          => api.get('/trfin-month/output-sublevel-pp', { params, timeout: 30000 });
export const resetMtfSub              = ()                => api.delete('/trfin-month/reset-sublevel');
export const resetMtfSubByLevel       = (level)          => api.delete('/trfin-month/reset-sublevel-level', { params: { level } });
export const exportMtfSubCsv          = (params, signal)  => api.get('/trfin-month/export-sublevel-csv',    { params, responseType: 'blob', signal, timeout: 600000 });
export const exportMtfSubPpCsv        = (params, signal)  => api.get('/trfin-month/export-sublevel-pp-csv', { params, responseType: 'blob', signal, timeout: 600000 });
