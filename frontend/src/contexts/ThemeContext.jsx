import React, { useState, useEffect, useCallback } from 'react';
// ThemeContext + useTheme() live in useTheme.js so this file exports only a component.
import { ThemeContext } from './useTheme';

// Resolve the initial theme once, before first paint, so there's no flash.
function getInitialTheme() {
  try {
    const saved = localStorage.getItem('theme');
    if (saved === 'light' || saved === 'dark') return saved;
  } catch { /* ignore */ }
  // V2 Retail fashion theme is light-first ("Day"); "Evening" (dark) is one toggle away and is
  // remembered once chosen.
  return 'light';
}

export function ThemeProvider({ children }) {
  const [theme, setThemeState] = useState(getInitialTheme);

  // Reflect theme onto <html> so Tailwind's `dark:` variants + global CSS apply.
  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle('dark', theme === 'dark');
    root.style.colorScheme = theme;       // native form controls / scrollbars
    try { localStorage.setItem('theme', theme); } catch { /* ignore */ }
  }, [theme]);

  const setTheme = useCallback((t) => setThemeState(t === 'dark' ? 'dark' : 'light'), []);
  const toggleTheme = useCallback(() => setThemeState(t => (t === 'dark' ? 'light' : 'dark')), []);

  return (
    <ThemeContext.Provider value={{ theme, toggleTheme, setTheme }}>
      {children}
    </ThemeContext.Provider>
  );
}
