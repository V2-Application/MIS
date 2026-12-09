import React, { useState, useEffect, useRef, useCallback } from 'react';
// The context object and the useAuth() hook live in their own file so THIS file's only
// export stays a component — see useAuth.js for why that matters.
import { AuthContext } from './useAuth';
import axios from 'axios';
import { CLIENT_MODE, setApiToken, setRefreshHandler } from '../services/api';
import { sealPassword } from '../services/loginCrypto';
// permGate answers "may this user press this button, on this page" from plain
// JSX, without a hook. It needs both halves of the answer — what the user
// holds and what the catalogue defines — pushed in whenever the session changes.
import { setPermState } from '../services/permGate';
import { clearPageMemory } from '../lib/pageMemory';

// Separate axios instance for auth calls (no interceptors to avoid circular refresh loops)
const authApi = axios.create({ baseURL: '/api/auth', withCredentials: true, timeout: 10000,
  headers: { 'X-Client-Mode': CLIENT_MODE } });   // App vs Browser on Admin > Sessions

// Single-flight refresh: React StrictMode mounts effects twice in dev, multiple
// 401 interceptors can fire in parallel, and cross-tab broadcast can trigger a
// refresh concurrently. The server rotates the refresh-token cookie on every
// successful call, so two parallel calls race — the second sees a revoked token
// and returns 401, silently logging the user out. Coalesce all concurrent
// callers onto one in-flight promise.
// /refresh gets 30 s, not the 10 s of the other auth calls: when the server's
// Snowflake connections have gone idle it has to log in again first, which was
// measured at 5-30 s (09-Dec-2026). Giving up at 10 s sent a page reload to
// /login although the session was perfectly valid.
const REFRESH_TIMEOUT_MS = 30000;
let inFlightRefresh = null;
function refreshOnce() {
  if (inFlightRefresh) return inFlightRefresh;
  inFlightRefresh = authApi.post('/refresh', {}, { timeout: REFRESH_TIMEOUT_MS })
    .finally(() => { inFlightRefresh = null; });
  return inFlightRefresh;
}

// Only a 401 from /refresh means "no session" (no cookie, revoked, expired).
// A timeout, a network error or a 5xx says nothing about the session.
function isNoSession(err) {
  return err?.response?.status === 401;
}

// Cold-load restore: retry while the server is slow or unreachable, so a slow
// Snowflake login shows "Connecting…" for a few more seconds instead of the
// login page. A 401 ends it at once.
const RESTORE_ATTEMPTS = 4;
async function restoreSession() {
  for (let i = 1; ; i++) {
    try {
      return await refreshOnce();
    } catch (err) {
      if (isNoSession(err) || i >= RESTORE_ATTEMPTS) throw err;
      await new Promise(r => setTimeout(r, 3000));
    }
  }
}

// Returns milliseconds until JWT expires (negative if already expired)
function msUntilExpiry(token) {
  try {
    const { exp } = JSON.parse(atob(token.split('.')[1]));
    return exp * 1000 - Date.now();
  } catch { return 0; }
}

export function AuthProvider({ children }) {
  const [user, setUser]       = useState(null);   // { id, username, email, full_name, permissions, must_change_password }
  const [token, setToken]     = useState(null);   // access token — kept in memory, never localStorage
  const [loading, setLoading] = useState(true);   // true while checking session on mount
  // Which (module, action) pairs EXIST in the catalogue — not what this user
  // holds. permGate needs the difference: an action nobody has defined yet
  // must not hide the button that performs it, while one that exists must be
  // enforced. Shipped with the login/refresh response; see auth.js
  // getPermissionCatalog.
  const [permCatalog, setPermCatalog] = useState(null);

  const tokenRef = useRef(null);
  tokenRef.current = token;

  // ── Cross-tab token sync via BroadcastChannel ─────────────
  const bcRef = useRef(null);

  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    const bc = new BroadcastChannel('auth_sync');
    bcRef.current = bc;
    bc.onmessage = (e) => {
      if (e.data?.type === 'TOKEN_REFRESHED') {
        sessionRef.current = true;
        setToken(e.data.token);
        setUser(e.data.user);
        setApiToken(e.data.token);
        if (e.data.catalog) setPermCatalog(e.data.catalog);
        setPermState({ permissions: e.data.user?.permissions, catalog: e.data.catalog });
        // A SESSION FROM A SIBLING TAB ENDS THE "CONNECTING" STATE TOO.
        // This branch used to restore token/user/catalog but leave `loading`
        // alone, and `loading` is read by exactly one component — ProtectedRoute
        // — which shows its full-screen "Connecting…" spinner BEFORE it looks at
        // `user`. So a tab whose own /refresh had not settled yet sat on that
        // spinner forever while the header and sidebar, which read `user` and
        // not `loading`, showed the signed-in name right beside it. Two tabs
        // open on the app plus a service restart (production runs `npm run dev`,
        // so a restart hard-reloads every tab) is all it took: both tabs POST
        // /refresh at once, the server rotates the refresh cookie on every
        // successful call, and whichever tab loses the race depends on this
        // message for its session.
        setLoading(false);
      } else if (e.data?.type === 'LOGOUT') {
        sessionRef.current = false;
        setToken(null);
        setUser(null);
        setApiToken(null);
        // Same reason, other direction: without this a tab still restoring when
        // the sibling signs out keeps the spinner instead of falling through to
        // the /login redirect.
        setLoading(false);
      }
    };
    return () => { bc.close(); bcRef.current = null; };
  }, []);

  // ── Apply a login / refresh response ──────────────────────
  // The same four assignments were repeated at five call sites (interceptor,
  // mount, background timer, login, manual refresh), so anything the server
  // starts returning has to be wired five times over. One helper now.
  const catalogRef = useRef(null);
  // Set the moment ANY path establishes a session — this tab's own /refresh, a
  // login, or a sibling tab's broadcast. The cold-load deadline below reads it
  // so that a slow own-refresh cannot tear down a session that arrived by
  // another route while it was still in flight.
  const sessionRef = useRef(false);
  const applySession = useCallback((data, { broadcast = true } = {}) => {
    sessionRef.current = true;
    setToken(data.access_token);
    setUser(data.user);
    setApiToken(data.access_token);
    if (data.permission_catalog) {
      catalogRef.current = data.permission_catalog;
      setPermCatalog(data.permission_catalog);
    }
    setPermState({ permissions: data.user?.permissions, catalog: catalogRef.current });
    if (broadcast) {
      bcRef.current?.postMessage({
        type: 'TOKEN_REFRESHED', token: data.access_token, user: data.user,
        catalog: catalogRef.current,
      });
    }
    return data.access_token;
  }, []);

  // ── Wire up api.js interceptors ───────────────────────────
  useEffect(() => {
    setRefreshHandler(async () => {
      const res = await refreshOnce();
      return applySession(res.data);
    });
  }, [applySession]);

  // ── Try to restore session via refresh cookie on app load ──
  // The `.finally()` here is the ONLY place `loading` is cleared on a cold load,
  // and ProtectedRoute renders nothing but a spinner until it is. So a single
  // promise that never settles takes the whole application down to "Connecting…"
  // with no error, no retry and no way out but a manual reload. authApi carries
  // timeout: 10000, which should make that impossible — the deadline below is
  // there for when it isn't (a dev-server proxy holding the socket open across a
  // service restart is the case that put this comment here). Whatever the cause,
  // failing through to the /login redirect beats an infinite spinner.
  useEffect(() => {
    let settled = false;
    const done = () => { settled = true; setLoading(false); };
    const deadline = setTimeout(() => {
      if (settled) return;
      // A session that arrived by another route (a sibling tab's broadcast)
      // already cleared `loading`; clear it again rather than tearing that
      // session down, and never fall through to /login on a live session.
      if (sessionRef.current) { setLoading(false); return; }
      console.warn('[auth] session restore did not settle in 150s — falling through to /login');
      setToken(null);
      setUser(null);
      setApiToken(null);
      setLoading(false);
    }, 150000);   // above RESTORE_ATTEMPTS x (REFRESH_TIMEOUT_MS + 3 s)

    restoreSession()
      .then(res => applySession(res.data))
      .catch(() => {
        // A 401 HERE DOES NOT ALWAYS MEAN "NO SESSION". The server rotates the
        // refresh cookie on every successful call, so when two tabs cold-load
        // together (or a save on this file hot-reloads both at once) the loser
        // POSTs the already-rotated token and is refused — while the winner has
        // just broadcast a perfectly good session into this very tab. Wiping on
        // that 401 signs the loser out and bounces it to /login a beat after the
        // sidebar filled in with the user's name. sessionRef is set by EVERY
        // path that establishes a session, so it is what tells the two apart.
        if (sessionRef.current) return;
        setToken(null);
        setUser(null);
        setApiToken(null);
      })
      .finally(done);

    return () => clearTimeout(deadline);
  }, [applySession]);

  // ── Silent background refresh ─────────────────────────────
  // Checks every 5 min but only calls the server when the access
  // token has < 10 min remaining — prevents flooding /refresh
  // when the token is still fresh (8h expiry). Cross-tab sync
  // via BroadcastChannel means only the active tab needs to refresh.
  useEffect(() => {
    if (!user) return;
    const THRESHOLD_MS = 10 * 60 * 1000; // 10 min before expiry
    const id = setInterval(() => {
      // Skip if token is still fresh
      if (tokenRef.current && msUntilExpiry(tokenRef.current) > THRESHOLD_MS) return;
      refreshOnce()
        .then(res => applySession(res.data))
        .catch(() => { /* session expired — let 401 interceptor handle */ });
    }, 5 * 60 * 1000); // check every 5 minutes
    return () => clearInterval(id);
  }, [!!user, applySession]); // restart only when login state changes

  // ── Login ─────────────────────────────────────────────────
  const login = useCallback(async (username, password) => {
    // The password goes encrypted (services/loginCrypto.js). A one-time key that went stale (the
    // server restarted, or the nonce was used) is fetched again once.
    const send = async () => authApi.post('/login', { username, ...(await sealPassword(authApi, password)) });
    let res;
    try {
      res = await send();
    } catch (err) {
      if (err?.response?.data?.code !== 'LOGIN_KEY_STALE') throw err;
      res = await send();
    }
    // No broadcast: other tabs are on /login too and will fetch their own
    // session from the refresh cookie.
    applySession(res.data, { broadcast: false });
    return res.data.user;
  }, [applySession]);

  // ── Logout ────────────────────────────────────────────────
  const logout = useCallback(async () => {
    try {
      await authApi.post('/logout', {}, {
        headers: { Authorization: `Bearer ${tokenRef.current}` },
      });
    } catch (_) { /* ignore */ }
    bcRef.current?.postMessage({ type: 'LOGOUT' });
    clearPageMemory();   // pages remember filters only until logout (lib/pageMemory.js)
    setToken(null);
    setUser(null);
    setApiToken(null);
  }, []);

  // ── Manual refresh (called from change-password flow) ─────
  const refresh = useCallback(async () => {
    const res = await refreshOnce();
    return applySession(res.data);
  }, [applySession]);

  // ── Permission helper ─────────────────────────────────────
  const hasPermission = useCallback((perm) => {
    return !!user?.permissions?.includes(perm);
  }, [user]);

  const hasAny = useCallback((perms) => {
    return perms.some(p => user?.permissions?.includes(p));
  }, [user]);

  /**
   * Does `<module>:<action>` exist in the catalogue at all?
   *
   * services/permGate uses this to fail OPEN: an action no permission has been
   * created for cannot be granted to anyone, so gating a button on it would
   * hide that button from every user including SUPER_ADMIN. Unknown catalogue
   * (an older service that does not send one) counts as "not defined", which
   * keeps the app behaving exactly as it did before these gates existed.
   */
  const permissionExists = useCallback((perm) => {
    if (!permCatalog) return false;
    const [module, action] = String(perm).split(':');
    return !!permCatalog[module]?.includes(action);
  }, [permCatalog]);

  return (
    <AuthContext.Provider value={{
      user, token, loading, login, logout, refresh,
      hasPermission, hasAny, permCatalog, permissionExists,
    }}>
      {children}
    </AuthContext.Provider>
  );
}
