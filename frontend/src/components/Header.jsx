import React, { useState, useRef, useEffect } from 'react';
import { Menu, Sun, Moon, Bell, Loader2, CheckCircle2, XCircle, Ban, Trash2 } from 'lucide-react';
import { useTheme } from '../contexts/useTheme';
import { useAuth } from '../contexts/useAuth';
import { useJobs } from '../contexts/useJobs';
import v2Logo from '../assets/v2-logo.png';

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
        className='relative p-1.5 rounded-md text-content-secondary hover:bg-raised hover:text-content transition'>
        <Bell size={16} />
        {runningCount > 0 && (
          <span className='absolute -top-0.5 -right-0.5 min-w-[15px] h-[15px] px-1 rounded-full bg-red-500 text-white text-[9px] font-bold flex items-center justify-center'>{runningCount}</span>
        )}
      </button>
      {open && (
        <div className='absolute right-0 top-full mt-2 w-[min(92vw,380px)] bg-card border border-line rounded-xl shadow-xl z-50 overflow-hidden animate-pop-in'>
          <div className='px-4 py-2.5 border-b border-line flex items-center justify-between'>
            <span className='text-xs font-bold text-content'>Background Jobs</span>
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
                        className='p-1 rounded text-content-muted hover:text-danger hover:bg-danger/10 transition-colors'><Ban size={13} /></button>
                    ) : (
                      <button onClick={() => deleteJob(j.kind, j.id)} title='Delete job'
                        className='p-1 rounded text-content-muted hover:text-danger hover:bg-danger/10 transition-colors'><Trash2 size={12} /></button>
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

// Animated dark/light switch — used in both desktop and mobile headers.
function ThemeToggle() {
  const { theme, toggleTheme } = useTheme();
  const isDark = theme === 'dark';
  return (
    <button
      onClick={toggleTheme}
      title={isDark ? 'Switch to light mode' : 'Switch to dark mode'}
      aria-label='Toggle theme'
      className='relative inline-flex h-7 w-[52px] items-center rounded-full border transition-colors duration-300
                 border-line bg-raised'
    >
      {/* track icons */}
      <Sun  size={12} className='absolute left-1.5 text-amber-500 transition-opacity duration-300 dark:opacity-40' />
      <Moon size={12} className='absolute right-1.5 text-slate-300 opacity-40 transition-opacity duration-300 dark:opacity-100 dark:text-blue-300' />
      {/* sliding knob */}
      <span
        className={`inline-flex h-5 w-5 transform items-center justify-center rounded-full bg-white shadow-md transition-transform duration-300
                    ${isDark ? 'translate-x-[27px]' : 'translate-x-[3px]'}`}
      >
        {isDark
          ? <Moon size={11} className='text-slate-700' />
          : <Sun  size={11} className='text-amber-500' />}
      </span>
    </button>
  );
}

export default function Header({ onMenuClick }) {
  const { user } = useAuth();

  return (
    <header className='sticky top-0 z-10 flex h-12 items-center gap-3 border-b px-3 transition-colors
                       border-line bg-card dark:bg-subtle'>
      {/* Mobile hamburger */}
      {onMenuClick && (
        <button
          onClick={onMenuClick}
          aria-label='Open navigation menu'
          title='Menu'
          className='md:hidden p-1.5 rounded-md text-content-secondary hover:bg-raised hover:text-content transition'
        >
          <Menu size={16} />
        </button>
      )}

      {/* Logo — shown on mobile (sidebar is hidden there) */}
      <img src={v2Logo} alt='V2 Retail' className='h-6 w-auto object-contain md:hidden' />

      {/* Title — desktop only */}
      <div className='hidden md:flex flex-col leading-tight'>
        <span className='text-[13px] font-semibold text-content'>MIS Portal</span>
      </div>

      {/* Right cluster */}
      <div className='ml-auto flex items-center gap-3'>
        {user && (
          <span className='hidden sm:block text-[11px] font-medium text-content-secondary'>
            {user.full_name || user.username}
          </span>
        )}
        <JobsBell />
        <ThemeToggle />
      </div>
    </header>
  );
}
