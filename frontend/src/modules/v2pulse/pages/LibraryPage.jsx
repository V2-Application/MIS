import React, { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { BarChart3, ChevronDown, ChevronRight, Clock, Database, ExternalLink, FileWarning, Folder, FolderOpen,
         FolderPlus, Loader2, Network, Pencil, Plus, Search, Star, Trash2, X } from 'lucide-react';
import toast from 'react-hot-toast';
import { v2p, errText } from '../services/v2pulseApi';

/* The Report Library / Masters Library, laid out like V2Pulse: tree chips (Central + one per
   department), a folder tree on the left, the open folder's sub-folders and entries on the right,
   a search over every tree, and Favourites / Recent when no folder is open.

   An entry opens where it lives: a rebuilt dynamic report or master opens inside this module,
   anything else (workbook pages, SAP-fed tables, MIS workspace pages) opens on V2Pulse in a new tab.
   Admins (v2pulse:admin) also get new / rename / delete folder and add / remove entry. */
const KIND_ICON = { dashboard: BarChart3, master: Database, mis: Network, external: ExternalLink, missing: FileWarning };

function targetHref(t) {
  if (t.type === 'dashboard') return `/v2pulse/dashboards/${t.ref}`;
  if (t.type === 'master') return `/v2pulse/masters/${t.ref}`;
  if (t.type === 'mis') return `/v2pulse${t.ref}`;          // /mis/pln-explorer?rpt=..
  return null;
}

function Entry({ it, admin, onDelete, fav, onFav }) {
  const Icon = KIND_ICON[it.target.type] || ExternalLink;
  const href = targetHref(it.target);
  const body = (
    <>
      <Icon size={14} className={it.target.type === 'missing' ? 'text-gray-400' : 'text-indigo-500'} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm">{it.title}</span>
        {it.description && <span className="block truncate text-[11px] text-gray-500">{it.description}</span>}
      </span>
      {it.rows != null && <span className="text-[10px] text-gray-400 tabular-nums">{it.rows.toLocaleString('en-IN')} rows</span>}
      {it.status !== 'live' && it.status !== 'published' && <span className="rounded bg-amber-100 dark:bg-amber-900/40 text-amber-700 px-1 text-[10px]">{it.status}</span>}
      {it.target.type === 'external' && <span className="text-[10px] text-gray-400">opens V2Pulse</span>}
    </>
  );
  const cls = 'flex items-center gap-2 min-w-0 flex-1 px-2 py-1.5';
  return (
    <div className="group flex items-center rounded-lg border border-gray-200 dark:border-gray-700 hover:border-indigo-300 hover:bg-indigo-50/40 dark:hover:bg-gray-800">
      {href ? <Link to={href} className={cls}>{body}</Link>
        : it.target.type === 'external' ? <a href={it.target.ref} target="_blank" rel="noopener noreferrer" className={cls}>{body}</a>
        : <span className={`${cls} cursor-not-allowed opacity-60`} title="This entry points at nothing">{body}</span>}
      {(it.target.type === 'dashboard' || it.target.type === 'master') && (
        <button type="button" onClick={() => onFav(it)} title="Favourite" className="px-1.5">
          <Star size={13} className={fav ? 'fill-amber-400 text-amber-400' : 'text-gray-300 group-hover:text-gray-500'} />
        </button>
      )}
      {admin && <button type="button" onClick={() => onDelete(it)} title="Remove from folder" className="px-1.5 opacity-0 group-hover:opacity-100"><Trash2 size={12} className="text-gray-400 hover:text-rose-600" /></button>}
    </div>
  );
}

function FolderNode({ f, kids, depth, open, toggle, sel, pick }) {
  const children = kids.get(f.id) || [];
  const isOpen = open.has(f.id);
  return (
    <>
      <div className={`flex items-center gap-1 rounded-md pr-1 text-xs cursor-pointer ${sel === f.id ? 'bg-indigo-100 dark:bg-indigo-900/40 text-indigo-700 dark:text-indigo-300 font-semibold' : 'hover:bg-gray-100 dark:hover:bg-gray-800'}`}
        style={{ paddingLeft: 4 + depth * 12 }} onClick={() => pick(f.id)}>
        <button type="button" onClick={(e) => { e.stopPropagation(); toggle(f.id); }} className={`p-0.5 ${children.length ? '' : 'invisible'}`}>
          {isOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
        </button>
        {sel === f.id ? <FolderOpen size={12} className="text-amber-500 shrink-0" /> : <Folder size={12} className="text-amber-500 shrink-0" />}
        <span className="truncate py-1 flex-1">{f.name}</span>
        {f.total > 0 && <span className="text-[10px] text-gray-400">{f.total}</span>}
      </div>
      {isOpen && children.map(c => <FolderNode key={c.id} f={c} kids={kids} depth={depth + 1} open={open} toggle={toggle} sel={sel} pick={pick} />)}
    </>
  );
}

export default function LibraryPage({ section }) {
  const [sp, setSp] = useSearchParams();
  const nav = useNavigate();
  const [cfg, setCfg] = useState({ is_admin: false });
  const [trees, setTrees] = useState(null);
  const [tree, setTree] = useState(null);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState(new Set());
  const [q, setQ] = useState('');
  const [hits, setHits] = useState(null);
  const [favs, setFavs] = useState([]);
  const [recent, setRecent] = useState([]);
  const [adding, setAdding] = useState(false);
  const treeId = sp.get('tree') || 'central';
  const sel = sp.get('folder') || '';
  const admin = !!cfg.is_admin;
  const label = section === 'masters' ? 'Masters Library' : 'Report Library';

  useEffect(() => {
    v2p.config().then(setCfg).catch(() => {});
    v2p.favorites().then(setFavs).catch(() => {});
    v2p.recent().then(setRecent).catch(() => {});
  }, []);
  useEffect(() => { setTrees(null); v2p.trees(section).then(setTrees).catch(e => toast.error(errText(e))); }, [section]);

  const loadTree = () => {
    setLoading(true);
    return v2p.tree(section, treeId).then(t => { setTree(t); setLoading(false); }).catch(e => { setLoading(false); toast.error(errText(e)); });
  };
  useEffect(() => { setTree(null); loadTree(); }, [section, treeId]);   // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const s = q.trim();
    if (s.length < 2) { setHits(null); return undefined; }
    const t = setTimeout(() => v2p.search(s).then(r => setHits(r.filter(h => h.section === section))).catch(() => setHits([])), 300);
    return () => clearTimeout(t);
  }, [q, section]);

  // folder tree: children by parent, item totals rolled up the tree
  const { kids, byId, roots } = useMemo(() => {
    const k = new Map(), b = new Map();
    for (const f of tree?.folders || []) b.set(f.id, { ...f, total: f.item_count });
    for (const f of b.values()) { const p = f.parent_id && b.has(f.parent_id) ? f.parent_id : ''; if (!k.has(p)) k.set(p, []); k.get(p).push(f); }
    const roll = (f) => { for (const c of k.get(f.id) || []) f.total += roll(c); return f.total; };
    for (const r of k.get('') || []) roll(r);
    return { kids: k, byId: b, roots: k.get('') || [] };
  }, [tree]);
  const items = useMemo(() => (tree?.items || []).filter(i => i.folder_id === sel), [tree, sel]);
  const crumbs = useMemo(() => { const out = []; let f = byId.get(sel); while (f) { out.unshift(f); f = byId.get(f.parent_id); } return out; }, [byId, sel]);

  const pick = (id) => {
    setSp(p => { const n = new URLSearchParams(p); if (id) n.set('folder', id); else n.delete('folder'); return n; });
    setOpen(o => { const n = new Set(o); let f = byId.get(id); while (f) { n.add(f.id); f = byId.get(f.parent_id); } return n; });
  };
  const setTreeId = (t) => setSp(() => new URLSearchParams({ tree: t }));
  const toggle = (id) => setOpen(o => { const n = new Set(o); n.has(id) ? n.delete(id) : n.add(id); return n; });

  const isFav = (it) => favs.some(f => f.kind === it.target.type && f.ref === it.target.ref);
  const onFav = async (it) => {
    try {
      if (isFav(it)) await v2p.removeFavorite(it.target.type, it.target.ref);
      else await v2p.addFavorite(it.target.type, it.target.ref, it.title);
      setFavs(await v2p.favorites());
    } catch (e) { toast.error(errText(e)); }
  };

  const reload = async () => { await v2p.clearCache().catch(() => {}); await loadTree(); v2p.trees(section).then(setTrees).catch(() => {}); };
  const newFolder = async () => {
    const name = window.prompt(sel ? `New folder inside "${byId.get(sel)?.name}"` : 'New top-level folder');   // eslint-disable-line no-alert
    if (!name?.trim()) return;
    try { const r = await v2p.createFolder({ section, tree: treeId, parent_id: sel || null, name: name.trim() }); await reload(); pick(r.id); }
    catch (e) { toast.error(errText(e)); }
  };
  const renameFolder = async () => {
    const name = window.prompt('Rename folder', byId.get(sel)?.name);   // eslint-disable-line no-alert
    if (!name?.trim()) return;
    try { await v2p.renameFolder(sel, name.trim()); await reload(); } catch (e) { toast.error(errText(e)); }
  };
  const deleteFolder = async () => {
    const f = byId.get(sel);
    if (!window.confirm(`Delete "${f?.name}" with its ${f?.total || 0} entries and every sub-folder?`)) return;   // eslint-disable-line no-alert
    try { await v2p.deleteFolder(sel); pick(f?.parent_id || ''); await reload(); toast.success('Folder deleted'); } catch (e) { toast.error(errText(e)); }
  };
  const deleteItem = async (it) => {
    if (!window.confirm(`Remove "${it.title}" from this folder?`)) return;   // eslint-disable-line no-alert
    try { await v2p.deleteItem(it.id); await reload(); } catch (e) { toast.error(errText(e)); }
  };

  const openHit = (h) => {
    setQ(''); setHits(null);
    setSp(() => new URLSearchParams({ tree: h.tree, folder: h.folder_id }));
  };
  const openSaved = (x) => nav(x.kind === 'master' ? `/v2pulse/masters/${x.ref}` : `/v2pulse/dashboards/${x.ref}`);
  const mine = (list) => list.filter(x => (section === 'masters' ? x.kind === 'master' : x.kind !== 'master'));

  return (
    <div className="v2pulse-root flex flex-col gap-2 min-h-0 flex-1">
      <div className="flex flex-wrap items-center gap-3">
        <div className="min-w-0">
          <p className="text-[11px] text-gray-500">V2Pulse</p>
          <h1 className="text-lg font-semibold">{label}</h1>
        </div>
        <div className="relative ml-auto w-full sm:w-80">
          <div className="flex items-center gap-1 rounded-lg border border-gray-300 dark:border-gray-600 px-2 py-1.5">
            <Search size={13} className="text-gray-400" />
            <input value={q} onChange={e => setQ(e.target.value)} placeholder={`Search ${section === 'masters' ? 'masters' : 'reports'} and folders…`}
              className="w-full bg-transparent text-xs focus:outline-none" />
            {q && <button type="button" onClick={() => setQ('')}><X size={12} className="text-gray-400" /></button>}
          </div>
          {hits && (
            <div className="absolute z-40 right-0 top-full mt-1 w-full max-h-96 overflow-y-auto rounded-lg border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 shadow-xl p-1 text-xs">
              {hits.map((h, i) => (
                <button key={i} type="button" onClick={() => openHit(h)} className="flex w-full items-center gap-2 px-2 py-1.5 rounded text-left hover:bg-gray-100 dark:hover:bg-gray-700">
                  {h.type === 'folder' ? <Folder size={12} className="text-amber-500" /> : <BarChart3 size={12} className="text-indigo-500" />}
                  <span className="truncate flex-1">{h.title}</span>
                  <span className="text-[10px] text-gray-400 shrink-0">{(trees || []).find(t => t.tree === h.tree)?.name || h.tree}</span>
                </button>
              ))}
              {!hits.length && <p className="px-2 py-1.5 text-gray-400">Nothing found</p>}
            </div>
          )}
        </div>
      </div>

      <div className="flex flex-wrap gap-1.5">
        {trees === null && <span className="text-xs text-gray-400 inline-flex items-center gap-1"><Loader2 size={11} className="animate-spin" /> loading…</span>}
        {(trees || []).map(t => (
          <button key={t.tree} type="button" onClick={() => setTreeId(t.tree)}
            className={`rounded-full border px-2.5 py-0.5 text-xs ${t.tree === treeId ? 'bg-indigo-600 border-indigo-600 text-white font-semibold' : 'border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-800'}`}>
            {t.name} <span className={t.tree === treeId ? 'text-indigo-100' : 'text-gray-400'}>{t.item_count}</span>
          </button>
        ))}
      </div>

      <div className="flex gap-3 min-h-0 flex-1">
        <aside className="w-64 shrink-0 overflow-y-auto rounded-lg border border-gray-200 dark:border-gray-700 p-1" style={{ maxHeight: 'calc(100vh - 230px)' }}>
          <div className={`flex items-center gap-1 rounded-md px-1.5 py-1 text-xs cursor-pointer ${!sel ? 'bg-indigo-100 dark:bg-indigo-900/40 font-semibold' : 'hover:bg-gray-100 dark:hover:bg-gray-800'}`} onClick={() => pick('')}>
            <Star size={12} className="text-amber-500" /> Favourites &amp; recent
          </div>
          {loading && !tree && <p className="p-2 text-xs text-gray-400 inline-flex items-center gap-1"><Loader2 size={11} className="animate-spin" /> loading folders…</p>}
          {roots.map(f => <FolderNode key={f.id} f={f} kids={kids} depth={0} open={open} toggle={toggle} sel={sel} pick={pick} />)}
          {tree && !roots.length && <p className="p-2 text-xs text-gray-400">No folders in this tree</p>}
        </aside>

        <section className="min-w-0 flex-1 overflow-y-auto" style={{ maxHeight: 'calc(100vh - 230px)' }}>
          {!sel ? (
            <div className="space-y-4">
              {[['Favourites', Star, mine(favs)], ['Recently opened', Clock, mine(recent)]].map(([h, Icon, list]) => (
                <div key={h}>
                  <h2 className="text-xs font-semibold uppercase text-gray-500 mb-1.5 flex items-center gap-1"><Icon size={12} /> {h}</h2>
                  {list.length ? (
                    <div className="grid gap-1.5 sm:grid-cols-2 xl:grid-cols-3">
                      {list.map(x => (
                        <button key={`${x.kind}:${x.ref}`} type="button" onClick={() => openSaved(x)}
                          className="flex items-center gap-2 rounded-lg border border-gray-200 dark:border-gray-700 px-2 py-1.5 text-left text-sm hover:border-indigo-300 hover:bg-indigo-50/40 dark:hover:bg-gray-800">
                          {x.kind === 'master' ? <Database size={14} className="text-indigo-500" /> : <BarChart3 size={14} className="text-indigo-500" />}
                          <span className="truncate">{x.title || x.ref}</span>
                        </button>
                      ))}
                    </div>
                  ) : <p className="text-xs text-gray-400">None yet. Pick a folder on the left.</p>}
                </div>
              ))}
              {admin && <button type="button" onClick={newFolder} className="inline-flex items-center gap-1 text-xs text-indigo-600 hover:underline"><FolderPlus size={13} /> New top-level folder</button>}
            </div>
          ) : (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-1 text-xs">
                <button type="button" onClick={() => pick('')} className="text-gray-500 hover:underline">{(trees || []).find(t => t.tree === treeId)?.name || 'Tree'}</button>
                {crumbs.map(c => (
                  <React.Fragment key={c.id}>
                    <ChevronRight size={11} className="text-gray-400" />
                    <button type="button" onClick={() => pick(c.id)} className={c.id === sel ? 'font-semibold' : 'text-gray-500 hover:underline'}>{c.name}</button>
                  </React.Fragment>
                ))}
                {admin && (
                  <span className="ml-auto flex items-center gap-2">
                    <button type="button" onClick={newFolder} className="inline-flex items-center gap-1 text-indigo-600 hover:underline"><FolderPlus size={12} /> Sub-folder</button>
                    <button type="button" onClick={() => setAdding(true)} className="inline-flex items-center gap-1 text-indigo-600 hover:underline"><Plus size={12} /> Entry</button>
                    <button type="button" onClick={renameFolder} className="inline-flex items-center gap-1 text-gray-600 hover:underline"><Pencil size={12} /> Rename</button>
                    <button type="button" onClick={deleteFolder} className="inline-flex items-center gap-1 text-rose-600 hover:underline"><Trash2 size={12} /> Delete</button>
                  </span>
                )}
              </div>
              {byId.get(sel)?.description && <p className="text-xs text-gray-500">{byId.get(sel).description}</p>}

              {(kids.get(sel) || []).length > 0 && (
                <div className="grid gap-1.5 sm:grid-cols-2 xl:grid-cols-4">
                  {(kids.get(sel) || []).map(c => (
                    <button key={c.id} type="button" onClick={() => pick(c.id)}
                      className="flex items-center gap-2 rounded-lg border border-gray-200 dark:border-gray-700 px-2 py-2 text-left text-sm hover:border-indigo-300 hover:bg-indigo-50/40 dark:hover:bg-gray-800">
                      <Folder size={15} className="text-amber-500 shrink-0" />
                      <span className="truncate flex-1">{c.name}</span>
                      <span className="text-[10px] text-gray-400">{c.total}</span>
                    </button>
                  ))}
                </div>
              )}

              {items.length > 0 && (
                <div className="grid gap-1.5 lg:grid-cols-2">
                  {items.map(it => <Entry key={it.id} it={it} admin={admin} onDelete={deleteItem} fav={isFav(it)} onFav={onFav} />)}
                </div>
              )}
              {!items.length && !(kids.get(sel) || []).length && <p className="text-xs text-gray-400">This folder is empty.</p>}
            </div>
          )}
        </section>
      </div>

      {adding && <AddEntry section={section} folder={byId.get(sel)} onClose={() => setAdding(false)} onDone={async () => { setAdding(false); await reload(); }} />}
    </div>
  );
}

/* Admin: file a report, a master or a link into the open folder. */
function AddEntry({ section, folder, onClose, onDone }) {
  const [kind, setKind] = useState(section === 'masters' ? 'master' : 'dashboard');
  const [q, setQ] = useState('');
  const [list, setList] = useState([]);
  const [ref, setRef] = useState('');
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (kind === 'link') { setList([]); return undefined; }
    const t = setTimeout(() => (kind === 'dashboard' ? v2p.adminDashboards(q) : v2p.adminMasters(q)).then(setList).catch(() => setList([])), 250);
    return () => clearTimeout(t);
  }, [kind, q]);

  const save = async () => {
    if (!ref) return toast.error(kind === 'link' ? 'Give the address' : 'Pick one from the list');
    setBusy(true);
    try { await v2p.addItem(folder.id, { kind, ref, title }); toast.success('Entry added'); onDone(); }
    catch (e) { toast.error(errText(e)); setBusy(false); }
  };

  return (
    <div className="v2pulse-root fixed inset-0 z-[900] flex items-center justify-center bg-black/30" onMouseDown={onClose}>
      <div className="w-[520px] max-w-[95vw] rounded-xl bg-white dark:bg-gray-800 shadow-2xl p-4 text-sm space-y-3" onMouseDown={e => e.stopPropagation()}>
        <div className="flex items-center"><h3 className="font-semibold flex-1">Add an entry to “{folder?.name}”</h3><button type="button" onClick={onClose}><X size={14} /></button></div>
        <div className="inline-flex rounded-lg border border-gray-300 dark:border-gray-600 overflow-hidden text-xs">
          {[['dashboard', 'Report'], ['master', 'Master'], ['link', 'Link']].map(([k, l]) => (
            <button key={k} type="button" onClick={() => { setKind(k); setRef(''); setQ(''); }} className={`px-3 py-1 ${kind === k ? 'bg-indigo-600 text-white' : ''}`}>{l}</button>
          ))}
        </div>
        {kind === 'link' ? (
          <input value={ref} onChange={e => setRef(e.target.value)} placeholder="https://…" className="w-full rounded border border-gray-300 dark:border-gray-600 bg-transparent px-2 py-1.5 text-xs" />
        ) : (
          <>
            <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search by name" className="w-full rounded border border-gray-300 dark:border-gray-600 bg-transparent px-2 py-1.5 text-xs" />
            <div className="max-h-56 overflow-y-auto rounded border border-gray-200 dark:border-gray-700 text-xs">
              {list.map(x => {
                const id = kind === 'dashboard' ? x.id : x.code;
                return (
                  <button key={id} type="button" onClick={() => setRef(id)}
                    className={`flex w-full items-center gap-2 px-2 py-1 text-left ${ref === id ? 'bg-indigo-100 dark:bg-indigo-900/40' : 'hover:bg-gray-100 dark:hover:bg-gray-700'}`}>
                    <span className="truncate flex-1">{x.name}</span>
                    <span className="text-[10px] text-gray-400 shrink-0">{kind === 'dashboard' ? x.category : x.owner_dept}</span>
                  </button>
                );
              })}
              {!list.length && <p className="px-2 py-1 text-gray-400">Nothing found</p>}
            </div>
          </>
        )}
        <input value={title} onChange={e => setTitle(e.target.value)} placeholder="Title in the folder (optional)" className="w-full rounded border border-gray-300 dark:border-gray-600 bg-transparent px-2 py-1.5 text-xs" />
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className="rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-1 text-xs">Cancel</button>
          <button type="button" onClick={save} disabled={busy} className="rounded-lg bg-indigo-600 text-white px-3 py-1 text-xs font-semibold disabled:opacity-60">{busy ? 'Adding…' : 'Add'}</button>
        </div>
      </div>
    </div>
  );
}
