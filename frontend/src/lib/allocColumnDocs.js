/* WHAT EVERY ALLOCATION COLUMN IS CALLED, AND THE ONES PEOPLE MISREAD.
   ---------------------------------------------------------------------------
   The ARS gap report is published at three grains and the page reads all three, so the naming
   lives here rather than inside the page: 292 columns of header text in a component is a
   component nobody can find the markup in.

   THE FILE KEEPS THE RAW C-NUMBERS, the screen keeps the words. A header in a CSV is the column
   you can query the view with; a friendly label there is the thing that makes the screen and the
   file disagree. So the export is untouched and every screen header carries its raw name in the
   tooltip, one hover apart.

   LABELS ARE ONLY WRITTEN OUT WHERE THE MACHINE GETS IT WRONG. `pretty()` turns C36_AFTER_STK_TTL_Q
   into "AFTER STK TTL Q", which is already the column, so the maps below hold the ones where the
   short name is genuinely better or genuinely ambiguous — and, for gen_clr, the five repeated
   roll-up blocks, where the same thirteen headers appear five times over and only the block they
   belong to tells them apart.

   NOTES are the second half. They are what a reader gets wrong if nobody says it: a figure that is
   repeated rather than per-row, a column that is empty by construction, a percentage the source
   view computes from the wrong side of the run. */

// C36_AFTER_STK_TTL_Q -> 'AFTER STK TTL Q'. The C-number is the ordering, not the name.
export const pretty = (c) => String(c || '').replace(/^C\d+_/, '').replace(/_/g, ' ');

/* gen_clr staples FIVE roll-up blocks onto every gen x colour row: the store x maj-cat balance
   (C62-C74) and then the same thirteen figures again per merged range segment, range segment,
   MVGR 1 and fit. Their raw names repeat exactly — five columns called BGT_MBQ — so the block is
   prefixed onto the label. By C-number range, because that IS how the view groups them. */
const GC_BLOCKS = [
  { lo: 62, hi: 74, tag: 'MJ', of: 'store × major category' },
  { lo: 77, hi: 89, tag: 'M-RNG', of: 'store × maj cat × MERGED range segment' },
  { lo: 92, hi: 104, tag: 'RNG', of: 'store × maj cat × range segment' },
  { lo: 107, hi: 119, tag: 'MVGR1', of: 'store × maj cat × fabric MVGR 1' },
  { lo: 122, hi: 134, tag: 'FIT', of: 'store × maj cat × fit' },
];

const gcBlock = (c) => {
  const n = Number(String(c).match(/^C(\d+)_/)?.[1]);
  return GC_BLOCKS.find(b => n >= b.lo && n <= b.hi) || null;
};

const LABELS = {
  var_art: {
    C01_ST_CD: 'ST CD', C02_ST_STAT: 'ST STAT', C03_ST_NM: 'STORE', C04_RDC_CD: 'RDC',
    C05_RDC_NM: 'RDC NM', C06_SEG: 'SEG', C07_DIV: 'DIV', C08_SUB_DIV: 'SUB-DIV',
    C09_MAJ_CAT: 'MAJ CAT', C10_SSN: 'SSN', C11_GEN_ART: 'GEN ART', C12_GEN_DESC: 'GEN DESC',
    C13_VAR_ART: 'VAR ART', C14_VAR_DESC: 'VAR DESC', C15_SZ: 'SIZE', C16_CLR: 'COLOUR',
    C17_MRP: 'MRP', C18_RNG_SEG: 'RNG SEG', C19_MERGE_RNG_SEG: 'MERGE RNG SEG',
    C20_FAB_MVGR_1: 'MVGR 1', C21_FAB_MVGR_2: 'MVGR 2', C22_ART_TYP_LISTING: 'ART TYP · listing',
    C23_ART_TYP_FINAL: 'ART TYP · final', C25_PAK_SZ: 'PACK SZ', C26_MAX_I_ROD: 'MAX / ROD',
    C27_ALC_I_ROD: 'ALC / ROD', C28_OPT_MBQ_GEN_ART: 'MBQ gen art',
    C29_OPT_MBQ_VAR_ART: 'MBQ var art', C30_BGT_ST_TTL_STK_MBQ: 'BGT stock MBQ',
    C31_CONT_PCT: 'CONT %', C32_STK_BFR_ALC: 'Stk before', C33_STK_AFT_ALC: 'Stk after',
    C35_SHORT_BEFORE: 'Short before', C36_SHORT_AFTER: 'Short after',
    C37_EXCESS_BEFORE: 'Excess before', C38_EXCESS_AFTER: 'Excess after',
    C39_BGT_PD_SALE_Q: 'BGT sale Q', C40_ALC_Q: 'Allocated Q', C41_FR_PCT_BEFORE: 'FR % before',
    C42_FR_PCT_AFTER: 'FR % after', C43_HOLD_Q: 'Hold Q', C45_EXTRA_MSA_QTY: 'Extra MSA',
    C46_OP_MSA_QTY: 'Open MSA', C50_ALLOC_WAVE: 'Wave', C51_ALLOC_ROUND: 'Round',
    C52_ALLOC_STATUS: 'Status', SKIP_FAMILY: 'Skip family', C53_ALLOC_REMARKS: 'Remarks',
    C54_SKIP_REASON: 'Skip reason',
  },
  gen_clr: {
    C01_ST_CD: 'ST CD', C02_ST_STAT: 'ST STAT', C03_ST_NM: 'STORE', C04_RDC: 'RDC',
    C05_RDC_NM: 'RDC NM', C06_SEG: 'SEG', C07_DIV: 'DIV', C08_SUB_DIV: 'SUB-DIV',
    C09_MAJ_CAT: 'MAJ CAT', C10_SIZE_APPLICABLE: 'Size applicable', C11_SSN: 'SSN',
    C12_GEN_ART: 'GEN ART', C13_GEN_ART_DESC: 'GEN DESC', C14_CLR: 'COLOUR', C15_MRP: 'MRP',
    C16_RNG_SEG: 'RNG SEG', C17_M_RNG_SEG: 'MERGE RNG SEG', C18_FAB_MVGR_1: 'MVGR 1',
    C19_FAB_MVGR_2: 'MVGR 2', C20_FIT: 'FIT', C21_ALC_GRID: 'ALC grid', C22_ART_TYPE: 'ART TYPE',
    C23_ART_TYPE_FINAL: 'ART TYPE · final', C24_FIRST_AGING: 'First aging',
    C27_ACC_DENSITY: 'ACC density', C28_ALC_DAYS: 'ALC days', C29_MAX_I_ROD: 'MAX / ROD',
    C30_ALC_I_ROD: 'ALC / ROD', C31_OPT_MBQ: 'MBQ', C32_OPT_MBQ_WH: 'MBQ · WH',
    C33_SZ_MBQ_BU: 'Size MBQ BU', C34_HOLD_MBQ_BU: 'Hold MBQ BU', C35_BEFORE_ST_TTL: 'Stk before',
    C36_AFTER_STK_TTL_Q: 'Stk after', C38_SHORT_BEFORE: 'Short before',
    C39_SHORT_AFTER: 'Short after', C40_VAR_SHORT_BU: 'Var short BU',
    C41_EXCESS_BEFORE: 'Excess before', C42_EXCESS_AFTER: 'Excess after', C43_PD_SALE: 'PD sale',
    C44_OPT_REQ: 'Req', C45_OPT_REQ_WH: 'Req · WH', C46_ALC_Q_MACHINE: 'Allocated Q',
    C47_STR_AFT_ALC: 'STR after', C48_FILL_RATE_BEFORE: 'FR % before',
    C49_FILL_RATE_AFTER: 'FR % after', C50_ALC_TTL: 'DC allocated TTL', C51_HOLD_QTY: 'Hold Q',
    C52_FROM_HOLD_QTY: 'From hold Q', C53_FROM_HOLD_TTL: 'DC from-hold TTL',
    C54_HOLD_TTL: 'DC hold TTL', C55_EXTRA_MSA_QTY: 'Extra MSA', C56_OP_MSA_QTY: 'Open MSA',
    C57_BGT_SZ_COUNT: 'BGT size count', C59_SZ_COUNT_WITH_MSA: 'Size count · with MSA',
    C60_SZ_COUNT_AFTER_ALC: 'Size count · after',
    SHIPPED: 'Shipped', ALLOC_FAMILY: 'Reason family', C137_LISTED_REASON: 'Listing gates',
    C138_ALLOC_REASON: 'Allocation reason', C139_ALLOC_REMARKS: 'Remarks',
    C141_HOLD_Q_GAP: 'Hold Q gap',
  },
  maj_cat: {
    C01_WERKS: 'ST CD', C02_ST_STAT: 'ST STAT', C03_STORE_NAME: 'STORE', C04_RDC: 'RDC',
    C05_RDC_NM: 'RDC NM', C06_HUB: 'HUB', C07_SEG: 'SEG', C08_DIV: 'DIV', C09_SUB_DIV: 'SUB-DIV',
    C10_MAJ_CAT: 'MAJ CAT', C12_SSN: 'SSN', C18_ST_CDMJ: 'ST+MAJ key',
    C21_ACC_DENSITY: 'ACC density', C22_L7D: 'L7D sale', C23_L7D_PD: 'L7D per day',
    C24_PD_SALE_BGT_Q: 'BGT sale / day', C26_STK_0001: 'Stk 0001', C27_STK_0002: 'Stk 0002',
    C28_STK_0004: 'Stk 0004', C31_INTRA: 'Intra', C32_HUB_INT: 'Hub intra',
    C33_HUB_PRD_Q: 'Hub PRD Q', C36_PICK_FRK: 'Pick FRK', C37_PICK_KOL: 'Pick KOL',
    C39_V07: 'V07', C40_PND_DO_INCL_ALC: 'Pending DO (incl. this run)',
    C52_PND_DO_Q: 'Pending DO Q', C53_DC_PEND_Q: 'DC pending Q',
    C54_TTL_ST_STK_AFT_ALC: 'Store stock TTL (source)', C56_BGT_DISP_Q: 'BGT display Q',
    C57_ALC_COVER_DAYS: 'Cover days', C58_DISP_GR: 'Display GR', C59_LW_SALE_GR: 'LW sale GR',
    C60_BGT_SALE_GR: 'BGT sale GR', C61_MBQ_ST_TTL: 'MBQ', C62_STR: 'STR',
    C63_ART_EXCESS: 'Article excess', C64_ST_TTL_STK_BEFORE: 'Stk before',
    C65_ST_MJ_FR_BEFORE: 'FR % before', C66_ST_MJ_REQ_BEFORE: 'Short before',
    C67_ALC_Q: 'Allocated Q', C68_ST_TTL_STK_AFT: 'Stk after', C69_OP_HOLD_Q: 'Open hold Q',
    C70_TD_ALC_FROM_HOLD: 'Allocated from hold', C71_TD_HOLD_CONSUMED: 'Hold consumed',
    C72_TD_HOLD_ALC_Q: 'Hold allocated Q', C73_HOLD_ADDED_TODAY: 'Hold added',
    C74_REM_HOLD_MSA_Q: 'Hold remaining', C75_FILL_RATE_AFT: 'FR % after',
    C76_ST_STK_WO_ART_EXC: 'Stk w/o article excess', C77_ST_STK_WO_EXC: 'Stk capped at MBQ',
    C79_SHORT_Q_AFT: 'Short after', C80_EXCESS_Q_AFT: 'Excess after (>110%)',
    C81_EXCESS_ALC_Q_110: 'Excess shipped this run', C83_PER_OPT_MBQ: 'MBQ / option',
    C84_BGT_OPT_CNT: 'BGT options', C90_SHORT_OPT: 'Short options',
    C100_OP_MSA_V02: 'Open MSA', C101_OPT_COUNT: 'MSA options', C102_HOLD_MSA_Q: 'Hold MSA',
    C103_ALL_ST_HOLD_ALC_Q: 'Hold allocated (all stores)', C104_REM_MSA_Q: 'MSA remaining',
    C105_OPT: 'MSA options · close', C106_HOLD_MSA_Q2: 'Hold MSA · close',
  },
};

/* Only where the name is not the whole story. These are the columns people misread. */
const NOTES = {
  var_art: {
    C28_OPT_MBQ_GEN_ART: 'The GEN ARTICLE MBQ for this store, repeated on each of its variant '
      + 'rows — so the subtotal counts it once per gen article × store, not once per row.',
    C29_OPT_MBQ_VAR_ART: "This variant's own MBQ at this store. Adds down the grid.",
    C30_BGT_ST_TTL_STK_MBQ: 'The budgeted total stock MBQ — the same figure as MBQ var art in this view.',
    C31_CONT_PCT: "This variant's share of its gen article at this store.",
    C35_SHORT_BEFORE: 'MBQ minus stock held before the run, floored at zero. The gap the run set out to close.',
    C36_SHORT_AFTER: 'The same gap after the run. On a SKIPPED row it equals Short before, because nothing moved.',
    C41_FR_PCT_BEFORE: 'WARNING — the source view computes this from stock AFTER allocation, so it is '
      + 'identical to FR % after on every row. Shown as the view defines it; the fix belongs in the view.',
    C42_FR_PCT_AFTER: 'Stock after allocation / MBQ.',
    C45_EXTRA_MSA_QTY: "The DC's extra MSA pool for this variant — one figure per variant × RDC, repeated "
      + 'onto every store row. Subtotalled once per variant × RDC, never summed down the grid.',
    C46_OP_MSA_QTY: "The DC's open MSA pool for this variant. Same rule as Extra MSA.",
    C19_MERGE_RNG_SEG: 'NULL on every row — the view selects a literal NULL here.',
    C23_ART_TYP_FINAL: 'NULL on every row — the view selects a literal NULL here.',
    C53_ALLOC_REMARKS: 'The engine’s own trace for the row: which bucket and rank it was picked in, '
      + 'what shipped and what was held.',
    C54_SKIP_REASON: 'The raw reason, parameters and all — 5,641 distinct values in one session. '
      + 'On a PARTIAL row the engine’s trace comes first and the reason last.',
    SKIP_FAMILY: 'DERIVED, not in the view: the rule that stopped the row, taken from the LAST part '
      + 'of the skip reason with its parameters cut off — 5,641 raw strings become 16 rules.',
    C06_SEG: 'Blank on 61% of rows — the ARS source table leaves it empty, evenly across all three statuses.',
  },
  gen_clr: {
    C31_OPT_MBQ: 'What this store should hold of this gen article × colour. Adds down the grid; '
      + 'everything called short or excess here is measured against it.',
    C32_OPT_MBQ_WH: 'The same MBQ computed on warehouse availability — a store figure, not a pool: '
      + 'it varies store by store and is summed like any other quantity.',
    C35_BEFORE_ST_TTL: 'Stock the store held before the run.',
    C36_AFTER_STK_TTL_Q: 'Stock after. Across the session the difference is exactly Allocated Q.',
    C38_SHORT_BEFORE: 'MBQ minus stock before, floored at zero. The gap the run set out to close.',
    C39_SHORT_AFTER: 'The same gap after the run. Where nothing shipped the two are equal.',
    C46_ALC_Q_MACHINE: 'WHAT ACTUALLY SHIPPED to this store for this gen article × colour. Not to '
      + 'be confused with DC allocated TTL, which is the whole DC’s figure repeated onto the row.',
    C48_FILL_RATE_BEFORE: 'Stock before / MBQ. Unlike the variant-level report, this one is '
      + 'computed from the BEFORE stock and is usable.',
    C49_FILL_RATE_AFTER: 'Stock after / MBQ.',
    C50_ALC_TTL: 'The DC’s TOTAL allocation for this gen article × colour, repeated onto every '
      + 'store row under it. Summed down the grid it reads 333,281,604 against an actual '
      + 'allocation of 1,563,266 — 200× — so it is subtotalled once per RDC × gen × colour.',
    C53_FROM_HOLD_TTL: 'DC total, repeated onto every store row. Counted once per RDC × gen × colour.',
    C54_HOLD_TTL: 'DC total, repeated onto every store row. Counted once per RDC × gen × colour.',
    C55_EXTRA_MSA_QTY: 'The DC’s extra MSA pool for this gen article × colour — one figure per '
      + 'RDC × maj cat × gen × colour, repeated onto every store row underneath it.',
    C56_OP_MSA_QTY: 'The DC’s open MSA pool. Same rule as Extra MSA.',
    C137_LISTED_REASON: 'Which eligibility gates the row passed BEFORE allocation was considered — '
      + 'R01 listing, R04 MSA positive, R06 priority, R09 headroom. 14 combinations in one session.',
    C138_ALLOC_REASON: 'The raw allocation reason, parameters and all — 282 distinct values. An '
      + 'INELIGIBLE_ row never reached allocation; a SEC_CAP_ row reached it and was capped.',
    ALLOC_FAMILY: 'DERIVED, not in the view: the allocation reason with its (cap=…,cont=…) '
      + 'parameters cut off — 282 raw strings become 19 families you can tick.',
    SHIPPED: 'DERIVED, not in the view: YES where the machine allocated anything. Measured on one '
      + 'session it is exactly the set of rows with no allocation reason — 166,082 of 4,913,163.',
    C23_ART_TYPE_FINAL: 'Empty on every row — the view carries the column and nothing in it.',
    C140_GAP_HOLD_Q: "The literal string 'NA' on every row.",
    C142_LISTING_GAP: "The literal string 'NA' on every row.",
    C144_ALC_Q_GAP: "The literal string 'NA' on every row.",
    C141_HOLD_Q_GAP: 'Zero on every row — the view selects a literal 0.',
  },
  maj_cat: {
    C61_MBQ_ST_TTL: 'DERIVED IN THE VIEW: budgeted display Q + budgeted sale/day × cover days. '
      + 'This is the MBQ every short and excess figure on the row is measured against.',
    C64_ST_TTL_STK_BEFORE: 'Stock TTL minus what this run allocated — the state the run started '
      + 'from, reconstructed, because the source grid stores the AFTER figure.',
    C66_ST_MJ_REQ_BEFORE: 'MBQ minus stock before, floored at zero. The gap the run set out to close.',
    C67_ALC_Q: 'What this run allocated to the store for this category. Across the session it '
      + 'matches the variant-level report exactly.',
    C68_ST_TTL_STK_AFT: 'Stock before + allocated.',
    C65_ST_MJ_FR_BEFORE: 'Stock before / MBQ. Above 100% means the store was already over its MBQ.',
    C75_FILL_RATE_AFT: 'Stock after / MBQ.',
    C79_SHORT_Q_AFT: 'What is still missing once the run has finished.',
    C80_EXCESS_Q_AFT: 'Stock after, above 110% of MBQ. The 10% is the view’s own tolerance band.',
    C81_EXCESS_ALC_Q_110: 'How much of that excess THIS run shipped — the part of the overstock the '
      + 'run is answerable for.',
    C63_ART_EXCESS: 'Stock sitting in articles the store should not be carrying at all.',
    C100_OP_MSA_V02: 'The DC’s MSA pool for this category, repeated onto every store row under it. '
      + 'Subtotalled once per RDC × maj cat, never summed down the grid.',
    C102_HOLD_MSA_Q: 'A SUM OVER the whole RDC × category inside the view itself — every store row '
      + 'carries the same total. Counted once per RDC × maj cat.',
    C103_ALL_ST_HOLD_ALC_Q: 'Likewise a view-level SUM over RDC × category, repeated onto each row.',
    C106_HOLD_MSA_Q2: 'Likewise. The closing balance of the same pool.',
    C53_DC_PEND_Q: 'Everything already on its way to the store: pending DO plus each PTL bucket.',
    C22_L7D: 'Last 7 days’ sale quantity. C23 is the same figure per day.',
    C07_SEG: 'APP or GM only — the source grid is filtered to those two, so this view has no others.',
  },
};

// The help text under the title, per grain. What the reader is looking at and what to watch for.
export const LEVEL_HELP = {
  var_art: {
    blurb: 'One row per store × variant article — the finest grain the run publishes, and the only '
      + 'one that carries an allocation status and a skip reason per row.',
    points: [
      ['Short before → allocated → short after is the whole story of a row.', 'Short before is MBQ '
        + 'minus the stock the store already had; short after is what is still missing once the run '
        + 'has finished. On a SKIPPED row the two are equal, because nothing moved — that difference '
        + 'is what “gap closed” measures.'],
      ['Four rows in five shipped nothing.', 'Measured on one session: 2,113,404 SKIPPED against '
        + '362,406 ALLOCATED and 54,725 PARTIAL. The skipped rows carry the shortfall the run '
        + 'declined to fill, which is why the strip leads with the reasons rather than the shipments.'],
      ['FR % before is not usable.', 'The source view computes it from stock AFTER allocation — the '
        + 'identical expression to FR % after — so the two are equal on every row. It is shown as '
        + 'the view defines it rather than quietly corrected here; the fix belongs in the view.'],
      ['Skip family is derived.', 'The rule that stopped the row with its parameters cut off: 5,641 '
        + 'raw strings become 16 rules you can filter on. It is read from the END of the reason, '
        + 'because a PARTIAL row states the engine’s trace first and the rule last.'],
    ],
  },
  gen_clr: {
    blurb: 'One row per store × major category × gen article × colour — the level the allocation '
      + 'decision is actually taken at, before it is split across sizes.',
    points: [
      ['Allocated Q is C46, not the TTL columns.', 'C46 is what shipped to THIS store: it sums to '
        + '1,563,266 on one session, exactly the stock the run added. DC allocated TTL is the whole '
        + 'DC’s figure stamped onto every store row and sums to 333,281,604 if you let it.'],
      ['Five roll-up blocks ride along on every row.', 'The store × maj-cat balance and then the '
        + 'same thirteen figures per merged range segment, range segment, MVGR 1 and fit. Each is '
        + 'constant within its own key, so each is subtotalled once per key — never added down the '
        + 'grid, where one store’s category MBQ would be counted once per colour beneath it.'],
      ['Why it did not ship is in two columns.', 'The listing gates say which eligibility rules the '
        + 'row passed before allocation was considered; the reason family says what stopped it '
        + 'afterwards. Rows with neither are the rows that shipped.'],
      ['The key repeats on 3,990 rows.', 'Out of 4,913,163 — the ARS source splits a handful of '
        + 'store × category × article × colour keys by season. A store total double-counts those.'],
    ],
  },
  ars_gen_clr: {
    blurb: 'One row per store × major category × gen article × colour, straight from the ARS extract '
      + '(BRONZE.ARS_ST_GEN_CLR) with ARS’s own column names. Opens on the latest session loaded.',
    points: [
      ['Allocated Q is ALLOC Q MACHINE.', 'That is what shipped to THIS store row. ALC QTY is the '
        + 'store × major category block and ALC TTL the DC’s total per RDC × gen article × colour — '
        + 'both repeat onto every row beneath their key, so both are subtotalled once per key.'],
      ['Five roll-up blocks ride along on every row.', 'Store × maj-cat, then per merged range '
        + 'segment, range segment, MVGR 1 and fit. Each is counted once per key, never added down '
        + 'the grid.'],
      ['Fill rate % is a percent here, not a fraction.', 'The extract stores 0–100, so it is shown '
        + 'and averaged as it stands.'],
      ['No after-run shortfall is published.', 'The extract carries the requirement before the run '
        + '(OPT REQ) but not what is still short after it, so the strip has no gap-closed figure.'],
    ],
  },
  maj_cat: {
    blurb: 'One row per store × major category — the balance sheet the run works from: what the '
      + 'category should hold, what it held, what moved and what is still missing.',
    points: [
      ['No status, no skip reason — this view has neither.', 'It is the category-level balance, not '
        + 'a decision log. What it answers is where the shortfall sits: by RDC, by division, by '
        + 'category, per store.'],
      ['MBQ here is computed, not stored.', 'Budgeted display Q + budgeted sale per day × cover '
        + 'days. Stock before is likewise reconstructed, by taking this run’s allocation back off '
        + 'the stored after-figure.'],
      ['Excess is measured with a 10% tolerance.', 'Excess after counts only stock above 110% of '
        + 'MBQ, and Excess shipped this run is the part of that overstock the run itself sent.'],
      ['463 stores, against 434 at the article levels.', 'The category grid carries stores that got '
        + 'no article rows at all. Same run, wider store list — the difference is not a data error.'],
      ['A third of the columns are empty by construction.', 'Thirty-three of the 106 are literal '
        + 'NULLs in the view. They are hidden until you ask for them.'],
    ],
  },
};

export const allocLabel = (level, c) => {
  const hit = LABELS[level]?.[c];
  if (hit) return hit;
  if (level === 'gen_clr') {
    const b = gcBlock(c);
    if (b) return `${b.tag} · ${pretty(c)}`;
  }
  return pretty(c);
};

export const allocNote = (level, c) => {
  const hit = NOTES[level]?.[c];
  if (hit) return hit;
  if (level === 'gen_clr') {
    const b = gcBlock(c);
    if (b) {
      return `Part of the ${b.tag} roll-up block: this is a ${b.of} figure, the same on every gen `
        + 'article × colour row under that key. Subtotalled once per key, never summed down the grid.';
    }
  }
  return '';
};
