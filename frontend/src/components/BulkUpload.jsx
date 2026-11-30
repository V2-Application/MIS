import React, { useState, useCallback, useEffect } from 'react';
import { useDropzone } from 'react-dropzone';
import { Upload, FileSpreadsheet, CheckCircle, XCircle, AlertCircle, X, Download, Eye, Loader2, ChevronDown, Maximize2 } from 'lucide-react';
import { previewUpload } from '../services/api';
import LastLoaded from './LastLoaded';
import { DetailsToggle } from './ShowDetails';
import { useShowDetails } from './useShowDetails';
import { uploadedRowCount } from '../services/akashApi';

/**
 * The two uploaders answer in DIFFERENT shapes, and the result panel below reads the
 * live one:
 *   upload.js (SQL Server) -> { total, success: <number>, failed, status: 'COMPLETED' }
 *   akash/masterData.js    -> { success: true, rowsProcessed, rowsInserted }   (no status)
 * With `status` undefined the panel fell through to its last branch and reported a fully
 * successful Snowflake load as "Upload Failed" with three blank counters — the upload had
 * actually written every row (UPLOAD_LOG: 666 parsed / 666 loaded / SUCCESS).
 * Map the mirror's shape onto the panel's fields; the live shape is returned untouched.
 */
function normaliseUploadResult(d) {
  if (!d || typeof d !== 'object') return d;
  if (typeof d.status === 'string') return d;          // live shape — byte-identical
  if (d.success !== true) return d;                    // a real failure, or a shape we do not know
  const inserted = uploadedRowCount({ data: d });
  return {
    ...d,
    status:  'COMPLETED',
    total:   Number(d.rowsProcessed ?? inserted),
    success: inserted,
    failed:  0,
  };
}

const FISCAL_MONTH_SHORT_BU = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'];

function getCurrentFyYearBU() {
  const now = new Date();
  return now.getMonth() >= 5 ? now.getFullYear() : now.getFullYear() - 1;
}

// Fiscal-year short form for a starting year, e.g. 2026 → "2026-27".
const fyShortBU = y => `${y}-${String(y + 1).slice(-2)}`;

// `wideWeeks` (e.g. 53) appends pivoted week columns 1..N after the key columns and
// emits two FY rows (this FY + last FY) so the "FY_WEEK horizontal, FY vertical"
// layout is self-documenting; each week cell is the presence flag "1".
// Columns flagged `auto` are filled in by the DB/loader (identity, DEFAULT, audit stamps). They are
// listed in the reference table so the grid's extra columns are accounted for, but a sample the user
// is meant to fill in must not contain them.
// `wideMonths` ({ months: 12, measure: 'NAT_MODEL' }) emits the OTHER accepted shape of a
// month-grain file: the month key column and the measure are dropped, and a column per fiscal
// month (APR-26 … MAR-27) is appended instead, each cell that month's measure. The uploader
// unpivots it back onto (month, measure), so this sample and the long one load identically.
// Bare month headers (APR) vs dated ones (APR-26). Bare means the fiscal year cannot be read off
// the header, so the sample must carry an FY column instead — see both call sites below.
const isPlainMonthHdr = (wm) => !!wm && wm.monthHeaderStyle === 'plain';
// A wide month table carries one figure per month ('FLR' under an 'APR' header) or several, in which
// case the measure has to be named IN the header ('APR QTY', 'APR VALUE') — a single column cannot
// hold two figures. Returns the measure list either way, so callers have one shape to handle.
const measuresOf = (wm) => (!wm ? [] : (Array.isArray(wm.measures) && wm.measures.length
  ? wm.measures : (wm.measure ? [wm.measure] : [])));

function downloadSampleCsv(allColumns, title, wideWeeks = 0, wideMonths = null) {
  const MONTH_KEYS = new Set(['MONTH', 'FY_MONTH', 'MONTH_NM', 'MONTH_NAME']);
  const columns = (allColumns || [])
    .filter(c => !c.auto)
    .filter(c => {
      if (!wideMonths) return true;
      const db = String(c.name || '').split('→').pop().trim().toUpperCase().replace(/[\s-]+/g, '_');
      /* `fyFromHeader` tables read the fiscal year off each month header ('APR-26' → FY 2026-27),
         so an FY column would be redundant there — and worse, a single vertical FY cannot describe
         a row whose columns span two fiscal years.
         BUT that only holds while the headers actually CARRY a year. With
         monthHeaderStyle:'plain' the headers are bare month names ('APR'), so there is nothing to
         read horizontally and the FY column is the ONLY place the year can live — it must stay.
         The uploader already handles this pairing: unpivotMonthsWide falls back to the row's FY
         column when a month header has no year. */
      if (wideMonths.fyFromHeader && !isPlainMonthHdr(wideMonths) && db === 'FY') return false;
      // Every measure drops out of the dimension list — it moves INTO the month headers. One-measure
      // tables declare `measure`, two-measure ones (the budgets) declare `measures`.
      return !MONTH_KEYS.has(db) && !measuresOf(wideMonths).some(x => db === x.toUpperCase());
    });
  if (!columns.length) return;
  // Header = Excel-side name (before the arrow): "JUN→CM_0" → "JUN", "ST-CD→ST_CD" → "ST-CD"
  const toHeader = n => (n.includes('→') ? n.split('→')[0].trim() : n);
  // DB-side name (after the arrow), normalised to underscores — drives the example-value heuristic.
  const toDbName = n => (n.includes('→') ? n.split('→')[1] : n).trim().toUpperCase().replace(/[\s-]+/g, '_');
  const esc = v => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };

  const fyY = getCurrentFyYearBU();
  const cellFor = (c, fyValue) => {
    const n   = c.name || '';
    const raw = toHeader(n).toUpperCase();
    const db  = toDbName(n);
    /* An EXPLICIT per-column example always wins. The heuristics below can only
       guess from the column NAME, so they left whole families of columns blank —
       LYSP's sample CSV came out with 3 of 21 cells filled (SAMPLE001 / 2026-27
       / W) because nothing here matches a date or a week number. A page that
       knows its own format can now state it, and state it CONSISTENTLY across
       columns, which a name-based guess can never do (a week number has to agree
       with the date next to it). '' is a deliberate example, so only `null` and
       `undefined` fall through. */
    if (c.example !== undefined && c.example !== null) return String(c.example);
    if (db === 'YEAR') return String(fyY);
    if (db === 'FY' || raw === 'FY') return fyValue;            // fiscal-year short form (row-varying)
    if (db === 'FLR' || raw === 'FLR') return 'NA';             // floor code — 'NA' placeholder
    if (db === 'SEG') return 'GM';
    if (db === 'DIV') return 'SF';
    if (db === 'SUB_DIV' || db === 'NEW_SUB_DIV') return 'BALLS';
    if (db === 'MONTH_YEAR' || db === 'MONTH' || db === 'MONTH_DATE') {
      const d = new Date(); return `${FISCAL_MONTH_SHORT_BU[d.getMonth()]}-${d.getFullYear()}`;  // e.g. JUN-2026
    }
    if (FISCAL_MONTH_SHORT_BU.includes(raw)) return '0';        // bare month header (JUN)
    // month-year header — hyphen in the source files (APR-2026), underscore in the DB column
    // (APR_2026), and live column lists use the DB spelling.
    if (/^[A-Z]{3}[-_]\d{2,4}$/.test(raw)) return '0';
    if (db === 'CLUSTER') return 'R3-01';
    if (db === 'SSN' || raw.startsWith('SSN')) return 'W';
    if (db === 'SUB_VALUE') return 'SAMPLE_VALUE';              // text, despite ending in "VALUE"
    if (/(_CD|_ID)$/.test(db)) return 'SAMPLE001';
    if (/_NM$/.test(db) || db.includes('NAME')) return 'Sample Name';
    if (db.includes('CAT')) return 'SAMPLE_CAT';
    if (/STK|QTY|FIX|PCT|BGT|AREA|VALUE|DENSITY|CAP|DAYS|PEND|ASP|ACP|CONT|MODEL|WEIGHT/.test(db)) return '0';
    /* Dates and week numbers, so a sample stops shipping blank cells for them.
       ISO, because it is the one form no reader can misread: this router's own
       exports emit '12/8/2024' and Snowflake AUTO reads slash dates month-first
       while the business means day-first (ref_sf_copy_date_auto_century). April
       1 is used for the same reason the LYSP examples do — it is the start of a
       fiscal year, so a date and an FY in the same row agree.
       LAST, so every rule above still wins. */
    if (/(^|_)(DATE|DT)$/.test(db) || db.endsWith('_DATE') || db.endsWith('_DT')) {
      return `${fyY}-04-01`;
    }
    if (/(^|_)(WK|WEEK)(_NO)?$/.test(db) || db.endsWith('_WK') || db.endsWith('_WEEK')) return '1';
    return '';
  };

  const weekHeaders = Array.from({ length: wideWeeks }, (_, i) => String(i + 1));
  // Fiscal months in FY order, carrying the year each one actually falls in: APR-26 … DEC-26, then
  // JAN-27 … MAR-27. The uploader checks that year against the row's FY, so it has to roll over.
  const monthMeasures = measuresOf(wideMonths);
  const monthHeaders = !wideMonths ? [] : Array.from({ length: wideMonths.months || 12 }, (_, i) => {
    const cal = (3 + i) % 12;                                   // 3 = APR in FISCAL_MONTH_SHORT_BU
    const yr  = fyY + (3 + i >= 12 ? 1 : 0);
    // 'plain' → bare fiscal month names (APR … MAR) and the year comes from the FY column instead.
    // Anything else keeps the dated form (APR-26 … MAR-27), which the uploader cross-checks
    // against the row's FY.
    return isPlainMonthHdr(wideMonths)
      ? FISCAL_MONTH_SHORT_BU[cal]
      : `${FISCAL_MONTH_SHORT_BU[cal]}-${String(yr).slice(-2)}`;
    // Two measures → two columns per month, month-major so a reader scans one month at a time:
    // 'APR QTY', 'APR VALUE', 'MAY QTY', 'MAY VALUE', … matching monthMeasureHeader() on the server.
  }).flatMap(h => (monthMeasures.length > 1 ? monthMeasures.map(x => `${h} ${x}`) : [h]));
  const header = [...columns.map(c => toHeader(c.name)), ...weekHeaders, ...monthHeaders].map(esc).join(',');
  const buildRow = fyValue => [
    ...columns.map(c => cellFor(c, fyValue)),
    ...weekHeaders.map(() => '1'),                              // floor value per week (0/blank = not present)
    ...monthHeaders.map(() => '1'),                             // that month's measure (blank = leave as is)
  ].map(esc).join(',');
  // `wideMonths.sampleRows` — realistic worked rows instead of one line of 1s, so the sample doubles
  // as documentation of what the month cells mean. Each entry keys DB column name → value, plus a
  // `months` array read positionally against monthHeaders. A short/absent months array leaves the
  // remaining cells blank, which is itself the documented "no row for that month" case.
  const sampleRows = (wideMonths && wideMonths.sampleRows) || null;
  const buildSampleRow = sr => [
    ...columns.map(c => {
      const v = sr[toDbName(c.name)];
      return v == null ? cellFor(c, fyShortBU(fyY)) : v;
    }),
    ...weekHeaders.map(() => '1'),
    // With two measures there are 2 header cells per month, so `months` is indexed by MONTH and each
    // entry may be an array of one value per measure. A scalar entry fills the first measure only —
    // which reads as "that month has a QTY but no VALUE yet", a real and loadable state.
    ...monthHeaders.map((_, i) => {
      if (!sr.months) return '';
      const n = Math.max(1, monthMeasures.length > 1 ? monthMeasures.length : 1);
      const e = sr.months[Math.floor(i / n)];
      if (e == null) return '';
      if (Array.isArray(e)) { const v = e[i % n]; return v == null ? '' : v; }
      return (i % n === 0) ? e : '';
    }),
  ].map(esc).join(',');
  const bodyRows = sampleRows
    ? sampleRows.map(buildSampleRow)
    : wideWeeks
      ? [buildRow(fyShortBU(fyY)), buildRow(fyShortBU(fyY - 1))] // FY vertical: this FY + last FY
      : [buildRow(fyShortBU(fyY))];

  const csv = `﻿${header}\n${bodyRows.join('\n')}\n`;   // BOM → Excel reads UTF-8 correctly
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url  = URL.createObjectURL(blob);
  const a    = document.createElement('a');
  a.href     = url;
  a.download = `sample_${(title || 'upload').toLowerCase().replace(/\s+/g, '_')}`
             + `${wideMonths ? '_wide_months' : ''}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

const STAGE_LABELS = { queued: 'Queued', parsing: 'Parsing Excel', building: 'Building records', inserting: 'Inserting to DB', merging: 'Merging', revising: 'Revising Display Qty', done: 'Done' };
const STAGE_ORDER  = ['queued','parsing','building','inserting','merging','revising','done'];

/* `lastLoad` / `lastLoadKnown` are optional: pass the { at, file, rows, by } entry
   for this table (from the page's one /last-load fetch) and the header states when
   the table was last loaded. Omitted, nothing is rendered and every existing caller
   behaves exactly as before — the SQL Server variants have no upload log to read. */
/* `collapsible` defaults TRUE, and `defaultOpen` FALSE, so EVERY uploader opens
   collapsed to its header and expands on click.

   It was opt-in before, and only 6 of the 30 pages rendering this component opted
   in — so 24 uploaders (all the OPT PR ones, the Planogram ones, Space Plan Masters,
   the Store Week/Month pages) still pushed their data grid below the fold, while
   Store Master and Store Floor each collapsed in a DIFFERENT way. Three behaviours
   for one control. Defaulting it here is the only change that reaches all 30 without
   editing 30 files, and the collapsed header still carries the title and the
   "Last loaded" line, so nothing informative is lost.

   A page that genuinely needs the panel open can still pass defaultOpen. */
/* `templateLabel` names the `onTemplate` button. `sampleCsv={false}` drops the
   client-built "Download Sample CSV" from the column reference and puts the
   onTemplate button there instead — for a page whose sample the server builds. */
/* `tableName` is optional: the fully-qualified table the upload lands in, shown as a
   chip beside the title. Omitted, the header is unchanged. */
/* `errorAction` is an optional node rendered at the right of the red error banner —
   the place a caller can hang "show me why" on, when it has more to say than the one
   line the banner holds. Omitted (every caller but the contribution uploader), the
   banner is exactly what it was. */
export default function BulkUpload({ title, description, templateUrl, columns, wideWeeks = 0, wideMonths = null, onUpload, extraOptions, serverProgress, collapsible = true, defaultOpen = false, disablePreview = false, lastLoad = null, lastLoadKnown = false, modeNote = null, onTemplate = null, templateLabel = 'Download template', sampleCsv = true, errorAction = null, tableName = null, onPreviewChange = null, inlinePreview = true }) {
  const [showDetails] = useShowDetails();
  const [open, setOpen]           = useState(defaultOpen);
  const [file, setFile]           = useState(null);
  const [uploading, setUploading] = useState(false);
  const [progress, setProgress]   = useState(0);
  const [result, setResult]       = useState(null);
  const [error, setError]         = useState(null);

  /* preview state */
  const [preview, setPreview]         = useState(null);   // { headers, rows, total }
  const [previewing, setPreviewing]   = useState(false);
  const [previewError, setPreviewError] = useState(null);
  const [showPreview, setShowPreview] = useState(true);
  const [fullscreen, setFullscreen]   = useState(false);   // full-screen preview modal

  /* `onPreviewChange` + `inlinePreview={false}` (opt-in, 11-Nov-2026): the page draws the
     preview itself, as its own section — this card still picks / parses / uploads the
     file and reports { file, preview, previewing, error } on every change. */
  useEffect(() => {
    if (onPreviewChange) onPreviewChange({ file, preview, previewing, error: previewError });
  }, [file, preview, previewing, previewError]); // eslint-disable-line react-hooks/exhaustive-deps

  /* auto-fetch preview when file is selected (skipped for huge matrix uploads) */
  useEffect(() => {
    if (disablePreview) { setPreview(null); setPreviewError(null); setPreviewing(false); return; }
    if (!file) { setPreview(null); setPreviewError(null); return; }
    let cancelled = false;
    setPreviewing(true);
    setPreview(null);
    setPreviewError(null);
    previewUpload(file)
      .then(res => { if (!cancelled) setPreview(res.data); })
      .catch(err => { if (!cancelled) setPreviewError(err.response?.data?.error || 'Could not load preview'); })
      .finally(() => { if (!cancelled) setPreviewing(false); });
    return () => { cancelled = true; };
  }, [file, disablePreview]);

  /* close full-screen preview on Escape */
  useEffect(() => {
    if (!fullscreen) return;
    const onKey = e => e.key === 'Escape' && setFullscreen(false);
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [fullscreen]);

  const onDrop = useCallback((accepted) => {
    if (accepted.length) {
      setFile(accepted[0]);
      setResult(null);
      setError(null);
      setShowPreview(true);
    }
  }, []);

  const { getRootProps, getInputProps, isDragActive } = useDropzone({
    onDrop,
    accept: {
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['.xlsx'],
      'application/vnd.ms-excel': ['.xls'],
      'application/vnd.ms-excel.sheet.binary.macroEnabled.12': ['.xlsb'],
      'text/csv': ['.csv'],
    },
    multiple: false,
  });

  const handleUpload = async () => {
    if (!file) return;
    setUploading(true);
    setProgress(0);
    setError(null);
    setResult(null);
    try {
      const res = await onUpload(file, (pct) => setProgress(pct));
      setResult(normaliseUploadResult(res.data));
    } catch (err) {
      setError(err.response?.data?.error || err.message || 'Upload failed');
    } finally {
      setUploading(false);
    }
  };

  const clearFile = (e) => {
    e.stopPropagation();
    setFile(null);
    setResult(null);
    setError(null);
    setPreview(null);
    setPreviewError(null);
  };

  return (
    <div className="shrink-0 bg-white rounded-xl shadow-sm border border-gray-200 overflow-hidden">
      {/* Header */}
      <div
        className={`bg-gradient-to-r from-blue-700 to-blue-500 px-4 py-3 ${collapsible ? 'cursor-pointer select-none' : ''}`}
        onClick={collapsible ? () => setOpen(o => !o) : undefined}
      >
        <div className="flex items-center gap-3">
          <FileSpreadsheet className="text-white shrink-0" size={15} />
          <div className="min-w-0 flex-1">
            <h2 className="text-sm font-semibold text-white flex items-center gap-2 flex-wrap">
              {title}
              {/* The database table this uploader writes, so the operator can find it
                  in Snowflake without reverse-engineering the logical name. Optional. */}
              {tableName && (
                <span onClick={e => e.stopPropagation()} title="Database table this upload writes to"
                  className="font-mono text-[10.5px] font-normal px-1.5 py-0.5 rounded bg-white/15 text-blue-50 select-all cursor-text">
                  {tableName}
                </span>
              )}
            </h2>
            {/* Behind the Details switch: this sentence is worth reading once and is
                noise every time after, and it was pushing the drop zone below the
                fold. `showDetails` is shared by every uploader — see ShowDetails.jsx.
                NOT gated on `open` (19-Nov-2026): on a collapsed panel the Details button
                flipped to "Hide details" and showed nothing. A collapsed panel has no drop
                zone to push down, so the sentence may show there too. */}
            {showDetails && description && (
              <p className="text-blue-100 text-xs mt-0.5">{description}</p>
            )}
            {/* Kept OUTSIDE the `open` check on purpose: "when was this last loaded"
                is the one thing worth seeing without expanding the panel. */}
            <LastLoaded info={lastLoad} known={lastLoadKnown} className="text-blue-100/90" />
          </div>
          <DetailsToggle tone='dark' />
          {collapsible && (
            <ChevronDown size={18} className={`text-white shrink-0 transition-transform ${open ? '' : '-rotate-90'}`} />
          )}
        </div>
      </div>

      <div className={`p-4 space-y-3 ${collapsible && !open ? 'hidden' : ''}`}>
        {/* One standard slot for "what does this upload do to the rows already
            there" — Replace / Merge / Append. Every page that hand-rolled its own
            banner for this said the same thing in a different shape and colour. */}
        {modeNote && showDetails && (
          <p className="flex items-start gap-1.5 text-[11.5px] leading-relaxed text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5">
            <AlertCircle size={12} className="mt-[2px] shrink-0 text-amber-500" />
            <span>{modeNote}</span>
          </p>
        )}

        {/* Extra options */}
        {extraOptions && <div>{extraOptions}</div>}

        {/* Dropzone */}
        <div
          {...getRootProps()}
          className={`upload-zone ${isDragActive ? 'active' : ''}`}
        >
          <input {...getInputProps()} />
          {file ? (
            <div className="flex items-center justify-center gap-3">
              <FileSpreadsheet className="text-green-500" size={18} />
              <div className="text-left">
                <p className="text-xs font-medium text-gray-800">{file.name}</p>
                <p className="text-xs text-gray-500">{(file.size / 1024).toFixed(1)} KB</p>
              </div>
              <button onClick={clearFile} className="ml-4 p-1 rounded-full hover:bg-gray-100">
                <X size={18} className="text-gray-400" />
              </button>
            </div>
          ) : (
            <div className="space-y-2">
              <Upload className="mx-auto text-blue-400" size={18} />
              <p className="text-xs text-gray-700 font-medium">
                {isDragActive ? 'Drop the file here' : 'Drag & drop or click to select'}
              </p>
              <p className="text-xs text-gray-400">Supports .xlsx, .xls, .xlsb, .csv (max 200 MB)</p>
            </div>
          )}
        </div>

        {/* ── Preview panel ── */}
        {file && !disablePreview && inlinePreview && (
          <div className="rounded-xl border border-gray-200 overflow-hidden">
            {/* preview header */}
            <div className="flex items-center justify-between px-3 py-1.5 bg-gray-50 border-b border-gray-200">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold text-gray-600">
                <Eye size={12} />
                Data Preview
                {preview && (
                  <span className="ml-1 text-gray-400 font-normal">
                    (showing {preview.rows.length} of {preview.total.toLocaleString()}{preview.capped ? '+' : ''} rows{preview.capped ? ' — preview only reads the first ' + preview.cap : ''})
                  </span>
                )}
              </div>
              {preview && (
                <div className="flex items-center gap-2">
                  <button
                    onClick={() => setFullscreen(true)}
                    className="flex items-center gap-1 text-[10px] text-blue-600 hover:underline"
                    title="Open preview full screen"
                  >
                    <Maximize2 size={11} /> Full screen
                  </button>
                  <button
                    onClick={() => setShowPreview(v => !v)}
                    className="text-[10px] text-blue-600 hover:underline"
                  >
                    {showPreview ? 'Hide' : 'Show'}
                  </button>
                </div>
              )}
            </div>

            {/* loading */}
            {previewing && (
              <div className="flex items-center gap-2 px-3 py-3 text-[11px] text-gray-500">
                <Loader2 size={13} className="animate-spin text-blue-500" />
                Parsing file…
              </div>
            )}

            {/* error */}
            {previewError && !previewing && (
              <p className="px-3 py-2 text-[11px] text-red-600">{previewError}</p>
            )}

            {/* table */}
            {preview && showPreview && !previewing && (
              <div className="overflow-auto" style={{ maxHeight: 220 }}>
                <table className="text-[10px] whitespace-nowrap border-collapse w-max min-w-full">
                  <thead className="sticky top-0 bg-gray-50 z-10">
                    <tr>
                      <th className="px-2 py-1 border-b border-gray-200 text-gray-400 font-semibold text-left w-6">#</th>
                      {preview.headers.map(h => (
                        <th key={h} className="px-2 py-1 border-b border-gray-200 text-gray-600 font-semibold text-left uppercase tracking-wide">
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {preview.rows.map((row, i) => (
                      <tr key={i} className={i % 2 === 0 ? 'bg-white' : 'bg-gray-50/60'}>
                        <td className="px-2 py-0.5 text-gray-300">{i + 1}</td>
                        {preview.headers.map(h => (
                          <td key={h} className="px-2 py-0.5 text-gray-700 max-w-[160px] truncate" title={row[h]}>
                            {row[h] || <span className="text-gray-300">—</span>}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {/* Progress bar */}
        {uploading && (
          <div className="space-y-3">
            <div>
              <div className="flex justify-between text-xs text-gray-500 mb-1">
                <span>{progress < 100 ? 'Uploading…' : 'Processing on server…'}</span>
                <span>{progress}%</span>
              </div>
              <div className="h-2 bg-gray-100 rounded-full overflow-hidden">
                <div
                  className={`h-full transition-all duration-300 rounded-full ${progress < 100 ? 'bg-blue-500' : 'bg-orange-400 animate-pulse'}`}
                  style={{ width: `${progress}%` }}
                />
              </div>
            </div>

            {progress === 100 && serverProgress && (
              <div className="rounded-xl border border-orange-200 bg-orange-50 p-3 space-y-3">
                <div className="flex flex-wrap gap-1.5">
                  {STAGE_ORDER.filter(s => s !== 'done').map(s => {
                    const currentIdx = STAGE_ORDER.indexOf(serverProgress.stage);
                    const thisIdx    = STAGE_ORDER.indexOf(s);
                    const done       = thisIdx < currentIdx;
                    const active     = s === serverProgress.stage;
                    return (
                      <span key={s} className={`px-2 py-0.5 rounded-full text-xs font-medium border
                        ${done   ? 'bg-green-100 border-green-300 text-green-700' :
                          active  ? 'bg-orange-200 border-orange-400 text-orange-800 animate-pulse' :
                                    'bg-gray-100 border-gray-200 text-gray-400'}`}>
                        {done ? '✓ ' : active ? '⟳ ' : ''}{STAGE_LABELS[s]}
                      </span>
                    );
                  })}
                </div>

                {serverProgress.stage === 'parsing' && serverProgress.parseSubStage && (
                  <p className="text-xs text-orange-700 font-medium animate-pulse">{serverProgress.parseSubStage}</p>
                )}

                {serverProgress.wide ? (
                  /* Wide (store-contribution) upload: show rows inserted / total rows only. */
                  <>
                    <div className="grid grid-cols-2 gap-2 text-center">
                      {[
                        { label: 'Total Rows', val: serverProgress.totalRows > 0 ? serverProgress.totalRows.toLocaleString() : '…' },
                        { label: 'Inserted',   val: (serverProgress.insertedRows || 0).toLocaleString() },
                      ].map(s => (
                        <div key={s.label} className="bg-white rounded-lg p-2 shadow-sm">
                          <p className="text-sm font-bold text-gray-800">{s.val}</p>
                          <p className="text-xs text-gray-400">{s.label}</p>
                        </div>
                      ))}
                    </div>
                    {serverProgress.stage === 'inserting' && serverProgress.totalRows > 0 && (
                      <div>
                        <div className="flex justify-between text-xs text-gray-500 mb-1">
                          <span>Inserting rows…</span>
                          <span>{Math.round(((serverProgress.insertedRows || 0) / serverProgress.totalRows) * 100)}%</span>
                        </div>
                        <div className="h-1.5 bg-orange-100 rounded-full overflow-hidden">
                          <div className="h-full bg-orange-400 rounded-full transition-all duration-500"
                            style={{ width: `${Math.min(100, ((serverProgress.insertedRows || 0) / serverProgress.totalRows) * 100)}%` }} />
                        </div>
                        <p className="text-xs text-gray-400 mt-1">
                          {(serverProgress.insertedRows || 0).toLocaleString()} / {serverProgress.totalRows.toLocaleString()} rows inserted
                        </p>
                      </div>
                    )}
                  </>
                ) : (
                  <>
                    <div className="grid grid-cols-3 gap-2 text-center">
                      {[
                        { label: 'Rows',    val: serverProgress.totalRows > 0 ? serverProgress.totalRows.toLocaleString() : (serverProgress.stage === 'parsing' ? '…' : '—') },
                        { label: 'Records', val: serverProgress.totalRecords > 0 ? serverProgress.totalRecords.toLocaleString() : '…' },
                        serverProgress.monthsTotal > 0
                          ? { label: 'Months', val: `${serverProgress.monthsDone} / ${serverProgress.monthsTotal}` }
                          : { label: 'Chunks', val: serverProgress.totalChunks > 0 ? `${serverProgress.doneChunks} / ${serverProgress.totalChunks}` : '—' },
                      ].map(s => (
                        <div key={s.label} className="bg-white rounded-lg p-2 shadow-sm">
                          <p className="text-sm font-bold text-gray-800">{s.val}</p>
                          <p className="text-xs text-gray-400">{s.label}</p>
                        </div>
                      ))}
                    </div>

                    {serverProgress.monthsTotal > 0 && (
                      <div>
                        <div className="flex justify-between text-xs text-gray-500 mb-1">
                          <span>Uploading month {serverProgress.monthsDone} of {serverProgress.monthsTotal}{serverProgress.currentMonth ? ` — ${serverProgress.currentMonth}` : ''}</span>
                          <span>{Math.round((serverProgress.monthsDone / serverProgress.monthsTotal) * 100)}%</span>
                        </div>
                        <div className="h-1.5 bg-orange-100 rounded-full overflow-hidden">
                          <div className="h-full bg-orange-400 rounded-full transition-all duration-500"
                            style={{ width: `${(serverProgress.monthsDone / serverProgress.monthsTotal) * 100}%` }} />
                        </div>
                        <p className="text-xs text-gray-400 mt-1">
                          {(serverProgress.inserted || 0).toLocaleString()} / {(serverProgress.totalRecords || 0).toLocaleString()} records upserted
                        </p>
                      </div>
                    )}

                    {serverProgress.stage === 'inserting' && serverProgress.totalChunks > 0 && (
                      <div>
                        <div className="flex justify-between text-xs text-gray-500 mb-1">
                          <span>Inserting chunk {serverProgress.doneChunks} of {serverProgress.totalChunks}</span>
                          <span>{Math.round((serverProgress.doneChunks / serverProgress.totalChunks) * 100)}%</span>
                        </div>
                        <div className="h-1.5 bg-orange-100 rounded-full overflow-hidden">
                          <div className="h-full bg-orange-400 rounded-full transition-all duration-500"
                            style={{ width: `${(serverProgress.doneChunks / serverProgress.totalChunks) * 100}%` }} />
                        </div>
                        <p className="text-xs text-gray-400 mt-1">
                          {(serverProgress.doneChunks * 50000).toLocaleString()} / {serverProgress.totalRecords.toLocaleString()} records inserted
                        </p>
                      </div>
                    )}

                    {serverProgress.stage === 'merging' && (
                      <p className="text-xs text-orange-700 font-medium animate-pulse">Merging into database…</p>
                    )}
                  </>
                )}
              </div>
            )}

            {progress === 100 && !serverProgress && (
              <p className="text-xs text-gray-400">File received — waiting for server…</p>
            )}
          </div>
        )}

        {/* Upload button */}
        <button
          onClick={handleUpload}
          disabled={!file || uploading}
          className="w-full py-1.5 rounded-lg font-semibold text-white text-xs bg-blue-700 hover:bg-blue-800 disabled:opacity-40 disabled:cursor-not-allowed transition-colors flex items-center justify-center gap-2"
        >
          <Upload size={14} />
          {uploading ? (progress < 100 ? 'Uploading…' : 'Processing…') : 'Upload File'}
        </button>

        {templateUrl && (
          <a href={templateUrl} download className="block text-center text-xs text-blue-600 hover:underline">
            Download sample template
          </a>
        )}

        {/* Most templates in this app are generated by an endpoint and arrive as a
            blob, which a plain <a download> cannot express — that is the reason
            pages kept their own "Download Template" button instead of adopting this
            component. `onTemplate` does the saving itself. */}
        {onTemplate && (
          <button
            type="button"
            onClick={onTemplate}
            className="w-full flex items-center justify-center gap-1.5 py-1.5 rounded-lg border border-gray-200 hover:bg-gray-50 text-gray-700 text-xs font-semibold transition-colors"
          >
            <Download size={13} /> {templateLabel}
          </button>
        )}

        {/* Result */}
        {result && (
          <div className={`rounded-xl p-3 ${result.status === 'COMPLETED' ? 'bg-green-50 border border-green-200' : result.status === 'PARTIAL' ? 'bg-yellow-50 border border-yellow-200' : 'bg-red-50 border border-red-200'}`}>
            <div className="flex items-center gap-2 mb-2">
              {result.status === 'COMPLETED' && <CheckCircle className="text-green-600" size={14} />}
              {result.status === 'PARTIAL'   && <AlertCircle className="text-yellow-600" size={14} />}
              {result.status === 'FAILED'    && <XCircle className="text-red-600" size={14} />}
              <span className="font-semibold text-gray-800">
                {result.status === 'COMPLETED' ? 'Upload Successful' : result.status === 'PARTIAL' ? 'Partial Upload' : 'Upload Failed'}
              </span>
            </div>
            <div className="grid grid-cols-3 gap-3 mt-3">
              {[
                { label: 'Total Rows', val: result.total,   color: 'text-gray-700' },
                { label: 'Inserted',   val: result.success, color: 'text-green-700' },
                { label: 'Failed',     val: result.failed,  color: 'text-red-600'   },
              ].map(s => (
                <div key={s.label} className="text-center bg-white rounded-lg p-2 shadow-sm">
                  <p className={`text-xs font-semibold ${s.color}`}>{s.val}</p>
                  <p className="text-xs text-gray-500">{s.label}</p>
                </div>
              ))}
            </div>
            {result.errors?.length > 0 && (
              <div className="mt-3">
                <p className="text-xs font-medium text-gray-700 mb-1">Errors (first 20):</p>
                <div className="max-h-40 overflow-y-auto rounded-lg bg-white border border-red-100 p-2 space-y-1">
                  {result.errors.map((e, i) => (
                    <p key={i} className="text-xs text-red-600">{e}</p>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {error && (
          <div className="rounded-xl bg-red-50 border border-red-200 p-3 flex items-start gap-2">
            <XCircle className="text-red-500 shrink-0 mt-0.5" size={14} />
            <p className="text-xs text-red-700 flex-1 min-w-0">{error}</p>
            {errorAction && <div className="shrink-0">{errorAction}</div>}
          </div>
        )}

        {/* Column reference */}
        {columns && columns.length > 0 && (
          <details className="group">
            <summary className="cursor-pointer text-xs text-blue-700 font-medium hover:underline select-none list-none flex items-center justify-between">
              <span>
                View expected columns ({columns.filter(c => !c.auto).length}{wideWeeks ? ` + weeks 1–${wideWeeks}` : ''})
                {columns.some(c => c.auto) && (
                  <span className="font-normal text-gray-400"> + {columns.filter(c => c.auto).length} auto</span>
                )}
                {wideMonths && (
                  <span className="font-normal text-gray-400"> · or WIDE, a column per month</span>
                )}
              </span>
              <span className="flex items-center gap-3">
                {/* `sampleCsv={false}`: the page's server-built sample (onTemplate) is THE
                    sample, so a second, client-guessed CSV is not offered next to it. */}
                {sampleCsv ? (
                  <button
                    type="button"
                    onClick={e => { e.preventDefault(); downloadSampleCsv(columns, title, wideWeeks); }}
                    className="flex items-center gap-1 text-xs text-green-700 font-medium hover:underline"
                  >
                    <Download size={11} />
                    {wideMonths ? 'Sample CSV (long)' : 'Download Sample CSV'}
                  </button>
                ) : onTemplate && (
                  <button
                    type="button"
                    onClick={e => { e.preventDefault(); onTemplate(); }}
                    className="flex items-center gap-1 text-xs text-green-700 font-medium hover:underline"
                  >
                    <Download size={11} /> {templateLabel}
                  </button>
                )}
                {/* Both shapes load the same way, so the sample the planners actually keep — a
                    column per month — is offered next to the stored (long) one. */}
                {wideMonths && (
                  <button
                    type="button"
                    title={`Dimensions, then a column per month (APR…MAR) holding ${wideMonths.measure}`}
                    onClick={e => { e.preventDefault(); downloadSampleCsv(columns, title, 0, wideMonths); }}
                    className="flex items-center gap-1 text-xs text-green-700 font-medium hover:underline"
                  >
                    <Download size={11} />
                    Sample CSV (wide months)
                  </button>
                )}
              </span>
            </summary>
            <div className="mt-2 rounded-xl border border-gray-200 overflow-hidden">
              <table className="w-full text-xs">
                <thead>
                  <tr>
                    <th className="table-head">#</th>
                    <th className="table-head">Column Name</th>
                    <th className="table-head">Required</th>
                  </tr>
                </thead>
                <tbody>
                  {columns.map((col, i) => (
                    <tr key={i} className={col.auto ? 'bg-gray-50/60' : 'hover:bg-gray-50'}>
                      <td className="table-cell text-gray-400">{i + 1}</td>
                      <td className={`table-cell font-mono ${col.auto ? 'text-gray-400' : 'font-medium'}`}>{col.name}</td>
                      <td className="table-cell">
                        {col.auto
                          ? <span className="text-gray-400 italic" title="Filled in automatically by the database — leave it out of your file (it is kept out of the sample CSV too)">Auto</span>
                          : col.required
                            ? <span className="text-red-500 font-semibold">Yes</span>
                            : <span className="text-gray-400">No</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {wideWeeks > 0 && (
              <p className="mt-2 text-[11px] text-gray-500 leading-relaxed">
                <span className="font-medium text-gray-600">+ week columns 1 – {wideWeeks}</span> (FY_WEEK pivoted horizontally).
                Each week cell is a presence flag: <span className="font-mono">1</span> = store-floor active that week,
                blank / <span className="font-mono">0</span> = not. On upload these are un-pivoted into one <span className="font-mono">FY_WEEK</span> row per active week.
                Put one row per <span className="font-mono">FY</span> (FY runs down the rows).
              </p>
            )}
          </details>
        )}
      </div>

      {/* ── Full-screen preview modal ── */}
      {fullscreen && preview && (
        <div className="fixed inset-0 z-[100] bg-black/50 flex flex-col p-4" onClick={() => setFullscreen(false)}>
          <div className="bg-white rounded-xl shadow-2xl flex flex-col flex-1 min-h-0 overflow-hidden" onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between px-4 py-2.5 border-b border-gray-200 bg-gray-50 shrink-0">
              <div className="flex items-center gap-2 text-sm font-semibold text-gray-700 min-w-0">
                <Eye size={14} className="shrink-0" />
                <span className="truncate">Data Preview{file ? ` — ${file.name}` : ''}</span>
                <span className="text-gray-400 font-normal text-xs shrink-0">
                  (showing {preview.rows.length} of {preview.total.toLocaleString()}{preview.capped ? '+' : ''} rows{preview.capped ? ' — preview only reads the first ' + preview.cap : ''})
                </span>
              </div>
              <button onClick={() => setFullscreen(false)} title="Close (Esc)"
                className="p-1.5 rounded hover:bg-gray-200 text-gray-500 shrink-0">
                <X size={18} />
              </button>
            </div>
            <div className="flex-1 overflow-auto p-2">
              <table className="text-xs whitespace-nowrap border-collapse w-max min-w-full">
                <thead className="sticky top-0 bg-gray-50 z-10">
                  <tr>
                    <th className="px-2 py-1.5 border-b border-gray-200 text-gray-400 font-semibold text-left w-8">#</th>
                    {preview.headers.map(h => (
                      <th key={h} className="px-3 py-1.5 border-b border-gray-200 text-gray-600 font-semibold text-left uppercase tracking-wide">{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {preview.rows.map((row, i) => (
                    <tr key={i} className={i % 2 === 0 ? 'bg-white' : 'bg-gray-50/60'}>
                      <td className="px-2 py-1 text-gray-300">{i + 1}</td>
                      {preview.headers.map(h => (
                        <td key={h} className="px-3 py-1 text-gray-700" title={row[h]}>
                          {row[h] || <span className="text-gray-300">—</span>}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
