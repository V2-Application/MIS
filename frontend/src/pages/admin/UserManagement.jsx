import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  Plus, Pencil, KeyRound, UserCheck, UserX, X, Search, Trash2, Unlock, Lock,
  ShieldCheck, Download, ArrowUpDown, Activity, Users as UsersIcon, RefreshCw,
  AlertTriangle, Eye, EyeOff,
} from 'lucide-react';
import toast from 'react-hot-toast';
import * as adminApi from '../../services/adminApi';
import { useAuth } from '../../contexts/useAuth';
import { ACTION_LABELS } from '../../config/permissionTree';

/**
 * User Management.
 *
 * Beyond the visual refresh this fixes four things that were actually broken:
 *
 *  • The page rendered empty. It loads users and roles in one Promise.all, and
 *    GET /admin/roles was returning 500 (STRING_AGG over a non-LOB type dies at
 *    8000 bytes, and a fully-privileged role is ~8 KB of permission text), so
 *    the rejection took the user list down with it and the screen said
 *    "0 users / No users found" on a database holding fifteen accounts.
 *  • The edit dialog mapped roles back from their DISPLAY string by splitting on
 *    ", " — which silently dropped roles for any user holding several, since
 *    that is exactly the separator between them. It now uses role ids.
 *  • A locked-out account (five bad passwords) could not be unlocked from here
 *    at all; the only ways out were waiting 15 minutes or resetting the password.
 *  • The audit log endpoint existed but nothing called it, so there was no way
 *    to see who changed a role or reset a password. It is the Activity tab now.
 */

// ── atoms ───────────────────────────────────────────────────────────────────
function Modal({ title, onClose, children, wide }) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div className={`bg-card border border-line rounded-xl shadow-xl w-full ${wide ? 'max-w-3xl' : 'max-w-lg'} max-h-[88vh] flex flex-col`}>
        <div className="flex items-center justify-between px-4 py-3 border-b border-line shrink-0">
          <h3 className="text-sm font-semibold text-content">{title}</h3>
          <button onClick={onClose} className="text-content-muted hover:text-content"><X size={16} /></button>
        </div>
        <div className="px-4 py-3 overflow-y-auto">{children}</div>
      </div>
    </div>
  );
}

const inputCls = 'border border-line bg-card text-content rounded-lg px-3 py-1.5 text-xs w-full ' +
                 'focus:outline-none focus:ring-2 focus:ring-brand/20 focus:border-brand';

const ROLE_TONE = {
  SUPER_ADMIN: 'bg-danger/15 text-danger',
  ADMIN:       'bg-warning/15 text-warning',
  MANAGER:     'bg-brand/15 text-brand',
  PLANNER:     'bg-success/15 text-success',
  VIEWER:      'bg-subtle text-content-secondary',
};

function RoleBadge({ name }) {
  return (
    <span className={`text-[10px] font-semibold px-1.5 py-0.5 rounded-full whitespace-nowrap
      ${ROLE_TONE[name] || 'bg-accent/15 text-accent'}`}>{name}</span>
  );
}

const fmtDate = (v) => v
  ? new Date(v).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })
  : '—';

/** Password rules mirror POST /auth/change-password so the dialog cannot ask
 *  for something the server will then refuse. */
// Mirrors USERNAME_RE in planning-service/src/routes/admin.js — the server is
// still the authority, this only saves a round trip.
const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{2,49}$/;
function usernameProblem(name) {
  const v = (name || '').trim();
  if (!v) return 'Username is required';
  if (!USERNAME_RE.test(v.toLowerCase())) {
    return '3-50 characters: letters, digits, dot, underscore or hyphen; must start with a letter or digit';
  }
  return null;
}

function passwordProblem(pw) {
  if (!pw || pw.length < 8) return 'At least 8 characters';
  if (!/[A-Z]/.test(pw))    return 'At least one uppercase letter';
  if (!/[0-9]/.test(pw))    return 'At least one number';
  return null;
}

function PasswordField({ value, onChange, label, autoFocus, optional, placeholder }) {
  const [show, setShow] = useState(false);
  const problem = value ? passwordProblem(value) : null;
  return (
    <div>
      <label className="block text-xs font-medium text-content-secondary mb-1">{label}</label>
      <div className="relative">
        <input type={show ? 'text' : 'password'} className={`${inputCls} pr-8`}
          required={!optional} minLength={optional && !value ? undefined : 8}
          autoFocus={autoFocus} value={value} onChange={e => onChange(e.target.value)}
          placeholder={placeholder || 'Min 8 chars, 1 uppercase, 1 number'} />
        <button type="button" onClick={() => setShow(s => !s)}
          className="absolute right-2 top-1/2 -translate-y-1/2 text-content-muted hover:text-content">
          {show ? <EyeOff size={13} /> : <Eye size={13} />}
        </button>
      </div>
      {problem && <p className="text-[10px] text-warning mt-1">{problem}</p>}
    </div>
  );
}

// ── page ────────────────────────────────────────────────────────────────────
export default function UserManagement() {
  // This page opens on admin:view, but every mutation behind it — create,
  // update, reset, unlock, delete — requires admin:manage on the server. An
  // admin READER used to see all of those buttons and get a 403 on pressing
  // one; now the controls say so up front.
  const { hasPermission } = useAuth();
  // One switch per action (Role Management → User Management): manage = New user / Unlock,
  // edit = Edit / Reset password / Activate-Deactivate, delete = Delete, export = CSV.
  const canManage = hasPermission('admin_users:manage');
  const canEdit   = hasPermission('admin_users:edit');
  const canDelete = hasPermission('admin_users:delete');
  const canExport = hasPermission('admin_users:export');
  const deny = (a) => `You do not have permission for this (admin_users:${a}).`;
  const denyTitle = deny('manage');

  const [tab, setTab] = useState('users');

  const [users,   setUsers]   = useState([]);
  const [roles,   setRoles]   = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);

  const [query,      setQuery]      = useState('');
  const [roleFilter, setRoleFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [sort, setSort] = useState({ key: 'created_at', dir: 'desc' });

  const [modal,  setModal]  = useState(null); // create | edit | reset | perms | delete
  const [target, setTarget] = useState(null);
  const [form,   setForm]   = useState({ username: '', email: '', full_name: '', password: '', role_ids: [] });
  const [resetPw, setResetPw] = useState('');
  const [saving,  setSaving]  = useState(false);

  const [userPerms, setUserPerms] = useState(null);

  // ── load ──────────────────────────────────────────────────────────────────
  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    // allSettled, not all: a failure in the roles call used to blank the user
    // list as well. Each half now reports its own problem and the page still
    // shows whatever did load.
    const [ur, rr] = await Promise.allSettled([adminApi.getUsers(), adminApi.getRoles()]);
    if (ur.status === 'fulfilled') setUsers(ur.value.data);
    else setLoadError(ur.reason?.response?.data?.error || ur.reason?.message || 'Failed to load users');
    if (rr.status === 'fulfilled') setRoles(rr.value.data);
    else toast.error(`Roles could not be loaded: ${rr.reason?.response?.data?.error || rr.reason?.message}`);
    setLoading(false);
  }, []);

  useEffect(() => { load(); }, [load]);

  // ── filter / sort ─────────────────────────────────────────────────────────
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    let list = users.filter(u => {
      if (q && !`${u.full_name} ${u.username} ${u.email} ${u.roles || ''}`.toLowerCase().includes(q)) return false;
      if (roleFilter && !(u.roles || '').split(', ').includes(roleFilter)) return false;
      if (statusFilter === 'active'   && !u.is_active) return false;
      if (statusFilter === 'inactive' &&  u.is_active) return false;
      if (statusFilter === 'locked'   && !u.is_locked) return false;
      if (statusFilter === 'noroles'  && (u.roles || '').length) return false;
      if (statusFilter === 'mustchange' && !u.must_change_password) return false;
      return true;
    });
    const { key, dir } = sort;
    list = [...list].sort((a, b) => {
      let x = a[key], y = b[key];
      if (key === 'last_login' || key === 'created_at') { x = x ? new Date(x).getTime() : 0; y = y ? new Date(y).getTime() : 0; }
      if (typeof x === 'string') { x = x.toLowerCase(); y = (y || '').toLowerCase(); }
      if (x === y) return 0;
      return (x > y ? 1 : -1) * (dir === 'asc' ? 1 : -1);
    });
    return list;
  }, [users, query, roleFilter, statusFilter, sort]);

  const counts = useMemo(() => ({
    total:      users.length,
    active:     users.filter(u => u.is_active).length,
    inactive:   users.filter(u => !u.is_active).length,
    locked:     users.filter(u => u.is_locked).length,
    noRoles:    users.filter(u => !(u.roles || '').length).length,
    mustChange: users.filter(u => u.must_change_password).length,
  }), [users]);

  const toggleSort = (key) => setSort(s => ({ key, dir: s.key === key && s.dir === 'asc' ? 'desc' : 'asc' }));

  // ── actions ───────────────────────────────────────────────────────────────
  const openCreate = () => {
    setForm({ username: '', email: '', full_name: '', password: '', role_ids: [] });
    setModal('create');
  };
  const openEdit = (u) => {
    setTarget(u);
    // role_ids comes straight from the API. The old code reverse-matched the
    // display string by splitting on ', ' — the same separator that sits
    // between two role NAMES — so multi-role users lost roles on every save.
    setForm({
      username: u.username, email: u.email, full_name: u.full_name,
      // Blank on open and only sent when typed into — saving the form must not
      // re-hash or clear the password the account already has.
      password: '',
      is_active: u.is_active, must_change_password: u.must_change_password,
      role_ids: u.role_ids || [],
    });
    setModal('edit');
  };
  const openReset = (u) => { setTarget(u); setResetPw(''); setModal('reset'); };
  const openDelete = (u) => { setTarget(u); setModal('delete'); };

  const openPerms = async (u) => {
    setTarget(u); setUserPerms(null); setModal('perms');
    try {
      const r = await adminApi.getUserPerms(u.id);
      setUserPerms(r.data);
    } catch (err) {
      toast.error(err.response?.data?.error || 'Could not load permissions');
      setUserPerms([]);
    }
  };

  const toggleRole = (id) => setForm(f => ({
    ...f,
    role_ids: f.role_ids.includes(id) ? f.role_ids.filter(x => x !== id) : [...f.role_ids, id],
  }));

  const wrap = async (fn, okMsg) => {
    setSaving(true);
    try {
      await fn();
      if (okMsg) toast.success(okMsg);
      setModal(null);
      await load();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Request failed');
    } finally { setSaving(false); }
  };

  const handleCreate = (e) => {
    e.preventDefault();
    const problem = passwordProblem(form.password);
    if (problem) { toast.error(problem); return; }
    wrap(() => adminApi.createUser({ ...form, must_change_password: true }), 'User created');
  };

  const handleEdit = (e) => {
    e.preventDefault();
    const nameProblem = usernameProblem(form.username);
    if (nameProblem) { toast.error(nameProblem); return; }
    if (form.password) {
      const problem = passwordProblem(form.password);
      if (problem) { toast.error(problem); return; }
    }
    const renamed = (form.username || '').trim().toLowerCase() !== (target.username || '').toLowerCase();
    wrap(() => adminApi.updateUser(target.id, {
      username: (form.username || '').trim().toLowerCase(),
      email: form.email, full_name: form.full_name,
      is_active: form.is_active, must_change_password: form.must_change_password,
      role_ids: form.role_ids,
      // Omitted entirely when blank, so the server never sees an empty password.
      ...(form.password ? { password: form.password } : {}),
    }), renamed || form.password
        ? 'User updated — existing sessions signed out'
        : 'User updated');
  };

  const handleReset = (e) => {
    e.preventDefault();
    const problem = passwordProblem(resetPw);
    if (problem) { toast.error(problem); return; }
    wrap(() => adminApi.resetPassword(target.id, resetPw), 'Password reset — user must change it at next login');
  };

  const toggleActive = (u) => wrap(
    () => adminApi.updateUser(u.id, { is_active: !u.is_active }),
    u.is_active ? 'User deactivated' : 'User activated');

  const unlock = (u) => wrap(() => adminApi.unlockUser(u.id), `${u.username} unlocked`);

  const handleDelete = () => wrap(() => adminApi.deleteUser(target.id), 'User deleted');

  const exportCsv = () => {
    const cols = ['full_name', 'username', 'email', 'roles', 'is_active', 'is_locked',
                  'must_change_password', 'perm_count', 'last_login', 'last_ip', 'created_at'];
    const esc = (v) => {
      const s = v === null || v === undefined ? '' : String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const csv = [cols.join(','), ...shown.map(u => cols.map(c => esc(u[c])).join(','))].join('\r\n');
    const url = URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `users_${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  // ── effective-permission grouping for the drawer ──────────────────────────
  const permsByModule = useMemo(() => {
    if (!userPerms) return [];
    const map = new Map();
    for (const p of userPerms) {
      if (!map.has(p.module)) map.set(p.module, { module: p.module, actions: [] });
      map.get(p.module).actions.push(p);
    }
    return [...map.values()].sort((a, b) => a.module.localeCompare(b.module));
  }, [userPerms]);

  const Th = ({ label, sortKey, className = '' }) => (
    <th className={`px-2.5 py-1.5 text-left text-[10px] font-semibold text-content-muted uppercase tracking-wide bg-subtle ${className}`}>
      {sortKey ? (
        <button onClick={() => toggleSort(sortKey)} className="flex items-center gap-1 hover:text-content">
          {label}
          <ArrowUpDown size={9} className={sort.key === sortKey ? 'text-brand' : 'opacity-40'} />
        </button>
      ) : label}
    </th>
  );

  return (
    <div className="flex-1 min-h-0 flex flex-col gap-3">
      {/* ── header ───────────────────────────────────────────────────────── */}
      <div className="shrink-0 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-base font-semibold text-content flex items-center gap-1.5">
            <UserCheck size={15} className="text-brand shrink-0" /> User Management
          </h1>
          <p className="text-xs text-content-muted mt-0.5">
            {counts.total} accounts · {counts.active} active · {counts.inactive} inactive
            {counts.locked > 0 && <span className="text-danger"> · {counts.locked} locked</span>}
            {counts.noRoles > 0 && <span className="text-warning"> · {counts.noRoles} with no role</span>}
          </p>
        </div>
        <div className="flex items-center gap-1.5">
          <div className="flex rounded-lg border border-line overflow-hidden">
            {[['users', 'Users', UsersIcon], ['activity', 'Activity', Activity]].map(([k, lbl, Icon]) => (
              <button key={k} onClick={() => setTab(k)}
                className={`flex items-center gap-1.5 px-2.5 py-1.5 text-[11px] font-medium
                  ${tab === k ? 'bg-brand text-white' : 'bg-card text-content-secondary hover:bg-raised'}`}>
                <Icon size={11} /> {lbl}
              </button>
            ))}
          </div>
          <button onClick={load} title="Reload"
            className="p-1.5 rounded-lg border border-line text-content-muted hover:text-content hover:bg-raised">
            <RefreshCw size={12} className={loading ? 'animate-spin' : ''} />
          </button>
          {tab === 'users' && (
            <>
              <button onClick={exportCsv} disabled={!shown.length || !canExport} title={canExport ? undefined : deny('export')}
                className="flex items-center gap-1.5 px-2.5 py-1.5 border border-line rounded-lg text-[11px]
                           font-medium text-content-secondary hover:bg-raised disabled:opacity-40">
                <Download size={11} /> CSV
              </button>
              <button onClick={openCreate} disabled={!canManage}
                title={canManage ? undefined : denyTitle}
                className="flex items-center gap-1.5 px-3 py-1.5 bg-brand text-white rounded-lg text-xs font-medium hover:bg-brand-hover disabled:opacity-40 disabled:cursor-not-allowed">
                <Plus size={12} /> New User
              </button>
            </>
          )}
        </div>
      </div>

      {loadError && (
        <div className="shrink-0 flex items-start gap-2 px-3 py-2 rounded-lg border border-danger/40 bg-danger/10 text-[11.5px] text-danger">
          <AlertTriangle size={13} className="mt-0.5 shrink-0" />
          <div>
            <strong className="font-semibold">Users could not be loaded.</strong> {loadError}
            <div className="text-content-muted mt-0.5">
              If this says “Internal server error”, the planning service needs restarting to pick up the
              latest admin routes.
            </div>
          </div>
        </div>
      )}

      {tab === 'users' ? (
        <div className="flex-1 min-h-0 bg-card border border-line rounded-lg shadow-sm overflow-hidden flex flex-col">
          {/* filters */}
          <div className="shrink-0 flex flex-wrap items-center gap-2 px-2.5 py-1.5 border-b border-line bg-subtle">
            <div className="relative w-56">
              <Search size={11} className="absolute left-2 top-1/2 -translate-y-1/2 text-content-muted" />
              <input value={query} onChange={e => setQuery(e.target.value)}
                placeholder="Search name, username, email, role…"
                className="w-full pl-6 pr-6 py-1 text-[11px] bg-card border border-line rounded
                           text-content placeholder:text-content-muted focus:outline-none focus:border-brand" />
              {query && (
                <button onClick={() => setQuery('')}
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 text-content-muted hover:text-content"><X size={11} /></button>
              )}
            </div>

            <select value={roleFilter} onChange={e => setRoleFilter(e.target.value)}
              className="text-[11px] bg-card border border-line rounded px-1.5 py-1 text-content-secondary">
              <option value="">All roles</option>
              {roles.map(r => <option key={r.id} value={r.name}>{r.name}</option>)}
            </select>

            <select value={statusFilter} onChange={e => setStatusFilter(e.target.value)}
              className="text-[11px] bg-card border border-line rounded px-1.5 py-1 text-content-secondary">
              <option value="">Any status</option>
              <option value="active">Active ({counts.active})</option>
              <option value="inactive">Inactive ({counts.inactive})</option>
              <option value="locked">Locked out ({counts.locked})</option>
              <option value="mustchange">Must change password ({counts.mustChange})</option>
              <option value="noroles">No roles ({counts.noRoles})</option>
            </select>

            <span className="text-[11px] text-content-muted ml-auto">
              {loading ? 'Loading…' : `${shown.length} of ${users.length} shown`}
            </span>
          </div>

          {loading ? (
            <div className="flex-1 flex items-center justify-center text-content-muted text-sm">Loading…</div>
          ) : (
            <div className="flex-1 overflow-auto">
              <table className="text-[11px] whitespace-nowrap border-collapse w-max min-w-full">
                <thead className="sticky top-0 z-10">
                  <tr className="bg-subtle border-b border-line">
                    <Th label="#" />
                    <Th label="Full Name" sortKey="full_name" />
                    <Th label="Username" sortKey="username" />
                    <Th label="Email" sortKey="email" className="hidden md:table-cell" />
                    <Th label="Roles" />
                    <Th label="Perms" sortKey="perm_count" />
                    <Th label="Status" sortKey="is_active" />
                    <Th label="Last Login" sortKey="last_login" className="hidden lg:table-cell" />
                    <Th label="Actions" />
                  </tr>
                </thead>
                <tbody>
                  {shown.map((u, i) => (
                    <tr key={u.id}
                      className={`border-b border-line/60 hover:bg-brand/5 transition-colors ${!u.is_active ? 'opacity-60' : ''}`}>
                      <td className="px-2.5 py-1 text-content-muted text-[10px]">{i + 1}</td>
                      <td className="px-2.5 py-1 text-content font-medium">
                        {u.full_name}
                        {u.must_change_password && (
                          <span title="Will be forced to change password at next login"
                            className="ml-2 text-[9px] text-warning bg-warning/10 px-1.5 py-0 rounded">must change pw</span>
                        )}
                      </td>
                      <td className="px-2.5 py-1 text-content-body font-mono">{u.username}</td>
                      <td className="px-2.5 py-1 text-content-body hidden md:table-cell">{u.email}</td>
                      <td className="px-2.5 py-1">
                        <div className="flex flex-wrap gap-1">
                          {u.roles
                            ? u.roles.split(', ').map(r => <RoleBadge key={r} name={r} />)
                            : <span className="text-[10px] text-warning">No roles — cannot use the app</span>}
                        </div>
                      </td>
                      <td className="px-2.5 py-1">
                        <button onClick={() => openPerms(u)}
                          title="Show this user's effective permissions"
                          className="text-brand hover:underline font-mono">{u.perm_count ?? 0}</button>
                      </td>
                      <td className="px-2.5 py-1">
                        {u.is_locked ? (
                          <span title={`Locked until ${fmtDate(u.locked_until)} after ${u.failed_attempts} failed attempts`}
                            className="text-[10px] px-1.5 py-0 rounded-full font-semibold bg-danger/15 text-danger inline-flex items-center gap-1">
                            <Lock size={9} /> Locked
                          </span>
                        ) : (
                          <span className={`text-[10px] px-1.5 py-0 rounded-full font-semibold
                            ${u.is_active ? 'bg-success/15 text-success' : 'bg-danger/15 text-danger'}`}>
                            {u.is_active ? 'Active' : 'Inactive'}
                          </span>
                        )}
                      </td>
                      <td className="px-2.5 py-1 text-content-muted hidden lg:table-cell">
                        {u.last_login ? fmtDate(u.last_login) : 'never'}
                        {u.last_ip && <span className="ml-1 text-[10px] opacity-60">{u.last_ip}</span>}
                      </td>
                      <td className="px-2.5 py-1">
                        <div className="flex items-center gap-0.5">
                          <button onClick={() => openEdit(u)} disabled={!canEdit}
                            title={canEdit ? 'Edit name, email, roles' : deny('edit')}
                            className="p-1.5 rounded hover:bg-raised text-content-muted hover:text-brand disabled:opacity-30"><Pencil size={13} /></button>
                          <button onClick={() => openPerms(u)} title="Effective permissions"
                            className="p-1.5 rounded hover:bg-raised text-content-muted hover:text-brand"><ShieldCheck size={13} /></button>
                          <button onClick={() => openReset(u)} disabled={!canEdit}
                            title={canEdit ? 'Reset password' : deny('edit')}
                            className="p-1.5 rounded hover:bg-raised text-content-muted hover:text-warning disabled:opacity-30"><KeyRound size={13} /></button>
                          {u.is_locked && (
                            <button onClick={() => unlock(u)} disabled={!canManage}
                              title={canManage ? 'Clear the failed-login lockout' : denyTitle}
                              className="p-1.5 rounded hover:bg-raised text-danger hover:text-danger disabled:opacity-30"><Unlock size={13} /></button>
                          )}
                          <button onClick={() => toggleActive(u)} disabled={!canEdit}
                            title={canEdit ? (u.is_active ? 'Deactivate' : 'Activate') : deny('edit')}
                            className={`p-1.5 rounded hover:bg-raised disabled:opacity-30 ${u.is_active ? 'text-content-muted hover:text-danger' : 'text-success'}`}>
                            {u.is_active ? <UserX size={13} /> : <UserCheck size={13} />}
                          </button>
                          <button onClick={() => openDelete(u)} disabled={!canDelete}
                            title={canDelete ? 'Delete account permanently' : deny('delete')}
                            className="p-1.5 rounded hover:bg-danger/10 text-content-muted hover:text-danger disabled:opacity-30"><Trash2 size={13} /></button>
                        </div>
                      </td>
                    </tr>
                  ))}
                  {!shown.length && (
                    <tr><td colSpan={9} className="text-center py-12 text-content-muted">
                      {users.length ? 'No account matches these filters.' : 'No users found.'}
                    </td></tr>
                  )}
                </tbody>
              </table>
            </div>
          )}
        </div>
      ) : (
        <ActivityTab />
      )}

      {/* ── create ───────────────────────────────────────────────────────── */}
      {modal === 'create' && (
        <Modal title="Create New User" onClose={() => setModal(null)}>
          <form onSubmit={handleCreate} className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-content-secondary mb-1">Full Name *</label>
                <input className={inputCls} required value={form.full_name}
                  onChange={e => setForm(f => ({ ...f, full_name: e.target.value }))} />
              </div>
              <div>
                <label className="block text-xs font-medium text-content-secondary mb-1">Username *</label>
                <input className={inputCls} required value={form.username}
                  onChange={e => setForm(f => ({ ...f, username: e.target.value }))} />
                <p className="text-[10px] text-content-muted mt-1">Stored lower-case; used to sign in.</p>
              </div>
            </div>
            <div>
              <label className="block text-xs font-medium text-content-secondary mb-1">Email *</label>
              <input type="email" className={inputCls} required value={form.email}
                onChange={e => setForm(f => ({ ...f, email: e.target.value }))} />
              <p className="text-[10px] text-content-muted mt-1">Password-reset links are sent here.</p>
            </div>
            <PasswordField label="Initial Password *" value={form.password}
              onChange={v => setForm(f => ({ ...f, password: v }))} />
            <RolePicker roles={roles} selected={form.role_ids} onToggle={toggleRole} />
            <button type="submit" disabled={saving}
              className="w-full bg-brand text-white py-1.5 rounded-lg text-xs font-medium hover:bg-brand-hover disabled:opacity-60">
              {saving ? 'Creating…' : 'Create User'}
            </button>
            <p className="text-[10px] text-content-muted text-center">
              The account is created with “must change password”, so this password is only used once.
            </p>
          </form>
        </Modal>
      )}

      {/* ── edit ─────────────────────────────────────────────────────────── */}
      {modal === 'edit' && target && (
        <Modal title={`Edit — ${target.username}`} onClose={() => setModal(null)}>
          <form onSubmit={handleEdit} className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-content-secondary mb-1">Full Name</label>
                <input className={inputCls} value={form.full_name}
                  onChange={e => setForm(f => ({ ...f, full_name: e.target.value }))} />
              </div>
              <div>
                <label className="block text-xs font-medium text-content-secondary mb-1">Username</label>
                <input className={inputCls} required value={form.username || ''}
                  onChange={e => setForm(f => ({ ...f, username: e.target.value }))} />
                {(form.username || '').trim().toLowerCase() !== (target.username || '').toLowerCase() && (
                  <p className="text-[10px] text-warning mt-1">
                    Signs in as <span className="font-medium">{(form.username || '').trim().toLowerCase() || '—'}</span> after saving.
                  </p>
                )}
              </div>
            </div>
            <div>
              <label className="block text-xs font-medium text-content-secondary mb-1">Email</label>
              <input type="email" className={inputCls} value={form.email}
                onChange={e => setForm(f => ({ ...f, email: e.target.value }))} />
            </div>
            <PasswordField label="Set New Password" optional
              placeholder="Leave blank to keep the current password"
              value={form.password || ''}
              onChange={v => setForm(f => ({ ...f, password: v }))} />
            <div className="flex flex-wrap gap-4">
              <label className="flex items-center gap-2 text-xs text-content-body">
                <input type="checkbox" checked={!!form.is_active} className="rounded"
                  onChange={e => setForm(f => ({ ...f, is_active: e.target.checked }))} />
                Account active
              </label>
              <label className="flex items-center gap-2 text-xs text-content-body">
                <input type="checkbox" checked={!!form.must_change_password} className="rounded"
                  onChange={e => setForm(f => ({ ...f, must_change_password: e.target.checked }))} />
                Force password change at next login
              </label>
            </div>
            <RolePicker roles={roles} selected={form.role_ids} onToggle={toggleRole} />
            <button type="submit" disabled={saving}
              className="w-full bg-brand text-white py-1.5 rounded-lg text-xs font-medium hover:bg-brand-hover disabled:opacity-60">
              {saving ? 'Saving…' : 'Save Changes'}
            </button>
            <p className="text-[10px] text-content-muted text-center">
              Changing the username or setting a password signs {target.full_name || target.username} out
              of every device. Tick “force password change” to make the new password one-use.
            </p>
          </form>
        </Modal>
      )}

      {/* ── reset password ───────────────────────────────────────────────── */}
      {modal === 'reset' && target && (
        <Modal title={`Reset Password — ${target.username}`} onClose={() => setModal(null)}>
          <form onSubmit={handleReset} className="space-y-3">
            <p className="text-xs text-content-body">
              Sets a temporary password and clears any lockout on next sign-in. {target.full_name} will
              be required to choose a new one immediately.
            </p>
            <PasswordField label="New Password *" value={resetPw} onChange={setResetPw} autoFocus />
            <button type="submit" disabled={saving}
              className="w-full bg-warning text-white py-1.5 rounded-lg text-xs font-medium hover:opacity-90 disabled:opacity-60">
              {saving ? 'Resetting…' : 'Reset Password'}
            </button>
          </form>
        </Modal>
      )}

      {/* ── delete ───────────────────────────────────────────────────────── */}
      {modal === 'delete' && target && (
        <Modal title={`Delete ${target.username}?`} onClose={() => setModal(null)}>
          <div className="space-y-3 text-xs text-content-body">
            <div className="flex items-start gap-2 p-2.5 rounded-lg border border-danger/40 bg-danger/10">
              <AlertTriangle size={14} className="text-danger mt-0.5 shrink-0" />
              <p className="text-content-body">
                This permanently removes the account, its role assignments and its sessions.
                The audit-log history of what it did is kept.
              </p>
            </div>
            <p className="text-content-muted">
              Deactivating instead keeps the account recoverable and is usually the better answer —
              use delete for accounts created by mistake.
            </p>
            <div className="flex gap-2">
              <button onClick={() => { toggleActive(target); }} disabled={saving || !target.is_active || !canEdit}
                className="flex-1 border border-line py-1.5 rounded-lg text-xs font-medium text-content-secondary hover:bg-raised disabled:opacity-40">
                Deactivate instead
              </button>
              <button onClick={handleDelete} disabled={saving}
                className="flex-1 bg-danger text-white py-1.5 rounded-lg text-xs font-medium hover:opacity-90 disabled:opacity-60">
                {saving ? 'Deleting…' : 'Delete permanently'}
              </button>
            </div>
          </div>
        </Modal>
      )}

      {/* ── effective permissions ────────────────────────────────────────── */}
      {modal === 'perms' && target && (
        <Modal title={`Effective permissions — ${target.full_name}`} onClose={() => setModal(null)} wide>
          {!userPerms ? (
            <div className="py-8 text-center text-content-muted text-xs">Loading…</div>
          ) : !userPerms.length ? (
            <div className="py-8 text-center text-content-muted text-xs">
              This account holds no permissions. It can sign in but every page will refuse it.
            </div>
          ) : (
            <div className="space-y-2">
              <p className="text-[11px] text-content-muted">
                {userPerms.length} permissions across {permsByModule.length} modules, from{' '}
                {target.roles || 'no roles'}. “Granted by” names the role that supplies each one, which is
                what to change if a capability needs removing.
              </p>
              <table className="w-full text-[11px]">
                <thead>
                  <tr className="bg-subtle border-b border-line">
                    <th className="text-left px-2 py-1 text-[10px] font-semibold text-content-muted uppercase">Module</th>
                    <th className="text-left px-2 py-1 text-[10px] font-semibold text-content-muted uppercase">Actions</th>
                    <th className="text-left px-2 py-1 text-[10px] font-semibold text-content-muted uppercase">Granted by</th>
                  </tr>
                </thead>
                <tbody>
                  {permsByModule.map(m => (
                    <tr key={m.module} className="border-b border-line/60">
                      <td className="px-2 py-1 font-mono text-content-body">{m.module}</td>
                      <td className="px-2 py-1">
                        <div className="flex flex-wrap gap-1">
                          {m.actions.map(a => (
                            <span key={a.action} title={a.description}
                              className={`text-[9.5px] px-1.5 py-0.5 rounded-full font-medium
                                ${a.action === 'delete' ? 'bg-danger/15 text-danger' : 'bg-brand/15 text-brand'}`}>
                              {ACTION_LABELS[a.action] || a.action}
                            </span>
                          ))}
                        </div>
                      </td>
                      <td className="px-2 py-1 text-content-muted">
                        {[...new Set(m.actions.flatMap(a => (a.granted_by || '').split(', ')))].filter(Boolean).join(', ')}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Modal>
      )}
    </div>
  );
}

// ── role picker ─────────────────────────────────────────────────────────────
function RolePicker({ roles, selected, onToggle }) {
  return (
    <div>
      <label className="block text-xs font-medium text-content-secondary mb-1.5">
        Roles {!selected.length && <span className="text-warning font-normal">— none selected; the account will not be able to use the app</span>}
      </label>
      <div className="flex flex-wrap gap-2">
        {roles.map(r => (
          <button type="button" key={r.id} onClick={() => onToggle(r.id)}
            title={`${r.description || r.name} · ${(r.permissions || []).length} permissions`}
            className={`text-xs px-3 py-1.5 rounded-lg border font-medium transition
              ${selected.includes(r.id)
                ? 'bg-brand border-brand text-white'
                : 'border-line text-content-secondary hover:border-brand'}`}>
            {r.name}
            <span className="ml-1.5 opacity-60 text-[10px]">{(r.permissions || []).length}</span>
          </button>
        ))}
        {!roles.length && <span className="text-[11px] text-danger">Roles failed to load — reload the page.</span>}
      </div>
    </div>
  );
}

// ── activity (audit log) ────────────────────────────────────────────────────
const STATUS_TONE = {
  success: 'bg-success/15 text-success',
  failed:  'bg-danger/15 text-danger',
  blocked: 'bg-warning/15 text-warning',
};

function ActivityTab() {
  const [rows, setRows]   = useState([]);
  const [total, setTotal] = useState(0);
  const [page, setPage]   = useState(1);
  const [actions, setActions] = useState([]);
  const [filter, setFilter]   = useState({ action: '', status: '', username: '' });
  const [loading, setLoading] = useState(true);
  const limit = 50;

  useEffect(() => {
    adminApi.getAuditActions().then(r => setActions(r.data)).catch(() => {});
  }, []);

  useEffect(() => {
    let live = true;
    setLoading(true);
    adminApi.getAuditLog({ page, limit, ...Object.fromEntries(Object.entries(filter).filter(([, v]) => v)) })
      .then(r => { if (!live) return; setRows(r.data.data); setTotal(r.data.total); })
      .catch(err => { if (live) toast.error(err.response?.data?.error || 'Could not load the activity log'); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [page, filter]);

  const pages = Math.max(Math.ceil(total / limit), 1);
  const set = (k, v) => { setPage(1); setFilter(f => ({ ...f, [k]: v })); };

  return (
    <div className="flex-1 min-h-0 bg-card border border-line rounded-lg shadow-sm overflow-hidden flex flex-col">
      <div className="shrink-0 flex flex-wrap items-center gap-2 px-2.5 py-1.5 border-b border-line bg-subtle">
        <select value={filter.action} onChange={e => set('action', e.target.value)}
          className="text-[11px] bg-card border border-line rounded px-1.5 py-1 text-content-secondary">
          <option value="">All actions</option>
          {actions.map(a => <option key={a.action} value={a.action}>{a.action} ({a.n})</option>)}
        </select>
        <select value={filter.status} onChange={e => set('status', e.target.value)}
          className="text-[11px] bg-card border border-line rounded px-1.5 py-1 text-content-secondary">
          <option value="">Any result</option>
          <option value="success">success</option>
          <option value="failed">failed</option>
          <option value="blocked">blocked</option>
        </select>
        <input value={filter.username} onChange={e => set('username', e.target.value)}
          placeholder="username (exact)"
          className="text-[11px] bg-card border border-line rounded px-2 py-1 text-content w-40
                     placeholder:text-content-muted focus:outline-none focus:border-brand" />
        <span className="text-[11px] text-content-muted ml-auto flex items-center gap-2">
          {loading ? 'Loading…' : `${total.toLocaleString('en-IN')} entries`}
          <button onClick={() => setPage(p => Math.max(1, p - 1))} disabled={page <= 1}
            className="px-1.5 py-0.5 border border-line rounded disabled:opacity-30 hover:bg-raised">‹</button>
          <span>{page} / {pages}</span>
          <button onClick={() => setPage(p => Math.min(pages, p + 1))} disabled={page >= pages}
            className="px-1.5 py-0.5 border border-line rounded disabled:opacity-30 hover:bg-raised">›</button>
        </span>
      </div>
      <div className="flex-1 overflow-auto">
        <table className="text-[11px] whitespace-nowrap w-max min-w-full">
          <thead className="sticky top-0 z-10">
            <tr className="bg-subtle border-b border-line">
              {['When', 'User', 'Action', 'Resource', 'Result', 'IP', 'Details'].map(h => (
                <th key={h} className="px-2.5 py-1.5 text-left text-[10px] font-semibold text-content-muted uppercase tracking-wide bg-subtle">{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map(r => (
              <tr key={r.id} className="border-b border-line/60 hover:bg-brand/5">
                <td className="px-2.5 py-1 text-content-muted">{fmtDate(r.created_at)}</td>
                <td className="px-2.5 py-1 text-content-body font-mono">{r.username || '—'}</td>
                <td className="px-2.5 py-1 text-content font-medium">{r.action}</td>
                <td className="px-2.5 py-1 text-content-body">{r.resource || '—'}</td>
                <td className="px-2.5 py-1">
                  <span className={`text-[10px] px-1.5 py-0 rounded-full font-semibold ${STATUS_TONE[r.status] || 'bg-subtle text-content-secondary'}`}>
                    {r.status}
                  </span>
                </td>
                <td className="px-2.5 py-1 text-content-muted font-mono">{r.ip_address || '—'}</td>
                <td className="px-2.5 py-1 text-content-muted max-w-[280px] truncate" title={r.details || ''}>{r.details || '—'}</td>
              </tr>
            ))}
            {!rows.length && !loading && (
              <tr><td colSpan={7} className="text-center py-12 text-content-muted">No activity matches these filters.</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
