"""RDC Category Review refresh (Sale Plan > Monthly Plan > RDC Category Review, page button "Refresh dashboard").

    POST /aks/rdc-review/refresh   {by}  start building today's snapshot in the background (409 while one runs)
    GET  /aks/rdc-review/status          state (idle | running | done | error), step, done / total, log

The build is app/rdc_review/job.py: ~20 Snowflake exports plus the purchase exports, then AKS_GOLD.RDC_REVIEW_*.
"""
from typing import Optional

from fastapi import APIRouter
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from ..rdc_review import job

router = APIRouter()


class RefreshIn(BaseModel):
    by: Optional[str] = None


@router.post('/refresh')
def refresh(body: RefreshIn):
    if not job.start(by=(body.by or 'portal')[:100]):
        return JSONResponse(status_code=409, content={'error': 'A refresh is already running.', **job.status()})
    return job.status()


@router.get('/status')
def status():
    return job.status()
