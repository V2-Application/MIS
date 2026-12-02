"""/api/upload - file PREVIEW only (the BulkUpload dialog on /sf-mis-store-master; the actual
load goes to /api/aks-upload on Snowflake). Port of mis-service/src/routes/upload.js.
No database is touched here.
"""
import os
import time
import uuid
from pathlib import Path

from fastapi import APIRouter, Depends, File, UploadFile

from ..utils.excel_parser import parse_uploaded_file
from .jsjson import JsRouter
from .http import ApiError
from .security import require_auth

router = JsRouter()

_UPLOAD_DIR = Path(__file__).resolve().parents[3] / "mis-service" / "uploads"
_ALLOWED = {".xlsx", ".xls", ".xlsb", ".csv"}
_MAX_BYTES = 200 * 1024 * 1024
# Rows parsed for a preview; the response reports `capped` when the file reached it, so the UI can
# say "50+" rather than presenting the cap as the file's size.
PREVIEW_MAX_ROWS = 50


@router.post("/preview")
def preview(file: UploadFile | None = File(None), user: dict = Depends(require_auth)):
    if file is None or not file.filename:
        raise ApiError(400, "No file uploaded")
    ext = os.path.splitext(file.filename)[1].lower()
    if ext not in _ALLOWED:
        raise ApiError(400, "Only Excel (.xlsx, .xls, .xlsb) and CSV files are allowed")
    _UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
    # Never the client's name on disk: only the extension, which the parser keys on.
    path = _UPLOAD_DIR / f"{int(time.time() * 1000)}_{uuid.uuid4().hex[:8]}{ext}"
    try:
        size = 0
        with open(path, "wb") as out:
            while chunk := file.file.read(1024 * 1024):
                size += len(chunk)
                if size > _MAX_BYTES:
                    raise ApiError(413, "File too large (200 MB max)")
                out.write(chunk)
        try:
            # Cap the parse so a large multi-sheet .xlsb isn't loaded whole into memory.
            res = parse_uploaded_file(str(path), max_rows=PREVIEW_MAX_ROWS)
        except Exception as e:  # noqa: BLE001
            msg = str(e) or "Failed to parse file"
            raise ApiError(422, msg[:300] + "…" if len(msg) > 300 else msg)
    finally:
        try:
            path.unlink()
        except OSError:
            pass
    headers, rows = res["headers"], res["rows"]
    preview_rows = [{h: ("" if r.get(h) is None else str(r.get(h))) for h in headers} for r in rows[:20]]
    # `total` is a floor when the parse hit the cap, not the file's row count.
    return {"headers": headers, "rows": preview_rows, "total": len(rows),
            "capped": len(rows) >= PREVIEW_MAX_ROWS, "cap": PREVIEW_MAX_ROWS}
