"""Dates and output folder for the purchase exports, from the refresh date.

RDC_TODAY   refresh date (YYYY-MM-DD); the exports' SQL itself reads CURRENT_DATE()
RDC_OUT     folder the CSVs are written to

CUR        the running month (YYYYMM); MONTHS = it and the 11 after (the plan vs PO pivot)
FY_FROM    1 Apr of the running FY; PREV_FY_FROM a year earlier; FY_LAST_M = 1 Mar closing the running FY
LAST6_FROM first of the 6 closed months before the running one (YYYY-MM)
"""
import os
from datetime import date

T = date.fromisoformat(os.environ.get('RDC_TODAY') or date.today().isoformat())
OUT = os.environ.get('RDC_OUT') or os.path.join(os.path.dirname(os.path.abspath(__file__)), 'out')
os.makedirs(OUT, exist_ok=True)


def _add(y, m, n):
    k = y * 12 + m - 1 + n
    return k // 12, k % 12 + 1


CUR = f'{T.year}{T.month:02d}'
MONTHS = ['%d%02d' % _add(T.year, T.month, i) for i in range(12)]
_fy = T.year if T.month >= 4 else T.year - 1
FY_FROM = f'{_fy}-04-01'
PREV_FY_FROM = f'{_fy - 1}-04-01'
FY_LAST_M = f'{_fy + 1}-03-01'
LAST6_FROM = '%d-%02d' % _add(T.year, T.month, -6)
