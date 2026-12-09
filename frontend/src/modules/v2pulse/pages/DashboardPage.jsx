import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ChevronDown, ExternalLink, Filter as FilterIcon, Link2, Loader2, RefreshCw, Star, X } from 'lucide-react';
import toast from 'react-hot-toast';
import {
  ResponsiveContainer, BarChart, Bar, LineChart, Line, AreaChart, Area, PieChart, Pie, Cell,
  XAxis, YAxis, Tooltip, CartesianGrid, Legend,
} from 'recharts';
import { v2p, saveBlob, errText } from '../services/v2pulseApi';
import ClientTable from '../components/ClientTable';
import { fmtCompact, fmtDim, fmtNum, presetRange, RANGE_PRESETS } from '../utils/format';

/* A V2Pulse dynamic (Power BI-style) report, rebuilt in this app.

   Layout as in V2Pulse: breadcrumb, title, description, dataset line; one tab per report page;
   the page's slicers as chips grouped by field group ("Store: All"); then the visuals on a 12-column
   grid at their saved x / y / w / h - KPI cards, tables (Excel-style grid with TOTAL), matrices and
   charts. Every visual is one query to /api/v2pulse/query with the report filters + page filters +
   the slicer picks + the visual's own filters, built exactly like V2Pulse's canvas builds it, so the
   numbers are the same.

   Not ported in phase 1 (shown as a plain table instead): the hierarchical 'tree' table, drill-down
   and pivot bands. */
const ROW_H = 56;            // px per layout row - V2Pulse's own grid: 12 columns, gridAutoRows 56, gap 12, row dense
const NARROW = 520;          // below this width V2Pulse stacks every tile full width (KPI 2 rows, others 5+)
const PALETTE = ['rgb(var(--c-brand))', '#0ea5e9', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6', '#14b8a6', '#f97316', '#64748b', '#ec4899'];

function visualQuery(ds, v, filters) {
  const dims = Object.fromEntries(ds.dimensions.map(d => [d.key, d]));
  const first = (v.dims || [])[0];
  const isTime = !!first && !!dims[first] && (!!dims[first].grain || first === ds.snapshot_dim);
  const sort = v.sort || (isTime ? { by: first, dir: 'asc' } : (v.measures?.length ? { by: v.measures[0], dir: 'desc' } : null));
  const limit = v.limit || (v.type === 'table' ? 500 : v.type === 'kpi' ? 1 : 50);
  return {
    dataset: ds.code, dims: v.type === 'kpi' ? [] : (v.dims || []), measures: v.measures || [],
    filters: [...filters, ...((v.filters || []).filter(f => f.values?.length))], sort, limit: Math.min(limit, 5000),
  };
}

/* ── slicers ───────────────────────────────────────────────────────────────────────────────────── */
function SlicerPanel({ reportId, ds, slicer, state, onChange }) {
  const dim = ds.dimensions.find(d => d.key === slicer.dim);
  const [vals, setVals] = useState(null);
  const [q, setQ] = useState('');
  const isRange = slicer.mode === 'range';
  useEffect(() => {
    if (isRange) return undefined;
    let live = true;
    v2p.values(reportId, slicer.dim).then(v => live && setVals(v)).catch(e => { if (live) { setVals([]); toast.error(errText(e)); } });
    return () => { live = false; };
  }, [reportId, slicer.dim, isRange]);
  if (!dim) return null;
  const sel = state?.values || [];
  if (isRange) {
    const [a, b] = state?.range || ['', ''];
    return (
      <div className="min-w-[220px]">
        <p className="text-[10px] uppercase tracking-wide text-gray-500 mb-1">{dim.label}</p>
        <div className="flex flex-wrap gap-1 mb-1.5">
          {RANGE_PRESETS.map(p => (
            <button key={p.key} type="button" onClick={() => onChange({ range: presetRange(p.key), preset: p.key })}
              className={`rounded-full border px-2 py-0.5 text-[11px] ${state?.preset === p.key ? 'bg-indigo-600 text-white border-indigo-600' : 'border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-800'}`}>
              {p.label}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-1 text-xs">
          <input type="date" value={a || ''} onChange={e => onChange({ range: [e.target.value, b || e.target.value], preset: null })}
            className="rounded border border-gray-300 dark:border-gray-600 bg-transparent px-1 py-0.5" />
          <span>to</span>
          <input type="date" value={b || ''} onChange={e => onChange({ range: [a || e.target.value, e.target.value], preset: null })}
            className="rounded border border-gray-300 dark:border-gray-600 bg-transparent px-1 py-0.5" />
          {(a || b) && <button type="button" onClick={() => onChange(null)} className="text-rose-600 hover:underline ml-1">clear</button>}
        </div>
      </div>
    );
  }
  const shown = (vals || []).filter(v => !q || String(v).toLowerCase().includes(q.toLowerCase())).slice(0, 400);
  const toggle = (v) => {
    const s = String(v);
    if (slicer.single) return onChange(sel[0] === s ? null : { values: [s] });
    const next = sel.includes(s) ? sel.filter(x => x !== s) : [...sel, s];
    return onChange(next.length ? { values: next } : null);
  };
  return (
    <div className="w-[230px]">
      <p className="text-[10px] uppercase tracking-wide text-gray-500 mb-1 flex justify-between">
        <span className="truncate">{dim.label}{slicer.required ? ' *' : ''}</span>
        {sel.length > 0 && !slicer.required && <button type="button" onClick={() => onChange(null)} className="text-rose-600 normal-case hover:underline">{sel.length} · clear</button>}
      </p>
      <input value={q} onChange={e => setQ(e.target.value)} placeholder={vals ? `${vals.length.toLocaleString('en-IN')} values` : 'loading…'}
        className="w-full text-[11px] mb-1 rounded border border-gray-300 dark:border-gray-600 bg-transparent px-1.5 py-1" />
      <div className="max-h-48 overflow-y-auto">
        {vals === null && <Loader2 size={12} className="animate-spin text-gray-400 m-1" />}
        {shown.map(v => {
          const s = String(v);
          return (
            <button key={s} type="button" onClick={() => toggle(v)}
              className="flex w-full items-center gap-2 text-xs px-1.5 py-0.5 rounded text-left hover:bg-gray-100 dark:hover:bg-gray-700">
              <span className={`w-3 h-3 shrink-0 border ${slicer.single ? 'rounded-full' : 'rounded'} ${sel.includes(s) ? 'bg-indigo-500 border-indigo-500' : 'border-gray-300 dark:border-gray-500'}`} />
              <span className="truncate">{fmtDim(v, dim)}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function SlicerChips({ reportId, ds, slicers, picks, setPick }) {
  const [open, setOpen] = useState(null);
  const wrap = useRef(null);
  useEffect(() => {
    const off = (e) => { if (wrap.current && !wrap.current.contains(e.target)) setOpen(null); };
    document.addEventListener('mousedown', off);
    return () => document.removeEventListener('mousedown', off);
  }, []);
  const dims = Object.fromEntries(ds.dimensions.map(d => [d.key, d]));
  // chips by field group (V2Pulse: "Plant hierarchy", "Product hierarchy"); a field without a group is its own chip
  const groups = [];
  for (const s of slicers) {
    if (!dims[s.dim]) continue;
    const g = dims[s.dim].group || dims[s.dim].label;
    let e = groups.find(x => x.name === g);
    if (!e) { e = { name: g, slicers: [] }; groups.push(e); }
    e.slicers.push(s);
  }
  if (!groups.length) return null;
  const summary = (g) => {
    const n = g.slicers.filter(s => picks[s.dim]).length;
    if (!n) return 'All';
    if (g.slicers.length === 1) {
      const p = picks[g.slicers[0].dim];
      if (p.range) return `${fmtDim(p.range[0], { type: 'date' })} - ${fmtDim(p.range[1], { type: 'date' })}`;
      return p.values.length === 1 ? fmtDim(p.values[0], dims[g.slicers[0].dim]) : `${p.values.length} picked`;
    }
    return `${n} filter${n > 1 ? 's' : ''}`;
  };
  const anyPicked = slicers.some(s => picks[s.dim] && !s.required);
  return (
    <div ref={wrap} className="flex flex-wrap items-center gap-1.5">
      <FilterIcon size={13} className="text-gray-400" />
      {groups.map(g => (
        <div key={g.name} className="relative">
          <button type="button" onClick={() => setOpen(o => (o === g.name ? null : g.name))}
            className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-xs ${open === g.name ? 'border-indigo-500 ring-1 ring-indigo-500' : 'border-gray-300 dark:border-gray-600'} hover:bg-gray-50 dark:hover:bg-gray-800`}>
            <span className="text-gray-500">{g.name}:</span> <span className="font-semibold">{summary(g)}</span>
            <ChevronDown size={11} />
          </button>
          {open === g.name && (
            <div className="absolute z-40 left-0 top-full mt-1 flex gap-3 rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 shadow-2xl p-2.5 max-w-[90vw] overflow-x-auto">
              {g.slicers.map(s => (
                <SlicerPanel key={s.dim} reportId={reportId} ds={ds} slicer={s} state={picks[s.dim]}
                  onChange={(v) => setPick(s.dim, v)} />
              ))}
            </div>
          )}
        </div>
      ))}
      {anyPicked && (
        <button type="button" onClick={() => slicers.forEach(s => !s.required && setPick(s.dim, null))}
          className="text-[11px] text-rose-600 hover:underline inline-flex items-center gap-0.5"><X size={11} /> Clear</button>
      )}
    </div>
  );
}

/* ── visuals ───────────────────────────────────────────────────────────────────────────────────── */
function useVisualData(reportId, q) {
  const [st, setSt] = useState({ loading: true, res: null, err: '' });
  const key = JSON.stringify(q);
  useEffect(() => {
    const ctl = new AbortController();
    setSt(s => ({ ...s, loading: true, err: '' }));
    v2p.query(reportId, q, ctl.signal)
      .then(res => setSt({ loading: false, res, err: '' }))
      .catch(e => { if (!ctl.signal.aborted) setSt({ loading: false, res: null, err: errText(e) }); });
    return () => ctl.abort();
  }, [reportId, key]); // eslint-disable-line react-hooks/exhaustive-deps
  return st;
}

function Kpi({ v, ds, res, compact }) {
  const m = ds.measures.find(x => x.key === v.measures[0]);
  const val = res?.rows?.[0]?.[0];
  return (
    <div className="h-full flex flex-col justify-center">
      <p className="text-2xl font-semibold tabular-nums leading-tight" title={fmtNum(val, m?.format)}>
        {compact ? fmtCompact(val, m?.format) : fmtNum(val, m?.format)}
      </p>
      <p className="text-[11px] text-gray-500 mt-0.5">{res?.snapshot ? `As of ${fmtDim(res.snapshot, { type: 'date' })}` : 'Company · all data'}</p>
    </div>
  );
}

function Matrix({ res, ds }) {
  const [rk, ck] = res.columns.filter(c => c.kind === 'dim').map(c => c.key);
  const meas = res.columns.filter(c => c.kind === 'measure');
  const ci = Object.fromEntries(res.columns.map((c, i) => [c.key, i]));
  const rowVals = [], colVals = [], cell = new Map();
  for (const r of res.rows) {
    const a = r[ci[rk]], b = ck ? r[ci[ck]] : '';
    if (!rowVals.includes(a)) rowVals.push(a);
    if (!colVals.includes(b)) colVals.push(b);
    cell.set(`${a}\u0000${b}`, r);
  }
  const rc = res.columns[ci[rk]], cc = ck ? res.columns[ci[ck]] : null;
  return (
    <div className="h-full overflow-auto border border-gray-200 dark:border-gray-700 rounded-lg">
      <table className="min-w-full text-xs">
        <thead className="sticky top-0 bg-gray-50 dark:bg-gray-900 z-10">
          <tr>
            <th className="px-2 py-1 text-left sticky left-0 bg-gray-50 dark:bg-gray-900">{rc?.label}</th>
            {colVals.map(b => meas.map(m => (
              <th key={`${b}-${m.key}`} className="px-2 py-1 text-right whitespace-nowrap">
                {cc ? fmtDim(b, cc) : ''}{meas.length > 1 || !cc ? ` ${m.label}` : ''}
              </th>
            )))}
          </tr>
        </thead>
        <tbody>
          {rowVals.map(a => (
            <tr key={String(a)} className="border-b border-gray-100 dark:border-gray-800">
              <td className="px-2 py-1 whitespace-nowrap sticky left-0 bg-white dark:bg-gray-950">{fmtDim(a, rc)}</td>
              {colVals.map(b => meas.map(m => {
                const r = cell.get(`${a}\u0000${b}`);
                return <td key={`${b}-${m.key}`} className="px-2 py-1 text-right tabular-nums">{r ? fmtNum(r[ci[m.key]], m.format) : ''}</td>;
              }))}
            </tr>
          ))}
        </tbody>
      </table>
      {!res.rows.length && <p className="p-3 text-center text-xs text-gray-400">No rows</p>}
    </div>
  );
}

function Chart({ v, res }) {
  const dimCol = res.columns.find(c => c.kind === 'dim');
  const meas = res.columns.filter(c => c.kind === 'measure');
  const data = res.rows.map(r => {
    const o = { __x: dimCol ? fmtDim(r[res.columns.indexOf(dimCol)], dimCol) : '' };
    meas.forEach(m => { o[m.key] = r[res.columns.indexOf(m)] === null ? null : Number(r[res.columns.indexOf(m)]); });
    return o;
  });
  const fmt = (m) => (x) => fmtCompact(x, m?.format);
  const tip = (val, name) => { const m = meas.find(x => x.key === name); return [fmtNum(val, m?.format), m?.label || name]; };
  if (!data.length) return <p className="p-3 text-center text-xs text-gray-400">No rows</p>;
  if (v.type === 'donut') {
    const m = meas[0];
    return (
      <ResponsiveContainer width="100%" height="100%">
        <PieChart>
          <Pie data={data} dataKey={m.key} nameKey="__x" innerRadius="50%" outerRadius="80%" paddingAngle={1}>
            {data.map((_, i) => <Cell key={i} fill={PALETTE[i % PALETTE.length]} />)}
          </Pie>
          <Tooltip formatter={tip} />
          <Legend wrapperStyle={{ fontSize: 11 }} />
        </PieChart>
      </ResponsiveContainer>
    );
  }
  const horizontal = v.type === 'bar';
  const axes = horizontal
    ? [<XAxis key="x" type="number" tickFormatter={fmt(meas[0])} tick={{ fontSize: 10 }} />,
       <YAxis key="y" type="category" dataKey="__x" width={110} tick={{ fontSize: 10 }} />]
    : [<XAxis key="x" dataKey="__x" tick={{ fontSize: 10 }} />,
       <YAxis key="y" tickFormatter={fmt(meas[0])} tick={{ fontSize: 10 }} width={56} />];
  const common = { data, margin: { top: 6, right: 10, left: 0, bottom: 0 } };
  const series = (Kind, extra = {}) => meas.map((m, i) => (
    <Kind key={m.key} dataKey={m.key} name={m.key} fill={PALETTE[i % PALETTE.length]} stroke={PALETTE[i % PALETTE.length]} {...extra} />
  ));
  return (
    <ResponsiveContainer width="100%" height="100%">
      {v.type === 'line' ? (
        <LineChart {...common}><CartesianGrid strokeDasharray="3 3" opacity={0.3} />{axes}<Tooltip formatter={tip} />{series(Line, { dot: false, strokeWidth: 2 })}</LineChart>
      ) : v.type === 'area' ? (
        <AreaChart {...common}><CartesianGrid strokeDasharray="3 3" opacity={0.3} />{axes}<Tooltip formatter={tip} />{series(Area, { fillOpacity: 0.25 })}</AreaChart>
      ) : (
        <BarChart {...common} layout={horizontal ? 'vertical' : 'horizontal'}><CartesianGrid strokeDasharray="3 3" opacity={0.3} />{axes}<Tooltip formatter={tip} />{series(Bar)}</BarChart>
      )}
    </ResponsiveContainer>
  );
}

function VisualCard({ reportId, reportName, ds, v, filters, compact, density }) {
  const q = useMemo(() => visualQuery(ds, v, filters), [ds, v, filters]);
  const { loading, res, err } = useVisualData(reportId, q);
  const [exporting, setExporting] = useState(false);
  const measures = useMemo(() => Object.fromEntries(ds.measures.map(m => [m.key, m])), [ds]);
  const doExport = async () => {
    setExporting(true);
    try {
      const r = await v2p.exportVisual(reportId, { query: q, title: v.title || '' });
      saveBlob(r.data, `${reportName} - ${v.title || 'table'}.xlsx`.replace(/[\\/:*?"<>|]/g, '-'));
    } catch (e) { toast.error(errText(e, 'Export failed')); } finally { setExporting(false); }
  };
  const style = { gridColumn: `span ${v.w || 12}`, gridRow: `span ${v.h || 4}` };   // placed in (y, x) order by the grid, as V2Pulse does
  const kpi = v.type === 'kpi';
  return (
    <div style={style}
      className={`min-w-0 min-h-0 overflow-hidden flex flex-col rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 ${kpi ? 'border-l-4 border-l-indigo-600 px-3 py-2' : 'p-3'}`}>
      <div className="flex items-center gap-2 mb-1 min-w-0">
        <p className={`truncate ${kpi ? 'text-[11px] text-gray-500' : 'text-sm font-semibold'}`} title={v.title}>{v.title}</p>
        {loading && <Loader2 size={12} className="animate-spin text-gray-400 shrink-0" />}
      </div>
      <div className="flex-1 min-h-0">
        {err ? <p className="text-xs text-rose-600">{err}</p>
          : !res ? <div className="h-full animate-pulse rounded bg-gray-100 dark:bg-gray-800" />
          : kpi ? <Kpi v={v} ds={ds} res={res} compact={compact} />
          : v.type === 'table' ? <ClientTable res={res} measures={measures} opts={v} density={density} onExport={doExport} exporting={exporting} maxHeight="fill" />
          : v.type === 'matrix' ? <Matrix res={res} ds={ds} />
          : <Chart v={v} res={res} />}
      </div>
    </div>
  );
}

/* ── page ──────────────────────────────────────────────────────────────────────────────────────── */
export default function DashboardPage() {
  const { id } = useParams();
  const [rep, setRep] = useState(null);
  const [err, setErr] = useState('');
  const [tab, setTab] = useState(0);
  const [picks, setPicks] = useState({});      // dim -> { values } | { range, preset }
  const [compact, setCompact] = useState(true);
  const [density, setDensity] = useState('M');
  const [fav, setFav] = useState(false);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    let live = true;
    setRep(null); setErr(''); setTab(0); setPicks({});
    v2p.dashboard(id).then(r => { if (live) setRep(r); }).catch(e => live && setErr(errText(e, 'Report not found')));
    v2p.favorites().then(f => live && setFav(f.some(x => x.kind === 'dashboard' && x.ref === id))).catch(() => {});
    return () => { live = false; };
  }, [id]);

  const page = rep?.definition?.pages?.[tab];
  const ds = rep?.dataset;

  // defaults of the current page's slicers: date presets, and a required slicer's first (newest) value
  useEffect(() => {
    if (!page || !ds) return;
    const next = {};
    for (const s of page.slicers || []) {
      if (picks[s.dim]) continue;
      if (s.preset) { const r = presetRange(s.preset); if (r) next[s.dim] = { range: r, preset: s.preset }; }
    }
    if (Object.keys(next).length) setPicks(p => ({ ...next, ...p }));
    const req = (page.slicers || []).filter(s => s.required && !picks[s.dim] && !s.preset);
    req.forEach(s => v2p.values(id, s.dim).then(v => {
      if (v?.length) setPicks(p => (p[s.dim] ? p : { ...p, [s.dim]: { values: [String(v[0])] } }));
    }).catch(() => {}));
  }, [page, ds]); // eslint-disable-line react-hooks/exhaustive-deps

  const setPick = useCallback((dim, v) => setPicks(p => { const n = { ...p }; if (v) n[dim] = v; else delete n[dim]; return n; }), []);

  const filters = useMemo(() => {
    if (!page) return [];
    const out = [...(rep.definition.filters || []), ...(page.filters || [])].filter(f => f.values?.length);
    const onPage = new Set((page.slicers || []).map(s => s.dim));
    for (const [dim, p] of Object.entries(picks)) {
      if (!onPage.has(dim)) continue;
      if (p.range && p.range[0] && p.range[1]) out.push({ dim, op: 'between', values: p.range });
      else if (p.values?.length) out.push({ dim, op: 'in', values: p.values });
    }
    return out;
  }, [rep, page, picks]);

  const visuals = useMemo(() => [...(page?.visuals || [])].sort((a, b) => (a.y || 0) - (b.y || 0) || (a.x || 0) - (b.x || 0)), [page]);
  // narrow container -> every tile full width (V2Pulse: ResizeObserver, width < 520)
  const [gridEl, gridRef] = useState(null);
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    if (!gridEl) return undefined;
    const ro = new ResizeObserver(([e]) => setNarrow(e.contentRect.width < NARROW));
    ro.observe(gridEl);
    return () => ro.disconnect();
  }, [gridEl]);

  const toggleFav = async () => {
    try {
      if (fav) await v2p.removeFavorite('dashboard', id); else await v2p.addFavorite('dashboard', id, rep.name);
      setFav(!fav);
    } catch (e) { toast.error(errText(e)); }
  };

  if (err) return <div className="v2pulse-root p-4"><p className="text-sm text-rose-600">{err}</p><Link to="/v2pulse/reports" className="text-xs text-indigo-600 hover:underline">Back to the library</Link></div>;
  if (!rep) return <div className="v2pulse-root p-6 flex items-center gap-2 text-sm text-gray-500"><Loader2 size={14} className="animate-spin" /> Loading report…</div>;

  return (
    <div className="v2pulse-root flex flex-col gap-3 min-h-0">
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-[11px] text-gray-500">
            <Link to="/v2pulse/reports" className="hover:underline">V2Pulse</Link> › Dynamic reports{rep.category ? ` › ${rep.category}` : ''}
          </p>
          <h1 className="text-lg font-semibold truncate">{rep.name}</h1>
          {rep.description && <p className="text-xs text-gray-500 line-clamp-2" title={rep.description}>{rep.description}</p>}
          <p className="text-[11px] text-gray-500 mt-0.5">Dataset <span className="font-semibold">{ds.name}</span>{ds.refresh_note ? ` · ${ds.refresh_note}` : ''}</p>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <select value={compact ? 'auto' : 'full'} onChange={e => setCompact(e.target.value === 'auto')} title="Values in"
            className="rounded-lg border border-gray-300 dark:border-gray-600 bg-transparent px-2 py-1.5 text-xs">
            <option value="auto">Values: Auto (Cr / L)</option><option value="full">Values: Full</option>
          </select>
          <div className="inline-flex rounded-lg border border-gray-300 dark:border-gray-600 overflow-hidden text-xs">
            {['S', 'M', 'L'].map(d => <button key={d} type="button" onClick={() => setDensity(d)} className={`px-2 py-1.5 ${density === d ? 'bg-indigo-600 text-white' : 'hover:bg-gray-50 dark:hover:bg-gray-800'}`}>{d}</button>)}
          </div>
          <button type="button" onClick={toggleFav} className="inline-flex items-center gap-1 rounded-lg border border-gray-300 dark:border-gray-600 px-2.5 py-1.5 text-xs font-semibold hover:bg-gray-50 dark:hover:bg-gray-800">
            <Star size={13} className={fav ? 'fill-amber-400 text-amber-400' : ''} /> Favourite
          </button>
          <button type="button" onClick={() => { navigator.clipboard?.writeText(window.location.href); toast.success('Link copied'); }}
            className="inline-flex items-center gap-1 rounded-lg border border-gray-300 dark:border-gray-600 px-2.5 py-1.5 text-xs font-semibold hover:bg-gray-50 dark:hover:bg-gray-800">
            <Link2 size={13} /> Copy link
          </button>
          <button type="button" onClick={() => setNonce(n => n + 1)} title="Reload the visuals"
            className="inline-flex items-center rounded-lg border border-gray-300 dark:border-gray-600 px-2 py-1.5 hover:bg-gray-50 dark:hover:bg-gray-800">
            <RefreshCw size={13} />
          </button>
        </div>
      </div>

      {rep.definition.pages.length > 1 && (
        <div className="flex gap-1 border-b border-gray-200 dark:border-gray-700 overflow-x-auto">
          {rep.definition.pages.map((p, i) => (
            <button key={p.id || i} type="button" onClick={() => setTab(i)}
              className={`px-3 py-1.5 text-sm whitespace-nowrap border-b-2 -mb-px ${i === tab ? 'border-indigo-600 text-indigo-600 font-semibold' : 'border-transparent text-gray-600 dark:text-gray-400 hover:text-indigo-600'}`}>
              {p.name}
            </button>
          ))}
        </div>
      )}

      {page && <SlicerChips reportId={id} ds={ds} slicers={page.slicers || []} picks={picks} setPick={setPick} />}

      <div key={`${tab}-${nonce}`} ref={gridRef} className="grid gap-3" style={{ gridTemplateColumns: 'repeat(12, minmax(0, 1fr))', gridAutoRows: ROW_H, gridAutoFlow: 'row dense' }}>
        {visuals.map(v => (
          <VisualCard key={v.id} reportId={id} reportName={rep.name} ds={ds} v={narrow ? { ...v, w: 12, h: v.type === 'kpi' ? 2 : Math.max(5, v.h || 5) } : v} filters={filters} compact={compact} density={density} />
        ))}
      </div>
      {!visuals.length && <p className="text-xs text-gray-400">This page has no visuals.</p>}
      <p className="text-[10px] text-gray-400 flex items-center gap-1">
        Same report on V2Pulse:
        <a href={`https://v2pulse.v2retail.com/reports/dynamic/${id}`} target="_blank" rel="noopener noreferrer" className="hover:underline inline-flex items-center gap-0.5">
          v2pulse.v2retail.com <ExternalLink size={10} />
        </a>
      </p>
    </div>
  );
}
