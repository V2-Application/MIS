import React from 'react';
import {
  AlertOctagon, AlertTriangle, ArrowUpRight, CheckCircle2, Info, Lightbulb, Radio, Search, UserPlus,
} from 'lucide-react';
import { inr } from '../../lib/commandCenterFormat';
import { useMotionPrefs } from '../../lib/motionPrefs';

/* The insight feed: rule-based findings for the selection, ranked by severity then rupee impact.
   Each has "Show me" (drill), the playbook action with its owner, and Assign (-> Action Tracker).
   Severity always travels as icon + word, never colour alone.
   V2 Retail skin: "Alerts feed" - slim severity rail (red / amber / charcoal) + round icon chip; a pulsing dot on critical only,
   and only when motion is allowed (Performance mode / reduced motion turn it off). */

const SEV = {
  critical: { Icon: AlertOctagon, word: 'Critical', cls: 'text-danger', chip: 'border-danger/40 bg-danger/10', bar: 'bg-danger', glow: '', dot: 'bg-danger' },
  warning: { Icon: AlertTriangle, word: 'Watch', cls: 'text-warning', chip: 'border-warning/40 bg-warning/10', bar: 'bg-warning', glow: '' },
  info: { Icon: Info, word: 'Note', cls: 'text-content-secondary', chip: 'border-line-strong bg-subtle', bar: 'bg-content/60', glow: '' },
  good: { Icon: CheckCircle2, word: 'Good', cls: 'text-success', chip: 'border-success/40 bg-success/10', bar: 'bg-success', glow: '' },
};

function Card({ i, onDrill, onAssign, canManage, motionOK }) {
  const s = SEV[i.severity] || SEV.info;
  const a = i.action;
  return (
    <article className="hud-panel relative overflow-hidden rounded-lg p-3 pl-4 hover:shadow-glow-1">
      <span className={`absolute inset-y-3 left-0 w-[2px] rounded-full ${s.bar} ${s.glow}`} aria-hidden="true" />
      <div className="flex items-center gap-1.5 font-hud text-[11px] font-semibold uppercase tracking-[0.1em]">
        <span className={`relative flex h-5 w-5 shrink-0 items-center justify-center rounded-full border ${s.chip}`} aria-hidden="true">
          <s.Icon size={12} className={s.cls} />
          {s.dot && (
            <span className="absolute -right-1 -top-1 flex h-2 w-2">
              {motionOK && <span className={`absolute inline-flex h-full w-full rounded-full ${s.dot} opacity-70 animate-ping`} />}
              <span className={`relative inline-flex h-2 w-2 rounded-full ${s.dot}`} />
            </span>
          )}
        </span>
        <span className={s.cls}>{s.word}</span>
        <span className="text-content-muted">· {i.lens}</span>
        {!!i.impactV && <span className="ml-auto font-sans normal-case tracking-normal text-content-secondary hud-num">{inr(i.impactV)}</span>}
      </div>
      <h3 className="mt-1.5 font-sans text-[13.5px] font-semibold leading-snug tracking-normal text-content">{i.title}</h3>
      <p className="mt-0.5 text-[12px] leading-snug text-content-secondary">{i.detail}</p>
      {a && (
        <div className="mt-2 rounded-md border border-line/70 bg-subtle px-2.5 py-2 text-[12px]">
          <div className="flex items-center gap-1 font-semibold text-content">
            <Lightbulb size={13} className="shrink-0 text-warning" aria-hidden="true" /> {a.title}
            <span className="ml-auto rounded-full border border-line bg-card px-2 font-hud text-[10.5px] font-semibold uppercase tracking-[0.06em] text-content-secondary">{a.owner}</span>
          </div>
          <div className="mt-0.5 text-content-secondary">{a.playbook}</div>
        </div>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px]">
        {i.drill && (
          <button type="button" onClick={() => onDrill(i.drill)}
                  className="inline-flex items-center gap-1 rounded-sm font-semibold text-brand hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/50">
            <Search size={12} aria-hidden="true" /> Show me
          </button>
        )}
        {a?.link && (
          <a href={a.link} className="inline-flex items-center gap-1 rounded-sm text-content-secondary hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/50">
            {a.linkLabel} <ArrowUpRight size={12} aria-hidden="true" />
          </a>
        )}
        {a && (i.assigned ? (
          <span className="ml-auto rounded-full border border-success/30 bg-success/10 px-2 py-0.5 text-[11px] font-semibold text-success">
            Assigned · {i.assigned.owner} · {i.assigned.status === 'IN_PROGRESS' ? 'in progress' : 'open'}
          </span>
        ) : (
          <button type="button" onClick={() => onAssign(i)} disabled={!canManage}
                  title={canManage ? 'Turn this into a tracked action' : 'Needs the Command Center manage permission'}
                  className="ml-auto inline-flex items-center gap-1 rounded-md border border-brand/50 bg-brand/10 px-2 py-1 font-hud text-[11.5px] font-semibold uppercase tracking-[0.08em] text-brand hover:bg-brand/20 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/50 disabled:opacity-40">
            <UserPlus size={12} aria-hidden="true" /> Assign
          </button>
        ))}
      </div>
    </article>
  );
}

function CcInsightRail({ data, loading, onDrill, onAssign, canManage }) {
  const { motionOK } = useMotionPrefs();
  const items = data?.insights || [];
  const crit = items.filter((i) => i.severity === 'critical').length;
  return (
    <aside className="space-y-2.5" aria-label="Alerts feed">
      <div className="flex items-center justify-between gap-2">
        <h2 className="hud-title inline-flex items-center gap-1.5">
          <Radio size={14} className="text-brand" aria-hidden="true" /> Alerts feed
        </h2>
        {!!items.length && (
          <span className="text-[11px] text-content-muted">
            {items.length} findings{crit ? <> · <b className="font-semibold text-danger">{crit} critical</b></> : ''}
          </span>
        )}
      </div>
      <hr className="hud-divider" />
      {loading && !items.length && Array.from({ length: 4 }, (_, k) => (
        <div key={k} className="hud-skeleton h-28 rounded-lg" aria-hidden="true" />
      ))}
      {!loading && !items.length && (
        <div className="rounded-lg border border-dashed border-line-strong bg-card/60 p-4 text-[12.5px] text-content-secondary">
          Nothing crosses a threshold for this selection.
        </div>
      )}
      {items.map((i) => <Card key={i.id} i={i} onDrill={onDrill} onAssign={onAssign} canManage={canManage} motionOK={motionOK} />)}
    </aside>
  );
}

export default CcInsightRail;
