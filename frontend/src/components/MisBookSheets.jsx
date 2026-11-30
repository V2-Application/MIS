/* The sheet plan of an MIS multi-report workbook, one row per report:
 *   position (▲▼ moves it) · report · sheet name · Raw / Format · remove.
 *
 * Used by the MIS Reports page and the Dump Scheduler, so a workbook is laid out the same way
 * whether it is downloaded now or written by a schedule. The rows are { slug, sheet, format } -
 * see lib/misBook.js, which also holds the name rules the server applies again.
 *
 * FORMAT IS PER REPORT because a template belongs to one report: the row offers "Format" only when
 * that report has one uploaded. (If a template is deleted after a schedule was saved, the server
 * still falls back to a raw sheet and notes it on the run.)
 */
import React, { useEffect, useState } from 'react';
import { ArrowUp, ArrowDown, X } from 'lucide-react';
import { getSfMisTemplateInfo, getSfInvTemplateInfo } from '../services/api';
import { SHEET_MAX, sheetSafe, sheetsProblem } from '../lib/misBook';

// Whether a report has a template, fetched once per slug for the whole session. Keyed by KIND as
// well: an MIS and an Inventory report may share a URL, and their templates are separate stores.
const tplCache = new Map();
const TPL_INFO = { mis: getSfMisTemplateInfo, inv: getSfInvTemplateInfo };

export default function MisBookSheets({ rows, onChange, reports = [], compact = false, kind = 'mis' }) {
  const snap = () => Object.fromEntries([...tplCache].filter(([k]) => k.startsWith(`${kind}:`))
    .map(([k, v]) => [k.slice(kind.length + 1), v]));
  const [tpl, setTpl] = useState(snap);
  const slugKey = rows.map(r => r.slug).join(',');

  useEffect(() => {
    rows.forEach(({ slug }) => {
      const key = `${kind}:${slug}`;
      if (tplCache.has(key)) return;
      tplCache.set(key, null);                          // in flight: not asked twice
      (TPL_INFO[kind] || getSfMisTemplateInfo)(slug)
        .then(({ data }) => tplCache.set(key, !!data.exists))
        .catch(() => tplCache.set(key, false))
        .finally(() => setTpl(snap()));
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slugKey, kind]);

  const set = (i, patch) => onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const move = (i, d) => {
    const j = i + d;
    if (j < 0 || j >= rows.length) return;
    const next = rows.slice();
    [next[i], next[j]] = [next[j], next[i]];
    onChange(next);
  };
  const allTo = (format) => onChange(rows.map(r => ({
    ...r, format: format === 'template' && tpl[r.slug] === false ? 'raw' : format,
  })));
  const nameOf = (slug) => (reports.find(r => r.slug === slug) || {}).name || slug;
  const problem = sheetsProblem(rows);
  const cell = compact ? 'px-1.5 py-1' : 'px-2 py-1.5';
  const inp = 'w-full border border-gray-300 dark:border-gray-700 rounded px-1.5 py-0.5 bg-white dark:bg-gray-900 text-xs';

  if (!rows.length) return null;
  return (
    <div className="w-full">
      <div className="flex items-center gap-2 text-[11px] mb-1">
        <span className="font-semibold text-gray-600 dark:text-gray-300">Sheets — in this order</span>
        <span className="text-gray-400">set all:</span>
        <button type="button" onClick={() => allTo('raw')} className="text-sky-600 hover:underline">Raw</button>
        <button type="button" onClick={() => allTo('template')} className="text-sky-600 hover:underline">Format</button>
      </div>
      <div className="border border-gray-200 dark:border-gray-700 rounded-lg overflow-x-auto bg-white dark:bg-gray-900">
        <table className="w-full text-xs">
          <thead className="bg-gray-50 dark:bg-gray-800 text-[10px] text-gray-500 uppercase">
            <tr>
              <th className={`${cell} text-left w-16`}>#</th>
              <th className={`${cell} text-left`}>Report</th>
              <th className={`${cell} text-left`}>Sheet name</th>
              <th className={`${cell} text-left w-40`}>Format</th>
              <th className={`${cell} w-8`} />
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => {
              const has = tpl[r.slug];
              const bad = !sheetSafe(r.sheet)
                || rows.some((o, j) => j !== i && sheetSafe(o.sheet).toUpperCase() === sheetSafe(r.sheet).toUpperCase());
              return (
                <tr key={`${r.slug}-${i}`} className="border-t border-gray-100 dark:border-gray-800">
                  <td className={cell}>
                    <div className="flex items-center gap-0.5">
                      <span className="w-5 text-center font-bold text-sky-700 dark:text-sky-300">{i + 1}</span>
                      <button type="button" onClick={() => move(i, -1)} disabled={i === 0} title="Move up"
                        className="p-0.5 rounded hover:bg-gray-100 dark:hover:bg-gray-800 disabled:opacity-30"><ArrowUp size={12} /></button>
                      <button type="button" onClick={() => move(i, 1)} disabled={i === rows.length - 1} title="Move down"
                        className="p-0.5 rounded hover:bg-gray-100 dark:hover:bg-gray-800 disabled:opacity-30"><ArrowDown size={12} /></button>
                    </div>
                  </td>
                  <td className={`${cell} truncate max-w-[14rem]`} title={r.slug}>{nameOf(r.slug)}</td>
                  <td className={cell}>
                    <input value={r.sheet} maxLength={SHEET_MAX}
                      onChange={e => set(i, { sheet: e.target.value })}
                      onBlur={e => set(i, { sheet: sheetSafe(e.target.value) || sheetSafe(nameOf(r.slug)) })}
                      title="Excel tab name: up to 31 characters, none of : \ / ? * [ ]"
                      className={`${inp} ${bad ? 'border-rose-400 dark:border-rose-600' : ''}`} />
                  </td>
                  <td className={cell}>
                    <select value={r.format === 'template' && has !== false ? 'template' : 'raw'}
                      onChange={e => set(i, { format: e.target.value })} className={inp}>
                      <option value="raw">Raw</option>
                      <option value="template" disabled={has === false}>
                        {has === false ? 'Format (no template)' : has == null ? 'Format…' : 'Format (template)'}
                      </option>
                    </select>
                  </td>
                  <td className={`${cell} text-center`}>
                    <button type="button" onClick={() => onChange(rows.filter((_, j) => j !== i))} title="Remove from the workbook"
                      className="p-0.5 rounded text-gray-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-900/30"><X size={12} /></button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {problem && <p className="text-[11px] text-rose-600 mt-1">{problem}</p>}
    </div>
  );
}
