"""PO Variant, vertical: month_label MMM-YY shows DEC-26 in one column; without it nothing changes.

Run from ml-engine:  python -m unittest tests.test_var_po_month_label
"""
import unittest

from app.routes import sf_var_po as po, sf_var_po_report as R

DEF = {"layout": "MONTHS_V", "months": 12, "plan_level": "MAJ", "group_by": ["SEG", "MAJ_CAT"],
       "window": {"mode": "fixed", "to": "2026-12-31"}}


def build(**kw):
    return po._build(po.PoReq(**R.resolve(R._clean_def({**DEF, **kw}))))


class MonthLabel(unittest.TestCase):
    def test_on_one_named_month_column(self):
        sql, _c, _t, cols, dims, *_ = build(month_label="mmm-yy")
        self.assertEqual(dims, ["SEG", "MAJ_CAT", "DEL_MONTH"])
        self.assertNotIn("BAND", cols)
        self.assertIn("(0, 'CM', 'DEC-26'), (1, 'CM+1', 'JAN-27')", sql)
        self.assertIn("(11, 'CM+11', 'NOV-27')", sql)
        self.assertTrue(sql.endswith('ORDER BY "SEG", "MAJ_CAT", "__MI"'))      # by date, not A-Z

    def test_sorting_on_the_month_is_by_date(self):
        self.assertIn('ORDER BY "__MI" DESC', build(month_label="MMM-YY", sort_col="DEL_MONTH", sort_dir="desc")[0])

    def test_off_and_unknown_are_the_old_sheet(self):
        old = build()
        self.assertEqual(old[4], ["SEG", "MAJ_CAT", "BAND", "DEL_MONTH"])
        self.assertIn("(0, 'CM', '2026-12')", old[0])
        self.assertEqual(repr(build(month_label="X")), repr(old))

    def test_kept_only_where_it_means_something(self):
        self.assertEqual(R._clean_def({**DEF, "month_label": "MMM-YY"})["month_label"], "MMM-YY")
        self.assertNotIn("month_label", R._clean_def(DEF))
        self.assertNotIn("month_label", R._clean_def({**DEF, "layout": "MONTHS", "month_label": "MMM-YY"}))
        self.assertEqual(repr(build(layout="MONTHS", month_label="MMM-YY")), repr(build(layout="MONTHS")))

    def test_same_figures(self):
        self.assertEqual(build(month_label="MMM-YY")[6], build()[6])


if __name__ == "__main__":
    unittest.main()
