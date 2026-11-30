import logging
from fastapi import APIRouter, HTTPException, BackgroundTasks
from pydantic import BaseModel
from typing import Optional
import pandas as pd
from ..db import get_connection
from ..algorithms.sale_budget import compute_sale_budget

router = APIRouter()
logger = logging.getLogger(__name__)


class ComputeRequest(BaseModel):
    config_id: int


def _run_computation(config_id: int):
    """
    Background task:
    1. Load config
    2. Pull sale & stock data from Snowflake (via DB view/linked server) or SQL staging
    3. Compute budget
    4. Save results to SALE_PLAN_RESULT
    """
    try:
        conn = get_connection()
        cursor = conn.cursor()

        # Load config
        cursor.execute("SELECT * FROM SALE_PLAN_CONFIG WHERE ID=?", config_id)
        cfg_row = cursor.fetchone()
        if not cfg_row:
            logger.error(f"Config {config_id} not found")
            return
        cfg = dict(zip([d[0] for d in cursor.description], cfg_row))

        budget_fy   = cfg['BUDGET_FY']
        budget_week = cfg['BUDGET_WEEK']
        base_week   = cfg['BASE_WEEK']
        ref1_week   = cfg.get('REF1_WEEK') or budget_week
        ref2_weeks  = cfg.get('REF2_WEEKS') or 4
        ref3_season = cfg.get('REF3_SEASON') or ''

        logger.info(f"Computing sale plan config {config_id}: FY={budget_fy} Week={budget_week}")

        # ── Load Store Master ──────────────────────────────
        cursor.execute("SELECT ST_CD as st_cd, ST_NM as st_nm, STATUS as status, STATE as state, ASP as asp FROM ST_MASTER")
        store_rows = cursor.fetchall()
        store_cols = [d[0] for d in cursor.description]
        store_df = pd.DataFrame(store_rows, columns=store_cols)

        # ── Load Store Week Master ──────────────────────────
        # Get the LY_SAME_DT for budget week (to fetch LYSP data)
        cursor.execute("""
            SELECT DISTINCT ST_CD, FY_WEEK, LY_SAME_DT, FY_WEEK_ST_DT, FY_WEEK_END_DT, SSN
            FROM STORE_WEEK_MASTER
            WHERE FY=? AND FY_WEEK=?
        """, budget_fy, budget_week)
        wk_rows = cursor.fetchall()
        wk_cols = [d[0] for d in cursor.description]
        wk_df = pd.DataFrame(wk_rows, columns=wk_cols)

        if wk_df.empty:
            logger.warning(f"No store-week data found for FY={budget_fy} Week={budget_week}")
            cursor.execute("UPDATE SALE_PLAN_CONFIG SET STATUS='FAILED' WHERE ID=?", config_id)
            conn.commit()
            conn.close()
            return

        # ── Load Product Master ────────────────────────────
        cursor.execute("SELECT MAJ_CAT as maj_cat, SSN as ssn, ASP as asp FROM PRODUCT_MASTER")
        prod_rows = cursor.fetchall()
        prod_df = pd.DataFrame(prod_rows, columns=[d[0] for d in cursor.description])

        # ── Build computation data (placeholder using available DB tables) ──
        # In production this will join with Snowflake ET_SALE_DATA & ET_STOCK_DATA
        # Here we build the skeleton with zeros - replace with actual Snowflake query
        stores = store_df[['st_cd', 'st_nm', 'status', 'state', 'asp']].copy()
        products = prod_df[['maj_cat', 'ssn']].drop_duplicates()

        # Cross join stores × products
        stores['_key'] = 1
        products['_key'] = 1
        combo_df = stores.merge(products, on='_key').drop('_key', axis=1)
        combo_df['fy_week'] = budget_week
        combo_df['store_status'] = combo_df['status']

        # Placeholder zeros for sale/stock metrics (replace with Snowflake query)
        for col in ['base_qty','base_value','ref1_qty','ref1_value','ref2_qty','ref2_value',
                    'ref3_qty','ref3_value','lysp_base_qty','lysp_base_value','lysp_base_gm',
                    'lysp_ref1_qty','lysp_ref1_value','lysp_ref2_qty','lysp_ref2_value',
                    'lysp_ref3_qty','lysp_ref3_value','lysp_ref3_gm','lysp_ref3_avg_qty',
                    'lysp_avg_stock_qty','lysp_avg_stock_val']:
            combo_df[col] = 0.0

        # ── Run algorithm ──────────────────────────────────
        logger.info("Running BRD algorithm (REF5-REF22)...")
        result_df = compute_sale_budget(combo_df, store_df[['st_cd', 'asp']])
        logger.info(f"Algorithm done — {len(result_df):,} rows computed")

        # ── Save results ───────────────────────────────────
        def _v(val, default=0):
            """Convert numpy scalar to native Python type — prevents BCP driver type error."""
            if val is None:
                return default
            try:
                if pd.isna(val):
                    return default
            except (TypeError, ValueError):
                pass
            if hasattr(val, 'item'):
                return val.item()
            return val

        logger.info("Deleting previous results...")
        cursor.execute("DELETE FROM SALE_PLAN_RESULT WHERE CONFIG_ID=?", config_id)

        rows = [
            (
                config_id,
                _v(r.get('st_cd'), None), _v(r.get('st_nm'), None),
                _v(r.get('maj_cat'), None), _v(r.get('ssn'), None),
                _v(r.get('fy_week'), None), _v(r.get('store_status'), None), _v(r.get('state'), None),
                _v(r.get('base_qty')),       _v(r.get('base_value')),
                _v(r.get('ref1_qty')),       _v(r.get('ref1_value')),
                _v(r.get('ref2_qty')),       _v(r.get('ref2_value')),
                _v(r.get('ref3_qty')),       _v(r.get('ref3_value')),
                _v(r.get('lysp_base_qty')),  _v(r.get('lysp_base_value')), _v(r.get('lysp_base_gm')),
                _v(r.get('lysp_ref1_qty')),  _v(r.get('lysp_ref1_value')),
                _v(r.get('lysp_ref2_qty')),  _v(r.get('lysp_ref2_value')),
                _v(r.get('lysp_ref3_qty')),  _v(r.get('lysp_ref3_value')), _v(r.get('lysp_ref3_gm')),
                _v(r.get('lysp_avg_stock_qty')), _v(r.get('lysp_avg_stock_val')),
                _v(r.get('algo_ref5')),  _v(r.get('algo_ref6')),
                _v(r.get('algo_ref7')),  _v(r.get('algo_ref8')),
                _v(r.get('algo_ref9')),  _v(r.get('algo_ref10')),
                _v(r.get('algo_ref11')), _v(r.get('algo_ref12')),
                _v(r.get('algo_ref13')), _v(r.get('algo_ref14')),
                _v(r.get('algo_ref15')), _v(r.get('algo_ref16')),
                _v(r.get('algo_ref17')), _v(r.get('algo_ref18')),
                _v(r.get('algo_ref19')), _v(r.get('algo_ref20')),
                _v(r.get('algo_ref21')), _v(r.get('algo_ref22')),
                _v(r.get('budget_qty')), _v(r.get('asp')), _v(r.get('budget_value'))
            )
            for r in result_df.to_dict('records')
        ]

        logger.info(f"Bulk inserting {len(rows):,} rows...")
        # NOTE: do NOT set cursor.fast_executemany = True — it uses the BCP wire
        # protocol which rejects numpy-derived types and causes "Invalid column type
        # from bcp client for colid 1". Standard executemany is safe.
        cursor.executemany("""
            INSERT INTO SALE_PLAN_RESULT
              (CONFIG_ID,ST_CD,ST_NM,MAJ_CAT,SSN,FY_WEEK,STORE_STATUS,STATE,
               BASE_QTY,BASE_VALUE,REF1_QTY,REF1_VALUE,REF2_QTY,REF2_VALUE,
               REF3_QTY,REF3_VALUE,LYSP_BASE_QTY,LYSP_BASE_VALUE,LYSP_BASE_GM,
               LYSP_REF1_QTY,LYSP_REF1_VALUE,LYSP_REF2_QTY,LYSP_REF2_VALUE,
               LYSP_REF3_QTY,LYSP_REF3_VALUE,LYSP_REF3_GM,LYSP_AVG_STOCK_QTY,
               LYSP_AVG_STOCK_VAL,ALGO_REF5,ALGO_REF6,ALGO_REF7,ALGO_REF8,
               ALGO_REF9,ALGO_REF10,ALGO_REF11,ALGO_REF12,ALGO_REF13,ALGO_REF14,
               ALGO_REF15,ALGO_REF16,ALGO_REF17,ALGO_REF18,ALGO_REF19,ALGO_REF20,
               ALGO_REF21,ALGO_REF22,BUDGET_QTY,ASP,BUDGET_VALUE)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,
                    ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        """, rows)

        cursor.execute("UPDATE SALE_PLAN_CONFIG SET STATUS='DONE', COMPLETED_AT=GETDATE() WHERE ID=?", config_id)
        conn.commit()
        conn.close()
        logger.info(f"Sale plan config {config_id} completed. Rows saved: {len(result_df)}")

    except Exception as e:
        logger.error(f"Error computing config {config_id}: {e}", exc_info=True)
        try:
            conn = get_connection()
            cursor = conn.cursor()
            cursor.execute("UPDATE SALE_PLAN_CONFIG SET STATUS='FAILED' WHERE ID=?", config_id)
            conn.commit()
            conn.close()
        except Exception:
            pass


@router.post("/compute")
async def compute(req: ComputeRequest, background_tasks: BackgroundTasks):
    background_tasks.add_task(_run_computation, req.config_id)
    return {"message": "Computation started", "config_id": req.config_id}


@router.get("/health")
async def health():
    return {"status": "ok", "service": "ml-engine"}


# The watchdog's probe (ensure-services.ps1). /health above is async and does no
# I/O, so it answered in 1 ms throughout the 30-Sep-2026 outage, when every
# Snowflake login inside this process had been stuck since 11:43 and no real
# request could complete. This one does what a real request does:
#
#   * a SYNC handler, so it runs on the same worker pool the routes use: if that
#     pool is jammed, this probe queues too and the watchdog's 10 s curl times out;
#   * a FRESH login + SELECT 1, not a pooled connection, because the login is
#     the step that stalled.
#
# 503 ONLY for a hang, which is what a restart cures. A quick error (Snowflake
# down, auth refused) answers 200 with status "degraded": restarting ml-engine
# would not fix it, and would kill any compute run in flight for nothing.
_SF_PROBE_DEADLINE_S = 8.0


@router.get("/health/snowflake")
def health_snowflake():
    import time
    from fastapi.responses import JSONResponse
    from .. import sfdb
    from ..sf_connect import SnowflakeConnectTimeout, connect_with_deadline

    def probe():
        import snowflake.connector
        conn = sfdb._connect_once(snowflake.connector, None, sfdb.READ_WH, None)
        try:
            conn.cursor().execute("SELECT 1").fetchone()
        finally:
            conn.close()
        return {}

    t0 = time.perf_counter()
    try:
        connect_with_deadline(probe, deadline=_SF_PROBE_DEADLINE_S, what="Health-probe")
    except SnowflakeConnectTimeout as e:
        return JSONResponse(status_code=503, content={
            "status": "hung", "service": "ml-engine", "snowflake": "timeout", "error": str(e)})
    except Exception as e:  # noqa: BLE001 — Snowflake answered, just not with success
        return {"status": "degraded", "service": "ml-engine", "snowflake": "error",
                "error": str(e).splitlines()[0][:300],
                "ms": int((time.perf_counter() - t0) * 1000)}
    return {"status": "ok", "service": "ml-engine", "snowflake": "ok",
            "ms": int((time.perf_counter() - t0) * 1000), "pool": sfdb.pool_stats()}
