"""One build a day: Snowflake's background upkeep (LAST_ALTERED moves, no row does) must not rebuild a report,
and any real change of the data must.

Run from ml-engine:  python -m unittest tests.test_mis_snapshot_fingerprint
"""
import unittest
from unittest import mock

from app.routes import mis_snapshot as M

STOCK, SALE, OTHER = "BRONZE.DAY_WISE_ST_VAR_STOCK", "BRONZE.DAY_WISE_ST_VAR_SALE", "BRONZE.ZDISC_ARTL"
SQL = f"SELECT 1 FROM V2RETAIL.{STOCK} a JOIN v2retail.bronze.day_wise_st_var_sale b JOIN V2RETAIL.{OTHER} c"


class Cur:
    """A tiny Snowflake: contents and LAST_ALTERED per table."""

    def __init__(self):
        self.rows = {STOCK: (100, "05:36", "05:36", 7, 70), SALE: (10, "05:35", "05:35", 1, 2, 3, 4)}
        self.altered = {STOCK: "05:36", SALE: "05:35", OTHER: "07:04"}
        self.broken, self.ran, self.out = set(), [], None

    def execute(self, sql):
        self.ran.append(sql)
        if "INFORMATION_SCHEMA" in sql:
            if "INFO" in self.broken:
                raise RuntimeError("down")
            self.out = (max([v for k, v in self.altered.items() if f"'{k}'" in sql], default=None),)
            return
        name = sql.rsplit("V2RETAIL.", 1)[1]
        if name in self.broken:
            raise RuntimeError("no such column")
        self.out = self.rows[name]

    def fetchone(self):
        return self.out


class Fingerprint(unittest.TestCase):
    def setUp(self):
        self.cur = Cur()
        self.before = self.fp()

    def fp(self, sql=SQL):
        return M._fingerprint(self.cur, sql)

    def test_background_upkeep_keeps_the_copy(self):
        self.cur.altered[STOCK] = "07:44"            # 31-Dec-2026
        self.cur.altered[SALE] = "07:50"
        self.assertEqual(self.fp(), self.before)

    def test_every_real_change_of_a_fact_rebuilds(self):
        for t in (STOCK, SALE):
            for i in range(len(self.cur.rows[t])):
                was = self.cur.rows[t]
                self.cur.rows[t] = was[:i] + ("changed",) + was[i + 1:]
                self.assertNotEqual(self.fp(), self.before, (t, i))
                self.cur.rows[t] = was
        self.assertEqual(self.fp(), self.before)

    def test_other_tables_still_go_by_last_altered(self):
        self.cur.altered[OTHER] = "07:30"
        self.assertNotEqual(self.fp(), self.before)

    def test_unreadable_fact_falls_back_to_last_altered(self):
        self.cur.broken.add(STOCK)
        a = self.fp()
        self.cur.altered[STOCK] = "07:44"
        self.assertNotEqual(self.fp(), a)

    def test_catalogue_down_still_sees_a_load(self):
        self.cur.broken.add("INFO")
        a = self.fp()
        self.cur.rows[STOCK] = (200,) + self.cur.rows[STOCK][1:]
        self.assertNotEqual(self.fp(), a)

    def test_switch_off(self):
        with mock.patch.object(M, "FACT_SIG", {}):
            self.cur.ran.clear()
            self.assertEqual(self.fp(), "07:04")
            self.assertEqual(len(self.cur.ran), 1)

    def test_report_without_the_facts_costs_nothing_more(self):
        self.cur.ran.clear()
        self.assertEqual(self.fp(f"SELECT 1 FROM V2RETAIL.{OTHER}"), "07:04")
        self.assertEqual(len(self.cur.ran), 1)
        self.assertEqual(self.fp("SELECT 1"), "")


if __name__ == "__main__":
    unittest.main()
