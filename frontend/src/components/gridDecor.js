/* ============================================================================
   gridDecor — the V2Pulse explorer's view and format controls, applied to ANY
   report grid on the page (30-Nov-2026, user: "this report layout is required",
   V2Pulse PLN_FEST_SPLIT toolbar).

   ReportToolbar hands this hook the element that holds the page's <table>
   (its jumpRef) and the view state; the hook never renders anything and the
   pages keep their own grids. It works in two ways:
     1. CSS  - one <style> element scoped to the grid (data-rt-grid="<id>"):
               icons, fit width, compact, row height, wrapped headings, frozen
               heading rows, hidden totals, row numbers, and every column format
               (font, size, bold / italic / underline, colours, borders, align,
               grouped = hidden columns) keyed by the column's position.
     2. DOM  - a pass after every change of the grid (MutationObserver) that
               marks TOTAL / SUBTOTAL rows, re-formats numbers of columns with a
               number format (₹ / Lakh / Cr, decimals, 123 / % / plain) and tags
               cells a conditional Rule matches. Each formatted cell keeps the
               page's own text in data-rt-raw, so React's next render of that
               cell is noticed and formatted again, never formatted twice.
   Columns are numbered by their position in a BODY row (1-based, as CSS
   nth-child counts). Rows whose cells span several columns (a TOTAL label over
   the level columns) can be off by the span - the same limit Excel's per-column
   format has on merged cells.
   ========================================================================== */
import { useEffect, useRef } from 'react';
import { tagHead, tagBody, layoutPass, attachInteractions } from './gridInteract';

let seq = 0;

export const DEFAULT_VIEW = {
  icons: true, fit: false, compact: false, rowH: 'n', wrap: true, freeze: true, totals: 'rows', rowNums: false,
  fontScale: 0, formats: {}, rules: [], grouped: [],
  names: {}, widths: {}, removed: [], frozenN: 0,
};

/* "1,23,456.78" / "-12.5%" / "(1,234)" -> number, or null when the text is not one number. */
export function parseNum(t) {
  const s = String(t ?? '').trim();
  if (!s || !/^[(\-+]?[₹\s]*[\d,]*\.?\d+\s*%?\)?$/.test(s)) return null;
  const neg = s.startsWith('-') || (s.startsWith('(') && s.endsWith(')'));
  const n = Number(s.replace(/[^\d.]/g, ''));
  if (!Number.isFinite(n)) return null;
  return { n: neg ? -n : n, pct: s.includes('%') };
}

const DIV = { R: 1, L: 1e5, C: 1e7 };
function fmtNumber(p, f) {
  let n = p.n;
  if (f.unit && DIV[f.unit]) n /= DIV[f.unit];
  const pctOut = f.num === 'pct' ? true : f.num === 'plain' ? false : p.pct;
  if (f.num === 'pct' && !p.pct) n *= 100;
  const dp = f.dp ?? (f.unit && f.unit !== 'R' ? 2 : undefined);
  const opts = dp === undefined ? { maximumFractionDigits: 2 } : { minimumFractionDigits: dp, maximumFractionDigits: dp };
  const s = f.num === 'plain' ? n.toFixed(dp ?? 2).replace(/\.?0+$/, '') : n.toLocaleString('en-IN', opts);
  return pctOut ? `${s}%` : s;
}

function ruleHit(r, n) {
  if (n === null) return false;
  if (r.op === 'neg') return n < 0;
  if (r.op === 'gt') return n > Number(r.v1);
  if (r.op === 'lt') return n < Number(r.v1);
  if (r.op === 'between') return n >= Number(r.v1) && n <= Number(r.v2);
  if (r.op === 'eq') return n === Number(r.v1);
  return false;
}

/* Visual column index (1-based) of a cell, counting the colspans before it. */
export function colIndexOf(cell) {
  let i = 0;
  for (let c = cell.parentElement?.firstElementChild; c && c !== cell; c = c.nextElementSibling) i += c.colSpan || 1;
  return i + 1;
}

function buildCss(id, v, selCol) {
  const g = `[data-rt-grid="${id}"]`;
  const out = [];
  /* THE V2PULSE GRID LOOK (user, 02-Dec-2026: "report data grid border cell and row - i want same in mis",
     V2Pulse ST-ARTICLE explorer): a dark rule round every cell, light-blue bold centred headings, white rows,
     pale-yellow TOTAL / SUB TOTAL rows and tight Excel rows. Applied to every report grid under the toolbar.
     Borders are drawn as inset shadows on the headings because sticky cells lose collapsed borders in Chrome. */
  const L = 'var(--rt-line, #3f3f46)';
  out.push(
    `${g} { --rt-line: #3f3f46; --rt-head: #dceefb; --rt-tot: #fff2cc; --rt-sub: #fff8dc; --rt-hover: #fefce8; --rt-cell: #fff; }`
    + `.dark ${g} { --rt-cell: rgb(15 23 42); --rt-line: #64748b; --rt-head: rgb(14 116 144 / .35); --rt-tot: rgb(234 179 8 / .22); --rt-sub: rgb(234 179 8 / .12); --rt-hover: rgb(250 204 21 / .08); }`
    // SEPARATE borders (right + bottom of every cell, the table draws top + left): Chrome paints frozen /
    // sticky cells of a border-COLLAPSE table see-through, which let scrolling rows show through the
    // pinned TOTAL rows and frozen columns
    + `${g} table { border-collapse: separate !important; border-spacing: 0 !important; border-top: 1px solid ${L}; border-left: 1px solid ${L}; }`
    + `${g} tbody td { border: 0 !important; border-right: 1px solid ${L} !important; border-bottom: 1px solid ${L} !important; padding: 1px 5px !important; line-height: 1.25 !important; }`
    + `${g} tbody tr { background: transparent; }`
    + `${g} tbody tr:nth-child(even), ${g} tbody tr:nth-child(odd) { background-color: transparent; }`
    + `${g} tbody tr:hover > td { background-color: var(--rt-hover); }`
    + `${g} thead th { background: var(--rt-head) !important; color: #0f172a; font-weight: 700 !important; text-align: center !important;`
    + ` vertical-align: middle !important; padding: 3px 5px !important; border: 0 !important; box-shadow: inset -1px -1px 0 ${L}, inset 0 1px 0 ${L} !important; }`
    + `.dark ${g} thead th { color: #e2e8f0; }`
    // a renamed heading keeps the line breaks typed with Alt+Enter, and wraps like the others
    + `${g} thead th[data-rt-renamed], ${g} thead th[data-rt-renamed] * { white-space: pre-line !important; }`
    + `${g} tr[data-rt-total] > td, ${g} tr[data-rt-total] > th { background-color: var(--rt-tot) !important; font-weight: 700 !important; }`
    + `${g} tbody tr[data-rt-total] + tr[data-rt-total] > td { background-color: var(--rt-sub) !important; }`,
  );
  if (!v.icons) out.push(`${g} thead svg, ${g} thead button:not([data-rt-keep]) { display: none !important; }`);
  if (v.fit) out.push(`${g} table { width: 100% !important; min-width: 0 !important; table-layout: auto; } ${g} td, ${g} th { white-space: normal !important; }`);
  if (v.compact) out.push(`${g} td, ${g} th { padding-left: 3px !important; padding-right: 3px !important; }`);
  if (v.rowH === 'c') out.push(`${g} tbody td { padding-top: 1px !important; padding-bottom: 1px !important; line-height: 1.15 !important; }`);
  if (v.rowH === 't') out.push(`${g} tbody td { padding-top: 7px !important; padding-bottom: 7px !important; }`);
  out.push(v.wrap
    ? `${g} thead th { white-space: normal !important; }`
    : `${g} thead th { white-space: nowrap !important; }`);
  out.push(v.freeze
    ? `${g} thead th { position: sticky; top: 0; z-index: 5; }`
    : `${g} thead th, ${g} thead tr { position: static !important; } ${g} thead { position: static !important; }`);
  if (v.totals === 'off') out.push(`${g} tr[data-rt-total] { display: none !important; }`);
  if (v.totals === 'bold') out.push(`${g} tr[data-rt-total] td, ${g} tr[data-rt-total] th { font-weight: 800 !important; }`);
  if (v.fontScale) out.push(`${g} table, ${g} table *:not(svg):not(svg *) { font-size: ${8 + v.fontScale}pt !important; }`);
  if (v.rowNums) {
    out.push(`${g} tbody { counter-reset: rtrow; }`
      + `${g} tbody tr:not([data-rt-total]) { counter-increment: rtrow; }`
      + `${g} tbody tr:not([data-rt-total]) > td:first-child::before { content: counter(rtrow); display: inline-block; min-width: 2.2em;`
      + ` margin-right: 6px; color: #94a3b8; font-size: 10px; text-align: right; }`);
  }
  for (const [k, f] of Object.entries(v.formats || {})) {
    const td = `${g} tbody td[data-rt-col="${k}"]`;
    const th = `${g} thead th[data-rt-leaf][data-rt-col="${k}"]`;
    const s = [];
    if (f.font) s.push(`font-family: ${f.font} !important`);
    if (f.size) s.push(`font-size: ${f.size}pt !important`);
    if (f.b) s.push('font-weight: 700 !important');
    if (f.i) s.push('font-style: italic !important');
    if (f.u) s.push('text-decoration: underline !important');
    if (f.color) s.push(`color: ${f.color} !important`);
    if (f.fill) s.push(`background-color: ${f.fill} !important`);
    if (f.align) s.push(`text-align: ${f.align} !important`);
    if (f.border) s.push('border: 1px solid #64748b !important');
    if (s.length) out.push(`${td} { ${s.join('; ')}; }`);
    if (f.align) out.push(`${th} { text-align: ${f.align} !important; }`);
  }
  for (const k of v.grouped || []) {
    out.push(`${g} tbody td[data-rt-col="${k}"], ${g} thead th[data-rt-leaf][data-rt-col="${k}"] { display: none !important; }`);
  }
  (v.rules || []).forEach((r, i) => {
    const s = [];
    if (r.color) s.push(`color: ${r.color} !important`);
    if (r.fill) s.push(`background-color: ${r.fill} !important`);
    if (r.bold) s.push('font-weight: 700 !important');
    if (s.length) out.push(`${g} td[data-rt-rule~="r${i}"] { ${s.join('; ')}; }`);
  });
  if (selCol) {
    out.push(`${g} tbody td[data-rt-col="${selCol}"] { box-shadow: inset 1px 0 0 #0ea5e9, inset -1px 0 0 #0ea5e9; }`
      + `${g} thead th[data-rt-leaf][data-rt-col="${selCol}"] { box-shadow: inset 0 -3px 0 #0ea5e9; }`);
  }
  return out.join('\n');
}

function domPass(root, v) {
  root.querySelectorAll('tbody tr, thead tr').forEach(tr => {
    const first = [...tr.children].slice(0, 3).map(c => c.textContent.trim().toUpperCase()).find(t => t);
    const isTot = !!first && /^(TOTAL|SUBTOTAL|SUB TOTAL|SUB-TOTAL|GRAND TOTAL|SUB …|SUB\.\.\.)/.test(first);
    if (isTot) { if (!tr.hasAttribute('data-rt-total')) tr.setAttribute('data-rt-total', ''); } else if (tr.hasAttribute('data-rt-total')) tr.removeAttribute('data-rt-total');
  });
  root.querySelectorAll('table').forEach(t => { if (t.tHead) tagHead(t); tagBody(t); });
  const fmts = v.formats || {};
  const numCols = Object.entries(fmts).filter(([, f]) => f.unit || f.dp !== undefined || f.num).map(([k]) => Number(k));
  const ruleCols = new Set((v.rules || []).map(r => Number(r.col)));
  if (!numCols.length && !ruleCols.size) {
    root.querySelectorAll('td[data-rt-raw]').forEach(td => { if (td.textContent === td.dataset.rtOut) td.textContent = td.dataset.rtRaw; delete td.dataset.rtRaw; delete td.dataset.rtOut; });
    root.querySelectorAll('td[data-rt-rule]').forEach(td => td.removeAttribute('data-rt-rule'));
    return;
  }
  root.querySelectorAll('tbody tr').forEach(tr => {
    let idx = 0;
    for (const td of tr.children) {
      idx += 1;
      const col = idx; idx += (td.colSpan || 1) - 1;
      if (td.children.length > 1) continue;
      // The page's own text: what React last wrote, not what this pass wrote.
      if (td.dataset.rtOut !== undefined && td.textContent !== td.dataset.rtOut) { td.dataset.rtRaw = td.textContent; delete td.dataset.rtOut; }
      const raw = td.dataset.rtRaw ?? td.textContent;
      const p = parseNum(raw);
      const f = fmts[col];
      if (f && numCols.includes(col) && p) {
        const out = fmtNumber(p, f);
        if (td.textContent !== out) { td.dataset.rtRaw = raw; td.textContent = out; }
        td.dataset.rtOut = out;
      } else if (td.dataset.rtRaw !== undefined) {
        if (td.textContent === td.dataset.rtOut) td.textContent = td.dataset.rtRaw;
        delete td.dataset.rtRaw; delete td.dataset.rtOut;
      }
      if (ruleCols.has(col)) {
        const hits = (v.rules || []).map((r, i) => (Number(r.col) === col && ruleHit(r, p ? p.n : null) ? `r${i}` : null)).filter(Boolean).join(' ');
        if (hits) { if (td.getAttribute('data-rt-rule') !== hits) td.setAttribute('data-rt-rule', hits); } else if (td.hasAttribute('data-rt-rule')) td.removeAttribute('data-rt-rule');
      } else if (td.hasAttribute('data-rt-rule')) td.removeAttribute('data-rt-rule');
    }
  });
}

/* Applies `view` to the grid inside ref.current; onCell(cell, colIndex, headText) on a cell click;
   ctx() -> {view, setView, levels, filters, onFilters, selectCol} for the heading / cell interactions. */
export function useGridDecor(ref, view, selCol, onCell, ctx) {
  const idRef = useRef(null);
  if (idRef.current === null) { seq += 1; idRef.current = `g${seq}`; }
  const viewRef = useRef(view); viewRef.current = view;
  const cellRef = useRef(onCell); cellRef.current = onCell;
  const ctxRef = useRef(ctx); ctxRef.current = ctx;

  // CSS from the view alone
  useEffect(() => {
    const root = ref?.current;
    if (!root) return undefined;
    root.setAttribute('data-rt-grid', idRef.current);
    let st = document.getElementById(`rt-style-${idRef.current}`);
    if (!st) { st = document.createElement('style'); st.id = `rt-style-${idRef.current}`; document.head.appendChild(st); }
    st.textContent = buildCss(idRef.current, view, selCol);
    return undefined;
  });
  useEffect(() => () => {
    document.getElementById(`rt-style-${idRef.current}`)?.remove();
    document.getElementById(`rt-dyn-${idRef.current}`)?.remove();
  }, []);

  // the passes that need the grid on screen: numbers / rules, then names, widths, freezing
  const passRef = useRef(null);
  passRef.current = (root) => {
    domPass(root, viewRef.current);
    let dyn = document.getElementById(`rt-dyn-${idRef.current}`);
    if (!dyn) { dyn = document.createElement('style'); dyn.id = `rt-dyn-${idRef.current}`; document.head.appendChild(dyn); }
    const css = layoutPass(root, viewRef.current, idRef.current);
    if (dyn.textContent !== css) dyn.textContent = css;
  };

  // (re)attached whenever the grid element itself changes, since a page may render it only once data has loaded
  const att = useRef({ root: null, off: null });
  useEffect(() => {
    const root = ref?.current || null;
    if (root === att.current.root) return;
    att.current.off?.();
    att.current = { root, off: root ? attach(root) : null };
  });
  useEffect(() => () => { att.current.off?.(); }, []);
  function attach(root) {
    let busy = false; let timer = null;
    const run = () => {
      if (busy) return; busy = true;
      try { passRef.current(root); } finally { setTimeout(() => { busy = false; }, 0); }
    };
    run();
    const mo = new MutationObserver(() => { clearTimeout(timer); timer = setTimeout(run, 30); });
    mo.observe(root, { childList: true, subtree: true, characterData: true });
    const onResize = () => { clearTimeout(timer); timer = setTimeout(run, 80); };
    window.addEventListener('resize', onResize);
    const click = (e) => {
      const cell = e.target.closest && e.target.closest('td, th');
      if (!cell || !root.contains(cell) || !cellRef.current) return;
      const col = Number(cell.getAttribute('data-rt-col')) || colIndexOf(cell);
      const table = cell.closest('table');
      const head = table?.querySelector(`thead th[data-rt-leaf][data-rt-col="${col}"]`);
      cellRef.current(cell, col, head ? head.textContent.trim() : '');
    };
    root.addEventListener('click', click);
    const offUi = attachInteractions(root, () => ctxRef.current());
    return () => { mo.disconnect(); clearTimeout(timer); window.removeEventListener('resize', onResize); root.removeEventListener('click', click); offUi(); };
  }

  // re-run when the view changes (formats, rules, names, widths, frozen columns...)
  useEffect(() => {
    const root = ref?.current;
    if (root) passRef.current(root);
  }, [ref, view]);
}
