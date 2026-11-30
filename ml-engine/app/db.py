import os
import pyodbc
from dotenv import load_dotenv
from . import sf_wh as _WH

load_dotenv()

"""── WHICH ODBC DRIVER, DECIDED FROM WHAT IS INSTALLED ────────────────────────
This was hardcoded to 'ODBC Driver 17 for SQL Server'. On a host without that
exact driver EVERY SQL Server call in the engine dies before it reaches the
network, with

    InterfaceError: ('IM002', '[Microsoft][ODBC Driver Manager] Data source name
    not found and no default driver specified (0) (SQLDriverConnect)')

which names neither the driver nor the server and reads like a config or
credentials fault. MEASURED on this host 23-Sep-2026: driver 18 and driver 17 are
both absent, the legacy 'SQL Server' driver IS present and connects to the real
server (Microsoft SQL Server 2022 RTM-GDR) with the same DB_* settings. So the
server, the credentials and the network were all fine; only the driver name was
wrong, and one hardcoded string took the whole importer down.

NEWEST FIRST, LEGACY LAST. 18 and 17 are the maintained Microsoft drivers; the
plain 'SQL Server' entry is the one Windows has shipped forever (SQLSRV32). It
works — it is what answered above — but it predates several types and is a
FALLBACK, not a target, so choosing it logs a warning naming the driver to
install rather than passing silently.

DB_ODBC_DRIVER OVERRIDES ALL OF IT, for a host that has something this list does
not know about. An override that is not installed is still used, so the failure
names what was asked for instead of quietly substituting something else.

TrustServerCertificate=yes is kept for all of them: driver 18 defaults to
Encrypt=yes and would otherwise refuse this server's certificate."""

_DRIVER_PREFERENCE = (
    'ODBC Driver 18 for SQL Server',
    'ODBC Driver 17 for SQL Server',
    'SQL Server',
)


def _pick_driver():
    override = os.getenv('DB_ODBC_DRIVER')
    try:
        installed = set(pyodbc.drivers())
    except Exception:
        installed = set()
    if override:
        if override not in installed:
            print(f"[db] WARNING: DB_ODBC_DRIVER={override!r} is not installed. "
                  f"Installed: {sorted(installed) or '(none)'}")
        return override
    for name in _DRIVER_PREFERENCE:
        if name in installed:
            if name == _DRIVER_PREFERENCE[-1]:
                print(f"[db] WARNING: falling back to the legacy {name!r} ODBC driver — "
                      f"install 'ODBC Driver 18 for SQL Server' (msodbcsql18) on this host.")
            return name
    # Nothing recognised. Keep the historical name so the error is the familiar one,
    # but say what IS available, which is the part the raw IM002 never tells you.
    print(f"[db] WARNING: no known SQL Server ODBC driver found. "
          f"Installed: {sorted(installed) or '(none)'}")
    return _DRIVER_PREFERENCE[1]


ODBC_DRIVER = _pick_driver()

CONN_STR = (
    f"DRIVER={{{ODBC_DRIVER}}};"
    f"SERVER={os.getenv('DB_SERVER')};"
    f"DATABASE={os.getenv('DB_DATABASE')};"
    f"UID={os.getenv('DB_USER')};"
    f"PWD={os.getenv('DB_PASSWORD')};"
    f"TrustServerCertificate=yes;"
)


def get_connection():
    return pyodbc.connect(CONN_STR)


def load_ref_active_flags(fy):
    """Load Month Ref Config per-month active flags for an FY.

    Returns { calendar_month(int 1-12): {'b1','b2','b3','b4','min_rxl','min_lysp': bool} }.
    NOTE: MONTH_PLAN_REF_CONFIG.FY_MONTH is the FY ordinal (Apr=1 … Mar=12), but the plan
    data rows (AUTO_DISP_PLAN_MONTH_WISE_REF_DATA) carry the CALENDAR month, so we convert
    the key to calendar month here (ord 1-9 → +3 = Apr..Dec; ord 10-12 → -9 = Jan..Mar).
    A term is active iff its flag is 1/true (0 and NULL → off). Months absent from the
    returned dict have NO config row → caller treats all-active. Any error → {}.
    """
    flags = {}
    try:
        conn = get_connection()
        try:
            cur = conn.cursor()
            cur.execute(
                "SELECT FY_MONTH, BASE1, BASE2, BASE3, BASE4, MIN_RXL_GR, MIN_LYSP "
                "FROM dbo.MONTH_PLAN_REF_CONFIG WHERE FY = ?", str(fy))
            on = lambda v: v is True or v == 1
            for row in cur.fetchall():
                ordm = int(row[0])
                cal_m = ordm + 3 if ordm <= 9 else ordm - 9   # FY ordinal → calendar month
                flags[cal_m] = {
                    'b1': on(row[1]), 'b2': on(row[2]), 'b3': on(row[3]), 'b4': on(row[4]),
                    'min_rxl': on(row[5]), 'min_lysp': on(row[6]),
                }
            cur.close()
        finally:
            conn.close()
    except Exception:
        return {}
    return flags


def load_week_ref_active_flags(fy):
    """Load Week Ref Config per-week active flags for an FY.

    Returns { FY_WEEK(int): {'b1','b2','b3','b4','min_rxl','min_lysp': bool} }.
    Unlike the monthly loader, FY_WEEK is already fiscal-relative, so the key is
    used directly (NO ordinal -> calendar-month conversion). Source table:
    dbo.WEEK_PLAN_REF_CONFIG (FY, FY_WEEK, BASE1..4, RXL_GR, LYSP, LW).
    Column map: BASE1..4 -> b1..b4, RXL_GR -> min_rxl, LYSP -> min_lysp.
    A term is active iff its flag is 1/true (0 and NULL -> off). Weeks absent
    from the returned dict have NO config row -> caller treats all-active.
    Any error -> {}.
    """
    flags = {}
    try:
        conn = get_connection()
        try:
            cur = conn.cursor()
            cur.execute(
                "SELECT FY_WEEK, BASE1, BASE2, BASE3, BASE4, RXL_GR, LYSP "
                "FROM dbo.WEEK_PLAN_REF_CONFIG WHERE FY = ?", str(fy))
            on = lambda v: v is True or v == 1
            for row in cur.fetchall():
                wk = int(row[0])
                flags[wk] = {
                    'b1': on(row[1]), 'b2': on(row[2]), 'b3': on(row[3]), 'b4': on(row[4]),
                    'min_rxl': on(row[5]), 'min_lysp': on(row[6]),
                }
            cur.close()
        finally:
            conn.close()
    except Exception:
        return {}
    return flags


def get_snowflake_connection():
    from .sf_connect import connect_with_deadline
    from .sf_pool import pooled_connect
    # Deadline-bound: a stalled login must fail this request, not park the thread. See sf_connect.py.
    # Pooled: a clean session goes back for reuse on close(); see app/sf_pool.py.
    key = ("db", os.getenv('SNOWFLAKE_ACCOUNT'), os.getenv('SNOWFLAKE_USER'),
           os.getenv('SNOWFLAKE_DATABASE'), os.getenv('SNOWFLAKE_SCHEMA'), str(_WH.COMPUTE_WH).upper())
    return pooled_connect(key, lambda: connect_with_deadline(_open_snowflake_connection))


def _open_snowflake_connection():
    import snowflake.connector
    from .sf_auth import credentials  # key-pair when configured, password otherwise
    from .sf_connect import LOGIN_TIMEOUT_S
    conn = snowflake.connector.connect(
        account=os.getenv('SNOWFLAKE_ACCOUNT'),
        **credentials(os.getenv('SNOWFLAKE_USER'), os.getenv('SNOWFLAKE_PASSWORD')),
        login_timeout=LOGIN_TIMEOUT_S,
        warehouse=_WH.COMPUTE_WH,   # AKS compute warehouse — never V2_WH, never the account default (app/sf_wh.py)
        database=os.getenv('SNOWFLAKE_DATABASE'),
        schema=os.getenv('SNOWFLAKE_SCHEMA'),
    )
    # Per-module QUERY_TAG for cost attribution — best-effort, never raises.
    try:
        from .sf_query_tag import apply as _apply_tag
        _apply_tag(conn)
    except Exception:
        pass
    return conn
