import React from 'react';
import {
  AlertOctagon, AlertTriangle, ArrowUpRight, CheckCircle2, Info, Lightbulb, Search, UserPlus,
} from 'lucide-react';
import { inr } from '../../lib/commandCenterFormat';

/* The insight feed: rule-based findings for the selection, ranked by severity then rupee impact.
   Each has "Show me" (drill), the playbook action with its owner, and Assign (-> Action Tracker).
   Severity always travels as icon + word, never colour alone. */

const SEV = {
  critical: { Icon: AlertOctagon, word: 'Critical', cls: 'text-[#b42318] dark:text-[#f2795f]', bar: 'bg-[#d03b3b]' },
  warning: { Icon: AlertTriangle, word: 'Watch', cls: 'text-amber-700 dark:text-amber-300', bar: 'bg-[#fab219]' },
  info: { Icon: Info, word: 'Note', cls: 'text-blue-700 dark:text-blue-300', bar: 'bg-blue-500' },
  good: { Icon: CheckCircle2, word: 'Good', cls: 'text-[#006300] dark:text-[#0ca30c]', bar: 'bg-[#0ca30c]' },
};

function Card({ i, onDrill, onAssign, canManage }) {
  const s = SEV[i.severity] || SEV.info;
  const a = i.action;
  return (
    <article className="relative overflow-hidden rounded-xl border border-slate-200 bg-white p-3 pl-4 shadow-sm dark:border-slate-700 dark:bg-slate-900">
      <span className={`absolute inset-y-0 left-0 w-1 ${s.bar}`} aria-hidden="true" />
      <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide">
        <s.Icon size={13} className={s.cls} aria-hidden="true" />
        <span className={s.cls}>{s.word}</span>
        <span className="text-slate-400">· {i.lens}</span>
        {!!i.impactV && <span className="ml-auto normal-case tracking-normal text-slate-500">{inr(i.impactV)}</span>}
      </div>
      <h3 className="mt-1 text-[13.5px] font-semibold leading-snug text-slate-900 dark:text-white">{i.title}</h3>
      <p className="mt-0.5 text-[12px] leading-snug text-slate-600 dark:text-slate-400">{i.detail}</p>
      {a && (
        <div className="mt-2 rounded-lg bg-slate-50 px-2.5 py-2 text-[12px] dark:bg-slate-800">
          <div className="flex items-center gap-1 font-semibold text-slate-800 dark:text-slate-100">
            <Lightbulb size={13} className="text-amber-500" aria-hidden="true" /> {a.title}
            <span className="ml-auto rounded bg-white px-1.5 text-[10.5px] font-semibold text-slate-600 dark:bg-slate-900 dark:text-slate-300">{a.owner}</span>
          </div>
          <div className="mt-0.5 text-slate-600 dark:text-slate-400">{a.playbook}</div>
        </div>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px]">
        {i.drill && (
          <button type="button" onClick={() => onDrill(i.drill)} className="inline-flex items-center gap-1 font-semibold text-blue-600 hover:underline dark:text-blue-400">
            <Search size={12} /> Show me
          </button>
        )}
        {a?.link && (
          <a href={a.link} className="inline-flex items-center gap-1 text-slate-600 hover:underline dark:text-slate-300">
            {a.linkLabel} <ArrowUpRight size={12} />
          </a>
        )}
        {a && (i.assigned ? (
          <span className="ml-auto rounded bg-[#0ca30c]/10 px-1.5 py-0.5 text-[11px] font-semibold text-[#006300] dark:text-[#0ca30c]">
            Assigned · {i.assigned.owner} · {i.assigned.status === 'IN_PROGRESS' ? 'in progress' : 'open'}
          </span>
        ) : (
          <button type="button" onClick={() => onAssign(i)} disabled={!canManage}
                  title={canManage ? 'Turn this into a tracked action' : 'Needs the Command Center manage permission'}
                  className="ml-auto inline-flex items-center gap-1 rounded-md bg-[#10264f] px-2 py-1 text-[11.5px] font-semibold text-white hover:bg-blue-700 disabled:opacity-40">
            <UserPlus size={12} /> Assign
          </button>
        ))}
      </div>
    </article>
  );
}

function CcInsightRail({ data, loading, onDrill, onAssign, canManage }) {
  const items = data?.insights || [];
  const crit = items.filter((i) => i.severity === 'critical').length;
  return (
    <aside className="space-y-2.5" aria-label="Insights">
      <div className="flex items-baseline justify-between">
        <h2 className="text-[14px] font-semibold text-slate-900 dark:text-white">Insights & actions</h2>
        {!!items.length && <span className="text-[11px] text-slate-500">{items.length} findings{crit ? ` · ${crit} critical` : ''}</span>}
      </div>
      {loading && !items.length && Array.from({ length: 4 }, (_, k) => (
        <div key={k} className="h-28 rounded-xl border border-slate-200 bg-white animate-pulse dark:border-slate-700 dark:bg-slate-900" />
      ))}
      {!loading && !items.length && (
        <div className="rounded-xl border border-slate-200 bg-white p-4 text-[12.5px] text-slate-500 dark:border-slate-700 dark:bg-slate-900">
          Nothing crosses a threshold for this selection.
        </div>
      )}
      {items.map((i) => <Card key={i.id} i={i} onDrill={onDrill} onAssign={onAssign} canManage={canManage} />)}
    </aside>
  );
}

export default CcInsightRail;
