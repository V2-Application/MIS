// ============================================================================
// useJobs.js — the background-jobs context object and its hook
// ----------------------------------------------------------------------------
// HOOK ONLY; <JobsProvider> stays in JobsContext.jsx, which imports JobsContext
// from here. Split for the same reason as useAuth.js: a non-component export
// beside a component makes React Fast Refresh give up, and Vite then remounts
// the whole app on every save of the file. See useAuth.js for the log line.
// ============================================================================

import { createContext, useContext } from 'react';

export const JobsContext = createContext(null);

// The fallback keeps every consumer safe outside the provider — the bell and the
// job toasts are mounted in places that render before JobsProvider does.
export const useJobs = () => useContext(JobsContext) || {
  jobs: [], runningCount: 0, watchJob: () => {}, refreshJobs: () => {},
  cancelJob: async () => {}, deleteJob: async () => {},
};
