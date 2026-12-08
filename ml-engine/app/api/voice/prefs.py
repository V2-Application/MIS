"""Each caller's voice, kept per user (08-Dec-2026): the voice they picked last is theirs on any device.

One row per user in V2RETAIL.BRONZE.MIS_VOICE_PREF (made on first use, like the chat's MIS_CEO_CHAT_CONV).
Read once per user and then served from memory; written when the caller picks a voice. A Snowflake hiccup
only costs the memory: the call goes on with the voice it has.
"""
from __future__ import annotations

import asyncio
import logging

log = logging.getLogger(__name__)
TABLE = "V2RETAIL.BRONZE.MIS_VOICE_PREF"

_cache: dict[str, str | None] = {}   # user -> voice id (None: has never picked)
_table: asyncio.Future | None = None


async def _q(sql: str, params: dict | None = None):
    from ... import sfdb
    return await asyncio.to_thread(sfdb.query, sql, params)


async def _ensure() -> None:
    global _table
    if _table is None:
        _table = asyncio.ensure_future(_q(f"""CREATE TABLE IF NOT EXISTS {TABLE} (
            USER_NAME VARCHAR, VOICE VARCHAR, UPDATED_AT TIMESTAMP_TZ)
          COMMENT = 'Ask Voice Call: the voice each user picked last (ml-engine/app/api/voice/prefs.py).'"""))
    t = _table
    try:
        await asyncio.shield(t)
    except Exception:
        if _table is t:
            _table = None
        raise


def cached(user: str) -> tuple[bool, str | None]:
    """(known, voice) from memory only - never waits."""
    return (user in _cache, _cache.get(user))


async def load(user: str) -> str | None:
    if user in _cache:
        return _cache[user]
    try:
        await _ensure()
        rows = await _q(f"SELECT VOICE FROM {TABLE} WHERE USER_NAME = @u ORDER BY UPDATED_AT DESC LIMIT 1", {"u": user})
        v = rows[0]["VOICE"] if rows else None
    except Exception as e:  # noqa: BLE001
        log.warning("voice pref load failed: %s", e)
        return None   # not cached: the next call tries again
    _cache[user] = v or None
    return _cache[user]


async def save(user: str, voice: str) -> None:
    _cache[user] = voice
    try:
        await _ensure()
        await _q(f"""MERGE INTO {TABLE} t USING (SELECT @u AS USER_NAME, @v AS VOICE) s ON t.USER_NAME = s.USER_NAME
          WHEN MATCHED THEN UPDATE SET VOICE = s.VOICE, UPDATED_AT = CURRENT_TIMESTAMP()
          WHEN NOT MATCHED THEN INSERT (USER_NAME, VOICE, UPDATED_AT) VALUES (s.USER_NAME, s.VOICE, CURRENT_TIMESTAMP())""",
                 {"u": user, "v": voice})
    except Exception as e:  # noqa: BLE001
        log.warning("voice pref save failed: %s", e)
