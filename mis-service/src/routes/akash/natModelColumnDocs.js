'use strict';
/* ============================================================================
   akash/natModelColumnDocs.js — what every emitted column IS, and how it is
   derived.
   ----------------------------------------------------------------------------
   Serves GET /api/aks-nat-model/columns, which the Info page renders and the
   Studio's header tooltips read. ONE registry, so a formula is documented in one
   place rather than once per surface.

   ══ THIS FILE AND natModelDefs.js MUST BE EDITED TOGETHER ══
   Every formula below is transcribed from the SQL that actually computes it —
   db-scripts/325, 326, 330, 332, 333 and the modelColumns() emission rules. A
   tooltip that lies is worse than no tooltip, because it is believed.

   THE DRIFT GUARD IS A TEST, NOT A CONVENTION. The shape test asserts that every
   alias modelColumns() can emit has an entry here, and that every entry here
   names an alias it can emit. Adding a column without documenting it FAILS, and
   so does documenting one that no longer exists. That is what keeps this honest;
   the comment above is only a reminder of why.

   `emitted` is the GRAIN RULE — the condition under which the column appears at
   all. Those rules live in natModelDefs.modelColumns(); the strings here describe
   them for a reader and are asserted against reality by the same test.
   ========================================================================== */

/* Groups, in the order the Info page shows them and the sheet emits them. */
const GROUPS = [
  { id: 'GRAIN',     label: 'Grain keys',
    note: 'The columns the sheet is keyed on. You choose these; everything else follows.' },
  { id: 'HIERARCHY', label: 'Product hierarchy attributes',
    note: 'Properties of a maj-cat, carried when MAJ_CAT keys the row.' },
  { id: 'ALGO',      label: 'Algorithm columns',
    note: 'The allocation itself: the budget, the inputs, the answer and its shares.' },
  { id: 'REFERENCE', label: 'Reference blocks',
    note: 'One column per block. The first two are CONSUMED by the allocation; the rest '
        + 'are carried for reading and change no number (db-scripts/330).' },
  { id: 'NAT',       label: 'NAT dimension projection',
    note: 'Joined from SLV_NAT_MODEL_DIM, the workbook-authored national model. LEFT '
        + 'joined: that table is CLI-loaded per period and may not cover the one you ran.' },
  { id: 'EMPTY',     label: 'Empty by design',
    note: 'Carried at the plane\'s own grain so the workbook\'s shape survives and the gap '
        + 'is visible. db-scripts/332 measured each one: no warehouse source exists. They '
        + 'are not zero and they are not a bug.' },
  { id: 'MONTH',     label: 'Month measures',
    note: 'Sale, gross margin and stock FOR A MONTH YOU CHOOSE, opt-in per run. Keyed on '
        + '(FY_YEAR, FY_MONTH, STATE, MAJ_CAT) and joined 1:1 with the month BOUND, so the '
        + 'measure month is INDEPENDENT of the model period — running the SEP model while '
        + 'reading AUG sale is a supported thing to do. Unspecified, it defaults to the '
        + 'period\'s last month. A block with no month resolved is DROPPED rather than joined '
        + 'on NULL, because a column of nothing reads as missing data instead of a missing '
        + 'parameter. Built by db-scripts/348, per month.' },
  { id: 'META',      label: 'Provenance' },
];

/* ── Shorthand, so the entries below stay readable ─────────────────────────── */
const PLANE = 'AKS_SILVER.SLV_SP_STATE_MAJCAT_MODEL';
const GND   = 'GOLD.V_GND_PLAN_BASE';
const NATD  = 'AKS_SILVER.SLV_NAT_MODEL_DIM';
const SSNP  = 'AKS_SILVER.SLV_SP_STATE_SSN_MODEL';

const ALWAYS   = 'Always.';
const IF_MAJ   = 'When MAJ_CAT is in the grain.';
const NATIVE   = 'Only at STATE × MAJ_CAT — the plane\'s own grain.';
const AGG_NOTE = 'SUMmed when the grain is coarser than the plane\'s. Additive: a DIV\'s '
               + 'fix genuinely is the sum of its maj-cats\' fixes.';

/* The month sources (db-scripts/348) and the caveats that recur across their
   entries, so each one does not restate them at length. */
const KPI  = 'BRONZE.MONTH_WISE_ST_MJ_FIX_KPI_DATA (KPI = MTD)';
const LG   = 'AKS_SILVER.SLV_MJ_STK_LGORT_MONTH, from BRONZE.ET_STOCK_DATA';
const MTD_NOTE = 'From the MTD tag, whose window is LEAST(MONTH_END, CURRENT_DATE-1) — so on '
               + 'a COMPLETED month it is the whole month, and on the current one it is '
               + 'month-to-date. DATA_DAYS tells you which. Reads the MEASURE MONTH, which is '
               + 'bound independently of the run\'s period. Opt-in per run.';
const LG_NOTE = 'Monthly AVERAGE DAILY POSITION, not a month-end level: storage locations are '
              + 'summed within a day, then divided by the STORE\'s snapshot-day count for the '
              + 'MEASURE MONTH. Dividing by the key\'s own appearances instead would report a maj-cat '
              + 'stocked on 5 of 29 days as though it held that stock all month — measured 1.6x '
              + 'too high at HA10 (db-scripts/264 and 348).';
const MONTH_AGG = 'SUMmed when the grain is coarser than the plane\'s — sale, GM and a daily '
                + 'stock position are all additive across maj-cats and states.';

const COLUMN_DOCS = {
  /* ── Grain keys ─────────────────────────────────────────────────────────── */
  WINTER_GRP: { group: 'GRAIN', label: 'Winter group',
    emitted: 'When Winter group is in the grain.',
    what: 'STATE GRP W CONT% — the winter band a whole state belongs to: 0.1, 0.2 or 0.4.',
    formula: 'MAX(WINTER_BAND) per (PERIOD, STATE), joined on the state',
    source: 'AKS_SILVER.SLV_NAT_MODEL_DIM where DIM_TYPE = \'STATE\'',
    note: 'MAX per state, not the row\'s own WINTER_BAND: the dimension carries 0.0 on the '
        + 'rows that do not participate plus the state\'s band on the ones that do, so the raw '
        + 'column would cut every state in two. NOT the store master\'s WINTER_GROUP — that one '
        + 'is per STORE and disagrees inside 15 of 30 states, so grouping by it would have to '
        + 'split a state\'s 500 in a proportion the model does not state. States with no NAT '
        + 'dimension row for the period group under a blank band; N STATES counts them.' },
  STATE: { group: 'GRAIN', label: 'STATE', emitted: 'When STATE is in the grain.',
    what: 'The state. THE WHOLE STORE SIDE of this plane.',
    formula: `${PLANE}.STATE`,
    source: `${GND} joined to SLV_DIM_STORE, with spellings resolved through SLV_STATE_ALIAS`,
    note: 'There is no store hierarchy below STATE here. RDC / HUB / ST_CD were aggregated '
        + 'away when db-scripts/326 built the plane, and the allocation is DEFINED at '
        + 'STATE × MAJ_CAT — going below it is a second allocation, not a GROUP BY.' },
  SEG: { group: 'GRAIN', label: 'SEG', emitted: 'When SEG is in the grain.',
    what: 'Segment — the coarsest product level.', formula: `${PLANE}.SEG`, source: GND },
  DIV: { group: 'GRAIN', label: 'DIV', emitted: 'When DIV is in the grain.',
    what: 'Division.', formula: `${PLANE}.DIV`, source: GND },
  NEW_SUB_DIV: { group: 'GRAIN', label: 'SUB-DIV', emitted: 'When SUB-DIV is in the grain.',
    what: 'Sub-division.', formula: `${PLANE}.NEW_SUB_DIV`, source: GND,
    note: 'The plane stores it as NEW_SUB_DIV. The build view also computes a SUB_DIV column '
        + 'but the TABLE has no such column, so the name-matched INSERT drops it on every '
        + 'build — which is why nothing can group on SUB_DIV.' },
  MAJ_CAT: { group: 'GRAIN', label: 'MAJ_CAT', emitted: 'When MAJ_CAT is in the grain.',
    what: 'Major category — the finest product level the plane carries.',
    formula: `${PLANE}.MAJ_CAT`, source: GND },
  SSN: { group: 'GRAIN', label: 'Season (SSN)',
    emitted: 'When SSN is in the grain — and MAJ_CAT adds it automatically.',
    what: 'Season. Nine values at this grain: A, S, W, MW, PW, OC, SSNL, HW, LW.',
    formula: `${PLANE}.SSN`, source: GND,
    note: 'Every maj-cat carries exactly one season (spec 7.1), so picking MAJ_CAT already '
        + 'partitions by season and SSN is added for you. HW / LW / MW do not appear in the '
        + 'STATE-SSN workbook at all — anything hardcoding six seasons is wrong here.' },

  /* ── Maj-cat attributes ─────────────────────────────────────────────────── */
  AVG_DNSTY_7FT: { group: 'HIERARCHY', label: 'AVG DNSTY (7 FT)', emitted: IF_MAJ,
    what: 'Average display density per 7-foot bay.',
    formula: 'MAX(DENSITY_7FT) — constant per maj-cat, so MAX is the value',
    source: 'AKS_SILVER.SLV_DIM_PRODUCT.DENSITY_7FT (435 of 443 maj-cats, 98.2%)',
    note: 'The 8 unmatched maj-cats carry NULL rather than a default. DENSITY_7FT, not '
        + 'BOOK_FOLD_DENSITY: the workbook used 70 for M_JEANS in a book-fold store, which '
        + 'is DENSITY_7FT (book-fold is 105). The sheet does not switch on bookfold status.' },
  ASP: { group: 'HIERARCHY', label: 'ASP', emitted: IF_MAJ,
    what: 'Average selling price.', formula: 'MAX(ASP)',
    source: 'AKS_SILVER.SLV_DIM_PRODUCT.ASP' },
  ACP: { group: 'HIERARCHY', label: 'ACP', emitted: IF_MAJ,
    what: 'Average cost price.', formula: 'MAX(ACP)',
    source: 'AKS_SILVER.SLV_DIM_PRODUCT.ACP' },
  MAJ_CAT_STATUS: { group: 'HIERARCHY', label: 'MAJ CAT STATUS', emitted: IF_MAJ,
    what: 'The category\'s status flag.', formula: 'MAX(MAJ_CAT_ST)',
    source: 'AKS_SILVER.SLV_DIM_PRODUCT.MAJ_CAT_ST' },

  /* ── The algorithm ──────────────────────────────────────────────────────── */
  STATE_SSN_MODEL_FIX: { group: 'ALGO', label: 'STATE SSN MODEL FIX',
    emitted: 'Only when BOTH STATE and SSN are in the grain.',
    what: 'THE LINK to the STATE-SSN plane, and the BUDGET this grain allocates within. '
        + 'Not an answer — an input.',
    formula: `${SSNP}.STATE_SSN_FIX, joined on (PERIOD, STATE, SSN). MAX() when aggregated, `
           + 'which is the identity because the value is constant within the pair.',
    source: `${SSNP} — built by db-scripts/325 from ${GND}`,
    note: 'DROPPED at any other grain, and that is the most important rule in this sheet. It '
        + 'sits on all 927 maj-cat rows of a (STATE, SSN) pair, so SUMming it across '
        + 'maj-cats gives ~174,896 for ONE STATE instead of 500 — the trap spec 7.5 and 8.6 '
        + 'both warn about. There is no simple correct aggregate, and a plausible wrong '
        + 'number is worse than an absent column.' },

  BGT_AUTO_INT_FIX: { group: 'ALGO', label: 'BGT AUTO INT FIX', emitted: ALWAYS,
    what: 'INPUT to the allocation: the reference auto-contribution fix.',
    formula: `SUM(REFERENCE_AUTO_CONTRIBUTION_FIX) rolled to (STATE, MAJ_CAT, SSN). ${AGG_NOTE}`,
    source: GND,
    note: 'Restated as REF_REFERENCE_FIX under its source name, so both grids call the same '
        + 'number the same thing. Positive for all 29 states. Do not derive it.' },
  BGT_AUTO_FINAL_FIX: { group: 'ALGO', label: 'BGT AUTO FINAL FIX', emitted: ALWAYS,
    what: 'THE ANSWER. The maj-cat\'s share of its state-season budget.',
    formula: 'BGT_AUTO_INT_FIX / SUM(BGT_AUTO_INT_FIX) OVER (PARTITION BY PERIOD, STATE, SSN) '
           + `× STATE_SSN_MODEL_FIX. ${AGG_NOTE}`,
    source: 'db-scripts/326 and 330, view VW_SP_STATE_MAJCAT_MODEL_BUILD',
    note: 'Sums to that pair\'s fix within every (STATE, SSN) and to 500 per state, AT EVERY '
        + 'GRAIN — regrouping an additive measure cannot change its total. Check it at 1e-6, '
        + 'NOT 1e-9: values are NUMBER(18,10) and a group holds up to 177 maj-cats, so a '
        + 'correct sum still carries ~8.9e-9 of rounding (spec 8.6). Max formula error '
        + 'measured against the workbook: 1.42e-14 over all 20,394 rows.' },
  BGT_AUTO_INT_FIX_2: { group: 'ALGO', label: 'BGT AUTO INT FIX (2)', emitted: ALWAYS,
    what: 'The SECOND auto pair\'s input: the LYSP-month analogue.',
    formula: `SUM(LYSP_MONTH_AUTO_CONTRIBUTION_FIX) rolled to (STATE, MAJ_CAT, SSN). ${AGG_NOTE}`,
    source: GND,
    note: 'Positive for only 22 of 29 states — the other seven have no LYSP history and get '
        + '0, which the sweep reports as W3_NO_BGT_SOURCE. That is expected, not a fault.' },
  BGT_AUTO_FINAL_FIX_2: { group: 'ALGO', label: 'BGT AUTO FINAL FIX (2)', emitted: ALWAYS,
    what: 'The second auto pair\'s allocation.',
    formula: 'BGT_AUTO_INT_FIX_2 / SUM(BGT_AUTO_INT_FIX_2) OVER (PARTITION BY PERIOD, STATE, '
           + `SSN) × STATE_SSN_MODEL_FIX. ${AGG_NOTE}`,
    source: 'db-scripts/326 and 330',
    note: 'Also sums to the pair\'s fix and to 500 per state. Max error 1.42e-14.' },
  DIV_MODEL_CONT_PCT: { group: 'ALGO', label: 'DIV MODEL CONT%',
    emitted: 'Only when BOTH STATE and DIV are in the grain.',
    what: 'The division\'s share of the state\'s allocated fix.',
    formula: 'SUM(BGT_AUTO_FINAL_FIX) per (PERIOD, STATE, DIV) / SUM per (PERIOD, STATE). '
           + 'MAX() when aggregated — the identity, since it is constant within the pair.',
    source: 'db-scripts/326, DIV0(DIV_TOT, STATE_TOT) in the build view',
    note: 'GROUPED ON DIV, NOT REV_DIV. The warehouse has no REV_DIV, so this is FINER than '
        + 'the workbook\'s grouping — a real change in meaning, not a rename. Dropped at any '
        + 'other grain: summing it over rows multiplies it by the maj-cat count, and MAX is '
        + 'right at STATE × DIV but wrong at STATE × SEG where it varies inside the group.' },
  LEVEL_CONT_PCT: { group: 'ALGO', label: 'LEVEL CONT%', emitted: ALWAYS,
    what: 'This row\'s share of its state\'s allocated fix, computed AT THE GRAIN YOU CHOSE.',
    formula: 'DIV0(fix, SUM(fix) OVER (PARTITION BY STATE)), where fix is BGT_AUTO_FINAL_FIX '
           + 'at this grain. With STATE aggregated away the window is OVER () — the share of '
           + 'the whole period.',
    source: 'Computed in natModelDefs.modelColumns(), not read from the plane',
    note: 'RECOMPUTED, never aggregated, and named differently from DIV_MODEL_CONT_PCT so the '
        + 'two are not confused. This is what makes a coarse sheet\'s percentages correct: '
        + 'there is no per-level aggregate of DIV_MODEL_CONT_PCT that is right everywhere.' },

  /* ── Reference blocks ───────────────────────────────────────────────────── */
  REF_REFERENCE_FIX: { group: 'REFERENCE', label: 'REFERENCE_FIX',
    emitted: 'When ticked — on by default. CONSUMED by the allocation.',
    what: 'The reference auto-contribution fix, under its source name.',
    formula: `SUM(REFERENCE_AUTO_CONTRIBUTION_FIX). ${AGG_NOTE}`, source: GND,
    note: 'THE SAME VALUE AS BGT_AUTO_INT_FIX, at lower precision. Both come off the same '
        + 'expression in db-scripts/332\'s build view and differ only in the declared cast — '
        + 'NUMBER(18,6) here against NUMBER(18,10) there. Carried under its source name so '
        + 'this grid and the STATE-SSN grid call the same number the same thing; unticking it '
        + 'loses nothing, because the algorithm column is emitted at every grain.' },
  REF_LYSP_MONTH_FIX: { group: 'REFERENCE', label: 'LYSP_MONTH_FIX',
    emitted: 'When ticked — on by default. CONSUMED by the allocation.',
    what: 'The LYSP-month auto-contribution fix.',
    formula: `SUM(LYSP_MONTH_AUTO_CONTRIBUTION_FIX). ${AGG_NOTE}`, source: GND,
    note: 'The same value as BGT_AUTO_INT_FIX_2 at NUMBER(18,6) rather than (18,10). Same '
        + 'reasoning as REFERENCE_FIX above — a vocabulary convenience, not a second number.' },
  REF_LYSP_WK_FIX: { group: 'REFERENCE', label: 'LYSP_WK', emitted: 'When ticked. Display only.',
    what: 'Last-year-same-period WEEK reference fix.',
    formula: `SUM(LYSP_WK_AUTO_CONTRIBUTION_FIX). ${AGG_NOTE}`, source: GND,
    note: 'Nothing computes from it — db-scripts/330 guarantees the blocks are CARRIED, not '
        + 'consumed. Ticking it changes no number in the sheet.' },
  REF_LY_SSN_FIX: { group: 'REFERENCE', label: 'LY_SSN', emitted: 'When ticked. Display only.',
    what: 'Last-year same-SEASON reference fix.',
    formula: `SUM(LY_SSN_AUTO_CONTRIBUTION_FIX). ${AGG_NOTE}`, source: GND },
  REF_STW_FIX: { group: 'REFERENCE', label: 'STW', emitted: 'When ticked. Display only.',
    what: 'Season-to-week reference fix.',
    formula: `SUM(STW_AUTO_CONTRIBUTION_FIX). ${AGG_NOTE}`, source: GND },
  REF_LW_FIX: { group: 'REFERENCE', label: 'LW', emitted: 'When ticked. Display only.',
    what: 'Last-week reference fix.',
    formula: `SUM(LW_AUTO_CONTRIBUTION_FIX). ${AGG_NOTE}`, source: GND },
  REF_LW4_FIX: { group: 'REFERENCE', label: 'LW4', emitted: 'When ticked. Display only.',
    what: 'Last-4-weeks reference fix.',
    formula: `SUM(LW4_AUTO_CONTRIBUTION_FIX). ${AGG_NOTE}`, source: GND },

  /* ── The NAT projection ─────────────────────────────────────────────────── */
  NAT_STATE_FIX: { group: 'NAT', label: 'NAT STATE FIX',
    emitted: 'On the STATE and WINTER bands.',
    what: 'The workbook\'s FOR NON POOJA band for this state and maj-cat.',
    formula: `${NATD}.NAT_MODEL where DIM_TYPE = 'STATE', joined on (PERIOD, STATE, MAJ_CAT, `
           + 'SSN). SUMmed when aggregated.',
    source: `${NATD} — loaded by CLI from the planners' workbook`,
    note: 'LEFT joined, so it is NULL for a period nobody has loaded. That is not a fault: '
        + 'the plane still works and the row counts still reconcile. Measured: 22 states, '
        + 'each totalling exactly 500, grand total 11,000.' },
  NAT_MIN_FIX: { group: 'NAT', label: 'NAT MIN FIX', emitted: `${NATIVE} On the STATE band.`,
    what: 'The workbook\'s per-row minimum fix.', formula: `${NATD}.MIN_FIX`, source: NATD },
  NAT_MAX_FIX: { group: 'NAT', label: 'NAT MAX FIX', emitted: `${NATIVE} On the STATE band.`,
    what: 'The workbook\'s per-row maximum fix.', formula: `${NATD}.MAX_FIX`, source: NATD },
  NAT_FINAL_MODEL_FIX: { group: 'NAT', label: 'NAT FINAL MODEL FIX',
    emitted: `${NATIVE} On the STATE band.`,
    what: 'The workbook\'s hand-vetted absolute fix, as landed.',
    formula: `${NATD}.FINAL_MODEL_FIX`, source: NATD,
    note: 'Quantised to 1/16 in the workbook, grand total 6,330.125. It does NOT reconcile to '
        + '11,000 and must not be "fixed" — the same column deliberately misses its budget at '
        + 'STATE-SSN grain too.' },
  NAT_NON_PUJA_FIX: { group: 'NAT', label: 'NAT NON-PUJA FIX', emitted: 'On the STATE_PUJA band.',
    what: 'The non-puja band of the workbook\'s national model.',
    formula: `${NATD}.NAT_MODEL where DIM_TYPE = 'STATE_PUJA' AND DIM_KEY = STATE || '-NON PUJA'`,
    source: NATD },
  NAT_PUJA_FIX: { group: 'NAT', label: 'NAT PUJA FIX', emitted: 'On the STATE_PUJA band.',
    what: 'The puja band of the same budget.',
    formula: `${NATD}.NAT_MODEL where DIM_TYPE = 'STATE_PUJA' AND DIM_KEY = STATE || '-PUJA'`,
    source: NATD,
    note: 'Also totals 11,000 and 500 per state: it is the SAME budget redistributed, not a '
        + 'second budget.' },
  NAT_PUJA_DIFF: { group: 'NAT', label: 'NAT PUJA DIFF', emitted: 'On the STATE_PUJA band.',
    what: 'Puja minus non-puja.',
    formula: 'NVL(NAT_PUJA_FIX, 0) − NVL(NAT_NON_PUJA_FIX, 0)',
    source: 'Computed in natModelDefs.projectionCols()',
    note: 'The reason both bands are STORED rather than one derived from the other: only '
        + '4,344 of 20,394 source rows differ. 16,050 are identical.' },
  WINTER_BAND: { group: 'NAT', label: 'WINTER BAND (STATE GRP W CONT%)',
    emitted: 'On the WINTER band.',
    what: 'The winter GROUPING of states. This is what "the WINTER model" IS.',
    formula: `${NATD}.WINTER_BAND. MAX() when aggregated — NEVER SUM.`, source: NATD,
    note: 'Each state carries 0.0 plus exactly one of {0.1, 0.2, 0.4} — 0.4 for 5 states, 0.2 '
        + 'for 10, 0.1 for 7. It is an ATTRIBUTE, not a band of numbers, which is why WINTER '
        + 'is not a DIM_TYPE. Summing 0.2 + 0.2 would invent a 0.4 band that does not exist.' },

  /* ── Empty by design ─────────────────────────────────────────────────────
     Every one of these was searched for across GOLD, SILVER, AKS_SILVER,
     AKS_GOLD and BRONZE by db-scripts/332. The result is recorded because the
     GAPS are the part a reader needs. */
  REV_DIV: { group: 'EMPTY', label: 'REV DIV', emitted: NATIVE, nullByDesign: true,
    what: 'The workbook\'s revised division.', formula: 'CAST(NULL AS VARCHAR)',
    source: 'No source wired',
    note: 'DELIBERATELY DEFERRED, not missing by accident. Two candidates were measured: '
        + 'MAJ_CAT_DIV_WISE_GM_RANKING_MASTER covers 127 of 443 maj-cats (28.7%), and '
        + 'BUDGET_ST_FLR_DIV_FIX_VETTING covers 22 of 57 sub-divisions (38.6%). A 30%-filled '
        + 'column with nothing saying which rows are real is worse than an empty one. This is '
        + 'also why DIV_MODEL_CONT_PCT groups on DIV instead.' },
  REV_SUB_DIV: { group: 'EMPTY', label: 'REV SUB DIV', emitted: NATIVE, nullByDesign: true,
    what: 'The workbook\'s revised sub-division.', formula: 'CAST(NULL AS VARCHAR)',
    source: 'No source wired',
    note: 'Same deferral as REV_DIV. Measured: REV_SUB_DIV and NEW_SUB_DIV are IDENTICAL in '
        + 'every row of the candidate source (0 of 26 differ), so the workbook\'s two columns '
        + 'are one value here.' },
  W_CONT_PCT: { group: 'EMPTY', label: 'W CONT%', emitted: NATIVE, nullByDesign: true,
    what: 'Per-state winter contribution input.', formula: 'CAST(NULL AS NUMBER)',
    source: 'None',
    note: 'UNRESOLVED in the workbook too — not constant within any (STATE, hierarchy) key '
        + 'tested. Spec 8.3 lists it as dropped.' },
  STATE_GRP_W_CONT_PCT: { group: 'EMPTY', label: 'STATE GRP W CONT%', emitted: NATIVE,
    nullByDesign: true, what: 'State-group winter contribution.',
    formula: 'CAST(NULL AS NUMBER)', source: 'None on the plane',
    note: 'The NAT dimension DOES carry this as WINTER_BAND — pick the WINTER band to see it. '
        + 'The plane\'s own column has no source.' },
  APF: { group: 'EMPTY', label: 'APF', emitted: NATIVE, nullByDesign: true,
    what: 'Area per fixture.', formula: 'CAST(NULL AS NUMBER)',
    source: 'Exists on SLV_DIM_STORE and the vetting master — both STORE grain',
    note: 'NOT wired, deliberately: rolling a store attribute to maj-cat has no defensible '
        + 'aggregate. Constant 22,248 per state in the workbook.' },
  PER_PC_AREA: { group: 'EMPTY', label: 'PER PC AREA', emitted: NATIVE, nullByDesign: true,
    what: 'Area per piece.', formula: 'CAST(NULL AS NUMBER)', source: 'No column anywhere',
    note: 'In the workbook this was IFERROR(APF / AVG DNSTY, 0). With APF unavailable at this '
        + 'grain the quotient has no numerator.' },
  STK_PSF: { group: 'EMPTY', label: 'STK PSF', emitted: NATIVE, nullByDesign: true,
    what: 'Stock per square foot.', formula: 'CAST(NULL AS NUMBER)', source: 'None' },
  MIN_PSF_ACH_PCT: { group: 'EMPTY', label: 'MIN PSF ACH%', emitted: NATIVE, nullByDesign: true,
    what: 'Minimum PSF achievement.', formula: 'CAST(NULL AS NUMBER)',
    source: 'Only store/floor-grain variants exist',
    note: 'MIN_FLR_PSF_ACH_PCT and GP_PSF_ACH_PCT exist, but neither is a maj-cat MIN PSF '
        + 'achievement, so neither is wired.' },
  DIV_MODEL_FIX: { group: 'EMPTY', label: 'DIV MODEL FIX', emitted: NATIVE, nullByDesign: true,
    what: 'The workbook\'s division-model fix input.', formula: 'CAST(NULL AS NUMBER)',
    source: 'None',
    note: 'The workbook\'s column of this name was an INPUT constant within (STATE, REV DIV). '
        + 'DIV_MODEL_CONT_PCT here is a DERIVATION, not this input.' },
  SUB_DIV_BTM_UP: { group: 'EMPTY', label: 'SUB-DIV BTM-UP', emitted: NATIVE, nullByDesign: true,
    what: 'Sub-division bottom-up input.', formula: 'CAST(NULL AS NUMBER)', source: 'None' },
  SUB_DIV_PCT_IN_DIV: { group: 'EMPTY', label: 'SUB-DIV % IN DIV', emitted: NATIVE,
    nullByDesign: true, what: 'Sub-division share of division.',
    formula: 'CAST(NULL AS NUMBER)', source: 'None — empty in the workbook too' },
  NEW_MIN: { group: 'EMPTY', label: 'NEW (MIN)', emitted: NATIVE, nullByDesign: true,
    what: 'Revised minimum.', formula: 'CAST(NULL AS NUMBER)',
    source: 'None — empty on all 20,394 workbook rows' },
  NEW_MAX: { group: 'EMPTY', label: 'NEW (MAX)', emitted: NATIVE, nullByDesign: true,
    what: 'Revised maximum.', formula: 'CAST(NULL AS NUMBER)',
    source: 'None — empty on all 20,394 workbook rows' },
  POOJA_CATEGORY_BM: { group: 'EMPTY', label: 'POOJA CATEGORY BY B&M', emitted: NATIVE,
    nullByDesign: true, what: 'Puja-category flag set by B&M.',
    formula: 'CAST(NULL AS VARCHAR)', source: 'None on the plane',
    note: 'The NAT dimension carries it — the STATE_PUJA band exposes it.' },
  BM_VETT: { group: 'EMPTY', label: 'B&M VETT', emitted: NATIVE, nullByDesign: true,
    what: 'Hand-entered B&M vetting.', formula: 'CAST(NULL AS NUMBER)',
    source: 'None — a planner typing a number',
    note: '2,145 non-zero values totalling 2,949.82 in the workbook. Spec 8.3 drops it.' },
  RMN_FIX: { group: 'EMPTY', label: 'RMN FIX', emitted: NATIVE, nullByDesign: true,
    what: 'Remaining fix.', formula: 'CAST(NULL AS NUMBER)', source: 'None',
    note: 'In the workbook, = SUM over the STATE of INT FIX (max error 3.4e-13). Resolved '
        + '02-09-2026; an earlier reading as 500 − SUM(B&M VETT) gave 427.47 and was wrong. '
        + 'With INT_FIX unavailable here the sum has no operand.' },
  FINAL_VETT: { group: 'EMPTY', label: 'FINAL VETT', emitted: NATIVE, nullByDesign: true,
    what: 'Final vetting.', formula: 'CAST(NULL AS NUMBER)', source: 'None',
    note: '3,507 non-zero values totalling 6,341.43 in the workbook.' },
  INT_FIX: { group: 'EMPTY', label: 'INT FIX', emitted: NATIVE, nullByDesign: true,
    what: 'Interim fix.', formula: 'CAST(NULL AS NUMBER)', source: 'None',
    note: 'Byte-identical to FINAL VETT on every workbook row.' },
  ALGO_1: { group: 'EMPTY', label: 'ALGO-1', emitted: NATIVE, nullByDesign: true,
    what: 'The workbook\'s first algorithm output.', formula: 'CAST(NULL AS NUMBER)',
    source: 'None — its inputs are unavailable here',
    note: 'In the workbook, = 0 where STATE SSN MODEL = 0, else B&M VETT + INT FIX — exact, 0 '
        + 'rows wrong out of 20,394. The zero-guard is not cosmetic: HW/LW/MW rows carry a '
        + 'vetting but have no budget to spend it against, and the file leaves ALGO-1 at zero '
        + 'there. Both of its operands are dropped at this grain, so it cannot be computed.' },
  FINAL_MODEL_FIX: { group: 'EMPTY', label: 'FINAL MODEL FIX', emitted: NATIVE,
    nullByDesign: true, what: 'The hand-vetted ABSOLUTE fix.', formula: 'CAST(NULL AS NUMBER)',
    source: 'No source — spec 8.3',
    note: 'Quantised to 1/16 in the workbook (0 of 3,243 non-zero values off the grid), grand '
        + 'total 6,330.125. Five states carry none at all — HIMACHAL PRADESH, MAHARASTRA, '
        + 'MEGHALYA, UP and W.B — which is why a clean load reports ~20 model_fix_unvetted '
        + 'warnings rather than failing. See NAT FINAL MODEL FIX for the landed copy.' },
  FINAL_MODEL_FIX_CONT_PCT: { group: 'EMPTY', label: 'FINAL MODEL FIX CONT%', emitted: NATIVE,
    nullByDesign: true, what: 'The vetted fix\'s share of its group.',
    formula: 'CAST(NULL AS NUMBER)', source: 'No source',
    note: 'At MAJ_CAT grain the workbook made this a GENUINE ratio — FINAL MODEL FIX over the '
        + '(STATE, REV DIV) total, summing to 1.0 in each of 68 groups. Do NOT carry the '
        + 'STATE-SSN reading across: the identically-named column THERE is an absolute fix '
        + 'whose per-state totals deliberately miss 500. Similar names, different meanings.' },

  /* ── Month measures ─────────────────────────────────────────────────────── */
  SAL_Q: { group: 'MONTH', label: 'Month SALE-Q', emitted: 'When the SALE / GM block is ticked and a measure month resolves.',
    what: 'Sale quantity for the measure month.', formula: `SUM(TOT_SAL_Q). ${MONTH_AGG}`,
    source: KPI,
    note: `TOT_*, not AVG_*: db-scripts/275 added these totals precisely because AVG_SAL_Q `
        + `reads like a period total and is not one (it averages over days the measure was `
        + `> 0, and is NOT additive). ${MTD_NOTE}` },
  SAL_V: { group: 'MONTH', label: 'Month SALE-V', emitted: 'When the SALE / GM block is ticked and a measure month resolves.',
    what: 'Sale value for the measure month.', formula: `SUM(TOT_SAL_V). ${MONTH_AGG}`,
    source: KPI, note: MTD_NOTE },
  GM_V: { group: 'MONTH', label: 'Month GM-V', emitted: 'When the SALE / GM block is ticked and a measure month resolves.',
    what: 'Gross margin value for the measure month.', formula: `SUM(TOT_GM_V). ${MONTH_AGG}`,
    source: KPI,
    note: `${MTD_NOTE} GM can exceed sale value on a row where the source's cost (WAVWR) is `
        + 'missing — a data gap, not an arithmetic error here.' },
  STK_Q: { group: 'MONTH', label: 'Month STOCK-Q', emitted: 'When the SALE / GM block is ticked and a measure month resolves.',
    what: 'Average daily stock quantity for the measure month, all locations the KPI covers.',
    formula: `SUM(TOT_STK_Q / DATA_DAYS). ${MONTH_AGG}`, source: KPI,
    note: 'TOT_STK_Q IS IN QTY-DAYS, NOT A STOCK LEVEL — it sums the daily stock over the '
        + 'window. Divided by DATA_DAYS here so what you see is a real daily average and is '
        + 'comparable with the per-location columns. Covers 0001 + 0006 only: the KPI proc\'s '
        + 'filter, which is why 0017 needs its own block.' },
  STK_V: { group: 'MONTH', label: 'Month STOCK-V', emitted: 'When the SALE / GM block is ticked and a measure month resolves.',
    what: 'Average daily stock value for the measure month.',
    formula: `SUM(TOT_STK_V / DATA_DAYS). ${MONTH_AGG}`, source: KPI,
    note: 'Same qty-days caveat as STK_Q.' },
  SAL_DAYS: { group: 'MONTH', label: 'Sale days', emitted: 'When the SALE / GM block is ticked and a measure month resolves.',
    what: 'How many days of the measure month carried sale.', formula: 'MAX(SAL_DAYS) — never SUM',
    source: KPI,
    note: 'MAX, not SUM: a day count is a property of the feed, not a quantity. Adding 30 to '
        + '30 would report 60. It is also the exact denominator AVG_SAL_Q divided by, so '
        + 'AVG x DAYS reconciles on the source row.' },
  DATA_DAYS: { group: 'MONTH', label: 'Data days', emitted: 'When the SALE / GM block is ticked and a measure month resolves.',
    what: 'How many days of the measure month the key appeared at all.',
    formula: 'MAX(DATA_DAYS) — never SUM', source: KPI,
    note: 'THE COMPLETENESS SIGNAL. A period of finished months should show its full day '
        + 'count; a period containing the current month shows fewer, because MTD stops at '
        + 'yesterday. A partial period is not a fault, but quoting it as a whole month is.' },

  STK_Q_TOTAL: { group: 'MONTH', label: 'STOCK-Q total',
    emitted: 'When the STOCK-by-location block is ticked and a measure month resolves.',
    what: 'Average daily stock quantity across all three storage locations.',
    formula: `SUM(NVL(0001,0) + NVL(0006,0) + NVL(0017,0)). ${MONTH_AGG}`, source: LG,
    note: 'THE ONE TO READ. The three locations are stock in three places, not three kinds '
        + 'of stock. NVL rather than a bare sum, because a location with no row is zero '
        + `stock and not unknown stock — and NULL would otherwise blank the total. ${LG_NOTE}` },
  STK_V_TOTAL: { group: 'MONTH', label: 'STOCK-V total',
    emitted: 'When the STOCK-by-location block is ticked and a measure month resolves.',
    what: 'Average daily stock value across all three storage locations.',
    formula: `SUM(NVL(0001,0) + NVL(0006,0) + NVL(0017,0)). ${MONTH_AGG}`, source: LG,
    note: `The value twin of STK_Q_TOTAL. ${LG_NOTE}` },
  STK_Q_0001: { group: 'MONTH', label: 'STOCK-Q 0001',
    emitted: 'When the STOCK-by-location block is ticked and a measure month resolves.',
    what: 'Average daily stock quantity in storage location 0001.',
    formula: `SUM(AVG_STK_Q) for LGORT 0001. ${MONTH_AGG}`, source: LG, note: LG_NOTE },
  STK_V_0001: { group: 'MONTH', label: 'STOCK-V 0001',
    emitted: 'When the STOCK-by-location block is ticked and a measure month resolves.',
    what: 'Average daily stock value in 0001.',
    formula: `SUM(AVG_STK_V) for LGORT 0001. ${MONTH_AGG}`, source: LG, note: LG_NOTE },
  STK_Q_0006: { group: 'MONTH', label: 'STOCK-Q 0006',
    emitted: 'When the STOCK-by-location block is ticked and a measure month resolves.',
    what: 'Average daily stock quantity in storage location 0006.',
    formula: `SUM(AVG_STK_Q) for LGORT 0006. ${MONTH_AGG}`, source: LG, note: LG_NOTE },
  STK_V_0006: { group: 'MONTH', label: 'STOCK-V 0006',
    emitted: 'When the STOCK-by-location block is ticked and a measure month resolves.',
    what: 'Average daily stock value in 0006.',
    formula: `SUM(AVG_STK_V) for LGORT 0006. ${MONTH_AGG}`, source: LG, note: LG_NOTE },
  STK_Q_0017: { group: 'MONTH', label: 'STOCK-Q 0017',
    emitted: 'When the STOCK-by-location block is ticked and a measure month resolves.',
    what: 'Average daily stock quantity in storage location 0017.',
    formula: `SUM(AVG_STK_Q) for LGORT 0017. ${MONTH_AGG}`, source: LG,
    note: `0017 IS NEW MONEY. It is excluded from EVERY existing KPI — the main proc filters `
        + `0001 + 0006 — so this is stock nothing else in the application counts. Measured `
        + `over 01..17-Aug-2026: 2.05M rows, 390 stores, Rs 1.11bn. And note it has NO SALES `
        + `LINES AT ALL, which is why there is no per-location sale split. ${LG_NOTE}` },
  STK_V_0017: { group: 'MONTH', label: 'STOCK-V 0017',
    emitted: 'When the STOCK-by-location block is ticked and a measure month resolves.',
    what: 'Average daily stock value in 0017.',
    formula: `SUM(AVG_STK_V) for LGORT 0017. ${MONTH_AGG}`, source: LG,
    note: `Excluded from every other KPI — see STOCK-Q 0017. ${LG_NOTE}` },
  STK_N_DAYS: { group: 'MONTH', label: 'Stock days',
    emitted: 'When the STOCK-by-location block is ticked and a measure month resolves.',
    what: 'The snapshot-day count the per-location averages were divided by.',
    formula: 'MAX(N_DAYS) — never SUM', source: LG,
    note: 'THE DIVISOR, stored so the average is auditable. A value of 1 on a full month means '
        + 'the feed delivered one day and every average is that single observation rather than '
        + 'a monthly position — check it before quoting the stock columns.' },
  STK_N_STORES: { group: 'MONTH', label: 'Stock stores',
    emitted: 'When the STOCK-by-location block is ticked and a measure month resolves.',
    what: 'How many stores contributed stock to this row.',
    formula: 'MAX(N_STORES) — never SUM', source: LG,
    note: 'A state whose count collapses between two builds did not lose stock; it lost stores '
        + 'from the feed.' },

  /* ── Provenance ─────────────────────────────────────────────────────────── */
  PERIOD: { group: 'META', label: 'PERIOD', emitted: ALWAYS,
    what: 'The plan period this sheet was read for.', formula: `${PLANE}.PERIOD`,
    source: 'AKS_SILVER.SLV_STATE_SSN_PERIOD_DEF',
    note: 'Three vocabularies collide here — the workbook\'s prose "JUL TO SEP 2026", '
        + 'SLV_SP_NAT_MODEL\'s year-less "JUL-SEP", and V_GND_PLAN_BASE\'s FY_YEAR + '
        + 'FY_MONTH. The period definition resolves it explicitly so a DELETE by PERIOD '
        + 'cannot wipe two fiscal years at once.' },
  STATE_MAJCAT_KEY: { group: 'META', label: 'STATE MAJCAT KEY', emitted: NATIVE,
    what: 'The workbook\'s own join key.', formula: 'STATE || MAJ_CAT (no separator)',
    source: 'Rebuilt in the build view',
    note: 'REBUILT, never trusted from a source. The workbook\'s equivalent column carries no '
        + 'SSN at this grain — unlike the STATE-SSN sheet\'s key, which does.' },
  /* N_STATES IS NO LONGER EMITTED and so is no longer documented — this registry
     is the list of columns a sheet can actually carry, and a doc for a column that
     never appears sends a reader looking for it. See natModelDefs.js's
     modelColumns for why it went. */
  N_MAJ_CAT: { group: 'META', label: 'N MAJ_CAT', emitted: 'When MAJ_CAT is NOT in the grain.',
    what: 'How many maj-cats were summed into this row.',
    formula: 'COUNT(DISTINCT MAJ_CAT)', source: 'Computed',
    note: 'The answer to "why is this DIV row so large".' },
  PLANE_BUILT_AT: { group: 'META', label: 'PLANE BUILT AT', emitted: ALWAYS,
    what: 'When the plane rows this sheet read were built.',
    formula: `${PLANE}.BUILT_AT — MAX() when aggregated`, source: 'Stamped by the build view',
    note: 'THE ONLY SIGNAL that two named runs read different data. The plane keys on PERIOD '
        + 'alone and the next build overwrites it, so a run name is not a snapshot of the '
        + 'plane — this timestamp is how you tell.' },
};

/* Invariants worth quoting on the page, with the tolerance each is actually
   checked at. The tolerances are DERIVED, not tuned — see the notes. */
const INVARIANTS = [
  { id: 'per-pair', claim: 'SUM(BGT_AUTO_FINAL_FIX) per (STATE, SSN) = that pair\'s '
      + 'STATE_SSN_MODEL_FIX', tol: '1e-6',
    why: 'NOT 1e-9. Values are NUMBER(18,10) and a (STATE, SSN) group holds up to 177 '
       + 'maj-cats, so a correct sum carries ~8.9e-9 of rounding. Measured worst gap on the '
       + 'first real build: 1.1e-9, average 1.73e-10, 0 groups above 1e-6.' },
  { id: 'per-state', claim: 'SUM(BGT_AUTO_FINAL_FIX) per state = 500', tol: '1e-6',
    why: 'The per-state budget is a definition (NAT_DIV_MODEL), not a lookup. Holds at EVERY '
       + 'grain, because regrouping an additive measure cannot change its total.' },
  { id: 'shares', claim: 'SUM(LEVEL_CONT_PCT) per state = 1.0', tol: '1e-8',
    why: 'It is recomputed from the output, so it sums to 1 by construction. Assert at 1e-8 '
       + 'rather than 1e-9: the sum runs over up to 927 truncated values, and at 1e-9 eleven '
       + 'perfectly correct states fail. The tolerance is the storage\'s, not the engine\'s.' },
  { id: 'budget-trap', claim: 'SUM(STATE_SSN_MODEL_FIX) across maj-cats is MEANINGLESS',
    tol: 'n/a',
    why: 'It gives ~174,896 for one state, not 500 — which is exactly why the column is '
       + 'dropped at any grain that does not key on (STATE, SSN). If you see it summed '
       + 'anywhere, that is the bug.' },
];

module.exports = { GROUPS, COLUMN_DOCS, INVARIANTS };
