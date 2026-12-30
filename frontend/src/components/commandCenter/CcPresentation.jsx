import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AlertOctagon, AlertTriangle, ArrowDownRight, ArrowUpRight, ChevronLeft, ChevronRight, Info, Pause, Play, X } from 'lucide-react';
import { getCcRows } from '../../services/commandCenterApi';
import { count, inr, pct, prettyDate, qty, signedPct, tileDelta, tileValue, tone } from '../../lib/commandCenterFormat';
import './ccPresentation.css';

/* Presentation mode - the boardroom TV (redesigned 29-Dec-2026). A V2-red panel carries the slide's one
   big number; the rest sits beside it in large type. Auto-advances every 20 s; arrows / space / Esc
   control it. Sizes are in ccPresentation.css and scale with the screen; .cp-root is exempt from the
   app-wide 8pt rule (index.css), which had shrunk every figure here to body size. Follows Day / Evening.
   Data is what the page already shows, plus regions and divisions. */

const SLIDE_MS = 20000;
const RANK_N = 8;
const isNum = (v) => v !== null && v !== undefined && !Number.isNaN(Number(v));
// The server writes some labels with ISO dates ("Plan covers 2027-04-01 to ..."); show them as 01 Apr 2027.
const niceDates = (s) => String(s || '').replace(/\d{4}-\d{2}-\d{2}/g, (d) => prettyDate(d));

function Delta({ value, good, children }) {
  const Arrow = value > 0 ? ArrowUpRight : value < 0 ? ArrowDownRight : null;
  return <span className={`cp-delta cp-${tone(good)}`}>{Arrow && <Arrow aria-hidden="true" />}{children}</span>;
}

/* The red panel: slide title, one number, its comparison, and an optional trend line. */
function Hero({ title, label, value, delta, notes = [], spark, sparkLabel }) {
  return (
    <>
      <h1 className="cp-title">{title}</h1>
      <div className="cp-hero">
        <p className="cp-hero-label">{label}</p>
        <p className={`cp-hero-value ${String(value).length > 9 ? 'cp-hero-long' : ''}`}>{value}</p>
        {delta && <p className="cp-hero-delta">{delta}</p>}
        {notes.filter(Boolean).map((t) => <p key={t} className="cp-hero-note">{t}</p>)}
      </div>
      <Spark data={spark} label={sparkLabel} />
    </>
  );
}

function Spark({ data, label }) {
  const pts = (data || []).filter((p) => isNum(p.v));
  if (pts.length < 2) return null;
  const vs = pts.map((p) => Number(p.v));
  const lo = Math.min(...vs), span = (Math.max(...vs) - lo) || 1;
  const xy = vs.map((v, k) => [(k / (vs.length - 1)) * 100, 100 - ((v - lo) / span) * 100]);
  const end = xy[xy.length - 1];
  return (
    <figure className="cp-spark">
      <div className="cp-spark-plot" aria-hidden="true">
        <svg viewBox="0 0 100 100" preserveAspectRatio="none">
          <polyline points={xy.map((p) => p.join(',')).join(' ')} vectorEffect="non-scaling-stroke" />
        </svg>
        <i style={{ left: `${end[0]}%`, top: `${end[1]}%` }} />
      </div>
      {label && <figcaption>{label}</figcaption>}
    </figure>
  );
}

const Empty = ({ children }) => <p className="cp-empty">{children}</p>;

/* ── Headline ─────────────────────────────────────────────────────────────────────── */
function TileDelta({ t }) {
  if (t.na) return <span className="cp-na">{niceDates(t.na)}</span>;
  if (t.key === 'lfl_growth') {
    return isNum(t.value) ? <Delta value={t.value} good={t.good}>{t.value >= 0 ? 'Above last year' : 'Below last year'}</Delta> : null;
  }
  const d = tileDelta(t);
  if (!d) return null;
  // A move too small to show ("+0 bps") is no move: no arrow, no red.
  if (!/[1-9]/.test(d)) return <span className="cp-delta cp-neutral">No change</span>;
  return <Delta value={t.delta} good={t.good}>{d}</Delta>;
}

function Kpis({ tiles }) {
  if (!tiles.length) return <Empty>No key numbers for this selection.</Empty>;
  return (
    <div className="cp-kpis">
      {tiles.map((t) => {
        const s = t.sub || {};
        return (
          <div key={t.key} className={`cp-kpi ${t.key === 'lfl_growth' ? 'cp-kpi-wide' : ''}`}>
            <p className="cp-label">{t.label}</p>
            <p className="cp-value">{tileValue(t)}</p>
            <p className="cp-sub"><TileDelta t={t} /> {!t.na && <span className="cp-muted">{niceDates(t.cmpLabel)}</span>}</p>
            {t.key === 'lfl_growth' && (
              <p className="cp-side">
                {isNum(s.headline) && <span><b>{signedPct(s.headline)}</b> with new stores</span>}
                {isNum(s.newShare) && <span><b>{pct(s.newShare, 0)}</b> of sale is from new stores</span>}
                {isNum(s.lflStores) && <span><b>{count(s.lflStores)}</b> like-for-like stores</span>}
              </p>
            )}
          </div>
        );
      })}
    </div>
  );
}

/* ── Yesterday & month pace ───────────────────────────────────────────────────────── */
function RankMini({ title, rows }) {
  return (
    <div>
      <h2 className="cp-h2">{title}</h2>
      {rows.length ? rows.map((r) => (
        <p key={r.key} className="cp-mini"><span>{r.label}</span><b className={`cp-${tone(r.growth >= 0)}`}>{signedPct(r.growth)}</b></p>
      )) : <p className="cp-muted">Not enough comparable sale</p>}
    </div>
  );
}

function Yesterday({ y }) {
  if (!y) return <Empty>Yesterday’s sale is not available.</Empty>;
  const { day, month: m } = y;
  const target = m.monthPlanV || m.projectedV;
  const done = target ? Math.min(1, m.mtdV / target) : null;
  const word = y.rankLevel === 'REG' ? 'regions' : 'stores';
  return (
    <div className="cp-yday">
      <section>
        <h2 className="cp-h2">Month so far</h2>
        <div className="cp-pair">
          <div>
            <p className="cp-value cp-value-xl">{inr(m.mtdV)}</p>
            <p className="cp-muted">Month to date{isNum(m.achievement) ? ` · ${pct(m.achievement)} of plan to date` : ''}</p>
          </div>
          {isNum(m.projectedV) && (
            <div className="cp-right">
              <p className="cp-value cp-value-xl">{inr(m.projectedV)}</p>
              <p className="cp-muted">Projected month-end · {m.daysLeft} day{m.daysLeft === 1 ? '' : 's'} left</p>
            </div>
          )}
        </div>
        {done !== null && (
          <>
            <div className="cp-pace" aria-hidden="true"><span style={{ width: `${done * 100}%` }} /></div>
            <p className="cp-muted">
              {pct(done, 0)} of the {m.monthPlanV ? `month plan (${inr(m.monthPlanV)})` : 'projected month'}
              {isNum(m.projectedVsPlan) ? ` · projection is ${pct(m.projectedVsPlan, 0)} of plan` : ''}
              {isNum(m.projectedVsLysp) ? ` · projection ${signedPct(m.projectedVsLysp - 1)} vs LYSP` : ''}
            </p>
          </>
        )}
      </section>
      <section className="cp-cols">
        <RankMini title={`Top ${word} yesterday`} rows={y.top || []} />
        <RankMini title={`Bottom ${word} yesterday`} rows={y.bottom || []} />
      </section>
      <p className="cp-foot">{count(day.stores)} stores traded yesterday · GM {pct(day.gmPct)} · {word} ranked vs LYSP</p>
    </div>
  );
}

function yesterdayHero(y) {
  if (!y) return { label: 'Net sale', value: '—' };
  const d = y.day;
  return {
    label: `Net sale · ${prettyDate(y.asOf)}`,
    value: inr(d.saleV, { digits: 2 }),
    delta: isNum(d.vsLysp) ? `${signedPct(d.vsLysp)} vs LYSP` : null,
    notes: [isNum(d.vsLw) && `${signedPct(d.vsLw)} vs same weekday last week`, isNum(d.vsPlan) && `${pct(d.vsPlan, 0)} of day plan`],
  };
}

/* ── Needs attention ──────────────────────────────────────────────────────────────── */
const SEV = { critical: [AlertOctagon, 'Critical', 'bad'], warning: [AlertTriangle, 'Watch', 'warn'], info: [Info, 'Note', 'neutral'] };

function Attention({ items }) {
  if (!items.length) return <Empty>Nothing needs attention for this selection.</Empty>;
  return (
    <ol className="cp-alerts">
      {items.map((i) => {
        const [Icon, word, cls] = SEV[i.severity] || SEV.info;
        return (
          <li key={i.id}>
            <span className={`cp-sev cp-${cls}`}><Icon aria-hidden="true" />{word}</span>
            <div>
              <p className="cp-alert-title">{i.title}</p>
              {i.action && <p className="cp-muted">{i.action.title} · {i.action.owner}</p>}
            </div>
            <b className="cp-impact">{i.impactV ? inr(i.impactV) : ''}</b>
          </li>
        );
      })}
    </ol>
  );
}

/* ── Regions / divisions ──────────────────────────────────────────────────────────── */
const growing = (data) => (data?.rows || []).filter((r) => isNum(r.growth)).sort((a, b) => b.growth - a.growth);

function Ranked({ data, word }) {
  if (data === undefined) return <Empty>Loading {word}…</Empty>;
  if (data === null) return <Empty>Could not load {word}. Close and open Present again to retry.</Empty>;
  const rows = growing(data);
  if (!rows.length) return <Empty>No {word} to compare for this selection.</Empty>;
  // Never the same row in both lists: a short list is simply split in half.
  const half = Math.min(RANK_N, Math.ceil(rows.length / 2));
  const best = rows.slice(0, half);
  const weak = rows.slice(half).slice(-RANK_N).reverse();
  const max = Math.max(0.01, ...[...best, ...weak].map((r) => Math.abs(r.growth)));
  const list = (items, title) => (
    <section>
      <h2 className="cp-h2">{title}</h2>
      {items.map((r) => (
        <div key={r.key} className="cp-rank">
          <span className="cp-rank-name" title={r.label}>{r.label}</span>
          <span className="cp-rank-sale">{inr(r.saleV)}</span>
          <b className={`cp-${tone(r.growth >= 0)}`}>{signedPct(r.growth)}</b>
          <span className="cp-bar" aria-hidden="true"><i className={r.growth >= 0 ? 'cp-bar-up' : 'cp-bar-down'} style={{ width: `${(Math.abs(r.growth) / max) * 100}%` }} /></span>
        </div>
      ))}
    </section>
  );
  return <div className="cp-ranks">{list(best, 'Strongest growth')}{weak.length > 0 && list(weak, 'Weakest growth')}</div>;
}

function rankedHero(data, word) {
  const rows = growing(data);
  if (!rows.length) return { label: `${word} growing`, value: '—' };
  const top = [...rows].sort((a, b) => b.saleV - a.saleV)[0];
  return {
    label: `${word} growing`,
    value: `${rows.filter((r) => r.growth > 0).length} of ${rows.length}`,
    delta: data.cmpLabel ? `Net sale vs ${String(data.cmpLabel).replace(/^vs /, '')}` : null,
    notes: [`Largest: ${top.label}, ${inr(top.saleV)} (${signedPct(top.growth)})`],
  };
}

function CcPresentation({ open, onClose, kpis, yday, insights, asOf, scope, filters, win, cmp, cohort }) {
  const [i, setI] = useState(0);
  const [playing, setPlaying] = useState(true);
  const [regs, setRegs] = useState(undefined);   // undefined = loading, null = failed
  const [divs, setDivs] = useState(undefined);
  const ref = useRef(null);
  const left = useRef(SLIDE_MS);                 // time left on this slide, kept while paused

  const close = useCallback(() => { if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); onClose(); }, [onClose]);
  const n = 5;
  const go = setI;

  useEffect(() => {
    if (!open) return undefined;
    let live = true;
    go(0); setPlaying(true); setRegs(undefined); setDivs(undefined);
    const load = (level, set) => getCcRows({ asof: asOf, level, win, cmp, cohort, ...filters })
      .then((d) => live && set(d)).catch(() => live && set(null));
    load('REG', setRegs); load('DIV', setDivs);
    ref.current?.focus();
    ref.current?.requestFullscreen?.().catch(() => {});
    return () => { live = false; };
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  // A new slide gets the full time. Must stay above the timer: its cleanup writes `left` first, then this resets it.
  useEffect(() => { left.current = SLIDE_MS; }, [i, open]);
  useEffect(() => {
    if (!open || !playing) return undefined;
    const t0 = Date.now();
    const t = setTimeout(() => go((x) => (x + 1) % n), left.current);
    return () => { clearTimeout(t); left.current = Math.max(300, left.current - (Date.now() - t0)); };
  }, [open, playing, i, go]);

  useEffect(() => {
    if (!open) return undefined;
    const k = (e) => {
      if (e.key === 'Escape') close();
      else if (e.key === 'ArrowRight') go((x) => (x + 1) % n);
      else if (e.key === 'ArrowLeft') go((x) => (x - 1 + n) % n);
      else if (e.key === ' ') { e.preventDefault(); setPlaying((p) => !p); }
    };
    // In full screen the browser keeps the Esc key to itself, so leaving full screen closes the slides too.
    const fs = () => { if (!document.fullscreenElement) onClose(); };
    window.addEventListener('keydown', k);
    document.addEventListener('fullscreenchange', fs);
    return () => { window.removeEventListener('keydown', k); document.removeEventListener('fullscreenchange', fs); };
  }, [open, close, go, onClose]);

  if (!open) return null;

  const tiles = kpis?.tiles || [];
  const sale = tiles.find((t) => t.key === 'net_sale');
  const alerts = (insights?.insights || []).filter((x) => x.severity !== 'good');
  const critical = alerts.filter((x) => x.severity === 'critical').length;
  const slides = [
    { title: 'Headline',
      hero: sale ? { label: sale.label, value: tileValue(sale), delta: [tileDelta(sale), niceDates(sale.cmpLabel)].filter(Boolean).join(' '),
        notes: [sale.sub && `${count(sale.sub.stores)} stores traded · ${qty(sale.sub.qty)}`], spark: sale.spark, sparkLabel: sale.sparkLabel }
        : { label: 'Net sale', value: '—' },
      body: <Kpis tiles={tiles.filter((t) => t !== sale)} /> },
    { title: 'Yesterday and month pace', hero: yesterdayHero(yday), body: <Yesterday y={yday} /> },
    { title: 'Needs attention',
      hero: { label: alerts.length === 1 ? 'Open finding' : 'Open findings', value: insights ? count(alerts.length) : '—',
        delta: critical ? `${critical} critical` : null, notes: [alerts.length > 5 && 'Showing the first five'] },
      body: <Attention items={alerts.slice(0, 5)} /> },
    { title: 'Regions', hero: rankedHero(regs, 'Regions'), body: <Ranked data={regs} word="regions" /> },
    { title: 'Divisions', hero: rankedHero(divs, 'Divisions'), body: <Ranked data={divs} word="divisions" /> },
  ];
  const slide = slides[i];

  return (
    <div ref={ref} tabIndex={-1} className="cp-root" role="dialog" aria-modal="true" aria-label="Presentation">
      <div className="cp-frame">
        <aside className="cp-panel">
          <p className="cp-company">V2 Retail MIS</p>
          <div key={slide.title} className="cp-panel-body"><Hero title={slide.title} {...slide.hero} /></div>
        </aside>
        <main className="cp-main">
          <header className="cp-head">
            <b>{scope}</b>
            <span>{win} vs {cmp}{cohort && cohort !== 'ALL' ? ` · ${cohort} stores` : ''}</span>
            <span>Data as of {prettyDate(asOf)}</span>
          </header>
          <div key={slide.title} className="cp-body">{slide.body}</div>
          <footer className="cp-nav">
            <button type="button" onClick={() => go((x) => (x - 1 + n) % n)} aria-label="Previous slide"><ChevronLeft /></button>
            <button type="button" onClick={() => setPlaying((p) => !p)} aria-label={playing ? 'Pause' : 'Play'}>{playing ? <Pause /> : <Play />}</button>
            <button type="button" onClick={() => go((x) => (x + 1) % n)} aria-label="Next slide"><ChevronRight /></button>
            <div className="cp-steps">
              {slides.map((s, k) => (
                <button key={s.title} type="button" onClick={() => go(k)} aria-label={s.title} aria-current={k === i ? 'step' : undefined}>
                  <span><i key={k === i ? 'on' : 'off'} className={k < i ? 'cp-done' : k === i ? 'cp-run' : ''}
                    style={k === i ? { animationDuration: `${SLIDE_MS}ms`, animationPlayState: playing ? 'running' : 'paused' } : undefined} /></span>
                </button>
              ))}
            </div>
            <button type="button" onClick={close} aria-label="Exit presentation" title="Exit (Esc)"><X /></button>
          </footer>
        </main>
      </div>
    </div>
  );
}

export default CcPresentation;
