/* Column algorithm hover card — DataTable shows it when a column carries `algo`:
     algo: {
       what:    'one sentence: what the number is',
       formula: 'the formula, monospace (\n for more lines)',
       steps:   ['how it is built, step by step', …],   optional
       note:    'the thing people get wrong',            optional
       src:     'where it comes from (table / step)',     optional
       tone:    'blue' | 'violet' | 'emerald' | 'amber' | 'slate'  (accent; default blue)
     }
   Positioned under the header cell, flipped / clamped to stay on screen. Rendered in a
   portal so the grid's overflow never clips it. */
import React, { useLayoutEffect, useRef, useState } from 'react';
import { viewH, viewW } from '../lib/uiZoom';
import { createPortal } from 'react-dom';
import { Sigma, ListOrdered, AlertTriangle, Database } from 'lucide-react';

const ACCENT = {
  blue:    'border-t-blue-500',
  violet:  'border-t-violet-500',
  emerald: 'border-t-emerald-500',
  amber:   'border-t-amber-500',
  slate:   'border-t-slate-400',
};

export default function ColumnAlgoTip({ label, algo, rect }) {
  const ref = useRef(null);
  const [pos, setPos] = useState({ left: rect.left, top: rect.bottom + 6, ready: false });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const w = el.offsetWidth, h = el.offsetHeight;
    const vw = viewW(), vh = viewH();
    let left = rect.left + rect.width / 2 - w / 2;
    left = Math.max(8, Math.min(left, vw - w - 8));
    let top = rect.bottom + 6;
    if (top + h > vh - 8) top = Math.max(8, rect.top - h - 6);
    setPos({ left, top, ready: true });
  }, [rect]);

  return createPortal(
    <div ref={ref} role="tooltip"
      style={{ position: 'fixed', left: pos.left, top: pos.top, zIndex: 9999, opacity: pos.ready ? 1 : 0 }}
      className={`pointer-events-none w-[380px] max-w-[calc(100vw-16px)] rounded-lg border border-slate-200 border-t-[3px] ${ACCENT[algo.tone] || ACCENT.blue} bg-white text-left normal-case tracking-normal shadow-2xl transition-opacity duration-100 dark:border-white/10 dark:bg-slate-900`}>
      <div className="px-3 pt-2 pb-1.5">
        <div className="text-[12.5px] font-semibold text-slate-900 dark:text-slate-100">{label}</div>
        {algo.what && <p className="mt-0.5 text-[11.5px] leading-snug text-slate-600 dark:text-slate-300">{algo.what}</p>}
      </div>
      {algo.formula && (
        <div className="mx-3 mb-2 rounded-md bg-slate-900 px-2.5 py-1.5 dark:bg-black/40">
          <div className="mb-0.5 flex items-center gap-1 text-[9.5px] font-semibold uppercase tracking-wider text-slate-400"><Sigma size={10} /> Formula</div>
          <pre className="whitespace-pre-wrap font-mono text-[11px] leading-[1.45] text-emerald-200">{algo.formula}</pre>
        </div>
      )}
      {algo.steps?.length > 0 && (
        <div className="px-3 pb-2">
          <div className="mb-0.5 flex items-center gap-1 text-[9.5px] font-semibold uppercase tracking-wider text-slate-400"><ListOrdered size={10} /> How it is built</div>
          <ol className="list-decimal space-y-0.5 pl-4 text-[11px] leading-snug text-slate-700 dark:text-slate-300">
            {algo.steps.map((s, i) => <li key={i}>{s}</li>)}
          </ol>
        </div>
      )}
      {algo.note && (
        <div className="mx-3 mb-2 flex gap-1.5 rounded-md bg-amber-50 px-2 py-1 text-[11px] leading-snug text-amber-900 dark:bg-amber-500/10 dark:text-amber-200">
          <AlertTriangle size={12} className="mt-0.5 shrink-0" /><span>{algo.note}</span>
        </div>
      )}
      {algo.src && (
        <div className="flex items-center gap-1 border-t border-slate-100 px-3 py-1 text-[10px] text-slate-400 dark:border-white/[0.06]">
          <Database size={10} /> {algo.src}
        </div>
      )}
    </div>,
    document.body,
  );
}
