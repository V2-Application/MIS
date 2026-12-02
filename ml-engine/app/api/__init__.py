"""The MIS web API (/api/*), being moved here from the Node mis-service (merge started 02-Dec-2026).

Until the merge is finished, mis-service stays the front door on :3101 and forwards each ported
prefix here (see PY_API_PREFIXES in mis-service/src/index.js). Every /api route in this package
re-verifies the caller's token itself: the forwarding is a convenience, not the security boundary.
"""
