/* MIS -> Gen Art Export page. Upload a list of generic articles and export ONLY those rows from a
   MIS report's published SILVER view (VW_MIS_<slug>). The view is what the scheduled dumps read -
   anchored on the previous month-end - so this export matches them.

   Every report the export can serve is offered (15-Dec-2026): store level (ST_CD) and grouped by
   GEN_ART_NUMBER; ST-MJ-GEN-CLR stays the default pick. Every row needs ST_CD + GEN_ART_NUMBER; CLR is
   optional (blank = every colour). The file is sent whole (base64) and parsed server-side
   (xlsx / csv / txt); pasted rows use the same column order. */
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

const GEN_EXPORT_SLUG = 'st-mj-gen-clr';   // default pick
// The server needs ST_CD + GEN_ART_NUMBER in the view, i.e. both in the report's group-by.
const genCapable = (r) => {
  const g = (r.definition?.group_by || []).map(x => String(x).toUpperCase());
  return g.includes('GEN_ART_NUMBER') && g.includes('ST_CD');
};
// Variant-level reports (ARTICLE_NUMBER in the group-by) are listed but cannot be picked: their views
// are too large to copy or to filter live (15-Dec-2026: 60+ min, 155 GB, then a 600 s timeout for
// 1 store x 2 articles). The server refuses them too.
const isVariant = (r) => (r.definition?.group_by || []).some(x => String(x).toUpperCase() === 'ARTICLE_NUMBER');

// Upload template: ST_CD + GEN_ART_NUMBER mandatory, CLR optional (blank = every colour).
const downloadTemplate = () => {
  const csv = 'ST_CD,GEN_ART_NUMBER,CLR\r\nHB05,1241093127,A_MIX\r\nHB05,1210054449,\r\n';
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
  const pasted = paste.split(/\r?\n/).filter(l => l.trim());
  const report = (reports || []).find(r => r.slug === slug && !isVariant(r));

  useEffect(() => {
    listSfMisReports(me)
      .then(({ data }) => {
        const gen = (data?.reports || []).filter(genCapable)
          .sort((a, b) => String(a.name || a.slug).localeCompare(String(b.name || b.slug)));
        setReports(gen);
        const ok = gen.filter(r => !isVariant(r));
        setSlug((ok.find(r => r.slug === GEN_EXPORT_SLUG) || ok[0])?.slug || '');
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
    if (!file && !pasted.length) { toast.error('Upload a file or paste rows: ST_CD, GEN_ART_NUMBER, CLR (optional)'); return; }
    setBusy(true);
    const t = toast.loading(`Exporting from ${report.view}…`);
    try {
      const body = { slug: report.slug, user: me, paste: pasted.length ? paste : undefined };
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
            Upload store + generic articles and export only those rows from the chosen report's published view.
          </p>
        </div>
      </div>

      <div className="space-y-4 rounded-xl border border-gray-200 bg-white p-5 dark:border-gray-800 dark:bg-gray-900">
        <label className="block">
          <span className="text-xs font-semibold text-gray-600 dark:text-gray-300">Report</span>
          {reports === null ? (
            <div className="mt-1 flex items-center gap-2 text-sm text-gray-500"><Loader2 size={14} className="animate-spin" /> Loading…</div>
          ) : reports.length === 0 ? (
            <div className="mt-1 text-sm text-gray-500">No store + generic-article report is available to you.</div>
          ) : (
            <select value={slug} onChange={e => setSlug(e.target.value)}
              className="mt-1 w-full rounded border border-gray-300 bg-white px-2 py-1.5 text-sm dark:border-gray-700 dark:bg-gray-950">
              {reports.map(r => (
                <option key={r.slug} value={r.slug} disabled={isVariant(r)}>
                  {r.name}{isVariant(r) ? ' — variant level, too large for this export' : ''}
                </option>
              ))}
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
          <span className="truncate">{file ? file.name : 'Choose .xlsx / .csv / .txt — columns ST_CD + GEN_ART_NUMBER (mandatory), CLR (optional)'}</span>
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
          <span className="text-xs text-gray-500">…or paste rows: ST_CD, GEN_ART_NUMBER, CLR (optional) - one per line, tab / comma / space{pasted.length ? ` — ${pasted.length} rows` : ''}</span>
          <textarea value={paste} onChange={e => setPaste(e.target.value)} rows={5}
            placeholder={'HB05\t1241093127\tA_MIX\nHB05\t1210054449'}
            className="mt-1 w-full rounded border border-gray-300 bg-white px-2 py-1 font-mono text-xs dark:border-gray-700 dark:bg-gray-950" />
        </div>

        <p className="text-[11px] text-gray-500">
          Exports every column of the view for these store + generic article rows only, as at the
          last day of the previous month (the view's own anchor). ST_CD and GEN_ART_NUMBER are
          mandatory on every row; a row with a CLR exports only that colour, a blank CLR exports
          every colour. Up to 50,000 rows.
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
