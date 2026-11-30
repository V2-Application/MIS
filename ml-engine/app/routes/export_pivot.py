"""
Pivot export route — Phase 6
POST /export/pivot
Body: {
  source_table: str,              — e.g. 'PURCHASE_PLAN' or 'TRF_IN_PLAN'
  row_keys:     list[str],
  value_keys:   list[str],
  format:       'csv' | 'xlsx',
  filename:     str,
  filters:      dict             — column: value pairs for WHERE clause
  order_by:     str              — optional ORDER BY clause (safe list used)
}
Response: binary CSV or XLSX file

Port of planning-service/src/utils/pivotExport.js (buildPivotData + sendPivot*)
"""
import logging

from fastapi import APIRouter
from fastapi.responses import Response
from pydantic import BaseModel
from typing import Optional

from ..db import get_connection
from ..utils.pivot_export import build_pivot_data, build_pivot_csv, build_pivot_xlsx
from ..utils.helpers import san_str

logger = logging.getLogger(__name__)
router = APIRouter()

# Safe-list of allowed source tables to prevent SQL injection
_ALLOWED_TABLES = {
    'PURCHASE_PLAN',
    'TRF_IN_PLAN',
    'SUB_LEVEL_TRF_PLAN',
    'SUB_LEVEL_PP_PLAN',
    'SPACE_PLAN_RESULT',
    'SALE_PLAN_RESULT',
}

# Safe-list of allowed ORDER BY expressions
_ALLOWED_ORDER = {
    'FY_YEAR, FY_WEEK, RDC_CD, MAJ_CAT',
    'FY_YEAR, FY_WEEK, ST_CD, MAJ_CAT',
    'FY_YEAR, RDC_CD, MAJ_CAT, FY_WEEK',
    'FY_YEAR, ST_CD, MAJ_CAT, FY_WEEK',
    'FY_YEAR, ST_CD, MAJ_CAT, SUB_VALUE, FY_WEEK',
    'FY_YEAR, RDC_CD, MAJ_CAT, SUB_VALUE, FY_WEEK',
    'PLAN_DT, ST_CD, FL, DIV, SUB_DIV, MAJ_CAT',
    'FY_YEAR, CONFIG_ID, ST_CD, MAJ_CAT',
}


class PivotRequest(BaseModel):
    source_table: str
    row_keys: list[str]
    value_keys: list[str]
    format: Optional[str] = 'csv'
    filename: Optional[str] = None
    filters: Optional[dict] = {}
    order_by: Optional[str] = None
    select_cols: Optional[list[str]] = None  # override SELECT cols (default: row_keys + value_keys + FY_WEEK)


def _rows_to_dicts(cursor):
    cols = [col[0] for col in cursor.description]
    return [dict(zip(cols, row)) for row in cursor.fetchall()]


@router.post('/pivot')
def export_pivot(req: PivotRequest):
    # Validate source table
    table = req.source_table.upper().strip()
    if table not in _ALLOWED_TABLES:
        return Response(content=f"Invalid source_table: {req.source_table}", status_code=400)

    # Build WHERE clause from filters dict
    wheres = []
    for col, val in (req.filters or {}).items():
        if val is None or val == '':
            continue
        # Only allow alphanumeric + underscore column names
        if not col.replace('_', '').isalnum():
            continue
        # The planning pages send multi-select filters comma-joined
        # ("HA01,HB05", "2026,2027") — build an IN list, not col = 'a,b'.
        parts = [p.strip() for p in str(val).split(',') if p.strip()]
        if not parts:
            continue
        try:
            lits = [str(int(p)) for p in parts]   # all numeric
        except (ValueError, TypeError):
            lits = [f"'{san_str(p)}'" for p in parts]
        wheres.append(f"{col} = {lits[0]}" if len(lits) == 1 else f"{col} IN ({', '.join(lits)})")
    where_sql = ('WHERE ' + ' AND '.join(wheres)) if wheres else ''

    # ORDER BY
    order_by = req.order_by or ''
    if order_by and order_by not in _ALLOWED_ORDER:
        order_by = ''  # ignore unsafe order_by

    # SELECT columns: need row_keys + FY_WEEK + value_keys
    select_cols = req.select_cols or (req.row_keys + ['FY_WEEK'] + req.value_keys)
    # Deduplicate while preserving order
    seen = set()
    safe_cols = []
    for c in select_cols:
        if c not in seen and c.replace('_', '').isalnum():
            safe_cols.append(c)
            seen.add(c)
    select_sql = ', '.join(safe_cols) if safe_cols else '*'

    sql_query = f"""
        SELECT {select_sql}
        FROM dbo.{table} WITH (NOLOCK)
        {where_sql}
        {('ORDER BY ' + order_by) if order_by else ''}
    """

    conn = get_connection()
    cursor = conn.cursor()
    try:
        cursor.execute(sql_query)
        rows = _rows_to_dicts(cursor)
    finally:
        cursor.close()
        conn.close()

    if not rows:
        return Response(content='No data to export', status_code=404)

    pivot = build_pivot_data(rows, req.row_keys, req.value_keys)
    headers   = pivot['headers']
    pivot_rows = pivot['pivot_rows']

    fmt = (req.format or 'csv').lower()
    fname = req.filename or f"{table}_PIVOT"

    if fmt == 'xlsx':
        data = build_pivot_xlsx(headers, pivot_rows)
        content_type = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        if not fname.endswith('.xlsx'):
            fname += '.xlsx'
    else:
        data = build_pivot_csv(headers, pivot_rows)
        content_type = 'text/csv'
        if not fname.endswith('.csv'):
            fname += '.csv'

    logger.info(f"[export/pivot] {table} → {len(pivot_rows)} pivot rows, format={fmt}")
    return Response(
        content=data,
        media_type=content_type,
        headers={'Content-Disposition': f'attachment; filename="{fname}"'},
    )
