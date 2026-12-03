import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { Activity, AlertTriangle, Ban, CheckCircle2, Clock, Database,
         Info, Loader2, Play, RefreshCw } from 'lucide-react';
import toast from 'react-hot-toast';
import { getSfMisMonitorOverview, getSfMisMonitorCoverage, getSfMisMonitorGaps,
         getSfMisMonitorRuns, loadSfMisGap, clearSfMisMonitorCache } from '../services/api';
import { pageCan, pageDenyTitle } from '../services/permGate';

/* ─────────────────────────────────────────────────────────────────────────────
   Snowflake MIS — MODULE MONITOR

   WHAT THIS PAGE IS FOR
   The MIS reports are SUMs over a date range of two day-wise facts that are
   loaded a range at a time. A day loaded for ONE STORE contributes one store,
   and every report prints that total exactly like a whole one. Measured when
   this page was written (31-Aug-2026):

       SALE   512 days stored — 2 whole, 30 partial, 479 AT A SINGLE STORE
       STOCK   11 days stored — 2 whole,  1 at three stores, 7 at one
       29-Aug missing from sale entirely, though VBRP holds 408 stores for it

   The existing "512 days, 419 stores" summary on the Variant Article page reads
   as healthy, which is precisely why this went unnoticed. So this page never
   shows a total without showing how much of it is real.

   THE GRID IS THE POINT, NOT THE TILES
   A per-day cell for every day in the window, coloured by verdict, is the only
   shape in which "most of August is one store" is visible at a glance. Tiles
   summarise; a summary is what hid the problem.
   ───────────────────────────────────────────────────────────────────────────── */

const CARD = 'bg-white dark:bg-slate-900 rounded-xl border border-gray-200 dark:border-slate-700 shadow-sm';
const num = (v, d = 0) => Number(v || 0).toLocaleString('en-IN', { maximumFractionDigits: d });
const pretty = (d) => (d ? String(d).split('-').reverse().join('-') : '—');
const todayIso = () => new Date().toISOString().slice(0, 10);
const isoMinus = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
/* Yesterday IN IST, which is the day the nightly loaders actually fill.
   toISOString() is UTC, so between midnight and 05:30 IST a plain `today - 1` lands two days back
   and the page would open on a day nobody has loaded yet. Shifting by +5:30 before subtracting the
   day keeps "yesterday" meaning yesterday to the person reading it. */
const IST_YDAY = () => new Date(Date.now() + 5.5 * 3600e3 - 86400000).toISOString().slice(0, 10);

/* Timestamps arrive as TIMESTAMP_TZ, i.e. carrying their own offset, so the
   browser can localise them correctly with no convention to remember. This is
   the whole reason db-scripts/305 does not use TIMESTAMP_NTZ. */
const when = (iso) => (iso ? new Date(iso).toLocaleString(undefined, {
  day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit',
}) : '—');
const dur = (ms) => (ms == null ? '—' : ms < 1000 ? `${ms}ms`
  : ms < 90_000 ? `${(ms / 1000).toFixed(1)}s` : `${(ms / 60000).toFixed(1)}m`);

/* One vocabulary for the four verdicts, used by the grid, the legend and the
   tallies. Defined once so the colour of a cell and the colour of its count can
   never drift apart. */
const V = {
  FULL:          { label: 'Full',          cell: 'bg-emerald-500',                       text: 'text-emerald-700 dark:text-emerald-300', ring: 'ring-emerald-500' },
  PARTIAL:       { label: 'Partial',       cell: 'bg-amber-400',                         text: 'text-amber-700 dark:text-amber-300',     ring: 'ring-amber-400' },
  MISSING:       { label: 'Missing',       cell: 'bg-rose-500',                          text: 'text-rose-700 dark:text-rose-300',       ring: 'ring-rose-500' },
  // Grey and never counted as work: the source had no rows either, so there is
  // nothing to load. Telling someone to load a day that was never billed is how
  // a monitor teaches people to stop believing it.
  NOT_IN_SOURCE: { label: 'Not in source', cell: 'bg-gray-300 dark:bg-slate-700',        text: 'text-gray-500 dark:text-slate-400',      ring: 'ring-gray-400' },
};

function Tile({ icon: Icon, label, value, sub, tone = 'default' }) {
  const toneCls = {
    default: 'text-gray-900 dark:text-slate-100',
    good: 'text-emerald-600 dark:text-emerald-400',
    warn: 'text-amber-600 dark:text-amber-400',
    bad: 'text-rose-600 dark:text-rose-400',
  }[tone];
  return (
    <div className={`${CARD} p-3`}>
      <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-gray-500 dark:text-slate-400">
        <Icon className="w-3.5 h-3.5" /> {label}
      </div>
      <div className={`mt-1 text-xl font-bold tabular-nums ${toneCls}`}>{value}</div>
      {sub && <div className="text-[11px] text-gray-500 dark:text-slate-400 mt-0.5">{sub}</div>}
    </div>
  );
}

/* ── The day grid ────────────────────────────────────────────────────────────
   One cell per day. Hovering gives the server's own sentence for that day —
   never a re-derivation in the browser, so this page and the strips on the
   report pages can never explain the same day two different ways. */
function DayGrid({ days, kind, onPick, picked }) {
  if (!days?.length) return <div className="text-xs text-gray-400 py-6 text-center">no days in range</div>;
  return (
    <div className="flex flex-wrap gap-[3px]">
      {days.map(d => {
        const v = V[d.verdict] || V.NOT_IN_SOURCE;
        const on = picked?.dt === d.dt && picked?.kind === kind;
        return (
          <button
            key={d.dt}
            type="button"
            onClick={() => onPick(on ? null : { ...d, kind })}
            title={`${pretty(d.dt)} — ${v.label}\n${d.why}\n\n${num(d.factRows)} rows`
                   + `${d.valuePct != null ? `\n${d.valuePct}% of the day's billed value` : ''}`
                   + `${d.lastLoadedAt ? `\nloaded ${when(d.lastLoadedAt)}` : ''}`}
            className={`w-[13px] h-[13px] rounded-[2px] ${v.cell} transition
                        hover:scale-125 hover:z-10 ${on ? 'ring-2 ring-offset-1 ring-sky-500 dark:ring-offset-slate-900 scale-125' : ''}`}
          />
        );
      })}
    </div>
  );
}

function Tally({ t }) {
  if (!t) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px]">
      {['FULL', 'PARTIAL', 'MISSING', 'NOT_IN_SOURCE'].map(k => (
        t[k] ? (
          <span key={k} className={`inline-flex items-center gap-1 font-semibold ${V[k].text}`}>
            <span className={`w-2.5 h-2.5 rounded-[2px] ${V[k].cell}`} />
            {t[k]} {V[k].label.toLowerCase()}
          </span>
        ) : null
      ))}
    </div>
  );
}

export default function SfMisMonitor() {
  // Both default to YESTERDAY (IST): that is the day the 07:00 load fills, so it is the day worth
  // checking first. The 30d/60d/90d presets are one click away when a wider look is wanted.
  const [from, setFrom] = useState(IST_YDAY());
  const [to, setTo] = useState(IST_YDAY());
  const [cov, setCov] = useState(null);
  const [ov, setOv] = useState(null);
  const [gaps, setGaps] = useState(null);
  const [runs, setRuns] = useState([]);
  const [runErr, setRunErr] = useState('');
  const [busy, setBusy] = useState(false);
  const [picked, setPicked] = useState(null);
  const [loading, setLoading] = useState(null);   // the gap range currently being run
  const [tab, setTab] = useState('coverage');

  const load = useCallback(async (refresh = false) => {
    if (from > to) { toast.error('From date is after To date'); return; }
    setBusy(true);
    try {
      const [c, o, g] = await Promise.all([
        getSfMisMonitorCoverage(from, to, 'both', refresh),
        getSfMisMonitorOverview(60, refresh),
        getSfMisMonitorGaps(from, to, 'both'),
      ]);
      setCov(c.data); setOv(o.data); setGaps(g.data);
    } catch (e) {
      toast.error(e?.response?.data?.error || e?.response?.data?.detail || e.message);
    } finally { setBusy(false); }
  }, [from, to]);

  const loadRuns = useCallback(async () => {
    try {
      const { data } = await getSfMisMonitorRuns(30, 200);
      setRuns(data.runs || []); setRunErr(data.error || '');
    } catch (e) { setRunErr(e.message); }
  }, []);

  useEffect(() => { load(false); }, [load]);
  useEffect(() => { loadRuns(); }, [loadRuns]);

  /* Running a gap goes through the same endpoint the "Load from proc" panel
     uses, so there is exactly one set of rules about ranges, stores and the
     31-day cap. The only difference is that the run log records it as
     triggered_by='monitor'. */
  const runGap = async (r) => {
    setLoading(`${r.kind}|${r.from}|${r.to}`);
    const t = toast.loading(`Loading ${pretty(r.from)} → ${pretty(r.to)} …`);
    try {
      const { data } = await loadSfMisGap({ from: r.from, to: r.to, stores: [] });
      const msg = Object.values(data.messages || {}).filter(Boolean).join(' · ');
      toast.success(msg || 'loaded', { id: t, duration: 8000 });
      // Bypass the TTL cache: the whole point of pressing this was to change
      // what the grid says, and a cached "still missing" would read as failure.
      await load(true);
      await loadRuns();
    } catch (e) {
      toast.error(e?.response?.data?.error || e?.response?.data?.detail || e.message,
                  { id: t, duration: 10000 });
    } finally { setLoading(null); }
  };

  const th = cov?.thresholds || ov?.thresholds;
  const saleT = cov?.tally?.sale, stockT = cov?.tally?.stock;
  const nDays = cov?.days || 0;

  // The headline is deliberately the count of SOUND days, not of stored days.
  // "512 days stored" was the reading that hid the problem for months.
  const soundTone = (t) => {
    if (!t || !nDays) return 'default';
    const bad = t.actionable / Math.max(nDays, 1);
    return bad === 0 ? 'good' : bad >= 0.5 ? 'bad' : 'warn';
  };

  const staleRuns = ov?.staleRuns || [];

  const gapRanges = gaps?.ranges || [];
  const gapTotal = useMemo(() => gapRanges.reduce((a, r) => a + r.days, 0), [gapRanges]);

  return (
    <div className="p-4 sm:p-6 max-w-[1500px] mx-auto space-y-4">
      {/* ── header ────────────────────────────────────────────────────── */}
      <div>
        <h1 className="text-2xl font-bold flex items-center gap-2 text-gray-900 dark:text-slate-100">
          <Activity className="w-6 h-6 text-sky-600" />
          MIS Module Monitor
        </h1>
        <p className="text-sm text-gray-600 dark:text-slate-400 mt-1 max-w-4xl">
          Every MIS window — TD, MTD, YTD, LAST_6MONTH — is a <strong>sum over a date range</strong> of
          the two day-wise facts. A day that was loaded for one store contributes one store, and the
          report prints that total exactly like a whole one. This page scores <em>every day</em> against
          the source rows that should have produced it, so a short window cannot look complete.
        </p>
      </div>

      {/* ── stale-run banner: a load that started and never reported back ─ */}
      {staleRuns.length > 0 && (
        <div className="rounded-lg border border-amber-300 bg-amber-50 dark:bg-amber-950/50 dark:border-amber-800 px-3 py-2">
          <div className="flex items-start gap-2 text-[12px] text-amber-900 dark:text-amber-200">
            <Clock className="w-4 h-4 mt-0.5 shrink-0" />
            <div>
              <strong>{staleRuns.length} load{staleRuns.length > 1 ? 's' : ''} started and never finished.</strong>{' '}
              Either still running, or the ml-engine stopped mid-call — Snowflake cannot tell the two
              apart, so the age is shown and the judgement is yours.
              <ul className="mt-1 space-y-0.5 font-mono text-[11px]">
                {staleRuns.map(r => (
                  <li key={r.runId}>
                    {r.kind} · {pretty(r.from)}→{pretty(r.to)} · {r.ageMin} min ago · {r.host}
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </div>
      )}

      {/* ── controls ─────────────────────────────────────────────────── */}
      <div className={`${CARD} p-3 flex flex-wrap items-end gap-3`}>
        <label className="text-[11px] font-semibold uppercase tracking-wide text-gray-500 dark:text-slate-400">
          From
          <input type="date" value={from} onChange={e => setFrom(e.target.value)}
                 className="block mt-0.5 px-2 py-1.5 text-sm rounded border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800 dark:text-slate-100" />
        </label>
        <label className="text-[11px] font-semibold uppercase tracking-wide text-gray-500 dark:text-slate-400">
          To
          <input type="date" value={to} onChange={e => setTo(e.target.value)}
                 className="block mt-0.5 px-2 py-1.5 text-sm rounded border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800 dark:text-slate-100" />
        </label>
        <div className="flex items-center gap-1">
          {[[30, '30d'], [60, '60d'], [90, '90d'], [180, '6m'], [365, '1y']].map(([n, l]) => (
            <button key={n} type="button"
                    onClick={() => { setFrom(isoMinus(n - 1)); setTo(todayIso()); }}
                    className="px-2 py-1 text-[11px] font-semibold rounded border border-gray-300 dark:border-slate-600 hover:bg-gray-100 dark:hover:bg-slate-800 dark:text-slate-300">
              {l}
            </button>
          ))}
        </div>
        <button type="button" onClick={() => load(true)} disabled={busy}
                className="ml-auto inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-semibold rounded bg-sky-600 text-white hover:bg-sky-700 disabled:opacity-50">
          {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
          Refresh
        </button>
        <button type="button" disabled={!pageCan('manage')} title={pageCan('manage') ? undefined : pageDenyTitle('manage')}
                onClick={() => clearSfMisMonitorCache().then(() => { toast.success('cache cleared'); load(true); })}
                className="px-3 py-1.5 text-sm rounded border border-gray-300 dark:border-slate-600 hover:bg-gray-100 dark:hover:bg-slate-800 dark:text-slate-300">
          Clear cache
        </button>
      </div>

      {/* ── tiles ────────────────────────────────────────────────────── */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Tile icon={CheckCircle2} label="Sale days sound"
              value={saleT ? `${saleT.FULL} / ${nDays}` : '—'}
              tone={soundTone(saleT)}
              sub={saleT ? `${saleT.actionable} need loading` : 'in the selected range'} />
        <Tile icon={CheckCircle2} label="Stock days sound"
              value={stockT ? `${stockT.FULL} / ${nDays}` : '—'}
              tone={soundTone(stockT)}
              sub={stockT ? `${stockT.actionable} need loading` : 'in the selected range'} />
        <Tile icon={Clock} label="Freshest sound sale day"
              value={pretty(ov?.freshestSoundDay?.sale)}
              sub="the newest FULLY loaded day — not simply the newest day present" />
        <Tile icon={Database} label="Fact span"
              value={ov?.span?.sale ? `${num(ov.span.sale.days)} d` : '—'}
              sub={ov?.span?.sale
                ? `sale ${num(ov.span.sale.rows)} rows · stock ${num(ov.span.stock?.rows)} rows`
                : ''} />
      </div>

      {/* ── tabs ─────────────────────────────────────────────────────── */}
      <div className="flex items-center gap-1 border-b border-gray-200 dark:border-slate-700">
        {[['coverage', 'Coverage'], ['gaps', `What to load${gapRanges.length ? ` (${gapRanges.length})` : ''}`],
          ['runs', `Load history${runs.length ? ` (${runs.length})` : ''}`]].map(([k, l]) => (
          <button key={k} type="button" onClick={() => setTab(k)}
                  className={`px-3 py-2 text-sm font-semibold border-b-2 -mb-px transition ${
                    tab === k ? 'border-sky-600 text-sky-700 dark:text-sky-400'
                              : 'border-transparent text-gray-500 dark:text-slate-400 hover:text-gray-700'}`}>
            {l}
          </button>
        ))}
      </div>

      {/* ══ COVERAGE ═══════════════════════════════════════════════════ */}
      {tab === 'coverage' && (
        <div className="space-y-3">
          {['sale', 'stock'].map(kind => (
            <div key={kind} className={`${CARD} p-4`}>
              <div className="flex flex-wrap items-baseline justify-between gap-2 mb-2">
                <h2 className="text-sm font-bold uppercase tracking-wide text-gray-700 dark:text-slate-300">
                  {kind === 'sale' ? 'Sale — DAY_WISE_ST_VAR_SALE' : 'Stock — DAY_WISE_ST_VAR_STOCK'}
                </h2>
                <Tally t={cov?.tally?.[kind]} />
              </div>
              <DayGrid days={cov?.coverage?.[kind]} kind={kind} onPick={setPicked} picked={picked} />
              <div className="mt-2 text-[11px] text-gray-500 dark:text-slate-400">
                {kind === 'sale'
                  ? 'Scored on stores AND on money: the day’s SALE_V is tied back to SUM(NETWR) at source, so a day loaded before billing finished is caught even when every store is present.'
                  : 'Scored on stores only. Its source is ~19.7M rows a day, and summing that across the window would not open quickly.'}
              </div>
            </div>
          ))}

          {/* Detail for the clicked day. Kept out of the tooltip as well as in
              it, because a tooltip cannot be read and copied at the same time. */}
          {picked && (
            <div className={`${CARD} p-4`}>
              <div className="flex items-center gap-2 mb-2">
                <span className={`w-3 h-3 rounded-[2px] ${(V[picked.verdict] || V.NOT_IN_SOURCE).cell}`} />
                <h3 className="text-sm font-bold text-gray-900 dark:text-slate-100">
                  {pretty(picked.dt)} · {picked.kind} · {(V[picked.verdict] || {}).label}
                </h3>
                <button type="button" onClick={() => setPicked(null)}
                        className="ml-auto text-xs text-gray-400 hover:text-gray-600">close</button>
              </div>
              <p className="text-[13px] text-gray-700 dark:text-slate-300 mb-3">{picked.why}</p>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-[12px]">
                {[['Rows in fact', num(picked.factRows)],
                  ['Stores loaded', `${picked.factStores} of ${picked.srcStores}`],
                  ['Store %', picked.storePct == null ? '—' : `${picked.storePct}%`],
                  ['Value % of source', picked.valuePct == null ? 'not scored' : `${picked.valuePct}%`],
                  ['Last loaded', when(picked.lastLoadedAt)],
                  ...(picked.tags != null ? [['Stock tags', picked.tags]] : [])].map(([k, v]) => (
                  <div key={k}>
                    <div className="text-[10px] uppercase tracking-wide text-gray-500 dark:text-slate-400">{k}</div>
                    <div className="font-semibold tabular-nums text-gray-900 dark:text-slate-100">{v}</div>
                  </div>
                ))}
              </div>
              {['MISSING', 'PARTIAL'].includes(picked.verdict) && (
                <button title={!pageCan('sync') ? pageDenyTitle('sync') : undefined} type="button"
                        onClick={() => runGap({ kind: picked.kind, from: picked.dt, to: picked.dt, days: 1 })}
                        disabled={!!loading || !pageCan('sync')}
                        className="mt-3 inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-semibold rounded bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-50">
                  {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4" />}
                  Load this day
                </button>
              )}
              {picked.verdict === 'NOT_IN_SOURCE' && (
                <div className="mt-3 inline-flex items-center gap-1.5 text-[12px] text-gray-500 dark:text-slate-400">
                  <Ban className="w-3.5 h-3.5" />
                  Nothing to load — the source has no rows for this day either.
                </div>
              )}
            </div>
          )}

          {th && (
            <div className={`${CARD} p-3 text-[11px] text-gray-600 dark:text-slate-400 flex gap-2`}>
              <Info className="w-4 h-4 shrink-0 mt-0.5 text-sky-600" />
              <div>
                <strong>How a day is scored.</strong> Against the source rows the loader itself would
                have read (<code>FKART_ANA='FP'</code>), not against "every store that exists" — which is
                why a whole day ties exactly rather than leaving an unexplained remainder.
                Thresholds: sale {th.saleStorePct}% of stores and {th.saleValuePct}% of value,
                stock {th.stockStorePct}% of stores. {th.note}
              </div>
            </div>
          )}
        </div>
      )}

      {/* ══ GAPS ═══════════════════════════════════════════════════════ */}
      {tab === 'gaps' && (
        <div className={`${CARD} p-4`}>
          {gapRanges.length === 0 ? (
            <div className="text-sm text-emerald-700 dark:text-emerald-400 flex items-center gap-2 py-4">
              <CheckCircle2 className="w-5 h-5" /> Nothing to load — every day in this range is
              loaded to the extent its source holds.
            </div>
          ) : (
            <>
              <div className="text-[12px] text-gray-600 dark:text-slate-400 mb-3">
                {gapRanges.length} range{gapRanges.length > 1 ? 's' : ''} covering <strong>{gapTotal} day-loads</strong>.
                Consecutive days are grouped because each proc scans its source once per call — running
                ten days as one call does the expensive part once instead of ten times. Ranges are capped
                at {gaps?.maxLoadDays} days, the same limit the loader itself enforces, so every range
                here can be run exactly as shown.
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-[12px]">
                  <thead>
                    <tr className="text-left text-[10px] uppercase tracking-wide text-gray-500 dark:text-slate-400 border-b border-gray-200 dark:border-slate-700">
                      <th className="py-1.5 pr-3">Fact</th>
                      <th className="py-1.5 pr-3">From</th>
                      <th className="py-1.5 pr-3">To</th>
                      <th className="py-1.5 pr-3 text-right">Days</th>
                      <th className="py-1.5 pr-3 text-right">Missing</th>
                      <th className="py-1.5 pr-3 text-right">Partial</th>
                      <th className="py-1.5"></th>
                    </tr>
                  </thead>
                  <tbody>
                    {gapRanges.map(r => {
                      const key = `${r.kind}|${r.from}|${r.to}`;
                      return (
                        <tr key={key} className="border-b border-gray-100 dark:border-slate-800">
                          <td className="py-1.5 pr-3 font-semibold uppercase text-gray-700 dark:text-slate-300">{r.kind}</td>
                          <td className="py-1.5 pr-3 font-mono">{pretty(r.from)}</td>
                          <td className="py-1.5 pr-3 font-mono">{pretty(r.to)}</td>
                          <td className="py-1.5 pr-3 text-right tabular-nums font-semibold">{r.days}</td>
                          <td className="py-1.5 pr-3 text-right tabular-nums text-rose-600 dark:text-rose-400">{r.missing || ''}</td>
                          <td className="py-1.5 pr-3 text-right tabular-nums text-amber-600 dark:text-amber-400">{r.partial || ''}</td>
                          <td className="py-1.5 text-right">
                            <button title={!pageCan('sync') ? pageDenyTitle('sync') : undefined} type="button" onClick={() => runGap(r)} disabled={!!loading || !pageCan('sync')}
                                    className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-semibold rounded bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-50">
                              {loading === key ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
                              Load
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <div className="mt-3 text-[11px] text-gray-500 dark:text-slate-400 flex gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-500" />
                <span>
                  Loading runs <strong>both</strong> procs for the range, for <strong>every store</strong>.
                  Stock is ~19.7M rows a day, so a wide range takes minutes and costs real
                  warehouse time — start with the ranges that matter to the report you need.
                </span>
              </div>
            </>
          )}
        </div>
      )}

      {/* ══ RUNS ═══════════════════════════════════════════════════════ */}
      {tab === 'runs' && (
        <div className={`${CARD} p-4`}>
          {runErr && (
            <div className="mb-3 text-[12px] text-amber-700 dark:text-amber-300 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" /> {runErr}
            </div>
          )}
          {runs.length === 0 && !runErr ? (
            <div className="text-sm text-gray-500 dark:text-slate-400 py-4">
              No loads recorded yet. Every load from this page, from the Variant Article page, and
              from the nightly schedule is written to <code>BRONZE.MIS_LOAD_RUN</code> from now on —
              before this table existed, a run's outcome lived only in the service's memory and was
              lost on restart.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-[12px]">
                <thead>
                  <tr className="text-left text-[10px] uppercase tracking-wide text-gray-500 dark:text-slate-400 border-b border-gray-200 dark:border-slate-700">
                    {['Started', 'Fact', 'Range', 'Stores', 'By', 'Status', 'Deleted', 'Inserted', 'Took', 'Host'].map(h => (
                      <th key={h} className="py-1.5 pr-3 whitespace-nowrap">{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {runs.map(r => (
                    <tr key={r.runId} className="border-b border-gray-100 dark:border-slate-800">
                      <td className="py-1.5 pr-3 whitespace-nowrap">{when(r.startedAt)}</td>
                      <td className="py-1.5 pr-3 font-semibold uppercase">{r.kind}</td>
                      <td className="py-1.5 pr-3 font-mono whitespace-nowrap">
                        {pretty(r.from)}{r.from !== r.to && <> → {pretty(r.to)}</>}
                      </td>
                      <td className="py-1.5 pr-3">{r.allStores ? <em className="text-gray-500">all</em> : `${r.nStores}`}</td>
                      <td className="py-1.5 pr-3">{r.triggeredBy}</td>
                      <td className={`py-1.5 pr-3 font-semibold ${
                        r.status === 'SUCCESS' ? 'text-emerald-600 dark:text-emerald-400'
                        : r.status === 'FAILED' ? 'text-rose-600 dark:text-rose-400'
                        : 'text-amber-600 dark:text-amber-400'}`}
                          title={r.error || r.procMsg || ''}>
                        {r.status}
                      </td>
                      <td className="py-1.5 pr-3 text-right tabular-nums">{r.rowsDeleted == null ? '—' : num(r.rowsDeleted)}</td>
                      {/* A SUCCESS that inserted nothing is the state this column exists for: it
                          looks identical to a table that was never loaded, and only the log
                          distinguishes them. */}
                      <td className={`py-1.5 pr-3 text-right tabular-nums font-semibold ${
                        r.rowsInserted === 0 ? 'text-rose-600 dark:text-rose-400' : ''}`}>
                        {r.rowsInserted == null ? '—' : num(r.rowsInserted)}
                      </td>
                      <td className="py-1.5 pr-3 text-right tabular-nums">{dur(r.durationMs)}</td>
                      <td className="py-1.5 pr-3 text-gray-500 dark:text-slate-400">{r.host}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
