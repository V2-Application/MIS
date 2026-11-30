'use strict';

// ── CO Option PR (Stage 2) column config ─────────────────────────────────────
// Single source of truth for the "Option PR" page. Served by GET /co-opt-pr-columns.
// One column set per view (= the 4 CO sheets). `format`: 'string' | 'number'.
// `highlight: true` → result-style emphasis. `status: true` → ACT/IN-ACT pill.
//
// Column letters in the `options` / `saved_options` descriptions below are SPEC-SHEET columns
// (option-pr_options TEMP.xlsb, A…AE) and match this array's order 1:1. They replace two older
// contradictory sets of source-workbook letters — the same column was cited as both AQ and BV.
//
// NOTE: the option/PR/BATTA views use BEST-GUESS formulas (see co_opt_pr.py) —
// column MEANING is confirmed from the file; the numbers are heuristic until the
// Excel formulas are supplied.

const CO_OPT_PR_VIEWS = [
  { id: 'majcat',   label: 'MAJ-CAT Summary', desc: 'Roll store OPT PR up to MAJ_CAT × RNG_SEG (CO-MAJCAT)' },
  { id: 'options',  label: 'Options',         desc: 'Option count + per-option spread (CO OPT CREATE)' },
  { id: 'optionpr', label: 'Option PR',       desc: 'Per-option PR by range band (CO OPTION-PR)' },
  { id: 'batta',    label: 'Final · BATTA',   desc: 'Rank + article no + batta → final OPT PR (CO-OPT-PR WITH BATTA)' },
  { id: 'summary',  label: 'Summary',         desc: 'Options + Option PR on ONE row, per RDC × Major Cat × RNG Seg × Month (Option PR side at OPT NO 1)' },
  { id: 'saved',    label: 'Saved Results',   desc: 'Rows persisted to CO_OPT_PR_RESULT by Save Result (no compute — reads the table)' },
];

const CO_OPT_PR_COLUMNS = {
  majcat: [
    { key: 'MAJ_CAT',      label: 'Major Cat',   group: 'key',   format: 'string' },
    { key: 'RNG_SEG',      label: 'RNG Seg',     group: 'key',   format: 'string' },
    { key: 'MONTH_YEAR',   label: 'Month',       group: 'key',   format: 'string' },
    { key: 'ST_CNT',       label: 'ST Count',    group: 'key',   format: 'number' },
    { key: 'MAX_OPT_PR_Q', label: 'MAX OPT PR',  group: 'qty',   format: 'number', desc: 'Highest store OPT PR-Q in the maj_cat-seg' },
    { key: 'AVG_OPT_PR_Q', label: 'AVG (ST>10)', group: 'qty',   format: 'number', desc: 'Average across stores when ≥10 carry it' },
    { key: 'MIN_OPT_PR_Q', label: 'MIN (ST>10)', group: 'qty',   format: 'number' },
    { key: 'RNG1_PR_Q',    label: 'RNG-1',       group: 'band',  format: 'number' },
    { key: 'RNG2_PR_Q',    label: 'RNG-2',       group: 'band',  format: 'number' },
    { key: 'RNG3_PR_Q',    label: 'RNG-3',       group: 'band',  format: 'number' },
    { key: 'RNG4_PR_Q',    label: 'RNG-4',       group: 'band',  format: 'number' },
  ],
  // STORE-level grain: one row per Store × MAJ_CAT × RNG_SEG × Month.
  // (Option-number expansion lives on the Option PR / BATTA views.)
  options: [
    { key: 'RDC_CD',         label: 'RDC CD',          group: 'key',    format: 'string', desc: 'From ST_MASTER' },
    { key: 'RDC_NM',         label: 'RDC Name',        group: 'key',    format: 'string' },
    { key: 'ST_CD',          label: 'Store',           group: 'key',    format: 'string' },
    { key: 'ST_NM',          label: 'Store Name',      group: 'key',    format: 'string' },
    { key: 'MAJ_CAT',        label: 'Major Cat',       group: 'key',    format: 'string' },
    { key: 'SSN',            label: 'SSN',             group: 'key',    format: 'string', desc: 'Season of the Major Cat (PRODUCT MASTER — one SSN per category). Drives NT-ACT GRT STK’s 10%/30% split and the GRT CONS % lookup.' },
    { key: 'RNG_SEG',        label: 'RNG Seg',         group: 'key',    format: 'string' },
    { key: 'ACC_DENSITY',    label: 'ACC Density',     group: 'qty',    format: 'number', desc: 'ACC_DENSITY from PRODUCT MASTER (per MAJ_CAT — month/store independent)' },
    { key: 'MONTH_YEAR',     label: 'Month',           group: 'key',    format: 'string' },
    { key: 'SEG_CONT_PCT',   label: 'Seg Cont%',       group: 'band',   format: 'pct',    desc: 'That store’s RDC CONT_PCT (Segment Contribution % upload)' },
    // Column ORDER below mirrors the OPT PR spec sheet (option-pr_options TEMP.xlsb) exactly:
    // DISP-Q leads the sale block, and MBQ sits ahead of ST-OPT-CNT.
    { key: 'SEG_DISP_Q',     label: 'DISP-Q',          group: 'qty',    format: 'number', desc: 'Store REV_DISP_QTY from MTF_REV_DISP_QTY_SEG × 1000' },
    { key: 'SEG_SALE_Q',     label: 'CM-SALE-Q',       group: 'qty',    format: 'number', desc: 'Current-month store sale from MTF_REV_SALE_QTY_SEG × 1000 (source is in thousands; shown unit-level)' },
    { key: 'SEG_SALE_NX_Q',  label: 'NM-SALE-Q',       group: 'qty',    format: 'number', desc: "NEXT month's sale (cover term of MBQ) — pulled automatically even when that month isn't selected" },
    { key: 'MBQ',            label: 'MBQ',             group: 'qty',    format: 'number', formula: '= DISP-Q + CM-SALE-Q', desc: 'DISP-Q + CM-SALE-Q — spec col M (=J+K), a 1-month cover window. NM-SALE-Q is reported but no longer part of MBQ.' },
    { key: 'ST_OPT_CNT',     label: 'ST-OPT-CNT',      group: 'qty',    format: 'number', formula: '= MROUND(DISP-Q ÷ ACC Density, 1)', desc: 'ROUND(DISP-Q ÷ ACC Density, 0)' },
    { key: 'PER_OPT_SALE_Q', label: 'CM PER OPT SALE-Q', group: 'qty',  format: 'number', formula: '= CM-SALE-Q ÷ ST-OPT-CNT', desc: 'CM-SALE-Q ÷ ST-OPT-CNT' },
    { key: 'PER_OPT_MBQ',    label: 'Per-Opt MBQ',     group: 'result', format: 'number', highlight: true, formula: '= MBQ ÷ ST-OPT-CNT', desc: 'MBQ ÷ ST-OPT-CNT' },
    { key: 'ST_STK_Q',       label: 'OP-ST-STK',       group: 'qty',    format: 'number', formula: '= month 1: Store Sub-Stock (SEG) snapshot × 1000  |  later months: previous BGT-ST CL-STK-Q', desc: 'Spec col Q. Store opening stock. Month 1 reads the latest MTF_SUB_ST_STK_SEG snapshot (source in thousands, so × 1000); every later month opens on the previous month’s BGT-ST CL-STK-Q, carried by the chain.' },
    { key: 'NT_ACT_STK_Q',   label: 'NT-ACT STK-Q',    group: 'qty',    format: 'number', formula: '= OP-ST-STK × season % (Algo Config)', desc: 'REV algo (24-Nov-2026): store opening × the Transfer In non-active % for this row’s season — Algo Config nt_pct_by_ssn, else the in/off-season factor. Same rule as the Transfer In plan. Was a literal 0.' },
    { key: 'NET_OP_STK_Q',   label: 'NET OP-STK-Q',    group: 'qty',    format: 'number', formula: '= MAX(OP-ST-STK − NT-ACT STK-Q, 0)', desc: 'Spec col S (units): MAX(OP-ST-STK − NT-ACT STK-Q, 0). This is the stock TRF-IN-Q is measured against, and the stock the store closing is built on.' },
    { key: 'TRF_IN_STK_Q',   label: 'TRF-IN-Q',        group: 'result', format: 'number', highlight: true, formula: '= IF(MBQ = 0, 0, MAX(MBQ − NET OP-STK-Q, 0))', desc: 'Spec col T (units, this seg × month row): IF(MBQ=0, 0, MAX(MBQ − NET OP-STK-Q, 0)). Basis of BTM UP TRF IN' },
    // TRF-IN / purchase block (spec cols U…AB). All UNITS — these used to be
    // divided by 1000 for display, which put them on a different scale from TRF-IN-Q / REV DC-STK.
    // Fully MONTH-wise: every row is its own Excel window; netting happens per
    // RDC × MAJ-CAT × SEG × MONTH.
    { key: 'BTM_UP_TRF_IN', label: 'BTM UP TRF IN', group: 'qty',    format: 'number', formula: '= SUMIFS(TRF-IN-Q  by RDC × MAJ-CAT × RNG Seg × Month)', desc: "Spec col U (units): Σ TRF-IN-Q over the stores of the same RDC × MAJ-CAT × Seg × MONTH" },
    // Spec-sheet order: OP-DC-STK-Q ahead of GRT Q, and REV DC-STK ahead of PUR-Q.
    { key: 'DC_STK_Q',      label: 'OP-DC-STK-Q',   group: 'qty',    format: 'number', formula: '= month 1: DC Sub-Stock (SEG) snapshot × 1000  |  later months: previous BGT-DC CL-STK-Q', desc: "Spec col V (units): DC stock for this RDC × MAJ-CAT × Seg. Month 1 reads the latest MTF_SUB_DC_STK_SEG snapshot; every later month opens on the previous month’s BGT-DC CL-STK-Q. Renamed from 'DC-STK-Q' per the OPT PR spec sheet — the stored/SQL key is still DC_STK_Q." },
    { key: 'TTL_GRT_Q',   label: 'TTL GRT Q',   group: 'qty', format: 'number', formula: '= month 1: DC Sub-Stock (SEG) GRT snapshot × 1000  |  later months: previous TTL GRT Q + season-end excess returns arriving', desc: 'The GRT STOCK POOL for this RDC × MAJ-CAT × Seg. REV algo (24-Nov-2026): month 1 is the MTF_SUB_DC_STK_SEG GRT_STK_Q snapshot; every later month adds the stock the Season-End Excess lines (Algo Config) returned from stores — read from the MAJ × SEG Transfer In plan (SUMMER_GRT_Q) and landing in the line’s use month (blank = the month after), as in the Purchase Plan.' },
    { key: 'OP_GRT_QTY',  label: 'OP GRT QTY',  group: 'qty', format: 'number', formula: '= month 1: TTL GRT Q  |  later months: previous BGT-GRT CL-STK-Q + returns arriving', desc: 'Opening of the GRT pool. Month 1 opens on TTL GRT Q; every later month opens on the PREVIOUS month’s BGT-GRT CL-STK-Q plus the season-end excess returns arriving this month (REV algo, same as the Purchase Plan).' },
    { key: 'NT_ACT_GRT_STK', label: 'NT-ACT GRT STK', group: 'qty', format: 'number', formula: '= TTL GRT Q × season % (Algo Config)', desc: 'The NON-ACTIVE slice of the GRT pool. REV algo (24-Nov-2026): the % is the Purchase Plan one — Algo Config grt_nt_act_pct_by_ssn, else the in/off-season %. Was a fixed 10% (S / OC / A) or 30%. Re-applied each month as the pool moves.' },
    { key: 'GRT_CONS_PCT', label: 'GRT CONS %', group: 'band', format: 'pct', formula: '= Algo Config GRT CONS % grid (month × season), else 35%', desc: 'REV algo (24-Nov-2026): the Purchase Plan’s GRT CONS % — Algo Config “GRT CONS % & CAP” grid for this month and season; a blank cell = grt_cons_pct_default (35%). Was the GRT Contribution % upload, else 25%.' },
    { key: 'GRT_Q',         label: 'GRT CONS Q',    group: 'qty',    format: 'number', formula: '= MIN(BTM UP TRF IN × cap %, OP GRT QTY, MAX(TTL GRT Q − NT-ACT GRT STK, 0) × GRT CONS %)', desc: "The month's release out of the GRT pool, capped three ways — cap % of cluster demand, the pool's opening, and the ACTIVE pool × GRT CONS %. REV algo (24-Nov-2026): cap % = Algo Config cap grid (month × season), else 30% (W / PW: the winter %) — was a fixed 30%. Re-derived every month." },
    { key: 'TTL_DC_STK_Q',  label: 'TTL-DC-ST-Q',   group: 'qty',    format: 'number', formula: '= OP-DC-STK-Q + GRT CONS Q', desc: "Spec col AC (units): this row's month GRT CONS Q + OP-DC-STK-Q" },
    { key: 'REV_DC_STK',      label: 'REV DC-STK',       group: 'qty', format: 'number', formula: '= MAX((TRF-IN-Q ÷ BTM UP TRF IN) × MIN(BTM UP TRF IN, TTL-DC-ST-Q), 0)', desc: 'Spec col Y (units): what this store actually RECEIVES out of DC + GRT = MAX((TRF-IN-Q ÷ BTM UP TRF IN) × MIN(BTM UP TRF IN, TTL-DC-ST-Q), 0). Equals TRF-IN-Q whenever cluster supply covers cluster demand, and is strictly less when the DC is short.' },
    { key: 'FINAL_PUR_Q',   label: 'PUR-Q',         group: 'result', format: 'number', highlight: true, formula: '= MROUND(MAX(TRF-IN-Q − REV DC-STK, 0), 1)', desc: "Spec col Z (units, per store × seg × MONTH): MAX(TRF-IN-Q − (TRF-IN ÷ BTM UP) × MIN(BTM UP, TTL-DC), 0) — the month's need left after this store's pro-rata DC+GRT share" },
    { key: 'PUR_Q_OPT',     label: 'PUR-OPT-CNT',   group: 'result', format: 'number', formula: '= CEILING(PUR-Q ÷ Per-Opt MBQ, 1)', desc: 'Spec col AA — an option COUNT, per store × seg × month: PUR-Q ÷ per-option MBQ. Renamed from the misleading "PER-OPT-PUR-Q" (it counts options, it is not a quantity); the stored key is still PUR_Q_OPT.' },
    { key: 'PUR_PER_OPT_Q', label: 'PER-OPT-PUR-Q', group: 'result', format: 'number', formula: '= PUR-Q ÷ PUR-OPT-CNT', desc: 'Spec col AB (=Z÷AA): the purchase quantity carried by each purchased option (units) = PUR-Q ÷ PUR-OPT-CNT. PUR-OPT-CNT is now CEILING-ed per the workbook, so this is a genuinely different number from Per-Opt MBQ.' },
    { key: 'BGT_NT_ACT_Q',  label: 'BGT-NT ACT-Q',  group: 'qty',    format: 'number', formula: '= NT-ACT STK-Q × 0', desc: 'Spec col AC: budget net act qty. Opening twin NT ACT-Q is × 0, so this is 0.' },
    { key: 'NET_ST_CL_STK_Q', label: 'BGT-ST CL-STK-Q',  group: 'qty', format: 'number', formula: '= MAX(TRF-IN-Q + NET OP-STK-Q − CM-SALE-Q, 0)', desc: 'Spec col AD (units): TRF-IN-Q + NET OP-STK-Q − CM-SALE-Q, floored at 0. Computed PER ROW — it is no longer chained, so every month reads its own OP-ST-STK and narrowing the Month filter does not change it. (Stored column is still named NET_ST_CL_STK_Q.)' },
    { key: 'BGT_DC_CL_STK_Q', label: 'BGT-DC CL-STK-Q',  group: 'qty', format: 'number', formula: '= ROUND(MAX(TTL-DC-ST-Q − SUMIFS(REV DC-STK  by RDC × MAJ-CAT × RNG Seg × Month), 0), 0)', desc: "Spec col AE (units): DC stock left after every store in the cluster has drawn its share = ROUND(MAX(TTL-DC-ST-Q − Σ REV DC-STK over RDC × MAJ-CAT × Seg × Month, 0), 0)." },
    { key: 'BGT_GRT_CL_STK_Q', label: 'BGT-GRT CL-STK-Q', group: 'qty', format: 'number', formula: '= MAX(OP GRT QTY − GRT CONS Q, 0)', desc: 'What is left in the GRT pool after this month’s consideration was released = MAX(OP GRT QTY − GRT Q, 0). It IS next month’s OP GRT QTY. It nets against GRT Q, not REV DC-STK: the shipment is already netted by BGT-DC CL-STK-Q, and TTL-DC-ST-Q already contains GRT Q.' },
  ],
  // Option-line skeleton: RDC × MAJ_CAT × RNG_SEG grain (not per month).
  // TTL_OPT = MAX(ST Opt Cnt) across stores & selected months → lines 001…TTL_OPT.
  optionpr: [
    { key: 'RDC_CD',  label: 'RDC CD',    group: 'key',    format: 'string' },
    { key: 'RDC_NM',  label: 'RDC Name',  group: 'key',    format: 'string' },
    { key: 'MAJ_CAT', label: 'Major Cat', group: 'key',    format: 'string' },
    { key: 'RNG_SEG', label: 'RNG Seg',   group: 'key',    format: 'string' },
    { key: 'MONTH_YEAR', label: 'Month',  group: 'key',    format: 'string', desc: 'The option lines are generated PER MONTH — running 12 months returns 12 × the single-month row count.' },
    // NOT "× Month". TTL_OPT is a RANGE decision for the cluster and is
    // month-independent — see the note at the top of this block, which said so all
    // along while the SQL and this tooltip both grouped by month anyway.
    { key: 'TTL_OPT', label: 'TTL OPT',   group: 'qty',    format: 'number', formula: '= MAX(ST-OPT-CNT over the stores of this RDC × Major Cat × RNG Seg)  — all months', desc: 'The most options any one store in this cluster needs, taken across ALL months. It is a range decision for the RDC × Major Cat × RNG Seg, so every month of the cluster gets the SAME number of option lines — it does not shrink in a month whose display happened to dip.' },
    { key: 'OPT_NO',  label: 'OPT NO',    group: 'rank',   format: 'string', desc: 'Generated option lines 001 … TTL_OPT, restarting each month' },
    // OP_ST_CONT removed 2026-08-14 — it was the SAME COUNT expression as
    // BGT_OP_ST_CNT below, so the grid showed one number twice. See co_opt_pr.py.
    // CO-OPTION PLAN cols Y..AB (VER.0068 MAJ-CAT-ST-TRF-IN). The workbook repeats these four
    // per month across the sheet; our rows already carry a Month, so one set is enough.
    { key: 'BGT_OP_ST_CNT', label: 'BGT-OP ST-CNT', group: 'qty', format: 'number', formula: '= COUNT(stores whose ST-OPT-CNT ≥ OPT NO)  — CO-OPTION PLAN col Y', desc: 'Budget side: how many stores of this RDC × Major Cat × RNG Seg × Month carry an option this deep. Workbook col Y. (An OP-ST Cont column used to sit beside this one showing the identical COUNT; it was removed 2026-08-14.)' },
    { key: 'BGT_OP_SALE_Q', label: 'BGT-OP SALE-Q', group: 'qty', format: 'number', formula: '= SUM(CM PER OPT SALE-Q of those stores)  — CO-OPTION PLAN col Z', desc: 'Sale carried by this option line across the cluster: the per-option sale of every store whose ST-OPT-CNT reaches this OPT NO.' },
    { key: 'PUR_ST_CNT',    label: 'PUR ST-CNT',    group: 'result', format: 'number', formula: '= COUNT(stores whose PUR-OPT-CNT ≥ OPT NO)  — CO-OPTION PLAN col AA', desc: 'Purchase side: how many stores actually need to BUY an option this deep. Always ≤ BGT-OP ST-CNT, since stock and the DC share cover part of the need.' },
    { key: 'PUR_OP_QTY',    label: 'PUR OP-QTY',    group: 'result', format: 'number', highlight: true, formula: '= SUM(PER-OPT-PUR-Q of those stores)  — CO-OPTION PLAN col AB', desc: 'Units to purchase for this option line across the cluster: the per-option purchase quantity of every store whose PUR-OPT-CNT reaches this OPT NO.' },
  ],
  /* SUMMARY — the Options and Option PR data on ONE row.
     Grain: RDC × MAJ_CAT × RNG_SEG × MONTH, the only grain the two views share
     (Options is per store, Option PR is per option line). The Options measures are
     summed to that grain; the cluster-CONSTANT ones (BTM UP, DC, GRT, TTL-DC, DC
     closing) are taken as-is because they already sit at cluster level on every store
     row — summing them would multiply them by the store count. The Option PR side is
     OPT NO 1, the widest line, so it is the cluster's headline. */
  summary: [
    { key: 'RDC_CD',     label: 'RDC CD',    group: 'key', format: 'string' },
    { key: 'RDC_NM',     label: 'RDC Name',  group: 'key', format: 'string' },
    { key: 'MAJ_CAT',    label: 'Major Cat', group: 'key', format: 'string' },
    { key: 'RNG_SEG',    label: 'RNG Seg',   group: 'key', format: 'string' },
    { key: 'MONTH_YEAR', label: 'Month',     group: 'key', format: 'string' },
    { key: 'ST_CNT',     label: 'Stores',    group: 'key', format: 'number', desc: 'Stores in this cluster for this month.' },
    { key: 'ST_OPT_CNT',  label: 'Σ ST-OPT-CNT',  group: 'qty', format: 'number', formula: '= Σ MROUND(DISP-Q ÷ ACC Density, 1) over the cluster', desc: 'Store option count, summed — how many option lines the cluster carries across its stores.' },
    { key: 'PUR_OPT_CNT', label: 'Σ PUR-OPT-CNT', group: 'qty', format: 'number', formula: '= Σ CEILING(PUR-Q ÷ Per-Opt MBQ, 1) over the cluster', desc: 'Purchased option count, summed. 0 when the cluster needs no purchase.' },
    // ── How deep into the option range each side reaches, with the total over exactly
    //    those lines. Read as a pair: BGT may fund 60 of 81 options while only 16 are
    //    purchased, so the two depths — and the two sums — are separate numbers.
    { key: 'BGT_OPT_NO_CNT',    label: 'OPT NO · BGT',     group: 'band',   format: 'number', formula: '= COUNT(OPT NO where BGT-OP SALE-Q > 0)', desc: 'Option numbers the budget side reaches, out of TTL OPT.' },
    { key: 'BGT_OP_SALE_Q_ALL', label: 'Σ BGT-OP SALE-Q',  group: 'result', format: 'number', formula: '= Σ BGT-OP SALE-Q over those option lines', desc: 'All option lines, not just line 001.' },
    { key: 'PUR_OPT_NO_CNT',    label: 'OPT NO · PUR',     group: 'band',   format: 'number', formula: '= COUNT(OPT NO where PUR OP-QTY > 0)', desc: 'Option numbers actually purchased.' },
    { key: 'PUR_OP_QTY_ALL',    label: 'Σ PUR OP-QTY',     group: 'result', format: 'number', highlight: true, formula: '= Σ PUR OP-QTY over those option lines', desc: 'All option lines, not just line 001.' },
    // ── Options side, summed over the cluster's stores ──
    { key: 'DISP_Q',      label: 'Σ DISP-Q',     group: 'qty', format: 'number', formula: '= Σ DISP-Q over the cluster' },
    { key: 'CM_SALE_Q',   label: 'Σ CM-SALE-Q',  group: 'qty', format: 'number', formula: '= Σ CM-SALE-Q' },
    { key: 'NM_SALE_Q',   label: 'Σ NM-SALE-Q',  group: 'qty', format: 'number', formula: '= Σ NM-SALE-Q (reported only — not in MBQ)' },
    { key: 'MBQ',         label: 'Σ MBQ',        group: 'qty', format: 'number', formula: '= Σ (DISP-Q + CM-SALE-Q)' },
    { key: 'OP_ST_STK',   label: 'Σ OP-ST-STK',  group: 'qty', format: 'number', formula: '= Σ store opening stock' },
    { key: 'TRF_IN_Q',    label: 'Σ TRF-IN-Q',   group: 'qty', format: 'number', formula: '= Σ MAX(MBQ − NET OP-STK-Q, 0)' },
    { key: 'BTM_UP_TRF_IN', label: 'BTM UP',     group: 'result', format: 'number', highlight: true, formula: '= SUMIFS(TRF-IN-Q) for the cluster — cluster DEMAND', desc: 'Cluster-level already, so not re-summed.' },
    { key: 'DC_STK_Q',    label: 'OP-DC-STK-Q',  group: 'qty', format: 'number', desc: 'DC opening = the PREVIOUS month’s BGT-DC CL-STK-Q (carried forward), not the static upload.' },
    { key: 'GRT_Q',       label: 'GRT CONS Q',   group: 'qty', format: 'number', formula: '= MIN(BTM UP TRF IN × cap %, OP GRT QTY, MAX(TTL GRT Q − NT-ACT GRT STK, 0) × GRT CONS %)' },
    { key: 'TTL_DC_STK_Q', label: 'TTL-DC-ST-Q', group: 'result', format: 'number', highlight: true, formula: '= OP-DC-STK-Q + GRT CONS Q — cluster SUPPLY' },
    { key: 'REV_DC_STK',  label: 'Σ REV DC-STK', group: 'qty', format: 'number', formula: '= Σ allocation actually shipped' },
    { key: 'FINAL_PUR_Q', label: 'Σ PUR-Q',      group: 'result', format: 'number', highlight: true, formula: '= Σ MROUND(MAX(TRF-IN − REV DC-STK, 0), 1)', desc: 'Zero for the whole cluster when SUPPLY ≥ DEMAND.' },
    { key: 'BGT_DC_CL_STK_Q', label: 'BGT-DC CL-STK-Q', group: 'qty', format: 'number', desc: 'DC left over — becomes NEXT month’s OP-DC-STK-Q.' },
    // ── Option PR side, at OPT NO 1 ──
    { key: 'TTL_OPT',       label: 'TTL OPT',       group: 'band', format: 'number', formula: '= MAX(ST-OPT-CNT) over RDC × Major Cat × RNG Seg — no month' },
    { key: 'BGT_OP_ST_CNT', label: 'BGT-OP ST-CNT', group: 'result', format: 'number', formula: '= COUNT(stores with ST-OPT-CNT ≥ 1)', desc: 'Option PR line 001.' },
    { key: 'BGT_OP_SALE_Q', label: 'BGT-OP SALE-Q', group: 'result', format: 'number', formula: '= SUMIFS(CM PER OPT SALE-Q, ST-OPT-CNT ≥ 1)' },
    { key: 'PUR_ST_CNT',    label: 'PUR ST-CNT',    group: 'result', format: 'number', highlight: true, formula: '= COUNT(stores with PUR-OPT-CNT ≥ 1)' },
    { key: 'PUR_OP_QTY',    label: 'PUR OP-QTY',    group: 'result', format: 'number', highlight: true, formula: '= SUMIFS(PER-OPT-PUR-Q, PUR-OPT-CNT ≥ 1)' },
  ],
  /* Summary TAB (Option PR page, tab 5). A deliberate SUBSET of `summary` above: the
     cluster keys, then the two option-range depths with the total over exactly the lines
     each one covers. The tab and the sidebar page read the same rows from the same
     endpoint — only the column list differs, so no number can disagree between them. */
  summary_tab: [
    { key: 'RDC_CD',     label: 'RDC CD',    group: 'key', format: 'string' },
    { key: 'RDC_NM',     label: 'RDC Name',  group: 'key', format: 'string' },
    { key: 'MAJ_CAT',    label: 'Major Cat', group: 'key', format: 'string' },
    { key: 'RNG_SEG',    label: 'RNG Seg',   group: 'key', format: 'string' },
    // Kept because the rows ARE per month — without it the 10 monthly rows of one
    // cluster look like 10 duplicates.
    { key: 'MONTH_YEAR', label: 'Month',     group: 'key', format: 'string' },
    { key: 'BGT_OPT_NO_CNT',    label: 'OPT NO · BGT',    group: 'band',   format: 'number', formula: '= COUNT(OPT NO where BGT-OP SALE-Q > 0)' },
    { key: 'BGT_OP_SALE_Q_ALL', label: 'Σ BGT-OP SALE-Q', group: 'result', format: 'number', formula: '= Σ BGT-OP SALE-Q over those option lines' },
    { key: 'PUR_OPT_NO_CNT',    label: 'OPT NO · PUR',    group: 'band',   format: 'number', formula: '= COUNT(OPT NO where PUR OP-QTY > 0)' },
    { key: 'PUR_OP_QTY_ALL',    label: 'Σ PUR OP-QTY',    group: 'result', format: 'number', highlight: true, formula: '= Σ PUR OP-QTY over those option lines' },
  ],
  batta: [
    { key: 'MAJ_CAT',      label: 'Major Cat',   group: 'key',    format: 'string' },
    { key: 'RNG_SEG',      label: 'RNG Seg',     group: 'key',    format: 'string' },
    { key: 'MONTH_YEAR',   label: 'Month',       group: 'key',    format: 'string' },
    { key: 'OPT_NO',       label: 'OPT NO',      group: 'key',    format: 'string' },
    { key: 'SEG_RANK',     label: 'SEG Rank',    group: 'rank',   format: 'number' },
    { key: 'ST_CNT',       label: 'ST-CNT',      group: 'qty',    format: 'number' },
    { key: 'PR_OPT_Q',     label: 'PR OPT-Q',    group: 'qty',    format: 'number' },
    { key: 'ART_SNO',      label: 'ART S.No',    group: 'article', format: 'string' },
    { key: 'BATTA_MJ',     label: 'Batta @MJ',   group: 'batta',  format: 'number' },
    { key: 'BATTA_MJ_SEG', label: 'Batta @MJ-Seg', group: 'batta', format: 'string' },
    { key: 'OPT_PR',       label: 'OPT PR',      group: 'result', format: 'number', highlight: true },
    { key: 'STATUS',       label: 'Status',      group: 'result', format: 'string', status: true },
  ],
  saved: [
    { key: 'MAJ_CAT',      label: 'Major Cat',     group: 'key',    format: 'string' },
    { key: 'RNG_SEG',      label: 'RNG Seg',       group: 'key',    format: 'string' },
    { key: 'MONTH_YEAR',   label: 'Month',         group: 'key',    format: 'string' },
    { key: 'OPT_NO',       label: 'OPT NO',        group: 'key',    format: 'string' },
    { key: 'SEG_RANK',     label: 'SEG Rank',      group: 'rank',   format: 'number' },
    { key: 'ST_CNT',       label: 'ST-CNT',        group: 'qty',    format: 'number' },
    { key: 'PR_OPT_Q',     label: 'PR OPT-Q',      group: 'qty',    format: 'number' },
    { key: 'ART_SNO',      label: 'ART S.No',      group: 'article', format: 'string' },
    { key: 'BATTA_MJ_SEG', label: 'Batta @MJ-Seg', group: 'batta',  format: 'string' },
    { key: 'OPT_PR',       label: 'OPT PR',        group: 'result', format: 'number', highlight: true },
    { key: 'STATUS',       label: 'Status',        group: 'result', format: 'string', status: true },
    { key: 'SAVED_BY',     label: 'Saved By',      group: 'key',    format: 'string' },
    { key: 'SAVED_AT',     label: 'Saved At',      group: 'key',    format: 'string' },
  ],
  // Saved Results tab, source = Options ('Store in DB' checkbox) — reads CO_OPT_OPTIONS_RESULT
  saved_options: [
    { key: 'RDC_CD',        label: 'RDC CD',        group: 'key',    format: 'string' },
    { key: 'RDC_NM',        label: 'RDC Name',      group: 'key',    format: 'string' },
    { key: 'ST_CD',         label: 'Store',         group: 'key',    format: 'string' },
    { key: 'ST_NM',         label: 'Store Name',    group: 'key',    format: 'string' },
    { key: 'MAJ_CAT',       label: 'Major Cat',     group: 'key',    format: 'string' },
    { key: 'SSN',           label: 'SSN',           group: 'key',    format: 'string' },
    { key: 'RNG_SEG',       label: 'RNG Seg',       group: 'key',    format: 'string' },
    { key: 'MONTH_YEAR',    label: 'Month',         group: 'key',    format: 'string' },
    // Same spec-sheet order as the `options` view above.
    { key: 'SEG_DISP_Q',    label: 'DISP-Q',        group: 'qty',    format: 'number' },
    { key: 'SEG_SALE_Q',    label: 'CM-SALE-Q',     group: 'qty',    format: 'number' },
    { key: 'SEG_SALE_NX_Q', label: 'NM-SALE-Q',     group: 'qty',    format: 'number' },
    { key: 'MBQ',           label: 'MBQ',           group: 'qty',    format: 'number', formula: '= DISP-Q + CM-SALE-Q' },
    { key: 'ST_OPT_CNT',    label: 'ST-OPT-CNT',    group: 'qty',    format: 'number', formula: '= MROUND(DISP-Q ÷ ACC Density, 1)' },
    { key: 'PER_OPT_MBQ',   label: 'Per-Opt MBQ',   group: 'qty',    format: 'number', formula: '= MBQ ÷ ST-OPT-CNT' },
    { key: 'ST_STK_Q',      label: 'OP-ST-STK',     group: 'qty',    format: 'number' },
    { key: 'NT_ACT_STK_Q',   label: 'NT-ACT STK-Q',    group: 'qty',    format: 'number', formula: '= OP-ST-STK × season % (Algo Config)', desc: 'REV algo (24-Nov-2026): store opening × the Transfer In non-active % for this row’s season — Algo Config nt_pct_by_ssn, else the in/off-season factor. Same rule as the Transfer In plan. Was a literal 0.' },
    { key: 'NET_OP_STK_Q',   label: 'NET OP-STK-Q',    group: 'qty',    format: 'number', formula: '= MAX(OP-ST-STK − NT-ACT STK-Q, 0)', desc: 'Spec col S (units): MAX(OP-ST-STK − NT-ACT STK-Q, 0). This is the stock TRF-IN-Q is measured against, and the stock the store closing is built on.' },
    { key: 'TRF_IN_STK_Q',  label: 'TRF-IN-Q',      group: 'qty',    format: 'number', formula: '= IF(MBQ = 0, 0, MAX(MBQ − NET OP-STK-Q, 0))' },
    { key: 'BTM_UP_TRF_IN', label: 'BTM UP TRF IN', group: 'qty',    format: 'number', formula: '= SUMIFS(TRF-IN-Q  by RDC × MAJ-CAT × RNG Seg × Month)' },
    { key: 'DC_STK_Q',      label: 'OP-DC-STK-Q',   group: 'qty',    format: 'number', desc: 'Renamed from "DC-STK-Q"; stored key is still DC_STK_Q.' },
    { key: 'TTL_GRT_Q',   label: 'TTL GRT Q',   group: 'qty', format: 'number', formula: '= month 1: DC Sub-Stock (SEG) GRT snapshot × 1000  |  later months: previous TTL GRT Q + season-end excess returns arriving', desc: 'The GRT STOCK POOL for this RDC × MAJ-CAT × Seg. REV algo (24-Nov-2026): month 1 is the MTF_SUB_DC_STK_SEG GRT_STK_Q snapshot; every later month adds the stock the Season-End Excess lines (Algo Config) returned from stores — read from the MAJ × SEG Transfer In plan (SUMMER_GRT_Q) and landing in the line’s use month (blank = the month after), as in the Purchase Plan.' },
    { key: 'OP_GRT_QTY',  label: 'OP GRT QTY',  group: 'qty', format: 'number', formula: '= month 1: TTL GRT Q  |  later months: previous BGT-GRT CL-STK-Q + returns arriving', desc: 'Opening of the GRT pool. Month 1 opens on TTL GRT Q; every later month opens on the PREVIOUS month’s BGT-GRT CL-STK-Q plus the season-end excess returns arriving this month (REV algo, same as the Purchase Plan).' },
    { key: 'NT_ACT_GRT_STK', label: 'NT-ACT GRT STK', group: 'qty', format: 'number', formula: '= TTL GRT Q × season % (Algo Config)', desc: 'The NON-ACTIVE slice of the GRT pool. REV algo (24-Nov-2026): the % is the Purchase Plan one — Algo Config grt_nt_act_pct_by_ssn, else the in/off-season %. Was a fixed 10% (S / OC / A) or 30%. Re-applied each month as the pool moves.' },
    { key: 'GRT_CONS_PCT', label: 'GRT CONS %', group: 'band', format: 'pct', formula: '= Algo Config GRT CONS % grid (month × season), else 35%', desc: 'REV algo (24-Nov-2026): the Purchase Plan’s GRT CONS % — Algo Config “GRT CONS % & CAP” grid for this month and season; a blank cell = grt_cons_pct_default (35%). Was the GRT Contribution % upload, else 25%.' },
    { key: 'GRT_Q',         label: 'GRT CONS Q',    group: 'qty',    format: 'number', formula: '= MIN(BTM UP TRF IN × cap %, OP GRT QTY, MAX(TTL GRT Q − NT-ACT GRT STK, 0) × GRT CONS %)', desc: "The month's release out of the GRT pool, capped three ways — cap % of cluster demand, the pool's opening, and the ACTIVE pool × GRT CONS %. REV algo (24-Nov-2026): cap % = Algo Config cap grid (month × season), else 30% (W / PW: the winter %) — was a fixed 30%. Re-derived every month." },
    { key: 'TTL_DC_STK_Q',  label: 'TTL-DC-ST-Q',   group: 'qty',    format: 'number', formula: '= OP-DC-STK-Q + GRT CONS Q' },
    { key: 'REV_DC_STK',      label: 'REV DC-STK',      group: 'qty', format: 'number', formula: '= MAX((TRF-IN-Q ÷ BTM UP TRF IN) × MIN(BTM UP TRF IN, TTL-DC-ST-Q), 0)', desc: 'Spec col Y — what the store actually receives out of DC + GRT, units.' },
    { key: 'FINAL_PUR_Q',   label: 'PUR-Q',         group: 'result', format: 'number', highlight: true, formula: '= MROUND(MAX(TRF-IN-Q − REV DC-STK, 0), 1)' },
    { key: 'PUR_Q_OPT',     label: 'PUR-OPT-CNT',   group: 'result', format: 'number', formula: '= CEILING(PUR-Q ÷ Per-Opt MBQ, 1)', desc: 'An option COUNT (PUR-Q ÷ per-option MBQ). Renamed from "PER-OPT-PUR-Q"; stored key is still PUR_Q_OPT.' },
    { key: 'PUR_PER_OPT_Q', label: 'PER-OPT-PUR-Q', group: 'result', format: 'number', formula: '= PUR-Q ÷ PUR-OPT-CNT', desc: 'Purchase units ÷ PUR-OPT-CNT. Equals Per-Opt MBQ while PUR-OPT-CNT stays un-ceilinged — see the Options tab note.' },
    { key: 'BGT_NT_ACT_Q',    label: 'BGT-NT ACT-Q',    group: 'qty', format: 'number', formula: '= NT-ACT STK-Q × 0' },
    { key: 'NET_ST_CL_STK_Q', label: 'BGT-ST CL-STK-Q', group: 'qty', format: 'number', formula: '= MAX(TRF-IN-Q + NET OP-STK-Q − CM-SALE-Q, 0)', desc: 'Spec col AD (=MAX(T+S−K,0)): TRF-IN-Q + NET OP-STK-Q − CM-SALE-Q, computed per row. NOT chained — each month reads its own OP-ST-STK. (Stored column is still named NET_ST_CL_STK_Q.)' },
    { key: 'BGT_DC_CL_STK_Q', label: 'BGT-DC CL-STK-Q', group: 'qty', format: 'number', formula: '= ROUND(MAX(TTL-DC-ST-Q − SUMIFS(REV DC-STK  by RDC × MAJ-CAT × RNG Seg × Month), 0), 0)', desc: "Spec col AE (units): DC stock left after the cluster has drawn its share." },
    { key: 'BGT_GRT_CL_STK_Q', label: 'BGT-GRT CL-STK-Q', group: 'qty', format: 'number', formula: '= MAX(OP GRT QTY − GRT CONS Q, 0)', desc: 'What is left in the GRT pool after this month’s consideration was released = MAX(OP GRT QTY − GRT Q, 0). It IS next month’s OP GRT QTY. It nets against GRT Q, not REV DC-STK: the shipment is already netted by BGT-DC CL-STK-Q, and TTL-DC-ST-Q already contains GRT Q.' },
    { key: 'RUN_BY',        label: 'Run By',        group: 'key',    format: 'string' },
    { key: 'RUN_AT',        label: 'Run At',        group: 'key',    format: 'string' },
  ],
};

// group → tint class key used by the frontend (matches the UI blueprint palette)
const CO_OPT_PR_GROUPS = {
  key:     { label: 'Identity', color: 'slate'  },
  rank:    { label: 'Rank',     color: 'violet' },
  qty:     { label: 'Qty',      color: 'blue'   },
  band:    { label: 'Band',     color: 'blue'   },
  article: { label: 'Article',  color: 'teal'   },
  batta:   { label: 'Batta',    color: 'amber'  },
  result:  { label: 'Result',   color: 'indigo' },
};

module.exports = { CO_OPT_PR_VIEWS, CO_OPT_PR_COLUMNS, CO_OPT_PR_GROUPS };
