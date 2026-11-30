'use strict';
/* ============================================================================
   akash/autoSaleGenClrTrf.js — Auto Sale Gen-Art Colour : the Transfer In columns (04-Nov-2026)
   ----------------------------------------------------------------------------
   Auto Sale's 18 Transfer In columns (autoSaleNewTrf.js — the Monthly Transfer In algorithm, the
   ST TRF-IN sheet) worked on the Gen-Art Colour run's OWN auto sale, store x gen-art x colour x
   month. Same constants, same steps, same order; only the inputs are this engine's:

     sale        base month (M0)  = AUTO_REM_Q (the remaining days; Auto Sale: TTL REM SALE-Q)
                 later month      = AUTO_Q_k   (Auto Sale: FINAL_Q)
                 CM+1 / CM+2      = AUTO_Q_(k+1) / AUTO_Q_(k+2); past the run's last month = 0
                                    (Auto Sale: the next months' SALE-Q RXL CAP — no RXL cap here)
     display     BGT DISP CL      = the NEXT month's DISP_Q (ACC_DEN x ACC% x LISTED, the row's own
                                    display); the run's last month keeps its own DISP_Q (no month after
                                    it). Auto Sale reads SLV_MTF_REVISED_DISP_QTY at store x MAJ_CAT —
                                    not this grain.
     OP STOCK    base month       = P.trfOpStock: 'total' OP_STK_Q (the Store Stock TOTAL locations,
                                    Auto Sale's opening-stock list, on the run's stock date) | 'ttl'
                                    STK_TTL_Q (this page's store-stock total) | '0001' STK_0001_Q;
                 later month      = the month before's BGT_CL_STOCK (DEC + APP + S: less its EXCESS)
     cover days  AKS_SILVER.SLV_MTF_STORE_COVER_DAYS_LONG (NULL -> 30, 0 -> 60)   } as Auto Sale
     store       AKS_SILVER.SLV_TRF_STORE_MASTER (OP_DATE, STATUS)                }
     season      SSN with HW / MW read as W (Auto Sale's ALGO_SSN)
     NT ACT QTY / BGT NT ACT: 0 (the spec's default)

   STORAGE: the plan is wide, so each column is per month — TRF_IN_QTY_0 .. TRF_IN_QTY_(n-1) beside
   AUTO_Q_k; the long view (Saved / Live) and Auto PR read them as TRF_IN_QTY etc. per month.
   ONE UPDATE PER MONTH, in order: month k reads month k-1's stored BGT_CL_STOCK_(k-1) off the same
   row (no self-join). The store-level terms (cover days, CM1 / CM2 days, DV) are one small FROM.
   ============================================================================ */

const { TRF_COLS: ASN_TRF_COLS } = require('./autoSaleNewTrf');

/* the monthly engine's Transfer In constants (autoSaleNewTrf.js X), fixed */
const X = Object.freeze({
  coverDayDefault: 60, coverDayMissing: 30, coverMonthDays: 30,
  fullCoverMonth: 12, fullCoverSsns: ['W', 'PW'],
  dcMbqMonth: 9, dcMbqFactor: 15 / 30, dcMbqZeroStatus: 'UPC',
  opExcessMonth: 12, opExcessSegs: ['APP'], opExcessSsns: ['S'],
});

/* the 18 names, Auto Sale's order (Book1322.xlsx A..R) */
const TRF_NAMES = ASN_TRF_COLS.map(c => c.n);
const TRF_T = 'NUMBER(18,4)';
const OP_STOCK_SOURCES = ['total', 'ttl', '0001'];

const pad = n => String(n).padStart(2, '0');
const ymd = d => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const mAdd = (d, n) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1));
const mEnd = d => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0));
const lit = v => (Number.isFinite(Number(v)) ? String(Number(v)) : '0');
const inList = arr => arr.map(s => `'${String(s).replace(/'/g, "''")}'`).join(', ');

/** UPDATE of chain month `i` (0 = the run-date month) of run `runId`. `first` = 'YYYY-MM-01' of month i,
    `n` = the chain length (months 0..n-1 exist on the row). T = { out, store, cover }. */
function trfMonthSql({ runId, i, n, first, opStock = 'total', T }) {
  const rid = Number(runId);
  const d = new Date(`${first}T00:00:00Z`);
  const cal = d.getUTCMonth() + 1;
  const m1 = mAdd(d, 1);
  const e1 = ymd(mEnd(m1));
  const dm1 = mEnd(m1).getUTCDate();
  const cmd = lit(X.coverMonthDays);
  const col = (base, k) => `COALESCE(m.${base}_${k}, 0)`;
  const ssn = "IFF(UPPER(m.SSN) IN ('HW', 'MW'), 'W', UPPER(m.SSN))";

  /* row-level terms, inlined (SET cannot read another SET's new value) */
  const disp = i + 1 < n ? col('DISP_Q', i + 1) : col('DISP_Q', i);
  const cm1 = i + 1 < n ? col('AUTO_Q', i + 1) : '0';
  const cm2 = i + 2 < n ? col('AUTO_Q', i + 2) : '0';
  const weighted = `(IFF(s.DV = 0, 0, ${cm1} / s.DV * s.CM1_DAYS) + ${cm2} / ${cmd} * s.CM2_DAYS)`;
  const cover = cal === X.fullCoverMonth ? `IFF(${ssn} IN (${inList(X.fullCoverSsns)}), ${cm1}, ${weighted})` : weighted;
  const mbq = `(${cover} + ${disp})`;
  const opBase = opStock === '0001' ? 'COALESCE(m.STK_0001_Q, 0)'
    : opStock === 'ttl' ? 'COALESCE(m.STK_TTL_Q, 0)'
      : 'COALESCE(m.OP_STK_Q, m.STK_TTL_Q, 0)';   // a run from before OP_STK_Q existed: its store-stock total
  const prevCl = i > 0 ? col('BGT_CL_STOCK', i - 1) : null;
  const op = i === 0 ? opBase
    : cal === X.opExcessMonth
      ? `IFF(UPPER(m.SEG) IN (${inList(X.opExcessSegs)}) AND ${ssn} IN (${inList(X.opExcessSsns)}),
             GREATEST(${prevCl} - ${col('EXCESS', i - 1)}, 0), ${prevCl})`
      : prevCl;
  const netCf = `GREATEST((${op}) - 0, 0)`;
  const cm = i === 0 ? 'GREATEST(COALESCE(m.AUTO_REM_Q, 0), 0)' : col('AUTO_Q', i);
  const trf = `GREATEST(${mbq} + ${cm} - ${netCf}, 0)`;
  const dcm = cal === X.dcMbqMonth ? `GREATEST(${cm2} * ${lit(X.dcMbqFactor)}, 0)` : `GREATEST(${cm1} - ${cover}, 0)`;
  const bgtCl = `GREATEST(${trf} + ${netCf} - ${cm}, 0)`;
  const netCl = `GREATEST(${bgtCl} - 0, 0)`;
  const set = {
    BGT_DISP_CL: disp, CM1_DAYS: 's.CM1_DAYS', CM2_DAYS: 's.CM2_DAYS', COVER_SALE_QTY: cover, MBQ: mbq,
    OP_STOCK: op, NT_ACT_QTY: '0', NET_BGT_CF: netCf, CM_SALE: cm, CM1_SALE: cm1, CM2_SALE: cm2,
    TRF_IN_QTY: trf, DC_MBQ: `${dcm} * IFF(UPPER(COALESCE(s.STATUS, '')) = '${X.dcMbqZeroStatus}', 0, 1)`,
    BGT_CL_STOCK: bgtCl, BGT_NT_ACT: '0', NET_CL_STOCK: netCl,
    EXCESS: `GREATEST(${netCl} - ${mbq}, 0)`, SHORT: `GREATEST(${mbq} - ${netCl}, 0)`,
  };
  /* store-level terms: every store of the run appears (an UPDATE .. FROM is an inner join) */
  const coverDay = `IFF(cv.CD IS NULL, ${lit(X.coverDayMissing)}, IFF(cv.CD = 0, ${lit(X.coverDayDefault)}, cv.CD))`;
  const cw = `IFF(sm.OP_DATE IS NULL, ${dm1}, DATEDIFF(DAY, sm.OP_DATE, '${e1}'::DATE) + 1)`;
  const cm1Days = `GREATEST(LEAST(${cw}, ${coverDay}), 0)`;
  return `UPDATE ${T.out} m
   SET ${TRF_NAMES.map(c => `"${c}_${i}" = ${set[c]}`).join(',\n       ')}
  FROM (
    SELECT r.ST_CD, sm.STATUS,
      ${cm1Days} AS CM1_DAYS,
      IFF(${cm1Days} > 0, GREATEST(${coverDay} - ${cm1Days}, 0), 0) AS CM2_DAYS,
      IFF(sm.OP_DATE IS NOT NULL AND DATE_TRUNC('MONTH', sm.OP_DATE) = '${ymd(m1)}'::DATE,
          DATEDIFF(DAY, sm.OP_DATE, '${e1}'::DATE) + 1, ${cmd}) AS DV
    FROM (SELECT DISTINCT ST_CD FROM ${T.out} WHERE RUN_ID = ${rid}) r
    LEFT JOIN (SELECT ST_CD, MAX(OP_DATE) AS OP_DATE, MAX(STATUS) AS STATUS FROM ${T.store} GROUP BY ST_CD) sm ON sm.ST_CD = r.ST_CD
    LEFT JOIN (SELECT ST_CD, MAX(COVER_DAYS) AS CD FROM ${T.cover}
               WHERE MONTH_DATE = '${first}'::DATE GROUP BY ST_CD) cv ON cv.ST_CD = r.ST_CD
  ) s
 WHERE m.RUN_ID = ${rid} AND m.ST_CD = s.ST_CD`;
}

module.exports = { TRF_NAMES, TRF_T, OP_STOCK_SOURCES, trfMonthSql };
