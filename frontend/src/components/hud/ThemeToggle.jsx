import React from 'react';
import { Sun, Moon } from 'lucide-react';
import { useTheme } from '../../contexts/useTheme';
import '../shell/shell.css';

// Day / Evening switch (V2 Retail fashion theme). Same behaviour as before:
// useTheme().toggleTheme, aria-label 'Toggle theme', title names the target mode.
// Shows the CURRENT mode - a gold sun + "Day", or a gold moon + "Evening"; the word hides
// on very narrow screens so the header never overflows.
export default function ThemeToggle({ className = '' }) {
  const { theme, toggleTheme } = useTheme();
  const isDark = theme === 'dark';
  const Icon = isDark ? Moon : Sun;
  return (
    <button
      type='button'
      onClick={toggleTheme}
      title={isDark ? 'Switch to Day (light) mode' : 'Switch to Evening (dark) mode'}
      aria-label='Toggle theme'
      className={`ck-theme max-sm:!px-2 ${className}`}
    >
      <Icon size={14} strokeWidth={1.75} aria-hidden='true' />
      <span className='hidden sm:inline'>{isDark ? 'Evening' : 'Day'}</span>
    </button>
  );
}
