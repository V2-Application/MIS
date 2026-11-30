'use strict';
/* ============================================================================
   akash/autoSaleNewTrf.js — Auto Sale New : the Transfer In columns
   ----------------------------------------------------------------------------
   The 18 columns of the user's spec (Book1322.xlsx, 24-Oct-2026), worked with
   the Monthly Transfer In algorithm (ml-engine/app/algorithms/transfer_in_month.py,
   the ST TRF-IN sheet) on the run's OWN auto sale. Nothing is read from or written
   to the monthly tables (MTF_IN_PLAN); there is no Purchase Plan.

   Inputs (all raw units — the monthly tables are in thousands):
     sale       base month (the as-of month) = the remaining days, FINAL_Q - MTD_Q;
                a later month = FINAL_Q; past the run's last month = 0
     OP STOCK   base month = the Store Stock page's TOTAL of the date picked in
                Configuration -> Opening stock (rebuilt here, openStockSql); no date
                picked = the as-of 0001 stock (STK_0001_Q). Later months chain from
                the month before's BGT CL STOCK.
     display    AKS_SILVER.SLV_MTF_REVISED_DISP_QTY, next month (thousands -> x 1000)
     cover days AKS_SILVER.SLV_MTF_STORE_COVER_DAYS_LONG (NULL -> 30, 0 -> 60)
     store      AKS_SILVER.SLV_TRF_STORE_MASTER (OP_DATE, STATUS)
     NT ACT QTY / BGT NT ACT: the spec's "set value default 0".

   The months run in order, ONE STATEMENT PER MONTH: month i UPDATEs its rows from
   month i-1's stored BGT_CL_STOCK (a single statement chaining every month re-expands
   each month inside the next and did not finish). Inside a statement the steps are
   Snowflake lateral column aliases, renamed X_<name> (see lateral()).
   ============================================================================ */

/* the monthly engine's Transfer In constants (TRF_DEFAULTS), fixed */
const X = Object.freeze({
  coverDayDefault: 60,        // the store's cover slot is 0
  coverDayMissing: 30,        // no cover row
  coverMonthDays: 30,         // month length in the cover terms
  fullCoverMonth: 12,         // DEC + W / PW: cover sale = the whole CM+1 sale
  fullCoverSsns: ['W', 'PW'],
  dcMbqMonth: 9,              // SEP: DC MBQ = CM+2 sale x 15 / 30
  dcMbqFactor: 15 / 30,
  dcMbqZeroStatus: 'UPC',     // DC MBQ = 0 for this store STATUS
  opExcessMonth: 12,          // DEC, SEG APP, SSN S: opening = last closing - last excess
  opExcessSegs: ['APP'],
  opExcessSsns: ['S'],
});

/* the spec's 18 columns, in its order (Book1322.xlsx A..R) */
const TRF_COLS = [
  { n: 'BGT_DISP_CL', t: 'NUMBER(18,4)' }, { n: 'CM1_DAYS', t: 'NUMBER(18,4)' }, { n: 'CM2_DAYS', t: 'NUMBER(18,4)' },
  { n: 'COVER_SALE_QTY', t: 'NUMBER(18,4)' }, { n: 'MBQ', t: 'NUMBER(18,4)' }, { n: 'OP_STOCK', t: 'NUMBER(18,4)' },
  { n: 'NT_ACT_QTY', t: 'NUMBER(18,4)' }, { n: 'NET_BGT_CF', t: 'NUMBER(18,4)' }, { n: 'CM_SALE', t: 'NUMBER(18,4)' },
  { n: 'CM1_SALE', t: 'NUMBER(18,4)' }, { n: 'CM2_SALE', t: 'NUMBER(18,4)' }, { n: 'TRF_IN_QTY', t: 'NUMBER(18,4)' },
  { n: 'DC_MBQ', t: 'NUMBER(18,4)' }, { n: 'BGT_CL_STOCK', t: 'NUMBER(18,4)' }, { n: 'BGT_NT_ACT', t: 'NUMBER(18,4)' },
  { n: 'NET_CL_STOCK', t: 'NUMBER(18,4)' }, { n: 'EXCESS', t: 'NUMBER(18,4)' }, { n: 'SHORT', t: 'NUMBER(18,4)' },
];

const MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const pad = n => String(n).padStart(2, '0');
const ymd = d => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const mAdd = (d, n) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1));
const mEnd = d => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0));
const parseLabel = s => {
  const m = /^([A-Z]{3})-(\d{4})$/.exec(String(s || '').toUpperCase());
  return m ? new Date(Date.UTC(Number(m[2]), MON.indexOf(m[1]), 1)) : null;
};
const lit = v => (Number.isFinite(Number(v)) ? String(Number(v)) : '0');
const inList = arr => arr.map(s => `'${String(s).replace(/'/g, "''")}'`).join(', ');

/** The run's months, oldest first: { d, date, cal, n1, n2 (the next calendar months), prev }. */
function runMonths(months) {
  const ds = months.map(parseLabel).filter(Boolean).sort((a, b) => a - b);
  return ds.map((d, i) => ({ d, date: ymd(d), cal: d.getUTCMonth() + 1,
    n1: ymd(mAdd(d, 1)), n2: ymd(mAdd(d, 2)), prev: i > 0 ? ymd(ds[i - 1]) : null }));
}

/** [name, expr] steps as a SELECT list; each step may use the ones before it (lateral aliases). Every
    step is aliased X_<name> and a bare name in a later expression is rewritten to it - the joined rows
    carry the same column names, and an unqualified name would resolve to the table's column. */
function lateral(steps) {
  const re = new RegExp(`(?<![.\\w])(${steps.map(([n]) => n).join('|')})(?!\\w)`, 'g');
  return steps.map(([n, e]) => `${String(e).replace(re, 'X_$1')} AS X_${n}`).join(',\n      ');
}

/** Transfer In for run month `i`: one UPDATE of that month's rows (ST TRF-IN sheet rows 6-27). */
/* `grid` (Auto Sale Sub-Grid): GRID_VALUE is one more key, and T.disp is the grid's display table
   (SLV_MTF_REV_DISP_QTY_<LEVEL>, SUB_VALUE = the grid value) */
/* cmSaleNext (19-Nov-2026, Auto Sale Plan (Ajay) only): the column CM_SALE reads on a month after the
   base month; default FINAL_Q keeps Auto Sale / Sub-Grid / Gen-Art as they were. Ajay passes SALE_Q_RXL_CAP
   (AUTO-SALE QTY (TTL)). */
function trfStepSql({ runId, months, i, T, opStk = false, grid = false, cmSaleNext = 'FINAL_Q' }) {
  const c = runMonths(months)[i];
  const rid = Number(runId);
  const m1 = new Date(`${c.n1}T00:00:00Z`);
  const e1 = ymd(mEnd(m1));
  const dm1 = mEnd(m1).getUTCDate();
  const cmd = lit(X.coverMonthDays);
  const gj = a => (grid ? ` AND ${a}.GRID_VALUE = o.GRID_VALUE` : '');
  const nb = (a, d) => `LEFT JOIN ${T.out} ${a} ON ${a}.RUN_ID = o.RUN_ID AND ${a}.ST_CD = o.ST_CD AND ${a}.MAJ_CAT = o.MAJ_CAT${gj(a)} AND ${a}.MONTH_DATE = '${d}'::DATE`;
  const weighted = `IFF(DV = 0, 0, CM1_SALE / DV * CM1_DAYS) + CM2_SALE / ${cmd} * CM2_DAYS`;
  const cover = c.cal === X.fullCoverMonth ? `IFF(o.ALGO_SSN IN (${inList(X.fullCoverSsns)}), CM1_SALE, ${weighted})` : weighted;
  const op = i === 0
    ? (opStk ? 'COALESCE(os.Q, 0)' : 'COALESCE(o.STK_0001_Q, 0)')
    : c.cal === X.opExcessMonth
      ? `IFF(UPPER(o.SEG) IN (${inList(X.opExcessSegs)}) AND o.ALGO_SSN IN (${inList(X.opExcessSsns)}),
             GREATEST(COALESCE(pv.BGT_CL_STOCK, 0) - COALESCE(pv.EXCESS, 0), 0), COALESCE(pv.BGT_CL_STOCK, 0))`
      : 'COALESCE(pv.BGT_CL_STOCK, 0)';
  const dcm = c.cal === X.dcMbqMonth ? `GREATEST(CM2_SALE * ${lit(X.dcMbqFactor)}, 0)` : 'GREATEST(CM1_SALE - COVER_SALE_QTY, 0)';
  const steps = [
    ['BGT_DISP_CL', 'COALESCE(ds.DQ, 0) * 1000'],                                      // next month's revised display
    ['COVER_DAY', `IFF(cv.CD IS NULL, ${lit(X.coverDayMissing)}, IFF(cv.CD = 0, ${lit(X.coverDayDefault)}, cv.CD))`],
    ['CW', `IFF(sm.OP_DATE IS NULL, ${dm1}, DATEDIFF(DAY, sm.OP_DATE, '${e1}'::DATE) + 1)`],
    ['CM1_DAYS', 'GREATEST(LEAST(CW, COVER_DAY), 0)'],
    ['CM2_DAYS', 'IFF(CM1_DAYS > 0, GREATEST(COVER_DAY - CM1_DAYS, 0), 0)'],
    ['CM1_SALE', 'COALESCE(n1.SALE_Q_RXL_CAP, 0)'],                                     // next months' SALE-Q RXL CAP (user, 29-Oct-2026)
    ['CM2_SALE', 'COALESCE(n2.SALE_Q_RXL_CAP, 0)'],
    ['DV', `IFF(sm.OP_DATE IS NOT NULL AND DATE_TRUNC('MONTH', sm.OP_DATE) = '${c.n1}'::DATE,
          DATEDIFF(DAY, sm.OP_DATE, '${e1}'::DATE) + 1, ${cmd})`],                       // a store opening in CM+1
    ['COVER_SALE_QTY', cover],
    ['MBQ', 'COVER_SALE_QTY + BGT_DISP_CL'],
    ['OP_STOCK', op],
    ['NT_ACT_QTY', '0'],                                                                 // spec: default 0
    ['NET_BGT_CF', 'GREATEST(OP_STOCK - NT_ACT_QTY, 0)'],
    // base month: TTL REM SALE-Q, the remaining days only (user, 29-Oct-2026; was FINAL_Q - MTD_Q)
    ['CM_SALE', i === 0 ? 'GREATEST(COALESCE(o.TTL_REM_SALE_Q, 0), 0)' : `COALESCE(o.${cmSaleNext === 'SALE_Q_RXL_CAP' ? 'SALE_Q_RXL_CAP' : 'FINAL_Q'}, 0)`],
    ['TRF_IN_QTY', 'GREATEST(MBQ + CM_SALE - NET_BGT_CF, 0)'],
    ['DC_MBQ', `${dcm} * IFF(UPPER(COALESCE(sm.STATUS, '')) = '${X.dcMbqZeroStatus}', 0, 1)`],
    ['BGT_CL_STOCK', 'GREATEST(TRF_IN_QTY + NET_BGT_CF - CM_SALE, 0)'],
    ['BGT_NT_ACT', '0'],                                                                 // spec: default 0
    ['NET_CL_STOCK', 'GREATEST(BGT_CL_STOCK - BGT_NT_ACT, 0)'],
    ['EXCESS', 'GREATEST(NET_CL_STOCK - MBQ, 0)'],
    ['SHORT', 'GREATEST(MBQ - NET_CL_STOCK, 0)'],
  ];
  return `UPDATE ${T.out} m
   SET ${TRF_COLS.map(x => `"${x.n}" = u.X_${x.n}`).join(', ')}
  FROM (
    SELECT o.ST_CD, o.MAJ_CAT,${grid ? ' o.GRID_VALUE,' : ''}
      ${lateral(steps)}
    FROM ${T.out} o
    ${nb('n1', c.n1)}
    ${nb('n2', c.n2)}
    ${i === 0 ? '' : nb('pv', c.prev)}
    ${i === 0 && opStk ? `LEFT JOIN ${T.opstk} os ON os.RUN_ID = o.RUN_ID AND os.ST_CD = o.ST_CD AND os.MAJ_CAT = UPPER(TRIM(o.MAJ_CAT))${grid ? ' AND os.GRID_VALUE = o.GRID_VALUE' : ''}` : ''}
    LEFT JOIN ${T.store} sm ON sm.ST_CD = o.ST_CD
    LEFT JOIN (SELECT ST_CD, MAJ_CAT,${grid ? " COALESCE(NULLIF(UPPER(TRIM(SUB_VALUE)), ''), 'NA') AS GRID_VALUE," : ''} MAX(REV_DISP_QTY) AS DQ FROM ${T.disp}
               WHERE MONTH_DATE = '${c.n1}'::DATE GROUP BY ${grid ? '1, 2, 3' : 'ST_CD, MAJ_CAT'}) ds ON ds.ST_CD = o.ST_CD AND ds.MAJ_CAT = o.MAJ_CAT${gj('ds')}
    LEFT JOIN (SELECT ST_CD, MAX(COVER_DAYS) AS CD FROM ${T.cover}
               WHERE MONTH_DATE = '${c.date}'::DATE GROUP BY ST_CD) cv ON cv.ST_CD = o.ST_CD
    WHERE o.RUN_ID = ${rid} AND o.MONTH_DATE = '${c.date}'::DATE
  ) u
 WHERE m.RUN_ID = ${rid} AND m.MONTH_DATE = '${c.date}'::DATE AND m.ST_CD = u.ST_CD AND m.MAJ_CAT = u.MAJ_CAT${grid ? ' AND m.GRID_VALUE = u.GRID_VALUE' : ''}`;
}

/* ── OP STOCK of the base month: the Store Stock page's TOTAL of one date, Store x MAJ_CAT ──────────
   The page's report (storeStockLoc.js) with its rules - each location's latest load on or before the
   date (BRONZE.DAY_WISE_ST_VAR_STOCK), STORE-type stores, not IN-ACT, no NT / MKT segment, its 37 article
   types - summed over the TOTAL locations. Rebuilt from the feed: the page's saved table keeps the top
   50,000 rows only. MAJ_CAT = the page's own: product master snapshot, else the feed (OPEN_STK_MAJCAT).
   Checked 23-Oct-2026: total 4,29,71,881 = the page's TOTAL exactly; 27,64,498 of it is on categories
   Auto Sale does not plan (winter LW_ / MW_ names without the L_ / M_ prefix, hair accessories ...). */
// 03-Nov-2026: 0008, 0009, LQB_TRANSIT dropped (the 23-Oct check above predates this).
const OPEN_STK_LOCS = ['0001', '0002', '0004', '0005', '0006', '0017', '0099',
  'DH24_PRD', 'DW01_PRD', 'F_HUBPRD', 'G_HUBPRD'];   // = storeStockLoc.js IN_TOTAL
const OPEN_STK_ART_TYPES = ['1110', '1111', '1112', '1113', '1114', '1115', '1116', '1120', '1121', '1122', '1123', '1124',
  '1125', '1130', '1131', '1132', '1133', '1134', '1135', '1210', '1211', '1212', '1213', '1215', '1220', '1230', '1231',
  '1232', '1233', '1240', '1241', '1242', '1243', '1250', '1251', '1260', '1264', '1265'];   // 1233 (user, 12-Nov-2026): = Store Stock; its NT carry bags are dropped by the NT / MKT rule
/* MAJ_CAT (user, 17-Nov-2026): the Store Stock page's category - the product master snapshot it reads
   (stockLocRouter PROD_TBL), else the feed's own. Was SAP's V_AKS_ART_MAJCAT first, which keeps retired
   categories apart (IBW_SHRN_B_SUIT, IBW_WLN_B_SUIT, IBW_FLC_B_SUIT: merged into IBW_B_SUIT in the master).
   Auto Sale has no rows for those (SLV_DIM_PRODUCT), so their stock was dropped: on 16-Nov, 2,46,694 pcs of
   IBW suits (Auto PR showed 111K against Store Stock's 3,58,152) and 16,07,671 pcs across 291 categories. */
const PROD_TBL = 'V2RETAIL.AKS_SILVER.SLV_PRODUCT_MASTER_SNAP';   // = stockLocRouter.js PROD_TBL
const OPEN_STK_MAJCAT = 'COALESCE(pv.MAJOR_CATEGORY_DESCRIPTION, f.MAJ_CAT)';
/* `gvCol` (Auto Sale Sub-Grid): one more output column GRID_VALUE = that product master column */
/* locs (20-Nov-2026): the KPI locations summed - default the Store Stock TOTAL set; Ajay grid STOCK QTY = 0001 / 0006 / 0017 */
function openStockSql(date, gvCol = null, locs = OPEN_STK_LOCS) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) throw new Error(`Opening stock date "${date}" is not YYYY-MM-DD.`);
  return `WITH p AS (
 SELECT ST_CD, KPI, MAX(DT) DT FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_STOCK
 WHERE DT <= DATE '${date}' AND KPI IN (${inList(locs)}) GROUP BY 1, 2),
pt AS (SELECT TRIM(ST_CD) ST_CD, TRIM(NVL(ST_TYP, '')) ST_TYP FROM V2RETAIL.AKS_SILVER.SLV_MIS_STORE_MASTER
       QUALIFY ROW_NUMBER() OVER (PARTITION BY TRIM(ST_CD) ORDER BY UPDATED_AT DESC NULLS LAST) = 1),
pv AS (SELECT TRY_TO_NUMBER(ARTICLE_NUMBER) AN, ARTICLE_TYPE, SEGMENT, MAJOR_CATEGORY_DESCRIPTION${gvCol ? `, ${gvCol} AS GV` : ''} FROM ${PROD_TBL}
       QUALIFY ROW_NUMBER() OVER (PARTITION BY TRY_TO_NUMBER(ARTICLE_NUMBER) ORDER BY ARTICLE_CREATION_DATE DESC NULLS LAST) = 1)
SELECT TRIM(f.ST_CD) AS ST_CD, UPPER(TRIM(${OPEN_STK_MAJCAT})) AS MAJ_CAT,${gvCol ? " COALESCE(NULLIF(UPPER(TRIM(pv.GV)), ''), 'NA') AS GRID_VALUE," : ''} SUM(f.STOCK_Q) AS Q
FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_STOCK f
JOIN p ON p.ST_CD = f.ST_CD AND p.KPI = f.KPI AND p.DT = f.DT
LEFT JOIN V2RETAIL.AKS_SILVER.SLV_MIS_STORE_MASTER sm ON TRIM(sm.ST_CD) = TRIM(f.ST_CD)
LEFT JOIN pt ON pt.ST_CD = TRIM(f.ST_CD)
LEFT JOIN pv ON pv.AN = f.ARTICLE_NUMBER
WHERE UPPER(TRIM(TO_VARCHAR(pv.ARTICLE_TYPE))) IN (${inList(OPEN_STK_ART_TYPES)})
  AND (UPPER(TRIM(TO_VARCHAR(sm.ST_STAT))) <> 'IN-ACT' OR sm.ST_STAT IS NULL)
  AND UPPER(TRIM(TO_VARCHAR(IFF(pt.ST_CD IS NULL, 'UNMAPPED', NULLIF(pt.ST_TYP, ''))))) = 'STORE'
  AND (UPPER(TRIM(TO_VARCHAR(COALESCE(pv.SEGMENT, f.SEG)))) NOT IN ('NT', 'MKT') OR COALESCE(pv.SEGMENT, f.SEG) IS NULL)
GROUP BY 1, 2${gvCol ? ', 3' : ''}`;
}
/* AKS_GOLD.AUTO_SALE_NEW_OPSTK: a run's rebuilt opening stock (RUN_ID x ST_CD x MAJ_CAT), kept and pruned
   with the run so OP STOCK can be checked afterwards */
const OPSTK_COLS = [{ n: 'RUN_ID', t: 'NUMBER' }, { n: 'STOCK_DATE', t: 'DATE' }, { n: 'ST_CD', t: 'VARCHAR(20)' },
  { n: 'MAJ_CAT', t: 'VARCHAR(100)' }, { n: 'Q', t: 'NUMBER(18,4)' }];

module.exports = { TRF_COLS, trfStepSql, openStockSql, OPSTK_COLS, OPEN_STK_LOCS };
