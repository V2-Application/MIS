"""MIS kinds the Planning app would also run are stored as mis_report (dump_engine.BORROWED_KINDS)."""
import json
import unittest
from unittest import mock

from app.api import dump_engine as E
from app.api import dump_sched_rules as R
from app.api import dump_scheduler as DS

# planning-service/src/config/appModule.js as deployed; it runs whatever is NOT here.
PLANNING_LEAVES_ALONE = {
    "mis_report", "inv_report", "vert_inv_build", "mis_day_load", "mis_health_check", "mis_var_po_load",
    "mis_month_stock_load", "mis_cc_rebuild", "bin_wise", "day_trend", "tna", "var_po_pend", "var_po_report",
    "scm_report", "alloc_gap", "stmj_gap"}


class Borrowed(unittest.TestCase):
    def test_no_kind_is_stored_under_a_name_planning_would_run(self):
        for k in E.MIS_VIEW_KINDS:
            stored, cfg = E.stored_kind(k, {"a": 1})
            self.assertIn(stored, PLANNING_LEAVES_ALONE, k)
            self.assertEqual(cfg.get("jobKind", stored), k)

    def test_written_borrowed_and_read_real(self):
        for kind, cfg in (("report_snapshot", {"reportId": 7, "waitMinutes": 0, "jobKind": "x"}), ("mis_freshness_check", {"emailTo": ""})):
            v = R.validate({"name": "A", "viewKind": kind, "cronExpr": "30 7 * * *", "enabled": True, "config": cfg}, lambda o: [])
            self.assertTrue(v["ok"], v)
            sh = {"roles": None, "vis": None, "users": None, "everyone": None}
            p = DS._write_params(v["data"], sh, "o", {})
            self.assertEqual((p["vk"], json.loads(p["cfg"])["jobKind"]), ("mis_report", kind))
        self.assertIn("jobKind", DS.SCHED_COLS)

    def test_a_snapshot_job_still_dispatches_as_one(self):
        dm = mock.Mock()
        with mock.patch.object(E, "_dumps", return_value=dm):
            E._dispatch("report_snapshot", {"reportId": 7, "waitMinutes": 0, "jobKind": "report_snapshot"})
            E._dispatch("mis_freshness_check", {"emailTo": "", "jobKind": "mis_freshness_check"})
        dm.start_mis.assert_not_called()
        dm.start_mis_freshness.assert_called_once()


if __name__ == "__main__":
    unittest.main()
