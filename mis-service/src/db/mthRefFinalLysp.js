'use strict';
/* ============================================================================
   db/mthRefFinalLysp.js — Month Ref Data "Season Condition" (db-scripts/444)
   ----------------------------------------------------------------------------
   Fills the three FINAL columns of AKS_SILVER.SLV_FCT_MTH_REF:

     category's season IN the saved condition -> FINAL_LYSP_* = LYSM_*
     every other category (incl. no season)   -> FINAL_LYSP_* = LYSP_*

   Season = SSN_MAP_SQL below: the AKS product master, else the ZMC
   major-category master. The same map feeds the grid's SEASON column, so what
   the page displays is what the rule used.

   Two callers:
     * the page's Save          -> every row (operator's choice)
     * a finished "Load from proc" (routes/akash/masterData.js) -> the loaded FY,
       re-applying the SAVED condition so a reload never leaves FINAL stale.
   ------------------------------------------------------------------------- */
const sf = require('./snowflake');

const T_REF  = `${sf.SCHEMA.SILVER}.SLV_FCT_MTH_REF`;
const T_PROD = `${sf.SCHEMA.SILVER}.SLV_DIM_PRODUCT`;
const T_CFG  = 'V2RETAIL.AKS_OPS.MTH_REF_FINAL_LYSP_CFG';
const WH     = () => process.env.AKS_SF_LOAD_WAREHOUSE || 'AKS_WH_L';

const T_ZMC  = 'V2RETAIL.SILVER.VW_ZMC_MASTER';

/* ── MAJ_CAT -> season, ONE row per category ─────────────────────────────────
   1. AKS product master (SLV_DIM_PRODUCT.SSN) — the planning master, wins.
   2. else the ZMC major-category master (SILVER.VW_ZMC_MASTER.SEASON).
   Measured 2026-10-07: the fact holds 1,217 categories; 456 resolve in (1), 760
   of the other 761 in (2) — only W_C_SLUB is in neither. (1) and (2) disagree on
   4 (FW_K_SLIPPER, LS_W/M_SNGLS, LS_FACE_GEL: AKS A, ZMC S) and (1) wins. Five
   ZMC categories carry both 'NA' and 'A' (RIB, TERRY, IMP, VISCOSE, WAFFLE):
   a real season beats 'NA', then the most-used one, then alphabetical — so the
   pick is stable. 'NA' itself is kept as a season (76 ZMC categories have only
   that). Output MAJ_CAT is upper-trimmed; join with UPPER(fact.MAJ_CAT).
   Used by the grid's SEASON column (routes/akash/salePlan.js MREF_FROM) AND by
   apply() below, so the season shown is the season the rule used. */
const SSN_MAP_SQL = `(
  SELECT COALESCE(a.MAJ_CAT, z.MAJ_CAT) AS MAJ_CAT,
         COALESCE(a.SSN, z.SSN)         AS SSN
    FROM (SELECT UPPER(TRIM(MAJ_CAT)) AS MAJ_CAT, UPPER(MAX(NULLIF(TRIM(SSN), ''))) AS SSN
            FROM ${T_PROD} WHERE NULLIF(TRIM(MAJ_CAT), '') IS NOT NULL GROUP BY 1) a
    FULL OUTER JOIN
         (SELECT UPPER(TRIM(MAJ_CAT)) AS MAJ_CAT, UPPER(TRIM(SEASON)) AS SSN
            FROM ${T_ZMC}
           WHERE NULLIF(TRIM(MAJ_CAT), '') IS NOT NULL AND NULLIF(TRIM(SEASON), '') IS NOT NULL
           GROUP BY 1, 2
         QUALIFY ROW_NUMBER() OVER (PARTITION BY UPPER(TRIM(MAJ_CAT))
                   ORDER BY IFF(UPPER(TRIM(SEASON)) = 'NA', 1, 0), COUNT(*) DESC, UPPER(TRIM(SEASON))) = 1) z
      ON z.MAJ_CAT = a.MAJ_CAT
   WHERE COALESCE(a.SSN, z.SSN) IS NOT NULL)`;

const SEASON_RE = /^[A-Z0-9_&\- ]{1,20}$/;
const FY_RE = /^\d{4}-\d{2}$/;

/** Seasons, upper-cased, de-duplicated, and only of a safe shape (they reach SQL as literals). */
function cleanSeasons(list) {
  const out = [];
  for (const s of Array.isArray(list) ? list : String(list || '').split(',')) {
    const v = String(s == null ? '' : s).trim().toUpperCase();
    if (v && SEASON_RE.test(v) && !out.includes(v)) out.push(v);
  }
  return out;
}

/* One Season Condition per ref table: the table it writes and its config row
   (MTH_REF_FINAL_LYSP_CFG.ID). 1 = Month Ref, 2 = Variant Ref (db-scripts/500). */
function forTable(tRef, cfgId, tag) {
  /** Every season of the categories in Month Ref Data, with how many categories carry it. */
  async function listSeasons() {
    const rows = await sf.query(`
      SELECT m.SSN, COUNT(*) AS CATS
        FROM (SELECT DISTINCT UPPER(MAJ_CAT) AS MAJ_CAT FROM ${tRef}) f
        JOIN ${SSN_MAP_SQL} m ON m.MAJ_CAT = f.MAJ_CAT
       GROUP BY m.SSN ORDER BY CATS DESC, m.SSN`);
    return rows.map(r => ({ season: String(r.SSN).toUpperCase(), categories: Number(r.CATS) }));
  }

  /** The saved condition, or null when it has never been saved. */
  async function getConfig() {
    const r = await sf.queryOne(`SELECT SEASONS, UPDATED_BY, UPDATED_AT FROM ${T_CFG} WHERE ID = ${cfgId}`);
    if (!r) return null;
    return { seasons: cleanSeasons(r.SEASONS), updatedBy: r.UPDATED_BY, updatedAt: r.UPDATED_AT };
  }

  /**
   * Fill FINAL_LYSP_* from the given seasons. `fy` limits it to one FY ('2026-27');
   * omitted = every row. One transaction: both passes land or neither does.
   * Returns { rows, lysmRows } — rows touched, and how many of them took LYSM.
   */
  async function apply(seasons, { fy } = {}) {
    const sel = cleanSeasons(seasons);
    if (fy != null && !FY_RE.test(String(fy))) throw new Error(`bad fy "${fy}"`);
    const fyWhere = fy != null ? `FY_YEAR = '${fy}'` : '1 = 1';
    const inList = sel.map(s => `'${s.replace(/'/g, "''")}'`).join(', ');

    return sf.transaction(async (q) => {
      // Pass 1: everyone takes LYSP.
      const all = await q(`
        UPDATE ${tRef}
           SET FINAL_LYSP_SALE_Q = COALESCE(LYSP_SALE_Q, 0),
               FINAL_LYSP_SALE_V = COALESCE(LYSP_SALE_V, 0),
               FINAL_LYSP_GM_VAL = COALESCE(LYSP_GM_VAL, 0)
         WHERE ${fyWhere}`);
      let lysm = [{}];
      // Pass 2: the categories whose season is in the condition take LYSM.
      if (sel.length) {
        lysm = await q(`
          UPDATE ${tRef} t
             SET FINAL_LYSP_SALE_Q = COALESCE(t.LYSM_SALE_Q, 0),
                 FINAL_LYSP_SALE_V = COALESCE(t.LYSM_SALE_V, 0),
                 FINAL_LYSP_GM_VAL = COALESCE(t.LYSM_GM_VAL, 0)
            FROM (SELECT MAJ_CAT FROM ${SSN_MAP_SQL} WHERE SSN IN (${inList})) p
           WHERE UPPER(t.MAJ_CAT) = p.MAJ_CAT AND ${fyWhere.replace('FY_YEAR', 't.FY_YEAR')}`);
      }
      const n = (rs) => Number((rs && rs[0] && rs[0]['number of rows updated']) || 0);
      return { rows: n(all), lysmRows: sel.length ? n(lysm) : 0, seasons: sel, fy: fy || null };
    }, { warehouse: WH() });
  }

  /** Save the condition (one row) and apply it to every row. */
  async function saveAndApply(seasons, user) {
    const sel = cleanSeasons(seasons);
    await sf.query(`
      MERGE INTO ${T_CFG} t
      USING (SELECT ${cfgId} AS ID, @s AS SEASONS, @u AS UPDATED_BY) s ON t.ID = s.ID
      WHEN MATCHED THEN UPDATE SET SEASONS = s.SEASONS, UPDATED_BY = s.UPDATED_BY,
                                   UPDATED_AT = CURRENT_TIMESTAMP()
      WHEN NOT MATCHED THEN INSERT (ID, SEASONS, UPDATED_BY, UPDATED_AT)
                            VALUES (s.ID, s.SEASONS, s.UPDATED_BY, CURRENT_TIMESTAMP())`,
      { s: sel.join(','), u: String(user || 'system').slice(0, 100) });
    return apply(sel);
  }

  /**
   * After a load: re-apply the SAVED condition to that FY. A no-op when nothing
   * was ever saved (FINAL stays as the operator left it). Never throws — the load
   * already succeeded and must be reported as such.
   */
  async function reapplyAfterLoad(fy) {
    try {
      const cfg = await getConfig();
      if (!cfg) return { skipped: 'no season condition saved yet' };
      return await apply(cfg.seasons, { fy });
    } catch (err) {
      console.error(`[${tag} final-lysp] re-apply after load (fy ${fy}) failed: ${err.message}`);
      return { error: err.message };
    }
  }

  return { listSeasons, getConfig, apply, saveAndApply, reapplyAfterLoad };
}

const monthRef   = forTable(T_REF, 1, 'mth-ref');
const variantRef = forTable(`${sf.SCHEMA.SILVER}.SLV_FCT_VAR_REF`, 2, 'var-ref');

module.exports = { ...monthRef, variantRef, cleanSeasons, SSN_MAP_SQL };
