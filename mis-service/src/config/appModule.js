'use strict';
/**
 * Which application this service is: 'mis' (E:\AKASH\MIS_APPLICATION) or 'planning'
 * (E:\AKASH\SALE_PLAN). The two apps were split out of one code base on 30-Nov-2026 and
 * still share the Snowflake Dump Scheduler tables (APP_OPS.DUMP_SCHEDULE / _RUN), so each
 * one must only list, register, run and reap the schedule kinds it owns — otherwise both
 * would fire the same cron and a restart of one would mark the other's live runs FAILED.
 *
 * The SAME file goes into both apps; APP_MODULE in .env picks the side. MIS owns the kinds
 * below; planning owns everything else (so a new planning kind needs no edit here).
 */
const APP_MODULE = String(process.env.APP_MODULE || 'mis').trim().toLowerCase() === 'planning'
  ? 'planning' : 'mis';

const MIS_VIEW_KINDS = Object.freeze([
  'mis_report', 'inv_report', 'vert_inv_build',
  'mis_day_load', 'mis_health_check', 'mis_var_po_load', 'mis_month_stock_load', 'mis_cc_rebuild',
  'bin_wise', 'day_trend', 'tna', 'var_po_pend', 'var_po_report', 'scm_report',
  'alloc_gap', 'stmj_gap',
]);
const MIS_SET = new Set(MIS_VIEW_KINDS);

/** True when this app owns schedules of `viewKind`. */
function ownsViewKind(viewKind) {
  const isMis = MIS_SET.has(String(viewKind || ''));
  return APP_MODULE === 'mis' ? isMis : !isMis;
}

/** SQL predicate on a VIEW_KIND column for the kinds this app owns (literals are our own constants). */
function ownedKindSql(col = 'VIEW_KIND') {
  const list = MIS_VIEW_KINDS.map(k => `'${k}'`).join(', ');
  return APP_MODULE === 'mis' ? `${col} IN (${list})` : `(${col} IS NULL OR ${col} NOT IN (${list}))`;
}

/** Cron registration switch. '0'/'false' = schedules are listed and can be run by hand, but no
    cron fires from this instance (used while the other app still owns the same schedules). */
const SCHEDULER_ENABLED = !/^(0|false|no|off)$/i.test(String(process.env.DUMP_SCHEDULER_ENABLED ?? '1').trim());

module.exports = { APP_MODULE, MIS_VIEW_KINDS, ownsViewKind, ownedKindSql, SCHEDULER_ENABLED };
