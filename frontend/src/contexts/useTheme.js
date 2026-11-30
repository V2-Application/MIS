// ============================================================================
// useTheme.js - the theme context object and its hook
// ----------------------------------------------------------------------------
// <ThemeProvider> stays in ThemeContext.jsx, which imports ThemeContext here.
//
// WHY IT IS NOT IN THE .jsx: React Fast Refresh only hot-patches a module whose
// exports are ALL components. One plain value or hook exported beside a component
// makes it bail, and Vite then remounts the whole app - every open grid re-fetches
// and every filled filter panel is lost - on each save of that file. Production
// serves this app with `npm run dev` (vite.config.js), so it hit real users, not
// just whoever was editing. See contexts/useAuth.js for the log line.
// ============================================================================

import { createContext, useContext } from 'react';

export const ThemeContext = createContext({ theme: 'light', toggleTheme: () => {}, setTheme: () => {} });

export function useTheme() {
  return useContext(ThemeContext);
}
