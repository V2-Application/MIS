'use strict';
/* ============================================================================
   autoSaleGen/params.js — Auto Sale Gen parameters (BRD section 5.12)
   ----------------------------------------------------------------------------
   The template's hard-coded constants, editable and saved. The last group are
   the template bugs of BRD 7.4, reproduced by default (spec D4: copy the Excel
   exactly first, fix later) — flipping one switches that step to the fix.
   ========================================================================== */

const WINDOWS = ['LW', 'MTD', 'L30', 'LM'];

const DEFAULT_PARAMS = Object.freeze({
  gmThreshold: 0.30,     // 5.3 at or above this GM% the rate stands
  minScale: 0.50,        // 5.3 floor of the margin scale
  negGmFactor: 0.8,      // 5.3 numerator = Sale_V x this when GM_V < 0 ...
  negGmWindows: ['MTD', 'LM'],   // ... in these windows only (Excel)
  new2Factor: 0.7,       // 5.4 k_store for NEW-2
  new2Days: 28,          // NEW-2 = opened within N days of the run date (as Auto Sale)
  l30Fallback: 0.3,      // 5.4 share of REV L-30D when LW sold nothing
  l30Window: 30,         // 5.2 L-30D divisor ceiling
  idxStart: 0.5,         // 5.6 index when the budget starts from zero
  idxCap: 1.5,           // 5.6 index cap
  cap0: { GM: 1.0, OTHER: 2.0 },   // 5.8 current-month rate cap
  capF: { GM: 1.3, OTHER: 2.0 },   // 5.8 forward-month rate cap
  defaultApf: 24,        // 5.11
  minProd: 20,           // 5.11 productivity index floor
  gmSegs: ['GM'],        // SEG values that take the GM rules
  /* row scope — the 11-Oct Excel is GM only, and only article-colours that sold (21-Oct-2026) */
  segments: ['GM'],      // SEG values planned at all (APP can be added)
  includeStockOnly: false,   // also plan keys with store stock but no sale in any window
  /* BRD 7.4 template bugs — Excel behaviour by default */
  lmDivisor: 31,         // LM per-day divisor (fix: days in last month)
  m5UsesRemDays: true,   // FY multiplies by remaining days (fix: days in month)
  allowDegrowth: false,  // FD takes MAX(100%, G) (fix: let G < 100% apply)
});

const num = (v, d) => (v !== '' && v !== null && v !== undefined && Number.isFinite(Number(v)) ? Number(v) : d);
const bool = (v, d) => (typeof v === 'boolean' ? v : d);
const segList = (v, def) => {
  const s = Array.isArray(v) ? [...new Set(v.map(x => String(x).toUpperCase().replace(/[^A-Z0-9_]/g, '').slice(0, 20)).filter(Boolean))] : [];
  return s.length ? s : [...def];
};
/* a cap of 0 (a cleared box) would zero every final rate: only a positive cap is taken */
const pos = (v, d) => { const x = num(v, d); return x > 0 ? x : d; };
const capTable = (src, def) => ({ GM: pos(src?.GM, def.GM), OTHER: pos(src?.OTHER, def.OTHER) });
/* ranges that keep the formulas defined (no divide by zero, no scale above 100%) */
const RANGE = {
  gmThreshold: [0, 0.99], minScale: [0, 1], lmDivisor: [1, 31], l30Window: [1, 365],
  idxCap: [0.01, 100], new2Factor: [0, 10], negGmFactor: [0, 10], l30Fallback: [0, 10],
};

/** Every value re-derived from the defaults, so a saved or posted set can never
    carry a key or type the SQL builder does not expect. */
function normParams(p = {}) {
  const D = DEFAULT_PARAMS;
  const out = {};
  for (const k of Object.keys(D)) {
    if (typeof D[k] === 'number') out[k] = num(p[k], D[k]);
    else if (typeof D[k] === 'boolean') out[k] = bool(p[k], D[k]);
  }
  /* out of range = the default, not a clamp to the edge: a typo should not quietly become 0.99 */
  for (const [k, [lo, hi]] of Object.entries(RANGE)) if (!(out[k] >= lo && out[k] <= hi)) out[k] = D[k];
  out.negGmWindows = Array.isArray(p.negGmWindows)
    ? [...new Set(p.negGmWindows.map(x => String(x).toUpperCase()))].filter(w => WINDOWS.includes(w))
    : [...D.negGmWindows];
  out.cap0 = capTable(p.cap0, D.cap0);
  out.capF = capTable(p.capF, D.capF);
  out.gmSegs = segList(p.gmSegs, D.gmSegs);
  out.segments = segList(p.segments, D.segments);
  return Object.fromEntries(Object.keys(D).map(k => [k, out[k]]));
}

module.exports = { DEFAULT_PARAMS, normParams, WINDOWS };
