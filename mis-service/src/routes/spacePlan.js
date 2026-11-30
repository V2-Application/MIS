const express      = require('express');
const router       = express.Router();
const asyncHandler = require('express-async-handler');
const multer       = require('multer');
const XLSX         = require('xlsx');
const { getPool, sql } = require('../db/connection');
const { requireAuth, JWT_SECRET }  = require('../middleware/auth');
const jwtLib = require('jsonwebtoken');

// One path is exempt from HEADER auth, and only one: the export-file download.
//
// A 161 MB file has to reach disk without passing through the JS heap, which means a real
// browser navigation (<a href>) rather than fetch — and a navigation cannot carry an
// Authorization header, so requireAuth rejected it with "Authentication required".
//
// The fix is NOT to teach requireAuth about ?token=: that would put session JWTs into URLs
// across the whole API, where they land in browser history, referrers and access logs.
// Instead this route takes a short-lived TICKET, minted by an authenticated call, valid two
// minutes and scoped to ONE job id. Losing it costs one file, not a session.
router.use((req, res, next) => {
  if (/^\/space-plan-export-job\/\d+\/file$/.test(req.path)) return next();
  return requireAuth(req, res, next);
});

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });
const sanStr = v => String(v ?? '').slice(0, 200).replace(/'/g, "''");

// ─── helpers ──────────────────────────────────────────────────────────────────
const safe = (v, fb = 0) => (v == null || isNaN(Number(v))) ? fb : Number(v);
const safeDiv = (a, b) => b && b !== 0 ? a / b : 0;

// Per-save physical tables are named SPACE_PLAN_{period}_{datetime}. Resolve the
// table for a saved version (by SAVE_LOG.ID); fall back to the shared result table.
const SP_TABLE_RE = /^SPACE_PLAN_[0-9A-Za-z_]+$/;
async function resolveResultTable(pool, saveId) {
  if (!saveId) return { table: 'SPACE_PLAN_RESULT', perSave: false };
  try {
    const r = await pool.request().input('id', sql.BigInt, parseInt(saveId, 10) || 0)
      .query(`SELECT TABLE_NAME FROM dbo.SPACE_PLAN_SAVE_LOG WITH (NOLOCK) WHERE ID = @id`);
    const t = r.recordset[0] && r.recordset[0].TABLE_NAME;
    if (t && SP_TABLE_RE.test(t)) return { table: t, perSave: true };
  } catch (_) { /* fall through */ }
  return { table: 'SPACE_PLAN_RESULT', perSave: false };
}

// ─── shared save helper ───────────────────────────────────────────────────────
async function doSavePlanRows(pool, rows, planDt, fy, months, stCds, states, divs, savedBy, period) {
  const t0 = Date.now();
  // Stamp the save from the DATABASE clock, not the app process clock. SAVED_AT below is GETDATE(),
  // so deriving the name from `new Date()` puts a different time in the name whenever the app and
  // SQL Server disagree on timezone (containers default to UTC; SQL Server here is IST). Reading
  // GETDATE() back round-trips to the server's wall clock under the driver's useUTC:false setting,
  // so the name matches SAVED_AT regardless of how the container is configured.
  const nowRes = await pool.request().query('SELECT GETDATE() AS srv_now');
  const now    = nowRes.recordset[0].srv_now || new Date();

  // Logical version: write the SAVE_LOG row first → its ID is the version key (SAVE_ID).
  // Append a new version — do NOT delete prior rows for this plan date.
  const pad        = n => String(n).padStart(2, '0');
  const periodLbl  = (period && String(period).trim()) || 'current';
  const periodSafe = (periodLbl.replace(/[^0-9A-Za-z]+/g, '-').replace(/^-+|-+$/g, '')) || 'current';
  const saveName   = `space_plan_${periodSafe}_${now.getFullYear()}${pad(now.getMonth()+1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const logIns = await pool.request()
    .input('plan_dt',     sql.DateTime,           planDt ? new Date(planDt) : new Date())
    .input('filter_json', sql.NVarChar(sql.MAX),  JSON.stringify({ fy, months, st_cds: stCds, states, divs }))
    .input('row_count',   sql.Int,                rows.length)
    .input('saved_by',    sql.NVarChar(100),      savedBy)
    .input('save_name',   sql.NVarChar(200),      saveName)
    .input('period',      sql.NVarChar(50),       periodLbl)
    .query(`INSERT INTO dbo.SPACE_PLAN_SAVE_LOG (PLAN_DT,FILTER_JSON,ROW_COUNT,DURATION_MS,SAVED_BY,SAVED_AT,SAVE_NAME,NAT_MODEL_PERIOD)
            OUTPUT INSERTED.ID AS ID
            VALUES (@plan_dt,@filter_json,@row_count,0,@saved_by,GETDATE(),@save_name,@period)`);
  const saveId = (logIns.recordset && logIns.recordset[0]) ? logIns.recordset[0].ID : null;

  const BATCH_SIZE = 10;
  const toD = v => (v ? new Date(v) : null);
  const toN = v => (v != null && !isNaN(Number(v))) ? Number(v) : null;
  const toS = v => (v == null ? '' : String(v));
  const toB = v => (v == null) ? null : (v ? 1 : 0);

  const colList = `PLAN_DT,ST_CD,ST_NM,ST_OP_DATE,FL,STAT,STATE,SEG,DIV,SUB_DIV,MAJ_CAT,SSN,
    LYSP_SALE_Q,LYSP_SALE_V,INSTALLED_FIX,FL_AREA,ST_AREA,ST_TTL_FIX,
    MIN_FIX,MAX_FIX,MODEL_CONS_PCT,APF,BGT_FIX_FRAC,BGT_FIX_ABS,INPUT_FIX,BGT_FIX_ADJ,
    NEW_FIX_MENS,NEW_FIX_LADIES,NEW_FIX_KIDS,NEW_FIX_GM,
    TAG_FIX_PRE_ADJ,BAL_FIX_PRE_ADJ,BAL_FIX_PRE_ADJ_PCT,BAL_FIX_PRE_ADJ_NEG,BAL_FIX_PRE_ADJ_POS,
    TAG_FIX_ADJ,BAL_FIX_ADJ,BAL_FIX_ADJ_PCT,DIFF,
    FIX_CONT_PCT_MENS,FIX_CONT_PCT_LADIES,FIX_CONT_PCT_KIDS,FIX_CONT_PCT_GM,
    SALE_CONT_PCT_MENS,SALE_CONT_PCT_LADIES,SALE_CONT_PCT_KIDS,SALE_CONT_PCT_GM,
    LYSP_SUBDIV_SHARE,RAW_FIX,CONSTRAINED_FIX,FIX_SUBDIV,FIX_MODEL_CONS,
    ACP,ASP,DENSITY_7FT,ACC_DENSITY,MAJ_CAT_ST,FINAL_FLR,
    NON_GM_ST,NON_GM_ST_CAT,MO_ST_ONLY,MO_ST_CAT_LIST,DIMAPUR_MODEL_ST,HIGH_ROI_CAT,
    BOOK_FOLD_ST,BOOK_FOLD_CAT,NON_STR_CAP_ST,BGT_STR,
    GM_MIN,GM_MAX,GM_MIN_DIMAPUR,GM_MAX_DIMAPUR,GM_LISTING,NAT_MODEL,DIMAPUR_MODEL,NAT_NEW_MODEL,
    REV_MIN_FIX_1,REV_MAX_FIX_1,REV_MIN_FIX_2,REV_MAX_FIX_2,
    DNSTY_BOOK_FOLD,DNSTY_NRML,FINAL_DNSTY,BASE_PSF_ACH_PCT,PER_FIX_STK_PSF,MIN_FLR_PSF_ACH_PCT,
    ALGO_1,ALGO_2,INT_FIX_1,INT_FIX_2,FINAL_FIX_WO_GM,FINAL_ST_MODEL_FIX,FLR_BLC_APP,
    TTL_SALES_Q_4M,DISP_PCT,STR_FIX_4M,ALGO_FIX,ALGO_FIX_STR_CAP,FIX_DEC_STR_CAP,FIX_INC,FIX_DEC,
    MODEL_PCT,MIN_ST_FITMENT_FIX,MIN_ST_FITMENT_FIX_ROFF,MIN_ST_FITMENT_WITH_MIN,
    REV_0,REV_1,REV_2,REV_3,MIN_FIX_AT_FLR,FLR_FIX_DIFF,FINAL_ALGO_FIX,BM_INPUT,REMARKS,
    SUBDIV_FIX_FINAL,FINAL_FIX_INT,FINAL_FIX_ROFF,ALGO_FIX_MAX_CAP,ALGO_FIX_STR_CAP_V2,
    ALGO_4_FIX,ADD_FIX_TAGGED,MIN_FIX_TO_ALLOT,TAGGED_FIX,FINAL_FIX_GM_INC,FINAL_FIX_WITH_INC,
    INITIAL_DISP_Q,INITIAL_DENSITY_CONS_PCT,DISP_PCT_NM_SALES,FINAL_DENSITY_CONS_PCT,FINAL_DISP_QTY,
    OLD_FIX,OLD_VS_NEW,OLD_VS_NEW_PCT,OLD_FIX_ST,NEW_FIX_ST,
    S1_SALE_Q_AVG,S1_SALE_V_AVG,S1_GM_V_AVG,S1_GM_PCT,S1_FIX_CONT_PCT,S1_SALE_CONT_PCT,
    S1_GP_PSF,S1_FLR_GP_PSF,S1_ALGO_INI,S1_ALGO_FIN,S1_AUTO_FIX,
    S2_SALE_Q_AVG,S2_SALE_V_AVG,S2_GM_V_AVG,S2_GM_PCT,S2_FIX_CONT_PCT,S2_SALE_CONT_PCT,
    S2_GP_PSF,S2_FLR_GP_PSF,S2_ALGO_INI,S2_ALGO_FIN,S2_AUTO_FIX,
    S3_SALE_Q_AVG,S3_SALE_V_AVG,S3_GM_V_AVG,S3_GM_PCT,S3_FIX_CONT_PCT,S3_SALE_CONT_PCT,
    S3_GP_PSF,S3_FLR_GP_PSF,S3_ALGO_INI,S3_ALGO_FIN,S3_AUTO_FIX,
    SAVE_ID,SAVED_AT,SAVED_BY`;

  for (let i = 0; i < rows.length; i += BATCH_SIZE) {
    const batch  = rows.slice(i, i + BATCH_SIZE);
    const req2   = pool.request();
    const values = [];
    batch.forEach((r, j) => {
      const p = `r${j}_`;
      req2.input(`${p}pd`,  sql.DateTime,      toD(r.PLAN_DT || planDt));
      req2.input(`${p}sc`,  sql.NVarChar(10),   toS(r.ST_CD));
      req2.input(`${p}sn`,  sql.NVarChar(100),  toS(r.ST_NM));
      req2.input(`${p}od`,  sql.DateTime,       toD(r.ST_OP_DATE));
      req2.input(`${p}fl`,  sql.NVarChar(20),   toS(r.FL));
      req2.input(`${p}sta`, sql.NVarChar(10),   toS(r.STAT));
      req2.input(`${p}se2`, sql.NVarChar(100),  toS(r.STATE));
      req2.input(`${p}seg`, sql.NVarChar(50),   toS(r.SEG));
      req2.input(`${p}dv`,  sql.NVarChar(50),   toS(r.DIV));
      req2.input(`${p}sd`,  sql.NVarChar(50),   toS(r.SUB_DIV));
      req2.input(`${p}mc`,  sql.NVarChar(100),  toS(r.MAJ_CAT));
      req2.input(`${p}ssn`, sql.NVarChar(10),   toS(r.SSN));
      req2.input(`${p}lq`,  sql.Decimal(18,4),  toN(r.LYSP_SALE_Q));
      req2.input(`${p}lv`,  sql.Decimal(18,4),  toN(r.LYSP_SALE_V));
      req2.input(`${p}if2`, sql.Decimal(18,4),  toN(r.INSTALLED_FIX));
      req2.input(`${p}fa`,  sql.Decimal(18,4),  toN(r.FL_AREA));
      req2.input(`${p}sa`,  sql.Decimal(18,4),  toN(r.ST_AREA));
      req2.input(`${p}tf`,  sql.Decimal(18,4),  toN(r.ST_TTL_FIX));
      req2.input(`${p}mn`,  sql.Decimal(18,4),  toN(r.MIN_FIX));
      req2.input(`${p}mx`,  sql.Decimal(18,4),  toN(r.MAX_FIX));
      req2.input(`${p}mc2`, sql.Decimal(18,4),  toN(r.MODEL_CONS_PCT));
      req2.input(`${p}ap`,  sql.Decimal(18,6),  toN(r.APF));
      req2.input(`${p}bf`,  sql.Decimal(18,6),  toN(r.BGT_FIX_FRAC));
      req2.input(`${p}ba`,  sql.Decimal(18,4),  toN(r.BGT_FIX_ABS));
      req2.input(`${p}inp`, sql.Decimal(18,4),  toN(r.INPUT_FIX));
      req2.input(`${p}bj`,  sql.Decimal(18,4),  toN(r.BGT_FIX_ADJ));
      req2.input(`${p}nm`,  sql.Decimal(18,4),  toN(r.NEW_FIX_MENS));
      req2.input(`${p}nl`,  sql.Decimal(18,4),  toN(r.NEW_FIX_LADIES));
      req2.input(`${p}nk`,  sql.Decimal(18,4),  toN(r.NEW_FIX_KIDS));
      req2.input(`${p}ng`,  sql.Decimal(18,4),  toN(r.NEW_FIX_GM));
      req2.input(`${p}tp`,  sql.Decimal(18,4),  toN(r.TAG_FIX_PRE_ADJ));
      req2.input(`${p}bp`,  sql.Decimal(18,4),  toN(r.BAL_FIX_PRE_ADJ));
      req2.input(`${p}bpp`, sql.Decimal(18,6),  toN(r.BAL_FIX_PRE_ADJ_PCT));
      req2.input(`${p}bpn`, sql.Decimal(18,4),  toN(r.BAL_FIX_PRE_ADJ_NEG));
      req2.input(`${p}bpo`, sql.Decimal(18,4),  toN(r.BAL_FIX_PRE_ADJ_POS));
      req2.input(`${p}ta`,  sql.Decimal(18,4),  toN(r.TAG_FIX_ADJ));
      req2.input(`${p}ba2`, sql.Decimal(18,4),  toN(r.BAL_FIX_ADJ));
      req2.input(`${p}bap`, sql.Decimal(18,6),  toN(r.BAL_FIX_ADJ_PCT));
      req2.input(`${p}df`,  sql.Decimal(18,4),  toN(r.DIFF));
      req2.input(`${p}fm`,  sql.Decimal(18,6),  toN(r.FIX_CONT_PCT_MENS));
      req2.input(`${p}fl2`, sql.Decimal(18,6),  toN(r.FIX_CONT_PCT_LADIES));
      req2.input(`${p}fk`,  sql.Decimal(18,6),  toN(r.FIX_CONT_PCT_KIDS));
      req2.input(`${p}fg`,  sql.Decimal(18,6),  toN(r.FIX_CONT_PCT_GM));
      req2.input(`${p}sm`,  sql.Decimal(18,6),  toN(r.SALE_CONT_PCT_MENS));
      req2.input(`${p}sl`,  sql.Decimal(18,6),  toN(r.SALE_CONT_PCT_LADIES));
      req2.input(`${p}sk`,  sql.Decimal(18,6),  toN(r.SALE_CONT_PCT_KIDS));
      req2.input(`${p}sg`,  sql.Decimal(18,6),  toN(r.SALE_CONT_PCT_GM));
      req2.input(`${p}ls`,  sql.Decimal(18,6),  toN(r.LYSP_SUBDIV_SHARE));
      req2.input(`${p}rf`,  sql.Decimal(18,4),  toN(r.RAW_FIX));
      req2.input(`${p}cf`,  sql.Decimal(18,4),  toN(r.CONSTRAINED_FIX));
      req2.input(`${p}fs`,  sql.Decimal(18,4),  toN(r.FIX_SUBDIV));
      req2.input(`${p}fmc`, sql.Decimal(18,4),  toN(r.FIX_MODEL_CONS));
      req2.input(`${p}acp`, sql.Decimal(18,4),  toN(r.ACP));
      req2.input(`${p}asp`, sql.Decimal(18,4),  toN(r.ASP));
      req2.input(`${p}d7f`, sql.Decimal(18,4),  toN(r.DENSITY_7FT));
      req2.input(`${p}acd`, sql.Decimal(18,4),  toN(r.ACC_DENSITY));
      req2.input(`${p}mcs`, sql.NVarChar(20),   toS(r.MAJ_CAT_ST));
      req2.input(`${p}ffl`, sql.NVarChar(20),   toS(r.FINAL_FLR));
      req2.input(`${p}ngs`, sql.Bit,            toB(r.NON_GM_ST));
      req2.input(`${p}ngc`, sql.NVarChar(100),  r.NON_GM_ST_CAT || null);
      req2.input(`${p}mos`, sql.Bit,            toB(r.MO_ST_ONLY));
      req2.input(`${p}mol`, sql.NVarChar(500),  r.MO_ST_CAT_LIST || null);
      req2.input(`${p}dms`, sql.Bit,            toB(r.DIMAPUR_MODEL_ST));
      req2.input(`${p}hrc`, sql.NVarChar(500),  r.HIGH_ROI_CAT || null);
      req2.input(`${p}bfs`, sql.Bit,            toB(r.BOOK_FOLD_ST));
      req2.input(`${p}bfc`, sql.NVarChar(500),  r.BOOK_FOLD_CAT || null);
      req2.input(`${p}nsc`, sql.Bit,            toB(r.NON_STR_CAP_ST));
      req2.input(`${p}bst`, sql.Decimal(18,4),  toN(r.BGT_STR));
      req2.input(`${p}gmn`, sql.Decimal(18,4),  toN(r.GM_MIN));
      req2.input(`${p}gmx`, sql.Decimal(18,4),  toN(r.GM_MAX));
      req2.input(`${p}gmd`, sql.Decimal(18,4),  toN(r.GM_MIN_DIMAPUR));
      req2.input(`${p}gxd`, sql.Decimal(18,4),  toN(r.GM_MAX_DIMAPUR));
      req2.input(`${p}gml`, sql.NVarChar(200),  r.GM_LISTING || null);
      req2.input(`${p}ntm`, sql.Bit,            toB(r.NAT_MODEL));
      req2.input(`${p}dim`, sql.Bit,            toB(r.DIMAPUR_MODEL));
      req2.input(`${p}nnm`, sql.Bit,            toB(r.NAT_NEW_MODEL));
      req2.input(`${p}r1n`, sql.Decimal(18,4),  toN(r.REV_MIN_FIX_1));
      req2.input(`${p}r1x`, sql.Decimal(18,4),  toN(r.REV_MAX_FIX_1));
      req2.input(`${p}r2n`, sql.Decimal(18,4),  toN(r.REV_MIN_FIX_2));
      req2.input(`${p}r2x`, sql.Decimal(18,4),  toN(r.REV_MAX_FIX_2));
      req2.input(`${p}dbo`, sql.Decimal(18,6),  toN(r.DNSTY_BOOK_FOLD));
      req2.input(`${p}dnm`, sql.Decimal(18,6),  toN(r.DNSTY_NRML));
      req2.input(`${p}fdn`, sql.Decimal(18,6),  toN(r.FINAL_DNSTY));
      req2.input(`${p}bpa`, sql.Decimal(18,6),  toN(r.BASE_PSF_ACH_PCT));
      req2.input(`${p}pfs`, sql.Decimal(18,6),  toN(r.PER_FIX_STK_PSF));
      req2.input(`${p}mpa`, sql.Decimal(18,6),  toN(r.MIN_FLR_PSF_ACH_PCT));
      req2.input(`${p}ag1`, sql.Decimal(18,4),  toN(r.ALGO_1));
      req2.input(`${p}ag2`, sql.Decimal(18,4),  toN(r.ALGO_2));
      req2.input(`${p}if1`, sql.Decimal(18,4),  toN(r.INT_FIX_1));
      req2.input(`${p}if2b`,sql.Decimal(18,4),  toN(r.INT_FIX_2));
      req2.input(`${p}ffg`, sql.Decimal(18,4),  toN(r.FINAL_FIX_WO_GM));
      req2.input(`${p}fsm`, sql.Decimal(18,4),  toN(r.FINAL_ST_MODEL_FIX));
      req2.input(`${p}fba`, sql.Decimal(18,4),  toN(r.FLR_BLC_APP));
      req2.input(`${p}tsq`, sql.Decimal(18,4),  toN(r.TTL_SALES_Q_4M));
      req2.input(`${p}dsp`, sql.Decimal(18,6),  toN(r.DISP_PCT));
      req2.input(`${p}sfm`, sql.Decimal(18,4),  toN(r.STR_FIX_4M));
      req2.input(`${p}agf`, sql.Decimal(18,4),  toN(r.ALGO_FIX));
      req2.input(`${p}asc`, sql.Decimal(18,4),  toN(r.ALGO_FIX_STR_CAP));
      req2.input(`${p}fds`, sql.Decimal(18,4),  toN(r.FIX_DEC_STR_CAP));
      req2.input(`${p}finc`,sql.Decimal(18,4),  toN(r.FIX_INC));
      req2.input(`${p}fdec`,sql.Decimal(18,4),  toN(r.FIX_DEC));
      req2.input(`${p}mpc`, sql.Decimal(18,6),  toN(r.MODEL_PCT));
      req2.input(`${p}msf`, sql.Decimal(18,4),  toN(r.MIN_ST_FITMENT_FIX));
      req2.input(`${p}msr`, sql.Decimal(18,4),  toN(r.MIN_ST_FITMENT_FIX_ROFF));
      req2.input(`${p}msm`, sql.Decimal(18,4),  toN(r.MIN_ST_FITMENT_WITH_MIN));
      req2.input(`${p}rv0`, sql.Decimal(18,4),  toN(r.REV_0));
      req2.input(`${p}rv1`, sql.Decimal(18,4),  toN(r.REV_1));
      req2.input(`${p}rv2`, sql.Decimal(18,4),  toN(r.REV_2));
      req2.input(`${p}rv3`, sql.Decimal(18,4),  toN(r.REV_3));
      req2.input(`${p}mfa`, sql.Decimal(18,4),  toN(r.MIN_FIX_AT_FLR));
      req2.input(`${p}ffd`, sql.Decimal(18,4),  toN(r.FLR_FIX_DIFF));
      req2.input(`${p}fag`, sql.Decimal(18,4),  toN(r.FINAL_ALGO_FIX));
      req2.input(`${p}bmi`, sql.Decimal(18,4),  toN(r.BM_INPUT));
      req2.input(`${p}rem`, sql.NVarChar(500),  r.REMARKS || null);
      req2.input(`${p}sff`, sql.Decimal(18,4),  toN(r.SUBDIV_FIX_FINAL));
      req2.input(`${p}ffi`, sql.Decimal(18,4),  toN(r.FINAL_FIX_INT));
      req2.input(`${p}ffr`, sql.Decimal(18,4),  toN(r.FINAL_FIX_ROFF));
      req2.input(`${p}amc`, sql.Decimal(18,4),  toN(r.ALGO_FIX_MAX_CAP));
      req2.input(`${p}asv`, sql.Decimal(18,4),  toN(r.ALGO_FIX_STR_CAP_V2));
      req2.input(`${p}a4f`, sql.Decimal(18,4),  toN(r.ALGO_4_FIX));
      req2.input(`${p}aft`, sql.Decimal(18,4),  toN(r.ADD_FIX_TAGGED));
      req2.input(`${p}mft`, sql.Decimal(18,4),  toN(r.MIN_FIX_TO_ALLOT));
      req2.input(`${p}tgf`, sql.Decimal(18,4),  toN(r.TAGGED_FIX));
      req2.input(`${p}fgi`, sql.Decimal(18,4),  toN(r.FINAL_FIX_GM_INC));
      req2.input(`${p}fwi`, sql.Decimal(18,4),  toN(r.FINAL_FIX_WITH_INC));
      req2.input(`${p}idq`, sql.Decimal(18,4),  toN(r.INITIAL_DISP_Q));
      req2.input(`${p}idc`, sql.Decimal(18,6),  toN(r.INITIAL_DENSITY_CONS_PCT));
      req2.input(`${p}dpn`, sql.Decimal(18,6),  toN(r.DISP_PCT_NM_SALES));
      req2.input(`${p}fdc`, sql.Decimal(18,6),  toN(r.FINAL_DENSITY_CONS_PCT));
      req2.input(`${p}fdq`, sql.Decimal(18,4),  toN(r.FINAL_DISP_QTY));
      req2.input(`${p}ofd`, sql.Decimal(18,4),  toN(r.OLD_FIX));
      req2.input(`${p}ovn`, sql.Decimal(18,4),  toN(r.OLD_VS_NEW));
      req2.input(`${p}ovp`, sql.Decimal(18,6),  toN(r.OLD_VS_NEW_PCT));
      req2.input(`${p}ofs`, sql.Decimal(18,4),  toN(r.OLD_FIX_ST));
      req2.input(`${p}nfs`, sql.Decimal(18,4),  toN(r.NEW_FIX_ST));
      req2.input(`${p}s1q`, sql.Decimal(18,4),  toN(r.S1_SALE_Q_AVG));
      req2.input(`${p}s1v`, sql.Decimal(18,4),  toN(r.S1_SALE_V_AVG));
      req2.input(`${p}s1g`, sql.Decimal(18,4),  toN(r.S1_GM_V_AVG));
      req2.input(`${p}s1p`, sql.Decimal(18,6),  toN(r.S1_GM_PCT));
      req2.input(`${p}s1f`, sql.Decimal(18,6),  toN(r.S1_FIX_CONT_PCT));
      req2.input(`${p}s1s`, sql.Decimal(18,6),  toN(r.S1_SALE_CONT_PCT));
      req2.input(`${p}s1w`, sql.Decimal(18,6),  toN(r.S1_GP_PSF));
      req2.input(`${p}s1r`, sql.Decimal(18,6),  toN(r.S1_FLR_GP_PSF));
      req2.input(`${p}s1i`, sql.Decimal(18,4),  toN(r.S1_ALGO_INI));
      req2.input(`${p}s1n`, sql.Decimal(18,4),  toN(r.S1_ALGO_FIN));
      req2.input(`${p}s1a`, sql.Decimal(18,4),  toN(r.S1_AUTO_FIX));
      req2.input(`${p}s2q`, sql.Decimal(18,4),  toN(r.S2_SALE_Q_AVG));
      req2.input(`${p}s2v`, sql.Decimal(18,4),  toN(r.S2_SALE_V_AVG));
      req2.input(`${p}s2g`, sql.Decimal(18,4),  toN(r.S2_GM_V_AVG));
      req2.input(`${p}s2p`, sql.Decimal(18,6),  toN(r.S2_GM_PCT));
      req2.input(`${p}s2f`, sql.Decimal(18,6),  toN(r.S2_FIX_CONT_PCT));
      req2.input(`${p}s2s`, sql.Decimal(18,6),  toN(r.S2_SALE_CONT_PCT));
      req2.input(`${p}s2w`, sql.Decimal(18,6),  toN(r.S2_GP_PSF));
      req2.input(`${p}s2r`, sql.Decimal(18,6),  toN(r.S2_FLR_GP_PSF));
      req2.input(`${p}s2i`, sql.Decimal(18,4),  toN(r.S2_ALGO_INI));
      req2.input(`${p}s2n`, sql.Decimal(18,4),  toN(r.S2_ALGO_FIN));
      req2.input(`${p}s2a`, sql.Decimal(18,4),  toN(r.S2_AUTO_FIX));
      req2.input(`${p}s3q`, sql.Decimal(18,4),  toN(r.S3_SALE_Q_AVG));
      req2.input(`${p}s3v`, sql.Decimal(18,4),  toN(r.S3_SALE_V_AVG));
      req2.input(`${p}s3g`, sql.Decimal(18,4),  toN(r.S3_GM_V_AVG));
      req2.input(`${p}s3p`, sql.Decimal(18,6),  toN(r.S3_GM_PCT));
      req2.input(`${p}s3f`, sql.Decimal(18,6),  toN(r.S3_FIX_CONT_PCT));
      req2.input(`${p}s3s`, sql.Decimal(18,6),  toN(r.S3_SALE_CONT_PCT));
      req2.input(`${p}s3w`, sql.Decimal(18,6),  toN(r.S3_GP_PSF));
      req2.input(`${p}s3r`, sql.Decimal(18,6),  toN(r.S3_FLR_GP_PSF));
      req2.input(`${p}s3i`, sql.Decimal(18,4),  toN(r.S3_ALGO_INI));
      req2.input(`${p}s3n`, sql.Decimal(18,4),  toN(r.S3_ALGO_FIN));
      req2.input(`${p}s3a`, sql.Decimal(18,4),  toN(r.S3_AUTO_FIX));
      req2.input(`${p}svid`, sql.BigInt,         saveId);
      req2.input(`${p}sat`, sql.DateTime,        now);
      req2.input(`${p}sby`, sql.NVarChar(100),   savedBy);
      values.push(
        `(@${p}pd,@${p}sc,@${p}sn,@${p}od,@${p}fl,@${p}sta,@${p}se2,@${p}seg,@${p}dv,@${p}sd,@${p}mc,@${p}ssn,` +
        `@${p}lq,@${p}lv,@${p}if2,@${p}fa,@${p}sa,@${p}tf,@${p}mn,@${p}mx,@${p}mc2,@${p}ap,@${p}bf,@${p}ba,@${p}inp,@${p}bj,` +
        `@${p}nm,@${p}nl,@${p}nk,@${p}ng,` +
        `@${p}tp,@${p}bp,@${p}bpp,@${p}bpn,@${p}bpo,@${p}ta,@${p}ba2,@${p}bap,@${p}df,` +
        `@${p}fm,@${p}fl2,@${p}fk,@${p}fg,@${p}sm,@${p}sl,@${p}sk,@${p}sg,@${p}ls,@${p}rf,@${p}cf,@${p}fs,@${p}fmc,` +
        `@${p}acp,@${p}asp,@${p}d7f,@${p}acd,@${p}mcs,@${p}ffl,` +
        `@${p}ngs,@${p}ngc,@${p}mos,@${p}mol,@${p}dms,@${p}hrc,@${p}bfs,@${p}bfc,@${p}nsc,@${p}bst,` +
        `@${p}gmn,@${p}gmx,@${p}gmd,@${p}gxd,@${p}gml,@${p}ntm,@${p}dim,@${p}nnm,@${p}r1n,@${p}r1x,@${p}r2n,@${p}r2x,` +
        `@${p}dbo,@${p}dnm,@${p}fdn,@${p}bpa,@${p}pfs,@${p}mpa,` +
        `@${p}ag1,@${p}ag2,@${p}if1,@${p}if2b,@${p}ffg,@${p}fsm,@${p}fba,` +
        `@${p}tsq,@${p}dsp,@${p}sfm,@${p}agf,@${p}asc,@${p}fds,@${p}finc,@${p}fdec,` +
        `@${p}mpc,@${p}msf,@${p}msr,@${p}msm,@${p}rv0,@${p}rv1,@${p}rv2,@${p}rv3,@${p}mfa,@${p}ffd,@${p}fag,@${p}bmi,@${p}rem,` +
        `@${p}sff,@${p}ffi,@${p}ffr,@${p}amc,@${p}asv,@${p}a4f,@${p}aft,@${p}mft,@${p}tgf,@${p}fgi,@${p}fwi,` +
        `@${p}idq,@${p}idc,@${p}dpn,@${p}fdc,@${p}fdq,` +
        `@${p}ofd,@${p}ovn,@${p}ovp,@${p}ofs,@${p}nfs,` +
        `@${p}s1q,@${p}s1v,@${p}s1g,@${p}s1p,@${p}s1f,@${p}s1s,@${p}s1w,@${p}s1r,@${p}s1i,@${p}s1n,@${p}s1a,` +
        `@${p}s2q,@${p}s2v,@${p}s2g,@${p}s2p,@${p}s2f,@${p}s2s,@${p}s2w,@${p}s2r,@${p}s2i,@${p}s2n,@${p}s2a,` +
        `@${p}s3q,@${p}s3v,@${p}s3g,@${p}s3p,@${p}s3f,@${p}s3s,@${p}s3w,@${p}s3r,@${p}s3i,@${p}s3n,@${p}s3a,` +
        `@${p}svid,@${p}sat,@${p}sby)`
      );
    });
    await req2.query(`INSERT INTO dbo.SPACE_PLAN_RESULT (${colList}) VALUES ${values.join(',')}`);
  }

  const duration_ms = Date.now() - t0;
  // Finalize the version's duration (row count already stamped on insert).
  try {
    await pool.request()
      .input('id', sql.BigInt, saveId)
      .input('duration_ms', sql.Int, duration_ms)
      .query(`UPDATE dbo.SPACE_PLAN_SAVE_LOG SET DURATION_MS = @duration_ms WHERE ID = @id`);
  } catch (_) { /* non-fatal */ }
  return { rows_saved: rows.length, duration_ms, save_id: saveId };
}

// ─── GET /api/saleplan/space-plan-store-floor ─────────────────────────────────
router.get('/space-plan-store-floor', asyncHandler(async (req, res) => {
  const pool = await getPool();
  const { st_cd, page = 1, limit = 1000 } = req.query;
  const offset = (parseInt(page) - 1) * parseInt(limit);
  const stFilt = st_cd ? `WHERE ST_CD LIKE '%${sanStr(st_cd)}%'` : '';
  try {
    const [cnt, data] = await Promise.all([
      pool.request().query(`SELECT COUNT(*) AS total FROM dbo.SPACE_PLAN_STORE_FLOOR WITH (NOLOCK) ${stFilt}`),
      pool.request().query(`SELECT * FROM dbo.SPACE_PLAN_STORE_FLOOR WITH (NOLOCK) ${stFilt} ORDER BY ST_CD, FL OFFSET ${offset} ROWS FETCH NEXT ${parseInt(limit)} ROWS ONLY`),
    ]);
    res.json({ data: data.recordset, total: cnt.recordset[0].total, page: Number(page), limit: Number(limit) });
  } catch (_) { res.json({ data: [], total: 0, page: 1, limit: Number(limit) }); }
}));

// ─── GET /api/saleplan/space-plan-min-max ─────────────────────────────────────
router.get('/space-plan-min-max', asyncHandler(async (req, res) => {
  const pool = await getPool();
  const { div, sub_div, page = 1, limit = 1000 } = req.query;
  const offset = (parseInt(page) - 1) * parseInt(limit);
  const filters = [];
  if (div)     filters.push(`DIV LIKE '%${sanStr(div)}%'`);
  if (sub_div) filters.push(`SUB_DIV LIKE '%${sanStr(sub_div)}%'`);
  const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
  try {
    const [cnt, data] = await Promise.all([
      pool.request().query(`SELECT COUNT(*) AS total FROM dbo.SPACE_PLAN_MIN_MAX WITH (NOLOCK) ${where}`),
      pool.request().query(`SELECT * FROM dbo.SPACE_PLAN_MIN_MAX WITH (NOLOCK) ${where} ORDER BY DIV, SUB_DIV, SSN OFFSET ${offset} ROWS FETCH NEXT ${parseInt(limit)} ROWS ONLY`),
    ]);
    res.json({ data: data.recordset, total: cnt.recordset[0].total, page: Number(page), limit: Number(limit) });
  } catch (_) { res.json({ data: [], total: 0, page: 1, limit: Number(limit) }); }
}));

// ─── GET /api/saleplan/space-plan-model-cons ──────────────────────────────────
router.get('/space-plan-model-cons', asyncHandler(async (req, res) => {
  const pool = await getPool();
  const { st_cd, page = 1, limit = 1000 } = req.query;
  const offset = (parseInt(page) - 1) * parseInt(limit);
  const stFilt = st_cd ? `WHERE ST_CD LIKE '%${sanStr(st_cd)}%'` : '';
  try {
    const [cnt, data] = await Promise.all([
      pool.request().query(`SELECT COUNT(*) AS total FROM dbo.SPACE_PLAN_MODEL_CONS WITH (NOLOCK) ${stFilt}`),
      pool.request().query(`SELECT * FROM dbo.SPACE_PLAN_MODEL_CONS WITH (NOLOCK) ${stFilt} ORDER BY ST_CD, SSN OFFSET ${offset} ROWS FETCH NEXT ${parseInt(limit)} ROWS ONLY`),
    ]);
    res.json({ data: data.recordset, total: cnt.recordset[0].total, page: Number(page), limit: Number(limit) });
  } catch (_) { res.json({ data: [], total: 0, page: 1, limit: Number(limit) }); }
}));

// ─── POST /api/saleplan/space-plan-store-floor  (upload Excel) ────────────────
// Expected columns: ST_CD, FL, INSTALLED_FIX, FL_AREA, ST_TTL_FIX
// NOTE: STAT / STATE / OP_DT / ST_AREA are NO LONGER uploaded here — they are sourced from
//       ST_MASTER (STATUS / STATE / OP_DATE / AREA) in the compute. APF is derived from
//       ST_MASTER.AREA / ST_TTL_FIX after insert.
/* ═══════════════════════════════════════════════════════════════════════════════
   ST_FLR_SUBDIVISION — MONTH-WISE store-floor layout upload
   ─────────────────────────────────────────────────────────────────────────────
   Source: "MONTH ST-FLR MASTER" (.xlsb/.xlsx), sheet MONTH-WISE. WIDE format — one row
   per store × sub-division, then ONE COLUMN PER MONTH holding the floor that
   sub-division occupies in that month:

     ST-CD | ST-NM | SEG | DIV | NEW SUB DIV | key | Aug-26 | Sep-26 | … (18 months)
     HB60  | MADH  | APP | LAD | LK&L        | ..  |   2    |   2    | …

   This endpoint UNPIVOTS that into the table's long grain
   (ST_CD, SEG, DIV, SUB_DIV, MONTH_DATE) -> FINAL_FLR.

   FOUR THINGS THIS FORMAT REQUIRES, each learned from the real file:

   1. THE HEADER IS NOT ROW 1. Rows 1-3 carry a title and the F.Y band; the real header
      ('ST-CD', …) is row 4. So this reads raw arrays and FINDS the header row rather
      than trusting sheet_to_json's first-row assumption.

   2. THE MONTH HEADERS CAN BE A YEAR WRONG, SILENTLY. In the 19-08-2026 file Excel
      displays Aug-27..Jan-29 while the sheet's own F.Y row says 2026-27 / 2027-28 — and
      Aug-2027 is in FY2027-28, not FY2026-27. The F.Y row is authoritative (its 8-then-10
      split matches an Aug-2026 start exactly), so each month's year is RE-DERIVED from
      its F.Y label, and any correction is COUNTED and REPORTED. A file with consistent
      headers loads unchanged. This matters because a layout loaded under the wrong year
      matches no plan month and yields an EMPTY layout — which is a plan of zero rows,
      not an error.

   3. THE ROWS ARE MASSIVELY DUPLICATED. 218,183 sheet rows collapse to 28,329 unique
      (store, sub-division) pairs — 497 × 57, a full cartesian — each repeated up to 30
      times, byte-identical. De-duplicated on the key; a duplicate whose floors DISAGREE
      is reported rather than silently resolved.

   4. FINAL_FLR IS NOT A NUMBER. The live table already holds 'NA' (absent that month),
      '-1' and '0&1' (spans two floors) beside '0'..'4', and this file uses the same
      vocabulary. All are stored VERBATIM. They match no FL in SPACE_PLAN_STORE_FLOOR, so
      those sub-divisions simply do not place — exactly their behaviour today.

   REPLACE SCOPE: only the months present in the file are deleted and reloaded. The
   22,295 legacy rows (MONTH_DATE IS NULL) are NEVER touched — the engine falls back to
   them for any plan month this file does not cover.
   ═══════════════════════════════════════════════════════════════════════════════ */

// Fiscal Apr-Mar: a calendar month belongs to FY(y) when month >= 4, else FY(y-1).
const _fyStartOf = (label) => {
  const m = String(label || '').match(/(\d{4})\s*[-/]\s*(\d{2,4})/);
  return m ? parseInt(m[1], 10) : null;
};
const _calYearInFy = (fyStart, calMonth) => (calMonth >= 4 ? fyStart : fyStart + 1);

// '2' from 2 / 2.0 / '2'; 'NA' / '0&1' / '-1' pass straight through unchanged.
const _flrToken = (v) => {
  if (v == null || v === '') return '';
  if (typeof v === 'number') return String(v);
  return String(v).trim();
};

const _MON3 = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

/* Named and exported so the Snowflake mirror can reuse THIS parser rather than
   own a second copy of it — see routes/akash/spMastersImport.js. The mirror calls
   it with a captured `res`, so nothing here may touch anything but .status()/.json().
   Registered below exactly as before. */
async function handleStFlrSubdivisionMonthUpload(req, res) {
  if (!req.file) return res.status(400).json({ error: 'file required' });
  const wb = XLSX.read(req.file.buffer, { type: 'buffer', cellDates: false });
  const wsName = wb.SheetNames.find(n => /MONTH/i.test(n)) || wb.SheetNames[0];
  const grid = XLSX.utils.sheet_to_json(wb.Sheets[wsName], { header: 1, defval: null, raw: true });
  if (!grid.length) return res.status(400).json({ error: 'empty sheet' });

  // ── 1. Locate the header row by content, not by position ──────────────────
  const norm = v => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().toUpperCase();
  const hdrIdx = grid.findIndex(r => (r || []).some(c => ['ST-CD', 'ST_CD', 'STCD'].includes(norm(c))));
  if (hdrIdx < 0) {
    return res.status(422).json({
      error: `No header row found in sheet "${wsName}" — expected a cell reading ST-CD.`,
    });
  }
  const hdr = grid[hdrIdx] || [];
  const col = (...names) => hdr.findIndex(c => names.includes(norm(c)));
  const iSt  = col('ST-CD', 'ST_CD', 'STCD');
  const iNm  = col('ST-NM', 'ST_NM', 'STNM');
  const iSeg = col('SEG');
  const iDiv = col('DIV');
  const iSub = col('NEW SUB DIV', 'SUB DIV', 'SUB_DIV', 'SUBDIV');
  for (const [nm, i] of [['ST-CD', iSt], ['DIV', iDiv], ['SUB DIV', iSub]]) {
    if (i < 0) return res.status(422).json({ error: `Required column "${nm}" not found in the header row.` });
  }

  // ── 2. Month columns, with the year re-derived from the F.Y band ───────────
  // The F.Y band is the nearest row ABOVE the header carrying a 'YYYY-YY' cell.
  let fyRow = null;
  for (let r = hdrIdx - 1; r >= 0 && r >= hdrIdx - 4; r--) {
    if ((grid[r] || []).some(c => _fyStartOf(c) != null)) { fyRow = grid[r]; break; }
  }
  const EXCEL_EPOCH = Date.UTC(1899, 11, 30);
  const months = [];
  let corrections = 0;
  for (let i = 0; i < hdr.length; i++) {
    const raw = hdr[i];
    if (typeof raw !== 'number' || raw < 20000) continue;      // not a date serial
    const d = new Date(EXCEL_EPOCH + Math.round(raw) * 86400000);
    const m = d.getUTCMonth() + 1;
    let y = d.getUTCFullYear();
    const fyStart = fyRow ? _fyStartOf(fyRow[i]) : null;
    if (fyStart != null) {
      const want = _calYearInFy(fyStart, m);
      if (want !== y) { y = want; corrections++; }
    }
    months.push({
      idx: i,
      monthDate: `${y}-${String(m).padStart(2, '0')}-01`,
      label: `${_MON3[m - 1]}-${String(y).slice(2)}`,
    });
  }
  if (!months.length) {
    return res.status(422).json({
      error: 'No month columns found. The header row must carry real Excel dates (mmm-yy), not text.',
    });
  }

  // ── 3. De-duplicate the wide rows on (ST_CD, SEG, DIV, SUB_DIV) ───────────
  const uniq = new Map();
  const conflicts = [];
  let skipped = 0;
  for (let r = hdrIdx + 1; r < grid.length; r++) {
    const row = grid[r] || [];
    const stCd = String(row[iSt] == null ? '' : row[iSt]).trim();
    const sub  = String(row[iSub] == null ? '' : row[iSub]).trim();
    const div  = String(row[iDiv] == null ? '' : row[iDiv]).trim();
    if (!stCd || !sub || !div) { skipped++; continue; }
    const seg  = iSeg >= 0 ? String(row[iSeg] == null ? '' : row[iSeg]).trim() : null;
    const key  = `${stCd}|${seg || ''}|${div}|${sub}`;
    const floors = months.map(mo => _flrToken(row[mo.idx]));
    const prev = uniq.get(key);
    if (!prev) {
      uniq.set(key, {
        stCd, sub, div, seg,
        stNm: iNm >= 0 ? String(row[iNm] == null ? '' : row[iNm]).trim() : '',
        floors,
      });
    } else if (conflicts.length < 20 && prev.floors.join('|') !== floors.join('|')) {
      conflicts.push({ key, kept: prev.floors.join(','), ignored: floors.join(',') });
    }
  }
  if (!uniq.size) return res.status(422).json({ error: 'No usable data rows (ST-CD / DIV / SUB DIV all blank).' });

  // ── 4. Unpivot into long rows ─────────────────────────────────────────────
  const pool  = await getPool();
  const table = new sql.Table('dbo.ST_FLR_SUBDIVISION');
  table.create = false;
  table.columns.add('ST_CD',      sql.NVarChar(100), { nullable: false });
  table.columns.add('ST_NM',      sql.NVarChar(100), { nullable: false });
  table.columns.add('FINAL_FLR',  sql.NVarChar(100), { nullable: false });
  table.columns.add('STAT',       sql.NVarChar(100), { nullable: true  });
  table.columns.add('SEG',        sql.NVarChar(100), { nullable: true  });
  table.columns.add('DIV',        sql.NVarChar(100), { nullable: false });
  table.columns.add('SUB_DIV',    sql.NVarChar(100), { nullable: false });
  table.columns.add('MONTH_DATE', sql.Date,          { nullable: true  });

  const flrCounts = {};
  let blankCells = 0;
  for (const rec of uniq.values()) {
    for (let k = 0; k < months.length; k++) {
      const flr = rec.floors[k];
      if (flr === '') { blankCells++; continue; }      // no value at all for that month
      flrCounts[flr] = (flrCounts[flr] || 0) + 1;
      table.rows.add(rec.stCd, rec.stNm, flr, null, rec.seg, rec.div, rec.sub,
                     new Date(`${months[k].monthDate}T00:00:00Z`));
    }
  }

  // ── 5. Replace ONLY the months in this file. ────────────────────────
  const monthList = months.map(m => `'${m.monthDate}'`).join(',');
  const del = await pool.request().query(
    `DELETE FROM dbo.ST_FLR_SUBDIVISION WHERE MONTH_DATE IN (${monthList})`);
  await pool.request().bulk(table);

  // ── 5b. REFRESH THE LEGACY GENERATION ─────────────────────────────
  //   The MONTH_DATE IS NULL rows are the compute's fallback: when a plan month has no
  //   layout of its own it reads them instead (space_plan_compute.py:3229), because zero
  //   layout rows means zero categories on every floor — an empty plan that raises no
  //   error. That net has to exist.
  //
  //   It used to be left FROZEN, though ("Legacy NULL rows survive"), so it still held the
  //   pre-2026-08-19 grid: 22,295 rows over 455 stores while the month-wise grid had grown
  //   to 514. A fallback that silently plans 59 fewer stores than the file is worse than no
  //   fallback, because nothing reports it.
  //
  //   So it is rebuilt from the last month in this file THAT ACTUALLY CARRIES DATA — the
  //   furthest-forward layout the planner has stated, which is the right guess for a month
  //   nobody has uploaded yet.
  //
  //   "That actually carries data" is the whole trick, and getting it wrong is silent: this
  //   workbook declares 18 month columns and fills 15, so the last COLUMN is JAN-28 and is
  //   entirely blank. Keying off it rebuilt 0 rows and left the table with no fallback at
  //   all — measured, not hypothetical. Scan backwards for a month with at least one floor
  //   value instead, and if somehow none has any, leave the existing generation alone rather
  //   than deleting it for nothing.
  //   Same transaction-less delete-then-insert as the months above, and it only ever runs
  //   after the bulk insert succeeded.
  let lastIdx = -1;
  for (let k = months.length - 1; k >= 0; k--) {
    let any = false;
    for (const rec of uniq.values()) { if (rec.floors[k] !== '') { any = true; break; } }
    if (any) { lastIdx = k; break; }
  }
  const legacyMonth = lastIdx >= 0 ? months[lastIdx] : null;
  if (legacyMonth) await pool.request().query('DELETE FROM dbo.ST_FLR_SUBDIVISION WHERE MONTH_DATE IS NULL');
  const legacyTbl = new sql.Table('dbo.ST_FLR_SUBDIVISION');
  legacyTbl.create = false;
  for (const c of ['ST_CD', 'ST_NM', 'FINAL_FLR', 'STAT', 'SEG', 'DIV', 'SUB_DIV']) {
    legacyTbl.columns.add(c, sql.NVarChar(100),
      { nullable: !['ST_CD', 'ST_NM', 'FINAL_FLR', 'DIV', 'SUB_DIV'].includes(c) });
  }
  legacyTbl.columns.add('MONTH_DATE', sql.Date, { nullable: true });
  if (legacyMonth) {
    for (const rec of uniq.values()) {
      const flr = rec.floors[lastIdx];
      if (flr === '') continue;
      legacyTbl.rows.add(rec.stCd, rec.stNm, flr, null, rec.seg, rec.div, rec.sub, null);
    }
    if (legacyTbl.rows.length) await pool.request().bulk(legacyTbl);
  }

  const legacy = await pool.request().query(
    'SELECT COUNT(*) AS n FROM dbo.ST_FLR_SUBDIVISION WHERE MONTH_DATE IS NULL');

  res.json({
    loaded: table.rows.length,
    sheet: wsName,
    months: months.map(m => m.label),
    month_dates: months.map(m => m.monthDate),
    unique_rows: uniq.size,
    sheet_rows: grid.length - hdrIdx - 1,
    duplicates_collapsed: (grid.length - hdrIdx - 1) - uniq.size - skipped,
    replaced_rows: (del.rowsAffected && del.rowsAffected[0]) || 0,
    // Kept under the old name so any existing reader still resolves, but it is no longer
    // "whatever was there before" — it is this file's last month, rewritten. See 5b.
    legacy_rows_kept: legacy.recordset[0].n,
    legacy_rows_rebuilt: legacyTbl.rows.length,
    legacy_rebuilt_from: legacyMonth ? legacyMonth.label : null,
    floor_value_counts: flrCounts,
    blank_cells_skipped: blankCells,
    rows_skipped_blank_key: skipped,
    // Named loudly: a year correction means the workbook disagreed with itself.
    year_corrections: corrections,
    ...(corrections ? {
      warning: `${corrections} of ${months.length} month headers disagreed with the sheet's own F.Y `
             + `row and were re-dated from it. Loaded as ${months[0].label} … `
             + `${months[months.length - 1].label}. Check this is the intended span.`,
    } : {}),
    ...(conflicts.length ? { duplicate_conflicts: conflicts } : {}),
    message: `${table.rows.length} rows loaded into ST_FLR_SUBDIVISION across ${months.length} months`,
  });
}
router.post('/st-flr-subdivision-month', upload.single('file'),
  asyncHandler(handleStFlrSubdivisionMonthUpload));

// ─── GET /api/saleplan/st-flr-subdivision-month ───────────────────────────────
// Browse the layout. `month` (YYYY-MM-DD) picks a month; omitted returns the legacy
// (MONTH_DATE IS NULL) generation, so the grid is never an accidental 500k-row dump.
router.get('/st-flr-subdivision-month', asyncHandler(async (req, res) => {
  const pool = await getPool();
  const { st_cd, month } = req.query;
  const conds = [month ? `MONTH_DATE = '${sanStr(month)}'` : 'MONTH_DATE IS NULL'];
  if (st_cd) conds.push(`ST_CD LIKE '%${sanStr(st_cd)}%'`);
  const r = await pool.request().query(`
    SELECT TOP 5000 ST_CD, ST_NM, SEG, DIV, SUB_DIV, FINAL_FLR,
           CONVERT(VARCHAR(10), MONTH_DATE, 23) AS MONTH_DATE
    FROM dbo.ST_FLR_SUBDIVISION WITH (NOLOCK)
    WHERE ${conds.join(' AND ')}
    ORDER BY ST_CD, DIV, SUB_DIV`);
  res.json(r.recordset);
}));

// ─── GET /api/saleplan/st-flr-subdivision-months ──────────────────────────────
// Which months are loaded. Drives the month picker, and lets the engine's month choice
// be checked against what actually exists without opening SSMS.
router.get('/st-flr-subdivision-months', asyncHandler(async (req, res) => {
  const pool = await getPool();
  const r = await pool.request().query(`
    SELECT CONVERT(VARCHAR(10), MONTH_DATE, 23) AS MONTH_DATE, COUNT(*) AS ROWS_,
           COUNT(DISTINCT ST_CD) AS STORES, COUNT(DISTINCT SUB_DIV) AS SUB_DIVS
    FROM dbo.ST_FLR_SUBDIVISION WITH (NOLOCK)
    GROUP BY MONTH_DATE ORDER BY MONTH_DATE`);
  res.json(r.recordset);
}));

router.post('/space-plan-store-floor', upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'file required' });
  const wb   = XLSX.read(req.file.buffer, { type: 'buffer', cellDates: true });
  const ws   = wb.Sheets[wb.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json(ws, { defval: null });
  if (!rows.length) return res.status(400).json({ error: 'empty sheet' });

  const pool  = await getPool();
  const table = new sql.Table('dbo.SPACE_PLAN_STORE_FLOOR');
  table.create = false;
  table.columns.add('ST_CD',         sql.NVarChar(10),  { nullable: false });
  table.columns.add('FL',            sql.NVarChar(20),  { nullable: false });
  table.columns.add('INSTALLED_FIX', sql.Decimal(18,4), { nullable: true  });
  table.columns.add('FL_AREA',       sql.Decimal(18,4), { nullable: true  });
  table.columns.add('ST_TTL_FIX',    sql.Decimal(18,4), { nullable: true  });
  table.columns.add('UPDATE_DT',     sql.DateTime,      { nullable: true  });
  // APF (Area Per Fixture) is NOT uploaded. ST_AREA now lives in ST_MASTER, so APF is
  // derived AFTER insert as ST_MASTER.AREA / ST_TTL_FIX (see the UPDATE below).
  table.columns.add('APF',           sql.Decimal(18,4), { nullable: true  });

  const now = new Date();
  let loaded = 0;
  for (const r of rows) {
    const stCd = String(r.ST_CD ?? r.st_cd ?? '').trim();
    const fl   = String(r.FL   ?? r.fl   ?? '').trim();
    if (!stCd || !fl) continue;
    table.rows.add(
      stCd, fl,
      r.INSTALLED_FIX != null ? Number(r.INSTALLED_FIX) : null,
      r.FL_AREA       != null ? Number(r.FL_AREA)       : null,
      r.ST_TTL_FIX    != null ? Number(r.ST_TTL_FIX)    : null,
      now,
      null   // APF — filled from ST_MASTER.AREA after insert
    );
    loaded++;
  }

  await pool.request().query(`TRUNCATE TABLE dbo.SPACE_PLAN_STORE_FLOOR`);
  await pool.request().bulk(table);
  // Derive APF = ST_MASTER.AREA / ST_TTL_FIX (NULL when TTL is 0/blank or area missing).
  await pool.request().query(`
    UPDATE sf
       SET sf.APF = TRY_CONVERT(FLOAT, sm.AREA) / NULLIF(sf.ST_TTL_FIX, 0)
      FROM dbo.SPACE_PLAN_STORE_FLOOR sf
      JOIN dbo.ST_MASTER sm WITH (NOLOCK) ON sm.ST_CD = sf.ST_CD
  `);
  res.json({ loaded, message: `${loaded} rows loaded into SPACE_PLAN_STORE_FLOOR` });
}));

// ─── POST /api/saleplan/space-plan-min-max  (upload Excel) ───────────────────
// Expected columns: DIV, SUB_DIV, MAJ_CAT, SSN, MIN_FIX, MAX_FIX, REMARKS
router.post('/space-plan-min-max', upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'file required' });
  const wb   = XLSX.read(req.file.buffer, { type: 'buffer', cellDates: true });
  const ws   = wb.Sheets[wb.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json(ws, { defval: null });
  if (!rows.length) return res.status(400).json({ error: 'empty sheet' });

  const pool  = await getPool();
  const table = new sql.Table('dbo.SPACE_PLAN_MIN_MAX');
  table.create = false;
  table.columns.add('DIV',       sql.NVarChar(50),  { nullable: false });
  table.columns.add('SUB_DIV',   sql.NVarChar(50),  { nullable: false });
  table.columns.add('MAJ_CAT',   sql.NVarChar(100), { nullable: true  });
  table.columns.add('SSN',       sql.NVarChar(10),  { nullable: false });
  table.columns.add('MIN_FIX',   sql.Decimal(18,4), { nullable: true  });
  table.columns.add('MAX_FIX',   sql.Decimal(18,4), { nullable: true  });
  table.columns.add('REMARKS',   sql.NVarChar(200), { nullable: true  });
  table.columns.add('UPDATE_DT', sql.DateTime,      { nullable: true  });

  const now = new Date();
  let loaded = 0;
  for (const r of rows) {
    const div    = String(r.DIV     ?? r.div     ?? '').trim();
    const subDiv = String(r.SUB_DIV ?? r.sub_div ?? '').trim();
    const ssn    = String(r.SSN     ?? r.ssn     ?? '').trim();
    if (!div || !subDiv || !ssn) continue;
    table.rows.add(
      div, subDiv,
      String(r.MAJ_CAT ?? r.maj_cat ?? '').trim() || null,
      ssn,
      r.MIN_FIX != null ? Number(r.MIN_FIX) : null,
      r.MAX_FIX != null ? Number(r.MAX_FIX) : null,
      String(r.REMARKS ?? r.remarks ?? '').trim() || null,
      now
    );
    loaded++;
  }

  await pool.request().query(`TRUNCATE TABLE dbo.SPACE_PLAN_MIN_MAX`);
  await pool.request().bulk(table);
  res.json({ loaded, message: `${loaded} rows loaded into SPACE_PLAN_MIN_MAX` });
}));

// ─── POST /api/saleplan/space-plan-model-cons  (upload Excel) ────────────────
// Expected columns: ST_CD, SSN, MODEL_CONS_PCT
router.post('/space-plan-model-cons', upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'file required' });
  const wb   = XLSX.read(req.file.buffer, { type: 'buffer', cellDates: true });
  const ws   = wb.Sheets[wb.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json(ws, { defval: null });
  if (!rows.length) return res.status(400).json({ error: 'empty sheet' });

  const pool  = await getPool();
  const table = new sql.Table('dbo.SPACE_PLAN_MODEL_CONS');
  table.create = false;
  table.columns.add('ST_CD',          sql.NVarChar(10), { nullable: false });
  table.columns.add('SSN',            sql.NVarChar(10), { nullable: false });
  table.columns.add('MODEL_CONS_PCT', sql.Decimal(18,4),{ nullable: false });
  table.columns.add('UPDATE_DT',      sql.DateTime,     { nullable: true  });

  const now = new Date();
  let loaded = 0;
  for (const r of rows) {
    const stCd = String(r.ST_CD ?? r.st_cd ?? '').trim();
    const ssn  = String(r.SSN   ?? r.ssn   ?? '').trim();
    if (!stCd || !ssn) continue;
    table.rows.add(stCd, ssn, safe(r.MODEL_CONS_PCT ?? r.model_cons_pct, 0.5), now);
    loaded++;
  }

  await pool.request().query(`TRUNCATE TABLE dbo.SPACE_PLAN_MODEL_CONS`);
  await pool.request().bulk(table);
  res.json({ loaded, message: `${loaded} rows loaded into SPACE_PLAN_MODEL_CONS` });
}));

// ─── POST /api/saleplan/space-plan-floor-div  (upload Excel) ─────────────────
// Expected columns: ST_CD, FL, DIV
// SPACE_PLAN_FLOOR_DIV upload + browse REMOVED 2026-08-19. Nothing read the table:
// the engine indexed it into div_floors_map and never consulted it (category placement
// and the per-division floor spread both come from ST_FLR_SUBDIVISION), and its content
// was a full cartesian product — all 11 divisions on all 1,061 store-floors — so it
// carried no information even if something had read it. The table and its rows are
// still in the database; only the code paths are gone.

// ─── POST /api/saleplan/space-plan-store-cat  (upload Excel) ──────────────────
// Expected cols: ST_CD, NON_GM_ST, NON_GM_ST_CAT, MO_ST_ONLY, MO_ST_CAT_LIST,
//                DIMAPUR_MODEL_ST, HIGH_ROI_CAT, BOOK_FOLD_ST, BOOK_FOLD_CAT,
//                NON_STR_CAP_ST, BGT_STR
router.post('/space-plan-store-cat', upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'file required' });
  const wb   = XLSX.read(req.file.buffer, { type: 'buffer', cellDates: true });
  const ws   = wb.Sheets[wb.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json(ws, { defval: null });
  if (!rows.length) return res.status(400).json({ error: 'empty sheet' });

  const pool  = await getPool();
  const table = new sql.Table('dbo.SPACE_PLAN_STORE_CAT');
  table.create = false;
  table.columns.add('ST_CD',           sql.NVarChar(10),  { nullable: false });
  table.columns.add('NON_GM_ST',       sql.Bit,           { nullable: true  });
  table.columns.add('NON_GM_ST_CAT',   sql.NVarChar(100), { nullable: true  });
  table.columns.add('MO_ST_ONLY',      sql.Bit,           { nullable: true  });
  table.columns.add('MO_ST_CAT_LIST',  sql.NVarChar(500), { nullable: true  });
  table.columns.add('DIMAPUR_MODEL_ST',sql.Bit,           { nullable: true  });
  table.columns.add('HIGH_ROI_CAT',    sql.NVarChar(500), { nullable: true  });
  table.columns.add('BOOK_FOLD_ST',    sql.Bit,           { nullable: true  });
  table.columns.add('BOOK_FOLD_CAT',   sql.NVarChar(500), { nullable: true  });
  table.columns.add('NON_STR_CAP_ST',  sql.Bit,           { nullable: true  });
  table.columns.add('BGT_STR',         sql.Decimal(18,4), { nullable: true  });
  table.columns.add('UPDATE_DT',       sql.DateTime,      { nullable: true  });

  const toB = v => (v == null) ? null : (Number(v) ? 1 : 0);
  const now = new Date();
  let loaded = 0;
  for (const r of rows) {
    const stCd = String(r.ST_CD ?? r.st_cd ?? '').trim();
    if (!stCd) continue;
    table.rows.add(
      stCd,
      toB(r.NON_GM_ST), String(r.NON_GM_ST_CAT ?? '').trim() || null,
      toB(r.MO_ST_ONLY), String(r.MO_ST_CAT_LIST ?? '').trim() || null,
      toB(r.DIMAPUR_MODEL_ST), String(r.HIGH_ROI_CAT ?? '').trim() || null,
      toB(r.BOOK_FOLD_ST), String(r.BOOK_FOLD_CAT ?? '').trim() || null,
      toB(r.NON_STR_CAP_ST),
      r.BGT_STR != null ? Number(r.BGT_STR) : null,
      now
    );
    loaded++;
  }

  await pool.request().query(`TRUNCATE TABLE dbo.SPACE_PLAN_STORE_CAT`);
  await pool.request().bulk(table);
  res.json({ loaded, message: `${loaded} rows loaded into SPACE_PLAN_STORE_CAT` });
}));

// ─── GET /api/saleplan/space-plan-store-cat ───────────────────────────────────
router.get('/space-plan-store-cat', asyncHandler(async (req, res) => {
  const pool = await getPool();
  const { st_cd } = req.query;
  const filt = st_cd ? `WHERE ST_CD LIKE '%${sanStr(st_cd)}%'` : '';
  try {
    const r = await pool.request().query(`SELECT * FROM dbo.SPACE_PLAN_STORE_CAT WITH (NOLOCK) ${filt} ORDER BY ST_CD`);
    res.json(r.recordset);
  } catch (_) { res.json([]); }
}));

// ─── GET /api/saleplan/sp-table-list ─────────────────────────────────────────
router.get('/sp-table-list', asyncHandler(async (req, res) => {
  const pool = await getPool();
  const tables = [
    { id: 'store_floor',  label: 'Store Floor Master',    tbl: 'SPACE_PLAN_STORE_FLOOR'  },
    { id: 'min_max',      label: 'Min-Max Constraints',   tbl: 'SPACE_PLAN_MIN_MAX'      },
    { id: 'model_cons',   label: 'Model Consumption %',   tbl: 'SPACE_PLAN_MODEL_CONS'   },
    { id: 'store_cat',    label: 'Store Category Flags',  tbl: 'SPACE_PLAN_STORE_CAT'    },
  ];
  const results = await Promise.all(tables.map(async t => {
    const [rows, cols] = await Promise.all([
      pool.request().query(`SELECT COUNT(*) AS n FROM dbo.${t.tbl} WITH (NOLOCK)`).catch(() => ({ recordset: [{ n: 0 }] })),
      pool.request().query(`SELECT COUNT(*) AS n FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='${t.tbl}' AND TABLE_SCHEMA='dbo'`).catch(() => ({ recordset: [{ n: 0 }] })),
    ]);
    return { id: t.id, label: t.label, rows: rows.recordset[0].n, cols: cols.recordset[0].n };
  }));
  res.json(results);
}));

// ─── Helpers for SP exports ───────────────────────────────────────────────────
function spExport(tableName, sheetName, orderBy) {
  return asyncHandler(async (req, res) => {
    const pool   = await getPool();
    const search = req.query.search || '';
    const stFilt = search ? `WHERE ST_CD LIKE '%${search.replace(/'/g, "''")}%'` : '';
    const result = await pool.request().query(
      `SELECT * FROM dbo.${tableName} WITH (NOLOCK) ${stFilt} ORDER BY ${orderBy}`
    );
    const fmtDate = v => v instanceof Date ? v.toLocaleDateString('en-IN') : (v ?? '');
    const rows = result.recordset.map(r => {
      const out = {};
      Object.entries(r).forEach(([k, v]) => { out[k] = fmtDate(v); });
      return out;
    });
    const headers = rows.length > 0 ? Object.keys(rows[0]) : [];
    const ws = XLSX.utils.json_to_sheet(rows, { header: headers });
    ws['!cols'] = headers.map(() => ({ wch: 16 }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, sheetName);
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsb' });
    res.setHeader('Content-Type', 'application/vnd.ms-excel.sheet.binary.macroEnabled.12');
    res.setHeader('Content-Disposition', `attachment; filename="${sheetName.replace(/ /g,'_')}.xlsb"`);
    res.send(buf);
  });
}

router.get('/space-plan-store-floor-export', spExport('SPACE_PLAN_STORE_FLOOR',  'SP Store Floor',   'ST_CD, FL'));
router.get('/space-plan-min-max-export',     spExport('SPACE_PLAN_MIN_MAX',      'SP Min-Max',       'DIV, SUB_DIV, SSN'));
router.get('/space-plan-model-cons-export',  spExport('SPACE_PLAN_MODEL_CONS',   'SP Model Cons',    'ST_CD, SSN'));
router.get('/space-plan-store-cat-export',   spExport('SPACE_PLAN_STORE_CAT',    'SP Store Cat',     'ST_CD'));

// ─── GET /api/saleplan/space-plan-month-fys ──────────────────────────────────
router.get('/space-plan-month-fys', asyncHandler(async (req, res) => {
  const pool = await getPool();
  try {
    const r = await pool.request().query(
      `SELECT DISTINCT FY_YEAR AS FY FROM dbo.AUTO_DISP_PLAN_MONTH_WISE_REF_DATA WITH (NOLOCK)
       WHERE FY_YEAR IS NOT NULL ORDER BY FY DESC`
    );
    res.json(r.recordset.map(x => x.FY));
  } catch (_) { res.json([]); }
}));

// ─── GET /api/saleplan/space-plan-all-months ─────────────────────────────────
router.get('/space-plan-all-months', asyncHandler(async (req, res) => {
  const pool = await getPool();
  const truthy = v => ['1', 'true', 'yes'].includes(String(v || '').toLowerCase());
  // lysp_only=1 → only months that have LYSP (last-year) data (LYSP_SALE_V > 0),
  //              i.e. the months usable as a LYS reference (the Space Plan computes from LYSP).
  // actual_only=1 → only months with current-year actual sales (ACT_SALE_V > 0).
  // Neither → every month present.
  const lyspOnly   = truthy(req.query.lysp_only);
  const actualOnly = truthy(req.query.actual_only);
  const having = lyspOnly   ? 'HAVING SUM(ISNULL(LYSP_SALE_V, 0)) > 0'
               : actualOnly ? 'HAVING SUM(ISNULL(ACT_SALE_V, 0)) > 0'
               : '';
  try {
    const r = await pool.request().query(`
      SELECT FY_YEAR AS FY, FY_MONTH, MIN(MONTH_NAME) AS MONTH_NAME, MIN(MONTH_DATE) AS MONTH_DATE
      FROM dbo.AUTO_DISP_PLAN_MONTH_WISE_REF_DATA WITH (NOLOCK)
      WHERE FY_YEAR IS NOT NULL
      GROUP BY FY_YEAR, FY_MONTH
      ${having}
      ORDER BY FY_YEAR DESC, FY_MONTH
    `);
    res.json(r.recordset);
  } catch (_) { res.json([]); }
}));

// ─── GET /api/saleplan/space-plan-bgt-months ─────────────────────────────────
// FY/months available in the budget table SALE_BGT_DATA (for the BGT selector).
router.get('/space-plan-bgt-months', asyncHandler(async (req, res) => {
  const pool = await getPool();
  try {
    const r = await pool.request().query(`
      SELECT FY_YEAR AS FY, FY_MONTH, MIN(MONTH_DATE) AS MONTH_DATE
      FROM dbo.SALE_BGT_DATA WITH (NOLOCK)
      WHERE FY_YEAR IS NOT NULL AND FY_MONTH IS NOT NULL
      GROUP BY FY_YEAR, FY_MONTH
      ORDER BY MIN(MONTH_DATE)
    `);
    res.json(r.recordset);
  } catch (err) {
    // Log, but KEEP the 200 + [] this page has always returned. Only the SNOWFLAKE twin
    // (routes/akash/spacePlan.js) was changed to 500: its ORDER BY was genuinely broken and
    // the silent [] is exactly what hid it. This MSSQL query works, so its contract is left
    // alone — the log is here so that if it ever breaks it says so, instead of quietly
    // dropping the BGT Month picker the way the Snowflake one did.
    console.error(`[sp/bgt-months] ${err.message}`);
    res.json([]);
  }
}));

// ─── GET /api/saleplan/space-plan-mp-months ──────────────────────────────────
// Months the MONTH_PLAN budget source can cover, for the Budget Source picker.
//
// WHY IT IS NOT JUST 'SELECT DISTINCT MONTH_NAME'. dbo.MONTH_PLAN_RESULT holds EVERY
// session ever saved (8.07M rows over 4 sessions, measured 2026-09-09), so an
// unfiltered read would offer months from plans nobody is using. This resolves the
// newest SAVED session per FY with the same ROW_NUMBER() ... ORDER BY SAVED_AT DESC,
// ID DESC that Snowflake's VW_MONTH_PLAN_LIVE uses, and that _bgt_source_sql applies
// on the engine side — so the months offered are exactly the months a run will read.
//
// SESSION_STATUS is reported as NULL and that is not an oversight:
// dbo.MONTH_PLAN_SAVE_LOG has no STATUS column (16 columns, verified), so unlike the
// Snowflake side this engine cannot say whether the session was accepted. The page
/* ============================================================================
   SPACE PLAN SUMMARY - the helicopter view of INITIAL DISP-Q  (DEMANFORCASTING)
   --------------------------------------------------------------------------
   The T-SQL twin of routes/akash/spacePlan.js’s summary pair, serving the same
   SpacePlanSummary page on the live side:

     GET /api/saleplan/space-plan-summary/months     every month, with its total
     GET /api/saleplan/space-plan-summary/drill?...   one tier of the drill-down

   IDENTICAL RULE, DELIBERATELY: the latest ACCEPTED save per PLAN_MONTH, ties broken
   by SAVED_AT DESC then ID DESC, and a save whose table does not carry the measure is
   skipped rather than allowed to fail the request. Measured on this database
   2026-09-10: 52 saves, of which 12 are ACCEPTED and carry "INITIAL DISP-Q", across 12
   distinct months. Keeping the rule identical is what lets a planner compare the two
   pages at all - the numbers differ because the two databases hold different plans,
   never because the pages picked a different save.

   THE GRID SUMS THE PER-SAVE TABLES, not a landing table. The Snowflake side learned
   this the hard way: reading its pre-built view made the grid disagree with its own
   drill, because the view is only as fresh as its last rebuild while the drill resolves
   the accepted save now. Here both endpoints resolve the same way, in the same request,
   so they cannot drift.
   -------------------------------------------------------------------------- */

// The ladders, the measure and the pivot are SHARED with the Snowflake route: the
// same page renders both, so a difference there is a difference in what the planner is
// told. Only the SQL dialect stays local. See db/spSummaryShared.js.
const { rptHeader } = require('../db/spReportHeaders');
const { SUMMARY_LADDERS, SUMMARY_MEASURE, SUMMARY_DIMS, SUMMARY_EXCLUDE,
        SUMMARY_DETAIL_COLS, SUMMARY_DETAIL_MAX,
        summaryLadder, summaryPath, summaryPivot,
        summaryDetailFilters, summaryColFilters,
        summarySort, summaryMonthPick, summaryFlatPaging, summaryFlatSort,
        summaryFlatShape } = require('../db/spSummaryShared');
/* THE SUMMARY READS A ROLLUP, NOT THE PER-SAVE TABLES, and that is the difference
   between an 8-20 second page and a fast one. Measured 2026-09-11: the old UNION ALL
   over twelve accepted tables scanned 2,822,960 rows and 3,939 MB per request — those
   tables are index-free heaps of 152-169 columns and the page needs twelve of them.
   dbo.SPACE_PLAN_SUMMARY_ROLLUP holds exactly those twelve under a clustered
   columnstore index. See db-scripts/352_sp_summary_rollup.sql. */
const spSummaryRollup = require('../db/spSummaryRollup');

/** The per-save table a PLAN_MONTH resolves to, plus the save it came from. */
async function spSummarySave(pool, planMonth) {
  const r = await pool.request()
    .input('m', sql.NVarChar, String(planMonth || ''))
    .input('col', sql.NVarChar, SUMMARY_MEASURE)
    .query(`
      SELECT TOP 1 l.PLAN_MONTH, l.TABLE_NAME, l.ID AS SAVE_ID, l.SAVED_BY, l.SAVE_NAME,
             CONVERT(varchar(10), l.PLAN_DT, 120)  AS PLAN_DT,
             CONVERT(varchar(16), l.SAVED_AT, 120) AS SAVED_AT
      FROM dbo.SPACE_PLAN_SAVE_LOG l WITH (NOLOCK)
      WHERE l.PLAN_MONTH IS NOT NULL AND l.TABLE_NAME IS NOT NULL
        AND ISNULL(UPPER(LTRIM(RTRIM(l.STATUS))), 'ACCEPTED') = 'ACCEPTED'
        AND UPPER(LTRIM(RTRIM(l.PLAN_MONTH))) = UPPER(LTRIM(RTRIM(@m)))
        AND EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS c
                    WHERE c.TABLE_SCHEMA = 'dbo' AND c.TABLE_NAME = l.TABLE_NAME
                      AND c.COLUMN_NAME = @col)
      ORDER BY l.SAVED_AT DESC, l.ID DESC`);
  const row = r.recordset[0];
  if (!row || !SP_TABLE_RE.test(String(row.TABLE_NAME))) return null;
  return row;
}

/* The rollup is a hard dependency, and a MISSING one is reported rather than papered
   over with the old slow path. Keeping both paths would mean two versions of every
   query and two chances to disagree; a clear, actionable message is worth more. */
async function requireRollup(pool, res) {
  if (await spSummaryRollup.rollupExists(pool)) return true;
  res.status(503).json({
    error: 'the summary rollup is not built',
    detail: 'Apply db-scripts/352_sp_summary_rollup.sql, then POST /api/saleplan/space-plan-summary/rebuild.',
  });
  return false;
}

/* The WHERE for a summary read: the drill path (one value per tier) AND the column
   filters (any-of). Used by the drill, the detail and the distinct endpoint, so all
   three see exactly the same rows — if the detail filtered differently it would stop
   matching the figure it was drilled from, which is the one thing it exists to prove.

   IT ALSO CARRIES THE EXCLUSIONS, which is the point of routing every read through
   one builder: the drill, the detail and the distinct list cannot disagree about which
   rows exist. The months grid and the dim-value refresh do not use this builder and
   apply summaryExclude / the same predicate themselves.

   Everything is BOUND. Only the dim NAME becomes an identifier, and only after it has
   passed SUMMARY_DIMS in the shared parsers. */
/* The members SP Summary never reads — SUMMARY_EXCLUDE, in T-SQL.
   FL = 'NA' is 177,623 all-zero rows across 492 stores; see spSummaryShared.js for the
   measurements and for why this belongs in the query and not in the rollup.

   Bound, not interpolated, even though the values are constants in code: the rule on
   this page is that a dim VALUE is always a parameter, and an exception "because this
   one is ours" is how that rule stops holding. Bind names are deterministic and
   namespaced (x_FL_0), so they cannot collide with the p/c/fm binds around them — and
   because they are deterministic, this must be applied ONCE per request object. */
function summaryExclude(req) {
  return Object.entries(SUMMARY_EXCLUDE).map(([dim, vals]) => {
    const names = vals.map((v, i) => {
      const p = `x_${dim}_${i}`;
      req.input(p, sql.NVarChar, v);
      return `@${p}`;
    });
    return `AND ISNULL([${dim}], '') NOT IN (${names.join(', ')})`;
  }).join(' ');
}

function summaryWhere(req, pathFilters, colFilters) {
  const parts = [summaryExclude(req)];
  let n = 0;
  for (const f of pathFilters) {
    const p = `p${n++}`;
    req.input(p, sql.NVarChar, f.value);
    parts.push(`AND [${f.dim}] = @${p}`);
  }
  for (const f of colFilters) {
    const names = f.values.map(v => {
      const p = `c${n++}`;
      req.input(p, sql.NVarChar, v);
      return `@${p}`;
    });
    // ISNULL so a blank member is selectable as '' rather than being unreachable.
    parts.push(`AND ISNULL([${f.dim}], '') IN (${names.join(', ')})`);
  }
  return parts.join(' ');
}

/** `AND PLAN_MONTH IN (...)` for the months the matrix is showing, every label BOUND.
 *
 *  The Snowflake twin narrows by picking which accepted SAVES it reads; here every
 *  month lives in one rollup table, so the same narrowing is a WHERE. It goes on the
 *  grid, the footer and the detail alike — a total over months the planner cannot see
 *  is the one thing that would make the picker untrustworthy. */
function summaryMonthWhere(req, picked) {
  if (!picked || !picked.length) return '';
  const names = picked.map((m, i) => {
    const p = `mp${i}`;
    req.input(p, sql.NVarChar, m);
    return `@${p}`;
  });
  return ` AND UPPER(LTRIM(RTRIM(PLAN_MONTH))) IN (${names.join(', ')})`;
}

/* GET /api/saleplan/space-plan-summary/distinct — the values a column filter offers.

   Scoped to the CURRENT selection (path + the other column filters), so the values on
   offer are the ones that would actually return rows. A filter whose own values were
   excluded from that scope would be unable to widen itself, so the dim being asked
   about is deliberately left out of its own WHERE.

   Capped, and it says so, because MAJ_CAT has 474 values and ST_CD 497.

   TWO PATHS, AND THE COMMON ONE IS A SEEK.

     UNSCOPED (no path, no other filter, i.e. the FIRST click on a dropdown) reads
     dbo.SPACE_PLAN_SUMMARY_DIM_VALUES — a few thousand rows, clustered on (DIM, VAL),
     landed by the same rebuild that lands the rollup. A range seek returning rows
     already in order, against the 2.1-4.2 s full scan this used to be (measured
     2026-09-11, 28 states out of 2,822,960 rows). See db-scripts/354.

     SCOPED falls back to the live GROUP BY, and must: inside MENS the Sub Division
     list has to be MENS's OWN sub-divisions, which depends on the current path and the
     other active filters and so cannot be precomputed.

   MEMOISED EITHER WAY, because even a seek is a round trip and a dropdown opens on a
   click. The key is the rollup version plus the dim plus the exact scope, so a cached
   list can never belong to a different selection or to pre-rebuild data. Bounded at
   200 entries and cleared wholesale when it fills — crude on purpose: this is a memo
   of a cheap-to-recompute read, and an eviction policy would be more machinery than
   the thing it manages. */
const distinctCache = new Map();
const DISTINCT_CACHE_MAX = 200;
router.get('/space-plan-summary/distinct', asyncHandler(async (req, res) => {
  const q = req.query || {};
  const dim = String(q.dim || '').toUpperCase();
  if (!SUMMARY_DIMS[dim]) {
    return res.status(400).json({ error: `not filterable: ${q.dim}`, allowed: Object.keys(SUMMARY_DIMS) });
  }
  const picked = summaryLadder(q);
  const cf = summaryColFilters(q);
  if (cf.error) return res.status(400).json(cf);
  const { filters: pathFilters } = picked.error
    ? { filters: [] }
    : summaryPath(picked.ladder, q);

  const pool = await getPool();
  if (!(await requireRollup(pool, res))) return;
  const LIMIT = 300;

  const search = String(q.q || '').trim();
  const scopeKey = JSON.stringify([
    spSummaryRollup.rollupVersion(), dim, search,
    pathFilters.filter(f => f.dim !== dim).map(f => [f.dim, f.value]),
    cf.filters.filter(f => f.dim !== dim).map(f => [f.dim, f.values]),
  ]);
  if (distinctCache.has(scopeKey)) return res.json(distinctCache.get(scopeKey));

  try {
    // The dim being asked about is excluded from its own filter, so its values can
    // still be widened once narrowed. Whatever is left is the SCOPE.
    const scopePath = pathFilters.filter(f => f.dim !== dim);
    const scopeCols = cf.filters.filter(f => f.dim !== dim);
    const unscoped = !scopePath.length && !scopeCols.length;

    let values;
    let source = 'rollup';
    if (unscoped) {
      try {
        const pre = pool.request().input('d', sql.NVarChar, dim);
        if (search) pre.input('q', sql.NVarChar, `%${search}%`);
        const p = await pre.query(`
          SELECT TOP ${LIMIT + 1} VAL AS V
          FROM dbo.${spSummaryRollup.DIM_VALUES} WITH (NOLOCK)
          WHERE DIM = @d ${search ? 'AND VAL LIKE @q' : ''}
          ORDER BY VAL`);
        // A dim absent from the table means the rebuild predates it, so fall through to
        // the live scan rather than answer "no values".
        if (p.recordset.length) values = p.recordset.map(x => x.V);
        else source = 'rollup (dim values empty)';
      } catch (err) {
        /* THE PRECOMPUTED TABLE IS AN OPTIMISATION, NOT A DEPENDENCY. db-script 354 may
           not be applied, and when it was not this threw "Invalid object name" and
           500d a dropdown that had worked fine the day before. A missing cache must
           cost latency, never an error. */
        source = 'rollup (dim values unavailable)';
        if (!/invalid object name/i.test(err.message)) {
          console.warn(`[sp/summary-distinct] dim values read failed: ${err.message}`);
        }
      }
    }

    if (!values) {
      const rq = pool.request();
      const where = summaryWhere(rq, scopePath, scopeCols);
      if (search) rq.input('q', sql.NVarChar, `%${search}%`);
      const r = await rq.query(`
        SELECT TOP ${LIMIT + 1} ISNULL([${dim}], '') AS V
        FROM dbo.SPACE_PLAN_SUMMARY_ROLLUP WITH (NOLOCK)
        WHERE 1=1 ${where}
          ${search ? `AND ISNULL([${dim}], '') LIKE @q` : ''}
        GROUP BY ISNULL([${dim}], '')
        ORDER BY 1`);
      values = r.recordset.map(x => x.V);
    } else {
      source = 'dim values';
    }

    const payload = { dim, values: values.slice(0, LIMIT),
                      capped: values.length > LIMIT, source };
    if (distinctCache.size >= DISTINCT_CACHE_MAX) distinctCache.clear();
    distinctCache.set(scopeKey, payload);
    res.json(payload);
  } catch (err) {
    console.error(`[sp/summary-distinct] ${err.message}`);
    res.status(500).json({ error: 'distinct lookup failed', detail: err.message });
  }
}));

/* GET /api/saleplan/space-plan-summary/dims — the groupable levels.

   Feeds the GROUP BY picker, which is gated on this list: with no dims the control
   does not render and the page falls back to the two preset lenses.

   IT WAS ACCIDENTALLY DELETED ONCE, and the way it went is worth recording. The
   rollup rewrite replaced a contiguous block of route bodies in one edit, and this
   route happened to sit inside those line boundaries, so it went with them. The drill
   still honoured group_by, so nothing 500d and no test failed — the picker just
   silently stopped appearing, which is the failure mode a whole-block rewrite is prone
   to. It is placed ABOVE the months route now, ahead of the block any future rewrite
   of the three data endpoints would touch.

   The list itself lives in db/spSummaryShared.js so both databases offer the same
   levels and the page never retypes them. */
router.get('/space-plan-summary/dims', asyncHandler(async (_req, res) => {
  /* ONLY THE LEVELS THAT ACTUALLY WORK. A dim whose column is not on the rollup yet
     (db-script 353 pending) would return one "(blank)" row if it were offered, so it is
     withheld until the ALTER and the rebuild have run. Degrading to fewer levels beats
     offering a level that answers nonsense. */
  try {
    const pool = await getPool();
    const have = await spSummaryRollup.rollupColumns(pool);
    return res.json(Object.entries(SUMMARY_DIMS)
      .filter(([key]) => have.has(key.toUpperCase()))
      .map(([key, label]) => ({ key, label })));
  } catch (err) {
    // The picker is a convenience; the presets work without it.
    console.error(`[sp/summary-dims] ${err.message}`);
    res.json(Object.entries(SUMMARY_DIMS).map(([key, label]) => ({ key, label })));
  }
}));

/** Refuse a dim the rollup cannot answer yet, with the fix in the message.
 *
 *  Checked for group_by, for the drill path and for the column filters, because a
 *  request can name a dim by any of the three and a URL outlives the picker that built
 *  it. 409 rather than 400: the request is not malformed, the database is behind. */
async function summaryDimsReady(pool, res, dims) {
  const have = await spSummaryRollup.rollupColumns(pool);
  const missing = [...new Set(dims)].filter(d => !have.has(String(d).toUpperCase()));
  if (!missing.length) return true;
  res.status(409).json({
    error: `not available yet: ${missing.join(', ')}`,
    detail: 'Apply db-scripts/353_sp_summary_rev_dims.sql, then '
      + 'POST /api/saleplan/space-plan-summary/rebuild.',
    missing,
  });
  return false;
}
/* GET /api/saleplan/space-plan-summary/months — every month and its total.

   MEMOISED against the rollup's version. The three COUNT(DISTINCT)s behind the
   "497 stores · 474 cats" caption cost 533 ms of a ~1.2 s scan (measured), and this
   is the first request the page makes, so it was the last thing still making the page
   feel slow. The figures change only when the rollup is rebuilt, which bumps the
   version, so the cache cannot serve a stale month. */
let monthsCache = { version: 0, payload: null };
router.get('/space-plan-summary/months', asyncHandler(async (req, res) => {
  const pool = await getPool();
  if (!(await requireRollup(pool, res))) return;
  const v = spSummaryRollup.rollupVersion();
  if (monthsCache.payload && monthsCache.version === v) return res.json(monthsCache.payload);
  try {
    // The SAME exclusion the drill applies. Without it the grid would count rows and
    // stores the drill below refuses to show, and its "497 stores" caption would not
    // match the 497 rows the store ladder returns.
    const mrq = pool.request();
    const mExcl = summaryExclude(mrq);
    const r = await mrq.query(`
      SELECT PLAN_MONTH,
             CONVERT(varchar(10), MIN(PLAN_DT), 120) AS PLAN_DT,
             SUM(VALUE)                 AS VALUE,
             COUNT(*)                   AS ROW_COUNT,
             COUNT(DISTINCT ST_CD)      AS STORES,
             COUNT(DISTINCT MAJ_CAT)    AS CATEGORIES,
             COUNT(DISTINCT DIV)        AS DIVISIONS,
             MIN(SAVE_ID)               AS SAVE_ID,
             MIN(SOURCE_TABLE)          AS SOURCE_TABLE
      FROM dbo.SPACE_PLAN_SUMMARY_ROLLUP WITH (NOLOCK)
      WHERE 1=1 ${mExcl}
      GROUP BY PLAN_MONTH
      ORDER BY MIN(PLAN_DT)`);
    // SAVED_AT / SAVED_BY are not in the rollup (they are save metadata, not plan
    // data), so they are joined from the log only for the months actually returned.
    const ids = r.recordset.map(x => Number(x.SAVE_ID)).filter(Number.isFinite);
    let meta = new Map();
    if (ids.length) {
      const m = await pool.request().query(`
        SELECT ID, SAVED_BY, SAVE_NAME,
               CONVERT(varchar(16), SAVED_AT, 120) AS SAVED_AT
        FROM dbo.SPACE_PLAN_SAVE_LOG WITH (NOLOCK)
        WHERE ID IN (${ids.join(',')})`);
      meta = new Map(m.recordset.map(x => [Number(x.ID), x]));
    }
    const payload = r.recordset.map(x => {
      const mm = meta.get(Number(x.SAVE_ID)) || {};
      return {
        ...x,
        VALUE: x.VALUE == null ? null : Math.round(x.VALUE),
        SAVED_AT: mm.SAVED_AT ?? null, SAVED_BY: mm.SAVED_BY ?? null,
        SAVE_NAME: mm.SAVE_NAME ?? null,
      };
    });
    monthsCache = { version: v, payload };
    res.json(payload);
  } catch (err) {
    console.error(`[sp/summary-months] ${err.message}`);
    res.status(500).json({ error: 'summary months lookup failed', detail: err.message });
  }
}));

/** The candidate month columns for a flat grid, oldest first.
 *
 *  FROM THE SAVE LOG, NOT THE ROLLUP, and deliberately: a flat grid has to know its
 *  month columns BEFORE it can build the conditional aggregation that fills them, and
 *  asking the rollup would mean a full scan just to learn twelve strings. The save log
 *  is small and indexed.
 *
 *  It answers with every logged month, accepted or not, which is wider than the rollup.
 *  That is harmless and not a wider read: a month the rollup has nothing for comes back
 *  with a NULL grand total and summaryFlatShape drops its column.
 */
async function spSummaryFlatMonths(pool, picked) {
  const r = await pool.request().query(`
    SELECT PLAN_MONTH, CONVERT(varchar(10), MIN(PLAN_DT), 120) AS PLAN_DT,
           MAX(ID) AS SAVE_ID
    FROM dbo.SPACE_PLAN_SAVE_LOG WITH (NOLOCK)
    WHERE PLAN_MONTH IS NOT NULL
    GROUP BY PLAN_MONTH`);
  const want = picked && picked.length ? new Set(picked) : null;
  return r.recordset
    .filter(x => !want || want.has(String(x.PLAN_MONTH || '').trim().toUpperCase()))
    .sort((a, b) => String(a.PLAN_DT).localeCompare(String(b.PLAN_DT)))
    .map(x => ({ plan_month: String(x.PLAN_MONTH), plan_dt: x.PLAN_DT,
                 save_id: x.SAVE_ID, source_table: null }));
}

/* A HARD CEILING ON THE FLAT PAGE QUERY.

   The pool is configured with requestTimeout: 1800000 — thirty minutes, which is right
   for the dump uploads and the DataV2 reads it was set for and badly wrong for a grid a
   planner is waiting on. A grouping wide enough to be hopeless should SAY SO in a few
   seconds, not leave the page spinning for half an hour.

   It only ever fires on a pathological grouping. The cost of a flat grid is the number
   of GROUPS, and that is the product of the levels chosen: measured on this database
   2026-09-11, Store+Floor is 1,688 groups, Store+Division+Floor 9,849, and all five
   store levels 271,348 — which is barely fewer than the rollup's own 235,578 rows per
   month, so at that width there is almost nothing left to aggregate and the query is a
   full reshape of the table. Two or three levels are comfortably inside the ceiling.

   The request is CANCELLED, not merely abandoned: without that the server would keep
   grinding the query after the planner had already been told it was too wide, and a few
   impatient clicks would queue several of them.

   45 seconds is a safety net, not a target. */
const FLAT_QUERY_MS = 45000;
async function spSummaryFlatQuery(rq, text, dims) {
  let timer;
  try {
    return await Promise.race([
      rq.query(text),
      new Promise((_res, rej) => {
        timer = setTimeout(() => {
          try { rq.cancel(); } catch { /* already finished */ }
          const err = new Error(
            `grouping by ${dims.join(' + ')} is too wide to summarise in one grid`);
          err.tooWide = true;
          rej(err);
        }, FLAT_QUERY_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** The month totals and grand total for a selection — the flat grid's FOOTER.
 *
 *  ITS OWN QUERY, AND THE SAME ANSWER FOR EVERY GROUPING. A month's total does not
 *  depend on how the rows beneath it are grouped, only on the filters, so this is one
 *  GROUP BY PLAN_MONTH — twelve rows off a low-cardinality key, the cheapest shape this
 *  table has — instead of twelve SUM(SUM(CASE ...)) OVER () aggregates bolted onto the
 *  expensive query. Paging through a grid, re-sorting it, or regrouping it entirely all
 *  reuse it untouched.
 *
 *  MEMOISED on the rollup version plus the filters, so it survives every one of those.
 *  Bounded and cleared wholesale when it fills, like distinctCache: this is a memo of a
 *  cheap read, and an eviction policy would be more machinery than it manages.
 *
 *  The months it returns also DEFINE the grid's columns: a month with no rows under the
 *  current filter is simply absent here, so it cannot be printed as a column of dots.
 */
const flatFooterCache = new Map();
const FLAT_FOOTER_CACHE_MAX = 100;
async function spSummaryFlatFooter(pool, colFilters, picked) {
  const key = JSON.stringify([spSummaryRollup.rollupVersion(),
    colFilters.map(f => [f.dim, f.values]), picked || []]);
  if (flatFooterCache.has(key)) return flatFooterCache.get(key);

  const rq = pool.request();
  const where = summaryWhere(rq, [], colFilters) + summaryMonthWhere(rq, picked);
  const r = await rq.query(`
    SELECT PLAN_MONTH, SUM(VALUE) AS VALUE
    FROM dbo.SPACE_PLAN_SUMMARY_ROLLUP WITH (NOLOCK)
    WHERE 1=1 ${where}
    GROUP BY PLAN_MONTH`);

  const totals = {};
  let grand = 0;
  for (const x of r.recordset) {
    totals[String(x.PLAN_MONTH)] = Number(x.VALUE || 0);
    grand += Number(x.VALUE || 0);
  }
  const out = { totals, grand };
  if (flatFooterCache.size >= FLAT_FOOTER_CACHE_MAX) flatFooterCache.clear();
  flatFooterCache.set(key, out);
  return out;
}

/* A FLAT GROUPED GRID: every chosen level as its own column, all at once.

   The ladder drill answers "what is inside this?" one tier at a time, which is the
   right shape for the two preset lenses. It is the wrong shape for a chosen grouping:
   pick Store and Floor and you want a Store column, a Floor column and the twelve
   months — not a list of 497 stores you then have to open one at a time to see their
   floors. So a chosen grouping groups by EVERY dim at once and opens nothing.

   ONE PASS, PAGED IN SQL. The months become columns by conditional aggregation, and
   that is what lets SQL do the ordering — there is no JS pivot that could sort a page
   it was never sent. Paging is not optional here: measured 2026-09-11, ST_CD+FL is
   1,688 groups but all five store levels are 271,348, which is not a payload.

   The footer describes the WHOLE SELECTION, not the visible page — otherwise it would
   disagree with the months grid and the paging would read as missing data. The group
   count rides along as COUNT(*) OVER (); the month totals come from
   spSummaryFlatFooter, which is one cheap query shared by every grouping and cached.

   EVERYTHING IS POSITIONAL. Dims become D0..Dn and months M0..Mn, so the only text
   interpolated is a dim name already through the SUMMARY_DIMS whitelist; month labels
   and every filter value are BOUND, and the sort key resolves to an index rather than
   to SQL.
 */
async function spSummaryFlatGrid(pool, { dims, mode, colFilters, sort, paging, monthPick }) {
  const months = await spSummaryFlatMonths(pool, monthPick);
  if (!months.length) return null;
  const footer = await spSummaryFlatFooter(pool, colFilters, monthPick);
  if (!Object.keys(footer.totals).length) return null;

  const rq = pool.request();
  const where = summaryWhere(rq, [], colFilters) + summaryMonthWhere(rq, monthPick);

  const dimSel = dims.map((d, i) => `ISNULL([${d}], '') AS D${i}`).join(', ');
  const dimGrp = dims.map(d => `ISNULL([${d}], '')`).join(', ');
  months.forEach((m, i) => rq.input(`fm${i}`, sql.NVarChar, m.plan_month));
  // A NULL arm, not a 0 arm: SUM ignores NULLs, so a group absent from a month stays
  // absent instead of reading as planned-at-zero.
  const arm = (i) => `SUM(CASE WHEN PLAN_MONTH = @fm${i} THEN VALUE END)`;
  const monSel = months.map((m, i) => `${arm(i)} AS M${i}`).join(', ');

  /* The ORDER BY, with a FULL DIM TIEBREAK in every case. Without a total order,
     OFFSET paging over tied rows may repeat one group on page 2 and drop another
     entirely — the grid would quietly lose rows rather than look wrong. */
  const fs = summaryFlatSort(sort, dims, months.map(m => m.plan_month));
  const dir = fs.dir.toUpperCase();
  // The tiebreak SKIPS the dim already being sorted on. T-SQL refuses an ORDER BY that
  // names the same column twice, so sorting by Store used to 500 the whole grid with
  // "a column has been specified more than once" — the ladder never hit it because it
  // has only one key column to order by.
  const tie = dims.map((d, i) => `D${i}`).filter((_, i) => !(fs.kind === 'dim' && i === fs.index));
  let orderBy;
  if (fs.kind === 'key') {
    orderBy = dims.map((d, i) => `D${i} ${dir}`).join(', ');
  } else {
    const col = fs.kind === 'total' ? 'TOTAL' : `M${fs.index}`;
    // NULLS LAST EITHER WAY, matching summaryPivot: a month a group has no value for
    // belongs at the bottom whichever direction was asked for, never at the top as if
    // it were the smallest number.
    const head = fs.kind === 'dim'
      ? `D${fs.index} ${dir}`
      : `${fs.kind === 'month' ? `CASE WHEN ${col} IS NULL THEN 1 ELSE 0 END, ` : ''}${col} ${dir}`;
    orderBy = [head, ...tie].join(', ');
  }

  /* THE ORDER BY SITS OUTSIDE A DERIVED TABLE, and it has to. T-SQL accepts a bare
     output alias in ORDER BY but not an alias INSIDE an expression, so ordering by a
     month — which needs CASE WHEN M7 IS NULL to keep absent groups at the bottom —
     failed with "Invalid column name 'M7'". Sorting by a month is the ordinary case
     here, not a corner, so the aliases are made real by a subquery instead of being
     spelled out twice as 25-character aggregates. */
  const r = await spSummaryFlatQuery(rq, `
    SELECT * FROM (
      SELECT ${dimSel},
             ${monSel},
             SUM(VALUE) AS TOTAL,
             COUNT(*)   AS ROW_COUNT,
             COUNT(*) OVER () AS N_GROUPS
      FROM dbo.SPACE_PLAN_SUMMARY_ROLLUP WITH (NOLOCK)
      WHERE 1=1 ${where}
      GROUP BY ${dimGrp}
    ) g
    ORDER BY ${orderBy}
    OFFSET ${paging.offset} ROWS FETCH NEXT ${paging.limit} ROWS ONLY`, dims);

  let rows = r.recordset;
  /* The store NAME comes from ST_MASTER, never from an aggregate over the rollup —
     MIN(ST_NM) there measured 5,116 ms against 1,149 ms without it. A code that fails
     to resolve still renders, just unnamed: a missing label must not cost a row. */
  const cdIdx = dims.indexOf('ST_CD');
  if (cdIdx >= 0 && rows.length) {
    const nm = await pool.request().query(
      `SELECT ST_CD, MAX(ST_NM) AS ST_NM FROM dbo.ST_MASTER WITH (NOLOCK) GROUP BY ST_CD`);
    const byCd = new Map(nm.recordset.map(x => [String(x.ST_CD), x.ST_NM]));
    rows = rows.map(x => ({ ...x, LABEL: byCd.get(String(x[`D${cdIdx}`])) || '' }));
  }

  return summaryFlatShape(rows, dims, months, footer, {
    mode, ladder: dims, path: [], col_filters: colFilters,
    sort: { key: fs.key, dir: fs.dir },
    page: paging.page, limit: paging.limit,
  });
}

/* GET /api/saleplan/space-plan-summary/drill — one tier, across every month.

   ONE GROUP BY over the rollup, where this used to be a twelve-arm UNION ALL over
   the per-save tables. The months come back as rows and summaryPivot turns them into
   columns, exactly as before, so the payload shape is unchanged. */
router.get('/space-plan-summary/drill', asyncHandler(async (req, res) => {
  const q = req.query || {};
  const picked = summaryLadder(q);
  if (picked.error) return res.status(400).json(picked);
  const { ladder, mode } = picked;
  const { filters, next } = summaryPath(ladder, q);
  const cf = summaryColFilters(q);
  if (cf.error) return res.status(400).json(cf);
  const sort = summarySort(q);
  // WHICH MONTHS ARE COLUMNS. Narrowed in SQL rather than hidden on the page, so a
  // row's TOTAL, the sort and the footer all describe what is actually on screen.
  const monthPick = summaryMonthPick(q);

  const pool = await getPool();
  if (!(await requireRollup(pool, res))) return;
  if (!(await summaryDimsReady(pool, res,
    [...ladder, ...filters.map(f => f.dim), ...cf.filters.map(f => f.dim)]))) return;

  /* ?flat=1 — GROUP BY EVERY CHOSEN LEVEL AT ONCE rather than walking the ladder.
     The page sends it whenever the planner chose the levels themselves, because then
     the levels ARE the answer and not a route to it. The presets keep the ladder:
     "open MENS and see its sub-divisions" is a different question, and the one the
     helicopter view exists for. */
  if (/^(1|true|yes)$/i.test(String(q.flat || ''))) {
    try {
      const grid = await spSummaryFlatGrid(pool, {
        dims: ladder, mode, colFilters: cf.filters, sort,
        paging: summaryFlatPaging(q), monthPick,
      });
      if (!grid) {
        return res.json({ layout: 'flat', mode, ladder, dims: ladder, level: null,
          measure: SUMMARY_MEASURE, months: [], rows: [], month_totals: {},
          grand_total: 0, total_rows: 0, path: [],
          note: 'Nothing in the rollup matches this selection.' });
      }
      return res.json(grid);
    } catch (err) {
      console.error(`[sp/summary-flat] ${err.message}`);
      /* A TOO-WIDE GROUPING IS NOT A FAILURE, it is an answer the planner can act on,
         so it says which levels to drop and offers the alternatives that work. 413
         rather than 500: the request was understood, the result is just too large. */
      if (err.tooWide) {
        return res.status(413).json({
          error: err.message,
          detail: 'Drop a level, or filter a column first — a grid grouped by this many '
            + 'levels has roughly as many rows as the plan itself. Two or three levels '
            + 'answer in well under a second.',
          dims: ladder,
          too_wide: true,
        });
      }
      return res.status(500).json({ error: 'grouped grid failed', detail: err.message });
    }
  }

  try {
    const rq = pool.request();
    const where = summaryWhere(rq, filters, cf.filters) + summaryMonthWhere(rq, monthPick);
    const mkReq = () => rq;

    /* THE STORE NAME IS NOT AGGREGATED HERE, and that one change is worth four
       seconds. MIN(ST_NM) over the rollup measured 5,116 ms against 1,149 ms without
       it: a string aggregate across 2.8M rows drops the plan out of batch mode, and it
       was the single slowest thing left on the page. dbo.ST_MASTER answers the same
       question in 18 ms for all 666 stores, and every one of the rollup's 497 store
       codes resolves there (measured, 0 missing), so the label is attached below
       instead. If a code ever fails to resolve the row still renders, just without a
       name — a missing label must never cost a row. */
    const keyExpr = next ? `ISNULL([${next}], '')` : "''";
    // A leaf groups by month alone — one row per month, which is what a chosen
    // category should show.
    const grp = next ? `, ${keyExpr}` : '';
    const flat = await mkReq().query(`
      SELECT PLAN_MONTH, ${keyExpr} AS KEY_, '' AS LABEL,
             SUM(VALUE) AS VALUE, COUNT(*) AS ROW_COUNT
      FROM dbo.SPACE_PLAN_SUMMARY_ROLLUP WITH (NOLOCK)
      WHERE 1=1 ${where}
      GROUP BY PLAN_MONTH${grp}`);

    /* THE MONTH COLUMNS COME OUT OF THE ROWS WE ALREADY HAVE, plus a small lookup —
       not a second aggregate over the rollup. Asking the rollup for its month list was
       a whole extra full scan (~1.2 s) to learn twelve values, and every flat row
       already carries its PLAN_MONTH. PLAN_DT and SAVE_ID come from the save log,
       which is tiny and indexed, and the list is INTERSECTED with the months actually
       returned so a month that is accepted but absent from the rollup cannot appear as
       an empty column. */
    let rows = flat.recordset;
    const present = new Set(rows.map(r => String(r.PLAN_MONTH)));
    const log = await pool.request().query(`
      SELECT PLAN_MONTH, CONVERT(varchar(10), MIN(PLAN_DT), 120) AS PLAN_DT,
             MAX(ID) AS SAVE_ID
      FROM dbo.SPACE_PLAN_SAVE_LOG WITH (NOLOCK)
      WHERE PLAN_MONTH IS NOT NULL
      GROUP BY PLAN_MONTH`);
    const saves = log.recordset
      .filter(x => present.has(String(x.PLAN_MONTH)))
      .sort((a, b) => String(a.PLAN_DT).localeCompare(String(b.PLAN_DT)))
      .map(x => ({ PLAN_MONTH: x.PLAN_MONTH, PLAN_DT: x.PLAN_DT,
                   SAVE_ID: x.SAVE_ID, TABLE_NAME: null, SAVED_AT: null }));
    if (!saves.length) {
      return res.json({ mode, ladder, level: next, measure: SUMMARY_MEASURE, months: [],
        rows: [], month_totals: {}, grand_total: 0, path: filters,
        note: 'Nothing in the rollup matches this selection.' });
    }

    if (next === 'ST_CD') {
      const nm = await pool.request().query(
        `SELECT ST_CD, MAX(ST_NM) AS ST_NM FROM dbo.ST_MASTER WITH (NOLOCK) GROUP BY ST_CD`);
      const byCd = new Map(nm.recordset.map(x => [String(x.ST_CD), x.ST_NM]));
      rows = rows.map(r => ({ ...r, LABEL: byCd.get(String(r.KEY_)) || '' }));
    }

    res.json(summaryPivot(rows, saves,
      { mode, ladder, level: next, path: filters, col_filters: cf.filters, sort }));
  } catch (err) {
    console.error(`[sp/summary-drill] ${err.message}`);
    res.status(500).json({ error: 'drill failed', detail: err.message });
  }
}));

/* GET /api/saleplan/space-plan-summary/detail — the plan rows behind one figure.

   ONE PASS, not two. This used to run the scan twice — once for the tally, once for
   the page — which is why it was the slowest endpoint on the page at 20.6 s. COUNT and
   SUM as window functions ride along with the page, so the whole-selection totals come
   back without a second read.

   It reads the ROLLUP, the same rows the matrix summed, so "the detail matches the
   figure" is true by construction rather than by coincidence. */
router.get('/space-plan-summary/detail', asyncHandler(async (req, res) => {
  const q = req.query || {};
  const { filters } = summaryDetailFilters(q);
  const planMonth = String(q.plan_month || '').trim();
  const limit = Math.min(SUMMARY_DETAIL_MAX, Math.max(1, parseInt(q.limit, 10) || 100));
  const page = Math.max(1, parseInt(q.page, 10) || 1);
  const offset = (page - 1) * limit;

  const pool = await getPool();
  if (!(await requireRollup(pool, res))) return;
  try {
    const cf = summaryColFilters(q);
    if (cf.error) return res.status(400).json(cf);
    const rq = pool.request();
    // The SAME builder the drill uses: a detail that filtered differently would stop
    // matching the figure it was drilled from.
    // The MONTHS PICKED first, then the one cell's month if a single figure was
    // clicked: a row drilled with no plan_month must sum exactly the columns that row
    // showed, or the panel's "matches the figure" badge goes red under a narrowed matrix.
    let where = summaryWhere(rq, filters, cf.filters) + summaryMonthWhere(rq, summaryMonthPick(q));
    if (planMonth) {
      rq.input('pm', sql.NVarChar, planMonth);
      where += ' AND UPPER(LTRIM(RTRIM(PLAN_MONTH))) = UPPER(LTRIM(RTRIM(@pm)))';
    }
    // Only the columns the rollup HAS: selecting one it lacks made the whole detail
    // drill answer "Invalid column name 'REV_SUB_DIV'" while db-script 353 was pending.
    const have = await spSummaryRollup.rollupColumns(pool);
    const detailCols = SUMMARY_DETAIL_COLS.filter(c => have.has(c.toUpperCase()));
    const cols = detailCols.map(c => `[${c}]`).join(', ');

    const r = await rq.query(`
      SELECT PLAN_MONTH, ${cols}, VALUE,
             COUNT(*) OVER ()  AS TOTAL_ROWS,
             SUM(VALUE) OVER () AS TOTAL_VALUE
      FROM dbo.SPACE_PLAN_SUMMARY_ROLLUP WITH (NOLOCK)
      WHERE 1=1 ${where}
      ORDER BY PLAN_MONTH, ST_CD, DIV, SUB_DIV, MAJ_CAT
      OFFSET ${offset} ROWS FETCH NEXT ${limit} ROWS ONLY`);

    const first = r.recordset[0];
    res.json({
      rows: r.recordset.map(({ TOTAL_ROWS, TOTAL_VALUE, ...row }) => row),
      page, limit, filters, plan_month: planMonth || null,
      // Zero rows on page 1 means an empty selection; zero rows past page 1 just means
      // the page is past the end, so the totals are only trustworthy from a row.
      total_rows: first ? Number(first.TOTAL_ROWS) : 0,
      total_value: first ? Math.round(first.TOTAL_VALUE || 0) : 0,
      measure: SUMMARY_MEASURE,
      columns: detailCols,
    });
  } catch (err) {
    console.error(`[sp/summary-detail] ${err.message}`);
    res.status(500).json({ error: 'detail drill failed', detail: err.message });
  }
}));

/* POST /api/saleplan/space-plan-summary/rebuild — re-land the rollup.
   `plan_month` scopes it to one month; without it every month is rebuilt. The review
   route calls the scoped form on every accept, so this is for the cases nothing else
   covers: db-script 352 freshly applied, history loaded straight into the save log, a
   STATUS edited by hand, or a logged failure. */
router.post('/space-plan-summary/rebuild', asyncHandler(async (req, res) => {
  const pm = String((req.query || {}).plan_month || (req.body || {}).plan_month || '').trim();
  try {
    res.json({ ok: true, ...(await spSummaryRollup.rebuild(pm || null)) });
  } catch (err) {
    console.error(`[sp/summary-rebuild] ${err.message}`);
    res.status(500).json({ error: 'rebuild failed', detail: err.message });
  }
}));


// shows the session id without an accept badge rather than implying one.
router.get('/space-plan-mp-months', asyncHandler(async (req, res) => {
  const pool = await getPool();
  try {
    const r = await pool.request().query(`
      WITH live AS (
        SELECT SESSION_ID, FY,
               ROW_NUMBER() OVER (PARTITION BY LTRIM(RTRIM(FY))
                                  ORDER BY SAVED_AT DESC, ID DESC) AS RN,
               SAVED_AT
        FROM dbo.MONTH_PLAN_SAVE_LOG WITH (NOLOCK)
      )
      SELECT r.FY, r.FY_MONTH, MIN(r.MONTH_NAME) AS MONTH_NAME,
             MIN(r.MONTH_NAME) + '-' + CAST(MIN(
               CASE WHEN r.FY_MONTH >= 4 THEN CAST(LEFT(r.FY, 4) AS INT)
                    ELSE CAST(LEFT(r.FY, 4) AS INT) + 1 END) AS VARCHAR(4)) AS MONTH_YEAR,
             MIN(l.SESSION_ID) AS SESSION_ID,
             CAST(NULL AS NVARCHAR(20)) AS SESSION_STATUS,
             MAX(l.SAVED_AT) AS SAVED_AT,
             COUNT(*) AS ROW_COUNT
      FROM dbo.MONTH_PLAN_RESULT r WITH (NOLOCK)
      JOIN live l ON l.SESSION_ID = r.SESSION_ID AND l.RN = 1
      WHERE r.FY IS NOT NULL AND r.FY_MONTH IS NOT NULL
      GROUP BY r.FY, r.FY_MONTH
      -- FISCAL order (Apr=1..Mar=12). FY_MONTH is a CALENDAR int here, so a plain
      -- ORDER BY opens the list at JAN and buries SEP in the middle.
      ORDER BY r.FY, ((r.FY_MONTH + 8) % 12 + 1)
    `);
    res.json(r.recordset);
  } catch (err) {
    console.error(`[sp/mp-months] ${err.message}`);
    res.status(500).json({ error: 'month-plan month lookup failed', detail: err.message });
  }
}));

// ─── POST /api/saleplan/space-plan-export  (delegates to Python ml-engine) ────
// Body: { fy, months, plan_dt?, st_cds?, states?, divs?, app_divs?, direct_save?, preview_limit? }
router.post('/space-plan-export', asyncHandler(async (req, res) => {
  const { fy, months = [] } = req.body;
  if (!fy || !months.length) return res.status(400).json({ error: 'fy and months required' });
  const body = { ...req.body, saved_by: (req.user && req.user.username) || 'system' };
  const ML_ENGINE = process.env.ML_ENGINE_URL || 'http://localhost:8188';
  const pyRes = await fetch(`${ML_ENGINE}/compute/space-plan`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    // 30 min, matching the browser's own timeout on this call. At 10 the inner hop could
    // abort a download the client was still happily waiting on, and the failure surfaced
    // as a silent stall rather than an error.
    signal: AbortSignal.timeout(1_800_000),
  });
  // File export (export_csv): STREAM the body through — never JSON-parse it, and never
  // buffer it. The Fixture Core download runs to ~143 MB (184 k rows x 167 cols), and
  // `Buffer.from(await pyRes.arrayBuffer())` both allocated that twice and sent nothing to
  // the browser until the entire body had arrived from the engine — which is exactly what
  // made Export Excel sit on a spinner forever. The engine already serves it with
  // FileResponse (a real stream), so this hop just has to get out of the way.
  const ct = pyRes.headers.get('content-type') || '';
  const isFile = ct.includes('spreadsheetml') || ct.includes('text/csv') || ct.includes('octet-stream');
  if (isFile) {
    res.setHeader('Content-Type', ct || 'application/octet-stream');
    res.setHeader('Content-Disposition',
      pyRes.headers.get('content-disposition') || 'attachment; filename="space_plan.xlsx"');
    // Forwarding the length lets the browser show real download progress instead of an
    // indeterminate spinner, which is half of why this felt hung.
    const len = pyRes.headers.get('content-length');
    if (len) res.setHeader('Content-Length', len);
    res.status(pyRes.ok ? 200 : 500);
    if (!pyRes.body) return res.end();
    const { Readable } = require('node:stream');
    const { pipeline } = require('node:stream/promises');
    // pipeline (not .pipe) so a client disconnect tears the upstream read down too,
    // rather than leaving the engine writing into a dead socket.
    return pipeline(Readable.fromWeb(pyRes.body), res);
  }
  const data = await pyRes.json();
  res.status(pyRes.ok ? 200 : 500).json(data);
}));

// ─── GET /api/saleplan/space-plan-column-docs ─────────────────────────────────
// Every Fixture Core column's header and algorithm, with no run behind it.
// UNDER /aks, NOT /compute like the proxy below it: the docs are served by the AKS
// compute module, which is the one this page runs through. Both mounts share the
// same attach_derived_columns, so the text is identical either way — the prefix is
// chosen to match the code that produced the columns, not for convenience.
// The page asks once on mount and uses it wherever a run's own layout is not available —
// chiefly the saved-plan preview, which recomputes nothing and therefore has no
// layout of its own. Cached hard: it is a constant of the build.
router.get('/space-plan-column-docs', asyncHandler(async (_req, res) => {
  const ML_ENGINE = process.env.ML_ENGINE_URL || 'http://localhost:8188';
  try {
    const pyRes = await fetch(`${ML_ENGINE}/aks/space-plan/fixture-core/column-docs`,
      { signal: AbortSignal.timeout(30_000) });
    const data = await pyRes.json();
    if (pyRes.ok) res.set('Cache-Control', 'private, max-age=600');
    res.status(pyRes.ok ? 200 : 500).json(data);
  } catch (e) {
    /* The grid still renders; headers simply fall back to what the page knows. A
       missing tooltip is not worth failing a page load over. */
    res.json({ ok: false, reason: String(e.message || e) });
  }
}));

// ─── GET /api/saleplan/space-plan-last-run ────────────────────────────────────
// The payload of this user's most recent Fixture Core run, so opening the page can restore
// the grid instead of showing an empty state. Served from a file the run wrote — no recompute.
router.get('/space-plan-last-run', asyncHandler(async (req, res) => {
  const ML_ENGINE = process.env.ML_ENGINE_URL || 'http://localhost:8188';
  const user = (req.user && req.user.username) || 'system';
  try {
    const pyRes = await fetch(`${ML_ENGINE}/compute/space-plan/last-run?user=${encodeURIComponent(user)}`,
      { signal: AbortSignal.timeout(120_000) });
    const data = await pyRes.json();
    res.status(pyRes.ok ? 200 : 500).json(data);
  } catch (e) {
    // ml-engine down / no snapshot → the page just shows its empty state.
    res.json({ ok: false, reason: String(e.message || e) });
  }
}));

// ── Algorithm is in ml-engine/app/algorithms/space_plan.py ──────────────────
// (dead code removed — git history has original JS algorithm)
/* BEGIN_REMOVED_ALGORITHM
  const planMonths = months.map(v => parseInt(v, 10)).filter(n => !isNaN(n));
  const planDt     = plan_dt ? String(plan_dt) : new Date().toISOString().slice(0, 10);

  const stFilt    = st_cds.length ? `AND r.ST_CD IN (${st_cds.map(s=>`'${sanStr(s)}'`).join(',')})` : '';
  const stFiltSf  = st_cds.length ? `AND sf.ST_CD IN (${st_cds.map(s=>`'${sanStr(s)}'`).join(',')})` : '';
  const stFiltMc  = st_cds.length ? `AND ST_CD IN (${st_cds.map(s=>`'${sanStr(s)}'`).join(',')})` : '';
  const stFiltFd  = st_cds.length ? `WHERE ST_CD IN (${st_cds.map(s=>`'${sanStr(s)}'`).join(',')})` : '';
  const stateFilt = states.length ? `AND sm.STATE IN (${states.map(s=>`'${sanStr(s)}'`).join(',')})` : '';
  const divFilt   = divs.length   ? `AND pm.DIV IN (${divs.map(d=>`'${sanStr(d)}'`).join(',')})` : '';

  // Season FY-month definitions  (Apr=1 … Mar=12)
  const S1_FY = [5, 6, 7, 8, 9];     // Aug-Dec
  const S2_FY = [11, 12, 1, 2, 3];   // Feb-Jun
  const S3_FY = [4, 10];              // Jul+Jan
  const last4Months = planMonths.slice(-4);  // last 4 plan months for TTL_SALES_Q_4M
  const seasonAvg = (byM, mArr) => {
    const d = mArr.map(m => byM[m]).filter(Boolean);
    if (!d.length) return { MQ: 0, MV: 0 };
    return { MQ: d.reduce((s, x) => s + x.MQ, 0) / d.length, MV: d.reduce((s, x) => s + x.MV, 0) / d.length };
  };

  // ── Fetch all data in parallel ─────────────────────────────────
  const [lyspRes, floorRes, minmaxRes, modelConsRes, floorDivRes, storeCatRes, oldFixRes] = await Promise.all([
    // LYSP for plan months (summary for budget fractions)
    pool.request().query(`
      SELECT r.ST_CD, pm.DIV, pm.SUB_DIV, pm.SSN, pm.MAJ_CAT, pm.SEG,
             SUM(ISNULL(r.LYSP_SALE_Q,0)) AS LYSP_SALE_Q,
             SUM(ISNULL(r.LYSP_SALE_V,0)) AS LYSP_SALE_V
      FROM dbo.AUTO_DISP_PLAN_MONTH_WISE_REF_DATA r WITH (NOLOCK)
      INNER JOIN dbo.PRODUCT_MASTER pm WITH (NOLOCK) ON pm.MAJ_CAT = r.MAJ_CAT
      INNER JOIN dbo.ST_MASTER sm WITH (NOLOCK) ON sm.ST_CD = r.ST_CD
      WHERE r.FY_YEAR = '${fyClean}'
        AND r.FY_MONTH IN (${planMonths.join(',')})
        AND pm.DIV IS NOT NULL AND pm.DIV <> ''
        AND pm.SUB_DIV IS NOT NULL AND pm.SUB_DIV <> ''
        AND pm.SSN IS NOT NULL AND pm.SSN <> ''
        ${stFilt} ${stateFilt} ${divFilt}
      GROUP BY r.ST_CD, pm.DIV, pm.SUB_DIV, pm.SSN, pm.MAJ_CAT, pm.SEG
    `),
    // Store floor master
    pool.request().query(`
      SELECT sf.ST_CD, sf.FL,
             ISNULL(sf.INSTALLED_FIX,0) AS INSTALLED_FIX,
             ISNULL(sf.FL_AREA,0) AS FL_AREA, ISNULL(sf.ST_AREA,0) AS ST_AREA,
             ISNULL(sf.ST_TTL_FIX,0) AS ST_TTL_FIX,
             sf.STAT, sf.STATE, sf.OP_DT,
             ISNULL(sm.ST_NM,'') AS ST_NM,
             UPPER(ISNULL(sm.STATUS,'OLD')) AS STORE_STATUS
      FROM dbo.SPACE_PLAN_STORE_FLOOR sf WITH (NOLOCK)
      LEFT JOIN dbo.ST_MASTER sm WITH (NOLOCK) ON sm.ST_CD = sf.ST_CD
      WHERE 1=1 ${stFiltSf}
      ORDER BY sf.ST_CD, sf.FL
    `),
    // Min-Max rules (including new GM/model columns)
    pool.request().query(`
      SELECT DIV, SUB_DIV, MAJ_CAT, SSN,
             ISNULL(MIN_FIX,0) AS MIN_FIX, ISNULL(MAX_FIX,9999) AS MAX_FIX,
             GM_MIN, GM_MAX, GM_MIN_DIMAPUR, GM_MAX_DIMAPUR,
             ISNULL(GM_LISTING,'') AS GM_LISTING,
             ISNULL(NAT_MODEL,0) AS NAT_MODEL, ISNULL(DIMAPUR_MODEL,0) AS DIMAPUR_MODEL,
             ISNULL(NAT_NEW_MODEL,0) AS NAT_NEW_MODEL,
             REV_MIN_FIX_1, REV_MAX_FIX_1, REV_MIN_FIX_2, REV_MAX_FIX_2
      FROM dbo.SPACE_PLAN_MIN_MAX WITH (NOLOCK)
    `),
    // Model consumption %
    pool.request().query(`
      SELECT ST_CD, SSN, ISNULL(MODEL_CONS_PCT,0.5) AS MODEL_CONS_PCT
      FROM dbo.SPACE_PLAN_MODEL_CONS WITH (NOLOCK) WHERE 1=1 ${stFiltMc}
    `),
    // Floor-DIV assignment
    pool.request().query(`SELECT ST_CD, FL, DIV FROM dbo.SPACE_PLAN_FLOOR_DIV WITH (NOLOCK) ${stFiltFd}`),
    // Store category flags
    pool.request().query(`
      SELECT ST_CD, ISNULL(NON_GM_ST,0) AS NON_GM_ST, ISNULL(NON_GM_ST_CAT,'') AS NON_GM_ST_CAT,
             ISNULL(MO_ST_ONLY,0) AS MO_ST_ONLY, ISNULL(MO_ST_CAT_LIST,'') AS MO_ST_CAT_LIST,
             ISNULL(DIMAPUR_MODEL_ST,0) AS DIMAPUR_MODEL_ST, ISNULL(HIGH_ROI_CAT,'') AS HIGH_ROI_CAT,
             ISNULL(BOOK_FOLD_ST,0) AS BOOK_FOLD_ST, ISNULL(BOOK_FOLD_CAT,'') AS BOOK_FOLD_CAT,
             ISNULL(NON_STR_CAP_ST,0) AS NON_STR_CAP_ST, BGT_STR
      FROM dbo.SPACE_PLAN_STORE_CAT WITH (NOLOCK) WHERE 1=1 ${stFiltMc}
    `),
    // Previous plan OLD_FIX
    pool.request().query(`
      SELECT ST_CD, FL, DIV, SUB_DIV, ISNULL(MAJ_CAT,'') AS MAJ_CAT, SSN,
             ISNULL(FIX_SUBDIV,0) AS OLD_FIX
      FROM dbo.SPACE_PLAN_RESULT WITH (NOLOCK)
      WHERE PLAN_DT = (
        SELECT MAX(PLAN_DT) FROM dbo.SPACE_PLAN_RESULT WITH (NOLOCK)
        WHERE CONVERT(VARCHAR(10),PLAN_DT,120) < '${planDt}' ${stFiltMc}
      ) ${stFiltMc}
    `),
  ]);

  // Monthly data (all 12 FY months) for season metrics
  let monthlyMap = {};  // stCd→div→subDiv→majCat→ssn→fyMonth→{MQ,MV}
  try {
    const mRes = await pool.request().query(`
      SELECT r.ST_CD, pm.DIV, pm.SUB_DIV, pm.MAJ_CAT, pm.SSN, r.FY_MONTH,
             SUM(ISNULL(r.LYSP_SALE_Q,0)) AS MQ, SUM(ISNULL(r.LYSP_SALE_V,0)) AS MV
      FROM dbo.AUTO_DISP_PLAN_MONTH_WISE_REF_DATA r WITH (NOLOCK)
      INNER JOIN dbo.PRODUCT_MASTER pm WITH (NOLOCK) ON pm.MAJ_CAT = r.MAJ_CAT
      WHERE r.FY_YEAR = '${fyClean}' AND pm.DIV IS NOT NULL AND pm.DIV <> '' ${stFilt}
      GROUP BY r.ST_CD, pm.DIV, pm.SUB_DIV, pm.MAJ_CAT, pm.SSN, r.FY_MONTH
    `);
    for (const r of mRes.recordset) {
      const mc = r.MAJ_CAT || '_ALL';
      if (!monthlyMap[r.ST_CD]) monthlyMap[r.ST_CD] = {};
      if (!monthlyMap[r.ST_CD][r.DIV]) monthlyMap[r.ST_CD][r.DIV] = {};
      if (!monthlyMap[r.ST_CD][r.DIV][r.SUB_DIV]) monthlyMap[r.ST_CD][r.DIV][r.SUB_DIV] = {};
      if (!monthlyMap[r.ST_CD][r.DIV][r.SUB_DIV][mc]) monthlyMap[r.ST_CD][r.DIV][r.SUB_DIV][mc] = {};
      if (!monthlyMap[r.ST_CD][r.DIV][r.SUB_DIV][mc][r.SSN]) monthlyMap[r.ST_CD][r.DIV][r.SUB_DIV][mc][r.SSN] = {};
      monthlyMap[r.ST_CD][r.DIV][r.SUB_DIV][mc][r.SSN][r.FY_MONTH] = { MQ: safe(r.MQ), MV: safe(r.MV) };
    }
  } catch (_) {}

  // Product Master extra columns (ACP, ASP, DENSITY_7FT, ACC_DENSITY, MAJ_CAT_ST)
  let pmMap = {};  // majCat → ssn → {ACP, ASP, DENSITY_7FT, ACC_DENSITY, MAJ_CAT_ST}
  try {
    const pmRes = await pool.request().query(`
      SELECT MAJ_CAT, SSN,
             MAX(ISNULL(ACP,0)) AS ACP, MAX(ISNULL(ASP,0)) AS ASP,
             MAX(ISNULL(DENSITY_7FT,0)) AS DENSITY_7FT,
             MAX(ISNULL(ACC_DENSITY,0)) AS ACC_DENSITY,
             MAX(ISNULL(MAJ_CAT_ST,'')) AS MAJ_CAT_ST
      FROM dbo.PRODUCT_MASTER WITH (NOLOCK)
      WHERE MAJ_CAT IS NOT NULL AND SSN IS NOT NULL AND SSN <> ''
      GROUP BY MAJ_CAT, SSN
    `);
    for (const r of pmRes.recordset) {
      if (!pmMap[r.MAJ_CAT]) pmMap[r.MAJ_CAT] = {};
      pmMap[r.MAJ_CAT][r.SSN] = {
        ACP: safe(r.ACP), ASP: safe(r.ASP), DENSITY_7FT: safe(r.DENSITY_7FT),
        ACC_DENSITY: safe(r.ACC_DENSITY), MAJ_CAT_ST: r.MAJ_CAT_ST || '',
      };
    }
  } catch (_) {}

  // ── Build lookup maps ──────────────────────────────────────────

  // lyspMap: stCd→div→subDiv→ssn→majCat→{LYSP_SALE_V, LYSP_SALE_Q, SEG}
  const lyspMap = {};
  for (const r of lyspRes.recordset) {
    if (!lyspMap[r.ST_CD]) lyspMap[r.ST_CD] = {};
    if (!lyspMap[r.ST_CD][r.DIV]) lyspMap[r.ST_CD][r.DIV] = {};
    if (!lyspMap[r.ST_CD][r.DIV][r.SUB_DIV]) lyspMap[r.ST_CD][r.DIV][r.SUB_DIV] = {};
    if (!lyspMap[r.ST_CD][r.DIV][r.SUB_DIV][r.SSN]) lyspMap[r.ST_CD][r.DIV][r.SUB_DIV][r.SSN] = {};
    const mc = r.MAJ_CAT || '_ALL';
    lyspMap[r.ST_CD][r.DIV][r.SUB_DIV][r.SSN][mc] = { LYSP_SALE_V: safe(r.LYSP_SALE_V), LYSP_SALE_Q: safe(r.LYSP_SALE_Q), SEG: r.SEG };
  }

  // lyspDivV / lyspAppV / lyspAllV
  const lyspDivV = {}, lyspAppV = {}, lyspAllV = {};
  for (const r of lyspRes.recordset) {
    if (!lyspDivV[r.ST_CD]) lyspDivV[r.ST_CD] = {};
    lyspDivV[r.ST_CD][r.DIV] = (lyspDivV[r.ST_CD][r.DIV] || 0) + safe(r.LYSP_SALE_V);
    if (app_divs.includes(r.DIV)) lyspAppV[r.ST_CD] = (lyspAppV[r.ST_CD] || 0) + safe(r.LYSP_SALE_V);
    lyspAllV[r.ST_CD] = (lyspAllV[r.ST_CD] || 0) + safe(r.LYSP_SALE_V);
  }

  // minMaxMap: div→subDiv→majCat→ssn→{MIN_FIX, MAX_FIX, GM_MIN, ...}
  const minMaxMap = {};
  for (const r of minmaxRes.recordset) {
    if (!minMaxMap[r.DIV]) minMaxMap[r.DIV] = {};
    if (!minMaxMap[r.DIV][r.SUB_DIV]) minMaxMap[r.DIV][r.SUB_DIV] = {};
    const mc = r.MAJ_CAT || '_ALL';
    if (!minMaxMap[r.DIV][r.SUB_DIV][mc]) minMaxMap[r.DIV][r.SUB_DIV][mc] = {};
    minMaxMap[r.DIV][r.SUB_DIV][mc][r.SSN] = {
      MIN_FIX: safe(r.MIN_FIX, 0), MAX_FIX: safe(r.MAX_FIX, 9999),
      GM_MIN: r.GM_MIN, GM_MAX: r.GM_MAX, GM_MIN_DIMAPUR: r.GM_MIN_DIMAPUR, GM_MAX_DIMAPUR: r.GM_MAX_DIMAPUR,
      GM_LISTING: r.GM_LISTING || '', NAT_MODEL: r.NAT_MODEL || 0, DIMAPUR_MODEL: r.DIMAPUR_MODEL || 0,
      NAT_NEW_MODEL: r.NAT_NEW_MODEL || 0, REV_MIN_FIX_1: r.REV_MIN_FIX_1, REV_MAX_FIX_1: r.REV_MAX_FIX_1,
      REV_MIN_FIX_2: r.REV_MIN_FIX_2, REV_MAX_FIX_2: r.REV_MAX_FIX_2,
    };
  }

  // modelConsMap: stCd→ssn→MODEL_CONS_PCT
  const modelConsMap = {};
  for (const r of modelConsRes.recordset) {
    if (!modelConsMap[r.ST_CD]) modelConsMap[r.ST_CD] = {};
    modelConsMap[r.ST_CD][r.SSN] = safe(r.MODEL_CONS_PCT, 0.5);
  }

  // floorsByStore: stCd→[floor rows]
  const floorsByStore = {}, storeTotals = {};
  for (const r of floorRes.recordset) {
    if (!floorsByStore[r.ST_CD]) floorsByStore[r.ST_CD] = [];
    floorsByStore[r.ST_CD].push(r);
    if (!storeTotals[r.ST_CD]) storeTotals[r.ST_CD] = { totalFlArea: 0, totalInstFix: 0 };
    storeTotals[r.ST_CD].totalFlArea  += safe(r.FL_AREA);
    storeTotals[r.ST_CD].totalInstFix += safe(r.INSTALLED_FIX);
  }

  // divFloorsMap: stCd→div→Set<FL>
  const divFloorsMap = {};
  for (const r of floorDivRes.recordset) {
    if (!divFloorsMap[r.ST_CD]) divFloorsMap[r.ST_CD] = {};
    if (!divFloorsMap[r.ST_CD][r.DIV]) divFloorsMap[r.ST_CD][r.DIV] = new Set();
    divFloorsMap[r.ST_CD][r.DIV].add(r.FL);
  }

  // storeCatMap: stCd→{flags}
  const storeCatMap = {};
  for (const r of storeCatRes.recordset) storeCatMap[r.ST_CD] = r;

  // oldFixMap: stCd→fl→div→subDiv→majCat→ssn→OLD_FIX
  const oldFixMap = {};
  for (const r of oldFixRes.recordset) {
    const mc = r.MAJ_CAT || '_ALL';
    if (!oldFixMap[r.ST_CD]) oldFixMap[r.ST_CD] = {};
    if (!oldFixMap[r.ST_CD][r.FL]) oldFixMap[r.ST_CD][r.FL] = {};
    if (!oldFixMap[r.ST_CD][r.FL][r.DIV]) oldFixMap[r.ST_CD][r.FL][r.DIV] = {};
    if (!oldFixMap[r.ST_CD][r.FL][r.DIV][r.SUB_DIV]) oldFixMap[r.ST_CD][r.FL][r.DIV][r.SUB_DIV] = {};
    if (!oldFixMap[r.ST_CD][r.FL][r.DIV][r.SUB_DIV][mc]) oldFixMap[r.ST_CD][r.FL][r.DIV][r.SUB_DIV][mc] = {};
    oldFixMap[r.ST_CD][r.FL][r.DIV][r.SUB_DIV][mc][r.SSN] = safe(r.OLD_FIX);
  }

  // storeInfo: stCd→{STATE, STORE_STATUS}
  const storeInfo = {};
  for (const r of floorRes.recordset) storeInfo[r.ST_CD] = { STATE: r.STATE || r.STAT, STORE_STATUS: r.STORE_STATUS };

  // ── BGT_FIX_FRAC per stCd × div ───────────────────────────────
  const bgtFrac = {};
  const oldFracByStateDivAcc = {};
  for (const stCd of Object.keys(lyspDivV)) {
    const info = storeInfo[stCd] || {};
    const appV = lyspAppV[stCd] || 0, allV = lyspAllV[stCd] || 0;
    if (!bgtFrac[stCd]) bgtFrac[stCd] = {};
    for (const div of Object.keys(lyspDivV[stCd])) {
      const divV = lyspDivV[stCd][div] || 0;
      const frac = app_divs.includes(div) ? safeDiv(divV, appV) : safeDiv(divV, allV);
      bgtFrac[stCd][div] = frac;
      if (info.STORE_STATUS === 'OLD' && app_divs.includes(div)) {
        const state = info.STATE || '_ALL';
        if (!oldFracByStateDivAcc[state]) oldFracByStateDivAcc[state] = {};
        if (!oldFracByStateDivAcc[state][div]) oldFracByStateDivAcc[state][div] = [];
        oldFracByStateDivAcc[state][div].push(frac);
      }
    }
  }
  const peerFracAvg = {};
  for (const [state, dm] of Object.entries(oldFracByStateDivAcc)) {
    peerFracAvg[state] = {};
    for (const [div, fracs] of Object.entries(dm))
      peerFracAvg[state][div] = fracs.length ? fracs.reduce((s, v) => s + v, 0) / fracs.length : 0;
  }
  for (const stCd of Object.keys(floorsByStore)) {
    const info = storeInfo[stCd] || {};
    if (info.STORE_STATUS === 'OLD') continue;
    const state = info.STATE || '_ALL';
    if (!bgtFrac[stCd]) bgtFrac[stCd] = {};
    for (const div of app_divs)
      if (!bgtFrac[stCd][div])
        bgtFrac[stCd][div] = peerFracAvg[state]?.[div] ?? peerFracAvg['_ALL']?.[div] ?? (1 / app_divs.length);
  }

  // ── Build result rows ──────────────────────────────────────────
  const resultRows = [];

  // preview_limit: only compute first N stores (used to validate before full save)
  let storeEntries = Object.entries(floorsByStore);
  const totalStores = storeEntries.length;
  if (preview_limit > 0) storeEntries = storeEntries.slice(0, preview_limit);

  for (const [stCd, floors] of storeEntries) {
    const totals   = storeTotals[stCd] || { totalFlArea: 0, totalInstFix: 0 };
    const stDivV   = lyspDivV[stCd]   || {};
    const stFracMap = bgtFrac[stCd]   || {};
    const stAllV   = lyspAllV[stCd]   || 0;
    const firstFloor = floors[0];
    const APF = safeDiv(safe(firstFloor.ST_AREA), safe(firstFloor.ST_TTL_FIX));
    const storeCat = storeCatMap[stCd] || {};

    // BGT_FIX_ABS per div
    const divBgtAbs = {}, divBgtAdj = {};
    for (const div of Object.keys(stFracMap)) {
      const unifiedFrac = safeDiv(stDivV[div] || 0, stAllV);
      divBgtAbs[div] = unifiedFrac * totals.totalInstFix;
      divBgtAdj[div] = divBgtAbs[div];
    }

    // Floor-DIV assignment: per-div, determine which floors it occupies and their total area
    const stDivFloors = divFloorsMap[stCd] || {};
    const divFlAreaSum = {};  // div→total FL_AREA for assigned floors
    for (const div of Object.keys(divBgtAdj)) {
      const assigned = stDivFloors[div];
      divFlAreaSum[div] = assigned
        ? floors.filter(f => assigned.has(f.FL)).reduce((s, f) => s + safe(f.FL_AREA), 0)
        : totals.totalFlArea;
      if (!divFlAreaSum[div]) divFlAreaSum[div] = totals.totalFlArea;
    }

    const getNewFixAtFl = (div, fl) => {
      const assigned = stDivFloors[div];
      if (assigned && !assigned.has(fl)) return 0;
      return safeDiv((divBgtAdj[div] || 0) * safe(floors.find(f => f.FL === fl)?.FL_AREA || 0), divFlAreaSum[div] || totals.totalFlArea);
    };

    // SALE_CONT_PCT (store-level, constant across floors)
    const stLyspMENS   = stDivV['MENS']   || 0;
    const stLyspLADIES = stDivV['LADIES'] || 0;
    const stLyspKIDS   = stDivV['KIDS']   || 0;
    const stLyspGM     = stDivV['GM']     || 0;
    const stLyspMain   = stLyspMENS + stLyspLADIES + stLyspKIDS + stLyspGM;

    const stRows = [];  // all rows for this store (built across all floors)

    for (const floor of floors) {
      const FL            = floor.FL;
      const INSTALLED_FIX = safe(floor.INSTALLED_FIX);
      const FL_AREA       = safe(floor.FL_AREA);
      const ST_AREA       = safe(floor.ST_AREA);
      const ST_TTL_FIX    = safe(floor.ST_TTL_FIX);
      const flFrac        = totals.totalFlArea ? FL_AREA / totals.totalFlArea : 1;

      // Floor-level div allocation totals (for FIX_CONT_PCT columns)
      const flMens   = getNewFixAtFl('MENS',   FL);
      const flLadies = getNewFixAtFl('LADIES', FL);
      const flKids   = getNewFixAtFl('KIDS',   FL);
      const flGm     = getNewFixAtFl('GM',     FL);
      const flMain   = flMens + flLadies + flKids + flGm;

      const floorSubRows = [];
      const stLyspDivMap = lyspMap[stCd] || {};

      for (const [div, subDivMap] of Object.entries(stLyspDivMap)) {
        // Skip this div on this floor if not assigned
        const assigned = stDivFloors[div];
        if (assigned && !assigned.has(FL)) continue;

        const bgtFracDiv = stFracMap[div] || 0;
        const bgtAbsDiv  = divBgtAbs[div] || 0;
        const bgtAdjDiv  = divBgtAdj[div] || 0;
        const divTotalV  = stDivV[div]    || 0;

        const newFixFlDiv = safeDiv(bgtAdjDiv * FL_AREA, divFlAreaSum[div] || totals.totalFlArea);

        for (const [subDiv, ssnMap] of Object.entries(subDivMap)) {
          const subDivTotalV = Object.values(ssnMap)
            .flatMap(mc => Object.values(mc))
            .reduce((s, e) => s + e.LYSP_SALE_V, 0);
          const lyspSubdivShare = safeDiv(subDivTotalV, divTotalV);

          for (const [ssn, majCatMap] of Object.entries(ssnMap)) {
            for (const [majCat, lyspData] of Object.entries(majCatMap)) {
              const { LYSP_SALE_V, LYSP_SALE_Q, SEG } = lyspData;
              const MAJ_CAT   = majCat === '_ALL' ? null : majCat;
              const ssnShare  = safeDiv(LYSP_SALE_V, divTotalV);
              const mc        = majCat;

              // Min-max (floor-scaled)
              const mmByCat  = minMaxMap[div]?.[subDiv]?.[mc];
              const mmRaw    = mmByCat?.[ssn] || mmByCat?.['A'] || { MIN_FIX: 0, MAX_FIX: 9999 };
              const mmFl     = { MIN_FIX: mmRaw.MIN_FIX * flFrac, MAX_FIX: mmRaw.MAX_FIX * flFrac };

              // PM extra columns
              const pmData   = pmMap[MAJ_CAT || '']?.[ssn] || pmMap['']?.[ssn] || { ACP: 0, ASP: 0, DENSITY_7FT: 0, ACC_DENSITY: 0, MAJ_CAT_ST: '' };

              // Season data
              const rowMonthly = monthlyMap[stCd]?.[div]?.[subDiv]?.[mc]?.[ssn] || {};
              const s1 = seasonAvg(rowMonthly, S1_FY);
              const s2 = seasonAvg(rowMonthly, S2_FY);
              const s3 = seasonAvg(rowMonthly, S3_FY);

              // Old fix
              const OLD_FIX = safe(oldFixMap[stCd]?.[FL]?.[div]?.[subDiv]?.[mc]?.[ssn] ??
                                   oldFixMap[stCd]?.[FL]?.[div]?.[subDiv]?.['_ALL']?.[ssn], 0);

              const modelCons = modelConsMap[stCd]?.[ssn] ?? 0.5;
              const RAW_FIX         = newFixFlDiv * ssnShare;
              const CONSTRAINED_FIX = Math.max(mmFl.MIN_FIX, Math.min(mmFl.MAX_FIX, RAW_FIX));

              floorSubRows.push({
                PLAN_DT: planDt, ST_CD: stCd, ST_NM: floor.ST_NM || '',
                ST_OP_DATE: floor.OP_DT || null, FL, STAT: floor.STAT || '', STATE: floor.STATE || '',
                SEG, DIV: div, SUB_DIV: subDiv, MAJ_CAT, SSN: ssn,
                LYSP_SALE_Q, LYSP_SALE_V, INSTALLED_FIX, FL_AREA, ST_AREA, ST_TTL_FIX,
                MIN_FIX: mmFl.MIN_FIX, MAX_FIX: mmFl.MAX_FIX,
                MODEL_CONS_PCT: modelCons, APF, BGT_FIX_FRAC: bgtFracDiv,
                BGT_FIX_ABS: bgtAbsDiv, INPUT_FIX: null, BGT_FIX_ADJ: bgtAdjDiv,
                NEW_FIX_MENS: flMens, NEW_FIX_LADIES: flLadies, NEW_FIX_KIDS: flKids, NEW_FIX_GM: flGm,
                LYSP_SUBDIV_SHARE: lyspSubdivShare, RAW_FIX, CONSTRAINED_FIX,
                TAG_FIX_PRE_ADJ: 0, BAL_FIX_PRE_ADJ: 0, BAL_FIX_PRE_ADJ_PCT: 0,
                BAL_FIX_PRE_ADJ_NEG: 0, BAL_FIX_PRE_ADJ_POS: 0,
                TAG_FIX_ADJ: 0, BAL_FIX_ADJ: 0, BAL_FIX_ADJ_PCT: 0, DIFF: null,
                FIX_CONT_PCT_MENS: safeDiv(flMens, flMain), FIX_CONT_PCT_LADIES: safeDiv(flLadies, flMain),
                FIX_CONT_PCT_KIDS: safeDiv(flKids, flMain), FIX_CONT_PCT_GM: safeDiv(flGm, flMain),
                SALE_CONT_PCT_MENS: safeDiv(stLyspMENS, stLyspMain), SALE_CONT_PCT_LADIES: safeDiv(stLyspLADIES, stLyspMain),
                SALE_CONT_PCT_KIDS: safeDiv(stLyspKIDS, stLyspMain), SALE_CONT_PCT_GM: safeDiv(stLyspGM, stLyspMain),
                FIX_SUBDIV: 0, FIX_MODEL_CONS: 0,
                // Product master
                ACP: pmData.ACP, ASP: pmData.ASP, DENSITY_7FT: pmData.DENSITY_7FT,
                ACC_DENSITY: pmData.ACC_DENSITY, MAJ_CAT_ST: pmData.MAJ_CAT_ST,
                FINAL_FLR: FL,
                // Store category flags
                NON_GM_ST: storeCat.NON_GM_ST || 0, NON_GM_ST_CAT: storeCat.NON_GM_ST_CAT || null,
                MO_ST_ONLY: storeCat.MO_ST_ONLY || 0, MO_ST_CAT_LIST: storeCat.MO_ST_CAT_LIST || null,
                DIMAPUR_MODEL_ST: storeCat.DIMAPUR_MODEL_ST || 0, HIGH_ROI_CAT: storeCat.HIGH_ROI_CAT || null,
                BOOK_FOLD_ST: storeCat.BOOK_FOLD_ST || 0, BOOK_FOLD_CAT: storeCat.BOOK_FOLD_CAT || null,
                NON_STR_CAP_ST: storeCat.NON_STR_CAP_ST || 0, BGT_STR: storeCat.BGT_STR || null,
                // GM min-max
                GM_MIN: mmRaw.GM_MIN != null ? mmRaw.GM_MIN * flFrac : null,
                GM_MAX: mmRaw.GM_MAX != null ? mmRaw.GM_MAX * flFrac : null,
                GM_MIN_DIMAPUR: mmRaw.GM_MIN_DIMAPUR != null ? mmRaw.GM_MIN_DIMAPUR * flFrac : null,
                GM_MAX_DIMAPUR: mmRaw.GM_MAX_DIMAPUR != null ? mmRaw.GM_MAX_DIMAPUR * flFrac : null,
                GM_LISTING: mmRaw.GM_LISTING || null, NAT_MODEL: mmRaw.NAT_MODEL || 0,
                DIMAPUR_MODEL: mmRaw.DIMAPUR_MODEL || 0, NAT_NEW_MODEL: mmRaw.NAT_NEW_MODEL || 0,
                REV_MIN_FIX_1: mmRaw.REV_MIN_FIX_1, REV_MAX_FIX_1: mmRaw.REV_MAX_FIX_1,
                REV_MIN_FIX_2: mmRaw.REV_MIN_FIX_2, REV_MAX_FIX_2: mmRaw.REV_MAX_FIX_2,
                // Old fix
                OLD_FIX,
                TTL_SALES_Q_4M: last4Months.reduce((s, m) => s + (rowMonthly[m]?.MQ || 0), 0),
                // Season metrics (pre-computed, GP PSF filled post-balance; GM null until GM data loaded)
                S1_SALE_Q_AVG: s1.MQ, S1_SALE_V_AVG: s1.MV, S1_GM_V_AVG: 0, S1_GM_PCT: 0,
                S2_SALE_Q_AVG: s2.MQ, S2_SALE_V_AVG: s2.MV, S2_GM_V_AVG: 0, S2_GM_PCT: 0,
                S3_SALE_Q_AVG: s3.MQ, S3_SALE_V_AVG: s3.MV, S3_GM_V_AVG: 0, S3_GM_PCT: 0,
                // placeholders filled post-balance
                ALGO_1: RAW_FIX, ALGO_2: CONSTRAINED_FIX,
                INT_FIX_1: 0, INT_FIX_2: 0, FINAL_FIX_WO_GM: 0, FINAL_ST_MODEL_FIX: 0, FLR_BLC_APP: 0,
                DISP_PCT: 0, STR_FIX_4M: null, ALGO_FIX: 0, ALGO_FIX_STR_CAP: 0,
                FIX_DEC_STR_CAP: 0, FIX_INC: 0, FIX_DEC: 0,
                DNSTY_BOOK_FOLD: 0, DNSTY_NRML: 0, FINAL_DNSTY: 0, BASE_PSF_ACH_PCT: 0,
                PER_FIX_STK_PSF: 0, MIN_FLR_PSF_ACH_PCT: 0,
                MODEL_PCT: modelCons, MIN_ST_FITMENT_FIX: 0, MIN_ST_FITMENT_FIX_ROFF: 0,
                MIN_ST_FITMENT_WITH_MIN: 0, REV_0: null, REV_1: null, REV_2: null, REV_3: null,
                MIN_FIX_AT_FLR: mmFl.MIN_FIX, FLR_FIX_DIFF: 0, FINAL_ALGO_FIX: 0, BM_INPUT: null, REMARKS: null,
                SUBDIV_FIX_FINAL: 0, FINAL_FIX_INT: 0, FINAL_FIX_ROFF: 0, ALGO_FIX_MAX_CAP: 0,
                ALGO_FIX_STR_CAP_V2: 0, ALGO_4_FIX: 0, ADD_FIX_TAGGED: 0,
                MIN_FIX_TO_ALLOT: mmFl.MIN_FIX, TAGGED_FIX: 0, FINAL_FIX_GM_INC: 0, FINAL_FIX_WITH_INC: 0,
                INITIAL_DISP_Q: 0, INITIAL_DENSITY_CONS_PCT: 0, DISP_PCT_NM_SALES: 0,
                FINAL_DENSITY_CONS_PCT: 0, FINAL_DISP_QTY: 0,
                OLD_VS_NEW: 0, OLD_VS_NEW_PCT: 0, OLD_FIX_ST: 0, NEW_FIX_ST: 0,
                S1_FIX_CONT_PCT: 0, S1_SALE_CONT_PCT: 0, S1_GP_PSF: 0, S1_FLR_GP_PSF: 0,
                S1_ALGO_INI: RAW_FIX, S1_ALGO_FIN: CONSTRAINED_FIX, S1_AUTO_FIX: 0,
                S2_FIX_CONT_PCT: 0, S2_SALE_CONT_PCT: 0, S2_GP_PSF: 0, S2_FLR_GP_PSF: 0,
                S2_ALGO_INI: RAW_FIX, S2_ALGO_FIN: CONSTRAINED_FIX, S2_AUTO_FIX: 0,
                S3_FIX_CONT_PCT: 0, S3_SALE_CONT_PCT: 0, S3_GP_PSF: 0, S3_FLR_GP_PSF: 0,
                S3_ALGO_INI: RAW_FIX, S3_ALGO_FIN: CONSTRAINED_FIX, S3_AUTO_FIX: 0,
              });
            }
          }
        }
      }  // end div loop

      // ── Balance adjustment per floor ───────────────────────────
      const TAG_PRE = floorSubRows.reduce((s, r) => s + r.CONSTRAINED_FIX, 0);
      const BAL_PRE = INSTALLED_FIX - TAG_PRE;
      const BAL_NEG = Math.min(0, BAL_PRE), BAL_POS = Math.max(0, BAL_PRE);
      let fixSubdivArr = floorSubRows.map(r => r.CONSTRAINED_FIX);

      if (Math.abs(BAL_PRE) > 0.001) {
        if (BAL_PRE > 0) {
          const totalRaw = floorSubRows.reduce((s, r) => s + r.RAW_FIX, 0);
          if (totalRaw > 0) {
            let rem = BAL_PRE;
            for (let i = 0; i < floorSubRows.length; i++) {
              const r = floorSubRows[i];
              const target = r.CONSTRAINED_FIX + BAL_PRE * (r.RAW_FIX / totalRaw);
              fixSubdivArr[i] = Math.min(r.MAX_FIX, target);
              rem -= (fixSubdivArr[i] - r.CONSTRAINED_FIX);
            }
            if (rem > 0.001) {
              const el = floorSubRows.map((r, i) => ({ i, cap: r.MAX_FIX - fixSubdivArr[i] })).filter(x => x.cap > 0);
              const tc = el.reduce((s, x) => s + x.cap, 0);
              if (tc > 0) for (const x of el) fixSubdivArr[x.i] += Math.min(x.cap, rem * (x.cap / tc));
            }
          }
        } else {
          const absBal = Math.abs(BAL_PRE);
          const el = floorSubRows.map((r, i) => ({ i, slack: r.CONSTRAINED_FIX - r.MIN_FIX })).filter(x => x.slack > 0);
          const ts = el.reduce((s, x) => s + x.slack, 0);
          if (ts > 0) for (const x of el) fixSubdivArr[x.i] = floorSubRows[x.i].CONSTRAINED_FIX - Math.min(x.slack, absBal * (x.slack / ts));
        }
      }

      const TAG_ADJ = fixSubdivArr.reduce((s, v) => s + v, 0);
      const BAL_ADJ = INSTALLED_FIX - TAG_ADJ;

      // ── Post-balance: fill all computed columns ─────────────────
      floorSubRows.forEach((r, i) => {
        r.TAG_FIX_PRE_ADJ     = TAG_PRE;
        r.BAL_FIX_PRE_ADJ     = BAL_PRE;
        r.BAL_FIX_PRE_ADJ_PCT = INSTALLED_FIX ? BAL_PRE / INSTALLED_FIX : 0;
        r.BAL_FIX_PRE_ADJ_NEG = BAL_NEG;
        r.BAL_FIX_PRE_ADJ_POS = BAL_POS;
        r.TAG_FIX_ADJ         = TAG_ADJ;
        r.BAL_FIX_ADJ         = BAL_ADJ;
        r.BAL_FIX_ADJ_PCT     = INSTALLED_FIX ? BAL_ADJ / INSTALLED_FIX : 0;
        r.FIX_SUBDIV          = fixSubdivArr[i];
        r.FIX_MODEL_CONS      = fixSubdivArr[i] * r.MODEL_CONS_PCT;

        // Algorithm intermediate
        r.INT_FIX_1           = r.FIX_SUBDIV;
        r.INT_FIX_2           = Math.round(r.FIX_SUBDIV);
        r.FLR_BLC_APP         = BAL_ADJ;

        // Store capacity
        const ALGO_FIX        = Math.round(r.FIX_SUBDIV);
        r.ALGO_FIX            = ALGO_FIX;
        const bgtStr          = safe(r.BGT_STR);
        const rowShare        = safeDiv(r.LYSP_SALE_V, stAllV);
        const strCap          = (r.NON_STR_CAP_ST || !bgtStr) ? ALGO_FIX : Math.min(ALGO_FIX, Math.round(bgtStr * rowShare));
        r.ALGO_FIX_STR_CAP    = strCap;
        r.STR_FIX_4M          = bgtStr ? Math.round(bgtStr * rowShare) : null;
        r.FIX_DEC_STR_CAP     = ALGO_FIX - strCap;
        r.FIX_INC             = Math.max(0, ALGO_FIX - r.CONSTRAINED_FIX);
        r.FIX_DEC             = Math.max(0, r.CONSTRAINED_FIX - ALGO_FIX);
        r.FINAL_FIX_WO_GM     = ALGO_FIX;

        // Model fitment
        const minFitFix       = ALGO_FIX * r.MODEL_CONS_PCT * 2;
        r.MIN_ST_FITMENT_FIX  = minFitFix;
        r.MIN_ST_FITMENT_FIX_ROFF = Math.round(minFitFix);
        r.MIN_ST_FITMENT_WITH_MIN = Math.max(r.MIN_FIX, r.MIN_ST_FITMENT_FIX_ROFF);
        r.FINAL_ST_MODEL_FIX  = r.MIN_ST_FITMENT_WITH_MIN;
        // REV_0–3: distinct revision passes (REV_0=post-minmax, REV_1=model-fitment, REV_2=str-cap, REV_3=final)
        r.REV_0               = r.CONSTRAINED_FIX;
        r.REV_1               = r.MIN_ST_FITMENT_WITH_MIN;
        r.REV_2               = strCap;
        r.FLR_FIX_DIFF        = ALGO_FIX - r.MIN_FIX_AT_FLR;
        r.FINAL_ALGO_FIX      = Math.max(r.MIN_ST_FITMENT_WITH_MIN, strCap);
        r.REV_3               = r.FINAL_ALGO_FIX;
        r.INPUT_FIX           = r.FINAL_ALGO_FIX;  // default: system recommendation

        // Bottom-up
        r.SUBDIV_FIX_FINAL    = r.FIX_SUBDIV;
        r.FINAL_FIX_INT       = r.FINAL_ALGO_FIX;
        r.FINAL_FIX_ROFF      = Math.round(r.FINAL_ALGO_FIX);
        r.ALGO_FIX_MAX_CAP    = Math.min(ALGO_FIX, r.MAX_FIX);
        r.ALGO_FIX_STR_CAP_V2 = strCap;
        r.ALGO_4_FIX          = strCap;  // str-cap constrained (before model-fitment floor)
        r.ADD_FIX_TAGGED      = Math.max(0, r.FINAL_ALGO_FIX - ALGO_FIX);
        r.TAGGED_FIX          = r.FINAL_ALGO_FIX;
        r.FINAL_FIX_GM_INC    = r.FINAL_ALGO_FIX;
        r.FINAL_FIX_WITH_INC  = r.FINAL_ALGO_FIX;

        // Density
        r.DNSTY_NRML          = r.ACC_DENSITY;
        r.DNSTY_BOOK_FOLD     = r.BOOK_FOLD_ST ? r.ACC_DENSITY * 1.2 : r.ACC_DENSITY;
        r.FINAL_DNSTY         = r.BOOK_FOLD_ST ? r.DNSTY_BOOK_FOLD : r.DNSTY_NRML;
        r.BASE_PSF_ACH_PCT    = safeDiv(ALGO_FIX * r.FINAL_DNSTY, FL_AREA);
        r.PER_FIX_STK_PSF     = r.FINAL_DNSTY;
        r.MIN_FLR_PSF_ACH_PCT = safeDiv(r.MIN_FIX * r.FINAL_DNSTY, FL_AREA);

        // Display qty
        r.INITIAL_DISP_Q          = r.FINAL_ALGO_FIX * r.FINAL_DNSTY;
        r.INITIAL_DENSITY_CONS_PCT = r.FINAL_DNSTY;
        r.DISP_PCT                 = safeDiv(r.FINAL_ALGO_FIX * r.FINAL_DNSTY, FL_AREA);
        r.DISP_PCT_NM_SALES        = r.TTL_SALES_Q_4M ? safeDiv(r.INITIAL_DISP_Q, r.TTL_SALES_Q_4M) : 0;
        r.FINAL_DENSITY_CONS_PCT   = r.FINAL_DNSTY;
        r.FINAL_DISP_QTY           = r.INITIAL_DISP_Q;

        // Old vs new
        r.OLD_VS_NEW     = r.FINAL_FIX_ROFF - safe(r.OLD_FIX);
        r.OLD_VS_NEW_PCT = safeDiv(r.OLD_VS_NEW, safe(r.OLD_FIX) || 1);

        // Season algo/auto fix
        r.S1_ALGO_FIN = r.ALGO_2; r.S1_AUTO_FIX = r.FINAL_ALGO_FIX;
        r.S2_ALGO_FIN = r.ALGO_2; r.S2_AUTO_FIX = r.FINAL_ALGO_FIX;
        r.S3_ALGO_FIN = r.ALGO_2; r.S3_AUTO_FIX = r.FINAL_ALGO_FIX;

        // Season GP PSF (partial; FLR_GP_PSF filled in post-store pass)
        const fa = r.FINAL_ALGO_FIX || 1, fd = r.FINAL_DNSTY || 1;
        r.S1_GP_PSF = safeDiv(r.S1_SALE_V_AVG, fa * fd);
        r.S2_GP_PSF = safeDiv(r.S2_SALE_V_AVG, fa * fd);
        r.S3_GP_PSF = safeDiv(r.S3_SALE_V_AVG, fa * fd);
      });

      stRows.push(...floorSubRows);
    }  // end floor loop

    // ── Post-store: store-level totals + floor-level aggregates ──
    const stNewFix = stRows.reduce((s, r) => s + safe(r.FINAL_FIX_ROFF), 0);
    const stOldFix = stRows.reduce((s, r) => s + safe(r.OLD_FIX), 0);

    // Floor-level total sale V per season (for FLR_GP_PSF)
    const floorGpMap = {};  // fl → {s1gv, s2gv, s3gv, area}
    for (const floor of floors) {
      const fl = floor.FL;
      const fl_area = safe(floor.FL_AREA) || 1;
      const flRows = stRows.filter(r => r.FL === fl);
      floorGpMap[fl] = {
        s1v: flRows.reduce((s, r) => s + safe(r.S1_SALE_V_AVG), 0),
        s2v: flRows.reduce((s, r) => s + safe(r.S2_SALE_V_AVG), 0),
        s3v: flRows.reduce((s, r) => s + safe(r.S3_SALE_V_AVG), 0),
        totalFix: flRows.reduce((s, r) => s + safe(r.FINAL_ALGO_FIX), 0),
        area: fl_area,
      };
    }

    stRows.forEach(r => {
      r.NEW_FIX_ST = stNewFix;
      r.OLD_FIX_ST = stOldFix;

      const fg = floorGpMap[r.FL] || { s1v: 0, s2v: 0, s3v: 0, totalFix: 1, area: 1 };
      const fd = r.FINAL_DNSTY || 1;
      r.S1_FLR_GP_PSF = safeDiv(fg.s1v, fg.totalFix * fd);
      r.S2_FLR_GP_PSF = safeDiv(fg.s2v, fg.totalFix * fd);
      r.S3_FLR_GP_PSF = safeDiv(fg.s3v, fg.totalFix * fd);

      const totalSaleV = safe(r.S1_SALE_V_AVG) + safe(r.S2_SALE_V_AVG) + safe(r.S3_SALE_V_AVG);
      r.S1_SALE_CONT_PCT = safeDiv(r.S1_SALE_V_AVG, totalSaleV);
      r.S2_SALE_CONT_PCT = safeDiv(r.S2_SALE_V_AVG, totalSaleV);
      r.S3_SALE_CONT_PCT = safeDiv(r.S3_SALE_V_AVG, totalSaleV);
      r.S1_FIX_CONT_PCT  = safeDiv(r.FINAL_ALGO_FIX, fg.totalFix);
      r.S2_FIX_CONT_PCT  = r.S1_FIX_CONT_PCT;
      r.S3_FIX_CONT_PCT  = r.S1_FIX_CONT_PCT;
    });

    resultRows.push(...stRows);
  }

  if (direct_save) {
    // Save server-side and return summary only (avoids sending huge JSON to browser)
    const savedBy = (req.user && req.user.username) || 'system';
    const result = await doSavePlanRows(pool, resultRows, planDt, fyClean, planMonths, st_cds, states, divs, savedBy, req.body.period);
    console.log(`[space-plan-export direct_save] ${result.rows_saved} rows saved in ${result.duration_ms}ms`);
    return res.json({ rows_saved: result.rows_saved, duration_ms: result.duration_ms, plan_dt: planDt, fy: fyClean, months: planMonths, direct_save: true });
  }

  res.json({
    rows:         resultRows,
    plan_dt:      planDt,
    fy:           fyClean,
    months:       planMonths,
    total:        resultRows.length,
    total_stores: totalStores,
    preview_stores: preview_limit > 0 ? storeEntries.length : totalStores,
    is_preview:   preview_limit > 0,
  });
END_REMOVED_ALGORITHM */

// ─── POST /api/saleplan/space-plan-save ───────────────────────────────────────
router.post('/space-plan-save', asyncHandler(async (req, res) => {
  const pool   = await getPool();
  const { rows, plan_dt, fy, months, st_cds, states, divs, period } = req.body;
  const savedBy = (req.user && req.user.username) || 'system';

  if (!rows || !rows.length) return res.status(400).json({ error: 'rows required' });

  const planDt = plan_dt ? String(plan_dt) : new Date().toISOString().slice(0, 10);
  console.log(`[space-plan-save] START planDt=${planDt} rows=${rows.length}`);

  const result = await doSavePlanRows(pool, rows, planDt, fy, months, st_cds, states, divs, savedBy, period);
  console.log(`[space-plan-save] ${result.rows_saved} rows saved in ${result.duration_ms}ms`);
  res.json(result);
}));


// ─── GET /api/saleplan/space-plan-save-log ────────────────────────────────────
router.get('/space-plan-save-log', asyncHandler(async (req, res) => {
  const pool = await getPool();
  try {
    // LAYOUT_JSON carries the group bands the save was written with, so the saved grid draws the
    // same banded header the run showed. COL_LENGTH guard: saves made before that column existed
    // return NULL and the grid falls back to a plain single-row header. Same guard for the
    // parking columns, which older databases will not have yet.
    const probe = await pool.request().query(`
      SELECT COL_LENGTH('dbo.SPACE_PLAN_SAVE_LOG','LAYOUT_JSON') AS L,
             COL_LENGTH('dbo.SPACE_PLAN_SAVE_LOG','STATUS')      AS S`);
    const { L, S } = probe.recordset[0];
    const layoutSel = L ? ', LAYOUT_JSON' : ', CAST(NULL AS NVARCHAR(MAX)) AS LAYOUT_JSON';
    // STATUS NULL means the row predates parking — report it as ACCEPTED so plans already in use
    // keep working instead of disappearing behind a review gate that did not exist when saved.
    const parkSel = S
      ? `, PLAN_MONTH, ISNULL(STATUS,'ACCEPTED') AS STATUS, REVIEWED_BY, REVIEWED_AT, REVIEW_NOTE`
      : `, CAST(NULL AS NVARCHAR(30)) AS PLAN_MONTH, CAST('ACCEPTED' AS NVARCHAR(20)) AS STATUS,
         CAST(NULL AS NVARCHAR(100)) AS REVIEWED_BY, CAST(NULL AS DATETIME) AS REVIEWED_AT,
         CAST(NULL AS NVARCHAR(500)) AS REVIEW_NOTE`;
    // ?status=PENDING,REJECTED filters the list; omitted returns everything.
    const want = String(req.query.status || '').split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
    const statusFilter = (S && want.length)
      ? `WHERE ISNULL(STATUS,'ACCEPTED') IN (${want.map(s => `'${sanStr(s)}'`).join(',')})`
      : '';
    const r = await pool.request().query(`
      SELECT ID, CONVERT(VARCHAR(10), PLAN_DT, 120) AS PLAN_DT, FILTER_JSON, ROW_COUNT, DURATION_MS,
             SAVED_BY, SAVED_AT, SAVE_NAME, NAT_MODEL_PERIOD, TABLE_NAME${layoutSel}${parkSel}
      FROM dbo.SPACE_PLAN_SAVE_LOG WITH (NOLOCK)
      ${statusFilter}
      ORDER BY SAVED_AT DESC
    `);
    res.json(r.recordset);
  } catch (_) { res.json([]); }
}));

// ─── POST /api/saleplan/space-plan-export-start ──────────────────────────
// Queues an export and returns its job id at once. Replaces holding a request open for
// the ~10 minutes a recompute-plus-write takes — which is what filled the engine log with
// ConnectionResetError when the browser gave up and threw the finished work away.
//
// saved_by comes from the TOKEN, so the job is owned by whoever clicked and shows up in
// their strip on any device.
router.post('/space-plan-export-start', asyncHandler(async (req, res) => {
  const { fy, months = [] } = req.body;
  if (!fy || !months.length) return res.status(400).json({ error: 'fy and months required' });
  const ML_ENGINE = process.env.ML_ENGINE_URL || 'http://localhost:8188';
  const body = { ...req.body, saved_by: (req.user && req.user.username) || 'system' };
  const up = await fetch(`${ML_ENGINE}/compute/space-plan/export-start`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    // Seconds, not minutes: this call only inserts a row and starts a thread. A long
    // timeout here would hide a hung engine behind what should be an instant response.
    signal: AbortSignal.timeout(60_000),
  });
  const data = await up.json().catch(() => ({ ok: false, error: 'engine returned no JSON' }));
  res.status(up.ok ? 200 : 502).json(data);
}));

// ─── GET /api/saleplan/space-plan-export-jobs ─────────────────────────────────
// The signed-in user's export jobs, newest first. Read STRAIGHT FROM THE DATABASE, not
// proxied to the ml-engine — the same choice /space-plan-save-job/:id makes. Progress
// then keeps rendering even while the engine is flat out writing a workbook (or down),
// which is exactly when the user is most likely to be watching it.
//
// The user comes from the TOKEN, not the query string. This endpoint answers "where is my
// export", so letting a caller name someone else would leak one user's run scope to
// another. ?user= is honoured only for an admin.
router.get('/space-plan-export-jobs', asyncHandler(async (req, res) => {
  const me = (req.user && req.user.username) || 'system';
  const isAdmin = !!(req.user && (req.user.is_admin || (req.user.permissions || []).includes('*')));
  const who = (isAdmin && req.query.user) ? String(req.query.user) : me;
  const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 8));
  const pool = await getPool();

  // Reap abandoned jobs first: a 'running' row whose writer died in an ml-engine restart
  // would otherwise show a progress bar stuck forever. A live writer updates every 4,000
  // rows, so 30 quiet minutes means it is gone.
  try {
    await pool.request().query(`
      UPDATE dbo.SPACE_PLAN_EXPORT_JOB
         SET STATUS='error', PHASE='error',
             MESSAGE='abandoned — the ml-engine restarted while writing', UPDATED_AT=GETDATE()
       WHERE STATUS='running' AND DATEDIFF(MINUTE, UPDATED_AT, GETDATE()) > 30`);
  } catch (_) { /* progress must render even if the reap fails */ }

  const r = await pool.request().input('u', sql.NVarChar(100), who).query(`
    SELECT TOP ${limit}
           ID, RUN_KEY, FMT, STATUS, PHASE, TOTAL_ROWS, WRITTEN_ROWS, FILE_BYTES,
           PLAN_MONTH, REQUESTED_BY, MESSAGE,
           CONVERT(VARCHAR(19), CREATED_AT, 120) AS CREATED_AT,
           CONVERT(VARCHAR(19), UPDATED_AT, 120) AS UPDATED_AT,
           DATEDIFF(SECOND, CREATED_AT, ISNULL(UPDATED_AT, GETDATE())) AS ELAPSED_S,
           CASE WHEN FILE_PATH IS NULL THEN 0 ELSE 1 END AS HAS_FILE
      FROM dbo.SPACE_PLAN_EXPORT_JOB WITH (NOLOCK)
     WHERE REQUESTED_BY = @u
     ORDER BY ID DESC`);

  // pct is computed here, once, so the strip and any other caller cannot disagree — and
  // so 0 total rows reads as 0 rather than dividing by zero. A running job is capped at
  // 99: the last batch and the file close still have to happen.
  const jobs = r.recordset.map(j => {
    const tot = j.TOTAL_ROWS || 0, wr = j.WRITTEN_ROWS || 0;
    return { ...j, pct: j.STATUS === 'done' ? 100 : (tot ? Math.min(99, Math.floor(wr * 100 / tot)) : 0) };
  });
  res.json({ ok: true, user: who, jobs, running: jobs.filter(j => j.STATUS === 'running').length });
}));

// ─── GET /api/saleplan/space-plan-export-job/:id/ticket ────────────────
// Mints a two-minute download ticket for one job. This call goes through normal header
// auth, so ownership is proven HERE — the file route then only has to verify the ticket.
router.get('/space-plan-export-job/:id/ticket', asyncHandler(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) return res.status(400).json({ error: 'invalid id' });
  const me = (req.user && req.user.username) || 'system';
  const isAdmin = !!(req.user && (req.user.is_admin || (req.user.permissions || []).includes('*')));
  const pool = await getPool();
  const r = await pool.request().input('id', sql.BigInt, id).query(
    `SELECT REQUESTED_BY, STATUS FROM dbo.SPACE_PLAN_EXPORT_JOB WITH (NOLOCK) WHERE ID = @id`);
  if (!r.recordset.length) return res.status(404).json({ error: 'export job not found' });
  const j = r.recordset[0];
  if (!isAdmin && j.REQUESTED_BY !== me) {
    return res.status(403).json({ error: 'that export belongs to another user' });
  }
  if (j.STATUS !== 'done') return res.status(409).json({ error: `export is ${j.STATUS}, not ready yet` });
  // Scoped to this job id and this user, and deliberately NOT a session token: it carries
  // no permissions and can do exactly one thing.
  const ticket = jwtLib.sign({ jid: id, u: me, typ: 'sp-export-dl' }, JWT_SECRET, { expiresIn: '2m' });
  res.json({ ok: true, ticket, url: `/api/saleplan/space-plan-export-job/${id}/file?t=${encodeURIComponent(ticket)}` });
}));

// ─── GET /api/saleplan/space-plan-save-job/:id  – background save job status ───
/* ─── GET /api/saleplan/space-plan-save-jobs ──────────────────────────────────
   The latest run per month, for this user. Twin of the mirror's route in
   routes/akash/spacePlan.js — same response shape, so Fixture Core reads one
   thing on both variants.

   WHAT IT IS FOR. The page knew which months were running only from its own
   `sessionStorage` copy of the batch queue. sessionStorage is scoped per tab AND
   per origin, so a refresh in another tab, a different browser or a different host
   showed "—" against a month that was mid-compute on the server. The run itself
   was never in doubt — it is a server-side job — the page just had no way to ask.

   ONE ROW PER MONTH, NOT ONE PER JOB. The page renders one row per saved month
   setup, so it wants each month's CURRENT state, not a job history: a month re-run
   three times should show the third run. ROW_NUMBER() over PLAN_MONTH ordered by ID
   picks it, and ID is an identity, so "highest id" is "most recent" without
   relying on a clock.

   PLAN_MONTH is the column that makes this possible and it was added for it
   (connection.js). NAT_MODEL_PERIOD could not stand in: several plan months share
   one model period — SEP-26 and OCT-26 both run JUL-SEP — so it names a model, not
   a month, and two rows would have claimed the same job. */
/* A DATETIME formatted from its LOCAL parts. Never hand a Date to res.json(): it
   serialises through toISOString(), so an IST 10:21 job start reaches the browser as
   04:51Z — the wrong time, and before 05:30 the wrong day. */
const spJobStamp = (v) => {
  if (!(v instanceof Date) || isNaN(v)) return v == null ? null : String(v);
  const p = n => String(n).padStart(2, '0');
  return `${v.getFullYear()}-${p(v.getMonth() + 1)}-${p(v.getDate())} `
       + `${p(v.getHours())}:${p(v.getMinutes())}:${p(v.getSeconds())}`;
};

router.get('/space-plan-save-jobs', asyncHandler(async (req, res) => {
  const all  = String(req.query.all || '') === '1';
  const by   = (req.user && req.user.username) || 'system';
  const scan = Math.min(5000, Math.max(1, parseInt(req.query.scan, 10) || 400));
  try {
    const pool = await getPool();
    const rq = pool.request();
    if (!all) rq.input('by', sql.NVarChar, by);
    const r = await rq.query(`
      SELECT PLAN_MONTH, ID, STATUS, PHASE, TOTAL_ROWS, SAVED_ROWS, TABLE_NAME, SAVE_ID,
             NAT_MODEL_PERIOD, MESSAGE, SAVED_BY, CREATED_AT, UPDATED_AT
        FROM (
          SELECT j.*, ROW_NUMBER() OVER (PARTITION BY UPPER(j.PLAN_MONTH) ORDER BY j.ID DESC) AS RN
            FROM (SELECT TOP ${scan} * FROM dbo.SPACE_PLAN_SAVE_JOB WITH (NOLOCK)
                   ORDER BY ID DESC) j
           WHERE j.PLAN_MONTH IS NOT NULL
             ${all ? '' : 'AND j.SAVED_BY = @by'}
        ) x
       WHERE RN = 1
       ORDER BY ID DESC`);

    res.json({
      ok: true, scope: all ? 'all' : 'mine', by: all ? null : by,
      jobs: r.recordset.map(j => ({
        planMonth: j.PLAN_MONTH,
        id: Number(j.ID),
        status: String(j.STATUS || '').toLowerCase(),
        phase: j.PHASE || '',
        saved: Number(j.SAVED_ROWS || 0),
        total: Number(j.TOTAL_ROWS || 0),
        saveId: j.SAVE_ID == null ? null : Number(j.SAVE_ID),
        tableName: j.TABLE_NAME || null,
        natModelPeriod: j.NAT_MODEL_PERIOD || null,
        message: j.MESSAGE || '',
        by: j.SAVED_BY || null,
        createdAt: spJobStamp(j.CREATED_AT),
        updatedAt: spJobStamp(j.UPDATED_AT),
      })),
    });
  } catch (e) {
    // A jobs strip is a convenience — it must never be what stops the page loading.
    req.log?.warn?.(`[space-plan-save-jobs] ${e.message}`);
    res.json({ ok: false, jobs: [], error: e.message });
  }
}));

router.get('/space-plan-save-job/:id', asyncHandler(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) return res.status(400).json({ error: 'invalid id' });
  try {
    const pool = await getPool();
    const r = await pool.request().input('id', sql.BigInt, id).query(
      `SELECT ID, STATUS, PHASE, TOTAL_ROWS, SAVED_ROWS, TABLE_NAME, SAVE_ID,
              NAT_MODEL_PERIOD, MESSAGE, SAVED_BY, CREATED_AT, UPDATED_AT
       FROM dbo.SPACE_PLAN_SAVE_JOB WITH (NOLOCK) WHERE ID = @id`
    );
    if (!r.recordset.length) return res.status(404).json({ error: 'job not found' });
    res.json(r.recordset[0]);
  } catch (e) { res.status(500).json({ error: e.message }); }
}));

// ─── DELETE /api/saleplan/space-plan-save-log/:id ─────────────────────────────
// Deletes a saved session: the result + month-result rows for that plan-date
// (scoped to the stores the session saved, from FILTER_JSON), plus the log row.
router.delete('/space-plan-save-log/:id', asyncHandler(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) return res.status(400).json({ error: 'invalid id' });
  const pool = await getPool();

  const look = await pool.request().input('id', sql.Int, id).query(
    `SELECT CONVERT(VARCHAR(10), PLAN_DT, 120) AS PLAN_DT, FILTER_JSON, SAVE_NAME, TABLE_NAME
     FROM dbo.SPACE_PLAN_SAVE_LOG WITH (NOLOCK) WHERE ID = @id`
  );
  if (!look.recordset.length) return res.status(404).json({ error: 'session not found' });

  const tblName = look.recordset[0].TABLE_NAME;
  if (tblName && SP_TABLE_RE.test(tblName)) {
    // Per-save physical table → drop it; ref/month rows (shared) by SAVE_ID.
    try { await pool.request().query(`IF OBJECT_ID('dbo.[${tblName}]','U') IS NOT NULL DROP TABLE dbo.[${tblName}]`); } catch (_) {}
    try { await pool.request().input('id', sql.BigInt, id).query(`DELETE FROM dbo.SPACE_PLAN_RESULT_REF WHERE SAVE_ID = @id`); } catch (_) {}
    try { await pool.request().input('id', sql.BigInt, id).query(`DELETE FROM dbo.SPACE_PLAN_MONTH_RESULT WHERE SAVE_ID = @id`); } catch (_) {}
  } else if (look.recordset[0].SAVE_NAME) {
    // Logical version (no physical table) — delete precisely by SAVE_ID.
    await pool.request().input('id', sql.BigInt, id).query(`DELETE FROM dbo.SPACE_PLAN_RESULT WHERE SAVE_ID = @id`);
    try { await pool.request().input('id', sql.BigInt, id).query(`DELETE FROM dbo.SPACE_PLAN_RESULT_REF WHERE SAVE_ID = @id`); } catch (_) {}
    try { await pool.request().input('id', sql.BigInt, id).query(`DELETE FROM dbo.SPACE_PLAN_MONTH_RESULT WHERE SAVE_ID = @id`); } catch (_) {}
  } else {
    const esc    = s => String(s).slice(0, 150).replace(/'/g, "''");
    const planDt = esc(look.recordset[0].PLAN_DT);
    let stCds = [];
    try { stCds = (JSON.parse(look.recordset[0].FILTER_JSON || '{}').st_cds) || []; } catch {}
    const stFilt = stCds.length ? `AND ST_CD IN (${stCds.map(s => `'${esc(s)}'`).join(',')})` : '';
    await pool.request().query(`DELETE FROM dbo.SPACE_PLAN_RESULT WHERE CONVERT(VARCHAR(10),PLAN_DT,120) = '${planDt}' ${stFilt} AND SAVE_ID IS NULL`);
    try { await pool.request().query(`DELETE FROM dbo.SPACE_PLAN_MONTH_RESULT WHERE CONVERT(VARCHAR(10),PLAN_DT,120) = '${planDt}' ${stFilt} AND SAVE_ID IS NULL`); } catch (_) {}
  }
  await pool.request().input('id', sql.Int, id).query(`DELETE FROM dbo.SPACE_PLAN_SAVE_LOG WHERE ID = @id`);

  res.json({ ok: true });
}));

// ─── GET /api/saleplan/space-plan-result ──────────────────────────────────────
router.get('/space-plan-result', asyncHandler(async (req, res) => {
  const pool = await getPool();
  const { plan_dt, save_id, st_cd, div, state, page = 1, limit = 500 } = req.query;
  const offset = (parseInt(page) - 1) * parseInt(limit);

  // Per-save version → its own physical table (whole table = that version).
  const { table, perSave } = await resolveResultTable(pool, save_id);
  const filters = ['1=1'];
  if (!perSave) {
    if (save_id)      filters.push(`SAVE_ID = ${parseInt(save_id, 10) || 0}`);
    else if (plan_dt) filters.push(`PLAN_DT = '${sanStr(plan_dt)}'`);
  }
  if (st_cd)   filters.push(`ST_CD LIKE '%${sanStr(st_cd)}%'`);
  if (div)     filters.push(`DIV = '${sanStr(div)}'`);
  if (state)   filters.push(`STATE = '${sanStr(state)}'`);
  // Per-column multi-select filters from the grid's header dropdowns:
  //   ?filters={"SEG":["GM"],"STAT":["OLD","NEW"]}
  // Column names are whitelisted against the table's real columns, so a crafted key cannot
  // reach the SQL. Values are escaped with sanStr, and (blank) selects NULL/''.
  const colFilters = await parseColFilters(pool, table, req.query.filters);
  filters.push(...colFilters.clauses);
  const where = `WHERE ${filters.join(' AND ')}`;

  try {
    const [cnt, data] = await Promise.all([
      pool.request().query(`SELECT COUNT(*) AS total FROM dbo.[${table}] WITH (NOLOCK) ${where}`),
      pool.request().query(`SELECT * FROM dbo.[${table}] WITH (NOLOCK) ${where}
        ORDER BY ST_CD, FL, DIV, SUB_DIV, SSN
        OFFSET ${offset} ROWS FETCH NEXT ${parseInt(limit)} ROWS ONLY`),
    ]);
    res.json({ data: data.recordset, total: cnt.recordset[0].total, page: Number(page),
               limit: Number(limit), applied_filters: colFilters.applied,
               ignored_filters: colFilters.ignored });
  } catch (_) { res.json({ data: [], total: 0, page: 1, limit: Number(limit) }); }
}));

/** Build safe WHERE clauses from a {COLUMN: [values]} map, whitelisting column names against
 *  the table itself. Returns the clauses plus what was applied/ignored so the UI can say so. */
async function parseColFilters(pool, table, raw) {
  // byCol keeps each column's clause addressable, so the distinct-values query can apply every
  // filter EXCEPT the column being listed.
  const out = { clauses: [], applied: {}, ignored: [], byCol: {} };
  if (!raw) return out;
  let map;
  try { map = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch (_) { return out; }
  if (!map || typeof map !== 'object') return out;

  const cols = (await pool.request().input('t', sql.NVarChar, table).query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME=@t AND TABLE_SCHEMA='dbo'`
  )).recordset.map(r => r.COLUMN_NAME);
  const byUpper = new Map(cols.map(c => [c.toUpperCase(), c]));

  for (const [key, vals] of Object.entries(map)) {
    const real = byUpper.get(String(key).toUpperCase());
    if (!real || !Array.isArray(vals) || !vals.length) {
      if (!real) out.ignored.push(key);
      continue;
    }
    // A blank selection means "rows where this column is empty" — NULL or ''.
    const hasBlank = vals.some(v => v === null || v === '' || v === '(blank)');
    const solid = vals.filter(v => !(v === null || v === '' || v === '(blank)'))
                      .map(v => `'${sanStr(String(v))}'`);
    const parts = [];
    if (solid.length) parts.push(`CONVERT(NVARCHAR(200), [${real}]) IN (${solid.join(',')})`);
    if (hasBlank)     parts.push(`([${real}] IS NULL OR CONVERT(NVARCHAR(200), [${real}]) = '')`);
    if (parts.length) {
      const clause = `(${parts.join(' OR ')})`;
      out.clauses.push(clause);
      out.byCol[real] = clause;
      out.applied[real] = vals;
    }
  }
  return out;
}

// ─── GET /api/saleplan/space-plan-result-distinct ──────────────────────────────
//   Distinct values of ONE column across the WHOLE session (not just the page on screen), for
//   the grid's header filter dropdown. Capped, with a total so the UI can say when it truncated.
router.get('/space-plan-result-distinct', asyncHandler(async (req, res) => {
  const pool = await getPool();
  const { save_id, plan_dt, column, search, limit = 500 } = req.query;
  if (!column) return res.status(400).json({ error: 'column required' });

  const { table, perSave } = await resolveResultTable(pool, save_id);
  const cols = (await pool.request().input('t', sql.NVarChar, table).query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME=@t AND TABLE_SCHEMA='dbo'`
  )).recordset.map(r => r.COLUMN_NAME);
  const real = cols.find(c => c.toUpperCase() === String(column).toUpperCase());
  if (!real) return res.status(404).json({ error: `Unknown column '${column}'` });

  const base = ['1=1'];
  if (!perSave) {
    if (save_id)      base.push(`SAVE_ID = ${parseInt(save_id, 10) || 0}`);
    else if (plan_dt) base.push(`PLAN_DT = '${sanStr(plan_dt)}'`);
  }
  // Other columns' active filters narrow this list too, so the options reflect what is
  // actually reachable given the rest of the selection — minus this column's own filter.
  const others = await parseColFilters(pool, table, req.query.filters);
  for (const [c, clause] of Object.entries(others.byCol)) {
    if (c.toUpperCase() !== real.toUpperCase()) base.push(clause);
  }
  if (search) base.push(`CONVERT(NVARCHAR(200), [${real}]) LIKE '%${sanStr(search)}%'`);

  const lim = Math.min(2000, Math.max(1, parseInt(limit, 10) || 500));
  try {
    const q = `
      WITH v AS (
        SELECT CASE WHEN [${real}] IS NULL OR CONVERT(NVARCHAR(200), [${real}]) = ''
                    THEN NULL ELSE CONVERT(NVARCHAR(200), [${real}]) END AS val
        FROM dbo.[${table}] WITH (NOLOCK) WHERE ${base.join(' AND ')}
      )
      SELECT val, COUNT(*) AS n FROM v GROUP BY val ORDER BY
        CASE WHEN val IS NULL THEN 1 ELSE 0 END, val`;
    const r = await pool.request().query(q);
    const all = r.recordset;
    res.json({
      ok: true, column: real,
      values: all.slice(0, lim).map(x => ({ value: x.val, count: x.n })),
      total: all.length,
      truncated: all.length > lim,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}));

// ─── GET /api/saleplan/space-plan-result-plan-dates ───────────────────────────
router.get('/space-plan-result-plan-dates', asyncHandler(async (req, res) => {
  const pool = await getPool();
  try {
    const r = await pool.request().query(`
      SELECT DISTINCT CONVERT(VARCHAR(10), PLAN_DT, 120) AS PLAN_DT
      FROM dbo.SPACE_PLAN_RESULT WITH (NOLOCK)
      ORDER BY PLAN_DT DESC
    `);
    res.json(r.recordset.map(x => x.PLAN_DT));
  } catch (_) { res.json([]); }
}));

// ─── GET /api/saleplan/space-plan-result-export  (download Excel) ─────────────
router.get('/space-plan-result-export', asyncHandler(async (req, res) => {
  const ExcelJS = require('exceljs');
  const pool    = await getPool();
  const { plan_dt, st_cd, div, state } = req.query;

  const filters = ['1=1'];
  if (plan_dt) filters.push(`PLAN_DT = '${sanStr(plan_dt)}'`);
  if (st_cd)   filters.push(`ST_CD LIKE '%${sanStr(st_cd)}%'`);
  if (div)     filters.push(`DIV = '${sanStr(div)}'`);
  if (state)   filters.push(`STATE = '${sanStr(state)}'`);
  const where = `WHERE ${filters.join(' AND ')}`;

  try {
    const r = await pool.request().query(
      `SELECT * FROM dbo.SPACE_PLAN_RESULT WITH (NOLOCK) ${where} ORDER BY ST_CD, FL, DIV, SUB_DIV, SSN`
    );
    const rows    = r.recordset;
    const XLSX    = require('xlsx');
    const headers = rows.length ? Object.keys(rows[0]) : [];
    const wsData  = [headers, ...rows.map(row => headers.map(k => row[k] ?? null))];
    const ws2     = XLSX.utils.aoa_to_sheet(wsData);
    if (headers.length) ws2['!cols'] = headers.map(() => ({ wch: 16 }));
    const wb2     = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb2, ws2, 'Space Plan Result');
    const buf     = XLSX.write(wb2, { type: 'buffer', bookType: 'xlsb' });
    res.setHeader('Content-Type', 'application/vnd.ms-excel.sheet.binary.macroEnabled.12');
    res.setHeader('Content-Disposition', `attachment; filename="space_plan_result_${plan_dt||'all'}.xlsb"`);
    res.send(buf);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}));

// ─── GET /api/saleplan/space-plan-result-agg ─────────────────────────────────
// group_by: seg | div | subdiv | majcat | store   filters: plan_dt, seg, div, sub_div, maj_cat
router.get('/space-plan-result-agg', asyncHandler(async (req, res) => {
  const pool = await getPool();
  const { plan_dt, save_id, group_by = 'seg', seg, div, sub_div, maj_cat } = req.query;
  if (!plan_dt && !save_id) return res.status(400).json({ error: 'plan_dt or save_id required' });

  const { table, perSave } = await resolveResultTable(pool, save_id);
  const esc    = s => String(s).slice(0, 150).replace(/'/g, "''");
  // Per-save table → no row filter needed (whole table is the version).
  const pdF    = perSave
    ? ''
    : (save_id
        ? `AND SAVE_ID = ${parseInt(save_id, 10) || 0}`
        : `AND CONVERT(VARCHAR(10), PLAN_DT, 120) = '${esc(plan_dt)}'`);
  const segF   = seg     ? `AND SEG     = '${esc(seg)}'`     : '';
  const divF   = div     ? `AND DIV     = '${esc(div)}'`     : '';
  const subF   = sub_div ? `AND SUB_DIV = '${esc(sub_div)}'` : '';
  const catF   = maj_cat ? `AND MAJ_CAT = '${esc(maj_cat)}'` : '';
  const extraF = `${segF} ${divF} ${subF} ${catF}`;

  // These five are LEGACY SPACE_PLAN_RESULT columns. A per-save table carries the curated Fixture
  // Core set instead and has none of them, so asking for them unconditionally made the whole query
  // fail — which the catch below then reported as "no data", leaving the By Seg / By Store tabs
  // permanently empty. Probe the resolved table and emit NULL for whatever it does not have, so the
  // dimension rows and the store/category counts come back regardless of the table's generation.
  // (The real fixture measures live on /space-plan-report-agg.)
  const LEGACY_METRICS = ['BGT_FIX_ADJ', 'FIX_SUBDIV', 'BAL_FIX_ADJ', 'LYSP_SALE_V', 'LYSP_SALE_Q'];
  let haveCols = new Set();
  try {
    const cr = await pool.request().input('t', sql.NVarChar, table).query(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME=@t AND TABLE_SCHEMA='dbo'`);
    haveCols = new Set(cr.recordset.map(r => String(r.COLUMN_NAME).toUpperCase()));
  } catch (_) { /* probe failed → treat every metric as absent rather than erroring the request */ }
  const missingMetrics = LEGACY_METRICS.filter(c => !haveCols.has(c));
  const metrics = LEGACY_METRICS
    .map(c => (haveCols.has(c) ? `SUM(ISNULL([${c}],0)) AS [${c}]` : `NULL AS [${c}]`))
    .join(', ');

  let selectSql, groupSql, orderSql;
  switch (group_by) {
    case 'seg':
      selectSql = `ISNULL(SEG,'') AS SEG, ${metrics}, COUNT(DISTINCT ST_CD) AS STORE_COUNT, COUNT(DISTINCT MAJ_CAT) AS CAT_COUNT`;
      groupSql  = `GROUP BY ISNULL(SEG,'')`;    orderSql = `ORDER BY ISNULL(SEG,'')`;   break;
    case 'div':
      selectSql = `ISNULL(SEG,'') AS SEG, ISNULL(DIV,'') AS DIV, ${metrics}, COUNT(DISTINCT ST_CD) AS STORE_COUNT`;
      groupSql  = `GROUP BY ISNULL(SEG,''), ISNULL(DIV,'')`;   orderSql = `ORDER BY ISNULL(DIV,'')`;  break;
    case 'subdiv':
      selectSql = `ISNULL(SEG,'') AS SEG, ISNULL(DIV,'') AS DIV, ISNULL(SUB_DIV,'') AS SUB_DIV, ${metrics}, COUNT(DISTINCT ST_CD) AS STORE_COUNT`;
      groupSql  = `GROUP BY ISNULL(SEG,''), ISNULL(DIV,''), ISNULL(SUB_DIV,'')`;   orderSql = `ORDER BY ISNULL(SUB_DIV,'')`;  break;
    case 'majcat':
      selectSql = `ISNULL(SEG,'') AS SEG, ISNULL(DIV,'') AS DIV, ISNULL(SUB_DIV,'') AS SUB_DIV, ISNULL(MAJ_CAT,'') AS MAJ_CAT, ${metrics}, COUNT(DISTINCT ST_CD) AS STORE_COUNT`;
      groupSql  = `GROUP BY ISNULL(SEG,''), ISNULL(DIV,''), ISNULL(SUB_DIV,''), ISNULL(MAJ_CAT,'')`;   orderSql = `ORDER BY ISNULL(MAJ_CAT,'')`;  break;
    case 'store':
      selectSql = `ISNULL(SEG,'') AS SEG, ISNULL(DIV,'') AS DIV, ISNULL(SUB_DIV,'') AS SUB_DIV, ISNULL(MAJ_CAT,'') AS MAJ_CAT, ISNULL(ST_CD,'') AS ST_CD, MAX(ISNULL(STATE,'')) AS STATE, ${metrics}`;
      groupSql  = `GROUP BY ISNULL(SEG,''), ISNULL(DIV,''), ISNULL(SUB_DIV,''), ISNULL(MAJ_CAT,''), ISNULL(ST_CD,'')`;   orderSql = `ORDER BY ISNULL(ST_CD,'')`;  break;
    case 'store_flat':
      selectSql = `ISNULL(ST_CD,'') AS ST_CD, MAX(ISNULL(STATE,'')) AS STATE, ${metrics}, COUNT(DISTINCT MAJ_CAT) AS CAT_COUNT`;
      groupSql  = `GROUP BY ISNULL(ST_CD,'')`;   orderSql = `ORDER BY ISNULL(ST_CD,'')`;  break;
    default:
      return res.status(400).json({ error: 'invalid group_by' });
  }

  try {
    const result = await pool.request().query(`
      SELECT ${selectSql} FROM dbo.[${table}] WITH (NOLOCK) WHERE 1=1 ${pdF} ${extraF} ${groupSql} ${orderSql}
    `);
    const rows = result.recordset.map(row => {
      const n = {}; for (const k of Object.keys(row)) n[k.toUpperCase()] = row[k]; return n;
    });
    // Still an array, so existing callers are unaffected, but carry what was unavailable as a
    // non-enumerable-ish sidecar the client can read if it wants to explain the blank columns.
    if (missingMetrics.length) res.set('X-SP-Missing-Metrics', missingMetrics.join(','));
    res.json(rows);
  } catch (err) {
    // Do NOT swallow this. The previous `res.json([])` here turned every failure — a missing
    // column, a bad table, a timeout — into a silent empty grid, which is exactly why the dead
    // aggregate tabs went unnoticed for so long.
    console.error(`[space-plan-result-agg] ${table} group_by=${group_by}: ${err.message}`);
    res.status(500).json({ error: err.message, table, group_by });
  }
}));

// ── Narrow one-measure exports ───────────────────────────────────────────────
//  Three buttons on the saved-plan toolbar produce a file with the SAME identity block — store
//  detail, then product hierarchy, in Fixture Core order — followed by exactly ONE data column.
//  `alts` covers the two table generations: a per-save table stores derived columns under their
//  display name ("REV DIV"), while the shared table derives them as REV_DIV in the query above.
const SAVED_PRESET_ID = [
  { band: 'A', header: 'Plan Date',    alts: ['PLAN_DT'] },
  { band: 'A', header: 'Store',        alts: ['ST_CD'] },
  { band: 'A', header: 'Store Name',   alts: ['ST_NM'] },
  { band: 'A', header: 'Opening Date', alts: ['ST_OP_DATE'] },
  { band: 'A', header: 'Floor',        alts: ['FL'] },
  { band: 'A', header: 'Stat',         alts: ['STAT'] },
  { band: 'A', header: 'State',        alts: ['STATE'] },
  { band: 'B', header: 'SEG',          alts: ['SEG'] },
  { band: 'B', header: 'DIV',          alts: ['DIV'] },
  { band: 'B', header: 'REV DIV',      alts: ['REV DIV', 'REV_DIV'] },
  { band: 'B', header: 'Sub Div',      alts: ['SUB_DIV'] },
  { band: 'B', header: 'REV SUB-DIV',  alts: ['REV SUB-DIV', 'REV_SUB_DIV'] },
  { band: 'B', header: 'Category',     alts: ['MAJ_CAT'] },
  { band: 'B', header: 'Season',       alts: ['SSN'] },
];
const SAVED_PRESET_BAND = { A: 'PART_A ST-HIRY', B: 'PART_B PARTPRODUCT HIRY' };
const SAVED_PRESETS = {
  final_fix:    { file: 'FinalFix',     header: 'FINAL FIX WITH INC (PUR)',
                  alts: ['FINAL FIX WITH INC (PUR)', 'FINAL_FIX_WITH_INC'] },
  initial_disp: { file: 'InitialDispQ', header: 'INITIAL DISP-Q',
                  alts: ['INITIAL DISP-Q', 'INITIAL_DISP_Q'] },
  final_disp:   { file: 'FinalDispQty', header: 'FINAL DISP QTY',
                  alts: ['FINAL DISP QTY', 'FINAL_DISP_QTY'] },
};

// The last calendar day of a plan month. 'AUG-26' → 2026-08-31. Falls back to the plan date's own
// month for saves made before PLAN_MONTH existed. Built from string parts and Date.UTC day-0 (the
// last day of the previous month), so no local timezone can shift it.
const PM_MON3 = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
function planMonthEnd(planMonth, planDt) {
  let y = null, m = null;
  const pm = /^([A-Za-z]{3})[-\s]?(\d{2}|\d{4})$/.exec(String(planMonth || '').trim());
  if (pm) {
    const i = PM_MON3.indexOf(pm[1].toUpperCase());
    if (i >= 0) { m = i + 1; y = pm[2].length === 2 ? 2000 + Number(pm[2]) : Number(pm[2]); }
  }
  if (y === null) {
    const d = /^(\d{4})-(\d{2})/.exec(String(planDt || '').slice(0, 10));
    if (d) { y = Number(d[1]); m = Number(d[2]); }
  }
  if (y === null) return null;
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${y}-${String(m).padStart(2, '0')}-${String(last).padStart(2, '0')}`;
}

/** PLAN_MONTH / PLAN_DT for a save, and the opening-date cut-off they imply. */
async function presetPlanWindow(pool, saveId, planDt) {
  let planMonth = null, dt = planDt || null;
  if (saveId) {
    try {
      const r = await pool.request().input('id', sql.Int, parseInt(saveId, 10) || 0).query(
        `SELECT PLAN_MONTH, CONVERT(VARCHAR(10), PLAN_DT, 120) AS PLAN_DT
         FROM dbo.SPACE_PLAN_SAVE_LOG WITH (NOLOCK) WHERE ID = @id`);
      if (r.recordset.length) { planMonth = r.recordset[0].PLAN_MONTH || null; dt = r.recordset[0].PLAN_DT || dt; }
    } catch (_) { /* fall back to whatever the caller passed */ }
  }
  return { planMonth, planDt: dt, openBy: planMonthEnd(planMonth, dt) };
}

// ─── GET /api/saleplan/space-plan-preset-view ────────────────────────────────
//  On-screen version of the three one-measure views: the store + product hierarchy followed by
//  ONE data column. Stores that open AFTER the plan month ends are left out — a store that is not
//  trading yet in the month being planned should not appear in that month's numbers. The cut-off
//  comes from the save's own PLAN_MONTH, so AUG-26 shows stores opened on or before 31-Aug-2026.
router.get('/space-plan-preset-view', asyncHandler(async (req, res) => {
  const pool = await getPool();
  const { save_id, plan_dt, preset: presetKey, page = 1, limit = 500,
          seg, div, sub_div, maj_cat, st_cd, open_all } = req.query;
  if (!save_id && !plan_dt) return res.status(400).json({ error: 'save_id or plan_dt required' });
  const preset = SAVED_PRESETS[String(presetKey || '').trim().toLowerCase()];
  if (!preset) {
    return res.status(400).json({ error: 'unknown preset', valid: Object.keys(SAVED_PRESETS) });
  }

  const ctx = await reportContext(pool, save_id, plan_dt);
  const pick = alts => alts.find(a => ctx.have.has(a.toUpperCase())) || null;
  const idCols = SAVED_PRESET_ID.map(c => ({ ...c, key: pick(c.alts) })).filter(c => c.key);
  const mKey = pick(preset.alts);
  if (!mKey) {
    return res.status(422).json({
      error: `This saved plan has no "${preset.header}" column. Re-run and save it to include that column.`,
      table: ctx.table,
    });
  }

  const { planMonth, openBy } = await presetPlanWindow(pool, save_id, plan_dt);
  const hasOpDate = ctx.have.has('ST_OP_DATE');
  // open_all=1 lets a reviewer see what the cut-off removed.
  const applyCut = hasOpDate && openBy && String(open_all || '') !== '1';
  const where = ['1=1' + ctx.session];
  if (applyCut) where.push(`[ST_OP_DATE] <= '${openBy}'`);
  for (const [v, col] of [[seg, 'SEG'], [div, 'DIV'], [sub_div, 'SUB_DIV'], [maj_cat, 'MAJ_CAT'], [st_cd, 'ST_CD']]) {
    if (v) where.push(`[${col}] = '${sanStr(v)}'`);
  }
  const whereSql = `WHERE ${where.join(' AND ')}`;

  const keys = [...idCols.map(c => c.key), mKey];
  const sel  = keys.map(k => `[${k}]`).join(', ');
  const lim  = Math.min(5000, Math.max(1, parseInt(limit, 10) || 500));
  const off  = (Math.max(1, parseInt(page, 10) || 1) - 1) * lim;

  try {
    const [cnt, data, stores] = await Promise.all([
      pool.request().query(`SELECT COUNT(*) AS N FROM dbo.[${ctx.table}] WITH (NOLOCK) ${whereSql}`),
      pool.request().query(
        `SELECT ${sel} FROM dbo.[${ctx.table}] WITH (NOLOCK) ${whereSql}
         ORDER BY ST_CD, FL, DIV, SUB_DIV, SSN
         OFFSET ${off} ROWS FETCH NEXT ${lim} ROWS ONLY`),
      // How many stores the cut-off removed, so the page can say so rather than silently
      // showing fewer rows than the saved plan holds.
      applyCut
        ? pool.request().query(
            `SELECT COUNT(DISTINCT ST_CD) AS SHOWN,
                    (SELECT COUNT(DISTINCT ST_CD) FROM dbo.[${ctx.table}] WITH (NOLOCK)
                     WHERE 1=1${ctx.session}) AS TOTAL
             FROM dbo.[${ctx.table}] WITH (NOLOCK) ${whereSql}`)
        : Promise.resolve({ recordset: [] }),
    ]);

    const columns = [
      ...idCols.map(c => ({ band: SAVED_PRESET_BAND[c.band], header: c.header, key: c.key, kind: 'id' })),
      { band: preset.header, header: preset.header, key: mKey, kind: 'num' },
    ];
    const st = stores.recordset[0] || {};
    res.json({
      ok: true, table: ctx.table, per_save: ctx.perSave,
      preset: String(presetKey).toLowerCase(), measure: mKey,
      plan_month: planMonth, open_by: applyCut ? openBy : null,
      stores_shown: st.SHOWN ?? null, stores_total: st.TOTAL ?? null,
      columns, rows: data.recordset,
      total: cnt.recordset[0].N, page: Number(page), limit: lim,
    });
  } catch (err) {
    console.error(`[space-plan-preset-view] ${ctx.table} ${presetKey}: ${err.message}`);
    res.status(500).json({ error: err.message, table: ctx.table });
  }
}));

// ─── GET /api/saleplan/space-plan-saved-export ───────────────────────────────
// type: summary | raw   preset: final_fix | initial_disp | final_disp
// filters: plan_dt, seg, div, sub_div, maj_cat, st_cd
router.get('/space-plan-saved-export', asyncHandler(async (req, res) => {
  const pool    = await getPool();
  const { plan_dt, save_id, format = 'xlsb', seg, div, sub_div, maj_cat, st_cd } = req.query;
  if (!plan_dt && !save_id) return res.status(400).json({ error: 'plan_dt or save_id required' });
  const isCsv = String(format).toLowerCase() === 'csv';

  const { table, perSave } = await resolveResultTable(pool, save_id);
  const esc     = s => String(s).slice(0, 150).replace(/'/g, "''");
  const filters = [perSave
    ? '1=1'
    : (save_id
        ? `SAVE_ID = ${parseInt(save_id, 10) || 0}`
        : `CONVERT(VARCHAR(10), PLAN_DT, 120) = '${esc(plan_dt)}'`)];
  if (seg)     filters.push(`SEG     = '${esc(seg)}'`);
  if (div)     filters.push(`DIV     = '${esc(div)}'`);
  if (sub_div) filters.push(`SUB_DIV = '${esc(sub_div)}'`);
  if (maj_cat) filters.push(`MAJ_CAT = '${esc(maj_cat)}'`);
  if (st_cd)   filters.push(`ST_CD   = '${esc(st_cd)}'`);
  // A preset export is the file version of the on-screen preset view, so it must carry the SAME
  // opening-date cut-off — otherwise the download would hold stores the view deliberately hid.
  // Only for presets: the full export keeps returning every saved row, unchanged.
  let presetOpenBy = null;
  if (SAVED_PRESETS[String(req.query.preset || '').trim().toLowerCase()]
      && String(req.query.open_all || '') !== '1') {
    const w = await presetPlanWindow(pool, save_id, plan_dt);
    presetOpenBy = w.openBy;
    if (presetOpenBy) filters.push(`ST_OP_DATE <= '${presetOpenBy}'`);
  }
  const where = `WHERE ${filters.join(' AND ')}`;

  let filename    = `SpacePlan_${(plan_dt||'').replace(/[^0-9A-Za-z]/g,'_')}.${isCsv?'csv':'xlsx'}`;

  // Summary export = the exact column set used by the Fixture Core view.
  const sumCols = [
    { header:'Plan Date',        key:'PLAN_DT',          width:12 },
    { header:'Store',            key:'ST_CD',            width:10 },
    { header:'Store Name',       key:'ST_NM',            width:22 },
    { header:'Opening Date',     key:'ST_OP_DATE',       width:14 },
    { header:'Floor',            key:'FL',               width:8  },
    { header:'Stat',             key:'STAT',             width:8  },
    { header:'State',            key:'STATE',            width:14 },
    { header:'SEG',              key:'SEG',              width:8  },
    { header:'Model Status',     key:'MODEL_STATUS',     width:13 },
    { header:'DIV',              key:'DIV',              width:10 },
    { header:'REV DIV',          key:'REV_DIV',          width:10 },
    { header:'Sub Div',          key:'SUB_DIV',          width:12 },
    { header:'REV SUB-DIV',      key:'REV_SUB_DIV',      width:12 },
    { header:'Category',         key:'MAJ_CAT',          width:24 },
    { header:'Season',           key:'SSN',              width:10 },
    { header:'SP Sale V',        key:'LYSP_SALE_V',      width:14 },
    { header:'SP Sale Q',        key:'LYSP_SALE_Q',      width:14 },
    { header:'SP Stk Q (avg)',   key:'LYSP_STK_Q',       width:14 },
    { header:'SP Stk V (avg)',   key:'LYSP_STK_V',       width:14 },
    { header:'SP GM V (avg)',    key:'LYSP_GM_V',        width:14 },
    { header:'Installed Fix',    key:'INSTALLED_FIX',    width:14 },
    { header:'FL Area',          key:'FL_AREA',          width:12 },
    { header:'ST Area',          key:'ST_AREA',          width:12 },
    { header:'ST TTL Fix',       key:'ST_TTL_FIX',       width:12 },
    { header:'APF',              key:'APF',              width:10 },
    { header:'Min Fix',          key:'MIN_FIX',          width:10 },
    { header:'Max Fix',          key:'MAX_FIX',          width:10 },
    { header:'INPUT NAT MODEL',  key:'NAT_MODEL_VAL',    width:15 },
    { header:'REV MIN-FIX 1',    key:'REV_MIN_FIX_1',    width:13 },
    { header:'REV MAX-FIX 1',    key:'REV_MAX_FIX_1',    width:13 },
    { header:'REV MIN-FIX 2',    key:'REV_MIN_FIX_2',    width:13 },
    { header:'REV MAX-FIX 2',    key:'REV_MAX_FIX_2',    width:13 },
    // The two derived model columns are stored under a key that differs from their header.
    { header:'NAT MODEL',        key:'NAT NEW MODEL',    width:12 },
    { header:'FINAL NAT MODEL',  key:'NAT MODEL',        width:15 },
    { header:'Model Key',        key:'DIM_KEY',          width:18 },
    { header:'Floor Fix',        key:'FINAL_FIX_ROFF',   width:11 },
    { header:'ACP',              key:'ACP',              width:10 },
    { header:'ASP',              key:'ASP',              width:10 },
    { header:'Density 7ft',      key:'DENSITY_7FT',      width:12 },
    { header:'ACC Density',      key:'ACC_DENSITY',      width:12 },
    { header:'MAJ CAT ST',       key:'MAJ_CAT_ST',       width:12 },
    { header:'Final Floor',      key:'FINAL_FLR',        width:12 },
    { header:'Non GM Store',     key:'NON_GM_ST',        width:12 },
    { header:'Non GM ST Cat',    key:'NON_GM_ST_CAT',    width:16 },
    { header:'MO ST Only',       key:'MO_ST_ONLY',       width:12 },
    { header:'MO ST Cat List',   key:'MO_ST_CAT_LIST',   width:18 },
    { header:'Dimapur Model ST', key:'DIMAPUR_MODEL_ST', width:16 },
    { header:'High ROI Cat',     key:'HIGH_ROI_CAT',     width:16 },
    { header:'Book Fold Cat',    key:'BOOK_FOLD_CAT',    width:16 },
    { header:'ST-FLR FIX',            key:'STORE_DIV_MODEL',        width:15 },
    { header:'NAT MODEL INT FIX-1',   key:'STORE_MIN_MAX_MODEL',    width:18 },
    { header:'ST-NAT MODEL',          key:'STORE_FINAL_ROFF_MODEL', width:16 },
    { header:'ST FLR BLNC',           key:'STORE_FLOOR_BALANCE',    width:14 },
  ];
  // ── Full export — ALL columns of the backing table (dynamic, every DB column) ──
  // A per-save table is physically created in Fixture Core order (ml-engine
  // _persave_column_plan), so its own column order IS the wanted order — reordering it by
  // `sumCols` would scramble it, which is exactly what used to happen. `sumCols` then serves
  // only as the DB-name -> header label map. The shared SPACE_PLAN_RESULT fallback (older
  // saves, no per-save table) has no meaningful column order, so there it stays a preferred
  // order hint, with any unlisted DB column appended so nothing is dropped.
  // REV DIV / REV SUB-DIV are stored columns on a per-save table; on the shared table they are
  // derived here with the same rule the Fixture Core run applies (ml-engine
  // attach_derived_columns): APP keeps DIV x SUB_DIV; GM collapses to one 'GM' bucket, except
  // DIV='LS' which stays its own division at both levels.
  const revDivSql = perSave ? '' : `,
    CASE WHEN UPPER(LTRIM(RTRIM(ISNULL(SEG,'')))) <> 'GM' THEN DIV
         WHEN UPPER(LTRIM(RTRIM(ISNULL(DIV,'')))) = 'LS'  THEN DIV
         ELSE SEG END AS REV_DIV,
    CASE WHEN UPPER(LTRIM(RTRIM(ISNULL(SEG,'')))) <> 'GM' THEN SUB_DIV
         WHEN UPPER(LTRIM(RTRIM(ISNULL(DIV,'')))) = 'LS'  THEN DIV
         ELSE SEG END AS REV_SUB_DIV`;
  const dbResult = await pool.request().query(
    `SELECT *${revDivSql} FROM dbo.[${table}] WITH (NOLOCK) ${where} ORDER BY ST_CD,FL,DIV,SUB_DIV,SSN`
  );
  const allKeys     = dbResult.recordset.length ? Object.keys(dbResult.recordset[0]) : [];
  // The group bands this save was written with (ml-engine stores them on SPACE_PLAN_SAVE_LOG at
  // save time). Present → the file gets the banded two-row header AND only the columns the
  // layout names, in its order; absent (pre-LAYOUT_JSON saves) → plain single-row header.
  let savedLayout = null;
  if (perSave && save_id) {
    try {
      const lr = await pool.request().input('id', sql.Int, parseInt(save_id, 10)).query(
        `SELECT LAYOUT_JSON FROM dbo.SPACE_PLAN_SAVE_LOG WITH (NOLOCK) WHERE ID = @id`);
      const raw = lr.recordset[0] && lr.recordset[0].LAYOUT_JSON;
      if (raw) savedLayout = JSON.parse(raw);
    } catch (_) { savedLayout = null; }
  }
  // Only keep bands whose columns actually exist on this table, so a layout/table mismatch
  // degrades to fewer columns instead of writing blank ones.
  let bands = (savedLayout || [])
    .map(b => ({ band: b.band, cols: (b.cols || []).filter(k => allKeys.includes(k)) }))
    .filter(b => b.cols.length);

  const preferred   = (perSave || bands.length) ? [] : sumCols.map(c => c.key).filter(k => allKeys.includes(k));
  let keys          = bands.length
    ? bands.flatMap(b => b.cols)
    : [...preferred, ...allKeys.filter(k => !preferred.includes(k))];
  const headerMap   = Object.fromEntries(sumCols.map(c => [c.key, c.header]));
  let headers       = keys.map(k => headerMap[k] || k);
  let colDefs       = keys.map(k => ({ key: k, header: headerMap[k] || k, width: 16 }));

  // ── Preset: identity block + exactly one measure ───────────────────────────
  //   Replaces the full column set entirely, so the file is the store/product hierarchy followed
  //   by one data column and nothing else. Resolved before any byte is written, so a save that
  //   lacks the measure gets a JSON 422 rather than a truncated download.
  const preset = SAVED_PRESETS[String(req.query.preset || '').trim().toLowerCase()];
  if (preset) {
    const pick   = alts => alts.find(a => allKeys.includes(a)) || null;
    const idCols = SAVED_PRESET_ID.map(c => ({ ...c, key: pick(c.alts) })).filter(c => c.key);
    const mKey   = pick(preset.alts);
    if (!mKey) {
      return res.status(422).json({
        error: `This saved plan has no "${preset.header}" column, so that export cannot be built. `
             + 'Re-run and save the plan to include it.',
        table,
      });
    }
    bands = [
      { band: SAVED_PRESET_BAND.A, cols: idCols.filter(c => c.band === 'A').map(c => c.key) },
      { band: SAVED_PRESET_BAND.B, cols: idCols.filter(c => c.band === 'B').map(c => c.key) },
      { band: preset.header,       cols: [mKey] },
    ].filter(b => b.cols.length);
    keys     = bands.flatMap(b => b.cols);
    headers  = [...idCols.map(c => c.header), preset.header];
    colDefs  = keys.map((k, i) => ({ key: k, header: headers[i], width: i === keys.length - 1 ? 20 : 16 }));
    const stamp = String(save_id || plan_dt || '').replace(/[^0-9A-Za-z]/g, '_');
    filename = `SpacePlan_${preset.file}_${stamp}.${isCsv ? 'csv' : 'xlsx'}`;
  }
  // BIT columns come back as JS booleans; emit them as 1/0 so the file matches the Fixture Core
  // grid and the saved-plan grid instead of writing TRUE/FALSE.
  // Dates are formatted from their LOCAL components: the mssql driver returns midnight in the
  // server's zone, so toISOString() on an IST box renders 2026-02-01 as 2026-01-31 — a day early
  // on every date column.
  const ymd = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-`
                 + `${String(d.getDate()).padStart(2, '0')}`;
  // Opening Date reads dd-mon-yyyy (02-feb-2026), matching the grid and the Fixture Core
  // export. Local components for the same reason as ymd above. Other date columns keep the
  // sortable ISO form.
  const MON3_LC = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
  const DMY_COLS = new Set(['ST_OP_DATE']);
  const dmy = v => {
    if (v instanceof Date) return `${String(v.getDate()).padStart(2, '0')}-${MON3_LC[v.getMonth()]}-${v.getFullYear()}`;
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v ?? ''));
    return m ? `${m[3]}-${MON3_LC[+m[2] - 1]}-${m[1]}` : (v ?? null);
  };
  const fmtCell     = (v, k) => (DMY_COLS.has(k) && v != null) ? dmy(v)
                         : (v instanceof Date) ? ymd(v)
                         : (typeof v === 'boolean' ? (v ? 1 : 0) : (v ?? null));
  const dataRows    = dbResult.recordset.map(row => keys.map(k => fmtCell(row[k], k)));

  // ── CSV output ──────────────────────────────────────────────────────────────
  //   Row 1 repeats each band label across its span (CSV cannot merge cells), row 2 the headers.
  if (isCsv) {
    const csvEsc = v => {
      if (v == null) return '';
      const s = String(v);
      return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const lines = [];
    if (bands.length) lines.push(bands.flatMap(b => b.cols.map((_c, i) => i === 0 ? b.band : '')).map(csvEsc).join(','));
    lines.push(headers.map(csvEsc).join(','));
    for (const r of dataRows) lines.push(r.map(csvEsc).join(','));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.send('﻿' + lines.join('\r\n'));   // UTF-8 BOM so Excel reads accents correctly
  }

  // ── .xlsx output ────────────────────────────────────────────────────────────
  //   exceljs, not the `xlsx` package: it can MERGE the band cells, which is what makes the
  //   saved-plan file match the Fixture Core download and the planners' V2 workbook.
  //   WorkbookWriter streams straight into the response, so a 150k-row save is never assembled
  //   in memory — which means the headers must be set BEFORE the first byte is written.
  const ExcelJS = require('exceljs');
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: res, useStyles: true });
  const ws = wb.addWorksheet('Space Plan', {
    views: [{ state: 'frozen', ySplit: bands.length ? 2 : 1 }],
  });
  ws.columns = colDefs.map(c => ({ width: c.width || 16 }));

  if (bands.length) {
    const bandRow = ws.addRow(bands.flatMap(b => b.cols.map((_c, i) => (i === 0 ? b.band : null))));
    bandRow.height = 26;
    bandRow.eachCell({ includeEmpty: true }, cell => {
      cell.font = { bold: true };
      cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDDEBF7' } };
      cell.border = { top: { style: 'thin' }, left: { style: 'thin' },
                      bottom: { style: 'thin' }, right: { style: 'thin' } };
    });
    // Merge each band across its span. Ranges are 1-based and must be applied before commit().
    let at = 1;
    for (const b of bands) {
      if (b.cols.length > 1) ws.mergeCells(1, at, 1, at + b.cols.length - 1);
      at += b.cols.length;
    }
    bandRow.commit();
  }

  const headRow = ws.addRow(headers);
  headRow.height = 34;
  headRow.eachCell({ includeEmpty: true }, cell => {
    cell.font = { bold: true };
    cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF2F2F2' } };
    cell.border = { top: { style: 'thin' }, left: { style: 'thin' },
                    bottom: { style: 'thin' }, right: { style: 'thin' } };
  });
  headRow.commit();

  for (const r of dataRows) ws.addRow(r).commit();
  ws.commit();
  await wb.commit();          // finalizes the zip and ends the response
}));

// ─── Sample file downloads ────────────────────────────────────────────────────
// Each def carries `table` + `keyCols` so the download can become data-aware:
// when the backing table already holds rows, the file is pre-filled with ONLY
// the key column(s) (one row per existing record); empty/missing table → the
// illustrative sample rows below.
const SAMPLE_SHEETS = {
  'space-plan-store-floor-sample': {
    name: 'Store_Floor_Sample',
    table: 'SPACE_PLAN_STORE_FLOOR', keyCols: ['ST_CD','FL'],
    cols: ['ST_CD','FL','INSTALLED_FIX','FL_AREA','ST_TTL_FIX'],
    sample: [
      ['HA10','GF',120,2500,240],
      ['HA10','FF',120,2500,240],
    ],
  },
  'space-plan-min-max-sample': {
    name: 'MinMax_Sample',
    table: 'SPACE_PLAN_MIN_MAX', keyCols: ['DIV','SUB_DIV','MAJ_CAT','SSN'],
    cols: ['DIV','SUB_DIV','MAJ_CAT','SSN','MIN_FIX','MAX_FIX','REMARKS'],
    sample: [
      ['MENS','FORMAL SHIRTS','MS','A',2,20,'National standard'],
      ['MENS','CASUAL SHIRTS','MC','A',2,20,'National standard'],
    ],
  },
  'space-plan-model-cons-sample': {
    name: 'ModelCons_Sample',
    table: 'SPACE_PLAN_MODEL_CONS', keyCols: ['ST_CD','SSN'],
    cols: ['ST_CD','SSN','MODEL_CONS_PCT'],
    sample: [
      ['HA10','A',0.5],
      ['HA10','W',0.5],
    ],
  },
  'space-plan-store-cat-sample': {
    name: 'StoreCat_Sample',
    table: 'SPACE_PLAN_STORE_CAT', keyCols: ['ST_CD'],
    cols: ['ST_CD','NON_GM_ST','NON_GM_ST_CAT','MO_ST_ONLY','MO_ST_CAT_LIST','DIMAPUR_MODEL_ST','HIGH_ROI_CAT','BOOK_FOLD_ST','BOOK_FOLD_CAT','NON_STR_CAP_ST','BGT_STR'],
    sample: [
      ['HA10',0,null,0,null,0,null,0,null,0,null],
    ],
  },
};

for (const [endpoint, def] of Object.entries(SAMPLE_SHEETS)) {
  router.get(`/${endpoint}`, asyncHandler(async (req, res) => {
    // Data-aware body: existing rows → key column(s) filled, rest blank;
    // empty/missing table → the illustrative sample rows.
    let bodyRows = def.sample;
    if (def.table && def.keyCols) {
      try {
        const pool = await getPool();
        const sel  = def.keyCols.map(k => `[${k}]`).join(', ');
        const d = await pool.request().query(
          `SELECT DISTINCT ${sel} FROM dbo.${def.table} WITH (NOLOCK) ORDER BY ${sel}`);
        if (d.recordset.length) {
          bodyRows = d.recordset.map(r =>
            def.cols.map(c => (def.keyCols.includes(c) ? (r[c] ?? '') : '')));
        }
      } catch (_) { /* table missing → fall back to sample rows */ }
    }
    const ws2  = XLSX.utils.aoa_to_sheet([def.cols, ...bodyRows]);
    ws2['!cols'] = def.cols.map(() => ({ wch: 18 }));
    const wb2  = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb2, ws2, def.name);
    const buf  = XLSX.write(wb2, { type: 'buffer', bookType: 'xlsb' });
    res.setHeader('Content-Type', 'application/vnd.ms-excel.sheet.binary.macroEnabled.12');
    res.setHeader('Content-Disposition', `attachment; filename="${def.name}.xlsb"`);
    res.send(buf);
  }));
}

// ═══════════════════════════════════════════════════════════════════════════════
//  GAP REPORT  —  the GAPs block from FixtureCore_2026-07-30_AUG-26_V2.xlsb
// ═══════════════════════════════════════════════════════════════════════════════
//  Read from a SAVED session's own per-save table, never recomputed, so a gap report always
//  reconciles with the plan that was signed off.
//
//  Column names, order and arithmetic come from the "GAPs" band the business added to the
//  Fixture Core export (sheet columns 157-166). Two of those formulas were verified cell-by-cell
//  against all 1,855 data rows of that workbook, and the rest follow the same shape:
//
//      "BGT"  = FINAL FIX WITH INC (PUR) — the headline count after the three top-up passes.
//      GAP    = BGT - benchmark,  but 0 when BGT itself is 0
//      GAP %  = GAP / benchmark,  but 0 when the benchmark is 0
//
//  Verified against the workbook:
//    BGT VS MODEL FIX    = BGT - "MIN ST-FITMENT MODEL FIX"          100% of 1855 rows
//    BGT VS MODEL FIX %  = that gap / "MIN ST-FITMENT MODEL FIX"     100% of 1190 rows with a
//                          non-zero denominator; the other 663 rows read 0, not blank
//    BGT FIX VS STR CAP  = BGT - "STR FIX NEXT 4MNTH"                100% of 1853 rows ONLY with
//                          the BGT=0 guard — one row (HA10/1/LU/L_D_JKT) has BGT 0 against a
//                          STR CAP of 0.3627 and the workbook reports 0, not -0.3627. That single
//                          row is the whole evidence for the guard, so it is applied uniformly.
//
//  The AUTO FIX / LYSP AUTO FIX / MIN FIX / MAX FIX columns exist as headers in that workbook but
//  hold no formula (every data row is empty), so their benchmarks are taken from their names.
//  Note "BGT SALE VS BGT FIX" (sheet column 157) is NOT built here: in the workbook it holds only
//  the literal text "GAP" on repeated banner rows and is empty on every data row, so there is
//  nothing to derive and guessing it would be worse than leaving it out.
const GAP_BASE = 'FINAL FIX WITH INC (PUR)';

// The benchmark behind each gap column, in the workbook's own order. `bench` is either a physical
// column on the per-save table or a marker resolved per session (reference columns embed the
// user's reference name, so they are only knowable at run time).
const GAP_SPECS = [
  { label: 'MODEL FIX', bench: 'MIN ST-FITMENT MODEL FIX',
    gap: 'BGT VS MODEL FIX',      pct: 'BGT VS MODEL FIX %' },
  { label: 'AUTO FIX', bench: '@AUTOFIX_BGT',
    gap: 'BGT VS AUTO FIX',       pct: 'BGT VS AUTO FIX %' },
  { label: 'LYSP AUTO FIX', bench: '@AUTOFIX_LYSP',
    gap: 'BGT VS LYSP AUTO FIX',  pct: 'BGT VS LYSP AUTO FIX%' },
  { label: 'STR CAP', bench: 'STR FIX NEXT 4MNTH',
    gap: 'BGT FIX VS STR CAP',    pct: null },
  { label: 'MIN FIX', bench: 'MIN_FIX',
    gap: 'BGT VS MIN FIX',        pct: null },
  { label: 'MAX FIX', bench: 'MAX_FIX',
    gap: 'BGT VS MAX FIX',        pct: null },
];

// Identity columns, in Fixture Core order. Physical names on the per-save table.
const GAP_ID_COLS = [
  { key: 'ST_CD',   header: 'Store' },
  { key: 'ST_NM',   header: 'Store Name' },
  { key: 'FL',      header: 'Floor' },
  { key: 'SEG',     header: 'SEG' },
  { key: 'DIV',     header: 'DIV' },
  { key: 'SUB_DIV', header: 'Sub Div' },
  { key: 'MAJ_CAT', header: 'MAJ CAT' },
  { key: 'SSN',     header: 'Season' },
];

const num = v => {
  if (v === null || v === undefined || v === '') return 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
// The workbook reports 0 — not blank — when a benchmark is 0, so a reader cannot mistake "no
// benchmark" for "a real percentage". Matched here rather than blanking it as before.
const gapPct = (gap, compare) => (num(compare) === 0 ? 0 : gap / num(compare));
// GAP is 0 when there is no planned fixture at all. Proven on the one row of the workbook that
// discriminates (BGT 0 vs STR CAP 0.3627 reported as 0); read as "a row with no allocation has
// no gap" and applied to every benchmark for consistency.
const gapVal = (base, compare) => (num(base) === 0 ? 0 : num(base) - num(compare));

/** Resolve the reference AutoFix column for a given source (LYSP / ACT / BGT) on a saved table.
 *  Reference columns are stored under their DISPLAY header, which embeds the user's reference
 *  name (e.g. "JUL-TO-SEP(2025)LYSP Initial Algo (AutoFix)"), so the name is only knowable at
 *  run time — hence this lookup rather than a constant. */
function findRefAutoFix(columns, source) {
  const suffix = 'Initial Algo (AutoFix)';
  const hits = columns.filter(c => c.endsWith(suffix));
  const src = String(source || '').toUpperCase();
  // A name can contain more than one source token ("JUL-SEP-BGT vs LYSP"), so prefer a column
  // that mentions ONLY the source asked for before falling back to any that mentions it.
  const others = ['LYSP', 'ACT', 'BGT', '3M', '4M', 'MC'].filter(s => s !== src);
  const has = (c, s) => c.toUpperCase().includes(s);
  return hits.find(c => has(c, src) && !others.some(o => has(c, o)))
      || hits.find(c => has(c, src))
      || null;
}

/** Which physical column backs each spec for THIS session (reference names vary per run). */
function gapBenchFor(spec, refs) {
  if (spec.bench === '@AUTOFIX_BGT')  return refs.bgtCol || null;
  if (spec.bench === '@AUTOFIX_LYSP') return refs.lyspCol || null;
  return spec.bench;
}

/** Build the gap rows + the band definition for the header. */
function buildGapRows(rows, refs) {
  const specs = GAP_SPECS.map(s => ({ ...s, col: gapBenchFor(s, refs) }));

  // Identity, then the values being compared, then the GAPs block exactly as the workbook has it.
  // The benchmark values are shown because this is a standalone report — without them a reader
  // cannot see WHAT produced a gap. They do not affect any gap definition.
  const bands = [
    { band: 'IDENTITY', cols: GAP_ID_COLS.map(c => c.header) },
    { band: 'COMPARED VALUES', cols: ['BGT FIX', ...specs.map(s => s.label)] },
    { band: 'GAPs', cols: specs.flatMap(s => (s.pct ? [s.gap, s.pct] : [s.gap])) },
  ];

  const out = rows.map(r => {
    const bgt = num(r[GAP_BASE]);
    const o = {};
    for (const c of GAP_ID_COLS) o[c.header] = r[c.key] ?? '';
    o['COMPARED VALUES|BGT FIX'] = bgt;
    for (const s of specs) {
      // A benchmark whose column is absent from this session stays null so it reads as "not
      // available" instead of a 0 that looks like a real, fully-consumed benchmark.
      const has = !!s.col && r[s.col] !== undefined;
      const b = has ? num(r[s.col]) : null;
      o[`COMPARED VALUES|${s.label}`] = b;
      const g = has ? gapVal(bgt, b) : null;
      o[`GAPs|${s.gap}`] = g;
      if (s.pct) o[`GAPs|${s.pct}`] = has ? gapPct(g, b) : null;
    }
    return o;
  });

  // Flat column list in band order, each tagged with its band, for the two-row header.
  const columns = [];
  for (const b of bands) {
    for (const c of b.cols) {
      const isId = b.band === 'IDENTITY';
      const isPct = specs.some(s => s.pct === c);
      columns.push({
        band: b.band,
        header: c,
        key: isId ? c : `${b.band}|${c}`,
        kind: isId ? 'id' : (isPct ? 'pct' : 'num'),
      });
    }
  }
  return { columns, rows: out };
}

/** The value columns the gap needs from the saved table, plus identity. */
function gapSelectList(available, refs) {
  const need = [...GAP_ID_COLS.map(c => c.key), GAP_BASE];
  for (const s of GAP_SPECS) {
    const c = gapBenchFor(s, refs);
    if (c) need.push(c);
  }
  const have = new Set(available.map(c => c.toUpperCase()));
  const seen = new Set();
  const uniq = need.filter(c => (seen.has(c.toUpperCase()) ? false : seen.add(c.toUpperCase())));
  const kept = uniq.filter(c => have.has(c.toUpperCase()));
  const missing = uniq.filter(c => !have.has(c.toUpperCase()));
  return { kept, missing };
}

async function gapContext(pool, saveId) {
  const { table, perSave } = await resolveResultTable(pool, saveId);
  const colr = await pool.request().input('t', sql.NVarChar, table).query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME=@t AND TABLE_SCHEMA='dbo'`);
  const available = colr.recordset.map(r => r.COLUMN_NAME);
  const refs = {
    lyspCol: findRefAutoFix(available, 'LYSP'),
    bgtCol:  findRefAutoFix(available, 'BGT'),
  };
  const { kept, missing } = gapSelectList(available, refs);
  return { table, perSave, available, refs, lyspCol: refs.lyspCol, kept, missing };
}

// ─── GET /api/saleplan/space-plan-gap ─────────────────────────────────────────
router.get('/space-plan-gap', asyncHandler(async (req, res) => {
  const pool = await getPool();
  const { save_id, st_cd, div, state, page = 1, limit = 500 } = req.query;
  if (!save_id) return res.status(400).json({ error: 'save_id required' });

  const ctx = await gapContext(pool, save_id);
  if (!ctx.perSave) {
    return res.status(422).json({
      error: 'That session has no per-save table, so a gap report cannot be built from it. '
           + 'Re-run and save the plan to create one.',
    });
  }
  if (!ctx.kept.includes(GAP_BASE)) {
    return res.status(422).json({
      error: `This session predates the gap columns — it has no "${GAP_BASE}". `
           + 'Re-run and save the plan to include the top-up passes.',
    });
  }

  const filters = ['1=1'];
  if (st_cd) filters.push(`ST_CD LIKE '%${sanStr(st_cd)}%'`);
  if (div)   filters.push(`DIV = '${sanStr(div)}'`);
  if (state) filters.push(`STATE = '${sanStr(state)}'`);
  const where = `WHERE ${filters.join(' AND ')}`;
  const sel = ctx.kept.map(c => `[${c}]`).join(', ');
  const lim = Math.min(5000, Math.max(1, parseInt(limit, 10) || 500));
  const offset = (Math.max(1, parseInt(page, 10) || 1) - 1) * lim;

  try {
    const [cnt, data] = await Promise.all([
      pool.request().query(`SELECT COUNT(*) AS n FROM dbo.[${ctx.table}] WITH (NOLOCK) ${where}`),
      pool.request().query(`SELECT ${sel} FROM dbo.[${ctx.table}] WITH (NOLOCK) ${where}
        ORDER BY ST_CD, FL, DIV, SUB_DIV, SSN
        OFFSET ${offset} ROWS FETCH NEXT ${lim} ROWS ONLY`),
    ]);
    const built = buildGapRows(data.recordset, ctx.refs);

    // Totals over the WHOLE filtered session, not just this page — a page total would be
    // misleading on a 100k-row save. One entry per benchmark, so the summary matches the columns.
    const sumCols = [GAP_BASE, ...GAP_SPECS.map(s => gapBenchFor(s, ctx.refs))]
      .filter(c => c && ctx.kept.includes(c));
    const tot = await pool.request().query(
      `SELECT ${sumCols.map((c, i) => `SUM(ISNULL([${c}],0)) AS [S${i}]`).join(', ')}
       FROM dbo.[${ctx.table}] WITH (NOLOCK) ${where}`);
    const t = tot.recordset[0] || {};
    const sumOf = (c) => { const i = sumCols.indexOf(c); return i < 0 ? null : num(t[`S${i}`]); };

    res.json({
      ok: true,
      table: ctx.table,
      lysp_column: ctx.refs.lyspCol,
      bgt_column: ctx.refs.bgtCol,
      missing_columns: ctx.missing,
      columns: built.columns,
      rows: built.rows,
      total: cnt.recordset[0].n,
      page: Number(page),
      limit: lim,
      totals: {
        bgt_fix: sumOf(GAP_BASE),
        // Keyed by the label shown in the COMPARED VALUES band so the client needs no mapping.
        benchmarks: GAP_SPECS.map(s => ({
          label: s.label,
          column: gapBenchFor(s, ctx.refs),
          total: sumOf(gapBenchFor(s, ctx.refs)),
        })),
      },
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}));

// ─── GET /api/saleplan/space-plan-gap-export  (banded .xlsx, whole session) ───
router.get('/space-plan-gap-export', asyncHandler(async (req, res) => {
  const pool = await getPool();
  const { save_id, st_cd, div, state } = req.query;
  if (!save_id) return res.status(400).json({ error: 'save_id required' });

  const ctx = await gapContext(pool, save_id);
  if (!ctx.perSave || !ctx.kept.includes(GAP_BASE)) {
    return res.status(422).json({ error: 'This session cannot produce a gap report.' });
  }
  const filters = ['1=1'];
  if (st_cd) filters.push(`ST_CD LIKE '%${sanStr(st_cd)}%'`);
  if (div)   filters.push(`DIV = '${sanStr(div)}'`);
  if (state) filters.push(`STATE = '${sanStr(state)}'`);
  const sel = ctx.kept.map(c => `[${c}]`).join(', ');
  const data = await pool.request().query(
    `SELECT ${sel} FROM dbo.[${ctx.table}] WITH (NOLOCK) WHERE ${filters.join(' AND ')}
     ORDER BY ST_CD, FL, DIV, SUB_DIV, SSN`);
  const built = buildGapRows(data.recordset, ctx.refs);

  // Merged band row over the header row, matching the Fixture Core download.
  const bands = [];
  for (const c of built.columns) {
    const last = bands[bands.length - 1];
    if (last && last.band === c.band) last.n += 1;
    else bands.push({ band: c.band, n: 1 });
  }

  const ExcelJS = require('exceljs');
  const filename = `SpacePlanGap_${String(save_id).replace(/[^0-9A-Za-z]/g, '')}.xlsx`;
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: res, useStyles: true });
  const ws = wb.addWorksheet('Gap', { views: [{ state: 'frozen', ySplit: 2 }] });
  ws.columns = built.columns.map(() => ({ width: 16 }));

  const style = (row, argb) => {
    row.eachCell({ includeEmpty: true }, cell => {
      cell.font = { bold: true };
      cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb } };
      cell.border = { top: { style: 'thin' }, left: { style: 'thin' },
                      bottom: { style: 'thin' }, right: { style: 'thin' } };
    });
  };
  const bandRow = ws.addRow(bands.flatMap(b =>
    Array.from({ length: b.n }, (_, i) => (i === 0 ? b.band : null))));
  bandRow.height = 26; style(bandRow, 'FFDDEBF7');
  let at = 1;
  for (const b of bands) {
    if (b.n > 1) ws.mergeCells(1, at, 1, at + b.n - 1);
    at += b.n;
  }
  bandRow.commit();

  const headRow = ws.addRow(built.columns.map(c => c.header));
  headRow.height = 30; style(headRow, 'FFF2F2F2'); headRow.commit();

  for (const r of built.rows) {
    ws.addRow(built.columns.map(c => (r[c.key] === null || r[c.key] === undefined ? null : r[c.key]))).commit();
  }
  ws.commit();
  await wb.commit();
}));

// ═══════════════════════════════════════════════════════════════════════════════
//  PARKING / APPROVAL  —  a run is not a live plan until someone accepts it
// ═══════════════════════════════════════════════════════════════════════════════
//  PENDING     just saved, awaiting review on Review & Export
//  ACCEPTED    the live plan for its month; what SP Saved Plans shows
//  REJECTED    turned down; can be reverted to PENDING or deleted outright
//  SUPERSEDED  was accepted, then a newer run for the same month was accepted instead
//  A NULL status means the row predates this workflow and is treated as ACCEPTED everywhere.
const PARK_STATUSES = ['PENDING', 'ACCEPTED', 'REJECTED', 'SUPERSEDED'];

async function ensureParkingCols(pool) {
  const cols = [
    ['PLAN_MONTH', 'NVARCHAR(30)'], ['STATUS', 'NVARCHAR(20)'],
    ['REVIEWED_BY', 'NVARCHAR(100)'], ['REVIEWED_AT', 'DATETIME'],
    ['REVIEW_NOTE', 'NVARCHAR(500)'],
  ];
  for (const [c, t] of cols) {
    try {
      await pool.request().query(`
        IF NOT EXISTS (SELECT 1 FROM sys.columns
                       WHERE object_id=OBJECT_ID('dbo.SPACE_PLAN_SAVE_LOG') AND name='${c}')
          ALTER TABLE dbo.SPACE_PLAN_SAVE_LOG ADD ${c} ${t} NULL`);
    } catch (_) { /* non-fatal: the review call will report it */ }
  }
}

// ─── POST /api/saleplan/space-plan-review/:id ─────────────────────────────────
//   Body: { action: 'accept' | 'reject' | 'revert', note? }
router.post('/space-plan-review/:id', asyncHandler(async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) return res.status(400).json({ error: 'invalid id' });
  const action = String(req.body?.action || '').toLowerCase();
  const note = String(req.body?.note || '').slice(0, 500);
  const by = (req.user && req.user.username) || 'system';
  if (!['accept', 'reject', 'revert'].includes(action)) {
    return res.status(400).json({ error: "action must be 'accept', 'reject' or 'revert'" });
  }

  const pool = await getPool();
  await ensureParkingCols(pool);

  const cur = await pool.request().input('id', sql.BigInt, id).query(
    `SELECT ID, PLAN_MONTH, ISNULL(STATUS,'ACCEPTED') AS STATUS, TABLE_NAME
     FROM dbo.SPACE_PLAN_SAVE_LOG WITH (NOLOCK) WHERE ID=@id`);
  if (!cur.recordset.length) return res.status(404).json({ error: 'session not found' });
  const row = cur.recordset[0];

  // Only a rejected run can be reverted; reverting anything else would silently un-accept a
  // live plan, which is not what the button says it does.
  if (action === 'revert' && row.STATUS !== 'REJECTED') {
    return res.status(422).json({
      error: `Only a REJECTED run can be reverted — this one is ${row.STATUS}.`,
    });
  }

  const next = action === 'accept' ? 'ACCEPTED' : action === 'reject' ? 'REJECTED' : 'PENDING';
  let superseded = [];

  if (next === 'ACCEPTED' && row.PLAN_MONTH) {
    // One live plan per month: archive whatever was accepted for this month before.
    const prev = await pool.request()
      .input('m', sql.NVarChar, row.PLAN_MONTH).input('id', sql.BigInt, id)
      .query(`SELECT ID, SAVE_NAME FROM dbo.SPACE_PLAN_SAVE_LOG WITH (NOLOCK)
              WHERE PLAN_MONTH=@m AND ISNULL(STATUS,'ACCEPTED')='ACCEPTED' AND ID<>@id`);
    superseded = prev.recordset.map(r => r.ID);
    if (superseded.length) {
      await pool.request().input('m', sql.NVarChar, row.PLAN_MONTH).input('id', sql.BigInt, id)
        .query(`UPDATE dbo.SPACE_PLAN_SAVE_LOG
                SET STATUS='SUPERSEDED'
                WHERE PLAN_MONTH=@m AND ISNULL(STATUS,'ACCEPTED')='ACCEPTED' AND ID<>@id`);
    }
  }

  await pool.request()
    .input('id', sql.BigInt, id).input('s', sql.NVarChar, next)
    .input('by', sql.NVarChar, by).input('n', sql.NVarChar, note || null)
    .query(`UPDATE dbo.SPACE_PLAN_SAVE_LOG
            SET STATUS=@s, REVIEWED_BY=@by, REVIEWED_AT=GETDATE(), REVIEW_NOTE=@n
            WHERE ID=@id`);

  console.log(`[space-plan-review] ${id} ${row.STATUS} -> ${next} by ${by}`
            + (superseded.length ? ` (superseded ${superseded.join(',')})` : ''));
  /* REFRESH THE ROLLUP FOR THIS MONTH. Every transition moves it: accept swaps in a
     different save's rows, reject and revert take the month out. Scoped to the one
     PLAN_MONTH so this costs ~10 s of insert rather than the 128 s a full re-land
     takes, and awaited so the summary page is already correct on the next read.

     Deliberately NOT allowed to fail the response: the status change is committed by
     now, and a 500 here would tell a planner their accept did not work when it did. A
     stale month is logged and recoverable through
     POST /space-plan-summary/rebuild?plan_month=... */
  const rolled = row.PLAN_MONTH
    ? await spSummaryRollup.rebuildQuietly(row.PLAN_MONTH, `save ${id} -> ${next}`)
    : null;

  res.json({ ok: true, id, status: next, previous: row.STATUS,
             plan_month: row.PLAN_MONTH, superseded,
             // null means the refresh failed; the status change still stands.
             rollup: rolled ? { months: rolled.months, rows: rolled.rows } : null });
}));

// ═══════════════════════════════════════════════════════════════════════════════
//  SAVED MONTH CONFIGURATIONS  —  the Fixture Core run setup, per plan month
// ═══════════════════════════════════════════════════════════════════════════════
//  One row per plan month in dbo.SPACE_PLAN_MONTH_CONFIG: LYS months, National Model period, store
//  scope, the reference ids ticked as comparisons and the STR CAP 3M/4M selections. Reference IDs
//  point into dbo.MONTH_PLAN_REF_PERIOD, which stays the single source of truth.
const MC_TABLE = 'SPACE_PLAN_MONTH_CONFIG';
const mcMonth = m => String(m || '').trim().toUpperCase().slice(0, 30);
const jparse = (s, dflt) => { try { const v = JSON.parse(s); return v ?? dflt; } catch (_) { return dflt; } };
// A DATE from the driver is midnight in the SERVER's zone, so toISOString() would report the
// previous day on any +ve offset (2026-07-01 -> 2026-06-30T18:30Z). Format from local parts.
const mcYmd = d => {
  const x = d instanceof Date ? d : new Date(d);
  if (isNaN(x)) return null;
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
};

/** Shape one DB row into the DTO the page consumes, resolving reference ids against the live
 *  reference list so the caller can render chips AND be told which ids no longer exist. */
function mcShape(row, refById) {
  const cmpIds = jparse(row.CMP_REF_IDS_JSON, []);
  const resolve = (id) => {
    const r = refById.get(Number(id));
    return r ? { id: r.id, name: r.name, source: r.source } : null;
  };
  const refs = cmpIds.map(resolve);
  return {
    plan_month: row.PLAN_MONTH,
    plan_dt: row.PLAN_DT ? mcYmd(row.PLAN_DT) : null,
    period: row.PERIOD || '',
    fy: row.FY || '',
    months: jparse(row.MONTHS_JSON, []),
    cmp_ref_ids: cmpIds,
    calc_ref_id: row.CALC_REF_ID ?? null,
    // [{id, pct}, …]. Empty for a row written before the column existed, which the engine
    // reads as the BGT fallback.
    algo_fix_refs: jparse(row.ALGO_FIX_REFS_JSON, []),
    strcap_3m_id: row.STRCAP_3M_ID ?? null,
    strcap_4m_id: row.STRCAP_4M_ID ?? null,
    // MIN CAP gate. NULL on a row written before the column existed — the engine then falls
    // back to the latest MC reference, and to no gate at all if none has ever been saved.
    strcap_mc_id: row.STRCAP_MC_ID ?? null,
    // Which table feeds NEXT-4 / the MIN CAP gate. NULL — every row written before
    // db-script 350 — is reported as SALE_BGT, which is what those configs ran against.
    bgt_source: String(row.BGT_SOURCE || 'SALE_BGT').toUpperCase(),
    st_cds: jparse(row.ST_CDS_JSON, []),
    states: jparse(row.STATES_JSON, []),
    divs: jparse(row.DIVS_JSON, []),
    updated_by: row.UPDATED_BY || null,
    updated_at: row.UPDATED_AT || null,
    // Resolved for display, plus the ids that could not be resolved — a reference deleted after
    // the config was saved. Reported rather than dropped silently.
    refs: refs.filter(Boolean),
    missing_ref_ids: cmpIds.filter(id => !refById.has(Number(id))),
    strcap_3m: refById.get(Number(row.STRCAP_3M_ID))?.name || null,
    strcap_4m: refById.get(Number(row.STRCAP_4M_ID))?.name || null,
    strcap_mc: refById.get(Number(row.STRCAP_MC_ID))?.name || null,
  };
}

/** id -> {id,name,source} for every saved reference. */
async function mcRefIndex(pool) {
  const out = new Map();
  try {
    const r = await pool.request().query(
      `SELECT ID, NAME, SOURCE FROM dbo.MONTH_PLAN_REF_PERIOD WITH (NOLOCK)`);
    for (const x of r.recordset) out.set(x.ID, { id: x.ID, name: x.NAME, source: x.SOURCE || 'LYSP' });
  } catch (_) { /* reference table absent — configs still list, just without names */ }
  return out;
}

// ─── GET /api/saleplan/space-plan-month-config ────────────────────────────────
router.get('/space-plan-month-config', asyncHandler(async (req, res) => {
  const pool = await getPool();
  try {
    const [rows, refs] = await Promise.all([
      // ORDER BY PLAN_MONTH sorted the month NAME as text — APR-27, AUG-27, DEC-26,
      // FEB-27 … — so the list came back with no month next to the one it follows and
      // a 2026 month wedged between two 2027 ones. Ordered by the date the setup
      // resolves to instead. PLAN_MONTH stays as the tiebreak so a row written before
      // PLAN_DT existed still lands somewhere fixed rather than moving between reads.
      pool.request().query(`SELECT * FROM dbo.${MC_TABLE} WITH (NOLOCK)
        ORDER BY CASE WHEN PLAN_DT IS NULL THEN 1 ELSE 0 END, PLAN_DT, PLAN_MONTH`),
      mcRefIndex(pool),
    ]);
    res.json(rows.recordset.map(r => mcShape(r, refs)));
  } catch (_) {
    res.json([]);   // table not created yet → "no configs", not a 500
  }
}));

// ─── GET /api/saleplan/space-plan-month-config/:month ─────────────────────────
router.get('/space-plan-month-config/:month', asyncHandler(async (req, res) => {
  const pool = await getPool();
  const month = mcMonth(req.params.month);
  if (!month) return res.status(400).json({ error: 'month required' });
  try {
    const [rows, refs] = await Promise.all([
      pool.request().input('m', sql.NVarChar, month)
        .query(`SELECT * FROM dbo.${MC_TABLE} WITH (NOLOCK) WHERE PLAN_MONTH = @m`),
      mcRefIndex(pool),
    ]);
    if (!rows.recordset.length) return res.status(404).json({ error: 'no configuration for that month' });
    res.json(mcShape(rows.recordset[0], refs));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}));

// ─── POST /api/saleplan/space-plan-month-config  (upsert by month) ────────────
router.post('/space-plan-month-config', asyncHandler(async (req, res) => {
  const pool = await getPool();
  const b = req.body || {};
  const month = mcMonth(b.plan_month);
  if (!month) return res.status(400).json({ error: 'plan_month required' });

  const arr = v => JSON.stringify(Array.isArray(v) ? v : []);
  const int = v => (v === null || v === undefined || v === '' ? null : (parseInt(v, 10) || null));
  const by = (req.user && req.user.username) || 'system';

  try {
    await pool.request()
      .input('m',    sql.NVarChar, month)
      .input('dt',   sql.NVarChar, b.plan_dt ? String(b.plan_dt).slice(0, 10) : null)
      .input('per',  sql.NVarChar, b.period ? String(b.period).slice(0, 30) : null)
      .input('fy',   sql.NVarChar, b.fy ? String(b.fy).slice(0, 10) : null)
      .input('mon',  sql.NVarChar, arr(b.months))
      .input('cmp',  sql.NVarChar, arr(b.cmp_ref_ids))
      .input('calc', sql.Int,      int(b.calc_ref_id))
      .input('afx',  sql.NVarChar, JSON.stringify(
        (Array.isArray(b.algo_fix_refs) ? b.algo_fix_refs : [])
          .filter(e => e && e.id != null && Number.isFinite(Number(e.id)))
          .map(e => ({
            id: Number(e.id),
            // A blank or negative box is stored as the 100 no-op rather than rejected, so a
            // half-typed value can never silently zero a reference's contribution.
            pct: (e.pct === null || e.pct === undefined || String(e.pct).trim() === ''
                  || !Number.isFinite(Number(e.pct)) || Number(e.pct) < 0) ? 100 : Number(e.pct),
          }))))
      .input('s3',   sql.Int,      int(b.strcap_3m_id))
      .input('s4',   sql.Int,      int(b.strcap_4m_id))
      .input('smc',  sql.Int,      int(b.strcap_mc_id))
      // WHITELISTED, not passed through: this reaches the engine and picks which table
      // the budget columns read. An unrecognised string is stored as NULL (= SALE_BGT)
      // rather than written and later resolved to an empty budget — an empty bgt_q_map
      // fails every MIN CAP season and zeroes NEXT-4 across the estate, which looks
      // like an answer rather than an error.
      .input('bsrc', sql.NVarChar, ['SALE_BGT', 'MONTH_PLAN']
        .includes(String(b.bgt_source || '').toUpperCase())
          ? String(b.bgt_source).toUpperCase() : null)
      .input('st',   sql.NVarChar, arr(b.st_cds))
      .input('sta',  sql.NVarChar, arr(b.states))
      .input('div',  sql.NVarChar, arr(b.divs))
      .input('by',   sql.NVarChar, by)
      .query(`
        MERGE dbo.${MC_TABLE} AS t
        USING (SELECT @m AS PLAN_MONTH) AS s ON t.PLAN_MONTH = s.PLAN_MONTH
        WHEN MATCHED THEN UPDATE SET
          t.PLAN_DT=@dt, t.PERIOD=@per, t.FY=@fy, t.MONTHS_JSON=@mon,
          t.CMP_REF_IDS_JSON=@cmp, t.CALC_REF_ID=@calc,
          t.ALGO_FIX_REFS_JSON=@afx,
          t.STRCAP_3M_ID=@s3, t.STRCAP_4M_ID=@s4, t.STRCAP_MC_ID=@smc,
          t.BGT_SOURCE=@bsrc,
          t.ST_CDS_JSON=@st, t.STATES_JSON=@sta, t.DIVS_JSON=@div,
          t.UPDATED_BY=@by, t.UPDATED_AT=GETDATE()
        WHEN NOT MATCHED THEN INSERT
          (PLAN_MONTH, PLAN_DT, PERIOD, FY, MONTHS_JSON, CMP_REF_IDS_JSON, CALC_REF_ID,
           ALGO_FIX_REFS_JSON,
           STRCAP_3M_ID, STRCAP_4M_ID, STRCAP_MC_ID, BGT_SOURCE,
           ST_CDS_JSON, STATES_JSON, DIVS_JSON, UPDATED_BY)
          VALUES (@m, @dt, @per, @fy, @mon, @cmp, @calc, @afx, @s3, @s4, @smc, @bsrc,
                  @st, @sta, @div, @by);
      `);
    const refs = await mcRefIndex(pool);
    const row = (await pool.request().input('m', sql.NVarChar, month)
      .query(`SELECT * FROM dbo.${MC_TABLE} WITH (NOLOCK) WHERE PLAN_MONTH=@m`)).recordset[0];
    console.log(`[space-plan-month-config] saved ${month} by ${by}`);
    res.json({ ok: true, config: mcShape(row, refs) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}));

// ─── DELETE /api/saleplan/space-plan-month-config/:month ──────────────────────
//   Removes the CONFIGURATION only. Saved/parked plan sessions for that month are untouched —
//   they live in SPACE_PLAN_SAVE_LOG and their own per-save tables.
router.delete('/space-plan-month-config/:month', asyncHandler(async (req, res) => {
  const pool = await getPool();
  const month = mcMonth(req.params.month);
  if (!month) return res.status(400).json({ error: 'month required' });
  try {
    const r = await pool.request().input('m', sql.NVarChar, month)
      .query(`DELETE FROM dbo.${MC_TABLE} WHERE PLAN_MONTH = @m`);
    res.json({ ok: true, deleted: r.rowsAffected[0] || 0, plan_month: month });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}));

// ═══════════════════════════════════════════════════════════════════════════════
//  SP REPORT — a levelled report over a saved Space Plan
// ═══════════════════════════════════════════════════════════════════════════════
//  Two drill chains:
//     By Store   Store → Floor → SEG → DIV → SUB DIV → MAJ CAT
//     By Seg     SEG → DIV → SUB DIV → MAJ CAT → Store → Floor
//
//  THE THING THAT MAKES THIS NON-TRIVIAL. Space Plan allocates and balances per FLOOR, and two of
//  its headline measures are floor-grain constants repeated on every category row of that floor:
//    • INSTALLED_FIX  — read per (ST_CD, FL) from SPACE_PLAN_STORE_FLOOR (space_plan_compute.py:1894)
//    • FLR BLNC PUR   — flr_installed(row) − SUM(FINAL FIX WITH INC (PUR)) over (ST_CD, FL)  (:1145)
//  A plain SUM of either multiplies it by the number of categories on the floor. They are therefore
//  aggregated in TWO STAGES: collapse to floor grain with MAX, then SUM across floors.
//
//  INVARIANT: every column name below comes from these hard-coded tables. `sanStr` escapes quotes
//  but NOT `]`, so a user-supplied string must never reach the inside of a [bracket]. Values are
//  escaped and quoted; identifiers are looked up, never interpolated.
const RPT_DIMS = {
  ST_CD:   { header: 'Store',   entity: 'store' },
  FL:      { header: 'Floor',   entity: 'floor' },
  SEG:     { header: 'SEG',     entity: 'row'   },
  DIV:     { header: 'DIV',     entity: 'row'   },
  SUB_DIV: { header: 'Sub Div', entity: 'row'   },
  MAJ_CAT: { header: 'MAJ CAT', entity: 'row'   },
  SSN:     { header: 'Season',  entity: 'row'   },
};
// Dimensions that cut BELOW floor grain. Their presence in a level is what makes a floor-grain
// measure ambiguous, because a floor is not divisible between categories.
const RPT_CAT_DIMS = new Set(['SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT', 'SSN']);

// Each level carries its FULL dim path, so every row ships its ancestors and the client can build
// the next drill's filters without trusting a breadcrumb it kept locally.
const RPT_LEVELS = {
  store:        ['ST_CD'],
  floor:        ['ST_CD', 'FL'],
  store_seg:    ['ST_CD', 'FL', 'SEG'],
  store_div:    ['ST_CD', 'FL', 'SEG', 'DIV'],
  store_subdiv: ['ST_CD', 'FL', 'SEG', 'DIV', 'SUB_DIV'],
  store_majcat: ['ST_CD', 'FL', 'SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT'],
  seg:          ['SEG'],
  div:          ['SEG', 'DIV'],
  subdiv:       ['SEG', 'DIV', 'SUB_DIV'],
  majcat:       ['SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT'],
  seg_store:    ['SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT', 'ST_CD'],
  seg_floor:    ['SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT', 'ST_CD', 'FL'],
};

//  `alts` lists candidate PHYSICAL names in preference order, so one query builder serves all three
//  table generations: a per-save table stores derived columns under their DISPLAY name (spaces,
//  hyphens, parentheses and all), the shared table uses the short keys, and older saves have
//  neither. A measure whose alts all resolve to nothing is dropped from the response rather than
//  returned as a misleading 0.
const RPT_MEASURES = [
  { key: 'FIX_PUR',   header: 'FINAL FIX (PUR)', band: 'FIXTURES', grain: 'row',
    alts: ['FINAL FIX WITH INC (PUR)', 'FINAL_FIX_WITH_INC'] },
  { key: 'ALGO_ROFF', header: 'FINAL ALGO FIX',  band: 'FIXTURES', grain: 'row',
    alts: ['FINAL ALGO FIX (ROFF)', 'FINAL_ALGO_FIX'] },
  { key: 'ST_NAT',    header: 'ST-NAT MODEL',    band: 'MODEL',    grain: 'row',
    alts: ['STORE_FINAL_ROFF_MODEL'] },
  { key: 'MIN_FIX',   header: 'MIN FIX',         band: 'MODEL',    grain: 'row',
    alts: ['MIN_FIX'] },
  // MAX_FIX is 9999 whenever a category has no min-max rule (space_plan.py:241/591/615/744), so a
  // raw SUM reads in the tens of millions. Exclude the sentinel and count it instead. This is
  // save-dependent — with a National Model period MAX_FIX comes from the master and is 0 when
  // unmatched — so the naive version looks fine on a modern save and explodes on an older one.
  { key: 'MAX_FIX',   header: 'MAX FIX',         band: 'MODEL',    grain: 'row',
    alts: ['MAX_FIX'], sentinel: 9999 },
  { key: 'DISP_QTY',  header: 'FINAL DISP QTY',  band: 'DISPLAY',  grain: 'row',
    alts: ['FINAL DISP QTY', 'FINAL_DISP_QTY'] },
  { key: 'INST_FIX',  header: 'INSTALLED FIX',   band: 'FLOOR CAPACITY', grain: 'floor',
    alts: ['INSTALLED_FIX'], naZero: true },
  // Derived, not read: the floor's fix across ALL categories. Shipped so that
  // `INSTALLED − FIX (ALL CATS) = FLR BLNC` reads true even when the fix column shows a filtered
  // subset — otherwise a drilled-in row looks like an arithmetic error.
  { key: 'FIX_ALL',   header: 'FIX (ALL CATS)',  band: 'FLOOR CAPACITY', grain: 'floor', derived: true },
  { key: 'FLR_BLNC',  header: 'FLR BLNC',        band: 'FLOOR CAPACITY', grain: 'floor', derived: true },
];

const RPT_SCOPE_FILTERS = { st_cd: 'ST_CD', fl: 'FL', state: 'STATE', stat: 'STAT' };
const RPT_CAT_FILTERS   = { seg: 'SEG', div: 'DIV', sub_div: 'SUB_DIV', maj_cat: 'MAJ_CAT', ssn: 'SSN' };

/** Resolve a measure to the first of its `alts` that the table actually has. */
function resolveAlts(measure, have) {
  for (const a of (measure.alts || [])) if (have.has(a.toUpperCase())) return a;
  return null;
}

// The dims that identify each entity, and the dims that sit BELOW it. A value that belongs to an
// entity is only summable while the level does not cut below that entity — floors do not divide
// between categories, and a store's area does not divide between its floors.
const RPT_ENTITY_DIMS  = { floor: ['ST_CD', 'FL'], store: ['ST_CD'] };
const RPT_FINER_THAN   = {
  floor: RPT_CAT_DIMS,
  store: new Set([...RPT_CAT_DIMS, 'FL']),
};

/** How an entity-grain measure behaves at a level:
 *    exact   — the level does not cut below the entity, so entities partition the group and summing
 *              their values is correct (INSTALLED FIX at Store or Floor; ST_AREA at Store).
 *    context — the group sits inside ONE entity, so its value is unambiguous but is a property of
 *              the entity, not of this row (INSTALLED FIX at Store→…→MAJ CAT; ST_AREA at Floor).
 *    reached — the level cuts below the entity without pinning one, so an entity belongs to many
 *              sibling rows. No per-row figure exists; report the entities REACHED instead (SEG…).
 *  Row-grain measures are always exact. */
function grainFor(measure, levelDims) {
  const grain = measure.grain || 'row';
  if (grain === 'row') return 'exact';
  const finer  = RPT_FINER_THAN[grain];
  const entity = RPT_ENTITY_DIMS[grain];
  if (!finer || !entity) return 'exact';
  if (!levelDims.some(d => finer.has(d))) return 'exact';
  return entity.every(d => levelDims.includes(d)) ? 'context' : 'reached';
}

/** `col IN (…)` from a comma list, with '(blank)' meaning NULL or ''. Exact match, never LIKE:
 *  in an aggregation `LIKE '%HA1%'` silently folds HA10 and HA100 together and inflates the total. */
function rptIn(col, raw) {
  const vals = String(raw ?? '').split(',').map(s => s.trim()).filter(s => s !== '').slice(0, 300);
  if (!vals.length) return '';
  const blank = vals.some(v => v === '(blank)');
  const solid = vals.filter(v => v !== '(blank)').map(v => `'${sanStr(v)}'`);
  const parts = [];
  if (solid.length) parts.push(`CONVERT(NVARCHAR(200), [${col}]) IN (${solid.join(', ')})`);
  if (blank)        parts.push(`([${col}] IS NULL OR CONVERT(NVARCHAR(200), [${col}]) = '')`);
  return ` AND (${parts.join(' OR ')})`;
}

/** Column list of the resolved table, so a session missing a column degrades instead of 500ing.
 *  Same shape as gapContext, which does this for the gap report. */
async function reportContext(pool, saveId, planDt) {
  const { table, perSave } = await resolveResultTable(pool, saveId);
  const cr = await pool.request().input('t', sql.NVarChar, table).query(
    `SELECT COLUMN_NAME, DATA_TYPE FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_NAME=@t AND TABLE_SCHEMA='dbo' ORDER BY ORDINAL_POSITION`);
  const available = cr.recordset.map(r => r.COLUMN_NAME);
  const have = new Set(available.map(c => c.toUpperCase()));
  // Types matter for Custom: SUM() over an NVARCHAR column either errors or silently coerces, and
  // several persisted columns are text by design (REMARKS, the SORT keys, DIFF).
  const types = new Map(cr.recordset.map(r => [r.COLUMN_NAME.toUpperCase(), String(r.DATA_TYPE).toLowerCase()]));
  // Per-save table → the whole table IS the version, so no row filter.
  const session = perSave
    ? ''
    : (saveId ? ` AND SAVE_ID = ${parseInt(saveId, 10) || 0}`
              : (planDt ? ` AND CONVERT(VARCHAR(10), PLAN_DT, 120) = '${sanStr(planDt)}'` : ''));

  /* THE BAND EACH COLUMN BELONGS TO, as the plan itself was written.
     ----------------------------------------------------------------------------
     Fixture Core stores its banded header with every save — SPACE_PLAN_SAVE_LOG.
     LAYOUT_JSON, [{band, cols:[physical names]}, ...] — precisely so that neither
     Node nor the page has to re-derive a layout that changes per save. All 52 saves
     on this database carry one (verified 2026-09-12), and it matches the exported
     workbook's merged band row exactly: 15 bands, PART_A ST-HIRY through
     FINAL FIX & DISP.

     IT HAS TO COME FROM THE SAVE, not from a constant, because three of the bands are
     the ticked REFERENCES and their names carry the month —
     "REF-1 LYSP SSN AVG (SEP-OCT-2025)" on OCT-26 and something else on the next
     plan. A hard-coded table would be right for one month and quietly wrong after.

     Absent (the shared result table, or a save predating the column), callers fall
     back to their own band name — a missing label must not cost a column. */
  let bandOf = new Map();     // UPPER(physical column) -> band name
  let bandIdx = new Map();    // UPPER(physical column) -> position in the layout
  try {
    const lr = await pool.request().input('t', sql.NVarChar, table).query(
      `SELECT TOP 1 LAYOUT_JSON FROM dbo.SPACE_PLAN_SAVE_LOG WITH (NOLOCK)
       WHERE TABLE_NAME = @t AND LAYOUT_JSON IS NOT NULL
       ORDER BY SAVED_AT DESC, ID DESC`);
    const raw = lr.recordset[0]?.LAYOUT_JSON;
    if (raw) {
      let i = 0;
      for (const b of (JSON.parse(raw) || [])) {
        for (const c of (b.cols || [])) {
          const up = String(c).toUpperCase();
          if (!bandOf.has(up)) { bandOf.set(up, b.band); bandIdx.set(up, i); }
          i += 1;
        }
      }
    }
  } catch (err) {
    console.warn(`[sp/report] band layout unreadable for ${table}: ${err.message}`);
  }

  return { table, perSave, available, have, types, session, bandOf, bandIdx };
}

const rptDimExpr = d => `ISNULL([${d}],'')`;

/** Which measures this table can actually serve. Derived ones need their inputs present. */
/** `want` — a Set of UPPERCASED physical column names — narrows this to the ones the
 *  planner kept. The nine fixed measures are a DEFAULT, not a fixture: the picker ticks
 *  them to begin with and unticking one drops it. They keep their special handling
 *  either way, which is why they still resolve here rather than through
 *  classifyMeasure — INSTALLED FIX is floor-grain, MAX FIX must exclude its 9999
 *  placeholder, and FIX (ALL CATS) / FLR BLNC are derived from the other two.
 *  Pass nothing and they all come back, so callers that know nothing about picking are
 *  unaffected. */
function rptMeasureSet(have, want = null) {
  const out = [];
  for (const m of RPT_MEASURES) {
    /* FIX (ALL CATS) and FLR BLNC are the report's own arithmetic, not saved columns —
       they have no name, so a planner choosing columns cannot ask for them and cannot
       drop them either. Once the column list is chosen they are left out: a list means
       what it says. They still appear for a caller that names no columns at all. */
    if (m.derived) { if (!want) out.push({ ...m, col: null }); continue; }
    const col = resolveAlts(m, have);
    if (!col) continue;
    if (want && !want.has(col.toUpperCase())) continue;
    out.push({ ...m, col });
  }
  const byKey = k => out.find(m => m.key === k);
  const fixCol  = byKey('FIX_PUR')  ? byKey('FIX_PUR').col  : null;
  const instCol = byKey('INST_FIX') ? byKey('INST_FIX').col : null;
  // FIX (ALL CATS) needs the fix column; FLR BLNC needs both.
  return out.filter(m => {
    if (m.key === 'FIX_ALL')  return !!fixCol;
    if (m.key === 'FLR_BLNC') return !!fixCol && !!instCol;
    return true;
  }).map(m => ({ ...m, fixCol, instCol }));
}

/* THE DEFAULT COLUMN SET — what the picker ticks on first open. The T-SQL twin of the
   list in routes/akash/spacePlan.js; see there for why the three reference columns are
   MATCHED rather than named (a reference carries the month in its name, so a literal
   list is right for one plan and short by three on every other). */
const RPT_DEFAULT_COLS = [
  // PART_A ST-HIRY, then PART_B PARTPRODUCT HIRY. These are the row's identity as the
  // workbook states it — Store Name / Floor / Stat, then REV DIV / REV SUB-DIV /
  // Category — and they replace the report's own IDENTITY block, which said the same
  // things under different headings in a band the workbook does not have.
  'ST_NM', 'FL', 'STAT', 'REV DIV', 'REV SUB-DIV', 'MAJ_CAT',
  'INSTALLED_FIX', 'ST_TTL_FIX', 'FINAL DENSITY',
  'NAT_MODEL_VAL', 'NAT MODEL', 'STORE_FINAL_ROFF_MODEL', 'STORE_FLOOR_BALANCE',
  '__REF_INITIAL_ALGO__',
  'STR FIX NEXT 4MNTH', 'ALGO FIX', 'MODEL %',
  'FINAL ALGO FIX', 'FINAL ALGO FIX (ROFF)', 'ST-FLR BAL',
  'FINAL FIX WITH INC (PUR)', 'FLR BLNC PUR', 'INITIAL DISP-Q',
];
const RPT_REF_INITIAL_ALGO = /Initial Algo \(AutoFix\)\s*$/i;

/** The default set resolved against one save, in the workbook's own column order. */
function rptDefaultCols(ctx) {
  const byUp = new Map(ctx.available.map(c => [c.toUpperCase(), c]));
  const out = [];
  for (const want of RPT_DEFAULT_COLS) {
    if (want === '__REF_INITIAL_ALGO__') {
      // ctx.available is in ORDINAL_POSITION order, so REF-1/2/3 come out in order.
      for (const c of ctx.available) if (RPT_REF_INITIAL_ALGO.test(c)) out.push(c);
      continue;
    }
    const real = byUp.get(want.toUpperCase());
    if (real) out.push(real);
  }
  return out;
}

/** Put every measure in the workbook's own column order, with the band the workbook
 *  prints over it. The T-SQL twin of rptOrderByLayout in routes/akash/spacePlan.js —
 *  see there for why the order and the banding are one problem. */
function rptOrderByLayout(measures, ctx) {
  const up = (v) => (v ? String(v).toUpperCase() : null);
  // The workbook's header wins for anything that has a physical column; the derived
  // pair has none and keeps its own. See spReportHeaders.js.
  measures = measures.map(m => (m.col
    ? { ...m, header: rptHeader(m.col) + (/\(avg\)$/.test(m.header || '') ? ' (avg)' : '') }
    : m));
  const anchorOf = (m) => ((m.key === 'FIX_ALL' || m.key === 'FLR_BLNC')
    ? (m.instCol || m.fixCol) : null);
  return measures
    .map(m => {
      const own = up(m.col);
      const anchor = up(anchorOf(m));
      const key = (own && ctx.bandIdx && ctx.bandIdx.has(own)) ? own : anchor;
      const at = key && ctx.bandIdx ? ctx.bandIdx.get(key) : undefined;
      const band = (key && ctx.bandOf && ctx.bandOf.get(key)) || m.band;
      const bump = own && at !== undefined && key === own ? 0
        : (m.key === 'FIX_ALL' ? 0.1 : m.key === 'FLR_BLNC' ? 0.2 : 0.3);
      return { ...m, band, _ord: at === undefined ? Infinity : at + bump };
    })
    .sort((a, b) => a._ord - b._ord)
    .map(({ _ord, ...m }) => m);
}

/** The NA floor carries no fixtures, so its installed count must read 0 — mirroring
 *  flr_installed() (space_plan_compute.py:1666). Without this, SUM(INST) − SUM(FIX) stops
 *  equalling SUM(FLR BLNC PUR) by exactly the NA floor's installed fix on every multi-floor store. */
const rptInstExpr = instCol =>
  `MAX(CASE WHEN UPPER(LTRIM(RTRIM(ISNULL([FL],'')))) = 'NA' THEN 0`
  + ` ELSE ISNULL([${instCol}],0) END)`;

/** The six dims that identify ONE saved plan row. A level carrying all of them pins a
 *  single row per group, which is what makes a passthrough column safe. */
/* The band for a column the workbook's own layout does not name. A per-save table
   keeps every column the engine computed, including ones RETIRED from the Fixture
   Core layout — NON_GM_ST and MO_ST_ONLY on this data. They are still offerable,
   because someone may want to see them, but they are not part of the sheet and
   saying so is more use than the old placeholder heading 'SELECTED'. */
const RPT_BAND_UNLISTED = 'NOT IN THE WORKBOOK';

const RPT_ROW_GRAIN = ['ST_CD', 'FL', 'SEG', 'DIV', 'SUB_DIV', 'MAJ_CAT'];
const rptIsRowGrain = (levelDims) => RPT_ROW_GRAIN.every(d => levelDims.includes(d));

/* PASSTHROUGH COLUMNS — a saved column shown AS ITSELF, not aggregated.
   The T-SQL twin of rptPassthroughMeasures in routes/akash/spacePlan.js; see there for
   why it is only honest at row grain and why these carry no grand total. */
function rptPassthroughMeasures(ctx, wanted, taken, levelDims) {
  const out = [];
  const rejected = [];
  if (!wanted.length) return { pass: out, rejected };
  const byUp = new Map(ctx.available.map(c => [c.toUpperCase(), c]));
  const rowGrain = rptIsRowGrain(levelDims);
  // At a coarser grain the level dims ARE the identity block, so a passthrough for one
  // would print the same value twice. At row grain there is no identity block, so they
  // come through here under the workbook's own headers. See buildReportColumns.
  const seen = new Set([
    ...taken.map(m => String(m.col || '').toUpperCase()),
    ...(rowGrain ? [] : levelDims.map(d => String(d).toUpperCase())),
  ]);
  for (const raw of wanted) {
    const name = String(raw || '').trim();
    if (!name) continue;
    const real = byUp.get(name.toUpperCase());
    if (!real) continue;
    const up = real.toUpperCase();
    if (seen.has(up)) continue;
    seen.add(up);
    if (!rowGrain) {
      rejected.push({ col: real, why: 'only available on the full table, one row per plan row' });
      continue;
    }
    // T-SQL type names, not Snowflake's — see classifyMeasure for why that matters.
    const t = String(ctx.types.get(up) || '').toLowerCase();
    const numeric = /^(decimal|numeric|float|real|int|bigint|smallint|tinyint|money|smallmoney|bit)$/.test(t);
    out.push({
      key: `P${out.length}`, col: real, header: rptHeader(real), grain: 'pass',
      kind: numeric ? 'num' : 'id',
      band: (ctx.bandOf && ctx.bandOf.get(up)) || RPT_BAND_UNLISTED,
    });
  }
  return { pass: out, rejected };
}

/* EXTRA COLUMNS THE PLANNER PICKED, on top of the fixed report measures.
   The T-SQL twin of rptExtraMeasures in routes/akash/spacePlan.js — same contract,
   same classification, so the same page behaves identically on both databases.
   See that file for why row-grain only and why the keys are positional. */
function rptExtraMeasures(ctx, wanted, standard) {
  const byUp = new Map(ctx.available.map(c => [c.toUpperCase(), c]));
  const takenCols = new Set(standard.map(m => String(m.col || '').toUpperCase()));
  const out = [];
  const rejected = [];
  const seen = new Set();
  for (const raw of wanted) {
    const name = String(raw || '').trim();
    if (!name) continue;
    const real = byUp.get(name.toUpperCase());
    if (!real) { rejected.push({ col: name, why: 'not a column of this save' }); continue; }
    const up = real.toUpperCase();
    if (seen.has(up)) continue;
    seen.add(up);
    if (takenCols.has(up)) continue;
    const m = classifyMeasure(real, ctx.types.get(up) || '');
    if (!m) { rejected.push({ col: real, why: 'not a numeric measure' }); continue; }
    if (m.grain !== 'row') {
      rejected.push({ col: real, why: `${m.grain}-grain — pick it in the Custom view` });
      continue;
    }
    /* THE COLUMN'S OWN BAND, the one the workbook prints over it. Without this every
       picked column landed under a single invented heading ("SELECTED"), which told a
       planner nothing about where the number comes from and did not match the
       spreadsheet they read it in. */
    // The band comes from the save's own layout; rptOrderByLayout applies it to the
    // whole list at once, so nothing is sorted here.
    const band = (ctx.bandOf && ctx.bandOf.get(up)) || RPT_BAND_UNLISTED;
    const header = /\(avg\)$/.test(m.header) ? `${rptHeader(real)} (avg)` : rptHeader(real);
    out.push({ ...m, header, band, grain: 'row', key: `X${out.length}` });
  }
  return { extras: out, rejected };
}

function rptRowMeasureSql(measures) {
  const parts = [];
  for (const m of measures) {
    // Carried, not aggregated — see rptPassthroughMeasures.
    if (m.grain === 'pass' && m.col) { parts.push(`MAX([${m.col}]) AS [${m.key}]`); continue; }
    if (m.grain !== 'row' || !m.col) continue;
    if (m.sentinel) {
      parts.push(`SUM(CASE WHEN ISNULL([${m.col}],0) >= ${m.sentinel} THEN 0 ELSE ISNULL([${m.col}],0) END) AS [${m.key}]`);
      parts.push(`SUM(CASE WHEN ISNULL([${m.col}],0) >= ${m.sentinel} THEN 1 ELSE 0 END) AS [${m.key}__SENT]`);
    } else if (m.agg === 'AVG') {
      /* A TRUE ROW-LEVEL AVERAGE: the sum and the non-null count travel up and the
         divide happens once at the top. Averaging averages would weight a 3-row group
         the same as a 3,000-row one, and NULL is not zero — a percentage a row never
         had must not drag the mean down. */
      parts.push(`SUM(CASE WHEN [${m.col}] IS NULL THEN 0 ELSE [${m.col}] END) AS [${m.key}__S]`);
      parts.push(`SUM(CASE WHEN [${m.col}] IS NULL THEN 0 ELSE 1 END) AS [${m.key}__N]`);
    } else {
      parts.push(`SUM(ISNULL([${m.col}],0)) AS [${m.key}]`);
    }
  }
  return parts;
}

/** Floor-grain subquery: ONE row per (ST_CD, FL). Deliberately applies the session and SCOPE
 *  filters but NOT the category filters, so a floor's installed capacity and balance describe the
 *  FLOOR and do not change when the user drills into a segment. */
function rptFloorSub(ctx, measures, scopeWhere) {
  const inst = measures.find(m => m.key === 'INST_FIX');
  const fix  = measures.find(m => m.key === 'FIX_PUR');
  const sel = [`ISNULL([ST_CD],'') AS ST_CD`, `ISNULL([FL],'') AS FL`];
  sel.push(inst ? `${rptInstExpr(inst.col)} AS INST` : `CAST(NULL AS FLOAT) AS INST`);
  sel.push(fix  ? `SUM(ISNULL([${fix.col}],0)) AS FIX_ALL` : `CAST(NULL AS FLOAT) AS FIX_ALL`);
  // Kept alongside as a cross-check: the engine already stored this per floor, so
  // SUM(INST) − SUM(FIX_ALL) must equal SUM(FLRBAL_STORED) at floor grain.
  sel.push(ctx.have.has('FLR BLNC PUR') ? `MAX(ISNULL([FLR BLNC PUR],0)) AS FLRBAL_STORED`
                                        : `CAST(NULL AS FLOAT) AS FLRBAL_STORED`);
  return `SELECT ${sel.join(', ')}
          FROM dbo.[${ctx.table}] WITH (NOLOCK) WHERE 1=1${ctx.session}${scopeWhere}
          GROUP BY ISNULL([ST_CD],''), ISNULL([FL],'')`;
}

/** The full report query for one level. Returns { sql, countSql, totalSql, mode, cols }. */
function buildReportSql(ctx, levelDims, measures, scopeWhere, catWhere, opts = {}) {
  const { offset = 0, limit = 500, paged = true } = opts;
  // The inner query must reach floor grain, so ST_CD and FL are appended when the level omits them.
  const innerDims = [...levelDims];
  if (!innerDims.includes('ST_CD')) innerDims.push('ST_CD');
  if (!innerDims.includes('FL'))    innerDims.push('FL');

  const rowSql = rptRowMeasureSql(measures);
  const cutsBelowFloor = levelDims.some(d => RPT_CAT_DIMS.has(d));
  // When the level stays at or above floor grain AND no category filter is active, the inner query
  // is already the whole floor, so the extra scan is pointless.
  const needJoin = cutsBelowFloor || catWhere !== '';
  const inst = measures.find(m => m.key === 'INST_FIX');
  const fix  = measures.find(m => m.key === 'FIX_PUR');

  const innerFor = (dims) => {
    const sel = dims.map(d => `${rptDimExpr(d)} AS [${d}]`);
    sel.push('COUNT(*) AS ROW_CNT', ...rowSql);
    if (!needJoin) {
      sel.push(inst ? `${rptInstExpr(inst.col)} AS INST` : `CAST(NULL AS FLOAT) AS INST`);
      sel.push(fix  ? `SUM(ISNULL([${fix.col}],0)) AS FIX_ALL` : `CAST(NULL AS FLOAT) AS FIX_ALL`);
      sel.push(ctx.have.has('FLR BLNC PUR') ? `MAX(ISNULL([FLR BLNC PUR],0)) AS FLRBAL_STORED`
                                            : `CAST(NULL AS FLOAT) AS FLRBAL_STORED`);
    }
    return `SELECT ${sel.join(', ')}
            FROM dbo.[${ctx.table}] WITH (NOLOCK) WHERE 1=1${ctx.session}${scopeWhere}${catWhere}
            GROUP BY ${dims.map(rptDimExpr).join(', ')}`;
  };

  const joinSql = needJoin
    ? `LEFT JOIN ( ${rptFloorSub(ctx, measures, scopeWhere)} ) a ON a.ST_CD = f.ST_CD AND a.FL = f.FL`
    : '';
  const F = needJoin ? 'a' : 'f';   // where the floor-grain values come from

  const mode = grainFor({ grain: 'floor' }, levelDims);
  // exact  → floors partition the group, so SUM the per-floor values.
  // context→ the group is inside ONE floor, so MAX is the floor's own value.
  // reached→ a floor spans sibling rows; no per-row figure exists, so report floors REACHED.
  const agg = mode === 'context' ? 'MAX' : 'SUM';

  const floorSel = [];
  if (inst || fix) {
    if (mode === 'reached') {
      if (inst) floorSel.push(`CAST(NULL AS FLOAT) AS [INST_FIX]`, `SUM(${F}.INST) AS [INST_FIX_REACHED]`);
      if (fix)  floorSel.push(`SUM(${F}.FIX_ALL) AS [FIX_ALL_REACHED]`);
      if (inst) floorSel.push(`CAST(NULL AS FLOAT) AS [FLR_BLNC]`);
      if (inst && fix) floorSel.push(`CASE WHEN SUM(${F}.INST) > 0 THEN SUM(f.[FIX_PUR]) / SUM(${F}.INST) ELSE NULL END AS [FLR_OCC_PCT]`);
    } else {
      if (inst) floorSel.push(`${agg}(${F}.INST) AS [INST_FIX]`);
      if (fix)  floorSel.push(`${agg}(${F}.FIX_ALL) AS [FIX_ALL]`);
      if (inst && fix) floorSel.push(`${agg}(${F}.INST) - ${agg}(${F}.FIX_ALL) AS [FLR_BLNC]`);
      floorSel.push(`${agg}(${F}.FLRBAL_STORED) AS [FLR_BLNC_STORED]`);
    }
  }

  const passMeas = measures.filter(m => m.grain === 'pass' && m.col)
    .map(m => `MAX(f.[${m.key}]) AS [${m.key}]`);
  const outerMeas = measures.filter(m => m.grain === 'row' && m.col).flatMap(m => {
    if (m.sentinel) {
      return [`SUM(f.[${m.key}]) AS [${m.key}]`, `SUM(f.[${m.key}__SENT]) AS [${m.key}__SENT]`];
    }
    if (m.agg === 'AVG') {
      // NULLIF rather than a CASE: a group with no non-null rows divides by NULL and
      // yields NULL, which is the honest answer for "no value here".
      return [`SUM(f.[${m.key}__S]) / NULLIF(SUM(f.[${m.key}__N]), 0) AS [${m.key}]`];
    }
    return [`SUM(f.[${m.key}]) AS [${m.key}]`];
  });

  const counts = [`COUNT(*) AS FLOOR_COUNT`, `COUNT(DISTINCT f.ST_CD) AS STORE_COUNT`,
                  `SUM(f.ROW_CNT) AS ROW_COUNT`];

  const dimSel   = levelDims.map(d => `f.[${d}]`);
  /* SORT IS THE SERVER'S JOB — the grid is one page of up to 2,35,578 rows, and
     ordering the page in the browser would sort a thousand arbitrary rows and call them
     the top. The key is a COLUMN KEY the query already emits, never a name, so it
     selects an expression rather than becoming SQL. No sort is a real state: the rows
     come back in the plan's own order, which is what unsorting returns to. */
  const sortKey = String(opts.sortKey || '');
  const sortDir = String(opts.sortDir || '').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  const sortable = new Set([
    ...levelDims,
    ...measures.filter(m => m.col || m.derived).map(m => m.key),
    'FLOOR_COUNT', 'STORE_COUNT', 'CAT_COUNT', 'ROW_COUNT',
  ]);
  const dimOrder = levelDims.map(d => `f.[${d}]`).join(', ');
  // T-SQL has no NULLS LAST, so it is spelled out — a row with no value belongs at the
  // bottom whichever direction was asked for.
  // Inside the wrap the level dims are plain columns of the derived table, so the
  // tiebreak drops the "f." prefix the ungrouped path needs.
  const orderSql = sortKey && sortable.has(sortKey)
    ? `ORDER BY CASE WHEN [${sortKey}] IS NULL THEN 1 ELSE 0 END, [${sortKey}] ${sortDir}`
      + (levelDims.length ? `, ${levelDims.map(d => `[${d}]`).join(', ')}` : '')
    : (levelDims.length ? `ORDER BY ${dimOrder}` : '');

  /* A SORTED QUERY WRAPS IN A DERIVED TABLE, and it has to. T-SQL accepts a bare
     output alias in ORDER BY but NOT an alias inside an EXPRESSION there, and
     keeping nulls at the bottom needs CASE WHEN [X10] IS NULL — which fails with
     "Column f.X10 is invalid in the ORDER BY clause". The same rule bit SP Summary's
     flat grid. A subquery makes the aliases real columns, so the CASE resolves and
     the paging sits outside it.

     Only when a sort is asked for: unsorted keeps the original shape byte for byte,
     which is the path every existing caller and the export already run. */
  const body = `
    SELECT ${[...dimSel, ...passMeas, ...outerMeas, ...floorSel, ...counts].join(', ')}
    FROM ( ${innerFor(innerDims)} ) f
    ${joinSql}
    GROUP BY ${dimSel.join(', ')}`;
  const pageSql = paged
    ? `\n    OFFSET ${Math.max(0, offset)} ROWS FETCH NEXT ${Math.max(1, limit)} ROWS ONLY` : '';
  const sql = sortKey && sortable.has(sortKey)
    ? `SELECT * FROM (${body}\n    ) g\n    ${orderSql}${pageSql}`
    : `${body}\n    ${orderSql}${pageSql}`;

  const countSql = `
    SELECT COUNT(*) AS N FROM (
      SELECT ${dimSel.join(', ')} FROM ( ${innerFor(innerDims)} ) f GROUP BY ${dimSel.join(', ')}
    ) x`;

  // GRAND TOTAL. Its inner query groups by ST_CD, FL ONLY — dropping the level dims. If it reused
  // the level's grouping, a floor would land in one group per segment and SUM(INST) would count it
  // repeatedly. Values land in whichever column names the level uses, so the footer lines up.
  const tInner = innerFor(['ST_CD', 'FL']);
  const tJoin  = needJoin
    ? `LEFT JOIN ( ${rptFloorSub(ctx, measures, scopeWhere)} ) a ON a.ST_CD = f.ST_CD AND a.FL = f.FL`
    : '';
  const tFloor = [];
  if (inst || fix) {
    const outName = mode === 'reached' ? { i: 'INST_FIX_REACHED', f: 'FIX_ALL_REACHED' }
                                       : { i: 'INST_FIX', f: 'FIX_ALL' };
    if (inst) tFloor.push(`SUM(${F}.INST) AS [${outName.i}]`);
    if (fix)  tFloor.push(`SUM(${F}.FIX_ALL) AS [${outName.f}]`);
    if (inst && fix) {
      tFloor.push(mode === 'reached'
        ? `CASE WHEN SUM(${F}.INST) > 0 THEN SUM(f.[FIX_PUR]) / SUM(${F}.INST) ELSE NULL END AS [FLR_OCC_PCT]`
        : `SUM(${F}.INST) - SUM(${F}.FIX_ALL) AS [FLR_BLNC]`);
    }
    tFloor.push(`SUM(${F}.FLRBAL_STORED) AS [FLR_BLNC_STORED]`);
  }
  const totalSql = `
    SELECT ${[...outerMeas, ...tFloor, ...counts].join(', ')}
    FROM ( ${tInner} ) f ${tJoin}`;

  return { sql, countSql, totalSql, mode, needJoin };
}

/** The wire columns for a level — same {band, header, key, kind} contract the gap report uses. */
function buildReportColumns(levelDims, measures, mode) {
  /* NO IDENTITY BLOCK AT ROW GRAIN.
     The level dims are how the rows are GROUPED; at one row per plan row that is an
     implementation detail, not a column set. Printing them added a band the workbook
     has no equivalent for and duplicated columns that belong in PART_A and PART_B —
     "Floor" appeared as an IDENTITY column while the workbook's own Floor was being
     suppressed as a duplicate of it, and "MAJ CAT" likewise against Category.

     They are still selected and still grouped by; they are simply not shown, and the
     passthrough columns carry the same values under the workbook's own headers and
     bands. At any coarser grain the identity block is what tells you what a line IS,
     so there it stays. */
  const cols = rptIsRowGrain(levelDims) ? [] : levelDims.map(d => ({
    band: 'IDENTITY', header: RPT_DIMS[d].header, key: d, kind: 'id', dim: d,
  }));
  for (const m of measures) {
    if (m.grain === 'pass') {
      cols.push({ band: m.band, header: m.header, key: m.key, kind: m.kind,
                  grain: 'pass', picked: true, col: m.col,
                  additive_across_rows: false, passthrough: true });
      continue;
    }
    if (m.grain === 'row') {
      cols.push({
        band: m.band, header: m.header, key: m.key,
        kind: m.kind === 'pct' ? 'pct' : 'num', grain: 'row',
        // An AVERAGED column is not a running total, so neither the footer nor a
        // subtotal may present it as one.
        ...(m.agg === 'AVG' ? { additive_across_rows: false, avg: true } : {}),
        ...(m.band === 'SELECTED' ? { picked: true, col: m.col } : {}),
      });
      continue;
    }
    if (mode === 'reached') {
      if (m.key === 'INST_FIX') {
        cols.push({ band: m.band, header: 'INST FIX (FLOORS REACHED)', key: 'INST_FIX_REACHED',
                    kind: 'num', grain: 'floor', reached: true, additive_across_rows: false });
      } else if (m.key === 'FIX_ALL') {
        cols.push({ band: m.band, header: 'FIX (ALL CATS, FLOORS REACHED)', key: 'FIX_ALL_REACHED',
                    kind: 'num', grain: 'floor', reached: true, additive_across_rows: false });
      } else if (m.key === 'FLR_BLNC') {
        cols.push({ band: m.band, header: 'FLR OCC%', key: 'FLR_OCC_PCT', kind: 'pct',
                    grain: 'floor', reached: true, additive_across_rows: false });
      }
      continue;
    }
    cols.push({ band: m.band, header: m.header, key: m.key, kind: 'num', grain: 'floor',
                context: mode === 'context', additive_across_rows: mode !== 'context' });
  }
  /* NO COUNTS AT ROW GRAIN. One row per plan row means every one of these reads 1 —
     one floor, one store, one category, one row — four columns of the digit 1 down the
     whole grid. They earn their place only where a line covers several plan rows, so
     they are emitted only there. The whole-selection row count is still on screen: the
     pager says "rows 1-1,000 of 2,43,636".

     The SQL still computes them; it is the grand total's row count and the CAT_COUNT
     merge, and dropping four aggregates from a query that already carries a hundred
     would save nothing worth the risk. */
  if (!rptIsRowGrain(levelDims)) {
    cols.push({ band: 'COUNTS', header: 'Floors', key: 'FLOOR_COUNT', kind: 'num', additive_across_rows: false });
    cols.push({ band: 'COUNTS', header: 'Stores', key: 'STORE_COUNT', kind: 'num', additive_across_rows: false });
    cols.push({ band: 'COUNTS', header: 'Cats',   key: 'CAT_COUNT',   kind: 'num', additive_across_rows: false });
    cols.push({ band: 'COUNTS', header: 'Rows',   key: 'ROW_COUNT',   kind: 'num' });
  }
  return cols;
}

const upKeys = row => { const n = {}; for (const k of Object.keys(row)) n[k.toUpperCase()] = row[k]; return n; };

/** Split the query string into the two filter groups the floor rule depends on. */
/* A FILTER ON ANY SAVED COLUMN — f_<physical column>=a|b|c.
   The T-SQL twin of rptColumnFilters in routes/akash/spacePlan.js. Pipe-separated
   because a MAJ_CAT contains commas on this data; the column name is checked against
   the save and dropped if it is not real, which is what makes a user-named parameter
   safe to accept at all. They join the CATEGORY clause so filtering rows never moves a
   floor's capacity. */
function rptColumnFilters(ctx, q) {
  const byUp = new Map(ctx.available.map(c => [c.toUpperCase(), c]));
  let sql = '';
  const applied = {};
  for (const [k, v] of Object.entries(q || {})) {
    if (!/^f_/i.test(k)) continue;
    const real = byUp.get(String(k).slice(2).toUpperCase());
    if (!real) continue;
    const vals = String(v ?? '').split('|').map(x => x.trim()).filter(x => x !== '');
    if (!vals.length) continue;
    // rptIn splits on commas and handles the (blank) member and the 300-value cap.
    const clause = rptIn(real, vals.join(','));
    if (!clause) continue;
    sql += clause;
    applied[real] = vals;
  }
  return { sql, applied };
}

function rptFilters(q, ctx) {
  let scope = '', cat = '';
  const applied = {};
  for (const [p, col] of Object.entries(RPT_SCOPE_FILTERS)) {
    if (q[p]) { scope += rptIn(col, q[p]); applied[p] = q[p]; }
  }
  for (const [p, col] of Object.entries(RPT_CAT_FILTERS)) {
    if (q[p]) { cat += rptIn(col, q[p]); applied[p] = q[p]; }
  }
  let colFilters = {};
  if (ctx) {
    const cf = rptColumnFilters(ctx, q);
    cat += cf.sql;
    colFilters = cf.applied;
  }
  return { scope, cat, applied, colFilters };
}

// ─── GET /api/saleplan/space-plan-report-agg ──────────────────────────────────
router.get('/space-plan-report-agg', asyncHandler(async (req, res) => {
  const pool = await getPool();
  const { save_id, plan_dt, group_by = 'seg', page = 1, limit = 500 } = req.query;
  if (!save_id && !plan_dt) return res.status(400).json({ error: 'save_id or plan_dt required' });
  const levelDims = RPT_LEVELS[group_by];
  if (!levelDims) {
    return res.status(400).json({ error: `invalid group_by "${group_by}"`, valid: Object.keys(RPT_LEVELS) });
  }

  const ctx = await reportContext(pool, save_id, plan_dt);
  const missingDims = levelDims.filter(d => !ctx.have.has(d));
  if (missingDims.length) {
    return res.status(422).json({
      error: `This session has no ${missingDims.join(', ')} column, so it cannot be grouped that way.`,
      table: ctx.table,
    });
  }
  /* ?measures= IS THE WHOLE COLUMN LIST, not a set of extras — one list, one place:
     what the picker holds is what the report shows. The nine fixed measures are simply
     what the picker starts with. Absent, that default set stands, so every existing
     caller and the review export keep the report they have always had. */
  // No ?measures= means the DEFAULT SET, so the grid a planner lands on and the list
  // the picker shows are the same thing.
  const asked = String(req.query.measures || '').split(',').map(x => x.trim()).filter(Boolean);
  const wanted = asked.length ? asked : rptDefaultCols(ctx);
  const want = wanted.length ? new Set(wanted.map(x => x.toUpperCase())) : null;
  const standard = rptMeasureSet(ctx.have, want);
  const { extras, rejected } = rptExtraMeasures(ctx, wanted, standard);
  const { pass, rejected: passRejected } = rptPassthroughMeasures(
    ctx, rejected.map(r => r.col), [...standard, ...extras], levelDims);
  const passed = new Set(pass.map(m => String(m.col).toUpperCase()));
  const onScreen = new Set(levelDims.map(d => String(d).toUpperCase()));
  const stillRejected = [
    ...rejected.filter(r => !passed.has(String(r.col).toUpperCase())
                         && !onScreen.has(String(r.col).toUpperCase())
                         && !passRejected.some(x => x.col === r.col)),
    ...passRejected,
  ];
  const measures = rptOrderByLayout([...standard, ...extras, ...pass], ctx);
  if (!measures.length) {
    return res.status(422).json({
      error: asked.length
        ? 'None of the chosen columns can be summarised for this session.'
        : 'This session carries none of the report measures.',
      table: ctx.table, rejected: stillRejected });
  }

  const { scope, cat, applied, colFilters } = rptFilters(req.query, ctx);
  const lim = Math.min(5000, Math.max(1, parseInt(limit, 10) || 500));
  const off = (Math.max(1, parseInt(page, 10) || 1) - 1) * lim;
  const q = buildReportSql(ctx, levelDims, measures, scope, cat, {
    offset: off, limit: lim, sortKey: req.query.sort, sortDir: req.query.dir,
  });

  // CAT_COUNT cannot come from the main query: MAJ_CAT collapses inside the floor-grain inner
  // query unless it happens to be a level dim. So count it separately over the base rows and merge.
  const dimSel  = levelDims.map(d => `${rptDimExpr(d)} AS [${d}]`).join(', ');
  const dimGrp  = levelDims.map(rptDimExpr).join(', ');
  const catExpr = ctx.have.has('MAJ_CAT') ? `COUNT(DISTINCT ISNULL([MAJ_CAT],'(none)'))` : 'NULL';
  const distSql = `SELECT ${dimSel}, ${catExpr} AS CAT_COUNT
                   FROM dbo.[${ctx.table}] WITH (NOLOCK) WHERE 1=1${ctx.session}${scope}${cat}
                   GROUP BY ${dimGrp}`;
  const distTotalSql = `SELECT ${catExpr} AS CAT_COUNT
                        FROM dbo.[${ctx.table}] WITH (NOLOCK) WHERE 1=1${ctx.session}${scope}${cat}`;

  try {
    const [main, cnt, tot, dist, distTot] = await Promise.all([
      pool.request().query(q.sql),
      pool.request().query(q.countSql),
      pool.request().query(q.totalSql),
      pool.request().query(distSql),
      pool.request().query(distTotalSql),
    ]);

    const catBy = new Map();
    for (const r of dist.recordset) {
      catBy.set(levelDims.map(d => String(r[d] ?? '')).join(''), r.CAT_COUNT);
    }
    const rows = main.recordset.map(raw => {
      const r = upKeys(raw);
      r.CAT_COUNT = catBy.get(levelDims.map(d => String(r[d] ?? '')).join('')) ?? null;
      return r;
    });
    const grand = tot.recordset.length ? upKeys(tot.recordset[0]) : {};
    grand.CAT_COUNT = distTot.recordset.length ? distTot.recordset[0].CAT_COUNT : null;

    const notes = [];
    if (q.mode === 'reached') {
      notes.push('A floor spans several rows at this level, so INSTALLED FIX and FLR BLNC have no '
               + 'per-row value. The floors each row reaches are reported instead.');
    } else if (q.mode === 'context') {
      notes.push('INSTALLED FIX and FLR BLNC describe the whole floor this row sits on, not the row.');
    }
    for (const r of stillRejected) notes.push(`"${r.col}" was not added: ${r.why}.`);
    for (const m of extras.filter(m => m.agg === 'AVG')) {
      notes.push(`${m.header} is an average of the rows in each line, not a total.`);
    }
    const sent = measures.filter(m => m.sentinel)
      .filter(m => Number(grand[`${m.key}__SENT`] || 0) > 0);
    for (const m of sent) {
      notes.push(`${m.header}: ${Number(grand[`${m.key}__SENT`]).toLocaleString()} rows carry the `
               + `${m.sentinel} "no rule" placeholder and are excluded from the total.`);
    }

    res.json({
      ok: true, table: ctx.table, per_save: ctx.perSave, group_by, dims: levelDims,
      mode: q.mode, columns: buildReportColumns(levelDims, measures, q.mode),
      rows, grand_total: grand,
      total: cnt.recordset[0].N, page: Number(page), limit: lim,
      truncated: cnt.recordset[0].N > off + rows.length,
      applied_filters: applied,
      col_filters: colFilters,
      sort: req.query.sort ? { key: String(req.query.sort), dir: String(req.query.dir || 'desc').toLowerCase() } : null,
      measures_available: measures.map(m => m.key),
      measures_missing: RPT_MEASURES.filter(m => !measures.some(x => x.key === m.key)).map(m => m.key),
      picked: [...extras.map(m => ({ col: m.col, header: m.header, key: m.key, agg: m.agg })),
               ...pass.map(m => ({ col: m.col, header: m.header, key: m.key, agg: 'AS-IS' }))],
      picked_rejected: stillRejected,
      row_grain: rptIsRowGrain(levelDims),
      // What the picker ticks on first open, and what it is showing now.
      default_cols: rptDefaultCols(ctx),
      shown_cols: measures.map(m => m.col).filter(Boolean),
      notes,
    });
  } catch (err) {
    console.error(`[space-plan-report-agg] ${ctx.table} ${group_by}: ${err.message}`);
    res.status(500).json({ error: err.message, table: ctx.table, group_by });
  }
}));

// ─── Custom view: classifying an arbitrary saved column ──────────────────────
//  A per-save table's columns are only knowable at run time — reference columns embed the user's
//  reference name — so the Custom picker cannot be a static list. It is served by
//  /space-plan-report-fields, which probes the session and tags each column with the aggregation
//  that is CORRECT for it. That tagging is the whole point: without it a planner picks
//  "MIN FLR-PSF ACH%" and gets 1,432,000.
const RPT_NUMERIC_TYPES = new Set(['float', 'real', 'decimal', 'numeric', 'int', 'bigint',
                                   'smallint', 'tinyint', 'money', 'smallmoney']);
// Floor-grain: one value per (ST_CD, FL), repeated on every category row of that floor.
const RPT_FLOOR_COLS = new Set(['INSTALLED_FIX', 'FL_AREA', 'FLR BLNC PUR', 'ST-FLR BAL',
  'ST-FLR BAL P1', 'STORE_FLOOR_BALANCE', 'MIN FIX @ FLR', 'FLR FIX-DIFF',
  'FLR BLNC P1', 'FLR BLNC P2', 'FLR BLNC P3'].map(s => s.toUpperCase()));
// Store-grain: one value per ST_CD, repeated on every floor AND category row of that store.
const RPT_STORE_COLS = new Set(['ST_AREA', 'ST_TTL_FIX', 'NEW_FIX_ST', 'OLD_FIX_ST']);
// 9999 is the "this category has no min-max rule" placeholder (space_plan.py:241/591/615/744).
const RPT_SENTINEL_COLS = new Map([['MAX_FIX', 9999], ['REV_MAX_FIX_1', 9999],
  ['REV_MAX_FIX_2', 9999], ['MAX FIX REV', 9999]]);
// Rates and per-unit densities. Summing them is meaningless; they are averaged over rows.
const RPT_RATE_COLS = new Set(['ACP', 'ASP', 'DENSITY_7FT', 'BOOK_FOLD_DENSITY', 'FINAL DENSITY',
  'PER FIX STK-PSF', 'ACC_DENSITY', 'BGT STR P1', 'BGT STR PUR'].map(s => s.toUpperCase()));
// Text, or always emitted blank by the engine, so never a measure.
const RPT_MEASURE_BLACKLIST = new Set(['DIFF', 'B&M INPUT', 'REMARKS', 'BOOK-FOLD DENSITY',
  'SORT A TO Z P1', 'SORT P2', 'SORT A TO Z P3', 'SORT', 'DIM_KEY', 'DIM_TYPE',
  'MODEL_STATUS', 'NON_GM_ST_CAT', 'MO_ST_CAT_LIST', 'PLAN_DT', 'ST_OP_DATE',
  'SAVE_ID', 'SAVED_AT', 'SAVED_BY', 'ID'].map(s => s.toUpperCase()));
// Columns offered as Custom dimensions, beyond the drill dims.
const RPT_CUSTOM_DIM_COLS = [
  ['ST_CD', 'Store', 'store'], ['ST_NM', 'Store Name', 'store'], ['STATE', 'State', 'store'],
  ['STAT', 'Store Status', 'store'], ['FL', 'Floor', 'floor'],
  ['SEG', 'SEG', 'row'], ['DIV', 'DIV', 'row'], ['REV DIV', 'REV DIV', 'row'],
  ['REV_DIV', 'REV DIV', 'row'], ['SUB_DIV', 'Sub Div', 'row'],
  ['REV SUB-DIV', 'REV Sub Div', 'row'], ['REV_SUB_DIV', 'REV Sub Div', 'row'],
  ['MAJ_CAT', 'MAJ CAT', 'row'], ['SSN', 'Season', 'row'],
  ['MAJ_CAT_ST', 'MAJ CAT ST', 'row'], ['BOOK_FOLD_CAT', 'Book-Fold Cat', 'row'],
  ['HIGH_ROI_CAT', 'High ROI Cat', 'row'], ['DIM_TYPE', 'Model Dim', 'row'],
];

/** Classify one physical column into a Custom measure spec, or null if it isn't one. */
function classifyMeasure(name, dataType) {
  const up = name.toUpperCase();
  if (RPT_MEASURE_BLACKLIST.has(up)) return null;
  if (!RPT_NUMERIC_TYPES.has(dataType)) return null;
  const base = { col: name, header: name, kind: 'num', grain: 'row', agg: 'SUM' };
  if (RPT_SENTINEL_COLS.has(up)) {
    return { ...base, agg: 'SUM_NO_SENTINEL', sentinel: RPT_SENTINEL_COLS.get(up) };
  }
  if (RPT_FLOOR_COLS.has(up)) return { ...base, grain: 'floor', agg: 'MAX_SUM' };
  if (RPT_STORE_COLS.has(up)) return { ...base, grain: 'store', agg: 'MAX_SUM' };
  // A trailing % is the engine's own marker for a ratio; PSF / DENSITY / CONT% likewise.
  if (up.includes('%')) return { ...base, kind: 'pct', agg: 'AVG', header: `${name} (avg)` };
  if (RPT_RATE_COLS.has(up) || up.includes('PSF') || up.includes('DENSITY')) {
    return { ...base, agg: 'AVG', header: `${name} (avg)`, rate: true };
  }
  return base;
}

/** Every dimension and measure this session can serve, tagged with the correct aggregation. */
/** The saved columns that are NOT measures — the plan row's own descriptive fields.
 *  The T-SQL twin of rptTextCols in routes/akash/spacePlan.js; see there for why a text
 *  column is offerable at all. */
function rptTextCols(ctx) {
  const NUM = /^(decimal|numeric|float|real|int|bigint|smallint|tinyint|money|smallmoney|bit)$/;
  const out = [];
  for (const col of ctx.available) {
    const up = col.toUpperCase();
    if (RPT_MEASURE_BLACKLIST.has(up)) continue;
    if (NUM.test(String(ctx.types.get(up) || '').toLowerCase())) continue;
    out.push(col);
  }
  return out;
}

function reportFields(ctx) {
  const byUp = new Map(ctx.available.map(c => [c.toUpperCase(), c]));
  const seenDim = new Set();
  const dims = [];
  for (const [col, header, entity] of RPT_CUSTOM_DIM_COLS) {
    const real = byUp.get(col.toUpperCase());
    if (!real || seenDim.has(header)) continue;
    seenDim.add(header);
    dims.push({ col: real, header, entity });
  }
  const measures = [];
  for (const col of ctx.available) {
    const m = classifyMeasure(col, ctx.types.get(col.toUpperCase()) || '');
    if (m) measures.push(m);
  }
  return { dims, measures };
}

/* GET /api/saleplan/space-plan-report-distinct — the values one column's filter offers.
   The T-SQL twin of the Snowflake route; scoped to the current selection minus this
   column's own filter, so a filter can always be widened again. Capped at 300, and it
   says so. */
router.get('/space-plan-report-distinct', asyncHandler(async (req, res) => {
  const pool = await getPool();
  const { save_id, plan_dt, col } = req.query;
  if (!save_id && !plan_dt) return res.status(400).json({ error: 'save_id or plan_dt required' });
  if (!col) return res.status(400).json({ error: 'col required' });
  const LIMIT = 300;
  try {
    const ctx = await reportContext(pool, save_id, plan_dt);
    const byUp = new Map(ctx.available.map(c => [c.toUpperCase(), c]));
    const real = byUp.get(String(col).toUpperCase());
    if (!real) return res.status(400).json({ error: `not a column of this save: ${col}`, table: ctx.table });

    const others = Object.fromEntries(Object.entries(req.query)
      .filter(([k]) => k.toLowerCase() !== `f_${String(col).toLowerCase()}`));
    const { scope, cat } = rptFilters(others, ctx);
    const search = String(req.query.q || '').trim();

    const rq = pool.request();
    if (search) rq.input('q', sql.NVarChar, `%${search}%`);
    const r = await rq.query(`
      SELECT TOP ${LIMIT + 1} ISNULL(CONVERT(NVARCHAR(400), [${real}]), '') AS V
      FROM dbo.[${ctx.table}] WITH (NOLOCK)
      WHERE 1=1${ctx.session}${scope}${cat}
        ${search ? `AND ISNULL(CONVERT(NVARCHAR(400), [${real}]), '') LIKE @q` : ''}
      GROUP BY ISNULL(CONVERT(NVARCHAR(400), [${real}]), '')
      ORDER BY 1`);
    const values = r.recordset.map(x => x.V);
    res.json({ ok: true, col: real, header: rptHeader(real),
               values: values.slice(0, LIMIT), capped: values.length > LIMIT });
  } catch (err) {
    console.error(`[sp/report-distinct] ${err.message}`);
    res.status(500).json({ error: err.message });
  }
}));

// ─── GET /api/saleplan/space-plan-report-fields ───────────────────────────────
router.get('/space-plan-report-fields', asyncHandler(async (req, res) => {
  const pool = await getPool();
  const { save_id, plan_dt } = req.query;
  if (!save_id && !plan_dt) return res.status(400).json({ error: 'save_id or plan_dt required' });
  try {
    const ctx = await reportContext(pool, save_id, plan_dt);
    const { dims, measures } = reportFields(ctx);
    res.json({
      ok: true, table: ctx.table, per_save: ctx.perSave,
      dims, measures,
      // Grouped for the picker, mirroring how the grid bands them.
      groups: {
        row:   measures.filter(m => m.grain === 'row' && m.agg === 'SUM').map(m => m.col),
        rate:  measures.filter(m => m.agg === 'AVG').map(m => m.col),
        floor: measures.filter(m => m.grain === 'floor').map(m => m.col),
        store: measures.filter(m => m.grain === 'store').map(m => m.col),
        capped: measures.filter(m => m.agg === 'SUM_NO_SENTINEL').map(m => m.col),
        // Not measures — the plan row's own descriptive fields, offered because the
        // full table is one row per plan row. See rptTextCols.
        text:   rptTextCols(ctx),
      },
    });
  } catch (err) {
    console.error(`[space-plan-report-fields] ${err.message}`);
    res.status(500).json({ error: err.message });
  }
}));

// ─── GET /api/saleplan/space-plan-report-custom ───────────────────────────────
//  group_cols / metric_cols are comma lists validated against what reportFields() offered for THIS
//  session, so a column that does not exist — or a rate summed as if it were additive — cannot be
//  requested. Entity-grain measures reuse the same two-stage machinery as the levelled report.
/** The Custom query, as a plain function returning {status, body}, so the route and its export share
 *  one implementation instead of the export re-deriving the SQL (or reaching into router.stack). */
async function runReportCustom(pool, query) {
  const bad = (code, error) => ({ status: code, body: { error } });
  const { save_id, plan_dt, group_cols = '', metric_cols = '', page = 1, limit = 500 } = query;
  if (!save_id && !plan_dt) return bad(400, 'save_id or plan_dt required');

  const ctx = await reportContext(pool, save_id, plan_dt);
  const { dims, measures } = reportFields(ctx);
  const dimByCol = new Map(dims.map(d => [d.col.toUpperCase(), d]));
  const metByCol = new Map(measures.map(m => [m.col.toUpperCase(), m]));

  const wantDims = String(group_cols).split(',').map(s => s.trim()).filter(Boolean)
    .map(c => dimByCol.get(c.toUpperCase())).filter(Boolean);
  const wantMets = String(metric_cols).split(',').map(s => s.trim()).filter(Boolean)
    .map(c => metByCol.get(c.toUpperCase())).filter(Boolean);
  if (!wantDims.length) return bad(400, 'pick at least one grouping column');
  if (!wantMets.length) return bad(400, 'pick at least one measure (a text column cannot be one)');

  const { scope, cat, applied } = rptFilters(query);
  const lim = Math.min(5000, Math.max(1, parseInt(limit, 10) || 500));
  const off = (Math.max(1, parseInt(page, 10) || 1) - 1) * lim;

  const dimCols = wantDims.map(d => d.col);
  const needFloor = wantMets.some(m => m.grain === 'floor');
  const needStore = wantMets.some(m => m.grain === 'store');

  // Inner: the chosen dims plus whatever entity keys the chosen measures need.
  const innerDims = [...dimCols];
  if ((needFloor || needStore) && !innerDims.some(c => c.toUpperCase() === 'ST_CD')) innerDims.push('ST_CD');
  if (needFloor && !innerDims.some(c => c.toUpperCase() === 'FL')) innerDims.push('FL');

  // Parameterised by its grouping dims, because the GRAND TOTAL needs the same measure list over a
  // different grouping — the entity keys only — so an entity is never counted once per group.
  const innerFor = (dims) => {
    const sel = dims.map(c => `${rptDimExpr(c)} AS [${c}]`);
    sel.push('COUNT(*) AS ROW_CNT');
    for (const m of wantMets) {
      if (m.grain !== 'row') continue;
      if (m.agg === 'SUM_NO_SENTINEL') {
        sel.push(`SUM(CASE WHEN ISNULL([${m.col}],0) >= ${m.sentinel} THEN 0 ELSE ISNULL([${m.col}],0) END) AS [${m.col}]`);
        sel.push(`SUM(CASE WHEN ISNULL([${m.col}],0) >= ${m.sentinel} THEN 1 ELSE 0 END) AS [${m.col}__SENT]`);
      } else if (m.agg === 'AVG') {
        // A true row-level average: carry the sum and the non-null count, then divide once at the
        // top. Averaging the inner averages would weight every group equally regardless of size.
        sel.push(`SUM(CASE WHEN [${m.col}] IS NULL THEN 0 ELSE [${m.col}] END) AS [${m.col}__S]`);
        sel.push(`SUM(CASE WHEN [${m.col}] IS NULL THEN 0 ELSE 1 END) AS [${m.col}__N]`);
      } else {
        sel.push(`SUM(ISNULL([${m.col}],0)) AS [${m.col}]`);
      }
    }
    return `SELECT ${sel.join(', ')}
            FROM dbo.[${ctx.table}] WITH (NOLOCK) WHERE 1=1${ctx.session}${scope}${cat}
            GROUP BY ${dims.map(rptDimExpr).join(', ')}`;
  };
  const inner = innerFor(innerDims);

  // Entity subqueries: scope filters only, so an entity's own value never moves with a category drill.
  const entitySub = (grain) => {
    const keys = RPT_ENTITY_DIMS[grain];
    const sel = keys.map(k => `${rptDimExpr(k)} AS ${k}`);
    for (const m of wantMets.filter(x => x.grain === grain)) {
      sel.push(m.col.toUpperCase() === 'INSTALLED_FIX'
        ? `${rptInstExpr(m.col)} AS [${m.col}]`
        : `MAX(ISNULL([${m.col}],0)) AS [${m.col}]`);
    }
    return `SELECT ${sel.join(', ')} FROM dbo.[${ctx.table}] WITH (NOLOCK)
            WHERE 1=1${ctx.session}${scope} GROUP BY ${keys.map(rptDimExpr).join(', ')}`;
  };
  const joins = [];
  if (needFloor) joins.push(`LEFT JOIN ( ${entitySub('floor')} ) fl ON fl.ST_CD = f.[ST_CD] AND fl.FL = f.[FL]`);
  if (needStore) joins.push(`LEFT JOIN ( ${entitySub('store')} ) sc ON sc.ST_CD = f.[ST_CD]`);

  const outSel = dimCols.map(c => `f.[${c}]`);
  const cols = wantDims.map(d => ({ band: 'GROUP BY', header: d.header, key: d.col, kind: 'id' }));
  const notes = [];
  for (const m of wantMets) {
    if (m.grain === 'row') {
      if (m.agg === 'AVG') {
        outSel.push(`CASE WHEN SUM(f.[${m.col}__N]) > 0 THEN SUM(f.[${m.col}__S]) / SUM(f.[${m.col}__N]) ELSE NULL END AS [${m.col}]`);
      } else {
        outSel.push(`SUM(f.[${m.col}]) AS [${m.col}]`);
        if (m.agg === 'SUM_NO_SENTINEL') outSel.push(`SUM(f.[${m.col}__SENT]) AS [${m.col}__SENT]`);
      }
      cols.push({ band: m.agg === 'AVG' ? 'RATES' : 'MEASURES', header: m.header, key: m.col,
                  kind: m.kind, grain: 'row', agg: m.agg });
      continue;
    }
    const src  = m.grain === 'floor' ? 'fl' : 'sc';
    const mode = grainFor(m, dimCols.map(c => c.toUpperCase()));
    if (mode === 'reached') {
      outSel.push(`CAST(NULL AS FLOAT) AS [${m.col}]`, `SUM(${src}.[${m.col}]) AS [${m.col}__REACHED]`);
      cols.push({ band: m.grain === 'floor' ? 'FLOOR CAPACITY' : 'STORE',
                  header: `${m.header} (${m.grain}s reached)`, key: `${m.col}__REACHED`,
                  kind: m.kind, grain: m.grain, reached: true, additive_across_rows: false });
      notes.push(`${m.col} belongs to a ${m.grain}, which spans several rows at this grouping — the `
               + `${m.grain}s each row reaches are totalled instead of a per-row figure.`);
    } else {
      const agg = mode === 'context' ? 'MAX' : 'SUM';
      outSel.push(`${agg}(${src}.[${m.col}]) AS [${m.col}]`);
      cols.push({ band: m.grain === 'floor' ? 'FLOOR CAPACITY' : 'STORE', header: m.header,
                  key: m.col, kind: m.kind, grain: m.grain, context: mode === 'context',
                  additive_across_rows: mode !== 'context' });
      if (mode === 'context') {
        notes.push(`${m.col} describes the whole ${m.grain} this row sits on, not the row.`);
      }
    }
  }
  outSel.push('SUM(f.ROW_CNT) AS ROW_COUNT');
  cols.push({ band: 'COUNTS', header: 'Rows', key: 'ROW_COUNT', kind: 'num' });

  const grp = dimCols.map(c => `f.[${c}]`).join(', ');
  const sqlText = `
    SELECT ${outSel.join(', ')}
    FROM ( ${inner} ) f ${joins.join(' ')}
    GROUP BY ${grp}
    ORDER BY ${grp}
    OFFSET ${off} ROWS FETCH NEXT ${lim} ROWS ONLY`;
  const countSql = `SELECT COUNT(*) AS N FROM (
      SELECT ${grp} FROM ( ${inner} ) f GROUP BY ${grp} ) x`;
  // GRAND TOTAL — ONE QUERY PER GRAIN, not one for everything.
  //   Each entity measure must be de-duplicated at ITS OWN entity. A single total grouped at the
  //   finest grain present is wrong the moment two grains are mixed: pick INSTALLED_FIX (floor) and
  //   ST_AREA (store) together and a store's area gets summed once per floor — 2.6x over on a real
  //   session. Row measures are additive so their grouping is irrelevant.
  const totalQueries = [];
  const rowSel = wantMets.filter(m => m.grain === 'row').flatMap(m => (
    m.agg === 'AVG'
      ? [`CASE WHEN SUM(f.[${m.col}__N]) > 0 THEN SUM(f.[${m.col}__S]) / SUM(f.[${m.col}__N]) ELSE NULL END AS [${m.col}]`]
      : m.agg === 'SUM_NO_SENTINEL'
        ? [`SUM(f.[${m.col}]) AS [${m.col}]`, `SUM(f.[${m.col}__SENT]) AS [${m.col}__SENT]`]
        : [`SUM(f.[${m.col}]) AS [${m.col}]`]));
  totalQueries.push(`SELECT ${[...rowSel, 'SUM(f.ROW_CNT) AS ROW_COUNT'].join(', ')}
                     FROM ( ${innerFor(dimCols)} ) f`);

  // An entity total: collapse to that entity's keys, then sum once per entity.
  const entityTotal = (grain) => {
    const keys = RPT_ENTITY_DIMS[grain];
    const src  = grain === 'floor' ? 'fl' : 'sc';
    const join = grain === 'floor'
      ? `LEFT JOIN ( ${entitySub('floor')} ) fl ON fl.ST_CD = f.[ST_CD] AND fl.FL = f.[FL]`
      : `LEFT JOIN ( ${entitySub('store')} ) sc ON sc.ST_CD = f.[ST_CD]`;
    const sel = wantMets.filter(m => m.grain === grain).map(m => {
      // Reached columns get their own alias so the footer lines up with the header.
      const mode = grainFor(m, dimCols.map(c => c.toUpperCase()));
      const alias = mode === 'reached' ? `${m.col}__REACHED` : m.col;
      return `SUM(${src}.[${m.col}]) AS [${alias}]`;
    });
    return `SELECT ${sel.join(', ')} FROM ( ${innerFor(keys)} ) f ${join}`;
  };
  if (needFloor) totalQueries.push(entityTotal('floor'));
  if (needStore) totalQueries.push(entityTotal('store'));

  try {
    const [main, cnt, ...totParts] = await Promise.all([
      pool.request().query(sqlText),
      pool.request().query(countSql),
      ...totalQueries.map(t => pool.request().query(t)),
    ]);
    const tot = { recordset: [Object.assign({}, ...totParts.map(p => p.recordset[0] || {}))] };
    return {
      status: 200,
      body: {
        ok: true, table: ctx.table, per_save: ctx.perSave,
        group_cols: dimCols, metric_cols: wantMets.map(m => m.col),
        columns: cols,
        rows: main.recordset.map(upKeys),
        grand_total: tot.recordset.length ? upKeys(tot.recordset[0]) : {},
        total: cnt.recordset[0].N, page: Number(page), limit: lim,
        truncated: cnt.recordset[0].N > off + main.recordset.length,
        applied_filters: applied,
        notes: [...new Set(notes)],
      },
    };
  } catch (err) {
    console.error(`[space-plan-report-custom] ${ctx.table}: ${err.message}`);
    return { status: 500, body: { error: err.message, table: ctx.table } };
  }
}

// ─── GET /api/saleplan/space-plan-report-custom ───────────────────────────────
router.get('/space-plan-report-custom', asyncHandler(async (req, res) => {
  const pool = await getPool();
  const out = await runReportCustom(pool, req.query);
  res.status(out.status).json(out.body);
}));

// ─── Report exports ──────────────────────────────────────────────────────────
//  Both exports are built from the SAME {columns, rows} the JSON routes return, so a file can never
//  disagree with the grid it was taken from. These are full-table scans, so they are capped: two at
//  a time, like the Sale Plan exports (saleplan.js:18-19), which spacePlan.js previously lacked.
let _rptExports = 0;
const RPT_MAX_EXPORTS = 2;

/** Merge ranges for the band row: consecutive columns sharing a band label. */
const rptBands = (columns) => {
  const out = [];
  for (const c of columns) {
    const last = out[out.length - 1];
    if (last && last.band === (c.band || '')) last.n += 1;
    else out.push({ band: c.band || '', n: 1 });
  }
  return out;
};

/** Stream a banded .xlsx straight into the response.
 *  EVERY header and all validation must already be done: once the first byte is written the
 *  response is committed and a later throw can no longer become a JSON 500. */
function streamReportXlsx(res, { sheet, columns, rows, grandTotal, notes }) {
  const ExcelJS = require('exceljs');
  const bands = rptBands(columns);
  const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: res, useStyles: true });
  const ws = wb.addWorksheet(sheet, { views: [{ state: 'frozen', ySplit: 2 }] });
  ws.columns = columns.map(c => ({ width: c.kind === 'id' ? 18 : 16 }));

  const style = (row, argb) => {
    row.eachCell({ includeEmpty: true }, cell => {
      cell.font = { bold: true };
      cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb } };
      cell.border = { top: { style: 'thin' }, left: { style: 'thin' },
                      bottom: { style: 'thin' }, right: { style: 'thin' } };
    });
  };
  const bandRow = ws.addRow(bands.flatMap(b => Array.from({ length: b.n }, (_, i) => (i === 0 ? b.band : null))));
  bandRow.height = 24; style(bandRow, 'FFDDEBF7');
  let at = 1;
  for (const b of bands) { if (b.n > 1) ws.mergeCells(1, at, 1, at + b.n - 1); at += b.n; }
  bandRow.commit();

  const headRow = ws.addRow(columns.map(c => c.header));
  headRow.height = 30; style(headRow, 'FFF2F2F2'); headRow.commit();

  // null stays null so a "not applicable at this level" cell reads blank in Excel rather than 0.
  const cell = (r, c) => {
    const v = r[c.key];
    if (v === null || v === undefined) return null;
    return c.kind === 'id' ? String(v) : Number(v);
  };
  for (const r of rows) {
    const row = ws.addRow(columns.map(c => cell(r, c)));
    row.eachCell({ includeEmpty: false }, (x, i) => {
      const c = columns[i - 1];
      if (!c || c.kind === 'id') return;
      x.numFmt = c.kind === 'pct' ? '0.0%' : '#,##0.00';
    });
    row.commit();
  }
  if (grandTotal) {
    const tr = ws.addRow(columns.map((c, i) => (i === 0 ? 'TOTAL' : cell(grandTotal, c))));
    tr.eachCell({ includeEmpty: true }, (x, i) => {
      const c = columns[i - 1];
      x.font = { bold: true };
      x.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF2CC' } };
      if (c && c.kind && c.kind !== 'id') x.numFmt = c.kind === 'pct' ? '0.0%' : '#,##0.00';
    });
    tr.commit();
  }
  for (const n of (notes || [])) { const r = ws.addRow([n]); r.commit(); }
  return wb.commit();
}

/** CSV with the band row on top and a BOM, matching space-plan-saved-export. */
function sendReportCsv(res, { columns, rows, grandTotal, notes }) {
  const q = v => {
    if (v === null || v === undefined) return '';
    const s = String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [
    rptBands(columns).flatMap(b => Array.from({ length: b.n }, (_, i) => (i === 0 ? q(b.band) : ''))).join(','),
    columns.map(c => q(c.header)).join(','),
    ...rows.map(r => columns.map(c => q(r[c.key])).join(',')),
  ];
  if (grandTotal) {
    lines.push(columns.map((c, i) => (i === 0 ? 'TOTAL' : q(grandTotal[c.key]))).join(','));
  }
  for (const n of (notes || [])) lines.push(q(n));
  res.send('﻿' + lines.join('\r\n'));
}

// ─── GET /api/saleplan/space-plan-report-agg-export ───────────────────────────
router.get('/space-plan-report-agg-export', asyncHandler(async (req, res) => {
  if (_rptExports >= RPT_MAX_EXPORTS) {
    return res.status(503).json({ error: 'Two report exports are already running. Try again shortly.',
                                  retry_after_ms: 10000 });
  }
  const pool = await getPool();
  const { save_id, plan_dt, group_by = 'seg', format = 'xlsx' } = req.query;
  if (!save_id && !plan_dt) return res.status(400).json({ error: 'save_id or plan_dt required' });
  const levelDims = RPT_LEVELS[group_by];
  if (!levelDims) return res.status(400).json({ error: `invalid group_by "${group_by}"` });

  _rptExports += 1;
  try {
    const ctx = await reportContext(pool, save_id, plan_dt);
    if (levelDims.some(d => !ctx.have.has(d))) {
      return res.status(422).json({ error: 'This session cannot be grouped that way.' });
    }
    // The SAME column list as the grid. This route builds its own measure set rather
    // than sharing the agg route's, so the parameter is read twice — and if it were
    // read in only one, the file would quietly disagree with the screen it came from.
    const askedX = String(req.query.measures || '').split(',').map(x => x.trim()).filter(Boolean);
    const wantedX = askedX.length ? askedX : rptDefaultCols(ctx);
    const wantX = wantedX.length ? new Set(wantedX.map(x => x.toUpperCase())) : null;
    const standard = rptMeasureSet(ctx.have, wantX);
    const { extras, rejected: rejX } = rptExtraMeasures(ctx, wantedX, standard);
    const { pass } = rptPassthroughMeasures(
      ctx, rejX.map(r => r.col), [...standard, ...extras], levelDims);
    const measures = rptOrderByLayout([...standard, ...extras, ...pass], ctx);
    if (!measures.length) return res.status(422).json({ error: 'No report measures on this session.' });

    // ctx, so the column filters reach the file too: an export that quietly ignored
    // them would hand back rows the screen was not showing.
    const { scope, cat } = rptFilters(req.query, ctx);
    const q = buildReportSql(ctx, levelDims, measures, scope, cat, {
      paged: false, sortKey: req.query.sort, sortDir: req.query.dir,
    });
    const dimSel  = levelDims.map(d => `${rptDimExpr(d)} AS [${d}]`).join(', ');
    const catExpr = ctx.have.has('MAJ_CAT') ? `COUNT(DISTINCT ISNULL([MAJ_CAT],'(none)'))` : 'NULL';
    const [main, tot, dist, distTot] = await Promise.all([
      pool.request().query(q.sql),
      pool.request().query(q.totalSql),
      pool.request().query(`SELECT ${dimSel}, ${catExpr} AS CAT_COUNT
        FROM dbo.[${ctx.table}] WITH (NOLOCK) WHERE 1=1${ctx.session}${scope}${cat}
        GROUP BY ${levelDims.map(rptDimExpr).join(', ')}`),
      pool.request().query(`SELECT ${catExpr} AS CAT_COUNT
        FROM dbo.[${ctx.table}] WITH (NOLOCK) WHERE 1=1${ctx.session}${scope}${cat}`),
    ]);
    const catBy = new Map(dist.recordset.map(r => [levelDims.map(d => String(r[d] ?? '')).join(''), r.CAT_COUNT]));
    const rows = main.recordset.map(raw => {
      const r = upKeys(raw);
      r.CAT_COUNT = catBy.get(levelDims.map(d => String(r[d] ?? '')).join('')) ?? null;
      return r;
    });
    const grandTotal = tot.recordset.length ? upKeys(tot.recordset[0]) : null;
    if (grandTotal) grandTotal.CAT_COUNT = distTot.recordset[0]?.CAT_COUNT ?? null;
    const columns = buildReportColumns(levelDims, measures, q.mode);
    const notes = q.mode === 'reached'
      ? ['INSTALLED FIX / FLR BLNC have no per-row value at this grouping — the floors each row '
       + 'reaches are reported instead.'] : [];

    // Everything is in hand and validated; only now commit the response.
    const stamp = String(save_id || plan_dt).replace(/[^0-9A-Za-z]/g, '');
    if (String(format).toLowerCase() === 'csv') {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="SPReport_${group_by}_${stamp}.csv"`);
      return sendReportCsv(res, { columns, rows, grandTotal, notes });
    }
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="SPReport_${group_by}_${stamp}.xlsx"`);
    await streamReportXlsx(res, { sheet: 'Report', columns, rows, grandTotal, notes });
  } catch (err) {
    console.error(`[space-plan-report-agg-export] ${err.message}`);
    if (!res.headersSent) res.status(500).json({ error: err.message });
    else res.end();
  } finally { _rptExports -= 1; }
}));

// ─── GET /api/saleplan/space-plan-report-custom-export ────────────────────────
router.get('/space-plan-report-custom-export', asyncHandler(async (req, res) => {
  if (_rptExports >= RPT_MAX_EXPORTS) {
    return res.status(503).json({ error: 'Two report exports are already running. Try again shortly.',
                                  retry_after_ms: 10000 });
  }
  const pool = await getPool();
  const { save_id, plan_dt, format = 'xlsx' } = req.query;
  if (!save_id && !plan_dt) return res.status(400).json({ error: 'save_id or plan_dt required' });

  _rptExports += 1;
  try {
    // Exactly the query the grid ran — same function, just a bigger page.
    const inner = await runReportCustom(pool, { ...req.query, page: 1, limit: 5000 });
    if (inner.status !== 200) return res.status(inner.status).json(inner.body);

    const { columns, rows, grand_total: grandTotal, notes } = inner.body;
    const stamp = String(save_id || plan_dt).replace(/[^0-9A-Za-z]/g, '');
    if (String(format).toLowerCase() === 'csv') {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="SPReportCustom_${stamp}.csv"`);
      return sendReportCsv(res, { columns, rows, grandTotal, notes });
    }
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="SPReportCustom_${stamp}.xlsx"`);
    await streamReportXlsx(res, { sheet: 'Custom', columns, rows, grandTotal, notes });
  } catch (err) {
    console.error(`[space-plan-report-custom-export] ${err.message}`);
    if (!res.headersSent) res.status(500).json({ error: err.message });
    else res.end();
  } finally { _rptExports -= 1; }
}));

module.exports = router;
// The gap builder is pure (rows in → columns + rows out) and the routes behind it require auth,
// so expose it for direct testing rather than standing up a session just to check the shape.
module.exports.__gap = { GAP_BASE, GAP_SPECS, GAP_ID_COLS, buildGapRows, gapSelectList,
                         findRefAutoFix, gapBenchFor, gapVal, gapPct };
module.exports.handleStFlrSubdivisionMonthUpload = handleStFlrSubdivisionMonthUpload;
module.exports.__park = { PARK_STATUSES };
module.exports.__mc = { mcMonth, mcShape, mcRefIndex, MC_TABLE };
// The report's SQL is assembled from whitelists, and its floor-grain rule is the subtle part, so
// expose the builders to be exercised directly against a real table.
module.exports.__report = {
  RPT_LEVELS, RPT_MEASURES, RPT_DIMS, RPT_CAT_DIMS,
  resolveAlts, grainFor, rptIn, rptFilters, rptMeasureSet,
  reportContext, buildReportSql, buildReportColumns,
  classifyMeasure, reportFields, runReportCustom, rptBands,
};
