import React, { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Activity, AlertTriangle, CheckCircle2, ChevronDown, Loader2, Mail, RefreshCw,
         ShoppingBag, Boxes, Warehouse, Truck, Network, Database } from 'lucide-react';
import Ring, { TOK } from './Ring';
import toast from 'react-hot-toast';
import { useAuth } from '../../contexts/useAuth';
import { sendMisFreshnessEmail } from '../../services/api';
import { FOCUS } from './CollectionCard';

/* HOME › DATA HEALTH (14-Dec-2026) — what used to be the MIS Monitor page, for every signed-in user.
 *   area tiles     Sale · Stock · Warehouse · PO & GRC · TNA & Allocation · Masters: worst light,
 *                  sources OK, and the weakest data day in the area (the day every report there can trust)
 *   attention      each late / stale table: why, and the report pages it makes wrong
 *   14-day strips  sale and stock loaded per store per day (the old coverage grid, one square a day)
 *   all sources    the full table, opened on demand, filtered by the tile you click
 * Data: GET /home/freshness (ml-engine/app/api/home.py → routes/mis_freshness.py, cached 15 min). */

const ORDER = { STALE: 0, ERROR: 1, LATE: 2, INFO: 3, OK: 4 };
const AREA_ICON = { Sale: ShoppingBag, Stock: Boxes, Warehouse, 'PO & GRC': Truck, 'TNA & Allocation': Network, Masters: Database };
const TINT = {
  green: 'border-success/25 bg-success/[0.06]',
  amber: 'border-warning/40 bg-warning/10',
  red: 'border-danger/40 bg-danger/10',
  gray: 'border-line bg-card',
};
const INK = { green: 'text-success', amber: 'text-warning', red: 'text-danger', gray: 'text-content-muted' };
const LEVEL = { STALE: 'red', ERROR: 'red', LATE: 'amber', INFO: 'green', OK: 'green' };
const LABEL = { STALE: 'Stale', ERROR: 'Error', LATE: 'Late', INFO: 'Info', OK: 'OK' };
const PILL = {
  red: 'border-danger/40 bg-danger/10 text-danger',
  amber: 'border-warning/40 bg-warning/10 text-warning',
  green: 'border-success/40 bg-success/10 text-success',
};
const STRIP = {
  FULL: ['bg-success', 'loaded for every store'],
  PARTIAL: ['bg-warning', 'partly loaded'],
  MISSING: ['bg-danger', 'not loaded'],
  NOT_IN_SOURCE: ['bg-line', 'no source data (no billing / not yet arrived)'],
};

const day = iso => (iso ? new Date(`${iso}T00:00:00`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : '–');
const time = iso => (iso ? new Date(iso).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' }) : '');
const when = iso => (iso ? new Date(iso).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' }) : '–');
const age = h => (h == null ? '' : h < 1 ? `${Math.round(h * 60)}m ago` : h < 48 ? `${Math.round(h)}h ago` : `${Math.round(h / 24)}d ago`);
const num = v => (v == null ? '–' : Number(v).toLocaleString('en-IN'));

function Badge({ s }) {
  return <span className={`inline-block rounded border px-1.5 py-px text-[10.5px] font-semibold ${PILL[LEVEL[s]]}`}>{LABEL[s] || s}</span>;
}

/** Areas in the server's order, each with its worst status and weakest data day. */
function areasOf(items) {
  const by = new Map();
  items.forEach(i => { if (!by.has(i.group)) by.set(i.group, []); by.get(i.group).push(i); });
  return [...by.entries()].map(([group, list]) => {
    const worst = list.reduce((w, i) => (ORDER[i.status] < ORDER[w] ? i.status : w), 'OK');
    const days = list.filter(i => i.hasDay && i.dataDay).map(i => i.dataDay).sort();
    return { group, list, worst, ok: list.filter(i => ORDER[i.status] >= ORDER.INFO).length, upTo: days[0] || null };
  });
}

function Strip({ k }) {
  const name = k.kind === 'sale' ? 'Sale' : 'Stock';
  const cells = [...(k.strip || [])].sort((a, b) => (a.dt < b.dt ? -1 : 1));
  return (
    <div className="flex min-w-0 items-center gap-2">
      <span className="w-10 shrink-0 text-[11px] font-semibold text-content-secondary">{name}</span>
      <div className="flex min-w-0 gap-[3px]" role="list" aria-label={`${name} loaded per day, last ${cells.length} days`}>
        {cells.map(c => {
          const [cls, txt] = STRIP[c.verdict] || ['bg-line', c.verdict || 'not scored'];
          return <span key={c.dt} role="listitem" title={`${day(c.dt)}: ${txt}${c.why && c.verdict !== 'FULL' ? ` — ${c.why}` : ''}`}
                       className={`h-3.5 w-3 rounded-[2px] ${cls}`}><span className="sr-only">{day(c.dt)} {txt}</span></span>;
        })}
      </div>
      <span className="truncate text-[11px] text-content-muted" title={k.note}>
        up to {day(k.upTo)}{k.lastLoadedAt ? ` · loaded ${when(k.lastLoadedAt)}` : ''}
      </span>
    </div>
  );
}

export default function DataHealth({ data, loading, refreshing, onRecheck }) {
  const { hasPermission } = useAuth();
  const [area, setArea] = useState(null);
  const [open, setOpen] = useState(false);
  const [mailing, setMailing] = useState(false);
  const src = data?.sources;
  const items = useMemo(() => src?.items || [], [src]);
  const areas = useMemo(() => areasOf(items), [items]);
  const problems = useMemo(() => items.filter(i => ORDER[i.status] <= ORDER.LATE)
    .sort((a, b) => ORDER[a.status] - ORDER[b.status]), [items]);
  const table = useMemo(() => items.filter(i => !area || i.group === area)
    .sort((a, b) => ORDER[a.status] - ORDER[b.status] || a.table.localeCompare(b.table)), [items, area]);

  const pick = g => { setArea(a => (a === g ? null : g)); setOpen(true); };
  const mail = async () => {
    setMailing(true);
    const t = toast.loading('Sending the data health email…');
    try {
      const { data: r } = await sendMisFreshnessEmail();
      toast.success(`Sent to ${r.to}`, { id: t, duration: 6000 });
    } catch (e) {
      toast.error(e?.response?.data?.detail || e?.response?.data?.error || e.message, { id: t, duration: 9000 });
    } finally { setMailing(false); }
  };

  return (
    <section id="data-health" aria-labelledby="hm-health" className="hm-panel flex min-w-0 flex-col gap-3 p-3 scroll-mt-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <h2 id="hm-health" className="hud-title flex items-center gap-2 text-[0.75rem] tracking-[0.22em]">
          <Activity size={13} aria-hidden="true" className="text-neon-cyan" />Data health
        </h2>
        <span className="text-xs text-content-muted">
          {loading ? 'checking every source…' : src ? `${src.total} sources · checked ${time(src.checkedAt)}${src.stale ? ' · last re-check failed' : ''}` : 'source check unavailable'}
        </span>
        <div className="ml-auto flex items-center gap-1.5">
          {hasPermission('sfwg_mis_monitor:manage') && (
            <button type="button" onClick={mail} disabled={mailing || !src} title="Email this summary now"
                    className={`inline-flex h-7 items-center gap-1 rounded-md border border-line px-2 text-xs text-content-secondary hover:bg-raised disabled:opacity-50 ${FOCUS}`}>
              {mailing ? <Loader2 size={12} className="animate-spin" aria-hidden="true" /> : <Mail size={12} aria-hidden="true" />}Email
            </button>
          )}
          <button type="button" onClick={onRecheck} disabled={refreshing || loading} title="Check every source again (about 15 s)"
                  className={`inline-flex h-7 items-center gap-1 rounded-md border border-line px-2 text-xs font-medium text-content hover:bg-raised disabled:opacity-50 ${FOCUS}`}>
            <RefreshCw size={12} aria-hidden="true" className={refreshing ? 'animate-spin' : ''} />Re-check
          </button>
        </div>
      </div>

      {/* score ring + area tiles */}
      <div className={`flex flex-col gap-3 md:flex-row md:items-stretch ${loading ? 'animate-pulse opacity-60' : ''}`}>
        {(() => {
          const t = src?.tally || {};
          const ok = (t.OK || 0) + (t.INFO || 0);
          const total = src?.total || 0;
          const bad = (t.STALE || 0) + (t.ERROR || 0);
          return (
            <div className="flex shrink-0 items-center gap-3 rounded-lg border border-line bg-gradient-to-br from-brand/[0.06] to-transparent px-4 py-3 md:w-[230px]">
              <Ring size={92} stroke={11} label={`${ok} of ${total} sources fresh`}
                    segments={[{ key: 'ok', value: ok, color: TOK.good, label: 'Fresh' },
                               { key: 'late', value: t.LATE || 0, color: TOK.warn, label: 'Late' },
                               { key: 'bad', value: bad, color: TOK.bad, label: 'Stale / error' }]}>
                <span className="hm-num hm-big text-content">{src ? ok : '–'}</span>
                <span className="mt-0.5 text-[10px] text-content-muted">of {total || '–'}</span>
              </Ring>
              <div className="min-w-0 text-[11.5px] leading-5">
                <p className="text-[10.5px] font-semibold uppercase tracking-[0.14em] text-content-muted">Sources fresh</p>
                <p className="flex items-center gap-1.5"><span className="hm-led is-green" aria-hidden="true" />Fresh <b className="ml-auto pl-2 tabular-nums">{ok}</b></p>
                <p className="flex items-center gap-1.5"><span className="hm-led is-amber" aria-hidden="true" />Late <b className="ml-auto pl-2 tabular-nums">{t.LATE || 0}</b></p>
                <p className="flex items-center gap-1.5"><span className="hm-led is-red" aria-hidden="true" />Stale / error <b className="ml-auto pl-2 tabular-nums">{bad}</b></p>
              </div>
            </div>
          );
        })()}
        <div className="grid flex-1 grid-cols-2 gap-2 sm:grid-cols-3">
          {(areas.length ? areas : Array.from({ length: 6 }, (_, n) => ({ group: `…${n}`, list: [], worst: 'INFO', ok: 0 }))).map(a => {
            const lv = a.list.length ? LEVEL[a.worst] : 'gray';
            const on = area === a.group;
            const Icon = AREA_ICON[a.group] || Database;
            return (
              <button key={a.group} type="button" onClick={() => a.list.length && pick(a.group)} aria-pressed={on}
                      className={`group flex min-w-0 items-center gap-2.5 rounded-lg border px-3 py-2 text-left transition hover:-translate-y-px hover:shadow-md ${TINT[lv]} ${on ? 'ring-2 ring-brand' : ''} ${FOCUS}`}>
                <span className={`grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-card shadow-sm ${INK[lv]}`}>
                  <Icon size={17} strokeWidth={1.8} aria-hidden="true" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5">
                    <span className="truncate text-[12.5px] font-semibold text-content">{a.list.length ? a.group : '…'}</span>
                    <span className={`hm-led is-${lv} ml-auto`} aria-hidden="true" />
                  </span>
                  <span className="flex items-baseline gap-1.5">
                    <span className="hm-num leading-tight text-content"><b className="hm-big">{a.ok}</b><span className="text-[11px] font-normal text-content-muted">/{a.list.length}</span></span>
                    <span className="truncate text-[10.5px] text-content-muted">{a.upTo ? `to ${day(a.upTo)}` : a.list.length ? 'by load time' : ''}</span>
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* attention list */}
      {src && (problems.length === 0 ? (
        <p className="flex items-center gap-2 rounded-md border border-success/30 bg-success/5 px-3 py-2 text-[13px] text-success">
          <CheckCircle2 size={15} aria-hidden="true" />All {src.total} sources are up to date — every report reads complete data.
        </p>
      ) : (
        <div className="rounded-md border border-warning/40 bg-warning/5">
          <p className="flex items-center gap-2 border-b border-warning/30 px-3 py-1.5 text-[13px] font-semibold text-content">
            <AlertTriangle size={14} aria-hidden="true" className="text-warning" />
            {problems.length} of {src.total} sources need attention
          </p>
          <ul className="divide-y divide-line">
            {problems.map(i => (
              <li key={i.key} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 px-3 py-1.5 text-[12.5px]">
                <Badge s={i.status} />
                <span className="font-mono font-semibold text-content">{i.table}</span>
                <span className="min-w-0 flex-1 text-content-secondary">{(i.reasons || []).join(' · ')}</span>
                {i.pages?.length > 0 && (
                  <span className="text-[11px] text-content-muted">affects{' '}
                    {i.pages.map((p, n) => <React.Fragment key={p.path}>{n ? ', ' : ''}
                      <Link to={p.path} className={`text-brand hover:underline ${FOCUS}`}>{p.label}</Link></React.Fragment>)}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      ))}

      {/* sale / stock per-day loads */}
      {data?.kinds?.length > 0 && (
        <div className="flex flex-col gap-1.5 rounded-md border border-line px-3 py-2">
          <p className="flex flex-wrap items-center gap-x-3 text-[11px] text-content-muted">
            <span className="font-semibold uppercase tracking-[0.14em]">MIS sale & stock · last 14 days</span>
            {Object.entries(STRIP).map(([k, [cls, txt]]) => (
              <span key={k} className="inline-flex items-center gap-1"><span className={`h-2.5 w-2.5 rounded-[2px] ${cls}`} aria-hidden="true" />{txt.split(' (')[0]}</span>
            ))}
          </p>
          {data.kinds.map(k => <Strip key={k.kind} k={k} />)}
        </div>
      )}

      {/* all sources */}
      {src && (
        <div>
          <button type="button" onClick={() => setOpen(o => !o)} aria-expanded={open}
                  className={`inline-flex items-center gap-1 rounded-sm text-xs font-medium text-brand hover:underline ${FOCUS}`}>
            <ChevronDown size={13} aria-hidden="true" className={`transition-transform ${open ? '' : '-rotate-90'}`} />
            {open ? 'Hide' : 'Show'} all {area ? `${area} ` : ''}sources ({area ? table.length : src.total})
          </button>
          {area && open && (
            <button type="button" onClick={() => setArea(null)} className={`ml-3 text-xs text-content-muted hover:underline ${FOCUS}`}>show every area</button>
          )}
          {open && (
            <div className="mt-2 max-h-[420px] overflow-auto rounded-md border border-line">
              <table className="w-full text-[12px]">
                <thead className="sticky top-0 bg-card text-left text-[10.5px] uppercase tracking-wide text-content-muted">
                  <tr>
                    <th className="px-2 py-1.5">Status</th><th className="px-2 py-1.5">Table</th><th className="px-2 py-1.5">Area</th>
                    <th className="px-2 py-1.5">Data day</th><th className="px-2 py-1.5">Due</th>
                    <th className="px-2 py-1.5 text-right">Stores</th><th className="px-2 py-1.5">Last changed (IST)</th>
                    <th className="px-2 py-1.5">Feeds</th>
                  </tr>
                </thead>
                <tbody>
                  {table.map(i => (
                    <tr key={i.key} className="border-t border-line align-top">
                      <td className="px-2 py-1"><Badge s={i.status} /></td>
                      <td className="px-2 py-1">
                        <div className="font-mono text-content">{i.table}</div>
                        {i.reasons?.length > 0 && <div className="text-[11px] text-content-secondary">{i.reasons.join(' · ')}</div>}
                        {!i.reasons?.length && i.note && <div className="max-w-[320px] text-[11px] text-content-muted">{i.note}</div>}
                      </td>
                      <td className="whitespace-nowrap px-2 py-1 text-content-secondary">{i.group}</td>
                      <td className="whitespace-nowrap px-2 py-1 font-semibold tabular-nums">
                        {i.hasDay ? day(i.dataDay) : <span className="font-normal text-content-muted" title="No business date in this table: judged on when it last changed">no date</span>}
                      </td>
                      <td className="whitespace-nowrap px-2 py-1 text-content-muted">
                        {i.hasDay ? `${day(i.expectedDay)} by ${i.due}` : `within ${i.maxAgeHours} h`}
                      </td>
                      <td className="whitespace-nowrap px-2 py-1 text-right tabular-nums" title={i.rows != null ? `Rows ${num(i.rows)} · usual ${num(i.avgRows)}` : undefined}>
                        {i.stores == null ? '–' : <>{num(i.stores)}{i.avgStores ? <span className="text-content-muted"> / {num(i.avgStores)}</span> : null}</>}
                      </td>
                      <td className="whitespace-nowrap px-2 py-1 tabular-nums">
                        {when(i.lastChanged)} <span className="text-[11px] text-content-muted">{age(i.ageHours)}</span>
                      </td>
                      <td className="px-2 py-1 text-[11px]">
                        {(i.pages || []).map((p, n) => <React.Fragment key={p.path}>{n ? ', ' : ''}
                          <Link to={p.path} className={`text-brand hover:underline ${FOCUS}`}>{p.label}</Link></React.Fragment>)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
