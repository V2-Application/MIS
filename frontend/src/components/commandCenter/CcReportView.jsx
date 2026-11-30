import React, { useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, FileSpreadsheet, Loader2, Pencil, Share2, X } from 'lucide-react';
import { CC_FIELD_META } from '../../config/commandCenterRegistry';
import { fieldFmt } from '../../lib/commandCenterFormat';

/* A saved report on screen: the definition's rows and KPI columns, sortable, every row drillable,
   with Excel export (real numbers and formats - the same builder the board pack uses). */

const GOOD = 'text-[#006300] dark:text-[#0ca30c]';
const BAD = 'text-[#b42318] dark:text-[#f2795f]';
const DOWN_GOOD = new Set(['discBps', 'cover', 'excessV', 'nosaleV']);
const SIGNED = new Set(['growth', 'lflGrowth', 'gmBps', 'discBps', 'deltaV', 'stockGapV', 'demandGapV']);

function tone(f, v) {
  if (v === null || v === undefined || !SIGNED.has(f) || v === 0) return '';
  return (v > 0) !== DOWN_GOOD.has(f) ? GOOD : BAD;
}

function CcReportView({ view, data, loading, error, canExport, canEdit, exporting, onExport, onEdit, onClose, onDrill }) {
  const [sort, setSort] = useState(null);
  const fields = view?.def?.fields || [];
  const rows = useMemo(() => {
    const r = [...(data?.rows || [])];
    if (sort) r.sort((a, b) => ((a[sort.f] ?? -Infinity) > (b[sort.f] ?? -Infinity) ? 1 : -1) * sort.dir);
    return r;
  }, [data, sort]);
  if (!view) return null;
  return (
    <section className="rounded-xl border border-blue-200 bg-white shadow-sm dark:border-blue-900 dark:bg-slate-900" aria-label={view.name}>
      <div className="flex flex-wrap items-center gap-2 border-b border-slate-100 px-4 py-2.5 dark:border-slate-800">
        <h2 className="text-[14px] font-semibold text-slate-900 dark:text-white">{view.name}</h2>
        {view.shared && <span className="inline-flex items-center gap-1 rounded bg-blue-500/10 px-1.5 text-[11px] text-blue-700 dark:text-blue-300"><Share2 size={11} /> shared{view.owner ? ` by ${view.owner}` : ''}</span>}
        {data && <span className="text-[12px] text-slate-500">{data.win} {data.cmpLabel} · {data.cohort} stores · {rows.length} rows</span>}
        <div className="ml-auto flex items-center gap-1">
          {canEdit && <button type="button" onClick={onEdit} className="inline-flex items-center gap-1 rounded px-2 py-1 text-[12px] text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"><Pencil size={13} /> Edit</button>}
          {canExport && (
            <button type="button" onClick={onExport} disabled={exporting}
                    className="inline-flex items-center gap-1 rounded bg-[#0ca30c]/90 px-2 py-1 text-[12px] font-semibold text-white hover:bg-[#0ca30c] disabled:opacity-50">
              {exporting ? <Loader2 size={13} className="animate-spin" /> : <FileSpreadsheet size={13} />} Excel
            </button>
          )}
          <button type="button" onClick={onClose} className="rounded p-1 text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800" aria-label="Close report"><X size={15} /></button>
        </div>
      </div>
      {error ? <div className="px-4 py-5 text-[13px] text-[#b42318]">{error}</div>
        : loading && !rows.length ? <div className="flex items-center gap-2 px-4 py-5 text-[13px] text-slate-500"><Loader2 size={14} className="animate-spin" /> Running…</div>
          : (
            <div className="max-h-[480px] overflow-auto">
              <table className="w-full text-[12.5px] tabular-nums">
                <thead className="sticky top-0 bg-slate-50 text-slate-500 dark:bg-slate-800 dark:text-slate-300">
                  <tr>
                    <th className="px-3 py-2 text-left font-medium">{data?.level ? data.level.replace('_', '-').toLowerCase().replace(/^\w/, (c) => c.toUpperCase()) : ''}</th>
                    {fields.map((f) => (
                      <th key={f} className="px-3 py-2 text-right font-medium whitespace-nowrap">
                        <button type="button" className="inline-flex items-center gap-0.5 hover:text-slate-900 dark:hover:text-white"
                                onClick={() => setSort((s) => ({ f, dir: s && s.f === f ? -s.dir : -1 }))}>
                          {CC_FIELD_META[f]?.label || f}
                          {sort?.f === f && (sort.dir < 0 ? <ArrowDown size={11} /> : <ArrowUp size={11} />)}
                        </button>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.key} onClick={() => onDrill(r.drill)} className="cursor-pointer border-t border-slate-100 text-slate-700 hover:bg-blue-50/60 dark:border-slate-800 dark:text-slate-200 dark:hover:bg-blue-950/40">
                      <td className="max-w-[280px] truncate px-3 py-1.5 font-medium text-slate-900 dark:text-white" title={r.label}>{r.label}</td>
                      {fields.map((f) => <td key={f} className={`px-3 py-1.5 text-right whitespace-nowrap ${tone(f, r[f])}`}>{fieldFmt(CC_FIELD_META[f]?.kind, r[f])}</td>)}
                    </tr>
                  ))}
                  {data?.total && (
                    <tr className="border-t-2 border-slate-300 font-semibold text-slate-900 dark:border-slate-600 dark:text-white">
                      <td className="px-3 py-1.5">Total</td>
                      {fields.map((f) => <td key={f} className="px-3 py-1.5 text-right whitespace-nowrap">{fieldFmt(CC_FIELD_META[f]?.kind, data.total[f])}</td>)}
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          )}
    </section>
  );
}

export default CcReportView;
