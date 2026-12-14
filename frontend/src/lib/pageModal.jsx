/* Page pop-up (14-Dec-2026, owner: "click on open to view it should come up as modal or popup ... do not
 * redirect different page"). openPage('/sf-mis-tna') shows that page over the current one, with its own
 * in-memory router, so links and tabs inside it move the pop-up, never the page underneath.
 *
 * React Router refuses a router inside a router; the outer location and route contexts are reset to
 * null / empty first, which is what makes the nested MemoryRouter legal. Auth, theme and every other
 * app context are inherited, so the page inside behaves exactly as when opened from the menu
 * (same permission check). The page in the pop-up is the same route table as the app (MainRoutes). */
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, Suspense } from 'react';
import { createPortal } from 'react-dom';
import {
  MemoryRouter, useLocation, useNavigate,
  UNSAFE_LocationContext as LocationContext, UNSAFE_RouteContext as RouteContext,
} from 'react-router-dom';
import { ExternalLink, X } from 'lucide-react';
import ErrorBoundary from '../components/ErrorBoundary';

const Ctx = createContext({ openPage: null });

/** { openPage(to, title?) } — openPage is null outside the app shell (callers then fall back to a link). */
export const usePageModal = () => useContext(Ctx);

const EMPTY_ROUTE = { outlet: null, matches: [], isDataRoute: false };

/** Keeps the pop-up's current path, so "Open full page" opens where the user has got to. */
function Track({ onPath }) {
  const loc = useLocation();
  useEffect(() => { onPath(loc.pathname + loc.search + loc.hash); }, [loc, onPath]);
  return null;
}

function PageModal({ to, title, Routes, onClose }) {
  const navigate = useNavigate();      // the REAL app router (rendered outside the reset contexts)
  const [path, setPath] = useState(to);
  const closeRef = useRef(null);

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } };
    document.addEventListener('keydown', onKey);
    const prev = document.activeElement;
    closeRef.current?.focus();
    return () => { document.removeEventListener('keydown', onKey); prev?.focus?.(); };
  }, [onClose]);

  return createPortal(
    <div className="fixed inset-0 z-[90] flex items-center justify-center bg-black/40 p-2 md:p-4"
         onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-label={title || 'Page'}
           className="flex h-[94vh] w-full max-w-[1800px] flex-col overflow-hidden rounded-xl border border-border bg-base shadow-2xl">
        <div className="flex shrink-0 items-center gap-3 border-b border-border bg-surface px-4 py-2">
          <div className="min-w-0 flex-1 truncate text-[12px] font-semibold uppercase tracking-[0.12em] text-content">
            {title || 'Page'}
          </div>
          <button type="button" onClick={() => { onClose(); navigate(path); }}
                  className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-[11px] text-content-secondary hover:bg-surface-hover"
                  title="Leave this page and open it full screen">
            <ExternalLink size={12} aria-hidden="true" /> Open full page
          </button>
          <button ref={closeRef} type="button" onClick={onClose} aria-label="Close"
                  className="rounded-md p-1 text-content-secondary hover:bg-surface-hover">
            <X size={16} aria-hidden="true" />
          </button>
        </div>
        <div className="app-main relative min-h-0 flex-1 overflow-hidden">
          <div className="absolute inset-0 flex flex-col overflow-y-auto p-3 md:p-4">
            <LocationContext.Provider value={null}>
              <RouteContext.Provider value={EMPTY_ROUTE}>
                <MemoryRouter initialEntries={[to]}>
                  <Track onPath={setPath} />
                  <ErrorBoundary label="this page" resetKey={to}>
                    <Suspense fallback={<div className="p-6 text-[11px] text-content-muted">Opening page…</div>}>
                      <Routes />
                    </Suspense>
                  </ErrorBoundary>
                </MemoryRouter>
              </RouteContext.Provider>
            </LocationContext.Provider>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** Wrap the app shell. `routes` is the component that renders the app's page routes. */
export function PageModalProvider({ routes, children }) {
  const [page, setPage] = useState(null);
  const openPage = useCallback((to, title) => setPage({ to, title, key: Date.now() }), []);
  const close = useCallback(() => setPage(null), []);
  const value = useMemo(() => ({ openPage }), [openPage]);
  return (
    <Ctx.Provider value={value}>
      {children}
      {page && <PageModal key={page.key} to={page.to} title={page.title} Routes={routes} onClose={close} />}
    </Ctx.Provider>
  );
}
