"""Report Snapshots: each report's own schedule, set on the Report Snapshots page (16-Dec-2026).

There is ONE scheduler. A report's schedule is an ordinary Dump Scheduler row (kind `report_snapshot`,
config {reportId, waitMinutes}) written through the Dump Scheduler's own create / update code, so host
pinning, run history, Stop, the restart re-run and the failure mail are the ones every other job uses, and
the same row can be opened on either page. One row per report; nothing is kept here.

The server named in RUN_HOST fires the cron. It may not be the server this page is open on: that one
re-reads the schedule table every couple of minutes (dump_engine.sync_schedules).

waitMinutes: hold the run until yesterday's day-wise sale and stock are complete, for at most that long,
then fail WITHOUT touching the table - readers keep the last good copy. 0 = start at once.
"""
from __future__ import annotations

import itertools
import json
import os
import threading
import time

from . import SnapError
from . import store as S

KIND = "report_snapshot"
TZ = "Asia/Kolkata"
# Every report runs on the live MIS server; the page shows it as "MIS", locked (owner, 16-Dec-2026). This is
# the name that server registers its crons under, so it must stay the real one or nothing would fire.
RUN_HOST = os.getenv("REPORT_SNAP_RUN_HOST") or "DataCenter"
MAX_WAIT_MIN = 600
QUEUE_MAX_MIN = 240                       # how long a scheduled run waits for another batch to finish
READY_KEYS = ("dw_sale", "dw_stock")      # mis_freshness.SOURCES: what the report views sum from
READY_RETRY_S = 180


# ── read ─────────────────────────────────────────────────────────────────────────────────────────
def _config(row) -> dict:
    try:
        c = json.loads(row.get("CONFIG_JSON") or "{}")
        return c if isinstance(c, dict) else {}
    except ValueError:
        return {}


def _rows() -> dict:
    """{report id: its Dump Scheduler row}. A job with no reportId (a whole group) is not a report's own."""
    from ..api import dump_scheduler as DS
    DS.ensure_cols()
    out: dict = {}
    for row in DS.D.query(f"SELECT {DS.sched_cols()} FROM {DS.D.T['SCHEDULE']} WHERE CONTAINS(CONFIG_JSON, '\"reportId\"') ORDER BY ID"):
        if row.get("VIEW_KIND") != KIND:          # the real kind, not the one it is stored under (dump_engine.kind_sql)
            continue
        rid = _config(row).get("reportId")
        if isinstance(rid, int) and not isinstance(rid, bool):
            out.setdefault(rid, row)
    return out


def _iso(v):
    return v.isoformat() if hasattr(v, "isoformat") else (str(v) if v else None)


SHARE_KEYS = ("visibility", "allowedRoles", "sharedUsers", "everyoneAccess", "owner")


def list_schedules(user: dict | None = None) -> dict:
    """{report id: schedule}, with the Dump Scheduler's column names so both pages read it the same way.
    With `user`, also who owns it, who else sees it and what this caller may do (MY_ACCESS)."""
    from ..api import dump_sched_rules as R
    from ..api import dump_scheduler as DS
    rows = _rows()
    runs = {}
    ids = [int(r["LAST_RUN_ID"]) for r in rows.values() if r.get("LAST_RUN_ID")]
    if ids:
        runs = {int(r["ID"]): r for r in DS.D.query(
            f"SELECT ID, STATUS, STARTED_AT, COMPLETED_AT, TIMING_INFO{DS.ran_col()}, ERROR_MSG, DURATION_MS FROM {DS.D.T['RUN']} WHERE ID IN ({','.join(map(str, ids))})")}
    out = {}
    for rid, row in rows.items():
        row = R.with_next_run(R.for_caller(user, row) if user else row)
        run = DS.with_start(runs.get(int(row.get("LAST_RUN_ID") or 0), {}))
        out[str(rid)] = {
            **{k: row.get(k) for k in ("ID", "NAME", "CRON_EXPR", "LAST_STATUS", "RUN_HOST", "TIMEOUT_MIN")},
            **{k: _iso(row.get(k)) for k in ("CREATED_AT", "UPDATED_AT", "START_AT", "END_AT", "LAST_RUN_AT", "NEXT_RUN", "PREV_RUN")},
            "TIMEZONE": row.get("TIMEZONE") or TZ, "ENABLED": bool(row.get("ENABLED")), "RUN_ONCE": bool(row.get("RUN_ONCE")),
            "WAIT_MINUTES": int(_config(row).get("waitMinutes") or 0), "LAST_ERROR": run.get("ERROR_MSG"),
            "LAST_DURATION_MS": run.get("DURATION_MS"), "LAST_QUEUED_AT": _iso(run.get("STARTED_AT")), "LAST_END_AT": _iso(run.get("COMPLETED_AT")),
            "LAST_START_AT": _iso(run["RUN_START_AT"]), "LAST_RAN_MS": run["RAN_MS"], "DUMP": _config(row).get("dump") or None,
            **{k: row.get(k) for k in ("OWNER_USERNAME", "VISIBILITY", "SHARED_USERS", "EVERYONE_ACCESS", "MY_ACCESS")},
            "ALLOWED_ROLES": R.parse_roles(row.get("ALLOWED_ROLES"))}
    return out


# ── write ────────────────────────────────────────────────────────────────────────────────────────
def _brief(row):
    return None if not row else {"cron": row.get("CRON_EXPR"), "enabled": bool(row.get("ENABLED")), "host": row.get("RUN_HOST"),
                                 "waitMinutes": int(_config(row).get("waitMinutes") or 0),
                                 "dump": _config(row).get("dump") or None, "owner": row.get("OWNER_USERNAME"),
                                 "visibility": row.get("VISIBILITY")}


def save(user: dict, report_id: int, body: dict, who: str, ip) -> None:
    """Create or change the report's schedule: {cronExpr, startAt, endAt, runOnce, timeoutMin, enabled,
    waitMinutes, dump, visibility, allowedRoles, sharedUsers, everyoneAccess, owner}. The server is not a choice:
    always RUN_HOST. The cron, window, timeout, owner and sharing are checked by the Dump Scheduler's own rules
    (a sharing key left out keeps what is stored). dump: null = snapshot only, else report_snapshot/dump.py."""
    from ..api import dump_scheduler as DS
    from ..api import dumps as DM
    from . import dump as DP
    rep = S.get_report(report_id, with_ddl=False)
    dump = DP.clean(body.get("dump"))
    if dump and not DM.out_dir_allowed(dump["base"]):
        raise SnapError(400, f"'{dump['base']}' is not an allowed dump folder. Dumps may write only under: "
                             + "; ".join(DM._dump_roots()) + " (DUMP_ALLOWED_ROOTS in ml-engine/.env).")
    wait = body.get("waitMinutes", 0)
    if isinstance(wait, bool) or not isinstance(wait, int) or not 0 <= wait <= MAX_WAIT_MIN:
        raise SnapError(400, f"Wait must be 0 to {MAX_WAIT_MIN} minutes")
    if not isinstance(body.get("enabled"), bool):
        raise SnapError(400, "enabled must be true or false")
    old = _rows().get(report_id)
    b = {"name": f"SNAPSHOT - {rep['REPORT_NAME']}", "viewKind": KIND, "cronExpr": body.get("cronExpr"), "timezone": TZ,
         "enabled": body["enabled"], "startAt": body.get("startAt"), "endAt": body.get("endAt"),
         "runOnce": body.get("runOnce") is True, "timeoutMin": body.get("timeoutMin"),
         "runHost": RUN_HOST,
         "description": (old or {}).get("DESCRIPTION") or "One report's daily copy. Set on the Report Snapshots page.",
         "config": {**{k: v for k, v in (_config(old) if old else {}).items() if k != "dump"},
                    "reportId": report_id, "waitMinutes": wait, **({"dump": dump} if dump else {})},
         **{k: body[k] for k in SHARE_KEYS if k in body}}
    # The folder is left out of an update: the Dump Scheduler keeps what is stored.
    res = DS._update(user, old["ID"], b) if old else DS._create(user, {**b, "folder": "Report Snapshots"})
    status = getattr(res, "status_code", 200)
    if status >= 400:
        raise SnapError(status, json.loads(res.body).get("error") or "The schedule was not saved")
    if bool(rep.get("IS_ACTIVE")) != body["enabled"]:
        S.set_active(report_id, body["enabled"], who, ip)
    S.audit(report_id, "SCHEDULE", who, ip, _brief(old), _brief(_rows().get(report_id)))


def set_enabled(report_id: int, on: bool, who: str, ip) -> None:
    """The page has one switch per report: it pauses the schedule with the report."""
    from ..api import dump_scheduler as DS
    row = _rows().get(report_id)
    if not row or bool(row.get("ENABLED")) == on:
        return
    DS.D.exec(f"UPDATE {DS.D.T['SCHEDULE']} SET ENABLED=@e, UPDATED_AT=CURRENT_TIMESTAMP() WHERE ID=@id", {"e": on, "id": row["ID"]})
    DS.engine.register({**row, "ENABLED": on})
    S.audit(report_id, "SCHEDULE", who, ip, _brief(row), _brief({**row, "ENABLED": on}))


def remove(report_id: int, who: str, ip) -> bool:
    """Delete the report's schedule (its run history stays). False when it had none."""
    from ..api import dump_scheduler as DS
    row = _rows().get(report_id)
    if not row:
        return False
    DS.engine.unregister(row["ID"])
    DS.D.exec(f"DELETE FROM {DS.D.T['SCHEDULE']} WHERE ID=@id", {"id": row["ID"]})
    S.audit(report_id, "SCHEDULE", who, ip, _brief(row), None)
    return True


# ── the run ──────────────────────────────────────────────────────────────────────────────────────
class Ticket:
    """A scheduled run's place in this server's line, in the order the jobs fired. Until 28-Dec-2026 every
    waiting job tried the lock by itself, so the next report was a matter of luck (and ~20 jobs asked
    Snowflake every 20 s); now only the first in line asks. A job joins the line when it starts looking for
    a slot, so one still waiting for its data holds nobody up."""
    _line: list = []
    _mutex = threading.Lock()
    _seq = itertools.count()

    def __init__(self):
        self.no = next(self._seq)

    def join(self):
        with self._mutex:
            if self not in self._line:
                self._line.append(self)

    def leave(self):
        with self._mutex:
            if self in self._line:
                self._line.remove(self)

    def ahead(self) -> int:
        with self._mutex:
            return sum(1 for t in self._line if t.no < self.no)


def run_when_free(start, *, cancelled, note, sleep=time.sleep, clock=time.monotonic, ticket=None):
    """start(), waiting while other batches hold every slot: several reports may share one time, and only
    REPORT_SNAP_PARALLEL batches run at once. Run Now answers "already running" instead; a scheduled run must
    not be lost. With a ticket, reports start in line order; start() must ticket.leave() once it has its slot."""
    end = clock() + QUEUE_MAX_MIN * 60
    if ticket:
        ticket.join()
    try:
        while True:
            ahead = ticket.ahead() if ticket else 0
            if ahead:
                if clock() > end:
                    raise SnapError(409, f"Not started: {ahead} snapshot(s) were still ahead after {QUEUE_MAX_MIN} min")
                note(f"waiting - {ahead} snapshot(s) ahead")
            else:
                try:
                    return start()
                except SnapError as e:
                    if e.status != 409 or clock() > end:
                        raise
                note("waiting for another snapshot to finish")
            for _ in range(4):
                if cancelled():
                    raise SnapError(409, "Stopped by user while waiting for another snapshot")
                sleep(5)
    finally:
        if ticket:
            ticket.leave()


# ── the data gate ────────────────────────────────────────────────────────────────────────────────
def day_gap(src, days, want):
    """None when `want` is in and complete, else why not. Same limits as the Data Freshness check."""
    from ..routes import mis_freshness as F
    name = src["table"].split(".")[-1]
    got = next((d for d in days if d["d"] == want), None)
    if not got:
        return f"{name} has no {want:%d-%b} yet"
    prior = [d for d in days if d["d"] < want][-7:]
    if prior:
        st, n = F._median([d["st"] or 0 for d in prior]), F._median([d["n"] for d in prior])
        if src["store"] and (got["st"] or 0) < F.STORE_SHORT * st:
            return f"{name} {want:%d-%b} has {got['st'] or 0} stores (usual ~{st:.0f})"
        if got["n"] < F.ROWS_SHORT * n:
            return f"{name} {want:%d-%b} has {got['n']:,} rows (usual ~{n:,.0f})"
    return None


def data_gaps() -> list[str]:
    """What is still missing of yesterday's (IST) sale and stock. Empty = ready."""
    import datetime as dt
    from ..routes import mis_freshness as F
    today = F._now().date()
    out = []
    for src in (s for s in F.SOURCES if s["key"] in READY_KEYS):
        p = F._probe(src, today)
        gap = (f"{src['table']} could not be checked: {p['error']}" if p.get("error")
               else day_gap(src, sorted(p["days"], key=lambda d: d["d"]), today - dt.timedelta(days=1)))
        if gap:
            out.append(gap)
    return out


def wait_for_data(minutes: int, *, cancelled, note, gaps=data_gaps, sleep=time.sleep, clock=time.monotonic,
                  kept="refreshed and the table keeps its last good copy") -> None:
    """Return once the data is in; raise when it is not within `minutes`, or on Stop."""
    end = clock() + minutes * 60
    while True:
        missing = gaps()
        if not missing:
            return
        if clock() + READY_RETRY_S > end:
            raise SnapError(409, f"Yesterday's data was not complete after waiting {minutes} min, so nothing was "
                                 f"{kept}. " + "; ".join(missing))
        note("waiting for data - " + "; ".join(missing))
        for _ in range(READY_RETRY_S // 5):
            if cancelled():
                raise SnapError(409, "Stopped by user while waiting for data")
            sleep(5)
