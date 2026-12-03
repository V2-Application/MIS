import React, { useState, useEffect, useRef } from 'react';
import { Loader2, X, Play, Trash2, Database, AlertTriangle, CheckCircle2, History } from 'lucide-react';
import toast from 'react-hot-toast';
import { previewScmCustom, saveScmCustom, getScmCustom, deleteScmCustom } from '../services/api';
import { pageCan, pageDenyTitle } from '../services/permGate';
import ConfigActionBar from './ConfigActionBar';

/* SCM REPORT — "ADD VIEW" EDITOR.

   Add a Snowflake view to the SCM Report, or ALTER one added earlier, without a db-script. The
   engine (ml-engine sf_scm.py /custom) does the real work; this is the form over it.

   TWO WAYS IN:
     Write SQL      paste a SELECT, or a whole CREATE [OR REPLACE] VIEW ... AS SELECT file - the
                    SCM team's files arrive that way. Save creates / alters V2RETAIL.SILVER.<name>.
     Existing view  a view already in SILVER, registered as it stands; nothing is created.

   VALIDATE BEFORE SAVE, and a stale validation blocks Save. The column grid (tick-list / search /
   totals / default) and the anchor pickers are built from what the query REALLY returns, so the
   SQL has to be run first - and re-run after any edit to it, or the grid would describe a query
   that is no longer the one being saved. The engine re-checks everything anyway.

   EDITING loads the view's LIVE DDL (GET_DDL), so a view someone altered in Snowsight is edited as
   it stands now, not as this editor last saved it. */

const blank = {
  label: '', view: '', tcode: '', note: '', sql: '', mode: 'sql',
  anchor: { kind: 'none', col: '', days: 30 },
  filterCols: [], searchCols: [], measures: [], defaultCols: [],
  sortCol: '', sortDir: 'asc', replace: false,
};

const snap = (f) => JSON.stringify(f);

/* A 403 from planning-service says only "Insufficient permissions"; name the right that is missing
   and what grants it, since that is the one thing the reader can act on. */
const errMsg = (e) => (e.response?.status === 403
  ? 'You need the SCM Report "manage" right (sfwg_mis_scm:manage) to add or edit views. An admin '
    + 'can tick it in Role Management; if it was just granted, sign out and back in.'
  : String(e.response?.data?.detail || e.response?.data?.error || e.message));

const TYPE_TONE = {
  DATE: 'text-sky-600', TEXT: 'text-gray-500', FIXED: 'text-teal-600', REAL: 'text-teal-600',
};

export default function ScmViewEditor({ slug, onClose, onSaved, onDeleted }) {
  const [form, setForm] = useState(blank);
  const [saved, setSaved] = useState(snap(blank));
  const [loading, setLoading] = useState(!!slug);
  const [origin, setOrigin] = useState(null);
  const [history, setHistory] = useState([]);
  const [sqlSource, setSqlSource] = useState(null);
  const [preview, setPreview] = useState(null);
  const [previewedSql, setPreviewedSql] = useState(null);   // the SQL `preview` describes
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirmDel, setConfirmDel] = useState(false);
  const [dropView, setDropView] = useState(true);
  const [err, setErr] = useState('');
  const first = useRef(true);

  const set = (patch) => setForm(f => ({ ...f, ...patch }));
  const dirty = snap(form) !== saved;
  const srcKey = form.mode === 'sql' ? `sql:${form.sql}` : `view:${form.view}`;
  const stale = !preview || previewedSql !== srcKey;

  // Leaving with unsaved edits asks first - the rule every config page here follows.
  useEffect(() => {
    if (!dirty) return undefined;
    const h = (e) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  }, [dirty]);

  const runPreview = async (f = form) => {
    setBusy(true); setErr('');
    try {
      const body = f.mode === 'sql' ? { sql: f.sql } : { view: f.view };
      const { data } = await previewScmCustom(body);
      setPreview(data);
      setPreviewedSql(f.mode === 'sql' ? `sql:${f.sql}` : `view:${f.view}`);
      return data;
    } catch (e) {
      const m = errMsg(e);
      setErr(String(m)); setPreview(null);
      return null;
    } finally { setBusy(false); }
  };

  // Editing: load the definition + live SQL, then validate straight away so the grid is populated.
  useEffect(() => {
    if (!slug) return;
    (async () => {
      try {
        const { data } = await getScmCustom(slug);
        const d = data.definition || {};
        const [sc, sd] = (() => {
          const o = (d.order || [])[0] || '';
          const i = o.lastIndexOf(' ');
          const t = i > 0 ? o.slice(i + 1).toUpperCase() : '';
          return t === 'DESC' || t === 'ASC' ? [o.slice(0, i), t.toLowerCase()] : [o, 'asc'];
        })();
        const f = {
          ...blank, label: d.label || '', view: data.view || '', tcode: d.tcode || '',
          note: d.note || '', sql: data.sql || '', mode: data.sql ? 'sql' : 'view',
          anchor: { kind: d.anchor?.kind || 'none', col: d.anchor?.col || '', days: d.anchor?.days || 30 },
          filterCols: d.filterCols || [], searchCols: d.searchCols || [],
          measures: d.measures || [], defaultCols: d.defaultCols || [],
          sortCol: sc, sortDir: sd,
        };
        setForm(f); setSaved(snap(f));
        setOrigin(data.origin); setHistory(data.history || []); setSqlSource(data.sqlSource);
        if (data.ddlError) setErr(`Could not read the view's live SQL: ${data.ddlError}`);
        await runPreview(f);
      } catch (e) {
        toast.error(errMsg(e));
        onClose();
      } finally { setLoading(false); }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slug]);

  // A NEW report adopts the preview's suggestions the first time only - after that the picks are
  // the user's, and re-validating must not throw them away.
  useEffect(() => {
    if (!preview || slug || !first.current) return;
    first.current = false;
    const s = preview.suggest || {};
    set({
      view: form.view || preview.view || '',
      anchor: { kind: s.anchor?.kind || 'none', col: s.anchor?.col || '', days: s.anchor?.days || 30 },
      filterCols: s.filterCols || [], measures: s.measures || [], searchCols: s.searchCols || [],
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preview]);

  const cols = preview?.columns || [];
  const colNames = cols.map(c => c.name);
  const dateCols = cols.filter(c => /^(DATE|TIMESTAMP)/.test(c.type)).map(c => c.name);
  const runCols = cols.filter(c => c.type === 'TEXT' || c.type === 'FIXED').map(c => c.name);

  // The view already exists and is not ours - the save needs an explicit "replace".
  const needsReplace = form.mode === 'sql' && preview?.exists === 'VIEW'
    && !(slug && (form.view || preview.view || '').toUpperCase() === (JSON.parse(saved).view || '').toUpperCase());

  const toggle = (key, c) => set({ [key]: form[key].includes(c) ? form[key].filter(x => x !== c) : [...form[key], c] });

  const doSave = async () => {
    if (!form.label.trim()) { toast.error('Give the report a name'); return; }
    if (stale) { toast.error('Validate the SQL first — the column grid must describe what is being saved'); return; }
    if (needsReplace && !form.replace) { toast.error('That view already exists — tick "replace the existing view" to overwrite it'); return; }
    setSaving(true); setErr('');
    try {
      const { data } = await saveScmCustom({
        slug: slug || null, label: form.label, view: form.view || preview?.view || null,
        tcode: form.tcode || null, note: form.note || null,
        sql: form.mode === 'sql' ? form.sql : null,
        anchor: form.anchor.kind === 'none' ? { kind: 'none' }
          : { kind: form.anchor.kind, col: form.anchor.col, days: Number(form.anchor.days) || 30 },
        filterCols: form.filterCols.filter(c => colNames.includes(c)),
        searchCols: form.searchCols.filter(c => colNames.includes(c)),
        measures: form.measures.filter(c => colNames.includes(c)),
        defaultCols: form.defaultCols.filter(c => colNames.includes(c)),
        order: form.sortCol ? [`${form.sortCol}${form.sortDir === 'desc' ? ' DESC' : ''}`] : [],
        replace_existing: !!form.replace,
      });
      setSaved(snap(form));
      toast.success(`${data.action === 'create' ? 'Created' : data.action === 'alter' ? 'Altered' : 'Added'} ${data.view}`);
      onSaved(data.slug);
    } catch (e) {
      const m = errMsg(e);
      setErr(String(m)); toast.error(String(m).slice(0, 160));
    } finally { setSaving(false); }
  };

  const doDelete = async () => {
    setSaving(true);
    try {
      const { data } = await deleteScmCustom(slug, dropView);
      toast.success(data.viewDropped ? `Removed, and ${data.view} dropped` : 'Removed from the SCM Report');
      onDeleted();
    } catch (e) {
      toast.error(errMsg(e));
    } finally { setSaving(false); setConfirmDel(false); }
  };

  /* Closing with unsaved edits takes a second click - an in-page warning, not a browser dialog. */
  const [closeArmed, setCloseArmed] = useState(false);
  const close = () => {
    if (dirty && !closeArmed) {
      setCloseArmed(true);
      toast('Unsaved changes — click ✕ again to discard them', { icon: '⚠️' });
      return;
    }
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 p-4 overflow-y-auto">
      <div className="w-full max-w-6xl rounded-2xl bg-white dark:bg-gray-900 shadow-2xl border border-gray-200 dark:border-gray-700">
        <div className="flex items-center justify-between px-5 py-3 border-b border-gray-200 dark:border-gray-700">
          <h2 className="flex items-center gap-2 text-base font-bold text-gray-800 dark:text-gray-100">
            <Database size={18} className="text-teal-500" />
            {slug ? `Edit SCM view — ${form.label || slug}` : 'Add a Snowflake view to the SCM Report'}
          </h2>
          <button onClick={close} className="text-gray-400 hover:text-gray-600"><X size={18} /></button>
        </div>

        {loading ? (
          <div className="p-10 text-center text-sm text-gray-400">
            <Loader2 className="inline animate-spin mr-2" size={16} />reading the view…
          </div>
        ) : (
          <div className="p-5 space-y-4">
            <div className="grid gap-3 md:grid-cols-4">
              <label className="flex flex-col gap-1 md:col-span-2">
                <span className="text-[10px] uppercase tracking-wide text-gray-500">Report name</span>
                <input value={form.label} onChange={e => set({ label: e.target.value })}
                  placeholder="e.g. DH24 Crate Ageing"
                  className="text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 bg-white dark:bg-gray-800" />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-[10px] uppercase tracking-wide text-gray-500">View name (in V2RETAIL.SILVER)</span>
                <input value={form.view} onChange={e => set({ view: e.target.value.toUpperCase() })}
                  placeholder={preview?.view || 'V_MY_REPORT'}
                  className="text-sm font-mono border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 bg-white dark:bg-gray-800" />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-[10px] uppercase tracking-wide text-gray-500">SAP tcode (optional)</span>
                <input value={form.tcode} onChange={e => set({ tcode: e.target.value })}
                  className="text-sm font-mono border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 bg-white dark:bg-gray-800" />
              </label>
              <label className="flex flex-col gap-1 md:col-span-4">
                <span className="text-[10px] uppercase tracking-wide text-gray-500">
                  Note — printed above the grid (caveats a reader must know)
                </span>
                <textarea value={form.note} onChange={e => set({ note: e.target.value })} rows={2}
                  className="text-xs border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 bg-white dark:bg-gray-800" />
              </label>
            </div>

            <div className="flex items-center gap-4 text-xs">
              {[['sql', 'Write SQL (create / alter the view)'], ['view', 'Add an existing SILVER view as it is']].map(([k, l]) => (
                <label key={k} className="flex items-center gap-1.5">
                  <input type="radio" checked={form.mode === k} onChange={() => set({ mode: k })} className="accent-teal-500" />
                  {l}
                </label>
              ))}
              {sqlSource && form.mode === 'sql' && (
                <span className="text-[11px] text-gray-400">
                  {sqlSource === 'live' ? 'SQL read live from the view (GET_DDL)' : 'SQL as last saved here'}
                </span>
              )}
            </div>

            {form.mode === 'sql' ? (
              <textarea value={form.sql} onChange={e => set({ sql: e.target.value })} rows={14} spellCheck={false}
                placeholder={'SELECT ... FROM V2RETAIL.BRONZE....\n\n— or paste a whole  CREATE OR REPLACE VIEW V2RETAIL.SILVER.V_X AS SELECT ...  file'}
                className="w-full text-xs font-mono leading-relaxed border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 bg-gray-50 dark:bg-gray-950" />
            ) : (
              <p className="text-[11px] text-gray-500">
                Type the view's name above and Validate. Nothing is created or altered — the view is added to the SCM
                Report exactly as it stands in SILVER, and is never dropped by the app.
              </p>
            )}

            <div className="flex flex-wrap items-center gap-3">
              <button onClick={() => runPreview()} disabled={busy || (form.mode === 'sql' ? !form.sql.trim() : !form.view.trim())}
                className="inline-flex items-center gap-1.5 rounded-lg bg-teal-600 px-3 py-2 text-xs font-semibold text-white hover:bg-teal-700 disabled:opacity-50">
                {busy ? <Loader2 size={13} className="animate-spin" /> : <Play size={13} />} Validate &amp; preview
              </button>
              {preview && !stale && (
                <span className="flex items-center gap-1 text-[11px] text-emerald-600">
                  <CheckCircle2 size={12} /> {cols.length} columns ·{' '}
                  {preview.capped ? '200,000+ rows' : `${preview.sampled.toLocaleString('en-IN')} rows`}
                  {preview.view ? <> · <span className="font-mono">{preview.view}</span></> : ''}
                  {preview.exists ? ` · already exists (${preview.exists.toLowerCase()})` : ' · new view'}
                </span>
              )}
              {preview && stale && (
                <span className="text-[11px] text-amber-600">The SQL changed since it was validated — validate again before saving.</span>
              )}
            </div>

            {err && (
              <div className="flex items-start gap-2 rounded-lg border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-900/20 px-3 py-2">
                <AlertTriangle size={14} className="text-rose-500 shrink-0 mt-0.5" />
                <pre className="text-[11px] whitespace-pre-wrap text-rose-700 dark:text-rose-300 font-mono">{err}</pre>
              </div>
            )}

            {needsReplace && (
              <label className="flex items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 dark:bg-amber-900/20 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
                <input type="checkbox" checked={form.replace} onChange={e => set({ replace: e.target.checked })} className="accent-amber-500" />
                <span>
                  <span className="font-mono">{preview.view || form.view}</span> already exists in SILVER and was not made by this
                  editor. Tick to <span className="font-semibold">replace the existing view</span> with this SQL.
                </span>
              </label>
            )}

            {preview && (
              <>
                <div className="grid gap-3 md:grid-cols-4 rounded-xl border border-gray-200 dark:border-gray-700 p-3">
                  <label className="flex flex-col gap-1">
                    <span className="text-[10px] uppercase tracking-wide text-gray-500">Anchor</span>
                    <select value={form.anchor.kind}
                      onChange={e => set({ anchor: { ...form.anchor, kind: e.target.value,
                        col: e.target.value === 'date' ? (dateCols[0] || '') : e.target.value === 'run' ? (runCols[0] || '') : '' } })}
                      className="text-xs border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 bg-white dark:bg-gray-800">
                      <option value="none">None — the current position</option>
                      <option value="date" disabled={!dateCols.length}>Date range on a column</option>
                      <option value="run">One run at a time (YYYYMMDD)</option>
                    </select>
                  </label>
                  {form.anchor.kind !== 'none' && (
                    <label className="flex flex-col gap-1">
                      <span className="text-[10px] uppercase tracking-wide text-gray-500">Anchor column</span>
                      <select value={form.anchor.col} onChange={e => set({ anchor: { ...form.anchor, col: e.target.value } })}
                        className="text-xs border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 bg-white dark:bg-gray-800">
                        {(form.anchor.kind === 'date' ? dateCols : runCols).map(c => <option key={c} value={c}>{c}</option>)}
                      </select>
                    </label>
                  )}
                  {form.anchor.kind === 'date' && (
                    <label className="flex flex-col gap-1">
                      <span className="text-[10px] uppercase tracking-wide text-gray-500">Default window (days, ending at the latest date)</span>
                      <input type="number" min={1} max={3650} value={form.anchor.days}
                        onChange={e => set({ anchor: { ...form.anchor, days: e.target.value } })}
                        className="text-xs border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 bg-white dark:bg-gray-800" />
                    </label>
                  )}
                  <label className="flex flex-col gap-1">
                    <span className="text-[10px] uppercase tracking-wide text-gray-500">Default sort</span>
                    <div className="flex gap-1">
                      <select value={form.sortCol} onChange={e => set({ sortCol: e.target.value })}
                        className="flex-1 text-xs border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 bg-white dark:bg-gray-800">
                        <option value="">— none —</option>
                        {colNames.map(c => <option key={c} value={c}>{c}</option>)}
                      </select>
                      <select value={form.sortDir} onChange={e => set({ sortDir: e.target.value })}
                        className="text-xs border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 bg-white dark:bg-gray-800">
                        <option value="asc">asc</option><option value="desc">desc</option>
                      </select>
                    </div>
                  </label>
                </div>

                <div className="rounded-xl border border-gray-200 dark:border-gray-700 overflow-hidden">
                  <div className="px-3 py-2 text-[11px] text-gray-500 border-b border-gray-200 dark:border-gray-700">
                    <span className="font-semibold">Columns.</span> Tick-list = a filter AND a split for dumps (keep to low-cardinality
                    columns); Search = matched by the search box; Total = summed in the totals strip (additive quantities only —
                    never a %, a rate or an ageing); Default = shown when the grid opens (none ticked = all).
                    "distinct" is counted over the first 200,000 rows.
                  </div>
                  <div className="overflow-auto" style={{ maxHeight: '38vh' }}>
                    <table className="min-w-full text-xs">
                      <thead className="sticky top-0 bg-gray-50 dark:bg-gray-800">
                        <tr className="text-left text-gray-600 dark:text-gray-300">
                          <th className="px-2 py-1.5">Column</th><th className="px-2 py-1.5">Type</th>
                          <th className="px-2 py-1.5 text-right">distinct</th>
                          {[['filterCols', 'Tick-list'], ['searchCols', 'Search'], ['measures', 'Total'], ['defaultCols', 'Default']].map(([k, l]) => (
                            <th key={k} className="px-2 py-1.5 text-center">{l}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {cols.map(c => (
                          <tr key={c.name} className="border-t border-gray-100 dark:border-gray-800">
                            <td className="px-2 py-1 font-mono">{c.name}</td>
                            <td className={`px-2 py-1 font-mono text-[10px] ${TYPE_TONE[c.type] || 'text-gray-400'}`}>{c.type}</td>
                            <td className={`px-2 py-1 text-right tabular-nums ${c.distinct > 150 ? 'text-gray-400' : ''}`}>
                              {c.distinct == null ? '—' : c.distinct.toLocaleString('en-IN')}
                            </td>
                            {['filterCols', 'searchCols', 'measures', 'defaultCols'].map(k => (
                              <td key={k} className="px-2 py-1 text-center">
                                <input type="checkbox" checked={form[k].includes(c.name)} onChange={() => toggle(k, c.name)}
                                  disabled={k === 'measures' && !(c.type === 'FIXED' || c.type === 'REAL')}
                                  className="accent-teal-500" />
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>

                {preview.rows?.length > 0 && (
                  <details className="rounded-xl border border-gray-200 dark:border-gray-700">
                    <summary className="px-3 py-2 text-[11px] text-gray-500 cursor-pointer">
                      Sample — first {preview.rows.length} rows
                    </summary>
                    <div className="overflow-auto" style={{ maxHeight: '30vh' }}>
                      <table className="min-w-full text-[11px]">
                        <thead className="sticky top-0 bg-gray-50 dark:bg-gray-800">
                          <tr>{colNames.map(c => <th key={c} className="px-2 py-1 text-left whitespace-nowrap">{c}</th>)}</tr>
                        </thead>
                        <tbody>
                          {preview.rows.map((r, i) => (
                            <tr key={i} className="border-t border-gray-100 dark:border-gray-800">
                              {r.map((v, j) => <td key={j} className="px-2 py-0.5 whitespace-nowrap">{v === '' || v == null ? '—' : String(v)}</td>)}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </details>
                )}
              </>
            )}

            {history.length > 0 && (
              <p className="flex items-center gap-1 text-[10.5px] text-gray-400">
                <History size={11} />
                {history.slice(0, 4).map(h => `${h.action} by ${h.by} · ${String(h.at).slice(0, 16).replace('T', ' ')}`).join('  ·  ')}
              </p>
            )}

            <div className="pt-3 border-t border-gray-200 dark:border-gray-700 flex flex-wrap items-center gap-3">
              {slug && !confirmDel && (
                <button onClick={() => setConfirmDel(true)} disabled={saving || !pageCan('delete')}
                  title={pageCan('delete') ? undefined : pageDenyTitle('delete')}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-rose-300 px-3 py-1.5 text-xs font-semibold text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-900/20">
                  <Trash2 size={12} /> Delete
                </button>
              )}
              {slug && confirmDel && (
                <div className="flex flex-wrap items-center gap-2 rounded-lg border border-rose-300 bg-rose-50 dark:bg-rose-900/20 px-3 py-1.5 text-xs">
                  <span className="text-rose-700 dark:text-rose-300 font-semibold">Remove this report from the SCM Report?</span>
                  {origin === 'created' ? (
                    <label className="flex items-center gap-1 text-rose-700 dark:text-rose-300">
                      <input type="checkbox" checked={dropView} onChange={e => setDropView(e.target.checked)} className="accent-rose-500" />
                      also DROP the view <span className="font-mono">{form.view}</span>
                    </label>
                  ) : (
                    <span className="text-rose-600">(the view existed before — it is left in SILVER)</span>
                  )}
                  <button onClick={doDelete} disabled={saving || !pageCan('delete')}
                    className="rounded bg-rose-600 px-2 py-1 font-semibold text-white hover:bg-rose-700">Yes, remove</button>
                  <button onClick={() => setConfirmDel(false)} className="text-gray-500 hover:underline">cancel</button>
                </div>
              )}
              <div className="ml-auto">
                <ConfigActionBar action={slug ? 'edit' : 'manage'}
                  onReset={() => setForm(JSON.parse(saved))}
                  onSave={doSave} dirty={dirty} saving={saving}
                  disabled={busy || stale || !form.label.trim()}
                  note={form.mode === 'sql'
                    ? 'Save runs CREATE OR REPLACE VIEW in V2RETAIL.SILVER (grants kept) — only after the checks pass.'
                    : 'Save adds the existing view to the SCM Report; nothing in Snowflake changes.'} />
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
