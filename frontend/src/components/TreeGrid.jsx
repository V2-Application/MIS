/* ============================================================================
   TreeGrid — the V2Pulse explorer's Tree view for any report page
   (user, 02-Dec-2026: "tree view still not active").

   One row per value of the drill path's first level; + opens a row into the next
   level, each child set fetched by the page (fetchLevel) with the ancestors'
   values as filters. Double-click a row opens / closes it too. The page keeps
   its engine; this only decides WHICH grouping to ask for next.

   fetchLevel(depth, ancestors) -> Promise<{ measures: [{id, label}],
                                             rows: [{ value, label, cells: {id: v} }],
                                             more?: boolean, total?: {id: v} }>
     depth      0-based level index in `levels`
     ancestors  {levelKey: value} of the row being opened
   fmt(id, v) -> what a measure cell shows.
   ========================================================================== */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';

export default function TreeGrid({ levels, fetchLevel, fmt, resetKey, onLoaded }) {
  const [nodes, setNodes] = useState({});          // pathKey -> {rows, loading, error, more}
  const [open, setOpen] = useState(() => new Set());
  const [measures, setMeasures] = useState([]);
  const [total, setTotal] = useState(null);
  const gen = useRef(0);

  const load = useCallback(async (path) => {
    const key = JSON.stringify(path);
    const g = gen.current;
    setNodes(n => ({ ...n, [key]: { rows: n[key]?.rows || [], loading: true } }));
    const anc = {};
    path.forEach((v, i) => { anc[levels[i].key] = v; });
    try {
      const r = await fetchLevel(path.length, anc);
      if (g !== gen.current) return;
      if (r.measures?.length) setMeasures(m => (m.length ? m : r.measures));
      if (!path.length) { setTotal(r.total || null); onLoaded?.(r); }
      setNodes(n => ({ ...n, [key]: { rows: r.rows || [], loading: false, more: !!r.more } }));
    } catch (e) {
      if (g !== gen.current) return;
      setNodes(n => ({ ...n, [key]: { rows: [], loading: false, error: e?.response?.data?.detail || e?.response?.data?.error || e.message } }));
    }
  }, [fetchLevel, levels, onLoaded]);

  useEffect(() => {
    gen.current += 1;
    setNodes({}); setOpen(new Set()); setMeasures([]); setTotal(null);
    if (levels.length) load([]);
  }, [resetKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const toggle = (path) => {
    const key = JSON.stringify(path);
    setOpen(s => { const n = new Set(s); if (n.has(key)) n.delete(key); else n.add(key); return n; });
    if (!nodes[key]) load(path);
  };
  const openAll = (depth) => {
    // expand every loaded row down to `depth` levels (one level at a time, like V2Pulse's Expand every ...)
    const want = new Set(open);
    const walk = (path) => {
      const nd = nodes[JSON.stringify(path)];
      if (!nd || path.length >= depth) return;
      nd.rows.forEach(r => { const p = [...path, r.value]; const k = JSON.stringify(p); want.add(k); if (!nodes[k]) load(p); else walk(p); });
    };
    walk([]);
    setOpen(want);
  };

  const out = [];
  const walk = (path) => {
    const nd = nodes[JSON.stringify(path)];
    const depth = path.length;
    if (!nd) return;
    if (nd.loading && !nd.rows.length) out.push({ key: `${JSON.stringify(path)}~ld`, depth, msg: 'loading…', spin: true });
    if (nd.error) out.push({ key: `${JSON.stringify(path)}~er`, depth, msg: nd.error, err: true });
    nd.rows.forEach(r => {
      const p = [...path, r.value];
      const k = JSON.stringify(p);
      const leaf = depth >= levels.length - 1;
      out.push({ key: k, depth, row: r, path: p, leaf, isOpen: open.has(k), busy: nodes[k]?.loading });
      if (!leaf && open.has(k)) walk(p);
    });
    if (nd.more) out.push({ key: `${JSON.stringify(path)}~more`, depth, msg: 'first rows shown - filter to see the rest' });
    if (!nd.loading && !nd.error && !nd.rows.length) out.push({ key: `${JSON.stringify(path)}~none`, depth, msg: 'no rows' });
  };
  walk([]);

  return (
    <div>
      <div className='flex items-center gap-1 px-1 py-1 text-[10px]'>
        {levels.map((l, i) => (
          <button key={l.key} type='button' data-rt-keep onClick={() => (i === 0 ? setOpen(new Set()) : openAll(i))}
            title={i === 0 ? `Collapse to ${l.label}` : `Expand every row down to ${l.label}`}
            className='h-5 min-w-5 px-1 rounded border border-slate-300 dark:border-slate-600 hover:bg-sky-50'>{i + 1}</button>
        ))}
        <span className='ml-2 text-slate-400'>Tree: {levels.map(l => l.label).join(' › ')} · + or double-click a row to open it</span>
      </div>
      <table className='text-xs'>
        <thead>
          <tr>
            <th className='text-left min-w-[260px]'>{levels.map(l => l.label).join(' › ')}</th>
            {measures.map(m => <th key={m.id}>{m.label}</th>)}
          </tr>
        </thead>
        <tbody>
          {total && (
            <tr>
              <td>TOTAL</td>
              {measures.map(m => <td key={m.id} className='text-right tabular-nums whitespace-nowrap'>{fmt(m.id, total[m.id])}</td>)}
            </tr>
          )}
          {out.map(t => (t.msg ? (
            <tr key={t.key}>
              <td colSpan={1 + measures.length} className={`italic ${t.err ? 'text-rose-600' : 'text-slate-400'}`} style={{ paddingLeft: 10 + t.depth * 16 }}>
                {t.spin && <Loader2 className='inline h-3 w-3 animate-spin mr-1' />}{t.msg}
              </td>
            </tr>
          ) : (
            <tr key={t.key} className={t.depth === 0 ? 'font-semibold' : ''} onDoubleClick={() => !t.leaf && toggle(t.path)}>
              <td className='whitespace-nowrap' style={{ paddingLeft: 4 + t.depth * 16 }} title={t.row.label}>
                {t.leaf ? <span className='inline-block w-4' /> : (
                  <button type='button' data-rt-keep onClick={() => toggle(t.path)}
                    className='inline-grid place-items-center w-4 h-4 mr-1 rounded border border-slate-400 dark:border-slate-500 leading-none bg-white dark:bg-slate-900'>
                    {t.busy ? <Loader2 className='h-2.5 w-2.5 animate-spin' /> : (t.isOpen ? '−' : '+')}
                  </button>
                )}
                <span className='text-[9px] text-slate-400 mr-1'>{levels[t.depth]?.label}</span>
                {t.row.label === '' || t.row.label == null ? '(blank)' : t.row.label}
              </td>
              {measures.map(m => <td key={m.id} className='text-right tabular-nums whitespace-nowrap'>{fmt(m.id, t.row.cells[m.id])}</td>)}
            </tr>
          )))}
        </tbody>
      </table>
    </div>
  );
}

/* One tree level from a report engine's array result ({columns, rows: [[...]], total, totals}): the
   rows grouped by `gb` (the path down to this level); the value is the LAST level's column, the
   cells every column after the grain that `keep` lets through (hidden / text columns left out). */
export function arrayTreeLevel(data, gb, { keep = () => true, label = (c) => c } = {}) {
  const cols = data?.columns || [];
  const rows = data?.rows || [];
  const last = gb[gb.length - 1];
  let ki = cols.indexOf(last);
  if (ki < 0) ki = gb.length - 1;
  const start = Math.max(gb.length, (data?.dims || []).length);
  const meas = cols.map((c, i) => [c, i]).filter(([c, i]) => i >= start && !gb.includes(c) && keep(c));
  return {
    measures: meas.map(([c]) => ({ id: c, label: label(c) })),
    more: (data?.total || 0) > rows.length,
    total: data?.totals && Object.keys(data.totals).length ? data.totals : null,
    rows: rows.map(r => {
      const v = r[ki] == null ? '' : String(r[ki]);
      return { value: v, label: v, cells: Object.fromEntries(meas.map(([c, i]) => [c, r[i]])) };
    }),
  };
}
