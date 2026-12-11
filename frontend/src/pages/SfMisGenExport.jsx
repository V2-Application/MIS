/* MIS -> Gen Art Export page. Upload a list of generic articles and export ONLY those rows from a
   MIS report's published SILVER view (VW_MIS_<slug>). The view is what the scheduled dumps read -
   anchored on the previous month-end - so this export matches them.

   Only reports grouped by GEN_ART_NUMBER are offered. The file is sent whole (base64) and parsed
   server-side (xlsx / csv / txt): the column headed GEN_ART_NUMBER is used, otherwise the first
   column. Pasted numbers are added to it. */
import React, { useEffect, useState } from 'react';
import { Loader2, Upload, X, Download, Database, FileUp } from 'lucide-react';
import toast from 'react-hot-toast';
import { exportSfMisGenArts, listSfMisReports, prepareSfMisGenExport } from '../services/api';
import { currentUsername } from '../services/api';
import { pageCan, pageDenyTitle } from '../services/permGate';

const currentUser = () => {
  try { return currentUsername(); }
  catch { return 'unknown'; }
};

const readB64 = (file) => new Promise((res, rej) => {
  const r = new FileReader();
  r.onload = () => res(String(r.result));
  r.onerror = () => rej(r.error);
  r.readAsDataURL(file);
});

const blobText = async (b) => { try { return await b.text(); } catch { return ''; } };

// Upload template: GEN_ART_NUMBER + CLR. Leave CLR blank (or drop the column) for every colour.
const downloadTemplate = () => {
  const csv = 'GEN_ART_NUMBER,CLR\r\n1241093127,A_MIX\r\n1210054449,JET_BLK\r\n';
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  const a = document.createElement('a');
  a.href = url; a.download = 'GEN_ART_CLR_TEMPLATE.csv';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
};

export default function MisGenExport() {
  const me = currentUser();
  const [reports, setReports] = useState(null);
  const [slug, setSlug] = useState('');
  const [file, setFile] = useState(null);
  const [paste, setPaste] = useState('');
  const [busy, setBusy] = useState(false);
  const pasted = paste.split(/[^0-9]+/).filter(Boolean);
  const report = (reports || []).find(r => r.slug === slug);

  useEffect(() => {
    listSfMisReports(me)
      .then(({ data }) => {
        const gen = (data?.reports || []).filter(r => (r.definition?.group_by || []).includes('GEN_ART_NUMBER'));
        setReports(gen);
        setSlug((gen.find(r => r.slug === 'st-mj-gen-clr') || gen[0])?.slug || '');
      })
      .catch(e => { setReports([]); toast.error(e?.message || 'Could not load reports'); });
  }, [me]);

  // Today's stored copy of the view (the Dump Scheduler's build-once snapshot). Asked for as soon as
  // a report is picked, so the one slow build of the day runs while the file is being chosen.
  const [prep, setPrep] = useState(null);
  useEffect(() => {
    if (!slug || !pageCan('export')) { setPrep(null); return undefined; }
    let alive = true;
    let timer;
    const ask = () => prepareSfMisGenExport({ slug, user: me })
      .then(({ data }) => {
        if (!alive) return;
        setPrep(data || null);
        if (data?.state === 'building') timer = setTimeout(ask, 15000);
      })
      .catch(() => { if (alive) setPrep(null); });
    setPrep({ state: 'checking' });
    ask();
    return () => { alive = false; clearTimeout(timer); };
  }, [slug, me]);

  const run = async () => {
    if (!report) { toast.error('Pick a report'); return; }
    if (!file && !pasted.length) { toast.error('Upload a file or paste generic article numbers'); return; }
    setBusy(true);
    const t = toast.loading(`Exporting from ${report.view}…`);
    try {
      const body = { slug: report.slug, user: me, gen_arts: pasted };
      if (file) { body.file_b64 = await readB64(file); body.file_name = file.name; }
      const resp = await exportSfMisGenArts(body);
      const cd = resp.headers?.['content-disposition'] || '';
      const fname = (/filename="([^"]+)"/.exec(cd) || [])[1] || `${report.slug}_GEN.csv`;
      const url = URL.createObjectURL(resp.data);
      const a = document.createElement('a');
      a.href = url; a.download = fname;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 20000);
      toast.success(`Downloaded ${fname}`, { id: t, duration: 6000 });
    } catch (e) {
      let msg = e?.message || 'Export failed';
      if (e?.response?.data instanceof Blob) {
        const txt = await blobText(e.response.data);
        try { msg = JSON.parse(txt).detail || txt; } catch { msg = txt || msg; }
      }
      toast.error(String(msg).slice(0, 300), { id: t, duration: 10000 });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mx-auto max-w-2xl p-4 md:p-6">
      <div className="mb-5 flex items-start gap-3">
        <div className="rounded-xl bg-sky-600 p-3 text-white"><FileUp size={22} /></div>
        <div>
          <h1 className="text-2xl font-semibold text-gray-800 dark:text-gray-100">Gen Art Export</h1>
          <p className="text-sm text-gray-500">
            Upload generic articles and export only those rows from a MIS report's published view.
          </p>
        </div>
      </div>

      <div className="space-y-4 rounded-xl border border-gray-200 bg-white p-5 dark:border-gray-800 dark:bg-gray-900">
        <label className="block">
          <span className="text-xs font-semibold text-gray-600 dark:text-gray-300">Report</span>
          {reports === null ? (
            <div className="mt-1 flex items-center gap-2 text-sm text-gray-500"><Loader2 size={14} className="animate-spin" /> Loading…</div>
          ) : reports.length === 0 ? (
            <div className="mt-1 text-sm text-gray-500">No reports grouped by GEN_ART_NUMBER.</div>
          ) : (
            <select value={slug} onChange={e => setSlug(e.target.value)}
              className="mt-1 w-full rounded border border-gray-300 bg-white px-2 py-1.5 text-sm dark:border-gray-700 dark:bg-gray-950">
              {reports.map(r => <option key={r.slug} value={r.slug}>{r.name}</option>)}
            </select>
          )}
          {report && (
            <span className="mt-1 flex items-center gap-1 font-mono text-[11px] text-gray-500">
              <Database size={11} /> {report.view}
            </span>
          )}
          {report && prep?.state === 'ready' && (
            <span className="mt-0.5 block text-[11px] text-emerald-700 dark:text-emerald-400">
              Today's copy is ready - exports take seconds.
            </span>
          )}
          {report && (prep?.state === 'building' || prep?.state === 'checking') && (
            <span className="mt-0.5 flex items-center gap-1 text-[11px] text-amber-700 dark:text-amber-400">
              <Loader2 size={11} className="animate-spin" />
              {prep.state === 'checking' ? 'Checking for today\'s copy…'
                : `Building today's copy of the report (once a day)${prep.elapsed ? ` - ${Math.round(prep.elapsed / 60)} min so far` : ''}. You can export now; it waits for the copy.`}
            </span>
          )}
        </label>

        <label title={pageCan('upload') ? undefined : pageDenyTitle('upload')}
          className={`${pageCan('upload') ? '' : 'pointer-events-none opacity-50 '}flex cursor-pointer items-center gap-2 rounded-lg border border-dashed border-gray-300 px-3 py-5 text-sm text-gray-600 hover:border-sky-400 dark:border-gray-700 dark:text-gray-300`}>
          <Upload size={16} className="shrink-0 text-sky-600" />
          <span className="truncate">{file ? file.name : 'Choose .xlsx / .csv / .txt — columns GEN_ART_NUMBER + CLR (CLR optional)'}</span>
          <input type="file" accept=".xlsx,.xlsm,.csv,.txt" className="hidden" disabled={!pageCan('upload')}
            onChange={e => { setFile(e.target.files?.[0] || null); e.target.value = ''; }} />
          {file && (
            <button type="button" onClick={e => { e.preventDefault(); setFile(null); }} className="ml-auto text-gray-400 hover:text-rose-600">
              <X size={14} />
            </button>
          )}
        </label>
        <div className="-mt-2 flex justify-end">
          <button type="button" onClick={downloadTemplate} disabled={!pageCan('upload')}
            className="inline-flex items-center gap-1 text-xs font-medium text-sky-700 hover:underline dark:text-sky-400">
            <Download size={12} /> Download upload template
          </button>
        </div>

        <div>
          <span className="text-xs text-gray-500">…or paste numbers (any separator){pasted.length ? ` — ${pasted.length} found` : ''}</span>
          <textarea value={paste} onChange={e => setPaste(e.target.value)} rows={5}
            placeholder={'1100006\n1100008'}
            className="mt-1 w-full rounded border border-gray-300 bg-white px-2 py-1 font-mono text-xs dark:border-gray-700 dark:bg-gray-950" />
        </div>

        <p className="text-[11px] text-gray-500">
          Exports every column of the view for these generic articles only, as at the last day of the
          previous month (the view's own anchor). If the file has a CLR column, only those
          GEN ART + colour pairs are exported; pasted numbers export every colour. Up to 50,000
          generic articles.
        </p>

        <div className="flex justify-end">
          <button type="button" onClick={run} disabled={busy || !report || !pageCan('export')}
            title={pageCan('export') ? undefined : pageDenyTitle('export')}
            className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-4 py-2 text-sm font-semibold text-white hover:bg-sky-700 disabled:opacity-50">
            {busy ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />} Export CSV
          </button>
        </div>
      </div>
    </div>
  );
}
