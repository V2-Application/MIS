'use strict';

/* ============================================================================
   CO Option PR (Stage 2) column config — AKASH / Snowflake variant
   ----------------------------------------------------------------------------
   Served by GET /api/aks-opt-pr/co-opt-pr-columns. It DERIVES from the MSSQL
   config next door instead of restating it.

   WHY, because this file used to be a 250-line hand-maintained copy:
     * Same 8 views, same column keys, same order, same groups — verified, not
       assumed (test_co_grtpct_ssn.js re-checks it).
     * The two grids have to be comparable column-by-column or the MSSQL-vs-
       Snowflake parity check means nothing.
     * The copy drifted, silently and in the direction that matters — the
       TOOLTIP, which is the only place a planner can find out what a column
       means. When it was folded in (2026-08-25) it was still telling people:
         - MBQ  "DISP-Q + CM-SALE-Q + NM-SALE-Q, a 2-month cover window"
           — three terms. MBQ has been two terms on BOTH engines since the
           business ruled on it; this file never got the memo.
         - PUR-OPT-CNT  "Excel applies CEILING.MATH and we do not, so this
           reproduces Per-Opt MBQ exactly" — optPr.js has CEILING'd it for
           months, so the note described a divergence that no longer existed.
         - BGT-ST CL-STK-Q  "CHAINED — depends on which months are selected."
           It is computed per row on both engines and does not.
       It had also missed `formula:` on 15 columns, so the Snowflake page showed
       no fx badge and no formula on hover where the MSSQL page showed both.
     * An earlier round of the same rot cost the optionpr view five columns:
       this list declared 6 where the MSSQL config declared 11, so the mirrored
       grid dropped Month and every aggregate — while the SQL had been returning
       them all along.

   Two copies of prose that must agree is a losing bet. There is one copy now.
   Add a genuine Snowflake difference to DESC_OVERRIDES below; anything else
   belongs in ../coOptPrConfig.js, where both pages pick it up at once.
   ========================================================================== */

const base = require('../coOptPrConfig');

/* The ONLY text that legitimately differs: this engine reads the SILVER copy of
   the snapshot, so the table it names carries the SLV_ prefix. Keyed by column,
   applied to `desc` only — a formula that differed between the engines would be
   a bug in one of them, not a docs difference, so formulas are never overridden. */
const DESC_OVERRIDES = {
  TTL_GRT_Q: d => d.replace('MTF_SUB_DC_STK_SEG', 'SLV_MTF_SUB_DC_STK_SEG'),
};

const CO_OPT_PR_COLUMNS = Object.fromEntries(
  Object.entries(base.CO_OPT_PR_COLUMNS).map(([view, cols]) => [
    view,
    cols.map(col => {
      const rewrite = DESC_OVERRIDES[col.key];
      return rewrite && col.desc ? { ...col, desc: rewrite(col.desc) } : col;
    }),
  ]));

module.exports = {
  CO_OPT_PR_VIEWS: base.CO_OPT_PR_VIEWS,
  CO_OPT_PR_COLUMNS,
  CO_OPT_PR_GROUPS: base.CO_OPT_PR_GROUPS,
};
