/* Owner + "Who can see this" of a schedule (db-scripts/584), as the Dump Scheduler shows them. Moved out of
 * DumpScheduler.jsx on 18-Dec-2026 so Report Snapshots offers the same picker. The server (dump_sched_rules
 * normalise_owner / normalise_sharing) has the last word: only the owner or an administrator changes sharing,
 * and only an administrator changes the owner. */
import React, { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { getDumpInstance, getDumpUsers, getAdminRoleNames } from '../../services/api';

export const SHARE_MODES = [
  { key: 'private',  label: 'Private',  tip: 'Only you (the owner) and administrators can see this schedule.' },
  { key: 'users',    label: 'Users',    tip: 'Pick people by name, and whether each one can only view it or also run and edit it.' },
  { key: 'roles',    label: 'Roles',    tip: 'Everyone holding one of the picked roles can see, run and edit it.' },
  { key: 'everyone', label: 'Everyone', tip: 'Everybody who can open the Dump Scheduler sees it — view only, or run and edit too.' },
];

/* The form fields this block reads and writes, from a Dump Scheduler row (or a blank new one). */
export const sharingFromRow = (s, myName = '') => ({
  owner: s ? (s.OWNER_USERNAME || '') : myName,
  visibility: s?.VISIBILITY || 'private',
  allowedRoles: Array.isArray(s?.ALLOWED_ROLES) ? s.ALLOWED_ROLES : [],
  sharedUsers: Array.isArray(s?.SHARED_USERS)
    ? s.SHARED_USERS.map(x => ({ username: x.username, access: x.access === 'edit' ? 'edit' : 'view' })) : [],
  everyoneAccess: s?.EVERYONE_ACCESS === 'edit' ? 'edit' : 'view',
  myAccess: s?.MY_ACCESS || 'owner',
});

/* The request keys for a save. Owner only from an administrator: leaving it out keeps the stored one. */
export const sharingBody = (form, anyOwner) => ({
  visibility: form.visibility || 'private',
  allowedRoles: form.visibility === 'roles' ? (form.allowedRoles || []) : [],
  sharedUsers: form.visibility === 'users' ? (form.sharedUsers || []) : [],
  everyoneAccess: form.everyoneAccess === 'edit' ? 'edit' : 'view',
  ...(anyOwner ? { owner: form.owner || '' } : {}),
});

/* Why a save must wait, or '' - only for whoever may change sharing. */
export const sharingProblem = (form, anyOwner) => {
  if ((form.myAccess || 'owner') !== 'owner' && !anyOwner) return '';
  if (form.visibility === 'users' && !(form.sharedUsers || []).length) return 'Add at least one user to share with, or choose Private';
  if (form.visibility === 'roles' && !(form.allowedRoles || []).length) return 'Pick at least one role to share with, or choose Private';
  return '';
};

/* Who may do what, the user list and the role names - what the Dump Scheduler page loads at start. */
export function useSharingOptions(enabled = true) {
  const [o, setO] = useState({ can: { anyOwner: false, share: true }, myName: '', myRoles: [], users: [], roles: [], ready: false });
  useEffect(() => {
    if (!enabled) return undefined;
    let on = true;
    Promise.all([getDumpInstance().then(r => r.data).catch(() => ({})), getDumpUsers(), getAdminRoleNames()])
      .then(([inst, users, roles]) => on && setO({
        can: inst?.can || { anyOwner: false, share: true }, myName: inst?.username || '',
        myRoles: Array.isArray(inst?.roles) ? inst.roles : [], users, roles, ready: true }));
    return () => { on = false; };
  }, [enabled]);
  return o;
}

export default function OwnerShare({ form, setForm, canManage = true, canAnyOwner = false, userOptions = [],
                                     myName = '', roleOptions = [], myRoles = [], shareAvailable = true }) {
  const set = (patch) => setForm(f => ({ ...f, ...patch }));
  // Sharing is the owner's call (or an administrator's) — a new schedule and a copy are the caller's own.
  const canShare = canManage && (canAnyOwner || (form.myAccess || 'owner') === 'owner');
  const [userQuery, setUserQuery] = useState('');
  const [shareErr, setShareErr] = useState('');
  const ownerKey = String(form.owner || myName || '').toLowerCase();
  const pickedKeys = new Set((form.sharedUsers || []).map(x => x.username.toLowerCase()));
  // Users who can still be added: not the owner, not already on the list.
  const pickable = userOptions.filter(u => {
    const k = u.username.toLowerCase();
    return k !== ownerKey && !pickedKeys.has(k);
  });
  const addShareUser = (raw) => {
    const q = String(raw || '').trim();
    if (!q) return;
    const ql = q.toLowerCase();
    // Match a login exactly, else a unique display-name match; with no user list, take the login as typed.
    const exact = userOptions.find(u => u.username.toLowerCase() === ql);
    const byName = userOptions.filter(u => (u.full_name || '').toLowerCase() === ql);
    const hit = exact || (byName.length === 1 ? byName[0] : null);
    const login = hit ? hit.username : (userOptions.length ? null : q);
    if (!login) { setShareErr(`No user called “${q}”.`); return; }
    if (login.toLowerCase() === ownerKey) { setShareErr('That is the owner — they already see it.'); return; }
    if (pickedKeys.has(login.toLowerCase())) { setShareErr(`${login} is already on the list.`); return; }
    setShareErr('');
    setUserQuery('');
    setForm(f => ({ ...f, sharedUsers: [...(f.sharedUsers || []), { username: login, access: 'view' }] }));
  };

  return (
    <>
          {/* ── Who this schedule belongs to ────────────────────────────────
              Everything in this list used to be visible to everyone who could
              open the page, so a planogram dump, a MIS health check and a
              monthly stock dump sat together with no way to tell whose was
              whose — or to stop the wrong person running one.

              A schedule now has an OWNER, who sees and runs it; administrators
              see everybody's; and the roles below hand it to a TEAM as well. */}
          <div className="mt-4 pt-3 border-t border-gray-100">
            <div className="flex items-baseline justify-between">
              <label className="text-xs font-semibold text-gray-700">Owner</label>
              <span className="text-[11px] text-gray-400">
                {canAnyOwner ? 'administrators can reassign' : 'you'}
              </span>
            </div>
            {canAnyOwner ? (
              <>
                <select value={form.owner || ''} onChange={e => set({ owner: e.target.value })}
                  disabled={!canManage}
                  className="mt-1 w-full px-2.5 py-1.5 rounded-lg border border-gray-300 text-sm disabled:opacity-50">
                  {/* Unassigned is a real choice, not a blank: it is what every row
                      db-scripts/324 could not seed an owner for already reads as,
                      and it means administrators only. */}
                  <option value="">— unassigned (administrators only) —</option>
                  {myName && !userOptions.some(u => u.username === myName) && (
                    <option value={myName}>{myName} (you)</option>
                  )}
                  {userOptions.map(u => (
                    <option key={u.username} value={u.username}>
                      {u.full_name ? `${u.full_name} (${u.username})` : u.username}
                      {u.username === myName ? ' — you' : ''}
                    </option>
                  ))}
                </select>
                <p className="text-[11px] text-gray-500 mt-1">
                  The owner sees this schedule in their own list and can run, edit and delete it.
                  You see it either way.
                </p>
              </>
            ) : (
              <p className="text-[11px] text-gray-500 mt-0.5">
                {form.owner && form.owner !== myName
                  ? <>Owned by <span className="font-medium">{form.owner}</span> — shared with you
                      {form.myAccess === 'view' ? ' to view only' : ''}. Saving leaves it theirs.</>
                  : <>This schedule is yours. Choose below who else can see it.</>}
              </p>
            )}
          </div>

          {/* WHO CAN SEE THIS (db-scripts/584) — the owner's choice, one of four. Only the owner
              and administrators can change it; anyone else sees it read-only, and the server
              ignores what they send. */}
          <div className="mt-3 pt-3 border-t border-gray-100">
            <div className="flex items-baseline justify-between">
              <label className="text-xs font-semibold text-gray-700">Who can see this</label>
              {!canShare && (
                <span className="text-[11px] text-gray-400">only the owner can change this</span>
              )}
            </div>
            <div role="radiogroup" aria-label="Who can see this"
              className="mt-1.5 grid grid-cols-2 sm:grid-cols-4 gap-1 p-1 rounded-lg bg-gray-100">
              {SHARE_MODES.map(m => {
                const on = (form.visibility || 'private') === m.key;
                // Users / Everyone need the db-scripts/584 columns; without them the server refuses.
                const unavailable = !shareAvailable && (m.key === 'users' || m.key === 'everyone');
                return (
                  <button type="button" key={m.key} role="radio" aria-checked={on}
                    disabled={!canShare || (unavailable && !on)} onClick={() => set({ visibility: m.key })}
                    title={unavailable ? 'Not available on this server yet (db-scripts/584 not applied)' : m.tip}
                    className={`px-2 py-1.5 rounded-md text-xs font-medium transition disabled:cursor-not-allowed
                      ${on ? 'bg-white text-blue-700 shadow-sm' : 'text-gray-600 hover:text-gray-900 disabled:hover:text-gray-600'}`}>
                    {m.label}
                  </button>
                );
              })}
            </div>
            <p className="text-[11px] text-gray-500 mt-1.5">
              {SHARE_MODES.find(m => m.key === (form.visibility || 'private'))?.tip}
            </p>

            {(form.visibility || 'private') === 'users' && (
              <div className="mt-2">
                {canShare && (
                  <div className="flex gap-1.5">
                    <input list="dump-share-users" value={userQuery}
                      onChange={e => {
                        const v = e.target.value;
                        // Picking from the datalist fills the exact login: add it straight away. Typing
                        // does not — "raj" must not be added while the user is on the way to "rajesh".
                        // A datalist pick arrives as insertReplacementText (Chrome) or with no inputType.
                        const it = e.nativeEvent?.inputType;
                        const picked = !it || it === 'insertReplacementText';
                        if (picked && pickable.some(u => u.username === v)) addShareUser(v); else setUserQuery(v);
                      }}
                      onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addShareUser(userQuery); } }}
                      placeholder={pickable.length ? 'Type a name or login to add…' : 'Type a login to add…'}
                      aria-label="Add a user to share with"
                      className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg border border-gray-300 text-sm" />
                    <datalist id="dump-share-users">
                      {pickable.map(u => (
                        <option key={u.username} value={u.username}>{u.full_name || u.username}</option>
                      ))}
                    </datalist>
                    <button type="button" onClick={() => addShareUser(userQuery)} disabled={!userQuery.trim()}
                      className="px-3 py-1.5 rounded-lg text-xs font-semibold border border-blue-600 text-blue-700 hover:bg-blue-50 disabled:opacity-40 disabled:hover:bg-transparent">
                      Add
                    </button>
                  </div>
                )}
                {shareErr && <p className="text-[11px] text-red-600 mt-1">{shareErr}</p>}
                {(form.sharedUsers || []).length ? (
                  <ul className="mt-2 divide-y divide-gray-100 rounded-lg border border-gray-200">
                    {(form.sharedUsers || []).map(x => {
                      const u = userOptions.find(o => o.username.toLowerCase() === x.username.toLowerCase());
                      return (
                        <li key={x.username} className="flex items-center gap-2 px-2.5 py-1.5">
                          <div className="flex-1 min-w-0">
                            <div className="text-sm text-gray-800 truncate">{u?.full_name || x.username}</div>
                            {u?.full_name && <div className="text-[11px] text-gray-400 truncate">{x.username}</div>}
                          </div>
                          <select value={x.access} disabled={!canShare}
                            aria-label={`Access for ${x.username}`}
                            onChange={e => set({ sharedUsers: form.sharedUsers.map(y =>
                              y.username === x.username ? { ...y, access: e.target.value } : y) })}
                            className="px-2 py-1 rounded-md border border-gray-300 text-xs disabled:opacity-60">
                            <option value="view">View</option>
                            <option value="edit">Run &amp; edit</option>
                          </select>
                          {canShare && (
                            <button type="button" title={`Stop sharing with ${x.username}`}
                              aria-label={`Remove ${x.username}`}
                              onClick={() => set({ sharedUsers: form.sharedUsers.filter(y => y.username !== x.username) })}
                              className="p-1 rounded text-gray-400 hover:text-red-600 hover:bg-red-50">
                              <X size={14} />
                            </button>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <p className="text-[11px] text-amber-600 mt-1.5">
                    Add at least one user, or choose Private.
                  </p>
                )}
                <p className="text-[11px] text-gray-400 mt-1.5">
                  View = see the job and its run history. Run &amp; edit = also run, stop, pause and edit it.
                  Only you and administrators can delete it or change this list.
                </p>
              </div>
            )}

            {(form.visibility || 'private') === 'everyone' && (
              <div className="mt-2 flex items-center gap-2">
                <span className="text-xs text-gray-600">Everyone can</span>
                <select value={form.everyoneAccess === 'edit' ? 'edit' : 'view'} disabled={!canShare}
                  aria-label="What everyone can do"
                  onChange={e => set({ everyoneAccess: e.target.value })}
                  className="px-2 py-1 rounded-md border border-gray-300 text-xs disabled:opacity-60">
                  <option value="view">View</option>
                  <option value="edit">Run &amp; edit</option>
                </select>
              </div>
            )}

            {(form.visibility || 'private') === 'roles' && (
            <>
            <p className="text-[11px] text-gray-500 mt-2 mb-2">
              Anyone holding a picked role can see, run and edit this schedule.
            </p>
            <div className="flex flex-wrap gap-1.5">
              {roleOptions.map(rn => {
                const on = (form.allowedRoles || []).includes(rn);
                const mine = myRoles.includes(rn);
                return (
                  <button type="button" key={rn} disabled={!canShare}
                    onClick={() => set({
                      allowedRoles: on
                        ? (form.allowedRoles || []).filter(x => x !== rn)
                        : [...(form.allowedRoles || []), rn],
                    })}
                    title={mine ? 'One of your own roles' : 'You do not hold this role'}
                    className={`text-[11px] px-2 py-1 rounded-lg border font-medium transition disabled:opacity-50
                      ${on ? 'bg-blue-700 border-blue-700 text-white'
                           : 'border-gray-300 text-gray-600 hover:border-blue-400'}`}>
                    {rn}{mine && <span className="ml-1 opacity-70">·</span>}
                  </button>
                );
              })}
              {!roleOptions.length && (
                <span className="text-[11px] text-gray-400">No roles available to choose from.</span>
              )}
            </div>
            {!(form.allowedRoles || []).length && (
              <p className="text-[11px] text-amber-600 mt-1.5">Pick at least one role, or choose Private.</p>
            )}
            </>
            )}
            {canAnyOwner && !form.owner && (form.visibility || 'private') === 'private' && (
              <p className="text-[11px] text-amber-600 mt-1.5">
                Unassigned and private — only administrators will see this schedule.
              </p>
            )}
          </div>
    </>
  );
}
