"""Custom Report Builder - reports built in a wizard from catalogue datasets joined on key columns.

    model.py     the report model (JSON) and its static checks: every name against catalogue metadata
    compiler.py  model -> SQL (pure; values become escaped literals, names quoted identifiers)
    store.py     catalogue, key map, reports, versions, validations, audit (V2RETAIL.APP_OPS.CR_*)
    checks.py    live checks against Snowflake: compile, fan-out, match rate, scan size, preview
    publish.py   view V2RETAIL.REPORTING.V_CR_<NAME>; "as table" registers it in Report Snapshots

The SQL is generated on the server only; the page never sends SQL. Design: docs/CUSTOM_REPORT_BUILDER.md.
API: app/api/custom_reports.py (permission module custom_report).
"""
from ..report_snapshot import SnapError as CrError  # noqa: F401  - same {status, message} refusal as Report Snapshots
