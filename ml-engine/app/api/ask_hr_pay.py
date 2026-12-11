"""V2 Ask: employee pay (CTC / gross / basic) for users cleared to see it (11-Dec-2026).

Only a holder of the `sfwg_mis_ceo:confidential` permission (Admin -> Role Management, granted to the
FULL_ACCESS role) gets figures; anyone else - and every Voice Call, whose context carries no user - gets
the standard refusal. Every lookup, allowed or refused, is written to the auth audit log.

The query is FIXED here: the model picks a mode, filters, sort and size, never SQL. So bank account,
IFSC, Aadhaar, PAN, UAN / PF / ESI numbers, phone, e-mail, address, date of birth and family columns of
the HRMS view can never be read through Ask, whatever the role.

Source: V2RETAIL.BRONZE.HRMS_EMP_VIEW_WITH_EXP (HRMS employee view, refreshed daily). It repeats an
employee once per past-experience row, with the same pay on every row, so it is grouped by employee code.
Pay columns are TEXT ('98700.00', 'NA'). "Annual CTC" and "Annual Gross" are empty in HRMS, so the annual
package = MONTHLY CTC x 12; "Annually Net CTC" is passed on as HRMS holds it.
"""
from __future__ import annotations

import asyncio
import json
import logging
import re
import time

from . import mis_ask_sql as mis_sql
from .authstore import audit

log = logging.getLogger(__name__)

NAMES = {"employee_pay"}
PERM = "sfwg_mis_ceo:confidential"
SRC = "V2RETAIL.BRONZE.HRMS_EMP_VIEW_WITH_EXP"
NO_ACCESS = "You don't have access to this data. Please contact the MIS admin."
MAX_ROWS = 100

GROUPS = {"department": "dept", "location": "loc", "designation": "desig", "company": "company"}
_SAFE = re.compile(r"[^A-Za-z0-9 &/().,_-]")


def _num(col: str) -> str:
    return f"""MAX(TRY_TO_NUMBER(REPLACE(NULLIF(TRIM("{col}"), 'NA'), ',', ''), 18, 2))"""


_BASE = f"""
WITH e AS (
  SELECT TRIM("Employee Code") AS code,
         MAX("Name of Employee") AS name, MAX("Designation") AS desig, MAX("Department") AS dept,
         MAX("Posted Location") AS loc, MAX("Company") AS company, MAX("D.O.J.") AS doj,
         BOOLOR_AGG("Is Active") AS active,
         {_num("MONTHLY CTC.")} AS monthly_ctc, {_num("Gross Salary")} AS gross_monthly,
         {_num("Basic Salary")} AS basic_monthly, {_num("Annually Net CTC")} AS annual_net_ctc
    FROM {SRC}
   WHERE NULLIF(TRIM("Employee Code"), '') IS NOT NULL
   GROUP BY 1)
"""


def allowed(user) -> bool:
    return isinstance(user, dict) and PERM in (user.get("permissions") or [])


def _clean(v) -> str:
    return _SAFE.sub("", str(v or "")).strip()[:60]


def build_sql(inp: dict) -> tuple[str, dict]:
    """The fixed query for one request, with bind values (pyformat). Raises ValueError on bad input."""
    mode = str(inp.get("mode") or "list").lower()
    if mode not in ("list", "summary"):
        raise ValueError("mode must be list or summary")
    where, binds = [], {}
    if inp.get("active_only", True) is not False:
        where.append("active")
    for key, col in (("department", "dept"), ("location", "loc"), ("designation", "desig")):
        v = _clean(inp.get(key))
        if v:
            where.append(f"{col} ILIKE %({key})s")
            binds[key] = f"%{v}%"
    t = _clean(inp.get("text"))
    if t:
        where.append("(name ILIKE %(text)s OR code ILIKE %(text)s)")
        binds["text"] = f"%{t}%"
    w = ("WHERE " + " AND ".join(where)) if where else ""
    try:
        n = int(inp.get("top_n") or 10)
    except (TypeError, ValueError):
        n = 10
    n = max(1, min(n, MAX_ROWS))
    asc = str(inp.get("order") or "").lower() == "lowest"
    if mode == "list":
        sql = (_BASE + f"""SELECT code AS emp_code, name, desig AS designation, dept AS department, loc AS location,
       company, doj AS date_of_joining, monthly_ctc, monthly_ctc * 12 AS annual_ctc, gross_monthly,
       basic_monthly, annual_net_ctc
  FROM e {w}{' AND' if w else 'WHERE'} monthly_ctc > 0
 ORDER BY monthly_ctc {'ASC' if asc else 'DESC'}, code
 LIMIT {n}""")
        return sql, binds
    g = GROUPS.get(str(inp.get("group_by") or "department").lower())
    if not g:
        raise ValueError("group_by must be department, location, designation or company")
    sql = (_BASE + f"""SELECT {g} AS group_value, COUNT(*) AS headcount, COUNT_IF(monthly_ctc > 0) AS with_pay,
       SUM(monthly_ctc) AS total_monthly_ctc, SUM(monthly_ctc) * 12 AS total_annual_ctc,
       ROUND(AVG(NULLIF(monthly_ctc, 0)), 0) AS avg_monthly_ctc, MEDIAN(NULLIF(monthly_ctc, 0)) AS median_monthly_ctc,
       MAX(monthly_ctc) AS max_monthly_ctc
  FROM e {w}
 GROUP BY 1
 ORDER BY total_monthly_ctc {'ASC' if asc else 'DESC'} NULLS LAST
 LIMIT {n}""")
    return sql, binds


_ASOF = {"at": 0.0, "v": None}


def _run_blocking(sql: str, binds: dict):
    conn = mis_sql._get_conn()
    cur = conn.cursor()
    try:
        cur.execute(sql, binds)
        cols = [d[0].lower() for d in cur.description or []]
        rows = [[mis_sql.node_value(v) for v in r] for r in cur.fetchmany(MAX_ROWS)]
        if time.time() - _ASOF["at"] > 3600:
            cur.execute("""SELECT TO_VARCHAR(CONVERT_TIMEZONE('Asia/Kolkata', LAST_ALTERED), 'DD-Mon-YYYY HH24:MI')
                             FROM V2RETAIL.INFORMATION_SCHEMA.TABLES
                            WHERE TABLE_SCHEMA = 'BRONZE' AND TABLE_NAME = 'HRMS_EMP_VIEW_WITH_EXP'""")
            r = cur.fetchone()
            _ASOF.update(at=time.time(), v=r[0] if r else None)
        return cols, rows
    finally:
        cur.close()


def _who(user) -> dict:
    u = user if isinstance(user, dict) else {}
    return {"user_id": u.get("id"), "username": u.get("username")}


async def run(name: str, inp: dict, ctx: dict):
    user = (ctx or {}).get("user")
    detail = json.dumps({k: inp.get(k) for k in ("mode", "group_by", "department", "location", "designation",
                                                 "text", "order", "top_n", "active_only") if inp.get(k) not in (None, "")})[:900]
    if not allowed(user):
        await asyncio.to_thread(audit, **_who(user), action="ASK_EMPLOYEE_PAY", resource="employee_pay",
                                status="denied", details=detail)
        return {"error": "no_access", "say": NO_ACCESS}
    try:
        sql, binds = build_sql(inp)
    except ValueError as e:
        return {"error": str(e)}
    cols, rows = await asyncio.to_thread(_run_blocking, sql, binds)
    await asyncio.to_thread(audit, **_who(user), action="ASK_EMPLOYEE_PAY", resource="employee_pay",
                            status="success", details=detail)
    return {
        "columns": cols, "rows": rows, "rowCount": len(rows),
        "source": "HRMS employee master", "as_of": _ASOF["v"],
        "units": "Rupees. monthly_ctc / gross_monthly / basic_monthly are per month; annual_ctc = monthly CTC x 12; "
                 "annual_net_ctc is HRMS's own annual net CTC.",
        "note": "Active employees only unless active_only was false. Employees with no CTC in HRMS are left out of lists.",
    }
