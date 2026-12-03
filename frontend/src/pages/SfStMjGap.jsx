import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { Loader2, RefreshCw, Download, Search, X, Info, AlertTriangle } from 'lucide-react';
import toast from 'react-hot-toast';
import { getStMjGapSummary, getStMjGapRows, exportStMjGap } from '../services/api';
import { pageCan, pageDenyTitle } from '../services/permGate';

/* Snowflake MIS — ST-MJ LINE-ITEM GAP DASHBOARD.

   The web form of MRST-LINE-ITEM-WISE-DASHBOARD-REPORT.xlsb. Every number answers one planner
   question: of this store's (or this category's) BUDGETED store x categories - CM_BGT_DISP_Q > 0 -
   how many sit in this problem bucket? STR over 90 days is slow stock, under 15 is running short,
   PSF / sale achievement under 70% is under-earning, H/V is the hero / villain label. The % is the
   share of the row's TTL-MJ, which is what ranks stores against each other.

   Clicking a count opens the rows behind it - what the workbook's double-click did by opening the
   ST-MJ file filtered to that store and bucket. All views and drills are cut from one cached copy
   on the engine, so they always agree; the first open of a new stock day builds it (~4-8 min) and
   this page polls rather than holding a request open. */

const GRAINS = [
  { key: 'store', label: 'Store' },
  { key: 'majcat', label: 'Category' },
  { key: 'div', label: 'Division' },
  { key: 'region', label: 'Region' },
  { key: 'zone', label: 'Zone' },
];

// What a bucket MEANS for a planner - drives the cell colour.
const TONE = {
  LT70: 'bad', GT90: 'bad', V: 'bad', VV: 'bad',
  LT15: 'warn',
  GT130: 'good', GT150: 'good', H: 'good', HH: 'good',
  NA: 'none',
};
const TONE_RGB = { bad: '239,68,68', warn: '245,158,11', good: '16,185,129', none: '148,163,184' };

const BLOCKS = [
  { key: 'STR_L7D', short: 'STR L-7D' },
  { key: 'STR_L30D', short: 'STR L-30D' },
  { key: 'PSF_L7D', short: 'GP-PSF ACH L-7D' },
  { key: 'PSF_L30D', short: 'GP-PSF ACH L-30D' },
  { key: 'ACH_Q', short: 'Sale ACH Qty' },
  { key: 'ACH_V', short: 'Sale ACH Val' },
  { key: 'HV_TD_L7D', short: 'H/V TD-L7D' },
  { key: 'HV_L7D_L30D', short: 'H/V L7D-L30D' },
];
const BLOCK_TITLE = {
  STR_L7D: 'STR (L-7D) days', STR_L30D: 'STR (L-30D) days',
  PSF_L7D: 'GP-PSF-ACH% (L-7D)', PSF_L30D: 'GP-PSF-ACH% (L-30D)',
  ACH_Q: 'SALE ACH % (MTD Qty)', ACH_V: 'SALE ACH % (MTD Val)',
  HV_TD_L7D: 'H/V (TD vs L-7D)', HV_L7D_L30D: 'H/V (L-7D vs L-30D)',
};
const SRC_OF = {
  STR_L7D: 'W_L7D__STR', STR_L30D: 'W_L30D__STR',
  PSF_L7D: 'Z_L7D__GP_PSF_ACH_PCT', PSF_L30D: 'Z_L30D__GP_PSF_ACH_PCT',
  ACH_Q: 'H_MTD__MTD_SALE_ACH_QTY_PCT', ACH_V: 'H_MTD__MTD_SALE_ACH_VAL_PCT',
  HV_TD_L7D: 'Z_TD_L7D__HV', HV_L7D_L30D: 'Z_L7D_L30D__HV',
};

const nInt = (v) => (v === null || v === undefined ? '—' : Number(v).toLocaleString('en-IN'));
const nPct = (v) => (v === null || v === undefined ? '—' : `${Math.round(Number(v) * 100)}%`);
const nVal = (v) => (v === null || v === undefined || v === ''
  ? '—'
  : typeof v === 'number' ? v.toLocaleString('en-IN', { maximumFractionDigits: 1 }) : String(v));

const saveBlob = (blob, name) => {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name; document.body.appendChild(a); a.click();
  a.remove(); setTimeout(() => URL.revokeObjectURL(url), 2000);
};

export default function SfStMjGap() {
  const [grain, setGrain] = useState('store');
  const [asOf, setAsOf] = useState('');
  const [filters, setFilters] = useState({ ZONE: '', REG: '', SEG: '', DIV: '' });
  const [show, setShow] = useState(() => new Set(BLOCKS.map(b => b.key)));
  const [mode, setMode] = useState('pct');      // pct | cnt | both
  const [data, setData] = useState(null);
  const [building, setBuilding] = useState(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState('');
  const [q, setQ] = useState('');
  const [sort, setSort] = useState({ id: null, dir: 'desc' });
  const [drill, setDrill] = useState(null);
  const [exporting, setExporting] = useState(false);
  const pollRef = useRef(null);
  const abortRef = useRef(null);

  const reqFilters = useMemo(() => {
    const f = {};
    Object.entries(filters).forEach(([k, v]) => { if (v) f[k] = [v]; });
    return f;
  }, [filters]);

  const load = useCallback(async (refresh = false) => {
    clearTimeout(pollRef.current);
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setLoading(true); setErr('');
    try {
      const { data: r } = await getStMjGapSummary(
        { grain, as_of: asOf || undefined, filters: reqFilters, refresh }, ac.signal);
      if (r.status === 'building') {
        setBuilding(r);
        pollRef.current = setTimeout(() => load(false), 10000);
      } else {
        setBuilding(null);
        setData(r);
        if (refresh) toast.success('Rebuilding in the background - figures update when done');
        if (r.rebuilding) pollRef.current = setTimeout(() => load(false), 15000);
      }
    } catch (e) {
      if (e?.name === 'CanceledError' || e?.code === 'ERR_CANCELED') return;
      setErr(e?.response?.data?.error || e?.response?.data?.detail || e.message);
    } finally {
      setLoading(false);
    }
  }, [grain, asOf, reqFilters]);

  useEffect(() => { load(false); return () => { clearTimeout(pollRef.current); abortRef.current?.abort(); }; }, [load]);

  // TTL-MJ is the same for every block - shown once, in front, never per block.
  const ttlIdx = useMemo(() => data?.columns.findIndex(c => c.kind === 'ttl') ?? -1, [data]);
  const shownCols = useMemo(() => {
    if (!data) return [];
    return data.columns
      .map((c, i) => ({ ...c, i }))
      .filter(c => c.kind !== 'ttl' && show.has(c.gap))
      .filter(c => mode === 'both' || (mode === 'pct' ? c.kind === 'pct' : c.kind === 'cnt'));
  }, [data, show, mode]);

  const colMax = useMemo(() => {
    const m = {};
    if (!data) return m;
    shownCols.forEach(c => {
      m[c.i] = Math.max(0.0001, ...data.groups.map(g => Number(g.values[c.i]) || 0));
    });
    return m;
  }, [data, shownCols]);

  const groups = useMemo(() => {
    if (!data) return [];
    let g = data.groups;
    const s = q.trim().toUpperCase();
    if (s) g = g.filter(x => x.key.join(' ').toUpperCase().includes(s));
    if (sort.id !== null) {
      const d = sort.dir === 'asc' ? 1 : -1;
      g = [...g].sort((a, b) => (Number(a.values[sort.id]) - Number(b.values[sort.id])) * d);
    }
    return g;
  }, [data, q, sort]);

  const blockSpans = useMemo(() => {
    const out = [];
    shownCols.forEach(c => {
      const last = out[out.length - 1];
      if (last && last.gap === c.gap) last.n += 1; else out.push({ gap: c.gap, n: 1 });
    });
    return out;
  }, [shownCols]);

  const openDrill = async (key, col) => {
    const title = `${key[0] === 'TTL' ? 'All' : key.filter(Boolean).join(' · ')} — ${
      col ? `${BLOCK_TITLE[col.gap]} ${col.label.replace(' %', '')}` : 'all budgeted rows'}`;
    setDrill({ title, loading: true, gap: col?.gap });
    try {
      const { data: r } = await getStMjGapRows({
        grain, as_of: data.as_of, key, gap: col?.gap || null, bucket: col?.bucket || null,
        filters: reqFilters,
      });
      setDrill({ title, gap: col?.gap, ...r, loading: false });
    } catch (e) {
      setDrill(null);
      toast.error(e?.response?.data?.detail || e.message);
    }
  };

  const doExport = async () => {
    if (!data) return;
    setExporting(true);
    const t = toast.loading('Building the workbook (about 1-2 minutes for all stores)…');
    try {
      const p = { as_of: data.as_of };
      if (filters.ZONE) p.zone = filters.ZONE;
      if (filters.REG) p.reg = filters.REG;
      if (filters.SEG) p.seg = filters.SEG;
      if (filters.DIV) p.div = filters.DIV;
      const r = await exportStMjGap(p);
      saveBlob(r.data, `ST-MJ-GAP-DASHBOARD-${data.as_of}.xlsx`);
      toast.success('Downloaded', { id: t });
    } catch (e) {
      toast.error(`Export failed: ${e.message}`, { id: t });
    } finally {
      setExporting(false);
    }
  };

  const toggleBlock = (k) => setShow(s => {
    const n = new Set(s);
    if (n.has(k)) { if (n.size > 1) n.delete(k); } else n.add(k);
    return n;
  });

  const cellStyle = (c, v) => {
    if (c.kind !== 'pct') return undefined;
    const a = Math.min(1, (Number(v) || 0) / colMax[c.i]) * 0.55;
    return a > 0.02 ? { backgroundColor: `rgba(${TONE_RGB[TONE[c.bucket] || 'none']},${a.toFixed(2)})` } : undefined;
  };

  const keyCols = data?.key_cols || [];
  const opts = data?.options || {};

  return (
    <div className="p-4 space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-gray-800">ST-MJ Gap Dashboard</h1>
          <p className="text-xs text-gray-500 max-w-3xl">
            Of each row's budgeted store × categories (CM_BGT_DISP_Q {data?.month || ''} &gt; 0), how many
            sit in each problem bucket. Source: the ST-MJ MIS report, same filters and values.
            Click any number to see the rows behind it.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <label className="text-xs text-gray-600">As at
            <input type="date" value={asOf || data?.as_of || ''} onChange={e => setAsOf(e.target.value)}
              className="ml-1 border rounded px-2 py-1 text-xs" />
          </label>
          <button onClick={() => load(true)} disabled={loading || !!building || !pageCan('sync')}
            className="flex items-center gap-1 px-3 py-1.5 text-xs border rounded hover:bg-gray-50 disabled:opacity-50"
            title={pageCan('sync') ? 'Rebuild from Snowflake (4-8 min, runs in the background)' : pageDenyTitle('sync')}>
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} /> Refresh
          </button>
          <button onClick={doExport} disabled={!data || exporting || !pageCan('export')}
            title={pageCan('export') ? undefined : pageDenyTitle('export')}
            className="flex items-center gap-1 px-3 py-1.5 text-xs rounded bg-teal-600 text-white hover:bg-teal-700 disabled:opacity-50">
            {exporting ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />} Excel
          </button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 bg-white border rounded-lg p-2">
        <div className="flex rounded border overflow-hidden">
          {GRAINS.map(g => (
            <button key={g.key} onClick={() => { setGrain(g.key); setSort({ id: null, dir: 'desc' }); }}
              className={`px-3 py-1 text-xs ${grain === g.key ? 'bg-teal-600 text-white' : 'hover:bg-gray-50 text-gray-700'}`}>
              {g.label}
            </button>
          ))}
        </div>
        {['ZONE', 'REG', 'SEG', 'DIV'].map(k => (
          <select key={k} value={filters[k]} onChange={e => setFilters(f => ({ ...f, [k]: e.target.value }))}
            className="border rounded px-2 py-1 text-xs">
            <option value="">All {k === 'REG' ? 'regions' : `${k.toLowerCase()}s`}</option>
            {(opts[k] || []).map(v => <option key={v} value={v}>{v}</option>)}
          </select>
        ))}
        <div className="flex rounded border overflow-hidden ml-2">
          {[['pct', '%'], ['cnt', 'Count'], ['both', 'Both']].map(([k, l]) => (
            <button key={k} onClick={() => setMode(k)}
              className={`px-2.5 py-1 text-xs ${mode === k ? 'bg-gray-700 text-white' : 'hover:bg-gray-50 text-gray-700'}`}>{l}</button>
          ))}
        </div>
        <div className="relative ml-auto">
          <Search size={13} className="absolute left-2 top-1.5 text-gray-400" />
          <input value={q} onChange={e => setQ(e.target.value)} placeholder="Find store / category"
            className="pl-7 pr-2 py-1 text-xs border rounded w-56" />
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {BLOCKS.map(b => (
          <button key={b.key} onClick={() => toggleBlock(b.key)}
            className={`px-2.5 py-0.5 text-[11px] rounded-full border ${show.has(b.key)
              ? 'bg-teal-50 border-teal-300 text-teal-800' : 'bg-white text-gray-400'}`}>
            {b.short}
          </button>
        ))}
        <span className="ml-3 flex items-center gap-2 text-[11px] text-gray-500">
          {[['bad', 'problem'], ['warn', 'short stock'], ['good', 'upside / hero'], ['none', 'no label']].map(([t, l]) => (
            <span key={t} className="flex items-center gap-1">
              <span className="inline-block w-3 h-3 rounded-sm" style={{ backgroundColor: `rgba(${TONE_RGB[t]},0.5)` }} />{l}
            </span>
          ))}
        </span>
      </div>

      {err && (
        <div className="flex items-start gap-2 p-3 text-sm bg-red-50 text-red-700 border border-red-200 rounded">
          <AlertTriangle size={16} className="mt-0.5" /> {err}
        </div>
      )}

      {building && (
        <div className="flex items-center gap-3 p-6 bg-white border rounded-lg text-sm text-gray-600">
          <Loader2 className="animate-spin text-teal-600" size={20} />
          <div>
            Building the gap data for <b>{building.as_of}</b> from the ST-MJ engine — {building.elapsed || 0}s so far.
            <div className="text-xs text-gray-400">The first open of a stock day takes about 4-8 minutes; after that every view and click is instant.</div>
          </div>
        </div>
      )}

      {data && !building && (
        <div className="bg-white border rounded-lg overflow-hidden">
          <div className="px-3 py-1.5 text-[11px] text-gray-500 border-b flex flex-wrap gap-3">
            <span>As at <b>{data.as_of}</b></span>
            <span>{nInt(data.rows)} budgeted store × categories · {nInt(groups.length)} {GRAINS.find(g => g.key === grain)?.label.toLowerCase()} rows</span>
            {Object.keys(data.blank || {}).length > 0 && (
              <span title="These rows have no value for the measure, so they sit in no bucket of that block">
                No value: {Object.entries(data.blank).map(([k, n]) => `${BLOCKS.find(b => b.key === k)?.short} ${nInt(n)}`).join(' · ')}
              </span>
            )}
            {data.rebuilding && <span className="text-teal-700 flex items-center gap-1"><Loader2 size={11} className="animate-spin" /> rebuilding…</span>}
            <span className="ml-auto">built {data.cached_at?.replace('T', ' ')}</span>
          </div>
          <div className="overflow-auto max-h-[68vh]">
            <table className="text-[11.5px] border-collapse">
              <thead className="sticky top-0 z-20 bg-gray-50">
                <tr>
                  {keyCols.map((k, i) => (
                    <th key={k} rowSpan={2}
                      className={`px-2 py-1 text-left font-semibold text-gray-600 border-b border-r whitespace-nowrap bg-gray-50 ${i === 0 ? 'sticky left-0 z-30' : ''}`}>
                      {k.replace('_', ' ')}
                    </th>
                  ))}
                  <th rowSpan={2} className="px-2 py-1 font-semibold text-gray-600 border-b border-r bg-gray-100 cursor-pointer"
                    onClick={() => setSort(s => ({ id: ttlIdx, dir: s.id === ttlIdx && s.dir === 'desc' ? 'asc' : 'desc' }))}
                    title="Budgeted store × categories (CM_BGT_DISP_Q > 0)">
                    TTL-MJ{sort.id === ttlIdx ? (sort.dir === 'desc' ? ' ▼' : ' ▲') : ''}
                  </th>
                  {blockSpans.map((b, i) => (
                    <th key={i} colSpan={b.n} title={SRC_OF[b.gap]}
                      className="px-2 py-1 font-semibold text-gray-700 border-b border-r bg-sky-50 whitespace-nowrap">
                      {BLOCK_TITLE[b.gap]}
                    </th>
                  ))}
                </tr>
                <tr>
                  {shownCols.map(c => (
                    <th key={c.id}
                      onClick={() => setSort(s => ({ id: c.i, dir: s.id === c.i && s.dir === 'desc' ? 'asc' : 'desc' }))}
                      className="px-2 py-1 font-medium text-gray-600 border-b border-r whitespace-nowrap cursor-pointer hover:bg-gray-100">
                      {c.label}{sort.id === c.i ? (sort.dir === 'desc' ? ' ▼' : ' ▲') : ''}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                <tr className="bg-amber-50 font-semibold sticky top-[52px] z-10">
                  {keyCols.map((k, i) => (
                    <td key={k} className={`px-2 py-1 border-b border-r bg-amber-50 ${i === 0 ? 'sticky left-0 z-20' : ''}`}>{i === 0 ? 'TTL' : ''}</td>
                  ))}
                  <td className="px-2 py-1 border-b border-r text-right cursor-pointer hover:underline"
                    onClick={() => openDrill(['TTL'], null)}>{nInt(data.total.values[ttlIdx])}</td>
                  {shownCols.map(c => (
                    <td key={c.id} onClick={() => openDrill(['TTL'], c)}
                      className="px-2 py-1 border-b border-r text-right cursor-pointer hover:underline">
                      {c.kind === 'pct' ? nPct(data.total.values[c.i]) : nInt(data.total.values[c.i])}
                    </td>
                  ))}
                </tr>
                {groups.map((g, ri) => (
                  <tr key={ri} className="hover:bg-gray-50">
                    {g.key.map((v, i) => (
                      <td key={i} className={`px-2 py-0.5 border-b border-r whitespace-nowrap ${i === 0 ? 'sticky left-0 bg-white font-medium' : 'text-gray-600'}`}>{v || '—'}</td>
                    ))}
                    <td className="px-2 py-0.5 border-b border-r text-right text-gray-700 cursor-pointer hover:underline"
                      onClick={() => openDrill(g.key, null)}>{nInt(g.values[ttlIdx])}</td>
                    {shownCols.map(c => (
                      <td key={c.id} style={cellStyle(c, g.values[c.i])} onClick={() => openDrill(g.key, c)}
                        className="px-2 py-0.5 border-b border-r text-right cursor-pointer hover:underline">
                        {c.kind === 'pct' ? nPct(g.values[c.i]) : nInt(g.values[c.i])}
                      </td>
                    ))}
                  </tr>
                ))}
                {!groups.length && (
                  <tr><td colSpan={keyCols.length + 1 + shownCols.length} className="p-8 text-center text-gray-400">Nothing matches.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <div className="flex items-start gap-1.5 text-[11px] text-gray-500 px-1">
        <Info size={12} className="mt-0.5 shrink-0" />
        <span>
          Thresholds as the Excel's filters, strict: STR &lt;15 / &gt;90 days; GP-PSF ACH &gt;130% / &lt;70%
          (ST-MJ GP PSF vs its floor's - the ratio H/V uses); Sale ACH &gt;150% / &lt;70% (MTD run-rate vs Plan
          Store Live budget). A blank value is in no bucket. H/V: HH / H heroes, V / VV villains, NA when no
          label applies or the store holds no 0001 stock. The Excel download has store, category and region
          sheets plus every counted row.
        </span>
      </div>

      {drill && (
        <div className="fixed inset-0 z-50 bg-black/30 flex items-center justify-center p-4" onClick={() => setDrill(null)}>
          <div className="bg-white rounded-lg shadow-xl w-full max-w-[95vw] max-h-[88vh] flex flex-col" onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between px-4 py-2 border-b">
              <div>
                <div className="font-semibold text-sm text-gray-800">{drill.title}</div>
                {!drill.loading && (
                  <div className="text-[11px] text-gray-500">
                    {nInt(drill.total)} rows{drill.truncated ? ' (first 5,000 shown - use Excel for all)' : ''}
                  </div>
                )}
              </div>
              <button onClick={() => setDrill(null)} className="p-1 rounded hover:bg-gray-100"><X size={16} /></button>
            </div>
            <div className="overflow-auto">
              {drill.loading ? (
                <div className="p-10 flex items-center justify-center gap-2 text-gray-500">
                  <Loader2 className="animate-spin text-teal-600" size={18} /> loading rows…
                </div>
              ) : (
                <table className="text-[11px] border-collapse">
                  <thead className="sticky top-0 bg-gray-50">
                    <tr>
                      {drill.columns.map(c => {
                        const gk = Object.keys(SRC_OF).find(k => SRC_OF[k] === c);
                        return (
                          <th key={c} className={`px-2 py-1 text-left border-b border-r whitespace-nowrap font-semibold
                            ${gk && gk === drill.gap ? 'bg-yellow-100 text-gray-800' : 'text-gray-600'}`}>
                            {gk ? BLOCK_TITLE[gk] : c === 'DISP_Q' ? 'CM BGT DISP Q' : c.replace('_', ' ')}
                          </th>
                        );
                      })}
                    </tr>
                  </thead>
                  <tbody>
                    {drill.rows.map((r, i) => (
                      <tr key={i} className="hover:bg-gray-50">
                        {r.map((v, j) => {
                          const gk = Object.keys(SRC_OF).find(k => SRC_OF[k] === drill.columns[j]);
                          return (
                            <td key={j} className={`px-2 py-0.5 border-b border-r whitespace-nowrap
                              ${typeof v === 'number' ? 'text-right' : ''} ${gk && gk === drill.gap ? 'bg-yellow-50 font-semibold' : ''}`}>
                              {nVal(v)}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
