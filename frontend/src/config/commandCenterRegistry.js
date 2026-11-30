/* Command Center registry - the choices and the KPI dictionary the page renders from.
   P2 adds the drill hierarchies here; adding a level is a line in this file, not a component. */

export const CC_WINDOWS = [
  { key: 'TD', label: 'Yesterday' },
  { key: 'MTD', label: 'MTD' },
  { key: 'QTR', label: 'QTR' },
  { key: 'YTD', label: 'YTD' },
  { key: 'L7D', label: 'L7D' },
  { key: 'L30D', label: 'L30D' },
];

export const CC_COMPARES = [
  { key: 'LYSP', label: 'LYSP', hint: 'Last year, festival-aligned (store x date LYSP map)' },
  { key: 'LY', label: 'LY', hint: 'Last year, same calendar dates' },
  { key: 'PLAN', label: 'Plan', hint: 'The accepted day-wise sale plan' },
  { key: 'LW', label: 'LW', hint: 'The same window one week earlier' },
  { key: 'LM', label: 'LM', hint: 'The same days one month earlier' },
];

export const CC_COHORTS = [
  { key: 'ALL', label: 'All stores' },
  { key: 'LFL', label: 'LFL', hint: 'Open 12+ months before the window, selling in both periods' },
  { key: 'NEW', label: 'New / non-LFL' },
];

/* What each hero tile measures - shown on the tile's info hover. */
export const CC_KPI_HELP = {
  net_sale: 'Net sale value (SALE_V) of the active stores in the selection, for the window.',
  lfl_growth: 'Like-for-like growth: only stores open 12+ months before the window start and selling in both '
    + 'periods. Always against last year. The headline beside it includes new stores.',
  plan_ach: 'Net sale ÷ the accepted day-wise sale plan for the same days and stores. Shown only when the plan '
    + 'covers the whole window.',
  gm_pct: 'Gross margin value ÷ net sale. Change in basis points (100 bps = 1 percentage point).',
  disc_pct: 'Discount ÷ gross sale (net + discount). Lower is better.',
  psf: 'Net sale per square foot of carpet area per month, over the stores that traded. Against last year '
    + 'it is computed on LFL stores only, so new floor space does not read as lost productivity.',
  cover: 'Days of store stock (0001 + 0006, quantity) at the last-30-day sale rate. Always against last week.',
  open_po: 'Pending purchase-order value (PEND_QTY > 0). Company-wide: the book sits at the DCs.',
};

/* P4 - what a saved report can list as rows, and the KPI columns it can carry (grouped for the builder).
   `kind` drives formatting: inr (Rs Cr/L), spct (signed %), pct, bps, days, psf, int. */
export const CC_ROW_LEVELS = [
  { group: 'Geography', items: [['ZONE', 'Zones'], ['REG', 'Regions'], ['AREA', 'Areas'], ['STATE', 'States'], ['STORE', 'Stores']] },
  { group: 'Merchandise', items: [['SEG', 'Segments'], ['DIV', 'Divisions'], ['SUB_DIV', 'Sub-divisions'], ['MAJ_CAT', 'Categories'],
    ['GEN_ART', 'Styles (generic article)'], ['VARIANT', 'Variants (article)']] },
  { group: 'Grid', items: [['SIZE', 'Size (SZ)'], ['RANGE_SEG', 'Range segment (SEG)'], ['VENDOR', 'Vendor (VND)'],
    ['YARN', 'Yarn (YRN)'], ['FABRIC', 'Weave (WVE)'], ['FIT', 'Fit (FIT)'], ['COLOR', 'Colour (CLR)']] },
  { group: 'Product attribute', items: [['MRP_BAND', 'MRP bands'], ['SEASON', 'Seasons']] },
  { group: 'Store attribute', items: [['RDC', 'RDCs'], ['ZONE_RETAIL', 'Retail zones'], ['OLD_NEW', 'Old / new stores']] },
];
export const CC_GEO_LEVELS = ['ZONE', 'REG', 'AREA', 'STATE', 'STORE'];

/* Groups follow the MIS menu headings (Sale & Stock, Inventory, Plans, Purchase & Supply ...).
   `only` limits where a field exists: 'snap' = zone..category rows, 'deep' = styles / variants / attributes,
   'po' = segment / division rows (the PO book is keyed by segment / division), 'geo' = geography rows. */
export const CC_REPORT_FIELDS = [
  { group: 'Sale & Stock', items: [
    { f: 'saleV', label: 'Net sale', kind: 'inr' }, { f: 'saleQ', label: 'Net sale qty', kind: 'int' },
    { f: 'cmpV', label: 'Compare sale', kind: 'inr' }, { f: 'deltaV', label: 'Change', kind: 'inr' },
    { f: 'growth', label: 'Growth', kind: 'spct' }, { f: 'lflGrowth', label: 'LFL growth', kind: 'spct' },
    { f: 'qtyGrowth', label: 'Qty growth', kind: 'spct', only: 'snap' },
    { f: 'grossV', label: 'Gross sale', kind: 'inr', only: 'snap' }, { f: 'asp', label: 'Avg selling price', kind: 'psf', only: 'snap' },
    { f: 'l30SaleV', label: 'Last 30 days sale', kind: 'inr', only: 'snap' },
    { f: 'share', label: 'Share of parent', kind: 'pct' },
  ] },
  { group: 'Margin', items: [
    { f: 'gmPct', label: 'GM %', kind: 'pct' }, { f: 'gmBps', label: 'GM change', kind: 'bps' },
    { f: 'gmV', label: 'GM value', kind: 'inr', only: 'snap' },
    { f: 'discPct', label: 'Discount %', kind: 'pct' }, { f: 'discBps', label: 'Discount change', kind: 'bps' },
    { f: 'discV', label: 'Discount value', kind: 'inr', only: 'snap' },
  ] },
  { group: 'Inventory', items: [
    { f: 'stkV', label: 'Store stock', kind: 'inr' }, { f: 'stkQ', label: 'Store stock qty', kind: 'int' },
    { f: 'cover', label: 'Stock cover', kind: 'days' }, { f: 'sellThru', label: 'Sell-through', kind: 'pct' },
    { f: 'stkLwV', label: 'Stock last week', kind: 'inr', only: 'snap' }, { f: 'stkWow', label: 'Stock change vs LW', kind: 'spct', only: 'snap' },
    { f: 'stkMoV', label: 'Stock at month start', kind: 'inr', only: 'snap' }, { f: 'stkMtd', label: 'Stock change MTD', kind: 'spct', only: 'snap' },
    { f: 'excessV', label: 'Excess stock', kind: 'inr', only: 'snap' }, { f: 'excessQ', label: 'Excess stock qty', kind: 'int', only: 'snap' },
    { f: 'excessShare', label: 'Excess % of stock', kind: 'pct', only: 'snap' },
    { f: 'nosaleV', label: 'No-sale stock', kind: 'inr', only: 'snap' }, { f: 'nosaleShare', label: 'No-sale % of stock', kind: 'pct', only: 'snap' },
  ] },
  { group: 'Plans', items: [
    { f: 'planV', label: 'Plan sale', kind: 'inr', only: 'snap' }, { f: 'planQ', label: 'Plan qty', kind: 'int', only: 'snap' },
    { f: 'planAch', label: 'Sale vs plan', kind: 'pct', only: 'snap' }, { f: 'planQtyAch', label: 'Qty vs plan', kind: 'pct', only: 'snap' },
    { f: 'planGapV', label: 'Plan gap - total', kind: 'inr', only: 'snap' },
    { f: 'stockGapV', label: 'Plan gap - stock short', kind: 'inr', only: 'snap' },
    { f: 'demandGapV', label: 'Plan gap - demand', kind: 'inr', only: 'snap' },
  ] },
  { group: 'Purchase & Supply', note: 'Rows = Segments or Divisions', items: [
    { f: 'openPoV', label: 'Open PO', kind: 'inr', only: 'po' }, { f: 'openPoQ', label: 'Open PO qty', kind: 'int', only: 'po' },
    { f: 'overdueV', label: 'Overdue PO', kind: 'inr', only: 'po' }, { f: 'dueCmV', label: 'PO due this month', kind: 'inr', only: 'po' },
    { f: 'dueNmV', label: 'PO due next month', kind: 'inr', only: 'po' }, { f: 'nPo', label: 'Open POs (count)', kind: 'int', only: 'po' },
    { f: 'poCover', label: 'Open PO cover', kind: 'days', only: 'po' },
  ] },
  { group: 'Space & stores', items: [
    { f: 'psf', label: 'Sale / sq ft / month', kind: 'psf', only: 'geo' }, { f: 'areaSqft', label: 'Carpet area (sq ft)', kind: 'int', only: 'geo' },
    { f: 'fixtures', label: 'Fixtures', kind: 'int', only: 'geo' }, { f: 'perFixture', label: 'Sale / fixture / month', kind: 'psf', only: 'geo' },
    { f: 'storesTotal', label: 'Active stores', kind: 'int', only: 'snap' }, { f: 'stores', label: 'Stores traded', kind: 'int', only: 'snap' },
  ] },
  { group: 'Article', note: 'Rows = Styles, Variants or Grid / attributes', items: [
    { f: 'ros', label: 'Rate of sale (units/store/day)', kind: 'num', only: 'deep' },
    { f: 'storesSelling', label: 'Stores selling', kind: 'int', only: 'deep' }, { f: 'storesStocked', label: 'Stores stocked', kind: 'int', only: 'deep' },
    { f: 'variants', label: 'Variants', kind: 'int', only: 'deep' },
    { f: 'ageDays', label: 'Days since first GRC', kind: 'days', only: 'deep' },
  ] },
];
export const CC_FIELD_META = Object.fromEntries(CC_REPORT_FIELDS.flatMap((g) => g.items.map((i) => [i.f, i])));
