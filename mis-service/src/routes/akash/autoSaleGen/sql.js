'use strict';
/* ============================================================================
   autoSaleGen/sql.js — Auto Sale Gen as set-based Snowflake SQL
   ----------------------------------------------------------------------------
   buildSql() returns the statement list for ONE connection (sf.batch): temp
   tables for the inputs, then one INSERT into the O2 diagnostic table that
   carries every BRD 5B step, then the O1 plan rows unpivoted from it.
   Every step is the SQL twin of the same-named step in calc.js; keep the two
   side by side when changing either (scripts/asg_parity.js checks them).

   SOURCES (spec §5)
     sales     V2RETAIL.BRONZE.DAY_WISE_ST_VAR_SALE   (APP + GM, store x variant x day)
     stock     V2RETAIL.BRONZE.DAY_WISE_ST_VAR_STOCK  (newest snapshot within 7 days of RD)
     generic article (MIS master)  V2RETAIL.SILVER.VW_PRODUCT_MASTER -> GEN_ART x COLOR,
               MRP, description, MAJ_CAT through SLV_MAJ_CAT_ALIAS
     product (planning master)     AKS_SILVER.SLV_DIM_PRODUCT -> SEG, DIV, SUB_DIV, SSN,
               ACC_DENSITY, DENSITY_7FT by MAJ_CAT (user, 21-Oct-2026)
     store     AKS_SILVER.VW_DIM_STORE_PLANNING; NEW-2 = opened within new2Days of RD
     budget    AKS_GOLD.GLD_MONTH_PLAN_RESULT, the session resolveBudget() picked per month
     display   AKS_SILVER.SLV_STORE_MONTH_DISP.DISP_QTY
     growth    LW VS REM from AKS_SILVER.SLV_DAY_WISE_CONTRIBUTION (as Auto Sale New)
   No system date anywhere: every date derives from the run date.
   ========================================================================== */

const { monthsFrom, defaultBlocks } = require('./calc');

const DB = 'V2RETAIL';
const T = Object.freeze({
  SALE: `${DB}.BRONZE.DAY_WISE_ST_VAR_SALE`,
  STK: `${DB}.BRONZE.DAY_WISE_ST_VAR_STOCK`,
  PM: `${DB}.SILVER.VW_PRODUCT_MASTER`,
  ALIAS: `${DB}.AKS_SILVER.SLV_MAJ_CAT_ALIAS`,
  DIMP: `${DB}.AKS_SILVER.SLV_DIM_PRODUCT`,
  STORE: `${DB}.AKS_SILVER.VW_DIM_STORE_PLANNING`,
  DISP: `${DB}.AKS_SILVER.SLV_STORE_MONTH_DISP`,
  DWC: `${DB}.AKS_SILVER.SLV_DAY_WISE_CONTRIBUTION`,
  MPR: `${DB}.AKS_GOLD.GLD_MONTH_PLAN_RESULT`,
  PLAN: `${DB}.AKS_GOLD.AUTO_SALE_GEN_PLAN`,
  DIAG: `${DB}.AKS_GOLD.AUTO_SALE_GEN_DIAG`,
});

/* T6 store-stock locations = TOTAL_STORE_STOCK (03-Nov-2026). There is no STO tag.
   0008, 0009, LQB_TRANSIT dropped: their STK_ columns stay in AUTO_SALE_GEN_DIAG and read NULL on new
   runs. 0017, 0099, F_HUBPRD, G_HUBPRD added - autoSaleGen.js ensure() ADDs any missing STK_ column,
   so a tag added here needs no manual ALTER. 0099 needs no store filter: ASG_KEY joins the store master. */
const STK_TAGS = ['0001', '0002', '0004', '0005', '0006', '0017', '0099', 'DH24_PRD', 'DW01_PRD', 'F_HUBPRD', 'G_HUBPRD'];
const WIN = ['LW', 'LTLW', 'MTD', 'L30', 'LM'];
const M = [0, 1, 2, 3, 4, 5];
const K = [1, 2, 3, 4, 5];

const esc = s => String(s).replace(/\\/g, '\\\\').replace(/'/g, "''");
const n = v => { const x = Number(v); if (!Number.isFinite(x)) throw new Error(`non-numeric parameter: ${v}`); return String(x); };
const pad = x => String(x).padStart(2, '0');
const ymd = d => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const parse = s => new Date(`${s}T00:00:00Z`);
const addD = (s, k) => ymd(new Date(parse(s).getTime() + k * 86400000));

/** The five default sales windows (BRD section 3), From / To only. */
function windows(rd) {
  const b = defaultBlocks(rd);
  return Object.fromEntries(Object.entries(b).map(([k, v]) => [k, { frm: v.frm, to: v.to }]));
}

/* ── column sets (shared with the route's ensureTables and db-scripts/507) ── */
const DIAG_COLS = [
  ['RUN_ID', 'NUMBER'], ['RUN_DATE', 'DATE'], ['ST_CD', 'VARCHAR(20)'], ['GEN_ART_NUMBER', 'NUMBER(38,0)'],
  ['COLOR', 'VARCHAR(35)'], ['GEN_ART_DESC', 'VARCHAR(300)'], ['MRP', 'FLOAT'], ['SEG', 'VARCHAR(50)'],
  ['DIV', 'VARCHAR(50)'], ['SUB_DIV', 'VARCHAR(50)'], ['MAJ_CAT', 'VARCHAR(100)'], ['SSN', 'VARCHAR(10)'],
  ['STATUS', 'VARCHAR(10)'], ['OP_DATE', 'DATE'], ['APF', 'FLOAT'], ['ACC_DEN', 'FLOAT'], ['AVG_DEN', 'FLOAT'],
  ['D_DAYS', 'NUMBER'], ['E_DAYS', 'NUMBER'], ['F_DAYS', 'NUMBER'], ['G_DAYS', 'NUMBER'], ['H_DAYS', 'NUMBER'],
  ...WIN.flatMap(w => [[`${w}_Q`, 'FLOAT'], [`${w}_V`, 'FLOAT'], [`${w}_GM`, 'FLOAT'], [`${w}_PD_Q`, 'FLOAT'], [`${w}_PD_V`, 'FLOAT']]),
  ['REV_LW', 'FLOAT'], ['REV_MTD', 'FLOAT'], ['REV_L30', 'FLOAT'], ['REV_LM', 'FLOAT'],
  ['GROWTH', 'FLOAT'], ['FD', 'FLOAT'], ['FE', 'FLOAT'],
  ...M.map(m => [`B${m}`, 'FLOAT']), ...M.map(m => [`DQ${m}`, 'FLOAT']),
  ...K.map(k => [`IDX${k}`, 'FLOAT']), ...M.map(m => [`LISTED${m}`, 'NUMBER(1,0)']),
  ...K.map(k => [`FWD${k}`, 'FLOAT']), ...M.map(m => [`FINAL${m}`, 'FLOAT']),
  ...M.map(m => [`GATE${m}`, 'NUMBER(1,0)']), ['REM_QTY', 'FLOAT'],
  ...M.map(m => [`QTY${m}`, 'FLOAT']), ...M.map(m => [`DISP${m}`, 'FLOAT']),
  ['STOCK_DATE', 'DATE'], ...STK_TAGS.map(t => [`STK_${t}`, 'FLOAT']), ['STK_Q', 'FLOAT'], ['STK_V_0001', 'FLOAT'],
  ['STK_DENSITY', 'FLOAT'], ['AREA', 'FLOAT'],
  ...WIN.flatMap(w => [[`${w}_ASP`, 'FLOAT'], [`${w}_COVER`, 'FLOAT'], [`${w}_PROD`, 'FLOAT'], [`${w}_ST_SEG_PROD`, 'FLOAT'], [`${w}_PROD_IDX`, 'FLOAT']]),
];
const PLAN_COLS = [
  ['RUN_ID', 'NUMBER'], ['RUN_DATE', 'DATE'], ['ST_CD', 'VARCHAR(20)'], ['GEN_ART_NUMBER', 'NUMBER(38,0)'],
  ['COLOR', 'VARCHAR(35)'], ['GEN_ART_DESC', 'VARCHAR(300)'], ['MRP', 'FLOAT'], ['SEG', 'VARCHAR(50)'],
  ['DIV', 'VARCHAR(50)'], ['SUB_DIV', 'VARCHAR(50)'], ['MAJ_CAT', 'VARCHAR(100)'], ['SSN', 'VARCHAR(10)'],
  ['STATUS', 'VARCHAR(10)'], ['MONTH_NO', 'NUMBER(2,0)'], ['MONTH_YEAR', 'VARCHAR(20)'],
  ['LISTED_FLAG', 'NUMBER(1,0)'], ['BASE_RATE', 'FLOAT'], ['FINAL_RATE', 'FLOAT'], ['AUTO_SALE_QTY', 'FLOAT'],
  ['AUTO_SALE_REM_QTY', 'FLOAT'], ['DISP_QTY', 'FLOAT'], ['MAJ_DISP_QTY', 'FLOAT'], ['STORE_STK_QTY', 'FLOAT'],
];

/* ── formula fragments: one per calc.js step ── */
/** 5.3 revRate */
function revSql(w, P) {
  const r = `${w}_PD_Q`, v = `${w}_V`, gm = `${w}_GM`;
  const thr = n(P.gmThreshold);
  const numr = P.negGmWindows.includes(w) ? `IFF(${gm} < 0, ${v} * ${n(P.negGmFactor)}, ${v})` : v;
  return `IFF(${v} <= 0 OR DIV0(${gm}, ${v}) >= ${thr}, GREATEST(${r}, 0),
      GREATEST(${r} * GREATEST(${n(P.minScale)}, DIV0(${numr}, (${v} - ${gm}) / (1 - ${thr}))), 0))`;
}
/** 5.4 baseRate */
function fdSql(P) {
  const g = P.allowDegrowth ? 'COALESCE(GROWTH, 1)' : 'GREATEST(1, COALESCE(GROWTH, 1))';
  return `GREATEST(REV_LW * IFF(STATUS = 'NEW-2', ${n(P.new2Factor)}, 1) * ${g},
      IFF(REV_LW = 0, ${n(P.l30Fallback)} * REV_L30, 0), 0)`;
}
/** 5.6 budgetIndex */
const idxSql = (k, P) => `LEAST(CASE WHEN B${k} > 0 AND NOT B${k - 1} > 0 THEN ${n(P.idxStart)}
      WHEN B${k - 1} > 0 AND NOT B${k} > 0 THEN 0
      WHEN B${k - 1} > 0 AND B${k} > 0 THEN DIV0(B${k}, B${k - 1}) ELSE 0 END, ${n(P.idxCap)})`;
/** 5.7 isListed (non-GM: budget > 0, spec D7) */
const listedSql = m => `IFF(IS_GM, IFF(DQ${m} > 0, 1, 0), IFF(B${m} > 0, 1, 0))`;
/** 5.9 gate */
const gateSql = m => `IFF(STATUS = 'UPC', 0, IFF(DQ${m} > 0, 1, IFF(IS_GM, 0, 1)))`;
const capSql = c => `IFF(IS_GM, ${n(c.GM)}, ${n(c.OTHER)})`;

/**
 * @param {{runId:number, rd:string, months:Array, bgt:Object, P:Object, blocks?:Object}} a
 *   blocks: parseBlocks() output; omitted = the BRD default windows
 * @returns {string[]} statements for sf.batch, in order, on one connection
 */
function buildSql({ runId, rd, months, bgt, P, blocks }) {
  const RD = `'${rd}'::DATE`;
  const W = blocks || defaultBlocks(rd, P);
  const scanFrom = WIN.map(w => W[w].frm).sort()[0];
  const scanTo = WIN.map(w => W[w].to).sort().slice(-1)[0];
  const sumWin = (w, col) => `SUM(IFF(DT BETWEEN '${W[w].frm}' AND '${W[w].to}', ${col}, 0))`;
  const segs = P.gmSegs.map(s => `'${esc(s)}'`).join(', ');
  const tags = STK_TAGS.map(t => `'${t}'`).join(', ');
  const label = months.map(m => `'${m.label}'`).join(', ');

  const st = [];

  /* generic article — MIS product master, grouped to GEN_ART x COLOR */
  st.push(`CREATE OR REPLACE TEMPORARY TABLE ASG_ART AS
    SELECT TRY_TO_NUMBER(v.GEN_ARTICLE_NUMBER) AS GEN_ART_NUMBER,
           NVL(NULLIF(TRIM(v.COLOR), ''), 'NA') AS COLOR,
           MAX(TRY_TO_DOUBLE(TO_VARCHAR(v.MRP))) AS MRP,
           MAX(NULLIF(TRIM(v.GEN_ARTICLE_DESC), '')) AS GEN_ART_DESC,
           MAX(COALESCE(al.MAJ_CAT, TRIM(v.MAJOR_CATEGORY_DESCRIPTION))) AS MAJ_CAT
    FROM ${T.PM} v
    LEFT JOIN ${T.ALIAS} al ON al.SRC_MAJ_CAT = TRIM(v.MAJOR_CATEGORY_DESCRIPTION)
    WHERE TRY_TO_NUMBER(v.GEN_ARTICLE_NUMBER) IS NOT NULL
    GROUP BY 1, 2`);

  /* product — planning product master, one row per MAJ_CAT (as Auto Sale New picks it) */
  st.push(`CREATE OR REPLACE TEMPORARY TABLE ASG_PROD AS
    SELECT MAJ_CAT, SEG, "DIV" AS "DIV", SUB_DIV, SSN,
           TRY_TO_DOUBLE(TO_VARCHAR(ACC_DENSITY)) AS ACC_DEN, TRY_TO_DOUBLE(TO_VARCHAR(DENSITY_7FT)) AS AVG_DEN
    FROM ${T.DIMP}
    QUALIFY ROW_NUMBER() OVER (PARTITION BY MAJ_CAT ORDER BY SSN, SEG, "DIV", SUB_DIV, ACC_DENSITY, DENSITY_7FT) = 1`);

  /* T1..T5 — one scan of the variant sale fact */
  st.push(`CREATE OR REPLACE TEMPORARY TABLE ASG_SALE AS
    SELECT ST_CD, GEN_ART_NUMBER, COLOR,
           ${WIN.map(w => `${sumWin(w, 'SALE_Q')} AS ${w}_Q, ${sumWin(w, 'SALE_V')} AS ${w}_V, ${sumWin(w, 'GM_V')} AS ${w}_GM`).join(',\n           ')}
    FROM ${T.SALE}
    WHERE DT BETWEEN '${scanFrom}' AND '${scanTo}'
    GROUP BY ST_CD, GEN_ART_NUMBER, COLOR`);

  /* T6/T7 — stock by location on the newest snapshot within 7 days of RD */
  st.push(`CREATE OR REPLACE TEMPORARY TABLE ASG_STK AS
    WITH SD AS (SELECT MAX(DT) AS DT FROM ${T.STK} WHERE DT BETWEEN DATEADD(DAY, -7, ${RD}) AND ${RD})
    SELECT k.ST_CD, k.GEN_ART_NUMBER, k.COLOR, SD.DT AS STOCK_DATE,
           ${STK_TAGS.map(t => `SUM(IFF(k.KPI = '${t}', k.STOCK_Q, 0)) AS "STK_${t}"`).join(', ')},
           SUM(k.STOCK_Q) AS STK_SUM,
           SUM(IFF(k.KPI = '0001', k.STOCK_V, 0)) AS STK_V_0001
    FROM ${T.STK} k JOIN SD ON k.DT = SD.DT
    WHERE k.KPI IN (${tags})
    GROUP BY 1, 2, 3, 4`);

  /* M8 budget (store x MAJ_CAT value), per month from the session resolveBudget picked */
  const bgtWhere = months.filter(m => bgt[m.label]?.session)
    .map(m => `(SESSION_ID = '${esc(bgt[m.label].session)}' AND UPPER(MONTH_YEAR) = '${m.label}')`).join(' OR ') || 'FALSE';
  st.push(`CREATE OR REPLACE TEMPORARY TABLE ASG_BUD AS
    SELECT ST_CD, MAJ_CAT,
           ${months.map(m => (bgt[m.label]?.session
    ? `SUM(IFF(UPPER(MONTH_YEAR) = '${m.label}', WITH_STR_FINAL_V, 0)) AS B${m.i}`
    : `0 AS B${m.i}`)).join(', ')}
    FROM ${T.MPR} WHERE ${bgtWhere}
    GROUP BY ST_CD, MAJ_CAT`);

  /* M10 major-category display qty */
  st.push(`CREATE OR REPLACE TEMPORARY TABLE ASG_DSP AS
    SELECT ST_CD, MAJCAT AS MAJ_CAT,
           ${months.map(m => `MAX(IFF(UPPER(MONTH_YEAR) = '${m.label}', DISP_QTY, NULL)) AS DQ${m.i}`).join(', ')}
    FROM ${T.DISP} WHERE UPPER(MONTH_YEAR) IN (${label})
    GROUP BY ST_CD, MAJCAT`);

  /* M7 growth — LW VS REM: avg contri of the remaining days / of the LW days (Auto Sale New) */
  const eom = ymd(new Date(Date.UTC(parse(rd).getUTCFullYear(), parse(rd).getUTCMonth() + 1, 0)));
  st.push(`CREATE OR REPLACE TEMPORARY TABLE ASG_GR AS
    SELECT ST_CD, MAJ_CAT,
           DIV0(AVG(IFF(CAL_DATE > ${RD} AND CAL_DATE <= '${eom}'::DATE, SUBDIV_SSN_CONTRI, NULL)),
                AVG(IFF(CAL_DATE BETWEEN '${W.LW.frm}' AND ${RD}, SUBDIV_SSN_CONTRI, NULL))) AS GROWTH_RAW
    FROM ${T.DWC}
    WHERE CAL_DATE BETWEEN '${W.LW.frm}' AND '${eom}'::DATE
    GROUP BY ST_CD, MAJ_CAT`);

  /* row universe: any sale qty in a window (the Excel's rows), at an M1 store; keys with
     stock only join when includeStockOnly is on */
  const stockOnly = P.includeStockOnly
    ? `UNION
          SELECT ST_CD, GEN_ART_NUMBER, COLOR FROM ASG_STK WHERE STK_SUM <> 0` : '';
  st.push(`CREATE OR REPLACE TEMPORARY TABLE ASG_KEY AS
    SELECT u.ST_CD, u.GEN_ART_NUMBER, u.COLOR, a.MAJ_CAT, a.MRP, a.GEN_ART_DESC,
           p.MAJ_CAT IS NOT NULL AS IN_PROD
    FROM (SELECT ST_CD, GEN_ART_NUMBER, COLOR FROM ASG_SALE
           WHERE ${WIN.map(w => `${w}_Q <> 0`).join(' OR ')}
          ${stockOnly}) u
    JOIN ${T.STORE} s ON s.ST_CD = u.ST_CD
    LEFT JOIN ASG_ART a ON a.GEN_ART_NUMBER = u.GEN_ART_NUMBER AND a.COLOR = u.COLOR
    LEFT JOIN ASG_PROD p ON p.MAJ_CAT = a.MAJ_CAT`);

  /* O2 — every step, layered so each SELECT reads the one below */
  const OP = `COALESCE(s.OP_DATE::DATE, '1900-01-01'::DATE)`;
  const AGE = `DATEDIFF(DAY, ${OP}, ${RD})`;
  /* days from opening to a block's end — the divisors of calc.blockDivisors */
  const ageAt = d => `DATEDIFF(DAY, ${OP}, '${d}'::DATE)`;
  const stat = `CASE WHEN UPPER(s.STATUS) = 'UPC' THEN 'UPC'
        ${P.new2Days > 0 ? `WHEN s.OP_DATE::DATE > DATEADD(DAY, -${n(P.new2Days)}, ${RD}) THEN 'NEW-2'` : ''}
        ELSE COALESCE(NULLIF(UPPER(s.STATUS), ''), 'OLD') END`;
  const L0 = `SELECT ${runId} AS RUN_ID, ${RD} AS RUN_DATE, k.ST_CD, k.GEN_ART_NUMBER, k.COLOR, k.GEN_ART_DESC, k.MRP,
        p.SEG, p."DIV", p.SUB_DIV, k.MAJ_CAT, p.SSN, ${stat} AS STATUS, s.OP_DATE::DATE AS OP_DATE,
        COALESCE(TRY_TO_DOUBLE(TO_VARCHAR(s.APF)), ${n(P.defaultApf)}) AS APF,
        COALESCE(p.ACC_DEN, 0) AS ACC_DEN, COALESCE(p.AVG_DEN, 0) AS AVG_DEN,
        UPPER(p.SEG) IN (${segs}) AS IS_GM,
        GREATEST(${AGE}, 0) AS D_DAYS,
        LEAST(${W.MTD.days}, GREATEST(${ageAt(W.MTD.to)} + 1, 0)) AS E_DAYS,
        IFF(${ageAt(W.LW.to)} >= ${W.LW.days}, ${W.LW.days}, GREATEST(${ageAt(W.LW.to)} + 1, 0)) AS F_DAYS,
        LEAST(${W.L30.days}, GREATEST(${ageAt(W.L30.to)}, 0)) AS L30_DIV,
        GREATEST(DATEDIFF(DAY, GREATEST(${RD}, ${OP}), LAST_DAY(${RD})), 0) AS G_DAYS,
        ${WIN.map(w => `COALESCE(sa.${w}_Q, 0) AS ${w}_Q, COALESCE(sa.${w}_V, 0) AS ${w}_V, COALESCE(sa.${w}_GM, 0) AS ${w}_GM`).join(',\n        ')},
        COALESCE(gr.GROWTH_RAW, 1) AS GROWTH,
        ${M.map(m => `COALESCE(b.B${m}, 0) AS B${m}`).join(', ')},
        ${M.map(m => `COALESCE(d.DQ${m}, 0) AS DQ${m}`).join(', ')},
        sk.STOCK_DATE, ${STK_TAGS.map(t => `COALESCE(sk."STK_${t}", 0) AS "STK_${t}"`).join(', ')},
        GREATEST(COALESCE(sk.STK_SUM, 0), 0) AS STK_Q, COALESCE(sk.STK_V_0001, 0) AS STK_V_0001
      FROM ASG_KEY k
      JOIN ${T.STORE} s ON s.ST_CD = k.ST_CD
      JOIN ASG_PROD p ON p.MAJ_CAT = k.MAJ_CAT
      LEFT JOIN ASG_SALE sa ON sa.ST_CD = k.ST_CD AND sa.GEN_ART_NUMBER = k.GEN_ART_NUMBER AND sa.COLOR = k.COLOR
      LEFT JOIN ASG_STK sk ON sk.ST_CD = k.ST_CD AND sk.GEN_ART_NUMBER = k.GEN_ART_NUMBER AND sk.COLOR = k.COLOR
      LEFT JOIN ASG_BUD b ON b.ST_CD = k.ST_CD AND b.MAJ_CAT = k.MAJ_CAT
      LEFT JOIN ASG_DSP d ON d.ST_CD = k.ST_CD AND d.MAJ_CAT = k.MAJ_CAT
      LEFT JOIN ASG_GR gr ON gr.ST_CD = k.ST_CD AND gr.MAJ_CAT = k.MAJ_CAT
      WHERE UPPER(p.SEG) IN (${P.segments.map(x => `'${esc(x)}'`).join(', ')})`;

  const div = { LW: 'F_DAYS', LTLW: 'F_DAYS', MTD: 'E_DAYS', L30: 'L30_DIV', LM: n(P.lmDivisor) };
  /* 5.1 H, 5.2 per-day rates */
  const L1 = `SELECT L0.*, E_DAYS + G_DAYS AS H_DAYS,
        ${WIN.map(w => `DIV0(${w}_Q, ${div[w]}) AS ${w}_PD_Q, DIV0(${w}_V, ${div[w]}) AS ${w}_PD_V`).join(',\n        ')}
      FROM (${L0}) L0`;
  /* 5.3 REV, 5.6 index, 5.7 listed, 5.9 gate */
  const L2 = `SELECT L1.*,
        ${['LW', 'MTD', 'L30', 'LM'].map(w => `${revSql(w, P)} AS REV_${w}`).join(',\n        ')},
        ${K.map(k => `${idxSql(k, P)} AS IDX${k}`).join(',\n        ')},
        ${M.map(m => `${listedSql(m)} AS LISTED${m}`).join(', ')},
        ${M.map(m => `${gateSql(m)} AS GATE${m}`).join(', ')}
      FROM (${L1}) L1`;
  /* 5.4 FD */
  const L3 = `SELECT L2.*, ${fdSql(P)} AS FD FROM (${L2}) L2`;
  /* 5.5 FE, 5.8 forward chain (Snowflake reads the aliases left to right) */
  const L4 = `SELECT L3.*, DIV0(GREATEST(MTD_Q, 0) + FD * G_DAYS, H_DAYS) AS FE,
        GREATEST(FE * IDX1, FD, 0) * LISTED1 AS FWD1,
        ${[2, 3, 4, 5].map(k => `GREATEST(FWD${k - 1} * IDX${k}, 0) * LISTED${k} AS FWD${k}`).join(',\n        ')}
      FROM (${L3}) L3`;
  /* 5.8 caps, 5.9 qty, 5.10 display */
  const L5 = `SELECT L4.*,
        LEAST(GREATEST(REV_LW, REV_L30) * ${capSql(P.cap0)}, FD) AS FINAL0,
        ${K.map(k => `LEAST(GREATEST(REV_LW, REV_MTD) * ${capSql(P.capF)}, FWD${k}) AS FINAL${k}`).join(',\n        ')},
        FINAL0 * G_DAYS * GATE0 AS REM_QTY,
        GREATEST(MTD_Q, 0) + REM_QTY AS QTY0,
        ${K.map(k => `FINAL${k} * ${k === 5 && P.m5UsesRemDays ? 'G_DAYS' : months[k].days} * GATE${k} AS QTY${k}`).join(',\n        ')},
        ${M.map(m => `ACC_DEN * LISTED${m} AS DISP${m}`).join(', ')}
      FROM (${L4}) L4`;
  /* 5.11 diagnostics */
  const L6 = `SELECT L5.*, DIV0(STK_Q, AVG_DEN) AS STK_DENSITY, DIV0(STK_Q, AVG_DEN) * APF AS AREA,
        ${WIN.map(w => `DIV0(${w}_PD_V, ${w}_PD_Q) AS ${w}_ASP, DIV0(STK_Q, ${w}_PD_Q) AS ${w}_COVER,
        DIV0(${w}_PD_V, DIV0(STK_Q, AVG_DEN) * APF) AS ${w}_PROD,
        DIV0(SUM(${w}_PD_V) OVER (PARTITION BY ST_CD, SEG), SUM(DIV0(STK_Q, AVG_DEN) * APF) OVER (PARTITION BY ST_CD, SEG)) AS ${w}_ST_SEG_PROD,
        DIV0(${w}_PROD, GREATEST(${n(P.minProd)}, ${w}_ST_SEG_PROD)) AS ${w}_PROD_IDX`).join(',\n        ')}
      FROM (${L5}) L5`;

  const dcols = DIAG_COLS.map(c => `"${c[0]}"`).join(', ');
  st.push(`INSERT INTO ${T.DIAG} (${dcols})
    SELECT ${dcols} FROM (${L6})`);

  /* O1 — six plan rows per key */
  const pcols = PLAN_COLS.map(c => c[0]);
  st.push(`INSERT INTO ${T.PLAN} (${pcols.map(c => `"${c}"`).join(', ')})
    ${M.map(m => `SELECT RUN_ID, RUN_DATE, ST_CD, GEN_ART_NUMBER, COLOR, GEN_ART_DESC, MRP, SEG, "DIV", SUB_DIV, MAJ_CAT, SSN, STATUS,
           ${m}, '${months[m].label}', LISTED${m}, ${m === 0 ? 'FD' : `FWD${m}`}, FINAL${m}, QTY${m},
           ${m === 0 ? 'REM_QTY' : 'NULL'}, DISP${m}, DQ${m}, STK_Q
      FROM ${T.DIAG} WHERE RUN_ID = ${runId}`).join('\n    UNION ALL\n    ')}`);

  return st;
}

/** Drop the rows of runs that are neither approved, nor still computing, nor among
    the newest keepRuns finished ones. */
const pruneSql = ({ table, runTable, apprTable, runId, keepRuns }) => `DELETE FROM ${table} WHERE RUN_ID NOT IN (
    SELECT RUN_ID FROM ${apprTable}
    UNION SELECT RUN_ID FROM ${runTable} WHERE STATUS = 'RUNNING'
    UNION SELECT RUN_ID FROM (SELECT RUN_ID FROM ${runTable}
            WHERE (STATUS IN ('DONE', 'RUNNING') OR RUN_ID = ${Number(runId)}) AND RUN_ID NOT IN (SELECT RUN_ID FROM ${apprTable})
            ORDER BY RUN_ID DESC LIMIT ${Number(keepRuns)}))`;

/** The Live view; COPY GRANTS so a re-create on restart keeps downstream readers' access. */
const liveViewSql = (view, planTable, apprTable) => `CREATE OR REPLACE VIEW ${view}
    COPY GRANTS
    COMMENT = 'Auto Sale Gen Live: the APPROVED article-colour plan only - one run per MONTH_YEAR, named in AKS_OPS.AUTO_SALE_GEN_APPROVAL. A month nobody approved is absent. See routes/akash/autoSaleGen.js.'
    AS SELECT p.*, a.APPROVED_BY, a.APPROVED_AT
       FROM ${planTable} p JOIN ${apprTable} a ON a.RUN_ID = p.RUN_ID AND a.MONTH_YEAR = p.MONTH_YEAR`;

/** Counts for the run's WARNINGS (read after buildSql, same connection). */
const warnSql = () => `SELECT
    (SELECT COUNT(*) FROM ASG_KEY WHERE MAJ_CAT IS NULL) AS NO_ARTICLE,
    (SELECT COUNT(*) FROM ASG_KEY WHERE MAJ_CAT IS NOT NULL AND NOT IN_PROD) AS NO_PLANNING_MAJ_CAT,
    (SELECT COUNT(*) FROM ASG_STK WHERE STK_SUM < 0) AS NEG_STOCK,
    (SELECT TO_VARCHAR(MAX(STOCK_DATE), 'YYYY-MM-DD') FROM ASG_STK) AS STOCK_DATE`;

module.exports = { T, STK_TAGS, WIN, DIAG_COLS, PLAN_COLS, windows, monthsFrom, buildSql, warnSql, pruneSql, liveViewSql };
