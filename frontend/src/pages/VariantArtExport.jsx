/* Gen Art Export and Variant Art Export (redesigned 31-Dec-2026): 1. give generic articles + colours, 2. filter their
 * C-ART rows, 3. download them - a second workbook and so on when Excel's limit is reached. The two pages are the same;
 * only `KINDS` differs. A list can also be saved with a schedule (a Dump Scheduler job), in the closed part at the end.
 * Backend: ml-engine app/api/variant_export.py. */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, CalendarClock, CheckCircle2, Download, FileDown, FileUp, Loader2, Play, RefreshCw, Trash2, Upload } from 'lucide-react';
import toast from 'react-hot-toast';
import { runDumpScheduleNow } from '../services/api';
import { variantApi, genApi } from '../services/variantExportApi';
import { pageCan, pageDenyTitle } from '../services/permGate';
import { apiError } from '../lib/apiError';
import { describeCron, fmt } from '../lib/dumpSchedule';
import ExportTable, { Step, btn, main, num } from '../components/ExportTable';
import ScheduleDialog, { lbl, inp } from '../components/schedule/ScheduleDialog';

const icon = 'p-1.5 rounded-lg disabled:opacity-40';
const FOLDER = '\\\\mis\\01-MIS\\SnowFlake\\09-MR-ST-ARTICLE';
const DATES = [['yesterday', 'Yesterday'], ['last_month', 'Last day of previous month']];
const BUSY = new Set(['RUNNING', 'QUEUED']);
const TONE = { DONE: 'bg-green-100 text-green-700', FAILED: 'bg-red-100 text-red-700', RUNNING: 'bg-blue-100 text-blue-700', QUEUED: 'bg-amber-100 text-amber-700' };

const readB64 = (file) => new Promise((res, rej) => {
  const r = new FileReader();
  r.onload = () => res(String(r.result));
  r.onerror = () => rej(r.error);
  r.readAsDataURL(file);
});

function saveBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 20000);
}
const nameOf = (resp, dflt) => (/filename="([^"]+)"/.exec(resp.headers?.['content-disposition'] || '') || [])[1] || dflt;

// A refused download arrives as a Blob holding the JSON error.
async function blobError(e, what) {
  if (e?.response?.data instanceof Blob) {
    try { e.response.data = JSON.parse(await e.response.data.text()); } catch { /* not JSON: apiError falls back to the status */ }
  }
  return apiError(e, what);
}

const KINDS = {
  var: { api: variantApi, title: 'Variant Art Export', file: 'VARIANT_ART', level: 'one row per store and variant (size)', time: 'usually half a minute to two minutes' },
  gen: { api: genApi, title: 'Gen Art Export', file: 'GEN_ART', level: 'one row per store, generic article and colour', time: 'usually 15 to 30 seconds' },
};
const TEMPLATE = 'GEN_ART_NUMBER,CLR\r\n1241093127,A_MIX\r\n1210054449,WHT\r\n';

/* What became of the list: how many articles have C-ART rows, and which do not. */
function ListResult({ d, file }) {
  const missing = () => saveBlob(new Blob([`GEN_ART_NUMBER,CLR,ST_CD,ARTICLE_NUMBER,REASON\r\n${d.missing.map(m => [m.gen, m.clr, m.st, m.article, m.why].map(v => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\r\n')}\r\n`],
    { type: 'text/csv' }), `${file}_NOT_FOUND.csv`);
  return (
    <div className="space-y-2 text-xs">
      <p className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg bg-gray-50 px-3 py-2 text-gray-700">
        <span className="flex items-center gap-1 font-semibold text-green-700"><CheckCircle2 size={14} /> {d.named ? `${num(d.found)} of ${num(d.named)} articles have C-ART data` : `${num(d.given)} rows read`}</span>
        <span><b>{num(d.total)}</b> rows, as at {d.asOf}</span>
        {d.duplicates > 0 && <span className="text-gray-500">{num(d.duplicates)} repeated lines ignored</span>}</p>
      {d.ignored?.length > 0 && <p className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-amber-900"><AlertTriangle size={13} className="mr-1 inline" />Columns of your file that were not used: <b>{d.ignored.join(', ')}</b></p>}
      {d.missingCount > 0 && (
        <details className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-amber-900">
          <summary className="cursor-pointer font-semibold"><AlertTriangle size={13} className="mr-1 inline" />{num(d.missingCount)} article(s) are not in the result - see why</summary>
          <button type="button" className="mt-2 inline-flex items-center gap-1 font-medium underline" onClick={missing}><Download size={12} /> Download this list</button>
          <div className="mt-1 max-h-48 overflow-auto"><table className="w-full"><tbody>{d.missing.slice(0, 200).map((m, i) => (
            <tr key={i} className="border-t border-amber-200"><td className="pr-3">{m.gen || m.article}</td><td className="pr-3">{m.clr || 'all colours'}</td><td className="pr-3">{m.st || 'all stores'}</td><td>{m.why}</td></tr>))}</tbody></table>
            {d.missingCount > 200 && <p className="mt-1">The first 200 are shown{d.missingCount > d.missing.length ? `; the download has the first ${num(d.missing.length)}` : '; the download has all'}.</p>}</div>
        </details>
      )}
    </div>
  );
}

/* Name, folder and date of a list's file, with the shared schedule dialog around them. `list` null = a new one. */
function ListSchedule({ k, list, roots, canEdit, payload, onClose, onDone }) {
  const s = list?.schedule;
  const [f, setF] = useState({ name: list?.NAME || '', base: s?.base || FOLDER, dateRule: s?.dateRule || 'yesterday' });
  const set = (p) => setF(x => ({ ...x, ...p }));
  async function save(b) {
    if (!f.name.trim()) { toast.error('Give the list a name'); return false; }
    if (!f.base.trim()) { toast.error('Enter the folder'); return false; }
    const schedule = { ...b, base: f.base.trim(), dateRule: f.dateRule };
    const { data } = list ? await k.api.schedule(list.LIST_ID, schedule) : await k.api.create({ ...payload, name: f.name.trim(), schedule });
    onDone(data);
    return true;
  }
  return (
    <ScheduleDialog name={f.name || 'uploaded list'} schedule={s} canEdit={canEdit} denyTitle="You need the Dump Scheduler manage permission" onClose={onClose}
      detailsHint="what is written, and where" onTimeout="fail and write nothing" onSave={save}
      details={(
        <>
          <label><span className={lbl}>List name (also the file name)</span>
            <input value={f.name} disabled={!!list} maxLength={80} onChange={e => set({ name: e.target.value })} placeholder="e.g. WINTER JACKETS"
              className={`${inp} ${list ? 'bg-gray-100 text-gray-500' : ''}`} /></label>
          <label className="sm:col-span-2 order-last"><span className={lbl}>Folder - a dated folder is made inside it each day</span>
            <input value={f.base} onChange={e => set({ base: e.target.value })} className={`${inp} font-mono`} />
            <span className="mt-1 block text-[11px] text-gray-400">Allowed: {roots.join(' · ')}</span></label>
          <label className="sm:col-span-2 order-last"><span className={lbl}>Data as at</span>
            <select value={f.dateRule} onChange={e => set({ dateRule: e.target.value })} className={inp}>
              {DATES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
        </>
      )} />
  );
}

export default function VariantArtExport({ kind = 'var' }) {
  const k = KINDS[kind];
  const [home, setHome] = useState(null);
  const [loadErr, setLoadErr] = useState('');
  const [fileName, setFileName] = useState('');
  const [paste, setPaste] = useState('');
  const [body, setBody] = useState(null);          // the list as sent: a file or pasted text
  const [result, setResult] = useState(null);      // the server's answer for `body` and the date
  const [getting, setGetting] = useState(false);
  const [getErr, setGetErr] = useState('');
  const [date, setDate] = useState('yesterday');
  const [day, setDay] = useState('');
  const asAt = date === 'pick' ? day : date;
  const [conds, setConds] = useState({});          // the filters: kept when the list or the date changes
  const run = useRef(0);
  const [busy, setBusy] = useState('');
  const [dialog, setDialog] = useState(null);       // {list: null | row}
  const [sure, setSure] = useState(null);

  const load = useCallback(() => k.api.home().then(({ data }) => { setHome(data); setLoadErr(''); }).catch(e => setLoadErr(apiError(e, 'Load'))), [k]);
  useEffect(() => { load(); }, [load]);
  const running = home?.lists?.some(l => BUSY.has(l.schedule?.LAST_STATUS));
  useEffect(() => {
    if (!running) return undefined;
    const t = setInterval(load, 10000);
    return () => clearInterval(t);
  }, [running, load]);

  // The list or the date changed: get the rows again. Only the newest answer is shown.
  useEffect(() => {
    const me = ++run.current;
    setResult(null); setGetErr('');
    if (!body || !asAt) { setGetting(false); return undefined; }
    setGetting(true);
    k.api.tablePrepare({ ...body, date: asAt }).then(({ data }) => { if (me === run.current) setResult(data); })
      .catch(e => { if (me === run.current) setGetErr(apiError(e, 'List')); }).finally(() => { if (me === run.current) setGetting(false); });
    return () => { run.current += 1; };
  }, [body, asAt, k]);
  async function pickFile(f) {
    try { const b = { file_b64: await readB64(f), file_name: f.name }; setFileName(f.name); setPaste(''); setBody(b); }
    catch { toast.error('Could not read the file'); }
  }
  const clear = () => { setBody(null); setFileName(''); setPaste(''); };
  async function download(body, key, label) {
    if (body.date === '') { toast.error('Pick a date'); return; }
    setBusy(key);
    const t = toast.loading(`${label}: exporting, usually one to two minutes…`);
    try {
      const r = await k.api.download(body);
      const n = nameOf(r, `${k.file}.csv`);
      saveBlob(r.data, n);
      toast.success(n.endsWith('.zip') ? `Downloaded ${n}: more rows than one Excel sheet holds, so it has several files` : `Downloaded ${n}`, { id: t, duration: 6000 });
    } catch (e) { toast.error(await blobError(e, 'Export'), { id: t, duration: 10000 }); } finally { setBusy(''); }
  }
  async function exportTable(body, format, rows) {
    setBusy(`t${format}`);
    const t = toast.loading(`Exporting ${num(rows)} rows…`);
    try {
      const r = await k.api.tableExport({ ...body, format });
      const n = nameOf(r, `${k.file}.csv`);
      saveBlob(r.data, n);
      toast.success(n.endsWith('.zip') ? `Downloaded ${n}: open it, each file inside is a workbook` : `Downloaded ${n}`, { id: t, duration: 6000 });
    } catch (e) { toast.error(await blobError(e, 'Export'), { id: t, duration: 10000 }); } finally { setBusy(''); }
  }
  async function replaceFile(l, f) {
    setBusy(`file${l.LIST_ID}`);
    try {
      const body = { file_b64: await readB64(f), file_name: f.name };
      const { data: c } = await k.api.check(body);
      const { data } = await k.api.replaceFile(l.LIST_ID, body);
      setHome(data);
      toast.success(`${l.NAME}: now ${num(c.rows)} rows${c.unknownCount ? `, ${num(c.unknownCount)} of them not found in the masters` : ''}`, { duration: 8000 });
    } catch (e) { toast.error(apiError(e, 'Replace'), { duration: 10000 }); } finally { setBusy(''); }
  }
  async function runNow(l) {
    setBusy(`run${l.LIST_ID}`);
    try { await runDumpScheduleNow(l.schedule.ID); toast.success(`${l.NAME}: started`); await load(); }
    catch (e) { toast.error(apiError(e, 'Run now'), { duration: 10000 }); } finally { setBusy(''); }
  }
  async function remove(l) {
    if (sure !== l.LIST_ID) { setSure(l.LIST_ID); toast('Click delete again to remove the list and its schedule'); return; }
    setSure(null); setBusy(`del${l.LIST_ID}`);
    try { const { data } = await k.api.remove(l.LIST_ID); setHome(data); toast.success(`${l.NAME} deleted. Files already written stay.`); }
    catch (e) { toast.error(apiError(e, 'Delete')); } finally { setBusy(''); }
  }

  const up = pageCan('upload'), ex = pageCan('export'), can = up && ex;
  return (
    <div className="mx-auto w-full min-w-0 max-w-[1500px] space-y-4 p-4">
      <div className="flex flex-wrap items-end gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-[15px] font-bold text-gray-800"><FileUp size={18} className="text-blue-700" /> {k.title}</h1>
          <p className="mt-1 text-xs text-gray-600">Give your articles, filter, download. <b>C-ART records only</b>, {k.level}.</p>
        </div>
        <div className="ml-auto flex items-end gap-2">
          <label><span className={lbl}>Data as at</span>
            <select value={date} onChange={e => setDate(e.target.value)} className={inp}>
              {[...DATES, ['pick', 'Pick a date']].map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
          {date === 'pick' && <label><span className={lbl}>Date</span><input type="date" value={day} onChange={e => setDay(e.target.value)} className={inp} /></label>}
        </div>
      </div>

      <Step n={1} title="Your articles" right={<>
        {body && <button type="button" className={btn} onClick={clear}>New list</button>}
        <button type="button" onClick={() => saveBlob(new Blob([TEMPLATE], { type: 'text/csv' }), `${k.file}_TEMPLATE.csv`)} className="inline-flex items-center gap-1 text-xs font-medium text-blue-700 hover:underline"><Download size={12} /> Template</button></>}>
        {!can && <p className="text-xs text-amber-800">{pageDenyTitle(up ? 'export' : 'upload')}</p>}
        <div className="grid gap-3 md:grid-cols-2">
          <div>
            <textarea value={paste} rows={5} disabled={!can} onChange={e => { setPaste(e.target.value); setFileName(''); setBody(null); }} aria-label="Paste generic article and colour"
              placeholder={'Paste two columns from Excel: generic article and colour\n1241093127\tA_MIX\n1210054449\tWHT'} className={`${inp} font-mono text-xs`} />
            <button type="button" className={`${main} mt-1`} disabled={!can || !paste.trim() || getting || !!body} onClick={() => setBody({ paste })}>Get data</button>
          </div>
          <label title={can ? undefined : pageDenyTitle(up ? 'export' : 'upload')} className={`flex cursor-pointer items-center justify-center gap-2 rounded-lg border border-dashed border-gray-300 px-3 py-6 text-xs text-gray-600 hover:border-blue-500 ${can ? '' : 'pointer-events-none opacity-50'}`}>
            <Upload size={16} className="shrink-0 text-blue-700" /><span className="truncate">{fileName || 'or choose an Excel (.xlsx) or CSV file'}</span>
            <input type="file" accept=".xlsx,.xlsm,.csv,.txt" className="hidden" disabled={!can} onChange={e => { const f = e.target.files?.[0]; e.target.value = ''; if (f) pickFile(f); }} />
          </label>
        </div>
        <p className="text-[11px] text-gray-500">Any mix of divisions, up to {num(home?.maxRows || 200000)} lines. Leave the colour empty for all colours of an article. A ST_CD column can be added to limit the stores.</p>
        {getting && <p className="flex items-center gap-2 text-xs text-gray-600" role="status"><Loader2 size={14} className="animate-spin" /> Getting the C-ART rows of your articles, {k.time}…</p>}
        {getErr && <p className="text-xs text-red-700" role="alert">{getErr}</p>}
        {result && <ListResult d={result} file={k.file} />}
      </Step>

      <ExportTable key={result?.total ? result.token : 'none'} api={k.api} data={result?.total ? result : null} conds={conds} setConds={setConds} busy={busy} onExport={exportTable} />

      <details className="rounded-xl border border-gray-200 bg-white">
        <summary className="cursor-pointer px-4 py-3 text-[13px] font-semibold text-gray-800">Daily file to a folder (optional){home?.lists?.length ? ` · ${home.lists.length} saved` : ''}</summary>
        <div className="flex flex-wrap items-center gap-2 px-4 pb-3">
          <p className="text-xs text-gray-600">Saves the list above and writes its C-ART rows to a folder on a schedule. The filters of step 2 are not part of it.</p>
          <span className="ml-auto flex gap-2"><button type="button" className={btn} disabled={!result || !!busy || !up || !home?.canSchedule} onClick={() => setDialog({ list: null })}
            title={home && !home.canSchedule ? 'You need the Dump Scheduler manage permission' : result ? undefined : 'Give your articles first'}><CalendarClock size={14} /> Save and schedule this list</button>
            <button type="button" onClick={load} className={btn}><RefreshCw size={13} /> Refresh</button></span></div>
        {loadErr && <p className="px-4 pb-3 text-xs text-red-700">{loadErr}</p>}
        {!home && !loadErr && <p className="px-4 pb-4 text-xs text-gray-500"><Loader2 size={13} className="mr-1 inline animate-spin" />Loading…</p>}
        {home && !home.lists.length && <p className="px-4 pb-4 text-xs text-gray-500">No saved lists.</p>}
        {home?.lists.length > 0 && (
          <div className="overflow-x-auto"><table className="w-full text-left text-xs">
            <thead className="bg-gray-50 text-[11px] text-gray-500"><tr>{['List', 'Folder', 'Schedule', 'Last run', 'Actions'].map(h => <th key={h} className="px-4 py-2 font-semibold">{h}</th>)}</tr></thead>
            <tbody>{home.lists.map(l => {
              const s = l.schedule, st = s?.LAST_STATUS, id = l.LIST_ID, spin = (k, I) => (busy === `${k}${id}` ? <Loader2 size={14} className="animate-spin" /> : <I size={14} />);
              const edit = l.canEdit && up && !busy, deny = l.canEdit ? undefined : `Only ${l.CREATED_BY} or an administrator`;
              return (
                <tr key={id} className="border-t border-gray-100 align-top">
                  <td className="px-4 py-2"><div className="font-semibold text-gray-800">{l.NAME}</div>
                    <div className="text-[11px] text-gray-500">{num(l.ROW_COUNT)} rows{l.GEN_COUNT ? ` · ${num(l.GEN_COUNT)} articles` : ''}{l.STORE_COUNT ? ` · ${num(l.STORE_COUNT)} stores` : ''}</div>
                    <div className="text-[11px] text-gray-400">{l.UPDATED_BY} · {fmt(l.UPDATED_AT)}</div></td>
                  <td className="max-w-[260px] break-all px-4 py-2 font-mono text-[11px] text-gray-600">{s?.base || '—'}</td>
                  <td className="px-4 py-2 text-gray-700">{s ? <>{describeCron(s.CRON_EXPR, s.RUN_ONCE)}
                    <div className="text-[11px] text-gray-400">{s.ENABLED ? (s.NEXT_RUN ? `next ${fmt(s.NEXT_RUN)}` : 'no next run') : 'paused'} · data: {s.dateRule === 'last_month' ? 'last month end' : 'yesterday'}</div></> : 'No schedule'}</td>
                  <td className="max-w-[260px] px-4 py-2">{st ? <><span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${TONE[st] || 'bg-gray-100 text-gray-600'}`}>{st}</span>
                    <div className="mt-0.5 text-[11px] text-gray-400">{fmt(s.LAST_RUN_AT)}</div>
                    {st === 'FAILED' && s.LAST_ERROR && <div className="text-[11px] text-red-700" title={s.LAST_ERROR}>{s.LAST_ERROR.slice(0, 120)}</div>}</> : <span className="text-gray-400">not run yet</span>}</td>
                  <td className="px-4 py-2"><div className="flex items-center">
                    <button className={`${icon} text-green-600 hover:bg-green-50`} title="Run now and write the file to the folder" aria-label="Run now" disabled={!s || !!busy || BUSY.has(st)} onClick={() => runNow(l)}>{spin('run', Play)}</button>
                    <button className={`${icon} text-blue-700 hover:bg-blue-50`} title={ex ? 'Download the data now' : pageDenyTitle('export')} aria-label="Download data" disabled={!ex || !!busy} onClick={() => download({ listId: id, date: s?.dateRule || 'yesterday' }, `dl${id}`, l.NAME)}>{spin('dl', Download)}</button>
                    <button className={`${icon} text-gray-600 hover:bg-gray-100`} title={deny || 'Schedule, folder and date'} aria-label="Schedule" disabled={!edit} onClick={() => setDialog({ list: l })}><CalendarClock size={14} /></button>
                    <button className={`${icon} text-gray-600 hover:bg-gray-100`} title="Download the uploaded list" aria-label="Download the uploaded list" disabled={!!busy}
                      onClick={() => k.api.rows(id).then(r => saveBlob(r.data, nameOf(r, 'LIST.csv'))).catch(async e => toast.error(await blobError(e, 'Download')))}><FileDown size={14} /></button>
                    <label className={`${icon} cursor-pointer text-gray-600 hover:bg-gray-100 ${edit ? '' : 'pointer-events-none opacity-40'}`} title={deny || 'Replace the list with a new file (the schedule stays)'}>
                      {spin('file', Upload)}<input type="file" accept=".xlsx,.xlsm,.csv,.txt" className="hidden" aria-label="Replace the list" disabled={!edit}
                        onChange={e => { const f = e.target.files?.[0]; e.target.value = ''; if (f) replaceFile(l, f); }} /></label>
                    <button className={`${icon} text-red-500 hover:bg-red-50 ${sure === id ? 'bg-red-100' : ''}`} title={deny || 'Delete the list and its schedule'} aria-label="Delete" disabled={!edit} onClick={() => remove(l)}>{spin('del', Trash2)}</button>
                  </div></td>
                </tr>
              );
            })}</tbody></table></div>
        )}
      </details>

      {dialog && <ListSchedule k={k} list={dialog.list} roots={home?.roots || []} canEdit={!!home?.canSchedule} payload={body} onClose={() => setDialog(null)} onDone={setHome} />}
    </div>
  );
}
