"""Each user's Ask preferences (08-Dec-2026): kept per user, so they follow the person to any device.

    voice   the Voice Call voice (an id from voice.config.voices())
    model   the model for typed questions (an id from ceo_chat.ask_models())

One row per user and preference in V2RETAIL.BRONZE.MIS_ASK_PREF (made on first use, like the chat's
MIS_CEO_CHAT_CONV). Read once per user and then served from memory; written when the user changes one.
A Snowflake hiccup only costs the memory: the call or question goes on with the default.
(The first version, 08-Dec morning, kept only the voice, in MIS_VOICE_PREF; it is no longer read.)
"""
from __future__ import annotations

import asyncio
import logging

log = logging.getLogger(__name__)
TABLE = "V2RETAIL.BRONZE.MIS_ASK_PREF"
KEYS = ("voice", "model")

_cache: dict[str, dict] = {}   # user -> {pref: value} (absent: not read yet)
_table: asyncio.Future | None = None


async def _q(sql: str, params: dict | None = None):
    from ... import sfdb
    return await asyncio.to_thread(sfdb.query, sql, params)


async def _ensure() -> None:
    global _table
    if _table is None:
        _table = asyncio.ensure_future(_q(f"""CREATE TABLE IF NOT EXISTS {TABLE} (
            USER_NAME VARCHAR, PREF VARCHAR, VALUE VARCHAR, UPDATED_AT TIMESTAMP_TZ)
          COMMENT = 'Ask: each user''s preferences - voice, model (ml-engine/app/api/voice/prefs.py).'"""))
    t = _table
    try:
        await asyncio.shield(t)
    except Exception:
        if _table is t:
            _table = None
        raise


def cached(user: str) -> dict | None:
    """The user's preferences from memory, or None when not read yet - never waits."""
    return _cache.get(user)


async def load(user: str) -> dict:
    if user in _cache:
        return _cache[user]
    try:
        await _ensure()
        rows = await _q(f"SELECT PREF, VALUE FROM {TABLE} WHERE USER_NAME = @u", {"u": user})
    except Exception as e:  # noqa: BLE001
        log.warning("ask prefs load failed: %s", e)
        return {}   # not cached: the next request tries again
    _cache[user] = {r["PREF"]: r["VALUE"] for r in rows if r["PREF"] in KEYS and r["VALUE"]}
    return _cache[user]


async def save(user: str, key: str, value: str) -> None:
    if key not in KEYS:
        raise ValueError(key)
    _cache.setdefault(user, {})[key] = value
    try:
        await _ensure()
        await _q(f"""MERGE INTO {TABLE} t USING (SELECT @u AS USER_NAME, @k AS PREF, @v AS VALUE) s
          ON t.USER_NAME = s.USER_NAME AND t.PREF = s.PREF
          WHEN MATCHED THEN UPDATE SET VALUE = s.VALUE, UPDATED_AT = CURRENT_TIMESTAMP()
          WHEN NOT MATCHED THEN INSERT (USER_NAME, PREF, VALUE, UPDATED_AT)
            VALUES (s.USER_NAME, s.PREF, s.VALUE, CURRENT_TIMESTAMP())""", {"u": user, "k": key, "v": value})
    except Exception as e:  # noqa: BLE001
        log.warning("ask prefs save failed: %s", e)
