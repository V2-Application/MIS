"""Read the monthly Transfer In / Purchase Plan tunable parameters.

AKS_OPS.MTF_ALGO_PARAMS holds at most one row of JSON, edited on the Algo Config
page (Planning > Transfer In & Purchase Plan > Monthly > Algo Config). Both
algorithms take the resulting dict as their ``params`` argument and fall back to
their own module defaults for anything absent, so this loader never needs to know
what a parameter means or what it should be — only how to fetch it.

FAILURE IS NOT FATAL, DELIBERATELY. A missing table, a permission problem or a
row of malformed JSON returns {} and the run proceeds on shipped defaults. The
alternative — a config read that can abort a 2.3M-row plan — trades a wrong
number for no plan at all, which is the worse of the two. The reason is logged
so a silently ignored config does not stay silent.

Read once per run by the route/worker, not per row.
"""
import json
import logging

from . import sfdb
from . import season_groups

logger = logging.getLogger(__name__)


def load_algo_params(conn=None):
    """The saved parameter set, with the season lists the page left unset taken
    from AKS_SILVER.SLV_SEASON_GROUP (IS_SEASONAL) instead of the code's
    hardcoded ('W', 'PW') — the product master carries HW / MW, never W."""
    params = _load_saved(conn)
    for key in SEASON_PARAM_KEYS:
        if not params.get(key):
            params[key] = sorted(season_groups.seasonal())
    return params


# Season-list parameters filled from the season-group table when unsaved.
# full_cover_seasons is NOT here since 2026-11-23: the Cover Sale rule is off
# until a planner sets it, so an unsaved list must stay empty.
SEASON_PARAM_KEYS = ('grt_winter_ssns',)


def _load_saved(conn=None):
    """The saved parameter set as a dict, or {} when there is nothing usable."""
    try:
        rows = sfdb.query(
            f"SELECT PARAMS_JSON FROM {sfdb.OPS}.MTF_ALGO_PARAMS "
            f"ORDER BY UPDATED_AT DESC NULLS LAST LIMIT 1",
            conn=conn,
        )
        if not rows:
            return {}
        raw = rows[0].get('PARAMS_JSON')
        if not raw:
            return {}
        params = json.loads(raw)
        if not isinstance(params, dict):
            logger.warning("[algo-params] ignored: JSON is %s, not an object", type(params).__name__)
            return {}
        return params
    except Exception as exc:                                  # noqa: BLE001
        logger.warning("[algo-params] falling back to defaults: %s", exc)
        return {}
