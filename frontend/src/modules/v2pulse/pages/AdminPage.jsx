import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Eye, EyeOff, Loader2, RefreshCw } from 'lucide-react';
import toast from 'react-hot-toast';
import { v2p, errText } from '../services/v2pulseApi';

/* Catalogue admin (v2pulse:admin): what the import loaded, the last import, clear the module's
   cache, and hide / show reports (published <-> draft) and masters (live <-> deprecated).
   Folders and entries are edited in the libraries themselves. */
export default function AdminPage() {
  const [s, setS] = useState(null);
  const [kind, setKind] = useState('dashboards');
  const [q, setQ] = useState('');
  const [list, setList] = useState([]);
  const [busy, setBusy] = useState(false);

  const load = () => v2p.adminSummary().then(setS).catch(e => toast.error(errText(e)));
  useEffect(() => { load(); }, []);
  useEffect(() => {
    const t = setTimeout(() => (kind === 'dashboards' ? v2p.adminDashboards(q) : v2p.adminMasters(q)).then(setList).catch(() => setList([])), 250);
    return () => clearTimeout(t);
  }, [kind, q]);

  const flip = async (x) => {
    try {
      if (kind === 'dashboards') await v2p.dashboardStatus(x.id, x.status === 'published' ? 'draft' : 'published');
      else await v2p.masterStatus(x.code, x.status === 'live' ? 'deprecated' : 'live');
      setList(l => l.map(y => (y === x ? { ...y, status: kind === 'dashboards' ? (x.status === 'published' ? 'draft' : 'published') : (x.status === 'live' ? 'deprecated' : 'live') } : y)));
      load();
    } catch (e) { toast.error(errText(e)); }
  };
  const clear = async () => {
    setBusy(true);
    try { await v2p.clearCache(); toast.success('Cache cleared'); await load(); } catch (e) { toast.error(errText(e)); } finally { setBusy(false); }
  };

  const shown = (x) => (kind === 'dashboards' ? x.status === 'published' : x.status === 'live');
  return (
    <div className="v2pulse-root space-y-4">
      <div className="flex items-center gap-3">
        <div><p className="text-[11px] text-gray-500">V2Pulse</p><h1 className="text-lg font-semibold">Catalogue Admin</h1></div>
        <button type="button" onClick={clear} disabled={busy} className="ml-auto inline-flex items-center gap-1 rounded-lg border border-gray-300 dark:border-gray-600 px-2.5 py-1.5 text-xs font-semibold hover:bg-gray-50 dark:hover:bg-gray-800 disabled:opacity-60">
          {busy ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />} Clear cache
        </button>
      </div>

      {!s ? <p className="text-xs text-gray-400 inline-flex items-center gap-1"><Loader2 size={11} className="animate-spin" /> loading…</p> : (
        <>
          <div className="grid gap-2 grid-cols-2 sm:grid-cols-4 lg:grid-cols-7">
            {Object.entries(s.counts).map(([k, n]) => (
              <div key={k} className="rounded-lg border border-gray-200 dark:border-gray-700 px-3 py-2">
                <p className="text-[11px] uppercase text-gray-500">{k}</p>
                <p className="text-lg font-semibold tabular-nums">{Number(n).toLocaleString('en-IN')}</p>
              </div>
            ))}
          </div>
          <p className="text-xs text-gray-500">
            Schema <span className="font-mono">{s.schema}</span> ·{' '}
            {s.last_import ? <>last import {s.last_import.applied_at?.replace('T', ' ').slice(0, 16)} by {s.last_import.applied_by} (catalogue exported {String(s.last_import.exported_at || '').slice(0, 10)})</> : 'no import yet - run scripts.v2pulse_import'}
            {' '}· hidden: {s.hidden.dashboards.length} reports, {s.hidden.masters.length} masters
          </p>
        </>
      )}

      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-lg border border-gray-300 dark:border-gray-600 overflow-hidden text-xs">
            {[['dashboards', 'Reports'], ['masters', 'Masters']].map(([k, l]) => (
              <button key={k} type="button" onClick={() => setKind(k)} className={`px-3 py-1 ${kind === k ? 'bg-indigo-600 text-white' : ''}`}>{l}</button>
            ))}
          </div>
          <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search by name" className="w-72 rounded-lg border border-gray-300 dark:border-gray-600 bg-transparent px-2 py-1 text-xs" />
          <span className="text-[11px] text-gray-500">Hidden entries are left out of the libraries for everyone but admins.</span>
        </div>
        <div className="overflow-auto rounded-lg border border-gray-200 dark:border-gray-700" style={{ maxHeight: 'calc(100vh - 360px)' }}>
          <table className="min-w-full text-xs">
            <thead className="sticky top-0 bg-gray-50 dark:bg-gray-900"><tr>
              <th className="px-2 py-1 text-left">Name</th><th className="px-2 py-1 text-left">{kind === 'dashboards' ? 'Category' : 'Owner'}</th>
              <th className="px-2 py-1 text-left">Status</th><th className="px-2 py-1" />
            </tr></thead>
            <tbody>{list.map(x => (
              <tr key={x.id || x.code} className="border-t border-gray-100 dark:border-gray-800">
                <td className="px-2 py-1"><Link to={kind === 'dashboards' ? `/v2pulse/dashboards/${x.id}` : `/v2pulse/masters/${x.code}`} className="hover:underline text-indigo-600">{x.name}</Link></td>
                <td className="px-2 py-1">{kind === 'dashboards' ? x.category : x.owner_dept}</td>
                <td className="px-2 py-1">{x.status}</td>
                <td className="px-2 py-1 text-right">
                  <button type="button" onClick={() => flip(x)} className="inline-flex items-center gap-1 rounded border border-gray-300 dark:border-gray-600 px-2 py-0.5 hover:bg-gray-50 dark:hover:bg-gray-800">
                    {shown(x) ? <><EyeOff size={11} /> Hide</> : <><Eye size={11} /> Show</>}
                  </button>
                </td>
              </tr>))}
              {!list.length && <tr><td colSpan={4} className="px-2 py-3 text-center text-gray-400">Nothing found</td></tr>}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
