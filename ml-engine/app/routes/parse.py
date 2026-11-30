"""
Excel parse route — Phase 5
POST /parse/excel
Body: { file_path, raw_values? }
Response: { headers: [...], rows: [...], total: N }
Called by Node.js upload.js after multer saves the file to disk.
Both services share the same filesystem so file_path is an absolute path.
"""
import logging
import os

from fastapi import APIRouter
from pydantic import BaseModel
from typing import Optional

from ..utils.excel_parser import parse_uploaded_file

logger = logging.getLogger(__name__)
router = APIRouter()


class ParseRequest(BaseModel):
    file_path: str
    raw_values: Optional[bool] = False
    max_rows: Optional[int] = None   # preview passes a small cap; None = read whole file


@router.post('/excel')
def parse_excel_file(req: ParseRequest):
    if not os.path.exists(req.file_path):
        return {'ok': False, 'error': f'File not found: {req.file_path}'}

    try:
        result = parse_uploaded_file(req.file_path, raw_values=req.raw_values or False,
                                     max_rows=req.max_rows)
        logger.info(f"[parse/excel] {req.file_path} → {len(result['rows'])} rows")
        return {
            'ok': True,
            'headers': result['headers'],
            'rows': result['rows'],
            'total': len(result['rows']),
        }
    except Exception as e:
        logger.error(f"[parse/excel] ERROR {req.file_path}: {e}", exc_info=True)
        return {'ok': False, 'error': str(e)}
