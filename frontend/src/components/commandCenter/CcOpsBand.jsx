import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { usePageModal } from '../../lib/pageModal';
import { ArrowUpRight, Boxes, RotateCcw } from 'lucide-react';
import { getCcOps } from '../../services/commandCenterApi';
import { inr, count, qty, pct, signedPct, prettyDate } from '../../lib/commandCenterFormat';

/* OPERATIONS band (08-Dec-2026): one card per MIS module that Key Numbers does not cover - the
   ARS run and its gap checks, ST-MJ gaps, inventory health, Disp vs Sale, the live plans, the
   festival split, TNA, receipts, SCM, DC bins, data health, masters and the Dump Scheduler.
   Company-wide on purpose (the page's filters do not apply - most of these modules have no store x
   merchandise grain). The server builds the cards in the background and keeps them 2 h; while it
   builds, this polls and fills cards as they land. Only the cards for pages the user can open come
   back (ml-engine app/api/ceo.py /ops). */

const STATUS = {
  ok: { dot: 'bg-success', ring: 'border-line', label: 'OK' },
  info: { dot: 'bg-content-muted/50', ring: 'border-line', label: '' },
  watch: { dot: 'bg-warning', ring: 'border-warning/50', label: 'Watch' },
  alert: { dot: 'bg-danger', ring: 'border-danger/50', label: 'Alert' },
};

function fmt(kind, v) {
  if (v === null || v === undefined || v === '') return '—';
  switch (kind) {
    case 'inr': return inr(v);
    case 'qty': return qty(v);
    case 'pct': return pct(v);
    case 'spct': return signedPct(v);
    case 'days': return `${count(v, 1)} d`;
    case 'date': return prettyDate(v);
    case 'text': return String(v);
    default: return count(v);
  }
}

function OpsCard({ c }) {
  const { openPage } = usePageModal();
  const st = STATUS[c.status] || STATUS.info;
  if (c.loading) {
    return (
      <div className="hud-panel flex min-h-[210px] flex-col gap-3 p-4" aria-busy="true">
        <div className="hud-label">{c.title}</div>
        <div className="h-7 w-2/3 animate-pulse rounded bg-subtle" />
        <div className="h-3 w-full animate-pulse rounded bg-subtle" />
        <div className="h-3 w-5/6 animate-pulse rounded bg-subtle" />
        <div className="h-3 w-4/6 animate-pulse rounded bg-subtle" />
      </div>
    );
  }
  const h = c.headline || {};
  return (
    <div className={`hud-panel flex h-full min-h-[210px] flex-col gap-2 border p-4 ${st.ring}`}>
      <div className="flex items-center gap-2">
        <span className={`h-2 w-2 shrink-0 rounded-full ${st.dot}`} aria-hidden="true" />
        <span className="hud-label min-w-0 flex-1 truncate" title={c.group}>{c.title}</span>
        {st.label && <span className="text-[10px] font-semibold uppercase tracking-[0.12em] text-content-muted">{st.label}</span>}
      </div>
      {c.ok === false ? (
        <div className="text-[12px] text-danger">Could not load: {c.error}</div>
      ) : (
        <>
          <div>
            <div className="text-[11px] text-content-muted">{h.label}</div>
            <div className="flex items-baseline gap-1.5">
              <span className="font-hud text-[22px] font-semibold tabular-nums text-content">{fmt(h.kind, h.value)}</span>
              {h.hint && <span className="text-[11px] text-content-muted">{h.hint}</span>}
            </div>
          </div>
          <dl className="space-y-1 text-[12px]">
            {(c.lines || []).map((l) => (
              <div key={l.label} className="flex items-baseline justify-between gap-2">
                <dt className="min-w-0 truncate text-content-secondary" title={l.label}>{l.label}</dt>
                <dd className="shrink-0 tabular-nums text-content">
                  {fmt(l.kind, l.value)}
                  {l.hint && <span className="ml-1 text-[11px] text-content-muted">· {l.hint}</span>}
                </dd>
              </div>
            ))}
          </dl>
          {c.reason && (
            <div className={`text-[12px] ${c.status === 'alert' ? 'text-danger' : c.status === 'watch' ? 'text-warning' : 'text-content-muted'}`}>
              {c.reason}
            </div>
          )}
        </>
      )}
      <div className="mt-auto flex items-center justify-between gap-2 pt-1 text-[11px] text-content-muted">
        <span className="min-w-0 truncate">{c.asOf ? (/^\d{4}-\d{2}-\d{2}$/.test(c.asOf) ? `As of ${prettyDate(c.asOf)}` : c.asOf) : c.group}</span>
        {c.to && (
          <Link to={c.to} className="inline-flex shrink-0 items-center gap-0.5 font-semibold text-brand hover:underline"
                onClick={(e) => {
                  // Open the page in a pop-up over Command Center (owner, 14-Dec); Ctrl/middle-click
                  // still opens it the usual way.
                  if (!openPage || e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return;
                  e.preventDefault();
                  openPage(c.to, c.title);
                }}>
            Open <ArrowUpRight size={12} aria-hidden="true" />
          </Link>
        )}
      </div>
    </div>
  );
}

export default function CcOpsBand({ SectionHead, canManage }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const timer = useRef(null);
  const alive = useRef(true);

  const load = useCallback(async (refresh = false) => {
    clearTimeout(timer.current);
    try {
      const d = await getCcOps(refresh ? { refresh: 1 } : {});
      if (!alive.current) return;
      setData(d);
      setError(null);
      // Poll while the server is still building or a card has not landed.
      if (d.building || (d.cards || []).some((c) => c.loading || c.pending)) {
        timer.current = setTimeout(() => load(false), d.building ? 4000 : 120000);
      }
    } catch (e) {
      if (!alive.current) return;
      setError(e?.response?.data?.error || e.message || 'Could not load');
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    load(false);
    return () => { alive.current = false; clearTimeout(timer.current); };
  }, [load]);

  const cards = data?.cards || [];
  if (data && !cards.length) return null;   // the user can open none of these pages
  const alerts = cards.filter((c) => c.status === 'alert').length;
  const watch = cards.filter((c) => c.status === 'watch').length;

  return (
    <section className="space-y-3" aria-label="Operations">
      <SectionHead icon={Boxes} title="Operations">
        <span className="hud-num text-[11px] text-content-muted">
          {data ? `${cards.length} modules · ${alerts} alert · ${watch} watch · company-wide` : 'Loading…'}
          {data?.building ? ' · updating' : data?.builtAt ? ` · ${String(data.builtAt).slice(11, 16)}` : ''}
        </span>
        {canManage && (
          <button type="button" onClick={() => load(true)} disabled={data?.building}
                  className="inline-flex items-center gap-1 text-[11px] text-content-muted hover:text-content disabled:opacity-50"
                  title="Recompute every card now" aria-label="Refresh operations cards">
            <RotateCcw size={12} aria-hidden="true" /> Refresh
          </button>
        )}
      </SectionHead>
      {error && <div className="text-[12px] text-danger">Operations: {error}</div>}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4 min-[1800px]:grid-cols-7">
        {(data ? cards : Array.from({ length: 8 }, (_, i) => ({ key: `s${i}`, title: '', loading: true })))
          .map((c) => <div key={c.key} className="min-w-0"><OpsCard c={c} /></div>)}
      </div>
    </section>
  );
}
