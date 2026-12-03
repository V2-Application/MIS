import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { Loader2, RefreshCw, Download, Boxes, Search, ArrowUp, ArrowDown, X, Upload,
         SlidersHorizontal, ChevronDown, ChevronRight, FolderOpen, Filter,
         Calendar, ChevronLeft } from 'lucide-react';
import toast from 'react-hot-toast';
import { getSfBinParams, getSfBinResult, exportSfBin, getSfBinValues, exportSfBinXlsx,
         exportSfBinWorkbook, binDumpNow, misDumpStatus, BIN_TPL_SLUG,
         getSfMisTemplate, getSfMisTemplateInfo, uploadSfMisTemplate } from '../services/api';
import { pageCan, pageDenyTitle } from '../services/permGate';

/* Snowflake MIS — BIN WISE, from BRONZE.ET_ZPBI_ZWM_BIN_MOC.

   One row per warehouse BIN: where it is (site, floor, section, row, gondola, storage type, bin),
   what state it is in, and what it holds. 420,804 bins across DH24 and DW01.

   Its own page rather than a saved report because the grain is different from every other MIS
   report - there is no article and there are no sale windows here, only the physical state of a
   bin. The report builder's whole model is article x store x window.

   THE DATE. This was asked for as "today - 1", but the table holds ONE snapshot with no history
   (measured: MIN(PUR_DATE) = MAX(PUR_DATE)), so a today-1 default would open empty every time and
   read as a broken page. It defaults to the LATEST snapshot loaded, which is what today-1 was
   reaching for and stays correct whenever the extract runs. Every loaded date is in the picker, so
   if history starts accumulating nothing here needs changing. */

const PAGE_SIZE = 200;
const nFmt = (n) => (n === null || n === undefined || n === '' ? '—'
  : Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 }));

const save = (blob, name) => {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name; a.click();
  URL.revokeObjectURL(url);
};

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
                'July', 'August', 'September', 'October', 'November', 'December'];
const iso = (y, m, d) => `${y}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

/* A month calendar that COLOURS COVERAGE: green where a snapshot is loaded, red where it is not.

   This replaced a dropdown of the loaded dates, and it says something the dropdown could not. A
   list of what exists cannot show what is MISSING - it just looked like a short list. A month grid
   where most days are red is the extract's coverage stated plainly, and the gaps are where they
   fall in the month rather than an absence you have to infer.

   Red days are not selectable. There is nothing to show on them, and a picker that lets you choose
   an empty day and then reports "no rows" has made you do the work of finding that out. */
function DateCalendar({ value, dates, onChange }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  const have = useMemo(() => new Set(dates || []), [dates]);
  // Opens on the month of whatever is selected, so the loaded day is on screen without paging.
  const [view, setView] = useState(() => {
    const d = value ? new Date(`${value}T00:00:00`) : new Date();
    return { y: d.getFullYear(), m: d.getMonth() };
  });
  useEffect(() => {
    if (!value) return;
    const d = new Date(`${value}T00:00:00`);
    setView({ y: d.getFullYear(), m: d.getMonth() });
  }, [value]);
  useEffect(() => {
    const h = e => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, []);

  const { y, m } = view;
  const first = new Date(y, m, 1).getDay();          // 0 = Sunday, matching the header row
  const days = new Date(y, m + 1, 0).getDate();
  const cells = [...Array(first).fill(null), ...Array.from({ length: days }, (_, i) => i + 1)];
  const step = (n) => setView(v => {
    const d = new Date(v.y, v.m + n, 1);
    return { y: d.getFullYear(), m: d.getMonth() };
  });
  const loadedThisMonth = cells.filter(d => d && have.has(iso(y, m, d))).length;

  return (
    <div className="relative" ref={ref}>
      <button type="button" onClick={() => setOpen(o => !o)}
        className="flex items-center gap-2 text-xs border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-2 bg-white dark:bg-gray-800 hover:bg-gray-50 dark:hover:bg-gray-700 min-w-[150px]">
        <Calendar size={13} className="text-gray-400 shrink-0" />
        <span className="font-mono">{value || 'pick a date'}</span>
        <ChevronDown size={12} className={`ml-auto shrink-0 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <div className="absolute z-50 top-full mt-1 left-0 w-[268px] bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-xl shadow-2xl p-2.5">
          <div className="flex items-center justify-between mb-2">
            <button type="button" onClick={() => step(-1)}
              className="p-1 rounded hover:bg-gray-100 dark:hover:bg-gray-700"><ChevronLeft size={14} /></button>
            <span className="text-xs font-semibold">{MONTHS[m]} {y}</span>
            <button type="button" onClick={() => step(1)}
              className="p-1 rounded hover:bg-gray-100 dark:hover:bg-gray-700"><ChevronRight size={14} /></button>
          </div>
          <div className="grid grid-cols-7 gap-0.5 text-center">
            {['S', 'M', 'T', 'W', 'T', 'F', 'S'].map((d, i) => (
              <span key={i} className="text-[9px] uppercase text-gray-400 py-0.5">{d}</span>
            ))}
            {cells.map((d, i) => {
              if (!d) return <span key={`b${i}`} />;
              const day = iso(y, m, d);
              const ok = have.has(day);
              const isSel = day === value;
              return (
                <button key={day} type="button" disabled={!ok}
                  onClick={() => { onChange(day); setOpen(false); }}
                  title={ok ? `${day} \u2014 loaded` : `${day} \u2014 no snapshot loaded`}
                  className={`text-[11px] rounded py-1 font-medium transition ${
                    ok ? 'bg-emerald-500 text-white hover:bg-emerald-600 cursor-pointer'
                       : 'bg-rose-100 dark:bg-rose-900/30 text-rose-400 dark:text-rose-500 cursor-not-allowed'
                  } ${isSel ? 'ring-2 ring-offset-1 ring-emerald-700 dark:ring-offset-gray-800' : ''}`}>
                  {d}
                </button>
              );
            })}
          </div>
          <div className="flex items-center gap-3 mt-2 pt-2 border-t border-gray-100 dark:border-gray-700 text-[10px] text-gray-500">
            <span className="flex items-center gap-1">
              <span className="w-2.5 h-2.5 rounded bg-emerald-500" /> loaded
            </span>
            <span className="flex items-center gap-1">
              <span className="w-2.5 h-2.5 rounded bg-rose-200 dark:bg-rose-900/50" /> no data
            </span>
            <span className="ml-auto">{loadedThisMonth} day(s) this month</span>
          </div>
        </div>
      )}
    </div>
  );
}

/* A tick-list in a button, for the two "split by" pickers.

   THE OPTIONS ARE THE FILTER COLUMNS, not every column. A split is taken by re-running the report
   with that value as a filter, so a level has to be something the engine can filter on - and
   LGPLA holds 347,067 bins, which as a split means a third of a million files. */
function InlinePicker({ options, value, onChange, placeholder, width = 150 }) {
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
        <div className="absolute z-50 top-full mt-1 left-0 w-full min-w-[180px] bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-xl shadow-2xl p-1.5 max-h-64 overflow-y-auto">
          {value.length > 0 && (
            <button type="button" onClick={() => onChange([])}
              className="w-full text-[11px] text-rose-600 dark:text-rose-400 hover:underline text-left px-2 pb-1">
              clear {value.length} selected
            </button>
          )}
          {options.map(o => (
            <button key={o} type="button" onClick={() => toggle(o)}
              className="flex w-full items-center gap-2 text-xs px-2 py-1 rounded text-left hover:bg-gray-100 dark:hover:bg-gray-700">
              <span className={`w-3 h-3 shrink-0 rounded border ${value.includes(o) ? 'bg-teal-500 border-teal-500' : 'border-gray-300 dark:border-gray-500'}`} />
              <span className="truncate">{o}</span>
            </button>
          ))}
          {!options.length && <p className="text-[11px] text-gray-400 px-2 py-1">nothing to split by</p>}
        </div>
      )}
    </div>
  );
}

export default function SfBinReport() {
  const [meta, setMeta] = useState(null);
  const [date, setDate] = useState('');
  const [sel, setSel] = useState({});          // {COL: [values]}
  const [search, setSearch] = useState('');
  const [searchLive, setSearchLive] = useState('');
  const [res, setRes] = useState(null);
  const [busy, setBusy] = useState(false);
  const [page, setPage] = useState(1);
  const [sort, setSort] = useState({ col: '', dir: 'asc' });
  const [showFilters, setShowFilters] = useState(false);
  const [exporting, setExporting] = useState(false);
  const abort = useRef(null);

  /* Template / export / write-to-folder, the same three the saved reports have.
     The template lives in the MIS template store under the reserved slug 'bin-wise', so upload,
     download, the row-number sidecar and the archive-on-replace are the existing ones rather than
     a second copy that would drift. */
  /* dataRow 0 = APPEND after the sheet's last row, which is the default because a real template
     is finished furniture - title bands, group headers, subtotal rows - and nothing in it should
     be written over. A row number instead overwrites from there down. */
  const [tpl, setTpl] = useState({ exists: false, nameRow: 1, dataRow: 0, mappedColumns: null });
  const [tplBusy, setTplBusy] = useState(false);
  const [fmt, setFmt] = useState('raw');
  const [levels, setLevels] = useState([]);          // split for the browser download
  /* How a split is DELIVERED. 'files' downloads one per value; 'sheets' builds ONE workbook whose
     tabs are the values - which is the thing that actually gets circulated, because a reviewer
     flips between tabs in one window instead of opening eleven attachments. */
  const [splitMode, setSplitMode] = useState('sheets');
  const [folderLevels, setFolderLevels] = useState([]);  // split for the folder write
  const [folder, setFolder] = useState(() => {
    // Remembered per browser: the share path is long, and retyping it is where the typos come from.
    try { return localStorage.getItem('binDumpFolder') || ''; } catch { return ''; }
  });
  const [dumpBusy, setDumpBusy] = useState(false);
  const fileRef = useRef(null);

  const loadTpl = useCallback(() => {
    getSfMisTemplateInfo(BIN_TPL_SLUG)
      .then(({ data }) => setTpl(t => ({ ...t, ...data })))
      .catch(() => { /* no template yet is the normal first state, not an error */ });
  }, []);
  useEffect(() => { loadTpl(); }, [loadTpl]);
  // A template that has been deleted must not leave "Format" selected and silently failing.
  useEffect(() => { if (!tpl.exists && fmt === 'template') setFmt('raw'); }, [tpl.exists, fmt]);

  useEffect(() => {
    getSfBinParams()
      .then(({ data }) => { setMeta(data); setDate(d => d || data.latest || ''); })
      .catch(e => toast.error(e.response?.data?.detail || e.message));
  }, []);

  // Typing in the search box should not fire a query per keystroke over 420k rows.
  useEffect(() => {
    const t = setTimeout(() => setSearch(searchLive), 400);
    return () => clearTimeout(t);
  }, [searchLive]);

  const colFilters = useMemo(() => {
    const f = {};
    for (const [k, v] of Object.entries(sel)) if (v?.length) f[k] = v;
    return f;
  }, [sel]);

  useEffect(() => { setPage(1); }, [date, colFilters, search]);

  const load = useCallback(async () => {
    if (!date) return;
    abort.current?.abort();
    const ac = new AbortController(); abort.current = ac;
    setBusy(true);
    try {
      const { data } = await getSfBinResult(
        { date, col_filters: colFilters, search: search || null,
          page, limit: PAGE_SIZE, sort_col: sort.col || null, sort_dir: sort.dir }, ac.signal);
      // Only the CURRENT request may land. A superseded one arriving late would otherwise
      // overwrite newer rows, and its finally would clear `busy` while this one is still running.
      if (abort.current === ac) setRes(data);
    } catch (e) {
      if (e.name !== 'CanceledError') toast.error(e.response?.data?.detail || e.message);
    } finally {
      if (abort.current === ac) setBusy(false);
    }
  }, [date, colFilters, search, page, sort]);
  useEffect(() => { load(); }, [load]);

  const scope = { date, col_filters: colFilters, search: search || null };
  const filtered = Object.values(colFilters).some(v => v?.length) || !!search;
  const levelOpts = meta?.filterCols || [];

  const doExport = async () => {
    setExporting(true);
    const t = toast.loading(fmt === 'template' ? 'Building formatted Excel…' : 'Building CSV…');
    try {
      if (fmt === 'template') {
        const { data } = await exportSfBinXlsx(scope);
        save(data, `BIN_WISE_${date}.xlsx`);
      } else {
        const { data } = await exportSfBin(scope);
        save(data, `BIN_WISE_${date}.csv`);
      }
      toast.success('Downloaded', { id: t });
    } catch (e) {
      /* The server's message is the useful one - it names the row cap, or the columns a template
         declares that the report does not produce. A blob response has to be read back as text
         before that message is visible at all. */
      let msg = e.response?.data?.error || e.response?.data?.detail || e.message;
      if (e.response?.data instanceof Blob) {
        try { msg = JSON.parse(await e.response.data.text()).error || msg; } catch { /* keep msg */ }
      }
      toast.error(msg, { id: t, duration: 12000 });
    } finally { setExporting(false); }
  };

  /* One file per value, downloaded in sequence. Only for the small splits - WERKS is two files,
     FLR is ten. Anything larger belongs in Write to folder, which never passes through the
     browser at all. */
  /* One workbook, one tab per value. Built server-side in a single call rather than by stitching
     the per-value downloads together here: the tabs have to carry the template's formatting, and
     the browser has no way to merge xlsx files. */
  const doExportWorkbook = async () => {
    setExporting(true);
    const t = toast.loading(`Building one workbook, a tab per ${levels.join(' + ')}…`);
    try {
      const { data } = await exportSfBinWorkbook({ ...scope, levels, format: fmt });
      save(data, `BIN_WISE_${date}_by_${levels.join('_')}.xlsx`);
      toast.success('Workbook downloaded', { id: t });
    } catch (e) {
      // A blob response has to be read back as text before the server's message is visible at all,
      // and that message is the one carrying the row cap and what to do instead.
      let msg = e.response?.data?.error || e.message;
      if (e.response?.data instanceof Blob) {
        try { msg = JSON.parse(await e.response.data.text()).error || msg; } catch { /* keep msg */ }
      }
      toast.error(msg, { id: t, duration: 12000 });
    } finally { setExporting(false); }
  };

  const doExportEach = async () => {
    setExporting(true);
    const t = toast.loading(`Finding ${levels.join(' + ')} values…`);
    try {
      const { data: v } = await getSfBinValues({ ...scope, columns: levels });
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
        const stem = levels.map((l, j) => `${l}_${String(combos[i][j]).replace(/[\\/:*?"<>|]+/g, '_')}`).join('__');
        toast.loading(`${i + 1} / ${combos.length} — ${stem}`, { id: t });
        const body = { ...scope, col_filters: f };
        if (fmt === 'template') {
          const { data } = await exportSfBinXlsx(body);
          save(data, `BIN_WISE_${date}__${stem}.xlsx`);
        } else {
          const { data } = await exportSfBin(body);
          save(data, `BIN_WISE_${date}__${stem}.csv`);
        }
      }
      toast.success(`${combos.length} file(s) downloaded`, { id: t, duration: 6000 });
    } catch (e) {
      toast.error(e.response?.data?.error || e.response?.data?.detail || e.message,
                  { id: t, duration: 10000 });
    } finally { setExporting(false); }
  };

  const downloadTpl = async () => {
    const t = toast.loading('Downloading template…');
    try {
      const { data } = await getSfMisTemplate(BIN_TPL_SLUG);
      save(data, 'BIN_WISE-TEMPLATE.xlsx');
      toast.success('Template downloaded', { id: t });
    } catch (e) {
      toast.error(e.response?.data?.error || 'No template uploaded for Bin Wise yet', { id: t });
    }
  };

  const uploadTpl = async (file) => {
    if (!file) return;
    setTplBusy(true);
    const t = toast.loading('Checking and saving template…');
    try {
      const { data } = await uploadSfMisTemplate(BIN_TPL_SLUG, file, tpl.nameRow, tpl.dataRow);
      /* A save with nothing wired up is not a success worth a green tick: the upload is accepted
         now whatever the headings say, so the only thing standing between a wrong row number and a
         blank workbook is this message. */
      const msg = data.message || 'Template saved';
      if (data.mappedColumns) toast.success(msg, { id: t, duration: 14000 });
      else toast(msg, { id: t, icon: '\u26a0\ufe0f', duration: 16000 });
      loadTpl();
    } catch (e) {
      // Shown in full: the server's message names the offending columns, and it is the only thing
      // that says how to fix the sheet.
      toast.error(e.response?.data?.error || e.message, { id: t, duration: 12000 });
    } finally {
      setTplBusy(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  /* Write to a folder on the server, then poll until it settles.
     Polled rather than awaited: a split runs for minutes and a request held open that long dies
     at the proxy while the files are still being written. */
  const doDump = async () => {
    const base = folder.trim();
    if (!base) { toast.error('Type the folder to write into'); return; }
    try { localStorage.setItem('binDumpFolder', base); } catch { /* private window */ }
    setDumpBusy(true);
    const t = toast.loading(folderLevels.length
      ? `Writing one file per ${folderLevels.join(' + ')}…` : 'Writing file…');
    try {
      const { data } = await binDumpNow({ ...scope, format: fmt, levels: folderLevels, base,
                                         sheet_per: splitMode === 'sheets' });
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

  const cols = res?.columns || [];
  const measures = new Set(res?.measures || meta?.measures || []);
  const totalPages = res ? Math.max(1, Math.ceil(res.total / PAGE_SIZE)) : 1;
  const nFilters = Object.values(colFilters).reduce((n, v) => n + v.length, 0);
  const toggleSort = (c) => setSort(s => ({ col: c, dir: s.col === c && s.dir === 'asc' ? 'desc' : 'asc' }));

  return (
    <div className="p-6 space-y-4">
      <div>
        <h1 className="flex items-center gap-2 text-2xl font-bold text-gray-800 dark:text-gray-100">
          <Boxes className="text-teal-500" size={26} />
          Snowflake MIS — Bin Wise
        </h1>
        <p className="mt-1 text-sm text-gray-500 dark:text-gray-400 max-w-4xl">
          One row per warehouse <span className="font-semibold">bin</span> — where it sits, what
          state it is in and what it holds. Opens on the most recent snapshot loaded.
        </p>
      </div>

      <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-3 space-y-2">
        <div className="flex flex-wrap items-end gap-2">
          <label className="flex flex-col gap-0.5">
            <span className="text-[9px] uppercase tracking-wide text-gray-500">Snapshot date</span>
            <DateCalendar value={date} dates={meta?.dates || []} onChange={setDate} />
          </label>

          <div className="flex items-center gap-1.5 border border-gray-300 dark:border-gray-600 rounded-lg px-2 bg-white dark:bg-gray-800">
            <Search size={13} className="text-gray-400 shrink-0" />
            <input value={searchLive} onChange={e => setSearchLive(e.target.value)}
              placeholder="bin, site name or last movement…"
              className="text-xs py-2 w-60 bg-transparent focus:outline-none" />
            {searchLive && (
              <button onClick={() => setSearchLive('')} className="text-gray-400 hover:text-gray-600">
                <X size={12} />
              </button>
            )}
          </div>

          <button onClick={load} disabled={busy || !date}
            className="inline-flex items-center gap-1.5 rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-2 text-xs font-semibold hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-50">
            {busy ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />} Refresh
          </button>

          <span className="text-xs text-gray-500">
            {res ? <>{nFmt(res.total)} bin(s){(nFilters || search) ? ' after filters' : ''}</> : ''}
          </span>

          {/* Format picker, export, then the template manager - the same row the saved reports
              carry, so the two pages are one habit rather than two. The row numbers sit beside
              Upload rather than behind a disclosure, because they are the thing people get wrong
              and the server can only reject a bad pair after the file has been sent. */}
          <div className="ml-auto flex flex-wrap items-end gap-2">
            <select value={fmt} onChange={e => setFmt(e.target.value)}
              title={tpl.exists ? 'Raw CSV, or the uploaded template'
                                : 'Upload a template to enable the formatted export'}
              className="text-xs border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-2 bg-white dark:bg-gray-800">
              <option value="raw">Raw</option>
              <option value="template" disabled={!tpl.exists}>
                Format{tpl.exists ? '' : ' — no template'}
              </option>
            </select>
            <span className="text-[11px] text-gray-500 shrink-0">split by</span>
            <InlinePicker options={levelOpts} value={levels} onChange={setLevels}
              placeholder="— whole snapshot —" width={150} />
            {/* Only shown once there is something to split. An "as" with nothing to deliver is a
                control that does nothing, and reads as broken. */}
            {levels.length > 0 && (
              <select value={splitMode} onChange={e => setSplitMode(e.target.value)}
                title="One workbook whose tabs are the values, or one file per value"
                className="text-xs border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-2 bg-white dark:bg-gray-800">
                <option value="sheets">as tabs in one workbook</option>
                <option value="files">as separate files</option>
              </select>
            )}
            <button onClick={() => (!levels.length ? doExport()
                                  : splitMode === 'sheets' ? doExportWorkbook() : doExportEach())}
              disabled={exporting || !res || !pageCan('export')}
              title={!pageCan('export') ? pageDenyTitle('export') : ((filtered ? 'Carries the filters and search this page is showing.\n\n' : '')
                + (!levels.length
                  ? 'Downloads the whole snapshot as one file. Set "split by" to break it up.'
                  : splitMode === 'sheets'
                    ? `One .xlsx with a tab per ${levels.join(' + ')} that exists in the data. `
                      + 'Two levels mean the combination, so a tab per pair — not one set '
                      + 'of tabs per level.'
                    : `One file per ${levels.join(' + ')}, downloaded in sequence; your browser `
                      + 'asks once to allow several. For a large split use Write to folder.'))}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-xs font-semibold text-white disabled:opacity-50 ${
                filtered ? 'bg-violet-600 hover:bg-violet-700' : 'bg-emerald-600 hover:bg-emerald-700'}`}>
              {exporting ? <Loader2 size={13} className="animate-spin" />
                         : filtered ? <Filter size={13} /> : <Download size={13} />}
              {!levels.length ? (fmt === 'template' ? 'Export Format' : 'Export CSV')
                : splitMode === 'sheets' ? `Export workbook · tab per ${levels.join(' + ')}`
                : `Export per ${levels.join(' + ')}`}
              {filtered && <span className="font-normal opacity-85">· filtered</span>}
            </button>
            <button onClick={downloadTpl} disabled={!tpl.exists || !pageCan('export')}
              title={!pageCan('export') ? pageDenyTitle('export') : (tpl.exists ? 'Download the template that is live for Bin Wise'
                                : 'No template uploaded for Bin Wise yet')}
              className="inline-flex items-center gap-1.5 rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-2 text-xs font-semibold hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-40">
              <Download size={13} /> Template
            </button>
            <label className="flex items-center gap-1.5">
              <span className="text-[11px] text-gray-500">Raw row</span>
              <input type="number" min="1" value={tpl.nameRow}
                title="The row carrying the raw column names — WERKS, LGPLA, CURR_STK and so on"
                onChange={e => setTpl(t => ({ ...t, nameRow: Number(e.target.value) }))}
                className="w-14 text-xs border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-2 bg-white dark:bg-gray-800" />
            </label>
            <label className="flex items-center gap-1.5">
              <span className="text-[11px] text-gray-500">Data row</span>
              <input type="number" min="0" value={tpl.dataRow}
                title="Where the rows go. 0 appends after the end of the sheet, keeping the template exactly as uploaded. A row number instead overwrites from there down."
                onChange={e => setTpl(t => ({ ...t, dataRow: Number(e.target.value) }))}
                className="w-14 text-xs border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-2 bg-white dark:bg-gray-800" />
              <span className="text-[10px] text-gray-400">{tpl.dataRow === 0 ? 'append' : 'overwrite'}</span>
            </label>
            <button onClick={() => fileRef.current?.click()} disabled={tplBusy || !pageCan('upload')}
              title={pageCan('upload') ? undefined : pageDenyTitle('upload')}
              className="inline-flex items-center gap-1.5 rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-2 text-xs font-semibold hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-50">
              {tplBusy ? <Loader2 size={13} className="animate-spin" /> : <Upload size={13} />}
              {tplBusy ? 'Checking…' : 'Upload Template'}
            </button>
            <input ref={fileRef} type="file" accept=".xlsx" className="hidden"
              onChange={e => uploadTpl(e.target.files?.[0])} />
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
            <div className="mt-2 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {(meta?.filterCols || []).map(c => (
                <div key={c}>
                  <p className="text-[10px] uppercase tracking-wide text-gray-500 mb-1">
                    {c}{sel[c]?.length ? ` · ${sel[c].length} picked` : ''}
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
            </div>
          )}
        </div>
      </div>

      {/* Write to a folder on the server. Separate from the download because the files never pass
          through the browser - a split into loose files would otherwise have to be zipped, which
          is exactly the bundling this avoids: the share is read directly by other people and
          systems, and an archive would have to be unpacked first. */}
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
        {/* The same choice the download offers, deliberately sharing one piece of state: a file
            mailed from this page and one written to the share must not be able to disagree. */}
        {folderLevels.length > 0 && (
          <select value={splitMode} onChange={e => setSplitMode(e.target.value)}
            className="text-xs border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-2 bg-white dark:bg-gray-800">
            <option value="sheets">as tabs in one workbook</option>
            <option value="files">as separate files</option>
          </select>
        )}
        <button onClick={doDump} disabled={dumpBusy || !res || !pageCan('run')}
          title={!pageCan('run') ? pageDenyTitle('run') : filtered ? 'Writes exactly the rows the filters and search leave.'
                          : 'Writes the whole snapshot to the folder above.'}
          className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3 py-2 text-xs font-semibold text-white hover:bg-sky-700 disabled:opacity-50">
          {dumpBusy ? <Loader2 size={13} className="animate-spin" />
                    : filtered ? <Filter size={13} /> : <FolderOpen size={13} />}
          {dumpBusy ? 'Writing…' : 'Write to folder'}
          {!dumpBusy && filtered && <span className="font-normal opacity-85">· filtered</span>}
        </button>
        <p className="text-[11px] text-gray-500 basis-full">
          {!folderLevels.length
            ? `One ${fmt === 'template' ? 'xlsx' : 'csv'} holding the whole snapshot. `
              + 'Set "split by" to break it up by site, floor, storage type and so on.'
            : splitMode === 'sheets'
              ? `One .xlsx with a tab per ${folderLevels.join(' + ')}. Several levels mean the `
                + 'combination: a tab per pair that exists in the data.'
              : `One ${fmt === 'template' ? 'xlsx' : 'csv'} per ${folderLevels.join(' + ')}, as `
                + 'loose files — no zip. Several levels mean the combination: one file '
                + 'per pair that exists, not one set of files per level.'}
          {' '}Files land in a dated subfolder, so a re-run never writes over yesterday's.
        </p>
      </div>

      {tpl.exists && (
        <p className="text-[11px] text-gray-400">
          Template: names on row {tpl.nameRow}
          {tpl.dataRow === 0 ? ', rows appended at the end' : `, data from row ${tpl.dataRow}`}
          {tpl.mappedColumns ? ` · ${tpl.mappedColumns} columns mapped` : ''}
          {tpl.updatedAt ? ` · updated ${String(tpl.updatedAt).slice(0, 10)}` : ''}
          {tpl.updatedBy ? ` by ${tpl.updatedBy}` : ''}
        </p>
      )}

      {/* Totals over the WHOLE filtered set, not the page - 200 bins out of 347,067 is not a total
          anyone wants to read. */}
      {res?.totals && (
        <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900 px-3 py-2 flex flex-wrap gap-x-5 gap-y-1 text-xs">
          <span className="font-semibold uppercase tracking-wide text-gray-500">
            Totals · {res.date}
          </span>
          {(res.measures || []).map(m => (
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
                  : res ? `showing ${res.rows.length} of ${nFmt(res.total)}` : ''}
          </span>
          <span className="flex items-center gap-2">
            <button onClick={() => setPage(p => Math.max(1, p - 1))} disabled={page <= 1 || busy}
              className="px-2 py-1 rounded border border-gray-300 dark:border-gray-600 disabled:opacity-40">Prev</button>
            <span className="text-gray-500">page {nFmt(page)} / {nFmt(totalPages)}</span>
            <button onClick={() => setPage(p => Math.min(totalPages, p + 1))} disabled={page >= totalPages || busy}
              className="px-2 py-1 rounded border border-gray-300 dark:border-gray-600 disabled:opacity-40">Next</button>
          </span>
        </div>
        <div className="overflow-auto" style={{ maxHeight: '62vh' }}>
          <table className="min-w-full text-xs">
            <thead className="sticky top-0 z-10 bg-gray-50 dark:bg-gray-900">
              <tr>
                {cols.map(c => (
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
                      className={`px-2 py-1 whitespace-nowrap ${measures.has(cols[j]) ? 'text-right tabular-nums' : ''} ${
                        v === '' || v === null ? 'text-gray-300 dark:text-gray-600' : ''}`}>
                      {measures.has(cols[j]) ? nFmt(v) : (v === '' || v === null ? '—' : v)}
                    </td>
                  ))}
                </tr>
              ))}
              {!busy && res && !res.rows.length && (
                <tr><td colSpan={cols.length || 1} className="px-3 py-6 text-center text-gray-400">
                  {nFilters || search ? 'No bins match these filters.' : 'Nothing loaded for this snapshot.'}
                </td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
