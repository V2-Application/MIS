import React, { useState, useRef, useEffect, useMemo } from 'react';
import { useLocation } from 'react-router-dom';
import { Menu, Bell, Loader2, CheckCircle2, XCircle, Ban, Trash2 } from 'lucide-react';
import { useAuth } from '../contexts/useAuth';
import { accessiblePages } from '../lib/navPages';
import { useJobs } from '../contexts/useJobs';
import V2Mark from './brand/V2Mark';
import ThemeToggle from './hud/ThemeToggle';
import PerfToggle from './hud/PerfToggle';
import ShellSoundToggle from './shell/ShellSoundToggle';
import './shell/shell.css';

// Keyboard focus ring shared by the header's icon buttons.
const FOCUS = 'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-neon-cyan';

// Display only: the open page's name + its menu trail, read from the same nav tree the sidebar
// renders. Longest matching path wins, so /sf-mis/<slug> shows under its parent page.
function usePageTitle() {
  const { pathname } = useLocation();
  const { hasPermission } = useAuth();
  const pages = useMemo(() => accessiblePages(hasPermission || (() => false)), [hasPermission]);
  return useMemo(() => {
    if (pathname === '/') return { label: 'Home', trail: [] };
    let best = null;
    for (const p of pages.values()) {
      if ((pathname === p.to || pathname.startsWith(`${p.to}/`)) && (!best || p.to.length > best.to.length)) best = p;
    }
    return best || { label: 'V2 MIS', trail: [] };
  }, [pages, pathname]);
}

// Header notification bell — shows all background jobs (Month Plan / Space Plan / TRF-IN),
// with a running-count badge, plus Cancel (running) and Delete (finished) per job.
function JobsBell() {
  const { jobs, runningCount, cancelJob, deleteJob } = useJobs();
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    const h = e => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, []);
  const isRunning = s => s === 'running' || s === 'queued';
  return (
    <div className='relative' ref={ref}>
      <button onClick={() => setOpen(v => !v)} title='Background jobs' aria-label='Background jobs'
        className={`ck-ibtn ${open ? '!bg-raised !text-content' : ''}`}>
        <Bell size={16} strokeWidth={1.75} />
        {runningCount > 0 && (
          <span className='absolute top-0 right-0 min-w-[15px] h-[15px] px-1 rounded-full bg-brand text-white text-[9px] font-semibold ring-2 ring-card flex items-center justify-center'>{runningCount}</span>
        )}
      </button>
      {open && (
        <div className='absolute right-0 top-full mt-2 w-[min(92vw,380px)] bg-card border border-line rounded-lg shadow-glow-2 z-50 overflow-hidden animate-pop-in'>
          <div className='px-4 py-2.5 border-b border-line flex items-center justify-between'>
            <span className='font-display text-[10.5px] font-medium uppercase tracking-[0.22em] text-content'>Background jobs</span>
            {runningCount > 0 && <span className='text-[10px] text-brand font-semibold flex items-center gap-1'><Loader2 size={11} className='animate-spin' />{runningCount} running</span>}
          </div>
          <div className='max-h-[60vh] overflow-y-auto divide-y divide-line'>
            {jobs.length === 0 ? (
              <div className='px-4 py-6 text-center text-xs text-content-muted'>No background jobs.</div>
            ) : jobs.slice(0, 30).map(j => {
              const running = isRunning(j.status);
              const color = j.status === 'done' ? 'text-success' : j.status === 'error' ? 'text-danger' : j.status === 'cancelled' ? 'text-content-muted' : 'text-brand';
              const Icon = j.status === 'done' ? CheckCircle2 : j.status === 'error' ? XCircle : j.status === 'cancelled' ? Ban : Loader2;
              return (
                <div key={`${j.kind}:${j.id}`} className='px-3 py-2 flex items-start gap-2 hover:bg-raised transition-colors'>
                  <Icon size={13} className={`mt-0.5 shrink-0 ${color} ${running && Icon === Loader2 ? 'animate-spin' : ''}`} />
                  <div className='flex-1 min-w-0'>
                    <div className='flex items-center gap-1.5 text-[11px]'>
                      <span className='font-semibold text-content-body'>{j.label}</span>
                      <span className='text-content-muted'>#{j.id}</span>
                      <span className={`font-medium ${color}`}>{j.status}</span>
                    </div>
                    <div className='text-[10px] text-content-muted truncate'>
                      {j.phase ? `${j.phase} · ` : ''}
                      {j.saved != null ? `${Number(j.saved).toLocaleString()}${j.total ? ` / ${Number(j.total).toLocaleString()}` : ''} rows` : (j.message || '')}
                    </div>
                  </div>
                  <div className='shrink-0'>
                    {running ? (
                      <button onClick={() => cancelJob(j.kind, j.id)} title='Cancel job'
                        className={`p-1 rounded text-content-muted hover:text-danger hover:bg-danger/10 transition-colors ${FOCUS}`}><Ban size={13} /></button>
                    ) : (
                      <button onClick={() => deleteJob(j.kind, j.id)} title='Delete job'
                        className={`p-1 rounded text-content-muted hover:text-danger hover:bg-danger/10 transition-colors ${FOCUS}`}><Trash2 size={12} /></button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

export default function Header({ onMenuClick }) {
  const { user } = useAuth();
  const page = usePageTitle();

  return (
    <header className='ck-header sticky top-0 z-10 flex h-12 min-w-0 items-center gap-2 sm:gap-3 px-3 md:px-5 transition-colors'>
      {/* Mobile hamburger */}
      {onMenuClick && (
        <button
          onClick={onMenuClick}
          aria-label='Open navigation menu'
          title='Menu'
          className='ck-ibtn md:hidden -ml-1'
        >
          <Menu size={17} strokeWidth={1.75} />
        </button>
      )}

      {/* Logo — shown on mobile (sidebar is hidden there) */}
      <V2Mark size={24} title='V2 Retail' className='shrink-0 md:hidden' />

      {/* Page title + menu trail (Jost caps). Trail hides on small screens. */}
      <div className='flex min-w-0 flex-1 items-baseline gap-2 leading-none'>
        {page.trail.length > 0 && (
          <span className='ck-crumb hidden lg:inline truncate max-w-[40%]'>{page.trail.join(' / ')} /</span>
        )}
        <span className='ck-title truncate' title={[...page.trail, page.label].join(' › ')}>{page.label}</span>
      </div>

      {/* Right cluster */}
      <div className='flex shrink-0 items-center gap-1 sm:gap-1.5'>
        {user && (
          <span className='ck-user hidden xl:block truncate max-w-[200px] mr-1.5'>
            {user.full_name || user.username}
          </span>
        )}
        <JobsBell />
        <ShellSoundToggle />
        <PerfToggle />
        <span className='ck-hdr-sep hidden sm:block mx-1' aria-hidden='true' />
        <ThemeToggle />
      </div>

      {/* Slim V2 red accent under the bar (shell.css). */}
      <div aria-hidden='true' className='ck-hdr-rule' />
    </header>
  );
}
