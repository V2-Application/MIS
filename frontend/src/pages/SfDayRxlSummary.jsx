import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Loader2, Download, RefreshCw, Search, Table2, Pencil, Save, X, Lock } from 'lucide-react';
import toast from 'react-hot-toast';
import { getSfDayRxlResult, exportSfDayRxl, getSfDayRxlConfig, saveSfDayRxlConfig } from '../services/api';
import { saveBlob } from '../lib/commandCenterFormat';
import { pageCan, pageDenyTitle } from '../services/permGate';

/* DAY_WISE_RXL_SUMMARY - the built-in report of the Day Wise Trend Reports list, in the user's own
   workbook layout (DAY-WISE-RXL-TD-MTD-SALES-SUMMARY): one row per store per day of the report date's
   month, the store's details, the TD block of that day and the store's MTD block as at the report
   date. Built by ml-engine sf_day_rxl.py (the formulas and their sources are listed there); the page
   only pages, filters and formats. Values in lakhs, PSF per sq ft, % from fractions. */

export const RXL_SLUG = 'day-wise-rxl-summary';
export const RXL_TITLE = 'DAY_WISE_RXL_SUMMARY';

const FILTERS = [['TERRITORY', 'Territory'], ['ZONE', 'Zone'], ['CLUSTER', 'Cluster'], ['STATE', 'State'],
                 ['ST_STATS_TD', 'ST-STATS TD'], ['ST_STATS', 'ST-STATS'], ['HV_STAT', 'H-V STAT']];
const FROZEN = ['ST_NM', 'ST_CD'];
const GROUP_TINT = { TD: 'bg-sky-50 dark:bg-sky-950/40', MTD: 'bg-amber-50 dark:bg-amber-950/30',
                     'ACH%': 'bg-emerald-50 dark:bg-emerald-950/30' };

const dmy = (v) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v || ''));
  return m ? `${m[3]}-${m[2]}-${m[1]}` : (v ?? '');
};
function fmtCell(v, f) {
  if (v === null || v === undefined || v === '') return '';
  if (f === 't') return String(v);
  if (f === 'd') return dmy(v);
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v);
  if (f === 'p') return `${(n * 100).toFixed(0)}%`;
  if (f === 'q') return n.toLocaleString('en-IN', { maximumFractionDigits: 0 });
  return n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/* THE REPORT'S EDIT (14-Dec-2026). Built in, so its edit is what the workbook itself lets you change:
   which columns show (ST-CD and DATE always) and fixed filters over the store dimensions. One setup for
   everyone; the page, the Excel and the Snowflake view follow it. */
const SECTIONS = ['Store & day', 'TD', 'MTD', 'ACH%'];
function sectionOf(c, firstTd) {
  if (c.group === 'MTD') return 'MTD';
  if (c.group === 'ACH%') return 'ACH%';
  return c.idx >= firstTd ? 'TD' : 'Store & day';
}

function RxlEditor({ values, onClose, onSaved }) {
  const [cfg, setCfg] = useState(null);
  const [cols, setCols] = useState(new Set());
  const [fil, setFil] = useState({});
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    getSfDayRxlConfig()
      .then(({ data }) => { setCfg(data); setCols(new Set(data.columns)); setFil(data.filters || {}); })
      .catch(e => toast.error(e.response?.data?.detail || e.message));
  }, []);
  const all = useMemo(() => (cfg?.all || []).map((c, idx) => ({ ...c, idx })), [cfg]);
  const firstTd = useMemo(() => all.findIndex(c => c.key === 'LYSP_V'), [all]);
  const locked = useMemo(() => new Set(cfg?.locked || []), [cfg]);
  const bySec = useMemo(() => {
    const m = Object.fromEntries(SECTIONS.map(s => [s, []]));
    all.forEach(c => m[sectionOf(c, firstTd)].push(c));
    return m;
  }, [all, firstTd]);
  const toggle = (k) => { if (locked.has(k)) return; setCols(s => { const n = new Set(s); if (n.has(k)) n.delete(k); else n.add(k); return n; }); };
  const setSec = (sec, on) => setCols(s => {
    const n = new Set(s);
    bySec[sec].forEach(c => { if (!locked.has(c.key)) { if (on) n.add(c.key); else n.delete(c.key); } });
    return n;
  });
  const save = async () => {
    setBusy(true);
    try {
      const { data } = await saveSfDayRxlConfig({ columns: all.filter(c => cols.has(c.key)).map(c => c.key), filters: fil });
      if (data?.viewError) toast.error(`Saved, but the Snowflake view was not published: ${data.viewError}`, { duration: 12000 });
      else toast.success(`Saved · ${data?.view || ''}`);
      onSaved();
    } catch (e) {
      toast.error(e.response?.data?.detail || e.message, { duration: 12000 });
    } finally { setBusy(false); }
  };
  if (!cfg) return <div className="p-6 text-sm text-gray-500"><Loader2 size={14} className="inline animate-spin mr-1" />loading…</div>;
  const canEdit = pageCan('edit');
  return (
    <div className="space-y-4 rounded-2xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-900 p-4 shadow-sm">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">Edit {RXL_TITLE}</h2>
        <span className="text-xs text-gray-500">{cols.size} of {all.length} columns
          {cfg.updatedBy ? ` · last saved by ${cfg.updatedBy}${cfg.updatedAt ? ` on ${dmy(cfg.updatedAt)}` : ''}` : ''}</span>
        <span className="ml-auto flex gap-2">
          <button type="button" onClick={onClose} className="inline-flex items-center gap-1 rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-1.5 text-xs">
            <X size={13} /> Cancel
          </button>
          <button type="button" onClick={save} disabled={busy || !canEdit} title={canEdit ? 'Save for everyone' : pageDenyTitle('edit')}
            className="inline-flex items-center gap-1 rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-sky-700 disabled:opacity-50">
            {busy ? <Loader2 size={13} className="animate-spin" /> : <Save size={13} />} Save report
          </button>
        </span>
      </div>
      <p className="text-xs text-gray-500">Tick the columns to show; ST-CD and DATE always stay. The page, the Excel and
        the view V2RETAIL.SILVER.VW_DT_DAY_WISE_RXL_SUMMARY follow what you save. Fixed filters narrow the stores for everyone.</p>

      <div className="grid gap-3 lg:grid-cols-4">
        {SECTIONS.map(sec => (
          <div key={sec} className="rounded-xl border border-gray-200 dark:border-gray-700">
            <div className={`flex items-center gap-2 rounded-t-xl px-3 py-1.5 text-xs font-semibold ${GROUP_TINT[sec] || 'bg-gray-100 dark:bg-gray-800'}`}>
              {sec}
              <span className="font-normal text-gray-500">{bySec[sec].filter(c => cols.has(c.key)).length}/{bySec[sec].length}</span>
              <button type="button" onClick={() => setSec(sec, true)} className="ml-auto font-normal text-sky-600 hover:underline">All</button>
              <button type="button" onClick={() => setSec(sec, false)} className="font-normal text-sky-600 hover:underline">Clear</button>
            </div>
            <div className="max-h-80 overflow-auto p-2 text-xs">
              {bySec[sec].map(c => (
                <label key={c.key} className={`flex items-center gap-2 rounded px-1 py-0.5 ${locked.has(c.key) ? 'text-gray-400' : 'cursor-pointer hover:bg-gray-50 dark:hover:bg-gray-800'}`}>
                  <input type="checkbox" checked={cols.has(c.key)} disabled={locked.has(c.key)} onChange={() => toggle(c.key)} className="accent-sky-600" />
                  <span className="truncate">{c.group && !['TD', 'MTD', 'ACH%'].includes(c.group) ? `${c.group} ${c.label}` : c.label}</span>
                  {locked.has(c.key) && <Lock size={10} className="ml-auto" />}
                </label>
              ))}
            </div>
          </div>
        ))}
      </div>

      <div>
        <p className="mb-1 text-xs font-semibold text-gray-700 dark:text-gray-200">Fixed filters <span className="font-normal text-gray-500">(none ticked = every value; Ctrl-click for several)</span></p>
        <div className="flex flex-wrap gap-3">
          {FILTERS.map(([k, lab]) => (
            <label key={k} className="flex flex-col gap-0.5 text-xs">
              <span className="text-gray-500">{lab}{(fil[k] || []).length ? ` · ${fil[k].length}` : ''}</span>
              <select multiple value={fil[k] || []} size={6}
                onChange={e => setFil(f => ({ ...f, [k]: Array.from(e.target.selectedOptions).map(o => o.value) }))}
                className="w-40 rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 px-1 py-0.5">
                {(values?.[k] || []).map(v => <option key={v} value={v}>{v}</option>)}
              </select>
              {(fil[k] || []).length > 0 && (
                <button type="button" onClick={() => setFil(f => ({ ...f, [k]: [] }))} className="self-start text-sky-600 hover:underline">clear</button>
              )}
            </label>
          ))}
        </div>
      </div>
    </div>
  );
}

export default function SfDayRxlSummary() {
  const [params, setParams] = useSearchParams();
  const editing = params.get('edit') === '1';
  const setEditing = (on) => setParams(on ? { edit: '1' } : {}, { replace: true });
  const [date, setDate] = useState('');          // '' = the latest loaded sale day
  const [day, setDay] = useState('');
  const [q, setQ] = useState('');
  const [qLive, setQLive] = useState('');
  const [filters, setFilters] = useState({});
  const [page, setPage] = useState(1);
  const [limit, setLimit] = useState(200);
  const [sort, setSort] = useState(null);
  const [desc, setDesc] = useState(false);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [exporting, setExporting] = useState(false);
  const abort = useRef(null);

  const body = useMemo(() => ({
    date: date || null, day: day || null, q, page, limit, sort, desc,
    filters: Object.fromEntries(Object.entries(filters).filter(([, v]) => v).map(([k, v]) => [k, [v]])),
  }), [date, day, q, page, limit, sort, desc, filters]);

  const load = useCallback(async () => {
    abort.current?.abort();
    const ac = new AbortController();
    abort.current = ac;
    setLoading(true);
    try {
      const { data: d } = await getSfDayRxlResult(body, ac.signal);
      setData(d);
      if (!date && d?.anchor) setDate(d.anchor);
    } catch (e) {
      if (e?.name !== 'CanceledError' && e?.code !== 'ERR_CANCELED')
        toast.error(e.response?.data?.detail || e.message, { duration: 12000 });
    } finally {
      if (abort.current === ac) setLoading(false);
    }
  }, [body, date]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => () => abort.current?.abort(), []);
  useEffect(() => { const t = setTimeout(() => { setPage(1); setQ(qLive); }, 400); return () => clearTimeout(t); }, [qLive]);

  const cols = useMemo(() => data?.columns || [], [data]);
  // row 4 of the workbook: each group over its run of columns
  const groups = useMemo(() => {
    const out = [];
    cols.forEach(c => {
      const last = out[out.length - 1];
      if (last && last.g === c.group) last.n += 1;
      else out.push({ g: c.group, n: 1 });
    });
    return out;
  }, [cols]);

  const doExport = async () => {
    setExporting(true);
    try {
      const { data: blob } = await exportSfDayRxl({ ...body, page: 1 });
      saveBlob(blob, `DAY-WISE-RXL-TD-MTD-SALES-SUMMARY-${data?.anchor || date}.xlsx`);
    } catch (e) {
      toast.error(e.response?.data?.detail || e.message, { duration: 12000 });
    } finally { setExporting(false); }
  };

  const setF = (k, v) => { setPage(1); setFilters(f => ({ ...f, [k]: v })); };
  const pages = data ? Math.max(1, Math.ceil(data.total / data.limit)) : 1;
  const canExport = pageCan('export');
  const onSort = (k) => { setPage(1); if (sort === k) setDesc(d => !d); else { setSort(k); setDesc(false); } };

  return (
    <div className="p-4 md:p-5 space-y-3">
      <div className="flex flex-wrap items-start gap-3">
        <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-sky-600 text-white shadow-sm"><Table2 size={18} /></span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <Link to="/sf-mis-day-trend-reports" className="text-xs text-gray-500 hover:text-sky-600">← Day Wise Trend Reports</Link>
          </div>
          <h1 className="text-lg font-semibold tracking-tight text-gray-900 dark:text-gray-100">{RXL_TITLE}</h1>
          <p className="max-w-4xl text-xs text-gray-500 dark:text-gray-400">
            One row per store per day of the report date's month: TD for that day, MTD as at the report date.
            Values in lakhs. BGT VAL = INC BGT (RXL) until its own source is given; ACT STK PSF uses 0001 + 0006 stock;
            BGT STK = the month's display plan value. Temperature has no source yet.
          </p>
        </div>
        <button type="button" onClick={() => setEditing(true)} disabled={!pageCan('edit')}
          title={pageCan('edit') ? 'Choose the columns and fixed filters of this report' : pageDenyTitle('edit')}
          className="inline-flex items-center gap-1.5 rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-1.5 text-xs font-semibold text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-50">
          <Pencil size={14} /> Edit
        </button>
        <button type="button" onClick={doExport} disabled={exporting || !data || !canExport}
          title={canExport ? 'Download in the workbook layout (rows 4-5 headers)' : pageDenyTitle('export')}
          className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50">
          {exporting ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />} Excel
        </button>
      </div>

      <div className="flex flex-wrap items-end gap-2 text-xs">
        <label className="flex flex-col gap-0.5">
          <span className="text-gray-500">Report date</span>
          <input type="date" value={date} onChange={e => { setPage(1); setDay(''); setDate(e.target.value); }}
            className="rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 px-2 py-1" />
        </label>
        <label className="flex flex-col gap-0.5">
          <span className="text-gray-500">Day</span>
          <select value={day} onChange={e => { setPage(1); setDay(e.target.value); }}
            className="rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 px-2 py-1">
            <option value="">all days</option>
            {(data?.days || []).map(d => <option key={d} value={d}>{dmy(d)}</option>)}
          </select>
        </label>
        {FILTERS.map(([k, lab]) => (
          <label key={k} className="flex flex-col gap-0.5">
            <span className="text-gray-500">{lab}</span>
            <select value={filters[k] || ''} onChange={e => setF(k, e.target.value)}
              className="max-w-[9rem] rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 px-2 py-1">
              <option value="">all</option>
              {(data?.values?.[k] || []).map(v => <option key={v} value={v}>{v}</option>)}
            </select>
          </label>
        ))}
        <label className="flex flex-col gap-0.5">
          <span className="text-gray-500">Store</span>
          <span className="relative">
            <Search size={12} className="absolute left-2 top-1/2 -translate-y-1/2 text-gray-400" />
            <input value={qLive} onChange={e => setQLive(e.target.value)} placeholder="code or name"
              className="w-36 rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 py-1 pl-6 pr-2" />
          </span>
        </label>
        <button type="button" onClick={load} disabled={loading}
          className="inline-flex items-center gap-1 rounded border border-gray-300 dark:border-gray-600 px-2 py-1 hover:bg-gray-50 dark:hover:bg-gray-800">
          <RefreshCw size={12} className={loading ? 'animate-spin' : ''} /> Reload
        </button>
        {data && (
          <span className="ml-auto text-gray-500">
            {data.total.toLocaleString('en-IN')} rows · {data.stores} stores · as at {dmy(data.anchor)}
          </span>
        )}
      </div>

      {editing && (
        <RxlEditor values={data?.allValues} onClose={() => setEditing(false)}
          onSaved={() => { setEditing(false); setPage(1); load(); }} />
      )}

      {data?.fixedFilters && Object.keys(data.fixedFilters).length > 0 && (
        <p className="text-[11px] text-gray-500">Fixed filters: {Object.entries(data.fixedFilters).map(([k, v]) => `${k} = ${v.join(', ')}`).join(' · ')}</p>
      )}

      {!data && loading && (
        <div className="p-6 text-sm text-gray-500">
          <Loader2 size={14} className="inline animate-spin mr-1" />
          building the month for every store (about a minute the first time a date is opened)…
        </div>
      )}

      {data && (
        <div className={`relative overflow-auto rounded-lg border border-gray-200 dark:border-gray-700 ${loading ? 'opacity-60' : ''}`}
             style={{ maxHeight: 'calc(100vh - 230px)' }}>
          <table className="min-w-max border-collapse text-[11px] leading-tight">
            <thead className="sticky top-0 z-20">
              <tr>
                {groups.map((g, i) => (
                  <th key={i} colSpan={g.n}
                    className={`border border-gray-200 dark:border-gray-700 px-1 py-0.5 text-center font-semibold text-gray-700 dark:text-gray-200 ${GROUP_TINT[g.g] || 'bg-gray-100 dark:bg-gray-800'}`}>
                    {g.g}
                  </th>
                ))}
              </tr>
              <tr>
                {cols.map((c, i) => (
                  <th key={c.key} onClick={() => onSort(c.key)} title="Sort"
                    className={`cursor-pointer whitespace-pre-line border border-gray-200 dark:border-gray-700 px-1.5 py-1 text-center font-semibold text-gray-800 dark:text-gray-100 ${GROUP_TINT[c.group] || 'bg-gray-100 dark:bg-gray-800'} ${i < FROZEN.length ? 'sticky z-30' : ''}`}
                    style={i < FROZEN.length ? { left: i === 0 ? 0 : 160 } : undefined}>
                    {c.label}{sort === c.key ? (desc ? ' ▼' : ' ▲') : ''}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {data.rows.map((r, ri) => (
                <tr key={`${r.ST_CD}-${r.DT}`} className={ri % 2 ? 'bg-gray-50 dark:bg-gray-800' : 'bg-white dark:bg-gray-900'}>
                  {cols.map((c, i) => (
                    <td key={c.key}
                      className={`whitespace-nowrap border border-gray-100 dark:border-gray-800 px-1.5 py-0.5 ${c.fmt === 't' || c.fmt === 'd' ? 'text-left' : 'text-right tabular-nums'} ${i < FROZEN.length ? `sticky z-10 ${ri % 2 ? 'bg-gray-50 dark:bg-gray-800' : 'bg-white dark:bg-gray-900'}` : ''} ${i === 0 ? 'min-w-[160px] max-w-[160px] truncate' : ''} ${i === 1 ? 'min-w-[56px] border-r-2 border-r-gray-300' : ''}`}
                      style={i < FROZEN.length ? { left: i === 0 ? 0 : 160 } : undefined}
                      title={i === 0 ? r[c.key] : undefined}>
                      {fmtCell(r[c.key], c.fmt)}
                    </td>
                  ))}
                </tr>
              ))}
              {!data.rows.length && (
                <tr><td colSpan={cols.length || 1} className="p-4 text-center text-gray-500">No rows match.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      {data && (
        <div className="flex items-center gap-2 text-xs text-gray-600 dark:text-gray-300">
          <button type="button" disabled={page <= 1 || loading} onClick={() => setPage(p => p - 1)}
            className="rounded border border-gray-300 dark:border-gray-600 px-2 py-0.5 disabled:opacity-40">‹ Prev</button>
          <span>page {page} of {pages}</span>
          <button type="button" disabled={page >= pages || loading} onClick={() => setPage(p => p + 1)}
            className="rounded border border-gray-300 dark:border-gray-600 px-2 py-0.5 disabled:opacity-40">Next ›</button>
          <select value={limit} onChange={e => { setPage(1); setLimit(Number(e.target.value)); }}
            className="rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 px-1 py-0.5">
            {[100, 200, 500, 1000].map(n => <option key={n} value={n}>{n} rows</option>)}
          </select>
        </div>
      )}
    </div>
  );
}
