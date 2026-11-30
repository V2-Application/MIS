"""
Pivot export utility — Phase 6
Port of planning-service/src/utils/pivotExport.js
Column naming: W01_metric, W02_metric, ... (same as JS)
"""
import io


def build_pivot_data(rows: list[dict], row_keys: list[str], value_keys: list[str]) -> dict:
    """
    Port of JS buildPivotData.
    weeks = sorted unique FY_WEEK values
    week_cols = [f'W{w:02d}_{vk}' for w in weeks for vk in value_keys]
    Returns { headers: [...], pivot_rows: [...] }
    """
    weeks = sorted(set(r['FY_WEEK'] for r in rows if r.get('FY_WEEK') is not None))
    week_cols = []
    for w in weeks:
        w_label = f"W{str(w).zfill(2)}"
        for vk in value_keys:
            week_cols.append(f"{w_label}_{vk}")

    mapping = {}
    for row in rows:
        key = '|'.join(str(row.get(k, '') or '') for k in row_keys)
        if key not in mapping:
            entry = {}
            for k in row_keys:
                entry[k] = row.get(k, '') if row.get(k) is not None else ''
            for wc in week_cols:
                entry[wc] = 0
            mapping[key] = entry
        w_label = f"W{str(row['FY_WEEK']).zfill(2)}"
        for vk in value_keys:
            col = f"{w_label}_{vk}"
            if col in mapping[key]:
                mapping[key][col] = row.get(vk) if row.get(vk) is not None else 0

    headers = list(row_keys) + list(week_cols)
    pivot_rows = list(mapping.values())
    return {'headers': headers, 'pivot_rows': pivot_rows}


def build_pivot_csv(headers: list[str], pivot_rows: list[dict]) -> bytes:
    """Port of JS sendPivotCsv — returns CSV bytes."""
    def _cell(v) -> str:
        if v is None:
            return ''
        s = str(v)
        return f'"{s}"' if ',' in s else s

    lines = [','.join(headers)]
    for row in pivot_rows:
        lines.append(','.join(_cell(row.get(h)) for h in headers))
    return '\r\n'.join(lines).encode('utf-8')


def build_pivot_xlsx(headers: list[str], pivot_rows: list[dict]) -> bytes:
    """Port of JS sendPivotXlsx — returns XLSX bytes."""
    try:
        import openpyxl
        from openpyxl.utils import get_column_letter
    except ImportError:
        raise RuntimeError('openpyxl is required for XLSX export')

    wb = openpyxl.Workbook(write_only=True)
    ws = wb.create_sheet('Pivot')
    ws.append(headers)
    for row in pivot_rows:
        ws.append([row.get(h) for h in headers])

    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()
