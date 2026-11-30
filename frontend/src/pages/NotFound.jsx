/**
 * NotFound — the catch-all for a path no <Route> matches.
 *
 * WHY THIS EXISTS. The app had no `path='*'` route, so an unmatched URL rendered an
 * empty <main> inside a working shell: no message, no hint that the path had moved, and
 * nothing to click. That is how a renamed route looks like a broken application. It also
 * made a mistyped URL indistinguishable from a render crash, which blanked the page for
 * an entirely different reason — see components/ErrorBoundary.jsx.
 *
 * NOT LAZY-LOADED, deliberately. Every other page in App.jsx is a lazy chunk; this one
 * is imported directly. It is a few hundred bytes, and it has to work in exactly the
 * situation where chunk loading is what went wrong.
 *
 * IT SHOWS THE PATH IT WAS ASKED FOR. That single line is what turns "the app is broken"
 * into a bug report someone can act on, and it is how a stale bookmark identifies itself.
 *
 * MOVED PATHS BELONG IN App.jsx AS REDIRECTS, NOT HERE. When a route is renamed, add a
 * <Navigate> for the old path so bookmarks keep working — /aks/state-ssn-model ->
 * /aks/nat-model is the worked example. This page is the fallback for paths that were
 * never real, not a redirect table.
 */
import React from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Compass, Home, ArrowLeft } from 'lucide-react';

export default function NotFound() {
  const { pathname, search } = useLocation();

  return (
    <div className="flex h-full w-full items-start justify-center p-6">
      <div className="w-full max-w-xl rounded-lg border border-line bg-card p-6">
        <div className="flex items-start gap-3">
          <Compass className="mt-0.5 h-5 w-5 shrink-0 text-content-muted" />
          <div className="min-w-0 flex-1">
            <h1 className="text-base font-semibold text-content-primary">
              There is no page at this address
            </h1>

            <p className="mt-1 text-[13px] text-content-secondary">
              The link may be out of date, or the page may have been renamed or removed.
              Everything else still works — pick a page from the sidebar.
            </p>

            <p className="mt-3 break-all rounded border border-line bg-base px-2 py-1.5
                          font-mono text-[11.5px] text-content-muted">
              {pathname}{search}
            </p>

            <div className="mt-4 flex flex-wrap items-center gap-2">
              <Link to="/"
                    className="inline-flex items-center gap-1.5 rounded border border-line bg-card
                               px-2.5 py-1 text-xs font-medium text-content-primary
                               hover:bg-base">
                <Home className="h-3.5 w-3.5" /> Go to Home
              </Link>
              {/* history.back(), not a router navigate: the previous entry may be
                  outside the app entirely, and going back there is still the right
                  answer for someone who arrived from a stale link. */}
              <button onClick={() => window.history.back()}
                      className="inline-flex items-center gap-1.5 rounded border border-line bg-card
                                 px-2.5 py-1 text-xs font-medium text-content-primary
                                 hover:bg-base">
                <ArrowLeft className="h-3.5 w-3.5" /> Back
              </button>
            </div>

            <p className="mt-4 text-[11px] text-content-muted">
              If a colleague sent you this link, send them the address above — it tells
              them which page moved.
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
