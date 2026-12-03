import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { Loader2, RefreshCw, Download, Rows3, Search, ArrowUp, ArrowDown, X,
         SlidersHorizontal, ChevronDown, Hammer } from 'lucide-react';
import toast from 'react-hot-toast';
import { Link } from 'react-router-dom';
import { getSfVertInvArtParams, getSfVertInvArtResult, buildSfVertInvArt, exportSfVertInvArt,
         runSfInvReport, exportSfInvReport, sfVertInvArtValues, sfInvReportColValues } from '../services/api';
import { pageCan, pageDenyTitle } from '../services/permGate';
import ColumnMenu from '../components/ColumnMenu';
import InvReportTools from '../components/InvReportTools';
import { condLabel } from '../lib/misConds';
import { ReportToolbar, RowsByChips, fullCls } from '../components/ReportToolbar';
import TreeGrid, { arrayTreeLevel } from '../components/TreeGrid';

/* Snowflake MIS — VERTICAL INVENTORY REPORT, ARTICLE LEVEL. The duplicate of SfVertInv.jsx at
   plant x ARTICLE (each source's MATNR) x SLOC, over BRONZE.MIS_VERT_INV_ART (ml-engine
   sf_vert_inv_art.py, built by the parent's SQL so the two reconcile). GEN_ART / CLR chips roll the
   variant up to the generic article; unticking ART / GEN_ART / CLR gives the parent report back.

   With `report` (a saved Inventory Report, SfInvReports.jsx) the SAME page is that report: its
   Group-by and measures are the definition's and locked, its saved filters apply on the server, and
   the run / CSV go through /sf-inv-report - the date, filters, search, units and paging stay live. */

const PAGE_SIZES = [200, 1000, 5000];
const DEFAULT_DIMS = ['ST_CD', 'ST_TYP', 'SEG', 'DIV', 'SUB_DIV', 'MJ', 'GEN_ART', 'CLR', 'ART', 'SLOC', 'SRC'];
// ART_TYPE is offered as a chip and a filter but not ticked by default - it would split every MJ row.
const DIM_LABEL = { ST_CD: 'Plant', ST_TYP: 'ST_TYP', SRC: 'SRC', SEG: 'SEG', DIV: 'DIV', SUB_DIV: 'SUB_DIV', MJ: 'MJ', GEN_ART: 'GEN_ART', CLR: 'CLR', ART: 'ARTICLE', SLOC: 'SLOC' };
const CARD = [['OP_Q', 'OP-STK-Q'], ['OP_V', 'OP-STK-V'], ['IN_Q', 'IN-Q'], ['OUT_Q', 'OUT-Q'], ['CL_Q', 'CL-STK-Q'], ['CL_V', 'CL-STK-V'],
              ['NEG_Q', 'NEG-CL-STK-Q'], ['NEG_V', 'NEG-CL-STK-V'], ['GI201_Q', 'GI-201-Q'], ['GI241_Q', 'GI-241-Q']];
const HINT = {
  OP_Q: "Opening: the source's previous available day, net (negative articles included)",
  CL_Q: 'Closing: the as-of day, net (negative articles included)',
  IN_Q: 'Moved in between the OP and CL readings. ET_STOCK_DATA rows: MATDOC receipts (SHKZG S), LGORT 0099 = stock in transit; DC bins: LTAP NLTYP + NISTM. PTL / PRD / hub PRD / pick: no movement source, 0',
  OUT_Q: 'Moved out between the OP and CL readings. ET_STOCK_DATA rows: MATDOC issues (SHKZG H), LGORT 0099 = stock in transit; DC bins: LTAP VLTYP + VISTM. PTL / PRD / hub PRD / pick: no movement source, 0',
  NEG_Q: 'Negative closing: articles below zero at this plant x SLOC',
  GI201_Q: 'Goods issue to cost centre (201) minus reversals (202), net, since 01-Jun-2025 - a running total as at the build, not the as-of day. Own rows: SRC GI-201, SLOC = last issue SLOC (VW_STORE_AGEING_201_241_DETAIL)',
  GI241_Q: 'Goods issue to asset (241) minus reversals (242), net, since 01-Jun-2025 - a running total as at the build, not the as-of day. Own rows: SRC GI-241, SLOC = last issue SLOC (VW_STORE_AGEING_201_241_DETAIL)',
  SRC: 'Which table the row comes from',
  SLOC_DESC: 'T001L storage-location name; derived codes (MSA_, PTL-, -PRD, HUB_) are their own name',
  MAP: 'Moving average price: AVG(VERPR) of the article over its plants in MBEW, Rs per piece (not scaled by K · Lakh)',
  ART_TYPE: "Article type (product master ARTICLE_TYPE, e.g. 1110 / 1510)",
  ART: "Article = the source table's MATNR (variant, leading zeros stripped)",
};

const save = (blob, name) => {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name; a.click();
  URL.revokeObjectURL(url);
};

function ValuePicker({ col, options, value, onChange }) {
  const [q, setQ] = useState('');
  const shown = useMemo(() => {
    const t = q.trim().toLowerCase();
    const list = t ? options.filter(o => String(o).toLowerCase().includes(t)) : options;
    return list.slice(0, 400);
  }, [options, q]);
  const toggle = (o) => onChange(value.includes(o) ? value.filter(x => x !== o) : [...value, o]);
  return (
    <div>
      <p className="text-[10px] uppercase tracking-wide text-gray-500 mb-1 flex items-center justify-between gap-2">
        <span className="truncate">{col}</span>
        {value.length > 0 && (
          <button onClick={() => onChange([])} className="text-rose-600 dark:text-rose-400 hover:underline normal-case shrink-0">
            {value.length} picked · clear
          </button>
        )}
      </p>
      <div className="border border-gray-200 dark:border-gray-700 rounded-lg">
        <div className="flex items-center gap-1 px-1.5 border-b border-gray-100 dark:border-gray-700">
          <Search size={11} className="text-gray-400 shrink-0" />
          <input value={q} onChange={e => setQ(e.target.value)} placeholder={`${options.length} values`}
            className="w-full text-[11px] py-1 bg-transparent focus:outline-none" />
        </div>
        <div className="max-h-32 overflow-y-auto p-1 space-y-0.5">
          {shown.map(v => (
            <button key={v} type="button" onClick={() => toggle(v)}
              className="flex w-full items-center gap-2 text-xs px-1.5 py-1 rounded text-left hover:bg-gray-100 dark:hover:bg-gray-700">
              <span className={`w-3 h-3 shrink-0 rounded border ${value.includes(v) ? 'bg-indigo-500 border-indigo-500' : 'border-gray-300 dark:border-gray-500'}`} />
              <span className="truncate">{v}</span>
            </button>
          ))}
          {!shown.length && <p className="text-[11px] text-gray-400 px-1.5 py-1">no match</p>}
          {options.length > shown.length && (
            <p className="text-[10px] text-gray-400 px-1.5 py-1">{options.length - shown.length} more — type to narrow</p>
          )}
        </div>
      </div>
    </div>
  );
}

export default function SfVertInvArt({ report = null }) {
  const rdef = report?.definition || null;
  const [asOf, setAsOf] = useState('');
  const [meta, setMeta] = useState(null);
  const [metaBusy, setMetaBusy] = useState(false);
  // Dynamic Group-by: the ticked columns IN CLICK ORDER (the grid's column order), plus any
  // product-master column as 'PM:<col>'. Kept per browser.
  const [dims, setDimsState] = useState(() => {
    if (rdef) return rdef.group_by || DEFAULT_DIMS;
    try { const v = JSON.parse(localStorage.getItem('sfVertInvArt.dims')); if (Array.isArray(v) && v.length) return v; } catch { /* default */ }
    return DEFAULT_DIMS;
  });
  const setDims = (f) => setDimsState(v => {
    const next = typeof f === 'function' ? f(v) : f;
    if (rdef) return next;
    try { localStorage.setItem('sfVertInvArt.dims', JSON.stringify(next)); } catch { /* not kept */ }
    return next;
  });
  const [sel, setSel] = useState({});
  const [search, setSearch] = useState('');
  const [searchLive, setSearchLive] = useState('');
  // 'kl' = quantity in thousands and value in lakhs, the sample workbook's units; 'raw' = pieces / Rs.
  const [units, setUnitsState] = useState(() => {
    if (rdef) return rdef.units === 'raw' ? 'raw' : 'kl';
    try { return localStorage.getItem('sfVertInvArt.units') === 'raw' ? 'raw' : 'kl'; } catch { return 'kl'; }
  });
  const setUnits = (u) => { setUnitsState(u); if (rdef) return; try { localStorage.setItem('sfVertInvArt.units', u); } catch { /* not kept */ } };
  const [res, setRes] = useState(null);
  const [busy, setBusy] = useState(false);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(200);
  const [sort, setSort] = useState({ col: '', dir: 'asc' });
  const [showFilters, setShowFilters] = useState(false);
  const [building, setBuilding] = useState(false);
  const [exporting, setExporting] = useState(false);
  const abort = useRef(null);
  // The shared report toolbar (components/ReportToolbar.jsx): hidden columns and full screen are
  // this visit's view only. Values reuse `units` above (server-side K · Lakh vs pieces / Rs).
  const [hiddenCols, setHiddenCols] = useState([]);
  const [full, setFull] = useState(false);
  const gridRef = useRef(null);
  const [mode, setMode] = useState('detail');   // Tree / Detail (the toolbar's switch)

  const loadMeta = useCallback((d) => {
    setMetaBusy(true);
    getSfVertInvArtParams(d)
      .then(({ data }) => { setMeta(data); if (!d) setAsOf(data.asOf); })
      .catch(e => toast.error(e.response?.data?.detail || e.message))
      .finally(() => setMetaBusy(false));
  }, []);
  useEffect(() => { loadMeta(''); }, [loadMeta]);

  useEffect(() => {
    const t = setTimeout(() => setSearch(searchLive), 400);
    return () => clearTimeout(t);
  }, [searchLive]);

  const colFilters = useMemo(() => {
    const f = {};
    for (const [k, v] of Object.entries(sel)) if (v?.length) f[k] = v;
    return f;
  }, [sel]);

  /* EXCEL-STYLE HEADER FILTERS: one condition per column, {col: {op, vals|v1|v2}}. A dimension's
     condition narrows the rows before the stock is summed (dim_conds); a measure's filters the
     finished totals (meas_conds). A measure value is typed in the units on screen, so under
     K · Lakh "1.5" on a quantity means 1,500 pieces - scaled here before it is sent. */
  const [hdr, setHdr] = useState({});
  const setHdrCond = (col, cond) => setHdr(h => {
    const n = { ...h };
    if (cond) n[col] = cond; else delete n[col];
    return n;
  });
  // A saved report's PLAN KPI columns (PL_<month>__<kpi>, sf_vert_inv_art.plan_col) are measures too.
  // Named from the definition, not the result, so a run cannot change them and re-trigger itself.
  const planCols = useMemo(() => (rdef?.plan_months || []).flatMap(t => (rdef?.plan_measures || []).map(m => `PL_${t}__${m}`)),
    [rdef]);
  const measSet = useMemo(() => new Set([...(meta?.measures || []), ...planCols]), [meta, planCols]);
  const hdrConds = useMemo(() => {
    const scale = (c, v) => {
      if (v === undefined || v === '' || units !== 'kl' || c.endsWith('_PCT')) return v;
      const n = Number(String(v).replace(/,/g, ''));
      return Number.isFinite(n) ? String(n * (c.endsWith('_Q') ? 1000 : 100000)) : v;
    };
    const dimC = [];
    const measC = [];
    for (const [col, c] of Object.entries(hdr)) {
      if (measSet.has(col)) measC.push({ col, ...c, v1: scale(col, c.v1), v2: scale(col, c.v2),
                                         vals: c.vals && c.vals.map(v => scale(col, v)) });
      else dimC.push({ col, ...c });
    }
    return { dim_conds: dimC, meas_conds: measC };
  }, [hdr, measSet, units]);

  useEffect(() => { setPage(1); }, [colFilters, search, dims, asOf, pageSize, hdrConds]);
  // A header filter lives on a header: unticking that Group-by column drops its filter with it,
  // rather than leaving an invisible condition narrowing the grid.
  useEffect(() => {
    setHdr(h => {
      const gone = Object.keys(h).filter(c => !measSet.has(c) && !dims.includes(c)
        && !['ST_NM', 'ART_DESC', 'SLOC_DESC', 'GRID_COL', 'GRID_VAL'].includes(c));
      if (!gone.length) return h;
      const n = { ...h };
      gone.forEach(c => { delete n[c]; });
      return n;
    });
  }, [dims, measSet]);

  const body = useMemo(() => ({
    as_of: meta?.asOf || null, dims, col_filters: colFilters, search: search || null,
    sort_col: sort.col || null, sort_dir: sort.dir, ...hdrConds,
  }), [meta, dims, colFilters, search, sort, hdrConds]);

  // The tick-list behind a header's "is any of": the page's filters apply, its header conditions not.
  const loadVals = useCallback((col) => (report
    ? sfInvReportColValues({ slug: report.slug, as_of: meta?.asOf, col_filters: colFilters, search: search || null, col })
    : sfVertInvArtValues({ as_of: meta?.asOf, col_filters: colFilters, search: search || null, col }))
    .then(({ data }) => data.values || [])
    .catch(e => { throw new Error(e.response?.data?.detail || e.message); }), [report, meta, colFilters, search]);

  const load = useCallback(async () => {
    if (mode === 'tree') return;   // the tree fetches its own levels
    if (!meta) return;
    abort.current?.abort();
    const ac = new AbortController(); abort.current = ac;
    setBusy(true);
    try {
      const { data } = report
        ? await runSfInvReport({ slug: report.slug, as_of: body.as_of, col_filters: body.col_filters,
                                 search: body.search, sort_col: body.sort_col, sort_dir: body.sort_dir,
                                 dim_conds: body.dim_conds, meas_conds: body.meas_conds,
                                 page, limit: pageSize }, ac.signal)
        : await getSfVertInvArtResult({ ...body, page, limit: pageSize }, ac.signal);
      if (abort.current === ac) setRes(data);
    } catch (e) {
      if (e.name !== 'CanceledError') toast.error(e.response?.data?.detail || e.message);
    } finally {
      if (abort.current === ac) setBusy(false);
    }
  }, [meta, body, page, pageSize, report, mode]);
  useEffect(() => { load(); }, [load]);

  /* Tree: one level = this engine's own result grouped down to that level, filtered to the opened row's
     ancestors (shared TreeGrid, as MIS Reports). */
  const treeFetch = async (depth, anc) => {
    const gb = dims.slice(0, depth + 1);
    const dc = [...(body.dim_conds || []), ...Object.entries(anc).map(([k, v]) => (v === ''
      ? { col: k, op: 'blank' } : { col: k, op: 'in', vals: [v] }))];
    const { data } = await getSfVertInvArtResult({ ...body, dims: gb, dim_conds: dc, sort_col: null, page: 1, limit: 2000 });
    return arrayTreeLevel(data, gb, { keep: c => shown(c) && (measures.has(c) || isPct(c)), label: c => labels[c] || c });
  };

  const pickDate = (d) => {
    if (!d || d === meta?.asOf) return;
    setAsOf(d); setRes(null); loadMeta(d);
  };

  const doBuild = async () => {
    setBuilding(true);
    const t = toast.loading(`Rebuilding ${meta?.asOf}… (~45 s)`);
    try {
      await buildSfVertInvArt({ as_of: meta?.asOf });
      toast.success('Rebuilt from the sources', { id: t });
      loadMeta(meta?.asOf);
    } catch (e) {
      toast.error(e.response?.data?.detail || e.message, { id: t, duration: 10000 });
    } finally { setBuilding(false); }
  };

  const doExport = async () => {
    setExporting(true);
    const t = toast.loading('Building CSV…');
    try {
      const { data } = report
        ? await exportSfInvReport({ slug: report.slug, as_of: body.as_of, col_filters: body.col_filters,
                                    search: body.search, sort_col: body.sort_col, sort_dir: body.sort_dir,
                                    dim_conds: body.dim_conds, meas_conds: body.meas_conds, units })
        : await exportSfVertInvArt({ ...body, units });
      save(data, `${report ? report.slug : 'VERTICAL_INVENTORY_ARTICLE'}_${meta?.asOf || ''}${units === 'kl' ? '_K_LAKH' : ''}.csv`);
      toast.success('Downloaded', { id: t });
    } catch (e) {
      let msg = e.response?.data?.detail || e.message;
      if (e.response?.data instanceof Blob) {
        try { msg = JSON.parse(await e.response.data.text()).detail || msg; } catch { /* keep msg */ }
      }
      toast.error(msg, { id: t, duration: 12000 });
    } finally { setExporting(false); }
  };

  const measures = measSet;
  const attrs = useMemo(() => new Set(meta?.attrs || []), [meta]);
  // The result names the plan months (NOV-26 SALE-Q ...) against the as-of date it read.
  const labels = { ...(meta?.labels || {}), ...(res?.labels || {}) };
  const fmtAttr = (v) => (v === null || v === undefined || v === '' ? '—'
    : Number(v).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
  const fmt = (c, v) => {
    if (v === null || v === undefined || v === '') return '—';
    const n = Number(v);
    if (isPct(c)) return `${n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%`;
    const scaled = units === 'kl' ? n / (c.endsWith('_Q') ? 1000 : 100000) : n;
    return scaled.toLocaleString('en-IN', { minimumFractionDigits: units === 'kl' ? 3 : 0,
                                            maximumFractionDigits: units === 'kl' ? 3 : 0 });
  };
  const cols = res?.columns || [];
  // FATHER / CHILD report (a saved report with a grid): <m>_PCT = share of the father, and each
  // father's blocks follow one another (no TOTAL row since 2026-09-28). The footer is the fathers' total.
  const isPct = (c) => c.endsWith('_PCT');
  const gridIdx = res?.grid ? cols.indexOf('GRID_COL') : -1;
  const totalPages = res ? Math.max(1, Math.ceil(res.total / pageSize)) : 1;
  const nFilters = Object.values(colFilters).reduce((n, v) => n + v.length, 0);
  const toggleSort = (c) => setSort(s => ({ col: c, dir: s.col === c && s.dir === 'asc' ? 'desc' : 'asc' }));
  const toggleDim = (d) => setDims(v => {
    const next = v.includes(d) ? v.filter(x => x !== d) : [...v, d];
    return next.length ? next : v;
  });
  const pmPrefix = meta?.pmPrefix || 'PM:';
  const smPrefix = meta?.smPrefix || 'SM:';
  const dimLabel = (d) => DIM_LABEL[d] || (d.startsWith(pmPrefix) ? d.slice(pmPrefix.length)
    : d.startsWith(smPrefix) ? d.slice(smPrefix.length) : d);
  const pmPicked = dims.filter(d => d.startsWith(pmPrefix) || d.startsWith(smPrefix));
  const b = meta?.build;
  const srcDays = b?.sources || {};
  // Toolbar: only measure / % / attribute columns can be hidden - the Group-by columns never are.
  const shown = (c) => !hiddenCols.includes(c);
  const viewCols = cols.filter(shown);
  const hideable = cols.filter(c => measures.has(c) || isPct(c) || attrs.has(c)).map(c => ({ id: c, label: labels[c] || c }));
  // Every level the Rows-by chips may add: the page's own dims, then store- and product-master
  // columns ('SM:<col>' / 'PM:<col>'), labelled by where they come from.
  const levelLabel = (d) => (d.startsWith(pmPrefix) ? `${d.slice(pmPrefix.length)} (product)`
    : d.startsWith(smPrefix) ? `${d.slice(smPrefix.length)} (store)` : dimLabel(d));
  const rowLevels = [...new Set([...(meta?.dims || []), ...dims,
    ...(meta?.smCols || []).map(c => smPrefix + c), ...(meta?.pmCols || []).map(c => pmPrefix + c)])]
    .map(d => ({ key: d, label: levelLabel(d) }));
  const parentDims = DEFAULT_DIMS.filter(d => !['GEN_ART', 'CLR', 'ART'].includes(d));

  return (
    <div className="p-6 space-y-4">
      {report ? (
      <div>
        <div className="flex items-center gap-2">
          <Link to="/sf-mis-inv-reports" className="text-sm text-gray-500 hover:text-sky-600">← Inventory Reports</Link>
          <h1 className="flex items-center gap-2 text-xl font-bold text-gray-800 dark:text-gray-100">
            <Rows3 className="text-indigo-500" size={22} /> {report.name}
          </h1>
        </div>
        {report.description && <p className="mt-1 text-sm text-gray-500 dark:text-gray-400 max-w-4xl">{report.description}</p>}
      </div>
      ) : (
      <div>
        <h1 className="flex items-center gap-2 text-2xl font-bold text-gray-800 dark:text-gray-100">
          <Rows3 className="text-indigo-500" size={26} />
          Snowflake MIS — Vertical Inventory Report · Article Level
        </h1>
        <p className="mt-1 text-sm text-gray-500 dark:text-gray-400 max-w-4xl">
          Plant × ARTICLE × SLOC (article = the source's MATNR, with its SEG / DIV / SUB_DIV / MJ / GEN_ART / CLR),
          opening / closing / negative stock — the Vertical Inventory report without the article summed away. ET_STOCK_DATA LGORTs:
          stores 0001–0099, DCs 0032 / 0042 / 0044 / 0099, hubs 0032 / 0033 / 0044 / 0099 (0099 = stock in transit); DCs also show their LQUA bins for 0001 (MSA_…; the V02 bins by LAGP status as MSA_V02_FRESH / MSA_V02_GRT);
          PTL, RDC-PRD and hub PRD sit at the receiving store, and hubs also show their own HUB_FRESH / HUB_GRT.
          STO picking pending shows at the picking DC as PICK_PENDING and at the receiving store as ST_STO_PEN (latest
          ZWM_PICKING_PEN_PRD_RFC_SF day only, closing only) — the same pieces, so do not add the two.
          Articles are SEG APP / GM / MKT / NT (hard tags, packing), DIV not SCRAP, counted in pieces (EA) — fabric, trims and SCRAP are left out. OP and CL are net stock (negative articles included); NEG-CL shows the negatives alone.
          IN / OUT are the moves between the two readings (MATDOC for ET_STOCK_DATA rows, LTAP for DC bins), so OP + IN − OUT = CL there.
          GI-201 / GI-241 are the net goods issues to cost centre / asset (less 202 / 242 reversals) since 01-Jun-2025, a running total as at the build (not the as-of day), on their own SRC GI-201 / GI-241 rows at the last issue SLOC.
        </p>
      </div>
      )}

      <div className={`space-y-4 ${fullCls(full)}`}>
      <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-3 space-y-3">
        <ReportToolbar
          presets={{
            storageKey: `mis.presets.vertInvArt.${report?.slug || 'page'}`,
            builtin: report
              ? [{ name: 'Report default', dims: rdef.group_by || DEFAULT_DIMS, sel: {}, hdr: {}, hiddenCols: [], units: rdef.units === 'raw' ? 'raw' : 'kl' }]
              : [
                { name: 'Article level (default)', dims: DEFAULT_DIMS, sel: {}, hdr: {}, hiddenCols: [], units: 'kl' },
                { name: 'Plant × MJ (no article)', dims: parentDims, sel: {}, hdr: {}, hiddenCols: [], units: 'kl' },
              ],
            snapshot: () => ({ dims, sel, hdr, hiddenCols, units }),
            onApply: (p) => {
              // A saved report's Group-by is its definition - locked.
              if (!report && p.dims?.length) setDims(p.dims);
              if (p.sel) setSel(p.sel);
              if (p.hdr) setHdr(p.hdr);
              setHiddenCols(p.hiddenCols || []);
              if (p.units) setUnits(p.units);
            },
          }}
          mode={mode} onMode={setMode} treeAvailable={!report && dims.length > 0}
          jumpRef={gridRef}
          filterCount={Object.keys(colFilters).length + Object.keys(hdr).length}
          filtersOpen={showFilters} onFilters={() => setShowFilters(v => !v)}
          onClearFilters={() => { setSel({}); setHdr({}); }}
          unit={units} onUnit={setUnits}
          unitOptions={[{ key: 'raw', label: '₹ / Pcs', title: 'Raw: pieces and rupees' },
                        { key: 'kl', label: 'K / Lakh', title: 'Quantity in thousands, value in lakhs (as in the sample workbook)' }]}
          columns={hideable} hiddenCols={hiddenCols} onHiddenCols={setHiddenCols}
          onExcel={pageCan('export') ? () => (res ? doExport() : toast('Nothing to export yet')) : undefined}
          exporting={exporting}
          excelTitle="Downloads the CSV: the whole filtered selection at the chosen grouping and units, with the format headers."
          full={full} onFull={() => setFull(f => !f)}
        rowsBy={!!report ? undefined : { levels: rowLevels, value: dims, onChange: setDims, label: 'Drill path' }}
        />
        {(!!report) && (
          <div className="border-t border-gray-100 dark:border-gray-700 pt-2">
            <RowsByChips levels={rowLevels} value={dims} onChange={setDims} disabled={!!report}
            right={report ? 'Fixed by the report' : undefined} />
          </div>
        )}
      </div>
      <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-3 space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <label className="text-[11px] uppercase tracking-wide font-semibold text-gray-500">As of</label>
          <input type="date" value={asOf} max={meta?.latestEtDate || undefined}
            onChange={e => pickDate(e.target.value)} disabled={metaBusy || building}
            className="text-xs border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 bg-white dark:bg-gray-800" />

          <div className="flex items-center gap-1.5 border border-gray-300 dark:border-gray-600 rounded-lg px-2 bg-white dark:bg-gray-800">
            <Search size={13} className="text-gray-400 shrink-0" />
            <input value={searchLive} onChange={e => setSearchLive(e.target.value)}
              placeholder="plant, name, MJ, SLOC or article…" className="text-xs py-2 w-56 bg-transparent focus:outline-none" />
            {searchLive && <button onClick={() => setSearchLive('')} className="text-gray-400 hover:text-gray-600"><X size={12} /></button>}
          </div>

          <div className="inline-flex rounded-lg border border-gray-300 dark:border-gray-600 overflow-hidden"
            title="K · Lakh: quantity in thousands, value in lakhs (as in the sample workbook). Raw: pieces and rupees.">
            {[['kl', 'K · Lakh'], ['raw', 'Raw']].map(([k, lbl]) => (
              <button key={k} onClick={() => setUnits(k)}
                className={`text-xs px-2.5 py-2 transition ${units === k ? 'bg-indigo-500 text-white'
                  : 'text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-800'}`}>{lbl}</button>
            ))}
          </div>

          <button onClick={() => setShowFilters(v => !v)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-2 text-xs font-semibold hover:bg-gray-50 dark:hover:bg-gray-800">
            <SlidersHorizontal size={13} /> Filters
            {nFilters > 0 && <span className="rounded-full bg-indigo-500 text-white px-1.5 py-0.5 text-[10px] font-semibold">{nFilters}</span>}
            <ChevronDown size={12} className={`transition-transform ${showFilters ? 'rotate-180' : ''}`} />
          </button>

          <button onClick={doBuild} disabled={!meta || building || metaBusy || !pageCan('sync')}
            title={pageCan('sync') ? 'Re-read every source for this as-of date and replace its stored slice (~45 s)' : pageDenyTitle('sync')}
            className="inline-flex items-center gap-1.5 rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-2 text-xs font-semibold hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-50">
            {building ? <Loader2 size={13} className="animate-spin" /> : <Hammer size={13} />} Rebuild
          </button>

          <button onClick={() => load()} disabled={!meta || busy}
            className="inline-flex items-center gap-1.5 rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-2 text-xs font-semibold hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-50">
            <RefreshCw size={13} /> Refresh
          </button>

          <button onClick={doExport} disabled={exporting || !res || !pageCan('export')}
            title={!pageCan('export') ? pageDenyTitle('export') : 'The whole filtered selection at the chosen grouping and units, with the format headers.'}
            className="ml-auto inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50">
            {exporting ? <Loader2 size={13} className="animate-spin" /> : <Download size={13} />} CSV
          </button>
        </div>

        {report ? (
        /* A saved report's shape is its definition: shown, not editable here (Edit on the
           Inventory Reports page changes it). Saved filters apply server-side, on top of any picked below. */
        <p className="text-[11px] text-gray-500 dark:text-gray-400 leading-5">
          <span className="font-semibold uppercase tracking-wide mr-1">Group by</span>
          {(rdef.group_by || []).map(dimLabel).join(' × ')}
          <span className="mx-2 text-gray-300">|</span>
          <span className="font-semibold uppercase tracking-wide mr-1">Measures</span>
          {(rdef.measures || []).map(m => labels[m] || m).join(', ')}
          {planCols.length > 0 && (<>
            <span className="mx-2 text-gray-300">|</span>
            <span className="font-semibold uppercase tracking-wide mr-1">Plan</span>
            {(rdef.plan_measures || []).join(', ')} · {(rdef.plan_months || []).join(', ')}
          </>)}
          {Object.keys(rdef.filters || {}).length > 0 && (<>
            <span className="mx-2 text-gray-300">|</span>
            <span className="font-semibold uppercase tracking-wide mr-1">Saved filters</span>
            {Object.entries(rdef.filters).map(([c, v]) => `${c}: ${v.length > 4 ? `${v.slice(0, 4).join(', ')} +${v.length - 4}` : v.join(', ')}`).join(' · ')}
          </>)}
          {[...(rdef.dim_filters || []), ...(rdef.col_filters || [])].length > 0 && (<>
            <span className="mx-2 text-gray-300">|</span>
            <span className="font-semibold uppercase tracking-wide mr-1">Conditions</span>
            {[...(rdef.dim_filters || []), ...(rdef.col_filters || [])].map(c => `${labels[c.col] || dimLabel(c.col)} ${c.op}${
              Array.isArray(c.vals) ? ` ${c.vals.slice(0, 3).join(', ')}${c.vals.length > 3 ? ' …' : ''}` : c.v1 !== undefined ? ` ${c.v1}${c.v2 !== undefined ? `–${c.v2}` : ''}` : ''}`).join(' · ')}
          </>)}
        </p>
        ) : (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] uppercase tracking-wide font-semibold text-gray-500 mr-1">Group by</span>
          {[...(meta?.dims || []), ...pmPicked].map(d => {
            const at = dims.indexOf(d);
            return (
              <button key={d} onClick={() => toggleDim(d)}
                title={at >= 0 ? `column ${at + 1} — click to remove` : 'click to add as the last column'}
                className={`inline-flex items-center gap-1 text-[11px] px-2 py-1 rounded-full border transition ${at >= 0
                  ? 'bg-indigo-500 text-white border-indigo-500'
                  : 'border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:border-indigo-300'}`}>
                {at >= 0 && <span className="rounded-full bg-white/25 px-1 text-[9px] font-semibold">{at + 1}</span>}
                {dimLabel(d)}
                {(d.startsWith(pmPrefix) || d.startsWith(smPrefix)) && <X size={10} />}
              </button>
            );
          })}
          {(meta?.smCols || []).length > 0 && (
            <select value="" onChange={e => { const c = e.target.value; if (c) setDims(v => (v.includes(smPrefix + c) ? v : [...v, smPrefix + c])); }}
              title="Group by any store-master column - the store hierarchy (ZONE, REG, AREA, STATE, RDC ...) first"
              className="text-[11px] px-1.5 py-1 rounded-full border border-dashed border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 text-gray-600 dark:text-gray-300">
              <option value="">+ store-master column…</option>
              {meta.smCols.filter(c => !dims.includes(smPrefix + c)).map(c => <option key={c} value={c}>{c}</option>)}
            </select>
          )}
          {(meta?.pmCols || []).length > 0 && (
            <select value="" onChange={e => { const c = e.target.value; if (c) setDims(v => (v.includes(pmPrefix + c) ? v : [...v, pmPrefix + c])); }}
              title="Group by any product-master column (joined on the article)"
              className="text-[11px] px-1.5 py-1 rounded-full border border-dashed border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 text-gray-600 dark:text-gray-300">
              <option value="">+ product-master column…</option>
              {meta.pmCols.filter(c => !dims.includes(pmPrefix + c)).map(c => <option key={c} value={c}>{c}</option>)}
            </select>
          )}
          <button onClick={() => setDims(DEFAULT_DIMS)} className="text-[11px] text-indigo-600 dark:text-indigo-400 hover:underline ml-1">reset</button>
          <span className="text-[10px] text-gray-400 ml-1">columns follow the click order; stock is summed over whatever is unticked</span>
        </div>
        )}

        {showFilters && (
          <div className="mt-2 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {(meta?.filterCols || []).map(c => (
              <ValuePicker key={c} col={c} options={meta.options?.[c] || []}
                value={sel[c] || []} onChange={(v) => setSel(s => ({ ...s, [c]: v }))} />
            ))}
            {nFilters > 0 && (
              <button onClick={() => setSel({})} className="self-start text-[11px] text-rose-600 dark:text-rose-400 hover:underline">clear all filters</button>
            )}
          </div>
        )}

        {metaBusy && !meta && (
          <p className="text-[11px] text-gray-400"><Loader2 size={11} className="inline animate-spin mr-1" />
            reading the build — the first open of a date builds it (~45 s, ~23M rows)…</p>
        )}
        {b && (
          <p className="text-[11px] text-gray-500 dark:text-gray-400 leading-5">
            <span className="font-semibold">CL / OP DAYS</span>{' '}
            {[['ET_STOCK_DATA', 'et'], ['LQUA', 'lq'], ['PTL', 'ptl'], ['RDC-PRD', 'bcg'], ['HUB-PRD', 'hub'], ['PICK', 'pick'], ['ST_STO_PEN', 'sto']].map(([t, k]) => (
              <span key={k} className="mr-3">
                <span className="font-mono">{t}</span>{' '}
                <span className={srcDays[`${k}_cl`] && srcDays[`${k}_cl`] !== meta.asOf ? 'text-amber-600 font-semibold' : ''}>{srcDays[`${k}_cl`] || 'no data'}</span>
                {' / '}{srcDays[`${k}_op`] || '—'}
              </span>
            ))}
            <br />built {b.builtAt?.replace('T', ' ').slice(0, 16)} by {b.builtBy} in {b.secs}s · {b.rows?.toLocaleString('en-IN')} stored rows
          </p>
        )}
      </div>

      {/* An opened Inventory Report: the MIS report view's Raw / Format export, template and
          Write to folder, carrying exactly what the grid shows. */}
      {report && (
        <InvReportTools report={report} units={units} disabled={!res}
          scope={{ as_of: body.as_of, col_filters: body.col_filters, search: body.search,
                   dim_conds: body.dim_conds, meas_conds: body.meas_conds,
                   sort_col: body.sort_col, sort_dir: body.sort_dir }} />
      )}

      {/* No total cards on an opened Inventory Report either (user ask 2026-09-28). */}
      {res && !report && (
        <div className="grid gap-2" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(160px, 1fr))' }}>
          {CARD.filter(([k]) => res.totals && k in res.totals).map(([k, lbl]) => (
            <div key={k} title={HINT[k] || lbl} className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-2.5">
              <div className="text-[11px] uppercase tracking-wide font-semibold text-gray-500">{lbl}</div>
              <div className={`mt-0.5 text-lg font-bold tabular-nums ${k.startsWith('NEG') ? 'text-rose-600' : 'text-gray-800 dark:text-gray-100'}`}>
                {fmt(k, res.totals?.[k])}
              </div>
              <div className="text-[10px] text-gray-400">{units === 'kl' ? (k.endsWith('_Q') ? 'thousand pcs' : 'Rs lakh') : (k.endsWith('_Q') ? 'pcs' : 'Rs')}</div>
            </div>
          ))}
        </div>
      )}

      <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 overflow-hidden">
        <div className="flex items-center justify-between px-3 py-2 border-b border-gray-200 dark:border-gray-700 text-xs">
          <span className="text-gray-500">
            {busy ? <><Loader2 size={12} className="inline animate-spin mr-1" />loading…</>
                  : res ? `showing ${res.rows.length} of ${res.total.toLocaleString('en-IN')} row(s)${(nFilters || search) ? ' after filters' : ''}` : ''}
          </span>
          <span className="flex items-center gap-2">
            <select value={pageSize} onChange={e => setPageSize(Number(e.target.value))} disabled={busy}
              title="Rows per page — the CSV always carries the whole filtered selection"
              className="px-1.5 py-1 rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800">
              {PAGE_SIZES.map(n => <option key={n} value={n}>{n.toLocaleString('en-IN')} / page</option>)}
            </select>
            <button onClick={() => setPage(p => Math.max(1, p - 1))} disabled={page <= 1 || busy}
              className="px-2 py-1 rounded border border-gray-300 dark:border-gray-600 disabled:opacity-40">Prev</button>
            <span className="text-gray-500">page {page.toLocaleString('en-IN')} / {totalPages.toLocaleString('en-IN')}</span>
            <button onClick={() => setPage(p => Math.min(totalPages, p + 1))} disabled={page >= totalPages || busy}
              className="px-2 py-1 rounded border border-gray-300 dark:border-gray-600 disabled:opacity-40">Next</button>
          </span>
        </div>
        <div ref={gridRef} className="overflow-auto" style={{ maxHeight: full ? 'calc(100vh - 260px)' : '62vh' }}>
          {mode === 'tree' ? (
            <TreeGrid levels={dims.map(c => ({ key: c, label: dimLabel(c) }))} resetKey={JSON.stringify(body)}
              fmt={(c, v) => (v === '' || v == null ? '' : fmt(c, v))} fetchLevel={treeFetch} />
          ) : (<>
          <table className="min-w-full text-xs">
            <thead className="sticky top-0 z-10 bg-gray-50 dark:bg-gray-900">
              <tr>
                {viewCols.map(c => (
                  <th key={c} title={HINT[c] || labels[c] || c}
                    className={`px-2 py-2 whitespace-nowrap font-semibold border-b border-gray-200 dark:border-gray-700 select-none align-top ${hdr[c] ? 'bg-sky-50 dark:bg-sky-900/30' : ''} ${measures.has(c) ? 'text-right text-indigo-700 dark:text-indigo-300' : isPct(c) ? 'text-right text-emerald-700 dark:text-emerald-300' : attrs.has(c) ? 'text-right text-gray-700 dark:text-gray-200' : 'text-left text-gray-700 dark:text-gray-200'}`}>
                    <span className={`inline-flex items-center gap-1 ${measures.has(c) || attrs.has(c) || isPct(c) ? 'flex-row-reverse' : ''}`}>
                      <button type="button" onClick={() => toggleSort(c)} className="inline-flex items-center gap-1 hover:text-sky-600">
                        {labels[c] || dimLabel(c)}
                        {sort.col === c && (sort.dir === 'asc' ? <ArrowUp size={10} /> : <ArrowDown size={10} />)}
                      </button>
                      {/* MAP is a per-article attribute, not a group column or a total - no filter of its own. */}
                      {!attrs.has(c) && !isPct(c) && (
                        <ColumnMenu col={c} label={labels[c] || dimLabel(c)} meas={measures.has(c)}
                          sortCol={sort.col} sortDir={sort.dir}
                          onSort={(col, dir) => setSort({ col, dir: dir || (sort.col === col && sort.dir === 'asc' ? 'desc' : 'asc') })}
                          cond={hdr[c] || null} onCond={setHdrCond} loadValues={loadVals} />
                      )}
                    </span>
                    {hdr[c] && (
                      <p className="text-[9px] font-normal text-sky-700 dark:text-sky-300 truncate max-w-[170px]"
                        title={`${condLabel(hdr[c])}${measures.has(c) && units === 'kl' ? ' (in K · Lakh)' : ''}`}>
                        {condLabel(hdr[c])}
                      </p>
                    )}
                  </th>
                ))}
              </tr>
              {/* No TOTAL row on an opened Inventory Report (user ask 2026-09-28). */}
              {res && !report && (
                <tr className="bg-indigo-50/70 dark:bg-indigo-900/20">
                  {viewCols.map((c, j) => (
                    <td key={c} className={`px-2 py-1 whitespace-nowrap font-semibold tabular-nums border-b border-gray-200 dark:border-gray-700 ${measures.has(c) ? 'text-right' : ''}`}>
                      {measures.has(c) ? fmt(c, res.totals?.[c]) : (j === 0 ? 'TOTAL' : '')}
                    </td>
                  ))}
                </tr>
              )}
            </thead>
            <tbody>
              {(res?.rows || []).map((r, i) => (
                <tr key={i} className={gridIdx >= 0 && r[gridIdx] === 'TOTAL'
                  ? 'bg-amber-50 dark:bg-amber-900/20 font-semibold border-t border-amber-200 dark:border-amber-800'
                  : 'odd:bg-white even:bg-gray-50/60 dark:odd:bg-gray-800 dark:even:bg-gray-800/50'}>
                  {r.map((v, j) => {
                    const c = cols[j];
                    if (!shown(c)) return null;
                    const m = measures.has(c) || isPct(c);
                    if (attrs.has(c)) return <td key={j} className="px-2 py-1 whitespace-nowrap text-right tabular-nums">{fmtAttr(v)}</td>;
                    return (
                      <td key={j} className={`px-2 py-1 whitespace-nowrap ${m ? 'text-right tabular-nums' : ''} ${m && !v ? 'text-gray-300 dark:text-gray-600' : ''} ${m && v < 0 ? 'text-rose-600' : ''}`}>
                        {m ? fmt(c, v) : (v === '' || v === null ? '—' : v)}
                      </td>
                    );
                  })}
                </tr>
              ))}
              {!busy && res && !res.rows.length && (
                <tr><td colSpan={cols.length || 1} className="px-3 py-6 text-center text-gray-400">No row matches these filters.</td></tr>
              )}
            </tbody>
          </table>
          </>)}
        </div>
      </div>
      </div>
    </div>
  );
}
