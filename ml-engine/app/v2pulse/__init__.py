"""V2Pulse module: the V2 workspace of V2Pulse (v2pulse.v2retail.com) inside this app.

Phase 1 (09-Dec-2026): the report library (folder trees), the dynamic (Power BI-style) reports and
the masters, with favourites, recent and a catalogue admin. Everything lives in this package and
answers under /api/v2pulse/*; nothing outside it changes behaviour.

    FEATURE_V2PULSE          ON by default since 09-Dec-2026 (owner's choice, so production needs no
                             .env change). FEATURE_V2PULSE=false in ml-engine/.env switches it off: the
                             router is then not mounted, every /api/v2pulse/* call is a 404 and the app
                             behaves exactly as before.
    V2PULSE_SF_SCHEMA        where the V2PULSE_* tables live (default <database>.APP_PREFS)
    V2PULSE_SF_WAREHOUSE     warehouse for report / master queries (default the app's read warehouse)
    V2PULSE_JOBS_ENABLED     daily master row-count refresh (jobs.py); off by default
    V2PULSE_EXTERNAL_BASE    where links to the rest of V2Pulse open (default https://v2pulse.v2retail.com)

Data: the catalogue (datasets, dynamic reports, masters, trees) is copied once from V2Pulse by
scripts/v2pulse_import.py; the numbers are read live from the same V2RETAIL.PULSE views V2Pulse reads.
"""
import os

_ON = ("1", "true", "yes", "on")


def enabled() -> bool:
    return os.getenv("FEATURE_V2PULSE", "true").strip().lower() in _ON


def jobs_enabled() -> bool:
    return os.getenv("V2PULSE_JOBS_ENABLED", "false").strip().lower() in _ON
