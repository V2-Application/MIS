/* ── Plan Live 360 column contract ───────────────────────────────────────────
   The grid and header definitions for /aks/plan-live-360, both grains.

   THE SERVER'S LIST IS AUTHORITATIVE. planning-service/src/routes/akash/
   planLive360.js holds STORE_COLS / RDC_COLS, and that is what decides the
   projected SELECT, the sort whitelist and the Excel header row. This file is
   the browser's view of the same contract and must be kept in step with it.

   Why duplicated at all: the two runtimes cannot share a module here, and the
   alternative — fetching the column spec at page load — would make the grid
   un-renderable until a round trip completed and put a schema negotiation in
   the path of every page view. The trade is a list that must be edited twice.
   A column present here but missing server-side renders as a permanently empty
   column; a column added server-side and not here is simply not displayed.
   Neither breaks the page, which is why this is a tolerable trade rather than
   a hidden fault.

   `t` is the cell type and drives both formatting and the K/L toggle:
     s  string    q  quantity (÷1e3 in K/L)   v  value (÷1e5 in K/L)
     n  plain number, never scaled (days, store counts)
     b  boolean coverage flag, rendered as a tick or a dash

   `f: true` puts the Excel-style filter menu on the header. Dimensions only —
   a checkbox list of 343,432 distinct floats is not a filter anyone can use,
   and the server rejects a non-whitelisted column with a 400 anyway.
   ------------------------------------------------------------------------- */

export const STORE_COLS = [
  { k: 'MONTH_LABEL',      h: 'Month',             t: 's', grp: 'IDENTITY', f: false },
  { k: 'ST_CD',            h: 'Store',             t: 's', grp: 'IDENTITY', f: true  },
  { k: 'ST_NM',            h: 'Store Name',        t: 's', grp: 'IDENTITY', f: true  },
  { k: 'RDC_CD',           h: 'RDC',               t: 's', grp: 'IDENTITY', f: true  },
  { k: 'MAJ_CAT',          h: 'Category',          t: 's', grp: 'IDENTITY', f: true  },
  { k: 'SSN',              h: 'Season',            t: 's', grp: 'IDENTITY', f: true  },

  { k: 'SALE_W_Q',         h: 'Sale Qty (W/STR)',  t: 'q', grp: 'SALE' },
  { k: 'SALE_W_V',         h: 'Sale Val (W/STR)',  t: 'v', grp: 'SALE' },
  { k: 'SALE_WO_Q',        h: 'Sale Qty (WO STR)', t: 'q', grp: 'SALE' },
  { k: 'SALE_WO_V',        h: 'Sale Val (WO STR)', t: 'v', grp: 'SALE' },

  { k: 'SPACE_DISP_Q',     h: 'Initial Disp Qty',  t: 'q', grp: 'SPACE' },

  { k: 'TRF_SALE_Q',       h: 'TRF Sale Qty',      t: 'q', grp: 'TRF' },
  { k: 'TRF_COVER_SALE_Q', h: 'Cover Sale Qty',    t: 'q', grp: 'TRF' },
  { k: 'TRF_OP_STK',       h: 'Opening Stock',     t: 'q', grp: 'TRF' },
  { k: 'TRF_DISP_CL_Q',    h: 'Bgt Disp Cl Qty',   t: 'q', grp: 'TRF' },
  { k: 'TRF_IN_STK_Q',     h: 'Transfer In Qty',   t: 'q', grp: 'TRF' },
  { k: 'TRF_CL_STK',       h: 'Closing Stock',     t: 'q', grp: 'TRF' },
  { k: 'TRF_SHORT_Q',      h: 'Short Qty',         t: 'q', grp: 'TRF' },
  { k: 'TRF_EXCESS_Q',     h: 'Excess Qty',        t: 'q', grp: 'TRF' },
  { k: 'TRF_COVER_DAY',    h: 'Cover Days',        t: 'n', grp: 'TRF' },

  { k: 'HAS_SALE',         h: 'Sale',              t: 'b', grp: 'COVERAGE' },
  { k: 'HAS_SPACE',        h: 'Space',             t: 'b', grp: 'COVERAGE' },
  { k: 'HAS_TRF',          h: 'TRF',               t: 'b', grp: 'COVERAGE' },
];

export const RDC_COLS = [
  { k: 'MONTH_LABEL',       h: 'Month',            t: 's', grp: 'IDENTITY', f: false },
  { k: 'RDC_CD',            h: 'RDC',              t: 's', grp: 'IDENTITY', f: true  },
  { k: 'RDC_NM',            h: 'RDC Name',         t: 's', grp: 'IDENTITY', f: true  },
  { k: 'MAJ_CAT',           h: 'Category',         t: 's', grp: 'IDENTITY', f: true  },
  { k: 'SSN_LIST',          h: 'Season',           t: 's', grp: 'IDENTITY', f: false },
  { k: 'STORES',            h: 'Stores',           t: 'n', grp: 'IDENTITY' },

  { k: 'SALE_W_Q',          h: 'Sale Qty (W/STR)', t: 'q', grp: 'SALE' },
  { k: 'SALE_W_V',          h: 'Sale Val (W/STR)', t: 'v', grp: 'SALE' },
  { k: 'SPACE_DISP_Q',      h: 'Initial Disp Qty', t: 'q', grp: 'SPACE' },

  { k: 'TRF_IN_STK_Q',      h: 'Transfer In Qty',  t: 'q', grp: 'TRF' },
  { k: 'TRF_DISP_CL_Q',     h: 'Bgt Disp Cl Qty',  t: 'q', grp: 'TRF' },
  { k: 'TRF_CL_STK',        h: 'Closing Stock',    t: 'q', grp: 'TRF' },

  { k: 'PP_BGT_PUR_Q',      h: 'Purchase Qty',     t: 'q', grp: 'PURCHASE' },
  { k: 'PP_POS_PO_RAISED',  h: 'PO Raised (+)',    t: 'q', grp: 'PURCHASE' },
  { k: 'PP_NEG_PO_RAISED',  h: 'PO Raised (-)',    t: 'q', grp: 'PURCHASE' },
  { k: 'PP_DC_STK_Q',       h: 'DC Stock',         t: 'q', grp: 'PURCHASE' },
  { k: 'PP_DC_CL_STK_Q',    h: 'DC Closing Stock', t: 'q', grp: 'PURCHASE' },
  { k: 'PP_TTL_TRF_OUT_Q',  h: 'PP Trf Out Qty',   t: 'q', grp: 'PURCHASE' },
  { k: 'PP_DC_SHORT_Q',     h: 'DC Short',         t: 'q', grp: 'PURCHASE' },
  { k: 'PP_DC_EXCESS_Q',    h: 'DC Excess',        t: 'q', grp: 'PURCHASE' },

  { k: 'TRF_VS_PP_OUT_DIFF',h: 'TRF vs PP Diff',   t: 'q', grp: 'CHECK' },
  { k: 'HAS_STORE_PLANS',   h: 'Store Plans',      t: 'b', grp: 'CHECK' },
  { k: 'HAS_PURCHASE',      h: 'Purchase',         t: 'b', grp: 'CHECK' },
];

/* Header band colours. One band per plan so a reader can tell at a glance which
   plan a column belongs to — with 25 columns across four plans, a single grey
   header row makes "is this the sale number or the transfer-in number?" a
   counting exercise. CHECK is amber because it is the only group that is not a
   plan: it is the reconciliation between two of them. */
export const GROUP_STYLE = {
  IDENTITY: { label: 'Identity',     cls: 'bg-gray-100'   },
  SALE:     { label: 'Sale Plan',    cls: 'bg-blue-50'    },
  SPACE:    { label: 'Space Plan',   cls: 'bg-violet-50'  },
  TRF:      { label: 'Transfer In',  cls: 'bg-green-50'   },
  PURCHASE: { label: 'Purchase',     cls: 'bg-orange-50'  },
  CHECK:    { label: 'Cross-check',  cls: 'bg-amber-100'  },
};

/** Ordered [{ key, label, cls, span }] for the grouped header row. */
export function groupSpans(cols) {
  const out = [];
  for (const c of cols) {
    const last = out[out.length - 1];
    if (last && last.key === c.grp) { last.span++; continue; }
    out.push({ key: c.grp, ...GROUP_STYLE[c.grp], span: 1 });
  }
  return out;
}

/* The named exception filters. These are the reason the page is worth building
   rather than four browser tabs: "which store-categories have a sale plan but
   no transfer-in" is not answerable by looking at any single plan, and for
   Sep-26 it is 83,692 rows. Keys must match `gaps` in the server's GRAINS. */
export const STORE_GAPS = [
  { k: 'complete',    label: 'Complete',       hint: 'All three plans have a row for this store-category' },
  { k: 'sale_no_trf', label: 'Sale, no TRF',   hint: 'Planned to sell it, no transfer-in planned' },
  { k: 'no_space',    label: 'No Space',       hint: 'No space-plan row — the store or category is outside the space plan' },
  { k: 'no_sale',     label: 'No Sale Plan',   hint: 'Transfer-in or space plans it, the sale plan does not' },
];

export const RDC_GAPS = [
  { k: 'pp_mismatch', label: 'TRF ≠ PP',       hint: 'Transfer-in and the purchase plan disagree on transfer-out demand' },
  { k: 'no_purchase', label: 'No Purchase',    hint: 'No purchase-plan row for this RDC-category' },
  { k: 'no_store',    label: 'No Store Plans', hint: 'Purchase plans it, no store-level plan rolls up to it' },
];

/** The Snowflake objects behind each tab, shown on the page so the result can
    be handed to someone without a portal login. Created by db-scripts/355. */
export const VIEW_NAME = {
  store: 'V2RETAIL.AKS_GOLD.VW_PLAN_LIVE_360',
  rdc:   'V2RETAIL.AKS_GOLD.VW_PLAN_LIVE_360_RDC',
};

export const COLS = { store: STORE_COLS, rdc: RDC_COLS };
export const GAPS = { store: STORE_GAPS, rdc: RDC_GAPS };
