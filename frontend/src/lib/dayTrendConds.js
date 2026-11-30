// ============================================================================
// dayTrendConds.js - the Day Wise Trend's measure-condition vocabulary
// ----------------------------------------------------------------------------
// Mirrors meas_cond_ids() in ml-engine's sf_day_trend.py. A day block has one
// column per day, so a condition names ONE number per row instead: a sale
// measure's TOTAL over the window, a range average as shown, or a stock tag's
// reading on the LAST day of it ('STK_Q:TOTAL' = the picked tags added up).
// The per-day PSF columns have no single number to test and are not offered.
// Kept out of the page files because a .jsx module must export components only
// (Fast Refresh).
// ============================================================================
const MEAS_LABEL = { SALE_Q: 'SALE-Q', SALE_V: 'SALE-V', GM_V: 'GM-V', DISCOUNT_V: 'DISC-V' };
// The KPIs that get the TD / MTD / L7D / L30D window columns (WIN_MEAS in the engine).
const WIN_MEAS = ['AVG_SALE_Q', 'AVG_SALE_V', 'AVG_STK_Q', 'AVG_STK_V', 'AVG_GM_V', 'AVG_AREA',
  'SALE_PSF', 'GP_PSF', 'STK_PSF', 'STR'];
const WINDOWS = ['TD', 'L7D', 'L30D', 'MTD'];

export function dayTrendMeasConds(tags = [], meas = []) {
  const out = meas.filter(m => MEAS_LABEL[m])
    .map(m => ({ id: m, label: `${MEAS_LABEL[m]} (window total)` }));
  for (const w of WINDOWS) {
    WIN_MEAS.filter(m => meas.includes(m))
      .forEach(m => out.push({ id: `${m}@${w}`, label: `${m.replace(/_/g, '-')} ${w}` }));
  }
  const all = tags.length > 1 ? [...tags, 'TOTAL'] : tags;
  for (const t of all) {
    for (const q of ['Q', 'V']) out.push({ id: `STK_${q}:${t}`, label: `${t}-STK-${q} (last day)` });
  }
  return out;
}
