'use strict';

/**
 * planFormulas.js — Single source of truth for monthly sale-plan formula helpers.
 *
 * Both the month-plan EXPORT route and the SAVE-TO-DB route call createPlanHelpers()
 * so a single formula change propagates to both automatically.
 *
 * Frontend equivalent (MonthPlanExplorer.jsx) must be kept in sync manually:
 *   grQtyDisplay = B{n}_ACT_QTY  / B{n}_LYSP_QTY  - 1   (GR% Q column)
 *   grValDisplay = B{n}_ACT_VAL  / B{n}_LYSP_VAL  - 1   (GR% V column)
 *   grSaleQ      = LYSP_SALE_V   / B{n}_LYSP_VAL        (ratio, used as multiplier for Sale-Q)
 */

/**
 * Pure helper — exported standalone so callers can build mCatRevLyspQ BEFORE
 * calling createPlanHelpers (bootstrap dependency).
 */
const revLyspQtyForRow = r => {
  const lyspV = r.LYSP_SALE_V || 0, lyspGm = r.LYSP_GM_VAL || 0, lyspQ = r.LYSP_SALE_Q || 0;
  if (lyspV === 0) return 0;
  const gmPct = lyspGm / lyspV;
  if (gmPct >= 0.30) return lyspQ;
  const adj = lyspV * 0.70 / (lyspV - lyspGm);
  return Math.max(lyspQ * Math.max(0.30, adj), 0);
};

/**
 * createPlanHelpers — factory that returns all per-row formula helpers.
 *
 * @param {object}   opts.rgMap        - ref-group avg map, keyed by rgKeyFn(r)
 * @param {object}   opts.mCatLyspV    - SUM(LYSP_SALE_V) keyed by catKeyFn(r)
 * @param {object}   opts.mCatRevLyspQ - SUM(revLyspQtyForRow) keyed by catKeyFn(r)
 * @param {Array}    opts.b1E          - base-1 entries array
 * @param {Array}    opts.b2E          - base-2 entries array
 * @param {Array}    opts.b3E          - base-3 entries array
 * @param {Array}    opts.b4E          - base-4 entries array
 * @param {number}   opts.min_lysp_pct - minimum LYSP% threshold
 * @param {function} opts.rgKeyFn(r)   - returns rgMap lookup key for row r
 *   Export route (per-month loop):  r => `${r.REF_GRP_NEW}|${r.MAJ_CAT}`
 *   Save route  (all rows at once): r => `${r.FY_MONTH}|${r.REF_GRP_NEW}|${r.MAJ_CAT}`
 * @param {function} opts.catKeyFn(r)  - returns mCatLyspV/Q lookup key for row r
 *   Export route: r => r.MAJ_CAT
 *   Save route:   r => `${r.FY_MONTH}|${r.MAJ_CAT}`
 */
function createPlanHelpers({ rgMap, mCatLyspV, mCatRevLyspQ, b1E, b2E, b3E, b4E, min_lysp_pct, rgKeyFn, catKeyFn }) {

  // ── Pure stateless ─────────────────────────────────────────────────────────

  const internalGrCalc = (lyspVal, bLyspVal) =>
    (bLyspVal && bLyspVal !== 0) ? (lyspVal / bLyspVal) : 1;

  // GR% Q display: B{n}_ACT_QTY / B{n}_LYSP_QTY - 1
  const grQtyForRow = (r, bIdx) => {
    const bLyspQty = r[`b${bIdx}_lysp_qty`];
    const bActQty  = r[`b${bIdx}_act_qty`];
    return (bLyspQty && bLyspQty !== 0) ? ((bActQty || 0) / bLyspQty - 1) : 0;
  };

  // GR% V display: B{n}_ACT_VAL / B{n}_LYSP_VAL - 1
  const grValDisplayForRow = (r, bIdx) => {
    const bActVal  = r[`b${bIdx}_act_val`];
    const bLyspVal = r[`b${bIdx}_lysp_val`];
    return (bLyspVal && bLyspVal !== 0) ? ((bActVal || 0) / bLyspVal - 1) : 0;
  };

  // internalGrForRow: internal GR% for Sale-Q (LYSP_SALE_V based — NOT grValDisplayForRow)
  const internalGrForRow = (r, bIdx) => {
    if (r.store_status === 'NEW') {
      const a = rgMap[rgKeyFn(r)] || {};
      const bLyspAvg = a[`b${bIdx}_lysp`];
      return (bLyspAvg && a.lysp != null) ? (a.lysp / bLyspAvg) : 1;
    }
    return internalGrCalc(r.LYSP_SALE_V, r[`b${bIdx}_lysp_val`]);
  };

  // ── Map-dependent helpers ──────────────────────────────────────────────────

  const revLyspQty2ForRow = r => {
    const lyspV   = r.LYSP_SALE_V || 0;
    const catV    = mCatLyspV[catKeyFn(r)] || 0;
    const catQ    = mCatRevLyspQ[catKeyFn(r)] || 0;
    const lyspAsp = catQ > 0 ? catV / catQ : 0;
    if (lyspAsp <= 0) return revLyspQtyForRow(r);
    const avgAsp  = ((r.asp || 0) + lyspAsp) / 2;
    if (avgAsp  <= 0) return revLyspQtyForRow(r);
    const res     = lyspV / avgAsp;
    return isFinite(res) ? res : revLyspQtyForRow(r);
  };

  const minRxlGrQtyForRow = r => {
    const revLysp = revLyspQty2ForRow(r);
    const lyspRxl = r.lysp_rxl_value || 0;
    const rxlGr   = lyspRxl > 0 ? ((r.rxl_value || 0) / lyspRxl - 1) : 0;
    return Math.max(revLysp * (rxlGr * 0.5 + 1), 0) * 0; // ×0: disabled
  };

  const revBxActQtyForRow = (r, bIdx) => {
    const actVal = r[`b${bIdx}_act_val`] || 0;
    const actGm  = r[`b${bIdx}_act_gm`]  || 0;
    const actQty = r[`b${bIdx}_act_qty`] || 0;
    const gmPct  = actVal > 0 ? actGm / actVal : 0;
    if (gmPct >= 0.30) return Math.max(actQty, 0);
    const adj = (actVal - actGm) !== 0 ? actVal / ((actVal - actGm) / 0.70) : 0;
    return Math.max(actQty * Math.max(0.30, adj), 0);
  };

  const saleQForRow = (r, bIdx) => {
    if (r.store_status === 'UPC') return 0;
    const qty = revBxActQtyForRow(r, bIdx);
    if (qty == null || qty === 0) return 0;
    const internalGr = internalGrForRow(r, bIdx);
    return Math.round(Math.min(2.0, internalGr) * qty * 10) / 10;
  };

  const planQtyForRow = r => {
    if (r.store_status === 'UPC') return 0;
    const minLysp = revLyspQty2ForRow(r) * (min_lysp_pct / 100);
    const minRxl  = minRxlGrQtyForRow(r);
    const vals = [
      minRxl, minLysp,
      ...(b1E.length ? [saleQForRow(r, 1)] : []),
      ...(b2E.length ? [saleQForRow(r, 2)] : []),
      ...(b3E.length ? [saleQForRow(r, 3)] : []),
      ...(b4E.length ? [saleQForRow(r, 4)] : []),
    ];
    return Math.round(Math.max(...vals) * 10) / 10;
  };

  return {
    internalGrCalc,
    internalGrForRow,
    grQtyForRow,
    grValDisplayForRow,
    revLyspQtyForRow,
    revLyspQty2ForRow,
    revBxActQtyForRow,
    saleQForRow,
    planQtyForRow,
    minRxlGrQtyForRow,
  };
}

module.exports = { createPlanHelpers, revLyspQtyForRow };
