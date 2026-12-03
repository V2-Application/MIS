/* An opened Inventory Report's export tools — the MIS report view's, as the users already know them:
   Raw / Format, Export, the template (download, Raw row / Data row, Upload Template) and Write to
   folder with split by. The formatted sheet and the folder dump carry exactly what the grid shows:
   the as-of date, filters, search, header conditions and units (`scope` + `units` from the page).
   Templates live in their own store (planning-service templates/INV/<slug>.xlsx). */
import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Loader2, Download, Upload, FolderOpen, FileSpreadsheet } from 'lucide-react';
import toast from 'react-hot-toast';
import { exportSfInvReport, getSfInvTemplate, getSfInvTemplateInfo, uploadSfInvTemplate,
         exportSfInvTemplateXlsx, invDumpNow, misDumpStatus } from '../services/api';
import { pageCan, pageDenyTitle } from '../services/permGate';


const save = (blob, name) => {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name; a.click();
  URL.revokeObjectURL(url);
};

const dateStamp = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '_');

const errText = async (e) => {
  let m = e.response?.data?.error || e.response?.data?.detail || e.message;
  if (e.response?.data instanceof Blob) {
    try { const j = JSON.parse(await e.response.data.text()); m = j.error || j.detail || m; } catch { /* keep */ }
  }
  return m;
};

export default function InvReportTools({ report, scope, units, disabled }) {
  const slug = report.slug;
  const [tpl, setTpl] = useState({ exists: false, nameRow: 1, dataRow: 0 });
  const [tplBusy, setTplBusy] = useState(false);
  const [fmt, setFmt] = useState('raw');
  const [folder, setFolder] = useState(() => {
    try { return localStorage.getItem('invDumpFolder') || ''; } catch { return ''; }
  });
  const [levels, setLevels] = useState([]);
  const [dumpBusy, setDumpBusy] = useState(false);
  const [xBusy, setXBusy] = useState(false);
  const fileRef = useRef(null);
  // Any of the report's own Group-by columns, as the Dump Scheduler offers.
  const levelOpts = report.definition?.group_by || [];

  const loadTpl = useCallback(() => {
    getSfInvTemplateInfo(slug)
      .then(({ data }) => setTpl({ exists: data.exists, nameRow: data.nameRow, dataRow: data.dataRow }))
      .catch(() => { /* no template yet */ });
  }, [slug]);
  useEffect(() => { loadTpl(); }, [loadTpl]);

  const exportNow = async () => {
    setXBusy(true);
    const t = toast.loading(fmt === 'template' ? 'Building formatted Excel…' : 'Building CSV…');
    try {
      const body = { slug, ...scope, units };
      const { data } = fmt === 'template' ? await exportSfInvTemplateXlsx(body) : await exportSfInvReport(body);
      save(data, `${slug.toUpperCase()}_${scope.as_of || ''}${fmt === 'template' ? '.xlsx' : (units === 'kl' ? '_K_LAKH.csv' : '.csv')}`);
      toast.success('Downloaded', { id: t });
    } catch (e) {
      toast.error(await errText(e), { id: t, duration: 12000 });
    } finally { setXBusy(false); }
  };

  const downloadTpl = async () => {
    try {
      const { data } = await getSfInvTemplate(slug);
      save(data, `${slug.toUpperCase()}-TEMPLATE.xlsx`);
    } catch (e) {
      toast.error((await errText(e)) || 'No template uploaded for this report yet');
    }
  };

  const uploadTpl = async (file) => {
    if (!file) return;
    setTplBusy(true);
    const t = toast.loading('Checking and saving template…');
    try {
      const { data } = await uploadSfInvTemplate(slug, file, tpl.nameRow, tpl.dataRow);
      toast.success(data.message || 'Template saved', { id: t, duration: 9000 });
      loadTpl();
    } catch (e) {
      toast.error(await errText(e), { id: t, duration: 12000 });
    } finally {
      setTplBusy(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  // Polled rather than awaited: a split across hundreds of stores runs for minutes.
  const doDump = async () => {
    const base = folder.trim();
    if (!base) { toast.error('Type the folder to write into'); return; }
    try { localStorage.setItem('invDumpFolder', base); } catch { /* private window */ }
    setDumpBusy(true);
    const t = toast.loading(levels.length ? `Writing one file per ${levels.join(' + ')}…` : 'Writing file…');
    try {
      const { data } = await invDumpNow({ slug, ...scope, units, format: fmt, levels, base });
      for (let i = 0; i < 180; i++) {
        await new Promise(res => setTimeout(res, 2000));
        let j;
        try { ({ data: j } = await misDumpStatus(data.jobId)); } catch { continue; }
        if (j.status === 'done') {
          toast.success(`${j.files} file(s) written to ${base}`, { id: t, duration: 8000 });
          if (j.errors?.length) toast(j.errors.slice(0, 3).join('\n'), { icon: '⚠️', duration: 12000 });
          return;
        }
        if (j.status === 'failed') { toast.error(j.error || 'Dump failed', { id: t, duration: 12000 }); return; }
        toast.loading(`${j.current || 'working'} — ${j.files}/${j.total || '?'}`, { id: t });
      }
      toast(`Still running — ${base}. It carries on in the background.`, { id: t, duration: 10000 });
    } catch (e) {
      toast.error(await errText(e), { id: t, duration: 12000 });
    } finally { setDumpBusy(false); }
  };

  const btn = 'inline-flex items-center gap-1.5 rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-2 text-xs font-semibold hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-40';
  const inpN = 'w-16 text-xs border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-2 bg-white dark:bg-gray-800';
  const toggleLevel = (c) => setLevels(v => (v.includes(c) ? v.filter(x => x !== c) : [...v, c]));

  return (
    <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-3 space-y-2">
      <div className="flex flex-wrap items-end gap-2">
        <select value={fmt} onChange={e => setFmt(e.target.value)}
          title={tpl.exists ? 'Raw CSV, or the uploaded template' : 'Upload a template to enable the formatted export'}
          className="text-xs border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-2 bg-white dark:bg-gray-800">
          <option value="raw">Raw</option>
          <option value="template" disabled={!tpl.exists}>Format{tpl.exists ? '' : ' — no template'}</option>
        </select>
        <button onClick={exportNow} disabled={disabled || xBusy || !pageCan('export')}
          title={!pageCan('export') ? pageDenyTitle('export') : 'The grid as shown — date, filters, header conditions, units'}
          className={btn}>
          {xBusy ? <Loader2 size={13} className="animate-spin" />
                 : fmt === 'template' ? <FileSpreadsheet size={13} /> : <Download size={13} />}
          {fmt === 'template' ? 'Export Format' : 'Export CSV'}
        </button>
        <button onClick={downloadTpl} disabled={!tpl.exists || !pageCan('export')}
          title={tpl.exists ? 'Download the template that is live for this report' : 'No template uploaded for this report yet'}
          className={btn}>
          <Download size={13} /> Template
        </button>
        <label className="flex items-center gap-1.5">
          <span className="text-[11px] text-gray-500">Raw row</span>
          <input type="number" min="1" value={tpl.nameRow}
            title="The row carrying the column names — the grid's (OP-STK-Q …) or the raw ones (OP_Q …)"
            onChange={e => setTpl(t => ({ ...t, nameRow: Number(e.target.value) }))} className={inpN} />
        </label>
        <label className="flex items-center gap-1.5">
          <span className="text-[11px] text-gray-500">Data row</span>
          <input type="number" min="0" value={tpl.dataRow}
            title="The first row data is written to (its formatting is copied down); 0 = append after the end of the sheet"
            onChange={e => setTpl(t => ({ ...t, dataRow: Number(e.target.value) }))} className={inpN} />
        </label>
        <button onClick={() => fileRef.current?.click()} disabled={tplBusy || !pageCan('upload')}
          title={!pageCan('upload') ? pageDenyTitle('upload') : "Upload this report's formatted template (.xlsx)"}
          className={btn}>
          {tplBusy ? <Loader2 size={13} className="animate-spin" /> : <Upload size={13} />}
          {tplBusy ? 'Checking…' : 'Upload Template'}
        </button>
        <input ref={fileRef} type="file" accept=".xlsx" className="hidden" onChange={e => uploadTpl(e.target.files?.[0])} />
        {tpl.exists && <span className="text-[10px] text-emerald-600 dark:text-emerald-400">template live</span>}
      </div>

      <div className="flex flex-wrap items-center gap-2 border-t border-gray-100 dark:border-gray-700 pt-2">
        <span className="text-[11px] font-semibold uppercase tracking-wide text-gray-500 shrink-0">Write to folder</span>
        <div className="relative flex-1 min-w-[240px]">
          <FolderOpen size={13} className="absolute left-2.5 top-2.5 text-gray-400" />
          <input value={folder} onChange={e => setFolder(e.target.value)}
            placeholder={'\\\\server\\share\\dumps  or  D:\\dumps'}
            className="w-full text-xs font-mono border border-gray-300 dark:border-gray-600 rounded-lg pl-7 pr-2 py-2 bg-white dark:bg-gray-800" />
        </div>
        <span className="text-[11px] text-gray-500 shrink-0">split by</span>
        {levelOpts.length ? levelOpts.map(c => (
          <button key={c} onClick={() => toggleLevel(c)}
            className={`text-[11px] px-2 py-1 rounded-full border ${levels.includes(c)
              ? 'bg-sky-600 text-white border-sky-600'
              : 'border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300'}`}>{/^(SM|PM):/.test(c) ? c.slice(3) : c}</button>
        )) : <span className="text-[11px] text-gray-400">nothing to split by</span>}
        <button onClick={doDump} disabled={dumpBusy || disabled || !pageCan('run')}
          title={pageCan('run') ? undefined : pageDenyTitle('run')}
          className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3 py-2 text-xs font-semibold text-white hover:bg-sky-700 disabled:opacity-50">
          {dumpBusy ? <Loader2 size={13} className="animate-spin" /> : <FolderOpen size={13} />}
          {dumpBusy ? 'Writing…' : 'Write to folder'}
        </button>
        <p className="text-[11px] text-gray-500 basis-full">
          {levels.length
            ? `One ${fmt === 'template' ? 'xlsx' : 'csv'} per ${levels.join(' + ')} that exists, as loose files. `
            : `One ${fmt === 'template' ? 'xlsx' : 'csv'} holding the report as shown. `}
          Same job the Dump Scheduler runs, for this as-of date and these filters. Files land in a dated
          subfolder — <b>{dateStamp()}\</b> inside the folder above.
        </p>
      </div>
    </div>
  );
}
