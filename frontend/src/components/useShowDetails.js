// ============================================================================
// useShowDetails.js - the shared "show the explanatory chrome" switch
// ----------------------------------------------------------------------------
// The <DetailsToggle> button that drives it stays in ShowDetails.jsx; the value
// itself lives here, with the storage key and the same-tab broadcast it needs.
// That file's header explains why this is a window event and not context.
//
// WHY IT IS NOT IN THE .jsx: React Fast Refresh only hot-patches a module whose
// exports are ALL components. One plain value or hook exported beside a component
// makes it bail, and Vite then remounts the whole app - every open grid re-fetches
// and every filled filter panel is lost - on each save of that file. Production
// serves this app with `npm run dev` (vite.config.js), so it hit real users, not
// just whoever was editing. See contexts/useAuth.js for the log line.
// ============================================================================

import { useCallback, useEffect, useState } from 'react';

const KEY = 'v2.uploaderShowDetails';
const EVENT = 'v2:uploader-show-details';

function read() {
  // A private window, cleared site data, or a browser blocking storage all throw
  // or return null here. Off is the right answer in every one of those cases.
  try { return window.localStorage.getItem(KEY) === '1'; } catch { return false; }
}

/** `[showDetails, setShowDetails]`, shared by every consumer in every tab. */
export function useShowDetails() {
  const [show, setShow] = useState(read);

  useEffect(() => {
    const sync = () => setShow(read());
    window.addEventListener(EVENT, sync);        // this tab
    window.addEventListener('storage', sync);    // other tabs
    return () => {
      window.removeEventListener(EVENT, sync);
      window.removeEventListener('storage', sync);
    };
  }, []);

  const set = useCallback((next) => {
    const v = typeof next === 'function' ? next(read()) : !!next;
    try { window.localStorage.setItem(KEY, v ? '1' : '0'); } catch { /* not persisted; still applies */ }
    // Fired even when the write threw, so the toggle works in a private window
    // for the life of the page instead of appearing dead.
    window.dispatchEvent(new Event(EVENT));
  }, []);

  return [show, set];
}
