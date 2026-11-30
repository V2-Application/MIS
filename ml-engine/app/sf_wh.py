"""Which Snowflake warehouse each kind of work runs on.

ONE place to answer "which warehouse?", so the choice is a workload decision rather than
whatever an env var happened to hold.

Set 2026-08-17: the Gandola / D-Weekly / D-Monthly side moved OFF `V2_WH` and onto the AKS
warehouse family, mirroring the split the AKASH SIR MODULE already used (app/sfdb.py:66-68).
`V2_WH` is deliberately NOT a fallback anywhere — an unset env var must never silently put a
multi-minute plan run on the same warehouse as a dropdown.

    READ_WH     interactive UI reads: grids, filters, dropdowns, counts, previews
    COMPUTE_WH  plan generation, saves, roll-ups, uploads, promotes
    UNLOAD_WH   dumps, exports, COPY INTO / GET

All three are Small by policy (see the warehouse COMMENTs in Snowflake and
project_sf_small_only_policy); the _XS / _L / _XL in the names is historical. So this split
buys workload ISOLATION and AKS_RM resource-monitor coverage, not more compute: an 8-minute
report dump no longer queues behind — or ahead of — someone opening a filter.

Env overrides accept the AKS names first so a deployment that already sets those keeps working:
    SF_READ_WAREHOUSE     / AKS_SF_WAREHOUSE
    SF_COMPUTE_WAREHOUSE  / AKS_SF_LOAD_WAREHOUSE
    SF_UNLOAD_WAREHOUSE   / AKS_SF_UNLOAD_WAREHOUSE
"""
import os

READ_WH = (os.getenv("SF_READ_WAREHOUSE")
           or os.getenv("AKS_SF_WAREHOUSE")
           or "AKS_WH_XS")

COMPUTE_WH = (os.getenv("SF_COMPUTE_WAREHOUSE")
              or os.getenv("AKS_SF_LOAD_WAREHOUSE")
              or "AKS_WH_L")

UNLOAD_WH = (os.getenv("SF_UNLOAD_WAREHOUSE")
             or os.getenv("AKS_SF_UNLOAD_WAREHOUSE")
             or "AKS_WH_XL")


def resolve(kind: str = "compute") -> str:
    """'read' | 'compute' | 'unload' -> warehouse name. Unknown kinds fall back to COMPUTE_WH,
    never to the account default and never to V2_WH."""
    return {"read": READ_WH, "compute": COMPUTE_WH, "unload": UNLOAD_WH}.get(
        (kind or "").lower(), COMPUTE_WH)
