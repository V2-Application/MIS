/* Steps 2 and 3 of Gen Art Export and Variant Art Export (31-Dec-2026): filter the C-ART rows of the articles given,
 * and download exactly what is left. The filters are on screen from the start: until
 * there is `data` their values come from the masters, and what is chosen is applied when the rows arrive. `data` is the server's answer to the list (ml-engine app/export_table.py). */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Download, FilterX, Loader2 } from 'lucide-react';
import ColumnMenu from './ColumnMenu';
import ValuePicker from './ValuePicker';
import { apiError } from '../lib/apiError';
import { ALL_OPS, IN_OP, MEAS_OPS, condLabel } from '../lib/misConds';

export const btn = 'inline-flex items-center gap-1.5 rounded-lg border border-gray-300 bg-white px-3 py-1.5 text-xs font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-50';
export const main = 'inline-flex items-center gap-1.5 rounded-lg bg-blue-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-800 disabled:opacity-50';
export const num = (n) => Number(n || 0).toLocaleString('en-IN');
export const Step = ({ n, title, children, right }) => (
  <section className="space-y-3 rounded-xl border border-gray-200 bg-white p-4">
    <div className="flex flex-wrap items-center gap-2">
      <span className="flex h-5 w-5 items-center justify-center rounded-full bg-blue-700 text-[11px] font-bold text-white">{n}</span>
      <h2 className="text-[13px] font-semibold text-gray-800">{title}</h2><div className="ml-auto flex items-center gap-2">{right}</div>
    </div>
    {children}
  </section>
);

const LIMIT = 50;
const CART = ['E_NOW__C_ART_STATUS', 'C_ART_STATUS'];
const FILTERS = [['ST_CD', 'Store'], ['ZONE_RETAIL', 'Zone'], ['REG', 'Region'], ['SEG', 'Segment'], ['DIV', 'Division'], ['SUB_DIV', 'Sub division'],
  ['MAJ_CAT', 'Major category'], ['GEN_ART_NUMBER', 'Generic article'], ['NEW_COLOR_CODE', 'Colour'], ['MRP', 'MRP'], [CART[0], 'C-ART status'], [CART[1], 'C-ART status']];
const BEFORE = ['ST_CD', 'REG', 'SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT'];     // the ones that can be chosen before the articles are given
const FIRST = ['ST_CD', 'ST_NM', 'GEN_ART_NUMBER', 'ARTICLE_NUMBER', 'NEW_COLOR_CODE', ...CART, 'DIV', 'MAJ_CAT', 'MRP'];   // on screen only; the file keeps the report's order
const DIM_OPS = ALL_OPS.filter(([o]) => !['between', 'gte', 'gt', 'lte', 'lt'].includes(o));
const list = (conds) => Object.entries(conds).map(([col, c]) => ({ col, ...c }));
const cell = (v, c) => (v == null || v === '' ? '' : c.num && !c.dim ? Number(v).toLocaleString('en-IN', { maximumFractionDigits: 2 }) : String(v));

/* Values of one filter from the masters, narrowed by the other filters. */
function masterValues(choices, col, conds) {
  const t = [choices.store, choices.product].find(x => x.columns.includes(col));
  const on = t.columns.map((c, i) => [i, c !== col && conds[c]?.op === IN_OP ? conds[c].vals : null]).filter(([, v]) => v);
  const at = t.columns.indexOf(col);
  return [...new Set(t.rows.filter(r => on.every(([i, v]) => v.includes(r[i]))).map(r => r[at]))].sort();
}

export default function ExportTable({ api, data, conds, setConds, busy, onExport }) {
  const { token, asOf } = data || {};
  const choices = useRef(null);
  const [sort, setSort] = useState({ col: null, dir: 'asc' });
  const [page, setPage] = useState(1);
  const [res, setRes] = useState(null);
  const [wait, setWait] = useState(!!data);
  const [err, setErr] = useState('');
  const [again, setAgain] = useState(0);
  const run = useRef(0);                           // only the newest request may write the screen

  useEffect(() => {
    if (!token) return undefined;
    const me = ++run.current;
    setWait(true); setErr('');
    api.tablePage({ token, asOf, conds: list(conds), page, limit: LIMIT, sort: sort.col, desc: sort.dir === 'desc' })
      .then(({ data: d }) => { if (me === run.current) setRes(d); })
      .catch(e => { if (me === run.current) setErr(apiError(e, 'Rows')); })
      .finally(() => { if (me === run.current) setWait(false); });
    return () => { run.current += 1; };
  }, [api, token, asOf, conds, sort, page, again]);

  const loadValues = (col) => (token ? api.tableValues({ token, asOf, column: col, conds: list(conds) }).then(r => r.data.values)
    : (choices.current ||= api.tableChoices().catch(e => { choices.current = null; throw e; })).then(r => masterValues(r.data, col, conds)))
    .catch(e => { throw new Error(apiError(e, 'Values')); });
  const setCond = (col, c) => { setPage(1); setConds(x => { const n = { ...x }; if (c) n[col] = c; else delete n[col]; return n; }); };
  const onSort = (col, dir) => { setPage(1); setSort(s => ({ col, dir: dir || (s.col === col && s.dir === 'asc' ? 'desc' : 'asc') })); };
  const others = (col) => JSON.stringify({ ...conds, [col]: undefined });

  const order = useMemo(() => {
    const names = (res?.columns || []).map(c => c.name), front = FIRST.map(f => names.indexOf(f)).filter(i => i >= 0);
    return [...front, ...names.map((_, i) => i).filter(i => !front.includes(i))];
  }, [res?.columns]);
  const nCond = Object.keys(conds).length, total = res?.total || 0, pages = Math.max(1, Math.ceil(total / LIMIT));
  const xlsx = !!res && total <= res.xlsxRows, files = res ? Math.max(1, Math.ceil(total / res.partRows)) : 1;
  const ready = !!res && !wait && !err && total > 0 && !busy;      // the count on the button is the count of these filters
  const go = (format) => onExport({ token, asOf, conds: list(conds) }, format, total);

  return (
    <>
      <Step n={2} title="Filter (optional)" right={<>
        {wait && <Loader2 size={14} className="animate-spin text-gray-500" aria-label="Loading" />}
        <span className="text-xs text-gray-700" aria-live="polite">{data ? <><b>{res ? num(total) : '…'}</b> of {num(data.total)} rows</> : 'Applied when you get the data'}</span>
        <button type="button" className={btn} disabled={!nCond} onClick={() => { setPage(1); setConds({}); }}><FilterX size={13} /> Clear filters</button></>}>
        <div className="flex flex-wrap gap-2">
          {FILTERS.filter(([c]) => (res ? res.columns.some(x => x.name === c) : BEFORE.includes(c))).map(([c, label]) => (
            <div key={c}><span className="mb-0.5 block text-[11px] font-medium text-gray-600">{label}</span>
              <ValuePicker value={conds[c]?.op === IN_OP ? conds[c].vals : []} width={150} cacheKey={`${token}${others(c)}`} load={() => loadValues(c)}
                placeholder={conds[c] ? condLabel(conds[c]) : 'All'} title={label} onChange={v => setCond(c, v.length ? { op: IN_OP, vals: v } : null)} /></div>
          ))}
        </div>
        {err && <p className="text-xs text-red-700">{err} <button type="button" className="underline" onClick={() => setAgain(x => x + 1)}>Try again</button></p>}
      </Step>

      <Step n={3} title="Download" right={<>
        {xlsx && total > 0 && <button type="button" className={btn} disabled={!ready} onClick={() => go('csv')}>{busy === 'tcsv' && <Loader2 size={14} className="animate-spin" />} CSV</button>}
        <button type="button" className={main} disabled={!ready} onClick={() => go(xlsx ? 'xlsx' : 'csv')}>
          {busy === (xlsx ? 'txlsx' : 'tcsv') ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />}
          {files > 1 ? `Download ${files} workbooks` : 'Download workbook'}{res ? ` · ${num(total)} rows` : ''}</button></>}>
        <p className="text-xs text-gray-600">{!data ? 'Give your articles in step 1 and press Get data. The rows and the download appear here.' : !res ? 'Loading the rows…' : !total ? 'No rows with these filters.' : files > 1
          ? <>Excel holds about 10 lakh rows in one file, so this comes as <b>{files} separate workbooks</b> of up to {num(res.partRows)} rows, in one ZIP.</>
          : xlsx ? 'One Excel workbook (.xlsx), every column of the report.' : 'One workbook as CSV, which opens in Excel. Files this big are written as CSV because it is much faster.'}</p>
        {res?.rows.length > 0 && (
          <>
            <div className={`max-h-[46vh] overflow-auto rounded-lg border border-gray-200 ${wait ? 'opacity-60' : ''}`} style={{ contain: 'inline-size' }}>
              <table className="border-separate border-spacing-0 text-[11px]">
                <thead><tr>{order.map(i => {
                  const c = res.columns[i], cond = conds[c.name];
                  return (
                    <th key={c.name} className={`group sticky top-0 z-10 whitespace-nowrap border-b border-r border-gray-200 px-2 py-1.5 font-semibold ${cond ? 'bg-sky-50' : 'bg-gray-50'} ${c.dim || !c.num ? 'text-left' : 'text-right'}`}>
                      <div className={`flex items-center gap-1 ${c.dim || !c.num ? '' : 'justify-end'}`}>
                        <button type="button" onClick={() => onSort(c.name)} title="Click to sort">{c.name}{sort.col === c.name ? (sort.dir === 'desc' ? ' ▼' : ' ▲') : ''}</button>
                        <ColumnMenu key={others(c.name)} col={c.name} meas={c.num && !c.dim} ops={c.dim ? DIM_OPS : c.num ? MEAS_OPS.filter(([o]) => o !== 'in' && o !== 'not_in') : ALL_OPS}
                          sortCol={sort.col} sortDir={sort.dir} onSort={onSort} cond={cond} onCond={setCond} loadValues={loadValues} />
                      </div>
                      {cond && <p className="max-w-[170px] truncate text-[10px] font-normal text-sky-700" title={condLabel(cond)}>{condLabel(cond)}</p>}
                    </th>
                  );
                })}</tr></thead>
                <tbody>{res.rows.map((r, n) => (
                  <tr key={n} className="hover:bg-gray-50">{order.map(i => (
                    <td key={i} className={`whitespace-nowrap border-b border-r border-gray-100 px-2 py-1 ${res.columns[i].dim || !res.columns[i].num ? '' : 'text-right tabular-nums'}`}>{cell(r[i], res.columns[i])}</td>))}</tr>
                ))}</tbody>
              </table>
            </div>
            <div className="flex items-center gap-2 text-xs text-gray-600">
              <button type="button" aria-label="Previous page" className={btn} disabled={page <= 1 || wait} onClick={() => setPage(p => p - 1)}><ChevronLeft size={13} /></button>
              Preview, page {num(page)} of {num(pages)}
              <button type="button" aria-label="Next page" className={btn} disabled={page >= pages || wait} onClick={() => setPage(p => p + 1)}><ChevronRight size={13} /></button>
              <span className="text-gray-500">Any other column can be filtered from its heading.</span>
            </div>
          </>
        )}
      </Step>
    </>
  );
}
