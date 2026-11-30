// ============================================================================
// useAuth.js — the auth context object and its hook
// ----------------------------------------------------------------------------
// DATA + HOOK ONLY. The <AuthProvider> that fills this context stays in
// AuthContext.jsx, which imports AuthContext from here.
//
// WHY THEY ARE IN SEPARATE FILES: React Fast Refresh can only hot-patch a
// module whose exports are ALL components. `export function useAuth()` sitting
// beside `export function AuthProvider()` made Vite bail on every save of the
// context file:
//
//   [vite] hmr invalidate /src/contexts/AuthContext.jsx
//          Could not Fast Refresh ("useAuth" export is incompatible)
//
// and because 28 files import the hook, that invalidation walked up to App.jsx
// and remounted the entire tree — every open grid re-fetched and every filled
// filter panel and half-finished upload dialog was lost. Production serves this
// app with `npm run dev` (see vite.config.js), so it landed on real users, not
// just on whoever was editing. Same reason config/aksPending.js exists.
// ============================================================================

import { createContext, useContext } from 'react';

export const AuthContext = createContext(null);

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}
