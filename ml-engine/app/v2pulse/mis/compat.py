"""The few V2Pulse platform pieces its MIS explorers lean on, mapped onto this app.

The explorer files next to this one (engine.py, pln.py, alc.py, xl_format.py) are V2Pulse's own
(pulse/modules/mis_explorer_engine.py, mis_pln_explorers.py, mis_alc_explorers.py, mis_xl_format.py,
V2Pulse commit 78d1658, 08-Dec-2026) with only their imports pointed here. They need:

  Ctx / require(perm)   V2Pulse's request context and permission check -> this app's login and the
                        v2pulse:* permissions:  mis.view / mis.export -> v2pulse:view,
                        mis.admin -> nobody (see ADMIN_WRITES below)
  sf_connect()          V2Pulse's Snowflake connection -> this app's own pool settings (sfdb.connect),
                        same account and the same V2RETAIL.PULSE views V2Pulse reads
  IST, NOW_IST, ExportReq, _cached, _num   small helpers from V2Pulse's mis_var_explorer.py (copied)

ADMIN_WRITES: the explorers' column sets / names / layouts live in V2Pulse's own Snowflake tables
(V2RETAIL.PULSE.PLN_X_CFG_*, ALC_X_CFG_*), shared with V2Pulse. This app READS them (so the grids look
exactly as in V2Pulse) and never writes them, and never runs a Rebuild: that stays V2Pulse's job.
V2PULSE_MIS_ADMIN_WRITES=true would hand both to v2pulse:admin - leave it off unless V2Pulse is retired.
"""
import collections
import os
import threading
from dataclasses import dataclass, field
from datetime import timedelta, timezone

from fastapi import Depends, HTTPException
from pydantic import BaseModel

from ...api.security import require_auth
from ... import sfdb

ADMIN_WRITES = os.getenv("V2PULSE_MIS_ADMIN_WRITES", "false").strip().lower() in ("1", "true", "yes", "on")
_MAP = {"mis.view": "v2pulse:view", "mis.export": "v2pulse:view", "mis.admin": "v2pulse:admin"}


@dataclass
class Ctx:
    user_id: str
    emp_code: str
    display_name: str
    permissions: set = field(default_factory=set)

    def can(self, perm: str) -> bool:
        if perm == "mis.admin" and not ADMIN_WRITES:
            return False
        p = _MAP.get(perm, perm)
        return p in self.permissions


def ctx_of(user: dict) -> Ctx:
    name = str(user.get("username") or user.get("email") or user.get("id"))
    # "MIS:" keeps this app's logins apart from V2Pulse employee codes in shared preset lists
    return Ctx(user_id=str(user.get("id")), emp_code="MIS:" + name,
               display_name=str(user.get("full_name") or user.get("name") or name),
               permissions=set(user.get("permissions") or []))


def require(*perms: str):
    """Dependency: signed in to this app and holding the v2pulse permission behind any of `perms`."""
    def dep(user: dict = Depends(require_auth)) -> Ctx:
        ctx = ctx_of(user)
        if not any(ctx.can(p) for p in perms):
            raise HTTPException(403, "You do not have access to this.")
        return ctx
    return dep


def sf_connect(profile="mis", warehouse="read", tag=None):
    """A Snowflake connection for the explorers (V2Pulse: data.snowflake.connect). 'compute' asks for the
    bigger warehouse (V2PULSE_SF_COMPUTE_WAREHOUSE, else the module's warehouse)."""
    wh = (os.getenv("V2PULSE_SF_COMPUTE_WAREHOUSE") if warehouse == "compute" else None) \
        or os.getenv("V2PULSE_SF_WAREHOUSE") or sfdb.READ_WH
    return sfdb.connect(warehouse=wh)


# ── from V2Pulse pulse/modules/mis_var_explorer.py ──────────────────────────────────────────────────
IST = timezone(timedelta(hours=5, minutes=30))
NOW_IST = "CONVERT_TIMEZONE('Asia/Kolkata', CURRENT_TIMESTAMP())::TIMESTAMP_NTZ"

_CACHE: "collections.OrderedDict[str, dict]" = collections.OrderedDict()
_CACHE_MAX = 3000
_cache_lock = threading.Lock()


def _cached(key, fn):
    with _cache_lock:
        if key in _CACHE:
            _CACHE.move_to_end(key)
            return _CACHE[key]
    val = fn()
    with _cache_lock:
        _CACHE[key] = val
        while len(_CACHE) > _CACHE_MAX:
            _CACHE.popitem(last=False)
    return val


def clear_cache():
    with _cache_lock:
        _CACHE.clear()


def _num(v):
    if v is None:
        return None
    try:
        f = float(v)
        return int(f) if f.is_integer() else round(f, 2)
    except (TypeError, ValueError):
        return v


class ExportReq(BaseModel):
    title: str = "Variant Explorer"
    subtitle: str = ""
    columns: list[dict]            # [{key, label, fmt}] - the first column is the tree label
    rows: list[dict]               # [{depth, label, values: {key: v}}] - as shown, in order


# The viewers' own presets (V2Pulse kept them in <config table>_VIEWS inside V2RETAIL.PULSE): one row per
# explorer x login, created by deploy/snowflake/v2pulse_migrate.sql.
_SCHEMA = os.getenv("V2PULSE_SF_SCHEMA") or "V2RETAIL.APP_PREFS"
VIEWS_TABLE = f"{_SCHEMA}.V2PULSE_EXPLORER_VIEWS"
