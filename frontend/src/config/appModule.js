/**
 * Which application this frontend is: 'mis' or 'planning'. The two apps were split from one code
 * base on 30-Nov-2026 and share the Dump Scheduler tables, so the scheduler page only offers the
 * kinds this app owns. Mirrors mis-service/src/config/appModule.js (MIS owns these kinds; planning
 * owns the rest).
 */
export const APP_MODULE = 'mis';
export const APP_TITLE = 'V2 MIS';

export const MIS_VIEW_KINDS = [
  'mis_report', 'inv_report', 'vert_inv_build',
  'mis_day_load', 'mis_health_check', 'mis_freshness_check', 'mis_var_po_load', 'mis_month_stock_load', 'mis_cc_rebuild',
  'bin_wise', 'day_trend', 'tna', 'var_po_pend', 'var_po_report', 'scm_report',
  'alloc_gap', 'stmj_gap', 'alloc_gen_clr',
  'report_snapshot',
];
const MIS_SET = new Set(MIS_VIEW_KINDS);

export const ownsViewKind = (vk) => (APP_MODULE === 'mis' ? MIS_SET.has(vk) : !MIS_SET.has(vk));
export const DEFAULT_VIEW_KIND = APP_MODULE === 'mis' ? 'mis_report' : 'plan';
