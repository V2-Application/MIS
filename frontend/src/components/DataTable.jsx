import { compareVals } from '../lib/compareVals';
import React, { useState, useEffect, useRef, useMemo } from 'react';
import { ChevronLeft, ChevronRight, SlidersHorizontal, ListFilter, X, GripVertical, ChevronUp, ChevronDown, ArrowDownAZ, ArrowUpAZ, Inbox, Pin, Info } from 'lucide-react';
import { createPortal } from 'react-dom';
import { getTablePrefs, saveTablePrefs } from '../services/api';
import { OrderedPicker } from './MonthRefPivot';
import ColumnAlgoTip from './ColumnAlgoTip';

/* ─────────────────────────────────────────────
   Loading placeholder that keeps the table's shape.
   A shaped skeleton reads as "the data is arriving"
   where a bare "Loading…" reads as "nothing here",
   and it stops the panel collapsing then snapping
   back to full height once rows land.
──────────────────────────────────────────────*/
function TableSkeleton({ fill, cols = 6, rows = 8, label }) {
  return (
    <div className={fill ? 'flex-1 overflow-hidden' : ''} role="status" aria-live="polite">
      <span className="sr-only">{label}</span>
      <div className="px-2 pt-2">
        <div className="flex gap-2 pb-2 border-b border-line">
          {Array.from({ length: cols }).map((_, i) => (
            <div key={i} className="skeleton h-3 flex-1 rounded" />
          ))}
        </div>
        {Array.from({ length: rows }).map((_, r) => (
          <div key={r} className="flex gap-2 py-[7px] border-b border-line/60">
            {Array.from({ length: cols }).map((_, c) => (
              <div
                key={c}
                className="skeleton h-2.5 flex-1 rounded"
                style={{ opacity: Math.max(0.25, 1 - r * 0.1) }}
              />
            ))}
          </div>
        ))}
      </div>
      <div className="pt-3 text-center text-[11px] text-content-muted">{label}</div>
    </div>
  );
}

/* compareVals moved to lib/compareVals.js - see that file's header. */

/* ─────────────────────────────────────────────
   Excel-style column filter dropdown
   Fixed-position so it is never clipped by
   an overflow-auto scroll container.
──────────────────────────────────────────────*/
const MONTH_LABEL = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// Exported so grids that are NOT a DataTable (the Fixture Core virtualized grid) get the same
// header filter instead of growing a second one.
/* How many ticked values may travel in ONE server-mode column filter.
   MEASURED, not guessed: the filter goes out as a `filters=` QUERY STRING, and
   Month Ref Data's 1,109 categories encode to a 28 KB request line against
   Node's 16 KB header limit — the server answers 431 and the page, seeing a
   failed request, paints "No data found". So an over-long selection is REFUSED
   HERE, with a message, instead of being sent and silently reading as "this
   filter matches nothing". 300 values is ~7.5 KB, well inside the limit. */
const MAX_SERVER_FILTER_VALUES = 300;

/* valueLabel (optional): how a value reads in the list, e.g. '2025-12-01' -> 'Dec-25',
   so the filter shows what the column shows. The search matches the label too. */
export function ColFilterDropdown({ colKey, colLabel, anchorRect, allData, colFilters, setColFilters, onClose, onSort, sort, fetchColumnValues, filterKind, valueLabel }) {
  const lbl = v => (valueLabel && v !== '' ? String(valueLabel(v)) : v);
  const ref = useRef(null);
  const [search, setSearch] = useState('');
  const serverMode = !!fetchColumnValues;
  const isDate = filterKind === 'date';
  const [expanded, setExpanded] = useState(() => new Set());
  const toggleExpand = k =>
    setExpanded(prev => { const n = new Set(prev); n.has(k) ? n.delete(k) : n.add(k); return n; });

  /* ── client value source (distinct values from loaded rows) ── */
  const clientVals = useMemo(() => {
    if (serverMode) return [];
    const s = new Set(allData.map(r => String(r[colKey] ?? '')));
    return [...s].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  }, [allData, colKey, serverMode]);

  /* ── server value source (distinct values from the API, debounced on search) ── */
  const [serverVals, setServerVals]   = useState([]);
  const [capped, setCapped]           = useState(false);
  const [loadingVals, setLoadingVals] = useState(serverMode);
  /* The unsearched list, when it came back whole (not capped): a search inside it is
     answered here, as you type, instead of a server round trip per keystroke. Only a
     capped list (more values than the server sends) still searches on the server. */
  const fullList = useRef(null);
  useEffect(() => {
    if (!serverMode) return;
    if (search && fullList.current) {
      const q = search.toLowerCase();
      setServerVals(fullList.current.filter(v => v.toLowerCase().includes(q) || lbl(v).toLowerCase().includes(q)));
      setCapped(false);
      setLoadingVals(false);
      return undefined;
    }
    let alive = true;
    setLoadingVals(true);
    const t = setTimeout(() => {
      fetchColumnValues(colKey, search)
        .then(res => {
          if (!alive) return;
          const vals = res?.values || [];
          if (!search && !res?.capped) fullList.current = vals;
          setServerVals(vals); setCapped(!!res?.capped);
        })
        .catch(() => { if (alive) { setServerVals([]); setCapped(false); } })
        .finally(() => { if (alive) setLoadingVals(false); });
    }, search ? 250 : 0);   // opening: at once; typing (capped list only): debounced
    return () => { alive = false; clearTimeout(t); };
  }, [serverMode, colKey, search]); // eslint-disable-line react-hooks/exhaustive-deps

  const existing = colFilters[colKey] ? [...colFilters[colKey]] : null;

  const [localSel, setLocalSel] = useState(() =>
    serverMode ? new Set(existing || [])
               : (existing ? new Set(existing) : new Set(clientVals))
  );

  /* server: once values first load and no filter is applied yet, seed selection
     (small list → all checked / uncheck to exclude; capped huge list → none → pick to include) */
  const seeded = useRef(!!existing || !serverMode);
  useEffect(() => {
    if (!serverMode || seeded.current || loadingVals) return;
    setLocalSel(new Set(capped ? [] : serverVals));
    seeded.current = true;
  }, [serverMode, loadingVals, capped, serverVals]); // eslint-disable-line react-hooks/exhaustive-deps

  /* ── A TICK SURVIVES THE NEXT SEARCH ──────────────────────────────────────
     Search m_jean, tick M_JEANS, search bath, tick HF_BATH_TOWEL, press OK — and only
     HF_BATH_TOWEL came out filtered. `apply` sent the values ticked AMONG THE CURRENT
     SEARCH RESULTS, so every earlier pick fell out together with the search that found
     it. It sent that because the list OPENS with everything ticked: sending the whole
     selection would have sent all 1,109 categories sitting behind the search box, a
     28 KB request line that dies at 431 and reads on the page as "no records".

     The two are separated instead of traded off. The FIRST search clears the opening
     everything-ticked SEED — nothing in it was chosen by anyone — and from then on
     `localSel` holds PICKS ONLY and accumulates across as many searches as it takes.
     `touched` tells the two apart: once a box has been ticked by hand the selection is
     the planner's, and no search may clear it. */
  const touched = useRef(false);
  useEffect(() => {
    if (!serverMode || !search || touched.current || existing) return;
    seeded.current = true;     // ...so the values now loading are not ticked either
    setLocalSel(new Set());
  }, [serverMode, search]);    // eslint-disable-line react-hooks/exhaustive-deps

  const allVals = serverMode ? serverVals : clientVals;
  const shown = serverMode
    ? serverVals  // server already filtered by `search`
    : (search ? clientVals.filter(v => v.toLowerCase().includes(search.toLowerCase()) || lbl(v).toLowerCase().includes(search.toLowerCase())) : clientVals);

  const allShownSel  = shown.length > 0 && shown.every(v => localSel.has(v));
  const someShownSel = shown.some(v => localSel.has(v));

  const toggleVal = v => {
    setTooMany(0);
    touched.current = true;
    setLocalSel(prev => { const n = new Set(prev); n.has(v) ? n.delete(v) : n.add(v); return n; });
  };

  const toggleAll = () => {
    setTooMany(0);
    touched.current = true;
    return setLocalSel(prev => {
      const n = new Set(prev);
      allShownSel ? shown.forEach(v => n.delete(v)) : shown.forEach(v => n.add(v));
      return n;
    });
  };

  /* ── date column → Excel-style Year ▸ Month ▸ Day tree ──
     Values arrive as 'YYYY-MM-DD'; group them for a collapsible checkbox tree. */
  const dateGroups = useMemo(() => {
    if (!isDate) return null;
    const years = {}; // year → { month → [full values] }
    const blanks = [];
    for (const v of shown) {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
      if (!m) { blanks.push(v); continue; }
      const [, y, mo] = m;
      (years[y] ||= {});
      (years[y][mo] ||= []);
      years[y][mo].push(v);
    }
    return { years, blanks };
  }, [isDate, shown]);

  const selCount   = arr => arr.reduce((n, v) => n + (localSel.has(v) ? 1 : 0), 0);
  const setMany    = (arr, on) => {
    touched.current = true;
    setLocalSel(prev => { const n = new Set(prev); arr.forEach(v => (on ? n.add(v) : n.delete(v))); return n; });
  };

  const [tooMany, setTooMany] = useState(0);   // >0 = the last OK was refused, with this count

  const apply = () => {
    if (serverMode) {
      /* EVERYTHING TICKED, not just what the CURRENT search found — the opening
         all-ticked seed having been cleared by the first search, so this is picks only.
         See the `touched` note above for why it cannot be the whole list.

         WITH A SEARCH TYPED AND NOTHING TICKED, the matches themselves are the filter.
         "Search m_jeans, press OK" is a gesture people use and it worked before this;
         answering it by clearing the filter — which is what an empty selection means
         otherwise — would read as the search having been ignored. */
      const sel = localSel.size ? [...localSel] : (search ? [...shown] : []);
      const isAll = !capped && !search && shown.length > 0 && shown.every(v => localSel.has(v));
      if (sel.length === 0 || isAll) {
        setColFilters(prev => { const n = { ...prev }; delete n[colKey]; return n; });
      } else if (sel.length > MAX_SERVER_FILTER_VALUES) {
        // Refuse, and say so. A request this long comes back 431 and the grid
        // would show an empty result that looks like real data.
        setTooMany(sel.length);
        return;
      } else {
        setColFilters(prev => ({ ...prev, [colKey]: new Set(sel) }));
      }
    } else if (localSel.size === 0 || localSel.size >= allVals.length) {
      setColFilters(prev => { const n = { ...prev }; delete n[colKey]; return n; });
    } else {
      setColFilters(prev => ({ ...prev, [colKey]: new Set(localSel) }));
    }
    onClose();
  };

  const clearFilter = () => {
    setColFilters(prev => { const n = { ...prev }; delete n[colKey]; return n; });
    onClose();
  };

  useEffect(() => {
    const onKey = e => e.key === 'Escape' && onClose();
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  useEffect(() => {
    const id = setTimeout(() => {
      const onDown = e => { if (ref.current && !ref.current.contains(e.target)) onClose(); };
      document.addEventListener('mousedown', onDown);
      return () => document.removeEventListener('mousedown', onDown);
    }, 80);
    return () => clearTimeout(id);
  }, [onClose]);

  const dropW = 210;
  let left = anchorRect.left;
  if (left + dropW > window.innerWidth - 8) left = window.innerWidth - dropW - 8;
  if (left < 8) left = 8;

  /* Vertical fit — the footer (Clear / Cancel / OK) must stay on screen. Opening at
     anchorRect.bottom unconditionally pushed OK below the viewport for any header low on the
     page, and because the popup is position:fixed the page cannot be scrolled to reach it: the
     only way to press OK was to zoom the browser out. So cap the popup to the room actually
     available, and flip it above the header when there is more room up there. The value list
     (not the footer) absorbs the difference — see the flex rules on it below. */
  
  const GAP = 3, EDGE = 8, WANT = 240;
  const spaceBelow = window.innerHeight - anchorRect.bottom - GAP - EDGE;
  const spaceAbove = anchorRect.top - GAP - EDGE;
  const flipUp     = spaceBelow < WANT && spaceAbove > spaceBelow;
  const vPos = flipUp
    ? { bottom: Math.max(EDGE, window.innerHeight - anchorRect.top + GAP), maxHeight: Math.max(160, spaceAbove) }
    : { top: anchorRect.bottom + GAP, maxHeight: Math.max(160, spaceBelow) };

  return (
    <div
      ref={ref}
      style={{ position: 'fixed', left, width: dropW, zIndex: 9999, ...vPos }}
      className="bg-white border border-gray-200 rounded-lg shadow-2xl flex flex-col text-[11px] overflow-hidden"
    >
      <div className="shrink-0 flex items-center justify-between px-2.5 py-1.5 bg-gray-50 border-b border-gray-200">
        <span className="font-semibold text-gray-700 text-[11px]">Filter: {colLabel}</span>
        <button onClick={onClose} className="text-gray-400 hover:text-gray-600"><X size={12} /></button>
      </div>

      {onSort && (
        <div className="shrink-0 flex border-b border-gray-100">
          <button
            onClick={() => { onSort(colKey, 'asc'); onClose(); }}
            className={`flex-1 flex items-center justify-center gap-1 px-2 py-1.5 text-[11px] hover:bg-blue-50 transition
              ${sort && sort.key === colKey && sort.dir === 'asc' ? 'text-blue-700 font-semibold bg-blue-50' : 'text-gray-600'}`}
          >
            <ArrowDownAZ size={12} /> Sort A→Z
          </button>
          <div className="w-px bg-gray-100" />
          <button
            onClick={() => { onSort(colKey, 'desc'); onClose(); }}
            className={`flex-1 flex items-center justify-center gap-1 px-2 py-1.5 text-[11px] hover:bg-blue-50 transition
              ${sort && sort.key === colKey && sort.dir === 'desc' ? 'text-blue-700 font-semibold bg-blue-50' : 'text-gray-600'}`}
          >
            <ArrowUpAZ size={12} /> Sort Z→A
          </button>
        </div>
      )}

      <div className="shrink-0 px-2 py-1.5 border-b border-gray-100">
        <input
          autoFocus
          value={search}
          onChange={e => { setTooMany(0); setSearch(e.target.value); }}
          placeholder={capped ? 'Search all values…' : 'Search…'}
          className="w-full border border-gray-200 rounded px-2 py-1 text-[11px] focus:outline-none focus:ring-1 focus:ring-blue-400"
        />
      </div>

      {capped && (
        <p className="px-3 py-1 text-[10px] text-amber-700 bg-amber-50 border-b border-amber-100">
          Showing first {allVals.length} values — type to search.
        </p>
      )}

      <label className="shrink-0 flex items-center gap-2 px-3 py-1 bg-gray-50/60 border-b border-gray-100 cursor-pointer hover:bg-gray-100">
        <input
          type="checkbox"
          checked={allShownSel}
          ref={el => { if (el) el.indeterminate = !allShownSel && someShownSel; }}
          onChange={toggleAll}
          className="accent-blue-600 w-3 h-3 shrink-0"
        />
        <span className="font-medium text-gray-700">
          {search ? `Select all matches (${shown.length})` : `Select All (${shown.length})`}
        </span>
      </label>

      <div className="overflow-y-auto" style={{ flex: '1 1 auto', minHeight: 0, maxHeight: 200 }}>
        {loadingVals
          ? <p className="text-center text-gray-400 py-3 text-[10px]">Loading values…</p>
          : shown.length === 0
          ? <p className="text-center text-gray-400 py-3 text-[10px]">No values match</p>
          : isDate
          ? (
            <>
              {Object.keys(dateGroups.years).sort().map(y => {
                const yDays = Object.values(dateGroups.years[y]).flat();
                const ySel  = selCount(yDays);
                const yKey  = `y:${y}`;
                const yOpen = expanded.has(yKey);
                return (
                  <div key={y}>
                    <div className="flex items-center gap-1 px-2 py-0.5 hover:bg-blue-50">
                      <button onClick={() => toggleExpand(yKey)} className="text-gray-400 hover:text-gray-600 shrink-0">
                        {yOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                      </button>
                      <input
                        type="checkbox"
                        checked={yDays.length > 0 && ySel === yDays.length}
                        ref={el => { if (el) el.indeterminate = ySel > 0 && ySel < yDays.length; }}
                        onChange={() => setMany(yDays, !(ySel === yDays.length))}
                        className="accent-blue-600 w-3 h-3 shrink-0"
                      />
                      <span className="text-gray-700 font-medium cursor-pointer" onClick={() => toggleExpand(yKey)}>{y}</span>
                    </div>
                    {yOpen && Object.keys(dateGroups.years[y]).sort().map(mo => {
                      const mDays = dateGroups.years[y][mo];
                      const mSel  = selCount(mDays);
                      const mKey  = `m:${y}-${mo}`;
                      const mOpen = expanded.has(mKey);
                      return (
                        <div key={mo}>
                          <div className="flex items-center gap-1 pl-6 pr-2 py-0.5 hover:bg-blue-50">
                            <button onClick={() => toggleExpand(mKey)} className="text-gray-400 hover:text-gray-600 shrink-0">
                              {mOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                            </button>
                            <input
                              type="checkbox"
                              checked={mDays.length > 0 && mSel === mDays.length}
                              ref={el => { if (el) el.indeterminate = mSel > 0 && mSel < mDays.length; }}
                              onChange={() => setMany(mDays, !(mSel === mDays.length))}
                              className="accent-blue-600 w-3 h-3 shrink-0"
                            />
                            <span className="text-gray-700 cursor-pointer" onClick={() => toggleExpand(mKey)}>
                              {MONTH_LABEL[Number(mo) - 1] || mo}
                            </span>
                          </div>
                          {mOpen && mDays.slice().sort().map(v => (
                            <label key={v} className="flex items-center gap-2 pl-12 pr-3 py-0.5 hover:bg-blue-50 cursor-pointer">
                              <input
                                type="checkbox"
                                checked={localSel.has(v)}
                                onChange={() => toggleVal(v)}
                                className="accent-blue-600 w-3 h-3 shrink-0"
                              />
                              <span className="text-gray-700">{v.slice(8, 10)}</span>
                            </label>
                          ))}
                        </div>
                      );
                    })}
                  </div>
                );
              })}
              {dateGroups.blanks.map(val => (
                <label key={val || '__blank'} className="flex items-center gap-2 px-3 py-0.5 hover:bg-blue-50 cursor-pointer">
                  <input type="checkbox" checked={localSel.has(val)} onChange={() => toggleVal(val)} className="accent-blue-600 w-3 h-3 shrink-0" />
                  <span className="truncate text-gray-700" title={val}>
                    {val === '' ? <span className="italic text-gray-400">(blank)</span> : val}
                  </span>
                </label>
              ))}
            </>
          )
          : shown.map(val => (
            <label key={val} className="flex items-center gap-2 px-3 py-0.5 hover:bg-blue-50 cursor-pointer">
              <input
                type="checkbox"
                checked={localSel.has(val)}
                onChange={() => toggleVal(val)}
                className="accent-blue-600 w-3 h-3 shrink-0"
              />
              <span className="truncate text-gray-700" title={val}>
                {val === '' ? <span className="italic text-gray-400">(blank)</span> : lbl(val)}
              </span>
            </label>
          ))
        }
      </div>

      {tooMany > 0 && (
        <p className="shrink-0 px-3 py-1 text-[10px] text-amber-800 bg-amber-50 border-t border-amber-100">
          {tooMany.toLocaleString('en-IN')} values selected — that is too many to filter on at once
          (max {MAX_SERVER_FILTER_VALUES}). Search for what you want and tick that instead.
        </p>
      )}

      <div className="shrink-0 flex items-center justify-between gap-2 px-2.5 py-1.5 border-t border-gray-100 bg-gray-50">
        <button onClick={clearFilter} className="text-[11px] text-red-500 hover:text-red-700 hover:underline">
          Clear
        </button>
        {/* Picks made under an EARLIER search are not on screen — the list shows this
            search's results. Without a count, a planner who ticked four categories over
            four searches has no way to tell the earlier three are still in hand. */}
        {serverMode && localSel.size > 0 && (touched.current || existing) && (
          <span className="text-[10px] text-gray-500 tabular-nums" title="Ticked in this filter, across every search you have typed">
            {localSel.size} selected
          </span>
        )}
        <div className="flex gap-1.5">
          <button onClick={onClose}
            className="px-2.5 py-0.5 text-[11px] border border-gray-200 rounded text-gray-600 hover:bg-gray-100">
            Cancel
          </button>
          <button onClick={apply}
            className="px-2.5 py-0.5 text-[11px] bg-blue-600 text-white rounded hover:bg-blue-700 font-medium">
            OK
          </button>
        </div>
      </div>
    </div>
  );
}

/* Merge a saved column order with the columns a page declares TODAY.

   Saved positions win for columns the user has already seen, stale keys are
   dropped, and a column added since the prefs were saved is inserted WHERE THE
   PAGE DECLARES IT — immediately after the nearest preceding column that
   survived — instead of being appended to the far right.

   Appending was the old behaviour, and it is wrong in a specific, quiet way:
   the page author puts a new column next to the one it belongs with (Segment /
   Division / Sub Division after Store, 2026-09-10), and every user with saved
   prefs — which is everyone who has ever resized or dragged a column on that
   page — saw it land at the end of the row instead, looking like the author's
   placement had simply been ignored. Only users with NO saved prefs saw it in
   the right place, which is what makes the bug hard to reproduce.

   Consecutive new columns keep their declared order: once Segment is placed,
   it is the anchor Division looks for, and so on.

   NOT exported: a non-component export from a .jsx file breaks Fast Refresh and
   makes every save reload every open tab. */
// shared views already put on a grid this session: a grid that remounts (regroup,
// view switch) keeps the viewer's own changes instead of snapping back to the view
//  

const APPLIED_SHARED = new Set();

function mergeColOrder(saved, declared) {
  const declaredSet = new Set(declared);
  const out = saved.filter(k => declaredSet.has(k));
  const present = new Set(out);

  declared.forEach((key, i) => {
    if (present.has(key)) return;
    // nearest DECLARED predecessor that is already placed → insert just after it
    let at = -1;
    for (let j = i - 1; j >= 0 && at === -1; j--) at = out.indexOf(declared[j]);
    if (at !== -1) { out.splice(at + 1, 0, key); present.add(key); return; }
    // none: fall back to the nearest declared successor, else the end
    let before = -1;
    for (let j = i + 1; j < declared.length && before === -1; j++) before = out.indexOf(declared[j]);
    if (before === -1) out.push(key); else out.splice(before, 0, key);
    present.add(key);
  });
  return out;
}

/* Group header band colours, by the order a group first appears (light fills, readable text). */
const BAND_TONES = [
  'bg-slate-100 text-slate-600', 'bg-indigo-100 text-indigo-800', 'bg-rose-100 text-rose-800',
  'bg-sky-100 text-sky-800', 'bg-emerald-100 text-emerald-800', 'bg-amber-100 text-amber-800',
  'bg-violet-100 text-violet-800', 'bg-teal-100 text-teal-800',
];

/* ─────────────────────────────────────────────
   DataTable — with column resize, drag-to-reorder,
   and per-user DB prefs persistence.

   Props:
     columns      [{key, label, render?, sticky?, width?, headerClassName?, headerTitle?}]
                  headerTitle replaces the hover text on the header label — used
                  to put a column's ALGORITHM on the column itself. The "click to
                  sort" hint is appended to it rather than dropped, so a column
                  that explains itself does not stop advertising that it sorts.
     data         row[]
     total        number (for pagination label)
     page         number
     limit        number
     onPageChange fn(page)
     onSearch     fn(searchString)   (optional — hides search bar if omitted)
     loading      bool
     fill         bool (flex-1 fill-height mode)
     emptyIcon    ReactNode          (optional empty-state icon)
     emptyText    string             (optional empty-state message)
     fetchAll     fn() → Promise<row[]>  (optional — enables client-side filter)
     pageId       string             (optional — enables prefs persistence per page)

   Pinned columns: every header has a pin, and so does each row of the Columns
   menu. Pin any set of columns and ONLY those freeze — they move to the left
   edge (in their current relative order, since sticky columns must sit side by
   side) and stay in view while the grid scrolls sideways; the header row is
   always frozen. Unpinning puts a column back where it was. Kept per viewer in
   localStorage under the pageId (USER_TABLE_PREFS has fixed columns and this is
   a display convenience, not data).

   Server-side mode (opt-in — leave all of these undefined for the default
   client-side behavior used by existing pages):
     serverSide        bool                       (parent drives sort & filter on the server)
     sort              {key, dir} | null          (controlled)
     onSortChange      fn(nextSort|null)
     colFilters        { [colKey]: string[] }     (controlled; arrays, not Sets)
     onFiltersChange   fn(nextColFilters)
     fetchColumnValues fn(colKey, search) → Promise<{values:string[], capped:bool}>
     columnFilterable  fn(colKey) → bool|'sort'   (default true; false hides sort+filter on a column;
                                                   'sort' keeps click-to-sort but hides the filter)

   Group header band (optional):
     keepGroupsTogether bool                      with groupHeader: each col.group is kept one block, in
                                                   the declared order (a stale saved order cannot split it).
     groupHeader       bool                       an extra header row above the names: neighbouring
                                                   visible columns with the same `group` merge into one
                                                   cell carrying the group name (Excel-style merged
                                                   header). Rebuilt from the render order, so hiding,
                                                   reordering and pinning keep it right; a pinned or
                                                   sticky column gets a cell of its own so it can stay
                                                   frozen.

   Header totals (optional):
     defaultPinned     string[]                    columns frozen at the left on first visit (the
                                                   viewer's own pins, once set, win).
     bandClass         fn(run, index) → className  colour of a group-header band (default: the
                                                   rotating BAND_TONES).
     Per column (all optional): algo { what, formula, steps[], note, src, tone } shows a
     hover card on the header (components/ColumnAlgoTip.jsx) instead of the plain title. align 'left'|'right' (default centre); cellClassName
     string | fn(value, row) added to each body cell.

     columnPicker      'list' (default) | 'ordered'   'ordered' = Purchase Plan's Columns dialog: search
                                                   and tick on the left (by col.group), the picked
                                                   columns numbered on the right in grid order, drag
                                                   or ↑/↓ to move; Apply shows those, hides the rest.

     layoutRef         ref                        set to () => { order, hidden, widths, pinned } (Save view)
     sharedLayout      { key, layout }            an admin-saved layout, applied once per key

     headerTotals      { [colKey]: number }       shown under the column label (formatted with the
                                                   column's render); the parent computes them over
                                                   the same filtered scope the rows come from.
──────────────────────────────────────────────*/
export default function DataTable({
  columns, data, total, page, limit,
  onPageChange, onSearch,
  loading, fill,
  emptyIcon, emptyText,
  fetchAll,
  pageId,
  onVisibleColumnsChange,
  serverSide,
  sort: sortProp, onSortChange,
  colFilters: colFiltersProp, onFiltersChange,
  fetchColumnValues, columnFilterable,
  headerTotals,
  footerTotals,       // also show headerTotals as a sticky footer row
  groupHeader,
  keepGroupsTogether = false,
  columnPicker = 'list',
  defaultPinned = null,
  bandClass = null,
  layoutRef = null,
  sharedLayout = null,
  /* Opt-in, cleaner header (the Contribution % uploaders, 19-Nov-2026): labels in
     normal case, the pin / drag / filter icons only while the pointer is over the
     header (an active pin, filter or sort stays visible), and a column moves only
     when dragged by its ⋮⋮ grip, not from anywhere on the header. Off by default,
     so every other grid is unchanged. */
  quietHeader = false,
  /* false: no funnel icon in the headers — the page filters from its own bar instead
     (the Contribution % uploaders). Sorting by clicking a header still works. */
  headerFilters = true,
  /* Columns that are ALWAYS pinned at the left, in this order; the viewer cannot
     unpin them and no other column is pinned (the Contribution % uploaders: the key
     columns stay in view while the months scroll). null = the usual pin controls. */
  lockedPins = null,
  /* false: no second header row (pin / drag / filter icons). Click-to-sort, its
     arrow (moved next to the label) and resize-by-edge still work. */
  iconRow = true,
}) {
  // quietHeader: the column whose grip is held down; only that header is draggable.
  const [dragArmed, setDragArmed] = useState(null);
  const [searchVal, setSearchVal] = useState('');
  const totalPages = limit ? Math.ceil(total / limit) : 0;

  /* ── default width per column ── */
  const getDefaultWidth = col => col.width || Math.max(70, col.label.length * 8 + 16);

  /* ── column visibility — start from per-column `defaultHidden` flags
     (prefs loaded from the DB later override this) ── */
  const [hiddenCols, setHiddenCols] = useState(
    () => new Set(columns.filter(c => c.defaultHidden).map(c => c.key))
  );
  const [colMenuOpen, setColMenuOpen] = useState(false);
  /* Columns picker: columns with a `group` list under a group row - its tick shows / hides the
     whole group, the arrow opens it to pick single columns (19-Oct-2026) */
  const [openGroups, setOpenGroups] = useState(() => new Set());
  const [colQ, setColQ] = useState('');
  const colMenuRef = useRef(null);

  /* ── column order ── */
  const [colOrder, setColOrder] = useState(() => columns.map(c => c.key));

  /* ── column widths ── */
  const [colWidths, setColWidths] = useState(() =>
    Object.fromEntries(columns.map(c => [c.key, getDefaultWidth(c)]))
  );
  const resizingRef = useRef(null);

  /* ── pinned columns: the set of keys the viewer froze ── */
  const pinStoreKey = pageId ? `dt-pins:${pageId}` : null;
  const [pinned, setPinned] = useState(() => {
    if (!pinStoreKey) return new Set();
    try {
      const raw = localStorage.getItem(pinStoreKey);
      if (raw == null && defaultPinned?.length) return new Set(defaultPinned);
      const v = JSON.parse(raw || '[]');
      return new Set(Array.isArray(v) ? v : []);
    } catch { return new Set(); }
  });
  useEffect(() => {
    if (!pinStoreKey) return;
    try {
      // With defaultPinned, "unpinned everything" is remembered as [] — otherwise the
      // defaults would come back on the next visit.
      if (pinned.size || defaultPinned?.length) localStorage.setItem(pinStoreKey, JSON.stringify([...pinned]));
      else localStorage.removeItem(pinStoreKey);
    } catch { /* storage blocked — the pins just are not remembered */ }
  }, [pinned, pinStoreKey]);
  const togglePin = key => setPinned(prev => {
    const n = new Set(prev); n.has(key) ? n.delete(key) : n.add(key); return n;
  });

  /* ── drag reorder ── */
  const [dragCol, setDragCol]         = useState(null);
  const [dragOverCol, setDragOverCol] = useState(null);

  /* ── prefs persistence ── */
  const prefsReady = useRef(!pageId); // true immediately when no pageId
  const [prefsLoaded, setPrefsLoaded] = useState(!pageId);
  const saveTimer  = useRef(null);
  // Live ref to the current columns so async callbacks (prefs load) reconcile against
  // the up-to-date column set, not the (possibly empty) mount-time snapshot. Without this,
  // a prefs-load that resolves after a remount-with-no-data-yet wipes colOrder to [] → the
  // "Columns" badge reads 0 until a full page refresh.
  const columnsRef = useRef(columns);
  columnsRef.current = columns;

  /* ── column filters & sort (internal state used in client mode) ── */
  const [colFiltersState, setColFiltersState] = useState({});
  /* header hover card for a column with `algo` (components/ColumnAlgoTip.jsx) */
  const [algoTip, setAlgoTip] = useState(null);   // { col, rect }
  const algoTimer = useRef(null);
  const showAlgo = (col, el) => {
    clearTimeout(algoTimer.current);
    algoTimer.current = setTimeout(() => setAlgoTip({ col, rect: el.getBoundingClientRect() }), 180);
  };
  const hideAlgo = () => { clearTimeout(algoTimer.current); setAlgoTip(null); };
  useEffect(() => () => clearTimeout(algoTimer.current), []);
  const [filterAnchor, setFilterAnchor]       = useState(null);
  const [sortState, setSortState]             = useState(null);

  /* effective values — server mode is controlled by the parent */
  const colFilters = serverSide ? (colFiltersProp || {}) : colFiltersState;
  const sort       = serverSide ? (sortProp || null)     : sortState;

  /* commit helpers route writes to the parent (server) or local state (client).
     ColFilterDropdown's updaters produce Set-valued objects; normalize to arrays for the parent. */
  const commitColFilters = updater => {
    if (serverSide) {
      const next = typeof updater === 'function' ? updater(colFilters) : updater;
      const norm = {};
      for (const [k, v] of Object.entries(next)) {
        const arr = Array.isArray(v) ? v : [...v];
        if (arr.length) norm[k] = arr;
      }
      onFiltersChange && onFiltersChange(norm);
    } else {
      setColFiltersState(updater);
    }
  };
  const clearAllFilters = () => commitColFilters(() => ({}));
  const commitSort = next => { serverSide ? (onSortChange && onSortChange(next)) : setSortState(next); };
  const toggleSort = key => {
    const prev = sort;
    let next;
    if (!prev || prev.key !== key) next = { key, dir: 'asc' };
    else if (prev.dir === 'asc')   next = { key, dir: 'desc' };
    else                           next = null; // third click clears
    commitSort(next);
  };
  const colActionable = key => !columnFilterable || columnFilterable(key) !== false;
  const colFilterIcon = key => !columnFilterable || columnFilterable(key) === true;

  /* ── fetchAll state — populated when first filter applied ── */
  const [allRows, setAllRows]     = useState(null);
  const [fetchingAll, setFetchingAll] = useState(false);
  const prevFilterCountRef = useRef(0);

  /* ── sync colOrder/colWidths when columns prop changes (e.g. dynamic cols) ── */
  const columnKeys = columns.map(c => c.key).join(',');
  useEffect(() => {
    setColOrder(prev => mergeColOrder(prev, columns.map(c => c.key)));
    setColWidths(prev => {
      const next = { ...prev };
      columns.forEach(c => {
        if (!(c.key in next)) next[c.key] = getDefaultWidth(c);
      });
      return next;
    });
  }, [columnKeys]); // eslint-disable-line react-hooks/exhaustive-deps

  /* ── load prefs on mount ── */
  useEffect(() => {
    if (!pageId) return;
    getTablePrefs(pageId)
      .then(res => {
        const p = res.data;
        if (p.col_order && Array.isArray(p.col_order)) {
          // Keep saved positions for known keys, drop stale keys, and place any
          // column added since the prefs were saved where the page declares it
          // — see mergeColOrder above for why appending was wrong.
          const merged = mergeColOrder(p.col_order, columnsRef.current.map(c => c.key));
          // Don't clobber to empty if columns aren't known yet — the columns-sync
          // effect will populate colOrder once data (headers) arrive.
          if (merged.length) setColOrder(merged);
        }
        if (p.col_widths && typeof p.col_widths === 'object') {
          setColWidths(prev => {
            const merged = { ...prev };
            Object.entries(p.col_widths).forEach(([k, v]) => { merged[k] = Math.max(50, v); });
            return merged;
          });
        }
        if (p.hidden_cols && Array.isArray(p.hidden_cols)) setHiddenCols(new Set(p.hidden_cols));
      })
      .catch(() => {})
      .finally(() => { prefsReady.current = true; setPrefsLoaded(true); });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  /* ── shared view (admin Save view, lib/sharedView.jsx) ──
     layoutRef.current = () => this grid's layout, for the page to save.
     sharedLayout = { key, layout }: applied ONCE per key, after the viewer's own
     prefs have loaded, so the saved view is what the page opens with; the
     viewer's own changes stand after that (and are saved as their prefs). */
  if (layoutRef) layoutRef.current = () => ({ order: colOrder, hidden: [...hiddenCols], widths: colWidths, pinned: [...pinned] });
  useEffect(() => {
    const L = sharedLayout?.layout;
    const once = `${pageId || ''}|${sharedLayout?.key}`;
    if (!sharedLayout?.key || !L || !prefsLoaded || APPLIED_SHARED.has(once)) return;
    APPLIED_SHARED.add(once);
    const keys = columnsRef.current.map(c => c.key);
    if (Array.isArray(L.order)) { const m = mergeColOrder(L.order, keys); if (m.length) setColOrder(m); }
    if (Array.isArray(L.hidden)) setHiddenCols(new Set(L.hidden));
    if (L.widths && typeof L.widths === 'object') setColWidths(prev => {
      const n = { ...prev };
      Object.entries(L.widths).forEach(([k, v]) => { if (Number.isFinite(v)) n[k] = Math.max(50, v); });
      return n;
    });
    if (Array.isArray(L.pinned)) setPinned(new Set(L.pinned));
  }, [sharedLayout?.key, prefsLoaded]); // eslint-disable-line react-hooks/exhaustive-deps

  /* ── debounced save on layout change ── */
  useEffect(() => {
    if (!pageId || !prefsReady.current) return;
    if (!colOrder.length) return; // never persist an empty column order (pre-data-load window)
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      saveTablePrefs(pageId, {
        col_order:   colOrder,
        col_widths:  colWidths,
        hidden_cols: [...hiddenCols],
      }).catch(() => {});
    }, 1000);
    return () => clearTimeout(saveTimer.current);
  }, [colOrder, colWidths, hiddenCols, pageId]); // eslint-disable-line react-hooks/exhaustive-deps

  /* ── visible columns in current order ── */
  const visibleCols = useMemo(() => {
    const v = colOrder
      .map(key => columns.find(c => c.key === key))
      .filter(c => c && !hiddenCols.has(c.key));
    if (!keepGroupsTogether) return v;
    /* keepGroupsTogether: each col.group stays one block, blocks in the order the
       page declares them; inside a block the viewer's own order stands. A saved
       order from before the page regrouped can then never split a band. */
    const rank = new Map();
    columns.forEach(c => { const g = c.group || ''; if (!rank.has(g)) rank.set(g, rank.size); });
    return v.map((c, i) => ({ c, i }))
      .sort((a, b) => (rank.get(a.c.group || '') - rank.get(b.c.group || '')) || (a.i - b.i))
      .map(x => x.c);
  }, [colOrder, columns, hiddenCols, keepGroupsTogether]);

  /* ── expose the ordered visible columns to the parent (e.g. for export) ── */
  useEffect(() => {
    onVisibleColumnsChange && onVisibleColumnsChange(visibleCols);
  }, [visibleCols]); // eslint-disable-line react-hooks/exhaustive-deps

  /* ── screen-adaptive widths: columns still at their default width grow together to fill the
     box (window resize / sidebar toggle included); a column the user dragged keeps its width.
     Never shrinks below the default, so a narrow screen still scrolls sideways. ── */
  const [boxW, setBoxW] = useState(0);
  const boxRO = useRef(null);
  const boxRef = useRef(null);
  if (!boxRef.current) {
    boxRef.current = el => {
      boxRO.current?.disconnect(); boxRO.current = null;
      if (!el || typeof ResizeObserver === 'undefined') return;
      const ro = new ResizeObserver(() => setBoxW(el.clientWidth));
      ro.observe(el); boxRO.current = ro;
      setBoxW(el.clientWidth);
    };
  }
  useEffect(() => () => boxRO.current?.disconnect(), []);
  const fit = useMemo(() => {
    if (!boxW) return 1;
    let fixed = 28, auto = 0;
    visibleCols.forEach(c => {
      const d = getDefaultWidth(c), w = colWidths[c.key] || d;
      if (w === d) auto += d; else fixed += w;
    });
    return auto ? Math.min(1.8, Math.max(1, (boxW - fixed) / auto)) : 1;
  }, [boxW, visibleCols, colWidths]); // eslint-disable-line react-hooks/exhaustive-deps
  const widthOf = c => {
    const d = getDefaultWidth(c), w = colWidths[c.key] || d;
    return w === d ? Math.floor(d * fit) : w;
  };

  /* ── render order: pinned columns first (in their visible order), then the
     rest — sticky columns only hold if they are contiguous at the left edge.
     Each pinned column gets its sticky left offset: 28px for the # column plus
     the widths of the pinned columns before it. A pinned column that is hidden
     simply is not rendered; its pin comes back with it. ── */
  const { renderCols, frozen } = useMemo(() => {
    const pinSet = lockedPins ? new Set(lockedPins) : pinned;
    const pins = lockedPins
      ? lockedPins.map(k => visibleCols.find(c => c.key === k)).filter(Boolean)
      : visibleCols.filter(c => pinSet.has(c.key));
    const rest = visibleCols.filter(c => !pinSet.has(c.key));
    const out = new Map();
    let left = 28;
    pins.forEach((c, i) => {
      out.set(c.key, { left, last: i === pins.length - 1 });
      left += widthOf(c);
    });
    return { renderCols: [...pins, ...rest], frozen: out };
  }, [pinned, visibleCols, colWidths, fit]); // eslint-disable-line react-hooks/exhaustive-deps
  const freezing = frozen.size > 0;
  // A page-declared `sticky` column keeps its fixed left-7 pin only while no freeze is set.
  const isStickyCol = col => !freezing && col.sticky;

  /* ── group header band: runs of neighbouring columns with the same group. A frozen / sticky
     column is a run of its own (a merged cell cannot be half pinned); the group's name shows on
     the first cell of the group only. Colour follows the group's first appearance. ── */
  const bandRuns = useMemo(() => {
    if (!groupHeader) return null;
    const runs = [];
    const order = [];
    renderCols.forEach(col => {
      const g = col.group || '';
      if (g && !order.includes(g)) order.push(g);
      const solo = frozen.has(col.key) || isStickyCol(col);
      const last = runs[runs.length - 1];
      if (last && !last.solo && !solo && last.group === g) { last.cols.push(col); return; }
      runs.push({ group: g, cols: [col], solo });
    });
    /* the name goes on the group's widest run, not a lone pinned cell where it would be cut off */
    const labelled = new Map();
    runs.forEach((r, i) => {
      const at = labelled.get(r.group);
      if (at == null || r.cols.length > runs[at].cols.length) labelled.set(r.group, i);
    });
    return runs.map((r, i) => ({ ...r, showLabel: labelled.get(r.group) === i, tone: order.indexOf(r.group) }));
  }, [groupHeader, renderCols, frozen, freezing]); // eslint-disable-line react-hooks/exhaustive-deps

  /* ── table pixel width (prevents browser from stretching fixed columns) ── */
  const tableWidth = useMemo(() =>
    28 + visibleCols.reduce((sum, col) => sum + widthOf(col), 0),
    [visibleCols, colWidths, fit] // eslint-disable-line react-hooks/exhaustive-deps
  );

  const activeFilterCount = Object.keys(colFilters).length;

  /* when first filter applied → fetch all rows; when all cleared → reset */
  useEffect(() => {
    const prev = prevFilterCountRef.current;
    prevFilterCountRef.current = activeFilterCount;
    if (!serverSide && activeFilterCount > 0 && prev === 0 && fetchAll) {
      setFetchingAll(true);
      fetchAll()
        .then(rows => { setAllRows(rows); setFetchingAll(false); })
        .catch(() => setFetchingAll(false));
    } else if (activeFilterCount === 0 && prev > 0) {
      setAllRows(null);
    }
  }, [activeFilterCount]); // eslint-disable-line react-hooks/exhaustive-deps

  /* when parent reloads data (upload/delete), reset allRows */
  useEffect(() => {
    if (allRows !== null) setAllRows(null);
  }, [data]); // eslint-disable-line react-hooks/exhaustive-deps

  const sourceData = allRows ?? data;

  const filteredRows = useMemo(() => {
    if (serverSide) return sourceData; // filtering happens on the server
    const entries = Object.entries(colFilters);
    if (entries.length === 0) return sourceData;
    return sourceData.filter(row =>
      entries.every(([key, sel]) => !sel || sel.has(String(row[key] ?? '')))
    );
  }, [sourceData, colFilters, serverSide]);

  /* Cascading filter lists (user, 18-Nov-2026): the open column's value list is built from the rows
     that pass every OTHER column's filter, so ticking MAJ_CAT = M_JEANS leaves only M_JEANS's stores
     in the STORE list. The open column's own filter is left out, so its list can still widen.
     Client mode only — server-mode tables cascade through fetchColumnValues. */
  const filterListRows = useMemo(() => {
    if (serverSide || !filterAnchor) return sourceData;
    const others = Object.entries(colFilters).filter(([key, sel]) => key !== filterAnchor.key && sel);
    if (others.length === 0) return sourceData;
    return sourceData.filter(row => others.every(([key, sel]) => sel.has(String(row[key] ?? ''))));
  }, [sourceData, colFilters, serverSide, filterAnchor]);

  const sortedRows = useMemo(() => {
    if (serverSide || !sort) return filteredRows; // sorting happens on the server
    const arr = [...filteredRows];
    arr.sort((r1, r2) => {
      const c = compareVals(r1[sort.key], r2[sort.key]);
      return sort.dir === 'asc' ? c : -c;
    });
    return arr;
  }, [filteredRows, sort, serverSide]);

  /* rows actually rendered — server mode shows the current page verbatim */
  const display = serverSide ? data : sortedRows;

  const toggleCol = key =>
    setHiddenCols(prev => { const n = new Set(prev); n.has(key) ? n.delete(key) : n.add(key); return n; });
  const setGroupCols = (cols, show) =>
    setHiddenCols(prev => { const n = new Set(prev); cols.forEach(c => (show ? n.delete(c.key) : n.add(c.key))); return n; });
  const toggleGroup = g => setOpenGroups(prev => { const n = new Set(prev); n.has(g) ? n.delete(g) : n.add(g); return n; });
  /* ── ordered Columns dialog (columnPicker='ordered') ── */
  const [pickDraft, setPickDraft] = useState(null);
  const pickOptions = useMemo(
    () => columns.filter(c => c.label).map(c => ({ value: c.key, label: c.label, group: c.group || 'Columns' })),
    [columns]);
  const openPicker = () => setPickDraft(visibleCols.filter(c => c.label).map(c => c.key));
  const applyPicker = () => {
    const pickable = new Set(pickOptions.map(o => o.value));
    const fixed = colOrder.filter(k => !pickable.has(k));          // unlabeled (e.g. a drill button) stay put
    const rest = colOrder.filter(k => pickable.has(k) && !pickDraft.includes(k));
    setColOrder([...fixed, ...pickDraft, ...rest]);
    setHiddenCols(new Set(rest));
    setPickDraft(null);
  };
  const resetColumns = () => {
    setHiddenCols(new Set(columns.filter(c => c.defaultHidden).map(c => c.key)));
    setColOrder(columns.map(c => c.key));
    setColWidths(Object.fromEntries(columns.map(c => [c.key, getDefaultWidth(c)])));
    setPinned(new Set());
  };

  const colGroups = useMemo(() => {
    if (!columns.some(c => c.group)) return null;
    const gs = []; const at = {};
    columns.forEach(c => {
      const g = c.group || 'Other';
      if (!(g in at)) { at[g] = gs.length; gs.push({ g, cols: [] }); }
      gs[at[g]].cols.push(c);
    });
    return gs;
  }, [columns]);

  useEffect(() => {
    const h = e => { if (colMenuRef.current && !colMenuRef.current.contains(e.target)) setColMenuOpen(false); };
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, []);

  /* ── column resize ── */
  const handleResizeStart = (e, key) => {
    e.preventDefault();
    e.stopPropagation();
    const th = e.currentTarget.closest('th');
    const startW = th ? th.offsetWidth : (colWidths[key] || 100);
    resizingRef.current = { key, startX: e.clientX, startW };
    const onMove = ev => {
      if (!resizingRef.current) return;
      const { key: k, startX, startW: sw } = resizingRef.current;
      setColWidths(prev => ({ ...prev, [k]: Math.max(50, sw + (ev.clientX - startX)) }));
    };
    const onUp = () => {
      resizingRef.current = null;
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  };

  /* ── double-click the resize edge: auto-fit, as Excel does ──
     Measures what is actually on screen — the header name and every rendered cell
     of that column (the current page) — with the cells' own font, and sets the
     width to the widest. Text is measured with a canvas rather than read off the
     DOM because the cells clip with an ellipsis, so their scrollWidth cannot be
     trusted. The header also needs room for its icon row. */
  const measureCtx = useRef(null);
  const handleAutoFit = (e, key) => {
    e.preventDefault();
    e.stopPropagation();
    const th = e.currentTarget.closest('th');
    const table = th && th.closest('table');
    if (!th || !table) return;
    // By key, not th.cellIndex: the icon row has no # cell, so its index is one short.
    const idx = renderCols.findIndex(c => c.key === key) + 1;   // +1 for the # column
    if (idx < 1) return;
    if (!measureCtx.current) measureCtx.current = document.createElement('canvas').getContext('2d');
    const ctx = measureCtx.current;
    const textW = (el, text) => {
      const cs = window.getComputedStyle(el);
      ctx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
      const ls = parseFloat(cs.letterSpacing) || 0;
      return ctx.measureText(text).width + ls * text.length;
    };
    const label = table.querySelector(`[data-col-label="${CSS.escape(key)}"]`);
    const col = columns.find(c => c.key === key);
    let w = label ? textW(label, String(col?.label || '').toUpperCase()) + 12 : 0;
    // The icon row under the name: pin + drag + filter (+ sort arrow) and their gaps.
    const icons = table.querySelector(`[data-col-icons="${CSS.escape(key)}"]`);
    if (icons) w = Math.max(w, icons.scrollWidth + 12);
    const tbody = table.tBodies[0];
    if (tbody) {
      for (const tr of tbody.rows) {
        const td = tr.cells[idx];
        if (!td || td.colSpan > 1) continue;
        const t = td.textContent || '';
        if (t) w = Math.max(w, textW(td, t) + 22);   // px-2.5 each side + a hair
      }
    }
    setColWidths(prev => ({ ...prev, [key]: Math.round(Math.min(600, Math.max(50, w))) }));
  };

  /* ── column drag-to-reorder ── */
  const handleDragStart = (e, key) => {
    setDragCol(key);
    e.dataTransfer.effectAllowed = 'move';
    const ghost = document.createElement('div');
    ghost.style.cssText = 'position:fixed;top:-200px;left:-200px;background:#2563eb;color:#fff;padding:3px 8px;border-radius:4px;font-size:10px;font-weight:600;white-space:nowrap;';
    ghost.textContent = columns.find(c => c.key === key)?.label || key;
    document.body.appendChild(ghost);
    e.dataTransfer.setDragImage(ghost, 0, 0);
    setTimeout(() => document.body.removeChild(ghost), 0);
  };
  const handleDragOver = (e, key) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (key !== dragCol) setDragOverCol(key);
  };
  const handleDrop = (e, key) => {
    e.preventDefault();
    if (!dragCol || dragCol === key) { setDragCol(null); setDragOverCol(null); return; }
    setColOrder(prev => {
      const arr = [...prev];
      const from = arr.indexOf(dragCol), to = arr.indexOf(key);
      if (from === -1 || to === -1) return prev;
      arr.splice(from, 1); arr.splice(to, 0, dragCol);
      return arr;
    });
    setDragCol(null); setDragOverCol(null);
  };
  const handleDragEnd = () => { setDragCol(null); setDragOverCol(null); setDragArmed(null); };
  // A header may start a drag: always in the classic header; only from its grip in the quiet one.
  const canDrag = col => !isStickyCol(col) && (!quietHeader || dragArmed === col.key);
  useEffect(() => {
    if (!quietHeader || !dragArmed) return undefined;
    const up = () => setDragArmed(null);   // grip released without dragging
    window.addEventListener('mouseup', up);
    return () => window.removeEventListener('mouseup', up);
  }, [quietHeader, dragArmed]);

  const handleSearch = e => { e.preventDefault(); onSearch && onSearch(searchVal); };

  const openFilter = (col, e) => {
    e.stopPropagation();
    const rect = e.currentTarget.getBoundingClientRect();
    /* filterKey: the column filters on another field (Month shows Dec-25 but filters on
       MONTH_DATE, which carries the year); filterLabel: how its values read in the list. */
    setFilterAnchor({ key: col.filterKey || col.key, colLabel: col.label, anchorRect: rect,
      filterKind: col.filterType, valueLabel: col.filterLabel });
  };

  const fmtN = n => n != null ? Number(n).toLocaleString('en-IN') : '0';

  return (
    <>
      <div className={`bg-white rounded-lg border border-gray-200 shadow-sm overflow-hidden${fill ? ' flex flex-col flex-1 min-h-0' : ''}`}>

        {/* ── toolbar ── */}
        <div className="shrink-0 flex items-center justify-between gap-3 px-3 py-1.5 border-b border-gray-100 bg-gray-50/60">

          {/* left: search + count + clear-filters */}
          <div className="flex items-center gap-2 flex-1 min-w-0">
            {onSearch && (
              <form onSubmit={handleSearch} className="flex gap-1.5">
                <input
                  value={searchVal}
                  onChange={e => setSearchVal(e.target.value)}
                  placeholder="Search…"
                  className="w-40 border border-gray-200 rounded px-2 py-1 text-[11px] focus:outline-none focus:ring-1 focus:ring-blue-400 bg-white"
                />
                <button type="submit"
                  className="px-2.5 py-1 text-[11px] bg-blue-700 text-white rounded hover:bg-blue-800 transition font-medium">
                  Go
                </button>
              </form>
            )}
            <span className="text-[11px] text-gray-400 shrink-0">
              {loading || fetchingAll ? (fetchingAll ? 'Loading all rows…' : 'Loading…')
                : serverSide
                ? `${fmtN(total)} rows${activeFilterCount > 0 ? ' (filtered)' : ''}`
                : activeFilterCount > 0
                ? `${fmtN(filteredRows.length)} of ${fmtN(sourceData.length)} rows`
                : `${fmtN(filteredRows.length)}${total > filteredRows.length ? ` of ${fmtN(total)}` : ''} rows`}
            </span>
            {activeFilterCount > 0 && (
              <button
                onClick={clearAllFilters}
                className="flex items-center gap-0.5 px-1.5 py-0.5 text-[10px] font-medium bg-orange-50 border border-orange-200 text-orange-700 rounded hover:bg-orange-100 shrink-0"
              >
                <X size={9} /> Clear {activeFilterCount} filter{activeFilterCount > 1 ? 's' : ''}
              </button>
            )}
          </div>

          {/* right: freeze chip + columns toggle */}
          {freezing && !lockedPins && (
            <button
              onClick={() => setPinned(new Set())}
              title="Unpin all columns"
              className="shrink-0 flex items-center gap-1 px-2 py-1 text-[10px] font-medium rounded border border-indigo-200 bg-indigo-50 text-indigo-700 hover:bg-indigo-100"
            >
              <Pin size={10} /> {frozen.size} pinned <X size={9} />
            </button>
          )}
          <div className="relative shrink-0" ref={colMenuRef}>
            <button
              onClick={() => (columnPicker === 'ordered' ? openPicker() : setColMenuOpen(v => !v))}
              className={`flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded border transition
                ${colMenuOpen ? 'bg-blue-50 border-blue-300 text-blue-700' : 'border-gray-200 text-gray-600 hover:bg-gray-100'}`}
            >
              <SlidersHorizontal size={11} /> Columns
              <span className="ml-0.5 bg-blue-100 text-blue-700 text-[9px] font-bold px-1 rounded">
                {columnPicker === 'ordered' ? `${visibleCols.filter(c => c.label).length}/${pickOptions.length}` : visibleCols.length}
              </span>
            </button>
            {pickDraft && createPortal(
              <div className="fixed inset-0 z-[60] flex items-center justify-center p-4">
                <div className="absolute inset-0 bg-black/40" onClick={() => setPickDraft(null)} />
                <div role="dialog" aria-modal="true" aria-label="Columns" className="relative bg-white rounded-xl shadow-2xl w-full max-w-4xl max-h-[92vh] flex flex-col">
                  <div className="flex items-center justify-between px-4 py-3 border-b border-gray-200">
                    <span className="text-sm font-semibold text-gray-800 flex items-center gap-1.5">
                      <SlidersHorizontal size={15} className="text-blue-700" /> Columns — pick what the grid shows
                    </span>
                    <button onClick={() => setPickDraft(null)} className="p-1 text-gray-400 hover:text-gray-600 rounded hover:bg-gray-100"><X size={16} /></button>
                  </div>
                  <div className="p-4 overflow-y-auto">
                    <label className="block text-xs font-medium text-gray-600 mb-1">
                      Columns <span className="font-normal text-gray-400">(the grid shows them in the order on the right — drag or ↑/↓ to move)</span>
                    </label>
                    <OrderedPicker options={pickOptions} value={pickDraft} onChange={setPickDraft}
                      placeholder={`Search ${pickOptions.length} columns… (e.g. "lysp", "store")`} height="h-80" />
                  </div>
                  <div className="flex items-center gap-3 px-4 py-3 border-t border-gray-200">
                    <button onClick={() => setPickDraft(pickOptions.map(o => o.value))} className="text-xs text-blue-700 hover:underline">Show all ({pickOptions.length})</button>
                    <button onClick={() => { resetColumns(); setPickDraft(null); }} className="text-xs text-orange-600 hover:underline"
                      title="Default columns, order and widths; unpins everything">Reset to default</button>
                    <span className="flex-1" />
                    <button onClick={() => setPickDraft(null)} className="px-3 py-1.5 border border-gray-300 text-gray-600 text-xs font-medium rounded-lg hover:bg-gray-50">Cancel</button>
                    <button disabled={!pickDraft.length} onClick={applyPicker}
                      className="px-4 py-1.5 bg-blue-700 text-white text-xs font-medium rounded-lg hover:bg-blue-800 disabled:opacity-50">
                      Apply · {pickDraft.length} column{pickDraft.length === 1 ? '' : 's'}
                    </button>
                  </div>
                </div>
              </div>,
              document.body)}
            {colMenuOpen && (
              <div className={`absolute right-0 top-full mt-1 z-50 bg-white border border-gray-200 rounded-lg shadow-xl flex flex-col ${colGroups ? 'w-72' : 'w-52'}`} style={{ maxHeight: colGroups ? 440 : 320 }}>
                <div className="px-3 py-2 border-b border-gray-100 flex items-center justify-between">
                  <span className="text-[11px] font-semibold text-gray-700">Toggle Columns</span>
                  <div className="flex gap-2">
                    <button onClick={() => setHiddenCols(new Set())} className="text-[10px] text-blue-600 hover:underline">All</button>
                    <button onClick={() => setHiddenCols(new Set(columns.map(c => c.key)))} className="text-[10px] text-gray-400 hover:underline">None</button>
                    <button
                      onClick={() => {
                        setHiddenCols(new Set(columns.filter(c => c.defaultHidden).map(c => c.key)));
                        setColOrder(columns.map(c => c.key));
                        setColWidths(Object.fromEntries(columns.map(c => [c.key, getDefaultWidth(c)])));
                        setPinned(new Set());
                      }}
                      className="text-[10px] text-orange-500 hover:underline"
                      title="Reset columns, order and widths to defaults"
                    >Reset</button>
                  </div>
                </div>
                {(colGroups || columns.length > 15) && (
                  <div className="px-2 pt-1.5">
                    <input value={colQ} onChange={e => setColQ(e.target.value)} placeholder="Search columns…"
                      className="w-full px-2 py-1 text-[11px] border border-gray-200 rounded focus:outline-none focus:border-blue-300" />
                  </div>
                )}
                <div className="overflow-y-auto flex-1 py-1">
                  {(() => {
                    const q = colQ.trim().toLowerCase();
                    const hit = c => !q || c.label.toLowerCase().includes(q) || String(c.key).toLowerCase().includes(q);
                    const row = (c, inGroup) => (
                      <label key={c.key} className={`flex items-center gap-2 pr-3 py-1 hover:bg-gray-50 cursor-pointer ${inGroup ? 'pl-8' : 'pl-3'}`}>
                        <input type="checkbox" checked={!hiddenCols.has(c.key)} onChange={() => toggleCol(c.key)} className="accent-blue-600 w-3 h-3" />
                        <span className="text-[11px] text-gray-700 flex-1 truncate">{c.label}</span>
                        {!lockedPins && <button
                          type="button"
                          onClick={e => { e.preventDefault(); e.stopPropagation(); togglePin(c.key); }}
                          title={pinned.has(c.key) ? `Unpin ${c.label}` : `Pin ${c.label} — freeze it at the left edge`}
                          className={`shrink-0 rounded p-0.5 transition ${pinned.has(c.key)
                            ? 'text-indigo-600 bg-indigo-100' : 'text-indigo-400 hover:text-indigo-700 hover:bg-indigo-50'}`}
                        >
                          <Pin size={11} fill={pinned.has(c.key) ? 'currentColor' : 'none'} />
                        </button>}
                      </label>
                    );
                    if (!colGroups) return columns.filter(hit).map(c => row(c, false));
                    return colGroups.map(({ g, cols }) => {
                      const shown = cols.filter(hit);
                      if (!shown.length) return null;
                      const on = cols.filter(c => !hiddenCols.has(c.key)).length;
                      const open = !!q || openGroups.has(g);
                      return (
                        <div key={g}>
                          <div className="flex items-center gap-1.5 px-2 py-1 bg-gray-50 border-y border-gray-100 sticky top-0 z-10">
                            <button type="button" onClick={() => toggleGroup(g)} className="p-0.5 rounded text-gray-400 hover:bg-gray-200"
                              title={open ? 'Close' : 'Open — pick single columns'}>
                              {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                            </button>
                            <input type="checkbox" className="accent-blue-600 w-3 h-3 cursor-pointer"
                              title={`Show / hide every ${g} column`}
                              checked={on === cols.length}
                              ref={el => { if (el) el.indeterminate = on > 0 && on < cols.length; }}
                              onChange={() => setGroupCols(cols, on !== cols.length)} />
                            <span onClick={() => toggleGroup(g)} className="text-[11px] font-semibold text-gray-700 flex-1 truncate cursor-pointer" title={g}>{g}</span>
                            <span className={`text-[9px] font-bold px-1 rounded ${on === cols.length ? 'bg-blue-100 text-blue-700' : on ? 'bg-amber-100 text-amber-700' : 'bg-gray-100 text-gray-500'}`}>
                              {on}/{cols.length}
                            </span>
                          </div>
                          {open && shown.map(c => row(c, true))}
                        </div>
                      );
                    });
                  })()}
                </div>
              </div>
            )}
          </div>
        </div>

        {/* ── table ── */}
        {(loading || fetchingAll) ? (
          <TableSkeleton
            fill={fill}
            cols={Math.max(3, Math.min(visibleCols.length || 6, 9))}
            label={fetchingAll ? 'Fetching all rows for filter…' : 'Loading…'}
          />
        ) : data.length === 0 ? (
          <div
            className={`flex flex-col items-center justify-center gap-2 px-6 text-center${fill ? ' flex-1' : ' py-14'}`}
            role="status"
          >
            <div className="flex h-11 w-11 items-center justify-center rounded-full bg-raised text-content-muted">
              {emptyIcon || <Inbox size={19} />}
            </div>
            <span className="text-xs font-medium text-content-body">{emptyText || 'No data found'}</span>
            <span className="text-[11px] text-content-muted">
              Try clearing filters or adjusting your search.
            </span>
          </div>
        ) : (
          <div ref={boxRef.current} className={fill ? 'flex-1 overflow-auto' : 'overflow-x-auto'}>
            <table
              className="text-[11px] border-collapse"
              style={{ tableLayout: 'fixed', width: tableWidth }}
            >
              <colgroup>
                <col style={{ width: 28 }} />
                {renderCols.map(col => (
                  <col key={col.key} style={{ width: widthOf(col) }} />
                ))}
              </colgroup>
              {/* TWO HEADER ROWS. Row 1 is every column's name, row 2 every column's
                  icons, so names line up with names and icons with icons across the
                  whole grid, whatever each name's length. Both rows share the sticky
                  thead, the freeze offsets and the drag-to-reorder target. */}
              <thead className="sticky top-0 z-20 group/hdr">
                {bandRuns && (
                  <tr>
                    <th className="bg-gray-100 sticky left-0 z-30 border-b border-gray-200" style={{ width: 28 }} />
                    {bandRuns.map(run => {
                      const first = run.cols[0];
                      const fz = frozen.get(first.key);
                      const tone = bandClass ? bandClass(run, bandRuns.indexOf(run))
                        : run.group ? BAND_TONES[run.tone % BAND_TONES.length] : 'bg-gray-100 text-gray-400';
                      return (
                        <th
                          key={`band-${first.key}`}
                          colSpan={run.cols.length}
                          title={run.group}
                          style={fz ? { position: 'sticky', left: fz.left } : undefined}
                          className={`px-2 py-1 text-center text-[10px] font-bold uppercase tracking-wide border-b border-l-2 border-white whitespace-nowrap overflow-hidden text-ellipsis ${tone}
                            ${fz ? 'z-30' : isStickyCol(first) ? 'sticky left-7 z-30' : ''}`}
                        >
                          {run.showLabel ? run.group : ''}
                        </th>
                      );
                    })}
                  </tr>
                )}
                <tr className="bg-gray-50">
                  {/* # column — sticky left, spans both header rows */}
                  <th
                    rowSpan={iconRow ? 2 : 1}
                    className="px-2 py-1.5 text-left font-semibold text-[10px] text-gray-500 uppercase tracking-wide bg-gray-50 select-none sticky left-0 z-30 border-b border-gray-200"
                    style={{ width: 28 }}
                  >#</th>

                  {renderCols.map(col => {
                    const isFiltered   = !!colFilters[col.filterKey || col.key];
                    const isSorted     = sort && sort.key === col.key;
                    const isDragTarget = dragOverCol === col.key && dragCol !== col.key;
                    const isDragging   = dragCol === col.key;
                    const fz           = frozen.get(col.key);
                    return (
                      <th
                        key={col.key}
                        draggable={canDrag(col)}
                        onDragStart={!isStickyCol(col) ? e => handleDragStart(e, col.key) : undefined}
                        onDragOver={e => handleDragOver(e, col.key)}
                        onDrop={e => handleDrop(e, col.key)}
                        onDragEnd={handleDragEnd}
                        style={{ userSelect: 'none', width: widthOf(col),
                                 ...(fz ? { position: 'sticky', left: fz.left } : {}) }}
                        className={`${iconRow ? 'pt-1.5 pb-0.5' : 'py-2 border-b border-gray-200'} align-bottom text-center text-[10px] text-gray-500 uppercase tracking-wide bg-gray-50 group/col
                          ${fz ? `z-30 ${fz.last ? 'shadow-[2px_0_4px_-2px_rgba(0,0,0,0.15)] border-r border-indigo-200' : ''}`
                            : isStickyCol(col) ? 'sticky left-7 z-30 shadow-[2px_0_4px_-2px_rgba(0,0,0,0.08)]' : 'relative'}
                          ${isDragTarget ? 'border-l-2 border-blue-500' : ''}
                          ${isDragging  ? 'opacity-40' : ''}
                          ${col.headerClassName || ''}`}
                      >
                        {/* label — click to sort (unless the column is not actionable) */}
                        <div
                          data-col-label={col.key}
                          title={col.algo ? undefined : col.headerTitle
                            ? (colActionable(col.key) ? `${col.headerTitle}\n\nClick to sort` : col.headerTitle)
                            : (colActionable(col.key) ? `${col.label} — click to sort` : col.label)}
                          onMouseEnter={col.algo ? e => showAlgo(col, e.currentTarget.closest('th') || e.currentTarget) : undefined}
                          onMouseLeave={col.algo ? hideAlgo : undefined}
                          onClick={colActionable(col.key) ? () => { hideAlgo(); toggleSort(col.key); } : undefined}
                          style={{
                            display: 'block', width: '100%', padding: col.align ? '0 10px' : '0 6px', boxSizing: 'border-box',
                            cursor: colActionable(col.key) ? 'pointer' : 'default',
                            whiteSpace: 'normal', overflowWrap: 'anywhere', lineHeight: '13px', textAlign: col.align || 'center',
                            fontWeight: 600, color: (isFiltered || isSorted) ? '#1d4ed8' : '#6b7280',
                            fontSize: 10, textTransform: 'uppercase', letterSpacing: '0.05em',
                          }}
                        >
                          {col.label}
                          {/* no icon row: the sort arrow sits next to the label */}
                          {!iconRow && isSorted && (sort.dir === 'asc'
                            ? <ChevronUp size={11} className="ml-0.5 inline -mt-0.5 text-blue-600" />
                            : <ChevronDown size={11} className="ml-0.5 inline -mt-0.5 text-blue-600" />)}
                          {col.algo && <Info size={9} className="ml-0.5 inline -mt-0.5 text-blue-400" aria-hidden />}
                        </div>

                        {/* resize handle (the icon row below has its own) */}
                        <div
                          onMouseDown={e => handleResizeStart(e, col.key)}
                          onDoubleClick={e => handleAutoFit(e, col.key)}
                          title="Drag to resize · double-click to auto-fit"
                          style={{ position: 'absolute', right: 0, top: 0, bottom: 0, width: 5, cursor: 'col-resize', zIndex: 2 }}
                          className="hover:bg-blue-400/50 active:bg-blue-500/60"
                        />
                      </th>
                    );
                  })}
                </tr>

                {/* row 2 — the icons, one cell per column, all on the same line */}
                {iconRow && <tr className="bg-gray-50">
                  {renderCols.map(col => {
                    const isFiltered   = !!colFilters[col.filterKey || col.key];
                    const isSorted     = sort && sort.key === col.key;
                    const isDragTarget = dragOverCol === col.key && dragCol !== col.key;
                    const fz           = frozen.get(col.key);
                    return (
                      <th
                        key={col.key}
                        draggable={canDrag(col)}
                        onDragStart={!isStickyCol(col) ? e => handleDragStart(e, col.key) : undefined}
                        onDragOver={e => handleDragOver(e, col.key)}
                        onDrop={e => handleDrop(e, col.key)}
                        onDragEnd={handleDragEnd}
                        style={{ userSelect: 'none', ...(fz ? { position: 'sticky', left: fz.left } : {}) }}
                        className={`pb-1 pt-0.5 bg-gray-50 border-b border-gray-200
                          ${fz ? `z-30 ${fz.last ? 'shadow-[2px_0_4px_-2px_rgba(0,0,0,0.15)] border-r border-indigo-200' : ''}`
                            : isStickyCol(col) ? 'sticky left-7 z-30' : 'relative'}
                          ${isDragTarget ? 'border-l-2 border-blue-500' : ''}`}
                      >
                        <div
                          data-col-icons={col.key}
                          style={{ display: 'flex', alignItems: 'center', gap: 3,
                                   justifyContent: col.align === 'right' ? 'flex-end' : col.align === 'left' ? 'flex-start' : 'center',
                                   padding: col.align ? '0 8px' : '0 4px' }}
                        >
                          {isSorted && (
                            sort.dir === 'asc'
                              ? <ChevronUp size={11} className="shrink-0 text-blue-600" />
                              : <ChevronDown size={11} className="shrink-0 text-blue-600" />
                          )}
                          <button
                            onClick={e => { e.stopPropagation(); togglePin(col.key); }}
                            title={fz
                              ? `Unpin ${col.label}`
                              : `Pin ${col.label} — freeze it at the left edge while scrolling sideways`}
                            className={`shrink-0 rounded p-0.5 transition
                              border ${fz ? 'text-white bg-indigo-600 border-indigo-600'
                                : 'text-indigo-600 bg-indigo-50 border-indigo-200 hover:bg-indigo-100 hover:border-indigo-400'}`}
                          >
                            <Pin size={11} fill={fz ? 'currentColor' : 'none'} />
                          </button>
                          {!isStickyCol(col) && (
                            <span title="Drag to move this column"
                              onMouseDown={quietHeader ? () => setDragArmed(col.key) : undefined}
                              className="shrink-0 inline-flex rounded p-0.5 border border-gray-300 bg-white text-gray-600 hover:text-gray-900 hover:border-gray-400 cursor-grab active:cursor-grabbing">
                              <GripVertical size={11} />
                            </span>
                          )}
                          {headerFilters && colFilterIcon(col.key) && (
                            <button
                              onClick={e => openFilter(col, e)}
                              title={`Filter by ${col.label}`}
                              className={`shrink-0 rounded p-0.5 transition
                                border ${isFiltered ? 'text-white bg-blue-600 border-blue-600' : 'text-blue-600 bg-blue-50 border-blue-200 hover:bg-blue-100 hover:border-blue-400'}`}
                            >
                              <ListFilter size={11} />
                            </button>
                          )}
                        </div>
                        <div
                          onMouseDown={e => handleResizeStart(e, col.key)}
                          onDoubleClick={e => handleAutoFit(e, col.key)}
                          title="Drag to resize · double-click to auto-fit"
                          style={{ position: 'absolute', right: 0, top: 0, bottom: 0, width: 5, cursor: 'col-resize', zIndex: 2 }}
                          className="hover:bg-blue-400/50 active:bg-blue-500/60"
                        />
                      </th>
                    );
                  })}
                </tr>}

                {/* row 3 (optional) — totals, BELOW the names and icons, right above the data */}
                {headerTotals && (
                  <tr className="bg-emerald-50/70">
                    <th
                      className="px-2 py-1 text-left font-semibold text-[10px] text-emerald-700 bg-emerald-50 sticky left-0 z-30 border-b border-emerald-200"
                      style={{ width: 28 }}
                      title="Totals over all filtered rows"
                    >Σ</th>
                    {renderCols.map(col => {
                      const fz = frozen.get(col.key);
                      const v  = headerTotals[col.key];
                      return (
                        <th
                          key={col.key}
                          style={fz ? { position: 'sticky', left: fz.left } : undefined}
                          title={v != null ? `Total over all filtered rows: ${v}` : undefined}
                          className={`${col.align === 'right' ? 'px-2.5 text-right' : col.align === 'left' ? 'px-2.5 text-left' : 'px-1.5 text-center'} py-1 text-[10.5px] font-semibold tabular-nums text-emerald-700 bg-emerald-50 border-b border-emerald-200 truncate
                            ${fz ? 'z-30' : isStickyCol(col) ? 'sticky left-7 z-30' : ''}`}
                        >
                          {v != null ? (col.render ? col.render(v, {}) : Number(v).toLocaleString('en-IN')) : ''}
                        </th>
                      );
                    })}
                  </tr>
                )}
              </thead>
              <tbody>
                {display.map((row, i) => (
                  <tr key={i}
                    className={`border-b border-gray-100 hover:bg-blue-50/40 transition-colors ${i % 2 === 1 ? 'bg-gray-50/40' : 'bg-white'}`}>
                    <td className={`px-2.5 py-1 text-gray-400 text-[10px] overflow-hidden sticky left-0 z-10 ${i % 2 === 1 ? 'bg-gray-50' : 'bg-white'}`}>{i + 1}</td>
                    {renderCols.map(col => {
                      const fz = frozen.get(col.key);
                      return (
                        <td key={col.key}
                          style={fz ? { position: 'sticky', left: fz.left } : undefined}
                          className={`px-2.5 py-1 ${col.align === 'right' ? 'text-right tabular-nums' : col.align === 'left' ? 'text-left' : 'text-center'} text-gray-700 overflow-hidden text-ellipsis whitespace-nowrap
                            ${typeof col.cellClassName === 'function' ? (col.cellClassName(row[col.key], row) || '') : (col.cellClassName || '')}
                            ${fz ? `z-10 ${i % 2 === 1 ? 'bg-gray-50' : 'bg-white'} ${fz.last ? 'shadow-[2px_0_4px_-2px_rgba(0,0,0,0.12)] border-r border-indigo-100' : ''}`
                              : isStickyCol(col) ? `sticky left-7 z-10 shadow-[2px_0_4px_-2px_rgba(0,0,0,0.06)] font-mono font-semibold text-blue-800 ${i % 2 === 1 ? 'bg-gray-50' : 'bg-white'}` : ''}`}>
                          {col.render ? col.render(row[col.key], row) : (row[col.key] ?? '—')}
                        </td>
                      );
                    })}
                  </tr>
                ))}
                {display.length === 0 && (
                  <tr>
                    <td colSpan={visibleCols.length + 1} className="text-center py-8 text-gray-400 text-xs">
                      No rows match the active filters.{' '}
                      <button onClick={clearAllFilters} className="text-blue-600 hover:underline">Clear filters</button>
                    </td>
                  </tr>
                )}
              </tbody>
              {/* Optional: the same totals again as a sticky footer, so they stay in view at the bottom. */}
              {headerTotals && footerTotals && display.length > 0 && (
                <tfoot className="sticky bottom-0 z-20">
                  <tr className="bg-emerald-50">
                    <td className="px-2 py-1 text-left font-semibold text-[10px] text-emerald-700 bg-emerald-50 sticky left-0 z-30 border-t border-emerald-200"
                      title="Totals over all filtered rows">Σ</td>
                    {renderCols.map(col => {
                      const fz = frozen.get(col.key);
                      const v  = headerTotals[col.key];
                      return (
                        <td key={col.key}
                          style={fz ? { position: 'sticky', left: fz.left } : undefined}
                          className={`${col.align === 'right' ? 'px-2.5 text-right' : col.align === 'left' ? 'px-2.5 text-left' : 'px-1.5 text-center'} py-1 text-[10.5px] font-semibold tabular-nums text-emerald-700 bg-emerald-50 border-t border-emerald-200 truncate
                            ${fz ? 'z-30' : isStickyCol(col) ? 'sticky left-7 z-30' : ''}`}>
                          {v != null ? (col.render ? col.render(v, {}) : Number(v).toLocaleString('en-IN')) : ''}
                        </td>
                      );
                    })}
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        )}

        {/* ── pagination ── */}
        {totalPages > 1 && (serverSide || activeFilterCount === 0) && (
          <div className="px-3 py-2 border-t border-gray-100 flex items-center justify-between shrink-0 bg-gray-50/40">
            <p className="text-[11px] text-gray-500">Page {page} of {totalPages}</p>
            <div className="flex gap-1.5">
              <button
                onClick={() => onPageChange(page - 1)}
                disabled={page === 1}
                className="px-2 py-1 text-xs rounded border border-gray-200 hover:bg-gray-100 disabled:opacity-40"
              >
                <ChevronLeft size={13} />
              </button>
              <button
                onClick={() => onPageChange(page + 1)}
                disabled={page >= totalPages}
                className="px-2 py-1 text-xs rounded border border-gray-200 hover:bg-gray-100 disabled:opacity-40"
              >
                <ChevronRight size={13} />
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Excel-style filter dropdown — outside scroll container */}
      {filterAnchor && (
        <ColFilterDropdown
          colKey={filterAnchor.key}
          colLabel={filterAnchor.colLabel}
          anchorRect={filterAnchor.anchorRect}
          allData={filterListRows}
          colFilters={colFilters}
          setColFilters={commitColFilters}
          onClose={() => setFilterAnchor(null)}
          onSort={(key, dir) => commitSort({ key, dir })}
          sort={sort}
          fetchColumnValues={serverSide ? fetchColumnValues : undefined}
          filterKind={filterAnchor.filterKind}
          valueLabel={filterAnchor.valueLabel}
        />
      )}
      {algoTip && <ColumnAlgoTip label={algoTip.col.label} algo={algoTip.col.algo} rect={algoTip.rect} />}
    </>
  );
}
