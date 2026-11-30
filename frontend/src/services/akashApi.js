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

// ── Foundation-phase endpoints (P0) ─────────────────────────────────────────
// Available now, before any module is ported: they are what makes the
// foundation verifiable from the UI rather than only from a terminal.

/** Snowflake connectivity + which AKS_* schemas exist. */
export const aksPing = () => client.get('/api/aks-upload/ping');

/** Registry of promotable tables and their merge modes. */
export const aksPromoteRegistry = () => client.get('/api/aks-upload/promote/registry');

/** Re-run a Bronze→Silver promote without a re-upload (plan sheet 07 §8 rule 3). */
export const aksRepromote = (table, scope) =>
  client.post(`/api/aks-upload/promote/${encodeURIComponent(table)}`, { scope });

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
 * New Table (P1.5) — the dynamic-table family, ported to Snowflake DDL.
 *
 * Same factory guarantee as the rest of this file: any variant that is not 'aks'
 * gets the page's own api.js helpers back UNCHANGED.
 *
 * Tables are created in AKS_SILVER (the mirror of `dbo`); the registry is
 * AKS_OPS.USER_TABLE_REGISTRY, and only tables recorded there can be listed,
 * overwritten or dropped — a request naming a Silver master is refused 403.
 */
export function newTableApi(variant, mssql) {
  if (!isAks(variant)) return mssql;                 // ── THE DEFAULT PATH ──
  const http = akasApi(variant, 'upload');
  return {
    variant: 'aks',
    detectNewTable: (file) => {
      const fd = new FormData();
      fd.append('file', file);
      return http.post('/new-table/detect', fd, {
        headers: { 'Content-Type': 'multipart/form-data' }, timeout: 1_800_000,
      });
    },
    createNewTable: (file, spec, onProgress) => {
      const fd = new FormData();
      if (file) fd.append('file', file);
      fd.append('spec', JSON.stringify(spec));
      return http.post('/new-table/create', fd, {
        headers: { 'Content-Type': 'multipart/form-data' },
        timeout: 1_800_000,
        onUploadProgress: e => onProgress && e.total && onProgress(Math.round((e.loaded * 100) / e.total)),
      });
    },
    listUserTables: ()     => http.get('/new-table/list'),
    dropUserTable:  (name) => http.delete(`/new-table/${encodeURIComponent(name)}`),
  };
}

// ════════════════════════════════════════════════════════════════════════════
// P2 SALE PLAN — same factory guarantee, different router
// ----------------------------------------------------------------------------
// Identical contract to masterDataApi above: the page hands in the api.js
// helpers it already calls, and for any variant that is not 'aks' it gets THAT
// OBJECT BACK UNCHANGED. The MSSQL path is therefore the same function
// references, verifiable by reading one line rather than by diffing traffic.
//
// Unlike the /aks-upload grids, the mirror's Sale Plan reference grids DO
// implement real per-column filters — /month-ref-data and /day-ref-data accept
// fys / months / st_cds / maj_cats and build a WHERE from them (verified live:
// 1,608,088 rows unfiltered → 5,861 for one store → 157,188 for one month). So
// the "hide the filter" rule that applies to masterDataApi does NOT apply here,
// and those pages keep their filter panels.
// ════════════════════════════════════════════════════════════════════════════

/**
 * Sale Plan API for a page.
 *
 * @param variant 'mssql' (default, live) or 'aks'
 * @param mssql   the page's existing api.js helpers, returned untouched for
 *                every non-'aks' variant
 * @param build   (aksHttp) => object with the SAME keys as `mssql`, pointed at
 *                the mirror. Only invoked for variant 'aks'.
 */
export function salePlanApi(variant, mssql, build) {
  // ── THE DEFAULT PATH. Same functions the page has always called. ──
  if (!isAks(variant)) return mssql;
  return build(akasApi(variant, 'saleplan'));
}

/**
 * The Sale Plan config tabs all read and write ONE store.
 *
 * SalePlanAlgoConfig, SalePlanAlgoConfigWeekly, SalePlanLyspConfig,
 * SalePlanLyspConfigWeekly, SalePlanCapConfig, WeekPlanCapConfig,
 * ReferenceSeasonPctConfig and WeekReferenceSeasonPctConfig are eight different
 * editors over the same `/algo-params` blob (plus `/weeks` for the ones with a
 * per-week grid). One helper rather than eight copies of the same three lines.
 *
 * Verified live on the mirror: POST /algo-params → {ok:true}, GET returns the
 * posted object verbatim. The mirror's POST is DELETE+INSERT keeping exactly one
 * row (a documented deviation from MSSQL's UPDATE ... WHERE ID = MIN(ID)); the
 * request and response shapes are identical, so the page cannot tell.
 */
export function algoParamsApi(variant, mssql) {
  if (!isAks(variant)) return mssql;
  const http = akasApi(variant, 'saleplan');
  return {
    getSalePlanAlgoParams:  ()     => http.get('/algo-params'),
    saveSalePlanAlgoParams: (data) => http.post('/algo-params', data),
    getWeeks:               ()     => http.get('/weeks'),
  };
}

/** DISTINCT SSN from the Snowflake product master (AKS_SILVER.SLV_DIM_PRODUCT),
 *  whatever variant the calling page runs on. The season-% grids take their
 *  columns from this — Snowflake is the season master, SQL Server is not. */
export const getSnowflakeProductSeasons = () => akasApi('aks', 'saleplan').get('/product-seasons');

/**
 * The Vetting Environment (/aks/month-plan-vetting).
 *
 * AKS-ONLY, and it takes no `mssql` argument because there is nothing to fall
 * back to: saleplan.js has no vetting routes and is not getting any. The MSSQL
 * page has no vetting surface, and the workflow exists to govern which
 * SNOWFLAKE session AKS_SILVER.V_AKS_TRF_SALE_QTY feeds to transfer-in and the
 * weekly purchase plan.
 *
 * It therefore RETURNS NULL for every other variant rather than an object of
 * broken calls. A page that renders without a mirror should say so (the
 * ModulePending card), not fire requests at endpoints that answer 404 — that
 * is the "silently a 404" failure aksHasRoute() exists to prevent, arriving by
 * a different door.
 *
 * For the same reason '/month-plan-vetting' is deliberately NOT added to
 * AKS_ROUTED below: that set is for paths with BOTH a live and an /aks twin,
 * and this has only the one — exactly like /aks/month-plan-insights.
 */
export function monthPlanVettingApi(variant) {
  if (!isAks(variant)) return null;
  const http = akasApi(variant, 'saleplan');
  return {
    variant: 'aks',
    getMonthPlanSaveLog:       ()  => http.get('/month-plan-save-log'),
    getMonthPlanVetRules:      ()  => http.get('/month-plan-vet-rules'),
    getMonthPlanVetHealth:     (p) => http.get('/month-plan-vet-health',     { params: p }),
    getMonthPlanVetExceptions: (p) => http.get('/month-plan-vet-exceptions', { params: p }),
    // ── Vet tab ──
    getMonthPlanVetGrid:       (p) => http.get('/month-plan-vet-grid',       { params: p }),
    getMonthPlanVetPreview:    (p) => http.get('/month-plan-vet-preview',    { params: p }),
    getMonthPlanVets:          (p) => http.get('/month-plan-vet',            { params: p }),
    saveMonthPlanVets:         (b) => http.post('/month-plan-vet', b),
    // axios sends a DELETE body only under `data`, not as the second argument —
    // passing it positionally silently drops it and clears the whole session.
    deleteMonthPlanVets:       (b) => http.delete('/month-plan-vet', { data: b }),
    // ── Bulk vetting ──
    // The template is an .xlsx built server-side from the scopes actually
    // planned in the months selected, so it can never offer a row the grid
    // would answer empty for.
    getMonthPlanVetTemplate:   (p) =>
      http.get('/month-plan-vet-template', { params: p, responseType: 'blob', timeout: 600_000 }),
    // Parses and validates. WRITES NOTHING — it returns the report plus the
    // resolved edits, and Apply posts those through saveMonthPlanVets, so the
    // bulk path and the grid's Save go through one validated write.
    uploadMonthPlanVets:       (file, body) => {
      const fd = new FormData();
      fd.append('file', file);
      Object.entries(body || {}).forEach(([k, v]) => { if (v != null) fd.append(k, v); });
      return http.post('/month-plan-vet-upload', fd, {
        headers: { 'Content-Type': 'multipart/form-data' }, timeout: 900_000,
      });
    },
    // ── Audit + Sign-off ──
    getMonthPlanVetAudit:      (p) => http.get('/month-plan-vet-audit', { params: p }),
    reviewMonthPlanVet:        (b) => http.post('/month-plan-vet-review', b),
    // 2.95M rows land in ~14s, so this needs a timeout well past the axios
    // default; the browser giving up while Snowflake is still committing would
    // leave the planner with no idea whether the child session exists.
    publishMonthPlanVet:       (b) => http.post('/month-plan-vet-publish', b, { timeout: 600_000 }),
    // ── The monthly bridge ──
    getMtfSaleQtyCoverage:     ()  => http.get('/mtf-sale-qty-coverage', { timeout: 600_000 }),
    // A 2.95M-row MERGE on a Small, single-cluster warehouse; it queues behind
    // whatever else is on AKS_WH_L, so the ceiling is generous on purpose.
    pushMtfSaleQtyFromPlan:    (b) => http.post('/mtf-sale-qty-from-plan', b, { timeout: 900_000 }),
    clearMtfSaleQtyFromPlan:   (b) => http.delete('/mtf-sale-qty-from-plan', { data: b, timeout: 600_000 }),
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
export const planStoreLiveApi = {
  status:   ()       => client.get('/api/aks-plan-store-live/status'),
  sync:     ()       => client.post('/api/aks-plan-store-live/sync', {}, { timeout: 900_000 }),
  rows:     (params) => client.get('/api/aks-plan-store-live/rows', { params, timeout: 300_000 }),
  distinct: (params) => client.get('/api/aks-plan-store-live/distinct', { params }),
};

/* Store Day Wise Live (db-scripts/510): store x day Final %, uploaded RXL spread to days, actual sale. */
/* Grid Sale Plan > Sale Plan (25-Nov-2026, routes/akash/gridSalePlan.js): the live month plan
   (GLD_MONTH_PLAN_APPROVED, W/ STR Final Q/V) broken down to RNG SEG by the Grid Cont% inputs. */
/* `source` picks the table every READ uses: { src:'exec' } (working table, default),
   { src:'saved', gsid } (a saved session) or { src:'live' } (approved months). */
// plan = route prefix: 'grid-sale' (Sale Plan) | 'grid-disp' (Disp Plan, MAJ disp from Store BGT Fix; 26-Nov-2026)
export function gridSalePlanApi(source = null, level = 'rng-seg', plan = 'grid-sale') {   // level = route path: rng-seg | mvgr1 | ...
  const http = akasApi('aks', 'saleplan');
  const selParams = sel => Object.fromEntries(Object.entries(sel || {})
    .filter(([, v]) => Array.isArray(v) && v.length).map(([k, v]) => [k, v.join(',')]));
  const S = source && source.src && source.src !== 'exec'
    ? { src: source.src, ...(source.gsid ? { gsid: source.gsid } : {}) } : {};
  return {
    // sel = { stores: [], majCats: [], states: [] } — empty = the whole live plan
    rngSegGenerate: (sel)    => http.post(`/${plan}/${level}/generate`, sel || {}, { timeout: 60_000 }),
    rngSegStatus:   (id)     => http.get(`/${plan}/${level}/status/${id}`),
    rngSegSummary:  (sel)    => http.get(`/${plan}/${level}/summary`, { params: { ...selParams(sel), ...S }, timeout: 300_000 }),
    rngSegOptions:  (of, sel) => http.get(`/${plan}/${level}/options`, { params: { of, ...selParams(sel) } }),
    rngSegRows:     (params) => http.get(`/${plan}/${level}`, { params: { ...params, ...S }, timeout: 300_000 }),
    // Pivot, the TRF & Purchase Saved Plans contract (components/MtfPivotView)
    rngSegPivotMeta:     ()       => http.get(`/${plan}/${level}/pivot-meta`, { params: S }),
    rngSegPivot:         (params) => http.get(`/${plan}/${level}/pivot`, { params: { ...params, ...S }, timeout: 300_000 }),
    rngSegPivotDistinct: (params) => http.get(`/${plan}/${level}/pivot-distinct`, { params: { ...params, ...S } }),
    // Export XLSX (streamed .xlsx as a blob)
    rngSegExport:        (params) => http.get(`/${plan}/${level}/export`, { params: { ...params, ...S }, responseType: 'blob', timeout: 1_800_000 }),
    rngSegPivotExport:   (params) => http.get(`/${plan}/${level}/pivot-export`, { params: { ...params, ...S }, responseType: 'blob', timeout: 1_800_000 }),
    rngSegDistinct: (col, filters) => http.get(`/${plan}/${level}/distinct`, {
      params: { col, ...(filters && Object.keys(filters).length ? { filters: JSON.stringify(filters) } : {}), ...S } }),
    // Save -> Approve -> Live (db-scripts/585)
    rngSegSessions:     ()      => http.get(`/${plan}/${level}/sessions`, { timeout: 120_000 }),
    rngSegDeleteSession: (gsid, confirm) => http.delete(`/${plan}/${level}/sessions/${encodeURIComponent(gsid)}`,
      { params: confirm ? { confirm: 1 } : {}, timeout: 600_000 }),
    rngSegApproval:     ()      => http.get(`/${plan}/${level}/approval`),
    // body = { gsid, months:[YYYYMM], note, confirm }  (confirm = approve over the "MAJ changed" warning)
    rngSegApprove:      (body)  => http.post(`/${plan}/${level}/approval`, body, { timeout: 900_000 }),
    rngSegUnapprove:    (months) => http.delete(`/${plan}/${level}/approval`, { data: { months }, timeout: 600_000 }),
    rngSegApprovalHistory: ()   => http.get(`/${plan}/${level}/approval-history`),
  };
}

/* Auto PR (02-Nov-2026): the monthly Purchase Plan algorithm on Auto Sale's data, RDC x MAJ_CAT x month
   (routes/akash/autoPr.js -> ml-engine /aks/compute/auto-pr). */
export function autoPrApi() {
  const http = akasApi('aks', 'saleplan');
  return {
    levels:          (family) => http.get('/auto-pr/levels', { params: family ? { family } : {} }),
    sources:         (level)  => http.get('/auto-pr/sources', { params: { level } }),
    dcStockDates:    ()       => http.get('/auto-pr/dc-stock-dates'),
    execute:         (body)   => http.post('/auto-pr/execute', body, { timeout: 900_000 }),
    runs:            (level)  => http.get('/auto-pr/runs', { params: level ? { level } : {} }),
    deleteRun:       (runId)  => http.delete(`/auto-pr/runs/${runId}`),
    result:          (params) => http.get('/auto-pr/result', { params, timeout: 300_000 }),
    distinct:        (params) => http.get('/auto-pr/result/distinct', { params }),
    pivot:           (params) => http.get('/auto-pr/pivot', { params, timeout: 300_000 }),
    pivotValues:     (params) => http.get('/auto-pr/pivot-values', { params }),
    pivotExport:     (params) => http.get('/auto-pr/pivot-export', { params, responseType: 'blob', timeout: 1_800_000 }),
    pivotExportCsv:  (params) => http.get('/auto-pr/pivot-export-csv', { params, responseType: 'blob', timeout: 1_800_000 }),
  };
}

/* Auto Sale -> Transfer In -> Purchase pipeline (03-Nov-2026, routes/akash/autoPipeline.js): one Execute runs
   PRECHECK, SALE, TRANSFER_IN, APPROVE, PURCHASE per level; state, lineage and events kept in Snowflake. */
export function autoPipelineApi() {
  const http = akasApi('aks', 'saleplan');
  return {
    meta:     (asOf)   => http.get('/auto-pipeline/meta', { params: asOf ? { asOf } : {}, timeout: 120_000 }),
    validate: (body)   => http.post('/auto-pipeline/validate', body, { timeout: 180_000 }),
    run:      (body)   => http.post('/auto-pipeline/run', body, { timeout: 120_000 }),
    runs:     ()       => http.get('/auto-pipeline/runs'),
    get:      (id)     => http.get(`/auto-pipeline/runs/${id}`),
    cancel:   (id)     => http.post(`/auto-pipeline/runs/${id}/cancel`),
    resume:   (id)     => http.post(`/auto-pipeline/runs/${id}/resume`),
    remove:   (id)     => http.delete(`/auto-pipeline/runs/${id}`),
    live:     ()       => http.get('/auto-pipeline/live', { timeout: 120_000 }),
    livePurchase: (level) => http.get('/auto-pipeline/live-purchase', { params: { level }, timeout: 120_000 }),
  };
}

export const storeDayLiveApi = {
  status:   ()       => client.get('/api/aks-store-day-live/status'),
  sync:     ()       => client.post('/api/aks-store-day-live/sync', {}, { timeout: 900_000 }),
  rows:     (params) => client.get('/api/aks-store-day-live/rows', { params, timeout: 300_000 }),
  distinct: (params) => client.get('/api/aks-store-day-live/distinct', { params }),
  // the grid's months / filters / sort / shown columns as .xlsx or .csv (format=xlsx|csv)
  exportFile: (params) => client.get('/api/aks-store-day-live/export', { params, responseType: 'blob', timeout: 1_800_000 }),
  // Pivot (30-Oct-2026): Day Wise Plan Live's pivot on the store x day snapshot
  pivot:          (params) => client.get('/api/aks-store-day-live/pivot', { params, timeout: 300_000 }),
  pivotValues:    (params) => client.get('/api/aks-store-day-live/pivot-values', { params }),
  pivotExport:    (params) => client.get('/api/aks-store-day-live/pivot-export', { params, responseType: 'blob', timeout: 1_800_000 }),
  pivotExportCsv: (params) => client.get('/api/aks-store-day-live/pivot-export-csv', { params, responseType: 'blob', timeout: 1_800_000 }),
};

/* Day Wise Auto Sale (routes/akash/dayWiseAutoSale.js): Execution / Saved / Live */
export const dwAutoSaleApi = {
  months:     ()       => client.get('/api/aks-dw-auto-sale/months', { timeout: 120_000 }),
  generate:   (month)  => client.post('/api/aks-dw-auto-sale/generate', { month }, { timeout: 1_800_000 }),
  runs:       (params) => client.get('/api/aks-dw-auto-sale/runs', { params }),
  approve:    (runId)  => client.post('/api/aks-dw-auto-sale/approval', { runId }),
  unapprove:  (month)  => client.delete('/api/aks-dw-auto-sale/approval', { data: { month } }),
  deleteRun:  (runId)  => client.delete(`/api/aks-dw-auto-sale/runs/${runId}`),
  // approve / unapprove journal, newest first; { all: 1 } = the whole journal (Approval history)
  approvalLog: (p = {}) => client.get('/api/aks-dw-auto-sale/approval-log', { params: p }),
  rows:       (params) => client.get('/api/aks-dw-auto-sale/rows', { params, timeout: 300_000 }),
  distinct:   (params) => client.get('/api/aks-dw-auto-sale/distinct', { params }),
  exportFile: (params) => client.get('/api/aks-dw-auto-sale/export', { params, responseType: 'blob', timeout: 1_800_000 }),
};

/* Monthly Plan config > STR SALE V tab (db-scripts/520): a divisor per MAJ_CAT x month. */
export const strSaleDivApi = {
  get:  (refresh) => client.get('/api/aks-upload/month-plan-str-div', { params: refresh ? { refresh: 1 } : {}, timeout: 300_000 }),
  save: (cells)   => client.put('/api/aks-upload/month-plan-str-div', { cells }),
  algo: ()        => akasApi('aks', 'saleplan').get('/algo-params'),
};

/* Monthly Plan > RDC Category Review (db-scripts/529): loaded snapshots and their CSV datasets. */
export const rdcReviewApi = {
  snaps: ()       => client.get('/api/aks-upload/rdc-review/snaps', { timeout: 120_000 }),
  csv:   (ds, v)  => client.get(`/api/aks-upload/rdc-review/data/${encodeURIComponent(ds)}`,
    { params: v ? { v } : {}, responseType: 'text', transformResponse: [d => d], timeout: 300_000 }),
  refresh:       () => client.post('/api/aks-upload/rdc-review/refresh', {}, { timeout: 120_000 }),
  refreshStatus: () => client.get('/api/aks-upload/rdc-review/refresh', { timeout: 60_000 }),
};

/* Planning Reports > PRPO: purchase plan vs PO / OTB by month, read live (planning-service akash/prpo.js). */
export const prpoApi = {
  // the newest stored snapshot (taken on first open if there is none yet)
  get: () => client.get('/api/aks-upload/prpo', { timeout: 600_000 }),
  grid: (mj) => client.get('/api/aks-upload/prpo/grid', { params: { mj }, timeout: 600_000 }),
  // read Snowflake again and store a new snapshot (aks_rdc_review:manage)
  refresh: () => client.post('/api/aks-upload/prpo/refresh', {}, { timeout: 900_000 }),
};

/* MIS Disp vs Sale (db-scripts/509): BGT vs auto display and BGT vs auto sale, read live. */
export const dispVsSaleApi = {
  meta:     ()       => client.get('/api/mis-disp-vs-sale/meta'),
  summary:  (params) => client.get('/api/mis-disp-vs-sale/summary', { params, timeout: 300_000 }),
  rows:     (params) => client.get('/api/mis-disp-vs-sale/rows', { params, timeout: 300_000 }),
  distinct: (params) => client.get('/api/mis-disp-vs-sale/distinct', { params }),
};

/* Auto Sale Gen (/aks/auto-sale-gen/*) — Store x Gen Article x Colour auto sale + display
   plan, routes/akash/autoSaleGen.js. Snowflake only. */
export function autoSaleGenApi() {
  const http = akasApi('aks', 'saleplan');
  return {
    getSetup:       (params)  => http.get('/auto-sale-gen/setup', { params, timeout: 120_000 }),
    getParams:      ()        => http.get('/auto-sale-gen/params'),
    saveParams:     (params)  => http.post('/auto-sale-gen/params', { params }),
    run:            (body)    => http.post('/auto-sale-gen/compute', body, { timeout: 120_000 }),
    getStatus:      (jobId)   => http.get(`/auto-sale-gen/status/${jobId}`),
    getRuns:        ()        => http.get('/auto-sale-gen/runs'),
    deleteRun:      (runId)   => http.delete(`/auto-sale-gen/runs/${runId}`),
    getResult:      (params)  => http.get('/auto-sale-gen/result', { params, timeout: 300_000 }),
    getDistinct:    (params)  => http.get('/auto-sale-gen/result/distinct', { params }),
    getSummary:     (params)  => http.get('/auto-sale-gen/summary', { params, timeout: 300_000 }),
    getDiag:        (params)  => http.get('/auto-sale-gen/diag', { params }),
    exportCsv:      (params)  => http.get('/auto-sale-gen/export.csv', { params, responseType: 'blob', timeout: 900_000 }),
    approve:        (runId, months, note) => http.post('/auto-sale-gen/approval', { runId, months, note }),
    unapprove:      (months)  => http.delete('/auto-sale-gen/approval', { data: { months } }),
    getApprovalLog: (p = {})  => http.get('/auto-sale-gen/approval-log', { params: p }),
    getLiveMonths:  ()        => http.get('/auto-sale-gen/live/months'),
    getLive:        (params)  => http.get('/auto-sale-gen/live', { params, timeout: 300_000 }),
    getLiveDistinct:(params)  => http.get('/auto-sale-gen/live/distinct', { params }),
  };
}

export function autoSaleApi(variant, mssql, { asnBase = '' } = {}) {
  if (!isAks(variant)) return mssql;
  /* asnBase (17-Nov-2026): '/auto-sale-ajay' = the Auto Sale Plan (Ajay) sandbox - every /auto-sale-new/*
     call goes to its copy of the engine (routes/akash/autoSaleAjay.js, own AUTO_SALE_AJAY_* tables). */
  const raw = akasApi(variant, 'saleplan');
  const rw = u => (asnBase ? String(u).replace(/^\/auto-sale-new(?=\/|$)/, asnBase) : u);
  const http = asnBase ? {
    get: (u, c) => raw.get(rw(u), c), delete: (u, c) => raw.delete(rw(u), c),
    post: (u, d, c) => raw.post(rw(u), d, c), put: (u, d, c) => raw.put(rw(u), d, c), patch: (u, d, c) => raw.patch(rw(u), d, c),
  } : raw;
  return {
    variant: 'aks',
    getAutoSaleMatrixDistinct: (col, search) => http.get('/auto-sale/matrix/distinct', { params: { col, search } }),
    // The Optional Filters pickers (state / store / category / hierarchy). Shared
    // with the Sale Plan pages, so it is the module's existing /master-lists and
    // not a second list that could drift from it.
    getMasterLists:            ()            => http.get('/master-lists'),
    // ── mirror-only: Auto Sale New (user-defined reference blocks) ──
    getAutoSaleBlockDefaults:  (params)      => http.get('/auto-sale/blocks/defaults', { params }),
    getAutoSaleMatrixBlocks:   (params)      => http.get('/auto-sale/matrix-blocks', { params, timeout: 300_000 }),
    // Auto Sale New engine (the MRST_MAJ_CAT workbook) — routes/akash/autoSaleNew.js
    getAsnSetup:               (params)      => http.get('/auto-sale-new/setup', { params, timeout: 120_000 }),
    getAsnParams:              ()            => http.get('/auto-sale-new/params'),
    getAsnStockDates:          ()            => http.get('/auto-sale-new/stock-dates'),   // Opening stock tab
    getAsnGrowth:              (params)      => http.get('/auto-sale-new/growth', { params, timeout: 300_000 }),
    getAsnGrowthXlsx:          (params)      => http.get('/auto-sale-new/growth', { params: { ...params, format: 'xlsx', page: 1, size: 'all' }, responseType: 'blob', timeout: 300_000 }),
    // Ajay only: fetch BGT SALE V from Day Wise Plan Live now (the page otherwise reads the daily 06:30 fetch)
    fetchAsnGrowth:            (body)        => http.post('/auto-sale-new/growth/fetch', body, { timeout: 300_000 }),
    getAsnGrowthSessions:      ()            => http.get('/auto-sale-new/growth/sessions'),   // Ajay: the 10 kept fetches
    getAsnGrowthPct:           ()            => http.get('/auto-sale-new/growth-pct'),
    saveAsnGrowthPct:          (cfg)         => http.post('/auto-sale-new/growth-pct', { cfg }),
    saveAsnParams:             (params)      => http.post('/auto-sale-new/params', { params }),
    runAsn:                    (body)        => http.post('/auto-sale-new/compute', body, { timeout: 120_000 }),
    getAsnStatus:              (jobId)       => http.get(`/auto-sale-new/status/${jobId}`),
    getAsnRuns:                ()            => http.get('/auto-sale-new/runs'),
    getAsnResult:              (params)      => http.get('/auto-sale-new/result', { params, timeout: 300_000 }),
    // Ajay only: the run summed per SEG x DIV x SUB DIV x MAJ CAT, or per store of one MAJ CAT (Table view)
    getAsnResultAgg:           (params)      => http.get('/auto-sale-new/result-agg', { params, timeout: 300_000 }),
    getAsnResultDistinct:      (params)      => http.get('/auto-sale-new/result/distinct', { params }),
    /* Streamed CSV (24-Oct-2026): the server writes the CSV row by row (the old all=true JSON died with
       "Invalid string length" past ~61k rows); the page fetches it as a Blob and saves it itself.
       Not a navigation to the ticket URL: on this http:// site Chrome blocks such downloads
       ("insecure download") or drops them when the click comes after an await - the file never arrived.
       params: { kind: 'result' | 'live', runId, month | months, search, filters, sort, dir, cols } */
    exportAsn: async (params) => {
      const { data } = await http.post('/auto-sale-new/export-ticket', params, { timeout: 300_000 });
      const r = await http.get('/auto-sale-new/export', { params: { ticket: data.ticket }, responseType: 'blob', timeout: 1_800_000 });
      const url = URL.createObjectURL(r.data);
      const a = document.createElement('a');
      a.href = url; a.download = data.file || 'aks_auto_sale.csv'; a.style.display = 'none';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      return data;
    },
    // Pivot on Saved + Live (02-Nov-2026): params.parts = [{ session_id: RUN_ID, months: [YYYYMM] }]
    pivotAsnCols:      () => http.get('/auto-sale-new/pivot-cols'),
    pivotAsn:          (params) => http.get('/auto-sale-new/pivot', { params, timeout: 300_000 }),
    pivotAsnValues:    (params) => http.get('/auto-sale-new/pivot-values', { params }),
    pivotAsnExport:    (params) => http.get('/auto-sale-new/pivot-export', { params, responseType: 'blob', timeout: 1_800_000 }),
    pivotAsnExportCsv: (params) => http.get('/auto-sale-new/pivot-export-csv', { params, responseType: 'blob', timeout: 1_800_000 }),
    // Saved (per-month approval) and Live (approved months only) — the Monthly
    // Sale Plan's model on Auto Sale's own tables.
    approveAsn:                (runId, months, note) => http.post('/auto-sale-new/approval', { runId, months, note }),
    unapproveAsn:              (months)      => http.delete('/auto-sale-new/approval', { data: { months } }),
    getAsnApprovalLog:         (p = {})      => http.get('/auto-sale-new/approval-log', { params: p }),
    deleteAsnRun:              (runId)       => http.delete(`/auto-sale-new/runs/${runId}`),
    getAsnLiveMonths:          ()            => http.get('/auto-sale-new/live/months'),
    getAsnLive:                (params)      => http.get('/auto-sale-new/live', { params, timeout: 300_000 }),
    getAsnLiveDistinct:        (params)      => http.get('/auto-sale-new/live/distinct', { params }),
    /* Level views (03-Nov-2026): By Store / By Seg / Custom. params.kind = 'result' (runId, month)
       | 'live' (months); group_cols; filters = the grid's filters + the path clicked. */
    getAsnGrouped:             (params)      => http.get('/auto-sale-new/grouped', { params, timeout: 600_000 }),
    exportAsnLevels:           (params)      => http.get('/auto-sale-new/level-export',
      { params, responseType: 'blob', timeout: 1_800_000 }),
    // Auto Sale Gen-Art Colour (the ST-GEN_CLR workbook, store x gen-art x colour) — routes/akash/autoSaleGenClr.js
    getAgcSetup:               (params)      => http.get('/auto-genclr/setup', { params, timeout: 120_000 }),
    getAgcParams:              ()            => http.get('/auto-genclr/params'),
    saveAgcParams:             (params)      => http.post('/auto-genclr/params', { params }),
    getAgcGrowth:              ()            => http.get('/auto-genclr/growth'),
    saveAgcGrowth:             (rows, mode)  => http.post('/auto-genclr/growth', { rows, mode }, { timeout: 300_000 }),
    runAgc:                    (body)        => http.post('/auto-genclr/compute', body, { timeout: 120_000 }),
    getAgcStatus:              (jobId)       => http.get(`/auto-genclr/status/${jobId}`),
    getAgcRuns:                ()            => http.get('/auto-genclr/runs'),
    agcTransferIn:             (runId, body) => http.post(`/auto-genclr/runs/${runId}/transfer-in`, body || {}, { timeout: 1_800_000 }),
    deleteAgcRun:              (runId)       => http.delete(`/auto-genclr/runs/${runId}`),
    getAgcResult:              (params)      => http.get('/auto-genclr/result', { params, timeout: 300_000 }),
    getAgcResultDistinct:      (params)      => http.get('/auto-genclr/result/distinct', { params }),
    getAgcSummary:             (params)      => http.get('/auto-genclr/summary', { params, timeout: 300_000 }),
    getAgcColumns:             ()            => http.get('/auto-genclr/columns'),
    getAgcLists:               ()            => http.get('/auto-genclr/lists'),
    approveAgc:                (runId, months, note) => http.post('/auto-genclr/approval', { runId, months, note }),
    unapproveAgc:              (months)      => http.delete('/auto-genclr/approval', { data: { months } }),
    getAgcApprovalLog:         (p = {})      => http.get('/auto-genclr/approval-log', { params: p }),
    getAgcMonth:               (params)      => http.get('/auto-genclr/month', { params, timeout: 300_000 }),
    getAgcMonthDistinct:       (params)      => http.get('/auto-genclr/month/distinct', { params }),
    getAgcLiveMonths:          ()            => http.get('/auto-genclr/live/months'),
    getAgcLive:                (params)      => http.get('/auto-genclr/live', { params, timeout: 300_000 }),
    getAgcLiveDistinct:        (params)      => http.get('/auto-genclr/live/distinct', { params }),
    /* Export, raw or in the ST-GEN_CLR working-sheet layout. A division is hundreds of MB, so it
       goes straight to disk by a real navigation: mint a two-minute ticket (which also validates
       and counts — errors stay JSON on the page), then a hidden anchor, no `download` attribute,
       so the server's filename wins. Returns { rows, sheets }. */
    /* the user's own template (MIS-page contract: Raw row / Data row) — kind 'wide' (Pipeline) or 'month' (Saved / Live) */
    getAgcTemplateInfo:        (kind)        => http.get('/auto-genclr/template/info', { params: { kind } }),
    getAgcTemplate:            (kind)        => http.get('/auto-genclr/template', { params: { kind }, responseType: 'blob' }),
    uploadAgcTemplate:         (kind, file, nameRow, dataRow) => {
      const fd = new FormData();
      fd.append('file', file); fd.append('nameRow', String(nameRow)); fd.append('dataRow', String(dataRow));
      return http.post(`/auto-genclr/template?kind=${kind}`, fd, { timeout: 300_000 });
    },
    resetAgcTemplate:          (kind)        => http.delete('/auto-genclr/template', { params: { kind } }),
    /* Write to folder: the same files as the download, into <base>\YYYY_MM_DD\ — polled */
    agcDumpNow:                (body)        => http.post('/auto-genclr/dump-now', body, { timeout: 120_000 }),
    agcDumpStatus:             (jobId)       => http.get(`/auto-genclr/dump-status/${jobId}`),
    getAgcDumpHost:            ()            => http.get('/auto-genclr/dump-host'),
    agcDumpCancel:             (jobId)       => http.post(`/auto-genclr/dump-cancel/${jobId}`),
    exportAgc: async (params) => {
      const { data } = await http.post('/auto-genclr/export-ticket', params, { timeout: 300_000 });
      const a = document.createElement('a');
      a.href = `${http.base}/auto-genclr/export?ticket=${encodeURIComponent(data.ticket)}`;
      a.rel = 'noopener';
      document.body.appendChild(a); a.click(); a.remove();
      return data;
    },
  };
}

/**
 * Gen-Art Colour as one more Sub-Grid level (02-Nov-2026): the Auto Sale page's run / result method names
 * on the Gen-Art Colour engine (routes/akash/autoSaleGenClr.js). Configuration: the Sub-Grid's LW GR months,
 * Growth / de-growth and Opening stock (MAJ CAT parameters); the rest is the template. The Sub-Grid's step 1 drives the run:
 * as-of = run date, picked months = months, and the reference blocks by role become the windows
 * (L-7 main -> LW, MTD actual -> MTD, L-30 fallback -> L30, a block labelled LM -> LM). Setup = the MAJ CAT
 * setup (blocks, latest day) with the Gen-Art Colour months and their budget (the Auto Sale Plan).
 */
/* Auto Sale Plan (Ajay): the Auto Sale Plan pages' api on the sandbox engine (/auto-sale-ajay/*). */
export function autoSaleAjayApi() {
  /* ajay: the pages give its grids their own saved layouts (19-Nov-2026: the template's column order) */
  const http = akasApi('aks', 'saleplan');
  return {
    ...autoSaleApi('aks', {}, { asnBase: '/auto-sale-ajay' }), ajay: true,
    /* MAJ -> PURCHASE (19-Nov-2026): the Purchase Plan algorithm on a run's Transfer In */
    runAjayPurchase:         body   => http.post('/auto-sale-ajay/purchase/run', body, { timeout: 600_000 }),
    /* MAJ -> ST TRF IN / PURCHASE in the Saved Plans UI: side 'trf' | 'pur' (routes/akash/autoSaleAjayMaj.js) */
    getAjayMajRows:     (side, params) => http.get(`/auto-sale-ajay/maj/${side}/rows`, { params, timeout: 300_000 }),
    getAjayMajDistinct: (side, params) => http.get(`/auto-sale-ajay/maj/${side}/distinct`, { params, timeout: 60_000 }),
    getAjayMajPivot:    (side, params) => http.get(`/auto-sale-ajay/maj/${side}/pivot`, { params, timeout: 300_000 }),
    exportAjayMajPivot: (side, params, signal) => http.get(`/auto-sale-ajay/maj/${side}/pivot-export`, { params, responseType: 'blob', signal, timeout: 900_000 }),
    exportAjayMaj:      (side, params, signal) => http.get(`/auto-sale-ajay/maj/${side}/export`, { params, responseType: 'blob', signal, timeout: 900_000 }),
    /* AUTO SALES › Table › Excel: the table as shown, in the COMPACT VIEW sheet layout (3 header rows) */
    exportAjayTableXlsx: body => http.post('/auto-sale-ajay/table-xlsx', body, { responseType: 'blob', timeout: 300_000 }),
    /* Live › Table (20-Nov-2026): the approved months summed as the Table view */
    getAsnLiveAgg: params => http.get('/auto-sale-ajay/live/result-agg', { params, timeout: 300_000 }),
  };
}

/**
 * Auto Sale Plan (Ajay) grid levels (/aks/auto-sale-ajay-grid/*, routes/akash/autoSaleAjayGrid.js, 20-Nov-2026):
 * Ajay's MAJ CAT algorithm at store x MAJ_CAT x grid value (Size first) - on the level's own data only (no MAJ CAT figure, no tie-out).
 * Configuration (params, growth %, BGT SALE V, stock dates) stays Ajay's own - shared, edited on the page as for
 * MAJ CAT; run / result / approval / Live go to the grid routes. Reference data reads the Sub-Grid's cache.
 * The MAJ-only parts (TRF IN / Purchase tabs, Table view, level views, pivot) are off at grid level for now.
 */
export function autoSaleAjayGridApi(level) {
  const http = akasApi('aks', 'saleplan');
  const L = p => ({ ...(p || {}), level });
  const B = '/auto-sale-ajay-grid';
  return {
    ...autoSaleAjayApi(),
    gridLevel: level, ajayGrid: true,
    /* TRF IN / PURCHASE tabs: the grid run's Transfer In columns and purchase plan (store / RDC × MAJ CAT × grid value) */
    runAjayPurchase:    body => http.post(`${B}/purchase/run`, body, { timeout: 600_000 }),
    getAjayMajRows:     (side, params) => http.get(`${B}/maj/${side}/rows`, { params: L(params), timeout: 300_000 }),
    getAjayMajDistinct: (side, params) => http.get(`${B}/maj/${side}/distinct`, { params: L(params), timeout: 60_000 }),
    getAjayMajPivot:    (side, params) => http.get(`${B}/maj/${side}/pivot`, { params: L(params), timeout: 300_000 }),
    exportAjayMajPivot: (side, params, signal) => http.get(`${B}/maj/${side}/pivot-export`, { params: L(params), responseType: 'blob', signal, timeout: 900_000 }),
    exportAjayMaj:      (side, params, signal) => http.get(`${B}/maj/${side}/export`, { params: L(params), responseType: 'blob', signal, timeout: 900_000 }),
    /* Table view: the grid rows summed per category (or store) x grid value; the Excel writer is Ajay's (generic) */
    getAsnResultAgg: (params) => http.get(`${B}/result-agg`, { params, timeout: 300_000 }),
    getAsnLiveAgg:   (params) => http.get(`${B}/live/result-agg`, { params: L(params), timeout: 300_000 }),
    getAsnGrouped: undefined, exportAsnLevels: undefined,
    pivotAsnCols: undefined, pivotAsn: undefined, pivotAsnValues: undefined, pivotAsnExport: undefined, pivotAsnExportCsv: undefined,
    getAutoSaleMatrixDistinct: (col, search) => http.get('/auto-sale-grid/matrix/distinct', { params: L({ col, search }) }),
    getAutoSaleMatrixBlocks:   (params) => http.get('/auto-sale-grid/matrix-blocks', { params: L(params), timeout: 900_000 }),
    getAsnSetup:          (params) => http.get(`${B}/setup`, { params: L(params), timeout: 120_000 }),
    runAsn:               (body)   => http.post(`${B}/compute`, L(body), { timeout: 120_000 }),
    getAsnStatus:         (jobId)  => http.get(`${B}/status/${jobId}`),
    getAsnRuns:           ()       => http.get(`${B}/runs`, { params: L() }),
    getAsnResult:         (params) => http.get(`${B}/result`, { params, timeout: 300_000 }),
    getAsnResultDistinct: (params) => http.get(`${B}/result/distinct`, { params }),
    exportAsn: async (params) => {
      const { data } = await http.post(`${B}/export-ticket`, L(params), { timeout: 300_000 });
      const r = await http.get(`${B}/export`, { params: { ticket: data.ticket }, responseType: 'blob', timeout: 1_800_000 });
      const url = URL.createObjectURL(r.data);
      const a = document.createElement('a');
      a.href = url; a.download = data.file || `aks_auto_sale_ajay_${level}.csv`; a.style.display = 'none';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      return data;
    },
    approveAsn:         (runId, months, note) => http.post(`${B}/approval`, { runId, months, note }),
    unapproveAsn:       (months) => http.delete(`${B}/approval`, { data: { level, months } }),
    getAsnApprovalLog:  (p = {}) => http.get(`${B}/approval-log`, { params: { ...L(), ...p } }),
    deleteAsnRun:       (runId)  => http.delete(`${B}/runs/${runId}`),
    getAsnLiveMonths:   ()       => http.get(`${B}/live/months`, { params: L() }),
    getAsnLive:         (params) => http.get(`${B}/live`, { params: L(params), timeout: 300_000 }),
    getAsnLiveDistinct: (params) => http.get(`${B}/live/distinct`, { params: L(params) }),
  };
}

/* Gen-Art × Colour on Auto Sale Saved / Live (Ajay) (20-Nov-2026): the Gen-Art Colour engine's runs, approval and Live
   (routes/akash/autoSaleGenClr.js) behind the method names of the Auto Sale Saved / Live pages, so the tab has the MAJ CAT
   layout (run list, approve chips, Detailed / Table, Live month chips). Pivot / level views are off (other columns). */
export function genClrSavedApi() {
  const base = autoSaleApi('aks', {});
  const http = akasApi('aks', 'saleplan');
  const months = list => (list || []).map(m => m?.label || m);
  return {
    variant: 'aks', genclr: true, gridLevel: 'GAC',
    getAsnRuns: async () => {
      const r = await base.getAgcRuns();
      return { ...r, data: { ...r.data, runs: (r.data.runs || []).map(x => ({ ...x, AS_OF: x.RUN_DATE, MONTHS: months(x.MONTHS), BGT_SESSIONS: null })) } };
    },
    getAsnResult:         params => base.getAgcMonth(params),
    getAsnResultDistinct: params => base.getAgcMonthDistinct(params),
    approveAsn:   (runId, ms, note) => base.approveAgc(runId, ms, note),
    unapproveAsn: ms => base.unapproveAgc(ms),
    getAsnApprovalLog: p => base.getAgcApprovalLog(p),
    deleteAsnRun: runId => base.deleteAgcRun(runId),
    getAsnLiveMonths: async () => {
      const r = await base.getAgcLiveMonths();
      return { ...r, data: { ...r.data, months: (r.data.months || []).map(m => ({ ...m, AS_OF: m.RUN_DATE })) } };
    },
    getAsnLive:         params => base.getAgcLive(params),
    getAsnLiveDistinct: params => base.getAgcLiveDistinct(params),
    exportAsn: p => base.exportAgc({ source: p.kind === 'live' ? 'live' : 'month', format: 'raw', type: p.fmt === 'xlsx' ? 'xlsx' : 'csv',
      runId: p.runId, month: p.month, months: p.months, search: p.search, filters: p.filters, sort: p.sort, dir: p.dir, cols: p.cols }),
    /* Table view (COMPACT VIEW): the run / Live summed per category or store, under the Ajay table's field names */
    getAsnResultAgg: params => http.get('/auto-genclr/result-agg', { params, timeout: 300_000 }),
    getAsnLiveAgg:   params => http.get('/auto-genclr/live/result-agg', { params, timeout: 300_000 }),
    exportAjayTableXlsx: body => http.post('/auto-sale-ajay/table-xlsx', body, { responseType: 'blob', timeout: 300_000 }),
  };
}

/* Auto Sale Plan (Ajay) pipeline (routes/akash/autoSaleAjayPipeline.js): every level in one run, generate only */
export function ajayPipelineApi() {
  const http = akasApi('aks', 'saleplan');
  return {
    meta: () => http.get('/auto-sale-ajay-pipeline/meta'),
    runs: () => http.get('/auto-sale-ajay-pipeline/runs'),
    run:  body => http.post('/auto-sale-ajay-pipeline/run', body, { timeout: 60_000 }),
    stop: () => http.post('/auto-sale-ajay-pipeline/stop', {}),
  };
}

/* the Ajay grid levels on the page: every Sub-Grid level is listed, only these run yet (backend ENABLED) */
export const AJAY_GRID_ENABLED = new Set(['SZ', 'SEG', 'VND', 'YRN', 'WVE', 'FIT', 'CLR']);

/* opts.budgetFrom 'AJAY' (Auto Sale Plan (Ajay) Execution, 20-Nov-2026): the Gen-Art Colour engine with ITS OWN saved
   parameters (not the Sub-Grid mode), its budget shape read from Auto Sale Plan (Ajay) - as the Ajay pipeline runs it */
export function genClrRunApi(opts = {}) {
  const base = autoSaleApi('aks', {});
  const windowsOf = (blocks = []) => {
    const w = {};
    const by = role => blocks.find(b => b.role === role && b.frm && b.to);
    const put = (k, b) => { if (b) w[k] = { frm: b.frm, to: b.to }; };
    put('LW', by('main')); put('MTD', by('mtd')); put('L30', by('fallback'));
    put('LM', blocks.find(b => b.frm && b.to && /^\s*(LM|LAST\s*MONTH)\b/i.test(String(b.label || ''))));
    return w;
  };
  return {
    engine: 'genclr',
    getAsnSetup: async (params) => {
      const [m, g] = await Promise.all([base.getAsnSetup(params), base.getAgcSetup({ ...(params?.asOf ? { runDate: params.asOf } : {}), ...(opts.budgetFrom === 'AJAY' ? { budgetFrom: 'AJAY' } : {}) })]);
      const gd = g.data || {};
      const months = (gd.months || []).map(x => {
        const b = gd.budget?.[x.label] || {};
        return { month: x.label, base: x.i === 0, selected: x.i === 0 || !!b.session, rxl: true,
          budget: b.session ? { session: b.session, source: b.source === 'APPROVED' ? 'LIVE' : 'SAVED', savedAt: b.savedAt, genclr: true }
            : { session: null, source: 'NONE' } };
      });
      return { ...m, data: { ...m.data, months } };
    },
    runAsn: async (body) => {
      /* subGrid: the Sub-Grid's LW GR months, Growth / de-growth (server side) and Opening stock; every
         other Gen-Art Colour constant is the template value. Ajay: the page engine as is, shape from Ajay. */
      const r = await base.runAgc(opts.budgetFrom === 'AJAY'
        ? { runDate: body.asOf, months: body.months, windows: windowsOf(body.blocks), budgetFrom: 'AJAY' }
        : { runDate: body.asOf, months: body.months, windows: windowsOf(body.blocks),
          subGrid: { lwGrMonths: body.params?.lwGrMonths || {}, opStkDate: body.params?.opStkDate || '' } });
      return { ...r, data: { ...r.data, months: (r.data.months || []).map(x => x.label || x) } };
    },
    getAsnStatus: jobId => base.getAgcStatus(jobId),
    getAsnRuns: async () => {
      const r = await base.getAgcRuns();
      return { ...r, data: { runs: (r.data.runs || []).map(x => ({ ...x, AS_OF: x.RUN_DATE, BGT_SESSIONS: null,
        MONTHS: (x.MONTHS || []).map(m => m.label || m) })) } };
    },
    getAsnResult: params => base.getAgcMonth(params),
    getAsnResultDistinct: params => base.getAgcMonthDistinct(params),
    ...(opts.budgetFrom === 'AJAY' ? {   // Auto Sale Plan (Ajay) Execution: the Table view
      getAsnResultAgg: params => akasApi('aks', 'saleplan').get('/auto-genclr/result-agg', { params, timeout: 300_000 }),
      exportAjayTableXlsx: body => akasApi('aks', 'saleplan').post('/auto-sale-ajay/table-xlsx', body, { responseType: 'blob', timeout: 300_000 }),
    } : {}),
    exportAsn: p => base.exportAgc({ source: 'month', format: 'raw', type: p.fmt === 'xlsx' ? 'xlsx' : 'csv', runId: p.runId, month: p.month,
      search: p.search, filters: p.filters, sort: p.sort, dir: p.dir, cols: p.cols }),
  };
}

/**
 * Auto Sale Sub-Grid (/aks/auto-sale-grid/*) — the Auto Sale engine at store x MAJ_CAT x grid value,
 * routes/akash/autoSaleGrid.js. The SAME method names as autoSaleApi('aks'), bound to one grid level,
 * so the Auto Sale Execution / Saved / Live pages run on it unchanged. The growth popup and the Store
 * Stock dates stay the MAJ_CAT engine's (shared reads); the growth % is edited there only.
 */
export function autoSaleGridApi(level) {
  const http = akasApi('aks', 'saleplan');
  const base = autoSaleApi('aks', {});
  const L = p => ({ ...(p || {}), level });
  return {
    ...base,
    gridLevel: level,
    // the level views (By Store / By Seg / Custom) read the MAJ CAT result table only: off here
    getAsnGrouped: undefined,
    exportAsnLevels: undefined,
    // Pivot on Saved + Live (17-Nov-2026): this level's own result table (was the MAJ CAT one)
    pivotAsnCols:      () => http.get('/auto-sale-grid/pivot-cols'),
    pivotAsn:          (params) => http.get('/auto-sale-grid/pivot', { params, timeout: 300_000 }),
    pivotAsnValues:    (params) => http.get('/auto-sale-grid/pivot-values', { params }),
    pivotAsnExport:    (params) => http.get('/auto-sale-grid/pivot-export', { params, responseType: 'blob', timeout: 1_800_000 }),
    pivotAsnExportCsv: (params) => http.get('/auto-sale-grid/pivot-export-csv', { params, responseType: 'blob', timeout: 1_800_000 }),
    getAutoSaleMatrixDistinct: (col, search) => http.get('/auto-sale-grid/matrix/distinct', { params: L({ col, search }) }),
    // the first call for a date span builds the grid reference cache (~1 min for Colour)
    getAutoSaleMatrixBlocks:   (params)      => http.get('/auto-sale-grid/matrix-blocks', { params: L(params), timeout: 900_000 }),
    getAsnSetup:               (params)      => http.get('/auto-sale-grid/setup', { params: L(params), timeout: 120_000 }),
    getAsnParams:              ()            => http.get('/auto-sale-grid/params'),
    saveAsnParams:             (params)      => http.post('/auto-sale-grid/params', { params }),
    saveAsnGrowthPct:          ()            => Promise.reject(new Error('The FINAL LW growth % is shared with Auto Sale (MAJ CAT) — edit it on the MAJ CAT tab.')),
    runAsn:                    (body)        => http.post('/auto-sale-grid/compute', L(body), { timeout: 120_000 }),
    getAsnStatus:              (jobId)       => http.get(`/auto-sale-grid/status/${jobId}`),
    getAsnRuns:                ()            => http.get('/auto-sale-grid/runs', { params: L() }),
    getAsnResult:              (params)      => http.get('/auto-sale-grid/result', { params, timeout: 300_000 }),
    getAsnResultDistinct:      (params)      => http.get('/auto-sale-grid/result/distinct', { params }),
    exportAsn: async (params) => {
      const { data } = await http.post('/auto-sale-grid/export-ticket', L(params), { timeout: 300_000 });
      const r = await http.get('/auto-sale-grid/export', { params: { ticket: data.ticket }, responseType: 'blob', timeout: 1_800_000 });
      const url = URL.createObjectURL(r.data);
      const a = document.createElement('a');
      a.href = url; a.download = data.file || `aks_auto_sale_grid_${level}.csv`; a.style.display = 'none';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      return data;
    },
    approveAsn:                (runId, months, note) => http.post('/auto-sale-grid/approval', { runId, months, note }),
    unapproveAsn:              (months)      => http.delete('/auto-sale-grid/approval', { data: { level, months } }),
    getAsnApprovalLog:         (p = {})      => http.get('/auto-sale-grid/approval-log', { params: { ...L(), ...p } }),
    deleteAsnRun:              (runId)       => http.delete(`/auto-sale-grid/runs/${runId}`),
    getAsnLiveMonths:          ()            => http.get('/auto-sale-grid/live/months', { params: L() }),
    getAsnLive:                (params)      => http.get('/auto-sale-grid/live', { params: L(params), timeout: 300_000 }),
    getAsnLiveDistinct:        (params)      => http.get('/auto-sale-grid/live/distinct', { params: L(params) }),
    // Sub-Grid Compact (13-Nov-2026): drill-down totals, L7D | MTD side by side
    getAsgCompactMeta:         ()            => http.get('/auto-sale-grid/compact/meta'),
    getAsgCompact:             (params)      => http.get('/auto-sale-grid/compact', { params: L(params), timeout: 300_000 }),
  };
}

export const AKS_ROUTED = new Set([
  '/master-data', '/master-data/new-table', '/store-master', '/store-floor',
  '/product-master', '/ref-data', '/month-ref-data', '/day-ref-data',
  '/store-calendar', '/store-rxl', '/store-week-rxl', '/store-month-disp',
  '/store-week-disp',
  '/week-plan-explore', '/week-plan-saved', '/saleplan-configuration-weekly',
  '/month-plan-explore', '/month-plan-saved', '/saleplan-configuration',
  '/day-wise-contribution', '/day-wise-plan', '/day-wise-info',
  '/dynamic-sale-plan', '/dynamic-sale-plan/info', '/info',
  // P3 / P4 / P5 — every path App.jsx registers an /aks twin for. Listing them
  // is what lets a page KEEP a working cross-link instead of hiding it: e.g.
  // SpacePlanDataReview → /space-plan/gap is mirrored, so aksRoute() rewrites
  // it; anything absent here is hidden rather than rewritten, because rewriting
  // an unmirrored path only moves the bug from wrong-database to silent 404.
  '/space-plan/fixture-core', '/space-plan/masters', '/space-plan/data-review',
  '/space-plan/info', '/space-plan/saved', '/space-plan/report', '/space-plan/gap',
  '/week-display-plan', '/week-display-plan/info',
  '/trfin/management', '/trfin/info', '/trfin/upload', '/purchaseplan/info',
  '/trfin-month/management', '/trfin-month/info', '/trfin-month/upload',
  '/purchaseplan-month/info',
  '/opt-pr/option-pr', '/opt-pr/data-review', '/opt-pr/grt-consideration',
  '/opt-pr/st-stk', '/opt-pr/info', '/opt-pr/saved',
]);

/** True when `path` has a mirrored page, so a link to it is safe to render. */
export const aksHasRoute = (variant, path) => !isAks(variant) || AKS_ROUTED.has(path);

/**
 * The Review & Export page's table list, normalised to the live shape.
 *
 * upload.js  → [{ id, label, table, rows, cols }]
 * the mirror → { count, tables: [{ key, label, logical, bronze, silver, mode,
 *                                  key_cols, rowCount }] }
 *
 * Normalising to the live shape (id/label/rows) keeps the page's rendering
 * untouched; `silver`/`bronze`/`mode` ride along so the mirrored page can show
 * which physical Snowflake table it is reading.
 */
export function masterTableList(variant, mssqlFn) {
  if (!isAks(variant)) return mssqlFn;
  const http = akasApi(variant, 'upload');
  return async () => {
    const r = await http.get('/master-table-list');
    const tables = (r.data && r.data.tables) || [];
    return {
      ...r,
      data: tables.map(t => ({
        id:     t.key,
        label:  t.label,
        table:  t.logical,
        rows:   t.rowCount,
        cols:   null,          // the mirror's list does not carry a column count
        silver: t.silver,
        bronze: t.bronze,
        mode:   t.mode,
        keyCols: t.key_cols || [],
      })),
    };
  };
}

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

/**
 * Which Space Plan INPUT masters are empty on the mirror right now.
 *
 * Fixture Core computes correctly and returns ZERO ROWS, and that is the true
 * state, not a fault: the row grid is built from ST_FLR_SUBDIVISION (the
 * store x floor x div x sub-div layout), and on the mirror that table holds 0
 * rows. Measured 2026-08-12 against AKS_SILVER:
 *
 *   SLV_SP_STORE_FLOOR       1,134      SLV_ST_FLR_SUBDIVISION       0  <-- the gate
 *   SLV_SP_FLOOR_DIV        11,671      SLV_SP_MIN_MAX               0
 *   SLV_SP_MODEL_CONS        2,532      SLV_SP_STORE_CAT             0
 *   SLV_SP_NAT_MODEL        29,457      SLV_DIM_PRODUCT            443
 *
 * The engine still ran end to end: 492 stores read, 117 derived columns,
 * `engine:"snowflake"` in the response. So the page is honest and useful — it
 * says which master to upload rather than hiding itself.
 *
 * ST_FLR_SUBDIVISION HAS NO UPLOAD ROUTE ON EITHER DATABASE. It is in the
 * promote registry (aksRegistry.spaceplan.js) but no route loads it, and the
 * live module has no uploader for it either, so this is a parity-preserving gap
 * rather than a regression. Reported, not invented around.
 */
export const AKS_SP_EMPTY_MASTERS = ['ST_FLR_SUBDIVISION', 'SP_MIN_MAX', 'SP_STORE_CAT'];

/**
 * SP Masters — the generic dynamic-table page.
 *
 * This page is NOT built on the Space Plan master endpoints. It is the generic
 * USER_TABLE_REGISTRY browser plus three bulk-import panels, and the two halves
 * have opposite answers on the mirror:
 *
 *   THE DYNAMIC-TABLE HALF IS FULLY MIRRORED. new-table/all-tables, /data,
 *   /columns, /primary-key, /template, /export and /upload all exist in
 *   akash/masterData.js and answer with the live shapes.
 *
 *   THE THREE IMPORT PANELS CANNOT BE MIRRORED AT ALL, and that is a fact about
 *   the ENGINE, not about missing plumbing. National Model, GM Min-Max and BGT
 *   Data are loaded by ml-engine routes /nat-model/import, /gm-min-max/import
 *   and /bgt-data — all three `from ..db import get_connection`, i.e. pyodbc
 *   against DEMANFORCASTING, and none has an /aks twin. Proxying them would
 *   write SQL Server from a Snowflake page. Serving a stub would be worse.
 *   So the capability flags below are FALSE and the page HIDES those panels
 *   instead of rendering three cards that fail on click.
 *
 *   PRIMARY KEY IS READ-ONLY. GET /new-table/primary-key is mirrored; PUT is
 *   not, and Snowflake does not enforce a PRIMARY KEY constraint anyway (the
 *   aksPromote assertion is the constraint — build-status lesson 10). A "Save
 *   key" button that appeared to work and enforced nothing is exactly the class
 *   of lie this module exists to avoid.
 *
 * An absent capability is `undefined`, never a no-op function, so a page that
 * forgets to gate a control fails loudly at render instead of silently.
 */
// Snowflake SP master table (either name) -> its dedicated upload route slug.
const SP_MASTER_UPLOAD = {
  SLV_SP_STORE_FLOOR: 'space-plan-store-floor', SPACE_PLAN_STORE_FLOOR: 'space-plan-store-floor',
  SLV_SP_MIN_MAX:     'space-plan-min-max',     SPACE_PLAN_MIN_MAX:     'space-plan-min-max',
  SLV_SP_MODEL_CONS:  'space-plan-model-cons',  SPACE_PLAN_MODEL_CONS:  'space-plan-model-cons',
  SLV_SP_STORE_CAT:   'space-plan-store-cat',   SPACE_PLAN_STORE_CAT:   'space-plan-store-cat',
};

/* Tables whose Upload to Table is an UPSERT on a natural key (update the row
   when the key exists, insert otherwise), whatever Insert / Replace mode is
   picked. Value = the key, shown on the page. */
export const AKS_UPSERT_TABLES = {
  SLV_ST_FLR_SUBDIVISION: 'ST_CD + SEG + DIV + SUB_DIV + MONTH_DATE',
  ST_FLR_SUBDIVISION:     'ST_CD + SEG + DIV + SUB_DIV + MONTH_DATE',
};

export function spMastersApi(variant, mssql) {
  if (!isAks(variant)) return mssql;                 // ── THE DEFAULT PATH ──
  const http = akasApi(variant, 'upload');
  // The card-status endpoint lives on the Space Plan router, not /aks-upload:
  // it resolves through aksPromote's registry, which is Space Plan's own map.
  const sp   = akasApi(variant, 'spaceplan');

  return {
    variant: 'aks',

    /* Three-state status for the "Tables used by Space Plan" grid, keyed by the
       SQL Server SOURCE name so the page can join it to its own card list.

       WHY THE PAGE CANNOT DERIVE THIS ITSELF. listAllTables() answers with the
       names of the objects that exist IN SNOWFLAKE (SLV_*). The card list is
       keyed by the SQL Server name the live module reads (SPACE_PLAN_NAT_MODEL,
       ST_MASTER, …). Looking the source name up in that list misses every time,
       which is what made 29,457 populated rows render as "missing". The mapping
       source -> Snowflake object belongs to the backend registry, so the backend
       resolves it and reports the state it actually measured.

       Absent on 'mssql' by construction: there the card list and the table list
       are keyed the same way, so the page's own lookup is already correct. */
    getSpMastersStatus: ()          => sp.get('/sp-masters-status'),

    // ── Dynamic tables: fully mirrored ──
    listAllTables:   ()             => http.get('/new-table/all-tables'),
    getTableData:    (name, params) => http.get(`/new-table/data/${encodeURIComponent(name)}`, { params }),
    getTableDistinct:(name, params) => http.get(`/new-table/distinct/${encodeURIComponent(name)}`, { params }),
    getUserTableCols:(name)         => http.get(`/new-table/columns/${encodeURIComponent(name)}`),
    getTablePrimaryKey: (name)      => http.get(`/new-table/primary-key/${encodeURIComponent(name)}`),
    downloadTableTemplate: (name)   => http.get(`/new-table/template/${encodeURIComponent(name)}`,
      { responseType: 'blob', timeout: 120_000 }),
    exportTableCsv:  (name, params) => http.get(`/new-table/export/${encodeURIComponent(name)}`,
      { params, responseType: 'blob', timeout: 1_800_000 }),
    uploadToTable: (file, tableName, mode, onProgress) => {
      const fd = new FormData();
      fd.append('file', file);
      /* The four SP masters are PROMOTED tables, not New Table ones, so
         /new-table/upload refuses them ("Refusing to load a table not created by
         this tool"). They go to their own route (akash/spacePlan.js MASTERS),
         which parses, promotes Bronze -> Silver and, for Store Floor, re-derives
         APF. That route is REPLACE_ALL whatever mode was picked. */
      /* Floor Layout rows: UPSERT on ST_CD+SEG+DIV+SUB_DIV+MONTH_DATE straight
         into Snowflake SLV_ST_FLR_SUBDIVISION (spMastersImport.js). Whatever mode
         was picked — nothing is deleted. */
      if (AKS_UPSERT_TABLES[String(tableName || '').toUpperCase()]) {
        return sp.post('/sp-import/st-flr-subdivision-upsert', fd, {
          headers: { 'Content-Type': 'multipart/form-data' }, timeout: 1_800_000,
          onUploadProgress: e => onProgress && e.total && onProgress(Math.round((e.loaded * 100) / e.total)),
        });
      }
      const master = SP_MASTER_UPLOAD[String(tableName || '').toUpperCase()];
      if (master) {
        return sp.post(`/${master}`, fd, {
          headers: { 'Content-Type': 'multipart/form-data' }, timeout: 1_800_000,
          onUploadProgress: e => onProgress && e.total && onProgress(Math.round((e.loaded * 100) / e.total)),
        }).then(r => ({ ...r, data: {
          ...r.data, tableName, mode: 'replace',
          inserted: r.data?.loaded ?? 0, rowsInserted: r.data?.loaded ?? 0, failed: 0,
        } }));
      }
      fd.append('tableName', tableName);
      fd.append('mode', mode || 'insert');
      return http.post('/new-table/upload', fd, {
        headers: { 'Content-Type': 'multipart/form-data' }, timeout: 1_800_000,
        onUploadProgress: e => onProgress && e.total && onProgress(Math.round((e.loaded * 100) / e.total)),
      });
    },

    // ── Capabilities. Undefined = the page must hide the control. ──
    setTablePrimaryKey: undefined,       // PUT not mirrored; Snowflake has no enforced PK
    previewUpload:      undefined,       // POST /upload/preview not mirrored
    /* Passed through (it used to be `undefined`, which left the National Model card's
       Template button failing on the mirror). It describes the FILE FORMAT that
       importNationalModel below parses with the same ml-engine importer on both sides —
       the same reasoning as downloadSpMasterTemplate. Its key rows are pre-filled from
       the SQL Server copy, which is what the mirror is re-copied from. */
    downloadNationalModelTemplate: mssql.downloadNationalModelTemplate,
    // PASSED STRAIGHT THROUGH, like the National Model one above. These templates
    // describe a FILE FORMAT parsed by the same ml-engine importer on both sides, so a mirror route would emit a byte-identical workbook — reusing the
    // helper keeps one generator instead of two that can drift.
    downloadSpMasterTemplate: mssql.downloadSpMasterTemplate,

    /* ── THE FIVE BESPOKE IMPORTERS ──────────────────────────────────────
       These used to be `undefined`, which hid three panels; the other two were
       rendered anyway and wrote SQL Server from the Snowflake page. They now go
       to /aks-spaceplan/sp-import, which runs the SAME ml-engine parser (so one
       workbook cannot yield two different results) and then re-copies the table
       it touched dbo -> Bronze -> Silver.

       A 207 response means SQL Server took the file and Snowflake did NOT — the
       body carries `warning` and `aks.error`. Callers should surface it rather
       than treat any 2xx as success. */
    importNationalModel: (file, months, mode, onProgress) => {
      const fd = new FormData(); fd.append('file', file);
      fd.append('months', Array.isArray(months) ? months.join(',') : (months || ''));
      fd.append('mode', mode || 'replace');
      return sp.post('/sp-import/national-model', fd, {
        headers: { 'Content-Type': 'multipart/form-data' }, timeout: 1_800_000,
        onUploadProgress: e => onProgress && e.total && onProgress(Math.round((e.loaded * 100) / e.total)),
      });
    },
    listNationalModelPeriods: () => sp.get('/sp-import/national-model/periods'),

    importGmMinMax: (file, onProgress) => {
      const fd = new FormData(); fd.append('file', file);
      return sp.post('/sp-import/gm-min-max', fd, {
        headers: { 'Content-Type': 'multipart/form-data' }, timeout: 1_800_000,
        onUploadProgress: e => onProgress && e.total && onProgress(Math.round((e.loaded * 100) / e.total)),
      });
    },
    listGmMinMaxMonths: () => sp.get('/sp-import/gm-min-max/months'),

    /* Dimapur Model — Snowflake-native (no SQL Server twin), so AKS only: on
       'mssql' these are absent and the card is hidden. Wide file in
       (MAJ_CAT, SSN, FY, APR..MAR), SLV_SP_DIMAPUR_MODEL long out, replace by FY. */
    importDimapurModel: (file, onProgress) => {
      const fd = new FormData(); fd.append('file', file);
      return sp.post('/sp-import/dimapur-model', fd, {
        headers: { 'Content-Type': 'multipart/form-data' }, timeout: 600_000,
        onUploadProgress: e => onProgress && e.total && onProgress(Math.round((e.loaded * 100) / e.total)),
      });
    },
    listDimapurModelFys: () => sp.get('/sp-import/dimapur-model/fys'),

    /* ST-MAJ CAT Fix Override — Snowflake-native, AKS only (SLV_SP_FIX_OVERRIDE, db-scripts/552).
       Upload upserts; apply writes FIX / DISPLAY_Q onto EXISTING Plan Store Live rows. */
    importFixOverride: (file, onProgress) => {
      const fd = new FormData(); fd.append('file', file);
      return sp.post('/sp-import/fix-override', fd, {
        headers: { 'Content-Type': 'multipart/form-data' }, timeout: 600_000,
        onUploadProgress: e => onProgress && e.total && onProgress(Math.round((e.loaded * 100) / e.total)),
      });
    },
    fixOverrideStatus:  () => sp.get('/sp-import/fix-override/status'),
    exportFixOverride:  () => sp.get('/sp-import/fix-override/export', { responseType: 'blob', timeout: 120_000 }),
    clearFixOverride:   (monthId) => sp.delete(`/sp-import/fix-override/${monthId}`),
    applyFixOverride:   (monthId) => sp.post('/sp-import/fix-override/apply', monthId ? { monthId } : {}, { timeout: 900_000 }),

    /* ST-MAJ CAT Store Model — Snowflake-native, AKS only (SLV_SP_ST_MODEL, db-scripts/565).
       Read live as MRST ST-MDL (VW_MIS_DISP_VS_SALE MODEL_FIX). */
    importStModel: (file, onProgress) => {
      const fd = new FormData(); fd.append('file', file);
      return sp.post('/sp-import/st-model', fd, {
        headers: { 'Content-Type': 'multipart/form-data' }, timeout: 600_000,
        onUploadProgress: e => onProgress && e.total && onProgress(Math.round((e.loaded * 100) / e.total)),
      });
    },
    stModelStatus: () => sp.get('/sp-import/st-model/status'),
    exportStModel: () => sp.get('/sp-import/st-model/export', { responseType: 'blob', timeout: 120_000 }),
    clearStModel:  (monthId) => sp.delete(`/sp-import/st-model/${monthId}`),
    exportDimapurModel:  () => sp.get('/sp-import/dimapur-model/export',
      { responseType: 'blob', timeout: 120_000 }),

    importStMajCatFix: (file, onProgress) => {
      const fd = new FormData(); fd.append('file', file);
      return sp.post('/sp-import/st-majcat-fix', fd, {
        headers: { 'Content-Type': 'multipart/form-data' }, timeout: 1_800_000,
        onUploadProgress: e => onProgress && e.total && onProgress(Math.round((e.loaded * 100) / e.total)),
      });
    },
    listStMajCatFixMonths: () => sp.get('/sp-import/st-majcat-fix/months'),

    /* Async: POST returns a jobId, the page polls. The mirror runs on the first
       poll that sees the job finished, and that poll answers `mirroring` — a
       status the MSSQL side never returns, so the card must treat anything that
       is not `completed` / `failed` as still in flight. */
    uploadBgtData: (file, onProgress) => {
      const fd = new FormData(); fd.append('file', file);
      return sp.post('/sp-import/bgt-data', fd, {
        headers: { 'Content-Type': 'multipart/form-data' }, timeout: 1_800_000,
        onUploadProgress: e => onProgress && e.total && onProgress(Math.round((e.loaded * 100) / e.total)),
      });
    },
    getBgtDataProgress: (jobId) => sp.get(`/sp-import/bgt-data/progress/${encodeURIComponent(jobId)}`),

    importStFlrSubdivMonth: (file, onProgress) => {
      const fd = new FormData(); fd.append('file', file);
      return sp.post('/sp-import/st-flr-subdivision-month', fd, {
        headers: { 'Content-Type': 'multipart/form-data' }, timeout: 1_800_000,
        onUploadProgress: e => onProgress && e.total && onProgress(Math.round((e.loaded * 100) / e.total)),
      });
    },
    // The months strip reads the Snowflake mirror, not dbo — it is what this page shows.
    listStFlrSubdivMonths: () => sp.get('/st-flr-subdivision-months'),
  };
}

/** What the five import panels do differently on the mirror. */
export const AKS_SP_MASTERS_NOTE =
  'The five import panels below (National Model, GM Min-Max, BGT Data, ST-MAJ CAT FIX and '
  + 'Store Floor Subdivision) parse the workbook with the same engine as the live module, which writes '
  + 'SQL Server, and then copy the affected table into Snowflake (Bronze then Silver). They '
  + 'therefore need SQL Server reachable. If the copy fails the panel says so explicitly: the '
  + 'file WILL be in SQL Server and this page will keep showing the previous data until it is '
  + 're-run.';

/** Superseded: kept only so an older import of this name does not break the build. */
export const AKS_SP_MASTERS_NOTE_OLD =
  'The National Model, GM Min-Max and BGT Data import panels are hidden here. Those three '
  + 'importers are ml-engine routes that open a pyodbc connection to SQL Server and have no '
  + 'Snowflake twin, so on the mirror they would write the wrong database. Everything else on '
  + 'this page — the table browser, its data, template, CSV export and the file upload — reads '
  + 'and writes Snowflake. The primary key is shown read-only: Snowflake does not enforce a '
  + 'PRIMARY KEY constraint (the promote assertion is the constraint), so a Save button here '
  + 'would claim an enforcement that does not exist.';

/* ════════════════════════════════════════════════════════════════════════════
   TABLE-STATUS VOCABULARY — three states that must never be collapsed
   ----------------------------------------------------------------------------
   The SP Masters grid used to know one bad state. A table it could not find in
   the list rendered "missing", and because the card list is keyed by SQL Server
   names while the mirror's list is keyed by Snowflake names, EVERY card on the
   mirror rendered "missing" — including SLV_SP_NAT_MODEL with 29,457 rows.

   A confidently wrong "missing" is worse than a blank screen: it makes a working
   module look broken and teaches users to distrust every status the mirror
   reports. So the states are named, and each one means exactly one thing:

     populated     the object exists and holds rows          -> row count
     empty         the object exists and holds 0 rows        -> correct, pending upload
     missing       the object does not exist                 -> a real DDL gap
     not_mirrored  no Snowflake object BY DESIGN             -> nothing is owed
     unreadable    it exists but the count failed            -> an error, not "empty"
     unresolved    no registry entry for a card that needs one -> a wiring bug

   `empty` and `missing` are the pair that matters. An empty table is the system
   working correctly and waiting for a portal upload; a missing table is DDL that
   was never run. Painting the first as the second sends someone to fix a
   database that has nothing wrong with it.
   ══════════════════════════════════════════════════════════════════════════ */

/** Presentation for each status: the word on the card and its severity. */
export const TABLE_STATUS_META = {
  populated:    { tone: 'ok',      label: null,             note: 'exists and holds rows' },
  empty:        { tone: 'warn',    label: 'empty',          note: 'exists, 0 rows — pending upload' },
  missing:      { tone: 'error',   label: 'missing',        note: 'object does not exist' },
  not_mirrored: { tone: 'neutral', label: 'not mirrored',   note: 'no Snowflake object by design' },
  unreadable:   { tone: 'error',   label: 'unreadable',     note: 'exists but could not be counted' },
  unresolved:   { tone: 'error',   label: 'unresolved',     note: 'no registry entry — wiring bug' },
};

/**
 * Why an upload-target card is not clickable on the mirror.
 *
 * NOT a styling decision. This page's uploader is the GENERIC dynamic-table one
 * (POST /new-table/upload), and on the mirror that route calls ntOwned() first:
 * it refuses any table it did not create itself with
 * 403 "Refusing to load a table not created by this tool." The Space Plan Silver
 * masters are registry-owned, not tool-created, so /new-table/data, /export,
 * /primary-key and /upload all refuse them (403/404).
 *
 * Those five masters DO have working uploaders on the mirror — the per-slug
 * routes on /api/aks-spaceplan — they are simply not the control on this page.
 * So the card reports the true row count and stays unclickable, rather than
 * offering a click that ends in a 403. Enabling it would be the same class of
 * lie as the "missing" badge this replaced.
 */
export const AKS_SP_UPLOAD_TARGET_NOTE =
  'Row counts are live. Clicking an upload target is disabled on the mirror: this page uses '
  + 'the generic dynamic-table uploader, which refuses any table it did not create itself '
  + '(HTTP 403), and these masters are owned by the promote registry. Load them from the '
  + 'Space Plan master uploaders instead.';

/* ════════════════════════════════════════════════════════════════════════════
   RESET — the payload the mirror requires, and why it is not optional
   ----------------------------------------------------------------------------
   The mirrored Reset buttons used to be a bare `DELETE /reset` running TRUNCATE.
   An automated probe list hit /api/aks-trfin/reset, it answered 200, and 3,064
   rows of AKS_GOLD.TRF_IN_PLAN — the whole parity result — were destroyed. Only
   Snowflake Time Travel got them back (build-status section 9).

   planning-service/src/routes/akash/aksReset.js now refuses any reset that does
   not name its target and state its intent, so the UI must send that payload.
   POST is used rather than DELETE because a DELETE body is legal but not
   reliably preserved by every proxy, and a reset whose confirmation went missing
   would fail closed — correct, but baffling to the user.

   `aksResetBody()` builds the payload. It requires the caller to pass the
   fully-qualified table name, which means an accidental reset would have to name
   the exact table it is about to empty.
   ══════════════════════════════════════════════════════════════════════════ */

/** Fully-qualified AKS_GOLD table names, so a reset call has to name its target. */
export const AKS_RESET_TARGET = {
  trfWeek:       'V2RETAIL.AKS_GOLD.TRF_IN_PLAN',
  ppWeek:        'V2RETAIL.AKS_GOLD.PURCHASE_PLAN',
  trfMonth:      'V2RETAIL.AKS_GOLD.MTF_IN_PLAN',
  ppMonth:       'V2RETAIL.AKS_GOLD.MTF_PP_PLAN',
  trfWeekSub:    'V2RETAIL.AKS_GOLD.SUB_LEVEL_TRF_PLAN,V2RETAIL.AKS_GOLD.SUB_LEVEL_PP_PLAN',
  trfMonthSub:   'V2RETAIL.AKS_GOLD.MTF_IN_PLAN_SUB,V2RETAIL.AKS_GOLD.MTF_PP_PLAN_SUB',
  /* The dynamic grid clears THREE tables, the derived mix included: the plans
     and the audit trail that explains them are one unit, and leaving the mix
     behind would keep the status panel reporting a contribution for a dimension
     with no plan. Order and spelling must match registerReset's target list in
     akash/transferInMonth.js — the token IS the confirmation. */
  trfMonthDyn:   'V2RETAIL.AKS_GOLD.MTF_IN_PLAN_DYN,V2RETAIL.AKS_GOLD.MTF_PP_PLAN_DYN,V2RETAIL.AKS_SILVER.SLV_MTF_DYN_CONT',
  /* CO Option PR clears all THREE result tables together. They are one output in
     three shapes -- Options (per store), Option PR (per option) and the BATTA save --
     and clearing one would leave the Saved tab joining a live half to a stale half.
     Order and spelling must match registerReset's target list in akash/optPr.js:
     the token IS the confirmation, so a typo here reads as a refusal, not a wipe. */
  coOptPr:       'V2RETAIL.AKS_GOLD.GLD_CO_OPT_OPTIONS_RESULT,V2RETAIL.AKS_GOLD.GLD_CO_OPT_OPTIONPR_RESULT,V2RETAIL.AKS_GOLD.GLD_CO_OPT_PR_RESULT',
  // Option FABRIC (MVGR1) PR: its own two result tables (no BATTA save) — akash/optPr.js.
  coOptPrMvgr:   'V2RETAIL.AKS_GOLD.GLD_CO_OPT_OPTIONS_RESULT_MVGR,V2RETAIL.AKS_GOLD.GLD_CO_OPT_OPTIONPR_RESULT_MVGR',
  // Option VENDOR PR: same shape as the Fabric one, over the _VND result tables.
  coOptPrVnd:    'V2RETAIL.AKS_GOLD.GLD_CO_OPT_OPTIONS_RESULT_VND,V2RETAIL.AKS_GOLD.GLD_CO_OPT_OPTIONPR_RESULT_VND',
};

export const AKS_RESET_ACK = 'DELETE ALL ROWS';

/**
 * Body for a mirrored reset.
 * @param target  one of AKS_RESET_TARGET
 * @param scope   optional {COL: value} to delete only part of the table. Omit
 *                for a full wipe, which additionally sends the acknowledgement.
 */
export const aksResetBody = (target, scope) =>
  (scope && Object.keys(scope).length
    ? { confirm: target, scope }
    : { confirm: target, all: true, acknowledge: AKS_RESET_ACK });

/**
 * Turn a compute engine's `{ ok:false, error }` into a thrown Error.
 *
 * THE BUG THIS CLOSES, on BOTH databases. Every Transfer In / Purchase Plan
 * execute route forwards the Python engine's body and answers HTTP 200 whenever
 * the engine answered 200 — and the engines return `{ok:false, error:"No store
 * × category combos found"}` with a 200 for a filter that matches nothing
 * (aks_transfer_in.py, and transfer_in.py identically). The pages then read
 * `r.data.rows.toLocaleString()`, `rows` is undefined, and the user is shown a
 * TypeError instead of the engine's perfectly clear sentence.
 *
 * Measured: POST /aks-trfin/execute with stCd='__NO_SUCH_STORE__' answers
 * HTTP 200 {"ok":false,"error":"No store × category combos found"}.
 *
 * Calling this immediately after an execute routes that message into the page's
 * existing `catch`, which already renders `err.message`. It is a no-op whenever
 * `ok` is absent or true, so the MSSQL path is unchanged for every successful
 * run and strictly better for a failing one.
 */
export function assertEngineOk(res, what = 'The compute engine') {
  const d = (res && res.data) || {};
  if (d.ok === false) {
    const err = new Error(d.error || `${what} reported a failure with no message.`);
    err.engineResult = d;
    throw err;
  }
  return d;
}

/** What the confirmation dialog should say on the mirror, in addition to the live text. */
export const AKS_RESET_NOTE =
  'On the Snowflake mirror this sends an explicit confirmation payload naming the exact '
  + 'table, and the row counts before and after are returned. Snowflake Time Travel retains '
  + 'the deleted rows for the schema retention window.';

/**
 * Transfer In (weekly): reference grids, upload, GOLD sync AND the compute.
 *
 * `executeTrfPlan` used to be absent because /execute answered 501. It now
 * reaches ml-engine /aks/compute/transfer-in (aks_transfer_in.py, reads
 * AKS_SILVER, writes AKS_GOLD.TRF_IN_PLAN) through a base that appends and
 * re-asserts the /aks segment server-side, so this cannot become a SQL Server
 * call by editing an env var.
 *
 * `exportTrfPivot` is STILL absent, and that is not an oversight: the pivot is
 * built by ml-engine /export/pivot, which reads SQL Server and has no /aks twin.
 * `exportTrfCsv` covers the same rows from AKS_GOLD, so the page swaps the
 * button rather than losing the capability.
 */
export function trfInApi(variant, mssql) {
  if (!isAks(variant)) return mssql;                 // ── THE DEFAULT PATH ──
  const http = akasApi(variant, 'trfin');
  const pp   = akasApi(variant, 'pp');

  return {
    variant: 'aks',
    getTrfRefTable:    (table, params)      => http.get(`/ref/${table}`, { params }),
    getTrfRefDistinct: (table, col, search) => http.get(`/ref/${table}/distinct`, { params: { col, search } }),
    getTrfStores:      ()                   => http.get('/stores'),
    getTrfRdcs:        ()                   => http.get('/rdcs'),
    syncTrfTable:      (table)              => http.post(`/sync/${table}`),
    getSyncStatus:     (jobId)              => http.get(`/sync-status/${jobId}`),
    // Additive: the mirror publishes which V2RETAIL.GOLD sources actually exist.
    // 17 of 20 do not, so this is what lets the page disable a Sync button that
    // would otherwise fail — the live page has no equivalent and just errors.
    getSyncList:       ()                   => http.get('/sync-list'),

    /* { <tableSlug>: { at, file, via, rows, by } } from AKS_OPS.PROMOTE_LOG, one
       request for the page. No weekly TRF table has an UPDATED_AT column, so the log
       is the only place a "last loaded" answer exists, and being promote-based it
       covers this page's Sync buttons too. AKS-only. */
    getTrfLastLoad:    ()                   => http.get('/last-load'),

    /* The two view-only Quantity Data datasets (Display Qty, Store Stock) are
       SNAPSHOTS rebuilt by a Snowflake proc, so their panels carry a Re-run
       button. `getTrfDerived` answers for ANY slug — refreshable:false for the
       views (Sale Qty, Revised Disp Qty), which follow their sources on their
       own — so the page asks rather than hard-codes which ones have a button.

       A 1 h timeout: the Display Qty rebuild reads every ACCEPTED Fixture Core
       run and re-inserts ~190 K rows, so it is not an interactive-length call.
       And note the refresh can answer HTTP 200 with ok:false — a proc that
       REFUSES (no closing snapshot / no accepted Space Plan run) is neither an
       error nor a success, so the caller must check `ok`, not just the status. */
    getTrfDerived:     (slug)               => http.get(`/derived/${slug}`),
    refreshTrfDerived: (slug, args)         => http.post(`/derived/${slug}/refresh`, args || {}, { timeout: 3_600_000 }),

    uploadTrfTable: (table, file, onProgress, mode = 'replace') => {
      const fd = new FormData();
      fd.append('file', file);
      fd.append('mode', mode);
      return http.post(`/upload/${table}`, fd, {
        headers: { 'Content-Type': 'multipart/form-data' },
        timeout: 1_800_000,
        onUploadProgress: e => onProgress && e.total && onProgress(Math.round((e.loaded * 100) / e.total)),
      });
    },

    /* ── PLAN MANAGEMENT ────────────────────────────────────────────────── */
    getTrfWeeks:         ()               => http.get('/weeks'),
    getTrfWeeksLive:     ()               => http.get('/weeks-live', { timeout: 60_000 }),
    getTrfOutputDistinct: (p)             => http.get('/output-distinct', { params: p, timeout: 30_000 }),
    getTrfMajCats:       ()               => http.get('/majcats'),
    getLiveStatus:       ()               => http.get('/live-status'),
    // Run monitor detail ("Show recent runs"): weekly TRF IN / Purchase Plan jobs.
    getTrfRunHistory:    (p)              => http.get('/run-history', { params: p }),
    getTrfOutput:        (params)         => http.get('/output', { params, timeout: 30_000 }),
    getTrfOutputFilters: ()               => http.get('/output-filters'),
    exportTrfCsv:        (params, signal) => http.get('/export-csv',
      { params, responseType: 'blob', signal, timeout: 600_000 }),

    // Compute — Snowflake engines. `execute-engine` is additive and answers
    // "which database will this write?" without running anything.
    // 1 h, matching executeFullRun and the proxy budget in routes/akash/transferIn.js.
    // 10 min was SHORTER THAN THE RUN: all stores over W01-W53 is 666 x 383 x 53 =
    // 13,519,134 rows, measured at 869 s on 2026-08-24. Axios would abort the
    // request at 600 s while the engine kept going and wrote AKS_GOLD correctly —
    // the same "it says it failed but it worked" that the 300 s fetch floor caused
    // one layer down. Every timeout on this path must exceed the longest real run.
    executeTrfPlan:      (body)           => http.post('/execute', body, { timeout: 3_600_000 }),
    executeFullRun:      (body)           => http.post('/execute-full', body, { timeout: 3_600_000 }),
    executeSubLevel:     (body)           => http.post('/execute-sublevel', body, { timeout: 3_600_000 }),
    executePurchasePlan: (body)           => pp.post('/execute', body, { timeout: 3_600_000 }),
    getExecuteEngine:    ()               => http.get('/execute-engine'),

    // Sub-level reads (SubLevelPlan.jsx)
    getSubLevelOutput:       (params)      => http.get('/output-sublevel',    { params }),
    getSubLevelPpOutput:     (params)      => http.get('/output-sublevel-pp', { params }),
    getSubLevelOutputStatus: ()            => http.get('/output-status-by-level'),
    getInputStatus:          ()            => http.get('/input-status'),
    exportSubLevelCsv:   (params, signal)  => http.get('/export-sublevel-csv',
      { params, responseType: 'blob', signal, timeout: 600_000 }),
    exportSubLevelPpCsv: (params, signal)  => http.get('/export-sublevel-pp-csv',
      { params, responseType: 'blob', signal, timeout: 600_000 }),

    // Purchase Plan reads (PurchasePlanManagement.jsx)
    getPpRdcs:          ()               => pp.get('/rdcs'),
    getPpOutput:        (params)         => pp.get('/output', { params, timeout: 30_000 }),
    getPpOutputFilters: ()               => pp.get('/output-filters'),
    // Grid value-picker. AKS-only; the SQL Server page leaves it undefined.
    getPpOutputDistinct: (p)             => pp.get('/output-distinct', { params: p, timeout: 30_000 }),
    exportPpCsv:        (params, signal) => pp.get('/export-csv',
      { params, responseType: 'blob', signal, timeout: 600_000 }),
    /* The client's own RDC-WISE-MJ-WK-PR-PO-REPORT sheet, same rows as the CSV above.
       AKS-only: the template route lives on /aks-pp and has no SQL Server twin, so the
       MSSQL variant leaves this undefined and the page hides the Format picker rather
       than offering one that 404s - the same rule exportPpPivot follows below. */
    exportPpFormatted:  (params, signal) => pp.get('/export-formatted',
      { params, responseType: 'blob', signal, timeout: 900_000 }),

    /* The formatted export pours rows into a sheet the BUSINESS owns, so it has to be
       replaceable without a deploy. Download what is live, upload a revision; the very
       next export uses it, because the builder re-reads the file per build with no cache.
       AKS-only, like exportPpFormatted — and for the same reason the page must reach
       these through the A object and NEVER through a top-level import from services/api,
       which has no such export and would blank the entire app. */
    getPpTemplate:      (signal) => pp.get('/template',
      { responseType: 'blob', signal, timeout: 120_000 }),
    getPpTemplateInfo:  () => pp.get('/template/info'),
    /* The two row numbers travel WITH the file: only whoever holds the revised sheet
       knows where its header ended up, and the server validates them against the
       workbook before it replaces anything. */
    uploadPpTemplate:   (file, nameRow, dataRow, signal) => {
      const fd = new FormData();
      fd.append('file', file);
      fd.append('nameRow', String(nameRow));
      fd.append('dataRow', String(dataRow));
      return pp.post('/template', fd, { signal, timeout: 300_000 });
    },

    /* Resets — confirmed payloads, POST not DELETE. See AKS_RESET_NOTE. */
    resetTrfPlan:       (scope) => http.post('/reset',      aksResetBody(AKS_RESET_TARGET.trfWeek, scope)),
    resetPurchasePlan:  (scope) => pp.post('/reset',        aksResetBody(AKS_RESET_TARGET.ppWeek, scope)),
    resetSubLevel:      (scope) => http.post('/reset-sublevel',
      aksResetBody(AKS_RESET_TARGET.trfWeekSub, scope)),
    resetSubLevelByLevel: (level) => http.delete('/reset-sublevel-level',
      { params: { level }, data: { confirm: AKS_RESET_TARGET.trfWeekSub } }),
    /** Row counts + allowed scope columns, WITHOUT deleting anything. */
    describeTrfReset:   () => http.get('/reset'),
    describePpReset:    () => pp.get('/reset'),

    /* NOT MIRRORED — the page must hide these buttons.
       ml-engine /export/pivot reads SQL Server and has no /aks twin. */
    exportTrfPivot:      undefined,
    exportSubLevelPivot: undefined,
    exportPpPivot:       undefined,
    /* The weekly engines are synchronous: POST /execute returns the result, so
       no job id is ever issued and there is nothing to poll. */
    getExecuteStatus:    undefined,
  };
}

/**
 * TRUE on the mirror, where the upload-mode toggle CANNOT be offered.
 *
 * THE DEFECT THIS GUARDS (measured, not theoretical)
 * Both mirrors implement the radio button as:
 *     promote(..., { loadId: mode === 'append' ? null : loadId })
 *   akash/transferIn.js:460 · akash/transferInMonth.js:563
 * and a promote with no LOAD_ID rebuilds Silver from the WHOLE of Bronze,
 * keeping the latest row per business key (build-status lesson 11).
 *
 * Bronze is append-only. So on the mirror "Append" does not mean "add this
 * file's rows to what is there" — it means "rebuild this table from every load
 * ever made against it". Rows that an earlier Replace deliberately dropped are
 * still sitting in Bronze, and an Append RESURRECTS them. The original
 * (transferInPlan.js:245, transferInPlanMonth.js:613/1210) simply INSERTs
 * without truncating and can never do that.
 *
 * Two labels, one control, opposite meanings — and the wrong one silently
 * restores deleted data. Until the backend takes a real append path (promote
 * scoped to this LOAD_ID with the registry mode forced to MERGE), the mirror
 * offers Replace only. Replace is byte-identical on both sides, so nothing is
 * lost by pinning it.
 */
export const aksUploadModeLocked = (variant) => isAks(variant);
export const AKS_UPLOAD_MODE_NOTE =
  'Append is unavailable on the Snowflake mirror: its promote step rebuilds the '
  + 'table from the whole of append-only Bronze, which would resurrect rows an '
  + 'earlier Replace removed. Replace behaves identically on both databases.';

// ════════════════════════════════════════════════════════════════════════════
// P2 SALE PLAN — the read / saved / day-wise page family
// ----------------------------------------------------------------------------
// Same factory guarantee as everything above: the page hands in the api.js
// helpers it already imports as `mssql`, and any variant that is not 'aks' gets
// THAT OBJECT BACK UNCHANGED — the identical function references, not a
// re-implementation. The keys below are deliberately the helpers' OWN api.js
// names so a page's diff is only `getX(...)` → `A.getX(...)`.
//
// THE COMPUTE HELPERS LIVE IN salePlanComputeApi() BELOW, NOT HERE
// They were held out of this factory for a good reason, now fixed. The history
// matters, because the fix is not the obvious one:
//
//   Round 1. akash/salePlan.js posted to `${ML_ENGINE_URL}/compute/month-plan-agg`
//   — the ORIGINAL pyodbc route. Measured: POST /api/aks-saleplan/month-plan-agg
//   → 200 with 185,217,169 bytes of SQL Server data; the weekly twin 384,259,738.
//
//   Round 2. ML_ENGINE() was changed to append /aks. That looked like the fix and
//   was not, because the MONTH engines are SHIMS that fall through:
//       aks_month_plan.py:133   if not A.is_snowflake(req): return MP.month_plan_agg(req)
//   and nothing stamped `aks_target` on the READ proxies. Measured on the running
//   ml-engine, same URL, same body, only the flag differing:
//       POST /aks/compute/month-plan-agg  fy=2025-26  (no flag) → 443 rows
//       POST /aks/compute/month-plan-agg  fy=2025-26  +flag     →   0 rows
//   FY 2025-26 exists only in DEMANFORCASTING; AKS_SILVER holds 2026-27 alone. The
//   unflagged call was reading SQL Server through an /aks URL.
//
//   Round 3 (current). akash/salePlan.js now stamps aks_target on EVERY forward,
//   reads included, and refuses to send at all unless ml-engine's own
//   /openapi.json says the target path is served by a router tagged 'aks-compute'.
//   Re-measured across all 14 compute paths through a recording proxy: 14/14
//   arrived at /aks/compute/* with aks_target=snowflake, 0 elsewhere, and a real
//   save landed 1 row in V2RETAIL.AKS_GOLD.GLD_MONTH_PLAN_RESULT with 0 rows in
//   dbo.MONTH_PLAN_RESULT.
//
// Everything below IS Snowflake-native, verified endpoint by endpoint.
// ════════════════════════════════════════════════════════════════════════════

/**
 * Sale Plan reads, saved results, day-wise and the display-KPI build.
 *
 * @param variant 'mssql' (default, live) or 'aks'
 * @param mssql   the page's own api.js helpers, returned untouched otherwise
 */
const fmtIN = n => Number(n || 0).toLocaleString('en-IN');
const fmtMB = b => `${(Number(b || 0) / 1048576).toFixed(1)} MB`;

/** BACKGROUND DAY-WISE EXPORT (12-Nov-2026) — detail or pivot, CSV or Excel.
 *  One long download request was cut by the proxies in front (502/503) and held
 *  one of the server's 2 export slots for its whole run. Now the server builds
 *  the file as a job: this starts it with the SAME query string the direct
 *  route takes (so every filter, grouping, column and sort carries over), polls
 *  every 2 s, then downloads the finished file.
 *    onProgress(text, info)  a ready-to-show line ("Writing 1,20,000 of
 *                            9,40,000 rows (13%) · 42.0 MB") plus the raw status
 *    signal                  aborting it cancels the job on the server too
 *  Resolves with the download's axios response ({ data: Blob, headers }), the
 *  same shape the direct export returned, so callers need no other change. */
export async function runDayWiseExportJob(http, { type = 'detail', kind, params, signal, onProgress,
  base = '/month-plan-day-wise-export-job' }) {
  const say = (t, info) => { try { onProgress?.(t, info); } catch { /* UI only */ } };
  // `base` = another route on the same job machinery (Month Plan export, 16-Nov-2026);
  // only the Day Wise route takes type/kind.
  const isDw = base === '/month-plan-day-wise-export-job';
  const start = await http.post(base, null,
    { params: { ...(params || {}), ...(isDw ? { type, kind } : {}) }, signal, timeout: 60_000 });
  const id = start.data.job_id;
  const cancel = () => { http.delete(`${base}/${id}`).catch(() => {}); };
  signal?.addEventListener('abort', cancel, { once: true });
  const t0 = Date.now();
  let misses = 0, j = start.data;
  try {
    for (;;) {
      if (j.phase === 'done') break;
      if (j.phase === 'error') {
        const err = new Error([j.error, j.hint].filter(Boolean).join(' ') || 'Export failed');
        err.response = { status: j.http_status || 500, data: { error: j.error, hint: j.hint } };
        throw err;
      }
      if (j.phase === 'cancelled') throw Object.assign(new Error('canceled'), { code: 'ERR_CANCELED' });
      const secs = Math.round((Date.now() - t0) / 1000);
      if (j.phase === 'queued') {
        say(j.queued_ahead
          ? `Waiting in line — ${j.queued_ahead} export(s) ahead of yours… ${secs}s`
          : `Waiting for a free export slot (${j.running_exports} of ${j.max_exports} busy)… ${secs}s`, j);
      } else if (j.phase === 'preparing' || (j.phase === 'writing' && !j.rows)) {
        say(j.phase === 'preparing'
          ? `Preparing… ${secs}s`
          : `Snowflake is running the query${j.total ? ` (${fmtIN(j.total)} rows)` : ''}… ${Math.round(j.timings?.query_s || 0)}s of ${secs}s`, j);
      } else {
        const pct = j.total ? ` (${Math.min(99, Math.floor((j.rows / j.total) * 100))}%)` : '';
        say(`Writing ${fmtIN(j.rows)}${j.total ? ` of ${fmtIN(j.total)}` : ''} rows${pct} · ${fmtMB(j.bytes)} · ${secs}s`, j);
      }
      await new Promise((resolve, reject) => {
        const t = setTimeout(resolve, 2000);
        signal?.addEventListener('abort', () => { clearTimeout(t); reject(Object.assign(new Error('canceled'), { code: 'ERR_CANCELED' })); }, { once: true });
      });
      try {
        j = (await http.get(`${base}/${id}`, { signal, timeout: 30_000 })).data;
        misses = 0;
      } catch (e) {
        if (e?.code === 'ERR_CANCELED' || e?.response?.status === 404) throw e;
        if (++misses >= 15) throw e;   // ~30 s of failed polls
      }
    }
    const total = j.bytes;
    // Where the time went, so a slow export can be told apart: a long queue
    // (other exports), a long query (Snowflake) or a long write / download.
    const tm = j.timings || {};
    const sec = v => (v == null ? '–' : `${Math.round(v)}s`);
    const where = `queue ${sec(tm.queue_s)} · query ${sec(tm.query_s)} · write ${sec(tm.write_s)}`;
    console.info(`[export job ${id}] ${j.type}/${j.kind} ${j.rows} rows, ${fmtMB(total)} · ${where}`);
    say(`File ready (${fmtIN(j.rows)} rows, ${fmtMB(total)} · ${where}) — downloading…`, j);
    const dl0 = Date.now();
    const r = await http.get(`${base}/${id}/download`, {
      responseType: 'blob', signal, timeout: 1_800_000,
      onDownloadProgress: e => {
        const of = e.total || total;
        say(`Downloading ${fmtMB(e.loaded)}${of ? ` of ${fmtMB(of)} (${Math.floor((e.loaded / of) * 100)}%)` : ''} · ${where}`, j);
      },
    });
    console.info(`[export job ${id}] download ${Math.round((Date.now() - dl0) / 1000)}s`);
    return r;
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
}

export function salePlanPageApi(variant, mssql) {
  if (!isAks(variant)) return mssql;                 // ── THE DEFAULT PATH ──
  const http = akasApi(variant, 'saleplan');
  const blob = (params, signal, timeout = 600_000) =>
    ({ params, responseType: 'blob', signal: abortSig(signal), timeout });

  return {
    variant: 'aks',

    // ── Month Plan Saved ──
    getMonthPlanSaveLog:         ()        => http.get('/month-plan-save-log'),
    getMonthPlanResult:          (p)       => http.get('/month-plan-result',            { params: p }),
    getMonthPlanResultAgg:       (p)       => http.get('/month-plan-result-agg',        { params: p }),
    getMonthPlanResultColValues: (p)       => http.get('/month-plan-result-col-values', { params: p }),
    getMonthPlanResultCustom:    (p)       => http.get('/month-plan-result-custom',     { params: p }),
    getMonthPlanResultPivot:     (p)       => http.get('/month-plan-result-pivot',      { params: p }),
    // Background job (a whole approved month is ~3 lakh rows; one long request
    // was cut by the proxies). (params, signal, { onProgress }) -> { data: Blob, headers }.
    getMonthPlanResultExport:       (p, s, o) => runDayWiseExportJob(http, {
      base: '/month-plan-result-export-job', params: p, signal: s, onProgress: o?.onProgress }),
    getMonthPlanResultCustomExport: (p, s) => http.get('/month-plan-result-custom-export', blob(p, s)),
    getMonthPlanResultPivotExport:  (p, s) => http.get('/month-plan-result-pivot-export',  blob(p, s)),
    // confirmApproved: the session is the approved source of a month — the server
    // answers 409 SESSION_APPROVED without it (db-scripts/582).
    deleteMonthPlanSaveLog:     (id, confirmApproved = false)  => http.delete(`/month-plan-save-log/${id}`,
                                  { params: confirmApproved ? { confirm_approved: 1 } : {} }),
    deleteMonthPlanSaveLogBulk: (ids, confirmApproved = false) => http.delete('/month-plan-save-log',
                                  { data: { ids }, params: confirmApproved ? { confirm_approved: 1 } : {} }),
    // What deleting these save-log IDs would touch: approved months + approval history.
    getMonthPlanDeleteImpact:   (ids) => http.get('/month-plan-delete-impact', { params: { ids: ids.join(',') } }),

    // ── Month approval (Snowflake only — db-scripts/360) ──
    // Which saved session is THE plan for a month. Month Plan Saved writes it;
    // Month Plan Live reads it in preference to the newest save. There is no
    // MSSQL twin: the table lives in AKS_OPS and the live module resolves
    // months by save date alone, so salePlanPageApi() leaves these undefined on
    // that variant and the page hides the control rather than calling a route
    // that does not exist.
    getMonthPlanApproval:    (fy)   => http.get('/month-plan-approval', { params: fy ? { fy } : {} }),
    // Approval journal by month across all sessions + current approval per month (db-scripts/582).
    getMonthPlanApprovalHistory: (p = {}) => http.get('/month-plan-approval-history', { params: p }),
    approveMonthPlanMonths:  (body) => http.post('/month-plan-approval', body),
    unapproveMonthPlanMonths:(body) => http.delete('/month-plan-approval', { data: body }),
    // Approve-time contribution vetting (db-scripts/448): plan V/Q at MAJ_CAT
    // grain + saved vetting; save replaces session x months. AKS only.
    getMonthPlanVetCont:     (p)    => http.get('/month-plan-vet-cont', { params: p }),
    // Save reads every store x MAJ CAT of the picked months, balances the month
    // split (RAS) and bulk-loads the STORE rows — give it room.
    saveMonthPlanVetCont:    (body) => http.post('/month-plan-vet-cont', body, { timeout: 600000 }),
    // STORE step: one MAJ_CAT's stores over the picked months (db-scripts/449)
    getMonthPlanVetStores:   (p)    => http.get('/month-plan-vet-cont/stores', { params: p }),
    // many MAJ_CATs in one query (export of all selected, save carry-forward)
    getMonthPlanVetStoresBulk: (body) => http.post('/month-plan-vet-cont/stores-bulk', body, { timeout: 300000 }),
    // Save's RAS month split without saving — the STORE sheet export's REV months.
    getMonthPlanVetSplit: (body) => http.post('/month-plan-vet-cont/split', body, { timeout: 600000 }),
    // Month Plan Live vetting recheck (db-scripts/537, monthPlanVetFlow.js)
    getVetApprovers:  ()     => http.get('/month-plan-vet-flow/approvers'),
    getVetMine:       ()     => http.get('/month-plan-vet-flow/mine'),
    getVetStatus:     (p)    => http.get('/month-plan-vet-flow/status', { params: p }),
    approveVetRound:  (body) => http.post('/month-plan-vet-flow/approve', body),
    // Retail Sale Dashboard: approved plan (default) or one session, + L3M actuals. AKS only.
    getRetailDash:    (p)  => http.get('/month-plan-retail-dash', { params: p, timeout: 300000 }),
    getRetailDashL3m: ()   => http.get('/month-plan-retail-dash-l3m', { timeout: 300000 }),
    getRetailDashL3mStore: () => http.get('/month-plan-retail-dash-l3m-store', { timeout: 300000 }),
    getRetailDashL3mStCat: (cat) => http.get('/month-plan-retail-dash-l3m-stcat', { params: { cat }, timeout: 300000 }),

    // ── Week Plan Saved ──
    // NOTE the asymmetry, preserved from the original rather than tidied: the
    // weekly export is a POST (the column list outgrew a query string) while the
    // monthly one is a GET. The mirror registers BOTH verbs on
    // /week-plan-result-export, so either shape works; the page keeps its own.
    getWeekPlanSaveLog:         ()        => http.get('/week-plan-save-log'),
    getWeekPlanResult:          (p)       => http.get('/week-plan-result',            { params: p }),
    getWeekPlanResultAgg:       (p)       => http.get('/week-plan-result-agg',        { params: p }),
    getWeekPlanResultColValues: (p)       => http.get('/week-plan-result-col-values', { params: p }),
    getWeekPlanResultCustom:    (p)       => http.get('/week-plan-result-custom',     { params: p }),
    getWeekPlanResultPivot:     (p)       => http.get('/week-plan-result-pivot',      { params: p }),
    postWeekPlanResultExport:      (d, s) => http.post('/week-plan-result-export', d,
      { responseType: 'blob', signal: s, timeout: 600_000 }),
    getWeekPlanResultCustomExport: (p, s) => http.get('/week-plan-result-custom-export', blob(p, s)),
    getWeekPlanResultPivotExport:  (p, s) => http.get('/week-plan-result-pivot-export',  blob(p, s)),
    deleteWeekPlanSaveLog:     (id)  => http.delete(`/week-plan-save-log/${id}`),
    deleteWeekPlanSaveLogBulk: (ids) => http.delete('/week-plan-save-log', { data: { ids } }),

    // ── Day Wise Contribution ──
    // /day-wise-contribution-generate is a REAL Snowflake compute: it is plain
    // SQL inside akash/salePlan.js (a calendar scaffold LEFT JOINed to the day
    // reference fact), not an ml-engine proxy. That is why this page can be
    // switched on while the Python engines are still unported.
    getDayWiseContribution:         (p)    => http.get('/day-wise-contribution',           { params: p }),
    getDayWiseContributionDistinct: (p)    => http.get('/day-wise-contribution/distinct',  { params: p }),
    // Pivot — months across the top, + its .xlsx (mirror only).
    getDayWiseContributionPivotMeta: (p)   => http.get('/day-wise-contribution/pivot-meta', { params: p, timeout: 120_000 }),
    getDayWiseContributionPivot:     (p)   => http.get('/day-wise-contribution/pivot', { params: p, timeout: 600_000 }),
    exportDayWiseContributionPivot:  (p)   => http.get('/day-wise-contribution/pivot-export',
      { params: p, responseType: 'blob', timeout: 600_000 }),
    // Background job (20-Nov-2026): one FY runs past Cloudflare's 100 s limit and
    // came back 524. Starts the job, polls every 5 s, resolves with { data } like
    // the old synchronous call, so the page is unchanged.
    generateDayWiseContribution: async (b) => {
      const start = await http.post('/day-wise-contribution-generate', { ...b, async: true }, { timeout: 60_000 });
      const id = start?.data?.job_id;
      if (!id) return start;                       // server without background mode answered directly
      const deadline = Date.now() + 3 * 60 * 60 * 1000;
      let misses = 0;
      while (Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 5000));
        let j;
        try {
          j = (await http.get(`/day-wise-contribution-generate-job/${id}`, { timeout: 30_000 })).data;
          misses = 0;
        } catch (e) {
          if (e?.response?.status === 404) throw e;  // job lost (service restarted)
          if (++misses >= 24) throw e;              // two minutes of failed polls
          continue;                                 // transient blip (502/504/524) — keep polling
        }
        if (j.status === 'done') return { data: j.result };
        if (j.status === 'error') {
          const err = new Error(j.error || 'Generate failed');
          err.response = { status: j.http_status || 500, data: { error: j.error } };
          throw err;
        }
      }
      throw new Error('Generate is still running after 3 hours — reload the grid to check.');
    },
    exportDayWiseContribution:    (p, s)   => http.get('/day-wise-contribution-export',     blob(p, s)),
    exportDayWiseContributionCsv: (p, s)   => http.get('/day-wise-contribution-export-csv', blob(p, s, 1_800_000)),
    getDayRefFys:   () => http.get('/day-ref-fys'),
    // The sessions the DAY-WISE table actually holds, with their real row count,
    // their months in fiscal order and how many rows carry a value. NOT the
    // month-plan save log, which both hides day-wise sessions and lists ones
    // that have no day-wise rows - see the route's header in akash/salePlan.js.
    getMonthPlanDayWiseSessions: (p) => http.get('/month-plan-day-wise-sessions', { params: p }),
    getMasterLists: () => http.get('/master-lists'),

    // ── Day Wise Plan (month plan distributed into days) ──
    // /month-plan-day-wise-generate is likewise pure Snowflake SQL, scoped to a
    // saved month-plan session. With no saved session it answers a clean
    // 404 "Saved session not found" — honest, and exactly what the live route does.
    getMonthPlanDayWise:          (p) => http.get('/month-plan-day-wise',            { params: p }),
    getMonthPlanDayWiseAgg:       (p) => http.get('/month-plan-day-wise-agg',        { params: p }),
    getMonthPlanDayWiseColValues: (p) => http.get('/month-plan-day-wise-col-values', { params: p }),
    // Every value the six scope filters can offer, for a whole span, in one
    // call — see the route's header. AKS-only, like getMonthPlanDayWiseSessions:
    // absent from MSSQL_API, so the SQL Server page never reaches for it.
    getMonthPlanDayWiseDims:      (p) => http.get('/month-plan-day-wise-dims',       { params: p }),
    // The grid rolled up to ?group_cols — Day Wise Plan Live's Group by. AKS-only
    // for the same reason as the two above (and because the roll-up can group by
    // STATE / Store Rev Status / LYSP Date, which only this side derives), so the
    // SQL Server page simply never shows the control.
    getMonthPlanDayWiseGrouped:   (p) => http.get('/month-plan-day-wise-grouped',    { params: p }),
    // By Store / By Seg / Custom as .xlsx, a subtotal per level (03-Nov-2026)
    getMonthPlanDayWiseLevelExport: (p) => http.get('/month-plan-day-wise-level-export',
      { params: p, responseType: 'blob', timeout: 1_800_000 }),
    getMonthPlanDayWiseCustom:    (p) => http.get('/month-plan-day-wise-custom',     { params: p }),

    // ── Week Wise Plan (the day-wise plan summed to fiscal weeks) ──
    // GLD_MONTH_PLAN_WEEK_WISE, db-scripts/390. AKS-ONLY and not a port: there is
    // no dbo.MONTH_PLAN_WEEK_WISE to mirror, and the MSSQL side has no such page.
    // NOT the Weekly Plan module above — that engine computes its own plan from
    // weekly reference data and writes WEEK_PLAN_RESULT.
    // The APPROVED month plan as generate scopes — what Day Wise Plan Live
    // distributes. AKS-only: the approval table lives in AKS_OPS.
    getMonthPlanApprovedGroups:    ()     => http.get('/month-plan-approved-groups'),
    getMonthPlanWeekWiseSessions:  ()     => http.get('/month-plan-week-wise-sessions'),
    getMonthPlanWeekWiseDims:      (p)    => http.get('/month-plan-week-wise-dims',       { params: p }),
    getMonthPlanWeekWise:          (p)    => http.get('/month-plan-week-wise',            { params: p }),
    getMonthPlanWeekWiseGrouped:   (p)    => http.get('/month-plan-week-wise-grouped',    { params: p }),
    getMonthPlanWeekWiseColValues: (p)    => http.get('/month-plan-week-wise-col-values', { params: p }),
    getMonthPlanWeekWiseExport:    (p, s) => http.get('/month-plan-week-wise-export',     blob(p, s)),
    // No row ceiling on the CSV route, so it gets 30 minutes like its day twin.
    getMonthPlanWeekWiseExportCsv: (p, s) => http.get('/month-plan-week-wise-export-csv', blob(p, s, 1_800_000)),
    // The roll-up itself: one day-wise session in, its weeks out. Long, because
    // it reads tens of millions of day rows on the load warehouse.
    // What a roll-up WOULD read: the live day-wise span, resolved server-side.
    getMonthPlanWeekWiseLive:      ()     => http.get('/month-plan-week-wise-live'),
    generateMonthPlanWeekWise:     (b)    => http.post('/month-plan-week-wise-generate', b, { timeout: 1_800_000 }),
    getMonthPlanDayWisePivot:     (p, s) => http.get('/month-plan-day-wise-pivot', { params: p, signal: s }),
    // Runs as a background job: one long request (a FY's months ≈ 10+ min) was
    // cut by Cloudflare / nginx with a 502. Starts the job, polls every 5 s, and
    // resolves with { data } exactly like the old synchronous call did.
    generateMonthPlanDayWise: async (b) => {
      const start = await http.post('/month-plan-day-wise-generate', { ...b, async: true }, { timeout: 60_000 });
      const id = start?.data?.job_id;
      if (!id) return start;                       // server without background mode answered directly
      const deadline = Date.now() + 3 * 60 * 60 * 1000;
      let misses = 0;
      while (Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 5000));
        let j;
        try {
          j = (await http.get(`/month-plan-day-wise-generate-job/${id}`, { timeout: 30_000 })).data;
          misses = 0;
        } catch (e) {
          if (e?.response?.status === 404) throw e;  // job lost (service restarted)
          if (++misses >= 12) throw e;              // a minute of failed polls
          continue;                                 // transient blip — keep polling
        }
        if (j.status === 'done') return { data: j.result };
        if (j.status === 'error') {
          const err = new Error(j.error || 'Generate failed');
          err.response = { status: j.http_status || 500, data: { error: j.error } };
          throw err;
        }
      }
      throw new Error('Generate is still running after 3 hours — check Day Wise Saved Plan.');
    },
    // Day Wise Plan Live only: fills the AVERAGE_ columns (db-scripts/487) for the picked FY|month keys.
    // Column totals under the headers, same params (and filters) as the grid read.
    getMonthPlanDayWiseTotals:    (p, s) => http.get('/month-plan-day-wise-totals', { params: p, signal: s }),
    // Background job (20-Nov-2026): one long request could finish on the server
    // while the page kept spinning. Polls like generateMonthPlanDayWise.
    computeMonthPlanDayWiseLiveAverages: async (b) => {
      const start = await http.post('/month-plan-day-wise-live-averages', { ...b, async: true }, { timeout: 60_000 });
      const id = start?.data?.job_id;
      if (!id) return start;                       // server without background mode answered directly
      const deadline = Date.now() + 3 * 60 * 60 * 1000;
      let misses = 0;
      while (Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 4000));
        let j;
        try {
          j = (await http.get(`/month-plan-day-wise-live-averages-job/${id}`, { timeout: 30_000 })).data;
          misses = 0;
        } catch (e) {
          if (e?.response?.status === 404) throw e;
          if (++misses >= 24) throw e;
          continue;
        }
        if (j.status === 'done') return { data: j.result };
        if (j.status === 'error') {
          const err = new Error(j.error || 'Compute averages failed');
          err.response = { status: j.http_status || 500, data: { error: j.error } };
          throw err;
        }
      }
      throw new Error('Compute averages is still running after 3 hours — reload Day Wise Plan Live to check.');
    },
    // Day Wise Saved Plan: put a session's day rows live for months / take months out of Live.
    // The copy re-averages the months, so it gets the long timeout too.
    approveMonthPlanDayWiseLive:   (b) => http.post('/month-plan-day-wise-live-approve', b, { timeout: 1_800_000 }),
    unapproveMonthPlanDayWiseLive: (b) => http.delete('/month-plan-day-wise-live-approve', { data: b }),
    // Background jobs (runDayWiseExportJob): (params, signal, { onProgress }) -> { data: Blob, headers }.
    getMonthPlanDayWiseExport:       (p, s, o) => runDayWiseExportJob(http, { kind: 'xlsx', params: p, signal: s, onProgress: o?.onProgress }),
    // No row ceiling (the .xlsx route refuses past Excel's sheet limit), so it gets
    // 30 minutes rather than the blob() default of 10.
    getMonthPlanDayWiseExportCsv:    (p, s, o) => runDayWiseExportJob(http, { kind: 'csv', params: p, signal: s, onProgress: o?.onProgress }),
    getMonthPlanDayWiseCustomExport: (p, s) => http.get('/month-plan-day-wise-custom-export', blob(p, s)),
    // Background jobs too, same (params, signal, { onProgress }) shape.
    getMonthPlanDayWisePivotExport:  (p, s, o) => runDayWiseExportJob(http, { type: 'pivot', kind: 'xlsx', params: p, signal: s, onProgress: o?.onProgress }),
    // The same pivot as CSV (23-Oct-2026): no zip, no styles — for pivots too big for a quick .xlsx.
    getMonthPlanDayWisePivotExportCsv: (p, s, o) => runDayWiseExportJob(http, { type: 'pivot', kind: 'csv', params: p, signal: s, onProgress: o?.onProgress }),

    // ── Dynamic Sale Plan ──
    getDynamicSalePlanAgg:    (p)    => http.get('/dynamic-sale-plan-agg',    { params: p }),
    getDynamicSalePlanExport: (p, s) => http.get('/dynamic-sale-plan-export', blob(p, s)),

    // ── Weekly Display Plan ──
    // week-display-kpi-build is a compute that WRITES, but it is written in
    // Snowflake SQL inside akash/salePlan.js (DELETE the target week, then one
    // INSERT…SELECT per KPI over SLV_FCT_WK_REF, then an assertKey). No
    // ml-engine involvement, so it does not fall under the unported-engine rule.
    getWeeks:             ()  => http.get('/weeks'),
    buildWeekDisplayKpi:  (d) => http.post('/week-display-kpi-build', d, { timeout: 600_000 }),
  };
}

/**
 * Ask the mirror whether ITS write guard is in place.
 *
 * A page cannot tell a fixed planning-service from a stale one by looking at
 * the data: the stale build answers HTTP 200 with SQL Server numbers. Measured
 * while the fix was written but the service had not been restarted:
 *
 *   POST :3001/api/aks-saleplan/month-plan-agg  fy=2025-26 → 200, 443 rows
 *   POST (same code + the fix)                  fy=2025-26 → 200,   0 rows
 *
 * FY 2025-26 exists only in DEMANFORCASTING. So the two Explorers call this
 * before they will compute, and refuse when it 404s (route absent = stale
 * process) or reports ok:false. Never called for variant 'mssql'.
 *
 * @returns {Promise<{ok:boolean, reason?:string, data?:object}>} never throws
 */
export async function getComputeGuard(variant) {
  if (!isAks(variant)) return { ok: true };
  try {
    const { data } = await akasApi(variant, 'saleplan').get('/compute-guard');
    return data && data.ok
      ? { ok: true, data }
      : { ok: false, data, reason: 'The mirror reports its compute guard is INCOMPLETE.' };
  } catch (err) {
    const status = err?.response?.status;
    if (status === 404) {
      return { ok: false, notDeployed: true, reason:
        'planning-service is running a build from BEFORE the compute fix (GET /compute-guard '
        + 'is not registered). That build forwards this page\'s compute to the original '
        + 'pyodbc engine, so it would answer 200 with SQL Server data. It needs a restart.' };
    }
    return { ok: false, reason: `Could not verify the compute guard (${status || err?.message || 'network error'}).` };
  }
}

/**
 * Week / Month Plan Explorer — the COMPUTE half.
 *
 * Kept separate from salePlanPageApi() on purpose: these are the only helpers
 * that reach ml-engine rather than a Snowflake query inside Node, so the two
 * risk classes stay visibly apart. Everything here lands on
 * /api/aks-saleplan/*, which the three locks in akash/salePlan.js hold to
 * /aks/compute/* with aks_target stamped.
 *
 * Timeouts mirror api.js exactly (1800000 / 120000 / 60000 / 600000).
 *
 * @param variant 'mssql' (default, live) or 'aks'
 * @param mssql   the page's existing api.js helpers, returned untouched otherwise
 */
export function salePlanComputeApi(variant, mssql) {
  if (!isAks(variant)) return mssql;                 // ── THE DEFAULT PATH ──
  const http = akasApi(variant, 'saleplan');
  return {
    variant: 'aks',

    // ── shared pickers ──
    getMasterLists:        ()   => http.get('/master-lists'),
    getSalePlanAlgoParams: ()   => http.get('/algo-params'),

    // ── monthly ──
    getMonthPlanAllMonths:  ()  => http.get('/month-plan-all-months'),
    getMonthPlanRefConfig:  ()  => http.get('/month-plan-ref-config'),
    postMonthPlanExport:    (d, s) => http.post('/month-plan-export', d, { responseType: 'blob', signal: s }),
    postMonthPlanExportRows:(d, s) => http.post('/month-plan-export-rows', d, { responseType: 'blob', signal: s, timeout: 600000 }),
    postMonthPlanSave:      (d) => http.post('/month-plan-save',          d, { timeout: 1800000 }),
    postMonthPlanSaveRows:  (d) => http.post('/month-plan-save-rows',     d, { timeout: 1800000 }),
    postMonthPlanStage:     (d) => http.post('/month-plan-stage',         d, { timeout: 1800000 }),
    postMonthPlanStageFromDb:(d)=> http.post('/month-plan-stage-from-db', d, { timeout: 120000 }),
    postMonthPlanCommit:    (d) => http.post('/month-plan-commit',        d, { timeout: 60000 }),
    // Server-side generation. This is the ONLY path that can save a full-scope
    // monthly plan on the mirror: one plan month is 666 stores x 443 categories
    // = 295,038 rows, whose save-rows body measures 180 MB, and dfs.v2retail.net
    // sits behind Cloudflare (100 MB request-body cap) — so the browser's own
    // save POST is dropped before it reaches the origin and axios reports a bare
    // "Network Error". The job keeps every row inside the LAN: planning-service
    // streams the compute from ml-engine over localhost and saves month by month.
    // Measured end to end on 2026-08-13: 443 rows computed, 443 saved, done.
    postMonthPlanGenerateJob:(d)=> http.post('/month-plan-generate-job',  d),
    getMonthPlanJob:        (id)=> http.get(`/month-plan-job/${id}`,      { timeout: 60000 }),
    cancelMonthPlanJob:     (id)=> http.post(`/jobs/month_plan/${id}/cancel`, {}, { timeout: 60000 }),
    updateMonthPlanSessionEnd: (sessionId, genEnd) =>
      http.put(`/month-plan-session-end/${sessionId}`, { gen_end: genEnd }),

    // ── weekly ──
    getWeekPlanAllWeeks:    ()  => http.get('/week-plan-all-weeks'),
    getWeekPlanRefConfig:   ()  => http.get('/week-plan-ref-config'),
    postWeekPlanExport:     (d, s) => http.post('/week-plan-export', d, { responseType: 'blob', signal: s }),
    postWeekPlanExportRows: (d, s) => http.post('/week-plan-export-rows', d, { responseType: 'blob', signal: s, timeout: 600000 }),
    postWeekPlanSave:       (d) => http.post('/week-plan-save',          d, { timeout: 1800000 }),
    postWeekPlanSaveRows:   (d) => http.post('/week-plan-save-rows',     d, { timeout: 1800000 }),
    postWeekPlanStage:      (d) => http.post('/week-plan-stage',         d, { timeout: 1800000 }),
    postWeekPlanStageFromDb:(d) => http.post('/week-plan-stage-from-db', d, { timeout: 120000 }),
    postWeekPlanCommit:     (d) => http.post('/week-plan-commit',        d, { timeout: 60000 }),
    updateWeekPlanSessionEnd: (sessionId, body) =>
      http.put(`/week-plan-session-end/${sessionId}`, body),
  };
}

/**
 * OPT PR — the saved-results read path.
 *
 * The mirror's OPT PR router lives on its OWN prefix (/api/aks-opt-pr) whereas
 * the live endpoints are inside saleplan.js (/api/saleplan/opt-pr-*). The path
 * SEGMENTS are identical, so only the base differs — which is exactly what
 * apiBase(variant,'optpr') encodes.
 */
export function optPrApi(variant, mssql) {
  if (!isAks(variant)) return mssql;                 // ── THE DEFAULT PATH ──
  const http = akasApi(variant, 'optpr');
  return {
    variant: 'aks',
    getOptPrSaveLog:      ()     => http.get('/opt-pr-save-log'),
    getOptPrResultMonths: ()     => http.get('/opt-pr-result-months'),
    getOptPrResultAgg:    (p)    => http.get('/opt-pr-result-agg',    { params: p }),
    getOptPrResultDetail: (p)    => http.get('/opt-pr-result-detail', { params: p }),
    getOptPrResultExport: (p, s) => http.get('/opt-pr-result-export',
      { params: p, responseType: 'blob', signal: s, timeout: 600_000 }),

    // ── The COMPUTE path (OPT PR Calc) ──
    // POST /opt-pr-run executes the translated 372-line CTE as SEVEN MATERIALISED
    // tiers (routes/akash/optPr.js runStaged). Measured on AKS_WH_L: ~21 s for one
    // month x one major category, 2,624 rows. A full unfiltered month is hours, so
    // the timeout below is generous and the page refuses to run unfiltered — see
    // OptPrCalc's aksScopeRequired guard. The monolithic single-CTE form times out
    // (Snowflake inlines CTE expressions rather than spooling: seven tiers each
    // referenced 2-3x is 2^7 copies). Do not "simplify" it back.
    getOptPrColumns:      ()     => http.get('/opt-pr-columns'),
    getOptPrMonths:       ()     => http.get('/opt-pr-months'),
    getOptPrRngSegs:      ()     => http.get('/opt-pr-rng-segs'),
    getOptPrInputCounts:  ()     => http.get('/opt-pr-input-counts'),
    getOptPrPreflight:    ()     => http.get('/preflight'),
    getOptPrSummary:      (b)    => http.post('/opt-pr-summary', b, { timeout: 900_000 }),
    runOptPr:             (b)    => http.post('/opt-pr-run',     b, { timeout: 900_000 }),
    exportOptPr:          (b, s) => http.post('/opt-pr-export',     b, { responseType: 'blob', signal: s, timeout: 1_800_000 }),
    exportOptPrRaw:       (b, s) => http.post('/opt-pr-export-raw', b, { responseType: 'blob', signal: s, timeout: 1_800_000 }),
    saveOptPr:            (b, s) => http.post('/opt-pr-save',       b, { signal: s, timeout: 1_800_000 }),

    // Network import reads a \\mis share into SQL Server. It answers 501 on the
    // mirror, and the Calc page hides the button rather than offering a control
    // that cannot work — see AKS_OPTPR_NETWORK_IMPORT_NOTE.
    startOptPrNetworkImport:       () => http.post('/opt-pr/import-network', {}),
    getOptPrNetworkImportProgress: () =>
      Promise.reject(new Error('Network import is not available on the Snowflake mirror.')),
  };
}

/** Shown next to the hidden network-import control on the mirror. */
export const AKS_OPTPR_NETWORK_IMPORT_NOTE =
  'Network import (\\\\mis share → SQL Server) is not available on the Snowflake mirror. '
  + 'Every OPT PR input arrives through its own upload page.';

/**
 * OPT PR — the INPUT TABLES: table list, grids, exports and uploads.
 *
 * These are the 46 routes that used to 404. On SQL Server they live in
 * upload.js under /api/upload/opt-pr/*; on the mirror they are registered by
 * routes/akash/optPr.js on OPT PR's own router, so the path SEGMENTS are
 * identical and only the base differs. That is why `optprUpload` for variant
 * 'aks' points at /api/aks-opt-pr and NOT at /api/aks-upload: the latter is
 * masterData.js, which owns the 15 master tables and has never had an
 * /opt-pr/* route. Probing both prefixes therefore produced two 404s that
 * looked like a prefix bug and were an absent implementation.
 *
 * UPLOAD SEMANTICS, stated because they are not identical:
 * aksRegistry.optpr declares every OPT PR input MODE.REPLACE_ALL while every
 * live uploader is a MERGE. The mirror's routes reconcile this by carrying
 * untouched Silver rows forward before the promote, so the DEFAULT (`upsert`)
 * lands exactly what SQL Server lands. `mode: 'replace'` is the only mode in
 * which rows disappear, and only the GRT Considerations page offers it.
 */
export function optPrInputApi(variant, mssql) {
  if (!isAks(variant)) return mssql;                 // ── THE DEFAULT PATH ──
  const http = akasApi(variant, 'optprUpload');
  const blob = (params, signal) =>
    ({ params, responseType: 'blob', signal: abortSig(signal), timeout: 600_000 });
  const post = (slug, file, onProgress, extra) => {
    const fd = new FormData();
    fd.append('file', file);
    for (const [k, v] of Object.entries(extra || {})) fd.append(k, v);
    return http.post(`/opt-pr/${slug}`, fd, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 1_800_000,
      onUploadProgress: e =>
        onProgress && e.total && onProgress(Math.round((e.loaded * 100) / e.total)),
    });
  };
  // Store-stock refresh from the Sub-Stock (SEG) snapshot. Same path as the live route
  // (upload.js), and for variant 'aks' optprUpload resolves to /api/aks-opt-pr, which is
  // where the mirror registers it — so the page's Sync button needs no per-variant branch.
  const syncStStk = () => http.post('/opt-pr/st-stk/sync', {}, { timeout: 600_000 });
  const grid     = (slug) => (params)         => http.get(`/opt-pr/${slug}`, { params });
  const xport    = (slug) => (params, signal) => http.get(`/opt-pr/${slug}-export`, blob(params, signal));
  const progress = (slug) => (jobId)          => http.get(`/opt-pr/${slug}/progress/${jobId}`);

  return {
    variant: 'aks',
    getOptPrTableList: () => http.get('/opt-pr-table-list'),

    /* { <slug|id>: { at, file, via, rows, by } } from AKS_OPS.PROMOTE_LOG — one request
       for the page's "Last loaded …" line. Keyed by BOTH the route slug (dc-grt-stk) and
       the input id (dc_grt_stk), so a page can look itself up either way. AKS-only. */
    getOptPrLastLoad: () => http.get('/last-load'),

    getOptPrDcGrtStk:       grid('dc-grt-stk'),
    exportOptPrDcGrtStk:    xport('dc-grt-stk'),
    uploadOptPrDcGrtStk:    (f, p) => post('dc-grt-stk', f, p),

    getOptPrGrtConsPct:     grid('grt-cons-pct'),
    exportOptPrGrtConsPct:  xport('grt-cons-pct'),
    uploadOptPrGrtConsPct:  (f, p) => post('grt-cons-pct', f, p),

    getOptPrGrtConsideration:    grid('grt-consideration'),
    exportOptPrGrtConsideration: xport('grt-consideration'),
    uploadOptPrGrtConsideration: (f, p, mode = 'upsert') => post('grt-consideration', f, p, { mode }),

    getOptPrStoreMonthDisp:         grid('store-month-disp'),
    exportOptPrStoreMonthDisp:      xport('store-month-disp'),
    uploadOptPrStoreMonthDisp:      (f, p) => post('store-month-disp', f, p),
    getOptPrStoreMonthDispProgress: progress('store-month-disp'),

    getOptPrStoreMonthSale:         grid('store-month-sale'),
    exportOptPrStoreMonthSale:      xport('store-month-sale'),
    uploadOptPrStoreMonthSale:      (f, p) => post('store-month-sale', f, p),
    getOptPrStoreMonthSaleProgress: progress('store-month-sale'),

    getOptPrStStk:          grid('st-stk'),
    exportOptPrStStk:       xport('st-stk'),
    uploadOptPrStStk:       (f, p) => post('st-stk', f, p),
    syncOptPrStStk:         syncStStk,
    getOptPrStStkProgress:  progress('st-stk'),

    getOptPrStoreWeekDisp:         grid('store-week-disp'),
    exportOptPrStoreWeekDisp:      xport('store-week-disp'),
    uploadOptPrStoreWeekDisp:      (f, p) => post('store-week-disp', f, p),
    getOptPrStoreWeekDispProgress: progress('store-week-disp'),

    getOptPrStoreWeekSale:         grid('store-week-sale'),
    exportOptPrStoreWeekSale:      xport('store-week-sale'),
    uploadOptPrStoreWeekSale:      (f, p) => post('store-week-sale', f, p),
    getOptPrStoreWeekSaleProgress: progress('store-week-sale'),

    getOptPrAccDensity:         grid('acc-density'),
    exportOptPrAccDensity:      xport('acc-density'),
    uploadOptPrAccDensity:      (f, p) => post('acc-density', f, p),
    getOptPrAccDensityProgress: progress('acc-density'),

    getOptPrMajSegPr:         grid('maj-seg-pr'),
    exportOptPrMajSegPr:      xport('maj-seg-pr'),
    uploadOptPrMajSegPr:      (f, p) => post('maj-seg-pr', f, p),
    getOptPrMajSegPrProgress: progress('maj-seg-pr'),
  };
}

/**
 * CO Option PR (the Option PR page).
 *
 * BOTH paths are now live on Snowflake. The read path always was
 * (/co-opt-pr-columns, -rdcs, -maj-cats, -saved); the COMPUTE landed with the
 * Stage-2 port in routes/akash/optPr.js — the four CO views (majcat / options /
 * optionpr / batta) are computed from AKS_SILVER and written to AKS_GOLD, and
 * nothing round-trips to SQL Server.
 *
 * WHAT IS STILL OUTSTANDING, AND WHY THE PAGE SAYS SO
 * Stage 1 carries a 481,344-cell parity result against the T-SQL original.
 * Stage 2 does NOT: this port is the first time the two engines can be compared
 * at all, so "the arithmetic was transcribed correctly" is currently a claim, not
 * a measurement. `computeVerified: false` is what puts the advisory banner on the
 * page. Flip it once a side-by-side run against DEMANFORCASTING is recorded —
 * and not before, because a banner nobody reads is exactly how a wrong number
 * gets trusted.
 */
export const AKS_CO_OPTPR_COMPUTE_NOTE =
  'CO Option PR now computes on Snowflake — Run and Save Result write AKS_GOLD, and '
  + 'nothing reads SQL Server. Stage 2 has NOT yet been parity-checked against the '
  + 'T-SQL original, so treat these numbers as provisional and compare a sample '
  + 'before acting on them.';

export function coOptPrApi(variant, mssql, level = 'SEG') {
  if (!isAks(variant)) return mssql;                 // ── THE DEFAULT PATH ──
  const http = akasApi(variant, 'optpr');
  const api = {
    variant: 'aks',
    computePorted: true,
    computeVerified: false,
    getCoOptPrColumns: ()  => http.get('/co-opt-pr-columns'),
    getCoOptPrRdcs:    ()  => http.get('/co-opt-pr-rdcs'),
    getCoOptPrMajCats: ()  => http.get('/co-opt-pr-maj-cats'),
    getCoOptPrSaved:   (p) => http.get('/co-opt-pr-saved', { params: p }),
    getCoOptPrSummary: (p) => http.get('/co-opt-pr-summary', { params: p }),
    getCoOptPrMinQtySummary: (b) => http.post('/co-opt-pr-minqty-summary', b, { timeout: 300000 }),
    getCoOptPrSessions: (p) => http.get('/co-opt-pr-sessions', { params: p }),
    // One execution off OPT PR Saved. The server requires confirm: 'DELETE'.
    deleteCoOptPrRun: (b) => http.post('/co-opt-pr-run-delete', { ...b, confirm: 'DELETE' }, { timeout: 300000 }),
    // Mark one execution as the approved (correct) one, or take that back — aks_opt_pr:approve.
    approveCoOptPrRun:   (b) => http.post('/co-opt-pr-approve', b),
    unapproveCoOptPrRun: (b) => http.post('/co-opt-pr-unapprove', b),
    // OPT PR Live: the approved months, each with the run it comes from.
    getCoOptPrLiveMonths: () => http.get('/co-opt-pr-live-months'),
    // approve / unapprove journal (db-scripts/583); { all: 1 } = the whole journal (Approval history)
    getCoOptPrApprovalLog: (p = {}) => http.get('/co-opt-pr-approval-log', { params: p }),
    getOptPrMonths:    ()  => http.get('/opt-pr-months'),
    getOptPrRngSegs:   ()  => http.get('/opt-pr-rng-segs'),
    runCoOptPr:  (b) => http.post('/co-opt-pr-run',  b),
    saveCoOptPr: (b) => http.post('/co-opt-pr-save', b),
    /* Reset. GET describes it (live row counts) WITHOUT touching anything, so the
       confirm dialog can show what is actually there rather than a guess. POST is the
       reliable verb -- a body on DELETE is legal but not preserved by every proxy, and
       a reset that lost its confirmation would fail closed and merely look broken.
       `scope` accepts MONTH_YEAR / MAJ_CAT / RNG_SEG only: the BATTA table has no
       RDC_CD, and the server refuses a key it cannot honour rather than widening. */
    // Poll while a Run is open. Kept short-timeout and never retried: a poll that
    // outlives its own interval would stack requests behind a busy warehouse.
    getCoOptPrProgress: (token) => http.get('/co-opt-pr-progress', { params: { token }, timeout: 20000 }),
    // The Run history, from AKS_OPS.CO_OPT_PR_RUN_LOG (db-scripts/381) — shared, not
    // per-browser. `view` narrows it to one tab's runs.
    getCoOptPrRuns: (params) => http.get('/co-opt-pr-runs', { params }),
    // Plan Management tab (24-Nov-2026): stop a running Execute, and the XLSX export.
    cancelCoOptPrRun: (token) => http.post('/co-opt-pr-cancel', { run_token: token }),
    exportCoOptPrXlsx: (params, signal) => http.get('/co-opt-pr-saved',
      { params: { ...params, xlsx: '1' }, responseType: 'blob', timeout: 0, signal }),
    getCoOptPrResetInfo: ()      => http.get('/co-opt-pr-reset'),
    resetCoOptPr:        (scope) => http.post('/co-opt-pr-reset', aksResetBody(AKS_RESET_TARGET.coOptPr, scope)),
  };
  if (level === 'SEG') return api;

  /* Option FABRIC (MVGR1) PR / Option VENDOR PR — the SAME endpoints with level=MVGR|VND,
     which makes the server read that sub-level's tables and store into its own _<LEVEL>
     result tables (akash/optPr.js, LEVELS). SEG above is returned untouched. The RNG_SEG
     column carries the sub-value, so only its label changes here; each level's Reset has
     its own path and confirm token. */
  const LV = {
    MVGR: { label: 'Fabric (MVGR1)', reset: '/co-opt-pr-mvgr-reset', target: AKS_RESET_TARGET.coOptPrMvgr },
    VND:  { label: 'Vendor',         reset: '/co-opt-pr-vnd-reset',  target: AKS_RESET_TARGET.coOptPrVnd },
  }[level];
  if (!LV) throw new Error(`coOptPrApi: unknown level "${level}"`);
  const q = (p) => ({ params: { ...(p || {}), level } });
  const b = (x) => ({ ...(x || {}), level });
  const relabel = (r) => {
    const cols = r?.data?.columns || {};
    for (const k of Object.keys(cols)) {
      cols[k] = cols[k].map(c => (c.key === 'RNG_SEG' ? { ...c, label: LV.label } : c));
    }
    return r;
  };
  return {
    ...api,
    level,
    getCoOptPrColumns: ()  => api.getCoOptPrColumns().then(relabel),
    getCoOptPrRdcs:    ()  => http.get('/co-opt-pr-rdcs', q()),
    getCoOptPrMajCats: ()  => http.get('/co-opt-pr-maj-cats', q()),
    getCoOptPrSaved:   (p) => http.get('/co-opt-pr-saved', q(p)),
    getCoOptPrSummary: (p) => http.get('/co-opt-pr-summary', q(p)),
    getCoOptPrMinQtySummary: (x) => http.post('/co-opt-pr-minqty-summary', b(x), { timeout: 300000 }),
    getCoOptPrSessions: (p) => http.get('/co-opt-pr-sessions', q(p)),
    deleteCoOptPrRun: (x) => http.post('/co-opt-pr-run-delete', b({ ...x, confirm: 'DELETE' }), { timeout: 300000 }),
    approveCoOptPrRun:   (x) => http.post('/co-opt-pr-approve', b(x)),
    unapproveCoOptPrRun: (x) => http.post('/co-opt-pr-unapprove', b(x)),
    getCoOptPrLiveMonths: () => http.get('/co-opt-pr-live-months', q()),
    getCoOptPrApprovalLog: (p) => http.get('/co-opt-pr-approval-log', q(p)),
    getOptPrMonths:    ()  => http.get('/opt-pr-months', q()),
    getOptPrRngSegs:   ()  => http.get('/opt-pr-rng-segs', q()),
    // { code: name } for the filter list — only VND has names; others answer {}.
    getOptPrSubNames:  ()  => http.get('/opt-pr-sub-names', q()),
    runCoOptPr:  (x) => http.post('/co-opt-pr-run',  b(x)),
    saveCoOptPr: (x) => http.post('/co-opt-pr-save', b(x)),
    getCoOptPrRuns: (params) => http.get('/co-opt-pr-runs', q(params)),
    getCoOptPrResetInfo: ()      => http.get(LV.reset),
    resetCoOptPr:        (scope) => http.post(LV.reset, aksResetBody(LV.target, scope)),
  };
}

/**
 * Transfer In & Purchase Plan — MONTHLY router (/api/aks-trfin-month).
 *
 * Covers the two Saved Results pages, the Bulk Upload page AND — new — the
 * monthly Plan Management page.
 *
 * WHAT CHANGED, on both of the reasons this factory used to stop short.
 *
 * 1. THE COMPUTE IS PORTED. `execute*` used to be absent because /execute and
 *    /execute-pp answered 501 rather than proxy to ml-engine routes that write
 *    SQL Server. They now reach /aks/compute/transfer-in-month and
 *    /aks/compute/purchase-plan-month (aks_transfer_in_month.py /
 *    aks_purchase_plan_month.py), which read AKS_SILVER and write AKS_GOLD. The
 *    /aks segment is appended and re-asserted server-side, so no env value can
 *    redirect these at DEMANFORCASTING.
 *
 * 2. RESET IS NO LONGER A ONE-CLICK IRREVERSIBLE WIPE. `resetMtfPlan` /
 *    `resetMtfPP` were withheld because they DID work and truncated the only
 *    Snowflake plan output there was — measured the hard way when a probe of
 *    DELETE /api/aks-trfin/reset emptied AKS_GOLD.TRF_IN_PLAN (3,064 rows,
 *    restored from Time Travel). The backend now refuses any reset that does not
 *    name its target and state its intent, defaults to a SCOPED delete, and
 *    reports rows before/after. These helpers send that payload; a bare call
 *    cannot be made by accident from here or by anything else.
 */
export function trfInMonthApi(variant, mssql) {
  if (!isAks(variant)) return mssql;                 // ── THE DEFAULT PATH ──
  const http = akasApi(variant, 'trfinMonth');
  const blob = (params, signal, timeout = 600_000) =>
    ({ params, responseType: 'blob', signal: abortSig(signal), timeout });
  // the same for a POST, whose params travel in the body (the pivot exports)
  const postBlob = (signal, timeout = 600_000) =>
    ({ responseType: 'blob', signal: abortSig(signal), timeout });

  return {
    variant: 'aks',

    // ── Transfer In saved output ──
    /* Algo Config (Monthly ▸ Algo Config). AKS-only: these three have no
       SQL Server twin, because the MSSQL engine's constants are still literals
       in transferInPlanMonth.js. A non-AKS variant returns the mssql object
       above unchanged and simply will not have them — which is why the page
       checks for the function before calling it rather than assuming. */
    getMtfAlgoParams:     ()  => http.get('/algo-params'),
    getMtfAlgoDefaults:   ()  => http.get('/algo-params/defaults'),
    getMtfAlgoLog:        ()  => http.get('/algo-params/log'),
    getMtfAlgoOptions:    ()  => http.get('/algo-params/options'),
    saveMtfAlgoParams:    (d) => http.post('/algo-params', d),

    getMtfOutputYears:    ()  => http.get('/output-years'),
    getMtfOutputAgg:      (p) => http.get('/output-agg',      { params: p, timeout: 30_000 }),
    getMtfOutputCustom:   (p) => http.get('/output-custom',   { params: p, timeout: 30_000 }),
    getMtfOutput:         (p) => http.get('/output',          { params: p, timeout: 30_000 }),
    getMtfOutputFilters:  (p) => http.get('/output-filters',  { params: p }),
    getMtfOutputDistinct: (p) => http.get('/output-distinct', { params: p, timeout: 30_000 }),
    exportMtfXlsx:     (p, s) => http.get('/export-xlsx',     blob(p, s)),
    exportMtfCsv:      (p, s) => http.get('/export-csv',      blob(p, s)),

    /* ── Dynamic group-by (Snowflake only) ──
       AKS-only ON PURPOSE, not by omission. The SQL Server /output-custom has no
       session support, no monthIds and interpolates its filter values, so there
       is nothing to point a shared helper at. The pages read these as
       `undefined` on the mssql variant and hide the Grouped toggle, the same way
       they already hide the session list when getMtfSaveLog is absent.

       60s, not 30s: a GROUP BY over a 2.3M-row snapshot on AKS_WH_XS can queue
       behind whatever else the warehouse is doing. */
    getMtfGroupMeta:  (p) => http.get('/output-group-meta', { params: p, timeout: 30_000 }),
    getMtfGroup:      (p) => http.get('/output-group',      { params: p, timeout: 60_000 }),
    getMtfPPGroup:    (p) => http.get('/output-group-pp',   { params: p, timeout: 60_000 }),
    // Streamed, unpaged, capped server-side — the grouping as a file.
    exportMtfGroupCsv:   (p, sg) => http.get('/output-group-export',    blob(p, sg)),
    exportMtfPPGroupCsv: (p, sg) => http.get('/output-group-pp-export', blob(p, sg)),
    // Pivot: the grouped read with the months across the top, + its .xlsx.
    /* POST, not GET (20-Nov-2026): a filter on hundreds of categories made the URL ~10 KB, and
       with the login token the request passed the 16 KB header limit — an empty HTTP 431,
       "Pivot failed". In the body the size does not matter. The server reads it as the query. */
    getMtfPivot:          (p) => http.post('/output-pivot',    p, { timeout: 120_000 }),
    getMtfPPPivot:        (p) => http.post('/output-pivot-pp', p, { timeout: 120_000 }),
    exportMtfPivotXlsx:   (p, sg) => http.post('/output-pivot-export',    p, postBlob(sg)),
    exportMtfPPPivotXlsx: (p, sg) => http.post('/output-pivot-pp-export', p, postBlob(sg)),
    // The same pivot on the sub-level tabs (?level=SEG|SZ|CLR|…).
    getMtfSubPivot:          (p) => http.post('/output-sublevel-pivot',    p, { timeout: 120_000 }),
    getMtfSubPPPivot:        (p) => http.post('/output-sublevel-pivot-pp', p, { timeout: 120_000 }),
    exportMtfSubPivotXlsx:   (p, sg) => http.post('/output-sublevel-pivot-export',    p, postBlob(sg)),
    exportMtfSubPPPivotXlsx: (p, sg) => http.post('/output-sublevel-pivot-pp-export', p, postBlob(sg)),

    // ── Purchase Plan saved output ──
    getMtfPPOutputYears:    ()  => http.get('/output-pp-years'),
    getMtfPPOutputAgg:      (p) => http.get('/output-pp-agg',      { params: p, timeout: 30_000 }),
    getMtfPPOutputCustom:   (p) => http.get('/output-pp-custom',   { params: p, timeout: 30_000 }),
    getMtfPPOutput:         (p) => http.get('/output-pp',          { params: p, timeout: 30_000 }),
    getMtfPPOutputFilters:  (p) => http.get('/output-pp-filters',  { params: p }),
    getMtfPPOutputDistinct: (p) => http.get('/output-pp-distinct', { params: p, timeout: 30_000 }),
    exportMtfPPXlsx:     (p, s) => http.get('/export-pp-xlsx',     blob(p, s)),
    exportMtfPPCsv:      (p, s) => http.get('/export-pp-csv',      blob(p, s)),
    // Vetting the approved Purchase plan (Live Plan, MAJ CAT): who may, the history, one change.
    getPpVet:  (p) => http.get('/pp-vet', { params: p }),
    getPpVetRows: (p) => http.get('/pp-vet-rows', { params: p, timeout: 60_000 }),
    savePpVet: (b) => http.post('/pp-vet', b),

    // ── Sub-level output (both sides) ──
    getMtfSubOutput:       (p) => http.get('/output-sublevel',              { params: p, timeout: 30_000 }),
    getMtfSubDistinct:     (p) => http.get('/output-sublevel-distinct',     { params: p, timeout: 30_000 }),
    getMtfSubPPOutput:     (p) => http.get('/output-sublevel-pp',           { params: p, timeout: 30_000 }),
    getMtfSubPPDistinct:   (p) => http.get('/output-sublevel-pp-distinct',  { params: p, timeout: 30_000 }),
    getMtfSubOutputStatus: ()  => http.get('/output-status-sublevel-by-level'),
    exportMtfSubCsv:    (p, s) => http.get('/export-sublevel-csv',    blob(p, s)),
    exportMtfSubPpCsv:  (p, s) => http.get('/export-sublevel-pp-csv', blob(p, s)),
    /* XLSX beside the CSV, the same pair the MAJ CAT plan has. AKS-ONLY, and
       the page checks for exactly that: on the mssql variant trfInMonthApi
       hands back the plain api.js object, these two are `undefined`, and the
       sub-level page falls through to the CSV routes it has always used.
       Both honour ?colFilters= and ?cols=, so the file matches the grid. */
    exportMtfSubXlsx:   (p, s) => http.get('/export-sublevel-xlsx',    blob(p, s)),
    exportMtfSubPpXlsx: (p, s) => http.get('/export-sublevel-pp-xlsx', blob(p, s)),

    /* ── DYNAMIC GRID: the monthly plan at ST × MAJ_CAT × <any product-master
       column>. AKS-ONLY, with no `mssql` fallback anywhere in this block —
       aks_dyn_grid_month.py is Snowflake-only and there is no SQL Server twin
       to fall back TO. That is why these live inside the isAks branch: on any
       other variant `trfInMonthApi` returns the plain api.js object and every
       one of these is `undefined`, which is what the page checks before it
       renders the tab at all. A stub that threw would be worse — the tab would
       appear and then fail on click.

       dimCol is passed on EVERY call, reads included. The eight fixed
       sub-levels default a missing `level` to 'SEG'; here 108 dimensions are
       addressed by column name and the route answers 400 rather than guessing. */
    getMtfDynDims:      ()  => http.get('/dyn-dims', { timeout: 30_000 }),
    // The preview scans ~12 months of the day-wise sale fact. It writes nothing,
    // and it is the only thing standing between "plan by colour" and a run that
    // stalls for twenty minutes before refusing.
    previewMtfDyn:      (body) => http.post('/dyn-preview', body, { timeout: 200_000 }),
    executeMtfDyn:      (body) => http.post('/execute-dyn', body, { timeout: 600_000 }),
    getMtfDynJobStatus: (jobId) => http.get(`/execute-dyn-status/${encodeURIComponent(jobId)}`),

    getMtfDynOutput:       (p) => http.get('/output-dyn',            { params: p, timeout: 60_000 }),
    getMtfDynDistinct:     (p) => http.get('/output-dyn-distinct',   { params: p, timeout: 60_000 }),
    getMtfDynPPOutput:     (p) => http.get('/output-dyn-pp',         { params: p, timeout: 60_000 }),
    getMtfDynPPDistinct:   (p) => http.get('/output-dyn-pp-distinct',{ params: p, timeout: 60_000 }),
    getMtfDynFilters:      (p) => http.get('/output-dyn-filters',    { params: p, timeout: 60_000 }),
    getMtfDynOutputStatus: ()  => http.get('/output-status-dyn',     { timeout: 60_000 }),
    getMtfDynAgg:          (p) => http.get('/output-dyn-agg',        { params: p, timeout: 60_000 }),
    getMtfDynPPAgg:        (p) => http.get('/output-dyn-pp-agg',     { params: p, timeout: 60_000 }),
    // The derived mix itself — the page that answers "why did this value get 38%?".
    getMtfDynCont:         (p) => http.get('/output-dyn-cont',       { params: p, timeout: 60_000 }),

    exportMtfDynCsv:     (p, s) => http.get('/export-dyn-csv',      blob(p, s)),
    exportMtfDynPpCsv:   (p, s) => http.get('/export-dyn-pp-csv',   blob(p, s)),
    exportMtfDynContCsv: (p, s) => http.get('/export-dyn-cont-csv', blob(p, s)),

    /* Clearing ONE dimension. Confirmed payload, like every reset on the mirror
       — the token names all three tables because clearing a dimension's plans
       without its mix would strand the audit trail. */
    resetMtfDynDim: (dimCol) => http.delete('/reset-dyn-dim', {
      params: { dimCol },
      data: { confirm: AKS_RESET_TARGET.trfMonthDyn },
    }),
    resetMtfDyn: (scope) => http.post('/reset-dyn',
      aksResetBody(AKS_RESET_TARGET.trfMonthDyn, scope)),

    // ── Bulk Upload: reference grids, writes and job polling ──
    getMtfTableList:    ()                   => http.get('/table-list'),
    getMtfRef:          (table, p)           => http.get(`/ref/${table}`,  { params: p }),
    getMtfLong:         (table, p)           => http.get(`/long/${table}`, { params: p, timeout: 120_000 }),
    getMtfRefDistinct:  (table, col, search, f) => http.get(`/ref/${table}/distinct`,  { params: { col, search, ...(f && Object.keys(f).length ? { filters: JSON.stringify(f) } : {}) } }),
    getMtfLongDistinct: (table, col, search, f) => http.get(`/long/${table}/distinct`, { params: { col, search, ...(f && Object.keys(f).length ? { filters: JSON.stringify(f) } : {}) } }),
    /* Contribution % tables: { groups, off, zero } — how many Store/RDC × Category splits
       the table holds, how many add to neither 100% nor 0%, how many are 0% (switched off). */
    getMtfContCheck: (table) => http.get(`/long/${table}/cont-check`, { timeout: 60_000 }),
    // Pivot over the uploaded long tables (Display Qty / Sale Qty): months across the top + .xlsx.
    getMtfLongPivotMeta:     (table)        => http.get(`/long/${table}/pivot-meta`, { timeout: 60_000 }),
    getMtfLongPivot:         (table, p)     => http.get(`/long/${table}/pivot`, { params: p, timeout: 180_000 }),
    exportMtfLongPivotXlsx:  (table, p, sg) => http.get(`/long/${table}/pivot-export`, blob(p, sg)),
    getMtfLongPivotDistinct: (table, p)     => http.get(`/long/${table}/pivot-distinct`, { params: p, timeout: 60_000 }),
    deleteMtfLongMonth: (table, month)       => http.delete(`/long/${table}`, { params: { month } }),
    truncateMtfTable:   (table)              => http.delete(`/truncate/${table}`),
    // Revised Disp Qty — manual only: pick the capped seasons, then generate.
    getMtfRevisedSeasons:      ()        => http.get('/revised-disp-qty/seasons'),
    generateMtfRevisedDispQty: (seasons) => http.post('/revised-disp-qty/generate', { seasons }, { timeout: 600_000 }),

    /* A quantity table filled straight from its plan, with no spreadsheet in
       between. Two tables have one: `sale_qty` from AKS_GOLD.VW_MONTH_PLAN_LIVE
       and `disp_qty` from AKS_GOLD.VW_SP_INITIAL_DISP_Q.

       AKS-ONLY and correctly so: both sources are Snowflake views with no SQL
       Server object holding a saved plan to fall back to — on any other variant
       these are `undefined`, which is what the panel checks before it renders
       the button at all.

       The load is not quick (millions of rows, all of it server-side in
       Snowflake, plus a Revised Disp Qty recompute), so it gets the same
       10-minute ceiling the exports use rather than the default. */
    previewMtfPlanFetch: (table, p = {})    => http.get(`/plan-fetch/${table}/preview`,
                                                        { params: p, timeout: 120_000 }),
    runMtfPlanFetch:     (table, body = {}) => http.post(`/plan-fetch/${table}`, body,
                                                         { timeout: 600_000 }),
    /* Store Stock / DC Stock from a SAVED Open Stock date (TOTAL column):
       truncates the table, then loads that date. AKS-only, like the plan fetch. */
    getMtfStockFetchDates: (table)       => http.get(`/stock-fetch/${table}/dates`, { timeout: 60_000 }),
    runMtfStockFetch:      (table, date) => http.post(`/stock-fetch/${table}`, { date }, { timeout: 600_000 }),
    getMtfUploadProgress: (jobId)            => http.get(`/upload-progress/${jobId}`),
    generateMtfSegQty:    (body = {})        => http.post('/generate-seg-qty', body),
    getMtfSegGenStatus:   (jobId)            => http.get(`/generate-seg-qty/status/${jobId}`),
    getMtfMonths:  () => http.get('/months'),
    getMtfMajCats: () => http.get('/majcats'),
    getMtfStores:  () => http.get('/stores'),
    getMtfRdcs:    () => http.get('/rdcs'),
    getMtfLiveStatus: () => http.get('/live-status'),

    /* Recent compute runs for the monitor strip on Plan Management — when each
       engine last ran and how long it took. AKS-only: SQL Server keeps the same
       history in dbo.MTF_COMPUTE_JOBS but exposes no route for it, and the page
       checks this function exists before offering the panel. */
    getMtfRunHistory: (p) => http.get('/run-history', { params: p }),

    /* Session-wise saves (db-scripts/307). A session is a COPY of the plan table
       under one SESSION_ID; the LIVE tables and their year list are untouched, so
       these are purely additive and absent on SQL Server. */
    getMtfSaveLog:    (p) => http.get('/save-log', { params: p }),
    saveMtfSession:   (body) => http.post('/save-session', body, { timeout: 600_000 }),
    deleteMtfSession: (id) => http.delete(`/save-log/${id}`),

    /* ── Month approval (Snowflake only — db-scripts/363) ──
       Which saved session is THE monthly plan for a month. Saved Plans writes
       it; the Live Plan page reads it and shows approved months only. No MSSQL
       twin — the table lives in AKS_OPS and the live module has no snapshot
       workflow at all — so these are undefined on that variant and the strip
       hides itself rather than calling a route that does not exist. */
    getMtfMonthApproval: ()     => http.get('/month-approval'),
    /* Purchase Plan GAP report (ppGap.js): new session vs the approved base, by driver. */
    getPpGapSessions:    ()     => http.get('/pp-gap/sessions'),
    getPpGap:            (p)    => http.get('/pp-gap', { params: p, timeout: 180_000 }),
    approveMtfMonths:    (body) => http.post('/month-approval', body),
    unapproveMtfMonths:  (body) => http.delete('/month-approval', { data: body }),
    /* The same three per sub-LEVEL (db-scripts/483) — a sub-level Generate saves
       its own session, so each level is approved on its own. Rows have the same
       shape as /month-approval's, plus LEVEL. */
    getMtfSubMonthApproval: (level) => http.get('/month-sub-approval', { params: { level } }),
    /* approve / unapprove journal (db-scripts/583): level omitted = MAJ CAT; { all: 1 } = whole journal */
    getMtfApprovalLog:      (level, p = {}) => http.get('/month-approval-log', { params: { ...(level ? { level } : {}), ...p } }),
    approveMtfSubMonths:    (body)  => http.post('/month-sub-approval', body),
    unapproveMtfSubMonths:  (body)  => http.delete('/month-sub-approval', { data: body }),
    getMtfSubInputStatus: () => http.get('/input-status-sub'),

    /* One request for the whole page: { <tableSlug>: { at, file, via, rows, by } }
       from AKS_OPS.PROMOTE_LOG. `at` is a UTC ISO string, formatted for display in the
       viewer's own timezone (see components/LastLoaded.jsx). AKS-only — SQL Server
       has no upload log, which is why this lives inside the isAks branch. */
    getMtfLastLoad: () => http.get('/last-load'),
    /* { <tableSlug>: '<DB>.AKS_SILVER.<table>' } — named in each uploader's header. */
    getMtfTableNames: () => http.get('/table-names'),
    /* { cont_<lvl>: rows, st_cont_<lvl>: rows } — the hub's Contribution % board. */
    getMtfContributionStatus: () => http.get('/contribution-status'),

    /* After an upload: which stores / RDCs / categories in the loaded table are
       NOT in Store Master / Product Master (the engines ignore them) and which
       master stores it has no rows for (planned from zeros). A warning only.
       AKS-only; undefined on SQL Server, where the page skips the check. */
    getMtfUploadMasterCheck: (table) => http.get(`/upload-master-check/${encodeURIComponent(table)}`),

    /* The upload POST. `mode` is forwarded rather than swallowed, but the PAGE
       pins it to 'replace' via aksUploadModeLocked() — see that function for the
       measured reason. Forwarding it here (instead of hard-coding 'replace')
       keeps this factory a faithful transport and puts the policy in one place. */
    uploadMtfTable: (table, file, onProgress, mode = 'replace', fyYear) => {
      const fd = new FormData();
      fd.append('file', file);
      fd.append('mode', mode);
      if (fyYear != null) fd.append('fy_year', String(fyYear));
      return http.post(`/upload/${table}`, fd, {
        headers: { 'Content-Type': 'multipart/form-data' },
        onUploadProgress: e => onProgress && e.total && onProgress(Math.round((e.loaded * 100) / e.total)),
        timeout: 300_000,
      });
    },

    /* ── MONTHLY PLAN MANAGEMENT ─────────────────────────────────────────
       The reads this page needs (output, output-pp, both filter sets, both
       distinct helpers and the four exports) are already declared above for the
       Saved Results pages and are NOT repeated here — one declaration, one
       contract. What is new below is the compute and the guarded resets.

       ONE BEHAVIOUR CHANGE WORTH KNOWING on getMtfPPOutputDistinct: MTF_PP_PLAN
       is RDC-grain and has no ST_CD, so asking it for a store column used to
       reach Snowflake, fail to compile, and surface as a 500 — a bad request
       wearing a server error's clothes. The mirror now answers 400 and names the
       columns the table does have. */

    /* Compute — Snowflake engines at /aks/compute/*. A FULL run is async on all
       three: the POST returns {ok, async:true, job_id} and the page polls. */
    executeMtfPlan:    (body) => http.post('/execute',    body, { timeout: 60_000 }),
    executeMtfPP:      (body) => http.post('/execute-pp', body, { timeout: 600_000 }),
    executeMtfSubLevel:(body) => http.post('/execute-sublevel', body, { timeout: 600_000 }),
    getMtfJobStatus:      (jobId) => http.get(`/execute-status/${encodeURIComponent(jobId)}`),
    getMtfPpJobStatus:    (jobId) => http.get(`/execute-pp-status/${encodeURIComponent(jobId)}`),
    /* Pause / resume / cancel a full MAJ CAT TRF IN run (cancel only before writing starts). */
    controlMtfJob:        (jobId, action) => http.post(`/execute-control/${encodeURIComponent(jobId)}`, { action }),
    getMtfSubJobStatus:   (jobId) => http.get(`/execute-sublevel-status/${encodeURIComponent(jobId)}`),
    /* Pause / resume / cancel a running sub-level job (stops only at safe points). */
    controlMtfSubJob:     (jobId, action) => http.post(`/execute-sublevel-control/${encodeURIComponent(jobId)}`, { action }),
    /* Whether the SERVER has saved the session for a run queued with saveSession. */
    getMtfPendingSave:    (jobId) => http.get(`/pending-save/${encodeURIComponent(jobId)}`),
    getExecuteEngine:     ()      => http.get('/execute-engine'),

    /* Resets — confirmed payloads, POST not DELETE. See AKS_RESET_NOTE. */
    resetMtfPlan: (scope) => http.post('/reset',    aksResetBody(AKS_RESET_TARGET.trfMonth, scope)),
    resetMtfPP:   (scope) => http.post('/reset-pp', aksResetBody(AKS_RESET_TARGET.ppMonth, scope)),
    resetMtfSubLevel: (scope) => http.post('/reset-sublevel',
      aksResetBody(AKS_RESET_TARGET.trfMonthSub, scope)),
    describeMtfReset:   () => http.get('/reset'),
    describeMtfPpReset: () => http.get('/reset-pp'),
  };
}

/**
 * Permission name for a mirrored page control.
 *
 * db-scripts/204 grants the mirror the SAME rights under an `aks_` prefix, so a
 * page gating a tab or a button on 'tim_saved:view' must ask for
 * 'aks_tim_saved:view' when it is rendering the mirror — otherwise a correctly
 * permissioned AKASH user is told they have no access, or (worse, on a two-sided
 * toggle) is shown only the half they were not asking for.
 *
 * THE LIST IS EXPLICIT ON PURPOSE. Blindly prefixing every permission would be
 * wrong: `planning_monthly:export` and `planning_weekly:delete` have NO aks_
 * twin in db-script 204, so prefixing them would hide Export and Delete from
 * every mirror user including ADMIN. Those are left alone and recorded as an
 * RBAC gap instead — a control that still works for ADMIN beats a control that
 * works for nobody. Add a name here only when the aks_ permission really exists.
 *
 * `planning_monthly:export` turned out to be worse than an RBAC gap: ADMIN does
 * not hold it either, so borrowing it hid Export from the System Administrator
 * outright. db-scripts 332 and 358 close that by creating the page's own export
 * action (aks_pm_saved:export, aks_dw_plan:export) — which is why a *:export
 * name can now appear in this list.
 */
export const AKS_MIRRORED_PERMS = new Set([
  'tim_saved:view', 'tom_saved:view',
  'tim_upload:manage', 'tiw_upload:manage',
  'tim_plan:view', 'tiw_plan:view',
  'sp_saved:view', 'sp_review:view', 'sp_fixture:view', 'sp_masters:view',
  'pm_saved:view', 'pw_saved:view', 'pm_explore:view', 'pw_explore:view',
  'dw_contri:view', 'dw_plan:view', 'dsp_plan:view',
  // db-script 358. Day Wise Plan's Excel button asked only for
  // planning_monthly:export, which ADMIN does not hold — so Export was hidden
  // from the System Administrator on the mirror. The page now also accepts
  // dw_plan:export, and this entry is what turns it into aks_dw_plan:export.
  'dw_plan:export',
  // db-script 369. The sub-level tabs on TRF In Plan Management asked only for
  // the LIVE tim_sub:view / tiw_sub:view, which ADMIN — the only role that can
  // open the mirror's plan pages — does not hold, so the System Administrator
  // saw a lone "MAJ CAT" button where nine tabs belong. 369 creates the aks_
  // twins and grants them to whoever holds aks_tim_plan:view / aks_tiw_plan:view;
  // these two entries are what turn the names into aks_tim_sub / aks_tiw_sub.
  'tim_sub:view', 'tiw_sub:view',
  'opt_pr:view',
]);

/** `perm` for the live module; its aks_ twin on the mirror when one exists. */
export const aksPerm = (variant, perm) =>
  (isAks(variant) && AKS_MIRRORED_PERMS.has(perm) ? `aks_${perm}` : perm);

/**
 * Route guard against walking a user out of the mirror.
 *
 * Several pages navigate to a sibling page by hard-coded path — SP Review &
 * Export links to `/space-plan/gap`, Fixture Core to `/space-plan/saved`. Under
 * `/aks/...` those paths land on the LIVE SQL Server page, with no visible
 * change other than the data quietly becoming the other database's. Wrapping
 * them re-prefixes for the mirror and returns the path untouched otherwise.
 */
export const aksRoute = (variant, path) =>
  (isAks(variant) && path.startsWith('/') ? `/aks${path}` : path);

/* ════════════════════════════════════════════════════════════════════════════
   LOAD FROM PROC — the mirror computes its own reference data
   ----------------------------------------------------------------------------
   akash/masterData.js exposes three endpoints per reference table, all on the
   MASTER DATA prefix (/api/aks-upload) even for month-ref-data and day-ref-data,
   whose GRIDS are served by the Sale Plan router (/api/aks-saleplan). That split
   is the one trap here: the hook always binds to area 'upload', never to
   whatever area the page's grid uses.

       GET  /<slug>/load-from-proc/options          selector contents
       POST /<slug>/load-from-proc                  -> { jobId }
       GET  /<slug>/load-from-proc/progress/:jobId  -> the job object

   THE FAILURE MODE THIS EXISTS TO MAKE VISIBLE. The Snowflake procedures do not
   throw when they refuse; they RETURN a message —

       REFUSED LYSP_STK: BRONZE.ET_STOCK_DATA covers only 3 of 31 required dates

   — and the backend turns that into `status:'failed'` with `error` set. A page
   that only watched for a thrown request error would paint a green tick over a
   load that deliberately wrote nothing, and a planner asking for last-year stock
   would never learn the history is not there. So `error` is surfaced first and
   loudest by every caller of this hook, and `procMsg` plus the
   rowsBefore -> rowsAfter delta are shown on success.

   POLLING. One interval, started on POST and cleared the moment the job reaches
   `completed` or `failed`, on a progress request that fails (a 404'd or expired
   job would otherwise be polled forever), and on unmount.
   ══════════════════════════════════════════════════════════════════════════ */

/** The three slugs that have a proc loader. Anything else is a wiring mistake. */
export const AKS_PROC_SLUGS = ['ref-data', 'month-ref-data', 'day-ref-data', 'lysp-master', 'var-ref-data', 'day-var-ref-data'];

/** How often the progress endpoint is polled while a job is running. */
const PROC_POLL_MS = 2000;

/** Consecutive failed polls (non-404) tolerated before giving up: ~2 minutes. */
const PROC_POLL_MAX_MISSES = 60;

/** Error text from an axios failure, preferring the server's own message. */
const procErrText = (e) =>
  e?.response?.data?.error || e?.message || 'Request failed';

/**
 * "Load from proc" job runner for one reference table.
 *
 * @param variant the page's own variant prop. The hook is INERT for anything
 *                that is not 'aks' — `enabled` is false, no request is made,
 *                and `start()` does nothing — because the live SQL Server pages
 *                have no such endpoint. Callers additionally gate the control
 *                on `isAks(variant)` so the markup is not even rendered there.
 * @param slug    'ref-data' | 'month-ref-data' | 'day-ref-data'
 *
 * @returns {{ enabled, options, optionsError, job, jobId, starting, startError,
 *             running, stopping, start, stop, reset }}
 */
export function useProcLoad(variant, slug) {
  const enabled = isAks(variant) && AKS_PROC_SLUGS.includes(slug);

  const [options,      setOptions]      = useState(null);
  const [optionsError, setOptionsError] = useState(null);
  const [job,          setJob]          = useState(null);
  const [jobId,        setJobId]        = useState(null);
  const [starting,     setStarting]     = useState(false);
  const [startError,   setStartError]   = useState(null);
  const [stopping,     setStopping]     = useState(false);

  const timerRef = useRef(null);
  const mountedRef = useRef(true);

  const stopPolling = useCallback(() => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  // The unmount guard. Without it a page closed mid-run leaves an interval
  // hitting the progress endpoint for the life of the tab.
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; stopPolling(); };
  }, [stopPolling]);

  // The selector contents come from the server so the UI can never offer a
  // block / run type the procedure would reject. Note the spellings the day
  // list carries (LYSP_STOCK but LYSM_STK): they mirror the source procedure
  // and are deliberate, which is exactly why they are fetched, not typed here.
  useEffect(() => {
    if (!enabled) { setOptions(null); setOptionsError(null); return undefined; }
    let alive = true;
    akasApi(variant, 'upload')
      .get(`/${slug}/load-from-proc/options`)
      .then(r => { if (alive) { setOptions(r.data || null); setOptionsError(null); } })
      .catch(e => { if (alive) { setOptions(null); setOptionsError(procErrText(e)); } });
    return () => { alive = false; };
  }, [enabled, variant, slug]);

  const reset = useCallback(() => {
    stopPolling();
    setJob(null); setJobId(null); setStartError(null); setStopping(false);
  }, [stopPolling]);

  /* Stop the running job: the server runs no further steps and cancels the CALL
     in flight in Snowflake. Polling carries on until the job reports
     status 'failed' / stage 'cancelled', so the panel shows what did finish. */
  const stop = useCallback(async () => {
    if (!enabled || !jobId) return;
    setStopping(true);
    setJob(prev => (prev ? { ...prev, stage: 'stopping' } : prev));
    try {
      await akasApi(variant, 'upload').post(`/${slug}/load-from-proc/stop/${jobId}`, {}, { timeout: 30_000 });
    } catch (e) {
      if (mountedRef.current) {
        setStopping(false);
        setJob(prev => ({ ...(prev || {}), reconnecting: `Stop failed: ${procErrText(e)}` }));
      }
    }
  }, [enabled, variant, slug, jobId]);

  const start = useCallback(async (body) => {
    if (!enabled) return;
    stopPolling();
    setStarting(true);
    setStopping(false);
    setStartError(null);
    setJob(null);
    setJobId(null);

    const http = akasApi(variant, 'upload');
    try {
      const r  = await http.post(`/${slug}/load-from-proc`, body);
      const id = r?.data?.jobId;
      if (!id) throw new Error('The load started but the server returned no jobId, so its progress cannot be followed.');
      if (!mountedRef.current) return;
      setJobId(id);
      setJob({ stage: 'queued', status: 'running', args: body });

      // Consecutive failed polls. A single 502/504 from the tunnel / proxy in
      // front of the gateway (seen on the live site, 20-Nov-2026) does NOT mean
      // the job is gone — the CALL keeps running server-side — so transient
      // failures are retried and only a 404 or a sustained outage gives up.
      let misses = 0;
      let inFlight = false;
      timerRef.current = setInterval(() => {
        if (inFlight) return;            // a slow poll must not stack requests
        inFlight = true;
        // timeout: the shared axios instance has none, and a check that hung
        // forever would hold `inFlight` and freeze the panel on "loading…".
        http.get(`/${slug}/load-from-proc/progress/${id}`, { timeout: 20_000 })
          .then(p => {
            if (!mountedRef.current) return;
            misses = 0;
            const j = p.data || {};
            setJob(j);
            if (j.status === 'completed' || j.status === 'failed') stopPolling();
          })
          .catch(e => {
            if (!mountedRef.current) return;
            misses += 1;
            const code = e?.response?.status;
            // 404 = the job record expired or never existed (e.g. the service
            // restarted). Stop and SAY so — a silent forever-poll is the leak
            // this whole branch prevents. Otherwise keep trying for a while.
            if (code !== 404 && misses < PROC_POLL_MAX_MISSES) {
              setJob(prev => ({
                ...(prev || {}),
                reconnecting: `Progress check failed (${procErrText(e)}) — retrying ${misses}/${PROC_POLL_MAX_MISSES}…`,
              }));
              return;
            }
            stopPolling();
            setJob(prev => ({
              ...(prev || {}),
              status: 'failed',
              stage:  'lost',
              error:  code === 404
                ? 'Lost track of the job: the server no longer has it (it may have restarted). The load may still have finished — refresh the grid to check the row count.'
                : `Lost track of the job after ${misses} failed progress checks: ${procErrText(e)}. The load may still be running on the server — refresh the grid in a few minutes to check.`,
            }));
          })
          .finally(() => { inFlight = false; });
      }, PROC_POLL_MS);
    } catch (e) {
      if (mountedRef.current) setStartError(procErrText(e));
    } finally {
      if (mountedRef.current) setStarting(false);
    }
  }, [enabled, variant, slug, stopPolling]);

  return {
    enabled,
    options, optionsError,
    job, jobId,
    starting, startError,
    running: job?.status === 'running',
    stopping: stopping && job?.status === 'running',
    start, stop, reset,
  };
}

/* ════════════════════════════════════════════════════════════════════════════
   P6 ARTICLE PLANNING — AKS-only
   ----------------------------------------------------------------------------
   Two backends, on purpose, and the split is worth knowing before adding to it:

     · The article MASTER (grid / export / template / upload) is served by
       akash/masterData.js as slug `article-master`, so it goes to
       /api/aks-upload/article-master — the same declarative machinery as the
       other 16 master tables. No article-specific code exists for it anywhere.
     · The HIERARCHIES and the preflight are on Article Planning's own router,
       /api/aks-article, because a cascading-distinct reader is not something
       that map can express.

   There is NO plan-compute call here. The article sale-plan algorithm is not
   specified yet (see routes/akash/articlePlan.js); `getArticlePreflight` reports
   `planLogicDefined: false` and the page renders that state rather than a Run
   button that would return zeros.
   ══════════════════════════════════════════════════════════════════════════ */

/** Cascading hierarchy reader. `kind` is 'store' | 'product'. */
export function articleApi(variant) {
  const http = akasApi(variant, 'article');
  return {
    variant,
    /**
     * Distinct values at one level, narrowed by the levels already chosen.
     * @param {'store'|'product'} kind
     * @param {string} level  a whitelisted level name (server rejects others)
     * @param {object} parents  { MAJ_CAT: ['M_JEANS'], DIV: 'MENS' } — arrays are
     *                          pipe-joined, matching the OPT PR convention
     */
    getHierarchy: (kind, level, parents = {}) => http.get(`/hierarchy/${kind}`, {
      params: {
        level,
        ...Object.fromEntries(Object.entries(parents)
          .map(([k, v]) => [k, Array.isArray(v) ? v.filter(Boolean).join('|') : v])
          .filter(([, v]) => v)),
      },
    }),
    getPreflight: () => http.get('/preflight'),

    /** What Execute would produce, before producing it. */
    getSkeletonCount: (scope = {}) => http.get('/skeleton/count', { params: flattenScope(scope) }),

    /**
     * Execute -> download. `format` is 'xlsx' (buffered, capped server-side) or
     * 'csv' (streamed, unlimited). Returns a Blob; the caller saves it.
     * Long timeout: half a million streamed rows is minutes, not seconds.
     */
    exportSkeleton: (scope = {}, format = 'csv', signal) => http.get('/skeleton/export', {
      params: { ...flattenScope(scope), format },
      responseType: 'blob', signal, timeout: 1_800_000,
    }),

    /* ── Execution runs: materialise once, then preview and export from it ──
       The old exportSkeleton streams a download and keeps nothing, so nothing
       can be previewed and a reload loses the result. These run the query ONCE
       into a table, which is also what makes "what you previewed is what you
       export" true — two separate executions could straddle a rollup rebuild
       and quietly disagree. exportSkeleton is kept for the direct-download
       path, which is still the right tool when nobody wants a preview. */

    /** Kick off an execution. Resolves immediately with { runId }; poll status. */
    runExecution: (scope = {}, onlyWithData = false) =>
      http.post('/execution/run', { ...flattenScope(scope), onlyWithData }),

    getRunStatus: (runId) => http.get(`/execution/status/${runId}`),

    /** Recent executions, newest first. `available` false = result table pruned. */
    getRuns: (limit = 15) => http.get('/execution/runs', { params: { limit } }),

    /** A window onto a stored result. Rows come back as arrays in `columns` order. */
    getRunPreview: (runId, limit = 100, offset = 0) =>
      http.get(`/execution/preview/${runId}`, { params: { limit, offset } }),

    /**
     * Download a stored run — as a BROWSER NAVIGATION, not an XHR.
     *
     * A full-scope CSV is ~475 MB over ~2.5 minutes. `responseType: 'blob'`
     * makes axios buffer all of it before resolving, so the tab holds half a
     * gigabyte, shows no progress, and the file lands only at the very end (if
     * at all) — which is why "Export CSV" looked like it did nothing. Handing
     * the URL to the browser instead streams it straight to disk with Chrome's
     * own progress bar and costs the page no memory.
     *
     * Two steps, because a navigation carries no Authorization header: mint a
     * two-minute ticket over the authenticated channel, then navigate with it.
     * The run is validated while minting, so a bad run is a JSON error here
     * rather than a downloaded file full of JSON. See the ticket middleware in
     * planning-service/src/routes/akash/articlePlan.js.
     *
     * Returns the ticket response ({ rows, expiresInSeconds }) so the caller can
     * say how big the download is; the download itself is fire-and-forget from
     * the page's point of view — the browser reports its own success or failure.
     */
    exportRun: async (runId, format = 'csv') => {
      const { data } = await http.post(`/execution/export-ticket/${runId}`);
      const url = `${http.base}/execution/export/${runId}`
                + `?format=${encodeURIComponent(format)}&ticket=${encodeURIComponent(data.ticket)}`;
      /* A hidden anchor, not window.location: a same-tab navigation to a
         Content-Disposition: attachment response works, but any in-flight XHR on
         the page is cancelled by the pending navigation. The anchor keeps the SPA
         untouched. No `download` attribute — the server's filename header must
         win, so the name matches the run. */
      const a = document.createElement('a');
      a.href = url;
      a.rel = 'noopener';
      document.body.appendChild(a);
      a.click();
      a.remove();
      return data;
    },

    /**
     * The (LYSM) reference bands.
     *
     * `months` is what the pickers may offer (a generated 36-month window, so
     * the range can be chosen before anything is built); `built` is the subset
     * that actually has rows. A month in the first list but not the second
     * exports as empty cells, which the page says out loud.
     */
    getLysmMonths: () => http.get('/lysm/months'),

    /**
     * Rebuild the rollup for a month range from BRONZE.VBRP + the stock table.
     * Async: resolves with { jobId } immediately, poll getLysmBuildStatus.
     * Replaces exactly the months given and leaves the rest alone.
     */
    buildLysm: (from, to) => http.post('/lysm/build', { from, to }),
    getLysmBuildStatus: (jobId) => http.get(`/lysm/build/status/${jobId}`),

    /**
     * The ACT REF windows (LW / MTD / L-30D / L-3M), which hang off an as-of
     * date rather than a month. `dates` lists the reference dates already built;
     * a date not in it exports those 64 columns as 0.
     */
    getActRefDates: () => http.get('/actref/dates'),
    buildActRef: (refDate) => http.post('/actref/build', { ref_date: refDate }),
  };
}

/** { RDC_CD: ['DW01'], DIV: 'KIDS' } -> { RDC_CD: 'DW01', DIV: 'KIDS' } (pipe-joined). */
function flattenScope(scope) {
  return Object.fromEntries(Object.entries(scope)
    .map(([k, v]) => [k, Array.isArray(v) ? v.filter(Boolean).join('|') : v])
    .filter(([, v]) => v));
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
