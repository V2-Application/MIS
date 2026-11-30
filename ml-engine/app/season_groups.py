"""Season groups from AKS_SILVER.SLV_SEASON_GROUP (db-scripts/503).

The product master carries HW / MW, never a plain W, so a hardcoded ('W', 'PW')
silently skipped heavy and mid winter. Which codes are "seasonal" (winter +
pre-winter) and which get the revised-display cap now live in that table.

  seasonal()     IS_SEASONAL     HW, MW, W, PW as seeded
  disp_capped()  IS_DISP_CAPPED  seasonal + OC as seeded

Cached for 5 minutes, so an edit to the table lands without a restart. A failed
read raises: a season rule silently switched off is worse than a failed run.
"""
import threading
import time

from . import sfdb

_TTL = 300.0
_lock = threading.Lock()
_cache = {'at': 0.0, 'seasonal': frozenset(), 'disp_capped': frozenset()}


def _load():
    with _lock:
        if time.time() - _cache['at'] < _TTL:
            return _cache
        rows = sfdb.query(
            f"SELECT UPPER(TRIM(SSN)) AS SSN, IS_SEASONAL, IS_DISP_CAPPED "
            f"FROM {sfdb.SILVER}.SLV_SEASON_GROUP")
        rows = [r.as_dict() for r in rows]
        _cache['seasonal'] = frozenset(r['SSN'] for r in rows if r['IS_SEASONAL'])
        _cache['disp_capped'] = frozenset(r['SSN'] for r in rows if r['IS_DISP_CAPPED'])
        _cache['at'] = time.time()
        return _cache


def seasonal() -> frozenset:
    return _load()['seasonal']


def disp_capped() -> frozenset:
    return _load()['disp_capped']
