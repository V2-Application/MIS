"""Report Snapshots - registered dynamic reports (Snowflake VIEWs) copied once a day into static TABLEs.

    sqlguard.py  the SELECT-only check for a view definition and the identifier whitelist
    store.py     the registry, DDL history, audit and run-log tables (V2RETAIL.APP_OPS)
    engine.py    the batch: recreate view -> validate columns -> load -> purge, per report, in order

The web API is app/api/report_snapshots.py; the daily run is the Dump Scheduler kind `report_snapshot`.
Setup and how to add a report: docs/REPORT_SNAPSHOTS.md.
"""


class SnapError(Exception):
    """A refusal the user should read (bad input, not allowed, conflict). `status` is the HTTP code."""

    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message
