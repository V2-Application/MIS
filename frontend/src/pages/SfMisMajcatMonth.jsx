/* MIS -> MAJCAT Month MIS.
   A fixed report: the last 18 COMPLETE months, one row per MAJ_CAT, months horizontal.
   Columns run measure by measure - every month of Sale Qty, then its 18M total, then every month of
   Sale Value, ... GM Value, GRC Qty, GRC Value - the same layout as the Excel download.

   Built and cached server-side (ml-engine sf_mis_majcat_month.py). The window rolls forward on its
   own on the 1st of each month; the first open of a new window takes about a minute. */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Loader2, Download, RefreshCw, CalendarRange, Search } from 'lucide-react';
import toast from 'react-hot-toast';
import { getSfMisMajcatMonth, exportSfMisMajcatMonth } from '../services/api';
import { pageCan, pageDenyTitle } from '../services/permGate';

const MONTHS = 18;
const PAGE = 300;
const fmt = (v) => (v == null ? '' : Math.round(v).toLocaleString('en-IN'));
const BLOCK = ['bg-sky-800', 'bg-green-800', 'bg-purple-800', 'bg-orange-700', 'bg-amber-900'];

const blobText = async (b) => { try { return await b.text(); } catch { return ''; } };

export default function SfMisMajcatMonth() {
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [expBusy, setExpBusy] = useState(false);
  const [measure, setMeasure] = useState('ALL');   // ALL | measure key
  const [q, setQ] = useState('');
  const [showAll, setShowAll] = useState(false);
  const [hideNoSale, setHideNoSale] = useState(false);

  const [elapsed, setElapsed] = useState(0);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);

  // The server builds in the background and answers {status:'building'} until it is ready, so a
  // slow first build can never hit a request timeout. Poll every 5 s.
  const load = async (refresh = false) => {
    setBusy(true); setErr(''); setElapsed(0);
    try {
      let first = true;
      while (alive.current) {
        const { data: d } = await getSfMisMajcatMonth(MONTHS, refresh && first);
        first = false;
        if (d?.status === 'ready') { setData(d); break; }
        setElapsed(d?.elapsedS || 0);
        await new Promise(r => setTimeout(r, 5000));
      }
    } catch (e) {
      setErr(e?.response?.data?.detail || e?.response?.data?.error || e?.message || 'Load failed');
    } finally { if (alive.current) setBusy(false); }
  };
  useEffect(() => { load(false); }, []);

  const doExport = async () => {
    setExpBusy(true);
    const t = toast.loading('Building Excel…');
    try {
      const resp = await exportSfMisMajcatMonth(MONTHS);
      const cd = resp.headers?.['content-disposition'] || '';
      const fname = (/filename="([^"]+)"/.exec(cd) || [])[1] || 'MAJCAT_Month_MIS.xlsx';
      const url = URL.createObjectURL(resp.data);
      const a = document.createElement('a');
      a.href = url; a.download = fname;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 20000);
      toast.success(`Downloaded ${fname}`, { id: t });
    } catch (e) {
      let msg = e?.message || 'Export failed';
      if (e?.response?.data instanceof Blob) {
        const txt = await blobText(e.response.data);
        try { msg = JSON.parse(txt).detail || txt; } catch { msg = txt || msg; }
      }
      toast.error(String(msg).slice(0, 300), { id: t, duration: 10000 });
    } finally { setExpBusy(false); }
  };

  // Column list: [{label, mIdx, monthIdx|null(total), block}]
  const cols = useMemo(() => {
    if (!data) return [];
    const out = [];
    const n = data.months.length;
    data.measures.forEach((m, k) => {
      if (measure !== 'ALL' && measure !== m.key) return;
      data.months.forEach((mo, i) => out.push({ key: `${m.key}_${mo.id}`, label: measure === 'ALL' ? `${mo.label} ${m.label}` : mo.label, k, i, block: k }));
      out.push({ key: `${m.key}_T`, label: `${n}M Total${measure === 'ALL' ? ` ${m.label}` : ''}`, k, i: null, block: k });
    });
    return out;
  }, [data, measure]);

  const rows = useMemo(() => {
    if (!data) return [];
    const s = q.trim().toUpperCase();
    return data.rows.filter(r => (!s || r.maj_cat.includes(s)) && (!hideNoSale || r.total[0] || r.total[1]));
  }, [data, q, hideNoSale]);
  const shown = showAll ? rows : rows.slice(0, PAGE);

  const cell = (r, c) => (c.i == null ? r.total[c.k] : r.cells[c.i][c.k]);
  const canExport = pageCan('export');

  return (
    <div className="p-4 md:p-6">
      <div className="mb-4 flex flex-wrap items-start gap-3">
        <div className="rounded-xl bg-sky-600 p-3 text-white"><CalendarRange size={22} /></div>
        <div className="mr-auto">
          <h1 className="text-2xl font-semibold text-gray-800 dark:text-gray-100">MAJCAT Month MIS</h1>
          <p className="text-sm text-gray-500">
            Last {MONTHS} complete months by MAJCAT: Sale Qty, Sale Value, GM Value, GRC Qty, GRC Value (GRC net of returns).
            {data && <> · <b>{data.months[0].label}</b> to <b>{data.months[data.months.length - 1].label}</b> ({data.from} to {data.to})</>}
          </p>
          {data && <p className="text-[11px] text-gray-400">Built {data.builtAt}{data.cached ? ' (cached)' : ''} · {data.rows.length.toLocaleString('en-IN')} MAJCATs</p>}
        </div>
        <button onClick={() => load(true)} disabled={busy || !pageCan('sync')}
          title={pageCan('sync') ? 'Re-read Snowflake (about a minute)' : pageDenyTitle('sync')}
          className="inline-flex items-center gap-1.5 rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-700 hover:bg-gray-50 disabled:opacity-50 dark:border-gray-700 dark:text-gray-200 dark:hover:bg-gray-800">
          <RefreshCw size={14} className={busy ? 'animate-spin' : ''} /> Refresh
        </button>
        <button onClick={doExport} disabled={expBusy || busy || !data || !canExport}
          title={!canExport ? pageDenyTitle('export') : 'Download the full report as Excel'}
          className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-4 py-2 text-sm font-semibold text-white hover:bg-sky-700 disabled:opacity-50">
          {expBusy ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />} Download Excel
        </button>
      </div>

      {busy && (
        <div className="mb-3 flex items-center gap-2 rounded-xl border border-gray-200 bg-white p-4 text-sm text-gray-500 dark:border-gray-800 dark:bg-gray-900">
          <Loader2 size={16} className="animate-spin" />
          Building {MONTHS} months from Snowflake{elapsed ? ` (${elapsed}s so far)` : ''}. The first load of a new month can take a few minutes; after that it is instant.
          {data && ' The table below is the previous build.'}
        </div>
      )}
      {err && <div className="mb-3 rounded-lg border border-rose-200 bg-rose-50 p-3 text-sm text-rose-700 dark:border-rose-900 dark:bg-rose-950 dark:text-rose-300">{String(err).slice(0, 400)}</div>}

      {data && (
        <>
          <div className="mb-3 flex flex-wrap items-center gap-3">
            <div className="flex flex-wrap gap-1">
              {[{ key: 'ALL', label: 'All measures' }, ...data.measures].map(m => (
                <button key={m.key} onClick={() => setMeasure(m.key)}
                  className={`rounded-full px-3 py-1 text-xs font-medium ${measure === m.key ? 'bg-sky-600 text-white' : 'bg-gray-100 text-gray-700 hover:bg-gray-200 dark:bg-gray-800 dark:text-gray-200'}`}>
                  {m.label}
                </button>
              ))}
            </div>
            <label className="relative">
              <Search size={13} className="absolute left-2 top-2 text-gray-400" />
              <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search MAJCAT"
                className="w-48 rounded border border-gray-300 bg-white py-1 pl-7 pr-2 text-xs dark:border-gray-700 dark:bg-gray-950" />
            </label>
            <label className="flex cursor-pointer items-center gap-1.5 text-xs text-gray-600 dark:text-gray-300">
              <input type="checkbox" checked={hideNoSale} onChange={e => setHideNoSale(e.target.checked)} />
              Hide MAJCATs with no sale
            </label>
            <span className="text-xs text-gray-500">{rows.length.toLocaleString('en-IN')} rows</span>
          </div>

          <div className="max-h-[70vh] overflow-auto rounded-xl border border-gray-200 bg-white dark:border-gray-800 dark:bg-gray-900">
            <table className="border-separate border-spacing-0 text-xs">
              <thead className="sticky top-0 z-20">
                <tr>
                  <th className="sticky left-0 z-30 min-w-[170px] border-b border-r border-gray-300 bg-sky-900 px-2 py-2 text-left text-white">MAJCAT</th>
                  {cols.map(c => (
                    <th key={c.key}
                      className={`${BLOCK[c.block]} min-w-[96px] whitespace-nowrap border-b border-r border-white/20 px-2 py-2 text-right font-semibold text-white ${c.i == null ? 'brightness-75' : ''}`}>
                      {c.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {[data.grand, ...shown].map((r, j) => {
                  const g = j === 0;
                  return (
                    <tr key={r.maj_cat + j} className={g ? 'font-semibold' : 'hover:bg-sky-50 dark:hover:bg-gray-800'}>
                      <td className={`sticky left-0 z-10 whitespace-nowrap border-b border-r border-gray-200 px-2 py-1 dark:border-gray-800 ${g ? 'bg-amber-100 dark:bg-amber-900' : 'bg-white dark:bg-gray-900'}`}>{r.maj_cat}</td>
                      {cols.map(c => (
                        <td key={c.key}
                          className={`whitespace-nowrap border-b border-r border-gray-100 px-2 py-1 text-right tabular-nums dark:border-gray-800 ${g ? 'bg-amber-50 dark:bg-amber-950' : ''} ${c.i == null ? 'bg-gray-50 font-semibold dark:bg-gray-800' : ''}`}>
                          {fmt(cell(r, c))}
                        </td>
                      ))}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {!showAll && rows.length > PAGE && (
            <button onClick={() => setShowAll(true)} className="mt-2 text-xs font-medium text-sky-700 hover:underline dark:text-sky-400">
              Showing first {PAGE} of {rows.length.toLocaleString('en-IN')}. Show all
            </button>
          )}
        </>
      )}
    </div>
  );
}
