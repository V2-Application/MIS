'use strict';

// ── OPT PR Algorithm Configuration ───────────────────────────────────────────
// Single source of truth for algorithm constants.
// Consumed by saleplan.js — change values here; SQL + exports update automatically.

const OPT_PR_CONFIG = {
  // Fallback CONS_PCT when OPT_PR_GRT_CONS_PCT has no matching zone/month row
  // (Col P in Excel: GRT%, default 25 %)
  grtConsPctDefault: 25,

  // DISP CONS% (Excel AT:BF) — no data table in current DB schema; assumed 1.0
  dispConsPct: 1.0,

  // OPT CNT rounding multiple — MROUND(x, 1) in Excel = ROUND(x, 0) in SQL
  optCntRoundMultiple: 1,
};

// ── Column Definitions ────────────────────────────────────────────────────────
// The frontend fetches these from GET /opt-pr-columns.
// Nothing about columns is hardcoded in the UI — add/rename here and it propagates
// to the table, toggles, export headers, and formula tooltip automatically.
//
// groups:
//   locked:true  → always visible, no toggle button shown
//   defaultOn    → whether the group's toggle is on at first load
//
// columns:
//   format: 'string' | 'number'
//   highlight: true  → OPT_PR_QTY-style blue/grey conditional rendering
//   desc             → shown as column header tooltip

const OPT_PR_COLUMN_DEFS = {
  groups: [
    { id: 'identity',   label: 'Identity',     locked: true,  defaultOn: true  },
    { id: 'budget',     label: 'Budget',        locked: false, defaultOn: true  },
    { id: 'options',    label: 'Options & MBQ', locked: false, defaultOn: true  },
    { id: 'stock',      label: 'Stock',         locked: false, defaultOn: false },
    { id: 'allocation', label: 'Allocation',    locked: false, defaultOn: true  },
    { id: 'result',     label: 'OPT PR',        locked: true,  defaultOn: true  },
  ],
  columns: [
    { key: 'ST_CD',          label: 'Store',        group: 'identity',   format: 'string',  desc: 'Store code' },
    { key: 'RDC_CD',         label: 'DC / RDC',     group: 'identity',   format: 'string',  desc: 'Distribution centre code' },
    { key: 'MAJ_CAT',        label: 'Major Cat',    group: 'identity',   format: 'string',  desc: 'Major category' },
    { key: 'RNG_SEG',        label: 'Seg',          group: 'identity',   format: 'string',  desc: 'Range segment' },
    { key: 'MONTH_YEAR',     label: 'Month',        group: 'identity',   format: 'string',  desc: 'Planning month (MMM-YYYY)' },
    { key: 'DISP_VALUE',     label: 'BGT Disp',     group: 'budget',     format: 'number',  desc: 'Budget display qty (units)' },
    { key: 'SALE_QTY',       label: 'BGT Sale',     group: 'budget',     format: 'number',  desc: 'Budget sales qty (units)' },
    { key: 'OPT_DENSITY',    label: 'OPT Density',  group: 'options',    format: 'number',  desc: 'Options per display unit (ACC DENSITY lookup)' },
    { key: 'OPT_CNT',        label: 'OPT Count',    group: 'options',    format: 'number',  desc: 'ROUND(BGT_Disp ÷ Density, 0)' },
    { key: 'REV_BGT_DISP_Q', label: 'Rev Disp',     group: 'options',    format: 'number',  desc: 'OPT_CNT × Density × DISP_CONS%' },
    { key: 'ST_MBQ',         label: 'ST MBQ',       group: 'options',    format: 'number',  desc: 'Store minimum buy qty = Rev_Disp + BGT_Sale' },
    { key: 'OPT_MBQ',        label: 'OPT MBQ',      group: 'options',    format: 'number',  desc: 'Per-option buy unit = ST_MBQ ÷ OPT_CNT' },
    { key: 'ST_STK_Q',       label: 'Opng Stk',     group: 'stock',      format: 'number',  desc: 'Store opening stock qty (at MAJCAT level)' },
    { key: 'GRT_CONS_PCT',   label: 'GRT%',         group: 'stock',      format: 'number',  desc: 'GRT zone allocation cap %' },
    { key: 'DISP_CONS_PCT',  label: 'Disp Cons%',   group: 'stock',      format: 'number',  desc: 'Display consumption % (1.0 = no adjustment). From OPT_PR_DISP_CONS_PCT lookup.' },
    { key: 'DC_STK_Q',       label: 'DC Stk',       group: 'stock',      format: 'number',  desc: 'DC opening stock qty' },
    { key: 'GRT_STK_Q',      label: 'GRT Stk',      group: 'stock',      format: 'number',  desc: 'GRT opening stock qty' },
    { key: 'DC_GRT_STK_Q',   label: 'DC + GRT',     group: 'stock',      format: 'number',  desc: 'Combined DC + GRT stock' },
    { key: 'TR_IN_Q',        label: 'TR-IN Need',   group: 'allocation', format: 'number',  desc: 'MAX(0, ST_MBQ − Opng_Stk)' },
    { key: 'GRT_ALLOC_Q',    label: 'GRT Alloc',    group: 'allocation', format: 'number',  desc: 'Total GRT alloc (tiers 35%+50%+75%, CEILING)' },
    { key: 'DC_ALLOC_Q',     label: 'DC Alloc',     group: 'allocation', format: 'number',  desc: 'Total DC alloc (tiers 35%+50%+75%+100%, CEILING)' },
    { key: 'OPT_PR_QTY',     label: 'OPT PR Qty',   group: 'result',     format: 'number',  highlight: true, desc: 'CEILING(MAX(0, MBQ − Opng_Stk − GRT − DC), OPT_MBQ)' },
  ],
};

module.exports = { OPT_PR_CONFIG, OPT_PR_COLUMN_DEFS };
