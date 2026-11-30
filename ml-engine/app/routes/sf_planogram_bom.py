"""
Snowflake "Planogram Accessory BOM & MBQ" — read/compute API (mounted at /sf-planogram-bom).

Backed by the pure-Snowflake engine deployed in V2RETAIL.BRONZE (objects prefixed PLANOGRAM_):
  • compute      : CALL PLANOGRAM_SP_REFRESH_ALL(run_id)      -> snapshots ST/DC/CO for a run
  • grids (live) : PLANOGRAM_V_CO_BOM_SUMMARY  (per article -> PR)
                   PLANOGRAM_V_DC_BOM_SUMMARY  (per DC x article)
                   PLANOGRAM_V_ST_BOM_SUMMARY_FINAL (per store x accessory, override-aware)
                   PLANOGRAM_V_MODEL_DENSITY   (national model per-fixture recipe)
  • DQ           : PLANOGRAM_DQ_* exception views

Mirrors the sf_flr_revdiv.py route style (get_sf_connection, paged /result, CSV + xlsx export).
The connection default schema is BRONZE, so unqualified PLANOGRAM_* names resolve there.
"""
import csv
import io
import os
import tempfile
import logging
import datetime as _dt

from fastapi import APIRouter, HTTPException
from fastapi.responses import StreamingResponse, FileResponse
from pydantic import BaseModel
from typing import Optional
from starlette.background import BackgroundTask

from ..worker.auto_gandola_sf import get_sf_connection

logger = logging.getLogger(__name__)
router = APIRouter()

# whitelist: level -> (view, order-by, default filter)
_LEVELS = {
    "CO":    ("PLANOGRAM_V_CO_BOM_SUMMARY",       "ORDER BY PR DESC, ART_DESC"),
    "DC":    ("PLANOGRAM_V_DC_BOM_SUMMARY",       "ORDER BY TAG_DC, PR DESC"),
    "ST":    ("PLANOGRAM_V_ST_BOM_SUMMARY_FINAL", "ORDER BY ST_CD, ACC_NAME"),
    "MODEL": ("PLANOGRAM_V_MODEL_DENSITY",        "ORDER BY COMBI"),
}
_DQ = {
    "UNMATCHED_CATEGORY": "PLANOGRAM_DQ_UNMATCHED_CATEGORY",
    "MISSING_ARTICLE":    "PLANOGRAM_DQ_MISSING_ARTICLE",
    "ARTICLE_NO_CODE":    "PLANOGRAM_DQ_ARTICLE_NO_CODE",
    "DUP_MODEL_COMBI":    "PLANOGRAM_DQ_DUP_MODEL_COMBI",
    "HANGER_NOT_FLAGGED": "PLANOGRAM_DQ_HANGER_NOT_FLAGGED",
}


def _cleanup_bg(path):
    import os
    def _rm():
        try:
            os.unlink(path)
        except Exception:
            pass
    return BackgroundTask(_rm)


def _view_for(level):
    lv = (level or "CO").upper()
    if lv in _LEVELS:
        return _LEVELS[lv]
    if lv in _DQ:
        return (_DQ[lv], "")
    raise HTTPException(400, f"unknown level '{level}'")


def _core_sql(level, pr_only=False):
    view, order = _view_for(level)
    where = ""
    if pr_only and level and level.upper() in ("CO", "DC"):
        where = "WHERE PR > 0"
    return f"SELECT * FROM {view} {where}".strip(), order


class ResultReq(BaseModel):
    level: Optional[str] = "CO"
    page: Optional[int] = 1
    limit: Optional[int] = 2000
    pr_only: Optional[bool] = False


class ExportReq(BaseModel):
    level: Optional[str] = "CO"
    pr_only: Optional[bool] = False
    split: Optional[bool] = False   # template export: True -> one .xlsx per sheet, zipped
    sheet: Optional[str] = None     # template export: a single sheet name -> just that sheet's .xlsx


class RefreshReq(BaseModel):
    run_id: Optional[str] = None


# ── routes ──────────────────────────────────────────────────────────────────────
@router.get("/params")
def params():
    """Levels available to view + the DQ exception views."""
    return {"levels": list(_LEVELS.keys()), "dq": list(_DQ.keys())}


@router.post("/run")
def run(req: RefreshReq):
    """Run the engine: snapshot ST/DC/CO for a run id (Excel-style recompute for all stores)."""
    run_id = req.run_id or ("RUN_" + _dt.datetime.now().strftime("%Y%m%d%H%M%S"))
    conn = get_sf_connection()
    try:
        cur = conn.cursor()
        cur.execute("CALL PLANOGRAM_SP_REFRESH_ALL(%s)", (run_id,))
        row = cur.fetchone()
        msg = row[0] if row else None
    except Exception as e:
        raise HTTPException(502, f"planogram refresh failed: {e}")
    finally:
        conn.close()
    return {"ok": True, "run_id": run_id, "message": msg}


@router.post("/result")
def result(req: ResultReq):
    limit = max(1, min(int(req.limit or 2000), 5000))
    page = max(1, int(req.page or 1))
    offset = (page - 1) * limit
    core, order = _core_sql(req.level, req.pr_only)
    conn = get_sf_connection()
    try:
        cur = conn.cursor()
        cur.execute(f"{core} {order} LIMIT {limit} OFFSET {offset}")
        cols = [c[0] for c in cur.description]
        rows = [list(r) for r in cur.fetchall()]
        total = cur.execute(f"SELECT COUNT(*) FROM ({core}) t").fetchone()[0]
    except Exception as e:
        raise HTTPException(502, f"planogram result failed: {e}")
    finally:
        conn.close()
    return {"columns": cols, "rows": rows, "total": total, "page": page, "shown": len(rows)}


def _stream_csv(sql):
    def _gen():
        conn = get_sf_connection()
        try:
            cur = conn.cursor()
            cur.execute(sql)
            cols = [c[0] for c in cur.description]
            buf = io.StringIO(); w = csv.writer(buf)
            w.writerow(cols); yield buf.getvalue(); buf.seek(0); buf.truncate(0)
            while True:
                batch = cur.fetchmany(2000)
                if not batch:
                    break
                for r in batch:
                    w.writerow(["" if v is None else v for v in r])
                yield buf.getvalue(); buf.seek(0); buf.truncate(0)
        finally:
            conn.close()
    return _gen


@router.post("/result-export")
def result_export(req: ExportReq):
    core, order = _core_sql(req.level, req.pr_only)
    fn = f"planogram_bom_{(req.level or 'CO').lower()}.csv"
    return StreamingResponse(_stream_csv(f"{core} {order}")(), media_type="text/csv",
                             headers={"Content-Disposition": f'attachment; filename="{fn}"'})


def _style_header(ws, ncols):
    from openpyxl.styles import Font, PatternFill, Alignment
    fill = PatternFill("solid", fgColor="1F3864")
    for c in range(1, ncols + 1):
        cell = ws.cell(row=1, column=c)
        cell.fill = fill
        cell.font = Font(bold=True, color="FFFFFF", size=10)
        cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
    ws.freeze_panes = "A2"
    ws.sheet_view.showGridLines = False


# EXACT template = the real workbook's 5 sheets (merged banded headers/spacing preserved). Each sheet's
# data is populated POSITIONALLY from a PLANOGRAM_EXPORT_EX_* view (columns C000..CNNN in Excel order),
# written starting at the sheet's first data row.  (sheet, view, data_start_row, order-by)
_EXACT_TEMPLATE = os.path.join(os.path.dirname(__file__), "..", "templates", "planogram_EXACT_template.xlsx")
# 5th element = 1-based columns to render as hyperlinks (HL_OLD/HL_NEW on the National Model = cols 9,10)
_EXACT_SHEETS = [
    ("03-NATIONAL-MODEL",   "PLANOGRAM_EXPORT_EX_03",   9,  "C000,C001,C003", (9, 10)),
    ("04-ST BOM",           "PLANOGRAM_EXPORT_EX_04",   10, "C001,C010",      ()),
    ("05-ST BOM-SUMMARY",   "PLANOGRAM_EXPORT_EX_05",   6,  "C000",           ()),
    ("06-DC-BOM SUMMARY ",  "PLANOGRAM_EXPORT_EX_06DC", 6,  "C001",           ()),
    ("06-CO-BOM SUMMARY",   "PLANOGRAM_EXPORT_EX_06CO", 6,  "C013 DESC",      ()),
]


def _is_link(v):
    if not isinstance(v, str):
        return False
    s = v.strip()
    return s.startswith(("http://", "https://", "\\\\", "//", "file:")) or ("\\" in s) or ("/" in s and "." in s)


def _fill_sheet(cur, ws, view, ds, order, link_cols=()):
    from openpyxl.styles import Font
    linkfont = Font(color="0563C1", underline="single")
    cur.execute(f"SELECT * FROM {view} ORDER BY {order}")
    rows = cur.fetchall()
    if ws.max_row >= ds:
        ws.delete_rows(ds, ws.max_row - ds + 1)
    for i, r in enumerate(rows):
        for j, v in enumerate(r):
            if v is None:
                continue
            col = j + 1
            cell = ws.cell(row=ds + i, column=col)
            if col in link_cols and _is_link(v):   # HL: clickable hyperlink, display "HL"
                cell.value = "HL"
                cell.hyperlink = str(v)
                cell.font = linkfont
            else:
                cell.value = v


@router.post("/template-xlsx")
def template_xlsx(req: ExportReq):
    """Exact-format template populated from the engine.
       split=False -> one workbook with all 5 sheets; split=True -> a .zip with one .xlsx per sheet."""
    from openpyxl import load_workbook
    if not os.path.exists(_EXACT_TEMPLATE):
        raise HTTPException(500, "exact template file missing (ml-engine/app/templates)")
    conn = get_sf_connection()
    try:
        cur = conn.cursor()
        if req.sheet:                          # a single named sheet -> just that sheet's .xlsx
            target = next((s for s in _EXACT_SHEETS if s[0].strip().upper() == req.sheet.strip().upper()), None)
            if not target:
                raise HTTPException(400, f"unknown sheet '{req.sheet}'")
            sheet_name, view, ds, order, links = target
            wb = load_workbook(_EXACT_TEMPLATE)
            for s in list(wb.sheetnames):
                if s != sheet_name:
                    del wb[s]
            _fill_sheet(cur, wb[sheet_name], view, ds, order, links)
            tmp = tempfile.NamedTemporaryFile(prefix="planogram_", suffix=".xlsx", delete=False); tmp.close()
            wb.save(tmp.name)
            return FileResponse(tmp.name, filename=f"{sheet_name.strip()}.xlsx",
                                media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                                background=_cleanup_bg(tmp.name))
        if req.split:
            import zipfile
            ztmp = tempfile.NamedTemporaryFile(prefix="planogram_template_", suffix=".zip", delete=False); ztmp.close()
            with zipfile.ZipFile(ztmp.name, "w", zipfile.ZIP_DEFLATED) as zf:
                for sheet_name, view, ds, order, links in _EXACT_SHEETS:
                    wb = load_workbook(_EXACT_TEMPLATE)
                    for s in list(wb.sheetnames):        # keep only this sheet
                        if s != sheet_name:
                            del wb[s]
                    _fill_sheet(cur, wb[sheet_name], view, ds, order, links)
                    xtmp = tempfile.NamedTemporaryFile(suffix=".xlsx", delete=False); xtmp.close()
                    wb.save(xtmp.name)
                    zf.write(xtmp.name, arcname=sheet_name.strip() + ".xlsx")
                    os.unlink(xtmp.name)
            return FileResponse(ztmp.name, filename="planogram_bom_template_sheets.zip",
                                media_type="application/zip", background=_cleanup_bg(ztmp.name))
        # combined single workbook
        tmp = tempfile.NamedTemporaryFile(prefix="planogram_template_", suffix=".xlsx", delete=False); tmp.close()
        wb = load_workbook(_EXACT_TEMPLATE)
        for sheet_name, view, ds, order, links in _EXACT_SHEETS:
            _fill_sheet(cur, wb[sheet_name], view, ds, order, links)
        wb.save(tmp.name)
        return FileResponse(tmp.name, filename="planogram_bom_template.xlsx",
                            media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                            background=_cleanup_bg(tmp.name))
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(502, f"planogram template failed: {e}")
    finally:
        conn.close()


@router.post("/result-export-xlsx")
def result_export_xlsx(req: ExportReq):
    from openpyxl import Workbook
    core, order = _core_sql(req.level, req.pr_only)
    tmp = tempfile.NamedTemporaryFile(prefix="planogram_bom_", suffix=".xlsx", delete=False)
    tmp.close()
    conn = get_sf_connection()
    try:
        cur = conn.cursor()
        cur.execute(f"{core} {order}")
        cols = [c[0] for c in cur.description]
        wb = Workbook(write_only=True); ws = wb.create_sheet("Data1")
        ws.append(cols)
        while True:
            batch = cur.fetchmany(4000)
            if not batch:
                break
            for r in batch:
                ws.append(["" if v is None else v for v in r])
        wb.save(tmp.name)
    except Exception as e:
        raise HTTPException(502, f"planogram xlsx failed: {e}")
    finally:
        conn.close()
    fn = f"planogram_bom_{(req.level or 'CO').lower()}.xlsx"
    return FileResponse(tmp.name, filename=fn,
                        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                        background=_cleanup_bg(tmp.name))
