import React, { useState, useEffect, useRef, useCallback } from 'react';
// JobsContext + useJobs() live in useJobs.js so this file exports only a component;
// see useAuth.js for the Fast Refresh reason.
import { JobsContext } from './useJobs';
import toast from 'react-hot-toast';
import { listAllJobs, cancelJob as apiCancelJob, deleteJob as apiDeleteJob } from '../services/api';
import { useAuth } from './useAuth';

// Tracks ALL background jobs (Month Plan, Space Plan, TRF-IN) across the app.
// Powers the header notification bell, and fires a toast when a job finishes —
// even if the user navigated to another page.
// 30s, and not at all while the tab is hidden (one fetch the moment it is visible
// again). This runs in EVERY logged-in tab; at 4s it was 15 requests/min per tab,
// hidden tabs included. A finished-job toast now lands up to 30s after the fact.
const POLL_MS = 30000;
const FINISHED = new Set(['done', 'error', 'cancelled']);

export function JobsProvider({ children }) {
  const { token } = useAuth();                 // only poll while logged in
  const [jobs, setJobs] = useState([]);
  const watched = useRef(new Set());          // ids we kicked off → toast on completion
  const lastStatus = useRef(new Map());        // `${kind}:${id}` → last seen status

  const refreshJobs = useCallback(async () => {
    if (!token) return;                        // not authenticated → don't hit the API
    try {
      const { data } = await listAllJobs();
      const list = Array.isArray(data) ? data : [];

      // Toast when a watched job transitions into a finished state.
      for (const j of list) {
        const key = `${j.kind}:${j.id}`;
        const prev = lastStatus.current.get(key);
        lastStatus.current.set(key, j.status);
        if (watched.current.has(key) && !FINISHED.has(prev) && FINISHED.has(j.status)) {
          watched.current.delete(key);
          if (j.status === 'done')       toast.success(`${j.label} job #${j.id} finished — ${(j.saved || 0).toLocaleString()} rows`, { duration: 6000 });
          else if (j.status === 'error') toast.error(`${j.label} job #${j.id} failed: ${j.message || 'error'}`, { duration: 8000 });
          else                           toast(`${j.label} job #${j.id} cancelled`, { icon: '⛔' });
        }
      }
      setJobs(list);
    } catch (_) { /* ignore transient / 401 on login */ }
  }, [token]);

  useEffect(() => {
    if (!token) { setJobs([]); return; }       // logged out → stop polling, clear the bell
    let t = null;
    // (Re)start the interval, so a visibility fetch is not followed by a tick a second later.
    const start = () => {
      clearInterval(t);
      t = setInterval(() => { if (!document.hidden) refreshJobs(); }, POLL_MS);
    };
    const onVisible = () => {
      if (document.hidden) return;
      refreshJobs();
      start();
    };
    if (!document.hidden) refreshJobs();
    start();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(t);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [token, refreshJobs]);

  // Mark a freshly-started job so we toast when it completes.
  const watchJob = useCallback((id, kind = 'month_plan') => {
    if (id == null) return;
    watched.current.add(`${kind}:${String(id)}`);
  }, []);

  const cancelJob = useCallback(async (kind, id) => {
    try { await apiCancelJob(kind, id); toast('Cancelling…', { icon: '⛔' }); refreshJobs(); }
    catch (e) { toast.error(e.response?.data?.error || 'Cancel failed'); }
  }, [refreshJobs]);

  const deleteJob = useCallback(async (kind, id) => {
    try { await apiDeleteJob(kind, id); refreshJobs(); }
    catch (e) { toast.error(e.response?.data?.error || 'Delete failed'); }
  }, [refreshJobs]);

  // 'cancelling' is treated as terminal (ML jobs can't truly abort) so it doesn't inflate the badge.
  const runningCount = jobs.filter(j => j.status === 'running' || j.status === 'queued').length;

  return (
    <JobsContext.Provider value={{ jobs, runningCount, watchJob, refreshJobs, cancelJob, deleteJob }}>
      {children}
    </JobsContext.Provider>
  );
}
