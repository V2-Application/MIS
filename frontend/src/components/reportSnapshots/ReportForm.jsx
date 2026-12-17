/* Report Snapshots: the Add / Edit drawer - registry fields, the view SQL (versioned), Validate SQL,
   compare with any earlier version, roll back, and the columns copied into the static table.
   Saving stores the SQL; the next run recreates the view. When the picked columns (or the view's) differ
   from the static table's, the next run drops the table and creates it again with the current columns. */
import React, { useEffect, useMemo, useState } from 'react';
import { X, Loader2, CheckCircle2, AlertTriangle, Play, History, RotateCcw, Save } from 'lucide-react';
import toast from 'react-hot-toast';
import { rsGet, rsVersion, rsValidate, rsCreate, rsUpdate, rsRollback, rsAudit, rsNewTable, rsColumns, rsReportColumns } from '../../services/reportSnapshotApi';
import ColumnPicker from './ColumnPicker';
import { apiError } from '../../lib/apiError';
import { pageCan, pageDenyTitle } from '../../services/permGate';
import { SqlEditor, DiffView } from './sqlTools';

const LOAD_MODES = [
  ['DAILY_SNAPSHOT', 'Daily snapshot - append one copy per day (re-run replaces that day)'],
  ['FULL_REFRESH', 'Full refresh - replace the whole table'],
  ['INCREMENTAL', 'Incremental - replace rows whose key columns the view returns'],
];
const EMPTY = {
  REPORT_NAME: '', CATEGORY: '', DESCRIPTION: '', VIEW_MODE: 'MANAGED',
  VIEW_DATABASE: 'V2RETAIL', VIEW_SCHEMA: 'REPORTING', VIEW_NAME: '', VIEW_DDL: '',
  TARGET_DATABASE: 'V2RETAIL', TARGET_SCHEMA: 'REPORTING', TARGET_TABLE: '',
  LOAD_MODE: 'DAILY_SNAPSHOT', SNAPSHOT_DATE_COLUMN: 'SNAPSHOT_DATE', INCREMENTAL_KEYS: '', SELECTED_COLUMNS: null,
  RETENTION_DAYS: 0, SCHEDULE_GROUP: 'DAILY', RUN_ORDER: 100, DEPENDS_ON_REPORT_ID: '', IS_ACTIVE: true,
  CHANGE_NOTE: '',
};

const parseCols = (v) => {
  if (Array.isArray(v)) return v;
  if (!v) return null;
  try { const a = JSON.parse(v); return Array.isArray(a) && a.length ? a : null; } catch { return null; }
};
const sameSet = (a, b) => a.length === b.length && a.every(x => b.includes(x));

const inp = 'w-full px-2 py-1 text-[12px] rounded border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800 dark:text-slate-100';
const lbl = 'block text-[10px] font-semibold uppercase tracking-wide text-gray-500 dark:text-slate-400 mb-0.5';

function Field({ label, hint, children, className = '' }) {
  return (
    <label className={`block ${className}`}>
      <span className={lbl}>{label}</span>
      {children}
      {hint && <span className="block text-[10px] text-gray-400 mt-0.5">{hint}</span>}
    </label>
  );
}

export default function ReportForm({ reportId, reports, onClose, onSaved }) {
  const isNew = !reportId;
  const [form, setForm] = useState(EMPTY);
  const [saved, setSaved] = useState(null);           // the report as stored (for "unsaved changes")
  const [versions, setVersions] = useState([]);
  const [audit, setAudit] = useState([]);
  const [loading, setLoading] = useState(!isNew);
  const [busy, setBusy] = useState('');
  const [check, setCheck] = useState(null);           // validate result for the current SQL text
  const [checkedSql, setCheckedSql] = useState(null);
  const [cmp, setCmp] = useState(null);               // {version, ddl}
  const set = (p) => setForm(f => ({ ...f, ...p }));
  const canSave = isNew ? pageCan('manage') : pageCan('edit');

  useEffect(() => {
    if (isNew) return;
    let live = true;
    Promise.all([rsGet(reportId), rsAudit(reportId)])
      .then(([r, a]) => {
        if (!live) return;
        const rep = r.data.report;
        const f = { ...EMPTY, ...Object.fromEntries(Object.keys(EMPTY).map(k => [k, rep[k] ?? EMPTY[k]])), CHANGE_NOTE: '' };
        f.DEPENDS_ON_REPORT_ID = rep.DEPENDS_ON_REPORT_ID ?? '';
        f.SELECTED_COLUMNS = parseCols(rep.SELECTED_COLUMNS);
        setForm(f); setSaved(f); setVersions(r.data.versions || []); setAudit(a.data.audit || []);
      })
      .catch(e => toast.error(apiError(e, 'Load report')))
      .finally(() => live && setLoading(false));
    setCols({ loading: true });
    rsReportColumns(reportId)
      .then(({ data }) => live && setCols({ columns: data.columns, table: data.table, savedSql: true }))
      .catch(e => live && setCols({ error: apiError(e, 'Columns') }));
    return () => { live = false; };
  }, [reportId, isNew]);

  // The source's columns: {columns, table (the static table's now, null = none yet), error, loading}.
  const [cols, setCols] = useState(null);
  async function loadColumns() {
    setCols({ loading: true });
    try {
      const { data } = await rsColumns({ database: form.VIEW_DATABASE, schema: form.VIEW_SCHEMA, object: form.VIEW_NAME });
      setCols(c => ({ columns: data.columns, table: c?.table ?? null }));
    } catch (e) { setCols({ error: apiError(e, 'Columns') }); }
  }

  const dirty = useMemo(() => !saved || JSON.stringify({ ...form, CHANGE_NOTE: '' }) !== JSON.stringify(saved), [form, saved]);
  const managed = form.VIEW_MODE === 'MANAGED';
  const sqlStale = managed && checkedSql !== form.VIEW_DDL;
  // A managed view's columns come from Validate SQL; before that, from its saved SQL (if unchanged).
  const sourceCols = managed
    ? (check?.ok && !sqlStale ? check.columns : (cols?.savedSql && saved && form.VIEW_DDL === saved.VIEW_DDL ? cols.columns : null))
    : (cols?.columns || null);
  const keys = form.LOAD_MODE === 'INCREMENTAL' ? String(form.INCREMENTAL_KEYS || '').split(',').map(k => k.trim()).filter(Boolean) : [];
  const picked = form.SELECTED_COLUMNS || (sourceCols || []).map(c => c.name);
  const colsChanged = !isNew && saved && JSON.stringify(form.SELECTED_COLUMNS) !== JSON.stringify(saved.SELECTED_COLUMNS);
  const needsNewTable = colsChanged && !!cols?.table && sourceCols && !sameSet(cols.table, picked);

  async function validate() {
    setBusy('validate');
    try {
      const { data } = await rsValidate(form.VIEW_DDL);
      setCheck(data); setCheckedSql(form.VIEW_DDL);
      if (data.ok) toast.success(`SQL compiles - ${data.columns.length} columns`);
      else toast.error(data.warnings?.[0] || 'SQL has problems');
    } catch (e) {
      setCheck({ ok: false, error: apiError(e, 'Validate') }); setCheckedSql(form.VIEW_DDL);
    } finally { setBusy(''); }
  }

  async function save() {
    if (managed && sqlStale) { toast.error('Validate the SQL first, so what is saved is known to compile'); return; }
    if (managed && check && !check.ok) { toast.error('Fix the SQL problems first'); return; }
    if (Array.isArray(form.SELECTED_COLUMNS) && !form.SELECTED_COLUMNS.length) { toast.error('Pick at least one column to copy'); return; }
    setBusy('save');
    const body = { ...form, DEPENDS_ON_REPORT_ID: form.DEPENDS_ON_REPORT_ID === '' ? null : Number(form.DEPENDS_ON_REPORT_ID) };
    try {
      const { data } = isNew ? await rsCreate(body) : await rsUpdate(reportId, body);
      toast.success(isNew ? `Registered ${data.report.REPORT_NAME}` : `Saved ${data.report.REPORT_NAME} (v${data.report.DDL_VERSION || 0})`);
      if (data.tableRebuild) toast(`Columns changed: the next run drops ${form.TARGET_TABLE} and creates it again with the picked columns.`, { duration: 9000, icon: 'ℹ️' });
      onSaved?.(data.report);
    } catch (e) {
      toast.error(apiError(e, 'Save'));
    } finally { setBusy(''); }
  }

  async function compare(v) {
    try {
      const { data } = await rsVersion(reportId, v);
      setCmp({ version: v, ddl: data.version.VIEW_DDL });
    } catch (e) { toast.error(apiError(e, 'Load version')); }
  }

  async function rollback(v) {
    if (dirty) { toast.error('Save or discard your changes before rolling back'); return; }
    setBusy('rollback');
    try {
      const { data } = await rsRollback(reportId, v);
      toast.success(`Rolled back to v${v} - saved as v${data.report.DDL_VERSION}. The next run recreates the view.`);
      onSaved?.(data.report);
    } catch (e) { toast.error(apiError(e, 'Rollback')); } finally { setBusy(''); }
  }

  // Start a new table (columns changed on purpose): two clicks; the old table is renamed, never dropped.
  const [askNewTable, setAskNewTable] = useState(false);
  async function newTable() {
    if (!askNewTable) { setAskNewTable(true); setTimeout(() => setAskNewTable(false), 5000); return; }
    setAskNewTable(false); setBusy('newtable');
    try {
      const { data } = await rsNewTable(reportId);
      toast.success(`Old table kept as ${data.keptAs}. The next run creates ${data.table} from the current columns.`, { duration: 8000 });
    } catch (e) { toast.error(apiError(e, 'Start a new table')); } finally { setBusy(''); }
  }

  // Unsaved changes: the first close shows a "Discard changes" button beside the X (a toast would sit on
  // top of the X itself, so the second click could never reach it).
  const [askDiscard, setAskDiscard] = useState(false);
  const close = () => {
    if (dirty && !isNew && !askDiscard) { setAskDiscard(true); return; }
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/30" onMouseDown={e => e.target === e.currentTarget && close()}>
      <div className="w-full max-w-[1100px] h-full overflow-y-auto bg-white dark:bg-slate-900 shadow-2xl">
        <div className="sticky top-0 z-10 flex items-center gap-2 px-4 py-2 border-b border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900">
          <h2 className="text-[14px] font-bold text-gray-900 dark:text-slate-100">{isNew ? 'Register a report' : `Edit · ${form.REPORT_NAME}`}</h2>
          {!isNew && saved && managed && <span className="text-[11px] text-gray-500">view SQL v{versions[0]?.VERSION_NO ?? 0}</span>}
          <div className="ml-auto flex items-center gap-2">
            <button onClick={save} disabled={!canSave || busy || (!dirty && !isNew)} title={canSave ? '' : pageDenyTitle(isNew ? 'manage' : 'edit')}
                    className="inline-flex items-center gap-1 px-3 py-1 text-[12px] font-semibold rounded bg-red-600 text-white hover:bg-red-700 disabled:opacity-40">
              {busy === 'save' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />} Save
            </button>
            {askDiscard && (
              <>
                <span className="text-[11px] text-amber-700">Unsaved changes</span>
                <button onClick={onClose} className="px-2 py-1 text-[11px] font-semibold rounded border border-amber-500 text-amber-800 hover:bg-amber-50">Discard changes</button>
                <button onClick={() => setAskDiscard(false)} className="px-2 py-1 text-[11px] rounded border border-gray-300 hover:bg-gray-50">Keep editing</button>
              </>
            )}
            <button onClick={close} title="Close" className="p-1 rounded hover:bg-gray-100 dark:hover:bg-slate-800"><X className="w-4 h-4" /></button>
          </div>
        </div>

        {loading ? <div className="p-8 text-center"><Loader2 className="w-5 h-5 animate-spin inline" /></div> : (
          <div className="p-4 space-y-4">
            <section className="grid grid-cols-2 md:grid-cols-4 gap-3">
              <Field label="Report name" className="col-span-2"><input className={inp} value={form.REPORT_NAME} onChange={e => set({ REPORT_NAME: e.target.value })} maxLength={120} /></Field>
              <Field label="Category / module"><input className={inp} value={form.CATEGORY || ''} onChange={e => set({ CATEGORY: e.target.value })} maxLength={60} /></Field>
              <Field label="Active"><label className="flex items-center gap-2 text-[12px] mt-1"><input type="checkbox" checked={!!form.IS_ACTIVE} onChange={e => set({ IS_ACTIVE: e.target.checked })} /> runs in the daily batch</label></Field>
              <Field label="Description" className="col-span-2 md:col-span-4"><input className={inp} value={form.DESCRIPTION || ''} onChange={e => set({ DESCRIPTION: e.target.value })} maxLength={1000} /></Field>
            </section>

            <section className="rounded border border-gray-200 dark:border-slate-700 p-3 space-y-3">
              <div className="flex items-center gap-3">
                <span className="text-[12px] font-bold text-gray-800 dark:text-slate-200">Dynamic report (source)</span>
                {['MANAGED', 'EXISTING'].map(m => (
                  <label key={m} className="flex items-center gap-1 text-[12px]">
                    <input type="radio" checked={form.VIEW_MODE === m} disabled={!isNew} onChange={() => set({ VIEW_MODE: m, VIEW_SCHEMA: m === 'MANAGED' ? 'REPORTING' : form.VIEW_SCHEMA })} />
                    {m === 'MANAGED' ? 'Custom SQL here (recreated every run)' : 'Existing view or table (a Report Builder view or a master - copied as is)'}
                  </label>
                ))}
              </div>
              <div className="grid grid-cols-3 gap-3">
                <Field label={managed ? 'View database' : 'Source database'}><input className={inp} value={form.VIEW_DATABASE} onChange={e => set({ VIEW_DATABASE: e.target.value.toUpperCase() })} /></Field>
                <Field label={managed ? 'View schema' : 'Source schema'} hint={managed ? 'Managed views live in REPORTING' : 'e.g. SILVER (builder views), AKS_SILVER'}><input className={inp} value={form.VIEW_SCHEMA} disabled={managed} onChange={e => set({ VIEW_SCHEMA: e.target.value.toUpperCase() })} /></Field>
                <Field label={managed ? 'View name' : 'Source view / table'} hint={managed ? 'e.g. V_DAILY_SALE' : 'e.g. VW_MIS_DC_MJ, SLV_MIS_STORE_MASTER'}><input className={inp} value={form.VIEW_NAME} onChange={e => set({ VIEW_NAME: e.target.value.toUpperCase() })} /></Field>
              </div>
              {managed && (
                <>
                  <div className="flex items-center gap-2">
                    <span className={lbl}>View SQL - one SELECT / WITH query</span>
                    <button onClick={validate} disabled={busy || !form.VIEW_DDL.trim() || !pageCan('manage')} title={pageCan('manage') ? 'Compile with LIMIT 0 and list the columns (reads no rows)' : pageDenyTitle('manage')}
                            className="ml-auto inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-semibold rounded border border-sky-600 text-sky-700 hover:bg-sky-50 disabled:opacity-40">
                      {busy === 'validate' ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />} Validate SQL
                    </button>
                  </div>
                  <SqlEditor value={form.VIEW_DDL} onChange={v => set({ VIEW_DDL: v })} rows={16} />
                  {check && (
                    <div className={`rounded px-2 py-1.5 text-[11px] ${sqlStale ? 'bg-gray-50 text-gray-500' : check.ok ? 'bg-emerald-50 text-emerald-800' : 'bg-red-50 text-red-800'}`}>
                      {sqlStale && <div className="font-semibold">The SQL changed since this check - validate again.</div>}
                      {check.error ? <div className="flex gap-1"><AlertTriangle className="w-3.5 h-3.5 shrink-0" />{check.error}</div> : (
                        <>
                          <div className="flex items-center gap-1 font-semibold"><CheckCircle2 className="w-3.5 h-3.5" />{check.columns.length} columns · query {check.queryId}</div>
                          {(check.warnings || []).map(w => <div key={w} className="text-amber-700">⚠ {w}</div>)}
                          <div className="mt-1 flex flex-wrap gap-1">
                            {check.columns.map(c => <span key={c.name} className="px-1.5 py-0.5 rounded bg-white border border-gray-200 font-mono">{c.name} <span className="text-gray-400">{c.type}</span></span>)}
                          </div>
                        </>
                      )}
                    </div>
                  )}
                  {!isNew && <Field label="Change note (saved with the new version)"><input className={inp} value={form.CHANGE_NOTE} onChange={e => set({ CHANGE_NOTE: e.target.value })} maxLength={500} /></Field>}
                </>
              )}
            </section>

            <section className="rounded border border-gray-200 dark:border-slate-700 p-3 space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[12px] font-bold text-gray-800 dark:text-slate-200">Columns to copy into the table</span>
                {!managed && (
                  <button type="button" onClick={loadColumns} disabled={!form.VIEW_SCHEMA || !form.VIEW_NAME || cols?.loading}
                          className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-semibold rounded border border-sky-600 text-sky-700 hover:bg-sky-50 disabled:opacity-40">
                    {cols?.loading ? <Loader2 className="w-3 h-3 animate-spin" /> : null}{sourceCols ? 'Reload columns' : 'Load columns'}</button>
                )}
                {cols?.table && <span className="text-[10px] text-gray-500">the table has {cols.table.length} columns now</span>}
                {needsNewTable && <span className="text-[10px] font-semibold text-amber-700">differs from the table - the next run drops it and creates it again with these columns</span>}
              </div>
              {cols?.error && !sourceCols && <div className="text-[11px] text-red-700">{cols.error}</div>}
              {sourceCols ? (
                <ColumnPicker columns={sourceCols} value={form.SELECTED_COLUMNS} onChange={v => set({ SELECTED_COLUMNS: v })}
                              locked={keys} table={cols?.table || null} disabled={!canSave} />
              ) : !cols?.loading && (
                <div className="text-[11px] text-gray-500">
                  {managed ? 'Validate the SQL to list its columns.' : 'Load the columns of the source to pick them.'}
                  {form.SELECTED_COLUMNS ? ` Saved: ${form.SELECTED_COLUMNS.length} column(s).` : ' Saved: all columns.'}
                </div>
              )}
              {cols?.loading && <Loader2 className="w-4 h-4 animate-spin" />}
            </section>

            <section className="rounded border border-gray-200 dark:border-slate-700 p-3 grid grid-cols-2 md:grid-cols-4 gap-3">
              <div className="col-span-2 md:col-span-4 text-[12px] font-bold text-gray-800 dark:text-slate-200">Static report (table) and load</div>
              <Field label="Target database"><input className={inp} value={form.TARGET_DATABASE} onChange={e => set({ TARGET_DATABASE: e.target.value.toUpperCase() })} /></Field>
              <Field label="Target schema" hint="Tables are only written in REPORTING"><input className={inp} value={form.TARGET_SCHEMA} disabled /></Field>
              <Field label="Target table" hint="Created by the first run if missing" className="col-span-2">
                <div className="flex gap-2">
                  <input className={inp} value={form.TARGET_TABLE} onChange={e => set({ TARGET_TABLE: e.target.value.toUpperCase() })} />
                  {!isNew && (
                    <button type="button" onClick={newTable} disabled={!pageCan('edit') || !!busy}
                            title={pageCan('edit') ? 'Keep the current table\'s data: it is renamed to ..._OLD_<date> with all its snapshots, and the next run creates a fresh one (without this, a column change drops it)' : pageDenyTitle('edit')}
                            className={`shrink-0 px-2 py-0.5 text-[11px] font-semibold rounded border disabled:opacity-40 ${askNewTable ? 'border-amber-500 bg-amber-50 text-amber-800' : 'border-gray-300 text-gray-700 hover:bg-gray-50'}`}>
                      {busy === 'newtable' ? <Loader2 className="w-3 h-3 animate-spin inline" /> : null}{askNewTable ? 'Click again: keep old table, start new' : 'Start a new table'}
                    </button>
                  )}
                </div>
              </Field>
              <Field label="Load mode" className="col-span-2">
                <select className={inp} value={form.LOAD_MODE} onChange={e => set({ LOAD_MODE: e.target.value })}>
                  {LOAD_MODES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                </select>
              </Field>
              <Field label="Snapshot date column" hint="Added to the table with LOAD_TS"><input className={inp} value={form.SNAPSHOT_DATE_COLUMN} onChange={e => set({ SNAPSHOT_DATE_COLUMN: e.target.value.toUpperCase() })} /></Field>
              <Field label="Retention days" hint="0 = keep all"><input type="number" min={0} className={inp} value={form.RETENTION_DAYS} onChange={e => set({ RETENTION_DAYS: e.target.value })} /></Field>
              {form.LOAD_MODE === 'INCREMENTAL' && (
                <Field label="Key columns (comma separated)" className="col-span-2 md:col-span-4"><input className={inp} value={form.INCREMENTAL_KEYS || ''} onChange={e => set({ INCREMENTAL_KEYS: e.target.value.toUpperCase() })} /></Field>
              )}
              <Field label="Schedule group" hint="Daily batch runs group DAILY"><input className={inp} value={form.SCHEDULE_GROUP} onChange={e => set({ SCHEDULE_GROUP: e.target.value.toUpperCase() })} /></Field>
              <Field label="Run order" hint="Lower runs first"><input type="number" min={0} className={inp} value={form.RUN_ORDER} onChange={e => set({ RUN_ORDER: e.target.value })} /></Field>
              <Field label="Depends on" hint="Skipped if that report fails" className="col-span-2">
                <select className={inp} value={form.DEPENDS_ON_REPORT_ID ?? ''} onChange={e => set({ DEPENDS_ON_REPORT_ID: e.target.value })}>
                  <option value="">- none -</option>
                  {(reports || []).filter(r => r.REPORT_ID !== reportId).map(r => <option key={r.REPORT_ID} value={r.REPORT_ID}>{r.REPORT_NAME}</option>)}
                </select>
              </Field>
            </section>

            {!isNew && managed && versions.length > 0 && (
              <section className="rounded border border-gray-200 dark:border-slate-700 p-3 space-y-2">
                <div className="flex items-center gap-1 text-[12px] font-bold text-gray-800 dark:text-slate-200"><History className="w-3.5 h-3.5" /> Versions</div>
                <table className="w-full text-[11px]">
                  <thead><tr className="text-left text-gray-500"><th>Ver</th><th>Saved by</th><th>Saved on</th><th>Note</th><th>Chars</th><th /></tr></thead>
                  <tbody>
                    {versions.map((v, k) => (
                      <tr key={v.VERSION_NO} className="border-t border-gray-100 dark:border-slate-800">
                        <td className="py-0.5 font-semibold">v{v.VERSION_NO}{k === 0 && <span className="ml-1 text-emerald-600">current</span>}</td>
                        <td>{v.SAVED_BY}</td><td>{String(v.SAVED_ON || '').replace('T', ' ').slice(0, 19)}</td>
                        <td className="max-w-[300px] truncate" title={v.CHANGE_NOTE || ''}>{v.CHANGE_NOTE}</td><td>{v.DDL_CHARS}</td>
                        <td className="text-right whitespace-nowrap">
                          <button onClick={() => compare(v.VERSION_NO)} className="px-1.5 text-sky-700 hover:underline">Compare with editor</button>
                          {k > 0 && (
                            <button onClick={() => rollback(v.VERSION_NO)} disabled={busy || !pageCan('edit')} title={pageCan('edit') ? 'Save this version again as the newest' : pageDenyTitle('edit')}
                                    className="px-1.5 text-red-700 hover:underline disabled:opacity-40 inline-flex items-center gap-0.5"><RotateCcw className="w-3 h-3" />Roll back</button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {cmp && <DiffView oldText={cmp.ddl} newText={form.VIEW_DDL} oldLabel={`v${cmp.version}`} newLabel="editor" />}
              </section>
            )}

            {!isNew && audit.length > 0 && (
              <details className="rounded border border-gray-200 dark:border-slate-700 p-3">
                <summary className="text-[12px] font-bold cursor-pointer">Audit trail ({audit.length})</summary>
                <table className="w-full text-[11px] mt-2">
                  <tbody>
                    {audit.map(a => (
                      <tr key={a.AUDIT_ID} className="border-t border-gray-100 dark:border-slate-800 align-top">
                        <td className="py-0.5 pr-2 whitespace-nowrap">{String(a.ACTED_ON || '').replace('T', ' ').slice(0, 19)}</td>
                        <td className="pr-2 font-semibold">{a.ACTION}</td><td className="pr-2">{a.ACTED_BY}</td>
                        <td className="font-mono text-gray-500 break-all">{(a.NEW_JSON || '').slice(0, 300)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </details>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
