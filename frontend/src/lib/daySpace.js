/* Day Wise Trend - the SPACE columns, shared by the trend page and the report editor. */
// THE SPACE COLUMNS, one pick each (sf_day_trend SPACE_ROW / SPACE_DAY).
const SP_ROW = ['SP_AVG_FIXTURE', 'SP_AVG_DENSITY', 'SP_PER_PC_AREA'];
export const SP_DAY = ['SP_STR_K', 'SP_SALE_PSF', 'SP_TTL_STK_PSF', 'SP_GP_PSF', 'SP_SALE_AREA'];
const SP_ALL = [...SP_ROW, ...SP_DAY];
const isSpace = m => SP_ALL.includes(m);
// A report saved before each SPACE column had its own pick carries SPACE_MST (the three per-row
// columns) / SPACE_DAY (the five day columns): read as the columns' own keys.
export const expandSpace = (ms) => [...new Set((ms || []).flatMap(m => (m === 'SPACE_MST' ? SP_ROW : m === 'SPACE_DAY' ? SP_DAY : [m])))];
export const SPACE_NOTE = 'AVG FIXTURE = the number below (default 22). AVG DENSITY = CO density master (BUDGET_AVG_DENST_CO_DENST) by MAJ_CAT - Group by needs MAJ_CAT. '
  + 'PER PC AREA = IFERROR(AVG FIXTURE / AVG DENSITY, 0). These three sit once per row, after the Group by columns. '
  + 'Day wise, at the start of every day block (TOTAL STOCK = the picked stock tags added up): SALE_AREA = (SALE-Q + TOTAL STOCK Q) x PER PC AREA; '
  + 'SALE_PSF / GP_PSF / TTL_STK_PSF = SALE-V / GM-V / TOTAL STOCK V / SALE_AREA (0 without area); '
  + 'STR_K = 0 when TOTAL STOCK V <= 0, K when SALE-V <= 0, else TOTAL STOCK V / (SALE-V - GM-V).';
export const spaceGroups = (month) => ({ 'Once per row': SP_ROW, ...(month ? {} : { 'Day wise (each day block)': SP_DAY }) });
export { isSpace, SP_ALL, SP_ROW };
