"""Settings the /api routes need that, until the merge finishes, live only in mis-service/.env
(JWT_SECRET, APP_URL, SMTP_*, CC_ANTHROPIC_API_KEY ...).

ml-engine/.env is loaded first by app/main.py; this fills in what it lacks WITHOUT overriding
anything already set, so the engine's own Snowflake settings always win. Once Node is gone the
two files become one and this module only reads the merged file.
"""
import os
from pathlib import Path

from dotenv import load_dotenv

_ROOT = Path(__file__).resolve().parents[3]          # E:\AKASH\MIS_APPLICATION
_NODE_ENV = _ROOT / "mis-service" / ".env"
if _NODE_ENV.is_file():
    load_dotenv(_NODE_ENV, override=False)


def require(name: str) -> str:
    v = os.getenv(name)
    if not v:
        raise RuntimeError(f"{name} is not set (mis-service/.env or ml-engine/.env)")
    return v


JWT_SECRET = require("JWT_SECRET")
DATABASE = os.getenv("AKS_SF_DATABASE") or os.getenv("SNOWFLAKE_DATABASE") or os.getenv("SF_DATABASE") or "V2RETAIL"
AUTH_SCHEMA = os.getenv("AUTH_SF_SCHEMA") or f"{DATABASE}.APP_AUTH"
OPS_SCHEMA = os.getenv("DUMP_SF_SCHEMA") or f"{DATABASE}.APP_OPS"
PREFS_SCHEMA = os.getenv("PREFS_SF_SCHEMA") or f"{DATABASE}.APP_PREFS"
