"""V2 Ask reads the V2Pulse library (app/api/ask_v2pulse.py) - 09-Dec-2026."""
import asyncio
import os
import unittest
from unittest import mock

os.environ.setdefault("JWT_SECRET", "unit-test-only")

from app.api import ask_v2pulse as a  # noqa: E402
from app.api import ceo_chat as cc  # noqa: E402
from app.v2pulse import bi_query, store  # noqa: E402

DS = {"code": "dg_service", "name": "DG service", "description": "Gensets", "status": "live", "updated_at": "x",
      "source_object": "V2RETAIL.PULSE.V_DG", "snapshot_dim": None, "refresh_note": "daily", "cache_seconds": 1,
      "dimensions": [{"key": "zone", "label": "Zone", "col": "ZONE", "type": "text"}],
      "measures": [{"key": "pending", "label": "Pending", "agg": "sum", "col": "PENDING"}]}
OK = {"user": {"id": 1, "permissions": ["v2pulse:view"]}}


def run(name, inp, ctx=OK):
    return asyncio.run(a.run(name, inp, ctx))


class Access(unittest.TestCase):
    def test_no_permission_no_data(self):
        with mock.patch.object(store, "_q") as q:
            out = run("v2pulse_find", {"text": "dg service"}, {"user": {"id": 1, "permissions": ["ceo:view"]}})
        self.assertIn("no access", out["note"])
        q.assert_not_called()

    def test_module_off(self):
        with mock.patch.dict(os.environ, {"FEATURE_V2PULSE": "false"}):
            self.assertIn("switched off", run("v2pulse_find", {"text": "dg"})["note"])


class Find(unittest.TestCase):
    def test_words(self):
        self.assertEqual(a._words("DG service report ka data dikhao"), ["dg", "service"])

    def test_ranks_and_resolves(self):
        def fake(sql, binds):
            if "V2PULSE_DATASET" in sql:
                return [{"kind": "dataset", "ref": "dg_service", "name": "DG service", "description": "", "tt": None, "tr": None}]
            if "V2PULSE_REPORT" in sql:
                return [{"kind": "report", "ref": "r1", "name": "DG tracker", "description": "", "tt": "dashboard", "tr": "d1"},
                        {"kind": "report", "ref": "r2", "name": "DG old", "description": "", "tt": "external", "tr": "https://x"}]
            return []
        with mock.patch.object(store, "_q", side_effect=fake), \
                mock.patch.object(store, "dashboard", return_value={"dataset_code": "dg_service"}):
            out = run("v2pulse_find", {"text": "dg", "kind": None})
        m = out["matches"]
        self.assertEqual(m[0]["dataset"], "dg_service")
        self.assertEqual(next(x for x in m if x["name"] == "DG tracker")["dataset"], "dg_service")
        self.assertTrue(next(x for x in m if x["name"] == "DG old")["opens_in_v2pulse"])

    def test_binds_not_text(self):
        seen = []
        with mock.patch.object(store, "_q", side_effect=lambda sql, b: seen.append((sql, b)) or []):
            run("v2pulse_find", {"text": "x' or 1=1 --", "kind": "dataset"})
        self.assertNotIn("1=1", seen[0][0])


class Query(unittest.TestCase):
    def test_goes_through_bi_query(self):
        with mock.patch.object(store, "dataset", return_value=DS), \
                mock.patch.object(bi_query.sfdb, "query", return_value=[{"D_ZONE": "EAST", "M_PENDING": 4}]) as q:
            out = run("v2pulse_query", {"dataset": "dg_service", "dims": ["zone"], "measures": ["pending"], "filters": [],
                                        "sort_by": "pending", "descending": True, "limit": 10})
        self.assertEqual(out["rows"], [["EAST", 4]])
        self.assertEqual(out["columns"], ["Zone", "Pending"])
        self.assertIn("V2RETAIL.PULSE.V_DG", q.call_args[0][0])

    def test_unknown_key_is_an_error_not_sql(self):
        with mock.patch.object(store, "dataset", return_value=DS), mock.patch.object(bi_query.sfdb, "query") as q:
            out = run("v2pulse_query", {"dataset": "dg_service", "dims": ["ZONE; drop"], "measures": [], "filters": [],
                                        "sort_by": None, "descending": True, "limit": 10})
        self.assertIn("error", out)
        q.assert_not_called()

    def test_unknown_dataset(self):
        with mock.patch.object(store, "dataset", return_value=None):
            self.assertIn("error", run("v2pulse_query", {"dataset": "nope"}))


class Wiring(unittest.TestCase):
    def test_tools_offered_and_dispatched(self):
        names = {t["name"] for t in cc.DATA_TOOLS}
        self.assertTrue(a.NAMES <= names)
        with mock.patch.object(a, "run", return_value={"ok": 1}) as r:
            self.assertEqual(asyncio.run(cc.run_data_tool("v2pulse_find", {"text": "dg"}, {"asof": "x", **OK})), {"ok": 1})
        r.assert_called_once()


if __name__ == "__main__":
    unittest.main()
