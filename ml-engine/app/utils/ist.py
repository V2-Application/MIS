"""IST wall-clock stamps for plan rows.

Why this exists: the Snowflake session is pinned to Asia/Kolkata (see
``sfdb._connect_once``) and every date the engines compute is an Indian
calendar date, but the plan algorithms stamped ``CREATED_AT`` with
``datetime.utcnow()``. A run finishing 11:06 IST landed in the grid as
05:36 — 5h30m behind the run clock shown right above it on the same page,
which reads as "the plan is stale" rather than "the column is in UTC".

The value stays NAIVE on purpose. ``CREATED_AT`` is ``TIMESTAMP_NTZ`` and the
rows reach Snowflake through a staged COPY, so a tz-aware datetime would only
serialise an offset the column cannot hold. This returns the IST wall clock
with the tzinfo stripped — the same shape the columns already store, just in
the zone the rest of the page is in.

Do NOT swap this for ``datetime.now()``: that reads the host's timezone, which
is IST on the current boxes only by accident of where they are racked.
"""
from datetime import datetime, timedelta, timezone

IST = timezone(timedelta(hours=5, minutes=30))


def now_ist() -> datetime:
    """Current IST wall clock, naive — for TIMESTAMP_NTZ columns."""
    return datetime.now(IST).replace(tzinfo=None)
