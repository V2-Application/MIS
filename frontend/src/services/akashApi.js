// ============================================================================
// akashApi.js — AKASH SIR MODULE : API base for the Snowflake-backed mirror
// ----------------------------------------------------------------------------
// The mirrored pages are the SAME React components as the live MSSQL ones,
// rendered with variant="aks" (the pattern already proven by SfDWeekly.jsx).
// A page therefore needs one thing at runtime: which API prefix to call.
// That mapping lives here, in one place, so no page hard-codes a URL.
//
// Prefixes are separate from the MSSQL ones (/api/aks-* vs /api/*) so the two
// modules can never accidentally share a request, and so the gateway allowlist
// makes the boundary explicit.
//
// NOTE: every /api/aks-* prefix must ALSO be added to the api-gateway proxy
// allowlist in api-gateway/src/index.js. The gateway passes nothing through by
// default — an unlisted prefix returns 404, not a 502, which makes it look like
// a frontend bug rather than a missing route.
// ============================================================================

// The LIVE axios instance from services/api.js is reused deliberately — see the
// "Axios instance" section below for why a separate instance cannot work here.
import api from './api';

// React is imported for ONE thing: useProcLoad() at the bottom of this file, the
// shared "Load from proc" job-polling hook the three reference-data pages use.
// It is a hook rather than a component so it can live here (a .js module, no
// JSX) instead of forcing a circular import between the three pages and
// AkashPages.masterdata.jsx, which already imports two of them.
import { useCallback, useEffect, useRef, useState } from 'react';

// ── Variant → API prefix map ────────────────────────────────────────────────
// 'mssql' is the existing live module; 'aks' is the Snowflake mirror.
// A page reads its prefix via apiBase(variant, area) and is otherwise identical.
const PREFIX = {
  mssql: {
    upload:     '/api/upload',
    saleplan:   '/api/saleplan',
    spaceplan:  '/api/saleplan',   // spacePlan.js is mounted under /api/saleplan today
    trfin:      '/api/trfin',
    trfinMonth: '/api/trfin-month',
    pp:         '/api/pp',
    optpr:      '/api/saleplan',   // OPT PR endpoints live inside saleplan.js
    optprUpload:'/api/upload',
    ml:         '/api/ml',
  },
  aks: {
    upload:     '/api/aks-upload',
    saleplan:   '/api/aks-saleplan',
    spaceplan:  '/api/aks-spaceplan',   // own clean prefix, unlike the original
    trfin:      '/api/aks-trfin',
    trfinMonth: '/api/aks-trfin-month',
    pp:         '/api/aks-pp',
    optpr:      '/api/aks-opt-pr',
    // NOT '/api/aks-upload'. That prefix is masterData.js (the 15 master tables)
    // and has never had an /opt-pr/* route, so pointing here was one half of why
    // all 46 OPT PR input routes 404'd under "both prefixes". On the mirror OPT
    // PR's grids, exports and uploads live on OPT PR's OWN router.
    optprUpload:'/api/aks-opt-pr',
    // P6 Article Planning. AKS-ONLY — there is deliberately no `article` entry
    // under `mssql` above, because no SQL Server article-planning module exists
    // to mirror. apiBase() therefore THROWS on ('mssql','article') instead of
    // returning undefined and letting the page issue requests to "/undefined/...".
    // If an MSSQL twin is ever built, add it there; do not alias it to
    // '/api/upload' to silence the throw.
    article:    '/api/aks-article',
    /* Plan Live 360 - the four monthly plans on one key. AKS-ONLY, and for a
       stronger reason than `article` above: the four Snowflake views it reads
       (db-scripts/355) have no SQL Server equivalent, and two of the plans it
       joins only exist on the mirror. apiBase() throwing on ('mssql','plan360')
       is the wanted answer. */
    plan360:    '/api/aks-plan360',
    ml:         '/api/ml/aks',
  },
  /* 'mis' — the MIS module reading a mirror table under its OWN slug, its own
     permission and its own Snowflake object. Today that is exactly one page:
     Store Master at /sf-mis-store-master, which mounts the SAME component
     /aks/store-master does but talks to the 'mis-store-master' slug over
     AKS_SILVER.SLV_MIS_STORE_MASTER — the MIS module's own store master table,
     with its own uploader (db-scripts/353; it was a read-only view over the
     planning master until then) and, since db-scripts/377, its own COLUMNS: the
     MIS team's ST-MASTER.xlsx sheet 'ST', 24 of them, sharing six names with the
     planning master's file and meaning something different by two of those.

     Same router, so the same prefix: what makes it a different variant is the
     slug and the capabilities, not the address. Only `upload` is listed — every
     other area genuinely does not exist for MIS, and apiBase() throwing is the
     wanted answer there rather than a request to an AKASH engine an MIS reader
     has no permission for. */
  mis: {
    upload:     '/api/aks-upload',
  },
};

export const VARIANTS = Object.keys(PREFIX);

/**
 * API prefix for a variant + functional area.
 * Throws on an unknown pair rather than returning undefined — a silently
 * undefined base produces requests to "/undefined/..." that are far harder to
 * diagnose than an exception at render time.
 */
export function apiBase(variant = 'mssql', area = 'saleplan') {
  const v = PREFIX[variant];
  if (!v) throw new Error(`akashApi: unknown variant "${variant}" (expected one of ${VARIANTS.join(', ')})`);
  const base = v[area];
  if (!base) throw new Error(`akashApi: unknown area "${area}" for variant "${variant}"`);
  return base;
}

/** True when this render is the Snowflake mirror. Handy for badges/labels.
 *  'mis' counts: it is the same mirror, reached through the MIS module's own
 *  slug and its own table. Everything this flag switches — the mirror API path, the
 *  Snowflake column set, the source badge — is right for it too. What is NOT
 *  the same is what may be WRITTEN, and that is decided per slug in
 *  AKS_MASTER_CAPS below, never from this flag.
 *
 *  A page that must distinguish the two compares `variant === 'mis'` itself
 *  (StoreMaster does, for the table-name badge).
 *
 *  DERIVED FROM PREFIX, not a hand-kept list, and that is the whole point. This
 *  read `variant === 'aks'` while PREFIX already carried 'mis', and the drift is
 *  SILENT in the worst way: masterDataApi() falls through to its MSSQL branch,
 *  so /sf-mis-store-master rendered SQL Server's 666-row ST_MASTER — badge,
 *  column count, upload panel and all — as if it were the Snowflake view. Every
 *  variant in PREFIX except 'mssql' is a mirror by definition; adding one there
 *  is now enough. Variants that never reach this file ('sf', 'sfm' on the
 *  Gandola pages) are not in PREFIX and are unaffected. */
export const MIRROR_VARIANTS = VARIANTS.filter(v => v !== 'mssql');
export const isAks = (variant) => MIRROR_VARIANTS.includes(variant);

/**
 * Human label for the data source, shown in page headers so a user is never
 * unsure which database they are looking at. With two near-identical modules
 * side by side, this is not decoration — it is what stops someone reporting a
 * "bug" that is actually them being on the other tab.
 */
export const sourceLabel = (variant) =>
  (isAks(variant) ? 'Snowflake · V2RETAIL AKS_*' : 'SQL Server · DEMANFORCASTING');

// ── Axios instance ──────────────────────────────────────────────────────────
// This DELEGATES to the instance exported by services/api.js rather than
// creating its own, and that is not a shortcut — a fresh axios instance cannot
// authenticate at all.
//
// planning-service authenticates with a Bearer JWT (middleware/auth.js reads
// ONLY `Authorization: Bearer …`; there is no cookie fallback). That header is
// attached by a request interceptor living on the api.js instance, and the
// matching response interceptor is what silently refreshes an expired token on a
// 401 and replays the request. A standalone `axios.create({ withCredentials })`
// carries neither, so every /api/aks-* call from it would 401 — and after the
// refresh path, log the user out. Reusing the instance means the mirror inherits
// token injection, refresh-and-retry, and any future auth change for free.
//
// api.js sets baseURL '/api', so the full '/api/aks-upload/...' paths in PREFIX
// must have that prefix stripped before being handed over, or the request goes
// to '/api/api/aks-upload/...'.
const rel = (p) => (p.startsWith('/api/') ? p.slice(4) : p);
const client = {
  get:    (p, cfg)       => api.get(rel(p), cfg),
  post:   (p, body, cfg) => api.post(rel(p), body, cfg),
  put:    (p, body, cfg) => api.put(rel(p), body, cfg),
  delete: (p, cfg)       => api.delete(rel(p), cfg),
};

/**
 * Bind an axios-like caller to one variant + area, so a page can do:
 *   const api = akasApi(variant, 'upload');
 *   api.get('/store-master', { params });
 */
/* Only a real AbortSignal reaches axios. MonthPlanPivotModal calls getPivotExport(params, { onProgress }) - the
   options object lands in the signal slot of the (params, signal) exports and axios threw
   "_config.signal.addEventListener is not a function" (Month Plan Live > Pivot > Export, 16-Nov-2026). */
const abortSig = s => (s && typeof s.addEventListener === 'function' ? s : (s && s.signal && typeof s.signal.addEventListener === 'function' ? s.signal : undefined));

export function akasApi(variant, area) {
  const base = apiBase(variant, area);
  const join = (p) => `${base}${p.startsWith('/') ? p : `/${p}`}`;
  return {
    base,
    get:    (p, cfg)       => client.get(join(p), cfg),
    post:   (p, body, cfg) => client.post(join(p), body, cfg),
    put:    (p, body, cfg) => client.put(join(p), body, cfg),
    delete: (p, cfg)       => client.delete(join(p), cfg),
  };
}

// ════════════════════════════════════════════════════════════════════════════
// P1 MASTER DATA — the variant-threading pattern
// ----------------------------------------------------------------------------
// Every Master Data page imports named helpers from services/api.js that
// hard-code '/api/upload/...'. To render the same component against Snowflake it
// needs those calls re-pointed, and it must be IMPOSSIBLE for that to change the
// live SQL Server behaviour.
//
// So the factory below takes the page's own MSSQL helpers as `mssql` and, for any
// variant that is not 'aks', RETURNS THAT OBJECT UNCHANGED. The default path is
// therefore not "re-implemented identically" — it is literally the same function
// references being called with the same arguments, and that is verifiable by
// reading these four lines rather than by diffing network traces.
//
// A page does:
//
//     import { masterDataApi, uploadedRowCount, isAks } from '../services/akashApi';
//     ...
//     export default function StoreMaster({ variant = 'mssql' }) {
//       const A = useMemo(() => masterDataApi(variant, {
//         slug: 'store-master',
//         countSlug: 'sync-store-master-count',
//         mssql: { get: getStoreMaster, upload: uploadStoreMaster,
//                  del: deleteStoreMaster, count: getSyncStoreMasterCount },
//       }), [variant]);
//       ...  A.get({ page, limit, search })  ...
//     }
//
// and gates any control whose endpoint the mirror does not have on `A.del`,
// `A.count`, etc. being present. An absent capability is `undefined` — never a
// function that quietly does nothing.
// ════════════════════════════════════════════════════════════════════════════

/**
 * Query parameters every mirrored grid/export handler understands
 * (planning-service/src/routes/akash/masterData.js handleGrid/handleExport).
 *
 * This used to be the sharpest edge in the whole mirror: the live upload.js
 * grids accept per-column filters while the mirror accepted one `search` box,
 * and an unknown parameter is IGNORED rather than rejected — so a page that kept
 * its FY dropdown would show unfiltered rows under a chosen FY. Weekly Ref Data
 * is nothing BUT that filter panel, which is why it stayed a placeholder.
 *
 * The gap is now CLOSED server-side rather than papered over in the UI:
 * handleGrid builds a real WHERE from the filters a table DECLARES, using `=`
 * exactly as the live route does. AKS_FILTER_PARAMS below lists, per slug, the
 * filters the mirror genuinely implements — measured against the running router,
 * not assumed:
 *
 *   ref-data  unfiltered           6,317,510 rows
 *             ?st_cd=HA10             24,758
 *             ?fy=2026-27&st_cd=HA10&maj_cat=CO_A.C GAS   53
 *             ?fy=2025-26                  0   (FY genuinely absent)
 *             ?fy=                  6,317,510  (blank is not a filter)
 *
 * Anything NOT listed here is still dropped, and still warns in dev — that
 * backstop is what makes adding a control to a page a visible act rather than a
 * silent no-op.
 */
/* `q`, `col_filters`, `sort` and `dir` belong here, and their absence was a real
   bug rather than a missing feature: akash/masterData.js implements all four
   GENERICALLY for every slug on these routes — `col_filters` and the dropdown's
   own `q` in buildWhere()/handleDistinct(), `sort`/`dir` in orderByOf() — but
   aksGridParams() dropped them before the request left the browser. So every
   page here sent Excel-style column filters and a sort that were silently
   discarded: the grid ignored both, and /distinct answered for the whole table.
   The DEV console.warn below did fire; it just scrolled past. */
export const AKS_GRID_PARAMS = ['page', 'limit', 'search', 'q', 'col_filters', 'sort', 'dir'];

/* The GROUPED view's own parameters. Separate from AKS_GRID_PARAMS because the
   two vocabularies are genuinely different — the roll-up pages by `pageSize`
   and sorts by `sortBy`/`sortDir` on a dimension or a measure, none of which
   the detail grid has — and because they are the contract GroupByBar /
   GroupedGrid already speak (transferInMonth.js's /output-group serves the
   same names). The slug's FILTERS are added to this list too, so the roll-up
   answers the question the panel is already showing. */
export const AKS_GROUP_PARAMS = [
  'groupCols', 'measures', 'page', 'pageSize', 'sortBy', 'sortDir',
  'colFilters', 'totals', 'search', 'col_filters',
];

/** Per-slug filters the mirror really implements server-side. */
export const AKS_FILTER_PARAMS = {
  'ref-data': ['fy', 'st_cd', 'maj_cat'],
  // LYSP Master Planning declares `filters: { fy: 'FY', st_cd: 'ST_CD' }` in
  // akash/masterData.js TABLES, so handleGrid/handleExport build a real WHERE
  // from them. Listed here or the page's own filter panel would be stripped by
  // aksGridParams() and silently show every row under a chosen FY.
  /* Eight, not two. `ssn`, `cal_wk`, `fy_wk` are declared in `filters`, `month`
     in `exprFilters` (it is MONTH(CAL_DATE) — the table has no month column)
     and `date_from`/`date_to` in `rangeFilters`, all on 'lysp-master' in
     akash/masterData.js. Every one of them has to be listed here or
     aksGridParams() drops it before the request leaves the browser and the
     page shows the whole table under a filter the operator can see set. */
  'lysp-master': ['fy', 'st_cd', 'ssn', 'cal_wk', 'fy_wk', 'month', 'date_from', 'date_to'],
  // Article Master declares `filters: { maj_cat, div, ssn, gen_art }` in
  // akash/masterData.js TABLES. Listed here or aksGridParams() strips the page's
  // filter panel and it would silently show every row under a chosen category.
  'article-master': ['maj_cat', 'div', 'ssn', 'gen_art'],
};

function aksGroupParams(params = {}, slug) {
  const allowed = [...AKS_GROUP_PARAMS, ...(AKS_FILTER_PARAMS[slug] || [])];
  const out = {};
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    if (allowed.includes(k)) out[k] = v;
  }
  return out;
}

function aksGridParams(params = {}, slug) {
  const allowed = [...AKS_GRID_PARAMS, ...(AKS_FILTER_PARAMS[slug] || [])];
  const out = {};
  const dropped = [];
  for (const [k, v] of Object.entries(params)) {
    if (allowed.includes(k)) out[k] = v;
    else if (v !== undefined && v !== null && v !== '') dropped.push(k);
  }
  if (dropped.length && import.meta.env?.DEV) {
    // Loud on purpose: a silently-ignored filter is the failure mode this whole
    // comment block exists to prevent.
    console.warn(
      `[akashApi] /aks-upload/${slug} ignores filter(s) ${dropped.join(', ')} — `
      + `it supports ${allowed.join(', ')}. `
      + `Hide the control for variant="aks", or serve the filter, instead of `
      + `sending one that does nothing.`);
  }
  return out;
}

/**
 * Per-slug capabilities of the mirrored Master Data routes.
 *
 * A page reads these through the object masterDataApi() returns rather than
 * hard-coding "the mirror can't do X" — so when a route lands, the control comes
 * back by editing one line here instead of hunting through nine pages.
 *
 *   del        'all'   → DELETE /:slug            (truncate; product-master)
 *              'scope' → DELETE /:slug?month=…    (and ?all=true when delAll)
 *   field      the uploader takes a target-measure field (RXL vs LYSP, the five
 *              DISP measures) and the mirror writes only that column
 *   uploadMode append / replace / truncate are honoured. FALSE means the LIVE
 *              route ignores `mode` too — the toggle is kept for parity because
 *              hiding it would make the two modules behave differently on screen
 *              while behaving identically in the database.
 *   progress   POST answers { jobId } and the page polls /:slug/progress/:jobId
 */
// Every master now has a full-table delete (akash/masterData.js TABLES.*.del), which is
// what the Truncate button calls. The two 'scope' tables delete by month as well, and
// their delAll flag is the ?all=true full wipe.
const AKS_MASTER_CAPS = {
  /* `del: 'all'` here describes the CALL SHAPE — a bare DELETE with no scope
     param — not how much the server removes. For article-master the server's
     kind is 'silver': it clears SLV_ART_MASTER and leaves BRZ_ART_MASTER, so a
     later promote restores the rows. The page says so on the button. */
  'article-master':   { del: 'all' },
  // addColumn: GET/POST /store-master/columns (masterData.js handleAddColumn).
  'store-master':     { del: 'all', addColumn: true },
  'product-master':   { del: 'all' },
  'store-floor':      { del: 'all' },
  'store-calendar':   { del: 'all' },
  'store-rxl':        { del: 'scope', delAll: true, field: true, uploadMode: true },
  'store-week-rxl':   { del: 'all' },
  'store-month-disp': { del: 'scope', delAll: true, field: true, sync: 'sync-store-month-disp', syncAllFy: true },
  'store-week-disp':  { del: 'all', progress: true, sync: 'sync-store-week-disp' },
  // Master Data > Store BGT Fix (db-scripts/566, 570): FIX / DISP Q / DISP V / ST MODEL FIX,
  // one per upload, or field 'all' = the compact file with every measure (24-Nov-2026).
  'store-bgt-fix':    { del: 'scope', delAll: true, field: true },
  /* ONE ENTRY PER SLUG. These six used to be declared TWICE in this literal —
     a later "give everything a truncate" pass re-listed them — and the last key
     wins, so the three reference tables silently became { del: 'all' }: a bare
     DELETE /:slug with no fy, which on the server (akash/masterData.js, whose
     `del` key was duplicated the same way) truncated Silver AND Bronze while
     the page toasted "Deleted N rows for FY 2026-27". Merged 2026-09-10.
     The three reference tables scope by FY, not by month — hence delParam. The
     default stays 'month' so the two existing scoped tables are untouched.
     Their PAGES talk to salePlanApi (the /aks-saleplan prefix), but DELETE lives
     on /aks-upload with the rest of the master-table routes, so they build a
     masterDataApi purely for del/delAll. See RefDataDangerZone. */
  'ref-data':         { del: 'scope', delParam: 'fy', delAll: true },
  'month-ref-data':   { del: 'scope', delParam: 'fy', delAll: true },
  // Variant Ref Data (akash/varRef.js) — same FY / all=true contract, Silver only.
  'var-ref-data':     { del: 'scope', delParam: 'fy', delAll: true },
  'day-ref-data':     { del: 'scope', delParam: 'fy', delAll: true },
  /* LYSP is the one master with a FIELD-scoped delete rather than a truncate:
     FY + Store + Month are all required and there is no all=true. It is a
     shared store×day calendar spine, so "empty the table" is not an operation
     this page should offer — see the del block in akash/masterData.js. */
  'lysp-master':      { del: 'fields', group: true },
  'bgt-data':         { del: 'all' },
  'national-model':   { del: 'all' },
  'gm-min-max':       { del: 'all' },
  'store-plant':      { del: 'all' },
  /* The MIS module's OWN store master. It was `{ readOnly: true }` — the page
     read SILVER.VW_MIS_STORE_MASTER, a view, and the server registered no POST or
     DELETE for the slug. db-scripts/353 gave MIS its own Bronze -> Silver pair
     (BRZ/SLV_MIS_STORE_MASTER) and its own uploader, so the full capability set
     is back on and the page grows an upload panel with no change of its own:
     StoreMaster.jsx renders that panel on `A.upload` being defined, never on a
     variant flag. Truncate, like 'store-master' — it is a separate table from the
     planning master, so clearing it cannot reach a plan, and since db-scripts/377
     it does not even share its shape. */
  'mis-store-master': { del: 'all' },
};

/**
 * Rows actually written by an upload, across both modules' response shapes.
 *
 * upload.js answers { success: <number of rows> }; the mirror answers
 * { success: true, rowsInserted, rowsProcessed }. A page testing
 * `res.data.success > 0` therefore succeeds on MSSQL and silently does nothing
 * on Snowflake, because `true > 0` is false. Normalising here keeps the MSSQL
 * value byte-identical (it is already a number and returned as-is).
 */
export const uploadedRowCount = (res) => {
  const d = (res && res.data) || {};
  if (typeof d.success === 'number') return d.success;
  if (d.success === true) return Number(d.rowsInserted ?? d.rowsProcessed ?? 0);
  return 0;
};

/**
 * Per-table API for a Master Data page.
 *
 * @param variant  'mssql' (default, live) or 'aks' (Snowflake mirror)
 * @param opts.slug       mirror URL segment, e.g. 'store-master'
 * @param opts.countSlug  optional row-count endpoint, e.g. 'sync-store-master-count'
 * @param opts.fysSlug    optional FY-list endpoint, e.g. 'sync-calendar-fys'
 * @param opts.mssql      the page's existing api.js helpers, returned untouched
 *                        for every non-'aks' variant
 */
export function masterDataApi(variant, opts = {}) {
  const { slug, countSlug, fysSlug, mssql } = opts;
  // ── THE DEFAULT PATH. Same functions the page has always called. ──
  if (!isAks(variant)) return mssql;

  if (!slug) throw new Error('masterDataApi: `slug` is required for variant "aks"');
  const http = akasApi(variant, 'upload');
  const caps = AKS_MASTER_CAPS[slug] || {};

  return {
    variant: 'aks',
    slug,
    get:    (params)          => http.get(`/${slug}`, { params: aksGridParams(params, slug) }),
    /* Values for one filter column, narrowed by the OTHER filters — handleDistinct
       excludes the column being asked about, so the controls cascade instead of
       each one emptying the next. Passed through aksGridParams for the same reason
       the grid is: a filter the mirror does not implement must not be sent. */
    distinct: (col, params = {}) => http.get(`/${slug}/distinct`, {
      params: { ...aksGridParams(params, slug), col },
    }),
    export: (params, signal)  => http.get(`/${slug}-export`, {
      params: aksGridParams(params, slug), responseType: 'blob', signal, timeout: 1_800_000,
    }),
    /* The Template now carries the ROWS behind the current filters, so it takes
       the same params the grid does — download, edit one column, upload back.
       Unfiltered it is still a header-only file.

       The first argument used to be the AbortSignal and four wide-master pages
       still call it that way (StoreRxl, StoreWeekRxl, StoreMonthDisp,
       StoreWeekDisp). Detecting that instead of renaming it there keeps those
       pages on today's behaviour — no filters, header only — with no edit. */
    sample: caps.readOnly ? undefined : (paramsOrSignal, maybeSignal) => {
      const isSignal = paramsOrSignal
        && typeof paramsOrSignal === 'object'
        && 'aborted' in paramsOrSignal;
      const params = isSignal ? undefined : paramsOrSignal;
      const signal = isSignal ? paramsOrSignal : maybeSignal;
      return http.get(`/${slug}-sample`, {
        responseType: 'blob', signal, timeout: 120_000,
        params: params ? aksGridParams(params, slug) : undefined,
      });
    },
    /* The live column list (type + COMMENT) and "Add Column". Present only where the
       server mounts them. The add is DDL plus a re-create of every SELECT * view the
       new column broke, so it gets a long timeout. */
    columns:   caps.addColumn ? () => http.get(`/${slug}/columns`) : undefined,
    addColumn: caps.addColumn
      ? (body) => http.post(`/${slug}/columns`, body, { timeout: 300_000 })
      : undefined,
    upload: caps.readOnly ? undefined : (file, onProgress, mode, field) => {
      const fd = new FormData();
      fd.append('file', file);
      // `mode` / `field` are forwarded, not swallowed. For the four WIDE masters
      // the mirror implements the same append/replace/truncate and target-column
      // semantics upload.js does; for the narrow ones the merge behaviour is
      // fixed per table by aksPromote's REGISTRY and `mode` is ignored — which
      // is exactly what the live route does for those tables too.
      if (mode)  fd.append('mode', mode);
      if (field) fd.append('field', field);
      return http.post(`/${slug}`, fd, {
        headers: { 'Content-Type': 'multipart/form-data' },
        timeout: 1_800_000,
        onUploadProgress: e => onProgress && e.total && onProgress(Math.round((e.loaded * 100) / e.total)),
      });
    },
    /* ── THE GROUPED VIEW ───────────────────────────────────────────────
       Present only where the server declares a `group` block (it mounts the
       three routes from that same declaration), so a page tests for
       `A.groupMeta` rather than discovering a 404 when someone presses a
       button. The shapes are GroupByBar / GroupedGrid's, unchanged. */
    groupMeta: caps.group ? () => http.get(`/${slug}/group-meta`) : undefined,
    group: caps.group
      ? (params) => http.get(`/${slug}/group`, { params: aksGroupParams(params, slug) })
      : undefined,
    groupExport: caps.group
      ? (params, signal) => http.get(`/${slug}/group-export`, {
          params: aksGroupParams(params, slug),
          responseType: 'blob', signal, timeout: 1_800_000,
        })
      : undefined,

    /* "Last loaded <when> · <file> · <user> · <rows>" for every master, in ONE
       request: { <slug>: { at, file, via, rows, by } } from AKS_OPS.PROMOTE_LOG.
       `at` is a UTC ISO string, formatted in the viewer's own timezone by
       components/LastLoaded.jsx. AKS-only — SQL Server has no such log, which is
       why this sits inside the isAks branch and is simply absent there. */
    lastLoad: caps.readOnly ? undefined : () => http.get('/last-load'),

    // Present only when the mirror really has the endpoint, so a page can test
    // for it rather than discovering a 404 at click time.
    count: countSlug ? () => http.get(`/${countSlug}`) : undefined,
    fys:   fysSlug   ? () => http.get(`/${fysSlug}`)   : undefined,

    // DELETE. Silver AND Bronze are cleared by these routes — Bronze is
    // append-only and a later re-promote reads all of it, so a Silver-only
    // delete would let the rows come back (build-status lesson 11).
    del: caps.del === 'all'   ? () => http.delete(`/${slug}`)
       : caps.del === 'scope' ? (v) => http.delete(`/${slug}`, { params: { [caps.delParam || 'month']: v } })
       : undefined,
    delAll: caps.delAll ? () => http.delete(`/${slug}`, { params: { all: true } }) : undefined,

    /* FIELD-SCOPED delete: several required fields ANDed together, with an
       optional date range. There is no unscoped call shape here on purpose —
       `del`/`delAll` above can empty a table, this one cannot, and the server
       refuses the request if any required field is missing.
       `delPreview` is the count behind the confirm dialog; it removes nothing,
       and it runs the SAME predicate as the delete so the number shown is the
       number that goes. */
    delFields:  caps.del === 'fields' ? (params) => http.delete(`/${slug}`, { params }) : undefined,
    delPreview: caps.del === 'fields'
      ? (params) => http.get(`/${slug}/delete-preview`, { params })
      : undefined,

    // Background-upload polling, for the one uploader whose live POST answers
    // { jobId } instead of a result.
    progress: caps.progress ? (jobId) => http.get(`/${slug}/progress/${jobId}`) : undefined,

    supportsUploadMode: !!caps.uploadMode,
    supportsUploadField: !!caps.field,

    /* DataV2 → Snowflake sync panel, where the page has one.
       TWO CONTRACT DIFFERENCES, adapted here rather than left to bite:
       · the mirror's POST /sync-* answers 400 "fy is required" for an FY-scoped
         sync, where the live route accepts a null FY as "full sync". So
         `requiresFy` is published and the page drops its "All FY" option.
       · SYNC_LOG.STATUS is SUCCESS / FAILED / RUNNING; the live
         *_SYNC_LOG uses DONE / FAILED / RUNNING, and the page's poll loop exits
         on 'DONE'. Unmapped, an AKS sync would finish in the database while the
         page span forever. SUCCESS is normalised to DONE on the way out. */
    sync: caps.sync ? {
      // STORE_MONTH_DISP has no FY column — its sync copies the whole table, so the
      // page must not demand an FY before it will start.
      requiresFy: !caps.syncAllFy,
      fys:    ()   => http.get(`/${caps.sync}-fys`),
      start:  (fy) => http.post(`/${caps.sync}`, { fy: fy || null }),
      status: async () => {
        const r = await http.get(`/${caps.sync}-status`);
        const data = (r.data || []).map(x => ({ ...x, STATUS: x.STATUS === 'SUCCESS' ? 'DONE' : x.STATUS }));
        return { ...r, data };
      },
    } : undefined,
  };
}

/**
 * The live MSSQL paths that actually have an /aks/* route registered in
 * App.jsx.
 *
 * `aksRoute()` (defined further down — two agents found the same navigation leak
 * independently and it is deliberately kept as ONE helper) rewrites any path to
 * its /aks twin. But rewriting a path that has NO mirrored route just relocates
 * the bug from "silently the wrong database" to "silently a 404". So a page must
 * test aksHasRoute() first and HIDE the control when the target is not mirrored
 * — e.g. MonthWiseRefData's "Sync Data" link to /month-ref-sync.
 */
/**
 * Auto Sale New (/aks/auto-sale-new/*) — the Snowflake-only auto-sale engine.
 *
 * For a non-'aks' variant this returns the caller's OWN MSSQL helpers, unchanged,
 * so the live SQL Server Auto Sale Plan pages cannot move because of anything here.
 * The AKS Auto Sale Plan (matrix / windows / KPI build / compute / plan) was removed
 * 2026-09-26, on request; what is left under /auto-sale/* (matrix/distinct,
 * blocks/defaults, matrix-blocks) is what Auto Sale New reads.
 */
/* Plan Store Live (db-scripts/505): the live sale / Fixture Core / TRF / purchase snapshot,
   AKS_GOLD.VW_PLAN_STORE_LIVE, and its Sync. */
/* Day Wise Festival Split (routes/akash/festSplit.js): V2Pulse PLN_FEST_SPLIT over PULSE.PLN_FEST_SPLIT, read as is. */
export const festSplitApi = {
  meta:   ()       => client.get('/api/mis-fest-split/meta', { timeout: 300_000 }),
  rows:   (params) => client.get('/api/mis-fest-split/rows', { params, timeout: 600_000 }),
  export: (params) => client.get('/api/mis-fest-split/export', { params, responseType: 'blob', timeout: 1_800_000 }),
};

export const planStoreLiveApi = {
  status:   ()       => client.get('/api/aks-plan-store-live/status'),
  sync:     ()       => client.post('/api/aks-plan-store-live/sync', {}, { timeout: 900_000 }),
  rows:     (params) => client.get('/api/aks-plan-store-live/rows', { params, timeout: 300_000 }),
  distinct: (params) => client.get('/api/aks-plan-store-live/distinct', { params }),
};

/* MIS Disp vs Sale (db-scripts/509): BGT vs auto display and BGT vs auto sale, read live. */
export const dispVsSaleApi = {
  meta:     ()       => client.get('/api/mis-disp-vs-sale/meta'),
  summary:  (params) => client.get('/api/mis-disp-vs-sale/summary', { params, timeout: 300_000 }),
  rows:     (params) => client.get('/api/mis-disp-vs-sale/rows', { params, timeout: 300_000 }),
  distinct: (params) => client.get('/api/mis-disp-vs-sale/distinct', { params }),
};

// ════════════════════════════════════════════════════════════════════════════
// P3 SPACE PLAN · P4 TRANSFER IN & PURCHASE PLAN
// ----------------------------------------------------------------------------
// Same contract as masterDataApi above: the factory takes the page's existing
// api.js helpers as `mssql` and RETURNS THAT OBJECT UNCHANGED for any variant
// that is not 'aks'. The default path is therefore the same function references
// the page has always called — provable by reading one line, not by diffing
// network traces.
//
// The keys are deliberately the helpers' OWN names, so a page's diff is just
//     getSpacePlanGap(...)  ->  A.getSpacePlanGap(...)
// and the mapping from key to endpoint stays obvious at the call site.
//
// WHY THESE MODULES DO NOT NEED aksGridParams()
// The mirror's Master Data grids accept page/limit/search only and IGNORE the
// rest, which is why masterDataApi filters parameters and warns. That is NOT
// true here, and it was verified endpoint by endpoint against the running
// service rather than assumed:
//
//   akash/spacePlan.js masterWhere()  honours st_cd / div / sub_div
//   space-plan-result                 plan_dt, save_id, st_cd, div, state,
//                                     filters(JSON), page, limit — and answers
//                                     with applied_filters / ignored_filters
//   space-plan-result-agg             + group_by, seg, sub_div, maj_cat
//   space-plan-preset-view            + preset, open_all
//   space-plan-saved-export           + format, preset
//   akash/transferIn.js handleRef()   page, pageSize, search, sort, dir,
//                                     filters(JSON) — the full live contract
//
// So these calls pass their parameters straight through. Adding a filter here
// would be the bug, not the fix.
// ════════════════════════════════════════════════════════════════════════════

/**
 * Space Plan read / browse / config API — now INCLUDING the compute.
 *
 * WHAT CHANGED. This factory used to stop short of `/space-plan-export` and
 * `/space-plan-last-run` because both answered 501: the only Space Plan engine
 * was ml-engine/app/routes/space_plan_compute.py, which reads and writes SQL
 * Server, and `akash/spacePlan.js` refused to proxy to it rather than put
 * DEMANFORCASTING numbers under an AKASH heading.
 *
 * The port has landed. ml-engine serves POST /aks/space-plan and
 * GET /aks/space-plan/last-run from aks_space_plan_compute.py, reading
 * V2RETAIL AKS_* through app/sfdb.py, and `akash/spacePlan.js` now reaches them
 * through a base that appends and re-asserts the /aks segment itself — so no
 * call site, and no value of AKS_ML_ENGINE_URL, can route this at SQL Server.
 * Verified by observation: with the trap value `http://localhost:8199` the
 * engine recorded `POST /aks/space-plan`, never `/compute/space-plan`.
 *
 * THREE PREFIXES, NOT ONE. Fixture Core spans them, and this is the one place
 * that difference is resolved:
 *   spaceplan  every space-plan-*  route          -> /api/aks-spaceplan
 *   saleplan   master-lists, product-seasons and
 *              the month-plan-ref-period family   -> /api/aks-saleplan
 *   (the National Model PERIOD list is served by the mirror's own Space Plan
 *    router as /national-model-periods; see below for why it is not on
 *    /aks-upload like the original.)
 */
export function spacePlanApi(variant, mssql) {
  if (!isAks(variant)) return mssql;                 // ── THE DEFAULT PATH ──
  const http = akasApi(variant, 'spaceplan');
  const blob = (params, signal, timeout = 1_800_000) =>
    ({ params, responseType: 'blob', signal: abortSig(signal), timeout });

  return {
    variant: 'aks',

    // ── SP Review & Export: the four master grids ──
    // store-floor / min-max / model-cons answer { data, total, page, limit };
    // store-cat answers a BARE ARRAY. That difference is preserved on purpose —
    // the page reads the two shapes differently, and the rule is "shapes must match
    // the original", not "shapes should be consistent".
    // floor-div was the fifth grid; removed 2026-08-19 with the table's code paths.
    getSpacePlanTableList:  ()               => http.get('/sp-table-list'),
    /* { <slug>: { at, file, via, rows, by } } from AKS_OPS.PROMOTE_LOG — one request
       for the page's "Last loaded …" lines. Slugs are the master slugs, e.g.
       'space-plan-store-floor'. AKS-only. */
    getSpacePlanLastLoad:   ()               => http.get('/last-load'),
    getSpacePlanStoreFloor: (params)         => http.get('/space-plan-store-floor', { params }),
    getSpacePlanMinMax:     (params)         => http.get('/space-plan-min-max',     { params }),
    getSpacePlanModelCons:  (params)         => http.get('/space-plan-model-cons',  { params }),
    getSpacePlanStoreCat:   (params)         => http.get('/space-plan-store-cat',   { params }),
    // Store Floor is a MASTER DATA page in the sidebar but its endpoints have
    // always lived in the Space Plan router — on the mirror that is
    // akash/spacePlan.js, whose masterWhere() genuinely honours st_cd. The page
    // therefore needs no filter surgery at all; it needed these two helpers.
    uploadSpacePlanStoreFloor: (fd) => http.post('/space-plan-store-floor', fd, {
      headers: { 'Content-Type': 'multipart/form-data' }, timeout: 1_800_000,
    }),
    downloadSpacePlanStoreFloorSample: () =>
      http.get('/space-plan-store-floor-sample', { responseType: 'blob', timeout: 120_000 }),
    exportSpacePlanStoreFloor: (p, s) => http.get('/space-plan-store-floor-export', blob(p, s, 120_000)),
    exportSpacePlanMinMax:     (p, s) => http.get('/space-plan-min-max-export',     blob(p, s, 120_000)),
    exportSpacePlanModelCons:  (p, s) => http.get('/space-plan-model-cons-export',  blob(p, s, 120_000)),
    exportSpacePlanStoreCat:   (p, s) => http.get('/space-plan-store-cat-export',   blob(p, s, 120_000)),

    // ── Parking / approval ──
    getSpacePlanParking:    (status)  => http.get('/space-plan-save-log', { params: status ? { status } : {} }),
    getSpacePlanSaveLog:    (status)  => http.get('/space-plan-save-log', { params: status ? { status } : {} }),
    // SP Live (db-scripts/508): the months in AKS_GOLD.GLD_SP_LIVE, and the re-derive / backfill.
    getSpacePlanLiveMonths: ()        => http.get('/space-plan-live/months'),
    syncSpacePlanLive:      (force)   => http.post('/space-plan-live/sync', { force: !!force }),
    // Fixture Core Info → Column guide "Export formula workbook": one store of a save
    // with every derived column as a live Excel formula (ml-engine aks_sp_formula_workbook).
    getSpFormulaWorkbookStores: (saveId) => http.get('/space-plan-formula-workbook/stores', { params: { save_id: saveId } }),
    downloadSpFormulaWorkbook:  (saveId, stCd) => http.get('/space-plan-formula-workbook',
      { params: { save_id: saveId, st_cd: stCd }, responseType: 'blob', timeout: 300_000 }),
    reviewSpacePlanSession: (id, action, note) =>
      http.post(`/space-plan-review/${id}`, { action, note }),
    deleteSpacePlanSaveLog: (id)      => http.delete(`/space-plan-save-log/${id}`),

    // ── Saved plans ──
    getSpacePlanResult:         (params)   => http.get('/space-plan-result',          { params }),
    getSpacePlanResultAgg:      (params)   => http.get('/space-plan-result-agg',      { params }),
    getSpacePlanResultDistinct: (params)   => http.get('/space-plan-result-distinct', { params }),
    getSpacePlanResultPlanDates:()         => http.get('/space-plan-result-plan-dates'),
    getSpacePlanPresetView:     (params)   => http.get('/space-plan-preset-view',     { params }),
    getSpacePlanSavedExport:    (p, s)     => http.get('/space-plan-saved-export',    blob(p, s)),
    // LINK download of the same file: a 2-min ticket carrying the export params, then a
    // plain URL the browser downloads itself — Chrome holds a 200+ MB blob saved long
    // after the click as an "automatic" download. See the ticket route in spacePlan.js.
    getSpacePlanSavedExportTicket: (params) => http.post('/space-plan-saved-export-ticket', params),
    spacePlanSavedExportFileUrl:   (ticket) =>
      `${http.base}/space-plan-saved-export?ticket=${encodeURIComponent(ticket)}`,
    // What the server knows about that download: did the browser ask, rows built, bytes sent.
    getSpacePlanSavedExportProgress: (jobId) =>
      http.get(`/space-plan-saved-export-progress/${encodeURIComponent(jobId)}`),
    getSpacePlanResultExport:   (p, s)     => http.get('/space-plan-result-export',   blob(p, s)),

    // ── Report ──
    getSpacePlanReportAgg:    (params, signal) => http.get('/space-plan-report-agg',    { params, signal }),
    getSpacePlanReportFields: (params)         => http.get('/space-plan-report-fields', { params }),
    getSpacePlanReportDistinct: (params) => http.get('/space-plan-report-distinct', { params }),
    getSpacePlanReportCustom: (params, signal) => http.get('/space-plan-report-custom', { params, signal }),
    // Group by with subtotal rows; every column rolled up by its own rule (spacePlan.js §14).
    getSpacePlanReportGroup:  (params, signal) => http.get('/space-plan-report-group', { params, signal, timeout: 300_000 }),
    // The Group by table as a banded .xlsx / .csv (same query as getSpacePlanReportGroup).
    exportSpacePlanReportGroup: (params) => http.get('/space-plan-report-group-export', blob(params, undefined)),
    exportSpacePlanReport: ({ custom, ...params }) =>
      http.get(custom ? '/space-plan-report-custom-export' : '/space-plan-report-agg-export',
               blob(params, undefined)),

    // ── Gap ──
    getSpacePlanGap:    (params, signal) => http.get('/space-plan-gap', { params, signal }),
    exportSpacePlanGap: (params)         => http.get('/space-plan-gap-export', blob(params, undefined)),

    /* ── FIXTURE CORE ────────────────────────────────────────────────────
       Everything below is what SpacePlanFixtureCore.jsx needs and nothing
       else. Timeouts copied from the page's own api.js helpers so the mirror
       cannot time out earlier or later than the live page does. */

    // The compute. Same body the original posts; the router stamps saved_by.
    postSpacePlanExport: (data, signal) =>
      http.post('/space-plan-export', data, { timeout: 1_800_000, signal }),
    // Same route, blob response — the banded .xlsx download.
    exportSpacePlanCsvFull: (data, signal) =>
      http.post('/space-plan-export', data, { responseType: 'blob', timeout: 1_800_000, signal }),
    postSpacePlanSave: (data) => http.post('/space-plan-save', data, { timeout: 1_800_000 }),
    getSpacePlanLastRun: () => http.get('/space-plan-last-run', { timeout: 120_000 }),
    getSpacePlanSaveJob: (id) => http.get(`/space-plan-save-job/${id}`),
    // Latest run per month for the signed-in user. Same response shape as the live
    // route, so the page reads one thing on both variants.
    getSpacePlanSaveJobs: (params) => http.get('/space-plan-save-jobs', { params }),

    // Month pickers. `actual_only` and `lysp_only` are two query strings on ONE
    // mirrored route, exactly as in the original — there is no separate
    // /space-plan-actual-months endpoint on either side.
    // `src` picks WHICH LYSP feed the month list describes: undefined for the month
    // reference table (the historical list) or 'day18m' for SLV_ST_MJ_VERTICLE_DAY_18M.
    // The two do not offer the same months, which is the whole point of asking.
    getSpacePlanAllMonths: (lyspOnly = false, src = null) =>
      http.get('/space-plan-all-months'
        + (lyspOnly ? '?lysp_only=1' : '?')
        + (src ? `${lyspOnly ? '&' : ''}src=${encodeURIComponent(src)}` : '')),
    // How far back the rolling day table still reaches, and which stores it cannot
    // answer for. Read before a DAY18M run, because a missing store does not fail —
    // it silently borrows its peers' average.
    getSpacePlanLyspCoverage: () => http.get('/space-plan-lysp-coverage'),
    getSpacePlanActualMonths: () => http.get('/space-plan-all-months?actual_only=1'),
    getSpacePlanBgtMonths: () => http.get('/space-plan-bgt-months'),
    // Months the MONTH_PLAN budget source can cover, for the run-setup source picker.
    // Snowflake-only: VW_MONTH_PLAN_LIVE has no MSSQL twin, so services/api.js has no
    // matching export and the MSSQL page never offers the choice.
    getSpacePlanMpMonths:  () => http.get('/space-plan-mp-months'),
    getSpacePlanMonthFys:  () => http.get('/space-plan-month-fys'),

    // ── SP Summary: the helicopter view of INITIAL DISP-Q ──
    // Both read the LATEST ACCEPTED save per plan month, so the months grid and the
    // drill can never disagree. `drill` takes { plan_month, mode: 'nat'|'store' } plus
    // a value per tier already opened; the server decides which tier comes next, so
    // the hierarchy is never duplicated here.
    // `params` carries the measures the cards should total; absent, the server answers
    // with the one it has always shown.
    getSpacePlanSummaryMonths: (params) => http.get('/space-plan-summary/months', { params }),
    getSpacePlanSummaryDrill:  (params) => http.get('/space-plan-summary/drill', { params }),
    getSpacePlanSummaryDims:   () => http.get('/space-plan-summary/dims'),
    // What the matrix can add up — Final Fix, Initial Disp-Q, Initial Disp-V. Asked of
    // the server rather than listed in the page, because the two databases behind this
    // page do not carry the same columns.
    getSpacePlanSummaryMeasures: () => http.get('/space-plan-summary/measures'),
    getSpacePlanSummaryDetail: (params) => http.get('/space-plan-summary/detail', { params }),
    getSpacePlanSummaryDistinct: (params) => http.get('/space-plan-summary/distinct', { params }),

    // Saved per-month run configurations.
    listSpacePlanMonthConfigs: ()      => http.get('/space-plan-month-config'),
    getSpacePlanMonthConfig:   (month) => http.get(`/space-plan-month-config/${encodeURIComponent(month)}`),
    saveSpacePlanMonthConfig:  (cfg)   => http.post('/space-plan-month-config', cfg),
    deleteSpacePlanMonthConfig:(month) => http.delete(`/space-plan-month-config/${encodeURIComponent(month)}`),

    /* National Model periods.
       The live page reads /api/upload/national-model/periods, which sits inside
       upload.js NEXT TO the National Model importer. The importer cannot be
       mirrored — ml-engine's /nat-model/import is pyodbc against SQL Server and
       has no /aks twin — so exposing the whole /national-model/* family under
       /aks-upload would advertise an upload path that does not exist. The
       PERIOD LIST is a plain read over SLV_SP_NAT_MODEL (29,457 rows, six
       periods, verified live), so the mirror serves just that, from its own
       Space Plan router. Identical response shape. */
    listNationalModelPeriods: () => http.get('/national-model-periods'),

    // These two live in the Sale Plan router on the mirror, not the Space Plan
    // one — the original has them inside saleplan.js as well.
    getMasterLists:         () => akasApi(variant, 'saleplan').get('/master-lists'),
    getSalePlanProductSeasons: () => akasApi(variant, 'saleplan').get('/product-seasons'),

    // Named reference periods. Mirrored at /api/aks-saleplan by
    // akash/salePlan.js refPeriodRoutes() over SLV_MONTH_PLAN_REF_PERIOD.
    listMonthPlanRefPeriods: () => akasApi(variant, 'saleplan').get('/month-plan-ref-periods'),
    saveMonthPlanRefPeriod:  (name, entries, source = 'LYSP') =>
      akasApi(variant, 'saleplan').post('/month-plan-ref-period', { name, entries, source }),
    deleteMonthPlanRefPeriod: (id) =>
      akasApi(variant, 'saleplan').delete(`/month-plan-ref-period/${id}`),

    /* Column headers + algorithm text for the result grid's hover card. PASSED
       THROUGH: /saleplan/space-plan-column-docs reads no database — it proxies
       ml-engine /aks/space-plan/fixture-core/column-docs, the AKS engine's own
       constant — so a mirror route would return byte-identical JSON. Without it a
       saved-plan Preview had no text for the ~80 derived columns. */
    getSpacePlanColumnDocs: mssql.getSpacePlanColumnDocs,
  };
}

/* ── Plan Live 360 ───────────────────────────────────────────────────────────
   /aks/plan-live-360. Snowflake-only; see the `plan360` prefix note above.

   `grain` is 'store' or 'rdc' and every call carries it, because the two tabs
   are two different views with two different column sets and two different
   filterable lists. Passing it explicitly rather than keeping a module-level
   "current tab" is what stops a filter menu opened on one tab fetching values
   from the other.
   ------------------------------------------------------------------------- */
export function plan360Api() {
  const http = akasApi('aks', 'plan360');
  return {
    /** Month list + per-source health + the session-drift lineage row +
        the snapshot state (when it was built, and whether it is stale). */
    getMonths:    ()       => http.get('/months'),
    /* Rebuilds the snapshot tables from the views. Tens of seconds — the page
       must show progress, not a spinner that looks hung. Deliberately manual:
       an auto-refresh on page load would let one browser tab queue warehouse
       work behind everyone else's. */
    refresh:      ()       => http.post('/refresh', {}, { timeout: 900000 }),
    getRows:      (params) => http.get('/rows',       { params }),
    getSummary:   (params) => http.get('/summary',    { params }),
    getColValues: (params) => http.get('/col-values', { params }),
    /** Streamed .xlsx of the filtered grid — responseType blob, not json. */
    exportGrid:   (params) => http.get('/export', { params, responseType: 'blob' }),
  };
}

export default client;

/**
 * Allocation Gandola (/api/aks-alc/*) — the dynamic ALC FIX engine.
 * planning-service routes/akash/alcGandola.js; the engine runs in ml-engine
 * (/aks/alc-gandola). Runs read sources and write only AKS_OPS / AKS_GOLD ALC_*.
 */
export const alcApi = {
  options:   ()             => api.get('/aks-alc/options', { timeout: 120_000 }),
  run:       (body)         => api.post('/aks-alc/run', body, { timeout: 60_000 }),
  job:       (jobId)        => api.get(`/aks-alc/jobs/${jobId}`),
  runs:      (limit = 30)   => api.get('/aks-alc/runs', { params: { limit } }),
  runDetail: (runId)        => api.get(`/aks-alc/runs/${runId}`),
  result:    (runId, params) => api.get(`/aks-alc/runs/${runId}/result`, { params, timeout: 300_000 }),
  distinct:  (runId, col)   => api.get(`/aks-alc/runs/${runId}/distinct`, { params: { col } }),
  row:       (runId, st, mj) => api.get(`/aks-alc/runs/${runId}/row`, { params: { st, mj } }),
  exportXlsx: (runId, params) => api.get(`/aks-alc/runs/${runId}/export`,
                                          { params, responseType: 'blob', timeout: 1_800_000 }),
};
alcApi.sources  = ()          => api.get('/aks-alc/sources');
alcApi.params   = ()          => api.get('/aks-alc/params');
alcApi.strategy = (id, v)     => api.get('/aks-alc/strategy', { params: { id, v } });
alcApi.exportLink = (runId, body) => api.post(`/aks-alc/runs/${runId}/export-link`, body);
