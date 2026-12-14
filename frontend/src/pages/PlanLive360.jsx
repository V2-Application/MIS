/* ── Plan Live 360 ───────────────────────────────────────────────────────────
   All four monthly plans on one key: Sale, Space, Transfer In (store × category)
   and Purchase (RDC × category, its own tab).

   WHY THIS IS NOT JUST A JOIN ON A SCREEN
     The four plans do not agree, and most of the reasons are legitimate:

       · They do not cover the same keys. For Sep-26 the union is 343,432
         store-categories, of which 83,692 have a sale plan and no transfer-in.
         Those rows show blank in the TRF columns and are one click away under
         "Sale, no TRF" — not silently dropped, and not shown as zero.

       · Sale months are FISCAL, transfer-in and purchase months are CALENDAR.
         The two sale columns describe overlapping, not identical, windows.

       · The plans can be built from DIFFERENT sale sessions. The banner at the
         top says so when they are. This is not theoretical — when this page was
         built the sale columns showed a plan saved 03 Sep while procurement had
         used one from 24 Aug, because the newer session wrote no day-wise rows.

     A combined grid that hides any of that is worse than four separate pages,
     because a reader who cannot see the cause assumes an arithmetic error.

   NULL IS NOT ZERO. A blank cell means that plan has no row for that key; 0.00
   means the plan says zero. The views never coalesce, and neither does this.

   Everything comes from four Snowflake views (db-scripts/355) through
   /api/aks-plan360. Nothing on this page writes.
   ------------------------------------------------------------------------- */
import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import {
  Layers, ChevronDown, ChevronUp, FileSpreadsheet, RefreshCw, Filter,
  Copy, Check, AlertTriangle, CheckCircle2, Store, Warehouse, Camera,
} from 'lucide-react';
import toast from 'react-hot-toast';
import { plan360Api } from '../services/akashApi';
import { pageCan, pageDenyTitle } from '../services/permGate';
import { useAuth } from '../contexts/useAuth';
import FilterDropdown from '../components/FilterDropdown';
import { copyText } from '../lib/clipboard';
import { COLS, GAPS, VIEW_NAME, groupSpans } from '../config/plan360Cols';
import { cssRect } from '../lib/uiZoom';

const PAGE_SIZE = 500;

const SOURCES = [
  { k: 'SALE',     label: 'Sale Plan',   cls: 'text-blue-600',   bg: 'bg-blue-50'   },
  { k: 'SPACE',    label: 'Space Plan',  cls: 'text-violet-600', bg: 'bg-violet-50' },
  { k: 'TRF',      label: 'Transfer In', cls: 'text-green-600',  bg: 'bg-green-50'  },
  { k: 'PURCHASE', label: 'Purchase',    cls: 'text-orange-600', bg: 'bg-orange-50' },
];

const fmtDt = v => {
  if (!v) return null;
  const d = new Date(v);
  return isNaN(d) ? null : d.toLocaleString('en-IN',
    { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
};

export default function PlanLive360() {
  const api = useMemo(() => plan360Api(), []);
  const { hasPermission } = useAuth();
  const canExport = hasPermission('aks_plan360:export');

  const [grain,   setGrain]   = useState('store');
  const [months,  setMonths]  = useState([]);
  const [lineage, setLineage] = useState(null);
  const [snapshot, setSnapshot] = useState(null);
  const [refreshing, setRefreshing] = useState(false);
  const [monthId, setMonthId] = useState(null);
  const [metaLoading, setMetaLoading] = useState(true);

  const [rows,    setRows]    = useState([]);
  const [total,   setTotal]   = useState(0);
  const [page,    setPage]    = useState(1);
  const [loading, setLoading] = useState(false);
  const [summary, setSummary] = useState(null);

  const [scaled,    setScaled]    = useState(true);
  const [gap,       setGap]       = useState(null);
  const [exporting, setExporting] = useState(false);
  const [copied,    setCopied]    = useState(false);
  // Collapsed by default. The one-line digest above it carries the warnings,
  // and the grid is what the reader came for — expanded, the detail block cost
  // enough height to leave no rows on screen at all.
  const [showHealth, setShowHealth] = useState(false);

  const [sort,        setSort]        = useState({ col: null, dir: 'asc' });
  const [colFilters,  setColFilters]  = useState({});
  const [filterPanel, setFilterPanel] = useState(null);

  /* Refs alongside the state for sort / filters, for the same reason Month Plan
     Live keeps them: load() is called from handlers that fire before React has
     re-rendered with the new state, so reading state there would send the
     PREVIOUS sort with the new filter. */
  const sortRef       = useRef({ col: null, dir: 'asc' });
  const colFiltersRef = useRef({});
  const gapRef        = useRef(null);

  const cols  = COLS[grain];
  const gaps  = GAPS[grain];
  const bands = useMemo(() => groupSpans(cols), [cols]);

  /* Unit scaling, display-only and identical to Month Plan Live: Qty ÷ 1e3,
     Val ÷ 1e5. The views return raw units, so what is on screen in K/L mode is
     not what a Snowflake query of the same object returns — hence the tooltip
     on the toggle. NULL stays a dash at every scale. */
  const fmtCell = useCallback((v, t) => {
    if (v === null || v === undefined) return '—';
    if (t === 's') return String(v);
    if (t === 'b') return v ? '✓' : '·';
    const n = Number(v);
    if (isNaN(n)) return String(v);
    const scaledVal = !scaled ? n : t === 'q' ? n / 1e3 : t === 'v' ? n / 1e5 : n;
    return scaledVal.toLocaleString('en-IN', { maximumFractionDigits: 2 });
  }, [scaled]);

  // ── Month list, health and lineage ───────────────────────────
  const loadMeta = useCallback(async () => {
    setMetaLoading(true);
    try {
      const r = await api.getMonths();
      const ms = r.data.months || [];
      setMonths(ms);
      setLineage(r.data.lineage || null);
      setSnapshot(r.data.snapshot || null);
      setMonthId(prev => {
        if (prev && ms.some(m => m.month_id === prev)) return prev;
        /* Open on the first month that has all four plans, not simply the
           earliest. The spine's edges are months where only the space plan (or
           only TRF) exists, and opening there shows a grid of blanks. */
        const full = ms.find(m => Object.keys(m.sources || {}).length >= 4);
        return (full || ms[0])?.month_id ?? null;
      });
    } catch (e) {
      toast.error('Could not load plan months: ' + (e.message || ''));
    } finally { setMetaLoading(false); }
  }, [api]);

  useEffect(() => { loadMeta(); }, [loadMeta]);

  const monthMeta = useMemo(
    () => months.find(m => m.month_id === monthId) || null, [months, monthId]);

  // ── Grid ─────────────────────────────────────────────────────
  const load = useCallback(async (
    mId, g, pg = 1,
    srt = sortRef.current, cf = colFiltersRef.current, gp = gapRef.current,
  ) => {
    if (!mId) return;
    setLoading(true);
    try {
      const params = {
        grain: g,
        month_id: mId,
        page: pg,
        limit: PAGE_SIZE,
        ...(srt.col ? { sort_col: srt.col, sort_dir: srt.dir } : {}),
        ...(Object.keys(cf).length ? { col_filters: JSON.stringify(cf) } : {}),
        ...(gp ? { gap: gp } : {}),
      };
      // Summary rides the same filters, so the tiles above the grid always
      // describe exactly the rows underneath them.
      const [rowsRes, sumRes] = await Promise.all([
        api.getRows(params),
        api.getSummary(params),
      ]);
      setRows(rowsRes.data.data || []);
      setTotal(rowsRes.data.total || 0);
      setPage(pg);
      setSummary(sumRes.data || null);
    } catch (e) {
      toast.error('Could not load the grid: ' + (e.response?.data?.error || e.message || ''));
      setRows([]); setTotal(0); setSummary(null);
    } finally { setLoading(false); }
  }, [api]);

  /* Month or tab change resets sort, header filters and the gap chip. Carrying
     them across would be worse than it sounds: the two tabs have different
     filterable columns, so an ST_CD filter left over from the store tab would
     be silently dropped by the RDC endpoint and the grid would show more rows
     than the toolbar claims to be filtering. */
  useEffect(() => {
    if (!monthId) return;
    const reset = { col: null, dir: 'asc' };
    sortRef.current = reset; setSort(reset);
    colFiltersRef.current = {}; setColFilters({});
    gapRef.current = null; setGap(null);
    setFilterPanel(null);
    load(monthId, grain, 1, reset, {}, null);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [monthId, grain]);

  const totalPages = Math.ceil(total / PAGE_SIZE);
  const goPage = p => load(monthId, grain, p);

  const handleSort = key => {
    const next = sortRef.current.col === key
      ? { col: key, dir: sortRef.current.dir === 'asc' ? 'desc' : 'asc' }
      : { col: key, dir: 'asc' };
    sortRef.current = next; setSort(next);
    load(monthId, grain, 1, next);
  };

  const toggleGap = k => {
    const next = gapRef.current === k ? null : k;
    gapRef.current = next; setGap(next);
    load(monthId, grain, 1, sortRef.current, colFiltersRef.current, next);
  };

  /* The value list is fetched with the OTHER filters applied but not this
     column's (skipCol server-side), so reopening a filtered column still shows
     every value you could tick — otherwise a filter could only be narrowed. */
  const openFilterPanel = (e, key) => {
    e.stopPropagation();
    const rect = cssRect(e.currentTarget);
    setFilterPanel({
      col: key,
      rect,
      activeSelected: colFiltersRef.current[key] || [],
      fetchValues: () => api.getColValues({
        grain, month_id: monthId, col: key,
        col_filters: JSON.stringify(colFiltersRef.current),
        ...(gapRef.current ? { gap: gapRef.current } : {}),
      }).then(r => r.data.values || []),
    });
  };

  const applyColFilter = (key, vals) => {
    const next = { ...colFiltersRef.current };
    if (!vals.length) delete next[key]; else next[key] = vals;
    colFiltersRef.current = next; setColFilters(next);
    load(monthId, grain, 1, sortRef.current, next);
  };

  const sortFromPanel = (key, dir) => {
    const next = { col: key, dir };
    sortRef.current = next; setSort(next);
    load(monthId, grain, 1, next);
  };

  const clearColFilters = () => {
    colFiltersRef.current = {}; setColFilters({});
    load(monthId, grain, 1, sortRef.current, {});
  };

  const handleExport = async () => {
    if (!monthId) return;
    setExporting(true);
    const tid = toast.loading('Generating Excel…');
    try {
      const r = await api.exportGrid({
        grain, month_id: monthId,
        ...(sortRef.current.col ? { sort_col: sortRef.current.col, sort_dir: sortRef.current.dir } : {}),
        ...(Object.keys(colFiltersRef.current).length
          ? { col_filters: JSON.stringify(colFiltersRef.current) } : {}),
        ...(gapRef.current ? { gap: gapRef.current } : {}),
      });
      const ct = r.headers['content-type'] || '';
      // A 503 from the export gate arrives as a JSON blob, not a workbook.
      if (ct.includes('application/json') || ct.includes('text/html')) {
        toast.error('Export failed — the server may be busy with another export', { id: tid });
        return;
      }
      const url = URL.createObjectURL(new Blob([r.data], { type: ct }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `PlanLive360_${grain}_${monthMeta?.label || monthId}.xlsx`;
      a.style.display = 'none';
      document.body.appendChild(a); a.click(); document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      toast.success('Excel downloaded', { id: tid });
    } catch (e) {
      toast.error('Export failed: ' + (e.message || ''), { id: tid });
    } finally { setExporting(false); }
  };

  /* Rebuilds the snapshot from the four views. Tens of seconds, so it says so:
     a bare spinner on a 20-second job reads as a hung page and gets clicked
     again. The button is disabled while it runs and the server single-flights
     concurrent presses anyway. */
  const handleRefresh = async () => {
    setRefreshing(true);
    const tid = toast.loading('Rebuilding the snapshot from all four plans — this takes a few moments…');
    try {
      const r = await api.refresh();
      toast.success(
        `Snapshot rebuilt — ${Number(r.data.rows_store || 0).toLocaleString('en-IN')} rows in ${
          Math.round((r.data.duration_ms || 0) / 1000)}s`, { id: tid });
      await loadMeta();
      load(monthId, grain, 1);
    } catch (e) {
      toast.error('Refresh failed: ' + (e.response?.data?.error || e.message || ''), { id: tid });
    } finally { setRefreshing(false); }
  };

  const copyView = async () => {
    const ok = await copyText(VIEW_NAME[grain]);
    if (!ok) { toast.error('Could not copy'); return; }
    setCopied(true); setTimeout(() => setCopied(false), 1500);
  };

  const pill = (on, enabled = true) =>
    `text-[11px] px-2 py-0.5 rounded-full font-medium border transition ${
      on        ? 'bg-blue-600 text-white border-blue-600 hover:bg-blue-700'
      : enabled ? 'bg-white text-gray-500 border-gray-300 hover:border-gray-400'
                : 'bg-gray-50 text-gray-200 border-gray-100 cursor-default'}`;

  return (
    <div className="flex-1 min-h-0 flex flex-col gap-3 overflow-y-auto">
      {/* Header */}
      <div className="shrink-0 flex items-center gap-3">
        <div className="w-9 h-9 bg-blue-100 rounded-xl flex items-center justify-center shrink-0">
          <Layers size={18} className="text-blue-600"/>
        </div>
        <div>
          <h1 className="text-lg font-bold text-gray-900">Plan Live 360</h1>
          <p className="text-xs text-gray-500">
            Sale · Space · Transfer In · Purchase on one key — live from the newest save of each
          </p>
        </div>
        <button onClick={loadMeta} title="Re-check every plan for a newer save"
          className="ml-auto p-2 text-gray-400 hover:text-blue-600 hover:bg-blue-50 rounded-lg transition">
          <RefreshCw size={15}/>
        </button>
      </div>

      {/* ── Snapshot state ──────────────────────────────────────
          What "Live" honestly means here. The grid reads a snapshot, because
          the underlying views take 4-5s per query — they rebuild a 3-way join
          over ~5M rows every time. So the page says when the snapshot was
          built and, on every load, whether the plans have changed since.

          The staleness check is a 125ms signature of the four sources; the
          rebuild is ~20s of warehouse time. That asymmetry is the whole design:
          cheap enough to always ask, too expensive to do automatically. */}
      {(snapshot || lineage || monthMeta) && (
        <div className="shrink-0 bg-white border border-gray-200 rounded-xl overflow-hidden text-[11px]">
          {/* One line, always visible. Snapshot age, plan agreement, source
              health digest — the three things a reader needs before trusting a
              figure — with the detail behind the toggle. It used to be three
              stacked blocks; together they ate ~260px and squeezed the grid,
              which is `flex-1`, down to zero rows. */}
          <div className="px-3 py-1.5 flex items-center gap-x-3 gap-y-1 flex-wrap">
            <button onClick={() => setShowHealth(v => !v)}
              className="flex items-center gap-1.5 font-semibold text-gray-600 hover:text-blue-600 transition shrink-0">
              {showHealth ? <ChevronUp size={12}/> : <ChevronDown size={12}/>}
              <Camera size={12}/>
              {snapshot?.status === 'NEVER'
                ? 'No snapshot yet'
                : `Snapshot ${fmtDt(snapshot?.refreshed_at) || '—'}`}
            </button>

            {snapshot && snapshot.status !== 'NEVER' && (
              snapshot.stale
                ? <span className="text-amber-700 font-medium flex items-center gap-1 shrink-0">
                    <AlertTriangle size={11}/> A plan changed since this snapshot
                  </span>
                : <span className="text-green-700 font-medium flex items-center gap-1 shrink-0">
                    <CheckCircle2 size={11}/> Current
                  </span>
            )}

            {lineage && (
              lineage.IS_DRIFT
                ? <span className="text-amber-800 font-medium flex items-center gap-1 min-w-0"
                        title={lineage.DRIFT_REASON}>
                    <AlertTriangle size={11} className="shrink-0"/>
                    <span className="truncate">Sale plan on screen is not the one TRF &amp; Purchase used</span>
                  </span>
                : <span className="text-green-700 font-medium flex items-center gap-1 shrink-0">
                    <CheckCircle2 size={11}/> All four from one plan
                  </span>
            )}

            {/* Health digest: only the sources that need attention are named,
                so a healthy month costs one word instead of four tiles. */}
            {monthMeta && (() => {
              const bad = SOURCES.filter(s => {
                const h = monthMeta.sources?.[s.k];
                return !h || (h.rows > 0 && h.non_zero === 0);
              });
              return bad.length === 0
                ? <span className="text-gray-400 shrink-0">all four plans loaded</span>
                : <span className="text-amber-700 font-medium shrink-0">
                    no usable data: {bad.map(s => s.label).join(', ')}
                  </span>;
            })()}

            {snapshot?.status === 'FAILED' && snapshot.error && (
              <span className="text-red-700 font-medium truncate" title={snapshot.error}>
                Last refresh failed: {snapshot.error}
              </span>
            )}

            <button onClick={handleRefresh} disabled={refreshing || !pageCan('sync')}
              title={pageCan('sync') ? undefined : pageDenyTitle('sync')}
              className="ml-auto shrink-0 flex items-center gap-1.5 px-2.5 py-1 bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-60 font-medium transition">
              <RefreshCw size={11} className={refreshing ? 'animate-spin' : ''}/>
              {refreshing ? 'Rebuilding…' : 'Refresh snapshot'}
            </button>
          </div>

          {/* Expanded detail — the full lineage and the per-source counts. */}
          {showHealth && (
            <div className="border-t border-gray-100">
              {lineage && (
                <div className={`px-3 py-1.5 text-[10px] ${lineage.IS_DRIFT ? 'bg-amber-50' : 'bg-green-50/50'}`}>
                  <div className="font-semibold mb-0.5">{lineage.DRIFT_REASON}</div>
                  <div className="flex flex-wrap gap-x-4 opacity-80">
                    <span>
                      Sale columns: <span className="font-mono">{lineage.DISPLAYED_SESSION_ID}</span>
                      {fmtDt(lineage.DISPLAYED_SAVED_AT) && ` · saved ${fmtDt(lineage.DISPLAYED_SAVED_AT)}`}
                      {lineage.DISPLAYED_STATUS && ` · ${lineage.DISPLAYED_STATUS}`}
                    </span>
                    <span>
                      TRF &amp; Purchase used: <span className="font-mono">{lineage.CONSUMED_SESSION_ID || 'none'}</span>
                      {fmtDt(lineage.CONSUMED_SAVED_AT) && ` · saved ${fmtDt(lineage.CONSUMED_SAVED_AT)}`}
                      {lineage.CONSUMED_STATUS && ` · ${lineage.CONSUMED_STATUS}`}
                    </span>
                  </div>
                </div>
              )}
              {monthMeta && (
                <div className="grid grid-cols-2 lg:grid-cols-4 gap-px bg-gray-100 border-t border-gray-100">
                  {SOURCES.map(s => {
                    const h = monthMeta.sources?.[s.k];
                    const empty = h && h.rows > 0 && h.non_zero === 0;
                    return (
                      <div key={s.k} className={`px-3 py-1.5 ${empty ? 'bg-amber-50' : 'bg-white'}`}
                           title={h ? `${h.provenance || ''}${fmtDt(h.last_written) ? ' · ' + fmtDt(h.last_written) : ''}` : ''}>
                        <div className={`text-[10px] font-bold uppercase tracking-wide ${s.cls}`}>{s.label}</div>
                        {!h ? (
                          <div className="text-[11px] text-gray-400">No data this month</div>
                        ) : (
                          <div className="text-[11px] text-gray-700 tabular-nums truncate">
                            <span className="font-semibold">{h.non_zero.toLocaleString('en-IN')}</span>
                            <span className="text-gray-400"> / {h.rows.toLocaleString('en-IN')} non-zero</span>
                            {empty && <span className="text-amber-700 font-medium"> · all zero</span>}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
              {/* Snapshot provenance, demoted out of the always-visible line. */}
              {snapshot && snapshot.status !== 'NEVER' && (
                <div className="px-3 py-1 text-[10px] text-gray-400 border-t border-gray-100">
                  {snapshot.rows_store != null && `${snapshot.rows_store.toLocaleString('en-IN')} store rows`}
                  {snapshot.rows_rdc != null && ` · ${snapshot.rows_rdc.toLocaleString('en-IN')} RDC rows`}
                  {snapshot.duration_ms != null && ` · built in ${Math.round(snapshot.duration_ms / 1000)}s`}
                  {snapshot.refreshed_by && ` · by ${snapshot.refreshed_by}`}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* min-h on the card and overflow-y on the page together: if the status
          strip and toolbars ever outgrow the viewport again, the PAGE scrolls
          and the grid keeps its rows, rather than the grid silently collapsing. */}
      <div className="flex-1 min-h-[380px] bg-white border border-gray-200 rounded-xl overflow-hidden flex flex-col min-w-0">
        {metaLoading ? (
          <div className="flex-1 flex items-center justify-center">
            <div className="w-7 h-7 border-4 border-blue-200 border-t-blue-600 rounded-full animate-spin"/>
          </div>
        ) : !months.length ? (
          <div className="flex-1 flex flex-col items-center justify-center text-gray-400 text-sm gap-2">
            <Layers size={36} className="text-gray-200"/>
            {/* Two genuinely different causes, and telling them apart is the
                difference between "press the button" and "go and run a plan". */}
            {snapshot?.status === 'NEVER'
              ? <p>The snapshot has never been built — press <strong>Refresh snapshot</strong> above.</p>
              : <p>No plan data yet — save a month plan or space plan, or run the monthly transfer-in engine</p>}
          </div>
        ) : (
          <>
            {/* ── Tabs ────────────────────────────────────────
                Two grains, not one grid with blank purchase columns. The
                purchase plan has no store dimension at all — spreading it
                across stores would invent a number nobody planned. */}
            <div className="px-3 pt-2 flex items-center gap-1.5 shrink-0 border-b border-gray-100">
              {[
                { k: 'store', label: 'Store × Category', Icon: Store },
                { k: 'rdc',   label: 'RDC × Category · Purchase', Icon: Warehouse },
              ].map(t => (
                <button key={t.k} onClick={() => setGrain(t.k)}
                  className={`flex items-center gap-1.5 px-3 py-1.5 rounded-t-lg text-xs font-medium border border-b-0 transition ${
                    grain === t.k
                      ? 'bg-blue-600 text-white border-blue-600'
                      : 'bg-gray-50 text-gray-500 border-gray-200 hover:bg-gray-100'}`}>
                  <t.Icon size={13}/>{t.label}
                </button>
              ))}
            </div>

            {/* ── Toolbar ─────────────────────────────────────── */}
            <div className="px-3 py-2 border-b border-gray-100 bg-gray-50 flex flex-wrap items-center gap-2 shrink-0">
              <div className="flex items-center gap-1 flex-wrap">
                {months.map(m => (
                  <button key={m.month_id} onClick={() => setMonthId(m.month_id)}
                    title={Object.keys(m.sources || {}).length < 4
                      ? `Only ${Object.keys(m.sources || {}).join(', ')} have data this month` : ''}
                    className={pill(m.month_id === monthId)}>
                    {m.label}
                    {Object.keys(m.sources || {}).length < 4 && <span className="opacity-60"> *</span>}
                  </button>
                ))}
              </div>

              <span className="text-gray-400 text-xs">{total.toLocaleString('en-IN')} rows</span>

              <button onClick={() => setScaled(v => !v)}
                title="Display only — Qty ÷ 1,000 and Val ÷ 100,000. The Snowflake views return raw units."
                className={`px-2.5 py-1 rounded-lg text-[11px] font-medium border transition ${
                  scaled ? 'bg-blue-600 text-white border-blue-600 hover:bg-blue-700'
                         : 'bg-white text-gray-600 border-gray-300 hover:bg-gray-50'}`}>
                {scaled ? 'K / L' : 'Actual'}
              </button>

              {/* Gap chips — the cross-plan questions no single plan can answer */}
              <div className="flex items-center gap-1 flex-wrap">
                {gaps.map(g => (
                  <button key={g.k} onClick={() => toggleGap(g.k)} title={g.hint}
                    className={`text-[11px] px-2 py-0.5 rounded-full font-medium border transition ${
                      gap === g.k
                        ? 'bg-amber-500 text-white border-amber-500 hover:bg-amber-600'
                        : 'bg-white text-gray-500 border-gray-300 hover:border-amber-400 hover:text-amber-600'}`}>
                    {g.label}
                  </button>
                ))}
              </div>

              {Object.keys(colFilters).length > 0 && (
                <button onClick={clearColFilters}
                  className="flex items-center gap-1 px-2 py-1 bg-blue-50 text-blue-600 border border-blue-200 rounded-lg text-[11px] font-medium hover:bg-blue-100 transition">
                  <Filter size={10}/>
                  {Object.keys(colFilters).length} filter{Object.keys(colFilters).length > 1 ? 's' : ''} ✕
                </button>
              )}

              <div className="flex items-center gap-1.5 ml-auto">
                <button onClick={copyView} title={`Copy ${VIEW_NAME[grain]}`}
                  className="flex items-center gap-1 px-2 py-1 border border-gray-200 rounded-lg text-[10px] font-mono text-gray-500 hover:bg-gray-50 transition max-w-[280px]">
                  {copied ? <Check size={11} className="text-green-600 shrink-0"/> : <Copy size={11} className="shrink-0"/>}
                  <span className="truncate">{VIEW_NAME[grain]}</span>
                </button>
                {canExport && (
                  <button onClick={handleExport} disabled={exporting}
                    className="flex items-center gap-1.5 px-3 py-1 bg-green-600 text-white rounded-lg hover:bg-green-700 disabled:opacity-60 text-xs font-medium transition">
                    <FileSpreadsheet size={13}/>{exporting ? '…' : 'Excel'}
                  </button>
                )}
              </div>
            </div>

            {/* ── Totals for the filtered set ───────────────────
                One scrolling line, not a wrapping block. Wrapped, this grew to
                two or three rows on a narrow window and took the height
                straight out of the grid below it. */}
            {summary && (
              <div className="px-3 py-1.5 border-b border-gray-100 bg-blue-50/40 flex items-center gap-x-4 shrink-0 text-[11px] overflow-x-auto whitespace-nowrap">
                {cols.filter(c => c.t === 'q' || c.t === 'v')
                     .filter(c => summary[c.k] != null && Number(summary[c.k]) !== 0)
                     .map(c => (
                  <span key={c.k} className="text-gray-600">
                    {c.h}: <span className="font-semibold text-gray-800 tabular-nums">{fmtCell(summary[c.k], c.t)}</span>
                  </span>
                ))}
                {cols.filter(c => c.t === 'b').map(c => (
                  <span key={c.k} className="text-gray-500">
                    no {c.h}: <span className="font-semibold text-amber-700 tabular-nums">
                      {Number(summary[`N_NOT_${c.k}`] ?? 0).toLocaleString('en-IN')}
                    </span>
                  </span>
                ))}
              </div>
            )}

            {/* ── Grid ────────────────────────────────────────── */}
            {loading ? (
              <div className="flex-1 flex items-center justify-center">
                <div className="w-7 h-7 border-4 border-blue-200 border-t-blue-600 rounded-full animate-spin"/>
              </div>
            ) : rows.length === 0 ? (
              <div className="flex-1 flex items-center justify-center text-gray-400 text-sm">No rows match these filters</div>
            ) : (
              /* min-h is the guard, not a nicety. Every block above this one is
                 shrink-0, so when they total more than the viewport the flex-1
                 grid is the only thing that can give — and it gives all the way
                 to zero, leaving a header row and a pager and no data. With a
                 floor, the page scrolls instead of the grid vanishing. */
              <div className="flex-1 min-h-[240px] overflow-auto">
                <table className="text-xs whitespace-nowrap border-collapse w-auto">
                  <thead className="sticky top-0 z-10">
                    <tr>
                      {/* +1 on the first band for the row-number column */}
                      {bands.map((b, bi) => (
                        <th key={b.key} colSpan={b.span + (bi === 0 ? 1 : 0)}
                          className={`px-2 py-1 text-center text-[10px] font-bold text-gray-600 border-b border-gray-200 uppercase tracking-wide ${b.cls}`}>
                          {b.label}
                        </th>
                      ))}
                    </tr>
                    <tr className="bg-gray-50">
                      <th className="px-2 py-1.5 font-semibold text-gray-500 uppercase tracking-wide text-[10px] border-b border-gray-100">#</th>
                      {cols.map(c => {
                        const isActive        = sort.col === c.k;
                        const hasActiveFilter = !!colFilters[c.k]?.length;
                        const right = c.t !== 's' && c.t !== 'b';
                        return (
                          <th key={c.k}
                            className="px-2 py-1.5 font-semibold text-gray-500 uppercase tracking-wide text-[10px] border-b border-gray-100 whitespace-nowrap">
                            <div className={`flex items-center gap-0.5 ${right ? 'justify-end' : ''}`}>
                              <span onClick={() => handleSort(c.k)}
                                className="cursor-pointer hover:text-blue-600 select-none">{c.h}</span>
                              {isActive && (sort.dir === 'asc'
                                ? <ChevronUp size={9} className="text-blue-500 shrink-0"/>
                                : <ChevronDown size={9} className="text-blue-500 shrink-0"/>)}
                              {c.f && (
                                <button onClick={e => openFilterPanel(e, c.k)} title="Filter"
                                  className={`shrink-0 ml-0.5 transition ${hasActiveFilter ? 'text-blue-500' : 'text-gray-300 hover:text-blue-500'}`}>
                                  <Filter size={9}/>
                                </button>
                              )}
                            </div>
                          </th>
                        );
                      })}
                    </tr>
                  </thead>
                  {/* Striping: `bg-gray-50`, NOT `bg-gray-50/50`. The dark
                      theme remaps slash-opacity neutrals in index.css:397, but
                      that rule is guarded with :not([class*="hover:"]) — an
                      attribute substring test against the element's WHOLE class
                      list, so any row that also carries hover:bg-blue-50/30 is
                      skipped and stays light. The exact-class rule at
                      index.css:337 has no such guard. Before this, every even
                      row was a washed-out white band with pale, barely readable
                      text on the dark canvas. */}
                  <tbody className="divide-y divide-gray-50">
                    {rows.map((r, i) => (
                      <tr key={r.ID ?? i}
                        className={i % 2 === 0 ? 'bg-white hover:bg-blue-50/30' : 'bg-gray-50 hover:bg-blue-50/30'}>
                        <td className="px-2 py-1.5 text-gray-400">{(page - 1) * PAGE_SIZE + i + 1}</td>
                        {cols.map(c => {
                          const v = r[c.k];
                          const isNull = v === null || v === undefined;
                          const right = c.t !== 's' && c.t !== 'b';
                          /* A blank cell is a plan with no row for this key.
                             Greyed and dashed so it reads as absent rather than
                             as a zero somebody forgot to fill in. */
                          return (
                            <td key={c.k}
                              className={`px-2 py-1.5 ${right ? 'text-right tabular-nums' : ''} ${
                                isNull ? 'text-gray-300'
                                : c.t === 'b' ? (v ? 'text-green-600' : 'text-gray-300')
                                : 'text-gray-700'}`}>
                              {fmtCell(v, c.t)}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {/* Portals to document.body, so it cannot live inside a <th>. */}
            {filterPanel && (
              <FilterDropdown
                col={filterPanel.col}
                rect={filterPanel.rect}
                fetchValues={filterPanel.fetchValues}
                activeSelected={filterPanel.activeSelected}
                onSort={sortFromPanel}
                onApply={applyColFilter}
                onClose={() => setFilterPanel(null)}
              />
            )}

            {totalPages > 1 && (
              <div className="px-4 py-2 border-t border-gray-100 flex items-center gap-3 text-xs text-gray-500 shrink-0">
                <button onClick={() => goPage(page - 1)} disabled={page <= 1}
                  className="px-2.5 py-1 border border-gray-200 rounded-lg disabled:opacity-40 hover:bg-gray-50 transition">Prev</button>
                <span>Page {page} / {totalPages} · {total.toLocaleString('en-IN')} rows</span>
                <button onClick={() => goPage(page + 1)} disabled={page >= totalPages}
                  className="px-2.5 py-1 border border-gray-200 rounded-lg disabled:opacity-40 hover:bg-gray-50 transition">Next</button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
