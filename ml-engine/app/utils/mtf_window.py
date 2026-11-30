"""mtf_window.py — the slot window of the AKS monthly Transfer-In / Purchase plan.

Until db-scripts/443 the wide views (SLV_MTF_SALE_QTY, _REVISED_DISP_QTY_WIDE,
_STORE_COVER_DAYS, _GRT_CONTRIBUTION, _DEL_PEND) held twelve slots anchored on
JUNE (CM_0 = Jun .. CM_11 = May) and the algorithms indexed them with
(CAL_MONTH - 6) % 12. A calendar that does not start in June — Oct-26..Sep-27 —
fell off the end of that window: Jun-Sep 27 read as zero sale and planned zero.

Since 443 the window is anchored on the CALENDAR'S FIRST MONTH:

    slot s  =  the month  (MIN(MONTH_ID) of SLV_MTF_MONTH_CALENDAR)  +  s months

with WINDOW_SLOTS slots — the twelve calendar months plus LOOKAHEAD more, so
the last plan months still see CM+1..CM+3 (cover, MBQ, the purchase plan's
CM+3 sale). The views and every AKS reader below must agree on this; a reader
on the old June rule would silently plan zero sale, because NULL reads as 0.

The shared algorithm modules are also used by the SQL Server engine, which has
no such window. They take `window_start` as an OPTIONAL argument: None keeps the
June rule byte-for-byte, a YYYYMM switches to this one. Only AKS passes it.
"""

LOOKAHEAD = 3
WINDOW_SLOTS = 12 + LOOKAHEAD          # CM_0 .. CM_14
WINDOW_CM_NUMS = list(range(WINDOW_SLOTS))
WINDOW_CM_COLS = [f'CM_{n}' for n in WINDOW_CM_NUMS]


def month_index(month_id) -> int:
    """YYYYMM -> a running month number, so two of them subtract to months."""
    mid = int(month_id)
    return (mid // 100) * 12 + (mid % 100) - 1


def months_between(start_month_id, month_id) -> int:
    """Whole months from start to month (0 when equal, negative before)."""
    return month_index(month_id) - month_index(start_month_id)


def slot_of_date(window_start, d) -> int | None:
    """The window slot of a date / datetime (its month), or None."""
    if d is None or not hasattr(d, 'year'):
        return None
    return months_between(window_start, d.year * 100 + d.month)


def slot_cal_month(window_start, slot: int) -> int:
    """Calendar month (1..12) of a window slot."""
    return (month_index(window_start) + slot) % 12 + 1


def slot_june_index(window_start, slot: int) -> int:
    """The June-based month-of-year index (JUN=0 .. MAY=11) of a window slot.

    For data that is genuinely month-of-year — the Dynamic Grid's C0..C11 mix,
    which is a seasonal profile, not a dated series — so a slot can look up the
    profile of the month it falls in.
    """
    return (slot_cal_month(window_start, slot) - 6) % 12


def load_window_start(sfdb, slv: str, conn=None) -> int | None:
    """MIN(MONTH_ID) of the month calendar — slot 0 of every wide view."""
    row = sfdb.query_one(f"SELECT MIN(MONTH_ID) AS M FROM {slv}.SLV_MTF_MONTH_CALENDAR", conn=conn)
    return int(row['M']) if row and row.get('M') is not None else None
