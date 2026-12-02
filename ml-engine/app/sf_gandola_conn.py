"""Snowflake connection + table names shared by the sf_* MIS routers (02-Dec-2026).

Split out of worker/auto_gandola_sf.py so the MIS ml-engine can serve /sf-gandola/params and
friends without importing the D-Weekly compute engine, which pulls in the SQL Server workers
(pyodbc). The connection code is unchanged: same pool key, same deadline, same query tag.
"""
import os

try:
    import snowflake.connector  # noqa: F401
except Exception:  # pragma: no cover - import guarded so the module still loads
    snowflake = None

from . import sf_wh as _WH

SF_SCHEMA = os.getenv("SNOWFLAKE_SCHEMA", "BRONZE")

# Table names carry no family prefix (db-script 260); PFX stays "" so `PFX + "<INPUT>"` call
# sites read the same as before.
PFX = ""
TARGET = PFX + "ST_FLR_MAJ_CAT_AUTO_GANDOLA_WK"
SAVED = PFX + "ST_FLR_MAJ_CAT_AUTO_GANDOLA_SAVED_WK"


def get_sf_connection(warehouse=None):
    """Snowflake connection for the Gandola family.

    `warehouse` defaults to the COMPUTE warehouse, which is the safe default: a plan run on the
    read warehouse would be wrong, whereas a dropdown on the compute warehouse is merely
    unisolated. Endpoints that are PURELY interactive reads (dropdowns, filter lists, split-level
    menus) pass `_WH.READ_WH` — or call `get_sf_read_connection()` — so they cannot queue behind a
    multi-minute compute. Never V2_WH either way; see app/sf_wh.py.
    """
    if snowflake is None:
        raise RuntimeError("snowflake-connector-python is not installed in this environment.")
    acct = os.getenv("SNOWFLAKE_ACCOUNT")
    if not acct:
        raise RuntimeError("SNOWFLAKE_ACCOUNT not set — configure ml-engine/.env (Snowflake D-Weekly).")
    wh = warehouse or _WH.COMPUTE_WH
    from .sf_connect import connect_with_deadline
    from .sf_pool import pooled_connect
    # Deadline-bound: this is the connect behind every sf_* route's _conn(), and a stalled
    # login here once hung the whole service for 80 minutes. See app/sf_connect.py.
    # Pooled: close() hands a clean session back for the next request instead of logging out;
    # a session that changed state (USE, ALTER SESSION, temp objects, BEGIN ...) is closed as
    # before. See app/sf_pool.py.
    key = ("gandola", acct, os.getenv("SNOWFLAKE_USER"), os.getenv("SNOWFLAKE_DATABASE", "V2RETAIL"),
           SF_SCHEMA, str(wh).upper())
    return pooled_connect(key, lambda: connect_with_deadline(lambda: _open_sf_connection(acct, wh)))


def _open_sf_connection(acct, wh):
    from .sf_auth import credentials  # key-pair when configured, password otherwise
    from .sf_connect import LOGIN_TIMEOUT_S
    conn = snowflake.connector.connect(
        account=acct,
        **credentials(os.getenv("SNOWFLAKE_USER"), os.getenv("SNOWFLAKE_PASSWORD")),
        login_timeout=LOGIN_TIMEOUT_S,
        database=os.getenv("SNOWFLAKE_DATABASE", "V2RETAIL"),
        schema=SF_SCHEMA,
        warehouse=wh,
    )
    # No explicit ALTER WAREHOUSE ... RESUME here (removed 16-Nov-2026): every warehouse has
    # AUTO_RESUME = TRUE, so the first query wakes it anyway. The explicit resume ran on EVERY
    # connection (~3,300 a day on AKS_WH_L) and woke the warehouse - billing its 60-second
    # minimum - even for requests that then needed no compute.
    # Stamp the session with the calling module/endpoint so Snowflake's own QUERY_HISTORY can
    # attribute credits per feature (Cost Monitor → "Cost by module"). Best-effort by design:
    # sf_query_tag.apply never raises. See app/sf_query_tag.py.
    try:
        from .sf_query_tag import apply as _apply_tag
        _apply_tag(conn)
    except Exception:
        pass
    return conn


def get_sf_read_connection():
    """Interactive-read connection: grids, dropdowns, filter lists, split-level menus.
    Runs on the READ warehouse so a UI click never shares a warehouse with a heavy run."""
    return get_sf_connection(_WH.READ_WH)
