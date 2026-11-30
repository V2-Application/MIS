// ============================================================================
// useLastLoad.js - one fetch of a page's { slug: {at, file, via, rows, by} } map
// ----------------------------------------------------------------------------
// The <LastLoaded> line that renders one entry stays in LastLoaded.jsx, whose
// header carries the PROMOTE_LOG and timezone notes that matter here.
//
// WHY IT IS NOT IN THE .jsx: React Fast Refresh only hot-patches a module whose
// exports are ALL components. One plain value or hook exported beside a component
// makes it bail, and Vite then remounts the whole app - every open grid re-fetches
// and every filled filter panel is lost - on each save of that file. Production
// serves this app with `npm run dev` (vite.config.js), so it hit real users, not
// just whoever was editing. See contexts/useAuth.js for the log line.
// ============================================================================

import { useEffect, useState } from 'react';

/**
 * One fetch of the page's whole { slug: { at, file, via, rows, by } } map.
 *
 * `fetcher` is the api method (api.getMtfLastLoad / api.getTrfLastLoad) — pass it
 * straight through: on the SQL Server variants it is undefined, which switches the
 * whole feature off rather than firing a request that would 404. Bump `refreshKey`
 * (the pages already keep an uploadKey counter for exactly this moment) to re-read
 * it after an upload finishes.
 *
 * Failures resolve to an empty map, never to a thrown error: this is decoration on
 * top of an uploader, and it must not be able to break the upload it decorates.
 */
export function useLastLoad(fetcher, refreshKey) {
  const [map, setMap] = useState(null);

  useEffect(() => {
    if (typeof fetcher !== 'function') { setMap(null); return undefined; }
    let cancelled = false;
    Promise.resolve()
      .then(fetcher)
      .then(res => { if (!cancelled) setMap((res && res.data) || {}); })
      .catch(() => { if (!cancelled) setMap({}); });
    return () => { cancelled = true; };
  }, [fetcher, refreshKey]);

  // `known` stays false until the answer is in, so a panel never shows
  // "not uploaded" for a moment before the real date arrives.
  return { map: map || {}, known: map != null };
}
