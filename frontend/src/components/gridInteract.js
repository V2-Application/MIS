/* ============================================================================
   gridInteract — the V2Pulse explorer's heading and cell handling, on ANY report
   grid under ReportToolbar (user, 02-Dec-2026: "column double click edit column
   name ... check thoroughly and develop here").

   Headings (keyed by their ORIGINAL text, so a key survives sorting, paging and
   other columns coming and going):
     • double-click            rename (Enter = save, Esc = cancel, empty = the report's own name)
     • drag the right edge     resize · double-click the edge = fit to content again
     • right-click             Rename… · Remove column · Freeze columns up to here / Unfreeze ·
                               Fit width · Format this column · Reset all widths
   Cells:
     • right-click             Slice everything by <level> = <value> (when the column is a
                               Store / Product level of the report) · Copy value · Format this column
   Freezing: the first N columns stay put while the grid scrolls sideways; the
   heading rows (each at its own height) and the TOTAL / SUB TOTAL rows under them
   stay put while it scrolls down.

   Everything is kept in the toolbar's VIEW (saved per report and in presets):
     names {key: label}, widths {key: px}, removed [keys], frozenN.
   A heading's single click (the page's sort) waits 0.26 s so a double-click can
   rename without sorting twice.
   ========================================================================== */

const ICON_TEXT = /^[\s▲▼↑↓⇅·•]*$/;
// a heading's LABEL may itself be a button (MIS Reports sort on it); only icons, inputs and our own UI are skipped
const SKIP = 'svg, input, select, textarea, [data-rt-ui]';

/* The heading's label text nodes (not the sort arrows, menu buttons or icons inside it). */
function labelNodes(th) {
  const out = [];
  const w = document.createTreeWalker(th, NodeFilter.SHOW_TEXT);
  for (let n = w.nextNode(); n; n = w.nextNode()) {
    if (n.parentElement && n.parentElement.closest(SKIP) && th.contains(n.parentElement.closest(SKIP))) continue;
    if (ICON_TEXT.test(n.nodeValue)) continue;
    out.push(n);
  }
  return out;
}

const STATE = new WeakMap();   // th -> {nodes, orig, out, key}

/* Heading rows: a matrix that honours rowSpan / colSpan, so every heading knows its first and last column
   and whether it reaches the bottom heading row (a LEAF heading: one data column under it). */
export function tagHead(table) {
  const all = [...(table.tHead?.rows || [])];
  // a TOTAL strip kept inside <thead> (the PO pages) is a data row, not a heading row
  all.filter(r => r.hasAttribute('data-rt-total')).forEach(tr => {
    let i = 0;
    [...tr.cells].forEach(td => { set(td, 'data-rt-c0', i + 1); i += td.colSpan || 1; set(td, 'data-rt-col', i); unset(td, 'data-rt-leaf'); });
  });
  const rows = all.filter(r => !r.hasAttribute('data-rt-total'));
  const taken = [];
  rows.forEach((tr, r) => {
    let c = 0;
    [...tr.cells].forEach(th => {
      while (taken[r]?.[c]) c += 1;
      const cs = th.colSpan || 1; const rs = th.rowSpan || 1;
      for (let i = 0; i < rs; i += 1) for (let j = 0; j < cs; j += 1) { (taken[r + i] = taken[r + i] || [])[c + j] = 1; }
      const c0 = c + 1; const c1 = c + cs;
      set(th, 'data-rt-c0', c0); set(th, 'data-rt-col', c1); set(th, 'data-rt-hrow', r);
      if (r + rs >= rows.length && cs === 1) set(th, 'data-rt-leaf', ''); else unset(th, 'data-rt-leaf');
      c += cs;
    });
  });
  return rows.length;
}
export function tagBody(table) {
  [...table.tBodies].forEach(tb => [...tb.rows].forEach(tr => {
    let i = 0;
    [...tr.cells].forEach(td => { set(td, 'data-rt-c0', i + 1); i += td.colSpan || 1; set(td, 'data-rt-col', i); });
  }));
}
function set(el, a, v) { const s = String(v); if (el.getAttribute(a) !== s) el.setAttribute(a, s); }
function unset(el, a) { if (el.hasAttribute(a)) el.removeAttribute(a); }

/* Rename headings in place; returns {key -> leaf column} for the leaf headings. */
function nameHeads(table, names) {
  const keyCol = {};
  table.querySelectorAll('thead th').forEach(th => {
    const nodes = labelNodes(th);
    const vals = nodes.map(n => n.nodeValue);
    const st = STATE.get(th);
    const ours = st && st.out && nodes.length === st.nodes.length && nodes.every((n, i) => n === st.nodes[i]) && vals.every((v, i) => v === st.out[i]);
    const orig = ours ? st.orig : vals;
    const key = orig.map(s => s.trim()).filter(Boolean).join(' ');
    const want = key ? names[key] : null;
    if (want) {
      const out = nodes.map((n, i) => (i === 0 ? want : ''));
      nodes.forEach((n, i) => { if (n.nodeValue !== out[i]) n.nodeValue = out[i]; });
      STATE.set(th, { nodes, orig, out, key });
      th.title = `${want}  (report name: ${key})`;
      set(th, 'data-rt-renamed', '');
    } else {
      if (ours) nodes.forEach((n, i) => { if (n.nodeValue !== orig[i]) n.nodeValue = orig[i]; });
      STATE.set(th, { nodes, orig, out: null, key });
      unset(th, 'data-rt-renamed');
    }
    if (key) set(th, 'data-rt-key', key);
    if (key && th.hasAttribute('data-rt-leaf')) keyCol[key] = Number(th.getAttribute('data-rt-col'));
  });
  return keyCol;
}

export function headKeyOf(th) { return STATE.get(th)?.key || th.getAttribute('data-rt-key') || th.textContent.trim(); }

/* The column-dependent CSS that needs the grid on screen: removed columns, widths, frozen columns
   (left offsets measured), heading rows at their own heights, the TOTAL rows under them. */
export function layoutPass(root, v, id) {
  const tables = [...root.querySelectorAll('table')];
  const g = `[data-rt-grid="${id}"]`;
  const css = [];
  tables.forEach((table) => {
    if (!table.tHead) { tagBody(table); return; }
    tagHead(table); tagBody(table);
    const keyCol = nameHeads(table, v.names || {});
    // removed
    (v.removed || []).forEach(k => {
      const c = keyCol[k]; if (!c) return;
      css.push(`${g} th[data-rt-leaf][data-rt-col="${c}"], ${g} tbody td[data-rt-c0="${c}"][data-rt-col="${c}"] { display: none !important; }`);
    });
    // widths
    Object.entries(v.widths || {}).forEach(([k, w]) => {
      const c = keyCol[k]; if (!c || !w) return;
      css.push(`${g} th[data-rt-leaf][data-rt-col="${c}"] { width: ${w}px !important; min-width: ${w}px !important; max-width: ${w}px !important; overflow: hidden; }`
        + `${g} tbody td[data-rt-c0="${c}"][data-rt-col="${c}"] { max-width: ${w}px !important; min-width: ${w}px !important; overflow: hidden; text-overflow: ellipsis; white-space: nowrap !important; }`);
    });
    // heading rows: each sticky at its own height (row 2 under row 1, ...)
    const hrows = [...table.tHead.rows].filter(r => !r.hasAttribute('data-rt-total'));
    let top = 0;
    const tops = hrows.map(r => { const at = top; top += r.getBoundingClientRect().height; return at; });
    if (v.freeze) {
      tops.forEach((tp, r) => css.push(`${g} thead th[data-rt-hrow="${r}"] { position: sticky !important; top: ${Math.round(tp)}px !important; z-index: 6 !important; }`));
      // the TOTAL / SUB TOTAL rows at the top of the body stay under the headings
      let tt = top;
      const lead = [];
      for (const tr of table.tBodies[0]?.rows || []) { if (!tr.hasAttribute('data-rt-total')) break; lead.push(tr); }
      lead.forEach((tr, i) => {
        set(tr, 'data-rt-totpos', i);
        css.push(`${g} tbody tr[data-rt-totpos="${i}"] > td { position: sticky !important; top: ${Math.round(tt)}px !important; z-index: 4 !important; }`);
        tt += tr.getBoundingClientRect().height;
      });
    }
    // frozen columns: measured from the leaf headings
    const n = Number(v.frozenN) || 0;
    if (n > 0) {
      const leaf = {};
      table.querySelectorAll('thead th[data-rt-leaf]').forEach(th => { leaf[Number(th.getAttribute('data-rt-col'))] = th; });
      let left = 0;
      for (let c = 1; c <= n; c += 1) {
        const th = leaf[c];
        const w = th && th.offsetParent !== null ? th.getBoundingClientRect().width : 0;
        css.push(`${g} tbody td[data-rt-c0="${c}"] { position: sticky !important; left: ${Math.round(left)}px; z-index: 3; background-color: var(--rt-cell, #fff); }`
          + `${g} thead th[data-rt-c0="${c}"] { position: sticky !important; left: ${Math.round(left)}px; z-index: 8 !important; }`);
        if (c === n) css.push(`${g} tbody td[data-rt-col="${c}"], ${g} thead th[data-rt-leaf][data-rt-col="${c}"] { box-shadow: inset -2px 0 0 #2563eb !important; }`);
        left += w;
      }
      css.push(`${g} tbody tr[data-rt-total] > td[data-rt-c0] { background-color: var(--rt-tot) ; }`);
    }
  });
  return css.join('\n');
}

/* ── small DOM UI: a menu and an inline editor, both outside React ── */
function closeAll() { document.querySelectorAll('[data-rt-pop]').forEach(e => e.remove()); }

export function popMenu(x, y, items) {
  closeAll();
  const m = document.createElement('div');
  m.setAttribute('data-rt-pop', '');
  m.setAttribute('data-rt-ui', '');
  m.className = 'fixed z-[100] min-w-[220px] max-w-[360px] rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-xl py-1 text-slate-700 dark:text-slate-200';
  items.filter(Boolean).forEach(it => {
    if (it === '-') { const s = document.createElement('div'); s.className = 'my-1 border-t border-slate-100 dark:border-slate-800'; m.appendChild(s); return; }
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'block w-full text-left px-3 py-1 hover:bg-sky-50 dark:hover:bg-slate-800 disabled:opacity-40';
    b.textContent = it.label;
    if (it.disabled) b.disabled = true;
    b.addEventListener('click', (e) => { e.stopPropagation(); closeAll(); it.fn(); });
    m.appendChild(b);
  });
  document.body.appendChild(m);
  const r = m.getBoundingClientRect();
  m.style.left = `${Math.min(x, window.innerWidth - r.width - 8)}px`;
  m.style.top = `${Math.min(y, window.innerHeight - r.height - 8)}px`;
  const off = (e) => { if (!m.contains(e.target)) { m.remove(); document.removeEventListener('mousedown', off, true); document.removeEventListener('keydown', esc, true); } };
  const esc = (e) => { if (e.key === 'Escape') { m.remove(); document.removeEventListener('mousedown', off, true); document.removeEventListener('keydown', esc, true); } };
  setTimeout(() => { document.addEventListener('mousedown', off, true); document.addEventListener('keydown', esc, true); }, 0);
}

export function inlineEdit(th, value, placeholder, onDone) {
  closeAll();
  const r = th.getBoundingClientRect();
  // a TEXTAREA, as V2Pulse: Enter = save · Alt+Enter (either Alt) / Shift+Enter / Ctrl+Enter = new line · Esc = cancel
  const inp = document.createElement('textarea');
  inp.setAttribute('data-rt-pop', ''); inp.setAttribute('data-rt-ui', '');
  inp.value = value; inp.placeholder = placeholder; inp.rows = Math.max(1, String(value).split('\n').length);
  inp.title = `Enter = save · Alt+Enter / Shift+Enter / Ctrl+Enter = new line · Esc = cancel · empty = the report's own name (${placeholder})`;
  inp.className = 'fixed z-[100] px-1 py-0.5 rounded border-2 border-sky-500 bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-lg font-bold resize-none leading-tight text-center';
  Object.assign(inp.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${Math.max(130, r.width)}px`, minHeight: `${Math.max(24, r.height)}px` });
  const grow = () => { inp.style.height = 'auto'; inp.style.height = `${Math.max(24, inp.scrollHeight + 4)}px`; };
  let done = false;
  const finish = (save) => { if (done) return; done = true; inp.remove(); if (save) onDone(inp.value.replace(/\s+$/g, '').replace(/^\s+/g, '')); };
  inp.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Escape') { e.preventDefault(); finish(false); return; }
    if (e.key !== 'Enter') return;
    e.preventDefault();
    if (e.altKey || e.shiftKey || e.ctrlKey || e.metaKey) {
      const { selectionStart: a0, selectionEnd: b0, value: v } = inp;
      inp.value = `${v.slice(0, a0)}\n${v.slice(b0)}`;
      inp.selectionStart = inp.selectionEnd = a0 + 1;
      grow();
      return;
    }
    finish(true);
  });
  inp.addEventListener('input', grow);
  inp.addEventListener('blur', () => finish(true));
  ['click', 'mousedown', 'dblclick'].forEach(ev => inp.addEventListener(ev, e => e.stopPropagation()));
  document.body.appendChild(inp);
  grow(); inp.focus(); inp.select();
}

/* Wire the heading / cell interactions on `root`. ctx() returns the latest
   {view, setView, levels, filters, onFilters, selectCol}. */
export function attachInteractions(root, ctx) {
  const EDGE = 6;
  let pending = null; let drag = null; let swallow = false;
  const interactive = (el) => {
    if (!el.closest) return false;
    if (el.closest('a, input, select, textarea, svg, [data-rt-ui]')) return true;
    const b = el.closest('button, [role="button"]');
    return !!b && !b.textContent.replace(/[\s▲▼↑↓⇅·•]/g, '');   // icon-only button (a filter menu): leave it alone
  };
  const leafTh = (el) => { const th = el.closest && el.closest('th'); return th && root.contains(th) ? th : null; };
  const nearEdge = (th, x) => { const r = th.getBoundingClientRect(); return r.right - x <= EDGE && r.right - x >= -2; };
  const save = (patch) => ctx().setView(v => patch(v), true);

  const renameTh = (th) => {
    const key = headKeyOf(th); if (!key) return;
    const cur = (ctx().view.names || {})[key] || key;
    inlineEdit(th, cur, key, (val) => save(v => {
      const names = { ...(v.names || {}) };
      if (!val || val === key) delete names[key]; else names[key] = val;
      return { names };
    }));
  };
  const fitTh = (th) => { const key = headKeyOf(th); save(v => { const w = { ...(v.widths || {}) }; delete w[key]; return { widths: w }; }); };

  // single click on a heading waits, so a double-click renames without sorting twice
  const clickCap = (e) => {
    if (e.rtPass) return;
    if (swallow) { swallow = false; e.stopPropagation(); e.preventDefault(); return; }
    const th = leafTh(e.target);
    if (!th || interactive(e.target)) return;
    e.stopPropagation(); e.preventDefault();
    clearTimeout(pending);
    if (e.detail >= 2) return;
    const target = e.target; const { clientX, clientY } = e;
    pending = setTimeout(() => {
      const ev = new MouseEvent('click', { bubbles: true, cancelable: true, view: window, detail: 1, clientX, clientY });
      ev.rtPass = true;
      target.dispatchEvent(ev);
    }, 260);
  };
  const dbl = (e) => {
    const th = leafTh(e.target);
    if (!th || interactive(e.target)) return;
    e.stopPropagation(); e.preventDefault(); clearTimeout(pending);
    if (nearEdge(th, e.clientX)) fitTh(th); else renameTh(th);
  };
  const move = (e) => {
    if (drag) return;
    const th = leafTh(e.target);
    root.style.cursor = th && th.hasAttribute('data-rt-leaf') && nearEdge(th, e.clientX) ? 'col-resize' : '';
  };
  const down = (e) => {
    if (e.button !== 0) return;
    const th = leafTh(e.target);
    if (!th || !th.hasAttribute('data-rt-leaf') || !nearEdge(th, e.clientX)) return;
    e.preventDefault(); e.stopPropagation();
    const w0 = th.getBoundingClientRect().width;
    drag = { th, x0: e.clientX, w0, key: headKeyOf(th), w: w0 };
    const mm = (ev) => {
      drag.w = Math.max(28, Math.round(drag.w0 + ev.clientX - drag.x0));
      Object.assign(drag.th.style, { width: `${drag.w}px`, minWidth: `${drag.w}px`, maxWidth: `${drag.w}px` });
    };
    const mu = () => {
      document.removeEventListener('mousemove', mm); document.removeEventListener('mouseup', mu);
      const { th: t, key, w } = drag; drag = null; swallow = true; setTimeout(() => { swallow = false; }, 300);
      Object.assign(t.style, { width: '', minWidth: '', maxWidth: '' });
      if (key && Math.abs(w - w0) > 2) save(v => ({ widths: { ...(v.widths || {}), [key]: w } }));
    };
    document.addEventListener('mousemove', mm); document.addEventListener('mouseup', mu);
  };
  const menu = (e) => {
    const cell = e.target.closest && e.target.closest('td, th');
    if (!cell || !root.contains(cell) || interactive(e.target)) return;
    e.preventDefault();
    const c = ctx();
    const table = cell.closest('table');
    const col = Number(cell.getAttribute('data-rt-col')) || 0;
    if (cell.tagName === 'TH') {
      const key = headKeyOf(cell);
      const leaf = cell.hasAttribute('data-rt-leaf');
      const fz = Number(c.view.frozenN) || 0;
      popMenu(e.clientX, e.clientY, [
        { label: `Rename “${(c.view.names || {})[key] || key}”…`, fn: () => renameTh(cell) },
        (c.view.names || {})[key] ? { label: `Back to the report's name (${key})`, fn: () => save(v => { const n = { ...v.names }; delete n[key]; return { names: n }; }) } : null,
        leaf ? { label: 'Remove this column (Columns › Bring back removed columns)', fn: () => save(v => ({ removed: [...new Set([...(v.removed || []), key])] })) } : null,
        '-',
        leaf ? { label: `Freeze columns up to “${(c.view.names || {})[key] || key}”`, fn: () => save(() => ({ frozenN: col })) } : null,
        fz ? { label: `Unfreeze columns (${fz} frozen)`, fn: () => save(() => ({ frozenN: 0 })) } : null,
        leaf ? { label: 'Fit width to content', fn: () => fitTh(cell) } : null,
        { label: 'Reset every column width', fn: () => save(() => ({ widths: {} })) },
        leaf && c.selectCol ? '-' : null,
        leaf && c.selectCol ? { label: 'Format this column…', fn: () => c.selectCol(col, (c.view.names || {})[key] || key) } : null,
      ]);
      return;
    }
    // a value cell
    const text = cell.textContent.trim();
    const leafTh2 = table?.querySelector(`thead th[data-rt-leaf][data-rt-col="${col}"]`);
    const key = leafTh2 ? headKeyOf(leafTh2) : '';
    const norm = (s) => String(s || '').trim().toUpperCase().replace(/[\s_-]+/g, '');
    const lv = (c.levels || []).find(l => [l.key, l.label, l.head].some(x => x && norm(x) === norm(key)));
    // a cell showing a NAME carries "code · name" in its tooltip (Festival Split's store): filter on the code
    const tip = (cell.getAttribute('title') || '').match(/^(.+?) · /);
    const val = tip ? tip[1].trim() : text;
    const items = [];
    if (lv && c.onFilters && text && text !== '—' && text !== '·' && cell.colSpan === 1) {
      items.push({ label: `Slice everything by ${lv.label || lv.key} = ${text}`, fn: () => c.onFilters({ ...(c.filters || {}), [lv.key]: [val] }) });
      const cur = (c.filters || {})[lv.key] || [];
      if (cur.length && !cur.includes(val)) items.push({ label: `Add ${text} to the ${lv.label || lv.key} filter`, fn: () => c.onFilters({ ...(c.filters || {}), [lv.key]: [...cur, val] }) });
      if (cur.length) items.push({ label: `Clear the ${lv.label || lv.key} filter`, fn: () => { const f = { ...(c.filters || {}) }; delete f[lv.key]; c.onFilters(f); } });
      items.push('-');
    }
    items.push({ label: `Copy “${text.slice(0, 40)}”`, fn: () => { try { navigator.clipboard.writeText(text); } catch { /* no clipboard */ } } });
    if (c.selectCol && col) items.push({ label: 'Format this column…', fn: () => c.selectCol(col, (c.view.names || {})[key] || key) });
    popMenu(e.clientX, e.clientY, items);
  };

  root.addEventListener('click', clickCap, true);
  root.addEventListener('dblclick', dbl, true);
  root.addEventListener('mousemove', move);
  root.addEventListener('mousedown', down, true);
  root.addEventListener('contextmenu', menu);
  return () => {
    clearTimeout(pending);
    root.removeEventListener('click', clickCap, true);
    root.removeEventListener('dblclick', dbl, true);
    root.removeEventListener('mousemove', move);
    root.removeEventListener('mousedown', down, true);
    root.removeEventListener('contextmenu', menu);
    root.style.cursor = '';
  };
}
