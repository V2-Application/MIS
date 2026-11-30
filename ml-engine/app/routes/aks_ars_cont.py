"""
aks_ars_cont.py — AKASH SIR MODULE : Contribution % (ARS), mounted at /aks/ars-cont.

The port of the ARS Contribution % API (ars_prod/backend/app/api/v1/endpoints/contrib.py):
same paths without the /contrib prefix, same request bodies, same {success, message, data}
responses, so the ported pages run unchanged. Mutations are POST only — planning-service
(routes/akash/arsCont.js) maps the pages' DELETE / PUT calls onto them and passes the
acting user as ?user= (aksMlPost cannot set headers).

Everything this module reads and writes is in Snowflake V2RETAIL.AKS_ARS_CONT; the
algorithm is app/ars_cont/algo.py (generated from contrib.py). The existing Contribution %
module (aks_cont_any_grid.py, /aks/cont-grid) is a different algorithm and is untouched.
"""
from __future__ import annotations

import json
import logging
import time
from typing import List, Optional

import pandas as pd
from fastapi import APIRouter, Header, HTTPException, Query, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

from ..ars_cont import exports, jobs, masters
from ..ars_cont.constants import DEFAULT_GROUPING, RESULT_TABLE_RE, VALID_GROUPING
from ..ars_cont.exports import download_from_table
from ..ars_cont.repo import ArsContRepo

logger = logging.getLogger(__name__)

router = APIRouter()


def ok(data=None, message: str = ""):
    return {"success": True, "message": message, "data": data}


def _table_or_400(name: str) -> str:
    name = (name or "").upper()
    if not RESULT_TABLE_RE.match(name):
        raise HTTPException(400, "Invalid table name")
    return name


# ══ CONFIG ═══════════════════════════════════════════════════════════════════
_months_cache = {"data": None, "ts": 0.0}


@router.get("/config/grouping-columns")
def get_grouping_columns():
    try:
        cols = ArsContRepo().grouping_columns()
    except Exception:
        cols = [DEFAULT_GROUPING]
    return ok({"columns": cols})


@router.get("/config/ssn-values")
def get_ssn_values():
    try:
        vals = ArsContRepo().ssn_values()
    except Exception:
        vals = []
    return ok({"ssn_values": vals})


@router.get("/config/months")
def get_available_months():
    now = time.time()
    if _months_cache["data"] and (now - _months_cache["ts"]) < 300:      # ARS: 5-minute cache
        return ok({"months": _months_cache["data"]})
    months = ArsContRepo().months()
    _months_cache.update(data=months, ts=now)
    return ok({"months": months})


@router.get("/config/stock-rule")
def get_stock_rule():
    """What an Execute run with the Open Stock S.TOTAL rule would read right now."""
    return ok({"stotal": ArsContRepo().stock_rule_now(), "ars_locs": ["0001", "0006", "0017"]})


@router.get("/config/majcats")
def get_majcats(grouping_column: str = DEFAULT_GROUPING):
    if grouping_column not in VALID_GROUPING:
        grouping_column = DEFAULT_GROUPING
    return ok({"majcats": ArsContRepo().majcats(grouping_column)})


# ══ PRESETS ══════════════════════════════════════════════════════════════════
class PresetPayload(BaseModel):
    preset_name: str
    months: List[str] = []
    avg_days: int = 30
    kpi_type: str = "L30D"           # L18M, L30D or L7D
    description: str = ""


class PresetReorder(BaseModel):
    sequence: List[str]


class NamePayload(BaseModel):
    name: str


@router.get("/presets")
def list_presets():
    repo = ArsContRepo()
    repo.ensure_l30d()
    out = [{"preset_name": p["preset_name"], "preset_type": p["preset_type"], "description": p["description"],
            "months": p["config"].get("months", []), "avg_days": p["config"].get("avg_days", 30),
            "kpi_type": p["config"].get("kpi_type", "L30D"), "sequence_order": p["sequence_order"]}
           for p in repo.presets()]
    return ok({"presets": out, "total": len(out)})


@router.post("/presets")
def save_preset(payload: PresetPayload):
    cfg = {"months": payload.months, "avg_days": payload.avg_days, "kpi_type": payload.kpi_type,
           "description": payload.description}
    ArsContRepo().save_preset(payload.preset_name, cfg, payload.description, payload.kpi_type)
    _months_cache["data"] = None
    return ok(message=f"Preset '{payload.preset_name}' saved.")


@router.post("/presets/delete")
def delete_preset(payload: NamePayload):
    ArsContRepo().delete_preset(payload.name)
    return ok(message=f"Preset '{payload.name}' deleted.")


@router.post("/presets/reorder")
def reorder_presets(payload: PresetReorder):
    ArsContRepo().reorder_presets(payload.sequence)
    return ok(message="Sequence updated.")


# ══ MAPPINGS / ASSIGNMENTS ═══════════════════════════════════════════════════
class MappingPayload(BaseModel):
    mapping_name: str
    suffix_mapping: dict = {}        # { "SSN_VALUE": ["suffix1","suffix2"], ... }
    fallback_suffixes: List[str] = []
    description: str = ""


class AssignmentPayload(BaseModel):
    col_name: str
    mapping_name: str
    prefix: str = "INITIAL AUTO CONT%|"
    target: str = "Both"


class IdPayload(BaseModel):
    id: int


@router.get("/mappings")
def list_mappings():
    items = ArsContRepo().mappings()
    return ok({"mappings": items, "total": len(items)})


@router.post("/mappings")
def save_mapping(payload: MappingPayload):
    ArsContRepo().save_mapping(payload.mapping_name, payload.suffix_mapping, payload.fallback_suffixes,
                               payload.description)
    return ok(message=f"Mapping '{payload.mapping_name}' saved.")


@router.post("/mappings/delete")
def delete_mapping(payload: NamePayload):
    ArsContRepo().delete_mapping(payload.name)
    return ok(message=f"Mapping '{payload.name}' deleted.")


@router.get("/assignments")
def list_assignments():
    return ok({"assignments": ArsContRepo().assignments()})


@router.post("/assignments")
def save_assignment(payload: AssignmentPayload):
    ArsContRepo().save_assignment(payload.col_name, payload.mapping_name, payload.prefix, payload.target)
    return ok(message="Assignment saved.")


@router.post("/assignments/delete")
def delete_assignment(payload: IdPayload):
    ArsContRepo().delete_assignment(payload.id)
    return ok(message="Assignment deleted.")


@router.post("/assignments/{aid}/activate")
def activate_assignment(aid: int):
    if not ArsContRepo().activate_assignment(aid):
        raise HTTPException(404, "Assignment not found")
    return ok(message=f"Assignment {aid} is now active.")


@router.post("/assignments/clear-active")
def clear_active_assignment():
    ArsContRepo().clear_active_assignment()
    return ok(message="Active assignment cleared.")


# ══ EXECUTE / JOBS ═══════════════════════════════════════════════════════════
class ExecutePayload(BaseModel):
    presets: List[str] = []
    majcats: List[str] = []
    grouping_column: str = DEFAULT_GROUPING
    save_to_db: bool = False
    use_sequence: bool = True
    target: str = "Both"             # Store / Company / Both
    stock_rule: str = "stotal"       # stotal (Open Stock S.TOTAL) / ars (0001 + 0006 + 0017)
    segments: str = "all"            # all (every segment, sale fact total) / ars (APP + GM, ARS master)
    majcat_source: str = "planning"  # planning (planning product master) / ars (ARS product master)
    avg_mode: str = "sold"           # sold (ARS: average over months with sale) / all (total / months)


@router.post("/execute")
def execute_pipeline(payload: ExecutePayload, x_user: Optional[str] = Header(None),
                     user: Optional[str] = Query(None)):
    try:
        job_id = jobs.start_job(payload.model_dump(), user=x_user or user or "")
    except ValueError as e:
        raise HTTPException(400, str(e))
    return ok({"job_id": job_id}, f"Job {job_id} started")


@router.get("/jobs")
def list_jobs():
    return ok({"jobs": jobs.list_jobs()})


@router.get("/jobs/{job_id}")
def get_job(job_id: str):
    try:
        return ok({"job": jobs.get_job(job_id)})
    except KeyError:
        raise HTTPException(404, "Job not found")


def _job_action(fn, job_id: str, verb: str):
    try:
        fn(job_id)
    except KeyError:
        raise HTTPException(404, "Job not found")
    return ok(message=f"Job {job_id} {verb}")


@router.post("/jobs/{job_id}/cancel")
def cancel_job(job_id: str):
    return _job_action(jobs.cancel_job, job_id, "cancelled")


@router.post("/jobs/{job_id}/pause")
def pause_job(job_id: str):
    return _job_action(jobs.pause_job, job_id, "paused")


@router.post("/jobs/{job_id}/resume")
def resume_job(job_id: str):
    return _job_action(jobs.resume_job, job_id, "resumed")


@router.post("/jobs/{job_id}/delete")
def delete_job(job_id: str):
    jobs.delete_job(job_id)
    return ok(message=f"Job {job_id} deleted")


@router.get("/jobs/{job_id}/download/{result_type}")
def download_job_result(job_id: str, result_type: str):
    try:
        return jobs.download_job_result(job_id, result_type)
    except LookupError as e:
        raise HTTPException(410, str(e))


# ══ REVIEW ═══════════════════════════════════════════════════════════════════
FILTER_COLUMNS = ["ST_CD", "ST_NM", "SEG", "DIV", "SUB_DIV", "MAJ_CAT", "SSN", "ACT_INACT", "STATUS"]


@router.get("/review/tables")
def list_result_tables():
    try:
        tables = ArsContRepo().list_result_tables()
    except Exception:
        tables = []
    return ok({"tables": tables, "total": len(tables)})


@router.get("/review/preview/{table_name}")
def preview_table(table_name: str, request: Request, limit: int = Query(500)):
    """Filters as query params: f_SEG=APP,GM&f_MAJ_CAT=FW_W_SHOES (contrib.py preview_table)."""
    t = _table_or_400(table_name)
    repo = ArsContRepo()
    all_cols = set(repo.table_columns(t))
    filters = {}
    for key, val in request.query_params.items():
        if key.startswith("f_") and val and key[2:] in all_cols:
            filters[key[2:]] = [v.strip() for v in val.split(",") if v.strip()]
    params: dict = {}
    where = repo.where_in(filters, all_cols, params)
    df = repo.select(t, where=where, params=params, limit=int(limit))
    for c in df.select_dtypes(include=["float64", "float32", "float"]).columns:
        df[c] = df[c].round(4)
    total = repo.count(t)
    filtered = repo.count(t, where, params) if where else total
    filter_options = {}
    for fc in FILTER_COLUMNS:
        if fc in all_cols:
            try:
                filter_options[fc] = [str(v) for v in repo.distinct(t, fc)]
            except Exception:
                pass
    # Total row (user, 28-Nov-2026): SUM over ALL the filtered rows, not the preview's first
    # `limit`. Only additive columns: a %, PSF, STR, ALGO, density, APF or SSN column has no
    # meaningful sum and comes back null (the grid leaves it blank).
    num = [c for c in repo.numeric_columns(t) if _summable(c)]   # the table's types, not the sample's
    try:
        totals = {c: (None if v is None else round(v, 4)) for c, v in repo.sums(t, num, where, params).items()}
    except Exception as e:
        logger.warning(f"[ars-cont] totals for {t} failed: {e}")
        totals = {}
    return ok({"columns": list(df.columns), "total_rows": total, "filtered_rows": filtered,
               "preview": json.loads(df.to_json(orient="records", date_format="iso")),
               "filter_options": filter_options, "totals": totals})


_NON_SUM_EXACT = {"STR", "ALGO", "AVG_DNSTY", "APF", "SSN", "MERCH_INPUT"}


def _summable(col: str) -> bool:
    """A result column whose SUM means something (SALE_V|L30D yes, GM_%|L30D no)."""
    base = col.split("|", 1)[0].strip().upper()
    return not ("%" in base or "PSF" in base or "CONT" in base or base in _NON_SUM_EXACT)


@router.get("/review/download/{table_name}")
def download_table(table_name: str):
    t = _table_or_400(table_name)
    return download_from_table(t, t)


@router.post("/review/tables/{table_name}/delete")
def delete_result_table(table_name: str):
    t = _table_or_400(table_name)
    ArsContRepo().drop_result_table(t)
    return ok(message=f"Table '{t}' deleted.")


class ExportPayload(BaseModel):
    filters: dict = {}


@router.post("/review/export/{table_name}")
def start_export_job(table_name: str, body: ExportPayload = ExportPayload()):
    t = _table_or_400(table_name)
    export_id = exports.start_export(t, body.filters)
    return ok({"export_id": export_id}, f"Export job {export_id} started")


@router.get("/review/exports")
def list_export_jobs():
    return ok({"exports": exports.list_exports()})


@router.get("/review/exports/{export_id}")
def get_export_job(export_id: str):
    try:
        return ok({"export": exports._summary(exports.get_export(export_id))})
    except KeyError:
        raise HTTPException(404, "Export job not found")


@router.get("/review/exports/{export_id}/download")
def download_export_job(export_id: str):
    try:
        job = exports.get_export(export_id)
    except KeyError:
        raise HTTPException(404, "Export job not found")
    if job["status"] != "completed":
        raise HTTPException(400, f"Export not ready (status: {job['status']})")
    import os
    if not job.get("file_path") or not os.path.exists(job["file_path"]):
        raise HTTPException(404, "Export file not found")

    def file_stream():
        with open(job["file_path"], "rb") as f:
            while True:
                chunk = f.read(1024 * 1024)
                if not chunk:
                    break
                yield chunk
    return StreamingResponse(file_stream(), media_type=job.get("content_type", "application/octet-stream"),
                             headers={"Content-Disposition": f"attachment; filename={job['file_name']}"})


@router.post("/review/exports/{export_id}/cancel")
def cancel_export_job(export_id: str):
    try:
        return ok(message=exports.cancel_export(export_id))
    except KeyError:
        raise HTTPException(404, "Export job not found")


@router.post("/review/exports/{export_id}/delete")
def delete_export_job(export_id: str):
    exports.delete_export(export_id)
    return ok(message=f"Export {export_id} deleted")


# ══ REPORT ═══════════════════════════════════════════════════════════════════
# contrib.py 2498-2988. Columns that are NOT the grouping column; whatever survives is it.
_COCKPIT_IDENTITY = {
    "SEG", "DIV", "SUB_DIV", "MAJ_CAT", "RNG_SEG", "RDC_CD", "RDC_NM",
    "ST_CD", "ST_NM", "SSN", "ACT_INACT", "MAJ-CAT STS", "RNG_SEG STS",
    "APF", "AVG_DNSTY", "MERCH_INPUT", "LISTING", "Generated_Date",
    "AUTO CONT%", "AUTO SEG CONT%", "Auto cont%",
    "AUTO CONT% 2", "AUTO CONT% (FINAL)", "BGT CONT% (FINAL)",
}


def _detect_vendor_col(columns):
    for c in columns:
        if c in _COCKPIT_IDENTITY or "|" in c:
            continue
        if c.startswith(("OP_STK_", "CL_STK_", "0001_STK_", "STR", "FIX", "DISP_AREA", "GM_", "SALES_PSF",
                         "SALE_PSF", "STOCK_CONT", "SALE_CONT", "ALGO", "INITIAL AUTO")):
            continue
        return c
    return None


def _vendor_label_col(vendor_cd_col):
    return "M_VND_NM" if vendor_cd_col == "M_VND_CD" else None


def _num_or_none(v):
    try:
        if v is None or pd.isna(v):
            return None
        return float(v)
    except Exception:
        return None


@router.get("/report/tables")
def report_list_tables():
    repo = ArsContRepo()
    out = []
    for t in repo.list_result_tables():
        try:
            cols = repo.table_columns(t)
            out.append({"table_name": t, "level": "store" if "ST_CD" in cols else "company",
                        "vendor_col": _detect_vendor_col(cols), "rows": repo.count(t)})
        except Exception:
            pass
    return ok({"tables": out})


@router.get("/report/majcats")
def report_list_majcats(table: str = Query(...)):
    t = _table_or_400(table)
    repo = ArsContRepo()
    cols = repo.table_columns(t)
    if "MAJ_CAT" not in cols:
        raise HTTPException(400, "Table has no MAJ_CAT column")
    final_col = "AUTO CONT% (FINAL)" if "AUTO CONT% (FINAL)" in cols else None
    from .. import sfdb
    from ..ars_cont.constants import SCHEMA
    extra = f', SUM(COALESCE("{final_col}", 0)) AS AUTO_SUM' if final_col else ", NULL AS AUTO_SUM"
    rows = sfdb.query(f'SELECT MAJ_CAT, COUNT(*) AS VENDOR_COUNT {extra} FROM {SCHEMA}."{t}" '
                      "GROUP BY MAJ_CAT ORDER BY MAJ_CAT")
    items = [{"maj_cat": r["MAJ_CAT"], "vendor_count": int(r["VENDOR_COUNT"]),
              "auto_sum": round(float(r["AUTO_SUM"]), 4) if r["AUTO_SUM"] is not None else None} for r in rows]
    return ok({"maj_cats": items, "has_final": bool(final_col)})


@router.get("/report/cockpit")
def report_cockpit(table: str = Query(...), maj_cat: str = Query(...)):
    t = _table_or_400(table)
    repo = ArsContRepo()
    all_cols = repo.table_columns(t)
    if not all_cols:
        raise HTTPException(404, "Table not found")
    if "MAJ_CAT" not in all_cols:
        raise HTTPException(400, "Table has no MAJ_CAT column")
    vendor_cd = _detect_vendor_col(all_cols)
    if not vendor_cd:
        raise HTTPException(400, "Could not detect a vendor grouping column in this table")
    vendor_nm = _vendor_label_col(vendor_cd) if _vendor_label_col(vendor_cd) in all_cols else None
    periods = [c.split("|", 1)[1] for c in all_cols if c.startswith("INITIAL AUTO CONT%|")]
    display_periods = periods[:2]
    select_cols = []
    for c in ("SEG", "DIV", "SUB_DIV", "MAJ_CAT", "RDC_CD", "SSN", "ACT_INACT", vendor_cd, vendor_nm, "MERCH_INPUT",
              "AUTO CONT%", "Auto cont%", "AUTO SEG CONT%", "AUTO CONT% 2", "AUTO CONT% (FINAL)", "BGT CONT% (FINAL)"):
        if c and c in all_cols and c not in select_cols:
            select_cols.append(c)
    for p in display_periods:
        col = f"INITIAL AUTO CONT%|{p}"
        if col in all_cols:
            select_cols.append(col)
    df = repo.select(t, select_cols, '"MAJ_CAT" = @mc', {"mc": maj_cat})
    if df.empty:
        return ok({"vendor_col": vendor_cd, "vendor_label_col": vendor_nm, "periods": display_periods, "rows": [],
                   "totals": {"auto_final": 0, "merch": 0, "bgt_final": 0}})
    overrides = repo.cockpit_merch(t)
    mapped_col = next((c for c in ("AUTO CONT%", "Auto cont%", "AUTO SEG CONT%") if c in df.columns), None)
    rows_out = []
    for _, r in df.iterrows():
        raw_cd = r.get(vendor_cd)
        vcd = str(int(raw_cd)) if isinstance(raw_cd, float) and raw_cd.is_integer() else str(raw_cd if raw_cd is not None else "")
        row = {"vendor_cd": raw_cd, "vendor_nm": r.get(vendor_nm) if vendor_nm else None,
               "SEG": r.get("SEG"), "DIV": r.get("DIV"), "SUB_DIV": r.get("SUB_DIV"), "SSN": r.get("SSN"),
               "ACT_INACT": r.get("ACT_INACT"), "MERCH_INPUT": _num_or_none(r.get("MERCH_INPUT")),
               "MERCH_INPUT_OVR": overrides.get((str(maj_cat), vcd)),
               "auto_cont_mapped": _num_or_none(r.get(mapped_col)) if mapped_col else None,
               "AUTO CONT% 2": _num_or_none(r.get("AUTO CONT% 2")),
               "AUTO CONT% (FINAL)": _num_or_none(r.get("AUTO CONT% (FINAL)")),
               "BGT CONT% (FINAL)": _num_or_none(r.get("BGT CONT% (FINAL)"))}
        for p in display_periods:
            row[f"INITIAL_AUTO_{p}"] = _num_or_none(r.get(f"INITIAL AUTO CONT%|{p}"))
        rows_out.append(row)
    totals = {
        "auto_final": round(sum((r["AUTO CONT% (FINAL)"] or 0) for r in rows_out), 4),
        "merch": round(sum(((r["MERCH_INPUT_OVR"] if r["MERCH_INPUT_OVR"] is not None else r["MERCH_INPUT"]) or 0)
                           for r in rows_out), 4),
        "bgt_final": round(sum((r["BGT CONT% (FINAL)"] or 0) for r in rows_out), 4),
    }
    return ok({"vendor_col": vendor_cd, "vendor_label_col": vendor_nm, "periods": display_periods,
               "rows": json.loads(pd.DataFrame(rows_out).to_json(orient="records")), "totals": totals})


class CockpitMerchItem(BaseModel):
    vendor_cd: str
    merch_input: Optional[float] = None


class CockpitMerchBulk(BaseModel):
    table_name: str
    maj_cat: str
    items: List[CockpitMerchItem]


@router.post("/report/cockpit/save")
def report_cockpit_save(payload: CockpitMerchBulk, x_user: Optional[str] = Header(None),
                        user: Optional[str] = Query(None)):
    t = _table_or_400(payload.table_name)
    if not payload.items:
        return ok({"saved": 0}, "No items")
    saved = ArsContRepo().save_cockpit_merch(t, payload.maj_cat, [i.model_dump() for i in payload.items],
                                             x_user or user or "unknown")
    return ok({"saved": saved}, f"Saved {saved} merchant input(s)")


def _select_curated_columns(all_cols, is_store, vendor_col, vendor_name_col):
    out = []
    for c in ["ST_CD", "ST_NM", "STATUS", "SEG", "DIV", "SUB_DIV", "MAJ_CAT", "RNG_SEG", "RDC_CD"]:
        if c in all_cols and c not in out:
            out.append(c)
    if vendor_name_col and vendor_name_col in all_cols:
        out.append(vendor_name_col)
    elif vendor_col and vendor_col != "M_VND_CD" and vendor_col in all_cols:
        out.append(vendor_col)
    for c in ["SSN", "ACT_INACT", "APF", "AVG_DNSTY", "LISTING", "MERCH_INPUT"]:
        if c in all_cols and c not in out:
            out.append(c)
    if "INITIAL AUTO CONT%|L30D" in all_cols:
        out.append("INITIAL AUTO CONT%|L30D")
    for c in all_cols:
        if c.startswith("INITIAL AUTO CONT%|") and "SSN" in c.upper():
            out.append(c)
            break
    if is_store:
        chain = ["NAT CONT%", "NAT CONT% @ MAJ", "BGT CONT%", "AUTO CONT%-1", "RMN AUTO", "BGT CONT%@MAJ_CAT",
                 "RMN AUTO @ MAJCAT", "ALGO", "AUTO CONT%-2", "OLD ST CONT%", "INT ST CONT%", "INT-2 ST CONT%",
                 "FINAL ST CONT%"]
    else:
        chain = ["Auto cont%", "AUTO CONT%", "AUTO SEG CONT%", "AUTO CONT% 2", "AUTO CONT% (FINAL)",
                 "BGT CONT% (FINAL)"]
    for c in chain:
        if c in all_cols and c not in out:
            out.append(c)
    if "Generated_Date" in all_cols:
        out.append("Generated_Date")
    return out


@router.get("/report/page")
def report_page(table: str = Query(...), page: int = Query(1, ge=1), page_size: int = Query(500, ge=1, le=5000),
                majcat: Optional[str] = Query(None), seg: Optional[str] = Query(None),
                status: Optional[str] = Query(None), q: Optional[str] = Query(None),
                col_filters: Optional[str] = Query(None), cols: Optional[str] = Query(None),
                show_all: bool = Query(False)):
    t = _table_or_400(table)
    repo = ArsContRepo()
    all_cols = repo.table_columns(t)
    if not all_cols:
        raise HTTPException(404, "Table not found")
    is_store = "ST_CD" in all_cols
    vendor_col = _detect_vendor_col(all_cols)
    vendor_name_col = _vendor_label_col(vendor_col) if _vendor_label_col(vendor_col) in all_cols else None
    if cols:
        lower = {c.lower(): c for c in all_cols}
        selected = []
        for c in [c.strip() for c in cols.split(",") if c.strip()]:
            actual = lower.get(c.lower())
            if actual and actual not in selected:
                selected.append(actual)
        if not selected:
            selected = _select_curated_columns(all_cols, is_store, vendor_col, vendor_name_col)
    else:
        selected = all_cols if show_all else _select_curated_columns(all_cols, is_store, vendor_col, vendor_name_col)
    selected = list(dict.fromkeys(c for c in selected if c in all_cols))

    # contrib.py ANDs one IN-clause per dropdown filter, then one per in-header filter —
    # the same column can appear in both, and then both must hold.
    params: dict = {}
    basic: dict = {}
    for raw, col in ((majcat, "MAJ_CAT"), (seg, "SEG"), (status, "STATUS")):
        if raw and col in all_cols:
            vals = [v.strip() for v in raw.split(",") if v.strip()]
            if vals:
                basic[col] = vals
    extra = []
    if q and vendor_name_col:
        params["qv"] = "%" + q.replace("%", "") + "%"
        extra.append(f'"{vendor_name_col}" ILIKE @qv')
    header: dict = {}
    if col_filters:
        try:
            cf = json.loads(col_filters)
            if isinstance(cf, dict):
                header = {c: [str(v) for v in vals] for c, vals in cf.items()
                          if isinstance(vals, list) and vals and c in all_cols}
        except (json.JSONDecodeError, ValueError):
            pass
    where = " AND ".join(w for w in (repo.where_in(basic, all_cols, params, extra),
                                      repo.where_in(header, all_cols, params)) if w)
    total = repo.count(t, where, params)

    filter_options = {}
    if page == 1:
        fcols = ["ST_CD", "ST_NM", "SEG", "MAJ_CAT", "STATUS", "SSN", "ACT_INACT", "DIV", "SUB_DIV", "RNG_SEG",
                 "RDC_CD"]
        if vendor_col and vendor_col not in fcols:
            fcols.append(vendor_col)
        for fc in fcols:
            if fc not in all_cols:
                continue
            try:
                vals = repo.distinct(t, fc)
                if len(vals) > 500:
                    continue
                filter_options[fc] = [str(v) for v in vals if v is not None]
            except Exception:
                pass

    # contrib.py: `vendor_name_col or 'MAJ_CAT' if 'MAJ_CAT' in all_cols else selected[0]` —
    # Python reads that as (vendor_name_col or 'MAJ_CAT') if ... else selected[0]; kept.
    order_col = vendor_name_col or "MAJ_CAT" if "MAJ_CAT" in all_cols else selected[0]
    df = repo.select(t, selected, where, params, order_by=order_col, limit=page_size, offset=(page - 1) * page_size)
    for col in df.select_dtypes(include=["float64", "float32", "float"]).columns:
        df[col] = df[col].round(4)
    return ok({"columns": selected, "rows": json.loads(df.to_json(orient="records", date_format="iso")),
               "total": int(total), "page": page, "page_size": page_size, "is_store": is_store,
               "vendor_col": vendor_col, "vendor_name_col": vendor_name_col, "all_columns": all_cols,
               "filter_options": filter_options})


# ══ MASTERS (planner uploads) ════════════════════════════════════════════════
class MasterUpload(BaseModel):
    mode: str = "upsert"            # upsert | delete | replace
    keys: List[str] = []            # match columns chosen on the page; [] = the table's own key
    rows: List[dict] = []


@router.get("/masters")
def masters_list():
    return ok({"masters": masters.list_masters()})


@router.get("/masters/{table}/columns")
def masters_columns(table: str):
    spec = masters.master_spec(table)
    if not spec:
        raise HTTPException(404, "Unknown master table")
    return ok(spec)


@router.post("/masters/{table}/upload")
def masters_upload(table: str, body: MasterUpload):
    try:
        res = masters.write_master(table, body.rows, body.mode, body.keys)
    except ValueError as e:
        errs = e.args[0] if e.args and isinstance(e.args[0], list) else [str(e)]
        raise HTTPException(422, {"message": "Upload refused — nothing was written", "errors": errs})
    return ok(res, f"{res['mode']} {res['table']}: {res['affected']} row(s)")


@router.get("/masters/{table}/export")
def masters_export(table: str):
    try:
        df = masters.export_master(table)
    except KeyError:
        raise HTTPException(404, "Unknown master table")
    name = table.upper()
    return StreamingResponse(iter([df.to_csv(index=False)]), media_type="text/csv",
                             headers={"Content-Disposition": f"attachment; filename={name}.csv"})


@router.get("/ping")
def ping():
    return ok({"module": "ars-cont"})
