/* Custom Report Builder - Catalogue (datasets offered in the wizard) and Key map (how datasets join).
 * Admin only (custom_report:admin). Verify reads the data: a dataset's key = one row per key?
 * a relationship's cardinality (many-to-one is a safe lookup) and match rate. */
import React, { useEffect, useMemo, useState } from 'react';
import { Plus, Loader2, Search, ShieldCheck, Pencil, X, Save, KeyRound } from 'lucide-react';
import toast from 'react-hot-toast';
import { crDatasets, crColumns, crObjects, crObjectCols, crAddDataset, crEditDataset, crVerifyDataset, crRelationships, crAddRel, crEditRel,
  crVerifyRel } from '../../services/customReportApi';
import { apiError } from '../../lib/apiError';
import { pageCan, pageDenyTitle } from '../../services/permGate';
import { inp, lbl, btn, primary } from './ui';

const ts = (v) => (v ? String(v).replace('T', ' ').slice(0, 16) : '');
const pct = (v) => (v == null ? '' : `${(Number(v) * 100).toFixed(1)}%`);
const th = 'px-2 py-1 text-left text-[10px] font-semibold uppercase tracking-wide text-gray-500 whitespace-nowrap';
const td = 'px-2 py-1 text-[11px] align-top';

function Drawer({ title, onClose, children }) {
  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/30" onMouseDown={e => e.target === e.currentTarget && onClose()}>
      <div className="w-full max-w-[760px] h-full overflow-y-auto bg-white dark:bg-slate-900 shadow-2xl">
        <div className="sticky top-0 flex items-center px-4 py-2 border-b border-gray-200 bg-white dark:bg-slate-900">
          <h2 className="text-[13px] font-bold uppercase tracking-wide">{title}</h2>
          <button onClick={onClose} className="ml-auto p-1 rounded hover:bg-gray-100"><X className="w-4 h-4" /></button>
        </div>
        <div className="p-4 space-y-3">{children}</div>
      </div>
    </div>
  );
}

// ── datasets ───────────────────────────────────────────────────────────────────────────────────────
export function CatalogTab() {
  const [rows, setRows] = useState(null);
  const [edit, setEdit] = useState(null);         // 'new' | dataset
  const [busy, setBusy] = useState(null);
  const admin = pageCan('admin');
  const load = () => crDatasets(true).then(r => setRows(r.data.datasets)).catch(e => toast.error(apiError(e, 'Catalogue')));
  useEffect(() => { load(); }, []);

  async function verify(d) {
    setBusy(d.DATASET_ID);
    try { const { data } = await crVerifyDataset(d.DATASET_ID); toast[data.unique ? 'success' : 'error'](`${d.LABEL}: ${data.note}`, { duration: 8000 }); load(); }
    catch (e) { toast.error(apiError(e, 'Verify')); } finally { setBusy(null); }
  }

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <span className="text-[11px] text-gray-600">Reports are built on the two <b>masters</b> (group Masters: Store Master on ST_CD, Product Master on ARTICLE_NUMBER) - a dataset that carries their key is linked to them automatically when saved. Only these datasets are offered in the wizard. <b>Key columns</b> = the grain (one row per key); Verify checks it on the data.</span>
        <button onClick={() => setEdit('new')} disabled={!admin} title={admin ? '' : pageDenyTitle('admin')} className={`${primary} ml-auto`}><Plus className="w-3.5 h-3.5" />Add dataset</button>
      </div>
      <div className="bg-white dark:bg-slate-900 rounded border border-gray-200 dark:border-slate-700 overflow-auto">
        <table className="w-full">
          <thead className="bg-gray-50 dark:bg-slate-800"><tr>{['Dataset', 'Object', 'Key (grain)', 'Verified', 'Flags', ''].map(h => <th key={h} className={th}>{h}</th>)}</tr></thead>
          <tbody>
            {!rows && <tr><td colSpan={6} className="p-4 text-center"><Loader2 className="w-4 h-4 animate-spin inline" /></td></tr>}
            {rows?.length === 0 && <tr><td colSpan={6} className="p-4 text-center text-[11px] text-gray-400">No datasets yet. Add the masters and the views people combine (store master, product master, builder views).</td></tr>}
            {rows?.map(d => (
              <tr key={d.DATASET_ID} className={`border-t border-gray-100 dark:border-slate-800 ${d.IS_ACTIVE ? '' : 'opacity-50'}`}>
                <td className={td}><div className="font-semibold">{d.LABEL}</div><div className="text-[10px] text-gray-500">{d.GROUP_NAME}</div></td>
                <td className={`${td} font-mono text-[10px]`}>{d.OBJ_SCHEMA}.{d.OBJ_NAME}</td>
                <td className={td}>{d.KEY_COLUMNS || <span className="text-gray-400">not declared</span>}</td>
                <td className={td}>{d.VERIFIED_ON ? <span className={d.KEY_UNIQUE ? 'text-emerald-700' : 'text-red-700'} title={d.VERIFY_NOTE}>{d.KEY_UNIQUE ? 'unique' : 'NOT unique'} · {ts(d.VERIFIED_ON)}</span> : <span className="text-gray-400">no</span>}</td>
                <td className={td}>{d.HEAVY && <span className="px-1 rounded bg-amber-100 text-amber-800 text-[9px] font-semibold">heavy</span>} {!d.IS_ACTIVE && <span className="text-[10px]">inactive</span>}</td>
                <td className={`${td} whitespace-nowrap text-right`}>
                  <button onClick={() => verify(d)} disabled={!admin || !d.KEY_COLUMNS || busy} className={btn} title="Count rows per key on the data">
                    {busy === d.DATASET_ID ? <Loader2 className="w-3 h-3 animate-spin" /> : <ShieldCheck className="w-3 h-3" />}Verify</button>
                  <button onClick={() => setEdit(d)} disabled={!admin} className={`${btn} ml-1`}><Pencil className="w-3 h-3" />Edit</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {edit && <DatasetForm d={edit === 'new' ? null : edit} onClose={() => setEdit(null)} onSaved={() => { setEdit(null); load(); }} />}
    </div>
  );
}

function DatasetForm({ d, onClose, onSaved }) {
  const [f, setF] = useState(d ? { ...d } : { LABEL: '', GROUP_NAME: '', DESCRIPTION: '', OBJ_DATABASE: 'V2RETAIL', OBJ_SCHEMA: '', OBJ_NAME: '', KEY_COLUMNS: '', HEAVY: false, IS_ACTIVE: true });
  const [q, setQ] = useState('');
  const [found, setFound] = useState(null);
  const [cols, setCols] = useState(null);
  const [busy, setBusy] = useState(false);
  const set = (p) => setF(x => ({ ...x, ...p }));
  const keys = String(f.KEY_COLUMNS || '').split(',').map(s => s.trim()).filter(Boolean);

  useEffect(() => { if (d) crColumns(d.DATASET_ID).then(r => setCols(r.data.columns)).catch(() => setCols([])); }, [d]);
  async function search() {
    try { const { data } = await crObjects(q); setFound(data.objects); } catch (e) { toast.error(apiError(e, 'Search')); }
  }
  async function choose(o) {
    set({ OBJ_SCHEMA: o.TABLE_SCHEMA, OBJ_NAME: o.TABLE_NAME, LABEL: f.LABEL || o.TABLE_NAME, KEY_COLUMNS: '' });
    setFound(null); setCols(null);
    try { const { data } = await crObjectCols(o.TABLE_SCHEMA, o.TABLE_NAME); setCols(data.columns); }
    catch (e) { toast.error(apiError(e, 'Columns')); setCols([]); }
  }
  async function save() {
    setBusy(true);
    try {
      const { data } = d ? await crEditDataset(d.DATASET_ID, f) : await crAddDataset(f);
      toast.success(data.linked?.length ? `Saved - linked to the masters: ${data.linked.join('; ')}` : 'Saved', { duration: data.linked?.length ? 9000 : 3000 });
      onSaved();
    } catch (e) { toast.error(apiError(e, 'Save')); } finally { setBusy(false); }
  }
  const flipKey = (n) => set({ KEY_COLUMNS: (keys.includes(n) ? keys.filter(k => k !== n) : [...keys, n]).join(', ') });

  return (
    <Drawer title={d ? `Dataset · ${d.LABEL}` : 'Add dataset'} onClose={onClose}>
      {!d && (
        <div className="space-y-1">
          <span className={lbl}>Find the table or view</span>
          <div className="flex gap-2">
            <input className={inp} value={q} onChange={e => setQ(e.target.value)} onKeyDown={e => e.key === 'Enter' && search()} placeholder="part of the name, e.g. STORE_MASTER" />
            <button onClick={search} className={btn}><Search className="w-3.5 h-3.5" />Search</button>
          </div>
          {found && (
            <div className="max-h-56 overflow-y-auto border rounded">
              {found.map(o => (
                <button key={`${o.TABLE_SCHEMA}.${o.TABLE_NAME}`} onClick={() => choose(o)} className="w-full text-left px-2 py-1 text-[11px] border-t hover:bg-sky-50 flex gap-2">
                  <span className="font-mono">{o.TABLE_SCHEMA}.{o.TABLE_NAME}</span>
                  <span className="ml-auto text-gray-500">{o.TABLE_TYPE === 'VIEW' ? 'view' : `table · ${Number(o.ROW_COUNT || 0).toLocaleString('en-IN')} rows`} · {ts(o.LAST_ALTERED)}</span>
                </button>
              ))}
              {!found.length && <div className="p-2 text-[11px] text-gray-400">Nothing found.</div>}
            </div>
          )}
        </div>
      )}
      <div className="grid grid-cols-2 gap-3">
        <label><span className={lbl}>Object</span><input className={inp} value={f.OBJ_SCHEMA ? `${f.OBJ_SCHEMA}.${f.OBJ_NAME}` : ''} disabled /></label>
        <label><span className={lbl}>Label (shown in the wizard)</span><input className={inp} value={f.LABEL} maxLength={120} onChange={e => set({ LABEL: e.target.value })} /></label>
        <label><span className={lbl}>Group</span><input className={inp} value={f.GROUP_NAME || ''} maxLength={60} onChange={e => set({ GROUP_NAME: e.target.value })} placeholder="e.g. Masters, Sale, Stock" list="cr-groups" />
          <datalist id="cr-groups"><option value="Masters" /><option value="Sale" /><option value="Stock" /><option value="Day Wise Trend" /></datalist></label>
        <div className="flex items-end gap-4 text-[12px] pb-1">
          <label className="flex items-center gap-1"><input type="checkbox" checked={!!f.HEAVY} onChange={e => set({ HEAVY: e.target.checked })} />heavy (filter required)</label>
          <label className="flex items-center gap-1"><input type="checkbox" checked={!!f.IS_ACTIVE} onChange={e => set({ IS_ACTIVE: e.target.checked })} />active</label>
        </div>
        <label className="col-span-2"><span className={lbl}>Description</span><input className={inp} value={f.DESCRIPTION || ''} maxLength={1000} onChange={e => set({ DESCRIPTION: e.target.value })} /></label>
        <label className="col-span-2"><span className={lbl}>Key columns (grain) - comma separated, or tick below</span>
          <input className={inp} value={f.KEY_COLUMNS || ''} onChange={e => set({ KEY_COLUMNS: e.target.value.toUpperCase() })} placeholder="e.g. ST_CD  or  ST_CD, MAJ_CAT" /></label>
      </div>
      {cols?.length > 0 && (
        <div className="max-h-64 overflow-y-auto border rounded p-2 grid grid-cols-3 gap-1">
          {cols.map(c => (
            <label key={c.name} className="flex items-center gap-1 text-[11px]"><input type="checkbox" checked={keys.includes(c.name)} onChange={() => flipKey(c.name)} />
              <span className="font-mono truncate">{c.name}</span><span className="text-[9px] text-gray-400">{c.family}</span></label>
          ))}
        </div>
      )}
      {!d && f.OBJ_NAME && <div className="text-[10px] text-gray-500">The key columns are checked against the object when you save; Verify then counts rows per key.</div>}
      <button onClick={save} disabled={busy || !f.OBJ_NAME || !f.LABEL} className={primary}>{busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}Save</button>
    </Drawer>
  );
}

// ── key map ────────────────────────────────────────────────────────────────────────────────────────
export function KeyMapTab() {
  const [rows, setRows] = useState(null);
  const [edit, setEdit] = useState(null);
  const [busy, setBusy] = useState(null);
  const admin = pageCan('admin');
  const load = () => crRelationships(true).then(r => setRows(r.data.relationships)).catch(e => toast.error(apiError(e, 'Key map')));
  useEffect(() => { load(); }, []);

  async function verify(r) {
    setBusy(r.REL_ID);
    try { const { data } = await crVerifyRel(r.REL_ID); toast.success(data.note, { duration: 8000 }); load(); }
    catch (e) { toast.error(apiError(e, 'Verify')); } finally { setBusy(null); }
  }
  const cardTone = (c) => (c === 'MANY_TO_ONE' || c === 'ONE_TO_ONE' ? 'text-emerald-700' : c ? 'text-amber-700' : 'text-gray-400');

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <span className="text-[11px] text-gray-600">How datasets join. The wizard suggests these keys first. <b>Many to one</b> (or one to one) is a safe lookup; other kinds repeat rows.</span>
        <button onClick={() => setEdit('new')} disabled={!admin} title={admin ? '' : pageDenyTitle('admin')} className={`${primary} ml-auto`}><Plus className="w-3.5 h-3.5" />Add relationship</button>
      </div>
      <div className="bg-white dark:bg-slate-900 rounded border border-gray-200 dark:border-slate-700 overflow-auto">
        <table className="w-full">
          <thead className="bg-gray-50 dark:bg-slate-800"><tr>{['From', 'Key mapping', 'To', 'Kind', 'Match', 'Verified', ''].map(h => <th key={h} className={th}>{h}</th>)}</tr></thead>
          <tbody>
            {!rows && <tr><td colSpan={7} className="p-4 text-center"><Loader2 className="w-4 h-4 animate-spin inline" /></td></tr>}
            {rows?.length === 0 && <tr><td colSpan={7} className="p-4 text-center text-[11px] text-gray-400">No relationships yet.</td></tr>}
            {rows?.map(r => {
              const L = r.LEFT_COLUMNS.split(',').map(s => s.trim()); const R = r.RIGHT_COLUMNS.split(',').map(s => s.trim());
              return (
                <tr key={r.REL_ID} className={`border-t border-gray-100 dark:border-slate-800 ${r.IS_ACTIVE ? '' : 'opacity-50'}`}>
                  <td className={`${td} font-semibold`}>{r.LEFT_LABEL}</td>
                  <td className={`${td} font-mono text-[10px]`}>{L.map((l, i) => <div key={i}><KeyRound className="w-3 h-3 inline text-gray-400" /> {l} = {R[i]}</div>)}</td>
                  <td className={`${td} font-semibold`}>{r.RIGHT_LABEL}</td>
                  <td className={`${td} ${cardTone(r.CARDINALITY)}`}>{r.CARDINALITY ? r.CARDINALITY.replaceAll('_', ' ').toLowerCase() : 'not verified'}</td>
                  <td className={td}>{pct(r.MATCH_RATE)}</td>
                  <td className={td} title={r.VERIFY_NOTE || ''}>{ts(r.VERIFIED_ON)}</td>
                  <td className={`${td} whitespace-nowrap text-right`}>
                    <button onClick={() => verify(r)} disabled={!admin || busy} className={btn}>{busy === r.REL_ID ? <Loader2 className="w-3 h-3 animate-spin" /> : <ShieldCheck className="w-3 h-3" />}Verify</button>
                    <button onClick={() => setEdit(r)} disabled={!admin} className={`${btn} ml-1`}><Pencil className="w-3 h-3" />Edit</button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {edit && <RelForm r={edit === 'new' ? null : edit} onClose={() => setEdit(null)} onSaved={() => { setEdit(null); load(); }} />}
    </div>
  );
}

function RelForm({ r, onClose, onSaved }) {
  const [ds, setDs] = useState([]);
  const [left, setLeft] = useState(r?.LEFT_DATASET_ID || '');
  const [right, setRight] = useState(r?.RIGHT_DATASET_ID || '');
  const [pairs, setPairs] = useState(r ? r.LEFT_COLUMNS.split(',').map((l, i) => [l.trim(), r.RIGHT_COLUMNS.split(',')[i].trim()]) : [['', '']]);
  const [note, setNote] = useState(r?.NOTE || '');
  const [active, setActive] = useState(r ? !!r.IS_ACTIVE : true);
  const [cols, setCols] = useState({});
  const [busy, setBusy] = useState(false);
  useEffect(() => { crDatasets().then(x => setDs(x.data.datasets)).catch(() => {}); }, []);
  useEffect(() => {
    [left, right].filter(Boolean).forEach(id => { if (!cols[id]) crColumns(id).then(x => setCols(c => ({ ...c, [id]: x.data.columns }))).catch(() => {}); });
  }, [left, right]); // eslint-disable-line react-hooks/exhaustive-deps
  const fam = (id, n) => (cols[id] || []).find(c => c.name === n)?.family;
  const same = useMemo(() => {
    const a = cols[left] || []; const b = new Map((cols[right] || []).map(c => [c.name, c.family]));
    return a.filter(c => b.get(c.name) === c.family).map(c => c.name);
  }, [cols, left, right]);

  async function save() {
    setBusy(true);
    const body = { LEFT_DATASET_ID: Number(left), RIGHT_DATASET_ID: Number(right), LEFT_COLUMNS: pairs.map(p => p[0]).join(', '),
      RIGHT_COLUMNS: pairs.map(p => p[1]).join(', '), NOTE: note, IS_ACTIVE: active };
    try { r ? await crEditRel(r.REL_ID, body) : await crAddRel(body); toast.success('Saved - run Verify to measure it'); onSaved(); }
    catch (e) { toast.error(apiError(e, 'Save')); } finally { setBusy(false); }
  }

  const dsSelect = (v, set) => (
    <select className={inp} value={v} onChange={e => set(e.target.value)}>
      <option value="">- dataset -</option>{ds.map(d => <option key={d.DATASET_ID} value={d.DATASET_ID}>{d.LABEL}</option>)}</select>
  );
  return (
    <Drawer title={r ? 'Edit relationship' : 'Add relationship'} onClose={onClose}>
      <div className="grid grid-cols-2 gap-3">
        <label><span className={lbl}>From (many side, e.g. a sale / trend)</span>{dsSelect(left, setLeft)}</label>
        <label><span className={lbl}>To (lookup, e.g. a master)</span>{dsSelect(right, setRight)}</label>
      </div>
      {left && right && same.length > 0 && <div className="text-[10px] text-gray-500">Same name and type on both: {same.slice(0, 12).join(', ')}{same.length > 12 ? ' …' : ''}</div>}
      <div className="space-y-1">
        <span className={lbl}>Key mapping (pairs, all must match)</span>
        {pairs.map((p, i) => {
          const bad = fam(left, p[0]) && fam(right, p[1]) && fam(left, p[0]) !== fam(right, p[1]);
          return (
            <div key={i} className="flex items-center gap-2">
              <select className={inp} value={p[0]} onChange={e => setPairs(x => x.map((y, k) => (k === i ? [e.target.value, y[1]] : y)))}>
                <option value="">-</option>{(cols[left] || []).map(c => <option key={c.name} value={c.name}>{c.name} ({c.family})</option>)}</select>
              <span className="font-bold">=</span>
              <select className={inp} value={p[1]} onChange={e => setPairs(x => x.map((y, k) => (k === i ? [y[0], e.target.value] : y)))}>
                <option value="">-</option>{(cols[right] || []).map(c => <option key={c.name} value={c.name}>{c.name} ({c.family})</option>)}</select>
              {bad && <span className="text-[10px] text-red-700 whitespace-nowrap">types differ</span>}
              <button onClick={() => setPairs(x => x.filter((_, k) => k !== i))} className="p-0.5 text-gray-500"><X className="w-3.5 h-3.5" /></button>
            </div>
          );
        })}
        <button onClick={() => setPairs(x => [...x, ['', '']])} className="text-[11px] text-sky-700 inline-flex items-center gap-1"><Plus className="w-3 h-3" />key column</button>
      </div>
      <label className="block"><span className={lbl}>Note</span><input className={inp} value={note} maxLength={500} onChange={e => setNote(e.target.value)} /></label>
      <label className="flex items-center gap-1 text-[12px]"><input type="checkbox" checked={active} onChange={e => setActive(e.target.checked)} />active</label>
      <button onClick={save} disabled={busy || !left || !right || pairs.some(p => !p[0] || !p[1])} className={primary}>
        {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}Save</button>
    </Drawer>
  );
}
