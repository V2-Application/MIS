import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  Plus, Check, X, Shield, Trash2, Search, Copy, Pencil, Save, RotateCcw,
  AlertTriangle, ChevronRight, ChevronDown, Minus, Info,
} from 'lucide-react';
import toast from 'react-hot-toast';
import * as adminApi from '../../services/adminApi';
import { useAuth } from '../../contexts/useAuth';
import {
  buildPermissionMatrix, ACTION_LABELS, ACTION_HELP,
} from '../../config/permissionTree';

/**
 * Role Management — the permission matrix for the whole application.
 *
 * Two things changed structurally from the previous version:
 *
 * 1. The matrix is DERIVED from the live navigation tree (config/navTree.jsx)
 *    instead of a hand-written PERM_TREE constant kept next to this file. That
 *    constant had fallen ~60 modules behind: every aks_*, sfwg_*, data_ops and
 *    state_ssn permission existed in the database and was granted to roles, but
 *    had no row here, so it could be neither seen nor changed. Anything the
 *    sidebar gates now appears automatically, at its real depth.
 *
 * 2. Edits are staged and saved explicitly. Each checkbox used to PUT the
 *    role's ENTIRE permission list on every click — 227 rows deleted and
 *    re-inserted per tick, with two quick clicks able to race and lose one.
 */

// ── Small UI atoms ──────────────────────────────────────────────────────────
function Modal({ title, onClose, children, wide }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div className={`bg-card border border-line rounded-xl shadow-xl w-full ${wide ? 'max-w-2xl' : 'max-w-md'}`}>
        <div className="flex items-center justify-between px-4 py-3 border-b border-line">
          <h3 className="text-sm font-semibold text-content">{title}</h3>
          <button onClick={onClose} className="text-content-muted hover:text-content"><X size={14} /></button>
        </div>
        <div className="px-4 py-4">{children}</div>
      </div>
    </div>
  );
}

const inputCls = 'border border-line bg-card text-content rounded-lg px-3 py-1.5 text-xs w-full ' +
                 'focus:outline-none focus:ring-2 focus:ring-brand/20 focus:border-brand';

/** Tri-state box: all / none / some of a set is granted. */
function TriBox({ state, onClick, title, disabled, tone = 'brand' }) {
  const on = state === 'all';
  const partial = state === 'some';
  const toneOn = tone === 'danger' ? 'bg-danger border-danger' : 'bg-brand border-brand';
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      disabled={disabled}
      className={`w-5 h-5 rounded border-2 flex items-center justify-center mx-auto transition
        ${on ? `${toneOn} text-white`
             : partial ? 'border-brand text-brand bg-brand/10'
                       : 'border-line-strong text-transparent hover:border-brand'}
        ${disabled ? 'opacity-40 cursor-not-allowed' : 'cursor-pointer'}`}
    >
      {on ? <Check size={10} /> : partial ? <Minus size={10} /> : <Check size={10} />}
    </button>
  );
}

export default function RoleManagement() {
  // Opens on admin_roles:view; every write needs the matching admin_roles action on the server. Without
  // this an admin reader could tick permission boxes for a minute before the
  // Save came back 403.
  const { hasPermission } = useAuth();
  // Role Management → Role Management: manage = New role / Clone / Save the matrix,
  // edit = Rename / describe, delete = Delete a custom role.
  const canManage = hasPermission('admin_roles:manage');
  const canEdit   = hasPermission('admin_roles:edit');
  const canDelete = hasPermission('admin_roles:delete');
  const denyTitle = 'Read-only: this needs admin_roles:manage.';

  const [roles,   setRoles]   = useState([]);
  const [perms,   setPerms]   = useState([]);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState(null);

  // Staged grant set for the selected role: Set<permissionId>
  const [draft,    setDraft]    = useState(() => new Set());
  const [baseline, setBaseline] = useState(() => new Set());
  const [saving,   setSaving]   = useState(false);

  const [roleSearch, setRoleSearch] = useState('');
  const [permSearch, setPermSearch] = useState('');
  const [collapsed, setCollapsed]   = useState(() => new Set());
  const [modal, setModal] = useState(null); // 'create' | 'clone' | 'rename' | 'drift'
  const [form,  setForm]  = useState({ name: '', description: '' });

  const load = useCallback(async (keepSelectedId) => {
    setLoading(true);
    try {
      const [rr, pr] = await Promise.all([adminApi.getRoles(), adminApi.getPermissions()]);
      setRoles(rr.data);
      setPerms(pr.data);
      const keep = keepSelectedId && rr.data.find(r => r.id === keepSelectedId);
      if (keep) selectRole(keep, pr.data);
      else if (selected) {
        const again = rr.data.find(r => r.id === selected.id);
        if (again) selectRole(again, pr.data); else setSelected(null);
      }
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to load roles and permissions');
    } finally { setLoading(false); }
  }, [selected?.id]);

  useEffect(() => { load(); /* eslint-disable-next-line */ }, []);

  // ── Matrix model ──────────────────────────────────────────────────────────
  const matrix = useMemo(() => buildPermissionMatrix(perms), [perms]);

  /**
   * Decorates the raw rows once with everything the render needs: a stable
   * key, whether the row actually has descendants, and the permission ids in
   * its subtree. Keyed by POSITION, not by the nav trail — several modules can
   * share one trail (every module in an `anyPerm` list rides the same menu
   * row), and keying on the trail gave them duplicate React keys and made each
   * of them look like an expandable parent of the rows that followed.
   */
  const model = useMemo(() => {
    const rows = matrix.rows;
    const idsOf = (r) => Object.values(r.cells || {}).map(p => p.id);
    return rows.map((row, i) => {
      const next = rows[i + 1];
      const expandable = !!next && next.depth > row.depth;
      let subtree = [];
      if (expandable) {
        for (let j = i; j < rows.length; j++) {
          if (j > i && rows[j].depth <= row.depth) break;
          subtree.push(...idsOf(rows[j]));
        }
      }
      return {
        ...row,
        idx: i,
        key: row.module ? `m:${row.module}` : `h:${i}:${row.label}`,
        ownIds: idsOf(row),
        expandable,
        subtree,
      };
    });
  }, [matrix.rows]);

  /** role.permissions is a list of "module:action" strings — map back to ids. */
  const idsForRole = useCallback((role, permList) => {
    const list = permList || perms;
    const index = new Map(list.map(p => [`${p.module}:${p.action}`, p.id]));
    const out = new Set();
    for (const s of role.permissions || []) {
      const id = index.get(s);
      if (id) out.add(id);
    }
    return out;
  }, [perms]);

  const selectRole = (role, permList) => {
    const ids = idsForRole(role, permList);
    setSelected(role);
    setDraft(new Set(ids));
    setBaseline(new Set(ids));
  };

  const trySelect = (role) => {
    if (dirty && !window.confirm('Discard unsaved permission changes?')) return;
    selectRole(role);
  };

  const dirty = useMemo(() => {
    if (draft.size !== baseline.size) return true;
    for (const id of draft) if (!baseline.has(id)) return true;
    return false;
  }, [draft, baseline]);

  // Warn on tab close while a role has unsaved changes.
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  useEffect(() => {
    const onBeforeUnload = (e) => { if (dirtyRef.current) { e.preventDefault(); e.returnValue = ''; } };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, []);

  // ── Filtering & collapsing ────────────────────────────────────────────────
  const visibleRows = useMemo(() => {
    const q = permSearch.trim().toLowerCase();

    if (q) {
      // A search shows matching module rows plus the headings above them, and
      // ignores collapse state — hunting for one permission should not require
      // knowing which section it lives in.
      const keep = new Set();
      model.forEach((r, i) => {
        if (!r.module) return;
        const hay = `${r.label} ${r.module} ${(r.routes || []).join(' ')} ${(r.trail || []).join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return;
        keep.add(i);
        for (let j = i - 1, want = r.depth - 1; j >= 0 && want >= 0; j--) {
          if (model[j].depth <= want) { keep.add(j); want = model[j].depth - 1; }
        }
      });
      return model.filter((_, i) => keep.has(i));
    }

    // Collapse: a collapsed row hides every following row deeper than it.
    const out = [];
    let hideDeeperThan = null;
    for (const r of model) {
      if (hideDeeperThan !== null && r.depth > hideDeeperThan) continue;
      hideDeeperThan = null;
      out.push(r);
      if (r.expandable && collapsed.has(r.key)) hideDeeperThan = r.depth;
    }
    return out;
  }, [model, permSearch, collapsed]);

  const toggleCollapse = (row) => setCollapsed(prev => {
    const next = new Set(prev);
    next.has(row.key) ? next.delete(row.key) : next.add(row.key);
    return next;
  });

  // ── Toggles ───────────────────────────────────────────────────────────────
  const setIds = (ids, on) => setDraft(prev => {
    const next = new Set(prev);
    for (const id of ids) on ? next.add(id) : next.delete(id);
    return next;
  });

  const stateOf = (ids) => {
    if (!ids.length) return 'none';
    const on = ids.filter(id => draft.has(id)).length;
    return on === 0 ? 'none' : on === ids.length ? 'all' : 'some';
  };

  /** Every id in one action column, honouring the current filter. */
  const columnIds = (action) => visibleRows.flatMap(r => (r.cells?.[action] ? [r.cells[action].id] : []));

  // ── Persistence ───────────────────────────────────────────────────────────
  const save = async () => {
    if (!selected) return;
    setSaving(true);
    try {
      await adminApi.setRolePerms(selected.id, [...draft]);
      setBaseline(new Set(draft));
      // Say plainly that a signed-in holder will not see this yet. Permissions
      // travel in the access token, which is only re-read on a page load, so
      // ticking a box and watching nothing happen for the person you are helping
      // is the normal outcome — and looks exactly like a save that failed.
      const holders = selected.user_count ?? 0;
      toast.success(
        `${selected.name}: ${draft.size} permission${draft.size === 1 ? '' : 's'} saved`
        + (holders
          ? ` · ${holders} signed-in user${holders === 1 ? '' : 's'} must reload the page to pick it up`
          : ' · no users hold this role yet'),
        { duration: 6000 });
      // Refresh so the role list's counts and permission strings match the DB.
      const rr = await adminApi.getRoles();
      setRoles(rr.data);
      const again = rr.data.find(r => r.id === selected.id);
      if (again) setSelected(again);
    } catch (err) {
      toast.error(err.response?.data?.error || 'Save failed');
    } finally { setSaving(false); }
  };

  const discard = () => setDraft(new Set(baseline));

  const copyFrom = (sourceId) => {
    const src = roles.find(r => r.id === Number(sourceId));
    if (!src) return;
    setDraft(idsForRole(src));
    toast.success(`Copied ${(src.permissions || []).length} permissions from ${src.name} — review, then Save`);
  };

  const removeRole = async (r) => {
    if (r.is_system) { toast.error('System roles cannot be deleted'); return; }
    if (!window.confirm(`Delete role "${r.name}"? Users holding it lose these permissions.`)) return;
    try {
      await adminApi.deleteRole(r.id);
      toast.success('Role deleted');
      if (selected?.id === r.id) setSelected(null);
      const [rr, pr] = await Promise.all([adminApi.getRoles(), adminApi.getPermissions()]);
      setRoles(rr.data); setPerms(pr.data);
    } catch (err) { toast.error(err.response?.data?.error || 'Delete failed'); }
  };

  const submitModal = async (e) => {
    e.preventDefault();
    setSaving(true);
    try {
      if (modal === 'create') {
        const res = await adminApi.createRole({ name: form.name, description: form.description, permission_ids: [] });
        toast.success('Role created — now grant it permissions');
        setModal(null);
        await load(res.data.id);
      } else if (modal === 'clone') {
        const res = await adminApi.cloneRole(selected.id, { name: form.name, description: form.description });
        toast.success(`Cloned ${selected.name}`);
        setModal(null);
        await load(res.data.id);
      } else if (modal === 'rename') {
        await adminApi.updateRole(selected.id, { name: form.name, description: form.description });
        toast.success('Role updated');
        setModal(null);
        await load(selected.id);
      }
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed');
    } finally { setSaving(false); }
  };

  const openCreate = () => { setForm({ name: '', description: '' }); setModal('create'); };
  const openClone  = () => { setForm({ name: `${selected.name}_COPY`, description: `Cloned from ${selected.name}` }); setModal('clone'); };
  const openRename = () => { setForm({ name: selected.name, description: selected.description || '' }); setModal('rename'); };

  const filteredRoles = roles.filter(r =>
    !roleSearch.trim() || `${r.name} ${r.description || ''}`.toLowerCase().includes(roleSearch.trim().toLowerCase()));

  const columns = matrix.columns;
  const { stats } = matrix;
  const grantedCount = draft.size;

  return (
    <div className="flex-1 min-h-0 flex flex-col gap-3">
      {/* ── Header ───────────────────────────────────────────────────────── */}
      <div className="shrink-0 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-base font-semibold text-content flex items-center gap-1.5">
            <Shield size={15} className="text-brand shrink-0" /> Role Management
          </h1>
          <p className="text-xs text-content-muted mt-0.5">
            {stats.navModules} modules from the live menu · {stats.catalogueRows} permissions ·
            {' '}{columns.length} action columns
          </p>
        </div>
        <div className="flex items-center gap-2">
          {(stats.deadGates.length + stats.hidden + stats.inline + stats.strays) > 0 && (
            <button onClick={() => setModal('drift')}
              title="Modules the app checks but the catalogue lacks, pages with no menu entry, and permissions nothing reads"
              className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-[11px] font-medium border
                ${stats.deadGates.length
                  ? 'border-danger/40 text-danger bg-danger/10 hover:bg-danger/20'
                  : 'border-warning/40 text-warning bg-warning/10 hover:bg-warning/20'}`}>
              <AlertTriangle size={12} />
              {stats.deadGates.length
                ? `${stats.deadGates.length} missing permission${stats.deadGates.length === 1 ? '' : 's'}`
                : `${stats.hidden + stats.inline + stats.strays} catalogue note${stats.hidden + stats.inline + stats.strays === 1 ? '' : 's'}`}
            </button>
          )}
          <button onClick={openCreate} disabled={!canManage}
            title={canManage ? undefined : denyTitle}
            className="flex items-center gap-1.5 px-3 py-1.5 bg-brand text-white rounded-lg text-xs font-medium hover:bg-brand-hover disabled:opacity-40 disabled:cursor-not-allowed">
            <Plus size={12} /> New Role
          </button>
        </div>
      </div>

      <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-12 gap-3">
        {/* ── Role list ──────────────────────────────────────────────────── */}
        <div className="col-span-1 lg:col-span-3 min-h-0">
          <div className="bg-card border border-line rounded-xl overflow-hidden shadow-sm flex flex-col h-full">
            <div className="px-2.5 py-2 border-b border-line bg-subtle shrink-0">
              <div className="relative">
                <Search size={11} className="absolute left-2 top-1/2 -translate-y-1/2 text-content-muted" />
                <input value={roleSearch} onChange={e => setRoleSearch(e.target.value)}
                  placeholder={`Search ${roles.length} roles…`}
                  className="w-full pl-6 pr-2 py-1 text-[11px] bg-card border border-line rounded
                             text-content placeholder:text-content-muted focus:outline-none focus:border-brand" />
              </div>
            </div>
            {loading ? (
              <div className="p-4 text-center text-content-muted text-xs">Loading…</div>
            ) : (
              <div className="flex-1 overflow-y-auto divide-y divide-line">
                {filteredRoles.map(r => {
                  const isSel = selected?.id === r.id;
                  return (
                    <div key={r.id} onClick={() => trySelect(r)}
                      className={`flex items-center justify-between px-2.5 py-2 cursor-pointer transition
                        ${isSel ? 'bg-brand/10 border-l-2 border-brand' : 'hover:bg-raised border-l-2 border-transparent'}`}>
                      <div className="min-w-0">
                        <p className="text-xs font-medium text-content truncate flex items-center gap-1.5">
                          <Shield size={11} className={r.is_system ? 'text-brand shrink-0' : 'text-content-muted shrink-0'} />
                          {r.name}
                          {isSel && dirty && <span className="text-[9px] text-warning font-semibold">● unsaved</span>}
                        </p>
                        <p className="text-[10px] text-content-muted truncate">
                          {(r.permissions || []).length} perms
{/* Omitted rather than shown as 0 when the service predates user_count:
                              a confident '0 users' on a role somebody is actively
                              using is worse than saying nothing. */}
                          {typeof r.user_count === 'number' && (
                            <>
                              {' · '}
                              <span className={r.user_count ? '' : 'text-warning'}>
                                {r.user_count} user{r.user_count === 1 ? '' : 's'}
                              </span>
                            </>
                          )}
                          {r.description ? ` · ${r.description}` : ''}
                        </p>
                      </div>
                      {!r.is_system && canDelete && (
                        <button onClick={e => { e.stopPropagation(); removeRole(r); }}
                          title="Delete role"
                          className="ml-1 p-1 rounded hover:bg-danger/10 text-content-muted hover:text-danger shrink-0">
                          <Trash2 size={11} />
                        </button>
                      )}
                    </div>
                  );
                })}
                {!filteredRoles.length && (
                  <div className="p-4 text-center text-content-muted text-[11px]">No roles match “{roleSearch}”.</div>
                )}
              </div>
            )}
          </div>
        </div>

        {/* ── Permission matrix ──────────────────────────────────────────── */}
        <div className="col-span-1 lg:col-span-9 min-h-0">
          {!selected ? (
            <div className="bg-card border border-line rounded-xl flex flex-col items-center justify-center h-full
                            text-content-muted text-xs shadow-sm gap-2">
              <Shield size={22} className="opacity-40" />
              Select a role to view and edit its permissions
            </div>
          ) : (
            <div className="bg-card border border-line rounded-xl overflow-hidden shadow-sm flex flex-col h-full">
              {/* toolbar */}
              <div className="shrink-0 border-b border-line bg-subtle">
                <div className="flex flex-wrap items-center gap-2 px-3 py-2">
                  <div className="min-w-0">
                    <span className="text-xs font-semibold text-content">{selected.name}</span>
                    {selected.is_system && (
                      <span className="ml-2 text-[10px] text-brand bg-brand/10 px-1.5 py-0.5 rounded-full">System</span>
                    )}
                    <p className="text-[10px] text-content-muted">
                      {grantedCount} of {stats.catalogueRows} permissions granted
                      {typeof selected.user_count === 'number' && (
                        <>
                          {' · '}
                          <span title="A signed-in holder keeps their old permissions until their next page load — permissions travel in the access token.">
                            held by {selected.user_count} user{selected.user_count === 1 ? '' : 's'}
                          </span>
                        </>
                      )}
                      {selected.description ? ` · ${selected.description}` : ''}
                    </p>
                  </div>

                  <div className="ml-auto flex items-center gap-1.5">
                    <button onClick={openRename} disabled={!canEdit}
                      title={canEdit ? 'Rename / describe' : 'Read-only: this needs admin_roles:edit.'}
                      className="p-1.5 rounded hover:bg-raised text-content-muted hover:text-brand disabled:opacity-30"><Pencil size={12} /></button>
                    <button onClick={openClone} disabled={!canManage}
                      title={canManage ? 'Clone this role' : denyTitle}
                      className="p-1.5 rounded hover:bg-raised text-content-muted hover:text-brand disabled:opacity-30"><Copy size={12} /></button>

                    <select onChange={e => { copyFrom(e.target.value); e.target.value = ''; }} defaultValue=""
                      title="Copy another role's permissions into this one"
                      className="text-[10.5px] bg-card border border-line rounded px-1.5 py-1 text-content-muted max-w-[130px]">
                      <option value="" disabled>Copy from…</option>
                      {roles.filter(r => r.id !== selected.id).map(r => (
                        <option key={r.id} value={r.id}>{r.name}</option>
                      ))}
                    </select>

                    <button onClick={discard} disabled={!dirty}
                      className="flex items-center gap-1 px-2 py-1.5 rounded-lg text-[11px] font-medium border border-line
                                 text-content-secondary hover:bg-raised disabled:opacity-40 disabled:cursor-not-allowed">
                      <RotateCcw size={11} /> Discard
                    </button>
                    <button onClick={save} disabled={!dirty || saving || !canManage}
                      title={canManage ? undefined : denyTitle}
                      className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-[11px] font-semibold
                                 bg-brand text-white hover:bg-brand-hover disabled:opacity-40 disabled:cursor-not-allowed">
                      <Save size={11} /> {saving ? 'Saving…' : dirty ? 'Save changes' : 'Saved'}
                    </button>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 px-3 pb-2">
                  <div className="relative flex-1 min-w-[180px] max-w-xs">
                    <Search size={11} className="absolute left-2 top-1/2 -translate-y-1/2 text-content-muted" />
                    <input value={permSearch} onChange={e => setPermSearch(e.target.value)}
                      placeholder="Filter modules, pages or routes…"
                      className="w-full pl-6 pr-6 py-1 text-[11px] bg-card border border-line rounded
                                 text-content placeholder:text-content-muted focus:outline-none focus:border-brand" />
                    {permSearch && (
                      <button onClick={() => setPermSearch('')}
                        className="absolute right-1.5 top-1/2 -translate-y-1/2 text-content-muted hover:text-content"><X size={11} /></button>
                    )}
                  </div>
                  <button onClick={() => setCollapsed(new Set())}
                    className="text-[10.5px] text-brand hover:underline">Expand all</button>
                  <button onClick={() => setCollapsed(new Set(model.filter(r => r.expandable).map(r => r.key)))}
                    className="text-[10.5px] text-content-muted hover:underline">Collapse all</button>
                  <span className="text-[10px] text-content-muted ml-auto flex items-center gap-1">
                    <Info size={10} />
                    <strong className="font-semibold">Macro</strong>: section rows ·
                    <strong className="font-semibold">Micro</strong>: page rows &amp; action columns
                  </span>
                </div>
              </div>

              {/* grid */}
              <div className="flex-1 overflow-auto">
                <table className="w-full text-[11px]">
                  <thead className="sticky top-0 z-10">
                    <tr className="bg-subtle border-b border-line">
                      <th className="text-left py-1.5 px-2 text-[10px] font-semibold text-content-muted uppercase tracking-wide bg-subtle">
                        Module / Page
                      </th>
                      {columns.map(a => {
                        const ids = columnIds(a);
                        const st = stateOf(ids);
                        return (
                          <th key={a} className="py-1 px-2 bg-subtle w-[62px]">
                            <div className={`text-[10px] font-semibold uppercase tracking-wide text-center
                              ${a === 'delete' ? 'text-danger' : 'text-content-muted'}`}
                              title={ACTION_HELP[a]}>
                              {ACTION_LABELS[a] || a}
                            </div>
                            <div className="mt-0.5">
                              <TriBox
                                state={st}
                                tone={a === 'delete' ? 'danger' : 'brand'}
                                disabled={!ids.length || !canManage}
                                title={ids.length
                                  ? `${st === 'all' ? 'Clear' : 'Grant'} ${ACTION_LABELS[a] || a} on all ${ids.length} listed module(s)`
                                  : 'No module in view has this action'}
                                onClick={() => setIds(ids, st !== 'all')}
                              />
                            </div>
                          </th>
                        );
                      })}
                    </tr>
                  </thead>
                  <tbody>
                    {visibleRows.map((row) => {
                      const isHeading = !row.module;
                      const expandable = row.expandable && !permSearch;
                      const isCollapsed = collapsed.has(row.key);
                      const sub = expandable ? row.subtree : [];
                      const subState = stateOf(sub);

                      return (
                        <tr key={row.key}
                          className={`border-b border-line/60 hover:bg-brand/5 transition-colors
                            ${isHeading ? 'bg-subtle/60' : row.depth === 0 ? 'bg-card' : ''}`}>
                          <td className="py-1 px-2">
                            <div className="flex items-center gap-1" style={{ paddingLeft: `${row.depth * 12}px` }}>
                              {expandable ? (
                                <button onClick={() => toggleCollapse(row)}
                                  className="text-content-muted hover:text-content shrink-0">
                                  {isCollapsed ? <ChevronRight size={11} /> : <ChevronDown size={11} />}
                                </button>
                              ) : <span className="w-[11px] shrink-0" />}

                              <span className={`truncate ${
                                row.kind === 'open' || row.kind === 'alias' ? 'text-content-muted italic'
                                : isHeading ? 'font-semibold text-content-secondary'
                                : row.depth === 0 ? 'font-semibold text-content'
                                : 'text-content-body'}`}
                                title={[(row.trail || []).join(' › '), row.module, ...(row.routes || [])].filter(Boolean).join('\n')}>
                                {row.label}
                              </span>

                              {row.module && (
                                <code className="text-[9px] text-content-muted/70 font-mono shrink-0">{row.module}</code>
                              )}
                              {row.kind === 'open' && (
                                <span title={`${row.routes?.[0] || ''} has no permission of its own — every signed-in user can open it`}
                                  className="text-[9px] text-content-muted shrink-0">open to all</span>
                              )}
                              {/* This menu entry shares its permission with a row elsewhere. Shown
                                  so searching for the page still finds it, and so it is obvious
                                  that granting one grants the other. */}
                              {row.kind === 'alias' && (
                                <button onClick={() => setPermSearch(row.aliasOf)}
                                  title={`Gated on ${row.aliasOf} — the same switches as “${row.aliasLabel}”. Click to jump to that row.`}
                                  className="text-[9px] text-brand hover:underline shrink-0">
                                  → same as {row.aliasLabel}
                                </button>
                              )}
                              {/* An anyPerm menu entry opens for whoever holds ANY of these, so
                                  the rows beneath are alternatives, not a set to tick together. */}
                              {row.anyOf?.length > 1 && (
                                <span title={`Opens for anyone holding ANY of:\n${row.anyOf.join('\n')}`}
                                  className="text-[9px] text-content-muted shrink-0">
                                  any of {row.anyOf.length}
                                </span>
                              )}
                              {row.alsoAt?.length > 0 && (
                                <span title={`This permission also gates:\n${row.alsoAt.join('\n')}`}
                                  className="text-[9px] text-accent shrink-0">
                                  +{row.alsoAt.length} elsewhere
                                </span>
                              )}
                              {row.hidden && row.module && (
                                <span title={`Reachable by URL (${(row.routes || []).join(', ')}) but not listed in the menu`}
                                  className="text-[9px] text-accent shrink-0">no menu entry</span>
                              )}
                              {row.viaAnyPerm && (
                                <span title="This module is one of several that keep a shared menu row visible"
                                  className="text-[9px] text-content-muted shrink-0">(shared row)</span>
                              )}
                              {row.stray && row.module && (
                                <span title="No page in the current navigation checks this permission"
                                  className="text-[9px] text-warning shrink-0">unused</span>
                              )}
                              {row.module && !row.inCatalogue && (
                                <span title="The menu checks this permission but there is no row for it in AUTH_PERMISSIONS — nobody can be granted it"
                                  className="text-[9px] text-danger font-semibold shrink-0">missing</span>
                              )}

                              {/* Row-level bulk toggles */}
                              {expandable && sub.length > 0 && (
                                <span className="ml-auto shrink-0 flex items-center gap-1">
                                  <span className="text-[9px] text-content-muted">
                                    {sub.filter(id => draft.has(id)).length}/{sub.length}
                                  </span>
                                  <TriBox state={subState} disabled={!canManage}
                                    title={`${subState === 'all' ? 'Clear' : 'Grant'} everything under “${row.label}” (${sub.length})`}
                                    onClick={() => setIds(sub, subState !== 'all')} />
                                </span>
                              )}
                              {!isHeading && !expandable && row.ownIds.length > 1 && (
                                <span className="ml-auto shrink-0">
                                  <TriBox state={stateOf(row.ownIds)} disabled={!canManage}
                                    title={`${stateOf(row.ownIds) === 'all' ? 'Clear' : 'Grant'} every action on ${row.label}`}
                                    onClick={() => setIds(row.ownIds, stateOf(row.ownIds) !== 'all')} />
                                </span>
                              )}
                            </div>
                          </td>

                          {columns.map(action => {
                            const perm = row.cells?.[action];
                            return (
                              <td key={action} className="text-center py-1 px-2">
                                {perm ? (
                                  <TriBox
                                    state={draft.has(perm.id) ? 'all' : 'none'}
                                    tone={action === 'delete' ? 'danger' : 'brand'}
                                    disabled={!canManage}
                                    title={canManage ? (perm.description || `${row.module}:${action}`) : denyTitle}
                                    onClick={() => setIds([perm.id], !draft.has(perm.id))}
                                  />
                                ) : (
                                  <span className="text-line-strong select-none">—</span>
                                )}
                              </td>
                            );
                          })}
                        </tr>
                      );
                    })}
                    {!visibleRows.length && (
                      <tr><td colSpan={columns.length + 1} className="text-center py-10 text-content-muted text-xs">
                        Nothing matches “{permSearch}”.
                      </td></tr>
                    )}
                  </tbody>
                </table>
              </div>

              {dirty && (
                <div className="shrink-0 flex items-center gap-2 px-3 py-1.5 border-t border-line bg-warning/10 text-[11px] text-warning">
                  <AlertTriangle size={12} />
                  Unsaved changes — {draft.size} granted (was {baseline.size}). Nothing is applied until you press Save.
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* ── Create / clone / rename ─────────────────────────────────────── */}
      {(modal === 'create' || modal === 'clone' || modal === 'rename') && (
        <Modal
          title={modal === 'create' ? 'Create Custom Role'
               : modal === 'clone'  ? `Clone ${selected?.name}`
               : `Rename ${selected?.name}`}
          onClose={() => setModal(null)}>
          <form onSubmit={submitModal} className="space-y-3">
            <div>
              <label className="block text-[10.5px] font-medium text-content-secondary mb-1">Role Name *</label>
              <input className={inputCls} required placeholder="e.g. REGIONAL_MANAGER"
                disabled={modal === 'rename' && selected?.is_system}
                value={form.name}
                onChange={e => setForm(f => ({ ...f, name: e.target.value.toUpperCase() }))} />
              {modal === 'rename' && selected?.is_system && (
                <p className="text-[10px] text-content-muted mt-1">
                  System role names are matched by the login and last-super-admin checks, so they cannot be renamed.
                  The description can still change.
                </p>
              )}
            </div>
            <div>
              <label className="block text-[10.5px] font-medium text-content-secondary mb-1">Description</label>
              <input className={inputCls} placeholder="What this role can do…"
                value={form.description}
                onChange={e => setForm(f => ({ ...f, description: e.target.value }))} />
            </div>
            {modal === 'clone' && (
              <p className="text-[10.5px] text-content-muted">
                Copies all {(selected?.permissions || []).length} permissions from {selected?.name}. Adjust them afterwards.
              </p>
            )}
            {modal === 'create' && (
              <p className="text-[10.5px] text-content-muted">
                Created with no permissions. Grant them in the matrix, or use “Copy from…” to start from an existing role.
              </p>
            )}
            <button type="submit" disabled={saving}
              className="w-full bg-brand text-white py-1.5 rounded-lg text-xs font-medium hover:bg-brand-hover disabled:opacity-60">
              {saving ? 'Working…' : modal === 'create' ? 'Create Role' : modal === 'clone' ? 'Clone Role' : 'Save'}
            </button>
          </form>
        </Modal>
      )}

      {/* ── Catalogue drift ─────────────────────────────────────────────── */}
      {modal === 'drift' && (
        <Modal title="Permission catalogue issues" onClose={() => setModal(null)} wide>
          <div className="space-y-4 text-[11.5px] text-content-body max-h-[60vh] overflow-y-auto">
            <div>
              <h4 className="font-semibold text-danger mb-1">
                Missing permissions ({stats.deadGates.length})
              </h4>
              <p className="text-content-muted mb-2">
                The menu or a route checks these module codes, but AUTH_PERMISSIONS has no row for them.
                No role can hold them, so those entries are invisible to everyone — including SUPER_ADMIN.
              </p>
              {stats.deadGates.length ? (
                <ul className="font-mono text-[10.5px] space-y-0.5">
                  {stats.deadGates.map(m => <li key={m} className="text-danger">{m}</li>)}
                </ul>
              ) : <p className="text-success">None — every gate the app checks exists.</p>}
            </div>
            <div>
              <h4 className="font-semibold text-accent mb-1">
                Pages with a route but no menu entry ({stats.hidden})
              </h4>
              <p className="text-content-muted">
                Real pages: the route exists and the permission is enforced, there is simply no
                sidebar link, so they are reached by URL or by a link from another page. They are
                listed near the bottom of the matrix and do need configuring.
              </p>
            </div>
            <div>
              <h4 className="font-semibold text-brand mb-1">
                Checked inside a page ({stats.inline})
              </h4>
              <p className="text-content-muted">
                Not gated by the menu or the route, but read by the page’s own code — the Monthly
                and Weekly saved-plan pages gate their Export and Delete buttons on these. Fully
                live; they simply cannot be found by looking at the navigation.
              </p>
            </div>
            <div>
              <h4 className="font-semibold text-warning mb-1">
                Unused permissions ({stats.strays})
              </h4>
              <p className="text-content-muted">
                Catalogue rows that no page and no route checks — coarse section rollups from the
                original RBAC design (planning:view, trfin:view) and pages since retired. They still
                hold real grants, so they are shown rather than hidden, but granting or clearing them
                changes nothing in the app today.
              </p>
            </div>
            <div className="border-t border-line pt-3 text-content-muted">
              Regenerate this picture at any time with
              <code className="mx-1 px-1 py-0.5 bg-subtle rounded font-mono text-[10px]">node scripts/rbac/audit.js</code>,
              which cross-checks the menu, the routes, every page’s action buttons and this catalogue.
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}
