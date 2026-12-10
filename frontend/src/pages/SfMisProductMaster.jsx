import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { Loader2, RefreshCw, Download, Package, Search, ArrowUp, ArrowDown, X,
         SlidersHorizontal, ChevronDown, Columns3 } from 'lucide-react';
import toast from 'react-hot-toast';
import { getSfProdMasterParams, getSfProdMasterResult, exportSfProdMaster } from '../services/api';
import { pageCan, pageDenyTitle } from '../services/permGate';

/* Snowflake MIS — PRODUCT MASTER, a read-only window onto V2RETAIL.SILVER.VW_PRODUCT_MASTER.

   THE SAME MASTER EVERY MIS PAGE ALREADY ENRICHES FROM. It is what the Variant Article grid joins
   for DIV / SUB_DIV / ART_TYPE / vendor and the colour-and-size rationalisation names, what stamps
   MAJ_CAT and SEG onto the day-wise facts, and what the report builder's product dimensions are
   read through. The sidebar carried a Store Master and no Product Master, so the one attribute set
   a reader could not look up was the one under every article number on the screen.

   READ-ONLY, AND NOT AS A POLICY — THERE IS NOTHING TO UPLOAD. The MIS Store Master is a workbook
   the MIS team loads into its own table. This is a VIEW over SAP (MARA + MAKT + the ZMC hierarchy
   + the LFA1/BUT000 vendor walk + ET_ART_BROADER_MENU_DATA + the two rationalisation maps): a row
   appears when SAP creates the article, so there is no file, no template and no delete.

   NOT THE UPLOADED PRODUCT MASTER AT /aks/product-master. That one is AKS_SILVER.SLV_DIM_PRODUCT,
   one row per MAJ_CAT (~443 categories, ASP / ACP / density / bookfold), and it drives the plan
   engines. This is one row per 13-digit ARTICLE, 3.71M of them. Two masters, two grains, two
   modules — exactly like the two store masters.

   122 COLUMNS, SO THE GRID OPENS ON 20. The picker holds the rest, grouped the way the server
   groups them, and ticking one costs nothing extra: the projection rides the same query. */

const PAGE_SIZE = 200;
const nFmt = (n) => (n === null || n === undefined || n === ''
  ? '—' : Number(n).toLocaleString('en-IN'));

const save = (blob, name) => {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name; a.click();
  URL.revokeObjectURL(url);
};

/* A tick-list with its OWN search box, which is what makes the long ones usable: major category
   has 4,234 values and macro MVGR 1,017. The short ones (segment has 6) cost nothing by having it.
   Values are the column's own, read from the view — never a hand-kept vocabulary. */
function ValuePicker({ col, options, value, onChange }) {
  const [q, setQ] = useState('');
  const shown = useMemo(() => {
    const t = q.trim().toLowerCase();
    const list = t ? options.filter(o => String(o).toLowerCase().includes(t)) : options;
    // Capped at 400 drawn rows. A 4,234-row list re-renders on every keystroke otherwise, and
    // nobody scrolls past the first screen anyway — they type. The count below says what is hidden.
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
            <p className="text-[10px] text-gray-400 px-1.5 py-1">
              {nFmt(options.length - shown.length)} more — type to narrow
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

/* What a column MEANS where the name does not say it, or says something it does not mean. Shown as
   the header tooltip, so the traps are where the column is rather than in a note nobody scrolls to. */
const COL_NOTES = {
  MRP: 'NOT A PRICE. The view maps SAP FASHGRD here — a fashion GRADE letter, 4 distinct values '
     + 'across the whole master. The name came with the view and every page reading it inherits it.',
  ART_STATUS: 'ALWAYS BLANK. VW_PRODUCT_MASTER selects literal NULL for this column — 0 non-null '
            + 'rows of 3.71M. The column is listed because it is part of the master; it is not '
            + 'sourced yet.',
  NATURE_OF_ARTICLE: 'ALWAYS BLANK — selected as literal NULL inside the view, exactly like '
                   + 'ART_STATUS.',
  SSN: 'EMPTY FOR NOW (text). Added 15-Oct-2026 (db-scripts/484) with no source yet.',
  PAK_SZ: 'PACK SIZE (integer) = SAP MARM.UMREZ for unit PAK (BRONZE.MARM_PAK), db-scripts/535. '
        + 'Blank when the article has no PAK unit — about 235K of 3.84M articles carry one.',
  REF_ART: 'REFERENCE ARTICLE (text) = SAP MARA.BISMT (old material no.), db-scripts/535, leading '
         + 'zeros stripped. Text, not a number: some values are alphanumeric (e.g. C55618). Often '
         + 'equals the article itself. Blank on about 2.5M articles.',
  ATT_TYP: 'ARTICLE CATEGORY (text) = SAP MARA.ATTYP, db-scripts/551: 00 single, 01 generic, '
         + '02 variant, 11 set. Text so the leading zero is kept.',
  NOMINATION: 'NOMINATED / NON-NOMINATED = fabric-vendor nomination from the article-creation portal '
            + '(BRONZE.ARTICLE_CREATION_EXTRACTION_RESULTS_FLAT, m_fab_vdr), at generic-article grain: every '
            + 'colour and size of a style carries the same value. Articles the portal has no value for read NON-NOMINATED.',
  AVG_DENSITY: 'BRONZE.BUDGET_AVG_DENST_CO_DENST.AVG_DENSCITY, joined on MAJOR_CATEGORY_DESCRIPTION '
             + '= MJ (category grain: every article of one major category carries the same value). '
             + 'Blank where the budget table has no row for the category.',
  ACC_DENSITY: 'BRONZE.BUDGET_AVG_DENST_CO_DENST.ACC_DENSCITY, joined on MAJOR_CATEGORY_DESCRIPTION '
             + '= MJ, same grain and same blanks as AVG_DENSITY.',
  MERCHANDISE_CATEGORY_DESCRIPTION: 'THE SAME SOURCE COLUMN AS MAJOR_CATEGORY_DESCRIPTION '
    + '(MC_DESC), under a second name — identical on every row, 4,234 values each. Both are kept '
    + 'because both names are in use downstream.',
  MAJOR_CATEGORY_DESCRIPTION: 'MC_DESC from the ZMC hierarchy, joined on the merchandise category '
    + '(MATKL). The same value also appears as MERCHANDISE_CATEGORY_DESCRIPTION.',
  NEW_COLOR_DESC: "The rationalised colour — what merchandising renamed SAP's COLOR to, falling "
    + 'back to COLOR itself where the map has no entry. So it is never blank where COLOR is not, '
    + 'and you cannot read "was this mapped?" off it alone: compare it to COLOR.',
  NEW_SIZE_DESC: 'The rationalised size (XXL → 2XL), falling back to SIZE1 where the map has no '
    + 'entry. Almost an identity: 135 of the map\'s 138 rows spell the two the same.',
  COLOR_MAP_DATE: "The colour MAP's own stamp, not the article's — one value across the whole "
                + 'master.',
  SIZE_MAP_DATE: "The size MAP's own stamp, not the article's — one value across the whole master.",
  GEN_ARTICLE_NUMBER: 'The generic parent, LEFT(article, 10). Every colour and size of one style '
    + 'shares it — which is also the grain the M_* merchandising attributes are joined at.',
  GEN_ARTICLE_DESC: "The view repeats the VARIANT's description here (both come from MAKT.MAKTG), "
    + "so this is not the parent's own text. The Variant Article grid reads the parent row itself "
    + 'to get that.',
  MERGE_VENDOR_NAME: 'The vendor this one rolls up to, resolved by walking LFA1/BUT000 recursively '
                   + '— so a chain of renamed vendors reports its living head.',
};
const noteFor = (c) => COL_NOTES[c]
  || (c.startsWith('M_') ? 'Merchandising attribute, from ET_ART_BROADER_MENU_DATA. Joined at '
       + 'GENERIC article grain, so every colour and size of one style carries the same value.' : c);

export default function SfMisProductMaster() {
  const [meta, setMeta] = useState(null);
  const [sel, setSel] = useState({});              // {COL: [values]}
  const [search, setSearch] = useState('');
  const [searchLive, setSearchLive] = useState('');
  const [universe, setUniverse] = useState(false);
  const [visible, setVisible] = useState([]);      // the picked columns, in catalogue order
  const [res, setRes] = useState(null);
  const [busy, setBusy] = useState(false);
  const [page, setPage] = useState(1);
  const [sort, setSort] = useState({ col: '', dir: 'asc' });
  const [showFilters, setShowFilters] = useState(false);
  const [showCols, setShowCols] = useState(false);
  const [exporting, setExporting] = useState(false);
  const abort = useRef(null);
  const colRef = useRef(null);

  const loadMeta = useCallback((refresh) => {
    getSfProdMasterParams(refresh)
      .then(({ data }) => {
        setMeta(data);
        setVisible(v => (v.length ? v : (data.defaultCols || [])));
      })
      .catch(e => toast.error(e.response?.data?.detail || e.message));
  }, []);
  useEffect(() => { loadMeta(false); }, [loadMeta]);

  useEffect(() => {
    const h = e => { if (colRef.current && !colRef.current.contains(e.target)) setShowCols(false); };
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, []);

  // 3.7M rows behind a LIKE: a query per keystroke is a query per keystroke over all of it.
  useEffect(() => {
    const t = setTimeout(() => setSearch(searchLive), 400);
    return () => clearTimeout(t);
  }, [searchLive]);

  const colFilters = useMemo(() => {
    const f = {};
    for (const [k, v] of Object.entries(sel)) if (v?.length) f[k] = v;
    return f;
  }, [sel]);

  useEffect(() => { setPage(1); }, [colFilters, search, universe]);

  const load = useCallback(async () => {
    if (!meta) return;
    abort.current?.abort();
    const ac = new AbortController(); abort.current = ac;
    setBusy(true);
    try {
      const { data } = await getSfProdMasterResult(
        { col_filters: colFilters, search: search || null, universe,
          columns: visible.length ? visible : null,
          page, limit: PAGE_SIZE, sort_col: sort.col || null, sort_dir: sort.dir }, ac.signal);
      // Only the CURRENT request may land: a superseded one arriving late would overwrite newer
      // rows, and its finally would clear `busy` while this one is still running.
      if (abort.current === ac) setRes(data);
    } catch (e) {
      if (e.name !== 'CanceledError') toast.error(e.response?.data?.detail || e.message);
    } finally {
      if (abort.current === ac) setBusy(false);
    }
  }, [meta, colFilters, search, universe, visible, page, sort]);
  useEffect(() => { load(); }, [load]);

  const doExport = async () => {
    setExporting(true);
    const t = toast.loading('Building CSV…');
    try {
      const { data } = await exportSfProdMaster(
        { col_filters: colFilters, search: search || null, universe,
          columns: visible.length ? visible : null,
          sort_col: sort.col || null, sort_dir: sort.dir });
      save(data, 'PRODUCT_MASTER.csv');
      toast.success('Downloaded', { id: t });
    } catch (e) {
      let msg = e.response?.data?.detail || e.response?.data?.error || e.message;
      if (e.response?.data instanceof Blob) {
        try { msg = JSON.parse(await e.response.data.text()).detail || msg; } catch { /* keep msg */ }
      }
      toast.error(msg, { id: t, duration: 12000 });
    } finally { setExporting(false); }
  };

  const cols = res?.columns || [];
  const allCols = meta?.columns || [];
  const emptyCols = useMemo(() => new Set(meta?.emptyCols || []), [meta]);
  const totalPages = res ? Math.max(1, Math.ceil(res.total / PAGE_SIZE)) : 1;
  const nFilters = Object.values(colFilters).reduce((n, v) => n + v.length, 0);
  const toggleSort = (c) => setSort(s => ({ col: c, dir: s.col === c && s.dir === 'asc' ? 'desc' : 'asc' }));
  // Catalogue order, always — so a CSV taken after re-ticking lines up with one taken before, and
  // the server's own ordering rule and this one cannot disagree.
  const pickCol = (c) => setVisible(v => (v.includes(c)
    ? v.filter(x => x !== c)
    : allCols.filter(x => x === c || v.includes(x))));
  const st = meta?.stats;

  return (
    <div className="p-6 space-y-4">
      <div>
        <h1 className="flex items-center gap-2 text-2xl font-bold text-gray-800 dark:text-gray-100">
          <Package className="text-indigo-500" size={26} />
          Snowflake MIS — Product Master
        </h1>
        <p className="mt-1 text-sm text-gray-500 dark:text-gray-400 max-w-4xl">
          One row per <span className="font-semibold">13-digit article</span>, from{' '}
          <span className="font-mono text-[12px]">{meta?.table || 'SILVER.VW_PRODUCT_MASTER'}</span>{' '}
          — the same master this module enriches every report from. <span className="font-semibold">Read-only:</span>{' '}
          it is a view over SAP (MARA, the ZMC hierarchy, the vendor walk, the merchandising
          attributes and the colour / size rationalisation maps), so there is no file behind it to
          upload. The uploaded master at <span className="font-mono text-[12px]">/aks/product-master</span>{' '}
          is a different object at category grain and is not touched here.
        </p>
      </div>

      {st && (
        <div className="grid gap-2" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(190px, 1fr))' }}>
          {[['Articles', st.articles, '13-digit variants'],
            ['Generic parents', st.genArticles, 'LEFT(article, 10)'],
            ['Major categories', st.majCats, 'from the ZMC hierarchy'],
            ['In the MIS universe', st.universeRows, 'SEG APP / GM, category not blank'],
          ].map(([label, n, why]) => (
            <div key={label} className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-2.5">
              <div className="text-[11px] uppercase tracking-wide font-semibold text-gray-500">{label}</div>
              <div className="mt-0.5 text-lg font-bold tabular-nums text-gray-800 dark:text-gray-100">{nFmt(n)}</div>
              <div className="text-[11px] text-gray-400">{why}</div>
            </div>
          ))}
        </div>
      )}

      <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-3 space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1.5 border border-gray-300 dark:border-gray-600 rounded-lg px-2 bg-white dark:bg-gray-800">
            <Search size={13} className="text-gray-400 shrink-0" />
            <input value={searchLive} onChange={e => setSearchLive(e.target.value)}
              placeholder="article no. or description…"
              className="text-xs py-2 w-64 bg-transparent focus:outline-none" />
            {searchLive && (
              <button onClick={() => setSearchLive('')} className="text-gray-400 hover:text-gray-600">
                <X size={12} />
              </button>
            )}
          </div>

          {/* The MIS universe as a SWITCH, not as the default. Every MIS loader keeps SEG APP / GM
              with a non-blank category, so this is "only the articles that can ever reach a
              report" — but the page is a master viewer, and opening with 6 lakh rows silently
              hidden would be the page misrepresenting what it shows. */}
          <button onClick={() => setUniverse(v => !v)}
            title={'Keep only SEG APP / GM with a non-blank major category — the universe every MIS '
                 + 'loader keeps, so these are the articles that can appear in a report. Off by '
                 + 'default: this page shows the master as it stands.'}
            className={`text-xs px-2.5 py-2 rounded-lg border transition ${universe
              ? 'bg-indigo-500 text-white border-indigo-500'
              : 'border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300'}`}>
            MIS universe only
          </button>

          <button onClick={() => setShowFilters(v => !v)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-2 text-xs font-semibold hover:bg-gray-50 dark:hover:bg-gray-800">
            <SlidersHorizontal size={13} /> Filters
            {nFilters > 0 && (
              <span className="rounded-full bg-indigo-500 text-white px-1.5 py-0.5 text-[10px] font-semibold">{nFilters}</span>
            )}
            <ChevronDown size={12} className={`transition-transform ${showFilters ? 'rotate-180' : ''}`} />
          </button>

          <div className="relative" ref={colRef}>
            <button onClick={() => setShowCols(v => !v)} disabled={!allCols.length}
              className="inline-flex items-center gap-1.5 rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-2 text-xs font-semibold hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-50">
              <Columns3 size={13} /> Columns {allCols.length ? `${visible.length}/${allCols.length}` : ''}
            </button>
            {showCols && (
              <div className="absolute z-50 left-0 top-full mt-1.5 w-96 bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-xl shadow-2xl p-2">
                <div className="flex flex-wrap gap-2 pb-1.5 border-b border-gray-100 dark:border-gray-700 mb-1.5">
                  <button onClick={() => setVisible(allCols)} className="text-[11px] text-sky-600 hover:underline">show all</button>
                  <button onClick={() => setVisible(meta?.defaultCols || [])} className="text-[11px] text-indigo-600 hover:underline">default</button>
                  <button onClick={() => setVisible(allCols.filter(c => !c.startsWith('M_')))}
                    className="text-[11px] text-emerald-600 hover:underline">hide M_*</button>
                </div>
                <div className="max-h-80 overflow-y-auto space-y-2">
                  {(meta?.groups || []).map(g => (
                    <div key={g.label}>
                      <div className="flex items-center justify-between px-1 pb-0.5">
                        <span className="text-[10px] uppercase tracking-wide font-semibold text-gray-500">{g.label}</span>
                        <button onClick={() => setVisible(v => {
                            const on = g.cols.every(c => v.includes(c));
                            const next = new Set(v);
                            g.cols.forEach(c => (on ? next.delete(c) : next.add(c)));
                            return allCols.filter(c => next.has(c));
                          })}
                          className="text-[10px] text-sky-600 hover:underline">
                          {g.cols.every(c => visible.includes(c)) ? 'none' : 'all'}
                        </button>
                      </div>
                      {g.cols.map(c => (
                        <button key={c} onClick={() => pickCol(c)}
                          title={noteFor(c)}
                          className="flex w-full items-center gap-2 text-[11px] px-2 py-1 rounded text-left hover:bg-gray-100 dark:hover:bg-gray-700">
                          <span className={`w-3 h-3 shrink-0 rounded border ${visible.includes(c) ? 'bg-indigo-500 border-indigo-500' : 'border-gray-300 dark:border-gray-500'}`} />
                          <span className={`truncate font-mono ${emptyCols.has(c) ? 'text-gray-400 line-through' : ''}`}>{c}</span>
                        </button>
                      ))}
                    </div>
                  ))}
                </div>
                <p className="text-[10px] text-gray-400 pt-1.5 border-t border-gray-100 dark:border-gray-700 mt-1.5">
                  Struck-through columns are selected as NULL inside the view and are always blank.
                </p>
              </div>
            )}
          </div>

          <button onClick={() => loadMeta(true)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-2 text-xs font-semibold hover:bg-gray-50 dark:hover:bg-gray-800">
            <RefreshCw size={13} /> Refresh
          </button>

          <button onClick={doExport} disabled={exporting || !res || !pageCan('export')}
            title={!pageCan('export') ? pageDenyTitle('export') : "The whole filtered selection, not the page — streamed as CSV with the raw column names."}
            className="ml-auto inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50">
            {exporting ? <Loader2 size={13} className="animate-spin" /> : <Download size={13} />} CSV
          </button>
        </div>

        {showFilters && (
          <div className="mt-2 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {(meta?.filterCols || []).map(c => (
              <ValuePicker key={c} col={c} options={meta.options?.[c] || []}
                value={sel[c] || []}
                onChange={(v) => setSel(s => ({ ...s, [c]: v }))} />
            ))}
            {nFilters > 0 && (
              <button onClick={() => setSel({})}
                className="self-start text-[11px] text-rose-600 dark:text-rose-400 hover:underline">
                clear all filters
              </button>
            )}
          </div>
        )}

        {st && (
          <p className="text-[11px] text-gray-400">
            Colour map stamped {st.colorMapDate || '—'} · size map {st.sizeMapDate || '—'} ·
            newest article created {st.latestArticle || '—'}
            {meta?.cached ? ' · counts cached, Refresh re-reads them' : ''}
          </p>
        )}
      </div>

      <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 overflow-hidden">
        <div className="flex items-center justify-between px-3 py-2 border-b border-gray-200 dark:border-gray-700 text-xs">
          <span className="text-gray-500">
            {busy ? <><Loader2 size={12} className="inline animate-spin mr-1" />loading…</>
                  : res ? `showing ${res.rows.length} of ${nFmt(res.total)} article(s)`
                          + `${(nFilters || search || universe) ? ' after filters' : ''}` : ''}
          </span>
          <span className="flex items-center gap-2">
            <button onClick={() => setPage(p => Math.max(1, p - 1))} disabled={page <= 1 || busy}
              className="px-2 py-1 rounded border border-gray-300 dark:border-gray-600 disabled:opacity-40">Prev</button>
            <span className="text-gray-500">page {nFmt(page)} / {nFmt(totalPages)}</span>
            <button onClick={() => setPage(p => Math.min(totalPages, p + 1))} disabled={page >= totalPages || busy}
              className="px-2 py-1 rounded border border-gray-300 dark:border-gray-600 disabled:opacity-40">Next</button>
          </span>
        </div>
        <div className="overflow-auto" style={{ maxHeight: '62vh' }}>
          <table className="min-w-full text-xs">
            <thead className="sticky top-0 z-10 bg-gray-50 dark:bg-gray-900">
              <tr>
                {cols.map(c => (
                  <th key={c} onClick={() => toggleSort(c)} title={noteFor(c)}
                    className="px-2 py-2 whitespace-nowrap font-semibold text-left border-b border-gray-200 dark:border-gray-700 cursor-pointer select-none hover:bg-gray-100 dark:hover:bg-gray-800 text-gray-700 dark:text-gray-200">
                    <span className="inline-flex items-center gap-1">
                      {c}
                      {sort.col === c && (sort.dir === 'asc' ? <ArrowUp size={10} /> : <ArrowDown size={10} />)}
                    </span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {(res?.rows || []).map((r, i) => (
                <tr key={i} className="odd:bg-white even:bg-gray-50/60 dark:odd:bg-gray-800 dark:even:bg-gray-800/50">
                  {r.map((v, j) => (
                    <td key={j} className={`px-2 py-1 whitespace-nowrap ${v === '' || v === null ? 'text-gray-300 dark:text-gray-600' : ''}`}>
                      {v === '' || v === null ? '—' : v}
                    </td>
                  ))}
                </tr>
              ))}
              {!busy && res && !res.rows.length && (
                <tr><td colSpan={cols.length || 1} className="px-3 py-6 text-center text-gray-400">
                  No article matches these filters.
                </td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
