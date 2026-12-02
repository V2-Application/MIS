"""Settings the /api routes need (JWT_SECRET, APP_URL, SMTP_*, CC_ANTHROPIC_API_KEY ...).

Everything lives in ml-engine/.env, loaded by app/main.py (mis-service/.env was merged into it
on 02-Dec-2026). If an old mis-service/.env is still on disk it only fills gaps, never overrides.
"""
import os
from pathlib import Path

from dotenv import load_dotenv

_ROOT = Path(__file__).resolve().parents[3]          # E:\AKASH\MIS_APPLICATION
load_dotenv(_ROOT / "ml-engine" / ".env", override=False)   # also when imported on its own
if (_ROOT / "mis-service" / ".env").is_file():                # a server not yet moved over: gaps only
    load_dotenv(_ROOT / "mis-service" / ".env", override=False)


def require(name: str) -> str:
    v = os.getenv(name)
    if not v:
        raise RuntimeError(f"{name} is not set (ml-engine/.env)")
    return v


JWT_SECRET = require("JWT_SECRET")
DATABASE = os.getenv("AKS_SF_DATABASE") or os.getenv("SNOWFLAKE_DATABASE") or os.getenv("SF_DATABASE") or "V2RETAIL"
AUTH_SCHEMA = os.getenv("AUTH_SF_SCHEMA") or f"{DATABASE}.APP_AUTH"
OPS_SCHEMA = os.getenv("DUMP_SF_SCHEMA") or f"{DATABASE}.APP_OPS"
PREFS_SCHEMA = os.getenv("PREFS_SF_SCHEMA") or f"{DATABASE}.APP_PREFS"
