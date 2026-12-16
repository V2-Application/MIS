/* Day Wise Trend - the SPACE columns, shared by the trend page and the report editor. */
// THE SPACE COLUMNS, one pick each (sf_day_trend SPACE_ROW / SPACE_DAY).
const SP_ROW = ['SP_AVG_FIXTURE', 'SP_AVG_DENSITY', 'SP_PER_PC_AREA'];
export const SP_DAY = ['SP_STR_K', 'SP_SALE_PSF', 'SP_TTL_STK_PSF', 'SP_GP_PSF', 'SP_SALE_AREA'];
// The owner's workbook columns T..BP: one band per measure, TD / 7-DAYS / 30-DAYS / MTD (sf_day_trend SPACE_SUM).
export const SP_SUM = ['SP_X_STK_Q', 'SP_X_STK_V', 'SP_X_FIX', 'SP_X_AREA', 'SP_X_GM_V', 'SP_X_GP_PSF', 'SP_X_SALE_V',
  'SP_X_SALE_PSF', 'SP_X_PA_SALE_V', 'SP_X_SALE_Q', 'SP_X_PA_SALE_Q', 'SP_X_STK_PSF', 'SP_X_STR'];
const SP_ALL = [...SP_ROW, ...SP_SUM, ...SP_DAY];
const isSpace = m => SP_ALL.includes(m);
// A report saved before each SPACE column had its own pick carries SPACE_MST (the three per-row
// columns) / SPACE_DAY (the five day columns): read as the columns' own keys.
export const expandSpace = (ms) => [...new Set((ms || []).flatMap(m => (m === 'SPACE_MST' ? SP_ROW : m === 'SPACE_DAY' ? SP_DAY : [m])))];
export const SPACE_NOTE = 'AVG FIXTURE = the number below (default 22); with ST_CD in Group by, each store\'s own AVG_AREA_PER_FIX from the store master (the number only where the master has none). AVG DENSITY = CO density master (BUDGET_AVG_DENST_CO_DENST) by MAJ_CAT - Group by needs MAJ_CAT. '
  + 'PER PC AREA = IFERROR(AVG FIXTURE / AVG DENSITY, 0). These three sit once per row, after the Group by columns. '
  + 'Day wise, at the start of every day block (TOTAL STOCK = the picked stock tags added up): SALE_AREA = (SALE-Q + TOTAL STOCK Q) x PER PC AREA; '
  + 'SALE_PSF / GP_PSF / TTL_STK_PSF = SALE-V / GM-V / TOTAL STOCK V / SALE_AREA (0 without area); '
  + 'STR_K = 0 when TOTAL STOCK V <= 0, K when SALE-V <= 0, else TOTAL STOCK V / (SALE-V - GM-V). '
  + 'Summary (TD / 7-DAYS / 30-DAYS / MTD, after PER PC AREA): stock, area = average of the days above 0; GM, sale = sum; '
  + 'PSF = sum / sum of area; PER-AVG = sum / days with area; AVG-FIX-PER-PC = 30-day avg stock qty / AVG DENSITY; '
  + 'STR = avg stock V / ((sum sale V - sum GM) / days with area), K when no day sold, the TD value when no day has area (no density).';
export const spaceGroups = (month) => ({
  'Once per row': SP_ROW,
  ...(month ? {} : { 'Summary (TD / 7-DAYS / 30-DAYS / MTD)': SP_SUM, 'Day wise (each day block)': SP_DAY }),
});
export { isSpace, SP_ALL, SP_ROW };
