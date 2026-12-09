import React, { useEffect, useMemo, useRef } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { ExternalLink } from 'lucide-react';
import api from '../../../services/api';

/* A V2Pulse MIS explorer (Planning / Allocation), merged: V2Pulse's own page (public/v2pulse-mis, V2Pulse's
   core.js + stmj-explorer.js) in a frame of its own, so its styles stay inside it, driven by V2Pulse's own
   engine running in this app (ml-engine/app/v2pulse/mis, /api/v2pulse/mis/*).

   The frame never holds the sign-in token: its API calls come here (window.__v2pulseBridge) and go out through
   the app's own API client, which adds the token, refreshes it and applies the v2pulse permissions.

   /v2pulse/mis/pln-explorer?rpt=<code>   /v2pulse/mis/alc-explorer?rpt=<code> */
const PAGES = new Set(['pln-explorer', 'alc-explorer']);

function plainHeaders(h) {
  const out = {};
  const ct = h?.['content-type'];
  const cd = h?.['content-disposition'];
  if (ct) out['Content-Type'] = ct;
  if (cd) out['Content-Disposition'] = cd;
  return out;
}

async function send({ method, url, body, headers, signal }, retried = false) {
  const r = await api.request({
    method, url, data: body, headers, signal,
    responseType: 'arraybuffer', validateStatus: () => true, timeout: 900000,
    transformRequest: [(d) => d],          // the page sends JSON text / FormData already
  });
  if (r.status === 401 && !retried) {
    // a normal call runs the app's token refresh; then try once more
    await api.get('/v2pulse/config').catch(() => {});
    return send({ method, url, body, headers, signal }, true);
  }
  return { status: r.status, headers: plainHeaders(r.headers), data: r.data };
}

export default function MisExplorerPage() {
  const { page } = useParams();
  const loc = useLocation();
  const nav = useNavigate();
  const frame = useRef(null);
  const ok = PAGES.has(page);

  // the frame's address is set once per report; its own navigation (drill, presets) is mirrored into ours
  const src = useMemo(() => {
    const q = new URLSearchParams(loc.search);
    q.set('p', `/mis/${page}`);
    return `/v2pulse-mis/index.html?${q.toString()}`;
  }, [page]);   // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    window.__v2pulseBridge = {
      request: send,
      onRoute: (path, search) => {
        const m = /^\/mis\/([a-z0-9-]+)$/.exec(path || '');
        if (!m || !PAGES.has(m[1])) return;
        const q = new URLSearchParams(search); q.delete('embed');
        const next = `/v2pulse/mis/${m[1]}${q.toString() ? `?${q}` : ''}`;
        if (next !== window.location.pathname + window.location.search) nav(next, { replace: true });
      },
    };
    return () => { delete window.__v2pulseBridge; };
  }, [nav]);

  if (!ok) return <div className="v2pulse-root p-4 text-sm">Unknown page. <Link to="/v2pulse/reports" className="text-indigo-600 hover:underline">Back to the Report Library</Link></div>;

  const v2 = `https://v2pulse.v2retail.com/mis/${page}${loc.search}`;
  return (
    <div className="v2pulse-root flex flex-col flex-1 min-h-0 gap-1">
      <div className="flex items-center gap-2 text-[11px] text-gray-500">
        <Link to="/v2pulse/reports" className="hover:underline">V2Pulse › Report Library</Link>
        <span className="ml-auto" />
        <a href={v2} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 hover:underline"><ExternalLink size={11} /> same report on V2Pulse</a>
      </div>
      <iframe ref={frame} key={src} src={src} title="V2Pulse explorer"
        className="w-full flex-1 rounded-lg border border-gray-200 dark:border-gray-700 bg-white"
        style={{ minHeight: 'calc(100vh - 150px)' }} />
    </div>
  );
}
