/**
 * ErrorBoundary — turns a render crash into a readable panel instead of a white screen.
 *
 * WHY THIS EXISTS. Until it did, one bad object in config/navTree.jsx blanked the entire
 * application. Sidebar's SubNavLink renders `<Icon size={12} />` unconditionally, so a
 * nav leaf declared without an `icon` resolved to `undefined`, React threw "Element type
 * is invalid", and with nothing to catch it the whole tree unmounted — sidebar, header
 * and page, on every route. The browser showed a blank page with no console context a
 * planner could act on, and it was indistinguishable from a mistyped URL (which also
 * rendered blank, because there was no catch-all route either). Two unrelated faults,
 * one symptom, no way to tell them apart.
 *
 * A boundary cannot prevent that class of bug. What it does is make it SAY SO, and keep
 * the rest of the app usable while it is fixed.
 *
 * CLASS COMPONENT ON PURPOSE. componentDidCatch / getDerivedStateFromError have no hook
 * equivalent; there is no useErrorBoundary. This is the one place in the codebase where
 * a class is not a leftover.
 *
 * WHAT IT DOES NOT CATCH, so nobody trusts it further than it goes:
 *   - errors thrown in event handlers, promises or setTimeout callbacks. React only
 *     routes RENDER-phase errors here. An `await` that rejects inside a click handler
 *     still needs its own try/catch — which is why the pages keep theirs.
 *   - errors during server-side rendering (not applicable here).
 *   - anything thrown above this boundary in the tree. Hence two of them in App.jsx:
 *     one around the shell, one around the routed page.
 *
 * RESETTING. `resetKey` is compared across renders and clears the error when it changes.
 * App.jsx passes the pathname, so navigating away from a broken page recovers instead of
 * leaving the boundary latched — which is the mistake that makes boundaries feel worse
 * than the crash.
 */
import React from 'react';
import { AlertOctagon, RotateCcw, RefreshCw, Home } from 'lucide-react';

/* A lazy chunk that 404s throws a plain Error whose message is the only signal. It is
   worth telling apart: the fix is a reload (the deploy moved), not a bug report. */
const isChunkError = (err) => {
  const m = String((err && (err.message || err.name)) || '');
  return /Loading chunk|Failed to fetch dynamically imported module|Importing a module script failed|ChunkLoadError|Unable to preload CSS/i.test(m);
};

export default class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null, info: null, shown: false };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    this.setState({ info });
    /* Logged rather than swallowed: the panel shows the message, but the console is
       where the component stack is actually readable. */
    console.error(`[ErrorBoundary${this.props.label ? ' ' + this.props.label : ''}]`,
      error, info?.componentStack);
  }

  componentDidUpdate(prev) {
    // Route changed (or the caller bumped resetKey) — clear and try rendering again.
    if (this.state.error && prev.resetKey !== this.props.resetKey) {
      this.setState({ error: null, info: null, shown: false });
    }
  }

  render() {
    const { error, info } = this.state;
    if (!error) return this.props.children;

    const chunk = isChunkError(error);
    const { label = 'this view', compact = false } = this.props;

    return (
      <div className={`flex ${compact ? '' : 'h-full'} w-full items-start justify-center p-6`}
           role="alert">
        <div className="w-full max-w-2xl rounded-lg border border-red-200 bg-red-50/60 p-5
                        dark:border-red-500/30 dark:bg-red-500/10">
          <div className="flex items-start gap-3">
            <AlertOctagon className="mt-0.5 h-5 w-5 shrink-0 text-red-600 dark:text-red-400" />
            <div className="min-w-0 flex-1">
              <h2 className="text-sm font-semibold text-red-900 dark:text-red-200">
                {chunk ? 'This page could not be loaded' : `Something broke in ${label}`}
              </h2>

              <p className="mt-1 text-[13px] text-red-800/90 dark:text-red-200/80">
                {chunk
                  ? 'A part of the app failed to download. This usually means it was '
                    + 'updated while your tab was open — reloading picks up the new version.'
                  : 'The rest of the app still works, so you can navigate away. If it '
                    + 'happens again, send the detail below to the team.'}
              </p>

              <p className="mt-2 break-words font-mono text-[11.5px] text-red-900/90 dark:text-red-200/90">
                {String(error.message || error)}
              </p>

              <div className="mt-4 flex flex-wrap items-center gap-2">
                <button
                  onClick={() => this.setState({ error: null, info: null, shown: false })}
                  className="inline-flex items-center gap-1.5 rounded border border-red-300 bg-white
                             px-2.5 py-1 text-xs font-medium text-red-800 hover:bg-red-50
                             dark:border-red-500/40 dark:bg-transparent dark:text-red-200">
                  <RotateCcw className="h-3.5 w-3.5" /> Try again
                </button>
                <button
                  onClick={() => window.location.reload()}
                  className="inline-flex items-center gap-1.5 rounded border border-red-300 bg-white
                             px-2.5 py-1 text-xs font-medium text-red-800 hover:bg-red-50
                             dark:border-red-500/40 dark:bg-transparent dark:text-red-200">
                  <RefreshCw className="h-3.5 w-3.5" /> Reload the page
                </button>
                {/* A hard href, not a router link: if the SHELL boundary tripped, the
                    router itself may be the thing that is broken. */}
                <a href="/"
                   className="inline-flex items-center gap-1.5 rounded border border-red-300 bg-white
                              px-2.5 py-1 text-xs font-medium text-red-800 hover:bg-red-50
                              dark:border-red-500/40 dark:bg-transparent dark:text-red-200">
                  <Home className="h-3.5 w-3.5" /> Go to Home
                </a>
                {info?.componentStack && (
                  <button
                    onClick={() => this.setState(s => ({ shown: !s.shown }))}
                    className="text-xs font-medium text-red-700 underline underline-offset-2
                               hover:text-red-900 dark:text-red-300">
                    {this.state.shown ? 'Hide detail' : 'Show detail'}
                  </button>
                )}
              </div>

              {this.state.shown && info?.componentStack && (
                <pre className="mt-3 max-h-64 overflow-auto rounded border border-red-200 bg-white/80
                                p-2 text-[11px] leading-relaxed text-red-900/90
                                dark:border-red-500/30 dark:bg-black/30 dark:text-red-200/90">
                  {info.componentStack.trim()}
                </pre>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }
}
