import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Loader2, RefreshCw, Download, Search, ArrowUp, ArrowDown, X, Columns3,
         SlidersHorizontal, ChevronDown, ChevronRight, Filter, Truck, Info,
         AlertTriangle, EyeOff, Bookmark } from 'lucide-react';
import toast from 'react-hot-toast';
import { getSfAllocParams, getSfAllocResult, getSfAllocTotals, getSfAllocSummary,
         getSfAllocColValues, exportSfAlloc,
         getTablePrefs, saveTablePrefs,
         getColPresets, saveColPreset, deleteColPreset } from '../services/api';
import { allocLabel, allocNote, LEVEL_HELP } from '../lib/allocColumnDocs';
import { IN_OP, condLabel } from '../lib/misConds';
import ColumnMenu from '../components/ColumnMenu';
import { PickList } from './SfMisReports';
import { pageCan, pageDenyTitle } from '../services/permGate';

/* Snowflake MIS — ALLOCATION. One page, three grains of the same ARS run:

     Store × Variant Article    SILVER.V_ARS_ST_VAR_ART_GAP     2.5M rows
     Store × Gen Art × Colour   SILVER.V_ARS_ST_GEN_CLR_GAP     4.9M rows
     Store × Major Category     SILVER.V_ARS_ST_MJ_GAP          209K rows

   THE TABS ARE THE SAME REPORT, ZOOMED. The three views differ in their columns and in nothing
   else — same session picker, same filters, same subtotal rules, same export — so this page is
   written against a SPEC the API sends per level (columns, which are measures, which are
   percentages, which are pooled and on what key, which are empty by construction, what the strip
   should show) rather than against three hard-coded column lists. Adding a fourth grain is a
   fourth entry in ml-engine's LEVELS and nothing here.

   A SESSION, NOT A DATE RANGE. Every other MIS page picks From / To because sale and stock are
   day-wise facts. An allocation run is a single decision taken at one instant, so the picker here
   is the run itself and every number on the page belongs to that one run.

   ONE FILTER STATE, TWO WAYS IN. Every filter on this page — the tick-lists in the Filters panel
   and the spreadsheet menu on each column header — writes ONE condition per column into `conds`,
   the way Excel does it. The chips under the toolbar are that state, and clearing a chip clears
   the header it came from. What the request does with a condition is a detail of shape, not of
   meaning: a ticked list on one of the level's own filter columns travels as `col_filters` (the
   cheap path, and the only one that spells '(blank)'), everything else as `conds`.

   MOST OF THIS REPORT IS THE GAP. Measured on session 20260908_195824_318: at variant level
   2,113,404 rows SKIPPED against 362,406 ALLOCATED and 54,725 PARTIAL; at gen × colour, 166,082
   rows of 4,913,163 shipped anything at all. Showing only what moved would hide the subject,
   which is why the summary strip leads with the reasons.

   FOUR WAYS A COLUMN IS SUBTOTALLED, and the strip says which per column, because one rule is
   actively wrong for most of them:
     Σ   sum    — the quantities that live at the row's own grain.
     x̄   avg    — the ratios and the article attributes. Adding a percentage over millions of rows
                  produces a number with no meaning.
     ¹   dedup  — a POOLED figure: a DC or roll-up number repeated onto every row under its key.
                  Summing it down the grid multiplies it by the row count beneath. Measured: the
                  variant MSA pool inflates 38×, gen × colour's DC allocation 200×.
     ¹x̄  dedup-avg — a pooled RATIO, averaged once per key.

   WHAT THE SOURCE VIEWS GET WRONG is said on the page rather than papered over: at variant level
   FR % before is defined as stock AFTER / MBQ, the same expression as FR % after, and the two are
   equal on every row. Both are shown unchanged — this page reports what the view says — with the
   warning next to them. Columns that are empty by construction (2 at variant, 12 at gen × colour,
   33 of 106 at category) start hidden and are one click away. */

const PAGE_SIZE = 200;

const nFmt = (n) => (n === null || n === undefined || n === '' ? '—'
  : Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 }));
const pFmt = (n) => (n === null || n === undefined || n === '' ? '—'
  : `${(Number(n) * 100).toLocaleString('en-IN', { maximumFractionDigits: 1 })}%`);

const save = (blob, name) => {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name; a.click();
  URL.revokeObjectURL(url);
};

// The strip, in reading order: the gap, what closed it, what is left. Slots a level does not
// have (the category view has no 'excess before') are simply skipped.
const HEAD_ORDER = [
  ['shortBefore', 'Short before', 'text-gray-700 dark:text-gray-200'],
  ['allocated', 'Allocated', 'text-emerald-700 dark:text-emerald-400'],
  ['hold', 'Held back', 'text-amber-700 dark:text-amber-400'],
  ['shortAfter', 'Short after', 'text-rose-700 dark:text-rose-400'],
  ['excessAfter', 'Excess after', 'text-gray-700 dark:text-gray-200'],
  ['mbq', 'MBQ', 'text-gray-700 dark:text-gray-200'],
];

const STATUS_CHIP = {
  ALLOCATED: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300',
  YES: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300',
  PARTIAL: 'bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300',
  SKIPPED: 'bg-gray-200 text-gray-600 dark:bg-gray-700 dark:text-gray-300',
  NO: 'bg-gray-200 text-gray-600 dark:bg-gray-700 dark:text-gray-300',
};
// The columns drawn as a chip rather than as text — one per level, whichever says what happened.
const CHIP_COLS = new Set(['C52_ALLOC_STATUS', 'SHIPPED']);
// Free text that would otherwise stretch the row to the width of the screen.
const LONG_COLS = new Set(['C53_ALLOC_REMARKS', 'C54_SKIP_REASON', 'C139_ALLOC_REMARKS',
                           'C138_ALLOC_REASON', 'C137_LISTED_REASON', 'C21_ALC_GRID']);

/* THE FILTERS ARE THE MIS REPORT BUILDER'S PICKERS. One panel per column, headed by the column,
   with its own search box, All / Clear, a picked count and drag-to-select — the same component the
   report builder uses, so a filter is ticked the same way everywhere in MIS rather than one way
   here and another there. Two things are passed that the builder does not need: the values here
   are DATA (store codes, colours, skip families), so they are shown verbatim instead of through
   the measure/month label table, and the list is capped — MAJ CAT has 982 values at gen × colour
   — with the search box as the way past the cap.

   THE PANELS SIT UNDER FAMILY HEADINGS the level sends: what the run did, which store, which
   article. Nineteen pickers in one flat grid is a wall; three named blocks is a question. */
const asIs = (v) => v;
const FILTER_CAP = 400;

/* WHICH COLUMNS THIS PERSON READS, kept per grain. The three levels share no column vocabulary —
   C40_ALC_Q at variant is C46_ALC_Q_MACHINE at gen × colour — so one key per level, and a set
   saved on one tab says nothing about another. Both the sticky last-used set and the named
   presets hang off this id. */
const colPrefId = (lvl) => `sf-alloc:${lvl}`;

/* One breakdown table for the summary strip. Three cuts of the same run — what happened, why, and
   where — all read the same way, so they are one component rather than three blocks. Which three
   cuts they are is the level's own business and arrives with the summary.

   table-fixed, and the key column truncates: these keys are reason strings 45 characters long
   ("INELIGIBLE_R06_PRI_100;R09_HEADROOM_TRIVIAL;"), and an auto-width table let one of them push
   its numbers straight over the next card. */
function Breakdown({ title, rows, note, limit = 8 }) {
  const [all, setAll] = useState(false);
  const shown = all ? rows : (rows || []).slice(0, limit);
  const max = Math.max(1, ...(rows || []).map(r => r.rows || 0));
  return (
    <div className="min-w-0 rounded-lg border border-gray-200 dark:border-gray-700 p-2">
      <p className="text-[10px] uppercase tracking-wide text-gray-500 mb-1 truncate" title={note || ''}>
        {title}
      </p>
      <div className="overflow-x-auto">
        <table className="w-full table-fixed text-[11px] min-w-[400px]">
          <thead>
            <tr className="text-gray-400">
              <th className="w-[38%] text-left font-medium py-0.5">&nbsp;</th>
              <th className="text-right font-medium pl-2">rows</th>
              <th className="text-right font-medium pl-2">short bef.</th>
              <th className="text-right font-medium pl-2">alloc.</th>
              <th className="text-right font-medium pl-2">short aft.</th>
            </tr>
          </thead>
          <tbody>
            {(shown || []).map(r => (
              <tr key={r.key} className="border-t border-gray-100 dark:border-gray-700/60">
                <td className="py-0.5 pr-2 max-w-0">
                  <span className="relative block truncate" title={r.key}>
                    {/* The bar is the row COUNT, drawn behind the label: on nineteen reason
                        families the eye needs the shape before it reads the numbers. */}
                    <span className="absolute inset-y-0 left-0 bg-teal-500/15 rounded-sm"
                          style={{ width: `${Math.round(100 * (r.rows || 0) / max)}%` }} />
                    <span className="relative">{r.key}</span>
                  </span>
                </td>
                <td className="text-right tabular-nums pl-2">{nFmt(r.rows)}</td>
                <td className="text-right tabular-nums pl-2">{nFmt(r.shortBefore)}</td>
                <td className="text-right tabular-nums pl-2 text-emerald-700 dark:text-emerald-400">{nFmt(r.allocated)}</td>
                <td className="text-right tabular-nums pl-2 text-rose-700 dark:text-rose-400">{nFmt(r.shortAfter)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {(rows || []).length > limit && (
        <button onClick={() => setAll(a => !a)} className="mt-1 text-[10px] text-teal-600 hover:underline">
          {all ? 'show fewer' : `show all ${rows.length}`}
        </button>
      )}
    </div>
  );
}

/* Grains that have their OWN nav item (passed in as `fixedLevel`) rather than a tab on this page:
   ars_gen_clr is the raw BRONZE.ARS_ST_GEN_CLR extract, asked for as a separate Allocation entry. */
const OWN_PAGE_LEVELS = new Set(['ars_gen_clr']);

export default function SfAllocReport({ fixedLevel = null, title = 'Allocation' } = {}) {
  const [sp, setSp] = useSearchParams();
  // The grain lives in the URL, so a link to "the category gap on this run" is a link, not a
  // screenshot and an instruction.
  const level = fixedLevel || sp.get('level') || 'var_art';
  const [meta, setMeta] = useState(null);
  const [session, setSession] = useState('');
  const [conds, setConds] = useState({});         // {COL: {op, vals|v1|v2}} — one per column
  const [searchLive, setSearchLive] = useState('');
  const [search, setSearch] = useState('');
  const [res, setRes] = useState(null);
  const [totals, setTotals] = useState(null);
  const [summary, setSummary] = useState(null);
  const [busy, setBusy] = useState(false);
  const [busyStrip, setBusyStrip] = useState(false);
  const [page, setPage] = useState(1);
  const [sort, setSort] = useState({ col: '', dir: 'asc' });
  const [showFilters, setShowFilters] = useState(false);
  const [showCols, setShowCols] = useState(false);
  const [showHelp, setShowHelp] = useState(false);
  const [showSummary, setShowSummary] = useState(true);
  const [hidden, setHidden] = useState(() => new Set());
  const [colPrefLevel, setColPrefLevel] = useState('');   // the level whose saved set `hidden` holds
  const [presets, setPresets] = useState([]);
  const [presetName, setPresetName] = useState('');
  const [presetNaming, setPresetNaming] = useState(false);
  const [presetBusy, setPresetBusy] = useState(false);
  const [exporting, setExporting] = useState(false);
  const abort = useRef(null);
  const abortStrip = useRef(null);
  const colsRef = useRef(null);
  const fetched = useRef('');
  const valCache = useRef({});                    // `${level}|${session}|${col}` -> values

  useEffect(() => {
    const h = e => { if (colsRef.current && !colsRef.current.contains(e.target)) setShowCols(false); };
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, []);

  /* Params come back per LEVEL and per SESSION: the column spec is the level's, and the option
     lists are that run's own values, so switching either re-reads them rather than offering last
     week's waves against this week's rows. `fetched` keeps the pair from being asked for twice —
     the server resolving a blank session to the newest one writes it back into state, which would
     otherwise re-enter this effect. */
  useEffect(() => {
    const key = `${level}|${session}`;
    if (fetched.current === key) return;
    fetched.current = key;
    getSfAllocParams(level, session)
      .then(({ data }) => {
        setMeta(data);
        const list = data.sessions || [];
        // A session the new level does not have (the category view carries one the article views
        // do not) falls back to that level's newest rather than showing an empty grid.
        if (!session || !list.some(s => s.session === session)) {
          const first = list[0]?.session || '';
          if (first !== session) { fetched.current = `${level}|${first}`; setSession(first); }
        }
      })
      .catch(e => toast.error(e.response?.data?.detail || e.message));
  }, [level, session]);

  /* WHAT THIS PERSON LAST HAD SHOWING, restored per grain.

     SERVER-SIDE, NOT localStorage: the set is keyed on the JWT's user id (USER_TABLE_PREFS), so it
     follows the person to any machine and two people sharing one Windows login do not inherit each
     other's columns. On a first visit the fallback is the old behaviour — columns that are NULL or
     a constant on every row start hidden, a third of the category view.

     THE ROWS WAIT FOR IT. `ready` is gated on this landing, so the grid fires ONE query carrying
     the saved projection rather than one with the default and a second the moment the preference
     arrives — at 2.5M rows that saved scan is worth the millisecond. A prefs call that FAILS
     resolves the gate just the same: a preference nobody can read must not be able to stop the
     report. */
  useEffect(() => {
    const key = meta?.key;
    if (!key) return undefined;
    let gone = false;
    const known = new Set(meta.columns || []);
    const fallback = new Set(meta.deadCols || []);
    setColPrefLevel('');
    getTablePrefs(colPrefId(key))
      .then(({ data }) => {
        if (gone) return;
        const saved = data?.hidden_cols;
        // Intersected with the columns this level HAS: a set saved before the view moved must not
        // go on hiding a column that has since been renamed or dropped.
        setHidden(Array.isArray(saved) ? new Set(saved.filter(c => known.has(c))) : fallback);
      })
      .catch(() => { if (!gone) setHidden(fallback); })
      .then(() => { if (!gone) setColPrefLevel(key); });
    return () => { gone = true; };
  }, [meta?.key]);

  /* Saved the moment it settles. The picker has no OK button — it is a list of ticks — so a save
     behind a button is a set lost by navigating away. Debounced because clearing 33 columns one
     tick at a time is 33 writes, and held until the restore for THIS level has landed, or the
     default would be written over the saved set on its way in. */
  useEffect(() => {
    if (!colPrefLevel || colPrefLevel !== meta?.key) return undefined;
    const t = setTimeout(() => {
      saveTablePrefs(colPrefId(colPrefLevel), { hidden_cols: [...hidden] })
        .catch(() => { /* non-fatal: the page works, this visit just is not remembered */ });
    }, 800);
    return () => clearTimeout(t);
  }, [hidden, colPrefLevel, meta?.key]);

  // Millions of rows behind a LIKE: one query per keystroke is one scan per keystroke.
  useEffect(() => {
    const t = setTimeout(() => setSearch(searchLive), 450);
    return () => clearTimeout(t);
  }, [searchLive]);

  /* ONE condition per column, split by SHAPE at the last moment.
     A ticked list on one of the level's own filter columns is a `col_filters` entry: that path is
     cheaper, and it is the only one that understands the '(blank)' token those tick-lists offer.
     Everything else — an operator, or a list on a column outside that set — travels as a
     condition. Both are ANDed in the same WHERE, so the split changes nothing about meaning. */
  const { colFilters, condList } = useMemo(() => {
    const cf = {}; const cl = [];
    const tickable = new Set(meta?.filterCols || []);
    for (const [col, c] of Object.entries(conds)) {
      if (!c) continue;
      if (c.op === IN_OP && tickable.has(col) && c.vals?.length) cf[col] = c.vals;
      else cl.push({ col, op: c.op, v1: c.v1, v2: c.v2, vals: c.vals });
    }
    return { colFilters: cf, condList: cl };
  }, [conds, meta]);

  useEffect(() => { setPage(1); }, [level, session, colFilters, condList, search]);

  // The spec has to have caught up with the tab before anything is requested: a column list from
  // the old level would be rejected by the new one, correctly and noisily. And this user's saved
  // columns have to be in hand, so the first request already carries the projection they want.
  const ready = meta?.key === level && colPrefLevel === level;
  const scope = useMemo(() => ({ level, session: session || null, col_filters: colFilters,
                                 conds: condList, search: search || null }),
                        [level, session, colFilters, condList, search]);

  /* Families as the level spells them, each picker's options pre-shaped for PickList. Built once
     per spec rather than inside the render: a fresh {col: values} object every render would make
     the picker re-flatten a thousand values on every keystroke elsewhere on the page. */
  const filterFams = useMemo(() => {
    if (!ready) return [];
    const fams = meta.filterGroups?.length
      ? meta.filterGroups
      : [{ title: 'Filters', cols: meta.filterCols || [] }];
    return fams.map(f => ({
      title: f.title,
      cols: (f.cols || []).map(c => ({ col: c, groups: { [c]: meta.options?.[c] || [] } })),
    })).filter(f => f.cols.length);
  }, [ready, meta]);

  const allCols = useMemo(() => (ready ? meta.columns : []) || [], [ready, meta]);
  const essentials = useMemo(() => (ready ? meta.essentials : []) || [], [ready, meta]);
  const deadCols = useMemo(() => new Set((ready ? meta.deadCols : []) || []), [ready, meta]);
  const help = LEVEL_HELP[level] || LEVEL_HELP.var_art;
  // The projection is sent with the request, so a hidden column is never fetched, subtotalled or
  // exported — 137 columns × 4.9M rows is a lot of bytes to move and then throw away.
  const projection = useMemo(() => (hidden.size ? allCols.filter(c => !hidden.has(c)) : null),
                             [hidden, allCols]);

  const load = useCallback(async () => {
    if (!ready) return;
    abort.current?.abort();
    const ac = new AbortController(); abort.current = ac;
    setBusy(true);
    try {
      const { data } = await getSfAllocResult(
        { ...scope, page, limit: PAGE_SIZE, sort_col: sort.col || null, sort_dir: sort.dir,
          columns: projection },
        ac.signal);
      // Only the CURRENT request may land: a superseded one arriving late would overwrite newer
      // rows and clear `busy` while this one is still running.
      if (abort.current === ac) setRes(data);
    } catch (e) {
      if (e.name !== 'CanceledError') toast.error(e.response?.data?.detail || e.message);
    } finally { if (abort.current === ac) setBusy(false); }
  }, [ready, scope, page, sort, projection]);
  useEffect(() => { load(); }, [load]);

  /* The strip is loaded AFTER the rows and on its own request. Both halves are aggregates over
     the whole filtered set — millions of rows unfiltered — and holding the grid until they land
     would make every filter change feel like the slowest of the three queries. The totals carry
     the projection too: gen × colour has 98 measures across five roll-up blocks, and totalling
     the ones nobody is looking at costs a window sort each and buys nothing. */
  useEffect(() => {
    if (!ready) return undefined;
    abortStrip.current?.abort();
    const ac = new AbortController(); abortStrip.current = ac;
    setBusyStrip(true); setTotals(null); setSummary(null);
    /* A failed strip is reported once and leaves the grid alone: the rows are the page, and a
       toast per half would fire twice for one dead warehouse. A cancelled request is not a
       failure — it is this effect superseding itself. */
    const soft = (p) => p.then(r => r.data).catch(e => {
      if (e.name !== 'CanceledError' && abortStrip.current === ac) {
        toast.error(e.response?.data?.detail || e.message, { id: 'alloc-strip' });
      }
      return null;
    });
    Promise.all([
      soft(getSfAllocSummary(scope, ac.signal)),
      soft(getSfAllocTotals({ ...scope, columns: projection }, ac.signal)),
    ]).then(([s, t]) => {
      if (abortStrip.current !== ac) return;
      setSummary(s); setTotals(t); setBusyStrip(false);
    });
    return () => ac.abort();
  }, [ready, scope, projection]);

  const cols = useMemo(() => (res?.columns || allCols).filter(c => !hidden.has(c)),
                       [res, allCols, hidden]);
  const measures = useMemo(() => new Set(res?.measures || meta?.measures || []), [res, meta]);
  const pcts = useMemo(() => new Set(res?.pctCols || meta?.pctCols || []), [res, meta]);
  const totalPages = res ? Math.max(1, Math.ceil(res.total / PAGE_SIZE)) : 1;
  const condCols = useMemo(() => Object.keys(conds).filter(c => conds[c]), [conds]);
  const filtered = condCols.length > 0 || !!search;
  const sesMeta = (meta?.sessions || []).find(s => s.session === (res?.session || session));
  const L = useCallback((c) => allocLabel(level, c), [level]);
  const N = useCallback((c) => allocNote(level, c), [level]);

  /* ── NAMED SELECTIONS ─────────────────────────────────────────────────────────────────────
     The sticky set above remembers ONE thing: what you had last. A person who reads this page
     three ways — the allocation check, the MSA pool, the skip audit — wants three, by name, and
     switching between them is one click rather than 80 ticks. Same store as the D-Report picker
     (USER_COL_PRESETS), keyed per user per grain.

     A preset holds the columns to SHOW, not the ones to hide. That is what survives the view
     gaining a column: a positive list keeps meaning exactly what it said, while a saved hide-list
     would quietly show every column added since. */
  const visibleCols = useMemo(() => allCols.filter(c => !hidden.has(c)), [allCols, hidden]);

  useEffect(() => {
    if (!ready) return undefined;
    let gone = false;
    getColPresets(colPrefId(level))
      .then(({ data }) => { if (!gone) setPresets(data?.presets || []); })
      .catch(() => { /* non-fatal: the picker still works, just without saved sets */ });
    return () => { gone = true; };
  }, [ready, level]);

  const applyPreset = (p) => {
    const want = new Set((p.cols || []).filter(c => allCols.includes(c)));
    if (!want.size) { toast.error(`“${p.name}” names no column this grain carries`); return; }
    setHidden(new Set(allCols.filter(c => !want.has(c))));
    const lost = (p.cols || []).length - want.size;
    if (lost > 0) toast(`Applied “${p.name}” — ${want.size} shown, ${lost} no longer in this view`, { icon: 'ℹ️' });
    else toast.success(`Applied “${p.name}” (${want.size} columns)`);
  };

  const savePreset = async () => {
    const name = presetName.trim();
    if (!name) { toast.error('Name the selection first'); return; }
    if (!visibleCols.length) { toast.error('Nothing is showing — tick the columns you want first'); return; }
    setPresetBusy(true);
    try {
      await saveColPreset(colPrefId(level), name, visibleCols);
      const { data } = await getColPresets(colPrefId(level));
      setPresets(data?.presets || []);
      setPresetNaming(false); setPresetName('');
      toast.success(`Saved “${name}” (${visibleCols.length} columns)`);
    } catch (e) {
      toast.error('Save failed: ' + (e.response?.data?.error || e.message));
    } finally { setPresetBusy(false); }
  };

  const removePreset = async (p) => {
    setPresetBusy(true);
    try {
      await deleteColPreset(colPrefId(level), p.id);
      setPresets(prev => prev.filter(x => x.id !== p.id));
    } catch (e) {
      toast.error('Delete failed: ' + (e.response?.data?.error || e.message));
    } finally { setPresetBusy(false); }
  };

  const setCond = useCallback((col, cond) => {
    setConds(prev => {
      const n = { ...prev };
      if (cond) n[col] = cond; else delete n[col];
      return n;
    });
  }, []);

  /* The tick-list behind "Is any of" in a header menu.
     A column the Filters panel already lists has its values in hand — they came down with the
     params in one pass — so opening its menu costs nothing. Anything else is one DISTINCT, asked
     for only when someone opens that menu, and cached for as long as the run is on screen. */
  const loadValues = useCallback(async (col) => {
    const packed = meta?.options?.[col];
    if (packed) return packed;
    const key = `${level}|${session}|${col}`;
    if (valCache.current[key]) return valCache.current[key];
    const { data } = await getSfAllocColValues({ level, session: session || null, col });
    if (data.truncated) {
      toast(`${L(col)} has more than ${data.values.length} distinct values — the list is cut off. `
            + 'Use Contains for the rest.', { icon: '✂️', duration: 7000 });
    }
    valCache.current[key] = data.values || [];
    return valCache.current[key];
  }, [meta, level, session, L]);

  const switchLevel = (k) => {
    if (k === level) return;
    // Filters, sort and column choices are all named in the OLD level's vocabulary; carrying them
    // across would either error or silently mean something else. The session and the search box
    // survive, because those are the run and the store you were looking at.
    setConds({}); setSort({ col: '', dir: 'asc' }); setPage(1); setRes(null);
    setTotals(null); setSummary(null);
    const n = new URLSearchParams(sp); n.set('level', k);
    setSp(n, { replace: true });
  };

  const doExport = async () => {
    const n = res?.total || 0;
    if (n > 500_000 && !window.confirm(
      `${nFmt(n)} rows will be written. That is a large file and takes a few minutes — `
      + 'filter first if you only need part of the run. Continue?')) return;
    setExporting(true);
    const t = toast.loading(`Building CSV — ${nFmt(n)} row(s)…`);
    try {
      const { data } = await exportSfAlloc({ ...scope, columns: projection });
      const tag = String(res?.session || session || '').replace(/[^\w]+/g, '_');
      save(data, `ARS_ALLOCATION_${level.toUpperCase()}_${tag}.csv`);
      toast.success('Downloaded', { id: t });
    } catch (e) {
      let msg = e.response?.data?.error || e.response?.data?.detail || e.message;
      if (e.response?.data instanceof Blob) {
        try { msg = JSON.parse(await e.response.data.text()).error || msg; } catch { /* keep msg */ }
      }
      toast.error(msg, { id: t, duration: 12000 });
    } finally { setExporting(false); }
  };

  const head = summary?.headline || {};
  const headCols = meta?.headline || {};
  const btnCls = 'inline-flex items-center gap-1.5 rounded-lg border border-gray-300 '
               + 'dark:border-gray-600 px-3 py-2 text-xs font-semibold hover:bg-gray-50 '
               + 'dark:hover:bg-gray-800 disabled:opacity-50';

  return (
    <div className="p-4 sm:p-6 space-y-4 max-w-full">
      <div>
        <h1 className="flex items-center gap-2 text-xl sm:text-2xl font-bold text-gray-800 dark:text-gray-100">
          <Truck className="text-teal-500 shrink-0" size={24} />
          Snowflake MIS — {title}
        </h1>
        <p className="mt-1 text-sm text-gray-500 dark:text-gray-400 max-w-5xl">
          What the ARS run decided. Pick a <span className="font-semibold">session</span> — a run is
          a single decision taken at one instant, so there is no date range here and every number
          belongs to that one run — and a <span className="font-semibold">grain</span>. {help.blurb}
        </p>
        <button onClick={() => setShowHelp(h => !h)}
          className="mt-1 inline-flex items-center gap-1 text-xs text-teal-600 dark:text-teal-400 hover:underline">
          <Info size={12} /> How to read these numbers {showHelp ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        </button>
        {showHelp && (
          <div className="mt-2 rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-3 text-xs text-gray-600 dark:text-gray-300 space-y-2 max-w-5xl">
            {help.points.map(([lead, rest]) => (
              <p key={lead} className="flex gap-1.5">
                {lead.startsWith('FR % before') && (
                  <AlertTriangle size={14} className="shrink-0 mt-0.5 text-amber-500" />
                )}
                <span><b>{lead}</b> {rest}</span>
              </p>
            ))}
            <p><b>Subtotals follow four rules, and the strip labels each column.</b> Quantities are
              summed (Σ). Percentages and article attributes are averaged (x̄) — adding a percentage
              across millions of rows means nothing. <b>Pooled</b> columns (¹) are a DC or roll-up
              figure repeated onto every row beneath it, so they are counted once per key: summed
              down the grid, one measured session inflated the variant MSA pool 38-fold and the
              gen × colour DC allocation 200-fold. A pooled percentage (¹x̄) is averaged per key.</p>
            <p><b>Every column header filters and sorts</b>, the way a spreadsheet does: tick its
              values, or use Contains / Begins with / Between / Is blank. One condition per column,
              and the chips under the toolbar are the full list of them.</p>
            <p><b>Blank cells are blank in the source</b> — a dash means no value, never a measured
              zero. Columns that are empty on every row are hidden until you ask for them in the
              Columns menu, where they are marked.</p>
          </div>
        )}
      </div>

      {/* The three grains. Same run, same filters underneath — this is a zoom control, not three
          reports, which is why it sits above the session picker rather than in the nav. */}
      {!fixedLevel && <div className="-mx-1 overflow-x-auto px-1 pb-1">
        <div className="flex gap-1 w-max">
          {(meta?.levels || []).filter(lv => !OWN_PAGE_LEVELS.has(lv.key)).map(lv => (
            <button key={lv.key} onClick={() => switchLevel(lv.key)}
              title={`${lv.grain} — ${lv.view}`}
              className={`whitespace-nowrap rounded-lg px-3 py-1.5 text-xs font-semibold border transition ${
                lv.key === level
                  ? 'bg-teal-600 text-white border-teal-600 shadow-sm'
                  : 'bg-white dark:bg-gray-800 text-gray-600 dark:text-gray-300 border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-700'}`}>
              {lv.label}
            </button>
          ))}
          {!meta && <span className="text-xs text-gray-400 py-1.5">loading grains…</span>}
        </div>
      </div>}

      <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-3 space-y-2">
        <div className="flex flex-wrap items-end gap-2">
          <label className="flex flex-col gap-0.5 min-w-0 flex-1 sm:flex-none">
            <span className="text-[9px] uppercase tracking-wide text-gray-500">Allocation session</span>
            <select value={session} onChange={e => setSession(e.target.value)}
              className="w-full sm:w-[320px] text-xs font-mono border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-2 bg-white dark:bg-gray-800">
              {(meta?.sessions || []).map(s => (
                <option key={s.session} value={s.session}>
                  {s.session}{s.approvedAt ? ` · approved ${String(s.approvedAt).slice(0, 16)}` : ''}
                  {` · ${Number(s.rows).toLocaleString('en-IN')} rows`}
                </option>
              ))}
              {!meta && <option value="">loading…</option>}
            </select>
          </label>

          <div className="flex min-w-0 flex-1 sm:flex-none items-center gap-1.5 border border-gray-300 dark:border-gray-600 rounded-lg px-2 bg-white dark:bg-gray-800">
            <Search size={13} className="text-gray-400 shrink-0" />
            <input value={searchLive} onChange={e => setSearchLive(e.target.value)}
              placeholder={(meta?.searchCols || []).map(c => L(c)).join(', ') || 'search…'}
              title={`Searches ${(meta?.searchCols || []).join(', ')}`}
              className="min-w-0 flex-1 sm:w-64 text-xs py-2 bg-transparent focus:outline-none" />
            {searchLive && (
              <button onClick={() => setSearchLive('')} className="text-gray-400 hover:text-gray-600">
                <X size={12} />
              </button>
            )}
          </div>

          <button onClick={load} disabled={busy || !ready} className={btnCls}>
            {busy ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />} Refresh
          </button>

          <div className="ml-auto flex flex-wrap items-end gap-2">
            <div className="relative" ref={colsRef}>
              <button onClick={() => setShowCols(v => !v)} className={btnCls}>
                <Columns3 size={13} /> Columns
                {hidden.size > 0 && (
                  <span className="rounded-full bg-teal-500 text-white px-1.5 text-[10px]">{allCols.length - hidden.size}</span>
                )}
              </button>
              {showCols && (
                <div className="absolute z-50 right-0 top-full mt-1 w-[min(340px,calc(100vw-2rem))] max-h-[60vh] overflow-y-auto bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-xl shadow-2xl p-2">
                  {/* Your own, on the server, per grain — so they follow you to any machine and
                      nobody else's sets are in the way. What is showing now is already remembered
                      without any of this; these are for keeping SEVERAL. */}
                  <div className="mb-2 border border-gray-100 dark:border-gray-700 rounded-lg bg-gray-50/70 dark:bg-gray-900/40 p-2">
                    <div className="flex items-center gap-1.5 mb-1">
                      <Bookmark size={11} className="text-teal-500 shrink-0" />
                      <span className="text-[10px] font-bold uppercase tracking-wide text-gray-500 dark:text-gray-400">
                        My saved selections
                      </span>
                      <button onClick={() => { setPresetNaming(v => !v); setPresetName(''); }}
                        disabled={!visibleCols.length}
                        title={visibleCols.length ? 'Save what is showing now under a name'
                                                  : 'Tick some columns first'}
                        className="ml-auto text-[10px] font-semibold text-teal-600 dark:text-teal-400 hover:underline disabled:text-gray-300 disabled:no-underline">
                        + Save current ({visibleCols.length})
                      </button>
                    </div>
                    {presetNaming && (
                      <div className="flex items-center gap-1.5 mb-1.5">
                        <input autoFocus value={presetName} onChange={e => setPresetName(e.target.value)}
                          onKeyDown={e => { if (e.key === 'Enter') savePreset(); if (e.key === 'Escape') setPresetNaming(false); }}
                          placeholder="Name it (e.g. Skip audit)" maxLength={100}
                          className="flex-1 min-w-0 text-xs border border-gray-300 dark:border-gray-600 rounded-md px-2 py-1 bg-white dark:bg-gray-800 focus:outline-none focus:border-teal-400" />
                        <button onClick={savePreset} disabled={presetBusy}
                          className="text-[11px] font-semibold px-2 py-1 rounded-md bg-teal-600 text-white hover:bg-teal-700 disabled:opacity-50">
                          {presetBusy ? '…' : 'Save'}
                        </button>
                      </div>
                    )}
                    {presets.length === 0 ? (
                      <p className="text-[10px] text-gray-400 py-0.5">
                        None yet — tick the columns you want, then “Save current”.
                      </p>
                    ) : (
                      <div className="flex flex-wrap gap-1">
                        {presets.map(p => (
                          <span key={p.id}
                            className="inline-flex items-center gap-1 bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-600 rounded-full pl-2 pr-1 py-0.5 hover:border-teal-300 transition">
                            <button onClick={() => applyPreset(p)}
                              title={`Show these ${(p.cols || []).length} column(s)`}
                              className="text-[11px] text-gray-700 dark:text-gray-200 hover:text-teal-700 dark:hover:text-teal-400 max-w-[140px] truncate">
                              {p.name} <span className="text-gray-400">({(p.cols || []).length})</span>
                            </button>
                            <button onClick={() => removePreset(p)} disabled={presetBusy}
                              title="Delete this selection"
                              className="text-gray-300 hover:text-rose-500 disabled:opacity-40"><X size={10} /></button>
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                  <div className="flex gap-2 pb-2 mb-1 border-b border-gray-100 dark:border-gray-700 text-[11px]">
                    <button onClick={() => setHidden(new Set())} className="text-teal-600 hover:underline">
                      all {allCols.length}
                    </button>
                    <button onClick={() => setHidden(new Set(deadCols))}
                      title="Every column that carries a value — the ones that are NULL or a constant on every row stay hidden"
                      className="text-teal-600 hover:underline">hide empty</button>
                    <button onClick={() => setHidden(new Set(allCols.filter(c => !essentials.includes(c))))}
                      title="Store, article, MBQ, stock, the gap, what shipped and why not"
                      className="text-teal-600 hover:underline">essentials</button>
                    <span className="ml-auto text-gray-400">{allCols.length - hidden.size} shown</span>
                  </div>
                  {/* Said out loud, because a preference that saves itself silently is one nobody
                      trusts — and one people re-tick on every visit. */}
                  <p className="text-[10px] text-gray-400 px-1 pb-1.5 leading-snug">
                    Kept for you on this tab — it reopens with whatever is showing now.
                  </p>
                  {allCols.map(c => (
                    <button key={c} type="button"
                      onClick={() => setHidden(h => {
                        const n = new Set(h);
                        if (n.has(c)) n.delete(c); else n.add(c);
                        return n;
                      })}
                      title={`${c}${N(c) ? ` — ${N(c)}` : ''}`}
                      className="flex w-full items-center gap-2 text-xs px-1.5 py-1 rounded text-left hover:bg-gray-100 dark:hover:bg-gray-700">
                      <span className={`w-3 h-3 shrink-0 rounded border ${hidden.has(c) ? 'border-gray-300 dark:border-gray-500' : 'bg-teal-500 border-teal-500'}`} />
                      <span className={`truncate ${deadCols.has(c) ? 'text-gray-400 italic' : ''}`}>{L(c)}</span>
                      {deadCols.has(c) && <EyeOff size={10} className="shrink-0 text-gray-400" />}
                      <span className="ml-auto text-[9px] text-gray-400 font-mono shrink-0">{c.split('_')[0]}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>

            <button onClick={doExport} disabled={exporting || !res || !pageCan('export')}
              title={!pageCan('export') ? pageDenyTitle('export')
                : (filtered ? 'Carries the filters and search this page is showing. ' : '')
                  + 'Raw C-numbered headers, so the file is queryable against the view.'}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold text-white disabled:opacity-50 ${
                filtered ? 'bg-violet-600 hover:bg-violet-700' : 'bg-emerald-600 hover:bg-emerald-700'}`}>
              {exporting ? <Loader2 size={13} className="animate-spin" />
                         : filtered ? <Filter size={13} /> : <Download size={13} />}
              Export CSV{filtered && <span className="font-normal opacity-85">· filtered</span>}
            </button>
          </div>
        </div>

        <p className="text-xs text-gray-500">
          {res ? <>{nFmt(res.total)} row(s){filtered ? ' after filters' : ''}
            {sesMeta?.loadedAt ? ` · loaded ${String(sesMeta.loadedAt).slice(0, 16)}` : ''}</> : ''}
        </p>

        {/* Every filter on the page, in one row, each one clearable where it is read. A header
            condition is invisible until you scroll back to its column; these chips are what stop
            a filtered grid from looking like a wrong one. */}
        {condCols.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 pt-1">
            {condCols.map(c => (
              <span key={c}
                className="inline-flex max-w-full items-center gap-1 rounded-full border border-teal-300 dark:border-teal-700 bg-teal-50 dark:bg-teal-900/20 pl-2 pr-1 py-0.5 text-[11px] text-teal-800 dark:text-teal-200">
                <span className="truncate" title={`${c} ${condLabel(conds[c])}`}>
                  <b>{L(c)}</b> {condLabel(conds[c])}
                </span>
                <button onClick={() => setCond(c, null)} className="rounded-full p-0.5 hover:bg-teal-200 dark:hover:bg-teal-800">
                  <X size={11} />
                </button>
              </span>
            ))}
            <button onClick={() => setConds({})}
              className="text-[11px] text-rose-600 dark:text-rose-400 hover:underline px-1">
              clear all
            </button>
          </div>
        )}

        <div className="pt-2 border-t border-gray-100 dark:border-gray-700">
          <button onClick={() => setShowFilters(v => !v)}
            className="flex items-center gap-1.5 text-xs text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200">
            <SlidersHorizontal size={13} /> Filters
            {condCols.length > 0 && (
              <span className="rounded-full bg-teal-500 text-white px-1.5 py-0.5 text-[10px] font-semibold">{condCols.length}</span>
            )}
            {showFilters ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            <span className="text-[10px] text-gray-400 hidden sm:inline">
              — or use the menu on any column header
            </span>
          </button>
          {showFilters && (
            <div className="mt-2 space-y-3">
              {filterFams.map(fam => {
                // Any condition counts, not just a ticked list: a column narrowed from its header
                // menu is narrowed, and a family that stayed silent about it would be lying.
                const on = fam.cols.filter(({ col }) => conds[col]).length;
                return (
                  <div key={fam.title}>
                    <div className="flex items-center gap-2 mb-1">
                      <p className="text-[10px] font-semibold uppercase tracking-wide text-gray-400">
                        {fam.title}
                      </p>
                      <span className="h-px flex-1 bg-gray-100 dark:bg-gray-700" />
                      {on > 0 && (
                        <span className="text-[10px] text-teal-600 dark:text-teal-400">
                          {on} filtered
                        </span>
                      )}
                    </div>
                    <div className="grid gap-2 grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5">
                      {fam.cols.map(({ col, groups }) => (
                        <PickList key={col} title={L(col)} note={N(col)} groups={groups}
                          labelOf={asIs} cap={FILTER_CAP} height="max-h-44"
                          value={conds[col]?.op === IN_OP ? conds[col].vals : []}
                          onChange={vals => setCond(col, vals.length ? { op: IN_OP, vals } : null)} />
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* The run, in one strip: the headline, then the three cuts of the gap. Over the WHOLE
          filtered set, never the visible page. */}
      <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800">
        <button onClick={() => setShowSummary(v => !v)}
          className="flex w-full items-center gap-2 px-3 py-2 text-xs font-semibold text-gray-600 dark:text-gray-300">
          {showSummary ? <ChevronDown size={13} className="shrink-0" /> : <ChevronRight size={13} className="shrink-0" />}
          <span className="shrink-0">Where the gap is</span>
          {busyStrip && <Loader2 size={12} className="animate-spin text-gray-400 shrink-0" />}
          {!busyStrip && summary && (
            <span className="font-normal text-gray-500 truncate text-left">
              · {nFmt(head.rows)} rows
              {(meta?.countDims || []).map(d => ` · ${nFmt(head[d.slot])} ${d.label}`).join('')}
              {' '}· gap closed {pFmt(head.gapClosedPct)}
            </span>
          )}
        </button>
        {showSummary && (
          <div className="px-3 pb-3 space-y-3">
            <div className="grid gap-2 grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 2xl:grid-cols-6">
              {HEAD_ORDER.filter(([slot]) => headCols[slot]).map(([slot, label, cls]) => (
                <div key={slot} title={`${label} — ${headCols[slot]}`}
                  className="min-w-0 rounded-lg border border-gray-200 dark:border-gray-700 px-3 py-1.5">
                  <p className="text-[10px] uppercase tracking-wide text-gray-500 truncate">{label}</p>
                  <p className={`text-sm font-semibold tabular-nums truncate ${cls}`}>{nFmt(head[slot])}</p>
                </div>
              ))}
              {headCols.stockBefore && headCols.stockAfter && (
                <div title={`${headCols.stockBefore} → ${headCols.stockAfter}`}
                  className="min-w-0 sm:col-span-2 rounded-lg border border-gray-200 dark:border-gray-700 px-3 py-1.5">
                  <p className="text-[10px] uppercase tracking-wide text-gray-500 truncate">Stock before → after</p>
                  <p className="text-sm font-semibold tabular-nums truncate text-gray-700 dark:text-gray-200">
                    {nFmt(head.stockBefore)} → {nFmt(head.stockAfter)}
                  </p>
                </div>
              )}
              <div className="min-w-0 rounded-lg border border-teal-200 dark:border-teal-800 bg-teal-50 dark:bg-teal-900/20 px-3 py-1.5"
                title="Short before minus short after, over short before — how much of the shortfall this run actually closed.">
                <p className="text-[10px] uppercase tracking-wide text-teal-700 dark:text-teal-300 truncate">Gap closed</p>
                <p className="text-sm font-semibold tabular-nums text-teal-700 dark:text-teal-300">
                  {pFmt(head.gapClosedPct)}
                </p>
              </div>
            </div>
            <div className="grid gap-3 grid-cols-1 lg:grid-cols-2">
              {(summary?.breakdowns || []).map(b => (
                <Breakdown key={b.slot} title={b.title} note={b.note} rows={b.rows}
                  limit={b.rows?.length > 14 ? 10 : 8} />
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Column subtotals, with the rule each one followed. Σ sums, x̄ averages, ¹ means the value
          was counted once per key and ¹x̄ averaged once per key — see the tooltip on those. */}
      {totals?.totals && (
        <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900 px-3 py-2 text-xs">
          <div className="flex flex-wrap gap-x-5 gap-y-1 max-h-24 overflow-y-auto">
            <span className="font-semibold uppercase tracking-wide text-gray-500 shrink-0">
              Totals · {nFmt(totals.rows)} row(s)
            </span>
            {(meta?.measures || []).filter(m => !hidden.has(m)).map(m => {
              const rule = totals.rule?.[m];
              const dedup = rule === 'dedup' || rule === 'dedup-avg';
              const mark = rule === 'avg' ? 'x̄' : rule === 'dedup' ? '¹' : rule === 'dedup-avg' ? '¹x̄' : 'Σ';
              const key = totals.dedupKeys?.[m];
              return (
                <span key={m} className="text-gray-600 dark:text-gray-300 whitespace-nowrap"
                  title={rule === 'avg' ? `Average across the filtered rows — ${L(m)} is a ratio or an attribute, and summing it would mean nothing.`
                    : dedup ? `${rule === 'dedup-avg' ? 'Averaged' : 'Counted'} ONCE per ${key ? key.map(k => L(k)).join(' × ') : 'key'} — this is a pooled figure repeated onto every row beneath that key, so summing it down the grid multiplies it.`
                    : `Sum across the filtered rows.`}>
                  <span className="text-gray-400 mr-0.5">{mark}</span>
                  {L(m)}{' '}
                  <span className="font-semibold tabular-nums">
                    {pcts.has(m) ? pFmt(totals.totals[m]) : nFmt(totals.totals[m])}
                  </span>
                </span>
              );
            })}
          </div>
        </div>
      )}

      <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 overflow-hidden">
        <div className="flex items-center justify-between gap-2 px-3 py-2 border-b border-gray-200 dark:border-gray-700 text-xs">
          <span className="text-gray-500 truncate">
            {busy ? <><Loader2 size={12} className="inline animate-spin mr-1" />loading…</>
                  : res ? `showing ${res.rows.length} of ${nFmt(res.total)}` : ''}
          </span>
          <span className="flex items-center gap-2 shrink-0">
            <button onClick={() => setPage(p => Math.max(1, p - 1))} disabled={page <= 1 || busy}
              className="px-2 py-1 rounded border border-gray-300 dark:border-gray-600 disabled:opacity-40">Prev</button>
            <span className="text-gray-500 whitespace-nowrap">page {nFmt(page)} / {nFmt(totalPages)}</span>
            <button onClick={() => setPage(p => Math.min(totalPages, p + 1))} disabled={page >= totalPages || busy}
              className="px-2 py-1 rounded border border-gray-300 dark:border-gray-600 disabled:opacity-40">Next</button>
          </span>
        </div>
        <div className="overflow-auto" style={{ maxHeight: '62vh' }}>
          <table className="min-w-full text-xs border-separate border-spacing-0">
            <thead className="sticky top-0 z-20">
              <tr>
                {cols.map((c, ci) => {
                  const meas = measures.has(c);
                  const cond = conds[c];
                  return (
                    /* The FIRST column is frozen: at 137 columns the store code is off-screen by
                       the time you have scrolled to the figure you came for, and a row of numbers
                       with nothing to name it is unreadable. */
                    <th key={c}
                      title={`${c}${N(c) ? `\n\n${N(c)}` : ''}`}
                      className={`group border-b border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900 px-2 py-2 whitespace-nowrap font-semibold ${
                        ci === 0 ? 'sticky left-0 z-30 border-r' : ''} ${
                        meas ? 'text-right text-teal-700 dark:text-teal-300'
                             : 'text-left text-gray-700 dark:text-gray-200'}`}>
                      {/* The menu sits on the OUTER edge of the header — right of a text column,
                          left of a right-aligned numeric one — so it never lands between the
                          label and the number it belongs to. */}
                      <span className={`inline-flex items-center gap-1 ${meas ? 'flex-row-reverse' : ''}`}>
                        {c === 'C41_FR_PCT_BEFORE' && <AlertTriangle size={10} className="text-amber-500" />}
                        <span className={cond ? 'text-teal-700 dark:text-teal-300' : ''}>{L(c)}</span>
                        {sort.col === c && (sort.dir === 'asc' ? <ArrowUp size={10} /> : <ArrowDown size={10} />)}
                        <ColumnMenu col={c} label={L(c)} meas={meas}
                          sortCol={sort.col} sortDir={sort.dir}
                          onSort={(col, dir) => setSort({ col, dir })}
                          cond={cond} onCond={setCond} loadValues={loadValues} />
                      </span>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {(res?.rows || []).map((r, i) => (
                <tr key={i} className="odd:bg-white even:bg-gray-50/60 dark:odd:bg-gray-800 dark:even:bg-gray-800/50 hover:bg-teal-50/60 dark:hover:bg-teal-900/20">
                  {r.map((v, j) => {
                    const c = res.columns[j];
                    if (hidden.has(c)) return null;
                    const first = c === cols[0];
                    const blank = v === '' || v === null || v === undefined;
                    const stick = first
                      ? 'sticky left-0 z-10 bg-inherit border-r border-gray-200 dark:border-gray-700 font-medium'
                      : '';
                    if (CHIP_COLS.has(c)) {
                      return (
                        <td key={j} className={`px-2 py-1 whitespace-nowrap border-b border-gray-100 dark:border-gray-700/60 ${stick}`}>
                          <span className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${STATUS_CHIP[v] || ''}`}>
                            {blank ? '—' : v}
                          </span>
                        </td>
                      );
                    }
                    return (
                      <td key={j} title={LONG_COLS.has(c) ? String(v || '') : undefined}
                        className={`px-2 py-1 whitespace-nowrap border-b border-gray-100 dark:border-gray-700/60 ${stick} ${
                          measures.has(c) ? 'text-right tabular-nums' : ''} ${
                          blank ? 'text-gray-300 dark:text-gray-600' : ''} ${
                          LONG_COLS.has(c) ? 'max-w-[280px] truncate' : ''}`}>
                        {blank ? '—' : pcts.has(c) ? pFmt(v) : measures.has(c) ? nFmt(v) : v}
                      </td>
                    );
                  })}
                </tr>
              ))}
              {!busy && res && !res.rows.length && (
                <tr><td colSpan={cols.length || 1} className="px-3 py-6 text-center text-gray-400">
                  {filtered ? 'No rows match these filters. Clear a chip above to widen it.'
                            : 'This session has no rows loaded.'}
                </td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
