import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { Loader2, RefreshCw, Download, Search, AlertTriangle, Info, CheckCircle2,
         FileSpreadsheet, ChevronRight, CalendarClock } from 'lucide-react';
import toast from 'react-hot-toast';
import { getAllocGapParams, getAllocGapCounts, getAllocGapPreview,
         exportAllocGap } from '../services/api';
import { pageCan, pageDenyTitle } from '../services/permGate';

/* Snowflake MIS — ALLOCATION GAP REPORTS.

   TWENTY-SEVEN SHEETS, AND THE FIRST QUESTION IS WHICH ONE TO OPEN. Each is a QUESTION the
   allocation team asks of a run — "display given but nothing allocated", "MSA sitting in a size
   nobody budgets" — and each answers it in the team's own template with its own GAP formula in
   the last column. Twenty-seven files is more than anyone opens one by one every morning, so this
   page leads with the COUNT: how many rows each report calls a gap today, ranked, with the empty
   ones pushed to the bottom and greyed. Picking one shows its rows; Download gives the workbook.

   THE VERDICT IS COMPUTED TWICE, ON PURPOSE, AND THAT IS NOT A DUPLICATE. In the workbook the GAP
   column is the template's own FORMULA, so a reader who edits a threshold gets a sheet that
   re-decides — which is the whole reason these are spreadsheets and not PDFs. On screen there is
   no formula engine, so ml-engine evaluates the same condition in SQL (one `gap_when` per report,
   which also drives the sort) and sends the word along with the row. Same condition, two
   renderings; see sf_alloc_gap.py.

   WHY THE COUNTS ARRIVE TOGETHER AND THE ROWS DO NOT. The counts are one sweep of 27 queries,
   ~23 s cold and then cached per session on the engine, because a finished run's numbers cannot
   change. The ROWS are fetched per report, on click, because the big ones are a quarter of a
   million rows and nobody wants 27 of those in a browser.

   SUBSTITUTED COLUMNS ARE CALLED OUT HERE AS WELL AS IN THE FILE. Four columns the ARS grid
   publishes as literal NULL are fed from the nearest real source; in the workbook each such
   header carries a cell note, and here the banner says it before the reader starts trusting a
   number. One of them — ALC GND — does not measure what its header says at all, and says so.

   THE WHOLE POPULATION, NOT JUST THE GAPS. A verdict column only means something against the rows
   it clears as well as the rows it fails, so the grid shows everything and sorts the failures
   first. The "only gaps" toggle is a view, never a different query. */

const PAGE_SIZE = 200;

const nFmt = (n) => (n === null || n === undefined || n === ''
  ? '—'
  : (typeof n === 'number' || /^-?[\d.]+$/.test(String(n)))
    ? Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 })
    : String(n));

/* Roughly how long a workbook of N rows takes to build, for telling the reader before they wait.

   ~2,500 rows/second, measured end to end on the 255,638-row reports with the engine under
   normal load; it reaches twice that on an idle box, so this errs slow deliberately — an
   estimate that is beaten reads as fast, one that is missed reads as broken. The cost is
   xlsxwriter putting down one cell at a time, NOT the query, which returns in well under a
   second even for the largest of these. Rounded hard for the same reason. */
const est = (rows) => {
  const s = Math.round(rows / 2500);
  if (s < 20) return 'a few seconds';
  if (s < 90) return `about ${Math.round(s / 10) * 10} seconds`;
  return `about ${Math.round(s / 30) / 2} minutes`;
};

const save = (blob, name) => {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name; a.click();
  URL.revokeObjectURL(url);
};

/* A session id is 20260919_125317_275 — a run's own identifier, not a date we do arithmetic on.
   Only the label is prettied, and the raw value is what goes back on the wire. */
const sesLabel = (s) => (/^\d{8}_\d{6}/.test(String(s || ''))
  ? `${String(s).slice(6, 8)}-${String(s).slice(4, 6)}-${String(s).slice(0, 4)}`
    + ` ${String(s).slice(9, 11)}:${String(s).slice(11, 13)}`
  : String(s || ''));

/* The template headers carry real newlines ('SUB\nDIV' is two lines in one cell). They are kept
   as they are in the data and only broken for display, so the grid's column names are literally
   the sheet's. */
const headerLines = (h) => String(h == null ? '' : h).split('\n');

export default function SfAllocGapReport() {
  const canExport = pageCan('export');

  const [params, setParams] = useState(null);
  const [session, setSession] = useState('');
  const [counts, setCounts] = useState(null);
  const [counting, setCounting] = useState(false);
  const [picked, setPicked] = useState('');
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [onlyGaps, setOnlyGaps] = useState(false);
  const [hideEmpty, setHideEmpty] = useState(true);
  const [q, setQ] = useState('');
  const [page, setPage] = useState(0);
  const [downloading, setDownloading] = useState('');
  const abortRef = useRef(null);

  // ── the catalogue and the sessions ──
  useEffect(() => {
    getAllocGapParams()
      .then(({ data: d }) => {
        setParams(d);
        setSession(d.latest || '');
        if ((d.layoutProblems || []).length) {
          // A layout mismatch means the templates and the engine disagree about a column, which
          // shows up as a workbook with its values one cell to the left. Loud, not logged.
          toast.error(`Template layout mismatch: ${d.layoutProblems.join(' | ')}`,
                      { duration: 12000 });
        }
      })
      .catch(e => toast.error(e?.response?.data?.error || e.message));
  }, []);

  // ── the sweep ──
  const sweep = useCallback((refresh) => {
    if (!session) return;
    setCounting(true);
    getAllocGapCounts(session, refresh)
      .then(({ data: d }) => setCounts(d.counts || []))
      .catch(e => toast.error(e?.response?.data?.error || e.message))
      .finally(() => setCounting(false));
  }, [session]);

  useEffect(() => { setCounts(null); setPicked(''); setData(null); }, [session]);
  useEffect(() => { if (session && !counts && !counting) sweep(false); },
    [session, counts, counting, sweep]);

  // ── the rows of the chosen report ──
  useEffect(() => {
    if (!picked || !session) { setData(null); return; }
    if (abortRef.current) abortRef.current.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setLoading(true); setPage(0); setQ('');
    getAllocGapPreview({ report: picked, session, limit: 2000 }, ac.signal)
      .then(({ data: d }) => setData(d))
      .catch(e => { if (!ac.signal.aborted) toast.error(e?.response?.data?.error || e.message); })
      .finally(() => { if (!ac.signal.aborted) setLoading(false); });
    return () => ac.abort();
  }, [picked, session]);

  const download = async (key, file) => {
    setDownloading(key);
    try {
      const { data: blob } = await exportAllocGap(key, session);
      save(blob, `${file || key}.xlsx`);
    } catch (e) {
      // A blob-typed error body arrives as a Blob, not JSON — read it before reporting.
      let msg = e.message;
      try { if (e?.response?.data instanceof Blob) msg = JSON.parse(await e.response.data.text()).error || msg; }
      catch { /* keep the transport message */ }
      toast.error(msg);
    } finally { setDownloading(''); }
  };

  // ── the list, ranked ──
  const listed = useMemo(() => {
    if (!counts) return [];
    const rows = counts.slice().sort((a, b) => {
      // Failures first, biggest first; a report that could not be counted sorts with them,
      // because "we do not know" is a thing to look at, not a thing to hide at the bottom.
      const ae = a.error ? 1 : 0, be = b.error ? 1 : 0;
      if (ae !== be) return be - ae;
      return (b.gaps || 0) - (a.gaps || 0);
    });
    return hideEmpty ? rows.filter(r => r.error || (r.gaps || 0) > 0) : rows;
  }, [counts, hideEmpty]);

  const emptyCount = useMemo(
    () => (counts || []).filter(r => !r.error && !(r.gaps || 0)).length, [counts]);
  const totalGaps = useMemo(
    () => (counts || []).reduce((s, r) => s + (r.gaps || 0), 0), [counts]);

  // ── the grid ──
  /* The verdict is wherever the SHEET puts its GAP column, which is not always last — the engine
     lays every column back into template order and says which is which, so this is a lookup and
     never an index arithmetic guess. */
  const gapCol = data ? (data.kinds || []).indexOf('verdict') : -1;
  const shown = useMemo(() => {
    if (!data) return [];
    let rows = data.rows;
    if (onlyGaps) rows = rows.filter(r => r[gapCol] && r[gapCol] !== 'OK');
    const needle = q.trim().toLowerCase();
    if (needle) rows = rows.filter(r => r.some(v => String(v ?? '').toLowerCase().includes(needle)));
    return rows;
  }, [data, onlyGaps, q, gapCol]);
  const pageRows = useMemo(
    () => shown.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE), [shown, page]);
  const pages = Math.max(1, Math.ceil(shown.length / PAGE_SIZE));

  const chosen = (counts || []).find(r => r.key === picked);
  const subNotes = data?.substituteNotes || {};

  return (
    <div className="p-4 space-y-3">
      <div>
        <h1 className="text-2xl font-bold flex items-center gap-2">
          <FileSpreadsheet className="text-teal-600" size={26} />
          Snowflake MIS — Allocation Gap Reports
        </h1>
        <p className="text-sm text-gray-600 mt-1 max-w-5xl leading-relaxed">
          Twenty-seven questions asked of one allocation run, each answered in the allocation
          team's own template with its own GAP rule in the last column. The list is ranked by how
          many rows each one calls a gap today. <strong>Download</strong> gives you that sheet as
          it is filed — formulas intact, so changing a threshold re-decides the verdict column.
          For the nightly set of all 27, use <span className="font-medium">Dump Scheduler</span>.
        </p>
      </div>

      {/* ── session ── */}
      <div className="bg-white rounded-xl border p-3 flex flex-wrap items-end gap-3">
        <div>
          <label className="block text-[11px] font-medium text-gray-500 mb-1">
            ALLOCATION SESSION
          </label>
          <select value={session} onChange={e => setSession(e.target.value)}
            className="border rounded-lg px-2.5 py-1.5 text-sm font-mono min-w-[16rem]">
            {(params?.sessions || []).map(s => (
              <option key={s} value={s}>
                {s}{s === params?.latest ? '  · latest' : ''}
              </option>
            ))}
          </select>
        </div>
        {params?.approvedAt && session === params.latest && (
          <div className="text-[11px] text-gray-500 pb-2">
            approved <span className="font-mono">{String(params.approvedAt).slice(0, 19)}</span>
            {' · '}{nFmt(params.gridRows)} grid rows
          </div>
        )}
        <div className="flex-1" />
        <button onClick={() => sweep(true)} disabled={counting || !session || !pageCan('sync')}
          title={pageCan('sync') ? undefined : pageDenyTitle('sync')}
          className="flex items-center gap-1.5 px-3 py-1.5 border rounded-lg text-sm hover:bg-gray-50 disabled:opacity-50">
          {counting ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
          Re-count
        </button>
      </div>

      {/* ── the two panes ── */}
      <div className="flex gap-3 items-start">
        {/* the 27, ranked */}
        <div className="w-[26rem] shrink-0 bg-white rounded-xl border">
          <div className="px-3 py-2 border-b flex items-center justify-between">
            <span className="text-xs font-semibold text-gray-700">
              {counting ? 'counting all 27…'
                : counts ? `${nFmt(totalGaps)} gap rows across ${counts.length} reports`
                : 'reports'}
            </span>
            {counts && emptyCount > 0 && (
              <button onClick={() => setHideEmpty(v => !v)}
                className="text-[11px] text-teal-700 hover:underline">
                {hideEmpty ? `show ${emptyCount} clean` : 'hide clean'}
              </button>
            )}
          </div>
          <div className="max-h-[70vh] overflow-y-auto divide-y">
            {counting && !counts && (
              <div className="p-6 text-center text-sm text-gray-500 flex flex-col items-center gap-2">
                <Loader2 className="animate-spin text-teal-600" size={20} />
                Counting every report against this run — about 20 seconds the first time,
                then it is remembered.
              </div>
            )}
            {listed.map(r => {
              const clean = !r.error && !(r.gaps || 0);
              return (
                <button key={r.key} onClick={() => setPicked(r.key)}
                  className={`w-full text-left px-3 py-2 hover:bg-teal-50/60 transition-colors
                    ${picked === r.key ? 'bg-teal-50 border-l-2 border-teal-600' : 'border-l-2 border-transparent'}`}>
                  <div className="flex items-start gap-2">
                    <div className="flex-1 min-w-0">
                      <div className={`text-[13px] font-medium truncate ${clean ? 'text-gray-400' : 'text-gray-800'}`}>
                        {r.title}
                      </div>
                      <div className="text-[10.5px] text-gray-400 leading-snug line-clamp-2">
                        {r.note}
                      </div>
                    </div>
                    <div className="text-right shrink-0">
                      {r.error ? (
                        <span title={r.error}
                          className="text-[11px] text-red-600 font-medium flex items-center gap-1">
                          <AlertTriangle size={11} /> failed
                        </span>
                      ) : clean ? (
                        <span className="text-[11px] text-gray-400 flex items-center gap-1">
                          <CheckCircle2 size={11} /> clean
                        </span>
                      ) : (
                        <>
                          <div className="text-[13px] font-semibold text-amber-700 tabular-nums">
                            {nFmt(r.gaps)}
                          </div>
                          <div className="text-[10px] text-gray-400 tabular-nums">
                            of {nFmt(r.total)}
                          </div>
                        </>
                      )}
                    </div>
                    <ChevronRight size={14} className="text-gray-300 mt-0.5 shrink-0" />
                  </div>
                  {(r.substitutes || []).length > 0 && (
                    <div className="text-[10px] text-amber-600 mt-0.5">
                      {r.substitutes.length} substituted column
                      {r.substitutes.length > 1 ? 's' : ''}
                    </div>
                  )}
                </button>
              );
            })}
            {counts && !listed.length && (
              <div className="p-6 text-center text-sm text-gray-500">
                Nothing to fix on this run — every one of the 27 came back clean.
              </div>
            )}
          </div>
        </div>

        {/* the chosen report */}
        <div className="flex-1 min-w-0 bg-white rounded-xl border">
          {!picked ? (
            <div className="p-10 text-center text-gray-400 text-sm">
              Pick a report to see its rows. The one at the top has the most to answer for.
            </div>
          ) : (
            <>
              <div className="px-3 py-2.5 border-b">
                <div className="flex items-start gap-3">
                  <div className="flex-1 min-w-0">
                    <div className="text-sm font-semibold text-gray-800">
                      {data?.title || chosen?.title}
                    </div>
                    <div className="text-[11px] text-gray-500 mt-0.5">
                      {data?.note || chosen?.note}
                    </div>
                    <div className="text-[11px] text-gray-500 mt-1">
                      <span className="font-mono">{data?.file || chosen?.file}.xlsx</span>
                      {data && <>
                        {' · '}<span className="font-semibold text-amber-700">{nFmt(data.gaps)}</span>
                        {' gap of '}{nFmt(data.total)} rows
                        {data.total > data.rows.length && (
                          <span className="text-gray-400">
                            {' · showing the first '}{nFmt(data.rows.length)}
                            {', gaps first — the file has all of them'}
                          </span>
                        )}
                      </>}
                    </div>
                  </div>
                  <div className="shrink-0 text-right">
                    <button onClick={() => download(picked, data?.file || chosen?.file)}
                      disabled={!canExport || downloading === picked}
                      title={canExport ? 'Download this workbook, in its own template'
                                       : pageDenyTitle('export')}
                      className="flex items-center gap-1.5 px-3 py-1.5 bg-teal-600 text-white rounded-lg text-sm hover:bg-teal-700 disabled:opacity-50">
                      {downloading === picked
                        ? <Loader2 size={14} className="animate-spin" />
                        : <Download size={14} />}
                      {downloading === picked ? 'Building…' : 'Download'}
                    </button>
                    {/* A SILENT WAIT IS WHAT MAKES A SLOW DOWNLOAD FEEL BROKEN. The whole sheet
                        is built before a single byte is sent — there is no progress to stream —
                        so the size of the wait is stated up front, from the row count we already
                        have, rather than left to be discovered. */}
                    {data && data.total > 40000 && (
                      <div className="text-[10px] text-gray-500 mt-1 max-w-[11rem] leading-snug">
                        {downloading === picked
                          ? `writing ${nFmt(data.total)} rows with live formulas — about ${est(data.total)}`
                          : `${nFmt(data.total)} rows · about ${est(data.total)} to build`}
                      </div>
                    )}
                  </div>
                </div>

                {/* the caveats, before the reader starts trusting a number */}
                {Object.entries(subNotes).map(([col, note]) => (
                  <div key={col}
                    className="mt-2 flex items-start gap-1.5 text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2 py-1.5">
                    <AlertTriangle size={12} className="mt-0.5 shrink-0" />
                    <span>
                      <span className="font-semibold font-mono">
                        {String(col).replace(/\n/g, ' ')}
                      </span>
                      {' — '}{note}
                    </span>
                  </div>
                ))}

                <div className="mt-2 flex items-center gap-3">
                  <label className="flex items-center gap-1.5 text-[11px] text-gray-600 cursor-pointer">
                    <input type="checkbox" checked={onlyGaps}
                      onChange={e => { setOnlyGaps(e.target.checked); setPage(0); }} />
                    Only gap rows
                  </label>
                  <div className="relative flex-1 max-w-sm">
                    <Search size={12} className="absolute left-2 top-2 text-gray-400" />
                    <input value={q} onChange={e => { setQ(e.target.value); setPage(0); }}
                      placeholder="find in the loaded rows"
                      className="w-full border rounded-lg pl-7 pr-2 py-1 text-xs" />
                  </div>
                  {pages > 1 && (
                    <div className="flex items-center gap-1.5 text-[11px] text-gray-600 ml-auto">
                      <button onClick={() => setPage(p => Math.max(0, p - 1))} disabled={!page}
                        className="px-2 py-0.5 border rounded disabled:opacity-40">Prev</button>
                      <span>page {page + 1} / {pages}</span>
                      <button onClick={() => setPage(p => Math.min(pages - 1, p + 1))}
                        disabled={page >= pages - 1}
                        className="px-2 py-0.5 border rounded disabled:opacity-40">Next</button>
                    </div>
                  )}
                </div>
              </div>

              <div className="overflow-auto max-h-[62vh]">
                {loading ? (
                  <div className="p-10 text-center text-gray-500 flex items-center justify-center gap-2">
                    <Loader2 className="animate-spin text-teal-600" size={18} /> reading the run…
                  </div>
                ) : !data ? null : (
                  <table className="text-[11.5px] w-full">
                    <thead className="sticky top-0 bg-gray-50 z-10">
                      <tr>
                        {data.columns.map((h, i) => (
                          <th key={i}
                            className={`px-2 py-1.5 text-left font-semibold border-b whitespace-nowrap align-bottom
                              ${i === gapCol ? 'bg-yellow-100' : ''}
                              ${(data.substitutes || []).includes(h) ? 'bg-amber-50 text-amber-800' : 'text-gray-600'}`}
                            title={subNotes[h] || undefined}>
                            {headerLines(h).map((ln, k) => <div key={k}>{ln}</div>)}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {pageRows.map((row, ri) => (
                        <tr key={ri} className="border-b hover:bg-gray-50">
                          {row.map((v, ci) => (
                            <td key={ci}
                              className={`px-2 py-1 whitespace-nowrap
                                ${ci === gapCol
                                  ? (v && v !== 'OK'
                                      ? 'font-semibold text-amber-700 bg-amber-50'
                                      : 'text-gray-400')
                                  : 'text-gray-700'}`}>
                              {ci === gapCol ? v : nFmt(v)}
                            </td>
                          ))}
                        </tr>
                      ))}
                      {!pageRows.length && (
                        <tr><td colSpan={data.columns.length}
                          className="p-8 text-center text-gray-400">
                          {onlyGaps ? 'No gap rows in what is loaded.' : 'Nothing matches.'}
                        </td></tr>
                      )}
                    </tbody>
                  </table>
                )}
              </div>
            </>
          )}
        </div>
      </div>

      <div className="flex items-start gap-1.5 text-[11px] text-gray-500 px-1">
        <Info size={12} className="mt-0.5 shrink-0" />
        <span>
          The verdict column here is the same rule the sheet computes, evaluated in SQL because a
          browser has no formula engine. In the downloaded file it is the template's own formula,
          so editing a threshold re-decides it. Rows are the whole population with gaps sorted
          first — a verdict only means something against the rows it clears too.
          {' '}<CalendarClock size={11} className="inline -mt-0.5" /> All 27 on a schedule:
          Dump Scheduler → <span className="font-medium">Allocation Gap Reports</span>.
        </span>
      </div>
    </div>
  );
}
