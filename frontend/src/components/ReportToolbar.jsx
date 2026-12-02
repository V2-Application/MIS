/* ============================================================================
   ReportToolbar — the one report toolbar every MIS report uses, laid out as
   V2Pulse's explorer (user, 30-Nov-2026: "this report layout is required",
   V2Pulse PLN_FEST_SPLIT; MIS keeps its own layouts, nothing read from PULSE).

     Row 1  Presets ▾ | Tree | Detail | Jump to… | Filters (n) ▴
              Icons On Off | ↔ fit | ⇥⇤ compact | ↕ row height | ⇆ wrap | ✎ format bar
              | Columns | Freeze rows | ⛶ | fx | ⬇ | ▴ collapse
     Row 2  Store: rows by … ↓ | Product: rows by … ↓ | Parameter: All ↓ | + Slicer
              | + Save preset | ○ Filter rows ● Group by | Clear all     Values ₹ Lakh Cr | Totals As rows ▾
     Row 3  Drill path  1 Month × › 2 Store × › …  + Level | Presets | ▶ Rows by <first level>
     Row 4  (✎ on) Font | Size | A+ A- | B I U | text colour | fill | borders | align L C R
              | Format Cells | ₹/L/Cr | .0← .00→ | 123 | Rules | Group | Ungroup | brush | highlight | undo
     fx bar (fx on) the clicked cell's column and value

   The bar owns no REPORT state: each page passes what it already has (group-by,
   filters, export, unit, columns) and gets changes back through callbacks; a part
   a page does not pass is not drawn. It owns the VIEW state (icons, widths, row
   height, freeze, totals, formats, rules...), applies it to the page's grid via
   useGridDecor (components/gridDecor.js) and saves it inside every preset.
   Drill path edits are staged: they apply on ▶ (as V2Pulse), or at once when a
   chip is removed with nothing else pending.
   ========================================================================== */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Star, ChevronDown, ChevronUp, ChevronLeft, ChevronRight, Filter, X, Plus, Download, Columns3, Maximize2, Minimize2,
  Search, Save, MoveHorizontal, FoldHorizontal, MoveVertical, WrapText, Pencil, Play, Bold, Italic, Underline,
  Baseline, PaintBucket, Grid3x3, AlignLeft, AlignCenter, AlignRight, Table2, Paintbrush, Highlighter, Undo2,
  Group, Ungroup, ListFilter, Store, Package, Loader2, Hash,
} from 'lucide-react';
import toast from 'react-hot-toast';
import { DEFAULT_VIEW, useGridDecor } from './gridDecor';

export const btnCls = 'inline-flex items-center gap-1.5 h-8 px-2.5 rounded-md border text-xs font-medium border-slate-200 dark:border-slate-700 '
  + 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-40 disabled:cursor-not-allowed';
const iconBtn = 'inline-grid place-items-center h-8 w-8 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 '
  + 'text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-35 disabled:cursor-not-allowed';
const iconOn = 'ring-2 ring-sky-400 text-sky-700 dark:text-sky-300';
const segOn = 'bg-sky-100 dark:bg-sky-500/20 text-sky-800 dark:text-sky-200 font-semibold';
const segOff = 'text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800';
const pill = 'inline-flex items-center gap-1.5 h-8 px-2.5 rounded-md border text-xs border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 '
  + 'text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800';
const pillBlue = 'inline-flex items-center gap-1.5 h-8 px-2.5 rounded-md border text-xs border-sky-300 dark:border-sky-700 bg-sky-50/60 '
  + 'dark:bg-sky-500/10 text-slate-700 dark:text-slate-200 hover:bg-sky-50';
const fb = 'inline-flex items-center justify-center gap-1 whitespace-nowrap h-7 min-w-7 px-1 rounded text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 '
  + 'disabled:opacity-30 disabled:cursor-not-allowed text-xs';
const sep = <span className='w-px h-6 bg-slate-200 dark:bg-slate-700 mx-1' />;

/* ₹ / Lakh / Cr, the V2Pulse value units. */
export const UNITS = { R: { label: '₹', div: 1, dp: 0 }, L: { label: 'Lakh', div: 1e5, dp: 2 }, C: { label: 'Cr', div: 1e7, dp: 2 } };
export function fmtUnit(v, unit = 'R') {
  if (v === null || v === undefined || v === '' || Number.isNaN(Number(v))) return v ?? '';
  const u = UNITS[unit] || UNITS.R;
  return (Number(v) / u.div).toLocaleString('en-IN', { minimumFractionDigits: u.dp, maximumFractionDigits: u.dp });
}
/* A value (rupee) column by its name: ..._V, ..._VAL, ...VALUE, ..._AMT and the like. Used by
   pages whose engine does not mark value columns itself. Quantities, %s and counts never match. */
export const isValueCol = c => /(^|[-_ ])(V|VAL|VALUE|AMT|AMOUNT|MRP|COST|RSP|NSV|GSV)([-_ ]|$)/i.test(String(c))
  && !/(PCT|%|[-_ ]PER$|RATIO|[-_ ]Q$|QTY|CNT|COUNT|DAYS?$)/i.test(String(c));
const isQtyCol = c => /(^|[-_ ])(Q|QTY|PCS|UNITS?)([-_ ]|$)/i.test(String(c));
const isPctCol = c => /(%|PCT|RATIO|GROWTH|SHARE|ACH)/i.test(String(c));

/* Store-side vs product-side levels, for the Store / Product pickers. */
const STORE_KEYS = new Set(['COMPANY', 'ZONE', 'REG', 'REGION', 'STATE', 'CLUSTER', 'RDC', 'RDC_CD', 'RDC_NM', 'ST', 'ST_CD', 'ST_NM',
  'STORE', 'STORE_NM', 'STORE NM', 'STORE CODE', 'STORE_CODE', 'ST_TYP', 'ST_STAT', 'OLD_NEW', 'CITY', 'SITE', 'PLANT', 'SLOC', 'WERKS',
  'AREA', 'ACT_ST_AREA', 'ST_AREA', 'ST_OP_DT', 'ST_SQFT', 'FLOOR', 'TIER', 'ST_CLASS', 'ST_GRADE']);
const isStoreLevel = (s) => {
  const t = String(s || '').trim().toUpperCase();
  return STORE_KEYS.has(t) || /^SM_/.test(t) || /\(STORE\)$/.test(t);
};
const STORE_ORDER = ['COMPANY', 'ZONE', 'REG', 'REGION', 'STATE', 'CLUSTER', 'AREA', 'RDC', 'RDC_CD', 'RDC_NM', 'ST', 'ST_CD', 'STORE',
  'STORE CODE', 'STORE_CODE', 'ST_NM', 'STORE_NM', 'STORE NM', 'ST_TYP', 'ST_STAT', 'OLD_NEW', 'ACT_ST_AREA', 'ST_AREA', 'ST_OP_DT'];
const PROD_ORDER = ['FY', 'MONTH', 'DT', 'SSN', 'SSN_PERIOD', 'SEG', 'SEGMENT', 'DIV', 'DIVISION', 'SUB_DIV', 'MAJ_CAT', 'MJ',
  'GEN_ART_NUMBER', 'GEN_ART', 'ARTICLE_NUMBER', 'ART', 'ARTICLE_DESC', 'COLOR', 'CLR', 'SIZE_1', 'SZ', 'STATUS', 'FESTIVAL'];
/* Store levels go under "Store"; every other level (product, season, month, status...) under "Product", as V2Pulse. */
export const sideOf = (l) => l.side || (isStoreLevel(l.key) || isStoreLevel(l.label) ? 'store' : 'product');

const lsGet = (k, d) => { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private window */ } };

/* A dropdown that closes on an outside click. */
export function Pop({ button, children, align = 'left', width = 'w-64' }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const h = e => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', h); return () => document.removeEventListener('mousedown', h);
  }, [open]);
  return (
    <div className='relative' ref={ref}>
      {button(open, () => setOpen(o => !o))}
      {open && (
        <div className={`absolute z-50 mt-1 ${align === 'right' ? 'right-0' : 'left-0'} ${width} max-h-96 overflow-auto rounded-lg border
                         border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-xl p-1 text-xs text-slate-700 dark:text-slate-200`}>
          {children(() => setOpen(false))}
        </div>
      )}
    </div>
  );
}

/* Jump to: search the cells of the grid inside `ref`, scroll to the n-th hit and flash it. */
function useJump(ref) {
  const [q, setQ] = useState('');
  const idx = useRef(0);
  const go = useCallback((text, next) => {
    const root = ref?.current;
    const s = String(text || '').trim().toLowerCase();
    if (!root || !s) return;
    const cells = [...root.querySelectorAll('td')].filter(td => td.textContent.toLowerCase().includes(s));
    if (!cells.length) { toast(`"${text}" is not on this page`, { id: 'jump' }); return; }
    idx.current = next ? (idx.current + 1) % cells.length : 0;
    const td = cells[idx.current];
    td.scrollIntoView({ block: 'center', inline: 'nearest' });
    const old = td.style.boxShadow; const bg = td.style.backgroundColor;
    td.style.boxShadow = 'inset 0 0 0 2px #0ea5e9'; td.style.backgroundColor = 'rgba(250,204,21,.45)';
    setTimeout(() => { td.style.boxShadow = old; td.style.backgroundColor = bg; }, 1600);
  }, [ref]);
  return { q, setQ, go };
}

const FONTS = [['', 'Font'], ['Inter, system-ui, sans-serif', 'Inter'], ['Arial, sans-serif', 'Arial'], ['Calibri, Carlito, sans-serif', 'Calibri'],
  ['"Segoe UI", sans-serif', 'Segoe UI'], ['Consolas, monospace', 'Consolas'], ['"Times New Roman", serif', 'Times']];
const SIZES = ['', 7, 8, 9, 10, 11, 12, 14, 16];   // points, like Excel

/**
 * Props (all optional unless noted):
 *  presets   {storageKey, builtin:[{name,...}], snapshot:() => obj, onApply:(obj) => void, current}
 *  mode, onMode, treeAvailable, treeNote
 *  jumpRef   ref to the element holding the grid (also the grid the view / format controls act on)
 *  filterCount, filtersOpen, onFilters, onClearFilters, onSlicer
 *  unit, onUnit, unitOptions [{key,label}]
 *  columns   [{id,label,group?}], hiddenCols [ids], onHiddenCols(ids)
 *  rowsBy    {levels:[{key,label,side?}], value:[keys], onChange(keys), min, label}
 *  rowsMode, onRowsMode   'group' | 'filter'
 *  onExcel, exporting, excelTitle
 *  full, onFull
 *  extra     node drawn at the end of row 2 (page-specific controls)
 */
export function ReportToolbar({
  presets, mode = 'detail', onMode, treeAvailable = false, treeNote = 'Tree view is not available for this report yet',
  jumpRef, filterCount = 0, filtersOpen = false, onFilters, onClearFilters, onSlicer,
  unit, onUnit, unitOptions, columns, hiddenCols = [], onHiddenCols,
  rowsBy, rowsMode, onRowsMode,
  onExcel, exporting = false, excelTitle = 'Download as Excel', full, onFull, extra,
}) {
  const jump = useJump(jumpRef);
  const key = presets?.storageKey;
  const [mine, setMine] = useState(() => (key ? lsGet(key, []) : []));
  const [current, setCurrent] = useState(presets?.current || '');
  useEffect(() => { if (presets?.current) setCurrent(presets.current); }, [presets?.current]);
  const opts = unitOptions || Object.entries(UNITS).map(([k, u]) => ({ key: k, label: u.label }));

  // ── the view state (saved inside presets; the last one used is remembered per report) ──
  const viewKey = key ? `${key}.view` : null;
  const [view, setViewState] = useState(() => ({ ...DEFAULT_VIEW, ...(viewKey ? lsGet(viewKey, {}) : {}) }));
  const hist = useRef([]);
  const setView = useCallback((patch, undoable = false) => {
    setViewState(v => {
      if (undoable) hist.current = [...hist.current.slice(-30), v];
      const n = { ...v, ...(typeof patch === 'function' ? patch(v) : patch) };
      if (viewKey) lsSet(viewKey, n);
      return n;
    });
  }, [viewKey]);
  const [showFmt, setShowFmt] = useState(false);
  const [showFx, setShowFx] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [sel, setSel] = useState(null);          // {col, head, text}
  const [brush, setBrush] = useState(null);      // a column format being painted
  const [param, setParam] = useState('ALL');

  const onCell = useCallback((cell, col, head) => {
    const text = cell.textContent.trim();
    if (brush) {
      setView(v => ({ formats: { ...v.formats, [col]: { ...brush } } }), true);
      setBrush(null); toast.success(`Format painted on ${head || `column ${col}`}`, { id: 'brush' });
    }
    setSel({ col, head, text });
  }, [brush, setView]);
  useGridDecor(jumpRef, view, showFmt && sel ? sel.col : null, onCell, () => ({
    view, setView,
    levels: rowsBy?.levels || [], filters: rowsBy?.filters || {}, onFilters: rowsBy?.onFilters,
    selectCol: (col, head) => { setSel({ col, head, text: '' }); setShowFmt(true); },
  }));
  const nRemoved = (view.removed || []).length;
  const nNamed = Object.keys(view.names || {}).length;
  const nWide = Object.keys(view.widths || {}).length;

  const fmtOf = sel ? (view.formats[sel.col] || {}) : {};
  const setFmt = (patch) => {
    if (!sel) return;
    setView(v => {
      const cur = { ...(v.formats[sel.col] || {}), ...patch };
      Object.keys(cur).forEach(k => (cur[k] === undefined || cur[k] === '' || cur[k] === false) && delete cur[k]);
      const formats = { ...v.formats };
      if (Object.keys(cur).length) formats[sel.col] = cur; else delete formats[sel.col];
      return { formats };
    }, true);
  };
  const undo = () => {
    const prev = hist.current.pop();
    if (!prev) { toast('Nothing to undo', { id: 'undo' }); return; }
    setViewState(prev); if (viewKey) lsSet(viewKey, prev);
  };

  // ── presets ──
  const apply = (p) => {
    presets.onApply(p);
    if (p.view) setView({ ...DEFAULT_VIEW, ...p.view });
    setCurrent(p.name);
  };
  const save = () => {
    const name = `My layout ${new Date().toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}`;
    const list = [...mine.filter(p => p.name !== name), { ...presets.snapshot(), view, name }];
    setMine(list); lsSet(key, list); setCurrent(name);
    toast.success(`Saved preset "${name}"`);
  };
  const del = (name) => { const list = mine.filter(p => p.name !== name); setMine(list); lsSet(key, list); };

  // ── drill path (staged) ──
  const [stage, setStage] = useState(null);
  const path = stage || rowsBy?.value || [];
  const dirty = !!stage && JSON.stringify(stage) !== JSON.stringify(rowsBy?.value || []);
  useEffect(() => { setStage(null); }, [JSON.stringify(rowsBy?.value || [])]); // eslint-disable-line react-hooks/exhaustive-deps
  const commit = () => { if (stage && rowsBy) rowsBy.onChange(stage); setStage(null); };
  const levels = rowsBy?.levels || [];
  const nameOf = useMemo(() => Object.fromEntries(levels.map(l => [l.key, l.label || l.key])), [levels]);
  // top-down, as V2Pulse lists them: Zone > Region > State > ... > Store, Segment > Division > ... > Maj-cat
  const sideLevels = (side) => {
    const order = side === 'store' ? STORE_ORDER : PROD_ORDER;
    const rank = (l) => { const t = String(l.key).toUpperCase(); const i = order.indexOf(t); return i < 0 ? order.length : i; };
    return levels.map((l, i) => ({ l, i })).filter(x => sideOf(x.l) === side)
      .sort((a, b) => rank(a.l) - rank(b.l) || a.i - b.i).map(x => x.l);
  };
  const hasSide = (s) => sideLevels(s).length > 0;

  // ── Parameter (column families) ──
  const families = useMemo(() => {
    if (!columns?.length) return [];
    const g = {};
    columns.forEach(c => {
      const f = c.group || (isPctCol(c.label || c.id) ? '%' : isValueCol(c.label || c.id) || isValueCol(c.id) ? 'Value' : isQtyCol(c.label || c.id) || isQtyCol(c.id) ? 'Qty' : 'Other');
      (g[f] = g[f] || []).push(c.id);
    });
    return Object.entries(g).filter(([, ids]) => ids.length).map(([k, ids]) => ({ key: k, ids }));
  }, [columns]);
  const pickParam = (k) => {
    setParam(k);
    if (!onHiddenCols || !columns) return;
    if (k === 'ALL') { onHiddenCols([]); return; }
    const keep = new Set(families.find(f => f.key === k)?.ids || []);
    onHiddenCols(columns.map(c => c.id).filter(id => !keep.has(id)));
  };

  const totalsLabel = { rows: 'As rows', bold: 'Bold rows', off: 'Hidden' }[view.totals] || 'As rows';
  const rowsLabel = rowsBy ? `Rows by ${nameOf[path[0]] || '…'}` : '';

  /* ───────────────────────── row 1 ───────────────────────── */
  const row1 = (
    <div className='flex flex-wrap items-center gap-2'>
      {presets && (
        <Pop button={(open, t) => (
          <button type='button' onClick={t} className={`${btnCls} text-sky-700 dark:text-sky-300 border-sky-400 dark:border-sky-700 font-semibold`} title={current || 'Presets'}>
            <Star className='h-3.5 w-3.5 fill-current' /> Presets <ChevronDown className='h-3 w-3' />
          </button>)}>
          {close => (
            <>
              {(presets.builtin || []).length > 0 && <div className='px-2 py-1 text-[10px] uppercase text-slate-400'>Built in</div>}
              {(presets.builtin || []).map(p => (
                <button key={p.name} type='button' onClick={() => { apply(p); close(); }}
                  className={`w-full text-left px-2 py-1.5 rounded hover:bg-slate-100 dark:hover:bg-slate-800 ${current === p.name ? 'font-semibold text-sky-700 dark:text-sky-300' : ''}`}>{p.name}</button>
              ))}
              <div className='px-2 py-1 mt-1 text-[10px] uppercase text-slate-400'>Mine (this browser)</div>
              {!mine.length && <div className='px-2 py-1.5 text-slate-400'>None yet - use Save preset.</div>}
              {mine.map(p => (
                <div key={p.name} className='flex items-center'>
                  <button type='button' onClick={() => { apply(p); close(); }}
                    className={`flex-1 text-left px-2 py-1.5 rounded hover:bg-slate-100 dark:hover:bg-slate-800 ${current === p.name ? 'font-semibold text-sky-700 dark:text-sky-300' : ''}`}>{p.name}</button>
                  <button type='button' title='Delete preset' onClick={() => del(p.name)} className='p-1 text-slate-400 hover:text-rose-500'><X className='h-3 w-3' /></button>
                </div>
              ))}
            </>
          )}
        </Pop>
      )}
      <div className='inline-flex h-8 rounded-md border border-slate-200 dark:border-slate-700 overflow-hidden text-xs'>
        <button type='button' disabled={!treeAvailable} title={treeAvailable ? 'Tree' : treeNote}
          onClick={() => onMode && onMode('tree')} className={`px-3 ${mode === 'tree' ? segOn : segOff} disabled:opacity-40 disabled:cursor-not-allowed`}>Tree</button>
        <button type='button' onClick={() => onMode && onMode('detail')} className={`px-3 ${mode === 'detail' ? segOn : segOff}`}>Detail</button>
      </div>
      {jumpRef && (
        <div className='relative'>
          <Search className='h-3.5 w-3.5 absolute left-2 top-2.5 text-slate-400' />
          <input value={jump.q} onChange={e => jump.setQ(e.target.value)} placeholder='Jump to…'
            onKeyDown={e => { if (e.key === 'Enter') jump.go(jump.q, true); }}
            title='Type and press Enter to find on this page; Enter again for the next match'
            className='h-8 w-52 pl-7 pr-2 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs' />
        </div>
      )}
      {onFilters && (
        <button type='button' onClick={onFilters} className={`${btnCls} ${filterCount ? 'border-sky-400 text-sky-700 dark:text-sky-300 bg-sky-50/60 dark:bg-sky-500/10' : ''}`}>
          <Filter className='h-3.5 w-3.5' /> Filters
          {filterCount > 0 && <span className='ml-0.5 h-5 min-w-5 px-1 grid place-items-center rounded-full bg-sky-600 text-white text-[10px]'>{filterCount}</span>}
          {filtersOpen ? <ChevronUp className='h-3 w-3' /> : <ChevronDown className='h-3 w-3' />}
        </button>
      )}

      <div className='ml-auto flex flex-wrap items-center gap-1.5'>
        <span className='text-xs text-slate-500'>Icons</span>
        <div className='inline-flex h-8 rounded-md border border-slate-200 dark:border-slate-700 overflow-hidden text-xs'>
          <button type='button' onClick={() => setView({ icons: true })} className={`px-2.5 ${view.icons ? segOn : segOff}`}>On</button>
          <button type='button' onClick={() => setView({ icons: false })} className={`px-2.5 ${!view.icons ? segOn : segOff}`}>Off</button>
        </div>
        <button type='button' title='Fit the columns to the window width' onClick={() => setView({ fit: !view.fit })} className={`${iconBtn} ${view.fit ? iconOn : ''}`}><MoveHorizontal className='h-4 w-4' /></button>
        <button type='button' title='Compact columns (narrow padding)' onClick={() => setView({ compact: !view.compact })} className={`${iconBtn} ${view.compact ? iconOn : ''}`}><FoldHorizontal className='h-4 w-4' /></button>
        <button type='button' title={`Row height: ${{ n: 'normal', c: 'compact', t: 'tall' }[view.rowH]} (click to change)`}
          onClick={() => setView({ rowH: { n: 'c', c: 't', t: 'n' }[view.rowH] })} className={`${iconBtn} ${view.rowH !== 'n' ? iconOn : ''}`}><MoveVertical className='h-4 w-4' /></button>
        <button type='button' title={view.wrap ? 'Headings wrap - click for one line' : 'Headings on one line - click to wrap'}
          onClick={() => setView({ wrap: !view.wrap })} className={`${iconBtn} ${!view.wrap ? iconOn : ''}`}><WrapText className='h-4 w-4' /></button>
        <button type='button' title='Format bar - click a column in the grid, then format it' onClick={() => setShowFmt(s => !s)}
          className={`${iconBtn} ${showFmt ? iconOn : ''}`}><Pencil className='h-4 w-4' /></button>
        <Pop align='right' width='w-72' button={(open, t) => (
          <button type='button' onClick={t} className={btnCls}><Columns3 className='h-3.5 w-3.5' /> Columns
            {(hiddenCols.length + nRemoved) > 0 && <span className='text-[10px] text-slate-400'>({hiddenCols.length + nRemoved} hidden)</span>}
          </button>)}>
          {() => (
            <>
              <div className='px-2 py-1 text-[10px] text-slate-400 leading-snug'>Double-click a heading to rename it · drag its right edge to resize (double-click the edge to fit) · right-click a heading or a value for more.</div>
              <div className='flex flex-col items-start gap-0.5 px-2 py-1 border-b border-slate-100 dark:border-slate-800 mb-1'>
                <button type='button' disabled={!nRemoved} className='text-sky-700 dark:text-sky-400 hover:underline disabled:opacity-40 disabled:no-underline' onClick={() => setView({ removed: [] }, true)}>Bring back removed columns ({nRemoved})</button>
                <button type='button' disabled={!nWide} className='text-sky-700 dark:text-sky-400 hover:underline disabled:opacity-40 disabled:no-underline' onClick={() => setView({ widths: {} }, true)}>Reset column widths ({nWide})</button>
                <button type='button' disabled={!nNamed} className='text-sky-700 dark:text-sky-400 hover:underline disabled:opacity-40 disabled:no-underline' onClick={() => setView({ names: {} }, true)}>Back to the report's column names ({nNamed} renamed)</button>
                <button type='button' disabled={!view.frozenN} className='text-sky-700 dark:text-sky-400 hover:underline disabled:opacity-40 disabled:no-underline' onClick={() => setView({ frozenN: 0 }, true)}>Unfreeze columns{view.frozenN ? ` (${view.frozenN})` : ''}</button>
              </div>
              {columns && onHiddenCols && (
                <>
                  <div className='flex gap-3 px-2 py-1 border-b border-slate-100 dark:border-slate-800 mb-1'>
                    <button type='button' className='text-sky-700 dark:text-sky-400 hover:underline' onClick={() => { onHiddenCols([]); setParam('ALL'); }}>Show all</button>
                    <button type='button' className='text-sky-700 dark:text-sky-400 hover:underline' onClick={() => onHiddenCols(columns.map(c => c.id))}>Hide all</button>
                  </div>
                  {columns.map(c => (
                    <label key={c.id} className='flex items-center gap-2 px-2 py-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer'>
                      <input type='checkbox' checked={!hiddenCols.includes(c.id)}
                        onChange={e => onHiddenCols(e.target.checked ? hiddenCols.filter(x => x !== c.id) : [...hiddenCols, c.id])} />
                      <span className='truncate' title={c.id}>{(view.names || {})[c.label] || c.label || c.id}</span>
                    </label>
                  ))}
                </>
              )}
            </>
          )}
        </Pop>
        <button type='button' onClick={() => setView({ freeze: !view.freeze })} className={btnCls}
          title='Keep the heading rows on screen while scrolling'>{view.freeze ? 'Unfreeze rows' : 'Freeze rows'}</button>
        {onFull && (
          <button type='button' onClick={onFull} className={iconBtn} title={full ? 'Exit full screen' : 'Full screen'}>
            {full ? <Minimize2 className='h-4 w-4' /> : <Maximize2 className='h-4 w-4' />}
          </button>
        )}
        <button type='button' onClick={() => setShowFx(s => !s)} className={`${iconBtn} ${showFx ? iconOn : ''}`} title='fx - show the clicked cell'>
          <span className='font-serif italic font-bold text-sky-700 dark:text-sky-300 text-sm'>fx</span>
        </button>
        {onExcel && (
          <button type='button' onClick={onExcel} disabled={exporting} className={iconBtn} title={excelTitle}>
            {exporting ? <Loader2 className='h-4 w-4 animate-spin' /> : <Download className='h-4 w-4' />}
          </button>
        )}
        <button type='button' onClick={() => setCollapsed(c => !c)} className={iconBtn} title={collapsed ? 'Show the whole toolbar' : 'Fold the toolbar to one row'}>
          {collapsed ? <ChevronDown className='h-4 w-4' /> : <ChevronUp className='h-4 w-4' />}
        </button>
      </div>
    </div>
  );

  /* ───────────────────────── row 2 ───────────────────────── */
  const grain = rowsBy?.grain || null;
  const sameList = (x, y) => x.length === y.length && x.every((k, i) => k === y[i]);
  const filterMode = !!grain && sameList(rowsBy?.value || [], grain);
  const lastGroup = useRef(null);
  const toFilterRows = () => { if (!grain || filterMode) return; lastGroup.current = rowsBy.value; rowsBy.onChange(grain); };
  const toGroupBy = () => {
    if (!filterMode) return;
    rowsBy.onChange(lastGroup.current && !sameList(lastGroup.current, grain) ? lastGroup.current : [levels[0].key]);
  };
  const hierPill = (side, label, Icon) => (
    <HierPill key={side} label={label} Icon={Icon}
      levels={sideLevels(side)} allLevels={levels}
      path={filterMode ? [] : (rowsBy.value || [])} min={rowsBy.min ?? 1}
      filters={rowsBy.filters || {}} onFilters={rowsBy.onFilters} loadValues={rowsBy.loadValues}
      onPath={(np) => rowsBy.onChange(np.length ? np : (grain || [levels[0].key]))} />
  );
  const row2 = (
    <div className='flex flex-wrap items-center gap-2'>
      {rowsBy && hasSide('store') && hierPill('store', 'Store', Store)}
      {rowsBy && hasSide('product') && hierPill('product', 'Product', Package)}
      {families.length > 1 && (
        <Pop width='w-48' button={(open, t) => (
          <button type='button' onClick={t} className={pill} title='Which family of columns to show'>
            Parameter: <b>{param === 'ALL' ? 'All' : param}</b> <ChevronDown className='h-3 w-3 text-slate-400' />
          </button>)}>
          {close => ['ALL', ...families.map(f => f.key)].map(k => (
            <button key={k} type='button' onClick={() => { pickParam(k); close(); }}
              className={`w-full text-left px-2 py-1.5 rounded hover:bg-slate-100 dark:hover:bg-slate-800 ${param === k ? 'font-semibold text-sky-700 dark:text-sky-300' : ''}`}>
              {k === 'ALL' ? 'All' : k} {k !== 'ALL' && <span className='text-slate-400'>({families.find(f => f.key === k).ids.length})</span>}
            </button>
          ))}
        </Pop>
      )}
      {(onSlicer || onFilters) && (
        <button type='button' onClick={onSlicer || onFilters} className={pill} title='Filter on any level'><Plus className='h-3 w-3' /> Slicer</button>
      )}
      {presets && (
        <button type='button' onClick={save} className={pill} title='Save this layout, view and formats as a preset (this browser)'><Plus className='h-3.5 w-3.5' /> Save preset</button>
      )}
      {(onRowsMode || grain) && (
        <div className='inline-flex items-center gap-3 px-1 text-xs'>
          <label className='inline-flex items-center gap-1.5 cursor-pointer' title='Every row matching the filters, at the report grain - not grouped'>
            <input type='radio' checked={onRowsMode ? rowsMode === 'filter' : filterMode} onChange={() => (onRowsMode ? onRowsMode('filter') : toFilterRows())} /> Filter rows
          </label>
          <label className={`inline-flex items-center gap-1.5 cursor-pointer ${(onRowsMode ? rowsMode !== 'filter' : !filterMode) ? 'text-sky-700 dark:text-sky-300 font-semibold' : ''}`} title='Rows grouped by the levels ticked in Store / Product (the drill path)'>
            <input type='radio' checked={onRowsMode ? rowsMode !== 'filter' : !filterMode} onChange={() => (onRowsMode ? onRowsMode('group') : toGroupBy())} /> Group by
          </label>
        </div>
      )}
      {onClearFilters && (
        <button type='button' onClick={onClearFilters} className='text-xs text-sky-700 dark:text-sky-400 hover:underline'>Clear all</button>
      )}
      <div className='ml-auto flex flex-wrap items-center gap-2'>
        {extra}
        {onUnit && (
          <>
            <span className='text-xs text-slate-500'>Values</span>
            <div className='inline-flex h-8 rounded-md border border-slate-200 dark:border-slate-700 overflow-hidden text-xs'>
              {opts.map(o => (
                <button key={o.key} type='button' onClick={() => onUnit(o.key)} title={o.title || o.label}
                  className={`px-2.5 ${unit === o.key ? segOn : segOff}`}>{o.label}</button>
              ))}
            </div>
          </>
        )}
        <span className='text-xs text-slate-500'>Totals</span>
        <Pop align='right' width='w-40' button={(open, t) => (
          <button type='button' onClick={t} className={pill}>{totalsLabel} <ChevronDown className='h-3 w-3' /></button>)}>
          {close => [['rows', 'As rows'], ['bold', 'Bold rows'], ['off', 'Hidden']].map(([k, l]) => (
            <button key={k} type='button' onClick={() => { setView({ totals: k }); close(); }}
              className={`w-full text-left px-2 py-1.5 rounded hover:bg-slate-100 dark:hover:bg-slate-800 ${view.totals === k ? 'font-semibold text-sky-700 dark:text-sky-300' : ''}`}>{l}</button>
          ))}
        </Pop>
      </div>
    </div>
  );

  /* ───────────────────────── row 3: drill path ───────────────────────── */
  const move = (i, d) => { const n = [...path]; const j = i + d; if (j < 0 || j >= n.length) return; [n[i], n[j]] = [n[j], n[i]]; setStage(n); };
  const remove = (k) => {
    if (path.length <= (rowsBy.min ?? 1)) return;
    const n = path.filter(x => x !== k);
    if (!stage) rowsBy.onChange(n); else setStage(n);
  };
  const left = levels.filter(l => !path.includes(l.key));
  const row3 = rowsBy && (
    <div className='flex flex-wrap items-center gap-1.5 text-xs'>
      <span className='text-slate-500 mr-1'>{rowsBy.label || 'Drill path'}</span>
      {!path.length && <span className='text-slate-400 italic'>no levels</span>}
      {path.map((k, i) => (
        <React.Fragment key={k}>
          {i > 0 && <ChevronRight className='h-3 w-3 text-slate-400' />}
          <span className='group inline-flex items-center gap-1 h-7 pl-2 pr-1 rounded-full border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900'>
            <span className='text-[10px] text-slate-400'>{i + 1}</span>
            <button type='button' title='Move left' onClick={() => move(i, -1)} disabled={i === 0} className='hidden group-hover:inline text-slate-400 disabled:opacity-30'><ChevronLeft className='h-3 w-3' /></button>
            <span className='font-semibold text-slate-800 dark:text-slate-100' title={k}>{nameOf[k] || k}</span>
            <button type='button' title='Move right' onClick={() => move(i, 1)} disabled={i === path.length - 1} className='hidden group-hover:inline text-slate-400 disabled:opacity-30'><ChevronRight className='h-3 w-3' /></button>
            <button type='button' title='Remove level' onClick={() => remove(k)} disabled={path.length <= (rowsBy.min ?? 1)} className='text-slate-400 disabled:opacity-30 hover:text-rose-500'><X className='h-3 w-3' /></button>
          </span>
        </React.Fragment>
      ))}
      {left.length > 0 && (
        <Pop width='w-56' button={(open, t) => (<button type='button' onClick={t} className='inline-flex items-center gap-1 h-7 px-2 rounded-full text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'><Plus className='h-3 w-3' /> Level</button>)}>
          {close => left.map(l => (
            <button key={l.key} type='button' onClick={() => { setStage([...path, l.key]); close(); }} className='w-full text-left px-2 py-1.5 rounded hover:bg-slate-100 dark:hover:bg-slate-800'>{l.label || l.key}</button>
          ))}
        </Pop>
      )}
      {presets && (
        <Pop width='w-64' button={(open, t) => (<button type='button' onClick={t} className='inline-flex items-center gap-1 h-7 px-2 rounded text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'><Columns3 className='h-3.5 w-3.5' /> Presets</button>)}>
          {close => [...(presets.builtin || []), ...mine].map(p => (
            <button key={p.name} type='button' onClick={() => { apply(p); close(); }}
              className={`w-full text-left px-2 py-1.5 rounded hover:bg-slate-100 dark:hover:bg-slate-800 ${current === p.name ? 'font-semibold text-sky-700 dark:text-sky-300' : ''}`}>{p.name}</button>
          ))}
        </Pop>
      )}
      <button type='button' onClick={commit} disabled={!dirty} title={dirty ? 'Apply the drill path' : 'The drill path on screen'}
        className={`inline-flex items-center gap-1.5 h-8 px-3 rounded-md text-xs font-semibold text-white ${dirty ? 'bg-sky-600 hover:bg-sky-700 animate-pulse' : 'bg-sky-600/90'} disabled:cursor-default`}>
        <Play className='h-3 w-3 fill-current' /> {rowsLabel}
      </button>
      {dirty && <button type='button' onClick={() => setStage(null)} className='text-[11px] text-slate-500 hover:underline'>cancel</button>}
      {current && <span className='ml-auto text-[11px] text-sky-700 dark:text-sky-400 font-medium'>{current}</span>}
    </div>
  );

  /* ───────────────────────── row 4: format bar ───────────────────────── */
  const dis = !sel;
  const colorInput = (title, Icon, val, onChange, bar) => (
    <label className={`${fb} relative cursor-pointer ${dis ? 'opacity-30 pointer-events-none' : ''}`} title={title}>
      <Icon className='h-4 w-4' />
      <span className='absolute bottom-0.5 left-1.5 right-1.5 h-0.5 rounded' style={{ background: val || bar }} />
      <input type='color' value={val || '#000000'} onChange={e => onChange(e.target.value)} className='absolute inset-0 opacity-0 cursor-pointer' disabled={dis} />
    </label>
  );
  const [ruleForm, setRuleForm] = useState({ op: 'neg', v1: '', v2: '', color: '#dc2626', fill: '' });
  const row4 = showFmt && (
    <div className='flex flex-wrap items-center gap-0.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-900/60 px-2 py-1'>
      <select value={fmtOf.font || ''} disabled={dis} onChange={e => setFmt({ font: e.target.value || undefined })}
        className='h-7 w-36 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs disabled:opacity-40'>
        {FONTS.map(([v, l]) => <option key={l} value={v}>{l}</option>)}
      </select>
      <select value={fmtOf.size || ''} disabled={dis} onChange={e => setFmt({ size: e.target.value ? Number(e.target.value) : undefined })}
        className='h-7 w-20 ml-1 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs disabled:opacity-40'>
        {SIZES.map(s => <option key={s} value={s}>{s || 'Size'}</option>)}
      </select>
      <button type='button' className={fb} title='Bigger text (whole grid)' onClick={() => setView(v => ({ fontScale: Math.min(6, v.fontScale + 1) }), true)}>A<sup>+</sup></button>
      <button type='button' className={fb} title='Smaller text (whole grid)' onClick={() => setView(v => ({ fontScale: Math.max(-3, v.fontScale - 1) }), true)}>A<sup>−</sup></button>
      {sep}
      <button type='button' className={`${fb} ${fmtOf.b ? 'bg-slate-200 dark:bg-slate-700' : ''}`} disabled={dis} title='Bold' onClick={() => setFmt({ b: !fmtOf.b })}><Bold className='h-4 w-4' /></button>
      <button type='button' className={`${fb} ${fmtOf.i ? 'bg-slate-200 dark:bg-slate-700' : ''}`} disabled={dis} title='Italic' onClick={() => setFmt({ i: !fmtOf.i })}><Italic className='h-4 w-4' /></button>
      <button type='button' className={`${fb} ${fmtOf.u ? 'bg-slate-200 dark:bg-slate-700' : ''}`} disabled={dis} title='Underline' onClick={() => setFmt({ u: !fmtOf.u })}><Underline className='h-4 w-4' /></button>
      {colorInput('Text colour', Baseline, fmtOf.color, c => setFmt({ color: c }), '#ef4444')}
      {colorInput('Fill colour', PaintBucket, fmtOf.fill, c => setFmt({ fill: c }), '#facc15')}
      <button type='button' className={`${fb} ${fmtOf.border ? 'bg-slate-200 dark:bg-slate-700' : ''}`} disabled={dis} title='Borders' onClick={() => setFmt({ border: !fmtOf.border })}><Grid3x3 className='h-4 w-4' /></button>
      {sep}
      <button type='button' className={`${fb} ${fmtOf.align === 'left' ? 'bg-slate-200 dark:bg-slate-700' : ''}`} disabled={dis} title='Align left' onClick={() => setFmt({ align: fmtOf.align === 'left' ? undefined : 'left' })}><AlignLeft className='h-4 w-4' /></button>
      <button type='button' className={`${fb} ${fmtOf.align === 'center' ? 'bg-slate-200 dark:bg-slate-700' : ''}`} disabled={dis} title='Centre' onClick={() => setFmt({ align: fmtOf.align === 'center' ? undefined : 'center' })}><AlignCenter className='h-4 w-4' /></button>
      <button type='button' className={`${fb} ${fmtOf.align === 'right' ? 'bg-slate-200 dark:bg-slate-700' : ''}`} disabled={dis} title='Align right' onClick={() => setFmt({ align: fmtOf.align === 'right' ? undefined : 'right' })}><AlignRight className='h-4 w-4' /></button>
      {sep}
      <Pop width='w-72' button={(open, t) => (
        <button type='button' onClick={t} disabled={dis} className={`${fb} gap-1 px-2`} title='Every format of the selected column'><Table2 className='h-4 w-4' /> Format Cells</button>)}>
        {() => (
          <div className='p-2 space-y-2'>
            <div className='font-semibold'>{sel?.head || `Column ${sel?.col}`}</div>
            <label className='flex items-center justify-between gap-2'>Number
              <select value={fmtOf.num || ''} onChange={e => setFmt({ num: e.target.value || undefined })} className='h-7 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900'>
                <option value=''>As the report</option><option value='num'>1,23,456.00</option><option value='pct'>Percent %</option><option value='plain'>Plain 123456</option>
              </select></label>
            <label className='flex items-center justify-between gap-2'>Unit
              <select value={fmtOf.unit || ''} onChange={e => setFmt({ unit: e.target.value || undefined })} className='h-7 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900'>
                <option value=''>As the report</option><option value='R'>₹</option><option value='L'>Lakh</option><option value='C'>Crore</option>
              </select></label>
            <label className='flex items-center justify-between gap-2'>Decimals
              <input type='number' min='0' max='6' value={fmtOf.dp ?? ''} onChange={e => setFmt({ dp: e.target.value === '' ? undefined : Number(e.target.value) })}
                className='h-7 w-16 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-1' /></label>
            <button type='button' className='text-rose-600 hover:underline' onClick={() => setView(v => { const f = { ...v.formats }; delete f[sel.col]; return { formats: f }; }, true)}>Clear this column's format</button>
          </div>
        )}
      </Pop>
      <select value={fmtOf.unit || ''} disabled={dis} onChange={e => setFmt({ unit: e.target.value || undefined })} title='₹ / Lakh / Crore for the selected column'
        className='h-7 w-20 mx-1 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs disabled:opacity-40'>
        <option value=''>₹/L/Cr</option><option value='R'>₹</option><option value='L'>Lakh</option><option value='C'>Cr</option>
      </select>
      <button type='button' className={fb} disabled={dis} title='Fewer decimals' onClick={() => setFmt({ dp: Math.max(0, (fmtOf.dp ?? 2) - 1) })}>.0←</button>
      <button type='button' className={fb} disabled={dis} title='More decimals' onClick={() => setFmt({ dp: Math.min(6, (fmtOf.dp ?? 0) + 1) })}>.00→</button>
      <Pop width='w-44' button={(open, t) => (<button type='button' onClick={t} disabled={dis} className={`${fb} px-1.5`} title='Number format'>123 <ChevronDown className='h-3 w-3' /></button>)}>
        {close => [['', 'As the report'], ['num', '1,23,456'], ['pct', 'Percent %'], ['plain', 'Plain 123456']].map(([k, l]) => (
          <button key={l} type='button' onClick={() => { setFmt({ num: k || undefined }); close(); }} className='w-full text-left px-2 py-1.5 rounded hover:bg-slate-100 dark:hover:bg-slate-800'>{l}</button>
        ))}
      </Pop>
      {sep}
      <Pop width='w-72' button={(open, t) => (<button type='button' onClick={t} disabled={dis} className={`${fb} gap-1 px-2`} title='Conditional colours on the selected column'><ListFilter className='h-4 w-4' /> Rules <ChevronDown className='h-3 w-3' /></button>)}>
        {() => (
          <div className='p-2 space-y-2'>
            <div className='font-semibold'>Rule on {sel?.head || `column ${sel?.col}`}</div>
            <select value={ruleForm.op} onChange={e => setRuleForm(f => ({ ...f, op: e.target.value }))} className='h-7 w-full rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900'>
              <option value='neg'>Negative numbers</option><option value='gt'>Greater than</option><option value='lt'>Less than</option>
              <option value='between'>Between</option><option value='eq'>Equal to</option>
            </select>
            {ruleForm.op !== 'neg' && (
              <div className='flex gap-2'>
                <input value={ruleForm.v1} onChange={e => setRuleForm(f => ({ ...f, v1: e.target.value }))} placeholder='value' className='h-7 w-full rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-1' />
                {ruleForm.op === 'between' && <input value={ruleForm.v2} onChange={e => setRuleForm(f => ({ ...f, v2: e.target.value }))} placeholder='to' className='h-7 w-full rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-1' />}
              </div>
            )}
            <div className='flex items-center gap-3'>
              <label className='flex items-center gap-1'>Text <input type='color' value={ruleForm.color || '#000000'} onChange={e => setRuleForm(f => ({ ...f, color: e.target.value }))} /></label>
              <label className='flex items-center gap-1'>Fill <input type='color' value={ruleForm.fill || '#ffffff'} onChange={e => setRuleForm(f => ({ ...f, fill: e.target.value }))} /></label>
            </div>
            <button type='button' className={`${btnCls} w-full justify-center`} onClick={() => setView(v => ({ rules: [...v.rules, { ...ruleForm, col: sel.col, head: sel.head }] }), true)}>Add rule</button>
            {view.rules.length > 0 && <div className='border-t border-slate-100 dark:border-slate-800 pt-1'>
              {view.rules.map((r, i) => (
                <div key={i} className='flex items-center gap-1 py-0.5'>
                  <span className='flex-1 truncate'>{r.head || `col ${r.col}`}: {r.op}{r.op !== 'neg' ? ` ${r.v1}${r.op === 'between' ? `-${r.v2}` : ''}` : ''}</span>
                  <button type='button' onClick={() => setView(v => ({ rules: v.rules.filter((_x, j) => j !== i) }), true)} className='text-slate-400 hover:text-rose-500'><X className='h-3 w-3' /></button>
                </div>
              ))}
            </div>}
          </div>
        )}
      </Pop>
      {sep}
      <button type='button' className={`${fb} gap-1 px-2`} disabled={dis} title='Group - fold the selected column away' onClick={() => setView(v => ({ grouped: [...new Set([...v.grouped, sel.col])] }), true)}><Group className='h-4 w-4' /> Group</button>
      <button type='button' className={`${fb} gap-1 px-2`} disabled={!view.grouped.length} title='Ungroup - show every folded column again' onClick={() => setView({ grouped: [] }, true)}><Ungroup className='h-4 w-4' /> Ungroup{view.grouped.length ? ` (${view.grouped.length})` : ''}</button>
      {sep}
      <button type='button' className={`${fb} ${brush ? 'bg-sky-100 dark:bg-sky-500/20' : ''}`} disabled={dis} title='Format painter - copy this column’s format, then click another column'
        onClick={() => { setBrush(brush ? null : { ...fmtOf }); if (!brush) toast('Click the column to paint', { id: 'brush' }); }}><Paintbrush className='h-4 w-4' /></button>
      <button type='button' className={fb} disabled={dis} title='Highlight the column (yellow)' onClick={() => setFmt({ fill: fmtOf.fill ? undefined : '#fef08a' })}><Highlighter className='h-4 w-4' /></button>
      <button type='button' className={`${fb} ${view.rowNums ? 'bg-slate-200 dark:bg-slate-700' : ''}`} title='Row numbers' onClick={() => setView({ rowNums: !view.rowNums })}><Hash className='h-4 w-4' /></button>
      <button type='button' className={fb} title='Undo' onClick={undo}><Undo2 className='h-4 w-4' /></button>
      <span className='ml-2 text-[11px] text-slate-500 truncate'>
        {sel ? <>Column <b>{sel.head || sel.col}</b> selected</> : 'Click a column in the grid to format it'}
      </span>
      <button type='button' className='ml-auto text-[11px] text-rose-600 hover:underline' onClick={() => setView({ formats: {}, rules: [], grouped: [], fontScale: 0 }, true)}>Clear formats</button>
    </div>
  );

  const fxBar = showFx && (
    <div className='flex items-center gap-2 h-8 px-2 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-xs'>
      <span className='font-serif italic font-bold text-sky-700 dark:text-sky-300'>fx</span>
      <span className='px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-800 font-semibold max-w-[260px] truncate'>{sel ? (sel.head || `Column ${sel.col}`) : '—'}</span>
      <span className='flex-1 truncate tabular-nums'>{sel ? sel.text : 'Click a cell'}</span>
    </div>
  );

  return (
    <div className='space-y-2'>
      {row1}
      {!collapsed && (
        <>
          <div className='border-t border-slate-100 dark:border-slate-800 pt-2'>{row2}</div>
          {rowsBy && <div className='border-t border-slate-100 dark:border-slate-800 pt-2'>{row3}</div>}
          {row4}
          {fxBar}
        </>
      )}
    </div>
  );
}

/* ── Store / Product hierarchy pill, as V2Pulse's (stmj-explorer.js pillBtn) ─────────────────────────────
   "Store: rows by Zone › Store ↓". The box: on the left the LEVELS top-down, indented, each with a tick box
   (ticked = shown as rows; nothing ticked in either pill = Filter rows) and the count of values picked; on the
   right the picked level's values - search, (Select all), tick list - narrowed by the picks on the levels above
   it, and Clear <level> · Clear all. No OK button: every tick applies by itself 0.7 s after the last click, and
   whatever is pending applies when the box closes. */
function HierPill({ label, Icon, levels, allLevels, path, min, filters, onFilters, loadValues, onPath }) {
  const [open, setOpen] = useState(false);
  const [pend, setPend] = useState({});
  const [ticks, setTicks] = useState([]);
  const [act, setAct] = useState(null);
  const [vals, setVals] = useState(null);
  const [q, setQ] = useState('');
  const box = useRef(null);
  const due = useRef(null);
  const latest = useRef({});
  const mine = useCallback((k) => levels.some(l => l.key === k), [levels]);
  const nm = (k) => (allLevels.find(l => l.key === k)?.label || k);

  const summary = () => {
    const parts = levels.filter(l => (filters[l.key] || []).length)
      .map(l => { const v = filters[l.key]; return v.length === 1 ? v[0] : `${v.length} ${(l.label || l.key).toLowerCase()}`; });
    const rows = path.filter(mine);
    const g = rows.length ? `rows by ${rows.map(nm).join(' › ')}` : '';
    return [parts.join(' › '), g].filter(Boolean).join(' · ') || 'All';
  };

  const doApply = useCallback(() => {
    clearTimeout(due.current); due.current = null;
    const { pend: pd, ticks: tk } = latest.current;
    if (!pd) return;
    if (onFilters) {
      const nf = { ...filters };
      levels.forEach(l => { if ((pd[l.key] || []).length) nf[l.key] = pd[l.key]; else delete nf[l.key]; });
      if (JSON.stringify(nf) !== JSON.stringify(filters)) onFilters(nf);
    }
    const ordered = levels.map(l => l.key).filter(k => tk.includes(k));
    const combined = [...path.filter(k => !mine(k)), ...ordered];
    const isStore = (k) => sideOf(allLevels.find(l => l.key === k) || { key: k }) === 'store';
    const next = [...combined.filter(isStore), ...combined.filter(k => !isStore(k))];
    if (JSON.stringify(next) !== JSON.stringify(path) && (next.length >= min || !next.length)) onPath(next);
  }, [filters, levels, path, mine, allLevels, min, onFilters, onPath]);
  const soon = () => { clearTimeout(due.current); due.current = setTimeout(doApply, 700); };

  const openBox = () => {
    const p0 = {}; levels.forEach(l => { p0[l.key] = [...(filters[l.key] || [])]; });
    const t0 = path.filter(mine);
    setPend(p0); setTicks(t0); latest.current = { pend: p0, ticks: t0 };
    setAct(levels.find(l => (p0[l.key] || []).length) || levels.find(l => t0.includes(l.key)) || levels[0]);
    setQ(''); setOpen(true);
  };
  const close = useCallback(() => { if (due.current) doApply(); setOpen(false); }, [doApply]);
  useEffect(() => {
    if (!open) return undefined;
    const h = (e) => { if (box.current && !box.current.contains(e.target)) close(); };
    const k = (e) => { if (e.key === 'Escape') close(); };
    document.addEventListener('mousedown', h); document.addEventListener('keydown', k);
    return () => { document.removeEventListener('mousedown', h); document.removeEventListener('keydown', k); };
  }, [open, close]);

  const setPick = (key, v) => {
    const idx = levels.findIndex(l => l.key === key);
    const np = { ...pend, [key]: v };
    levels.slice(idx + 1).forEach(l => { np[l.key] = []; });   // the levels below start over, as V2Pulse
    setPend(np); latest.current = { ...latest.current, pend: np }; soon();
  };
  const toggleTick = (key, on) => {
    const nt = on ? [...ticks, key] : ticks.filter(k => k !== key);
    setTicks(nt); latest.current = { ...latest.current, ticks: nt }; soon();
  };

  // the values of the active level, narrowed by the picks above it and every filter outside this pill
  useEffect(() => {
    if (!open || !act) return undefined;
    if (!loadValues) { setVals([]); return undefined; }
    let gone = false;
    const idx = levels.findIndex(l => l.key === act.key);
    const scope = {};
    Object.entries(filters).forEach(([k, v]) => { if (!mine(k) && v?.length) scope[k] = v; });
    levels.slice(0, idx).forEach(l => { if ((pend[l.key] || []).length) scope[l.key] = pend[l.key]; });
    setVals(null);
    Promise.resolve(loadValues(act.key, scope)).then(list => {
      if (gone) return;
      setVals((list || []).map(x => (typeof x === 'object' && x !== null
        ? { value: String(x.value ?? ''), label: x.label ?? String(x.value ?? '') }
        : { value: String(x ?? ''), label: x === '' || x == null ? '(blank)' : String(x) })));
    }, e => { if (!gone) { setVals([]); toast.error(e?.response?.data?.detail || e?.message || 'Could not load values'); } });
    return () => { gone = true; };
  }, [open, act, loadValues]); // eslint-disable-line react-hooks/exhaustive-deps

  const t = q.trim().toLowerCase();
  const shown = (vals || []).filter(v => !t || v.label.toLowerCase().includes(t) || v.value.toLowerCase().includes(t));
  const picked = new Set(act ? (pend[act.key] || []) : []);
  const every = shown.length > 0 && shown.every(v => picked.has(v.value));
  const actIdx = act ? levels.findIndex(l => l.key === act.key) : 0;
  const above = levels.slice(0, actIdx).filter(l => (pend[l.key] || []).length).map(l => l.label || l.key);
  const on = path.some(mine) || levels.some(l => (filters[l.key] || []).length);
  const actName = (act?.label || act?.key || '').toLowerCase();

  return (
    <div className='relative' ref={box}>
      <button type='button' onClick={() => (open ? close() : openBox())}
        className={`inline-flex items-center gap-1.5 h-8 px-2.5 rounded-md border text-xs ${on ? 'border-sky-400 bg-sky-50/70 dark:bg-sky-500/10' : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900'} text-slate-700 dark:text-slate-200 hover:bg-sky-50`}
        title={levels.map(l => `${l.label || l.key}: ${(filters[l.key] || []).join(', ') || 'All'}`).join('\n')}>
        <Icon className='h-3.5 w-3.5 text-slate-400' /> {label}: <b className='text-sky-700 dark:text-sky-300 font-semibold max-w-[300px] truncate'>{summary()}</b>
        <span className='text-slate-400'>↓</span>
      </button>
      {open && (
        <div className='absolute z-50 mt-1 left-0 w-[560px] max-w-[90vw] rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-xl flex text-xs text-slate-700 dark:text-slate-200'>
          <div className='w-52 shrink-0 border-r border-slate-100 dark:border-slate-800 py-1 max-h-80 overflow-auto'>
            <div className='px-2 py-1 text-[10px] uppercase tracking-wide text-slate-400'>Levels</div>
            {levels.map((l, i) => {
              const n = (pend[l.key] || []).length; const rw = ticks.includes(l.key);
              return (
                <div key={l.key} className={`flex items-center gap-1 pr-2 ${act?.key === l.key ? 'bg-sky-50 dark:bg-sky-500/15' : ''}`} style={{ paddingLeft: 6 + i * 10 }}>
                  <input type='checkbox' checked={rw} title={`Show ${l.label || l.key} as rows`} onChange={e => toggleTick(l.key, e.target.checked)} />
                  <button type='button' onClick={() => { setAct(l); setQ(''); }}
                    className={`flex-1 text-left py-1 truncate ${act?.key === l.key ? 'font-semibold' : ''} ${rw || act?.key === l.key ? 'text-sky-700 dark:text-sky-300' : ''}`}>{l.label || l.key}</button>
                  {n > 0 && <span className='h-4 min-w-4 px-1 grid place-items-center rounded-full bg-sky-600 text-white text-[9px]'>{n}</span>}
                </div>
              );
            })}
            <div className='px-2 pt-2 text-[10px] text-slate-400 leading-snug'>Tick = show as rows (Group by). Nothing ticked in Store or Product = Filter rows.</div>
          </div>
          <div className='flex-1 min-w-0 p-2 flex flex-col gap-1.5'>
            <input type='search' autoFocus value={q} onChange={e => setQ(e.target.value)} placeholder={`Find ${actName}`}
              className='h-7 w-full px-2 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900' />
            <div className='h-56 overflow-auto'>
              {!loadValues && <div className='text-slate-400 p-1'>Value filters for this report are under Filters. Tick the levels on the left to group the rows.</div>}
              {loadValues && vals === null && <div className='text-slate-400 p-1 inline-flex items-center gap-1'><Loader2 className='h-3 w-3 animate-spin' /> Loading…</div>}
              {loadValues && vals && shown.length > 1 && (
                <label className='flex items-center gap-2 px-1 py-0.5 font-semibold cursor-pointer'>
                  <input type='checkbox' checked={every} onChange={e => setPick(act.key, e.target.checked
                    ? [...new Set([...(pend[act.key] || []), ...shown.map(v => v.value)])]
                    : (pend[act.key] || []).filter(v => !shown.some(x => x.value === v)))} />
                  {t ? '(Select all search results)' : '(Select all)'}
                </label>
              )}
              {loadValues && vals && shown.slice(0, 500).map(v => (
                <label key={v.value} className='flex items-center gap-2 px-1 py-0.5 rounded hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer' title={v.label}>
                  <input type='checkbox' checked={picked.has(v.value)}
                    onChange={e => setPick(act.key, e.target.checked ? [...(pend[act.key] || []), v.value] : (pend[act.key] || []).filter(x => x !== v.value))} />
                  <span className='truncate'>{v.label}</span>
                </label>
              ))}
              {loadValues && vals && !shown.length && <div className='text-slate-400 p-1'>Nothing here for the picks made.</div>}
            </div>
            <div className='text-[10px] text-slate-400 min-h-[12px]'>
              {above.length ? `Only values that go with the ${above.join(' / ')} picked. ` : ''}{shown.length > 500 ? 'First 500 shown - search for others.' : ''}
            </div>
            <div className='flex items-center border-t border-slate-100 dark:border-slate-800 pt-1.5'>
              <button type='button' className='text-sky-700 dark:text-sky-400 hover:underline' onClick={() => act && setPick(act.key, [])}>Clear {actName}</button>
              <span className='flex-1' />
              <button type='button' className='text-sky-700 dark:text-sky-400 hover:underline' onClick={() => {
                const np = {}; levels.forEach(l => { np[l.key] = []; });
                setPend(np); setTicks([]); latest.current = { pend: np, ticks: [] }; soon();
              }}>Clear all</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * The Rows by / Drill path chips on their own (kept for pages that place them separately).
 */
export function RowsByChips({ levels, value, onChange, min = 1, label = 'Rows by', right, disabled = false }) {
  const nameOf = Object.fromEntries((levels || []).map(l => [l.key, l.label || l.key]));
  const move = (i, d) => { const n = [...value]; const j = i + d; if (j < 0 || j >= n.length) return; [n[i], n[j]] = [n[j], n[i]]; onChange(n); };
  const left = (levels || []).filter(l => !value.includes(l.key));
  return (
    <div className='flex flex-wrap items-center gap-1.5 text-xs'>
      <span className='text-slate-500 mr-1'>{label}</span>
      {!value.length && <span className='text-slate-400 italic'>no levels</span>}
      {value.map((k, i) => (
        <React.Fragment key={k}>
          {i > 0 && <ChevronRight className='h-3 w-3 text-slate-400' />}
          <span className='inline-flex items-center gap-1 h-7 pl-1.5 pr-1 rounded-full border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900'>
            <span className='text-[10px] text-slate-400 w-3 text-center'>{i + 1}</span>
            <button type='button' title='Move left' onClick={() => move(i, -1)} disabled={disabled || i === 0} className='text-slate-400 disabled:opacity-30 hover:text-slate-700'><ChevronLeft className='h-3 w-3' /></button>
            <span className='font-semibold text-slate-800 dark:text-slate-100' title={k}>{nameOf[k] || k}</span>
            <button type='button' title='Move right' onClick={() => move(i, 1)} disabled={disabled || i === value.length - 1} className='text-slate-400 disabled:opacity-30 hover:text-slate-700'><ChevronRight className='h-3 w-3' /></button>
            <button type='button' title='Remove level' onClick={() => onChange(value.filter(x => x !== k))} disabled={disabled || value.length <= min} className='text-slate-400 disabled:opacity-30 hover:text-rose-500'><X className='h-3 w-3' /></button>
          </span>
        </React.Fragment>
      ))}
      {!disabled && left.length > 0 && (
        <Pop width='w-56' button={(open, t) => (<button type='button' onClick={t} className='inline-flex items-center gap-1 h-7 px-2 rounded-full text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'><Plus className='h-3 w-3' /> Level</button>)}>
          {close => left.map(l => (
            <button key={l.key} type='button' onClick={() => { onChange([...value, l.key]); close(); }} className='w-full text-left px-2 py-1.5 rounded hover:bg-slate-100 dark:hover:bg-slate-800'>{l.label || l.key}</button>
          ))}
        </Pop>
      )}
      {right && <span className='ml-auto text-[11px] text-sky-700 dark:text-sky-400 font-medium'>{right}</span>}
    </div>
  );
}

/* Full screen: the page's report area as a fixed overlay. */
export function fullCls(full) {
  return full ? 'fixed inset-0 z-50 p-3 bg-slate-50 dark:bg-slate-950 overflow-auto' : '';
}

