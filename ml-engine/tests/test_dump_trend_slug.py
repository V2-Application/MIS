"""24-Dec-2026: the TR_ trend columns were in no dump, and the W_ / Z_ stored copies were blank (no Snowflake needed)."""
import json
import unittest
from unittest import mock

from app.api import dumps as D
from app.routes import sf_mis_report as M
from app.routes import sf_day_trend as T

DEFN = {"group_by": ["ST_CD", "MAJ_CAT"], "filters": {}}


class SlugGoesWithTheDefinition(unittest.TestCase):
    def test_snapshot(self):
        for filters in ({}, {"ST_CD": ["HA10"]}, {"DIV": ["KIDS"]}):
            with mock.patch.object(D, "mis_post_json", return_value={"table": "X", "columns": ["ST_CD"]}) as p:
                D.mis_dump_snapshot({"errors": []}, DEFN, {**DEFN, "filters": filters}, filters, "a", "b", "st-mj")
            self.assertTrue(p.call_args_list)
            for c in p.call_args_list:
                self.assertEqual(c.args[1]["slug"], "st-mj")

    def test_write_file_and_slice_and_pack(self):
        class Stop(Exception):
            pass
        snap = {"defn": DEFN, "pre": [], "columns": ["ST_CD"]}
        for s in (None, snap):
            with mock.patch.object(D, "mis_post", side_effect=Stop) as p, self.assertRaises(Stop):
                D.mis_write_file({}, defn=DEFN, slug="st-mj", frm="a", to="b", filters={}, colFilters=[],
                                 suffix="", useTemplate=False, base=".", rowCap=5, snap=s)
            self.assertEqual(p.call_args.args[1]["slug"], "st-mj")
        with mock.patch.object(D, "post_stream", side_effect=Stop) as p, self.assertRaises(Stop):
            D.mis_slice_export({}, defn=DEFN, slug="st-mj", frm="a", to="b", colFilters=[], levels=["ST_CD"], base=".")
        self.assertEqual(p.call_args.args[1]["slug"], "st-mj")
        with mock.patch.object(D, "mis_post", side_effect=Stop) as p, self.assertRaises(Stop):
            D.mis_pack_plan(DEFN, "ST_CD", "a", "b", [], 5, snap=snap, slug="st-mj")
        self.assertEqual(p.call_args.args[1]["slug"], "st-mj")


class StoredCopyAsksForItsOwnKpis(unittest.TestCase):
    def test_report_saved_with_other_kpis(self):
        for key in ("dtw", "flf"):
            cur = mock.Mock()
            cur.fetchone.side_effect = [(json.dumps({"measures": ["SP_X_GP_PSF"], "group_by": ["ST_CD"]}),), (1, None)]
            with mock.patch.object(T, "view_body", return_value="SELECT 1") as vb:
                M._win_refresh(cur, key)
            self.assertEqual(set(vb.call_args.args[0]["measures"]), {m for _c, m, _v in M._win_spec(key)[3]})
            sql = next(c.args[0] for c in cur.execute.call_args_list if "CREATE OR REPLACE" in c.args[0])
            self.assertNotIn("CAST(NULL", sql)


if __name__ == "__main__":
    unittest.main()
