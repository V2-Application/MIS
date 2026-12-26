"""26-Dec-2026: the vertical Day Wise Trend layout - one row per grain x DATE (no Snowflake needed)."""
import unittest
from unittest import mock

from fastapi import HTTPException

from app.api import dumps as D
from app.routes import sf_day_trend as T
from app.routes import sf_day_trend_report as R
from app.routes import sf_day_trend_vertical as V

DEFN = {
    "layout": "vertical", "days": 30, "period": "day", "store_only": True, "stock_total": "add", "avg_fixture": 22,
    "group_by": ["ST_CD", "ST_NM", "MAJ_CAT", "SEG", "DIV", "SUB_DIV", "GEN_ART_NUMBER", "REG", "NEW_COLOR_CODE"],
    "stock_tags": ["0001", "0006"],
    "measures": ["SALE_Q", "SALE_V", "GM_V", *T.SPACE_ROW_KEYS, *T.SPACE_DAY_KEYS, "SP_X_STK_Q", "SALE_PSF"],
    "dim_filters": [{"col": "ST_STAT", "op": "ne", "v1": "IN-ACT"}]}
# The owner's workbook, less its second (blank) ST_NM.
SHEET = ["ST_CD", "GEN_ART_NUMBER", "MAJ_CAT", "SEG", "ST_NM", "REG", "DIV", "SUB_DIV", "NEW_COLOR_CODE", "DATE",
         "AVG-FIXTURE", "AVG-DENSITY", "PER-PC-AREA", "STR_K", "SALE_PSF", "TTL_STK_PSF", "GP_PSF", "SALE_AREA",
         "0001-STK-Q", "0001-STK-V", "0006-STK-Q", "0006-STK-V", "TOTAL-STK-Q", "TOTAL-STK-V", "SALE-Q", "SALE-V",
         "GM-V"]


def req(**k):
    d = R._clean_def(DEFN)
    return T.TrendReq(**{"layout": "vertical", "from_date": "2026-11-25", "to_date": "2026-12-25",
                         "group_by": d["group_by"], "stock_tags": d["stock_tags"], "measures": d["measures"],
                         "dim_conds": d["dim_filters"], "store_only": True, **k})


class Vertical(unittest.TestCase):
    def test_definition_keeps_only_one_day_columns(self):
        d = R._clean_def({**DEFN, "period": "month"})
        self.assertEqual((d["layout"], d["period"]), ("vertical", "day"))
        self.assertNotIn("SP_X_STK_Q", d["measures"])
        self.assertNotIn("SALE_PSF", d["measures"])
        self.assertNotIn("layout", R._clean_def({**DEFN, "layout": None}))
        with self.assertRaises(HTTPException):
            R._clean_def({**DEFN, "col_filters": [{"col": "SALE_Q", "op": "gt", "v1": 0}]})

    def test_columns_are_the_workbook(self):
        self.assertEqual(V.build(req(filters={"ST_CD": ["HB33"]}))[2], SHEET)

    def test_view_has_no_literal_day_and_31_days(self):
        sql = T.view_body(R._clean_def(DEFN))
        self.assertNotIn("2026-", sql)
        self.assertIn("DATEADD(day, -30, (SELECT D FROM __ANCHOR))", sql)
        self.assertIn('AS "DATE"', sql)
        self.assertNotIn("ORDER BY \"DATE\"", sql)

    def test_whole_estate_is_refused_before_it_runs(self):
        for bad in (req(), req(filters={"ST_CD": []})):
            with self.assertRaises(HTTPException):
                V.build(bad)
        V.build(req(search="1512"))
        V.build(req(dim_conds=[{"col": "ST_CD", "op": "eq", "v1": "HB33"}]))

    def test_sort_only_by_a_shown_column(self):
        f = {"ST_CD": ["HB33"]}
        self.assertIn('ORDER BY "SALE-Q" DESC NULLS LAST', V.build(req(filters=f, sort_col="SALE-Q", sort_dir="desc"))[0])
        self.assertNotIn("DROP", V.build(req(filters=f, sort_col='x" DROP'))[0])

    def test_dump_carries_the_layout_and_exports_per_value(self):
        job, bodies = {"errors": [], "files": 0}, []

        def post(path, body, **_k):
            r = mock.Mock()
            r.json.return_value = {"combos": [["HB33"], ["HA10"]]}
            return r

        def stream(path, body, **_k):
            bodies.append((path, body))
            return mock.Mock(ok=True)
        with mock.patch.object(D, "_job", return_value=job), mock.patch.object(D, "ensure_out_dir"), \
                mock.patch.object(D, "dump_params", return_value={"latest": "2026-12-25"}), \
                mock.patch.object(D, "dump_report_def", return_value={"slug": "x-v", "definition": R._clean_def(DEFN)}), \
                mock.patch.object(D, "mis_post", side_effect=post), mock.patch.object(D, "post_stream", side_effect=stream), \
                mock.patch.object(D, "pipe_to_file"), mock.patch.object(D, "_finish"), \
                mock.patch.object(D, "_part_write", side_effect=lambda j, p, produce: produce("t") or True):
            D._run_day_trend_dump("1", base=".", days=30, groupBy=[], stockTags=[], measures=[], colFilters=None,
                                  levels=["ST_CD"], format="csv", reportSlug="x-v", packRows=True, fastCsv=True)
        self.assertEqual(job["errors"], [])
        self.assertEqual([b["filters"]["ST_CD"] for _p, b in bodies], [["HB33"], ["HA10"]])
        self.assertTrue(all(b["layout"] == "vertical" and "/export?" in p for p, b in bodies))


if __name__ == "__main__":
    unittest.main()
