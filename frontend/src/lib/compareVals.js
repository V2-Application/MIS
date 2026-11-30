// ============================================================================
// compareVals.js - the shared numeric-aware column comparator
// ----------------------------------------------------------------------------
// Used by DataTable and by the two hand-rolled grids that predate it
// (ProductMaster, StoreMaster), so all three sort a column the same way.
//
// WHY IT IS NOT IN THE .jsx: React Fast Refresh only hot-patches a module whose
// exports are ALL components. One plain value or hook exported beside a component
// makes it bail, and Vite then remounts the whole app - every open grid re-fetches
// and every filled filter panel is lost - on each save of that file. Production
// serves this app with `npm run dev` (vite.config.js), so it hit real users, not
// just whoever was editing. See contexts/useAuth.js for the log line.
// ============================================================================

/* Numbers compare numerically; everything else uses locale compare with the
   numeric option, so 'WK2' sorts before 'WK10'. */
export function compareVals(a, b) {
  const av = a ?? '', bv = b ?? '';
  const an = Number(av), bn = Number(bv);
  const bothNum = av !== '' && bv !== '' && !Number.isNaN(an) && !Number.isNaN(bn);
  if (bothNum) return an - bn;
  return String(av).localeCompare(String(bv), undefined, { numeric: true });
}
