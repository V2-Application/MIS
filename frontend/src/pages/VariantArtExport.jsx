/* Variant Art Export: upload generic article + colour (store and variant optional) and get only those rows of
 * ST-MJ-VAR-ART-RETAIL - as a download now, or as a file written to a folder on a schedule.
 * Gen Art Export (18-Dec-2026, GenArtExport.jsx) is the same page one level up: colour needed, store and generic
 * article optional, rows of ST-MJ-GEN-CLR-RETAIL. Only `KINDS` differs.
 * A saved list's schedule is a Dump Scheduler job, so it also shows there. Backend: app/api/variant_export.py. */
import React, { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, CalendarClock, CheckCircle2, Download, FileDown, FileUp, Loader2, Play, RefreshCw, Trash2, Upload, X } from 'lucide-react';
import toast from 'react-hot-toast';
import { runDumpScheduleNow } from '../services/api';
import { variantApi, genApi } from '../services/variantExportApi';
import { pageCan, pageDenyTitle } from '../services/permGate';
import { apiError } from '../lib/apiError';
import { describeCron, fmt } from '../lib/dumpSchedule';
import ScheduleDialog, { lbl, inp } from '../components/schedule/ScheduleDialog';

const btn = 'inline-flex items-center gap-1.5 rounded-lg border border-gray-300 bg-white px-3 py-1.5 text-xs font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-50';
const main = 'inline-flex items-center gap-1.5 rounded-lg bg-blue-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-800 disabled:opacity-50';
const icon = 'p-1.5 rounded-lg disabled:opacity-40';
const num = (n) => Number(n || 0).toLocaleString('en-IN');
const FOLDER = '\\\\mis\\01-MIS\\SnowFlake\\09-MR-ST-ARTICLE';
const DATES = [['yesterday', 'Yesterday'], ['last_month', 'Last day of previous month (same as the view)']];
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
  var: {
    api: variantApi, title: 'Variant Art Export', report: 'ST-MJ-VAR-ART-RETAIL', variants: true, file: 'VARIANT_ART',
    lead: 'Upload generic article + colour',
    template: 'ST_CD,ARTICLE_NUMBER,GEN_ART_NUMBER,CLR\r\nHB05,1210054449001,1210054449,A_MIX\r\nHB05,,1210054449,A_MIX\r\n,,1210054449,A_MIX\r\n',
    paste: '…or paste from Excel: ST_CD, ARTICLE_NUMBER, GEN_ART_NUMBER, CLR',
    rule: <><b>GEN_ART_NUMBER</b> and <b>CLR</b> are needed on every row. <b>ST_CD</b> is optional (blank = all stores), <b>ARTICLE_NUMBER</b> (variant) is
      optional (blank = all its variants). CLR can be the code (A_MIX) or the name (ASSORTED).</>,
  },
  gen: {
    api: genApi, title: 'Gen Art Export', report: 'ST-MJ-GEN-CLR-RETAIL', variants: false, file: 'GEN_ART',
    lead: 'Upload colour (store and generic article optional)',
    template: 'ST_CD,GEN_ART_NUMBER,CLR\r\nHB05,1241093127,A_MIX\r\n,1241093127,A_MIX\r\nHB05,,WHT\r\n',
    paste: '…or paste from Excel: ST_CD, GEN_ART_NUMBER, CLR',
    rule: <><b>CLR</b> is needed on every row: the code (A_MIX) or the name (ASSORTED MIX). <b>ST_CD</b> is optional (blank = all stores),
      <b> GEN_ART_NUMBER</b> is optional (blank = every generic article in that colour - a big file without a store).</>,
  },
};

/* What the server read from the file, and the rows that can never match. */
function CheckResult({ c, k }) {
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg bg-gray-50 px-3 py-2 text-xs text-gray-700">
        <span className="flex items-center gap-1 font-semibold text-green-700"><CheckCircle2 size={14} /> {num(c.rows)} rows read</span>
        <span>{num(c.generics)} generic articles</span><span>{num(c.colours)} colours</span>
        {k.variants ? <span>{c.articles ? `${num(c.articles)} variants named` : 'all variants'}</span>
          : c.allGenericRows > 0 && <span>{num(c.allGenericRows)} rows for every article in the colour</span>}
        <span>{c.stores ? `${num(c.stores)} stores` : 'all stores'}{c.stores && c.allStoreRows ? ` + ${num(c.allStoreRows)} rows for all stores` : ''}</span>
        {c.duplicates > 0 && <span className="text-gray-500">{num(c.duplicates)} repeated rows ignored</span>}
      </div>
      {c.unknownCount > 0 && (
        <details className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          <summary className="cursor-pointer font-semibold"><AlertTriangle size={13} className="mr-1 inline" />{num(c.unknownCount)} row(s) will give no data - click to see why</summary>
          <div className="mt-2 max-h-48 overflow-auto"><table className="w-full"><tbody>
            {c.unknown.map((u, i) => (
              <tr key={i} className="border-t border-amber-200"><td className="pr-3">{u.st || 'all stores'}</td>{k.variants && <td className="pr-3">{u.article || 'all variants'}</td>}
                <td className="pr-3">{u.gen || 'all articles'}</td><td className="pr-3">{u.clr}</td><td>{u.why}</td></tr>
            ))}
          </tbody></table>{c.unknownCount > c.unknown.length && <p className="mt-1">… and {num(c.unknownCount - c.unknown.length)} more</p>}</div>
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
  const [file, setFile] = useState(null);
  const [paste, setPaste] = useState('');
  const [payload, setPayload] = useState(null);     // what was checked, and what is exported or saved
  const [checked, setChecked] = useState(null);
  const [date, setDate] = useState('yesterday');
  const [day, setDay] = useState('');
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

  const reset = () => { setPayload(null); setChecked(null); };
  async function check(f, text) {
    reset();
    setBusy('check');
    try {
      const body = f ? { file_b64: await readB64(f), file_name: f.name } : { paste: text };
      const { data } = await k.api.check(body);
      setPayload(body); setChecked(data);
    } catch (e) { toast.error(apiError(e, 'Check'), { duration: 10000 }); } finally { setBusy(''); }
  }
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

  const up = pageCan('upload'), ex = pageCan('export');
  return (
    <div className="mx-auto max-w-[1200px] space-y-4 p-4">
      <div>
        <h1 className="flex items-center gap-2 text-[15px] font-bold text-gray-800"><FileUp size={18} className="text-blue-700" /> {k.title}</h1>
        <p className="mt-1 text-xs text-gray-600">{k.lead} and get only those rows of <b>{k.report}</b>, every column. Download them now, or
          save the list and have the file written to a folder on a schedule.</p>
      </div>

      <section className="space-y-3 rounded-xl border border-gray-200 bg-white p-4">
        <div className="flex items-center justify-between"><h2 className="text-[13px] font-semibold text-gray-800">1. Upload the list</h2>
          <button type="button" onClick={() => saveBlob(new Blob([k.template], { type: 'text/csv' }), `${k.file}_TEMPLATE.csv`)} className="inline-flex items-center gap-1 text-xs font-medium text-blue-700 hover:underline"><Download size={12} /> Template</button></div>
        <div className="grid gap-3 md:grid-cols-2">
          <label title={up ? undefined : pageDenyTitle('upload')} className={`flex cursor-pointer items-center gap-2 rounded-lg border border-dashed border-gray-300 px-3 py-6 text-sm text-gray-600 hover:border-blue-500 ${up ? '' : 'pointer-events-none opacity-50'}`}>
            <Upload size={16} className="shrink-0 text-blue-700" /><span className="truncate">{file ? file.name : 'Choose an Excel (.xlsx), CSV or text file'}</span>
            <input type="file" accept=".xlsx,.xlsm,.csv,.txt" className="hidden" disabled={!up || !!busy}
              onChange={e => { const f = e.target.files?.[0]; e.target.value = ''; if (f) { setFile(f); setPaste(''); check(f); } }} />
            {file && <button type="button" aria-label="Clear file" onClick={e => { e.preventDefault(); setFile(null); reset(); }} className="ml-auto text-gray-400 hover:text-red-600"><X size={14} /></button>}
          </label>
          <div>
            <textarea value={paste} rows={3} disabled={!up} onChange={e => { setPaste(e.target.value); setFile(null); reset(); }} aria-label="Paste rows"
              placeholder={k.paste} className={`${inp} font-mono text-xs`} />
            {paste.trim() && !checked && <button type="button" onClick={() => check(null, paste)} disabled={!!busy} className={`${btn} mt-1`}>Check pasted rows</button>}
          </div>
        </div>
        <p className="text-[11px] text-gray-500">{k.rule} Up to {num(home?.maxRows || 50000)} rows.</p>
        {busy === 'check' && <p className="flex items-center gap-2 text-xs text-gray-600"><Loader2 size={14} className="animate-spin" /> Checking the rows against the masters…</p>}
        {checked && <CheckResult c={checked} k={k} />}
      </section>

      <section className="space-y-3 rounded-xl border border-gray-200 bg-white p-4">
        <h2 className="text-[13px] font-semibold text-gray-800">2. Get the data</h2>
        <div className="flex flex-wrap items-end gap-3">
          <label className="text-xs text-gray-600"><span className={lbl}>Data as at</span>
            <select value={date} onChange={e => setDate(e.target.value)} className={inp}>
              {[...DATES, ['pick', 'Pick a date']].map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>
          {date === 'pick' && <label><span className={lbl}>Date</span><input type="date" value={day} onChange={e => setDay(e.target.value)} className={inp} /></label>}
          <button type="button" className={main} disabled={!payload || !!busy || !ex} title={ex ? undefined : pageDenyTitle('export')}
            onClick={() => download({ ...payload, date: date === 'pick' ? day : date }, 'dl', 'Uploaded list')}>
            {busy === 'dl' ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />} Export now</button>
          <button type="button" className={btn} disabled={!payload || !!busy || !up || !home?.canSchedule} onClick={() => setDialog({ list: null })}
            title={home && !home.canSchedule ? 'You need the Dump Scheduler manage permission' : undefined}><CalendarClock size={14} /> Save and schedule to a folder</button>
          <span className="w-full text-[11px] text-gray-500 order-last">More than 10,00,000 rows come as several files that each open in Excel: in one ZIP when downloaded, side by side in the folder when scheduled.</span>
          {!payload && <span className="pb-1.5 text-xs text-gray-400">Upload a list first</span>}
        </div>
      </section>

      <section className="rounded-xl border border-gray-200 bg-white">
        <div className="flex items-center justify-between px-4 py-3"><h2 className="text-[13px] font-semibold text-gray-800">Scheduled lists</h2>
          <button type="button" onClick={load} className={btn}><RefreshCw size={13} /> Refresh</button></div>
        {loadErr && <p className="px-4 pb-3 text-xs text-red-700">{loadErr}</p>}
        {!home && !loadErr && <p className="px-4 pb-4 text-xs text-gray-500"><Loader2 size={13} className="mr-1 inline animate-spin" />Loading…</p>}
        {home && !home.lists.length && <p className="px-4 pb-4 text-xs text-gray-500">None yet. Upload a list above and choose &ldquo;Save and schedule to a folder&rdquo;.</p>}
        {home?.lists.length > 0 && (
          <div className="overflow-x-auto"><table className="w-full text-left text-xs">
            <thead className="bg-gray-50 text-[11px] text-gray-500"><tr>{['List', 'Folder', 'Schedule', 'Last run', 'Actions'].map(h => <th key={h} className="px-4 py-2 font-semibold">{h}</th>)}</tr></thead>
            <tbody>{home.lists.map(l => {
              const s = l.schedule, st = s?.LAST_STATUS, id = l.LIST_ID, spin = (k, I) => (busy === `${k}${id}` ? <Loader2 size={14} className="animate-spin" /> : <I size={14} />);
              const edit = l.canEdit && up && !busy, deny = l.canEdit ? undefined : `Only ${l.CREATED_BY} or an administrator`;
              return (
                <tr key={id} className="border-t border-gray-100 align-top">
                  <td className="px-4 py-2"><div className="font-semibold text-gray-800">{l.NAME}</div>
                    <div className="text-[11px] text-gray-500">{num(l.ROW_COUNT)} rows · {num(l.GEN_COUNT)} articles · {l.STORE_COUNT ? `${num(l.STORE_COUNT)} stores` : 'all stores'}</div>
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
      </section>

      {dialog && <ListSchedule k={k} list={dialog.list} roots={home?.roots || []} canEdit={!!home?.canSchedule} payload={payload} onClose={() => setDialog(null)} onDone={setHome} />}
    </div>
  );
}
