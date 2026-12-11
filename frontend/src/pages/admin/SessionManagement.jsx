import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AppWindow, Ban, Globe, Loader2, LogOut, MonitorOff, MonitorSmartphone, RefreshCw, Search, ShieldCheck, Users as UsersIcon } from 'lucide-react';
import toast from 'react-hot-toast';
import { blockDevice, getBlockedUsers, getSessions, revokeAllSessions, revokeSession, unblockDevice, unblockUser } from '../../services/adminApi';
import { useAuth } from '../../contexts/useAuth';

/* ── Admin > Sessions (03-Dec-2026) ────────────────────────────────────────────────────────
   Who is signed in, where - the MIS twin of V2Pulse's Access console > Sessions tab.
   A session is one live refresh token (7 days). App = the installed "V2 Ask" app (its own window),
   Browser = a normal tab. Last active is what the server has seen since it last started
   (ml-engine app/api/sessiontrack.py); before that, the sign-in time stands in.
   Sign out ends the session at once (the server refuses its access token too), is written to the
   audit log, and needs admin:manage.
   Block system (11-Dec-2026) = the browser / installed app on that one PC (a device id the server keeps
   in a cookie, ml-engine app/api/devices.py) can no longer sign in under ANY account, and its sessions
   end now; the same user can still sign in elsewhere. Unblock in "Blocked systems". A private window,
   another browser or cleared cookies is a new system. Needs Sessions > manage.
   "Blocked users" = inactive accounts (User Management > Deactivate); Unblock also needs User Management > edit. */

const fmt = (iso) => (iso ? new Date(iso).toLocaleString('en-IN', {
  day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
}) : '—');

function ago(iso) {
  if (!iso) return null;
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 90) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

/* "Edge on Windows", "Chrome on Android", "Safari on iPhone" - order matters (Edge says Chrome too). */
function device(ua) {
  const u = ua || '';
  const b = /Edg\//.test(u) ? 'Edge' : /OPR\/|Opera/.test(u) ? 'Opera' : /SamsungBrowser/.test(u) ? 'Samsung Internet'
    : /Firefox\//.test(u) ? 'Firefox' : /Chrome\//.test(u) ? 'Chrome' : /Safari\//.test(u) ? 'Safari' : null;
  const o = /iPhone/.test(u) ? 'iPhone' : /iPad/.test(u) ? 'iPad' : /Android/.test(u) ? 'Android'
    : /Windows/.test(u) ? 'Windows' : /Mac OS X|Macintosh/.test(u) ? 'macOS' : /Linux/.test(u) ? 'Linux' : null;
  if (!b && !o) return u ? u.slice(0, 40) : 'Unknown device';
  return [b || 'Browser', o].filter(Boolean).join(' on ');
}

const PALETTE = ['#0e7490', '#4d7c0f', '#be185d', '#7c3aed', '#b45309', '#0369a1', '#a21caf', '#15803d'];
const initials = (n) => String(n || '?').trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase();
const colorOf = (k) => PALETTE[Math.abs([...String(k)].reduce((a, c) => a * 31 + c.charCodeAt(0), 7)) % PALETTE.length];

function Stat({ icon: Icon, tone, value, label }) {
  return (
    <div className="flex items-center gap-3 rounded-lg border border-line bg-card px-4 py-3 shadow-sm">
      <span className={`grid h-10 w-10 shrink-0 place-items-center rounded-lg ${tone}`}><Icon size={18} /></span>
      <div className="min-w-0">
        <div className="text-xl font-semibold leading-tight text-content tabular-nums">{value}</div>
        <div className="truncate text-xs text-content-muted">{label}</div>
      </div>
    </div>
  );
}

function ModeBadge({ mode }) {
  return mode === 'app'
    ? <span className="inline-flex items-center gap-1 rounded-full bg-violet-500/10 px-2 py-0.5 text-[11px] font-medium text-violet-700 dark:text-violet-300"><AppWindow size={11} /> App</span>
    : <span className="inline-flex items-center gap-1 rounded-full bg-sky-500/10 px-2 py-0.5 text-[11px] font-medium text-sky-700 dark:text-sky-300"><Globe size={11} /> Browser</span>;
}

export default function SessionManagement() {
  const { hasPermission } = useAuth();
  const canManage = hasPermission('admin_sessions:manage');   // Role Management → Sessions
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [q, setQ] = useState('');
  const [mode, setMode] = useState('all');
  const [busy, setBusy] = useState(null);   // session id being signed out, 'all', or `u<id>` for block / unblock
  const [blocked, setBlocked] = useState([]);          // inactive accounts
  const [blockedDevs, setBlockedDevs] = useState([]);  // blocked systems
  const canUnblockUser = canManage && hasPermission('admin_users:edit');   // + Role Management → User Management → Edit

  const load = useCallback(() => {
    setLoading(true);
    getSessions()
      .then((r) => { setData(r.data); setError(null); })
      .catch((e) => setError(e?.response?.data?.error || e.message || 'Could not load sessions'))
      .finally(() => setLoading(false));
    getBlockedUsers()
      .then((r) => { setBlocked(r.data?.blocked || []); setBlockedDevs(r.data?.devices || []); })
      .catch(() => { setBlocked([]); setBlockedDevs([]); });
  }, []);
  useEffect(() => { load(); }, [load]);

  const rows = useMemo(() => {
    const t = q.trim().toLowerCase();
    return (data?.sessions || []).filter((s) => (mode === 'all' || s.mode === mode)
      && (!t || [s.username, s.full_name, s.email, s.roles, s.ip].some((v) => String(v || '').toLowerCase().includes(t))));
  }, [data, q, mode]);

  const signOut = async (s) => {
    // eslint-disable-next-line no-alert -- the app's own confirm idiom on admin pages
    if (!window.confirm(`Sign out ${s.full_name || s.username} on ${device(s.user_agent)}? They will need to sign in again on that device.`)) return;
    setBusy(s.id);
    try {
      await revokeSession(s.id);
      toast.success(`Signed out ${s.full_name || s.username}`);
      setData((d) => {
        const sessions = d.sessions.filter((x) => x.id !== s.id);
        const by = (m) => sessions.filter((x) => (m ? x.mode === m : x.mode !== 'app'));
        return { ...d, sessions, stats: { ...d.stats, users: new Set(sessions.map((x) => x.user_id)).size, sessions: sessions.length,
          app: by('app').length, app_users: new Set(by('app').map((x) => x.user_id)).size,
          browser: by(null).length, browser_users: new Set(by(null).map((x) => x.user_id)).size } };
      });
    } catch (e) {
      toast.error(e?.response?.data?.error || 'Could not sign out that session');
    } finally {
      setBusy(null);
    }
  };

  /* Sign out all (09-Dec-2026): every session in the list as filtered now (All / App / Browser and
     the search box), except your own. One request; each session goes to the audit log. */
  const others = rows.filter((s) => !s.current);
  const signOutAll = async () => {
    const n = others.length;
    const users = new Set(others.map((s) => s.user_id)).size;
    const filtered = mode !== 'all' || q.trim();
    // eslint-disable-next-line no-alert -- the app's own confirm idiom on admin pages
    if (!window.confirm(`Sign out ${n} session${n === 1 ? '' : 's'} of ${users} user${users === 1 ? '' : 's'}`
      + `${filtered ? ' (the ones shown by this filter)' : ''}? Your own session stays signed in. They will need to sign in again.`)) return;
    setBusy('all');
    try {
      const r = await revokeAllSessions(others.map((s) => s.id));
      toast.success(r.data?.message || 'Signed out');
    } catch (e) {
      toast.error(e?.response?.data?.error || 'Could not sign out those sessions');
    } finally {
      setBusy(null);
      load();
    }
  };

  const blockSystem = async (s) => {
    const sameDev = (data?.sessions || []).filter((x) => x.device && x.device === s.device);
    const users = [...new Set(sameDev.map((x) => x.full_name || x.username))];
    // eslint-disable-next-line no-alert -- the app's own prompt idiom on admin pages
    const reason = window.prompt(`Block this system: ${device(s.user_agent)} (${s.ip || 'unknown IP'}), now used by ${users.join(', ')}?\n\n`
      + `Its ${sameDev.length} session${sameDev.length === 1 ? '' : 's'} end now and NOBODY can sign in to MIS from this browser / app `
      + 'until you unblock it. The users can still sign in from other systems.\n\nReason (optional, kept in the audit log):', '');
    if (reason === null) return;
    setBusy(`d${s.id}`);
    try {
      const r = await blockDevice(s.id, reason);
      toast.success(r.data?.message || 'System blocked');
    } catch (e) {
      toast.error(e?.response?.data?.error || 'Could not block that system');
    } finally {
      setBusy(null);
      load();
    }
  };

  const unblockSystem = async (d) => {
    // eslint-disable-next-line no-alert -- the app's own confirm idiom on admin pages
    if (!window.confirm(`Unblock ${device(d.user_agent)} (system ${d.device})? Sign-in from it will work again.`)) return;
    setBusy(`x${d.device_hash}`);
    try {
      const r = await unblockDevice(d.device_hash);
      toast.success(r.data?.message || 'System unblocked');
    } catch (e) {
      toast.error(e?.response?.data?.error || 'Could not unblock that system');
    } finally {
      setBusy(null);
      load();
    }
  };

  const unblock = async (b) => {
    const who = b.full_name || b.username;
    // eslint-disable-next-line no-alert -- the app's own confirm idiom on admin pages
    if (!window.confirm(`Unblock ${who} (${b.username})? They can sign in again straight away.`)) return;
    setBusy(`u${b.user_id}`);
    try {
      const r = await unblockUser(b.user_id);
      toast.success(r.data?.message || `${who} unblocked`);
    } catch (e) {
      toast.error(e?.response?.data?.error || 'Could not unblock that user');
    } finally {
      setBusy(null);
      load();
    }
  };

  const st = data?.stats;
  const seg = (k, l) => (
    <button key={k} type="button" onClick={() => setMode(k)} aria-pressed={mode === k}
            className={`px-3 py-1.5 text-xs font-medium ${mode === k ? 'bg-brand/10 text-brand' : 'text-content-secondary hover:bg-raised'}`}>{l}</button>
  );

  return (
    <div className="flex-1 min-h-0 flex flex-col gap-3">
      <div className="shrink-0 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-base font-semibold text-content flex items-center gap-1.5">
            <MonitorSmartphone size={15} className="text-brand shrink-0" /> Sessions
          </h1>
          <p className="text-xs text-content-muted mt-0.5">
            Who is signed in, and where. Signing a session out ends it immediately and is written to the audit log.
          </p>
        </div>
        <div className="flex items-center gap-1.5 text-[11px]">
          <span className="inline-flex items-center gap-1 rounded-full bg-success/10 px-2 py-0.5 font-medium text-success">● Can view sessions</span>
          {canManage && <span className="inline-flex items-center gap-1 rounded-full bg-success/10 px-2 py-0.5 font-medium text-success">● Can sign out</span>}
          {canManage && <span className="inline-flex items-center gap-1 rounded-full bg-success/10 px-2 py-0.5 font-medium text-success">● Can block systems</span>}
        </div>
      </div>

      <div className="shrink-0 grid grid-cols-1 gap-3 sm:grid-cols-3">
        <Stat icon={UsersIcon} tone="bg-indigo-500/10 text-indigo-600 dark:text-indigo-300" value={st ? st.users.toLocaleString('en-IN') : '—'} label="Users signed in" />
        <Stat icon={AppWindow} tone="bg-violet-500/10 text-violet-600 dark:text-violet-300" value={st ? st.app.toLocaleString('en-IN') : '—'}
              label={st ? `App sign-ins · ${st.app_users} user${st.app_users === 1 ? '' : 's'}` : 'App sign-ins'} />
        <Stat icon={Globe} tone="bg-sky-500/10 text-sky-600 dark:text-sky-300" value={st ? st.browser.toLocaleString('en-IN') : '—'}
              label={st ? `Browser sign-ins · ${st.browser_users} user${st.browser_users === 1 ? '' : 's'}` : 'Browser sign-ins'} />
      </div>

      <div className="flex-1 min-h-0 flex flex-col overflow-hidden rounded-lg border border-line bg-card shadow-sm">
        <div className="shrink-0 flex flex-wrap items-start justify-between gap-2 border-b border-line px-4 py-3">
          <div>
            <div className="text-sm font-semibold text-content">Who is signed in</div>
            <div className="text-xs text-content-muted">
              <b>App</b> = V2 Ask installed as an app (its own window) · <b>Browser</b> = a normal browser tab
            </div>
          </div>
          <div className="flex items-center gap-2">
            {canManage && (
              <button type="button" onClick={signOutAll} disabled={!others.length || busy !== null || loading}
                      title={others.length ? 'Sign out every session in this list except yours' : 'No other session in this list'}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-danger/40 px-3 py-1.5 text-xs font-medium text-danger hover:bg-danger/10 disabled:opacity-50">
                {busy === 'all' ? <Loader2 size={13} className="animate-spin" /> : <LogOut size={13} />}
                Sign out all{others.length ? ` (${others.length})` : ''}
              </button>
            )}
            <button type="button" onClick={load} disabled={loading}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-line px-3 py-1.5 text-xs font-medium text-content hover:bg-raised disabled:opacity-50">
              <RefreshCw size={13} className={loading ? 'animate-spin' : ''} /> Refresh
            </button>
          </div>
        </div>

        <div className="shrink-0 flex flex-wrap items-center gap-2 border-b border-line px-4 py-2.5">
          <div className="relative min-w-[200px] flex-1">
            <Search size={13} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-content-muted" />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter by user code, name, role or IP"
                   className="w-full rounded-lg border border-line bg-card py-1.5 pl-8 pr-3 text-xs text-content placeholder:text-content-muted focus:border-brand/60 focus:outline-none" />
          </div>
          <div className="flex overflow-hidden rounded-lg border border-line divide-x divide-line">
            {seg('all', 'All')}{seg('app', 'App')}{seg('browser', 'Browser')}
          </div>
        </div>

        <div className="flex-1 min-h-0 overflow-auto">
          {error ? (
            <div className="m-4 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-xs text-danger">{error}</div>
          ) : !data && loading ? (
            <div className="flex items-center justify-center gap-2 py-16 text-xs text-content-muted"><Loader2 size={14} className="animate-spin" /> Loading sessions…</div>
          ) : (
            <table className="w-full min-w-[860px] text-xs">
              <thead className="sticky top-0 z-[1] bg-subtle text-[11px] uppercase tracking-wide text-content-secondary">
                <tr>
                  {['User', 'Where', 'Device', 'IP', 'Signed in', 'Last active', ''].map((h) => (
                    <th key={h} className="whitespace-nowrap border-b border-line px-4 py-2 text-left font-semibold">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((s) => (
                  <tr key={s.id} className="border-b border-line/70 hover:bg-raised/50">
                    <td className="px-4 py-2.5">
                      <div className="flex items-center gap-2.5">
                        <span className="grid h-8 w-8 shrink-0 place-items-center rounded-full text-[11px] font-semibold text-white"
                              style={{ background: colorOf(s.username || s.user_id) }}>{initials(s.full_name || s.username)}</span>
                        <div className="min-w-0">
                          <div className="truncate font-semibold uppercase text-brand">{s.full_name || s.username}</div>
                          <div className="truncate text-[11px] text-content-muted">{[s.username, s.roles].filter(Boolean).join(' · ')}</div>
                        </div>
                      </div>
                    </td>
                    <td className="px-4 py-2.5 whitespace-nowrap">
                      <ModeBadge mode={s.mode} />
                      {s.current && <span className="ml-1.5 rounded-full bg-success/15 px-2 py-0.5 text-[11px] font-medium text-success">You</span>}
                    </td>
                    <td className="px-4 py-2.5 whitespace-nowrap text-content-body" title={s.user_agent}>
                      <div>{device(s.user_agent)}</div>
                      <div className="text-[11px] text-content-muted tabular-nums"
                           title={s.device ? 'System id - sessions with the same id are on the same browser / app' : 'Signed in before systems were tracked; gets an id when the page is next opened'}>
                        {s.device ? `System ${s.device}${s.my_device ? ' · yours' : ''}` : 'System not known yet'}
                      </div>
                    </td>
                    <td className="px-4 py-2.5 whitespace-nowrap tabular-nums text-content-body">{s.ip || '—'}</td>
                    <td className="px-4 py-2.5 whitespace-nowrap tabular-nums text-content-body">{fmt(s.signed_in)}</td>
                    <td className="px-4 py-2.5 whitespace-nowrap">
                      {s.last_active ? (
                        <>
                          <div className="font-medium text-content">{ago(s.last_active)}</div>
                          <div className="text-[11px] tabular-nums text-content-muted">{fmt(s.last_active)}</div>
                        </>
                      ) : <span className="text-content-muted" title={`Not seen since the server started (${fmt(data?.tracking_since)})`}>Not seen yet</span>}
                    </td>
                    <td className="px-4 py-2.5 text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-1.5">
                        {canManage && !s.current && (
                          <button type="button" onClick={() => signOut(s)} disabled={busy === s.id}
                                  className="inline-flex items-center gap-1 rounded-lg border border-danger/40 px-3 py-1 text-xs font-medium text-danger hover:bg-danger/10 disabled:opacity-50">
                            {busy === s.id && <Loader2 size={12} className="animate-spin" />} Sign out
                          </button>
                        )}
                        {canManage && !s.current && !s.my_device && (
                          <button type="button" onClick={() => blockSystem(s)} disabled={busy === `d${s.id}` || !s.device}
                                  title={s.device ? 'Stop anyone signing in from this browser / app on this PC until unblocked'
                                    : 'This session started before systems were tracked. It gets a system id when that user next opens MIS.'}
                                  className="inline-flex items-center gap-1 rounded-lg bg-danger px-3 py-1 text-xs font-medium text-white hover:bg-danger/90 disabled:opacity-40">
                            {busy === `d${s.id}` ? <Loader2 size={12} className="animate-spin" /> : <MonitorOff size={12} />} Block system
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
                {!rows.length && (
                  <tr><td colSpan={7} className="px-4 py-12 text-center text-content-muted">
                    {data?.sessions?.length ? 'No session matches this filter.' : 'Nobody is signed in.'}
                  </td></tr>
                )}
              </tbody>
            </table>
          )}
        </div>
        {data?.tracking_since && (
          <div className="shrink-0 border-t border-line px-4 py-1.5 text-[11px] text-content-muted">
            {rows.length} of {data.sessions.length} sessions · last active is tracked since the server started ({fmt(data.tracking_since)})
          </div>
        )}
      </div>

      {blockedDevs.length > 0 && (
        <div className="shrink-0 max-h-[30vh] flex flex-col overflow-hidden rounded-lg border border-danger/30 bg-card shadow-sm">
          <div className="shrink-0 border-b border-line px-4 py-2.5">
            <div className="text-sm font-semibold text-content flex items-center gap-1.5"><MonitorOff size={14} className="text-danger" /> Blocked systems ({blockedDevs.length})</div>
            <div className="text-xs text-content-muted">Nobody can sign in from these browsers / apps until unblocked. Their users can still sign in from other systems.</div>
          </div>
          <div className="flex-1 min-h-0 overflow-auto">
            <table className="w-full min-w-[860px] text-xs">
              <thead className="sticky top-0 z-[1] bg-subtle text-[11px] uppercase tracking-wide text-content-secondary">
                <tr>
                  {['System', 'Last used by', 'IP', 'Blocked by', 'Blocked on', 'Reason', ''].map((h) => (
                    <th key={h} className="whitespace-nowrap border-b border-line px-4 py-2 text-left font-semibold">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {blockedDevs.map((d) => (
                  <tr key={d.device_hash} className="border-b border-line/70 hover:bg-raised/50">
                    <td className="px-4 py-2" title={d.user_agent}>
                      <div className="font-semibold text-content">{device(d.user_agent)}</div>
                      <div className="text-[11px] text-content-muted tabular-nums">System {d.device}</div>
                    </td>
                    <td className="px-4 py-2 whitespace-nowrap uppercase text-content-body">{d.last_user || '—'}</td>
                    <td className="px-4 py-2 whitespace-nowrap tabular-nums text-content-body">{d.ip || '—'}</td>
                    <td className="px-4 py-2 whitespace-nowrap text-content-body">{d.blocked_by || '—'}</td>
                    <td className="px-4 py-2 whitespace-nowrap tabular-nums text-content-body">{fmt(d.blocked_at)}</td>
                    <td className="px-4 py-2 text-content-body">{d.reason || '—'}</td>
                    <td className="px-4 py-2 text-right whitespace-nowrap">
                      {canManage && (
                        <button type="button" onClick={() => unblockSystem(d)} disabled={busy === `x${d.device_hash}`}
                                className="inline-flex items-center gap-1 rounded-lg border border-success/50 px-3 py-1 text-xs font-medium text-success hover:bg-success/10 disabled:opacity-50">
                          {busy === `x${d.device_hash}` ? <Loader2 size={12} className="animate-spin" /> : <ShieldCheck size={12} />} Unblock
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {blocked.length > 0 && (
        <div className="shrink-0 max-h-[34vh] flex flex-col overflow-hidden rounded-lg border border-danger/30 bg-card shadow-sm">
          <div className="shrink-0 border-b border-line px-4 py-2.5">
            <div className="text-sm font-semibold text-content flex items-center gap-1.5"><Ban size={14} className="text-danger" /> Blocked users ({blocked.length})</div>
            <div className="text-xs text-content-muted">Cannot sign in until unblocked. Also shown as Inactive in User Management.</div>
          </div>
          <div className="flex-1 min-h-0 overflow-auto">
            <table className="w-full min-w-[860px] text-xs">
              <thead className="sticky top-0 z-[1] bg-subtle text-[11px] uppercase tracking-wide text-content-secondary">
                <tr>
                  {['User', 'Blocked by', 'Blocked on', 'Reason', ''].map((h) => (
                    <th key={h} className="whitespace-nowrap border-b border-line px-4 py-2 text-left font-semibold">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {blocked.map((b) => (
                  <tr key={b.user_id} className="border-b border-line/70 hover:bg-raised/50">
                    <td className="px-4 py-2">
                      <div className="truncate font-semibold uppercase text-content">{b.full_name || b.username}</div>
                      <div className="truncate text-[11px] text-content-muted">{[b.username, b.roles].filter(Boolean).join(' · ')}</div>
                    </td>
                    <td className="px-4 py-2 whitespace-nowrap text-content-body">{b.blocked_by || '—'}</td>
                    <td className="px-4 py-2 whitespace-nowrap tabular-nums text-content-body">{fmt(b.blocked_at)}</td>
                    <td className="px-4 py-2 text-content-body">{b.reason || '—'}</td>
                    <td className="px-4 py-2 text-right whitespace-nowrap">
                      {canUnblockUser && (
                        <button type="button" onClick={() => unblock(b)} disabled={busy === `u${b.user_id}`}
                                className="inline-flex items-center gap-1 rounded-lg border border-success/50 px-3 py-1 text-xs font-medium text-success hover:bg-success/10 disabled:opacity-50">
                          {busy === `u${b.user_id}` ? <Loader2 size={12} className="animate-spin" /> : <ShieldCheck size={12} />} Unblock
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
