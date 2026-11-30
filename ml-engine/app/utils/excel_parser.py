"""
Excel / CSV parser — Phase 5
Port of planning-service/src/utils/excelParser.js
Handles .xlsx, .xls, .xlsb, .csv
Returns { headers: [...], rows: [{col: val, ...}] }
"""
import os
import re
import math
import logging
from datetime import date, datetime

logger = logging.getLogger(__name__)

_MONTHS = {
    'jan': 1, 'feb': 2, 'mar': 3, 'apr': 4, 'may': 5, 'jun': 6,
    'jul': 7, 'aug': 8, 'sep': 9, 'oct': 10, 'nov': 11, 'dec': 12,
}

_XLSB_MONTH_NAMES = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC']


def normalize_date(val) -> str | None:
    """Port of upload.js normalizeDate — converts any date format to YYYY-MM-DD or None."""
    if val is None:
        return None
    # Python date/datetime objects — already parsed by openpyxl
    if isinstance(val, (date, datetime)):
        return val.strftime('%Y-%m-%d')
    s = str(val).strip()
    if not s:
        return None
    # Already YYYY-MM-DD
    if re.match(r'^\d{4}-\d{2}-\d{2}$', s):
        return s
    # ISO datetime 2024-01-15T18:30:00.000Z
    if re.match(r'^\d{4}-\d{2}-\d{2}T', s):
        return s[:10]
    # DD-MM-YYYY or DD/MM/YYYY
    m = re.match(r'^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$', s)
    if m:
        return f"{m.group(3)}-{m.group(2).zfill(2)}-{m.group(1).zfill(2)}"
    # DD-MM-YY
    m = re.match(r'^(\d{1,2})[-/](\d{1,2})[-/](\d{2})$', s)
    if m:
        year = f"19{m.group(3)}" if int(m.group(3)) >= 50 else f"20{m.group(3)}"
        return f"{year}-{m.group(2).zfill(2)}-{m.group(1).zfill(2)}"
    # 01-Apr-2024 or 01-APR-24
    m = re.match(r'^(\d{1,2})[-\s]([a-zA-Z]{3})[-\s](\d{2,4})$', s)
    if m:
        mo = _MONTHS.get(m.group(2).lower())
        if mo:
            yr = m.group(3)
            if len(yr) == 2:
                yr = f"19{yr}" if int(yr) >= 50 else f"20{yr}"
            return f"{yr}-{str(mo).zfill(2)}-{m.group(1).zfill(2)}"
    return None


def _excel_serial_to_date(serial):
    """Convert an Excel date serial number to a datetime, or None on failure.

    Excel's day 0 is 1899-12-30 (the offset absorbs Excel's fictional 1900 leap day), so a serial
    is simply that epoch plus `serial` days. Used for .xlsb month headers, which pyxlsb hands back
    as serials rather than date objects.
    """
    from datetime import timedelta
    try:
        return datetime(1899, 12, 30) + timedelta(days=float(serial))
    except (ValueError, OverflowError, TypeError):
        return None


def _cell_to_str(val) -> str:
    """Convert a cell value to string, formatting dates consistently."""
    if val is None:
        return ''
    if isinstance(val, (date, datetime)):
        return val.strftime('%Y-%m-%d')
    return str(val).strip()


def _csv_encoding_error(file_path: str, exc: UnicodeDecodeError) -> None:
    """Translate a byte offset into a human-readable row / column and raise ValueError."""
    with open(file_path, 'rb') as f:
        raw = f.read()
    bad_pos = exc.start
    chunk_before = raw[:bad_pos]
    row_num = chunk_before.count(b'\n') + 1          # 1-based; row 1 = header
    row_start = chunk_before.rfind(b'\n') + 1
    col_idx = chunk_before[row_start:].count(b',')   # rough (ignores quoted commas)
    try:
        header_line = raw[:raw.find(b'\n')].decode('latin-1')
        cols = [c.strip().strip('"') for c in header_line.split(',')]
        col_name = cols[col_idx] if col_idx < len(cols) else f"column {col_idx + 1}"
    except Exception:
        col_name = f"column {col_idx + 1}"
    data_row = row_num - 1   # subtract header row
    raise ValueError(
        f"Encoding error at data row {data_row}, {col_name!r} "
        f"(byte 0x{raw[bad_pos]:02x} at file position {bad_pos}). "
        f"Re-save the file as UTF-8 CSV from Excel (File → Save As → CSV UTF-8)."
    )


def parse_csv(file_path: str, max_rows: int | None = None) -> dict:
    import pandas as pd
    # Try encodings in order; latin-1 accepts all 256 byte values so it never raises
    # UnicodeDecodeError — it is the safe final fallback.
    last_err: UnicodeDecodeError | None = None
    for enc in ('utf-8-sig', 'utf-8', 'cp1252', 'latin-1'):
        try:
            df = pd.read_csv(file_path, dtype=str, keep_default_na=False, encoding=enc, nrows=max_rows)
            df.columns = [str(c).strip() for c in df.columns]
            return {'headers': list(df.columns), 'rows': df.to_dict(orient='records')}
        except UnicodeDecodeError as e:
            last_err = e
    # Should never reach here (latin-1 covers all bytes), but just in case:
    _csv_encoding_error(file_path, last_err)


def parse_xlsb(file_path: str, raw_values: bool = False, max_rows: int | None = None) -> dict:
    """
    Port of JS parseXlsb — handles Date objects in header cells (month columns).
    Uses pyxlsb via pandas.

    max_rows caps the number of DATA rows parsed (used by preview). Without it a large
    multi-hundred-MB workbook is loaded whole as Python objects, which can OOM-kill the
    worker; the caller (preview) only needs the first handful of rows.
    """
    import pandas as pd
    # Read raw to get headers from row 0. header=None means nrows counts from row 0, so read
    # one extra row for the header when a cap is requested.
    nrows = (max_rows + 1) if max_rows else None
    df_raw = pd.read_excel(file_path, engine='pyxlsb', header=None, dtype=object, nrows=nrows)
    if df_raw.empty:
        return {'headers': [], 'rows': []}

    # Build headers like JS does — dates become "MON-YYYY". pyxlsb returns date header cells as
    # Excel serial numbers (e.g. 46204), not date objects, so convert those too — mirrors the Node
    # parser's resolveMonthHeader (serial 1000-99999 → date) so the preview matches the real upload.
    raw_headers = list(df_raw.iloc[0])
    headers = []
    for h in raw_headers:
        if h is None:
            headers.append('')
        elif isinstance(h, (date, datetime)):
            headers.append(f"{_XLSB_MONTH_NAMES[h.month - 1]}-{h.year}")
        elif isinstance(h, (int, float)) and not isinstance(h, bool) and 1000 <= h <= 99999:
            d = _excel_serial_to_date(h)
            headers.append(f"{_XLSB_MONTH_NAMES[d.month - 1]}-{d.year}" if d else str(h).strip())
        else:
            headers.append(str(h).strip())

    rows = []
    for _, raw_row in df_raw.iloc[1:].iterrows():
        cells = list(raw_row)
        obj = {}
        has_value = False
        for c, key in enumerate(headers):
            if not key:
                continue
            val = cells[c] if c < len(cells) else None
            if isinstance(val, (date, datetime)):
                val = val.strftime('%Y-%m-%d')
            elif val is not None:
                val = val  # keep numeric types intact
            # pyxlsb yields NaN/inf floats for empty numeric cells. These are not JSON-serialisable
            # (Starlette renders responses with allow_nan=False → 500), so skip them like blanks.
            # `val != val` catches NaN (incl. numpy); the isfinite check also drops ±inf.
            if isinstance(val, float) and (val != val or not math.isfinite(val)):
                continue
            if val is not None and val != '':
                obj[key] = val
                has_value = True
        if has_value:
            rows.append(obj)
    return {'headers': headers, 'rows': rows}


def parse_excel(file_path: str, raw_values: bool = False, max_rows: int | None = None) -> dict:
    """Parse .xlsx or .xls using openpyxl (via pandas). max_rows caps DATA rows (preview)."""
    import pandas as pd
    # Use openpyxl for xlsx; xlrd for xls
    ext = os.path.splitext(file_path)[1].lower()
    engine = 'xlrd' if ext == '.xls' else 'openpyxl'
    df = pd.read_excel(file_path, engine=engine, dtype=object, keep_default_na=False, nrows=max_rows)
    df.columns = [str(c).strip() for c in df.columns]

    rows = []
    for _, row in df.iterrows():
        obj = {}
        has_value = False
        for col in df.columns:
            val = row[col]
            if isinstance(val, (date, datetime)):
                val = val.strftime('%Y-%m-%d')
            elif hasattr(val, 'item'):  # numpy scalar
                val = val.item()
            if val is not None and val != '' and val == val:  # skip NaN
                obj[col] = val
                has_value = True
        if has_value:
            rows.append(obj)
    return {'headers': list(df.columns), 'rows': rows}


def parse_uploaded_file(file_path: str, raw_values: bool = False, max_rows: int | None = None) -> dict:
    """Dispatch to the correct parser based on file extension.

    max_rows (optional) caps the number of data rows read — used by the preview endpoint so a
    23 MB multi-sheet .xlsb isn't loaded whole into memory (which OOM-kills the worker). None
    (the default) reads the entire file, as the real upload paths require.
    """
    ext = os.path.splitext(file_path)[1].lower()
    if ext == '.csv':
        return parse_csv(file_path, max_rows=max_rows)
    if ext == '.xlsb':
        return parse_xlsb(file_path, raw_values, max_rows=max_rows)
    return parse_excel(file_path, raw_values, max_rows=max_rows)
