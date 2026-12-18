/* Report Snapshots - one report's schedule, saved as a Dump Scheduler job.
 * Backend: PUT / DELETE /report-snapshots/reports/:id/schedule, app/report_snapshot/schedule.py.
 * 18-Dec-2026: "Also dump to a folder" (report_snapshot/dump.py) - unticked = the copy only, as before; ticked =
 * Optional Filters + Output, like the Dump Scheduler. Filters narrow the FILE only (none = full data); the table
 * keeps every row. Owner + Who can see this as on the Dump Scheduler. */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, Filter, FolderOpen, Loader2, Plus, Search, X } from 'lucide-react';
import toast from 'react-hot-toast';
import ScheduleDialog, { Section, lbl, inp } from '../schedule/ScheduleDialog';
import { rsSetSchedule, rsRemoveSchedule, rsColumnValues } from '../../services/reportSnapshotApi';
import { apiError } from '../../lib/apiError';

const FORMATS = [
  ['raw', 'Raw', 'CSV, the full column list'],
  ['template', 'Template', "Formatted Excel in the report's uploaded format template (MIS / Inventory reports); CSV when it has none"],
];

const dumpFrom = (d) => ({
  on: !!d, base: d?.base || '', format: d?.format === 'template' ? 'template' : 'raw',
  rows: Object.entries(d?.filters || {}).map(([col, values]) => ({ col, values })),
});

/* Values of one column: a search box over the latest copy's distinct values, ticked ones on top. */
function ValuePicker({ reportId, col, value, onChange }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [res, setRes] = useState({ values: [], more: false, loading: false, error: '' });
  const box = useRef(null);
  useEffect(() => {
    if (!open || !col) return undefined;
    let on = true;
    const t = setTimeout(() => {
      setRes(r => ({ ...r, loading: true, error: '' }));
      rsColumnValues(reportId, col, q).then(({ data }) => on && setRes({ values: data.values || [], more: !!data.more, loading: false, error: '' }))
        .catch(e => on && setRes({ values: [], more: false, loading: false, error: apiError(e, 'Values') }));
    }, 250);
    return () => { on = false; clearTimeout(t); };
  }, [open, col, q, reportId]);
  useEffect(() => {
    if (!open) return undefined;
    const close = (e) => { if (box.current && !box.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);
  const picked = new Set(value);
  const list = [...value, ...res.values.filter(v => !picked.has(v))];
  const toggle = (v) => onChange(picked.has(v) ? value.filter(x => x !== v) : [...value, v]);
  return (
    <div ref={box} className="relative flex-1 min-w-0">
      <button type="button" disabled={!col} onClick={() => setOpen(o => !o)}
        className={`${inp} flex items-center justify-between text-left disabled:bg-gray-100`}>
        <span className={`truncate ${value.length ? 'text-gray-800' : 'text-gray-400'}`}>
          {value.length ? (value.length <= 3 ? value.join(', ') : `${value.length} values`) : (col ? 'All values' : 'Pick a column first')}</span>
        <ChevronDown size={14} className="text-gray-400 shrink-0" />
      </button>
      {open && (
        <div className="absolute z-20 mt-1 w-full bg-white border border-gray-200 rounded-lg shadow-lg">
          <div className="p-2 border-b border-gray-100 flex items-center gap-1.5">
            <Search size={13} className="text-gray-400" />
            <input autoFocus value={q} onChange={e => setQ(e.target.value)} placeholder="Search values…" className="flex-1 text-xs outline-none" />
            {value.length > 0 && <button type="button" onClick={() => onChange([])} className="text-[11px] text-red-600 hover:underline">Clear</button>}
          </div>
          <ul className="max-h-56 overflow-y-auto py-1">
            {res.loading && <li className="px-3 py-1.5 text-xs text-gray-400 flex items-center gap-1.5"><Loader2 size={12} className="animate-spin" /> Loading…</li>}
            {res.error && <li className="px-3 py-1.5 text-xs text-red-600">{res.error}</li>}
            {!res.loading && !res.error && !list.length && <li className="px-3 py-1.5 text-xs text-gray-400">No values</li>}
            {list.map(v => (
              <li key={v}><label className="flex items-center gap-2 px-3 py-1 text-xs text-gray-700 hover:bg-gray-50 cursor-pointer">
                <input type="checkbox" checked={picked.has(v)} onChange={() => toggle(v)} /><span className="truncate">{v}</span></label></li>
            ))}
            {res.more && <li className="px-3 py-1.5 text-[11px] text-gray-400">More values than shown - type to search.</li>}
          </ul>
        </div>
      )}
    </div>
  );
}

function DumpSections({ report, dump, setDump }) {
  const [cols, setCols] = useState(null);         // null = loading
  const [colErr, setColErr] = useState('');
  useEffect(() => {
    if (!dump.on || cols) return;
    rsColumnValues(report.REPORT_ID, '').then(({ data }) => {
      setCols(data.columns || []);
      if (!data.columns) setColErr('The table has not been created yet - filters can be added after the first run.');
    }).catch(e => { setCols([]); setColErr(apiError(e, 'Columns')); });
  }, [dump.on, cols, report.REPORT_ID]);
  const set = (p) => setDump(d => ({ ...d, ...p }));
  const setRow = (i, p) => set({ rows: dump.rows.map((r, j) => (j === i ? { ...r, ...p } : r)) });
  const used = useMemo(() => new Set(dump.rows.map(r => r.col)), [dump.rows]);
  const nFilters = dump.rows.filter(r => r.col && r.values.length).length;

  return (
    <>
      <Section n={3} title="Dump" hint="optional - also write the copy to a folder" />
      <label className="flex items-start gap-2 text-xs text-gray-700">
        <input type="checkbox" className="mt-0.5" checked={dump.on} onChange={e => set({ on: e.target.checked })} />
        <span><span className="font-medium">Also dump to a folder</span><br />
          <span className="text-gray-500">{dump.on
            ? 'After a good copy, the run writes a file from the table. No filters = the full data.'
            : 'Off: the run only copies the report into its table.'}</span></span>
      </label>

      {dump.on && (
        <>
          <details open={nFilters > 0} className="bg-gray-50 rounded-lg p-3">
            <summary className="text-xs font-medium text-gray-600 cursor-pointer select-none flex items-center gap-1.5">
              <Filter size={13} className="text-blue-600" /> Optional Filters
              {nFilters > 0 && <span className="ml-1 px-1.5 rounded bg-blue-100 text-blue-700 text-[10px]">{nFilters}</span>}
            </summary>
            <div className="mt-2 space-y-2">
              <p className="text-[11px] text-gray-500">Narrow the dump file to these values. The table keeps every row.</p>
              {colErr && <p className="text-[11px] text-amber-600">{colErr}</p>}
              {dump.rows.map((r, i) => (
                <div key={i} className="flex items-center gap-2">
                  <div className="w-48 shrink-0">
                    <select value={r.col} onChange={e => setRow(i, { col: e.target.value, values: [] })} className={inp}>
                      <option value="">— column —</option>
                      {r.col && !(cols || []).includes(r.col) && <option value={r.col}>{r.col} (not in the table now)</option>}
                      {(cols || []).filter(c => c === r.col || !used.has(c)).map(c => <option key={c} value={c}>{c}</option>)}
                    </select>
                  </div>
                  <ValuePicker reportId={report.REPORT_ID} col={r.col} value={r.values} onChange={values => setRow(i, { values })} />
                  <button type="button" aria-label="Remove filter" onClick={() => set({ rows: dump.rows.filter((_, j) => j !== i) })}
                    className="p-1 text-gray-400 hover:text-red-600"><X size={14} /></button>
                </div>
              ))}
              <button type="button" disabled={cols === null} onClick={() => set({ rows: [...dump.rows, { col: '', values: [] }] })}
                className="text-xs font-medium text-blue-700 hover:underline flex items-center gap-1 disabled:opacity-50">
                {cols === null ? <Loader2 size={12} className="animate-spin" /> : <Plus size={12} />} Add filter</button>
            </div>
          </details>

          <Section n={4} title="Output" hint="where the files are written" />
          <div><span className={lbl}>Format</span>
            <div className="flex flex-wrap gap-1.5">
              {FORMATS.map(([k, l, tip]) => (
                <button key={k} type="button" aria-pressed={dump.format === k} title={tip} onClick={() => set({ format: k })}
                  className={`px-2.5 py-1 rounded-lg text-xs font-medium border transition-colors
                    ${dump.format === k ? 'bg-blue-600 text-white border-blue-600' : 'bg-white text-gray-600 border-gray-300 hover:bg-gray-50'}`}>{l}</button>
              ))}
            </div>
            <p className="text-[11px] text-gray-500 mt-1">{FORMATS.find(f => f[0] === dump.format)[2]}.</p></div>
          <label className="block"><span className={lbl}>Dump folder (UNC or local path) <span className="text-red-500">*</span></span>
            <div className="relative">
              <FolderOpen size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400" />
              <input value={dump.base} onChange={e => set({ base: e.target.value })} placeholder="\\server\share\dumps" className={`${inp} pl-8`} />
            </div>
            <span className="text-[11px] text-gray-500">Files land in a dated subfolder: &lt;folder&gt;/YYYY_MM_DD/</span></label>
        </>
      )}
    </>
  );
}

export default function ScheduleForm({ report, schedule, canEdit, onClose, onSaved }) {
  const [dump, setDump] = useState(() => dumpFrom(schedule?.DUMP));

  const save = (b) => {
    let d = null;
    if (dump.on) {
      if (!dump.base.trim()) { toast.error('Enter the dump folder, or untick "Also dump to a folder"'); return Promise.resolve(false); }
      d = { base: dump.base.trim(), format: dump.format,
            filters: Object.fromEntries(dump.rows.filter(r => r.col && r.values.length).map(r => [r.col, r.values])) };
    }
    return rsSetSchedule(report.REPORT_ID, { ...b, dump: d }).then(({ data }) => onSaved(data.schedules));
  };

  return (
    <ScheduleDialog name={report.REPORT_NAME} schedule={schedule} canEdit={canEdit} onClose={onClose} sharing
      denyTitle="You need the Report Snapshots edit and Dump Scheduler manage permissions"
      detailsHint="what is copied, and where it runs" onTimeout="fail and keep the last good copy"
      // A master is not built from the day's sale and stock, so there is nothing to wait for.
      defaultWait={report.CATEGORY === 'Masters' ? 0 : 120}
      details={(
        <div><span className={lbl}>Report</span>
          <div className="text-xs text-gray-700 font-mono leading-snug">{report.VIEW_SCHEMA}.{report.VIEW_NAME}<br />→ {report.TARGET_SCHEMA}.{report.TARGET_TABLE}</div></div>
      )}
      extra={<DumpSections report={report} dump={dump} setDump={setDump} />} extraCount={dump.on ? 2 : 1}
      onSave={save}
      onRemove={() => rsRemoveSchedule(report.REPORT_ID).then(({ data }) => onSaved(data.schedules))} />
  );
}
