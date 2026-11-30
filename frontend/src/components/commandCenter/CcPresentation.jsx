import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AlertOctagon, AlertTriangle, ChevronLeft, ChevronRight, Info, Pause, Play, X } from 'lucide-react';
import { getCcRows } from '../../services/commandCenterApi';
import { inr, pct, prettyDate, signedPct, tileDelta, tileValue, tone } from '../../lib/commandCenterFormat';

/* Presentation mode - the boardroom TV. Full screen, dark, one idea per slide, auto-advancing every
   20 s: headline KPIs, yesterday & month pace, what needs attention, regions, divisions.
   F / Esc / arrows / space control it. Data is what the page already shows, plus regions and divisions. */

const SLIDE_MS = 20000;
const TONE = { good: 'text-emerald-400', bad: 'text-rose-400', neutral: 'text-slate-300' };

function Kpis({ kpis }) {
  return (
    <div className="grid h-full grid-cols-2 gap-5 lg:grid-cols-4">
      {(kpis?.tiles || []).map((t) => {
        const d = tileDelta(t);
        return (
          <div key={t.key} className="flex flex-col justify-center rounded-2xl bg-white/5 p-6 ring-1 ring-white/10">
            <div className="text-[18px] text-slate-300">{t.label}</div>
            <div className="mt-2 text-[44px] font-semibold leading-none text-white">{tileValue(t)}</div>
            <div className={`mt-3 text-[18px] font-semibold ${TONE[tone(t.good)]}`}>
              {t.na ? <span className="text-[14px] font-normal text-amber-300">{t.na}</span> : d || (t.key === 'lfl_growth' ? `headline ${signedPct(t.sub?.headline)}` : '')}
            </div>
            <div className="mt-1 text-[13px] text-slate-400">{t.cmpLabel}</div>
          </div>
        );
      })}
    </div>
  );
}

function Yesterday({ y }) {
  if (!y) return null;
  const m = y.month;
  const big = (label, v, cls = 'text-white') => (
    <div className="rounded-2xl bg-white/5 p-6 ring-1 ring-white/10">
      <div className="text-[18px] text-slate-300">{label}</div><div className={`mt-2 text-[40px] font-semibold ${cls}`}>{v}</div>
    </div>
  );
  return (
    <div className="grid h-full content-center gap-5 lg:grid-cols-3">
      {big(`Yesterday · ${prettyDate(y.asOf)}`, inr(y.day.saleV, { digits: 2 }))}
      {big('vs LYSP', signedPct(y.day.vsLysp), y.day.vsLysp >= 0 ? 'text-emerald-400' : 'text-rose-400')}
      {big('of day plan', pct(y.day.vsPlan, 0), y.day.vsPlan >= 1 ? 'text-emerald-400' : 'text-rose-400')}
      {big('Month to date', inr(m.mtdV))}
      {big('MTD vs plan', pct(m.achievement), m.achievement >= 1 ? 'text-emerald-400' : 'text-rose-400')}
      {big(`Projected month-end · ${m.daysLeft} day(s) left`, `${inr(m.projectedV)}${m.projectedVsPlan ? ` · ${pct(m.projectedVsPlan, 0)}` : ''}`)}
    </div>
  );
}

function Attention({ ins }) {
  const items = (ins?.insights || []).filter((i) => i.severity !== 'good').slice(0, 5);
  const Icon = { critical: AlertOctagon, warning: AlertTriangle, info: Info };
  return (
    <div className="flex h-full flex-col justify-center gap-4">
      {items.map((i) => {
        const I = Icon[i.severity] || Info;
        return (
          <div key={i.id} className="flex items-start gap-4 rounded-2xl bg-white/5 p-5 ring-1 ring-white/10">
            <I size={30} className={i.severity === 'critical' ? 'text-rose-400' : i.severity === 'warning' ? 'text-amber-300' : 'text-[#D6B270]'} />
            <div className="min-w-0">
              <div className="text-[24px] font-semibold text-white">{i.title}</div>
              {i.action && <div className="mt-1 text-[16px] text-slate-300">→ {i.action.title} <span className="text-slate-400">({i.action.owner})</span></div>}
            </div>
          </div>
        );
      })}
    </div>
  );
}

function Ranked({ data, title }) {
  const rows = (data?.rows || []).filter((r) => r.growth !== null && r.growth !== undefined);
  const sorted = [...rows].sort((a, b) => b.growth - a.growth);
  const top = sorted.slice(0, 8);
  const bottom = sorted.slice(-8).reverse();
  const max = Math.max(0.01, ...rows.map((r) => Math.abs(r.growth)));
  const list = (items, label) => (
    <div className="rounded-2xl bg-white/5 p-6 ring-1 ring-white/10">
      <div className="mb-3 text-[18px] text-slate-300">{label}</div>
      {items.map((r) => (
        <div key={r.key} className="grid grid-cols-[minmax(0,12rem)_1fr_6rem] items-center gap-3 py-1.5 text-[17px]">
          <span className="truncate text-white">{r.label}</span>
          <span className="h-3 rounded bg-white/10"><span className={`block h-3 rounded ${r.growth >= 0 ? 'bg-emerald-500' : 'bg-rose-500'}`} style={{ width: `${(Math.abs(r.growth) / max) * 100}%` }} /></span>
          <span className={`text-right font-semibold ${r.growth >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}>{signedPct(r.growth)}</span>
        </div>
      ))}
    </div>
  );
  if (!rows.length) return <div className="grid h-full place-items-center text-[20px] text-slate-400">No {title.toLowerCase()} for this selection.</div>;
  return <div className="grid h-full content-center gap-5 lg:grid-cols-2">{list(top, `Best ${title.toLowerCase()} · growth ${data.cmpLabel}`)}{list(bottom, `Weakest ${title.toLowerCase()}`)}</div>;
}

function CcPresentation({ open, onClose, kpis, yday, insights, asOf, scope, filters, win, cmp }) {
  const [i, setI] = useState(0);
  const [playing, setPlaying] = useState(true);
  const [regs, setRegs] = useState(null);
  const [divs, setDivs] = useState(null);
  const ref = useRef(null);

  useEffect(() => {
    if (!open) return;
    setI(0); setPlaying(true);
    getCcRows({ asof: asOf, level: 'REG', win, cmp, ...filters }).then(setRegs).catch(() => setRegs(null));
    getCcRows({ asof: asOf, level: 'DIV', win, cmp, ...filters }).then(setDivs).catch(() => setDivs(null));
    ref.current?.requestFullscreen?.().catch(() => {});
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  const slides = [
    { title: 'Headline', body: <Kpis kpis={kpis} /> },
    { title: 'Yesterday & month pace', body: <Yesterday y={yday} /> },
    { title: 'Needs attention', body: <Attention ins={insights} /> },
    { title: 'Regions', body: <Ranked data={regs} title="Regions" /> },
    { title: 'Divisions', body: <Ranked data={divs} title="Divisions" /> },
  ];
  const n = slides.length;
  const close = useCallback(() => { if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); onClose(); }, [onClose]);

  useEffect(() => {
    if (!open || !playing) return undefined;
    const t = setTimeout(() => setI((x) => (x + 1) % n), SLIDE_MS);
    return () => clearTimeout(t);
  }, [open, playing, i, n]);
  useEffect(() => {
    if (!open) return undefined;
    const k = (e) => {
      if (e.key === 'Escape') close();
      else if (e.key === 'ArrowRight') setI((x) => (x + 1) % n);
      else if (e.key === 'ArrowLeft') setI((x) => (x - 1 + n) % n);
      else if (e.key === ' ') { e.preventDefault(); setPlaying((p) => !p); }
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [open, n, close]);

  if (!open) return null;
  return (
    <div ref={ref} className="fixed inset-0 z-[60] flex flex-col bg-gradient-to-br from-[#11100F] via-[#241B1C] to-[#11100F] p-8 text-white" role="dialog" aria-label="Presentation">
      <div className="flex items-center gap-4">
        <div>
          <div className="font-display text-[14px] uppercase tracking-[0.24em] text-[#D6B270]">Command Center · {scope}</div>
          <h1 className="font-display text-[34px] font-medium tracking-[0.06em]">{slides[i].title}</h1>
        </div>
        <div className="ml-auto text-right text-[14px] text-slate-400">Data as of {prettyDate(asOf)} (D-1)<br />{win} vs {cmp}</div>
      </div>
      <div className="min-h-0 flex-1 py-6">{slides[i].body}</div>
      <div className="flex items-center gap-3">
        <button type="button" onClick={() => setI((x) => (x - 1 + n) % n)} className="rounded-full p-2 hover:bg-white/10" aria-label="Previous"><ChevronLeft size={20} /></button>
        <button type="button" onClick={() => setPlaying((p) => !p)} className="rounded-full p-2 hover:bg-white/10" aria-label={playing ? 'Pause' : 'Play'}>{playing ? <Pause size={18} /> : <Play size={18} />}</button>
        <button type="button" onClick={() => setI((x) => (x + 1) % n)} className="rounded-full p-2 hover:bg-white/10" aria-label="Next"><ChevronRight size={20} /></button>
        <div className="flex flex-1 gap-1.5">
          {slides.map((s, k) => (
            <button key={s.title} type="button" onClick={() => setI(k)} className="h-1.5 flex-1 overflow-hidden rounded bg-white/15" aria-label={s.title}>
              <span className={`block h-full bg-[#E31E25] ${k === i && playing ? 'animate-[ccprog_20s_linear]' : ''}`} style={{ width: k < i ? '100%' : k === i ? (playing ? undefined : '50%') : '0%' }} />
            </button>
          ))}
        </div>
        <span className="text-[12px] text-slate-400">← → · space · Esc</span>
        <button type="button" onClick={close} className="rounded-full p-2 hover:bg-white/10" aria-label="Exit presentation"><X size={20} /></button>
      </div>
      <style>{'@keyframes ccprog{from{width:0}to{width:100%}}'}</style>
    </div>
  );
}

export default CcPresentation;
