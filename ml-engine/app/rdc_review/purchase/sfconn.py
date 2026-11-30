"""Snowflake connection for the purchase exports: ml-engine's own (app.db, ml-engine/.env)."""
import os
import sys

_ML = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', '..'))
sys.path.insert(0, _ML)
from dotenv import load_dotenv  # noqa: E402

load_dotenv(os.path.join(_ML, '.env'))
from app.db import get_snowflake_connection  # noqa: E402


def conn():
    return get_snowflake_connection()
