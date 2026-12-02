"""The MIS web API (/api/*), moved here from the Node mis-service (merged and deleted 02-Dec-2026).

This process answers the browser on :3101 itself (app/frontdoor.py: headers, CORS, rate limits).
Every /api route verifies the caller's token (security.py).
"""
