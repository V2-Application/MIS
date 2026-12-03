import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { Loader2, RefreshCw, Download, Truck, Search, ArrowUp, ArrowDown, X, Info,
         SlidersHorizontal, ChevronDown, ChevronRight, FolderOpen, Filter, Columns3,
         AlertTriangle, Plus, Pencil } from 'lucide-react';
import toast from 'react-hot-toast';
import { getScmReports, getScmParams, getScmResult, getScmValues, exportScm, scmDumpNow,
         misDumpStatus } from '../services/api';
import { pageCan, pageDenyTitle } from '../services/permGate';
import ScmViewEditor from '../components/ScmViewEditor';

/* Snowflake MIS — SCM REPORT.

   SEVEN SUPPLY-CHAIN VIEWS, ONE PAGE: scanning per hours, HU clearance, the PRD outstanding list,
   inbound stock in transit, the Wazirpur dispatch register, V01 storage-type stock and picking vs
   pending - plus, from db-scripts/391, the DH24 daily bin movement, GRC vs putaway and the REC-4
   purchase register. db-scripts/387 and 391 publish them in V2RETAIL.SILVER, reproduced in SQL from the SCM team's
   manual workbooks and validated row-for-row against them; ml-engine/app/routes/sf_scm.py reads
   them and this page is the grid over that.

   ONE PAGE AND NOT SEVEN TABS. Every one of the seven is the same shape — a flat view, a tick-list
   of low-cardinality dimensions, a search box, a totals strip and (for five of them) an anchor on
   a date. What differs is a column catalogue, which the engine publishes on /params, so this file
   holds no copy of any view's columns: switching report re-reads the catalogue and the whole
   toolbar re-shapes itself. Seven pages would have been seven copies of this file that drift.

   THE ANCHOR IS THE ONE THING THAT REALLY DIFFERS, and the engine says which kind each report has:

     run    RUN_DATE is a discrete daily EXTRACT and the report IS one run — PRD and inbound
            in-transit. Two runs in one grid would count every HU still open on both days twice, so
            the control is a single-select of the runs that exist, defaulting to the newest.
     date   A real range — HU creation, the scan day, the gate-exit day. It opens on a trailing
            window ending at the view's OWN latest date, never at today: ZWM_HU_BIN stopped loading
            on 18-Jun-2026, and a today-anchored default would open the scanning report empty for
            ever and read as a broken page rather than a stalled feed.
     none   The view is the current position — V01 stock, picking vs pending. No control at all,
            because there is nothing to choose.

   WHAT THE NOTE BANNER IS FOR. Three of these seven carry a caveat that changes how a number
   should be READ — the scan feed is stalled, so picking-vs-pending's ACH% is always 0; PRD's CLA
   BIN is 58% filled; the Wazirpur register's HU count undercounts. Those are printed above the
   grid, from the engine's own `note`, because a reader who does not know them will believe the
   zero.

   USER-ADDED VIEWS (db-scripts/392). Anyone holding sfwg_mis_scm:manage gets an "Add view" card
   and a pencil on every user-added card: ScmViewEditor creates / alters the view in SILVER and
   registers it, and the engine merges it into the same catalogue - so from the grid's point of
   view, and the Dump Scheduler's, it is just one more report. The built-in ten carry no pencil:
   their SQL belongs to their db-scripts. */

const PAGE_SIZE = 200;
const nFmt = (n) => (n === null || n === undefined || n === '' ? '—'
  : Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 }));

const save = (blob, name) => {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name; a.click();
  URL.revokeObjectURL(url);
};

/* A run date is YYYYMMDD in the source and stays that way on the wire — it is the extract's own
   identifier, not a date we do arithmetic on. Only the LABEL is prettied. */
const runLabel = (r) => (/^\d{8}$/.test(String(r || ''))
  ? `${String(r).slice(6, 8)}-${String(r).slice(4, 6)}-${String(r).slice(0, 4)}`
  : String(r || ''));

/* A tick-list in a button, for the two "split by" pickers and the column picker.

   THE SPLIT OPTIONS ARE THE FILTER COLUMNS, not every column. A slice is taken by re-running the
   report with that value as a filter, so a level has to be something the engine can filter on —
   and it is what keeps a split off DEST_BIN (8,618 values) or PALETTE (1,492), either of which
   would order thousands of files. */
function InlinePicker({ options, value, onChange, placeholder, width = 150, allLabel }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    const h = e => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, []);
  const toggle = (o) => onChange(value.includes(o) ? value.filter(v => v !== o) : [...value, o]);
  return (
    <div className="relative" ref={ref} style={{ width }}>
      <button type="button" onClick={() => setOpen(v => !v)} disabled={!options.length}
        className="flex w-full items-center justify-between gap-2 text-xs border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-2 bg-white dark:bg-gray-800 hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-40">
        <span className={`truncate ${value.length ? '' : 'text-gray-400'}`}>
          {value.length ? value.join(', ') : placeholder}
        </span>
        <ChevronDown size={12} className={`shrink-0 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <div className="absolute z-50 top-full mt-1 left-0 w-full min-w-[200px] bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-xl shadow-2xl p-1.5 max-h-72 overflow-y-auto">
          {(value.length > 0 || allLabel) && (
            <div className="flex items-center justify-between px-2 pb-1">
              {value.length > 0 ? (
                <button type="button" onClick={() => onChange([])}
                  className="text-[11px] text-rose-600 dark:text-rose-400 hover:underline">
                  clear {value.length} selected
                </button>
              ) : <span />}
              {allLabel && (
                <button type="button" onClick={() => onChange([...options])}
                  className="text-[11px] text-sky-600 dark:text-sky-400 hover:underline">
                  {allLabel}
                </button>
              )}
            </div>
          )}
          {options.map(o => (
            <button key={o} type="button" onClick={() => toggle(o)}
              className="flex w-full items-center gap-2 text-xs px-2 py-1 rounded text-left hover:bg-gray-100 dark:hover:bg-gray-700">
              <span className={`w-3 h-3 shrink-0 rounded border ${value.includes(o) ? 'bg-teal-500 border-teal-500' : 'border-gray-300 dark:border-gray-500'}`} />
              <span className="truncate">{o}</span>
            </button>
          ))}
          {!options.length && <p className="text-[11px] text-gray-400 px-2 py-1">nothing to pick</p>}
        </div>
      )}
    </div>
  );
}

export default function SfScmReport() {
  const [catalogue, setCatalogue] = useState([]);
  const [report, setReport] = useState('');
  const [meta, setMeta] = useState(null);       // /params for the CHOSEN report
  const [metaBusy, setMetaBusy] = useState(false);

  /* THE ANCHOR, all three kinds in one piece of state. `run` for a run report, `from`/`to`/`all`
     for a date report, and nothing at all for the rest — so switching report clears the anchor
     rather than carrying a run date into a report that has no runs. */
  const [anchor, setAnchor] = useState({ run: '', from: '', to: '', all: false });

  const [sel, setSel] = useState({});           // {COL: [values]}
  const [cols, setCols] = useState([]);         // the projection; [] = the report's defaults
  const [search, setSearch] = useState('');
  const [searchLive, setSearchLive] = useState('');
  const [res, setRes] = useState(null);
  const [busy, setBusy] = useState(false);
  const [page, setPage] = useState(1);
  const [sort, setSort] = useState({ col: '', dir: 'asc' });
  const [showFilters, setShowFilters] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [fmt, setFmt] = useState('csv');
  const [levels, setLevels] = useState([]);         // split for the browser download
  const [folderLevels, setFolderLevels] = useState([]);  // split for the folder write
  const [folder, setFolder] = useState(() => {
    // Remembered per browser: the share path is long, and retyping it is where the typos come from.
    try { return localStorage.getItem('scmDumpFolder') || ''; } catch { return ''; }
  });
  const [dumpBusy, setDumpBusy] = useState(false);
  const abort = useRef(null);
  const [editor, setEditor] = useState(null);        // null | { slug: null (new) | '<slug>' }
  const canManage = pageCan('manage');

  /* The catalogue first, and the first report is selected from it rather than hard-coded here:
     the engine owns which seven exist, and a name in this file would be an eighth place to change
     when one is added. */
  const loadCatalogue = useCallback((pick) => {
    getScmReports()
      .then(({ data }) => {
        const list = data.reports || [];
        setCatalogue(list);
        setReport(r => (pick && list.some(x => x.slug === pick)) ? pick
          : (r && list.some(x => x.slug === r)) ? r : (list[0]?.slug || ''));
      })
      .catch(e => toast.error(e.response?.data?.detail || e.message));
  }, []);
  useEffect(() => { loadCatalogue(); }, [loadCatalogue]);

  // Switching report resets everything that belonged to the old one. A filter on STORE means
  // nothing on the V01 stock report, and a run date means nothing on a report with no runs.
  const pickReport = (slug) => {
    setReport(slug);
    setMeta(null);
    setAnchor({ run: '', from: '', to: '', all: false });
    setSel({}); setCols([]); setLevels([]); setFolderLevels([]);
    setSearch(''); setSearchLive('');
    setSort({ col: '', dir: 'asc' });
    setRes(null); setPage(1);
  };

  const loadParams = useCallback((refresh) => {
    if (!report) return;
    setMetaBusy(true);
    getScmParams(report, refresh)
      .then(({ data }) => {
        setMeta(data);
        const a = data.anchor || {};
        // The engine RESOLVED the default window and the newest run; the page adopts them rather
        // than computing its own, so the grid and a scheduled dump open on the same scope.
        if (a.kind === 'run') setAnchor({ run: a.latest || '', from: '', to: '', all: false });
        else if (a.kind === 'date') setAnchor({ run: '', from: a.from || '', to: a.to || '', all: false });
        else setAnchor({ run: '', from: '', to: '', all: false });
      })
      .catch(e => toast.error(e.response?.data?.detail || e.message))
      .finally(() => setMetaBusy(false));
  }, [report]);
  useEffect(() => { loadParams(false); }, [loadParams]);

  // Typing in the search box should not fire a query per keystroke over 937k rows.
  useEffect(() => {
    const t = setTimeout(() => setSearch(searchLive), 400);
    return () => clearTimeout(t);
  }, [searchLive]);

  const colFilters = useMemo(() => {
    const f = {};
    for (const [k, v] of Object.entries(sel)) if (v?.length) f[k] = v;
    return f;
  }, [sel]);

  const kind = meta?.anchor?.kind || 'none';

  /* The scope, in ONE place. The grid, the totals strip, the split probe, the download and the
     folder write all send this object, so they cannot be showing three different selections.
     A field the chosen anchor does not use is sent as null rather than omitted, so re-pointing the
     page at another report cannot leave a stale run date in the body. */
  const scope = useMemo(() => ({
    report,
    run_date: kind === 'run' ? (anchor.run || null) : null,
    from_date: kind === 'date' && !anchor.all ? (anchor.from || null) : null,
    to_date: kind === 'date' && !anchor.all ? (anchor.to || null) : null,
    all_dates: kind === 'date' ? !!anchor.all : false,
    col_filters: colFilters,
    search: search || null,
    columns: cols.length ? cols : null,
  }), [report, kind, anchor, colFilters, search, cols]);

  useEffect(() => { setPage(1); }, [report, anchor, colFilters, search, cols]);

  const load = useCallback(async () => {
    if (!report || !meta) return;
    if (kind === 'run' && !anchor.run) return;
    abort.current?.abort();
    const ac = new AbortController(); abort.current = ac;
    setBusy(true);
    try {
      const { data } = await getScmResult(
        { ...scope, page, limit: PAGE_SIZE, sort_col: sort.col || null, sort_dir: sort.dir },
        ac.signal);
      // Only the CURRENT request may land. A superseded one arriving late would otherwise
      // overwrite newer rows, and its finally would clear `busy` while this one is still running.
      if (abort.current === ac) setRes(data);
    } catch (e) {
      if (e.name !== 'CanceledError') toast.error(e.response?.data?.detail || e.message);
    } finally {
      if (abort.current === ac) setBusy(false);
    }
  }, [report, meta, kind, anchor.run, scope, page, sort]);
  useEffect(() => { load(); }, [load]);

  const current = catalogue.find(r => r.slug === report);
  const filtered = Object.values(colFilters).some(v => v?.length) || !!search;
  const levelOpts = meta?.filterCols || [];
  const allCols = meta?.columns || [];
  const shownCols = res?.columns || [];
  const measures = new Set(res?.measures || meta?.measures || []);
  const totalPages = res ? Math.max(1, Math.ceil(res.total / PAGE_SIZE)) : 1;
  const nFilters = Object.values(colFilters).reduce((n, v) => n + v.length, 0);
  const toggleSort = (c) => setSort(s => ({ col: c, dir: s.col === c && s.dir === 'asc' ? 'desc' : 'asc' }));

  /* The anchor as the FILE stem's suffix. The engine already names the file after the anchor it
     resolved, and this mirrors it only so the browser download is named before the response is
     read — the two agree because they are built from the same resolved values. */
  const stamp = useMemo(() => {
    const a = res?.anchor || {};
    if (a.kind === 'run') return a.runDate || '';
    if (a.kind === 'date' && a.from) {
      const f = String(a.from).replace(/-/g, '');
      const t = String(a.to).replace(/-/g, '');
      return f === t ? f : `${f}_${t}`;
    }
    return '';
  }, [res]);
  const view = (res?.table || meta?.table || '').split('.').pop() || 'SCM_REPORT';
  const stem = `${view}${stamp ? `_${stamp}` : ''}`;

  const doExport = async () => {
    setExporting(true);
    const t = toast.loading(`Building ${fmt.toUpperCase()}…`);
    try {
      const { data } = await exportScm(scope, fmt);
      save(data, `${stem}.${fmt}`);
      toast.success('Downloaded', { id: t });
    } catch (e) {
      /* The server's message is the useful one — it names the Excel row cap and says to take it as
         CSV instead. A blob response has to be read back as text before that is visible at all. */
      let msg = e.response?.data?.error || e.response?.data?.detail || e.message;
      if (e.response?.data instanceof Blob) {
        try {
          const j = JSON.parse(await e.response.data.text());
          msg = j.detail || j.error || msg;
        } catch { /* keep msg */ }
      }
      toast.error(msg, { id: t, duration: 12000 });
    } finally { setExporting(false); }
  };

  /* One file per value, downloaded in sequence. Only for the small splits — SEG is four files,
     FLOOR is a dozen. Anything larger belongs in Write to folder, which never passes through the
     browser at all. */
  const doExportEach = async () => {
    setExporting(true);
    const t = toast.loading(`Finding ${levels.join(' + ')} values…`);
    try {
      const { data: v } = await getScmValues({ ...scope, split_cols: levels });
      const combos = v.combos || [];
      if (!combos.length) { toast.error('No values to split on', { id: t }); return; }
      if (combos.length > 40) {
        toast.error(`${combos.length} files is too many to download one by one — use Write to `
                  + 'folder for a split this size.', { id: t, duration: 12000 });
        return;
      }
      for (let i = 0; i < combos.length; i++) {
        const f = { ...colFilters };
        levels.forEach((l, j) => { f[l] = [combos[i][j]]; });
        const sfx = levels
          .map((l, j) => `${l}_${String(combos[i][j]).replace(/[\\/:*?"<>|]+/g, '_')}`).join('__');
        toast.loading(`${i + 1} / ${combos.length} — ${sfx}`, { id: t });
        const { data } = await exportScm({ ...scope, col_filters: f }, fmt);
        save(data, `${stem}__${sfx}.${fmt}`);
      }
      toast.success(`${combos.length} file(s) downloaded`, { id: t, duration: 6000 });
    } catch (e) {
      toast.error(e.response?.data?.error || e.response?.data?.detail || e.message,
                  { id: t, duration: 10000 });
    } finally { setExporting(false); }
  };

  /* Write to a folder on the server, then poll until it settles.
     Polled rather than awaited: a split runs for minutes and a request held open that long dies at
     the proxy while the files are still being written. */
  const doDump = async () => {
    const base = folder.trim();
    if (!base) { toast.error('Type the folder to write into'); return; }
    try { localStorage.setItem('scmDumpFolder', base); } catch { /* private window */ }
    setDumpBusy(true);
    const t = toast.loading(folderLevels.length
      ? `Writing one file per ${folderLevels.join(' + ')}…` : 'Writing file…');
    try {
      /* NO ANCHOR IS SENT. The dump resolves it on the server at write time — the latest run, or
         the window ending at the view's own latest date — which is the same rule a scheduled dump
         follows, so "Write to folder" and a 2am cron produce the same file. */
      const { data } = await scmDumpNow({ report, base, format: fmt,
                                          columns: cols.length ? cols : null,
                                          col_filters: colFilters, search: search || null,
                                          levels: folderLevels });
      const jobId = data.jobId;
      // 90 x 2s is three minutes of watching. It carries on server-side either way, so this is
      // only about when to stop looking.
      for (let i = 0; i < 90; i++) {
        await new Promise(r => setTimeout(r, 2000));
        let j;
        try { ({ data: j } = await misDumpStatus(jobId)); } catch { continue; }
        if (j.status === 'done') {
          toast.success(`${j.files} file(s) written to ${base}`, { id: t, duration: 8000 });
          if (j.errors?.length) {
            toast(j.errors.slice(0, 3).join('\n'), { icon: '\u26a0\ufe0f', duration: 12000 });
          }
          return;
        }
        if (j.status === 'failed') {
          toast.error(j.error || 'Dump failed', { id: t, duration: 12000 });
          return;
        }
        toast.loading(`${j.current || 'working'} — ${j.files}/${j.total || '?'}`, { id: t });
      }
      toast(`Still running — ${base}. It carries on in the background.`,
            { id: t, duration: 10000 });
    } catch (e) {
      toast.error(e.response?.data?.error || e.message, { id: t, duration: 12000 });
    } finally { setDumpBusy(false); }
  };

  return (
    <div className="p-6 space-y-4">
      <div>
        <h1 className="flex items-center gap-2 text-2xl font-bold text-gray-800 dark:text-gray-100">
          <Truck className="text-teal-500" size={26} />
          Snowflake MIS — SCM Report
        </h1>
        <p className="mt-1 text-sm text-gray-500 dark:text-gray-400 max-w-4xl">
          The SCM team's workbooks, reproduced in SQL over live SAP data and published as
          views in <span className="font-mono text-xs">V2RETAIL.SILVER</span>. Pick a report; the
          columns, the filters and the date control all come from the view behind it.
        </p>
      </div>

      {/* THE REPORT PICKER, as cards rather than a dropdown. Seven is few enough to show at once,
          and each one needs its SAP transaction and its anchor visible to be chosen sensibly — a
          dropdown would hide exactly the information that tells you which of the two in-transit
          reports you want. */}
      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        {catalogue.map(r => {
          const on = r.slug === report;
          return (
            <button key={r.slug} onClick={() => pickReport(r.slug)}
              className={`text-left rounded-xl border px-3 py-2 transition ${
                on ? 'border-teal-500 bg-teal-50 dark:bg-teal-900/20 ring-1 ring-teal-500'
                   : 'border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 hover:border-teal-300'}`}>
              <p className={`flex items-center gap-1.5 text-xs font-semibold ${on ? 'text-teal-800 dark:text-teal-200' : 'text-gray-700 dark:text-gray-200'}`}>
                <span className="truncate">{r.label}</span>
                {r.custom && (
                  <span className="shrink-0 rounded bg-violet-100 dark:bg-violet-900/40 px-1 text-[9px] font-semibold text-violet-700 dark:text-violet-300"
                    title={`Added from this page${r.updatedBy ? ` · last edited by ${r.updatedBy}` : ''}`}>
                    custom
                  </span>
                )}
                {r.custom && pageCan('edit') && (
                  <span role="button" tabIndex={0} title="Edit this view — its SQL, anchor, filters and totals"
                    onClick={e => { e.stopPropagation(); setEditor({ slug: r.slug }); }}
                    onKeyDown={e => { if (e.key === 'Enter') { e.stopPropagation(); setEditor({ slug: r.slug }); } }}
                    className="ml-auto shrink-0 rounded p-0.5 text-gray-400 hover:text-teal-600 hover:bg-teal-50 dark:hover:bg-teal-900/30">
                    <Pencil size={11} />
                  </span>
                )}
              </p>
              <p className="text-[10px] font-mono text-gray-400 truncate">{r.view}</p>
              <p className="text-[10px] text-gray-500 mt-0.5">
                {r.tcode ? <span className="font-mono">{r.tcode}</span> : <span className="italic">no tcode</span>}
                {' · '}
                {r.anchor === 'run' ? `one run (${r.anchorCol})`
                  : r.anchor === 'date' ? `${r.anchorCol} range`
                  : 'current position'}
                {' · '}{r.columns.length} cols
              </p>
            </button>
          );
        })}
        {canManage && catalogue.length > 0 && (
          <button onClick={() => setEditor({ slug: null })}
            title="Add a Snowflake view to this page - write its SQL (create / alter the view in SILVER) or pick one that already exists"
            className="flex items-center justify-center gap-1.5 rounded-xl border-2 border-dashed border-gray-300 dark:border-gray-600 px-3 py-2 text-xs font-semibold text-gray-500 hover:border-teal-400 hover:text-teal-600">
            <Plus size={14} /> Add view
          </button>
        )}
        {!catalogue.length && (
          <p className="text-xs text-gray-400 col-span-full">loading the report catalogue…</p>
        )}
      </div>

      {/* The caveat that changes how a number should be read, straight from the engine's own note.
          Printed and not tucked behind an icon: a reader who does not know the scan feed is stalled
          will believe picking-vs-pending's 0%. */}
      {meta?.note && (
        <div className="flex items-start gap-2 rounded-xl border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/20 px-3 py-2">
          <AlertTriangle size={14} className="text-amber-500 shrink-0 mt-0.5" />
          <p className="text-[11px] leading-relaxed text-amber-800 dark:text-amber-200">{meta.note}</p>
        </div>
      )}

      <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-3 space-y-2">
        <div className="flex flex-wrap items-end gap-2">
          {/* ONE RUN, chosen from the runs that exist. Not a calendar: a run is an extract's
              identifier, and offering a day with no run would be a picker that lets you choose
              nothing and then reports "no rows". */}
          {kind === 'run' && (
            <label className="flex flex-col gap-0.5">
              <span className="text-[9px] uppercase tracking-wide text-gray-500">
                {meta.anchor.col} · {(meta.anchor.runs || []).length} loaded
              </span>
              <select value={anchor.run} onChange={e => setAnchor(a => ({ ...a, run: e.target.value }))}
                className="text-xs font-mono border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-2 bg-white dark:bg-gray-800 min-w-[150px]">
                {(meta.anchor.runs || []).map(r => (
                  <option key={r} value={r}>{runLabel(r)} · {r}</option>
                ))}
                {!(meta.anchor.runs || []).length && <option value="">no runs loaded</option>}
              </select>
            </label>
          )}

          {kind === 'date' && (
            <>
              <label className="flex flex-col gap-0.5">
                <span className="text-[9px] uppercase tracking-wide text-gray-500">{meta.anchor.col} from</span>
                <input type="date" value={anchor.from} disabled={anchor.all}
                  min={meta.anchor.min || undefined} max={meta.anchor.max || undefined}
                  onChange={e => setAnchor(a => ({ ...a, from: e.target.value }))}
                  className="text-xs border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-2 bg-white dark:bg-gray-800 disabled:opacity-40" />
              </label>
              <label className="flex flex-col gap-0.5">
                <span className="text-[9px] uppercase tracking-wide text-gray-500">to</span>
                <input type="date" value={anchor.to} disabled={anchor.all}
                  min={meta.anchor.min || undefined} max={meta.anchor.max || undefined}
                  onChange={e => setAnchor(a => ({ ...a, to: e.target.value }))}
                  className="text-xs border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-2 bg-white dark:bg-gray-800 disabled:opacity-40" />
              </label>
              <label className="flex items-center gap-1.5 pb-2"
                title={`The whole view — ${meta.anchor.min || '?'} to ${meta.anchor.max || '?'}`}>
                <input type="checkbox" checked={anchor.all}
                  onChange={e => setAnchor(a => ({ ...a, all: e.target.checked }))}
                  className="accent-teal-500" />
                <span className="text-[11px] text-gray-600 dark:text-gray-300">all dates</span>
              </label>
              {/* The loaded span, stated. It is the only thing that says the scanning feed stopped
                  in June rather than that the filters are wrong. */}
              <span className="text-[10px] text-gray-400 pb-2.5 font-mono">
                loaded {meta.anchor.min || '—'} → {meta.anchor.max || '—'}
              </span>
            </>
          )}

          <div className="flex items-center gap-1.5 border border-gray-300 dark:border-gray-600 rounded-lg px-2 bg-white dark:bg-gray-800">
            <Search size={13} className="text-gray-400 shrink-0" />
            <input value={searchLive} onChange={e => setSearchLive(e.target.value)}
              placeholder={(meta?.searchCols || []).slice(0, 3).join(', ').toLowerCase() || 'search…'}
              title={meta ? `Matches any of: ${(meta.searchCols || []).join(', ')}` : ''}
              className="text-xs py-2 w-56 bg-transparent focus:outline-none" />
            {searchLive && (
              <button onClick={() => setSearchLive('')} className="text-gray-400 hover:text-gray-600">
                <X size={12} />
              </button>
            )}
          </div>

          <label className="flex flex-col gap-0.5">
            <span className="text-[9px] uppercase tracking-wide text-gray-500 flex items-center gap-1">
              <Columns3 size={10} /> columns{cols.length ? ` · ${cols.length}` : ' · default'}
            </span>
            <InlinePicker options={allCols} value={cols} onChange={setCols}
              placeholder="— the report's defaults —" width={190} allLabel="all columns" />
          </label>

          <button onClick={() => { loadParams(true); load(); }} disabled={busy || metaBusy || !report}
            className="inline-flex items-center gap-1.5 rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-2 text-xs font-semibold hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-50">
            {(busy || metaBusy) ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />} Refresh
          </button>

          <span className="text-xs text-gray-500 pb-2">
            {res ? <>{nFmt(res.total)} row(s){(nFilters || search) ? ' after filters' : ''}</> : ''}
          </span>

          <div className="ml-auto flex flex-wrap items-end gap-2">
            <select value={fmt} onChange={e => setFmt(e.target.value)}
              title="CSV streams and has no row limit; xlsx is capped by Excel's own 1,048,575 rows"
              className="text-xs border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-2 bg-white dark:bg-gray-800">
              <option value="csv">CSV</option>
              <option value="xlsx">Excel</option>
            </select>
            <span className="text-[11px] text-gray-500 shrink-0">split by</span>
            <InlinePicker options={levelOpts} value={levels} onChange={setLevels}
              placeholder="— one file —" width={150} />
            <button onClick={() => (levels.length ? doExportEach() : doExport())}
              disabled={exporting || !res || !pageCan('export')}
              title={!pageCan('export') ? pageDenyTitle('export')
                : ((filtered ? 'Carries the filters and search this page is showing.\n\n' : '')
                  + (!levels.length
                    ? 'Downloads the whole selection as one file, not just this page.'
                    : `One file per ${levels.join(' + ')}, downloaded in sequence; your browser `
                      + 'asks once to allow several. For a large split use Write to folder.'))}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold text-white disabled:opacity-50 ${
                filtered ? 'bg-violet-600 hover:bg-violet-700' : 'bg-emerald-600 hover:bg-emerald-700'}`}>
              {exporting ? <Loader2 size={13} className="animate-spin" />
                         : filtered ? <Filter size={13} /> : <Download size={13} />}
              {levels.length ? `Export per ${levels.join(' + ')}` : `Export ${fmt.toUpperCase()}`}
              {filtered && <span className="font-normal opacity-85">· filtered</span>}
            </button>
          </div>
        </div>

        <div className="pt-2 border-t border-gray-100 dark:border-gray-700">
          <button onClick={() => setShowFilters(v => !v)}
            className="flex items-center gap-1.5 text-xs text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200">
            <SlidersHorizontal size={13} /> Filters
            {nFilters > 0 && (
              <span className="rounded-full bg-teal-500 text-white px-1.5 py-0.5 text-[10px] font-semibold">{nFilters}</span>
            )}
            {showFilters ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          </button>
          {showFilters && (
            <div className="mt-2 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {(meta?.filterCols || []).map(c => (
                <div key={c}>
                  <p className="text-[10px] uppercase tracking-wide text-gray-500 mb-1">
                    {c}{sel[c]?.length ? ` · ${sel[c].length} picked` : ''}
                    <span className="text-gray-400 normal-case"> ({(meta.options?.[c] || []).length})</span>
                  </p>
                  <div className="max-h-32 overflow-y-auto border border-gray-200 dark:border-gray-700 rounded-lg p-1 space-y-0.5">
                    {(meta.options?.[c] || []).map(v => (
                      <button key={v} type="button"
                        onClick={() => setSel(s => {
                          const cur = s[c] || [];
                          return { ...s, [c]: cur.includes(v) ? cur.filter(x => x !== v) : [...cur, v] };
                        })}
                        className="flex w-full items-center gap-2 text-xs px-1.5 py-1 rounded text-left hover:bg-gray-100 dark:hover:bg-gray-700">
                        <span className={`w-3 h-3 shrink-0 rounded border ${sel[c]?.includes(v) ? 'bg-teal-500 border-teal-500' : 'border-gray-300 dark:border-gray-500'}`} />
                        <span className="truncate">{v}</span>
                      </button>
                    ))}
                  </div>
                </div>
              ))}
              {nFilters > 0 && (
                <button onClick={() => setSel({})}
                  className="self-start text-[11px] text-rose-600 dark:text-rose-400 hover:underline">
                  clear all filters
                </button>
              )}
              {!(meta?.filterCols || []).length && (
                <p className="text-[11px] text-gray-400 col-span-full">
                  This report has no tick-lists — use the search box.
                </p>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Write to a folder on the server. Separate from the download because the files never pass
          through the browser — and it is the same runner the Dump Scheduler crons, so a folder
          written by hand here and one written at 2am are the same file under the same name. */}
      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-2.5">
        <span className="text-[11px] font-semibold uppercase tracking-wide text-gray-500 shrink-0">
          Write to folder
        </span>
        <div className="relative flex-1 min-w-[240px]">
          <FolderOpen size={13} className="absolute left-2.5 top-2.5 text-gray-400" />
          <input value={folder} onChange={e => setFolder(e.target.value)}
            placeholder="\\server\share\dumps  or  D:\dumps"
            className="w-full text-xs font-mono border border-gray-300 dark:border-gray-600 rounded-lg pl-7 pr-2 py-2 bg-white dark:bg-gray-800" />
        </div>
        <span className="text-[11px] text-gray-500 shrink-0">split by</span>
        <InlinePicker options={levelOpts} value={folderLevels} onChange={setFolderLevels}
          placeholder="Nothing — one file" width={168} />
        <button onClick={doDump} disabled={dumpBusy || !res || !pageCan('run')}
          title={!pageCan('run') ? pageDenyTitle('run') : filtered ? 'Writes exactly the rows the filters and search leave.'
                          : 'Writes the whole selection to the folder above.'}
          className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3 py-2 text-xs font-semibold text-white hover:bg-sky-700 disabled:opacity-50">
          {dumpBusy ? <Loader2 size={13} className="animate-spin" />
                    : filtered ? <Filter size={13} /> : <FolderOpen size={13} />}
          {dumpBusy ? 'Writing…' : 'Write to folder'}
          {!dumpBusy && filtered && <span className="font-normal opacity-85">· filtered</span>}
        </button>
        <p className="text-[11px] text-gray-500 basis-full flex items-start gap-1">
          <Info size={11} className="shrink-0 mt-0.5 text-gray-400" />
          <span>
            {!folderLevels.length
              ? `One ${fmt} holding the whole selection.`
              : `One ${fmt} per ${folderLevels.join(' + ')}, as loose files — no zip. Several `
                + 'levels mean the combination: one file per pair that exists, not one set of '
                + 'files per level.'}
            {' '}Files land in a dated subfolder, so a re-run never writes over yesterday's, and the
            name carries {kind === 'run' ? 'the run' : kind === 'date' ? 'the window' : 'the view'}
            {' '}rather than the moment it ran.
            {' '}The <span className="font-semibold">anchor is resolved on the server</span>, so
            this writes {kind === 'run' ? 'the newest run loaded'
              : kind === 'date' ? "the report's own window ending at the view's latest date"
              : 'the current position'} — the same thing a schedule in the Dump Scheduler would.
          </span>
        </p>
      </div>

      {/* Totals over the WHOLE filtered selection, not the page — 200 quants out of 936,895 is not
          a total anyone wants to read. Only the ADDITIVE measures: percentages and ageing are
          absent because a summed average is a wrong number. */}
      {res?.totals && Object.keys(res.totals).length > 0 && (
        <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900 px-3 py-2 flex flex-wrap gap-x-5 gap-y-1 text-xs">
          <span className="font-semibold uppercase tracking-wide text-gray-500">
            Totals
            {res.anchor?.kind === 'run' ? ` · run ${res.anchor.runDate}`
              : res.anchor?.kind === 'date' && res.anchor.from ? ` · ${res.anchor.from} → ${res.anchor.to}`
              : ''}
          </span>
          {Object.keys(res.totals).map(m => (
            <span key={m} className="text-gray-600 dark:text-gray-300">
              {m} <span className="font-semibold tabular-nums">{nFmt(res.totals[m])}</span>
            </span>
          ))}
        </div>
      )}

      <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 overflow-hidden">
        <div className="flex items-center justify-between px-3 py-2 border-b border-gray-200 dark:border-gray-700 text-xs">
          <span className="text-gray-500">
            {busy ? <><Loader2 size={12} className="inline animate-spin mr-1" />loading…</>
                  : res ? <>showing {res.rows.length} of {nFmt(res.total)} · <span className="font-mono">{res.table}</span></>
                  : ''}
          </span>
          <span className="flex items-center gap-2">
            <button onClick={() => setPage(p => Math.max(1, p - 1))} disabled={page <= 1 || busy}
              className="px-2 py-1 rounded border border-gray-300 dark:border-gray-600 disabled:opacity-40">Prev</button>
            <span className="text-gray-500">page {nFmt(page)} / {nFmt(totalPages)}</span>
            <button onClick={() => setPage(p => Math.min(totalPages, p + 1))} disabled={page >= totalPages || busy}
              className="px-2 py-1 rounded border border-gray-300 dark:border-gray-600 disabled:opacity-40">Next</button>
          </span>
        </div>
        <div className="overflow-auto" style={{ maxHeight: '58vh' }}>
          <table className="min-w-full text-xs">
            <thead className="sticky top-0 z-10 bg-gray-50 dark:bg-gray-900">
              <tr>
                {shownCols.map(c => (
                  <th key={c} onClick={() => toggleSort(c)}
                    className={`px-2 py-2 whitespace-nowrap font-semibold border-b border-gray-200 dark:border-gray-700 cursor-pointer select-none hover:bg-gray-100 dark:hover:bg-gray-800 ${
                      measures.has(c) ? 'text-right text-teal-700 dark:text-teal-300' : 'text-left text-gray-700 dark:text-gray-200'}`}>
                    <span className="inline-flex items-center gap-1">
                      {c}
                      {sort.col === c && (sort.dir === 'asc' ? <ArrowUp size={10} /> : <ArrowDown size={10} />)}
                    </span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {(res?.rows || []).map((r, i) => (
                <tr key={i} className="odd:bg-white even:bg-gray-50/60 dark:odd:bg-gray-800 dark:even:bg-gray-800/50">
                  {r.map((v, j) => (
                    <td key={j}
                      className={`px-2 py-1 whitespace-nowrap ${measures.has(shownCols[j]) ? 'text-right tabular-nums' : ''} ${
                        v === '' || v === null ? 'text-gray-300 dark:text-gray-600' : ''}`}>
                      {measures.has(shownCols[j]) ? nFmt(v) : (v === '' || v === null ? '—' : v)}
                    </td>
                  ))}
                </tr>
              ))}
              {!busy && res && !res.rows.length && (
                <tr><td colSpan={shownCols.length || 1} className="px-3 py-6 text-center text-gray-400">
                  {nFilters || search ? 'Nothing matches these filters.'
                    : kind === 'date'
                      ? `Nothing in this window. The view holds ${meta?.anchor?.min || '?'} to `
                        + `${meta?.anchor?.max || '?'} — widen the dates, or tick "all dates".`
                      : 'Nothing loaded for this selection.'}
                </td></tr>
              )}
              {!res && !busy && (
                <tr><td colSpan={1} className="px-3 py-6 text-center text-gray-400">
                  {/* Three genuinely different states, and 'Pick a report above' was wrong for two
                      of them: a run report with nothing loaded never fires a query at all, so
                      without this it read as if no report had been chosen. */}
                  {metaBusy ? 'reading the view…'
                    : !report ? 'Pick a report above.'
                    : kind === 'run' && !anchor.run
                      ? `${meta?.label || 'This report'} has no runs loaded yet — nothing to show.`
                      : 'Nothing loaded.'}
                </td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {editor && (
        <ScmViewEditor slug={editor.slug}
          onClose={() => setEditor(null)}
          onSaved={(slug) => {
            setEditor(null);
            // A re-saved report may have new columns, so its cached params are stale too.
            if (slug === report) { setMeta(null); loadParams(true); }
            else pickReport(slug);
            loadCatalogue(slug);
          }}
          onDeleted={() => { setEditor(null); pickReport(''); loadCatalogue(); }} />
      )}

      {current && (
        <p className="text-[11px] text-gray-400">
          {current.label} · <span className="font-mono">{current.table}</span>
          {current.tcode ? <> · SAP <span className="font-mono">{current.tcode}</span></> : ''}
          {' · '}{current.columns.length} columns, {current.filterCols.length} filterable
          {meta?.stats?.rows != null ? <> · {nFmt(meta.stats.rows)} rows in the view</> : ''}
          {current.custom
            ? ` · added from this page${current.updatedBy ? `, last edited by ${current.updatedBy}` : ''}`
            : ' · built in (db-scripts/387, 391)'}
        </p>
      )}
    </div>
  );
}
