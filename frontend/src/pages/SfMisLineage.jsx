import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { Loader2, RefreshCw, Download, Database, Table2, Eye, Cog, Search,
         AlertTriangle, CheckCircle2, Trash2 } from 'lucide-react';
import toast from 'react-hot-toast';
import { getSfMisLineage, exportSfMisLineage, dropSfMisOrphanViews } from '../services/api';
import { pageCan, pageDenyTitle } from '../services/permGate';

/* Snowflake MIS — DEPENDENCIES.

   Every object behind the MIS numbers, grouped by which pipeline it belongs to and ordered by
   where it sits in that pipeline: SOURCE -> LOADER -> FACT -> what reads it.

   Grouped by PIPE rather than by schema, because the question this page answers is "where did the
   sale number come from", not "what lives in BRONZE". A schema listing is something Snowsight
   already does better.

   Row counts and sizes come from INFORMATION_SCHEMA metadata, so opening this page costs nothing
   even though one of the sources is 2.5 billion rows. */

const STAGE_ORDER = ['SOURCE', 'LOADER', 'FACT', 'REGISTRY', 'MASTER', 'DEFINITION',
                     'RUN LOG', 'PUBLISHED VIEW'];

const PIPE_STYLE = {
  SALE:    { bar: 'bg-emerald-500', chip: 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-900/25 dark:text-emerald-300 dark:border-emerald-800' },
  STOCK:   { bar: 'bg-indigo-500',  chip: 'bg-indigo-50 text-indigo-700 border-indigo-200 dark:bg-indigo-900/25 dark:text-indigo-300 dark:border-indigo-800' },
  MASTER:  { bar: 'bg-amber-500',   chip: 'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-900/25 dark:text-amber-300 dark:border-amber-800' },
  REPORTS: { bar: 'bg-violet-500',  chip: 'bg-violet-50 text-violet-700 border-violet-200 dark:bg-violet-900/25 dark:text-violet-300 dark:border-violet-800' },
};

const PIPE_NOTE = {
  SALE: 'VBRP is the only source with full history — which is why a stored KPI anchor can be right '
      + 'on a day the day-wise fact has never been loaded for.',
  STOCK: 'Three separate sources feed one fact, and their tag families OVERLAP. Never total across '
       + 'the ET LGORT tags, the LQUA LQ_/LQL_ tags and LQB_ — they describe the same stock.',
  MASTER: 'Joined LEFT and live, so a store or article renamed today changes the labels on a '
        + 'past-dated report. The measures are fixed by the fact rows; the descriptions are not.',
  REPORTS: 'Nothing is materialised per report — a definition is a few hundred bytes of JSON. The '
         + 'SILVER views are generated from those definitions and replaced on every save.',
};

const ICON = { TABLE: Table2, VIEW: Eye, PROCEDURE: Cog };

const fmtRows = (n) => (n === null || n === undefined ? '—' : Number(n).toLocaleString('en-IN'));
const fmtBytes = (b) => {
  if (b === null || b === undefined) return '—';
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(0)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / 1048576).toFixed(0)} MB`;
  return `${(b / 1073741824).toFixed(1)} GB`;
};
const fmtWhen = (s) => {
  if (!s) return '—';
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? String(s).slice(0, 16) : d.toLocaleString('en-IN', {
    day: '2-digit', month: 'short', year: '2-digit', hour: '2-digit', minute: '2-digit',
  });
};

export default function SfMisLineage() {
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState(true);
  const [err, setErr] = useState('');
  const [q, setQ] = useState('');
  const [exporting, setExporting] = useState(false);
  const [dropping, setDropping] = useState(false);

  const load = useCallback(async () => {
    setBusy(true); setErr('');
    try {
      const { data } = await getSfMisLineage();
      setData(data);
    } catch (e) {
      setErr(e.response?.data?.detail || e.response?.data?.error || e.message);
      setData(null);
    } finally { setBusy(false); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const ql = q.trim().toLowerCase();
  const rows = useMemo(() => {
    const all = data?.rows || [];
    if (!ql) return all;
    // Searches the NOTE too: the notes carry the traps, so "overlap" or "whitelist" should find
    // the object they describe rather than nothing.
    return all.filter(r => `${r.pipe} ${r.stage} ${r.schema} ${r.name} ${r.note}`
      .toLowerCase().includes(ql));
  }, [data, ql]);

  const pipes = useMemo(() => {
    const by = {};
    for (const r of rows) (by[r.pipe] = by[r.pipe] || []).push(r);
    for (const k of Object.keys(by)) {
      by[k].sort((a, b) => (STAGE_ORDER.indexOf(a.stage) - STAGE_ORDER.indexOf(b.stage))
                           || a.name.localeCompare(b.name));
    }
    return by;
  }, [rows]);

  const missing = data?.missing || [];
  const orphans = data?.orphans || [];

  return (
    <div className="p-6 space-y-4">
      <div>
        <h1 className="flex items-center gap-2 text-2xl font-bold text-gray-800 dark:text-gray-100">
          <Database className="text-sky-500" size={26} />
          Snowflake MIS — Dependencies
        </h1>
        <p className="mt-1 text-sm text-gray-500 dark:text-gray-400 max-w-4xl">
          Every table, view and procedure behind the MIS numbers, in the order data moves through
          them — <span className="font-semibold">source → loader → fact → what reads it</span>.
          <span className="font-semibold">Data through</span> is the newest day each table holds;
          <span className="font-semibold"> Last loaded</span> is when that was written. Both come
          from Snowflake's own metadata, so this page is free to open even though one source holds
          2.5 billion rows.
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-1.5 border border-gray-300 dark:border-gray-600 rounded-lg px-2 bg-white dark:bg-gray-800">
          <Search size={13} className="text-gray-400 shrink-0" />
          <input value={q} onChange={e => setQ(e.target.value)}
            placeholder="Search name, schema or note…"
            className="text-xs py-2 w-64 bg-transparent focus:outline-none" />
        </div>
        <button onClick={load} disabled={busy}
          className="inline-flex items-center gap-1.5 rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-2 text-xs font-semibold hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-50">
          {busy ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />} Refresh
        </button>
        <button onClick={async () => {
          setExporting(true);
          try {
            const { data } = await exportSfMisLineage();
            const url = URL.createObjectURL(data);
            const a = document.createElement('a');
            a.href = url; a.download = 'MIS_DEPENDENCIES.csv'; a.click();
            URL.revokeObjectURL(url);
          } catch (e) { toast.error(e.message); }
          finally { setExporting(false); }
        }} disabled={exporting || !data || !pageCan('export')}
          title={pageCan('export') ? undefined : pageDenyTitle('export')}
          className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50">
          {exporting ? <Loader2 size={13} className="animate-spin" /> : <Download size={13} />} CSV
        </button>
        {data && (
          <span className="ml-auto flex items-center gap-1.5 text-xs">
            {missing.length ? (
              <span className="inline-flex items-center gap-1.5 text-rose-600 dark:text-rose-400 font-semibold">
                <AlertTriangle size={13} /> {missing.length} object(s) missing
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 text-emerald-600 dark:text-emerald-400">
                <CheckCircle2 size={13} /> all {data.counts.total} objects present
              </span>
            )}
          </span>
        )}
      </div>

      {/* A missing object is the whole reason the list is curated rather than discovered: something
          that vanished has to be loud, not simply absent from the page. */}
      {missing.length > 0 && (
        <div className="rounded-xl border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-900/20 p-3 text-xs">
          <p className="font-semibold text-rose-800 dark:text-rose-300 mb-1">
            These objects are referenced by the MIS module but do not exist:
          </p>
          <ul className="font-mono text-rose-700 dark:text-rose-400 space-y-0.5">
            {missing.map(m => <li key={m}>{m}</li>)}
          </ul>
        </div>
      )}

      {/* An orphan view is a view still answering under the name of a report nobody can see the
          definition of. Deleting a report drops its view, but that drop is best-effort and never
          fails the delete - so this is the only place a failed drop would ever surface. */}
      {orphans.length > 0 && (
        <div className="rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/20 p-3 text-xs">
          <p className="font-semibold text-amber-800 dark:text-amber-300 mb-1">
            {orphans.length} view(s) outlived the report that made them:
          </p>
          <ul className="font-mono text-amber-700 dark:text-amber-400 space-y-0.5 mb-2">
            {orphans.map(o => <li key={o}>{o}</li>)}
          </ul>
          <button onClick={async () => {
            if (!window.confirm(`Drop ${orphans.length} orphan view(s) from Snowflake?

`
              + 'Only VW_MIS_* views whose report no longer exists are dropped. Views belonging to '
              + 'a live report cannot be touched.')) return;
            setDropping(true);
            try {
              const { data } = await dropSfMisOrphanViews();
              toast.success(data.message || 'done');
              if (data.failed?.length) toast.error(`${data.failed.length} could not be dropped`);
              await load();
            } catch (e) { toast.error(e.response?.data?.detail || e.message); }
            finally { setDropping(false); }
          }} disabled={dropping || !pageCan('delete')}
            title={pageCan('delete') ? undefined : pageDenyTitle('delete')}
            className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-700 disabled:opacity-50">
            {dropping ? <Loader2 size={13} className="animate-spin" /> : <Trash2 size={13} />}
            {dropping ? 'Dropping…' : 'Drop orphan view(s)'}
          </button>
        </div>
      )}

      {err && (
        <div className="rounded-xl border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-900/20 p-3 text-sm text-rose-700 dark:text-rose-300">
          {err}
        </div>
      )}

      {busy && !data && (
        <div className="p-10 text-center text-sm text-gray-400">
          <Loader2 size={18} className="inline animate-spin mr-2" />reading Snowflake metadata…
        </div>
      )}

      {data && (data.pipes || []).filter(p => pipes[p]?.length).map(pipe => {
        const st = PIPE_STYLE[pipe] || PIPE_STYLE.MASTER;
        return (
          <div key={pipe} className="rounded-xl border border-gray-200 dark:border-gray-700 overflow-hidden bg-white dark:bg-gray-800">
            <div className="flex items-start gap-3 px-4 py-3 border-b border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900">
              <span className={`w-1 self-stretch rounded ${st.bar}`} />
              <div className="min-w-0">
                <span className="text-sm font-bold tracking-wide text-gray-800 dark:text-gray-100">{pipe}</span>
                <span className="ml-2 text-[11px] text-gray-400">{pipes[pipe].length} object(s)</span>
                <p className="mt-0.5 text-[11px] text-gray-500 dark:text-gray-400 max-w-4xl">{PIPE_NOTE[pipe]}</p>
              </div>
            </div>
            <div className="overflow-x-auto">
              <table className="min-w-full text-xs">
                <thead className="bg-gray-50/60 dark:bg-gray-900/40">
                  <tr className="text-left text-[10px] uppercase tracking-wide text-gray-500">
                    <th className="px-3 py-2 font-semibold">Stage</th>
                    <th className="px-3 py-2 font-semibold">Object</th>
                    <th className="px-3 py-2 font-semibold text-right">Rows</th>
                    <th className="px-3 py-2 font-semibold text-right">Size</th>
                    {/* Two different questions, so two columns. "Data through" is the newest DAY the
                        table holds - the one that explains a short MTD. "Last loaded" is when that
                        content was written. A table can be loaded at 07:00 and still only reach
                        yesterday, and only these two side by side show that. */}
                    <th className="px-3 py-2 font-semibold">Data through</th>
                    <th className="px-3 py-2 font-semibold">Last loaded</th>
                    <th className="px-3 py-2 font-semibold">What it is</th>
                  </tr>
                </thead>
                <tbody>
                  {pipes[pipe].map(r => {
                    const Icon = ICON[r.type] || Table2;
                    return (
                      <tr key={r.fqn}
                        className="border-t border-gray-100 dark:border-gray-700 align-top odd:bg-white even:bg-gray-50/50 dark:odd:bg-gray-800 dark:even:bg-gray-800/50">
                        <td className="px-3 py-2 whitespace-nowrap">
                          <span className={`inline-block rounded border px-1.5 py-0.5 text-[10px] font-semibold ${st.chip}`}>
                            {r.stage}
                          </span>
                        </td>
                        <td className="px-3 py-2 whitespace-nowrap">
                          <span className="inline-flex items-center gap-1.5">
                            <Icon size={12} className="text-gray-400 shrink-0" />
                            <span className="font-mono font-semibold text-gray-800 dark:text-gray-100">{r.name}</span>
                            {/* A VW_MIS_* view that is NOT ours. Badged rather than hidden: it
                                shares the prefix, so someone auditing the list needs to know why
                                it is here and that the orphan cleanup will not touch it. */}
                            {r.status === 'UNMANAGED' && (
                              <span className="rounded border border-slate-300 dark:border-slate-600 bg-slate-100 dark:bg-slate-700 px-1 py-0.5 text-[9px] font-semibold text-slate-600 dark:text-slate-300">
                                not ours
                              </span>
                            )}
                            {r.status === 'ORPHAN' && (
                              <span className="rounded border border-amber-300 dark:border-amber-700 bg-amber-100 dark:bg-amber-900/40 px-1 py-0.5 text-[9px] font-semibold text-amber-700 dark:text-amber-300">
                                orphan
                              </span>
                            )}
                          </span>
                          {/* The fully-qualified name is what someone pastes into Snowsight, so it
                              is on the row rather than hidden behind a tooltip. */}
                          <div className="font-mono text-[10px] text-gray-400">{r.fqn}</div>
                        </td>
                        <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap">{fmtRows(r.rows)}</td>
                        <td className="px-3 py-2 text-right tabular-nums whitespace-nowrap text-gray-500">{fmtBytes(r.bytes)}</td>
                        <td className="px-3 py-2 whitespace-nowrap">
                          {r.dataThrough
                            ? <span className="font-semibold text-gray-800 dark:text-gray-100">{String(r.dataThrough).slice(0, 10)}</span>
                            : <span className="text-gray-300 dark:text-gray-600"
                                title="No native date column to read — its date is stored as TEXT, so a MAX would be a string comparison over hundreds of millions of rows.">—</span>}
                        </td>
                        <td className="px-3 py-2 whitespace-nowrap text-gray-500">{fmtWhen(r.lastLoaded)}</td>
                        <td className="px-3 py-2 text-gray-600 dark:text-gray-300 max-w-xl">{r.note}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        );
      })}

      {data && !rows.length && (
        <div className="p-10 text-center text-sm text-gray-400">nothing matches “{q}”</div>
      )}
    </div>
  );
}
