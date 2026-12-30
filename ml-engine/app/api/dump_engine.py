"""Dump Scheduler - engine. Port of mis-service/src/dumpScheduler/index.js + runGuard.js +
config/appModule.js + db/dumpStore.js, with the same tables, the same SQL and the same rules.

What lives here:
  appModule      APP_MODULE, MIS_VIEW_KINDS, owns_view_kind, owned_kind_sql, SCHEDULER_ENABLED
  cron           node-cron 3.0.3's validate() and its firing matcher, and cron-parser 4.9.0's
                 parseExpression().next() (over a luxon 3.7 DateTime emulation on zoneinfo), so a
                 cron that saves on one side saves on the other, a preview lists the same instants
                 and a firing happens on the same second. A straight croniter swap was NOT used:
                 cron-parser's day-of-month / day-of-week "wildcard" rule (a DOW of 0-6 is *not*
                 a wildcard, a DOM of 1-30 *is* one in a 30-day month), its 10,000-step loop limit,
                 its error texts and node-cron's own step/range quirks ("5-7" weekdays = 0..5)
                 all differ from croniter, and each one changes what the page shows.
  runGuard       per-schedule mutex, transient-error classifier, bounded retry, fail-closed overlap
  D              DUMP_SCHEDULE / _RUN / DUMP_MAIL_LOG in Snowflake APP_OPS (DUMP_SF_SCHEMA overrides)
  executor       run_schedule: QUEUED -> RUNNING -> DONE/FAILED/SKIPPED, heartbeat, stall watchdog,
                 progress publishing, failure mail + DUMP_MAIL_LOG, stop, auto-disable, reaping
  start()        initDumpScheduler: reap + sweep (only when crons are on), load, register

The dump runners themselves live in app/api/dumps.py (snake_case twins of routes/saleplan.js's
`dumps`), imported lazily so this module loads without them.
"""
from __future__ import annotations

import concurrent.futures as cf
import json
import logging
import math
import os
import random
import re
import shutil
import socket
import tempfile
import threading
import time
from datetime import datetime, timezone

from .. import sf_busy, sfdb
from . import authstore, mailer
from .env import OPS_SCHEMA
from .errtext import explain_error
from .jscompat import UNDEF, get, js_str, nn, slice_, to_number, trim, truthy

log = logging.getLogger("dump-sched")

# ══ config/appModule.js ═══════════════════════════════════════════════════════════════════════
APP_MODULE = "planning" if trim(os.getenv("APP_MODULE") or "mis").lower() == "planning" else "mis"
MIS_VIEW_KINDS = (
    "mis_report", "inv_report", "vert_inv_build",
    "mis_day_load", "mis_health_check", "mis_freshness_check", "mis_var_po_load", "mis_month_stock_load", "mis_cc_rebuild",
    "bin_wise", "day_trend", "tna", "var_po_pend", "var_po_report", "scm_report",
    "alloc_gap", "stmj_gap", "alloc_gen_clr",
    "report_snapshot",
)
_MIS_SET = set(MIS_VIEW_KINDS)

# SAVED UNDER A BORROWED KIND (17-Dec-2026). The Planning app shares these tables and runs every kind missing
# from its own list of MIS kinds, so it fired the kinds below as well, failed them in 5 s with its own "fy,
# weeks and base are required" and left that as the job's status. They are stored as `mis_report`, which it
# leaves alone, with the real kind in CONFIG_JSON.jobKind. kind_sql() is the only way to read the kind and
# stored_kind() the only way to write it; everything in between sees the real kind. Put a new MIS kind here too.
BORROWED_KINDS = ("mis_freshness_check", "alloc_gen_clr", "report_snapshot")


def kind_sql(a: str = "") -> str:
    return (f"IFF({a}VIEW_KIND = 'mis_report', NVL(GET_PATH(TRY_PARSE_JSON({a}CONFIG_JSON), 'jobKind')::VARCHAR, {a}VIEW_KIND), "
            f"{a}VIEW_KIND) AS VIEW_KIND")


def stored_kind(kind, config):
    """(VIEW_KIND, config) as written to DUMP_SCHEDULE."""
    if kind in BORROWED_KINDS:
        return "mis_report", {**(config or {}), "jobKind": kind}
    return kind, config


def owns_view_kind(view_kind) -> bool:
    is_mis = (js_str(view_kind) if truthy(view_kind) else "") in _MIS_SET
    return is_mis if APP_MODULE == "mis" else not is_mis


def owned_kind_sql(col: str = "VIEW_KIND") -> str:
    lst = ", ".join(f"'{k}'" for k in MIS_VIEW_KINDS)
    return f"{col} IN ({lst})" if APP_MODULE == "mis" else f"({col} IS NULL OR {col} NOT IN ({lst}))"


_sched_env = os.getenv("DUMP_SCHEDULER_ENABLED")
# OFF unless DUMP_SCHEDULER_ENABLED says otherwise (Node defaulted to on). Production sets 1: since
# 02-Dec-2026 Sale Plan no longer fires MIS schedules, so this app is the only one that does. Dev and
# PCs on the same Snowflake leave it unset/0, so an unset value must never mean "run them a second time".
SCHEDULER_ENABLED = not re.match(r"^(0|false|no|off)$", trim("0" if _sched_env is None else _sched_env), re.I)

# ══ Instance identity / constants (index.js) ══════════════════════════════════════════════════
INSTANCE = (slice_(trim(os.getenv("DUMP_INSTANCE_NAME") or ""), 0, 150)
            or slice_(trim(socket.gethostname() or ""), 0, 150) or "unknown")
POLL_MS = 3000
_mw = to_number(os.getenv("DUMP_SCHED_MAX_WAIT_MIN") if os.getenv("DUMP_SCHED_MAX_WAIT_MIN") is not None else UNDEF)
MAX_WAIT_MIN = max(1, _mw if isinstance(_mw, (int, float)) and _mw == _mw and _mw != 0 else 60)
# One beat a minute for ALL open runs of this server (class Beats), queued ones too; until 30-Dec-2026 each run
# sent its own beat, status check and progress write (~6,500 statements a morning). Must stay well under
# HEARTBEAT_STALE_MIN. A Stop pressed on another server is noticed at the next beat.
HEARTBEAT_MS = 60_000
HEARTBEAT_STALE_MIN = 5
# A heartbeat / progress write that takes longer than this is abandoned (and the next one tries
# again on another connection). Unbounded, one dead Snowflake socket froze a run's heartbeat for good
# while the service itself stayed up (03-Dec-2026, ST-MJ-TR run 17255: last heartbeat 14:03:55).
BK_DEADLINE_S = 45
# A cancelled job whose thread has not ended this long after being asked is abandoned
# (dumps.abandon): the run is closed and its lock and slot freed, so Stop always stops.
CANCEL_GRACE_S = 60
# Any server closes a RUNNING/QUEUED run with no heartbeat for this long, whichever host it is on,
# so a run whose server hung no longer shows RUNNING for ever (and blocks its next run).
_sc = to_number(os.getenv("DUMP_STALE_CLOSE_MIN") if os.getenv("DUMP_STALE_CLOSE_MIN") is not None else UNDEF)
STALE_CLOSE_MIN = max(HEARTBEAT_STALE_MIN + 1,
                      int(_sc) if isinstance(_sc, (int, float)) and _sc == _sc and _sc > 0 else 10)
SWEEP_S = 120
GUARD_SETTLE_MS = 3_000
DEFAULT_TZ = os.getenv("TZ") or "Asia/Kolkata"


def now_ms() -> int:
    return int(time.time() * 1000)


def iso_ms(ms) -> str:
    """Date.prototype.toISOString() of an epoch-ms value."""
    return _civil_iso(int(ms))


# ══ db/dumpStore.js ═══════════════════════════════════════════════════════════════════════════
class D:
    SCHEMA = OPS_SCHEMA
    T = {"SCHEDULE": f"{OPS_SCHEMA}.DUMP_SCHEDULE", "RUN": f"{OPS_SCHEMA}.DUMP_SCHEDULE_RUN",
         "MAIL": f"{OPS_SCHEMA}.DUMP_MAIL_LOG"}
    SEQ = {"SCHEDULE": f"{OPS_SCHEMA}.SEQ_DUMP_SCHEDULE", "RUN": f"{OPS_SCHEMA}.SEQ_DUMP_SCHEDULE_RUN",
           "MAIL": f"{OPS_SCHEMA}.SEQ_DUMP_MAIL_LOG"}
    WH = sfdb.READ_WH

    @staticmethod
    def query(sql: str, params: dict | None = None, conn=None) -> list[dict]:
        """SELECT -> rows with Snowflake's UPPERCASE keys (plain dicts; timestamps stay datetimes)."""
        with sf_busy.quiet():
            return [dict(r.as_dict()) for r in sfdb.query(sql, params or None, warehouse=sf_busy.background_wh(D.WH), conn=conn)]

    @staticmethod
    def one(sql: str, params: dict | None = None):
        rows = D.query(sql, params)
        return rows[0] if rows else None

    @staticmethod
    def exec(sql: str, params: dict | None = None, conn=None) -> int:
        with sf_busy.quiet():
            return int(sfdb.execute(sql, params or None, warehouse=sf_busy.background_wh(D.WH), conn=conn) or 0)

    @staticmethod
    def next_id(seq: str) -> int:
        with sf_busy.quiet():
            return int(sfdb.scalar(f"SELECT {seq}.NEXTVAL AS ID", warehouse=sf_busy.background_wh(D.WH)))

    @staticmethod
    def transaction(fn):
        """fn(tx) inside one Snowflake transaction; tx has .query / .exec bound to it."""
        with sfdb.session(warehouse=D.WH) as conn:
            cur = conn.cursor()
            try:
                cur.execute("BEGIN")

                class _Tx:
                    @staticmethod
                    def query(s, p=None):
                        return D.query(s, p, conn=conn)

                    @staticmethod
                    def exec(s, p=None):
                        return D.exec(s, p, conn=conn)

                out = fn(_Tx)
                cur.execute("COMMIT")
                return out
            except Exception:
                try:
                    cur.execute("ROLLBACK")
                except Exception:  # noqa: BLE001
                    pass
                raise
            finally:
                cur.close()


# ══ JS Date helpers ═══════════════════════════════════════════════════════════════════════════
def _days_from_civil(y: int, m: int, d: int) -> int:
    y -= m <= 2
    era = (y if y >= 0 else y - 399) // 400
    yoe = y - era * 400
    doy = (153 * (m + (-3 if m > 2 else 9)) + 2) // 5 + d - 1
    doe = yoe * 365 + yoe // 4 - yoe // 100 + doy
    return era * 146097 + doe - 719468


def _civil_from_days(z: int):
    z += 719468
    era = (z if z >= 0 else z - 146096) // 146097
    doe = z - era * 146097
    yoe = (doe - doe // 1460 + doe // 36524 - doe // 146096) // 365
    y = yoe + era * 400
    doy = doe - (365 * yoe + yoe // 4 - yoe // 100)
    mp = (5 * doy + 2) // 153
    d = doy - (153 * mp + 2) // 5 + 1
    m = mp + (3 if mp < 10 else -9)
    return y + (m <= 2), m, d


def _utc_ms(y, mo, d, h=0, mi=0, s=0, ms=0) -> int:
    """Date.UTC with month overflow normalised (luxon objToLocalTS)."""
    y += (mo - 1) // 12
    mo = (mo - 1) % 12 + 1
    return (_days_from_civil(y, mo, 1) + d - 1) * 86_400_000 + h * 3_600_000 + mi * 60_000 + s * 1000 + ms


def _fields(ms: int):
    days, rem = divmod(int(ms), 86_400_000)
    y, mo, d = _civil_from_days(days)
    h, rem = divmod(rem, 3_600_000)
    mi, rem = divmod(rem, 60_000)
    s, msec = divmod(rem, 1000)
    return y, mo, d, h, mi, s, msec


def _civil_iso(ms: int) -> str:
    y, mo, d, h, mi, s, msec = _fields(ms)
    ys = f"{y:04d}" if 0 <= y <= 9999 else (f"+{y:06d}" if y > 0 else f"-{-y:06d}")
    return f"{ys}-{mo:02d}-{d:02d}T{h:02d}:{mi:02d}:{s:02d}.{msec:03d}Z"


def _local_offset_min(ms_utc: int) -> float:
    """The OS zone's offset at an instant (what a Node process with no TZ uses)."""
    try:
        return time.localtime(ms_utc / 1000).tm_gmtoff / 60
    except (OverflowError, OSError, ValueError):
        return time.localtime(0).tm_gmtoff / 60


def _local_to_utc_ms(y, mo, d, h, mi, s, ms) -> int:
    local = _utc_ms(y, mo, d, h, mi, s, ms)
    guess = local - _local_offset_min(local) * 60_000
    return int(local - _local_offset_min(guess) * 60_000)


_ISO_RE = re.compile(
    r"^([+-]\d{6}|\d{4})(?:-(\d{2})(?:-(\d{2}))?)?"
    r"(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d+))?)?)?\s*(Z|z|[+-]\d{2}:?\d{2})?$")
_SLASH_RE = re.compile(r"^(\d{4})/(\d{1,2})/(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$")
_MAX_TV = 8.64e15


def js_date_ms(v):
    """new Date(v).getTime() - NaN as float('nan'). ISO strings (date-only = UTC, date-time with no
    offset = local), 'YYYY/MM/DD[ HH:mm[:ss]]' (local), epoch-ms numbers, datetimes (from rows),
    booleans; any other text is NaN here (V8's legacy free-text parser is not reproduced)."""
    nanv = float("nan")
    if isinstance(v, datetime):
        if v.tzinfo is None:
            return _local_to_utc_ms(v.year, v.month, v.day, v.hour, v.minute, v.second, v.microsecond // 1000)
        return int(v.timestamp() * 1000) if v.microsecond % 1000 == 0 else int(v.timestamp() * 1000 // 1)
    if v is None:
        return 0
    if v is UNDEF:
        return nanv
    if isinstance(v, bool):
        return 1 if v else 0
    if isinstance(v, (int, float)):
        if v != v or abs(v) > _MAX_TV:
            return nanv
        return int(v)
    if isinstance(v, (list, dict)):
        v = js_str(v)
    if not isinstance(v, str):
        return nanv
    s = trim(v)
    m = _ISO_RE.match(s)
    if m:
        ys, mo, d, h, mi, sec, frac, off = m.groups()
        y = int(ys)
        if ys.startswith("-") and y == 0:
            return nanv
        mo_i, d_i = int(mo or 1), int(d or 1)
        h_i, mi_i, s_i = int(h or 0), int(mi or 0), int(sec or 0)
        ms_i = int((frac or "0")[:3].ljust(3, "0"))
        if not (1 <= mo_i <= 12 and 1 <= d_i <= 31) or mi_i > 59 or s_i > 59 or h_i > 24 \
                or (h_i == 24 and (mi_i or s_i or ms_i)):
            return nanv
        dim = _days_in_month(y, mo_i)
        if d_i > dim:
            return nanv
        if h is None and off is None:                      # date-only -> UTC
            out = _utc_ms(y, mo_i, d_i)
        elif off is None:                                  # date-time, no offset -> local
            out = _local_to_utc_ms(y, mo_i, d_i, h_i, mi_i, s_i, ms_i)
        else:
            out = _utc_ms(y, mo_i, d_i, h_i, mi_i, s_i, ms_i)
            if off not in ("Z", "z"):
                sign = -1 if off[0] == "-" else 1
                o = off[1:].replace(":", "")
                oh, om = int(o[:2]), int(o[2:])
                if oh > 23 or om > 59:
                    return nanv
                out -= sign * (oh * 60 + om) * 60_000
        return out if abs(out) <= _MAX_TV else nanv
    m = _SLASH_RE.match(s)
    if m:
        y, mo, d, h, mi, sec = m.groups()
        y, mo, d = int(y), int(mo), int(d)
        if not (1 <= mo <= 12 and 1 <= d <= 31):
            return nanv
        return _local_to_utc_ms(y, mo, d, int(h or 0), int(mi or 0), int(sec or 0), 0)
    return nanv


def _isnan(x) -> bool:
    return isinstance(x, float) and x != x


# ══ Zones: luxon normalizeZone + Intl.DateTimeFormat's timeZone ════════════════════════════════
try:
    from zoneinfo import ZoneInfo, available_timezones
except ImportError:  # pragma: no cover
    ZoneInfo = None
    available_timezones = lambda: set()  # noqa: E731

_ZONE_LOWER: dict[str, str] = {}
# ICU's legacy (Java-style) three-letter ids that Intl accepts and tzdata does not ship.
_ICU_ALIASES = {
    "ACT": "Australia/Darwin", "AET": "Australia/Sydney", "AGT": "America/Argentina/Buenos_Aires",
    "ART": "Africa/Cairo", "AST": "America/Anchorage", "BET": "America/Sao_Paulo", "BST": "Asia/Dhaka",
    "CAT": "Africa/Harare", "CNT": "America/St_Johns", "CST": "America/Chicago", "CTT": "Asia/Shanghai",
    "EAT": "Africa/Addis_Ababa", "ECT": "Europe/Paris", "IET": "America/Indiana/Indianapolis",
    "IST": "Asia/Kolkata", "JST": "Asia/Tokyo", "MIT": "Pacific/Apia", "NET": "Asia/Yerevan",
    "NST": "Pacific/Auckland", "PLT": "Asia/Karachi", "PNT": "America/Phoenix", "PRT": "America/Puerto_Rico",
    "PST": "America/Los_Angeles", "SST": "Pacific/Guadalcanal", "VST": "Asia/Ho_Chi_Minh",
}
_zone_cache: dict = {}


def _iana(name: str):
    """A ZoneInfo for an id Intl would accept (case-insensitive), else None."""
    if ZoneInfo is None or not name:
        return None
    if not _ZONE_LOWER:
        for z in available_timezones():
            _ZONE_LOWER[z.lower()] = z
    real = _ZONE_LOWER.get(name.lower()) or _ICU_ALIASES.get(name.upper() if name.upper() in _ICU_ALIASES and name.upper() not in _ZONE_LOWER.values() else "")
    if real is None and name.upper() in _ICU_ALIASES:
        real = _ICU_ALIASES[name.upper()]
    if not real:
        return None
    try:
        return ZoneInfo(real)
    except Exception:  # noqa: BLE001
        return None


class _Zone:
    """offset(ts_ms) -> minutes, or NaN for an invalid zone (luxon's Zone contract)."""

    def __init__(self, kind, fixed=None, zi=None):
        self.kind, self.fixed, self.zi = kind, fixed, zi
        self.valid = kind != "invalid"

    def offset(self, ts):
        if not self.valid or _isnan(ts):
            return float("nan")
        if self.kind == "fixed":
            return self.fixed
        if self.kind == "system":
            return _local_offset_min(int(ts))
        sec = math.floor(ts / 1000)
        try:
            o = datetime.fromtimestamp(sec, timezone.utc).astimezone(self.zi).utcoffset().total_seconds() / 60
        except (OverflowError, OSError, ValueError):
            return float("nan")
        return int(o) if o == int(o) else o


_OFFSET_RE = re.compile(r"^([+-])(\d{2})(?::?(\d{2}))?$")


def _offset_zone(s: str):
    m = _OFFSET_RE.match(s)
    if not m:
        return None
    h, mi = int(m.group(2)), int(m.group(3) or 0)
    if h > 23 or mi > 59:
        return None
    return _Zone("fixed", fixed=(1 if m.group(1) == "+" else -1) * (h * 60 + mi))


def luxon_zone(tz):
    """luxon 3.7 normalizeZone(tz) for what reaches cron-parser's `tz` option."""
    key = ("lx", tz if isinstance(tz, (str, int, float)) and not isinstance(tz, bool) else repr(tz))
    if key in _zone_cache:
        return _zone_cache[key]
    if tz is None or tz is UNDEF:
        z = _Zone("system")
    elif isinstance(tz, bool) or not isinstance(tz, (str, int, float)):
        z = _Zone("invalid")
    elif isinstance(tz, (int, float)):
        z = _Zone("fixed", fixed=tz)
    else:
        low = tz.lower()
        if low == "default" or low in ("local", "system"):
            z = _Zone("system")
        elif low in ("utc", "gmt"):
            z = _Zone("fixed", fixed=0)
        else:
            m = re.match(r"^utc(?:([+-]\d{1,2})(?::(\d{2}))?)?$", low, re.I)
            if m:
                hrs = int(m.group(1)) if m.group(1) else 0
                mins = int(m.group(2)) if m.group(2) else 0
                sign = -1 if (m.group(1) or "").startswith("-") or hrs < 0 else 1
                z = _Zone("fixed", fixed=hrs * 60 + sign * mins if m.group(1) else 0)
            else:
                zi = _iana(tz)
                z = _Zone("iana", zi=zi) if zi is not None else (_offset_zone(tz) or _Zone("invalid"))
    _zone_cache[key] = z
    return z


def intl_zone(tz: str):
    """Intl.DateTimeFormat's timeZone (node-cron's matcher). None when Intl would throw."""
    if not isinstance(tz, str):
        return None
    zi = _iana(tz)
    if zi is not None:
        return _Zone("iana", zi=zi)
    if tz.lower() in ("utc", "gmt", "etc/utc", "etc/gmt"):
        return _Zone("fixed", fixed=0)
    return _offset_zone(tz)


# ══ luxon DateTime (the subset cron-parser's CronDate uses) ═══════════════════════════════════
def _days_in_month(year, month):
    mod_month = (month - 1) % 12 + 1
    mod_year = year + (month - mod_month) // 12
    if mod_month == 2:
        return 29 if (mod_year % 4 == 0 and (mod_year % 100 != 0 or mod_year % 400 == 0)) else 28
    return (31, None, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)[mod_month - 1]


def _fix_offset(local_ts, o, zone):
    utc_guess = local_ts - o * 60_000
    o2 = zone.offset(utc_guess)
    if o == o2:
        return utc_guess, o
    utc_guess -= (o2 - o) * 60_000
    o3 = zone.offset(utc_guess)
    if o2 == o3:
        return utc_guess, o2
    return local_ts - min(o2, o3) * 60_000, max(o2, o3)


class _LDT:
    __slots__ = ("ts", "o", "zone", "c")

    def __init__(self, ts, o, zone):
        self.ts, self.o, self.zone = ts, o, zone
        if _isnan(ts) or _isnan(o) or not zone.valid:
            self.ts, self.c = float("nan"), None
        else:
            loc = ts + o * 60_000
            self.c = _fields(int(math.floor(loc)))

    @staticmethod
    def from_ms(ts, zone):
        if not zone.valid or _isnan(ts):
            return _LDT(float("nan"), float("nan"), zone)
        return _LDT(ts, zone.offset(ts), zone)

    @property
    def valid(self):
        return self.c is not None

    def set_zone(self, zone):
        if not zone.valid:
            return _LDT(float("nan"), float("nan"), zone)
        if not self.valid:
            return self
        return _LDT(self.ts, zone.offset(self.ts), zone)

    # field getters (NaN when invalid, as luxon's are)
    def _f(self, i):
        return self.c[i] if self.c is not None else float("nan")

    year = property(lambda s: s._f(0))
    month = property(lambda s: s._f(1))
    day = property(lambda s: s._f(2))
    hour = property(lambda s: s._f(3))
    minute = property(lambda s: s._f(4))
    second = property(lambda s: s._f(5))
    ms = property(lambda s: s._f(6))

    @property
    def weekday(self):  # ISO 1..7
        if self.c is None:
            return float("nan")
        return (_days_from_civil(self.c[0], self.c[1], self.c[2]) + 3) % 7 + 1

    def plus(self, years=0, months=0, days=0, millis=0):
        if not self.valid:
            return self
        y, mo, d, h, mi, s, ms = self.c
        year, month = y + years, mo + months
        day = min(d, _days_in_month(year, month)) + days
        local_ts = _utc_ms(year, month, day, h, mi, s, ms)
        ts, o = _fix_offset(local_ts, self.o, self.zone)
        if millis:
            ts += millis
            o = self.zone.offset(ts)
        return _LDT(ts, o, self.zone)

    def set(self, **kw):
        if not self.valid:
            return self
        names = ("year", "month", "day", "hour", "minute", "second", "ms")
        mixed = dict(zip(names, self.c))
        mixed.update(kw)
        if "day" in kw:
            mixed["day"] = min(_days_in_month(mixed["year"], mixed["month"]), mixed["day"])
        local_ts = _utc_ms(*(mixed[n] for n in names))
        ts, o = _fix_offset(local_ts, self.o, self.zone)
        return _LDT(ts, o, self.zone)

    def start_of(self, unit):
        z = {"second": {"ms": 0}, "minute": {"second": 0, "ms": 0}, "hour": {"minute": 0, "second": 0, "ms": 0},
             "day": {"hour": 0, "minute": 0, "second": 0, "ms": 0},
             "month": {"day": 1, "hour": 0, "minute": 0, "second": 0, "ms": 0}}[unit]
        return self.set(**z)

    def end_of(self, unit):
        add = {"hour": dict(millis=3_600_000), "minute": dict(millis=60_000), "day": dict(days=1),
               "month": dict(months=1)}[unit]
        return self.plus(**add).start_of(unit).plus(millis=-1)

    def iso(self) -> str:
        return _civil_iso(int(self.ts))


# ══ cron-parser 4.9.0: CronDate ═══════════════════════════════════════════════════════════════
class CronError(Exception):
    pass


class _CronDate:
    def __init__(self, ldt):
        self.d = ldt

    # luxon-backed arithmetic, as cron-parser/lib/date.js
    def add_month(self):
        self.d = self.d.plus(months=1).start_of("month")

    def add_day(self):
        self.d = self.d.plus(days=1).start_of("day")

    def add_hour(self):
        prev = self.d
        self.d = self.d.plus(millis=3_600_000).start_of("hour")
        if self.d.ts <= prev.ts:
            self.d = self.d.plus(millis=3_600_000)

    def add_minute(self):
        prev = self.d
        self.d = self.d.plus(millis=60_000).start_of("minute")
        if self.d.ts < prev.ts:
            self.d = self.d.plus(millis=3_600_000)

    def add_second(self):
        prev = self.d
        self.d = self.d.plus(millis=1000).start_of("second")
        if self.d.ts < prev.ts:
            self.d = self.d.plus(millis=3_600_000)

    def subtract_hour(self):
        prev = self.d
        self.d = self.d.plus(millis=-3_600_000).end_of("hour").start_of("second")
        if self.d.ts >= prev.ts:
            self.d = self.d.plus(millis=-3_600_000)

    def get_date(self):
        return self.d.day

    def get_day(self):
        w = self.d.weekday
        return 0 if w == 7 else w

    def get_month(self):
        return self.d.month - 1

    def get_time(self):
        return self.d.ts

    def is_last_day_of_month(self):
        nd = self.d.plus(days=1).start_of("day")
        return self.d.month != nd.month

    def is_last_weekday_of_month(self):
        nd = self.d.plus(days=7).start_of("day")
        return self.d.month != nd.month


# ══ cron-parser 4.9.0: CronExpression ═════════════════════════════════════════════════════════
_MAP = ("second", "minute", "hour", "dayOfMonth", "month", "dayOfWeek")
_CONSTRAINTS = ({"min": 0, "max": 59, "chars": ()}, {"min": 0, "max": 59, "chars": ()},
                {"min": 0, "max": 23, "chars": ()}, {"min": 1, "max": 31, "chars": ("L",)},
                {"min": 1, "max": 12, "chars": ()}, {"min": 0, "max": 7, "chars": ("L",)})
_DAYS_IN_MONTH = (31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)
_ALIASES = {"month": {"jan": 1, "feb": 2, "mar": 3, "apr": 4, "may": 5, "jun": 6, "jul": 7, "aug": 8,
                      "sep": 9, "oct": 10, "nov": 11, "dec": 12},
            "dayOfWeek": {"sun": 0, "mon": 1, "tue": 2, "wed": 3, "thu": 4, "fri": 5, "sat": 6}}
_PARSE_DEFAULTS = ("0", "*", "*", "*", "*", "*")
_STD = re.compile(r"^[,*0-9/-]+$")
_VALID = {"second": _STD, "minute": _STD, "hour": _STD, "dayOfMonth": re.compile(r"^[?,*0-9L/-]+$"),
          "month": _STD, "dayOfWeek": re.compile(r"^[?,*0-9L#/-]+$")}
_PREDEFINED = {"@yearly": "0 0 1 1 *", "@monthly": "0 0 1 * *", "@weekly": "0 0 * * 0",
               "@daily": "0 0 * * *", "@hourly": "0 * * * *"}
_LOOP_LIMIT = 10000
_JS_WS_SPLIT = re.compile("[\t\n\x0b\x0c\r    -     　﻿]+")


def _is_num(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def _js_num_text(v):
    return js_str(v)


def _is_constraint_char(cons, value):
    return isinstance(value, str) and any(ch in value for ch in cons["chars"])


def _sort_key_cmp(a, b):
    an, bn = _is_num(a), _is_num(b)
    if an and bn:
        return a - b
    if not an and bn:
        return 1
    if an and not bn:
        return -1
    return (a > b) - (a < b)


def _jsort(lst):
    import functools
    return sorted(lst, key=functools.cmp_to_key(_sort_key_cmp))


def _plus(s):
    """Unary + on a string field atom (digits / '-' / '' only reach it)."""
    return to_number(s)


def _parse_field(field, value, cons):
    if field in ("month", "dayOfWeek"):
        aliases = _ALIASES[field]

        def rep(m):
            k = m.group(0).lower()
            if k not in aliases:
                raise CronError(f'Validation error, cannot resolve alias "{k}"')
            return str(aliases[k])
        value = re.sub(r"[a-zA-Z]{3}", rep, value)
    if not _VALID[field].match(value):
        raise CronError("Invalid characters, got value: " + value)
    if "*" in value:
        value = value.replace("*", f"{cons['min']}-{cons['max']}")
    elif "?" in value:
        value = value.replace("?", f"{cons['min']}-{cons['max']}")

    def parse_range(val, repeat_interval):
        stack = []
        atoms = val.split("-")
        if len(atoms) > 1:
            if not len(atoms[0]):
                if not len(atoms[1]):
                    raise CronError("Invalid range: " + val)
                return _plus(val)
            mn, mx = _plus(atoms[0]), _plus(atoms[1])
            if _isnan(mn) or _isnan(mx) or mn < cons["min"] or mx > cons["max"]:
                raise CronError(f"Constraint error, got range {js_str(mn)}-{js_str(mx)} expected range "
                                f"{cons['min']}-{cons['max']}")
            if mn > mx:
                raise CronError("Invalid range: " + val)
            rep_idx = _plus(repeat_interval) if isinstance(repeat_interval, str) else repeat_interval
            if _isnan(rep_idx) or rep_idx <= 0:
                raise CronError(f"Constraint error, cannot repeat at every {js_str(rep_idx)} time.")
            rep_interval = _plus(repeat_interval) if isinstance(repeat_interval, str) else repeat_interval
            if field == "dayOfWeek" and mx % 7 == 0:
                stack.append(0)
            index = mn
            while index <= mx:
                exists = index in stack
                if not exists and rep_idx > 0 and (rep_idx % rep_interval) == 0:
                    rep_idx = 1
                    stack.append(index)
                else:
                    rep_idx += 1
                index += 1
            return stack
        n = _plus(val)
        return val if _isnan(n) else n

    def parse_repeat(val):
        atoms = val.split("/")
        if len(atoms) > 2:
            raise CronError("Invalid repeat: " + val)
        if len(atoms) > 1:
            if not _isnan(_plus(atoms[0])):            # atoms[0] == +atoms[0]
                atoms = [atoms[0] + "-" + str(cons["max"]), atoms[1]]
            return parse_range(atoms[0], atoms[-1])
        return parse_range(val, 1)

    stack = []

    def handle(result):
        if isinstance(result, list):
            for v in result:
                if _is_constraint_char(cons, v):
                    stack.append(v)
                    continue
                if not _is_num(v) or _isnan(v) or v < cons["min"] or v > cons["max"]:
                    raise CronError(f"Constraint error, got value {js_str(v)} expected range "
                                    f"{cons['min']}-{cons['max']}")
                stack.append(v)
        else:
            if _is_constraint_char(cons, result):
                stack.append(result)
                return
            num = _plus(result) if isinstance(result, str) else result
            if _isnan(num) or num < cons["min"] or num > cons["max"]:
                raise CronError(f"Constraint error, got value {js_str(result)} expected range "
                                f"{cons['min']}-{cons['max']}")
            if field == "dayOfWeek":
                num = num % 7
            stack.append(num)

    atoms = value.split(",")
    if not all(len(a) > 0 for a in atoms):
        raise CronError("Invalid list value format")
    if len(atoms) > 1:
        for a in atoms:
            handle(parse_repeat(a))
    else:
        handle(parse_repeat(value))
    return _jsort(stack)


class CronExpression:
    def __init__(self, fields, tz, current_ms, end_ms, nth):
        self.fields = fields
        self._tz = tz
        self._zone = luxon_zone(tz) if tz is not None else _Zone("system")
        self._nth = nth
        self._dst_start = None
        self._dst_end = None
        # currentDate: undefined -> DateTime.local() then setZone(tz) (no validity check);
        # a Date -> fromJSDate(date, {zone: tz}), which throws on an invalid zone.
        if current_ms is None:
            cur = _LDT.from_ms(now_ms(), _Zone("system"))
            if tz:
                cur = cur.set_zone(self._zone)
        else:
            cur = self._from_date(current_ms)
        self._current = cur
        self._end = self._from_date(end_ms) if end_ms is not None else None

    def _from_date(self, ms):
        d = _LDT.from_ms(ms, self._zone)
        if not d.valid:
            raise CronError("CronDate: unhandled timestamp: " + json.dumps(iso_ms(ms)))
        return d

    def next(self) -> str:
        if not self._current.valid:
            raise CronError("CronDate: unhandled timestamp: null")
        cur = _CronDate(self._current)
        F = self.fields
        start_ts = cur.get_time()
        end = self._end
        step = 0

        def match(value, seq):
            for x in seq:
                if _is_num(x) and not _isnan(value) and x >= value:
                    return x == value
            return bool(seq) and _is_num(seq[0]) and seq[0] == value

        def has_l(exprs):
            return len(exprs) > 0 and any(isinstance(e, str) and "L" in e for e in exprs)

        def last_weekday_match(exprs):
            for e in exprs:
                if not has_l([e]):
                    continue
                m = re.match(r"^\s*([+-]?\d+)", e[0])
                if not m:
                    raise CronError("Invalid last weekday of the month expression: " + e)
                wd = int(m.group(1)) % 7
                if cur.get_day() == wd and cur.is_last_weekday_of_month():
                    return True
            return False

        def nth_match(nth):
            if nth < 6:
                dd = cur.get_date()
                if dd < 8 and nth == 1:
                    return True
                off = 1 if dd % 7 else 0
                adjusted = dd - (dd % 7)
                return math.floor(adjusted / 7) + off == nth
            return False

        def shift(method):
            if method in ("Month", "Day"):
                prev = cur.get_time()
                (cur.add_month if method == "Month" else cur.add_day)()
                if prev == cur.get_time():
                    if cur.d.minute == 0 and cur.d.second == 0:
                        cur.add_hour()
                    elif cur.d.minute == 59 and cur.d.second == 59:
                        cur.subtract_hour()
            else:
                prev_h = cur.d.hour
                {"Hour": cur.add_hour, "Minute": cur.add_minute, "Second": cur.add_second}[method]()
                cur_h = cur.d.hour
                diff = cur_h - prev_h
                if diff == 2:
                    if len(F["hour"]) != 24:
                        self._dst_start = cur_h
                elif diff == 0 and cur.d.minute == 0 and cur.d.second == 0:
                    if len(F["hour"]) != 24:
                        self._dst_end = cur_h

        while step < _LOOP_LIMIT:
            step += 1
            if end is not None and (end.ts - cur.get_time()) < 0:
                raise CronError("Out of the timespan range")
            dom_match = match(cur.get_date(), F["dayOfMonth"])
            if has_l(F["dayOfMonth"]):
                dom_match = dom_match or cur.is_last_day_of_month()
            dow_match = match(cur.get_day(), F["dayOfWeek"])
            if has_l(F["dayOfWeek"]):
                dow_match = dow_match or last_weekday_match(F["dayOfWeek"])
            mi = cur.get_month()
            dom_wild = (not _isnan(mi)) and len(F["dayOfMonth"]) >= _DAYS_IN_MONTH[int(mi)]
            dow_wild = len(F["dayOfWeek"]) == 8
            cur_hour = cur.d.hour
            if not dom_match and (not dow_match or dow_wild):
                shift("Day")
                continue
            if not dom_wild and dow_wild and not dom_match:
                shift("Day")
                continue
            if dom_wild and not dow_wild and not dow_match:
                shift("Day")
                continue
            if self._nth > 0 and not nth_match(self._nth):
                shift("Day")
                continue
            if not match(cur.get_month() + 1, F["month"]):
                shift("Month")
                continue
            if not match(cur_hour, F["hour"]):
                if self._dst_start != cur_hour:
                    self._dst_start = None
                    shift("Hour")
                    continue
                elif not match(cur_hour - 1, F["hour"]):
                    cur.add_hour()
                    continue
            elif self._dst_end == cur_hour:
                self._dst_end = None
                shift("Hour")
                continue
            if not match(cur.d.minute, F["minute"]):
                shift("Minute")
                continue
            if not match(cur.d.second, F["second"]):
                shift("Second")
                continue
            if start_ts == cur.get_time():
                shift("Second")
                continue
            break
        if step >= _LOOP_LIMIT:
            raise CronError("Invalid expression, loop limit exceeded")
        self._current = cur.d
        return cur.d.iso()


def parse_expression(expression, tz=None, current_ms=None, end_ms=None) -> CronExpression:
    """cron-parser parseExpression(expression, {tz, currentDate, endDate}) - Dates as epoch ms."""
    if isinstance(expression, str) and expression in _PREDEFINED:
        expression = _PREDEFINED[expression]
    atoms = _JS_WS_SPLIT.split(trim(js_str(expression)))
    if len(atoms) > 6:
        raise CronError("Invalid cron expression")
    nth = 0
    fields = []
    start = len(_MAP) - len(atoms)
    for i, field in enumerate(_MAP):
        value = atoms[i - start] if i >= start else None
        if i < start or not value:
            fields.append(_parse_field(field, _PARSE_DEFAULTS[i], _CONSTRAINTS[i]))
        else:
            val = value
            if field == "dayOfWeek":
                parts = value.split("#")
                if len(parts) > 1:
                    nth_value = to_number(parts[-1])
                    if "," in value:
                        raise CronError("Constraint error, invalid dayOfWeek `#` and `,` special characters are incompatible")
                    if "/" in value:
                        raise CronError("Constraint error, invalid dayOfWeek `#` and `/` special characters are incompatible")
                    if "-" in value:
                        raise CronError("Constraint error, invalid dayOfWeek `#` and `-` special characters are incompatible")
                    if len(parts) > 2 or _isnan(nth_value) or nth_value < 1 or nth_value > 5:
                        raise CronError("Constraint error, invalid dayOfWeek occurrence number (#)")
                    nth = nth_value
                    val = parts[0]
            fields.append(_parse_field(field, val, _CONSTRAINTS[i]))
    mapped = dict(zip(_MAP, fields))
    if len(mapped["month"]) == 1:
        dim = _DAYS_IN_MONTH[mapped["month"][0] - 1]
        first = mapped["dayOfMonth"][0] if mapped["dayOfMonth"] else None
        if _is_num(first) and first > dim:
            raise CronError("Invalid explicit day of month definition")
        mapped["dayOfMonth"] = _jsort([d for d in mapped["dayOfMonth"] if d == "L" or (_is_num(d) and d <= dim)])
    return CronExpression(mapped, tz, current_ms, end_ms, nth)


def next_runs(cron_expr, tz=None, n: int = 5, start_at=None, end_at=None) -> list[str]:
    """nextRuns: the next N fire times (ISO, UTC). Fires before start_at / after end_at excluded."""
    tz = DEFAULT_TZ if tz is None else tz
    cur = end = None
    if truthy(start_at):
        s = js_date_ms(start_at)
        if not _isnan(s) and s > now_ms():
            cur = s
    if truthy(end_at):
        e = js_date_ms(end_at)
        if not _isnan(e):
            end = e
    it = parse_expression(cron_expr, tz, cur, end)
    out = []
    for _ in range(n):
        try:
            out.append(it.next())
        except Exception:  # noqa: BLE001 - cron-parser throws past endDate
            break
    return out



def prev_run(cron_expr, tz=None, start_at=None, max_steps: int = 2000):
    """The most recent fire time at or before now (ISO, UTC), or None - the slot a schedule should
    already have run for. The cron iterator only walks forward, so walk from a little way back and
    keep the last fire <= now. Each it.next() is slow (pure-Python cron), so the window starts small
    and only widens when it holds no fire: 2 h (frequent crons), 26 h (daily: ~2 steps instead of
    ~9 from a week back), 8 days (weekly). The latest fire in a window is the latest fire overall.
    Fires before start_at are not slots."""
    tz = DEFAULT_TZ if tz is None else tz
    now = now_ms()
    floor = None
    if truthy(start_at):
        s = js_date_ms(start_at)
        if not _isnan(s):
            floor = s
    for back in (2 * 3600000, 26 * 3600000, 8 * 86400000):
        it = parse_expression(cron_expr, tz, now - back, None)
        last = None
        for _ in range(max_steps):
            try:
                t = it.next()
            except Exception:  # noqa: BLE001
                break
            if js_date_ms(t) > now:
                break
            last = t
        if last is not None:
            return None if floor is not None and js_date_ms(last) < floor else last
    return None

# ══ node-cron 3.0.3: validate() and the firing matcher ════════════════════════════════════════
_MONTHS = ("january", "february", "march", "april", "may", "june", "july", "august", "september",
           "october", "november", "december")
_SHORT_MONTHS = ("jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec")
_WEEKDAYS = ("sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday")
_SHORT_WEEKDAYS = ("sun", "mon", "tue", "wed", "thu", "fri", "sat")
_JS_WS2 = re.compile("[\t\n\x0b\x0c\r    -     　﻿]{2,}")
_LEAD_INT = re.compile("^[\t\n\x0b\x0c\r    -     　﻿]*([+-]?[0-9]+)")


def js_parse_int(v):
    """parseInt(v, 10) -> int, or None for NaN (Infinity-sized digit runs are NaN-like too)."""
    if v is UNDEF:
        return None
    m = _LEAD_INT.match(js_str(v))
    if not m:
        return None
    i = int(m.group(1))
    return i if abs(i) < 1.7976931348623157e308 else None


def _js_int_text(v) -> str:
    return "NaN" if v is None else str(v)


class _NodeCronError(Exception):
    pass


def _nc_convert(expression: str) -> str:
    """node-cron's convert-expression/index.js."""
    exprs = trim(_JS_WS2.sub(" ", expression)).split(" ")
    if len(exprs) == 5:
        exprs = ["0"] + exprs
    if len(exprs) < 6:
        raise _NodeCronError("undefined.replace")      # TypeError in node-cron
    e4 = exprs[4]
    for i, nm in enumerate(_MONTHS):
        e4 = re.sub(nm, str(i + 1), e4, flags=re.I)
    for i, nm in enumerate(_SHORT_MONTHS):
        e4 = re.sub(nm, str(i + 1), e4, flags=re.I)
    exprs[4] = e4
    e5 = exprs[5].replace("7", "0", 1)
    for i, nm in enumerate(_WEEKDAYS):
        e5 = re.sub(nm, str(i), e5, flags=re.I)
    for i, nm in enumerate(_SHORT_WEEKDAYS):
        e5 = re.sub(nm, str(i), e5, flags=re.I)
    exprs[5] = e5
    for i, rep in enumerate(("0-59", "0-59", "0-23", "1-31", "1-12", "0-6")):
        exprs[i] = exprs[i].replace("*", rep, 1)
    rng = re.compile(r"([0-9]+)-([0-9]+)")
    for i, e in enumerate(exprs):
        m = rng.search(e)
        while m:
            first, last = int(m.group(1)), int(m.group(2))
            if first > last:
                first, last = last, first
            if last - first > 1_000_000:
                raise _NodeCronError("range too large")      # Node would grind / run out of memory
            e = e.replace(m.group(0), ",".join(str(k) for k in range(first, last + 1)), 1)
            m = rng.search(e)
        exprs[i] = e
    step = re.compile(r"^([^\n\r  ]+)/([A-Za-z0-9_]+)$")
    for i, e in enumerate(exprs):
        m = step.match(e)
        if m:
            base = m.group(2)
            if _isnan(to_number(base)):
                raise _NodeCronError(base + " is not a valid step value")
            divider = js_parse_int(base)
            out = []
            for v in m.group(1).split(","):
                value = js_parse_int(v)
                if value is not None and divider not in (None, 0) and value % divider == 0:
                    out.append(value)
            exprs[i] = ",".join(str(x) for x in out)
    return " ".join(",".join(_js_int_text(js_parse_int(x)) for x in e.split(",")) for e in exprs)


_NC_VALID = re.compile(r"^(?:[0-9]+|\*|\*/[0-9]+)$")


def cron_validate(expression) -> bool:
    """node-cron validate(expression)."""
    if not isinstance(expression, str):
        return False
    try:
        ex = _nc_convert(expression).split(" ")
    except _NodeCronError:
        return False
    for i, (lo, hi) in enumerate(((0, 59), (0, 59), (0, 23), (1, 31), (1, 12), (0, 7))):
        for opt in ex[i].split(","):
            n = js_parse_int(opt)
            if (n is not None and (n < lo or n > hi)) or not _NC_VALID.match(opt):
                return False
    return True


class _CronTask:
    """One node-cron ScheduledTask: fires `fn` on every second whose wall clock (in `tz`) matches
    the converted expression - AND over all six fields, exactly as node-cron's TimeMatcher."""

    def __init__(self, expression: str, tz: str, fn):
        if not cron_validate(expression):
            raise CronError(f"{expression} is a invalid expression")
        self.zone = intl_zone(tz)
        if self.zone is None:
            raise CronError(f"Invalid time zone specified: {tz}")
        self.parts = _nc_convert(expression).split(" ")
        self.fn = fn
        self.last = self._wall(now_ms())

    def _wall(self, ms):
        o = self.zone.offset(ms)
        return int(ms + o * 60_000) // 1000 * 1000

    def matches(self, wall_ms) -> bool:
        y, mo, d, h, mi, s, _ = _fields(wall_ms)
        wd = (_days_from_civil(y, mo, d) + 4) % 7
        vals = (s, mi, h, d, mo, wd)
        for pat, v in zip(self.parts[:6], vals):
            if "," in pat:
                if str(v) not in pat.split(","):
                    return False
            elif pat != str(v):
                return False
        return True

    def tick(self, ms):
        w = self._wall(ms)
        if self.last < w and self.matches(w):
            self.last = w
            try:
                self.fn()
            except Exception as e:  # noqa: BLE001
                log.error("[dump-sched] cron callback: %s", e)


_tick_lock = threading.Lock()
_ticker: threading.Thread | None = None


def _ensure_ticker():
    global _ticker
    with _tick_lock:
        if _ticker is not None and _ticker.is_alive():
            return

        def loop():
            while True:
                time.sleep(1 - (time.time() % 1) + 0.01)
                ms = now_ms()
                for t in list(tasks.values()):
                    t.tick(ms)
        _ticker = threading.Thread(target=loop, name="dump-sched-cron", daemon=True)
        _ticker.start()


# ══ runGuard.js ═══════════════════════════════════════════════════════════════════════════════
class ScheduleMutex:
    """One run per schedule at a time IN THIS PROCESS."""

    def __init__(self):
        self._held: dict = {}
        self._lock = threading.Lock()

    @staticmethod
    def _k(i):
        n = to_number(i)
        return int(n) if _is_num(n) and not _isnan(n) and n == int(n) else n

    def try_acquire(self, sid, info=None):
        k = self._k(sid)
        with self._lock:
            if k in self._held:
                return self._held[k]
            self._held[k] = {"since": now_ms(), **(info or {})}
            return None

    def release(self, sid):
        with self._lock:
            self._held.pop(self._k(sid), None)

    def is_held(self, sid):
        return self._k(sid) in self._held

    @property
    def size(self):
        return len(self._held)


TRANSIENT_CODES = {
    "ECONNRESET", "ECONNREFUSED", "ECONNABORTED", "ETIMEDOUT", "EPIPE", "EAI_AGAIN", "ESOCKETTIMEDOUT",
    "EHOSTUNREACH", "ENETUNREACH", "ENETRESET", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT",
    "390111", "390112", "390114", "630", "000630",
}
_TRANSIENT_TEXT = [re.compile(p, f) for p, f in (
    (r"\bECONNRESET\b", 0), (r"\bECONNREFUSED\b", 0), (r"\bECONNABORTED\b", 0), (r"\bETIMEDOUT\b", 0),
    (r"\bEPIPE\b", 0), (r"\bEAI_AGAIN\b", 0), (r"\bESOCKETTIMEDOUT\b", 0), (r"\bEHOSTUNREACH\b", 0),
    (r"\bENETUNREACH\b", 0), (r"code=(?:390111|390112|390114|0*630)\b", 0),
    (r"authentication token has expired", re.I), (r"session (?:no longer exists|(?:has )?expired)", re.I),
    (r"statement or warehouse timeout", re.I), (r"Snowflake connect failed after \d+ attempts", 0),
    (r"socket hang up", re.I), (r"\bnetwork error\b", re.I), (r"connection (?:reset|terminated)", re.I),
    # The Python connector's own words for the same events (no errno on the exception).
    (r"\b25000[13]\b", 0), (r"Could not connect to Snowflake backend", re.I),
    (r"\b(?:390111|390112|390114)\b", 0), (r"\b000630\b", 0),
)]


def _err_codes(err):
    codes = []
    for c in (getattr(err, "code", None), getattr(err, "errno", None),
              getattr(getattr(err, "__cause__", None), "code", None)):
        if c is not None:
            codes.append(str(c))
    if isinstance(err, dict):
        for k in ("code", "errno"):
            if err.get(k) is not None:
                codes.append(str(err[k]))
        cause = err.get("cause")
        if isinstance(cause, dict) and cause.get("code") is not None:
            codes.append(str(cause["code"]))
    if isinstance(err, OSError) and err.errno is not None:
        import errno as _errno
        name = _errno.errorcode.get(err.errno)
        if name:
            codes.append(name)
    return codes


def is_transient_error(err) -> bool:
    if err is None or err is False or err == "":
        return False
    if any(c in TRANSIENT_CODES for c in _err_codes(err)):
        return True
    if isinstance(err, dict):
        text = js_str(err.get("message")) if err.get("message") else js_str(err)
    elif isinstance(err, BaseException):
        text = str(err) or js_str(err)
    else:
        text = js_str(err)
    if isinstance(err, (ConnectionError, TimeoutError)):
        return True
    return any(rx.search(text) for rx in _TRANSIENT_TEXT)


def with_retry(fn, *, label="op", attempts=3, base_ms=500, max_ms=8000, is_retryable=is_transient_error,
               before_retry=None, log_fn=None, sleep_fn=None, rand=random.random):
    log_fn = log_fn or (lambda m: log.warning(m))
    sleep_fn = sleep_fn or (lambda ms: time.sleep(ms / 1000))
    attempt = 1
    while True:
        try:
            return fn(attempt)
        except Exception as e:  # noqa: BLE001
            if attempt >= attempts or not is_retryable(e):
                raise
            delay = round(rand() * min(max_ms, base_ms * 2 ** (attempt - 1)))
            first = (str(e) or js_str(e)).split("\n")[0][:300]
            log_fn(f"[dump-sched] {label}: transient error on try {attempt}/{attempts}, retrying in {delay} ms - {first}")
            sleep_fn(delay)
            if before_retry and before_retry(e, attempt):
                return None
        attempt += 1


def check_overlap(query_fn, **retry_opts):
    try:
        conflict = with_retry(query_fn, **{"label": "overlap check", **retry_opts})
        return {"proceed": False, "conflict": conflict} if conflict else {"proceed": True}
    except Exception as error:  # noqa: BLE001
        return {"proceed": False, "error": error}


# ══ Engine state ══════════════════════════════════════════════════════════════════════════════
tasks: dict = {}          # scheduleId -> _CronTask
active_jobs: dict = {}    # scheduleId -> dump jobId (for a scoped Stop)
run_mutex = ScheduleMutex()


def _dumps():
    """The in-process dumps API (app/api/dumps.py), imported when first needed."""
    from . import dumps  # noqa: WPS433
    return dumps


def _bk(label, fn):
    return with_retry(lambda _a: fn(), label=label)


def _bk_soft(label, fn):
    try:
        return _bk(label, fn)
    except Exception as e:  # noqa: BLE001
        log.warning("[dump-sched] %s: not written - %s", label, (str(e) or js_str(e)).split("\n")[0])
        return None


class JobError(Exception):
    def __init__(self, message, code=None):
        super().__init__(message)
        self.code = code


# Bookkeeping statements run here, so the caller can stop waiting for one that hangs. A stuck call
# keeps its worker; the pool is sized so a few of those still leave room for the rest.
_bk_pool = cf.ThreadPoolExecutor(max_workers=12, thread_name_prefix="dump-bk")


def _bounded(label, fn, deadline_s=BK_DEADLINE_S):
    """fn() with a deadline. Raises TimeoutError when it does not finish in time."""
    fut = _bk_pool.submit(fn)
    try:
        return fut.result(timeout=deadline_s)
    except TimeoutError:
        fut.cancel()
        log.warning("[dump-sched] %s: no answer from Snowflake in %ss - abandoned this attempt", label, deadline_s)
        raise


def thread_stack(name_prefix, limit=6) -> str:
    """Where a thread is stuck: the innermost `limit` frames of the first live thread whose name
    starts with name_prefix, as 'file:line func' joined by ' < ' (innermost first). '' if none."""
    import sys
    import traceback
    th = next((t for t in threading.enumerate() if t.name.startswith(name_prefix)), None)
    frame = sys._current_frames().get(th.ident) if th is not None else None  # noqa: SLF001
    if frame is None:
        return ""
    frames = traceback.extract_stack(frame)
    log.warning("[dump-sched] stack of stuck thread %s:\n%s", th.name, "".join(traceback.format_list(frames)))
    return " < ".join(f"{os.path.basename(f.filename)}:{f.lineno} {f.name}" for f in reversed(frames[-limit:]))


class Beats:
    """The "I am still alive" ticker of every open run on this server, as ONE pair of statements a minute:
    an UPDATE that beats all of them and saves their progress, and a SELECT that notices a run closed by
    another server. The thread lives only while there are runs."""

    def __init__(self):
        self._lock = threading.Lock()
        self._runs: dict = {}            # run id -> {"on_closed": fn, "progress": tuple | None}
        self._alive = False

    def add(self, run_id, on_closed) -> None:
        with self._lock:
            self._runs[int(run_id)] = {"on_closed": on_closed, "progress": None}
            if self._alive:
                return
            self._alive = True
        threading.Thread(target=self._loop, name="dump-beat", daemon=True).start()

    def progress(self, run_id, files, timing, job_id) -> None:
        """Saved with the next beat; only the latest one counts."""
        with self._lock:
            if int(run_id) in self._runs:
                self._runs[int(run_id)]["progress"] = (files, timing, job_id)

    def remove(self, run_id) -> None:
        with self._lock:
            self._runs.pop(int(run_id), None)

    def _loop(self):
        while True:
            time.sleep(HEARTBEAT_MS / 1000)
            with self._lock:
                if not self._runs:
                    self._alive = False
                    return
            try:
                self.tick()
            except Exception as e:  # noqa: BLE001
                log.warning("[dump-sched] heartbeat: %s", (str(e) or type(e).__name__).split("\n")[0])

    def tick(self):
        with self._lock:
            runs = {i: dict(r) for i, r in self._runs.items()}
            for r in self._runs.values():
                r["progress"] = None
        if not runs:
            return
        ids = ", ".join(map(str, sorted(runs)))
        sets, p = "", {}
        moved = [(i, r["progress"]) for i, r in sorted(runs.items()) if r["progress"]]
        for col, k in (("ROWS_SYNCED", 0), ("TIMING_INFO", 1), ("JOB_ID", 2)):
            if moved:
                whens = " ".join(f"WHEN {i} THEN @p{k}_{i}" for i, _ in moved)
                sets += f", {col}=CASE ID {whens} ELSE {col} END"
                p.update({f"p{k}_{i}": v[k] for i, v in moved})
        try:
            # Deadline-bound: a hung statement costs one beat, not every beat after it. Only open rows: a run
            # that ended meanwhile keeps its final figures.
            _bounded("heartbeat", lambda: D.exec(
                f"UPDATE {D.T['RUN']} SET HEARTBEAT_AT=CURRENT_TIMESTAMP(){sets} "
                f"WHERE ID IN ({ids}) AND STATUS IN ('RUNNING','QUEUED')", p or None))
        except Exception as e:  # noqa: BLE001
            log.warning("[dump-sched] heartbeat of runs %s: %s", ids, (str(e) or type(e).__name__).split("\n")[0])
            with self._lock:                       # keep the progress for the next beat
                for i, v in moved:
                    if i in self._runs and self._runs[i]["progress"] is None:
                        self._runs[i]["progress"] = v
        rows = _bounded("run status", lambda: D.query(f"SELECT ID, STATUS FROM {D.T['RUN']} WHERE ID IN ({ids})"))
        for row in rows:
            i = int(row["ID"])
            with self._lock:
                open_here = i in self._runs
            if open_here and row.get("STATUS") and row["STATUS"] not in ("RUNNING", "QUEUED"):
                try:
                    runs[i]["on_closed"]()
                except Exception:  # noqa: BLE001
                    pass


BEATS = Beats()


def _mins(ms):
    """'52m' / '1h 05m' / '<1m' for a span in ms - the run history's waited / ran note."""
    m = int(max(0, ms) // 60000)
    if m < 1:
        return "<1m"
    return f"{m // 60}h {m % 60:02d}m" if m >= 60 else f"{m}m"


# ── Poll the in-process dump job until it settles ───────────────────────────────────────────
def poll_dump(job_id, max_wait_ms, on_progress=None, on_start=None, status_of=None):
    status_of = status_of or _dumps().status
    last = -1
    last_moved = now_ms()
    started = False
    cancel_seen = None
    while True:
        time.sleep(POLL_MS / 1000)
        j = status_of(job_id)
        if not j:
            raise JobError("Dump job expired before completion")
        st = j.get("status")
        if j.get("cancel") and st not in ("completed", "done", "failed"):
            # Stop (here or from another server) only raises a flag the runner reads between steps.
            # One stuck inside a call never reads it: give up on it after a grace period.
            cancel_seen = cancel_seen or now_ms()
            if now_ms() - cancel_seen > CANCEL_GRACE_S * 1000:
                raise JobError(f"Stopped - the dump did not end within {CANCEL_GRACE_S}s of being asked, "
                               f"so it was abandoned ({js_str(j.get('files') or 0)} file(s) written)",
                               code="ABANDON")
        if st in ("completed", "done"):
            errs = " | ".join(explain_error(e) for e in (j.get("errors") or [])) \
                or (explain_error(j.get("error")) if truthy(j.get("error")) else "")
            if not truthy(j.get("files")) and errs:
                raise JobError(slice_(errs, 0, 3000))
            return {"files": j.get("files") or 0, "timing": j.get("timing") or None,
                    "warn": slice_(errs, 0, 3000) if errs else None}
        if st == "failed":
            joined = " | ".join("" if x is None else js_str(x) for x in (j.get("errors") or []))
            raise JobError(j.get("error") or joined or "Dump failed")
        if st == "queued":
            last_moved = now_ms()
            continue
        if not started:
            started = True
            last_moved = now_ms()
            if on_start:
                try:
                    on_start(j)
                except Exception:  # noqa: BLE001
                    pass
        # "beat" moves while an export is still streaming bytes (dumps.beat): a single-pass split
        # writes all its files as .part and counts them only at the end, so without it a 70-min
        # ST-MJ-GEN-CLR-TR (9.7M rows, 11-Dec) was "stalled" at 60 min while writing REG=R7.
        progress = sum(int(to_number(j.get(k) or 0)) for k in ("files", "done", "skipped", "staged", "beat"))
        if progress != last:
            last = progress
            last_moved = now_ms()
            if on_progress:
                try:
                    on_progress(j)
                except Exception:  # noqa: BLE001
                    pass
        elif now_ms() - last_moved > max_wait_ms:
            cur = j.get("current")
            raise JobError(f"Dump stalled — no progress for {math.floor(max_wait_ms / 60000 + 0.5)} min "
                           f"({js_str(j.get('files') or 0)} file(s) written{f', last: {js_str(cur)}' if truthy(cur) else ''})")


# ── Failure mail ──────────────────────────────────────────────────────────────────────────────
def _fail_mail_cc():
    raw = os.getenv("DUMP_FAIL_MAIL_CC")
    raw = "nikhil.vig@v2kart.com" if raw is None else raw
    return [] if trim(raw) == "-" else [trim(s) for s in raw.split(",") if trim(s)]


FAIL_MAIL_CC = _fail_mail_cc()


def esc_html(s) -> str:
    return ("" if s is None else js_str(s)).replace("&", "&amp;").replace("<", "&lt;") \
        .replace(">", "&gt;").replace('"', "&quot;")


def locale_en_in(ms: int, tz: str = DEFAULT_TZ) -> str:
    """new Date(ms).toLocaleString('en-IN', { timeZone }) -> '2/12/2026, 2:35:07 pm'."""
    z = intl_zone(tz) or _Zone("fixed", fixed=330)
    y, mo, d, h, mi, s, _ = _fields(int(ms + z.offset(ms) * 60_000))
    h12 = h % 12 or 12
    return f"{d}/{mo}/{y}, {h12}:{mi:02d}:{s:02d} {'am' if h < 12 else 'pm'}"


def failure_mail_html(*, to, label, view_kind, trigger, user, run_id, why, link, when) -> str:
    """The failure mail body, byte for byte what notifyFailure wrote."""
    def row(k, v):
        return (f'<tr><td style="padding:4px 12px 4px 0;color:#6b7280;white-space:nowrap">{k}</td>'
                f'<td style="padding:4px 0">{v}</td></tr>')
    greet = esc_html((to.get("full_name") or to.get("username")) if to else "team")
    trig = esc_html(trigger) + (f" (run by {esc_html(user)})" if truthy(user) else "")
    link_html = f'<p style="margin-top:16px"><a href="{esc_html(link)}">Open the Dump Scheduler</a></p>' if link else ""
    why_txt = esc_html(slice_("" if not truthy(why) else js_str(why), 0, 4000))
    because = "because you created this schedule" if to else "because this schedule has no creator email on file"
    return f"""
<div style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;color:#111827;max-width:640px">
  <p>Hi {greet},</p>
  <p>Your scheduled dump <b>{esc_html(label)}</b> <span style="color:#dc2626;font-weight:600">FAILED</span>.</p>
  <table style="border-collapse:collapse;font-size:13px">
    {row('Job', esc_html(label))}
    {row('Type', esc_html(view_kind))}
    {row('Trigger', trig)}
    {row('Server', esc_html(INSTANCE))}
    {row('Time', esc_html(when))}
    {row('Run ID', esc_html(run_id))}
  </table>
  <p style="margin-top:14px;margin-bottom:4px;color:#6b7280">Error</p>
  <pre style="white-space:pre-wrap;background:#fef2f2;border:1px solid #fecaca;border-radius:6px;padding:10px;font-size:12px;margin:0">{why_txt}</pre>
  {link_html}
  <p style="color:#9ca3af;font-size:12px;margin-top:20px">Sent automatically by the Demand Forecasting System {because}.</p>
</div>"""


def log_mail(*, runId=None, scheduleId=None, label=None, status, to=None, cc=None, subject=None, err=None, ms=None):
    try:
        mid = D.next_id(D.SEQ["MAIL"])
        D.exec(f"""INSERT INTO {D.T['MAIL']} (ID, RUN_ID, SCHEDULE_ID, SCHEDULE_NAME, STATUS, MAIL_TO, MAIL_CC, SUBJECT, ERROR_MSG, HOST_NAME, DURATION_MS)
              VALUES (@id, @rid, @sid, @nm, @st, @to, @cc, @sub, @err, @host, @ms)""", {
            "id": mid, "rid": runId, "sid": scheduleId,
            "nm": slice_(js_str(label) if truthy(label) else "", 0, 200), "st": status,
            "to": slice_(js_str(to), 0, 500) if truthy(to) else None,
            "cc": slice_(", ".join(cc), 0, 1000) if cc else None,
            "sub": slice_(js_str(subject), 0, 400) if truthy(subject) else None,
            "err": err or None, "host": INSTANCE, "ms": ms})
    except Exception as e:  # noqa: BLE001
        log.warning("[dump-sched] %s: mail log not written — %s", label, e)


def _send_mail(*, from_addr, to, cc, subject, html):
    """Indirection so a test can stub the transport."""
    mailer.send_mail(to, subject, html, cc=cc, from_addr=from_addr)


def notify_failure(*, scheduleId, runId, label, viewKind, trigger, user=None, origin=None, why=None):
    base = {"runId": runId, "scheduleId": scheduleId, "label": label}
    if not mailer.mail_configured():
        log_mail(**base, status="NOT_CONFIGURED", err=f"SMTP_USER/SMTP_PASS not set on {INSTANCE}")
        return
    subject = f"Dump failed: {label}"
    to_addr, cc = None, []
    t0 = now_ms()
    try:
        s = D.one(f"""
      SELECT TRIM(CREATED_BY) AS CREATED_BY, TRIM(OWNER_USERNAME) AS OWNER_USERNAME
        FROM {D.T['SCHEDULE']} WHERE ID = @sid""", {"sid": scheduleId}) or {}
        names = [n.lower() for n in (s.get("CREATED_BY"), s.get("OWNER_USERNAME")) if n]
        to = None
        if names:
            users = sfdb.query(
                f"""SELECT email, full_name, username FROM {authstore.T['USERS']}
          WHERE LOWER(username) IN (@n0, @n1) AND COALESCE(email, '') <> '' AND is_active = TRUE""",
                {"n0": names[0], "n1": names[1] if len(names) > 1 else names[0]}, warehouse=sfdb.READ_WH)
            users = [{k.lower(): v for k, v in u.items()} for u in users]
            for n in names:
                hit = next((u for u in users if u["username"].lower() == n), None)
                if hit:
                    to = hit
                    break
        if not to:
            if not FAIL_MAIL_CC:
                log.warning("[dump-sched] %s: FAILED but no creator/owner email on file — no mail sent", label)
                log_mail(**base, status="NO_RECIPIENT", subject=subject,
                         err="No creator/owner email on file and DUMP_FAIL_MAIL_CC is off")
                return
            log.warning("[dump-sched] %s: FAILED and no creator/owner email on file — mailing the CC list only", label)
        cc = [a for a in FAIL_MAIL_CC if not to or a.lower() != js_str(to["email"]).lower()]
        to_addr = to["email"] if to else (cc.pop(0) if cc else None)
        # APP_URL first: `origin` is the request's X-Forwarded-Host / Host, which the browser controls,
        # so it could point the mailed link at another site (VAPT 03-Dec-2026).
        env_base = re.sub(r"/+$", "", js_str(os.getenv("APP_URL") or ""))
        app_base = env_base or (f"http://{origin}" if truthy(origin) else "")
        link = f"{app_base}/sf-dump-scheduler" if app_base else ""
        html = failure_mail_html(to=to, label=label, view_kind=viewKind, trigger=trigger, user=user,
                                 run_id=runId, why=why, link=link, when=locale_en_in(now_ms()))
        _send_mail(from_addr=mailer.mail_from(), to=to_addr, cc=cc or None, subject=subject, html=html)
        log.info("[dump-sched] %s: failure mail sent to %s%s", label, to_addr, f" (cc {', '.join(cc)})" if cc else "")
        log_mail(**base, status="SENT", to=to_addr, cc=cc, subject=subject, ms=now_ms() - t0)
    except Exception as e:  # noqa: BLE001
        err = slice_(mailer.error_text(e), 0, 4000)
        log.warning("[dump-sched] %s: failure mail not sent — %s", label, err)
        log_mail(**base, status="FAILED", to=to_addr, cc=cc, subject=subject, err=err, ms=now_ms() - t0)


def _bg(fn, *a, **kw):
    threading.Thread(target=fn, args=a, kwargs=kw, daemon=True).start()


# ── Execute one run (scheduled or manual). Records a DUMP_SCHEDULE_RUN row. ──────────────────
def _opt(opts, k, default):
    v = opts.get(k, UNDEF) if isinstance(opts, dict) else UNDEF
    return default if v is UNDEF else v


def run_schedule(schedule_id, opts=None) -> dict:
    """NEVER raises. Resolves {status: DONE|FAILED|SKIPPED, ...}."""
    opts = opts or {}
    label = _opt(opts, "name", None) or f"schedule {js_str(schedule_id)}"
    holder = run_mutex.try_acquire(schedule_id, {"trigger": _opt(opts, "trigger", None) or "SCHEDULED"})
    if holder:
        msg = (f"Already running on this server ({INSTANCE}) since {iso_ms(holder['since'])} "
               f"({holder['trigger']}) - skipped so the same schedule does not run twice at once")
        log.info("[dump-sched] %s: skipped (%s)", label, msg)
        record_skipped_run(schedule_id, opts, msg)
        return {"status": "SKIPPED"}
    try:
        return run_schedule_once(schedule_id, opts)
    except Exception as e:  # noqa: BLE001
        why = explain_error(e)
        log.error("[dump-sched] %s: could not start - %s", label, why)
        return {"status": "FAILED", "error": why}
    finally:
        run_mutex.release(schedule_id)


def record_skipped_run(schedule_id, opts, msg):
    try:
        rid = _bk("skipped run id", lambda: D.next_id(D.SEQ["RUN"]))
        origin, user = _opt(opts, "origin", None), _opt(opts, "user", None)
        D.exec(f"""INSERT INTO {D.T['RUN']} (ID, SCHEDULE_ID, TRIGGER_TYPE, STATUS, STARTED_AT, COMPLETED_AT, DURATION_MS, HOST_NAME, ORIGIN_HOST, HEARTBEAT_AT, TRIGGERED_BY, ERROR_MSG)
              VALUES (@id, @sid, @tr, 'SKIPPED', CURRENT_TIMESTAMP(), CURRENT_TIMESTAMP(), 0, @host, @orig, CURRENT_TIMESTAMP(), @user, @err)""", {
            "id": rid, "sid": schedule_id, "tr": _opt(opts, "trigger", "SCHEDULED"), "host": INSTANCE,
            "orig": slice_(js_str(origin), 0, 150) if truthy(origin) else None,
            "user": slice_(trim(js_str(user)), 0, 100) if truthy(user) else None, "err": msg})
    except Exception as e:  # noqa: BLE001
        log.warning("[dump-sched] schedule %s: skipped-run row not written - %s", schedule_id, str(e).split("\n")[0])


def _cfg(config, key):
    """config.key - with JS's TypeError when config is null."""
    if config is None:
        raise TypeError(f"Cannot read properties of null (reading '{key}')")
    return get(config, key)


def _defined(d: dict) -> dict:
    return {k: v for k, v in d.items() if v is not UNDEF}


def _is_list_gt1(v):
    return isinstance(v, list) and len(v) > 1


def _dispatch(view_kind, config):
    """The kind -> dumps.start_* switch of runScheduleOnce. Returns the starter's {jobId}."""
    dm = _dumps()
    if view_kind == "mis_day_load":
        return dm.start_mis_load(config)
    if view_kind == "mis_health_check":
        return dm.start_mis_health(config)
    if view_kind == "mis_freshness_check":
        return dm.start_mis_freshness(config)
    if view_kind == "mis_month_stock_load":
        return dm.start_month_stock_load(_defined({"monthsBack": _cfg(config, "monthsBack")}))
    if view_kind == "mis_cc_rebuild":
        return dm.start_cc_rebuild(_defined({"waitMinutes": _cfg(config, "waitMinutes"), "force": _cfg(config, "force")}))
    if view_kind == "report_snapshot":
        return dm.start_report_snapshot(_defined({"group": _cfg(config, "group"), "waitMinutes": _cfg(config, "waitMinutes"),
                                                  "reportId": _cfg(config, "reportId"), "dump": _cfg(config, "dump")}))
    if view_kind == "mis_var_po_load":
        return dm.start_var_po_load(_defined({"months": nn(_cfg(config, "monthsBack"), _cfg(config, "months"))}))
    if view_kind == "mis_report" and truthy(get(config, "exportListId") if isinstance(config, dict) else None):
        return dm.start_variant_export(config)
    if view_kind in ("mis_report", "inv_report"):
        if _is_list_gt1(_cfg(config, "sheets")) or _is_list_gt1(_cfg(config, "slugs")):
            return dm.start_mis_book(config) if view_kind == "mis_report" else dm.start_inv_book(config)
        slugs = get(config, "slugs")
        slugs = slugs if truthy(slugs) else []
        first = slugs[0] if isinstance(slugs, (list, str)) and len(slugs) else UNDEF
        slug = get(config, "slug")
        merged = {**(config if isinstance(config, dict) else {}), "slug": slug if truthy(slug) else first}
        if view_kind == "mis_report":
            lv = get(config, "levelValues")
            merged["filters"] = lv if truthy(lv) else None
            return dm.start_mis(_defined(merged))
        return dm.start_inv(_defined(merged))
    simple = {"vert_inv_build": "start_vert_inv_build", "bin_wise": "start_bin", "day_trend": "start_day_trend",
              "tna": "start_tna", "var_po_pend": "start_var_po_pend", "var_po_report": "start_var_po_report",
              "scm_report": "start_scm", "alloc_gap": "start_alloc_gap", "stmj_gap": "start_stmj_gap",
              "alloc_gen_clr": "start_alloc_gen_clr"}
    if view_kind in simple:
        fn = getattr(dm, simple[view_kind], None)
        if fn is None and view_kind == "stmj_gap":
            fn = getattr(dm, "start_st_mj_gap")      # dumps.py's spelling of startStMjGap
        return fn(config)
    raise JobError(f'Schedule kind "{js_str(view_kind)}" is not run by the MIS app', code="BAD_REQUEST")


def run_schedule_once(schedule_id, opts) -> dict:
    trigger = _opt(opts, "trigger", "SCHEDULED")
    view_kind = _opt(opts, "viewKind", "plan")
    config = _opt(opts, "config", None)
    timeout_min = _opt(opts, "timeoutMin", None)
    name = _opt(opts, "name", "")
    origin = _opt(opts, "origin", None)
    user = _opt(opts, "user", None)
    max_wait_ms = timeout_min * 60_000 if truthy(timeout_min) and timeout_min > 0 else MAX_WAIT_MIN * 60_000
    label = name or f"schedule {js_str(schedule_id)}"
    t0 = now_ms()
    st = {"jobId": None}

    run_id = _bk(f"{label}: run id", lambda: D.next_id(D.SEQ["RUN"]))
    ins = {"id": run_id, "sid": schedule_id, "tr": trigger, "host": INSTANCE,
           "orig": slice_(js_str(origin), 0, 150) if truthy(origin) else None,
           "user": slice_(trim(js_str(user)), 0, 100) if truthy(user) else None}

    def _landed(_e, _a):
        try:
            return bool(D.one(f"SELECT ID FROM {D.T['RUN']} WHERE ID=@id", {"id": run_id}))
        except Exception:  # noqa: BLE001
            return False

    with_retry(lambda _a: D.exec(f"""INSERT INTO {D.T['RUN']} (ID, SCHEDULE_ID, TRIGGER_TYPE, STATUS, STARTED_AT, HOST_NAME, ORIGIN_HOST, HEARTBEAT_AT, TRIGGERED_BY)
            VALUES (@id, @sid, @tr, 'QUEUED', CURRENT_TIMESTAMP(), @host, @orig, CURRENT_TIMESTAMP(), @user)""", ins),
               label=f"{label}: run row {run_id}", before_retry=_landed)
    # The QUEUED row is in: tell a waiting Run-now request it can answer, so the page's own refresh
    # (on the response, not on a timer) finds the run and starts its live poll.
    on_row = _opt(opts, "onRow", None)
    if callable(on_row):
        try:
            on_row(run_id)
        except Exception:  # noqa: BLE001
            pass

    # "I am still alive" ticker; it also cancels the job when another server closed our row.
    def closed_elsewhere():
        if st["jobId"]:
            log.info("[dump-sched] %s: stopped from another server - cancelling %s", label, st["jobId"])
            _dumps().cancel(st["jobId"])
    BEATS.add(run_id, closed_elsewhere)

    # ── Cross-instance duplicate guard: INSERT-THEN-CHECK, fail-closed ──
    time.sleep(GUARD_SETTLE_MS / 1000)
    guard = check_overlap(lambda _a: D.one(f"""SELECT r.STATUS, r.HOST_NAME
               FROM {D.T['RUN']} r
               JOIN {D.T['RUN']} me ON me.ID = @rid
             WHERE r.SCHEDULE_ID=@sid AND r.ID <> @rid AND r.STATUS IN ('RUNNING','QUEUED')
               AND r.HOST_NAME IS NOT NULL AND r.HOST_NAME <> @host
               AND r.HEARTBEAT_AT > DATEADD(MINUTE, -{HEARTBEAT_STALE_MIN}, CURRENT_TIMESTAMP())
               AND (r.STARTED_AT < me.STARTED_AT
                    OR (r.STARTED_AT = me.STARTED_AT AND r.HOST_NAME < @host))
             ORDER BY r.STARTED_AT, r.HOST_NAME LIMIT 1""", {"sid": schedule_id, "rid": run_id, "host": INSTANCE}),
                          label=f"{label}: overlap check")
    if "error" in guard:
        BEATS.remove(run_id)
        why = (f"Not started: the check for the same schedule running on another server failed "
               f"({explain_error(guard['error'])}) - skipped rather than risk two servers writing the same files")
        log.error("[dump-sched] %s: %s", label, why)
        _bk_soft(f"{label}: run {run_id} FAILED", lambda: D.exec(f"""UPDATE {D.T['RUN']}
                 SET STATUS='FAILED', COMPLETED_AT=CURRENT_TIMESTAMP(), DURATION_MS=@dur, ERROR_MSG=@err
               WHERE ID=@id AND STATUS IN ('RUNNING','QUEUED')""", {"id": run_id, "dur": now_ms() - t0, "err": slice_(why, 0, 4000)}))
        _bk_soft(f"{label}: schedule status", lambda: D.exec(f"""UPDATE {D.T['SCHEDULE']}
                 SET LAST_RUN_AT=CURRENT_TIMESTAMP(), LAST_STATUS='FAILED', LAST_RUN_ID=@rid, LAST_HOST=@host
               WHERE ID=@sid AND (LAST_RUN_ID IS NULL OR LAST_RUN_ID <= @rid)""", {"sid": schedule_id, "rid": run_id, "host": INSTANCE}))
        _bg(notify_failure, scheduleId=schedule_id, runId=run_id, label=label, viewKind=view_kind,
            trigger=trigger, user=user, origin=origin, why=why)
        return {"status": "FAILED", "error": why}
    conflict = guard.get("conflict")
    if conflict:
        BEATS.remove(run_id)
        msg = (f"Already {js_str(conflict.get('STATUS')).lower()} on {js_str(conflict.get('HOST_NAME'))} — "
               f"skipped to avoid two servers writing the same files")
        log.info("[dump-sched] %s: skipped (%s)", label, msg)
        _bk_soft(f"{label}: run {run_id} SKIPPED", lambda: D.exec(f"""UPDATE {D.T['RUN']}
                 SET STATUS='SKIPPED', COMPLETED_AT=CURRENT_TIMESTAMP(), DURATION_MS=0, ERROR_MSG=@err
               WHERE ID=@id""", {"id": run_id, "err": msg}))
        return {"status": "SKIPPED"}

    _bk_soft(f"{label}: schedule QUEUED", lambda: D.exec(f"""UPDATE {D.T['SCHEDULE']}
            SET LAST_RUN_AT=CURRENT_TIMESTAMP(), LAST_STATUS='QUEUED', LAST_RUN_ID=@rid, LAST_HOST=@host
            WHERE ID=@sid""", {"sid": schedule_id, "rid": run_id, "host": INSTANCE}))

    def finish(status, files, err_msg, timing, job_id):
        # WAITED vs RAN. DURATION_MS counts from the QUEUED row, and with DUMP_MAX_CONCURRENCY
        # slots (default 2) a run can sit queued behind others for most of it - 11:00 and 13:40
        # each start five -TR dumps. Say which part was which, so a long run reads honestly.
        ran_at = st.get("ranAt")
        if ran_at:
            split = f"waited {_mins(ran_at - t0)} · ran {_mins(now_ms() - ran_at)}"
            timing = f"{split} · {js_str(timing)}" if truthy(timing) else split
        _bk_soft(f"{label}: run {run_id} {status}", lambda: D.exec(f"""UPDATE {D.T['RUN']}
              SET STATUS=@st, COMPLETED_AT=CURRENT_TIMESTAMP(), DURATION_MS=@dur, ROWS_SYNCED=@files,
                  TIMING_INFO=@tim, JOB_ID=@job,
                  -- Stopped from the other server: keep its "Stopped by ..." message.
                  ERROR_MSG=CASE WHEN STATUS IN ('RUNNING','QUEUED') THEN @err ELSE ERROR_MSG END
              WHERE ID=@id""", {"id": run_id, "st": status, "dur": now_ms() - t0, "files": files,
                                "tim": slice_(js_str(timing), 0, 200) if truthy(timing) else None,
                                "job": job_id or None, "err": err_msg or None}))
        _bk_soft(f"{label}: schedule {status}", lambda: D.exec(f"""UPDATE {D.T['SCHEDULE']}
              SET LAST_RUN_AT=CURRENT_TIMESTAMP(), LAST_STATUS=@st, LAST_RUN_ID=@rid, LAST_HOST=@host
              WHERE ID=@sid AND (LAST_RUN_ID IS NULL OR LAST_RUN_ID <= @rid)""",
                                                                  {"sid": schedule_id, "st": status, "rid": run_id, "host": INSTANCE}))

    cfg_fn = get(config, "fileName") if isinstance(config, dict) else UNDEF
    file_name = trim(js_str(cfg_fn if truthy(cfg_fn) else (name if truthy(name) else "")))
    started_at = now_ms()
    try:
        # Stopped while still QUEUED (no job id yet): don't start the dump at all.
        try:
            cur = D.one(f"SELECT STATUS FROM {D.T['RUN']} WHERE ID=@id", {"id": run_id})
        except Exception:  # noqa: BLE001
            cur = None
        if cur and cur.get("STATUS") not in ("RUNNING", "QUEUED"):
            BEATS.remove(run_id)
            log.info("[dump-sched] %s: stopped before it started", label)
            return {"status": cur.get("STATUS")}
        res = _dispatch(view_kind, config)
        st["jobId"] = res.get("jobId") if isinstance(res, dict) else getattr(res, "jobId", None)
        job_id = st["jobId"]
        if file_name:
            _dumps().set_file_name(job_id, file_name, started_at)
        active_jobs[schedule_id] = job_id

        def publish(j):
            tim = j.get("timing")
            BEATS.progress(run_id, j.get("files") or 0,
                           slice_(js_str(tim), 0, 200) if truthy(tim) else None, job_id)

        def mark_running(_j):
            st["ranAt"] = now_ms()
            for sql, p in ((f"UPDATE {D.T['RUN']} SET STATUS='RUNNING', JOB_ID=@job WHERE ID=@id", {"id": run_id, "job": job_id}),
                           (f"UPDATE {D.T['SCHEDULE']} SET LAST_STATUS='RUNNING' WHERE ID=@sid AND LAST_RUN_ID=@rid",
                            {"sid": schedule_id, "rid": run_id}),
                           # The real start: STARTED_AT is when the run joined the queue. Its own statement, so
                           # a database without the column yet still gets the RUNNING above.
                           (f"UPDATE {D.T['RUN']} SET RAN_AT=CURRENT_TIMESTAMP() WHERE ID=@id", {"id": run_id})):
                try:
                    _bounded(f"{label}: mark running", lambda sql=sql, p=p: D.exec(sql, p))
                except Exception:  # noqa: BLE001
                    pass

        result = poll_dump(job_id, max_wait_ms, publish, mark_running, _dumps().status)
        log.info("[dump-sched] %s: DONE in %sms files=%s", label, now_ms() - t0, result["files"])
        finish("DONE", result["files"], result["warn"], result["timing"], job_id)
        return {"status": "DONE", "files": result["files"]}
    except Exception as e:  # noqa: BLE001
        if getattr(e, "code", None) == "DUP":
            log.info("[dump-sched] %s: skipped (%s)", label, e)
            finish("SKIPPED", None, str(e), None, None)
            return {"status": "SKIPPED"}
        why = explain_error(e)
        job_id = st["jobId"]
        if job_id:
            try:
                if _dumps().cancel(job_id):
                    log.info("[dump-sched] %s: cancelled %s after failure", label, job_id)
            except Exception:  # noqa: BLE001
                pass
            # Stalled or would not stop: its thread is stuck somewhere. Say where (the log gets the
            # whole stack), and free its lock and slot so the next run is not handed the same job.
            try:
                where = thread_stack(f"dump-{job_id}")
                if _dumps().abandon(job_id, why):
                    log.warning("[dump-sched] %s: abandoned stuck job %s", label, job_id)
                    if where:
                        why = f"{why} - stuck at {where}"
            except Exception:  # noqa: BLE001
                pass
        log.error("[dump-sched] %s: FAILED — %s", label, why)
        timing = None
        try:
            j = _dumps().status(job_id) if job_id else None
            timing = (j or {}).get("timing") or None
        except Exception:  # noqa: BLE001
            timing = None
        finish("FAILED", None, why, timing, job_id)
        _bg(notify_failure, scheduleId=schedule_id, runId=run_id, label=label, viewKind=view_kind,
            trigger=trigger, user=user, origin=origin, why=why)
        return {"status": "FAILED", "error": why}
    finally:
        BEATS.remove(run_id)
        active_jobs.pop(schedule_id, None)


def stop_schedule(schedule_id) -> bool:
    k = to_number(schedule_id)
    k = int(k) if _is_num(k) and not _isnan(k) and k == int(k) else k
    job_id = active_jobs.get(k)
    if not job_id:
        return False
    return bool(_dumps().cancel(job_id))


# ── Cron task lifecycle ─────────────────────────────────────────────────────────────────────
_seen: dict = {}          # scheduleId -> _sig() of the row last passed to register()


def _sig(row) -> tuple:
    """Everything register() acts on. A different value means the cron must be registered again."""
    return tuple(str(row.get(c)) for c in ("NAME", "VIEW_KIND", "CRON_EXPR", "TIMEZONE", "ENABLED", "CONFIG_JSON",
                                           "START_AT", "END_AT", "RUN_ONCE", "TIMEOUT_MIN", "RUN_HOST"))


def unregister(schedule_id):
    tasks.pop(schedule_id, None)
    _seen.pop(schedule_id, None)


def auto_disable(schedule_id, reason):
    unregister(schedule_id)
    try:
        D.exec(f"UPDATE {D.T['SCHEDULE']} SET ENABLED=FALSE, UPDATED_AT=CURRENT_TIMESTAMP() WHERE ID=@id", {"id": schedule_id})
        log.info("[dump-sched] schedule %s auto-disabled (%s)", schedule_id, reason)
    except Exception as e:  # noqa: BLE001
        log.warning("[dump-sched] auto-disable %s: %s", schedule_id, e)


def runs_here(schedule) -> bool:
    pin = trim(js_str(schedule.get("RUN_HOST") or "")).lower() if schedule else ""
    return not pin or pin == INSTANCE.lower()


def register(schedule):
    """(Re)register one DUMP_SCHEDULE row's cron. No-op unless enabled, ours, crons on, pinned here."""
    unregister(schedule.get("ID"))
    _seen[schedule.get("ID")] = _sig(schedule)
    if not truthy(schedule.get("ENABLED")):
        return
    if not SCHEDULER_ENABLED or not owns_view_kind(schedule.get("VIEW_KIND")):
        return
    if not runs_here(schedule):
        return
    if not cron_validate(schedule.get("CRON_EXPR")):
        log.error("[dump-sched] invalid cron for schedule %s: %s", schedule.get("ID"), schedule.get("CRON_EXPR"))
        return
    config = None
    try:
        config = json.loads(schedule["CONFIG_JSON"]) if schedule.get("CONFIG_JSON") else None
    except ValueError:
        pass
    start_at = js_date_ms(schedule["START_AT"]) if schedule.get("START_AT") else None
    end_at = js_date_ms(schedule["END_AT"]) if schedule.get("END_AT") else None
    timeout_min = schedule.get("TIMEOUT_MIN") or None
    sid = schedule["ID"]
    if end_at is not None and now_ms() > end_at:
        _bg(auto_disable, sid, "expired")
        return

    def fire():
        now = now_ms()
        if start_at is not None and now < start_at:
            return
        if end_at is not None and now > end_at:
            _bg(auto_disable, sid, "expired")
            return

        def go():
            run_schedule(sid, {"trigger": "SCHEDULED", "viewKind": schedule.get("VIEW_KIND"), "config": config,
                               "timeoutMin": timeout_min, "name": schedule.get("NAME")})
            if truthy(schedule.get("RUN_ONCE")):
                auto_disable(sid, "one-time")
        _bg(go)

    try:
        tasks[sid] = _CronTask(schedule["CRON_EXPR"], schedule.get("TIMEZONE") or DEFAULT_TZ, fire)
        _ensure_ticker()
    except Exception as e:  # noqa: BLE001
        log.error("[dump-sched] failed to register schedule %s: %s", sid, e)


# ── Boot: reap this host's orphans, sweep staging, load + register ───────────────────────────
# Scheduled runs a restart cut off are started once more when the service is back. Every push to main
# restarts the production server: on 09-Dec five pushes killed ten scheduled dumps (10:45, 11:09,
# 12:52, 14:04, 15:44), and nothing ran them again until the next day. Only SCHEDULED runs that
# started within RESTART_RETRY_MAX_AGE_MIN, and never a run that was itself such a retry, so two
# restarts in a row cannot loop. RESTART_RETRY=0 turns it off.
RESTART_RETRY = not re.match(r"^(0|false|no|off)$", trim(os.getenv("DUMP_RESTART_RETRY") or "1"), re.I)
RESTART_RETRY_MAX_AGE_MIN = int(os.getenv("DUMP_RESTART_RETRY_MAX_AGE_MIN") or "360")
RESTART_RETRY_DELAY_S = int(os.getenv("DUMP_RESTART_RETRY_DELAY_S") or "90")
RESTART_RETRY_BY = "auto: re-run after service restart"
_reaped: list = []


def reap_orphan_runs():
    try:
        def tx_fn(tx):
            rows = tx.query(f"""SELECT ID, SCHEDULE_ID, TRIGGER_TYPE, TRIGGERED_BY,
                   DATEDIFF(MINUTE, STARTED_AT, CURRENT_TIMESTAMP()) AS AGE_MIN FROM {D.T['RUN']}
         WHERE STATUS IN ('RUNNING','QUEUED') AND (HOST_NAME = @host OR HOST_NAME IS NULL)
           AND SCHEDULE_ID IN (SELECT ID FROM {D.T['SCHEDULE']} WHERE {owned_kind_sql()})""", {"host": INSTANCE})
            ids = [int(r["ID"]) for r in rows]
            if not ids:
                return 0
            _reaped[:] = [dict(r) for r in rows]
            lst = ", ".join(str(i) for i in ids)
            tx.exec(f"""UPDATE {D.T['RUN']}
          SET STATUS='FAILED', COMPLETED_AT=CURRENT_TIMESTAMP(),
              ERROR_MSG='Interrupted by service restart on ' || @host
        WHERE ID IN ({lst})""", {"host": INSTANCE})
            tx.exec(f"UPDATE {D.T['SCHEDULE']} SET LAST_STATUS='FAILED' WHERE LAST_RUN_ID IN ({lst})")
            return len(ids)
        n = D.transaction(tx_fn)
        if n > 0:
            log.info("[dump-sched] reaped %s interrupted run(s) for %s", n, INSTANCE)
    except Exception as e:  # noqa: BLE001
        log.warning("[dump-sched] reap orphans: %s", e)
    try:
        n = D.exec(f"DELETE FROM {D.T['RUN']} WHERE STARTED_AT < DATEADD(DAY, -90, CURRENT_TIMESTAMP())")
        if n > 0:
            log.info("[dump-sched] pruned %s run(s) older than 90 days", n)
    except Exception as e:  # noqa: BLE001
        log.warning("[dump-sched] prune runs: %s", e)
    try:
        D.exec(f"DELETE FROM {D.T['MAIL']} WHERE CREATED_AT < DATEADD(DAY, -90, CURRENT_TIMESTAMP())")
    except Exception as e:  # noqa: BLE001
        log.warning("[dump-sched] prune mail log: %s", e)


def close_stale_runs() -> int:
    """Close RUNNING/QUEUED runs whose heartbeat stopped STALE_CLOSE_MIN ago, on any host.

    reap_orphan_runs only runs at boot, and only for this host, so a server that hung without
    restarting left its run RUNNING for ever ("no heartbeat"), until somebody pressed Stop on another
    server. A live owner whose heartbeat comes back reads the FAILED row and abandons the job.

    The first query is the cheap gate (28-Dec-2026): plain text with no CURRENT_TIMESTAMP, so while the run
    table is unchanged Snowflake answers it from its result cache without a warehouse. The full check can
    never be cached; run every 2 minutes with nothing open it woke AKS_WH_XS ~30 times an hour, each billed
    a full minute (~9 credits a day). Keep time functions and parameters out of the gate."""
    if not D.query(f"SELECT ID FROM {D.T['RUN']} WHERE STATUS IN ('RUNNING','QUEUED') LIMIT 1"):
        return 0
    stale = D.query(f"""SELECT r.ID, r.SCHEDULE_ID, r.TRIGGER_TYPE, r.HOST_NAME, r.ORIGIN_HOST, r.TRIGGERED_BY,
                 DATEDIFF(MINUTE, r.HEARTBEAT_AT, CURRENT_TIMESTAMP()) AS AGE_MIN, s.NAME, {kind_sql('s.')}
            FROM {D.T['RUN']} r JOIN {D.T['SCHEDULE']} s ON s.ID = r.SCHEDULE_ID
           WHERE r.STATUS IN ('RUNNING','QUEUED')
             AND r.HEARTBEAT_AT < DATEADD(MINUTE, -{STALE_CLOSE_MIN}, CURRENT_TIMESTAMP())
             AND {owned_kind_sql('s.VIEW_KIND')}""")
    n = 0
    for r in stale:
        host = r.get("HOST_NAME") or "?"
        why = (f"No heartbeat from {host} for {r.get('AGE_MIN')} min - closed by {INSTANCE}. "
               f"The server stopped answering for this run (a hung Snowflake call or a stuck job); "
               f"run it again")
        if not D.exec(f"""UPDATE {D.T['RUN']}
                 SET STATUS='FAILED', COMPLETED_AT=CURRENT_TIMESTAMP(), ERROR_MSG=@err,
                     DURATION_MS=DATEDIFF(MILLISECOND, STARTED_AT, CURRENT_TIMESTAMP())
               WHERE ID=@id AND STATUS IN ('RUNNING','QUEUED')
                 AND HEARTBEAT_AT < DATEADD(MINUTE, -{STALE_CLOSE_MIN}, CURRENT_TIMESTAMP())""",
                      {"id": r["ID"], "err": why}):
            continue                          # it beat again, or another server closed it first
        n += 1
        D.exec(f"UPDATE {D.T['SCHEDULE']} SET LAST_STATUS='FAILED' WHERE ID=@sid AND LAST_RUN_ID=@rid",
               {"sid": r["SCHEDULE_ID"], "rid": r["ID"]})
        log.warning("[dump-sched] closed run %s (%s): %s", r["ID"], r.get("NAME"), why)
        _bg(notify_failure, scheduleId=r["SCHEDULE_ID"], runId=r["ID"], label=r.get("NAME") or f"schedule {r['SCHEDULE_ID']}",
            viewKind=r.get("VIEW_KIND"), trigger=r.get("TRIGGER_TYPE"), user=r.get("TRIGGERED_BY"),
            origin=r.get("ORIGIN_HOST"), why=why)
    return n


def _stale_sweeper():
    while True:
        time.sleep(SWEEP_S * (0.75 + random.random() / 2))   # spread the servers' sweeps apart
        try:
            _bounded("stale-run sweep", close_stale_runs, deadline_s=SWEEP_S)
        except Exception as e:  # noqa: BLE001
            log.warning("[dump-sched] stale-run sweep: %s", (str(e) or type(e).__name__).split("\n")[0])
        try:
            sync_schedules()
        except Exception as e:  # noqa: BLE001
            log.warning("[dump-sched] schedule sync: %s", (str(e) or type(e).__name__).split("\n")[0])


_sweeper_started = False


def start_stale_sweeper():
    global _sweeper_started
    if _sweeper_started:
        return
    _sweeper_started = True
    threading.Thread(target=_stale_sweeper, name="dump-stale-sweep", daemon=True).start()


def sweep_stale_staging():
    unload = os.getenv("DUMP_UNLOAD_DIR")
    tmp = tempfile.gettempdir()
    for base in (unload or os.path.join(tmp, "sf_gandola_unload"),
                 os.path.join(unload, "monthly") if unload else os.path.join(tmp, "sf_monthly_unload")):
        _sweep_root(base)


def _dir_size(p) -> int:
    total = 0
    try:
        for ent in os.scandir(p):
            try:
                total += _dir_size(ent.path) if ent.is_dir(follow_symlinks=False) else ent.stat().st_size
            except OSError:
                pass
    except OSError:
        pass
    return total


def _sweep_root(base):
    try:
        if not os.path.exists(base):
            return
        n = size = 0
        for ent in os.scandir(base):
            if not ent.is_dir() or not ent.name.startswith("dump_"):
                continue
            try:
                size += _dir_size(ent.path)
                shutil.rmtree(ent.path, ignore_errors=True)
                n += 1
            except OSError:
                pass
        if n > 0:
            log.info("[dump-sched] swept %s orphaned staging dir(s) (%.1f GB) from %s", n, size / 1e9, base)
    except Exception as e:  # noqa: BLE001
        log.warning("[dump-sched] sweep staging (%s): %s", base, e)


def interrupted_to_retry(reaped, schedules) -> list:
    """The schedules whose reaped run should start again: SCHEDULED, recent, not a retry, still
    enabled and running on this host. One entry per schedule."""
    by_id = {js_str(s.get("ID")): s for s in schedules}
    out, seen = [], set()
    for r in reaped:
        sid = js_str(r.get("SCHEDULE_ID"))
        s = by_id.get(sid)
        if (not s or sid in seen or js_str(r.get("TRIGGER_TYPE")).upper() != "SCHEDULED"
                or js_str(r.get("TRIGGERED_BY") or "") == RESTART_RETRY_BY
                or (to_number(r.get("AGE_MIN")) or 0) > RESTART_RETRY_MAX_AGE_MIN
                or not truthy(s.get("ENABLED")) or not runs_here(s) or not owns_view_kind(s.get("VIEW_KIND"))):
            continue
        seen.add(sid)
        out.append(s)
    return out


def retry_interrupted(schedules):
    """Start once more, after RESTART_RETRY_DELAY_S, the scheduled runs this boot reaped."""
    if not RESTART_RETRY or not _reaped:
        return
    todo = interrupted_to_retry(_reaped, schedules)
    _reaped.clear()
    if not todo:
        return

    def go():
        for s in todo:
            config = None
            try:
                config = json.loads(s["CONFIG_JSON"]) if s.get("CONFIG_JSON") else None
            except ValueError:
                pass
            log.info("[dump-sched] %s: re-running the scheduled dump a restart interrupted", s.get("NAME"))
            _bg(run_schedule, s["ID"], {"trigger": "SCHEDULED", "viewKind": s.get("VIEW_KIND"), "config": config,
                                        "timeoutMin": s.get("TIMEOUT_MIN") or None, "name": s.get("NAME"),
                                        "user": RESTART_RETRY_BY})
    t = threading.Timer(RESTART_RETRY_DELAY_S, go)
    t.daemon = True
    t.start()
    log.info("[dump-sched] %s interrupted scheduled run(s) will re-run in %ss: %s", len(todo),
             RESTART_RETRY_DELAY_S, ", ".join(js_str(s.get("NAME")) for s in todo))


def _enabled_rows():
    return D.query(f"""SELECT ID, NAME, {kind_sql()}, CRON_EXPR, TIMEZONE, ENABLED, CONFIG_JSON, START_AT, END_AT, RUN_ONCE, TIMEOUT_MIN, RUN_HOST
     FROM {D.T['SCHEDULE']} WHERE ENABLED = TRUE""")


def sync_schedules() -> int:
    """Pick up schedules saved, switched or deleted on ANOTHER server (16-Dec-2026).

    Crons are registered at boot and by the server that saves them. A job pinned to DataCenter but saved
    on a PC's copy of the app was therefore stored, shown as on, and never fired until DataCenter next
    restarted. Runs with the stale-run sweep (about every 2 min), only where crons are on."""
    before = list(_seen)               # taken first: a schedule saved here during the read is not "gone"
    rows = _bounded("schedule sync", _enabled_rows)
    live = {r["ID"] for r in rows}
    changed = [r for r in rows if _seen.get(r["ID"]) != _sig(r)]
    gone = [i for i in before if i not in live and i in tasks]
    for r in changed:
        register(r)
    for i in gone:
        unregister(i)
    if changed or gone:
        log.info("[dump-sched] picked up %s changed and %s removed schedule(s) from another server", len(changed), len(gone))
    return len(changed) + len(gone)


def init_dump_scheduler():
    """initDumpScheduler. Crons off (DUMP_SCHEDULER_ENABLED=0, dev): another instance (production) owns
    these schedules, so its runs and staging are left alone - reaping here could kill a dump it is writing now."""
    if SCHEDULER_ENABLED:
        reap_orphan_runs()
        sweep_stale_staging()
        sf_busy.install()
        start_stale_sweeper()
    rows = _enabled_rows()
    for s in rows:
        register(s)
    if SCHEDULER_ENABLED:
        retry_interrupted(rows)
    log.info("[dump-sched] %s app: %s of %s enabled schedule(s) registered as host \"%s\"%s", APP_MODULE,
             len(tasks), len(rows), INSTANCE,
             "" if SCHEDULER_ENABLED else " (DUMP_SCHEDULER_ENABLED=0 - crons off, Run now still works)")


def owns_run(row) -> bool:
    return not (row or {}).get("HOST_NAME") or row.get("HOST_NAME") == INSTANCE
