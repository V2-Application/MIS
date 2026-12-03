import React, { useRef, useState } from 'react';
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { Camera, FileSpreadsheet, FileText, Loader2 } from 'lucide-react';
import { toPng } from 'html-to-image';
import { CC_FIELD_META } from '../../config/commandCenterRegistry';
import { count, fieldFmt, inr, pct, saveBlob, signed, signedPct } from '../../lib/commandCenterFormat';
import { exportCcChatVisuals } from '../../services/commandCenterApi';
import { pageCan } from '../../services/permGate';

/* The dashboard under one Ask answer: KPI cards, a bar chart of the top rows and the full table - drawn
   ONLY from the data the assistant's tools returned for that answer (server side, ceoChat.js visualOf),
   never from numbers in the model's text. Snapshot (PNG), PDF (the browser's print-to-PDF of the same
   picture) and Excel (server-built, same formatting as the page exports) of the answer + dashboard. */

const GOOD = 'text-[#006300] dark:text-[#0ca30c]';
const BAD = 'text-[#b42318] dark:text-[#f2795f]';

function kpiValue(i) {
  if (i.value === null || i.value === undefined) return '—';
  if (i.unit === 'inr') return inr(i.value);
  if (i.unit === 'pct') return pct(i.value);
  if (i.unit === 'days') return `${count(i.value)} d`;
  return count(i.value, 2);
}
function kpiDelta(i) {
  if (typeof i.delta !== 'number') return null;
  if (i.deltaUnit === 'pct') return signedPct(i.delta);
  if (i.deltaUnit === 'bps') return signed(i.delta, ' bps');
  if (i.deltaUnit === 'pp') return signed(i.delta * 100, ' pts');
  if (i.deltaUnit === 'inr') return `${i.delta >= 0 ? '+' : '−'}${inr(Math.abs(i.delta))}`;
  return signed(i.delta);
}

function Kpis({ v }) {
  return (
    <div className="rounded-lg border border-slate-200 bg-white p-2.5 dark:border-slate-700 dark:bg-slate-900">
      <div className="text-[12px] font-semibold text-slate-700 dark:text-slate-200">{v.title}</div>
      {v.sub && <div className="text-[11px] text-slate-500">{v.sub}</div>}
      <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
        {(v.items || []).map((i) => {
          const d = kpiDelta(i);
          return (
            <div key={i.label} className="min-w-0 rounded-md bg-slate-50 px-2 py-1.5 dark:bg-slate-800">
              <div className="truncate text-[11px] text-slate-500" title={i.label}>{i.label}</div>
              <div className="text-[15px] font-semibold text-slate-900 dark:text-white">{kpiValue(i)}</div>
              {d && <div className={`truncate text-[11px] ${i.delta >= 0 ? GOOD : BAD}`} title={i.cmp || ''}>{d}{i.cmp ? ` ${i.cmp}` : ''}</div>}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function ChartTip({ active, payload }) {
  if (!active || !payload?.length) return null;
  const r = payload[0].payload;
  return (
    <div className="rounded-md border border-slate-200 bg-white px-2 py-1 text-[12px] shadow dark:border-slate-700 dark:bg-slate-900">
      <div className="font-semibold text-slate-800 dark:text-slate-100">{r.label}</div>
      <div className="text-slate-600 dark:text-slate-300">Net sale {inr(r.saleV)}</div>
    </div>
  );
}

function TableBlock({ v, compact }) {
  const rows = v.rows || [];
  const top = rows.filter((r) => typeof r.saleV === 'number').slice(0, 12)
    .map((r) => {
      const n = compact ? 16 : 26;   // phone: a narrower label axis leaves the bars room
      return { ...r, short: String(r.label || '').length > n ? `${String(r.label).slice(0, n - 1)}…` : r.label };
    });
  const fields = (v.fields || []).filter((f) => rows.some((r) => r[f] !== undefined && r[f] !== null));
  return (
    <div className="rounded-lg border border-slate-200 bg-white p-2.5 dark:border-slate-700 dark:bg-slate-900">
      <div className="text-[12px] font-semibold text-slate-700 dark:text-slate-200">{v.title}</div>
      {v.sub && <div className="text-[11px] text-slate-500">{v.sub}</div>}
      {top.length > 1 && (
        <div className="mt-2 text-slate-500 dark:text-slate-400" style={{ height: Math.max(120, top.length * 22 + 30) }}>
          <ResponsiveContainer width="100%" height="100%">
            <BarChart data={top} layout="vertical" margin={{ top: 4, right: 16, bottom: 4, left: 4 }}>
              <CartesianGrid horizontal={false} stroke="currentColor" strokeOpacity={0.15} />
              <XAxis type="number" tickFormatter={(x) => inr(x)} tick={{ fontSize: 10, fill: 'currentColor' }} axisLine={false} tickLine={false} />
              <YAxis type="category" dataKey="short" width={compact ? 96 : 150} tick={{ fontSize: 10.5, fill: 'currentColor' }} axisLine={false} tickLine={false} />
              <Tooltip content={<ChartTip />} cursor={{ fill: 'currentColor', fillOpacity: 0.06 }} />
              <Bar dataKey="saleV" fill="#2563eb" radius={[0, 4, 4, 0]} barSize={12} isAnimationActive={false} />
            </BarChart>
          </ResponsiveContainer>
        </div>
      )}
      <div className="mt-2 max-h-[340px] overflow-auto rounded border border-slate-100 dark:border-slate-800" data-scroll>
        <table className="w-full text-[11.5px] tabular-nums">
          <thead className="sticky top-0 bg-slate-50 text-slate-500 dark:bg-slate-800 dark:text-slate-300">
            <tr>
              <th className="px-2 py-1 text-left font-medium">{v.levelLabel || ''}</th>
              {fields.map((f) => <th key={f} className="whitespace-nowrap px-2 py-1 text-right font-medium">{CC_FIELD_META[f]?.label || f}</th>)}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.key ?? r.label} className="border-t border-slate-100 text-slate-700 dark:border-slate-800 dark:text-slate-200">
                <td className="max-w-[220px] truncate px-2 py-1 font-medium" title={r.label}>{r.label}</td>
                {fields.map((f) => (
                  <td key={f} className="whitespace-nowrap px-2 py-1 text-right">
                    {f === 'growth' && r.isNew ? 'New' : fieldFmt(CC_FIELD_META[f]?.kind, r[f])}
                  </td>
                ))}
              </tr>
            ))}
            {v.total && (
              <tr className="border-t-2 border-slate-200 font-semibold text-slate-900 dark:border-slate-700 dark:text-white">
                <td className="px-2 py-1">Total</td>
                {fields.map((f) => <td key={f} className="whitespace-nowrap px-2 py-1 text-right">{fieldFmt(CC_FIELD_META[f]?.kind, v.total[f])}</td>)}
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/* A live query result exactly as Snowflake returned it: column names as-is, numbers in Indian grouping. */
const cellText = (v) => (typeof v === 'number'
  ? v.toLocaleString('en-IN', { maximumFractionDigits: Math.abs(v) >= 100 ? 0 : 2 })
  : v === null || v === undefined ? '—' : String(v));

function GridBlock({ v }) {
  const cols = v.columns || [];
  const rows = v.rows || [];
  const numeric = cols.map((_, i) => rows.some((r) => typeof r[i] === 'number'));
  return (
    <div className="rounded-lg border border-slate-200 bg-white p-2.5 dark:border-slate-700 dark:bg-slate-900">
      <div className="text-[12px] font-semibold text-slate-700 dark:text-slate-200">{v.title}</div>
      {v.sub && <div className="text-[11px] text-slate-500">{v.sub}</div>}
      <div className="mt-2 max-h-[340px] overflow-auto rounded border border-slate-100 dark:border-slate-800" data-scroll>
        <table className="w-full text-[11.5px] tabular-nums">
          <thead className="sticky top-0 bg-slate-50 text-slate-500 dark:bg-slate-800 dark:text-slate-300">
            <tr>{cols.map((c, i) => <th key={c + i} className={`whitespace-nowrap px-2 py-1 font-medium ${numeric[i] ? 'text-right' : 'text-left'}`}>{c}</th>)}</tr>
          </thead>
          <tbody>
            {rows.map((r, ri) => (
              <tr key={ri} className="border-t border-slate-100 text-slate-700 dark:border-slate-800 dark:text-slate-200">
                {cols.map((c, i) => (
                  <td key={c + i} className={`max-w-[240px] truncate whitespace-nowrap px-2 py-1 ${numeric[i] ? 'text-right' : ''}`} title={String(r[i] ?? '')}>{cellText(r[i])}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// Unclip scroll areas so the picture holds every row, then restore.
async function capture(node) {
  const scrolls = [...node.querySelectorAll('[data-scroll]')];
  const saved = scrolls.map((el) => el.style.maxHeight);
  scrolls.forEach((el) => { el.style.maxHeight = 'none'; });
  try {
    const dark = document.documentElement.classList.contains('dark');
    return await toPng(node, { pixelRatio: 2, backgroundColor: dark ? '#0f172a' : '#ffffff', cacheBust: true,
      filter: (el) => !(el.dataset && el.dataset.noexport !== undefined) });
  } finally {
    scrolls.forEach((el, i) => { el.style.maxHeight = saved[i]; });
  }
}

function CcAnswerDashboard({ visuals, question, asOf, children, compact = false }) {
  const ref = useRef(null);
  const [busy, setBusy] = useState(null);
  const [err, setErr] = useState(null);
  const has = Array.isArray(visuals) && visuals.length > 0;
  const stamp = `${asOf || ''}`.replace(/[^0-9-]/g, '');

  const run = async (kind, fn) => {
    setBusy(kind); setErr(null);
    try { await fn(); } catch (e) { setErr(e?.message || 'Could not create the file.'); } finally { setBusy(null); }
  };
  const png = () => run('png', async () => {
    const url = await capture(ref.current);
    const blob = await (await fetch(url)).blob();
    saveBlob(blob, `Command_Center_answer_${stamp}.png`);
  });
  // PDF: the same picture in a print window - "Save as PDF" in the browser's print dialog.
  const pdf = () => run('pdf', async () => {
    const url = await capture(ref.current);
    const w = window.open('', '_blank');
    if (!w) throw new Error('Allow pop-ups for this site to save the PDF.');
    w.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>Command Center answer ${stamp}</title>
      <style>@page{size:A4 portrait;margin:10mm}body{margin:0}img{width:100%;display:block}</style></head>
      <body><img src="${url}" onload="setTimeout(function(){window.print()},200)"></body></html>`);
    w.document.close();
  });
  const excel = () => run('xlsx', async () => {
    const blob = await exportCcChatVisuals({ visuals, question, title: question ? `Ask: ${question}`.slice(0, 120) : 'Command Center answer' });
    saveBlob(blob, `Command_Center_answer_${stamp}.xlsx`);
  });

  const btn = 'inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-1 text-[11.5px] font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200';
  return (
    <div>
      <div ref={ref} className="space-y-2">
        {question && <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">Q: {question}</div>}
        {children}
        {has && (
          <div className="space-y-2 pt-1">
            {visuals.map((v, i) => (v.kind === 'kpis'
              ? <Kpis key={i} v={v} />
              : v.kind === 'grid'
                ? <GridBlock key={i} v={v} />
                : v.kind === 'article'
                  ? <React.Fragment key={i}><Kpis v={v} /><TableBlock v={{ ...v, title: 'Best stores' }} compact={compact} /></React.Fragment>
                  : <TableBlock key={i} v={v} compact={compact} />))}
            <div className="text-[10.5px] text-slate-400">
              {visuals.every((v) => v.kind === 'grid')
                ? 'Live MIS data from Snowflake · figures exactly as the query returned them'
                : `Command Center · data as of ${asOf} (D-1)${visuals.some((v) => v.kind === 'grid') ? ' + live MIS data' : ''} · figures from the data service`}
            </div>
          </div>
        )}
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-1.5" data-noexport>
        <button type="button" className={btn} onClick={png} disabled={!!busy || !pageCan('export', { module: 'sfwg_mis_ceo' })}>
          {busy === 'png' ? <Loader2 size={12} className="animate-spin" /> : <Camera size={12} />} Snapshot
        </button>
        <button type="button" className={btn} onClick={pdf} disabled={!!busy || !pageCan('export', { module: 'sfwg_mis_ceo' })}>
          {busy === 'pdf' ? <Loader2 size={12} className="animate-spin" /> : <FileText size={12} />} PDF
        </button>
        {has && (
          <button type="button" className={btn} onClick={excel} disabled={!!busy || !pageCan('export', { module: 'sfwg_mis_ceo' })}>
            {busy === 'xlsx' ? <Loader2 size={12} className="animate-spin" /> : <FileSpreadsheet size={12} />} Excel
          </button>
        )}
        {err && <span className="text-[11.5px] text-[#b42318] dark:text-[#f2795f]">{err}</span>}
      </div>
    </div>
  );
}

export default CcAnswerDashboard;
