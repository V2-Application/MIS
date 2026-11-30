/* ============================================================================
   ppGap.js — Purchase Plan GAP report (Transfer In & Purchase Plan > Monthly).
   Mounted on the monthly router (/api/aks-trfin-month/pp-gap*).

   QUESTION IT ANSWERS: "why is the purchase plan of the new session different
   from the plan we approved last time?" — per MAJ_CAT x month.

   BASE vs NEW. NEW is a saved PP session (default: the newest). BASE is the
   session that was APPROVED for the month just before NEW starts (Oct-26 when
   NEW starts Nov-26) — i.e. the plan the business actually ran on — falling
   back to the newest session saved before NEW that starts earlier.

   Everything comes from MTF_PP_PLAN_SAVED: each session's rows carry the inputs
   it was computed from (sale, display, store opening stock, DC / GRT stock), so
   two sessions can be compared without the input tables, which keep only their
   latest load. The client turns the two sides into drivers, using the engine's
   own identities (ml-engine/app/algorithms/purchase_plan_month.py):

     BGT_PUR_Q_INIT = MAX(TTL_TRF_OUT_Q + BGT_DC_CL_MBQ - PP_NET_BGT_CF_STK_Q + DEL_PEND_Q, 0)
     TTL_TRF_OUT_Q  = BGT_ST_CL_MBQ + CM_SALE_Q - NET_ST_OP_STK_Q + (stores already over MBQ)

   GRC (goods received, GOLD.VW_GRC_DAILY_SNAP at the two RDCs, mapped to MAJ_CAT
   through ZMC_MASTER) is read ONLY for the months BASE ran alone before NEW
   starts (the "bridge" months, e.g. Oct-26): approved purchase vs received.
   Months NEW plans are not compared with GRC.
   Plan quantities are in THOUSANDS; GRC is divided by 1000 to match.
   (Was BRONZE.ST_VAR_PO_GRC, which stopped loading on 5-Nov-2026; the GOLD view is refreshed
   nightly by a Snowflake task.)
   ============================================================================ */

const GRC_SITES = ['DH24', 'DW01'];

// PP columns read for both sides: alias -> column
const COLS = {
  PUR:       'BGT_PUR_Q_INIT',
  TRF_OUT:   'TTL_TRF_OUT_Q',
  DC_CL_MBQ: 'BGT_DC_CL_MBQ',
  DC_OP:     'BGT_CF_STK_Q',
  GRT_CONS:  'GRT_CONS_Q',
  NETCF:     'PP_NET_BGT_CF_STK_Q',
  DELP:      'DEL_PEND_Q',
  SALE:      'CM_SALE_Q',
  ST_MBQ:    'BGT_ST_CL_MBQ',
  DISP:      'BGT_DISP_CL_Q',
  ST_OP:     'NET_ST_OP_STK_Q',
  OP_GRT:    'OP_GRT_STK_Q',
  DC_STK:    'DC_STK_Q',
  GRT_STK:   'GRT_STK_Q',
  DC_CL:     'BGT_DC_CL_STK_Q',
};

const SID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const monthsOf = (csv) => String(csv || '').split(',').map(s => Number(s.trim())).filter(Number.isFinite).sort((a, b) => a - b);
const nextMonth = (m) => (m % 100 === 12 ? (Math.floor(m / 100) + 1) * 100 + 1 : m + 1);
const monthStart = (m) => `${Math.floor(m / 100)}-${String(m % 100).padStart(2, '0')}-01`;

module.exports = function mountPpGap(router, { sf, asyncHandler, requirePermission, PERM, GLD, OPS, SLV }) {
  const DB = String(GLD).split('.')[0];
  const SAVE_LOG = `${OPS}.MTF_SAVE_LOG`;
  const APPROVAL = `${OPS}.MTF_MONTH_APPROVAL`;
  const PP_VET   = `${OPS}.MTF_PP_VET`;

  async function sessionList() {
    const [log, appr] = await Promise.all([
      sf.query(`
        SELECT SESSION_ID, MONTHS, NOTE, SAVED_BY, TO_VARCHAR(SAVED_AT, 'YYYY-MM-DD HH24:MI') AS SAVED_AT
          FROM ${SAVE_LOG}
         WHERE PLAN_TYPE = 'PP' AND (LEVEL IS NULL OR LEVEL = 'MAJ_CAT')
         ORDER BY SAVED_AT DESC LIMIT 80`),
      sf.query(`SELECT MONTH_ID, SESSION_ID FROM ${APPROVAL} ORDER BY MONTH_ID`).catch(() => []),
    ]);
    const approvedFor = {};
    for (const a of appr) (approvedFor[a.SESSION_ID] ||= []).push(Number(a.MONTH_ID));
    const list = log.map(r => {
      const months = monthsOf(r.MONTHS);
      return { id: r.SESSION_ID, months, start: months[0] || null, end: months[months.length - 1] || null,
        note: r.NOTE || null, savedBy: r.SAVED_BY, savedAt: r.SAVED_AT, approved: approvedFor[r.SESSION_ID] || [] };
    });
    return { list, appr };
  }

  /* Pick BASE for a NEW session: the session approved for the latest approved
     month before NEW's first month; else the newest earlier-starting session. */
  function pickBase(list, appr, nw) {
    const before = appr.filter(a => Number(a.MONTH_ID) < nw.start).sort((a, b) => b.MONTH_ID - a.MONTH_ID);
    for (const a of before) {
      const s = list.find(x => x.id === a.SESSION_ID);
      if (s && s.id !== nw.id) return s;
    }
    return list.find(x => x.id !== nw.id && x.start && x.start < nw.start && x.savedAt <= nw.savedAt) || null;
  }

  router.get('/pp-gap/sessions', requirePermission(PERM), asyncHandler(async (req, res) => {
    const { list, appr } = await sessionList();
    const nw = list[0] || null;
    res.json({ sessions: list, approvals: appr, defaultNew: nw?.id || null, defaultBase: nw ? (pickBase(list, appr, nw)?.id || null) : null });
  }));

  router.get('/pp-gap', requirePermission(PERM), asyncHandler(async (req, res) => {
    const { list, appr } = await sessionList();
    const want = (k) => { const v = String(req.query[k] || '').trim(); return v && SID_RE.test(v) ? v : ''; };
    const nw = list.find(x => x.id === want('newSession')) || list[0];
    if (!nw) return res.status(404).json({ error: 'No saved Purchase Plan session yet.' });
    const base = list.find(x => x.id === want('baseSession')) || pickBase(list, appr, nw);
    if (!base) return res.status(404).json({ error: `No earlier session to compare ${nw.id} with.` });
    if (base.id === nw.id) return res.status(400).json({ error: 'Pick two different sessions.' });

    const sel = Object.entries(COLS).map(([a, c]) =>
      `SUM(IFF(p.SESSION_ID = @b, p.${c}, NULL)) AS B_${a}, SUM(IFF(p.SESSION_ID = @n, p.${c}, NULL)) AS N_${a}`).join(',\n             ');
    const rows = await sf.query(`
      WITH v AS (
        SELECT SESSION_ID, MONTH_ID, RDC_CD, MAJ_CAT, MAX(VETTED_VAL) AS VAL
          FROM ${PP_VET}
         WHERE COL_NAME = 'BGT_PUR_Q_INIT' AND COALESCE(LEVEL, 'MAJ_CAT') = 'MAJ_CAT' AND SESSION_ID IN (@b, @n)
         GROUP BY 1, 2, 3, 4)
      SELECT p.MAJ_CAT, p.MONTH_ID, MAX(p.SSN) AS SSN,
             MAX(pm.SEG) AS SEG, MAX(pm.DIV) AS DIV, MAX(pm.SUB_DIV) AS SUB_DIV,
             ${sel},
             SUM(IFF(p.SESSION_ID = @b, COALESCE(v.VAL, p.BGT_PUR_Q_INIT), NULL)) AS B_PUR_V,
             SUM(IFF(p.SESSION_ID = @n, COALESCE(v.VAL, p.BGT_PUR_Q_INIT), NULL)) AS N_PUR_V
        FROM ${GLD}.MTF_PP_PLAN_SAVED p
        LEFT JOIN v ON v.SESSION_ID = p.SESSION_ID AND v.MONTH_ID = p.MONTH_ID AND v.RDC_CD = p.RDC_CD AND v.MAJ_CAT = p.MAJ_CAT
        LEFT JOIN ${SLV}.SLV_DIM_PRODUCT pm ON pm.MAJ_CAT = p.MAJ_CAT
       WHERE p.SESSION_ID IN (@b, @n)
       GROUP BY p.MAJ_CAT, p.MONTH_ID`, { b: base.id, n: nw.id }, { timeout: 120 });

    // GRC only for the bridge months: BASE's months before NEW starts (e.g. Oct-26)
    const bridgeMonths = base.months.filter(m => m < nw.start);
    const from = bridgeMonths[0];
    const to   = bridgeMonths[bridgeMonths.length - 1];
    let grc = [], grcAsOf = null;
    if (bridgeMonths.length) try {
      grc = await sf.query(`
        WITH z AS (SELECT TRIM(MATKL) AS MATKL, MAX(MAJ_CAT) AS MJ, MAX(SEG) AS SEG FROM ${DB}.BRONZE.ZMC_MASTER GROUP BY 1)
        SELECT z.MJ AS MAJ_CAT, MAX(z.SEG) AS ZSEG, TO_NUMBER(TO_CHAR(g.GRC_DATE, 'YYYYMM')) AS MONTH_ID,
               SUM(g.GRC_QTY) / 1000 AS GRC, TO_VARCHAR(MAX(g.GRC_DATE), 'YYYY-MM-DD') AS LAST_DT
          FROM ${DB}.GOLD.VW_GRC_DAILY_SNAP g
          JOIN z ON z.MATKL = TRIM(g.MC_CODE)
         WHERE g.ST_CD IN (${GRC_SITES.map(s => `'${s}'`).join(', ')})
           AND g.GRC_DATE >= @f::DATE AND g.GRC_DATE < @t::DATE
         GROUP BY 1, 3`, { f: monthStart(from), t: monthStart(nextMonth(to)) }, { timeout: 120 });
      grcAsOf = grc.reduce((m, r) => (r.LAST_DT && (!m || r.LAST_DT > m) ? r.LAST_DT : m), null);
    } catch (err) {
      // GRC is context, not the report: answer without it rather than fail the page
      grc = []; grcAsOf = null;
    }

    res.json({
      base, new: nw,
      bridgeMonths,
      overlapMonths: nw.months.filter(m => base.months.includes(m)),
      grcSites: GRC_SITES, grcAsOf,
      rows, grc,
    });
  }));
};
