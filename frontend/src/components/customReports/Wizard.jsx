/* Custom Report Builder - the 7-step wizard (new report or edit a draft / published one).
 *
 * The page keeps the report MODEL (datasets, joins on key columns, columns, filters) and sends it to the
 * server; the server checks every name, generates the SQL, validates and publishes. Next runs the server's
 * static checks for the step; Validate saves the draft and runs the live checks; Publish needs that exact
 * validation, no errors, and a reason for each warning (all enforced on the server too). */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { X, Loader2, Save, ChevronLeft, ChevronRight, Plus, Trash2, ArrowUp, ArrowDown, Play, Rocket, CheckCircle2,
  Circle, AlertTriangle, XCircle, Search, KeyRound, Link2 } from 'lucide-react';
import toast from 'react-hot-toast';
import { crGet, crCreate, crSave, crCheck, crValidate, crPublish, crDatasets, crColumns, crSuggestKeys } from '../../services/customReportApi';
import { apiError } from '../../lib/apiError';
import { pageCan, pageDenyTitle } from '../../services/permGate';
import ColumnPicker from '../reportSnapshots/ColumnPicker';
import { inp, lbl, btn, primary, STEPS, OPS, opsFor, IssueList, FamilyTag } from './ui';

const EMPTY_MODEL = { base: { dataset: null, alias: 'A' }, joins: [], columns: [], filters: [] };
const EMPTY_HEAD = { REPORT_NAME: '', CATEGORY: '', DESCRIPTION: '', OUTPUT_TYPE: 'VIEW' };
const LETTERS = 'ABCDEFGHIJ';
const viewNameFor = (n) => `V_CR_${String(n || '').toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '')}`;
const pct = (v) => (v == null ? '' : `${(Number(v) * 100).toFixed(1)}%`);

export default function Wizard({ reportId: initialId, onClose, onSaved }) {
  const [reportId, setReportId] = useState(initialId || null);
  const [head, setHead] = useState(EMPTY_HEAD);
  const [model, setModel] = useState(EMPTY_MODEL);
  const [published, setPublished] = useState(null);         // {VIEW_NAME, PUBLISHED_VERSION, STATUS}
  const [datasets, setDatasets] = useState([]);
  const [cols, setCols] = useState({});                      // dataset id -> [{name, type, family}]
  const [step, setStep] = useState(0);
  const [issues, setIssues] = useState([]);                  // static checks of the model
  const [val, setVal] = useState(null);                      // live validation result
  const [stale, setStale] = useState(false);                 // model changed since val
  const [acks, setAcks] = useState({});
  const [pub, setPub] = useState({ loadMode: 'FULL_REFRESH', retentionDays: 30, note: '' });
  const [busy, setBusy] = useState('');
  const [loading, setLoading] = useState(!!initialId);
  const [result, setResult] = useState(null);

  const loadCols = useCallback(async (id) => {
    if (!id || cols[id]) return;
    try {
      const { data } = await crColumns(id);
      setCols(c => ({ ...c, [id]: data.columns }));
    } catch (e) { toast.error(apiError(e, 'Columns')); }
  }, [cols]);

  useEffect(() => {
    crDatasets().then(r => setDatasets(r.data.datasets)).catch(e => toast.error(apiError(e, 'Catalogue')));
    if (!initialId) return;
    crGet(initialId).then(async ({ data }) => {
      const r = data.report;
      setHead({ REPORT_NAME: r.REPORT_NAME, CATEGORY: r.CATEGORY || '', DESCRIPTION: r.DESCRIPTION || '', OUTPUT_TYPE: r.OUTPUT_TYPE });
      const m = r.DRAFT_MODEL || EMPTY_MODEL;
      setModel(m);
      setPublished(r.STATUS === 'PUBLISHED' ? r : null);
      const ids = [m.base?.dataset, ...(m.joins || []).map(j => j.dataset)].filter(Boolean);
      const got = {};
      await Promise.all(ids.map(id => crColumns(id).then(x => { got[id] = x.data.columns; }).catch(() => {})));
      setCols(got);
    }).catch(e => toast.error(apiError(e, 'Load report'))).finally(() => setLoading(false));
  }, [initialId]);

  const dsById = useMemo(() => Object.fromEntries(datasets.map(d => [d.DATASET_ID, d])), [datasets]);
  const aliases = useMemo(() => [{ alias: model.base.alias, dataset: model.base.dataset }, ...model.joins.map(j => ({ alias: j.alias, dataset: j.dataset }))]
    .filter(a => a.dataset), [model]);
  const famOf = (alias, col) => {
    const a = aliases.find(x => x.alias === alias);
    return (cols[a?.dataset] || []).find(c => c.name === col)?.family;
  };
  const labelOf = (alias) => dsById[aliases.find(x => x.alias === alias)?.dataset]?.LABEL || alias;

  function change(fn) {
    setModel(m => fn(structuredClone(m)));
    if (val) setStale(true);
  }
  const setH = (p) => { setHead(h => ({ ...h, ...p })); if (val) setStale(true); };

  // ── save / check / validate / publish ──
  async function saveDraft(quiet = false) {
    if (!head.REPORT_NAME.trim()) { toast.error('Give the report a name (step 1)'); setStep(0); return null; }
    setBusy('save');
    try {
      const body = { ...head, model };
      const { data } = reportId ? await crSave(reportId, body) : await crCreate(body);
      setReportId(data.report.REPORT_ID);
      if (!quiet) toast.success('Draft saved');
      onSaved?.();
      return data.report;
    } catch (e) { toast.error(apiError(e, 'Save')); return null; } finally { setBusy(''); }
  }

  async function next() {
    const key = STEPS[step][0];
    if (key === 'basics') {
      if (!head.REPORT_NAME.trim()) { toast.error('Give the report a name'); return; }
      setStep(1); return;
    }
    if (['base', 'joins', 'columns', 'filters'].includes(key)) {
      setBusy('check');
      try {
        const { data } = await crCheck(model);
        setIssues(data.issues);
        const order = STEPS.map(s => s[0]);
        const blocking = data.issues.filter(i => i.severity === 'ERROR' && order.indexOf(i.step) <= step && order.indexOf(i.step) >= 0);
        if (blocking.length) { toast.error(`${blocking.length} problem(s) on this step - see the list`); return; }
      } catch (e) { toast.error(apiError(e, 'Check')); return; } finally { setBusy(''); }
    }
    if (key === 'validate' && (!val || stale)) {
      const v = await validate(true);
      if (!v?.ok) return;
    }
    setStep(s => Math.min(s + 1, STEPS.length - 1));
  }

  // quick = static checks + Snowflake compile only; the slow join checks and the preview are skipped
  async function validate(quick = false) {
    const saved = await saveDraft(true);
    if (!saved) return null;
    setBusy(quick ? 'quick' : 'validate'); setVal(null);
    try {
      const { data } = await crValidate(saved.REPORT_ID, quick);
      setVal(data); setStale(false); setIssues(data.issues.filter(i => i.severity !== 'INFO' && !['validate'].includes(i.step)));
      if (data.ok) toast.success(`${quick ? 'Quick check passed' : 'Validated'} in ${data.seconds}s`); else toast.error('Validation found errors');
      return data;
    } catch (e) { toast.error(apiError(e, 'Validate')); return null; } finally { setBusy(''); }
  }

  async function publish() {
    setBusy('publish');
    try {
      const { data } = await crPublish(reportId, { validationId: val.validationId, acks, note: pub.note, loadMode: pub.loadMode,
        retentionDays: Number(pub.retentionDays) || 0 });
      setResult(data); setPublished(data.report);
      toast.success(`Published ${data.view} (v${data.version})`);
      onSaved?.();
    } catch (e) { toast.error(apiError(e, 'Publish')); } finally { setBusy(''); }
  }

  // ── model edits ──
  function setBase(id) {
    const ds = Number(id) || null;
    change(m => ({ ...EMPTY_MODEL, base: { dataset: ds, alias: 'A' }, joins: m.base.dataset === ds ? m.joins : [],
      columns: m.base.dataset === ds ? m.columns : [], filters: m.base.dataset === ds ? m.filters : [] }));
    if (ds) loadCols(ds);
  }

  async function addJoin(id) {
    const ds = Number(id);
    if (!ds) return;
    const used = new Set(aliases.map(a => a.alias));
    const alias = [...LETTERS].find(l => !used.has(l));
    if (!alias) { toast.error('At most 8 joined datasets'); return; }
    await loadCols(ds);
    let on = [];
    let sugg = [];
    try {
      const { data } = await crSuggestKeys(model, ds);
      sugg = data.suggestions || [];
      if (sugg[0]) on = sugg[0].on;
    } catch { /* suggestions are a help, not a requirement */ }
    change(m => ({ ...m, joins: [...m.joins, { dataset: ds, alias, type: 'LEFT', on }] }));
    setSuggest(s => ({ ...s, [alias]: sugg }));
    if (!on.length) toast('No key known for this dataset - map the key columns yourself', { icon: 'ℹ️' });
  }
  const [suggest, setSuggest] = useState({});

  function removeJoin(alias) {
    change(m => {
      const gone = new Set([alias]);
      // joins that hang off the removed one go too
      let again = true;
      while (again) {
        again = false;
        m.joins.forEach(j => { if (!gone.has(j.alias) && j.on.some(p => gone.has(p.leftAlias))) { gone.add(j.alias); again = true; } });
      }
      return { ...m, joins: m.joins.filter(j => !gone.has(j.alias)), columns: m.columns.filter(c => !gone.has(c.alias)),
        filters: m.filters.filter(f => !gone.has(f.alias)) };
    });
  }

  function pickColumns(alias, v) {
    const all = (cols[aliases.find(a => a.alias === alias)?.dataset] || []).map(c => c.name);
    const want = v ?? all;
    change(m => {
      const keep = m.columns.filter(c => c.alias !== alias || want.includes(c.column));
      const have = new Set(keep.filter(c => c.alias === alias).map(c => c.column));
      const names = new Set(keep.map(c => c.as.toUpperCase()));
      const add = want.filter(n => !have.has(n)).map(n => {
        let as = n;
        if (names.has(as.toUpperCase())) as = `${n}_${alias}`;
        names.add(as.toUpperCase());
        return { alias, column: n, as };
      });
      return { ...m, columns: [...keep, ...add] };
    });
  }

  if (loading) return <Shell onClose={onClose}><div className="p-10 text-center"><Loader2 className="w-5 h-5 animate-spin inline" /></div></Shell>;

  const key = STEPS[step][0];
  const stepIssues = issues.filter(i => i.step === key);
  const order = STEPS.map(s => s[0]);
  const stepState = (k) => {
    const e = issues.some(i => i.step === k && i.severity === 'ERROR');
    const w = issues.some(i => i.step === k && i.severity === 'WARNING');
    return e ? 'error' : w ? 'warn' : order.indexOf(k) < step ? 'done' : 'todo';
  };
  const canPublish = val?.ok && !stale && !result;
  const warns = (val?.issues || []).filter(i => i.severity === 'WARNING');

  return (
    <Shell onClose={onClose} title={reportId ? `Custom report · ${head.REPORT_NAME}` : 'New custom report'}
           right={<>
             {published && <span className="text-[11px] text-emerald-700">published v{published.PUBLISHED_VERSION} · {published.VIEW_NAME}</span>}
             <button onClick={() => saveDraft()} disabled={!!busy || !pageCan('manage')} title={pageCan('manage') ? 'Save the draft (publishing is separate)' : pageDenyTitle('manage')} className={btn}>
               {busy === 'save' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}Save draft</button>
           </>}>
      <div className="flex min-h-0 flex-1">
        <nav className="w-56 shrink-0 border-r border-gray-200 dark:border-slate-700 p-2 space-y-0.5">
          {STEPS.map(([k, l, sub], n) => {
            const st = stepState(k);
            const Icon = st === 'error' ? XCircle : st === 'warn' ? AlertTriangle : st === 'done' ? CheckCircle2 : Circle;
            return (
              <button key={k} onClick={() => setStep(n)} className={`w-full text-left flex gap-2 px-2 py-1.5 rounded ${n === step ? 'bg-red-50 dark:bg-slate-800' : 'hover:bg-gray-50 dark:hover:bg-slate-800'}`}>
                <Icon className={`w-4 h-4 shrink-0 mt-0.5 ${st === 'error' ? 'text-red-600' : st === 'warn' ? 'text-amber-600' : st === 'done' ? 'text-emerald-600' : 'text-gray-300'}`} />
                <span className="min-w-0"><span className={`block text-[12px] font-semibold ${n === step ? 'text-red-700' : 'text-gray-800 dark:text-slate-200'}`}>{n + 1}. {l}</span>
                  <span className="block text-[10px] text-gray-500 truncate">{sub}</span></span>
              </button>
            );
          })}
        </nav>

        <div className="flex-1 min-w-0 flex flex-col">
          <div className="flex-1 overflow-y-auto p-4 space-y-3">
            <h3 className="text-[14px] font-bold text-gray-900 dark:text-slate-100">{step + 1}. {STEPS[step][1]} <span className="text-[11px] font-normal text-gray-500">- {STEPS[step][2]}</span></h3>

            {key === 'basics' && (
              <div className="grid grid-cols-2 gap-3 max-w-3xl">
                <label className="col-span-2"><span className={lbl}>Report name</span>
                  <input className={inp} value={head.REPORT_NAME} maxLength={120} autoFocus onChange={e => setH({ REPORT_NAME: e.target.value })} placeholder="e.g. Store sale with zone and region" />
                  <span className="text-[10px] text-gray-400">Published as view V2RETAIL.REPORTING.{published?.VIEW_NAME || viewNameFor(head.REPORT_NAME)}</span></label>
                <label><span className={lbl}>Category</span><input className={inp} value={head.CATEGORY} maxLength={60} onChange={e => setH({ CATEGORY: e.target.value })} /></label>
                <div><span className={lbl}>Output</span>
                  <div className="flex gap-3 text-[12px] mt-1">
                    {[['VIEW', 'View (live - always today\'s data)'], ['TABLE', 'View + daily table (a copy on a schedule)']].map(([v, l]) => (
                      <label key={v} className="flex items-center gap-1"><input type="radio" checked={head.OUTPUT_TYPE === v} onChange={() => setH({ OUTPUT_TYPE: v })} />{l}</label>
                    ))}
                  </div></div>
                <label className="col-span-2"><span className={lbl}>Description</span><textarea className={inp} rows={3} maxLength={1000} value={head.DESCRIPTION} onChange={e => setH({ DESCRIPTION: e.target.value })} /></label>
              </div>
            )}

            {key === 'base' && <BaseStep datasets={datasets} value={model.base.dataset} onPick={setBase} hasJoins={model.joins.length > 0} />}

            {key === 'joins' && (
              <JoinsStep model={model} datasets={datasets} dsById={dsById} cols={cols} aliases={aliases} suggest={suggest}
                         labelOf={labelOf} famOf={famOf} onAdd={addJoin} onRemove={removeJoin} change={change} />
            )}

            {key === 'columns' && (
              <ColumnsStep model={model} aliases={aliases} cols={cols} labelOf={labelOf} onPick={pickColumns} change={change} />
            )}

            {key === 'filters' && <FiltersStep model={model} aliases={aliases} cols={cols} labelOf={labelOf} famOf={famOf} change={change} dsById={dsById} />}

            {key === 'validate' && (
              <div className="space-y-3">
                <div className="flex items-center gap-2">
                  <button onClick={() => validate(false)} disabled={!!busy || !pageCan('manage')} className={primary}>
                    {busy === 'validate' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}{val ? 'Validate again' : 'Run validation'}</button>
                  <button onClick={() => validate(true)} disabled={!!busy || !pageCan('manage')} className={btn}
                          title="Model checks + Snowflake compile only (seconds). Key repeat, match rate, scan size and preview are skipped.">
                    {busy === 'quick' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : null}Quick check (skip slow checks)</button>
                  <span className="text-[11px] text-gray-500">Full: model checks, Snowflake compile, key repeat (fan-out) and match rate per join, scan size, 100-row preview. Quick (or Next): model checks + compile only. Read only.</span>
                </div>
                {busy === 'quick' && <div className="text-[11px] text-gray-500"><Loader2 className="w-3.5 h-3.5 animate-spin inline" /> quick check - compiling…</div>}
                {busy === 'validate' && <div className="text-[11px] text-gray-500"><Loader2 className="w-3.5 h-3.5 animate-spin inline" /> checking - joins on large datasets can take a minute…</div>}
                {val && (
                  <>
                    {stale && <div className="rounded bg-amber-50 border border-amber-200 px-2 py-1 text-[11px] text-amber-900">The report changed after this validation - validate again before publishing.</div>}
                    <div className={`rounded px-3 py-2 text-[12px] font-semibold ${val.ok ? 'bg-emerald-50 text-emerald-800' : 'bg-red-50 text-red-800'}`}>
                      {val.ok ? 'No errors' : 'Errors found - publishing is blocked'} · {val.issues.filter(i => i.severity === 'ERROR').length} error(s),
                      {' '}{warns.length} warning(s) · {val.seconds}s</div>
                    <IssueList issues={val.issues} onGo={(k) => setStep(order.indexOf(k))} />
                    {val.preview && <Preview p={val.preview} />}
                    {val.sql && <details className="text-[11px]"><summary className="cursor-pointer font-semibold">Generated SQL (read only)</summary>
                      <pre className="mt-1 p-2 rounded bg-gray-50 dark:bg-slate-800 overflow-x-auto text-[10px]">{val.sql}</pre></details>}
                  </>
                )}
              </div>
            )}

            {key === 'publish' && (
              <div className="space-y-3 max-w-4xl">
                {!val && <div className="text-[12px] text-gray-600">Run the validation (step 6) first.</div>}
                {val && !val.ok && <div className="text-[12px] text-red-700">The validation has errors - fix them first.</div>}
                {val?.ok && stale && <div className="text-[12px] text-amber-800">The report changed after validation - validate again.</div>}
                {canPublish && (
                  <>
                    <div className="rounded border border-gray-200 dark:border-slate-700 p-3 text-[12px] space-y-1">
                      <div><b>View:</b> V2RETAIL.REPORTING.{published?.VIEW_NAME || viewNameFor(head.REPORT_NAME)} {published ? `(replaced; now v${published.PUBLISHED_VERSION})` : '(new)'}</div>
                      <div><b>Output:</b> {head.OUTPUT_TYPE === 'TABLE' ? 'view + daily table (Report Snapshots)' : 'view only'}</div>
                    </div>
                    {head.OUTPUT_TYPE === 'TABLE' && (
                      <div className="flex gap-3 items-end">
                        <label><span className={lbl}>Daily table load</span>
                          <select className={inp} value={pub.loadMode} onChange={e => setPub(p => ({ ...p, loadMode: e.target.value }))}>
                            <option value="FULL_REFRESH">Full refresh - latest copy only</option>
                            <option value="DAILY_SNAPSHOT">Daily snapshot - one copy per day</option>
                          </select></label>
                        {pub.loadMode === 'DAILY_SNAPSHOT' && <label><span className={lbl}>Keep days</span>
                          <input type="number" min={0} max={3650} className={`${inp} w-24`} value={pub.retentionDays} onChange={e => setPub(p => ({ ...p, retentionDays: e.target.value }))} /></label>}
                        <span className="text-[10px] text-gray-500 pb-1">Set its run time afterwards in Report Snapshots (applies to the first publish).</span>
                      </div>
                    )}
                    {warns.length > 0 && (
                      <div className="space-y-1.5">
                        <div className={lbl}>Acknowledge each warning (stored with the version)</div>
                        {warns.map(w => (
                          <div key={w.code} className="rounded border border-amber-200 bg-amber-50 p-2 text-[11px]">
                            <div className="text-amber-900">{w.message}</div>
                            <input className={`${inp} mt-1`} placeholder="Why this is acceptable (at least 5 characters)" value={acks[w.code] || ''}
                                   onChange={e => setAcks(a => ({ ...a, [w.code]: e.target.value }))} />
                          </div>
                        ))}
                      </div>
                    )}
                    <label className="block"><span className={lbl}>Change note</span><input className={inp} maxLength={500} value={pub.note} onChange={e => setPub(p => ({ ...p, note: e.target.value }))} /></label>
                    <button onClick={publish} disabled={!!busy || !pageCan('publish') || warns.some(w => (acks[w.code] || '').trim().length < 5)}
                            title={pageCan('publish') ? '' : pageDenyTitle('publish')} className={primary}>
                      {busy === 'publish' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Rocket className="w-3.5 h-3.5" />}Publish</button>
                  </>
                )}
                {result && (
                  <div className="rounded bg-emerald-50 border border-emerald-200 p-3 text-[12px] text-emerald-900 space-y-1">
                    <div className="font-semibold">Published {result.view} · version {result.version}</div>
                    {result.snapshotNote && <div>{result.snapshotNote}{head.OUTPUT_TYPE === 'TABLE' && <> - <a href="/report-snapshots" className="underline">open Report Snapshots</a></>}</div>}
                  </div>
                )}
              </div>
            )}

            {stepIssues.length > 0 && !['validate'].includes(key) && <IssueList issues={stepIssues} />}
          </div>

          <div className="border-t border-gray-200 dark:border-slate-700 px-4 py-2 flex items-center gap-2">
            <button onClick={() => setStep(s => Math.max(0, s - 1))} disabled={step === 0} className={btn}><ChevronLeft className="w-3.5 h-3.5" />Back</button>
            <span className="text-[11px] text-gray-500">{model.joins.length} join(s) · {model.columns.length} column(s) · {model.filters.length} filter(s)</span>
            {step < STEPS.length - 1 && (
              <button onClick={next} disabled={!!busy} className={`${primary} ml-auto`}>
                {busy === 'check' || busy === 'quick' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : null}Next<ChevronRight className="w-3.5 h-3.5" /></button>
            )}
          </div>
        </div>
      </div>
    </Shell>
  );
}

function Shell({ children, onClose, title = '', right = null }) {
  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/30" onMouseDown={e => e.target === e.currentTarget && onClose()}>
      <div className="w-full max-w-[1400px] h-full flex flex-col bg-white dark:bg-slate-900 shadow-2xl">
        <div className="flex items-center gap-2 px-4 py-2 border-b border-gray-200 dark:border-slate-700">
          <h2 className="text-[13px] font-bold uppercase tracking-wide">{title}</h2>
          <div className="ml-auto flex items-center gap-2">{right}
            <button onClick={onClose} title="Close (a saved draft stays)" className="p-1 rounded hover:bg-gray-100 dark:hover:bg-slate-800"><X className="w-4 h-4" /></button></div>
        </div>
        {children}
      </div>
    </div>
  );
}

function BaseStep({ datasets, value, onPick, hasJoins }) {
  const [q, setQ] = useState('');
  const groups = useMemo(() => {
    const s = q.trim().toLowerCase();
    const g = {};
    datasets.filter(d => !s || [d.LABEL, d.OBJ_NAME, d.GROUP_NAME, d.DESCRIPTION].some(x => String(x || '').toLowerCase().includes(s)))
      .forEach(d => { (g[d.GROUP_NAME || 'Other'] ||= []).push(d); });
    // the two masters first: most reports start from (or look up) Store Master / Product Master
    return Object.entries(g).sort(([a], [b]) => (b === 'Masters') - (a === 'Masters'));
  }, [datasets, q]);
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <div className="relative"><Search className="w-3.5 h-3.5 absolute left-2 top-1.5 text-gray-400" />
          <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search datasets…" className={`${inp} pl-7 w-72`} /></div>
        {hasJoins && <span className="text-[11px] text-amber-700">Changing the base removes the joins, columns and filters.</span>}
      </div>
      {!datasets.length && <div className="text-[12px] text-gray-500">The catalogue is empty - an admin adds datasets on the Catalogue tab.</div>}
      {groups.map(([g, list]) => (
        <div key={g} className="border border-gray-200 dark:border-slate-700 rounded">
          <div className="px-2 py-1 bg-gray-50 dark:bg-slate-800 text-[11px] font-bold">{g}</div>
          {list.map(d => (
            <label key={d.DATASET_ID} className={`flex items-start gap-2 px-2 py-1.5 border-t border-gray-100 dark:border-slate-800 text-[11px] cursor-pointer hover:bg-sky-50/50 ${value === d.DATASET_ID ? 'bg-sky-50' : ''}`}>
              <input type="radio" className="mt-0.5" checked={value === d.DATASET_ID} onChange={() => onPick(d.DATASET_ID)} />
              <span className="min-w-0 flex-1"><span className="font-semibold">{d.LABEL}</span>
                {d.HEAVY && <span className="ml-1 px-1 rounded bg-amber-100 text-amber-800 text-[9px] font-semibold" title="Large: a filter is required">heavy</span>}
                {d.DESCRIPTION && <span className="block text-[10px] text-gray-500">{d.DESCRIPTION}</span>}</span>
              <span className="text-right text-[10px] text-gray-500">
                <span className="font-mono block">{d.OBJ_SCHEMA}.{d.OBJ_NAME}</span>
                {d.KEY_COLUMNS && <span className="inline-flex items-center gap-1"><KeyRound className="w-3 h-3" />{d.KEY_COLUMNS}{d.KEY_UNIQUE === true ? ' ✓' : d.KEY_UNIQUE === false ? ' (not unique)' : ''}</span>}
              </span>
            </label>
          ))}
        </div>
      ))}
    </div>
  );
}

function JoinsStep({ model, datasets, dsById, cols, aliases, suggest, labelOf, famOf, onAdd, onRemove, change }) {
  const [pick, setPick] = useState('');
  if (!model.base.dataset) return <div className="text-[12px] text-gray-500">Pick the base dataset first.</div>;
  const setJ = (n, fn) => change(m => { m.joins[n] = fn(m.joins[n]); return m; });
  return (
    <div className="space-y-3">
      <div className="text-[11px] text-gray-600">Base: <b>{labelOf('A')}</b> (A). Each joined dataset adds columns to the base rows through its key columns.
        LEFT keeps every base row; INNER keeps only rows that find a partner.</div>
      {model.joins.map((j, n) => {
        const earlier = aliases.slice(0, n + 1);
        const rcols = cols[j.dataset] || [];
        const sug = suggest[j.alias] || [];
        return (
          <div key={j.alias} className="rounded border border-gray-200 dark:border-slate-700">
            <div className="flex items-center gap-2 px-2 py-1 bg-gray-50 dark:bg-slate-800">
              <Link2 className="w-3.5 h-3.5 text-sky-700" />
              <span className="text-[12px] font-bold">{dsById[j.dataset]?.LABEL} ({j.alias})</span>
              <select value={j.type} onChange={e => setJ(n, x => ({ ...x, type: e.target.value }))} className="text-[11px] border rounded px-1 py-0.5">
                <option value="LEFT">LEFT - keep every base row</option><option value="INNER">INNER - only rows with a partner</option></select>
              <span className="text-[10px] text-gray-500">grain: {dsById[j.dataset]?.KEY_COLUMNS || 'not declared'}</span>
              <button onClick={() => onRemove(j.alias)} className="ml-auto text-red-600 p-0.5" title="Remove this join (its columns and filters go too)"><Trash2 className="w-3.5 h-3.5" /></button>
            </div>
            <div className="p-2 space-y-1">
              {sug.length > 0 && (
                <div className="flex flex-wrap gap-1 text-[10px]">
                  <span className="text-gray-500">Suggested keys:</span>
                  {sug.map((s, k) => (
                    <button key={k} onClick={() => setJ(n, x => ({ ...x, on: s.on }))} className="px-1.5 py-0.5 rounded border border-sky-300 bg-sky-50 text-sky-800">
                      {s.on.map(p => `${p.leftAlias}.${p.left} = ${p.right}`).join(' and ')} · {s.source}
                      {s.cardinality ? ` · ${s.cardinality.replaceAll('_', ' ').toLowerCase()}` : ''}{s.matchRate != null ? ` · ${pct(s.matchRate)} match` : ''}
                    </button>
                  ))}
                </div>
              )}
              {j.on.map((p, k) => {
                const lf = famOf(p.leftAlias, p.left); const rf = rcols.find(c => c.name === p.right)?.family;
                const bad = lf && rf && lf !== rf;
                return (
                  <div key={k} className="flex items-center gap-2 text-[11px]">
                    <KeyRound className="w-3.5 h-3.5 text-gray-400" />
                    <select className={`${inp} max-w-[340px]`} value={`${p.leftAlias}|${p.left}`} onChange={e => {
                      const [a, c] = e.target.value.split(/\|(.*)/s); setJ(n, x => { x.on[k] = { ...x.on[k], leftAlias: a, left: c }; return x; });
                    }}>
                      <option value="|">- column of an earlier dataset -</option>
                      {earlier.map(a => <optgroup key={a.alias} label={`${labelOf(a.alias)} (${a.alias})`}>
                        {(cols[a.dataset] || []).map(c => <option key={c.name} value={`${a.alias}|${c.name}`}>{a.alias}.{c.name} ({c.family})</option>)}</optgroup>)}
                    </select>
                    <span className="font-bold">=</span>
                    <select className={`${inp} max-w-[300px]`} value={p.right} onChange={e => setJ(n, x => { x.on[k] = { ...x.on[k], right: e.target.value }; return x; })}>
                      <option value="">- column of {j.alias} -</option>
                      {rcols.map(c => <option key={c.name} value={c.name}>{j.alias}.{c.name} ({c.family})</option>)}
                    </select>
                    {bad && <span className="text-red-700 text-[10px]">{lf} vs {rf} - types differ</span>}
                    <button onClick={() => setJ(n, x => { x.on.splice(k, 1); return x; })} className="text-gray-500 p-0.5" title="Remove this key"><X className="w-3.5 h-3.5" /></button>
                  </div>
                );
              })}
              <button onClick={() => setJ(n, x => ({ ...x, on: [...x.on, { leftAlias: 'A', left: '', right: '' }] }))} className="text-[11px] text-sky-700 inline-flex items-center gap-1"><Plus className="w-3 h-3" />key column</button>
            </div>
          </div>
        );
      })}
      <div className="flex items-center gap-2">
        <select className={`${inp} max-w-sm`} value={pick} onChange={e => setPick(e.target.value)}>
          <option value="">- add a dataset -</option>
          {[...datasets].sort((x, y) => (y.GROUP_NAME === 'Masters') - (x.GROUP_NAME === 'Masters')).map(d => <option key={d.DATASET_ID} value={d.DATASET_ID}>{d.GROUP_NAME ? `${d.GROUP_NAME} · ` : ''}{d.LABEL}</option>)}
        </select>
        <button onClick={() => { onAdd(pick); setPick(''); }} disabled={!pick || model.joins.length >= 8} className={btn}><Plus className="w-3.5 h-3.5" />Join</button>
        <span className="text-[10px] text-gray-500">Keys come from the key map (verified by the admin) or matching column names - check them.</span>
      </div>
    </div>
  );
}

function ColumnsStep({ model, aliases, cols, labelOf, onPick, change }) {
  const [q, setQ] = useState('');
  const shown = model.columns.map((c, i) => ({ ...c, i })).filter(c => !q || `${c.alias}.${c.column} ${c.as}`.toLowerCase().includes(q.toLowerCase()));
  const move = (i, d) => change(m => { const t = i + d; if (t < 0 || t >= m.columns.length) return m; [m.columns[i], m.columns[t]] = [m.columns[t], m.columns[i]]; return m; });
  return (
    <div className="space-y-3">
      {aliases.map(a => {
        const all = cols[a.dataset] || [];
        const picked = model.columns.filter(c => c.alias === a.alias).map(c => c.column);
        return (
          <details key={a.alias} open={aliases.length <= 2} className="rounded border border-gray-200 dark:border-slate-700">
            <summary className="px-2 py-1 bg-gray-50 dark:bg-slate-800 text-[12px] font-bold cursor-pointer">{labelOf(a.alias)} ({a.alias}) <span className="font-normal text-[11px] text-gray-500">{picked.length} of {all.length} picked</span></summary>
            <div className="p-2">
              {all.length ? <ColumnPicker columns={all} value={picked.length === all.length ? null : picked} onChange={v => onPick(a.alias, v)}
                                          emptyText="none picked from this dataset" showHint={false} /> : <Loader2 className="w-4 h-4 animate-spin" />}
            </div>
          </details>
        );
      })}
      <div className="rounded border border-gray-200 dark:border-slate-700">
        <div className="flex items-center gap-2 px-2 py-1 bg-gray-50 dark:bg-slate-800">
          <span className="text-[12px] font-bold">Report columns, in order ({model.columns.length})</span>
          <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search…" className={`${inp} w-48 ml-auto`} />
        </div>
        <div className="max-h-[22rem] overflow-y-auto">
          <table className="w-full text-[11px]">
            <thead><tr className="text-left text-[10px] text-gray-500 uppercase"><th className="px-2 py-1">#</th><th>Source</th><th>Output name</th><th /></tr></thead>
            <tbody>
              {shown.map(c => (
                <tr key={`${c.alias}.${c.column}`} className="border-t border-gray-100 dark:border-slate-800">
                  <td className="px-2 text-gray-400">{c.i + 1}</td>
                  <td className="font-mono pr-2">{c.alias}.{c.column}</td>
                  <td className="py-0.5 pr-2"><input className={inp} value={c.as} onChange={e => change(m => { m.columns[c.i].as = e.target.value; return m; })} /></td>
                  <td className="whitespace-nowrap">
                    <button onClick={() => move(c.i, -1)} className="p-0.5 text-gray-500" title="Up"><ArrowUp className="w-3 h-3" /></button>
                    <button onClick={() => move(c.i, 1)} className="p-0.5 text-gray-500" title="Down"><ArrowDown className="w-3 h-3" /></button>
                    <button onClick={() => change(m => { m.columns.splice(c.i, 1); return m; })} className="p-0.5 text-red-600" title="Remove"><X className="w-3 h-3" /></button>
                  </td>
                </tr>
              ))}
              {!model.columns.length && <tr><td colSpan={4} className="px-2 py-3 text-gray-400">Pick columns above.</td></tr>}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

function FiltersStep({ model, aliases, cols, labelOf, famOf, change, dsById }) {
  const setF = (i, p) => change(m => { m.filters[i] = { ...m.filters[i], ...p }; return m; });
  const heavy = aliases.filter(a => dsById[a.dataset]?.HEAVY);
  return (
    <div className="space-y-2">
      {heavy.length > 0 && <div className="text-[11px] text-amber-800">Heavy dataset(s) need at least one filter: {heavy.map(a => `${labelOf(a.alias)} (${a.alias})`).join(', ')}.</div>}
      {model.filters.map((f, i) => {
        const fam = famOf(f.alias, f.column);
        const op = OPS[f.op];
        const n = op ? op[2] : 1;
        return (
          <div key={i} className="flex flex-wrap items-center gap-2 text-[11px]">
            <select className={`${inp} max-w-[320px]`} value={`${f.alias}|${f.column}`} onChange={e => { const [a, c] = e.target.value.split(/\|(.*)/s); setF(i, { alias: a, column: c, op: '', values: [] }); }}>
              <option value="|">- column -</option>
              {aliases.map(a => <optgroup key={a.alias} label={`${labelOf(a.alias)} (${a.alias})`}>
                {(cols[a.dataset] || []).map(c => <option key={c.name} value={`${a.alias}|${c.name}`}>{a.alias}.{c.name}</option>)}</optgroup>)}
            </select>
            {fam && <FamilyTag fam={fam} />}
            <select className={`${inp} w-44`} value={f.op} onChange={e => setF(i, { op: e.target.value, values: [] })} disabled={!fam}>
              <option value="">- condition -</option>
              {opsFor(fam).map(([k, [l]]) => <option key={k} value={k}>{l}</option>)}
            </select>
            {n === 1 && <input className={`${inp} w-56`} value={f.values[0] || ''} placeholder={f.op === 'LAST_N_DAYS' ? 'days, e.g. 30' : fam === 'DATE' || fam === 'TIMESTAMP' ? 'YYYY-MM-DD' : 'value'}
                               onChange={e => setF(i, { values: [e.target.value] })} />}
            {n === 2 && <>
              <input className={`${inp} w-36`} value={f.values[0] || ''} placeholder="from" onChange={e => setF(i, { values: [e.target.value, f.values[1] || ''] })} />
              <span>and</span>
              <input className={`${inp} w-36`} value={f.values[1] || ''} placeholder="to" onChange={e => setF(i, { values: [f.values[0] || '', e.target.value] })} />
            </>}
            {n === 'many' && <input className={`${inp} w-96`} value={f.values.join(', ')} placeholder="values separated by commas"
                                    onChange={e => setF(i, { values: e.target.value.split(',').map(x => x.trim()) })} />}
            <button onClick={() => change(m => { m.filters.splice(i, 1); return m; })} className="p-0.5 text-red-600" title="Remove"><Trash2 className="w-3.5 h-3.5" /></button>
          </div>
        );
      })}
      <button onClick={() => change(m => ({ ...m, filters: [...m.filters, { alias: 'A', column: '', op: '', values: [] }] }))} className={btn}><Plus className="w-3.5 h-3.5" />Add filter</button>
      <div className="text-[10px] text-gray-500">All filters must hold (AND). Dates compare by day; "in the last N days" moves with today.</div>
    </div>
  );
}

function Preview({ p }) {
  return (
    <div className="rounded border border-gray-200 dark:border-slate-700">
      <div className="px-2 py-1 bg-gray-50 dark:bg-slate-800 text-[11px] font-bold">Preview - first {p.rows.length} rows</div>
      <div className="overflow-auto max-h-80">
        <table className="text-[10px]">
          <thead className="sticky top-0 bg-white dark:bg-slate-900"><tr>{p.columns.map(c => <th key={c} className="px-2 py-1 text-left font-semibold whitespace-nowrap border-b">{c}</th>)}</tr></thead>
          <tbody>{p.rows.map((r, i) => <tr key={i} className="border-t border-gray-100">{r.map((v, k) => <td key={k} className="px-2 py-0.5 whitespace-nowrap">{v == null ? '' : String(v)}</td>)}</tr>)}</tbody>
        </table>
      </div>
    </div>
  );
}
