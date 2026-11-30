/* ── InfoNote — explanatory text that does not take up the page ─────────────
   These pages carry a lot of true, useful prose: what the engine writes, which
   upload has to happen first, why a tab is empty. Read once it is orientation;
   read every day it is furniture between the person and the two things they
   actually came for — the run controls and the grid.

   So the text stays, one click away, and the page opens on the work. The choice
   is remembered per note (localStorage), because someone learning the page wants
   it pinned open and someone who runs it daily never wants to see it again.

   NOT for anything that changes: a progress bar, an error, a row count. Those
   are the page's state and must be visible without being asked for. This is for
   text that would read the same tomorrow.                                      */
import React, { useState } from 'react';
import { Info, ChevronDown, ChevronUp } from 'lucide-react';

const TONES = {
  sky:   { box: 'bg-sky-50/70 border-sky-200 text-slate-600',        icon: 'text-sky-500',   btn: 'text-slate-500 hover:text-slate-700' },
  blue:  { box: 'bg-blue-50 border-blue-200 text-blue-800',          icon: 'text-blue-500',  btn: 'text-blue-700 hover:text-blue-900' },
  amber: { box: 'bg-amber-50 border-amber-200 text-amber-800',       icon: 'text-amber-500', btn: 'text-amber-700 hover:text-amber-900' },
};

const read = (key, fallback) => {
  if (!key) return fallback;
  try {
    const v = localStorage.getItem(`infoNote.${key}`);
    return v == null ? fallback : v === '1';
  } catch { return fallback; }          // private mode / blocked storage
};

export default function InfoNote({
  label = 'About this page',
  tone = 'blue',
  storageKey,
  defaultOpen = false,
  className = '',
  children,
}) {
  const t = TONES[tone] || TONES.blue;
  const [open, setOpen] = useState(() => read(storageKey, defaultOpen));
  const toggle = () => {
    setOpen(o => {
      try { if (storageKey) localStorage.setItem(`infoNote.${storageKey}`, o ? '0' : '1'); } catch { /* not worth failing over */ }
      return !o;
    });
  };
  if (!children) return null;
  return (
    <div className={className}>
      <button type='button' onClick={toggle}
        className={`flex items-center gap-1 text-[10.5px] font-medium ${t.btn}`}>
        <Info size={11} className={t.icon} />
        {label}
        {open ? <ChevronUp size={10} /> : <ChevronDown size={10} />}
      </button>
      {open && (
        <div className={`mt-1.5 rounded-lg border px-3 py-2 text-[10.5px] leading-relaxed ${t.box}`}>
          {children}
        </div>
      )}
    </div>
  );
}
