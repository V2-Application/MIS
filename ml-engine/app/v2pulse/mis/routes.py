"""V2Pulse MIS workspace endpoints the merged explorer page needs, under /api/v2pulse/mis/*.

The explorers' own routes (pln.py / alc.py: /api/v2pulse/mis/pln-x/<code>/..., /alc-x/<code>/...) come from V2Pulse's
code unchanged. The rest here are the few calls V2Pulse's page shell (core.js) makes at start-up: who am I, and the
MIS workspace's sidebar lists - empty here, the page runs embedded without V2Pulse's sidebar.
"""
import logging

from fastapi import APIRouter, Depends

from .compat import Ctx, require, clear_cache

log = logging.getLogger("v2pulse.mis")
router = APIRouter(prefix="/api/v2pulse/mis", tags=["v2pulse-mis"])
VIEW = "mis.view"


def _me(ctx: Ctx) -> dict:
    return {"emp_code": ctx.emp_code, "name": ctx.display_name,
            "can": {"export": ctx.can("mis.export"), "manage": False, "admin": ctx.can("mis.admin"), "dumps": False}}


@router.get("/me")
def me(ctx: Ctx = Depends(require(VIEW))):
    return _me(ctx)


@router.get("/platform-me")      # V2Pulse's /api/v1/me, as the page reads it
def platform_me(ctx: Ctx = Depends(require(VIEW))):
    return {"emp_code": ctx.emp_code, "display_name": ctx.display_name, "name": ctx.display_name}


@router.get("/views/{page}")
def views(page: str, ctx: Ctx = Depends(require(VIEW))):
    return {"data": []}


@router.get("/saved/tna")
@router.get("/report/reports")
@router.get("/inv-report/reports")
def empty_lists(ctx: Ctx = Depends(require(VIEW))):
    return {"data": []}


@router.get("/preset-lib/usage")
def preset_usage(ctx: Ctx = Depends(require(VIEW))):
    return {"filed": []}


def explorers() -> dict:
    """{'pln': {code: Explorer}, 'alc': {...}} - whichever loaded."""
    out = {}
    for name in ("pln", "alc"):
        try:
            mod = __import__(f"app.v2pulse.mis.{name}", fromlist=["EXPLORERS"])
            out[name] = mod.EXPLORERS
        except Exception:  # noqa: BLE001 - one family failing must not stop the app (V2Pulse guards it the same way)
            log.exception("v2pulse %s explorers not loaded", name)
    return out


def include(app) -> None:
    app.include_router(router)
    for fam in explorers().values():
        for ex in fam.values():
            app.include_router(ex.router)


def known_codes() -> dict:
    """{'pln-explorer': {...codes}, 'alc-explorer': {...}} - the explorer reports this app can open."""
    fams = explorers()
    return {"pln-explorer": set(fams.get("pln", {})), "alc-explorer": set(fams.get("alc", {}))}


__all__ = ["router", "include", "known_codes", "clear_cache"]
