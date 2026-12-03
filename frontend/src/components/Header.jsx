import React, { useMemo } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Menu, Sparkles } from 'lucide-react';
import { useAuth } from '../contexts/useAuth';
import { accessiblePages } from '../lib/navPages';
import V2Mark from './brand/V2Mark';
import ThemeToggle from './hud/ThemeToggle';
import PerfToggle from './hud/PerfToggle';
import ShellSoundToggle from './shell/ShellSoundToggle';
import './shell/shell.css';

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

export default function Header({ onMenuClick }) {
  const { user, hasPermission } = useAuth();
  const page = usePageTitle();
  const canAsk = !!hasPermission?.('sfwg_mis_ceo:view');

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
        {/* Phones: one tap to Ask, the app built for this screen size (/m). */}
        {canAsk && (
          <Link to='/m' className='ck-ibtn md:hidden' aria-label='Open Ask (mobile app)' title='Ask'>
            <Sparkles size={17} strokeWidth={1.75} className='text-brand' />
          </Link>
        )}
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
