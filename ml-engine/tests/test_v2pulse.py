"""V2Pulse module - offline checks (no Snowflake): SQL builders bind every value and refuse unknown
identifiers, links resolve to in-module screens or V2Pulse, and the routes answer 403 without
v2pulse:view / v2pulse:admin.

Run:  venv\\Scripts\\python -m unittest tests.test_v2pulse -v   (from ml-engine)
"""
import json
import os
import unittest

os.environ.setdefault("JWT_SECRET", "unit-test-only")   # no real ml-engine/.env needed

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api import http as api_http
from app.api.http import ApiError
from app.api.security import require_auth
from app.v2pulse import bi_query, links, masters_query
from app.v2pulse import routes as v2routes

MASTER = {
    "code": "store-master", "source_object": "V2RETAIL.PULSE.MST_STORE",
    "columns": [
        {"name": "ST_CD", "label": "Store", "type": "text", "key": True, "searchable": True},
        {"name": "ST_NM", "label": "Name", "type": "text", "searchable": True},
        {"name": "AREA_SQFT", "label": "Area", "type": "number"},
        {"name": "OPEN_DT", "label": "Opened", "type": "date"},
        {"name": "bad name; drop", "label": "x", "type": "text"},
    ],
}

DATASET = {
    "code": "sales", "source_object": "V2RETAIL.PULSE.VW_SALES",
    "dimensions": [{"key": "store", "col": "ST_CD", "label": "Store"},
                   {"key": "day", "col": "BILL_DT", "label": "Day", "grain": "day"}],
    "measures": [{"key": "sale", "col": "NET_SALE", "agg": "sum", "format": "inr"},
                 {"key": "qty", "col": "QTY", "agg": "sum"},
                 {"key": "asp", "agg": "ratio", "num": "sale", "den": "qty"}],
}


class MastersSql(unittest.TestCase):
    def test_values_are_binds_not_text(self):
        evil = "x' or 1=1 --"
        fl = masters_query.parse_filters(json.dumps([
            {"col": "ST_NM", "op": "contains", "value": evil},
            {"col": "ST_CD", "op": "in", "value": ["HB01", "(Blanks)"]},
            {"col": "AREA_SQFT", "op": "gte", "value": "1500"},
        ]), MASTER)
        where, binds = masters_query.build_where(MASTER, "50%_off", fl)
        self.assertNotIn(evil, where)
        self.assertNotIn("HB01", where)
        self.assertIn("@f0", where)
        self.assertEqual(binds["f2"], 1500.0)
        self.assertEqual(binds["q"], "%50\\%\\_off%")            # LIKE wildcards escaped
        self.assertIn('"ST_CD" is null', where)                     # (Blanks) -> null / empty

    def test_unknown_column_or_operator_refused(self):
        for f in ({"col": "NOPE", "op": "eq", "value": "1"},
                  {"col": "bad name; drop", "op": "eq", "value": "1"},
                  {"col": "ST_CD", "op": "exec", "value": "1"}):
            with self.assertRaises(ApiError):
                masters_query.parse_filters(json.dumps([f]), MASTER)

    def test_number_filter_needs_number(self):
        fl = masters_query.parse_filters(json.dumps([{"col": "AREA_SQFT", "op": "gt", "value": "abc"}]), MASTER)
        with self.assertRaises(ApiError):
            masters_query.build_where(MASTER, "", fl)

    def test_bad_source_object_refused(self):
        with self.assertRaises(ApiError):
            masters_query._src({"source_object": "V2RETAIL.APP_AUTH.AUTH_USERS"})

    def test_order_by_falls_back_to_key(self):
        self.assertIn('"ST_CD" asc', masters_query.order_by(MASTER, "evil;--", "asc"))


class BiSql(unittest.TestCase):
    def test_query_binds_filter_values(self):
        q = bi_query.Query(dataset="sales", dims=["store"], measures=["sale", "asp"],
                           filters=[{"dim": "store", "op": "in", "values": ["HB01'; drop table x"]}])
        sql, binds, cols = bi_query.build_query(DATASET, q)
        self.assertNotIn("drop table", sql)
        self.assertIn("drop table", json.dumps(binds))
        self.assertIn("V2RETAIL.PULSE.VW_SALES", sql)
        self.assertIn("nullif(", sql)                                # ratio = num / nullif(den, 0)
        self.assertEqual([c["key"] for c in cols], ["store", "sale", "asp"])

    def test_unknown_field_refused(self):
        with self.assertRaises(ApiError):
            bi_query.build_query(DATASET, bi_query.Query(dataset="sales", dims=["nope"], measures=["sale"]))
        with self.assertRaises(ApiError):
            bi_query.build_query({**DATASET, "source_object": "x; drop"},
                                 bi_query.Query(dataset="sales", dims=["store"], measures=["sale"]))


class Links(unittest.TestCase):
    DID = "0b7c3f2e-1a2b-4c3d-8e9f-001122334455"

    def test_resolve(self):
        self.assertEqual(links.resolve(f"/reports/dynamic/{self.DID}", {self.DID}, set()), ("dashboard", self.DID))
        self.assertEqual(links.resolve("/masters/view/store-master", set(), {"store-master"}), ("master", "store-master"))
        t, ref = links.resolve("http://datacenter.v2rd.com:8875/reports/view/abc", set(), set())
        self.assertEqual((t, ref), ("external", links.EXTERNAL_BASE + "/reports/view/abc"))

    def test_only_http_links(self):
        self.assertIsNone(links.external("javascript:alert(1)"))
        self.assertIsNone(links.external("//evil.example"))
        self.assertEqual(links.external("https://example.com/a"), "https://example.com/a")


class RouteGates(unittest.TestCase):
    def _client(self, perms):
        app = FastAPI()
        api_http.install(app)
        app.include_router(v2routes.router, prefix="/api/v2pulse")
        app.dependency_overrides[require_auth] = lambda: {"id": 1, "username": "t", "permissions": perms}
        return TestClient(app)

    def test_no_view_is_403(self):
        c = self._client(["home:view"])
        for path in ("/api/v2pulse/config", "/api/v2pulse/trees", "/api/v2pulse/masters/store-master/rows",
                     "/api/v2pulse/me/favorites"):
            self.assertEqual(c.get(path).status_code, 403, path)
        self.assertEqual(c.post("/api/v2pulse/query", json={"dataset": "x", "report": "y"}).status_code, 403)

    def test_view_without_admin_is_403_on_admin(self):
        c = self._client(["v2pulse:view"])
        self.assertEqual(c.get("/api/v2pulse/admin/summary").status_code, 403)
        self.assertEqual(c.post("/api/v2pulse/admin/cache/clear").status_code, 403)

    def test_flag_default_on_jobs_off(self):
        # 09-Dec-2026: the module is ON unless FEATURE_V2PULSE=false; its daily job stays off by default
        import os
        from app import v2pulse
        old = os.environ.pop("FEATURE_V2PULSE", None)
        old_jobs = os.environ.pop("V2PULSE_JOBS_ENABLED", None)
        try:
            self.assertTrue(v2pulse.enabled())
            self.assertFalse(v2pulse.jobs_enabled())
            os.environ["FEATURE_V2PULSE"] = "false"
            self.assertFalse(v2pulse.enabled())
        finally:
            os.environ.pop("FEATURE_V2PULSE", None)
            if old is not None:
                os.environ["FEATURE_V2PULSE"] = old
            if old_jobs is not None:
                os.environ["V2PULSE_JOBS_ENABLED"] = old_jobs


if __name__ == "__main__":
    unittest.main()
