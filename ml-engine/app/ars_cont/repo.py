"""
repo.py — every Snowflake read and write the Contribution % (ARS) port makes.

contrib.py talks to SQL Server through a SQLAlchemy ``engine`` in ~40 places. The port
keeps its compute functions verbatim and hands them a ``repo`` instead; each method here
is the Snowflake form of one of those SQL Server statements, named after what it returns.
Nothing here computes a contribution.

Injection surface: a grouping column is interpolated only after it is checked against
VALID_GROUPING, a result table only after it matches RESULT_TABLE_RE, a master table
only if it is in MASTER_KEYS. Everything else is a bind.
"""
from __future__ import annotations

import json
import logging
import re
from datetime import date
from typing import Optional

import numpy as np
import pandas as pd

from .. import sfdb
from .constants import (DC_NAMED_LGORTS, DC_STOTAL_SETTINGS, MASTER_KEYS, NUMERIC_GROUPING, PROD_MASTER,
                        RESULT_TABLE_RE, SCHEMA, ST_STOTAL_SETTINGS, TABLE_PREFIX, VALID_GROUPING)
from .history_sql import as_of_sql, history_sql, l18m_dates, slices

logger = logging.getLogger(__name__)

NOW_IST = "CONVERT_TIMEZONE('Asia/Kolkata', CURRENT_TIMESTAMP())::TIMESTAMP_NTZ"
READ_WH = "AKS_WH_XS"


def _gc(gc: str) -> str:
    if gc not in VALID_GROUPING:
        raise ValueError(f"unknown grouping column {gc!r}")
    return gc


def _result_table(name: str) -> str:
    if not RESULT_TABLE_RE.match(name or ""):
        raise ValueError(f"not a contribution result table: {name!r}")
    return name


def _q(col: str) -> str:
    return '"' + str(col).replace('"', '""') + '"'


def _pct(sql: str, params: Optional[dict]) -> str:
    """The connector binds pyformat-style: once a statement has binds, every '%' in its
    TEXT is a format character. ARS column names carry '%' ("INITIAL AUTO CONT%|L30D"),
    so they are doubled whenever binds go with the statement."""
    return sql.replace("%", "%%") if params else sql


def _read(sql: str, params: Optional[dict] = None) -> pd.DataFrame:
    """sfdb.read_dataframe, with Snowflake NUMBER columns (which arrive as Decimal
    objects) turned into float64 — the dtype ARS's pd.read_sql gives the same columns.
    Without this every downstream np.where / groupby would run on Python objects."""
    from decimal import Decimal

    df = sfdb.read_dataframe(sql, params)
    for c in df.columns:
        if df[c].dtype == object:
            first = df[c].dropna()
            if len(first) and isinstance(first.iloc[0], Decimal):
                df[c] = pd.to_numeric(df[c], errors="coerce").astype("float64")
    return df


class ArsContRepo:
    """Snowflake access for one job or request. Cheap to construct."""

    def __init__(self, stock_source: Optional[str] = None, as_of: Optional[date] = None,
                 stock: Optional[dict] = None, segments: str = "ars", majcat_source: str = "ars",
                 avg_mode: str = "sold"):
        # stock_source: a table holding ARS COUNT_STOCK_DATA_18M rows verbatim — used only
        # by the parity script to run the engine on ARS's own inputs. None = rebuild the
        # history from the Snowflake facts (history_sql.py).
        self.stock_source = stock_source
        # stock: the run's stock rule, resolved when the job started (stock_rule_now) — None
        # or {"rule": "ars"} = ARS's own locations.
        self.stock = stock
        # segments: the run's Execute "Segments" — 'ars' (APP + GM, ARS master) or 'all'
        self.segments = segments
        # majcat_source: the run's Execute "MAJ_CAT source" — 'planning' or 'ars'
        self.majcat_source = majcat_source
        # avg_mode: the run's Execute "Average over" — 'sold' (ARS) or 'all' (total / months); algo.py reads it
        self.avg_mode = avg_mode
        self._as_of = as_of

    # ── history (ARS COUNT_STOCK_DATA_18M) ──────────────────────────────────────
    def as_of(self) -> date:
        if self._as_of is None:
            if self.stock_source:
                v = sfdb.scalar(f"SELECT MAX(STOCK_DATE)::DATE FROM {SCHEMA}.{self.stock_source}")
            else:
                v = sfdb.scalar(as_of_sql(), warehouse=READ_WH)
            self._as_of = v if isinstance(v, date) else date.fromisoformat(str(v)[:10])
        return self._as_of

    def months(self) -> list[str]:
        """ARS /config/months: the L18M STOCK_DATEs, newest first."""
        if self.stock_source:
            rows = sfdb.query(f"SELECT DISTINCT STOCK_DATE::DATE AS D FROM {SCHEMA}.{self.stock_source} "
                              "WHERE COALESCE(KPI,'') NOT IN ('L7D','L30D') ORDER BY 1 DESC")
            return [str(r["D"])[:10] for r in rows]
        return sorted((d.isoformat() for d in l18m_dates(self.as_of())), reverse=True)

    def base_kpi_data(self, gc: str, majcats: list[str], kpi_filter: dict) -> pd.DataFrame:
        """ARS _load_base_kpi_data's result frame (contrib.py:592-667)."""
        gc = _gc(gc)
        if self.stock_source:
            return self._base_from_copy(gc, majcats, kpi_filter)
        sl = slices(self.as_of(), l7d=kpi_filter.get("l7d", False), l30d=kpi_filter.get("l30d", False),
                    months=kpi_filter.get("months", []))
        if not sl:
            return pd.DataFrame()
        sql, params = history_sql(sl, level="group", gc_col=gc, gc_alias=gc,
                                  gc_numeric=gc in NUMERIC_GROUPING, majcats=majcats or None, stock=self.stock,
                                  segments=self.segments, majcat_source=self.majcat_source)
        df = _read(sql, params)
        if not df.empty:
            df["STOCK_DATE"] = pd.to_datetime(df["STOCK_DATE"]).dt.date.astype(str)
        return df

    @staticmethod
    def _stotal_locs(table: str, allowed) -> tuple[list[str], dict]:
        """The S.TOTAL locations saved on an Open Stock (Monthly) page, in page order, and who
        saved them. A page never saved yet has no settings table: no locations."""
        try:
            rows = sfdb.query(f"SELECT VAL, UPDATED_BY, UPDATED_AT FROM {table} WHERE KEY = 'S_TOTAL_LOCS'",
                              warehouse=READ_WH)
        except Exception as e:   # table not created until the page saves S.TOTAL once
            if "does not exist" in str(e) or "002003" in str(e):
                return [], {}
            raise
        if not rows:
            return [], {}
        try:
            picked = set(json.loads(rows[0]["VAL"] or "[]"))
        except ValueError:
            picked = set()
        return [x for x in allowed if x in picked], {"by": rows[0]["UPDATED_BY"], "at": rows[0]["UPDATED_AT"]}

    def stock_rule_now(self) -> dict:
        """The Open Stock S.TOTAL rule as it stands now — what a 'stotal' run reads, recorded
        in the job so the run says which locations it used."""
        store_all = ["0001", "0002", "0003", "0004", "0005", "0006", "0007", "0008", "0009",
                     "0011", "0013", "0014", "0016", "0017", "0099"]
        store_locs, st_meta = self._stotal_locs(ST_STOTAL_SETTINGS, store_all)
        dc_locs, dc_meta = self._stotal_locs(DC_STOTAL_SETTINGS, list(DC_NAMED_LGORTS) + ["OTHER"])
        return {"rule": "stotal", "store_locs": store_locs, "dc_locs": dc_locs,
                "store_set": st_meta, "dc_set": dc_meta}

    def _base_from_copy(self, gc: str, majcats: list[str], kpi_filter: dict) -> pd.DataFrame:
        """The same frame, from a verbatim copy of ARS COUNT_STOCK_DATA_18M (parity only)."""
        ors = []
        if kpi_filter.get("l7d"):
            ors.append("s.KPI = 'L7D'")
        if kpi_filter.get("l30d"):
            ors.append("s.KPI = 'L30D'")
        months = [m for m in kpi_filter.get("months", []) if m]
        params: dict = {}
        if months:
            ph = []
            for i, m in enumerate(sorted(set(months))):
                params[f"m{i}"] = str(m)[:10]
                ph.append(f"@m{i}::DATE")
            ors.append(f"(s.KPI = 'L18M' AND s.STOCK_DATE::DATE IN ({', '.join(ph)}))")
        if not ors:
            return pd.DataFrame()
        where = ""
        if majcats:
            ph = []
            for i, m in enumerate(majcats):
                params[f"mj{i}"] = m
                ph.append(f"@mj{i}")
            where = f" AND p.MAJ_CAT IN ({', '.join(ph)})"
        gexpr = f"p.{gc}" if gc in NUMERIC_GROUPING else f"COALESCE(NULLIF(p.{gc}, ''), 'NA')"
        sql = (f"SELECT s.KPI, s.STOCK_DATE::DATE AS STOCK_DATE, s.WERKS AS ST_CD, p.MAJ_CAT, {gexpr} AS {gc},\n"
               "  COALESCE(SUM(s.OP_STK_QTY)/1000,0) AS OP_STK_Q, COALESCE(SUM(s.OP_STK_VAL)/100000,0) AS OP_STK_V,\n"
               "  COALESCE(SUM(s.CL_STK_QTY)/1000,0) AS CL_STK_Q, COALESCE(SUM(s.CL_STK_VAL)/100000,0) AS CL_STK_V,\n"
               "  COALESCE(SUM(s.SALE_QTY)/1000,0) AS SALE_Q, COALESCE(SUM(s.SALE_VAL)/100000,0) AS SALE_V,\n"
               "  COALESCE(SUM(s.GM_VAL)/100000,0) AS GM_V\n"
               f"FROM {SCHEMA}.{self.stock_source} s JOIN {PROD_MASTER} p ON p.ARTICLE_NUMBER = s.MATNR::VARCHAR\n"
               f"WHERE p.SEG IN ('APP','GM') AND ({' OR '.join(ors)}){where}\n"
               "GROUP BY 1, 2, 3, 4, 5")
        df = _read(sql, params)
        if not df.empty:
            df["STOCK_DATE"] = pd.to_datetime(df["STOCK_DATE"]).dt.date.astype(str)
        return df

    # ── product / masters ──────────────────────────────────────────────────────
    def grouping_columns(self) -> list[str]:
        """ARS /config/grouping-columns: the grouping columns the product view carries,
        in its column order."""
        rows = sfdb.query(
            "SELECT COLUMN_NAME FROM V2RETAIL.INFORMATION_SCHEMA.COLUMNS "
            "WHERE TABLE_SCHEMA = 'AKS_ARS_CONT' AND TABLE_NAME = 'VW_MASTER_PRODUCT' "
            "ORDER BY ORDINAL_POSITION", warehouse=READ_WH)
        cols = [r["COLUMN_NAME"] for r in rows if r["COLUMN_NAME"] in VALID_GROUPING]
        return cols or ["MACRO_MVGR"]

    def grouping_dtype(self, gc: str) -> str:
        """The SQL Server type ARS saw for the column — what decides numeric merge keys."""
        return "bigint" if _gc(gc) in NUMERIC_GROUPING else "varchar"

    def ssn_values(self) -> list[str]:
        rows = sfdb.query(f"SELECT DISTINCT SSN FROM {PROD_MASTER} WHERE SSN IS NOT NULL AND SSN <> '' "
                          "ORDER BY SSN", warehouse=READ_WH)
        return [str(r["SSN"]) for r in rows]

    def majcats(self, gc: str) -> list[str]:
        if gc not in VALID_GROUPING:
            gc = "MACRO_MVGR"
        rows = sfdb.query(f"SELECT DISTINCT MAJ_CAT FROM {SCHEMA}.MASTER_HIER_{gc} "
                          "WHERE SEG IN ('APP','GM') ORDER BY MAJ_CAT", warehouse=READ_WH)
        return [r["MAJ_CAT"] for r in rows]

    def master_columns(self, gc: str) -> list[str]:
        """contrib.py _get_master_columns: MASTER_HIER_<gc> columns minus UPLOAD_DATETIME."""
        rows = sfdb.query(
            "SELECT COLUMN_NAME FROM V2RETAIL.INFORMATION_SCHEMA.COLUMNS "
            "WHERE TABLE_SCHEMA = 'AKS_ARS_CONT' AND TABLE_NAME = @t ORDER BY ORDINAL_POSITION",
            {"t": f"MASTER_HIER_{_gc(gc)}"}, warehouse=READ_WH)
        return [r["COLUMN_NAME"] for r in rows if r["COLUMN_NAME"].upper() != "UPLOAD_DATETIME"]

    def master_grid(self, gc: str, majcats: list[str]) -> pd.DataFrame:
        """contrib.py:751-762 — every store in the store plan x every hierarchy row."""
        cols = self.master_columns(gc)
        params, where = {}, "1=1"
        if majcats:
            ph = []
            for i, m in enumerate(majcats):
                params[f"mj{i}"] = m
                ph.append(f"@mj{i}")
            where = f"A.MAJ_CAT IN ({', '.join(ph)})"
        sel = ", ".join(f"A.{_q(c)}" for c in cols)
        g = _gc(gc)
        src = f"{SCHEMA}.MASTER_HIER_{g}"
        if self.majcat_source == "planning":
            # [DFS] (user, 28-Nov-2026) an 'NA' row per MAJ_CAT (vendor: code 0, name 'NA'), the
            # hierarchy columns copied from one of that MAJ_CAT's rows, MERCH_INPUT empty - so sale
            # with no grouping value (article missing from the ARS master, no planning value)
            # stays in the store and company totals. See history_sql.planning_grouping_expr.
            na_val = "0" if g in NUMERIC_GROUPING else "'NA'"
            def na_col(c):
                cu = c.upper()
                if cu == g:
                    return f"{na_val} AS {_q(c)}"
                if cu == "M_VND_NM" and g == "M_VND_CD":
                    return f"'NA' AS {_q(c)}"
                if cu == "MERCH_INPUT":
                    return f"NULL AS {_q(c)}"
                return _q(c)
            plain = ", ".join(_q(c) for c in cols)
            src = (f"(SELECT {plain} FROM {SCHEMA}.MASTER_HIER_{g} UNION ALL "
                   f"SELECT {', '.join(na_col(c) for c in cols)} FROM {SCHEMA}.MASTER_HIER_{g} h "
                   f"WHERE NOT EXISTS (SELECT 1 FROM {SCHEMA}.MASTER_HIER_{g} x "
                   f"WHERE x.MAJ_CAT = h.MAJ_CAT AND x.{_q(g)} = {na_val}) "
                   f"QUALIFY ROW_NUMBER() OVER (PARTITION BY MAJ_CAT ORDER BY {_q(g)}) = 1)")
        return _read(
            f"SELECT B.ST_CD, B.ST_NM, {sel} FROM {src} A "
            f"CROSS JOIN {SCHEMA}.MASTER_STORE_PLAN B WHERE {where}", params)

    def avg_density(self) -> pd.DataFrame:
        return _read(f"SELECT * FROM {SCHEMA}.MASTER_AVG_DENSITY")

    def store_plan(self) -> pd.DataFrame:
        return _read(
            f"SELECT ST_CD, APF, STATUS, REF_ST_CD, REF_ST_NM, REF_GRP_NEW, REF_GRP_OLD "
            f"FROM {SCHEMA}.MASTER_STORE_PLAN")

    # ── presets / mappings / assignments ───────────────────────────────────────
    def presets(self) -> list[dict]:
        rows = sfdb.query(f"SELECT PRESET_NAME, PRESET_TYPE, DESCRIPTION, CONFIG_JSON, SEQUENCE_ORDER "
                          f"FROM {SCHEMA}.CONT_PRESETS ORDER BY SEQUENCE_ORDER", warehouse=READ_WH)
        return [{"preset_name": r["PRESET_NAME"], "preset_type": r["PRESET_TYPE"],
                 "description": r["DESCRIPTION"],
                 "config": json.loads(r["CONFIG_JSON"]) if r["CONFIG_JSON"] else {},
                 "sequence_order": r["SEQUENCE_ORDER"]} for r in rows]

    def ensure_l30d(self) -> None:
        sfdb.execute(
            f"INSERT INTO {SCHEMA}.CONT_PRESETS (PRESET_NAME, PRESET_TYPE, DESCRIPTION, CONFIG_JSON, SEQUENCE_ORDER) "
            "SELECT 'L30D', 'L30D', 'Last 30 days', @cfg, 0 "
            f"WHERE NOT EXISTS (SELECT 1 FROM {SCHEMA}.CONT_PRESETS WHERE PRESET_NAME = 'L30D')",
            {"cfg": json.dumps({"months": [], "avg_days": 30, "kpi_type": "L30D"})})

    def save_preset(self, name: str, cfg: dict, description: str, kpi_type: str) -> None:
        """contrib.py save_preset: update in place, or append at the end of the sequence."""
        cfg_json = json.dumps(cfg)
        n = sfdb.execute(f"UPDATE {SCHEMA}.CONT_PRESETS SET CONFIG_JSON = @cfg, DESCRIPTION = @d, "
                         f"MODIFIED_DATE = {NOW_IST} WHERE PRESET_NAME = @n",
                         {"cfg": cfg_json, "d": description, "n": name})
        if not n:
            sfdb.execute(
                f"INSERT INTO {SCHEMA}.CONT_PRESETS (PRESET_NAME, PRESET_TYPE, DESCRIPTION, CONFIG_JSON, SEQUENCE_ORDER) "
                f"SELECT @n, @t, @d, @cfg, COALESCE(MAX(SEQUENCE_ORDER), 0) + 1 FROM {SCHEMA}.CONT_PRESETS",
                {"n": name, "t": kpi_type, "d": description, "cfg": cfg_json})

    def delete_preset(self, name: str) -> None:
        sfdb.execute(f"DELETE FROM {SCHEMA}.CONT_PRESETS WHERE PRESET_NAME = @n", {"n": name})

    def reorder_presets(self, names: list[str]) -> None:
        if not names:
            return
        vals = ", ".join(f"(@n{i}, {i + 1})" for i in range(len(names)))
        sfdb.execute(
            f"UPDATE {SCHEMA}.CONT_PRESETS p SET SEQUENCE_ORDER = v.S, MODIFIED_DATE = {NOW_IST} "
            f"FROM (SELECT column1 AS N, column2 AS S FROM VALUES {vals}) v WHERE p.PRESET_NAME = v.N",
            {f"n{i}": n for i, n in enumerate(names)})

    def mappings(self) -> list[dict]:
        rows = sfdb.query(f"SELECT MAPPING_NAME, MAPPING_JSON, FALLBACK_JSON, DESCRIPTION "
                          f"FROM {SCHEMA}.CONT_MAPPINGS ORDER BY MAPPING_NAME", warehouse=READ_WH)
        return [{"mapping_name": r["MAPPING_NAME"],
                 "suffix_mapping": json.loads(r["MAPPING_JSON"]) if r["MAPPING_JSON"] else {},
                 "fallback_suffixes": json.loads(r["FALLBACK_JSON"]) if r["FALLBACK_JSON"] else [],
                 "description": r["DESCRIPTION"]} for r in rows]

    def mappings_raw(self) -> dict:
        """contrib.py:1348 — {name: {suffix_mapping, fallback_suffixes}} for the engine."""
        return {m["mapping_name"]: {"suffix_mapping": m["suffix_mapping"],
                                    "fallback_suffixes": m["fallback_suffixes"]} for m in self.mappings()}

    def save_mapping(self, name: str, suffix_mapping: dict, fallback: list, description: str) -> None:
        p = {"n": name, "mj": json.dumps(suffix_mapping), "fj": json.dumps(fallback), "d": description}
        n = sfdb.execute(f"UPDATE {SCHEMA}.CONT_MAPPINGS SET MAPPING_JSON = @mj, FALLBACK_JSON = @fj, "
                         f"DESCRIPTION = @d, MODIFIED_DATE = {NOW_IST} WHERE MAPPING_NAME = @n", p)
        if not n:
            sfdb.execute(f"INSERT INTO {SCHEMA}.CONT_MAPPINGS (MAPPING_NAME, MAPPING_JSON, FALLBACK_JSON, "
                         "DESCRIPTION) VALUES (@n, @mj, @fj, @d)", p)

    def delete_mapping(self, name: str) -> None:
        sfdb.execute(f"DELETE FROM {SCHEMA}.CONT_MAPPINGS WHERE MAPPING_NAME = @n", {"n": name})

    def assignments(self) -> list[dict]:
        rows = sfdb.query(f"SELECT ID, COL_NAME, MAPPING_NAME, PREFIX, TARGET, IS_ACTIVE "
                          f"FROM {SCHEMA}.CONT_MAPPING_ASSIGNMENTS ORDER BY ID", warehouse=READ_WH)
        return [{"id": int(r["ID"]), "col_name": r["COL_NAME"], "mapping_name": r["MAPPING_NAME"],
                 "prefix": r["PREFIX"], "target": r["TARGET"], "is_active": bool(r["IS_ACTIVE"])}
                for r in rows]

    def assignments_for_run(self) -> list[dict]:
        """contrib.py:1336-1347 — the active assignment(s), else all of them (legacy mode)."""
        rows = self.assignments()
        active = [r for r in rows if r["is_active"]]
        if active:
            logger.info(f"[ars-cont] Using active assignment(s): {len(active)} row(s)")
            return active
        logger.info(f"[ars-cont] No active assignment — fallback to all {len(rows)} row(s) (legacy mode)")
        return rows

    def assignment_col_names(self) -> list[str]:
        """contrib.py:889-897 — col_name of active rows then the rest, each by id desc."""
        rows = sorted(self.assignments(), key=lambda r: -r["id"])
        return ([r["col_name"] for r in rows if r["is_active"] and r["col_name"]]
                + [r["col_name"] for r in rows if not r["is_active"] and r["col_name"]])

    def save_assignment(self, col_name: str, mapping_name: str, prefix: str, target: str) -> None:
        sfdb.execute(f"INSERT INTO {SCHEMA}.CONT_MAPPING_ASSIGNMENTS (COL_NAME, MAPPING_NAME, PREFIX, TARGET) "
                     "VALUES (@c, @m, @p, @t)", {"c": col_name, "m": mapping_name, "p": prefix, "t": target})

    def delete_assignment(self, aid: int) -> None:
        sfdb.execute(f"DELETE FROM {SCHEMA}.CONT_MAPPING_ASSIGNMENTS WHERE ID = @id", {"id": int(aid)})

    def activate_assignment(self, aid: int) -> bool:
        if not sfdb.query(f"SELECT 1 FROM {SCHEMA}.CONT_MAPPING_ASSIGNMENTS WHERE ID = @id", {"id": int(aid)}):
            return False
        sfdb.execute(f"UPDATE {SCHEMA}.CONT_MAPPING_ASSIGNMENTS SET IS_ACTIVE = (ID = @id), "
                     f"MODIFIED_DATE = {NOW_IST}", {"id": int(aid)})
        return True

    def clear_active_assignment(self) -> None:
        sfdb.execute(f"UPDATE {SCHEMA}.CONT_MAPPING_ASSIGNMENTS SET IS_ACTIVE = FALSE")

    # ── result tables ──────────────────────────────────────────────────────────
    def latest_company_table(self, gc: str) -> Optional[str]:
        """contrib.py:1031-1042 — the newest CONT_PERCENTAGE_<gc>_CO_* by name."""
        safe = _gc(gc).upper().replace(" ", "_").replace("-", "_")
        rows = sfdb.query(
            "SELECT TABLE_NAME FROM V2RETAIL.INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = 'AKS_ARS_CONT' "
            "AND STARTSWITH(TABLE_NAME, @p) ORDER BY TABLE_NAME DESC LIMIT 1",
            {"p": f"{TABLE_PREFIX}_{safe}_CO_"}, warehouse=READ_WH)
        return rows[0]["TABLE_NAME"] if rows else None

    def read_table(self, name: str, cols: Optional[list[str]] = None) -> pd.DataFrame:
        sel = ", ".join(_q(c) for c in cols) if cols else "*"
        return _read(f"SELECT {sel} FROM {SCHEMA}.{_q(_result_table(name))}")

    def save_result(self, df: pd.DataFrame, table_name: str, progress_cb=None) -> int:
        """contrib.py _save_to_db: create the per-run table (FLOAT for numbers, text
        otherwise) and load the frame. Column names keep their ARS spelling
        ("INITIAL AUTO CONT%|L30D"), so they are quoted identifiers."""
        from snowflake.connector.pandas_tools import write_pandas

        table_name = _result_table(table_name)
        out = df.copy()
        out.replace([np.inf, -np.inf], np.nan, inplace=True)
        for c in out.select_dtypes(include=["float32"]).columns:
            out[c] = out[c].astype("float64")
        for c in out.select_dtypes(include=["float64", "float"]).columns:
            out[c] = out[c].round(4)
        defs = []
        for c in out.columns:
            if pd.api.types.is_float_dtype(out[c].dtype) or pd.api.types.is_integer_dtype(out[c].dtype):
                defs.append(f"{_q(c)} FLOAT")
                out[c] = out[c].astype("float64")
            else:
                defs.append(f"{_q(c)} VARCHAR")
                out[c] = out[c].map(lambda v: None if v is None or (isinstance(v, float) and np.isnan(v)) else str(v))
        with sfdb.session(schema="AKS_ARS_CONT") as conn:
            conn.cursor().execute(f"CREATE TABLE IF NOT EXISTS {SCHEMA}.{_q(table_name)} ({', '.join(defs)})")
            ok, _, nrows, _ = write_pandas(conn, out, table_name, database="V2RETAIL", schema="AKS_ARS_CONT",
                                           quote_identifiers=True, chunk_size=50_000)
            if not ok:
                raise RuntimeError(f"write_pandas failed for {table_name}")
        if progress_cb:
            progress_cb(len(out), len(out))
        return int(nrows)

    # ── job records (contrib.py _persist_job / _load_persisted_jobs) ───────────
    def persist_job(self, job: dict) -> None:
        p = {"id": job["id"], "status": job.get("status", ""), "label": job.get("label", ""),
             "payload": json.dumps(job.get("payload", {}), default=str),
             "log": json.dumps(job.get("log", []), default=str), "duration": job.get("duration"),
             "sr": job.get("store_rows", 0) or 0, "cr": job.get("company_rows", 0) or 0,
             "sf": job.get("store_file"), "cf": job.get("company_file"), "err": job.get("error"),
             "by": job.get("created_by")}
        n = sfdb.execute(
            f"UPDATE {SCHEMA}.CONT_JOBS SET STATUS = @status, LOG_JSON = @log, DURATION = @duration, "
            "STORE_ROWS = @sr, COMPANY_ROWS = @cr, STORE_FILE = @sf, COMPANY_FILE = @cf, ERROR = @err, "
            f"FINISHED_AT = IFF(@status IN ('completed','failed','cancelled'), {NOW_IST}, FINISHED_AT) "
            "WHERE JOB_ID = @id", {k: v for k, v in p.items() if k not in ("label", "payload", "by")})
        if not n:
            sfdb.execute(
                f"INSERT INTO {SCHEMA}.CONT_JOBS (JOB_ID, STATUS, LABEL, PAYLOAD_JSON, LOG_JSON, DURATION, "
                "STORE_ROWS, COMPANY_ROWS, STORE_FILE, COMPANY_FILE, ERROR, CREATED_BY) "
                "VALUES (@id, @status, @label, @payload, @log, @duration, @sr, @cr, @sf, @cf, @err, @by)", p)

    def load_jobs(self) -> list[dict]:
        rows = sfdb.query(f"SELECT JOB_ID, STATUS, LABEL, PAYLOAD_JSON, LOG_JSON, DURATION, STORE_ROWS, "
                          f"COMPANY_ROWS, STORE_FILE, COMPANY_FILE, ERROR, CREATED_AT, FINISHED_AT "
                          f"FROM {SCHEMA}.CONT_JOBS ORDER BY CREATED_AT DESC", warehouse=READ_WH)
        return [{"id": r["JOB_ID"], "status": r["STATUS"], "label": r["LABEL"],
                 "log": json.loads(r["LOG_JSON"]) if r["LOG_JSON"] else [],
                 "duration": r["DURATION"], "store_rows": r["STORE_ROWS"] or 0,
                 "company_rows": r["COMPANY_ROWS"] or 0, "store_file": r["STORE_FILE"],
                 "company_file": r["COMPANY_FILE"], "error": r["ERROR"],
                 "created_at": r["CREATED_AT"].isoformat() if r["CREATED_AT"] else None,
                 "finished_at": r["FINISHED_AT"].isoformat() if r["FINISHED_AT"] else None,
                 "progress": "done",
                 "payload": json.loads(r["PAYLOAD_JSON"]) if r["PAYLOAD_JSON"] else {},
                 "store_columns": [], "company_columns": [], "store_preview": [], "company_preview": []}
                for r in rows]

    def delete_job(self, job_id: str) -> None:
        sfdb.execute(f"DELETE FROM {SCHEMA}.CONT_JOBS WHERE JOB_ID = @id", {"id": job_id})

    # ── result-table reads for Review / Report / exports ───────────────────────
    def list_result_tables(self) -> list[str]:
        rows = sfdb.query("SELECT TABLE_NAME FROM V2RETAIL.INFORMATION_SCHEMA.TABLES "
                          "WHERE TABLE_SCHEMA = 'AKS_ARS_CONT' AND STARTSWITH(TABLE_NAME, @p) ORDER BY TABLE_NAME",
                          {"p": f"{TABLE_PREFIX}_"}, warehouse=READ_WH)
        return [r["TABLE_NAME"] for r in rows if RESULT_TABLE_RE.match(r["TABLE_NAME"])]

    def table_columns(self, name: str) -> list[str]:
        rows = sfdb.query("SELECT COLUMN_NAME FROM V2RETAIL.INFORMATION_SCHEMA.COLUMNS "
                          "WHERE TABLE_SCHEMA = 'AKS_ARS_CONT' AND TABLE_NAME = @t ORDER BY ORDINAL_POSITION",
                          {"t": _result_table(name)}, warehouse=READ_WH)
        return [r["COLUMN_NAME"] for r in rows]

    def numeric_columns(self, name: str) -> list[str]:
        """The table's NUMBER / FLOAT columns, from its own types (not a sample's dtypes)."""
        rows = sfdb.query("SELECT COLUMN_NAME FROM V2RETAIL.INFORMATION_SCHEMA.COLUMNS "
                          "WHERE TABLE_SCHEMA = 'AKS_ARS_CONT' AND TABLE_NAME = @t "
                          "AND DATA_TYPE IN ('NUMBER', 'FLOAT', 'DECIMAL', 'NUMERIC', 'INT', 'INTEGER', 'BIGINT', 'DOUBLE', 'REAL') "
                          "ORDER BY ORDINAL_POSITION", {"t": _result_table(name)}, warehouse=READ_WH)
        return [r["COLUMN_NAME"] for r in rows]

    def drop_result_table(self, name: str) -> None:
        sfdb.execute(f"DROP TABLE IF EXISTS {SCHEMA}.{_q(_result_table(name))}")

    @staticmethod
    def where_in(filters: dict, table_cols, params: dict, extra: Optional[list[str]] = None) -> str:
        """contrib.py _build_where_clause: `col IN (...)` per filter on an existing column,
        ANDed. Values are binds, columns are quoted identifiers checked against the table."""
        parts = list(extra or [])
        for col, vals in (filters or {}).items():
            if not vals or not isinstance(vals, list) or col not in table_cols:
                continue
            ph = []
            for v in vals:
                k = f"w{len(params)}"
                params[k] = str(v)
                ph.append(f"@{k}")
            parts.append(f"{_q(col)}::VARCHAR IN ({', '.join(ph)})")
        return " AND ".join(parts)

    def count(self, name: str, where: str = "", params: Optional[dict] = None) -> int:
        w = f" WHERE {where}" if where else ""
        return int(sfdb.scalar(_pct(f"SELECT COUNT(*) FROM {SCHEMA}.{_q(_result_table(name))}{w}", params),
                               params or {}, warehouse=READ_WH) or 0)

    def select(self, name: str, cols: Optional[list[str]] = None, where: str = "", params: Optional[dict] = None,
               order_by: Optional[str] = None, limit: Optional[int] = None, offset: int = 0) -> pd.DataFrame:
        sel = ", ".join(_q(c) for c in cols) if cols else "*"
        sql = f"SELECT {sel} FROM {SCHEMA}.{_q(_result_table(name))}"
        if where:
            sql += f" WHERE {where}"
        if order_by:
            sql += f" ORDER BY {_q(order_by)}"
        if limit is not None:
            sql += f" LIMIT {int(limit)} OFFSET {int(offset)}"
        return _read(_pct(sql, params), params or {})

    def iter_chunks(self, name: str, where: str = "", params: Optional[dict] = None, share_round: bool = False):
        """The table (filtered) as a stream of DataFrames — for CSV / ZIP exports.

        share_round: every "...CONT%..." column comes back at 4 decimals rounded so each
        share group still totals what it did (1.0000): plain rounding of the shares
        lands a MAJ_CAT on 0.9999 / 1.0001. Largest remainder, per ST_CD (else RDC_CD) x MAJ_CAT,
        over the whole table before the filter, so a filtered export rounds the same way."""
        w = f" WHERE {where}" if where else ""
        src = f"{SCHEMA}.{_q(_result_table(name))}"
        if share_round:
            cols = self.table_columns(name)
            keys = [k for k in (("ST_CD" if "ST_CD" in cols else "RDC_CD" if "RDC_CD" in cols else None),
                                "MAJ_CAT") if k and k in cols]
            if keys and any("CONT%" in c for c in cols):
                part = "PARTITION BY " + ", ".join(_q(k) for k in keys)
                sel = []
                for c in cols:
                    if "CONT%" not in c:
                        sel.append(_q(c))
                        continue
                    v = f"{_q(c)}::FLOAT"
                    sel.append(
                        f"IFF({v} IS NULL, NULL, (FLOOR({v} * 10000) + IFF(ROW_NUMBER() OVER ({part} "
                        f"ORDER BY {v} * 10000 - FLOOR({v} * 10000) DESC NULLS LAST, {v} DESC NULLS LAST) <= "
                        f"ROUND(SUM({v}) OVER ({part}) * 10000) - SUM(FLOOR({v} * 10000)) OVER ({part}), 1, 0)) / 10000) "
                        f"AS {_q(c)}")
                src = f"(SELECT {', '.join(sel)} FROM {src})"
        text, binds = sfdb.bind_named(_pct(f"SELECT * FROM {src}{w}", params), params or {})
        with sfdb.session() as conn:
            cur = conn.cursor()
            cur.execute(text, binds)
            for batch in cur.fetch_pandas_batches():
                yield batch

    def sums(self, name: str, cols: list[str], where: str = "", params: Optional[dict] = None) -> dict:
        """SUM of each column over the rows the WHERE keeps - the Review grid's total row
        (user, 28-Nov-2026). Columns are quoted identifiers the caller took from the table."""
        if not cols:
            return {}
        w = f" WHERE {where}" if where else ""
        sel = ", ".join(f"SUM({_q(c)}) AS {_q('S' + str(i))}" for i, c in enumerate(cols))
        row = sfdb.query(_pct(f"SELECT {sel} FROM {SCHEMA}.{_q(_result_table(name))}{w}", params),
                         params or {}, warehouse=READ_WH)
        r = row[0] if row else {}
        return {c: (None if r.get(f"S{i}") is None else float(r.get(f"S{i}"))) for i, c in enumerate(cols)}

    def distinct(self, name: str, col: str, where: str = "", params: Optional[dict] = None) -> list:
        w = f" AND {where}" if where else ""
        # As text, exactly as where_in compares it ("col"::VARCHAR IN ...): a FLOAT vendor
        # code offered as str(203161.0) = '203161.0' would never match '203161'.
        rows = sfdb.query(_pct(f"SELECT DISTINCT {_q(col)}::VARCHAR AS V FROM {SCHEMA}.{_q(_result_table(name))} "
                               f"WHERE {_q(col)} IS NOT NULL{w} ORDER BY 1", params),
                          params or {}, warehouse=READ_WH)
        return [r["V"] for r in rows]

    # ── Report cockpit merchant overrides (ARS Cont_Report_Merch) ──────────────
    def cockpit_merch(self, table_name: str) -> dict:
        rows = sfdb.query(f"SELECT MAJ_CAT, VENDOR_CD, MERCH_INPUT FROM {SCHEMA}.CONT_REPORT_MERCH "
                          "WHERE TABLE_NAME = @t", {"t": table_name}, warehouse=READ_WH)
        return {(str(r["MAJ_CAT"]), str(r["VENDOR_CD"])): float(r["MERCH_INPUT"])
                for r in rows if r["MERCH_INPUT"] is not None}

    def save_cockpit_merch(self, table_name: str, maj_cat: str, items: list[dict], user: str) -> int:
        saved = 0
        for it in items:
            sfdb.execute(
                f"MERGE INTO {SCHEMA}.CONT_REPORT_MERCH tgt "
                "USING (SELECT @tn AS TABLE_NAME, @mc AS MAJ_CAT, @vc AS VENDOR_CD) src "
                "ON tgt.TABLE_NAME = src.TABLE_NAME AND tgt.MAJ_CAT = src.MAJ_CAT AND tgt.VENDOR_CD = src.VENDOR_CD "
                f"WHEN MATCHED THEN UPDATE SET MERCH_INPUT = @v, MODIFIED_BY = @u, MODIFIED_AT = {NOW_IST} "
                "WHEN NOT MATCHED THEN INSERT (TABLE_NAME, MAJ_CAT, VENDOR_CD, MERCH_INPUT, MODIFIED_BY) "
                "VALUES (@tn, @mc, @vc, @v, @u)",
                {"tn": table_name, "mc": maj_cat, "vc": str(it.get("vendor_cd")),
                 "v": it.get("merch_input"), "u": user})
            saved += 1
        return saved
