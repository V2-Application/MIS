"""Variant Art Export: the upload, the date, the filters and the job it saves."""
import datetime as dt
import unittest
from unittest import mock

from app import variant_export as V
from app.api import dump_sched_rules as R


class Upload(unittest.TestCase):
    def test_headings_in_any_order_and_optional_cells(self):
        keys, dup = V.parse_rows([["CLR", "Generic Article", "ST_CD", "Variant Article"],
                                  ["a_mix", 1210054449.0, "hb05", "1210054449001"], ["DARK GREY", "1210054449", None, ""],
                                  ["dark grey", "1210054449", "", None], [None, None, None, None]])
        self.assertEqual(keys, [("HB05", 1210054449001, 1210054449, "A_MIX"), (None, None, 1210054449, "DARK GREY")])
        self.assertEqual(dup, 1)

    def test_no_headings(self):
        self.assertEqual(V.parse_rows([["", "", "121", "WHT"]])[0], [(None, None, 121, "WHT")])
        self.assertEqual(V.parse_rows([["121", "WHT"]])[0], [(None, None, 121, "WHT")])
        with self.assertRaises(V.ExportError):
            V.parse_rows([["HB05", "121", "WHT"]])          # could be store or variant: ask for headings

    def test_bad_rows_are_named_not_skipped(self):
        h = ["ST_CD", "ARTICLE_NUMBER", "GEN_ART_NUMBER", "CLR"]
        for row, why in ((["", "", "121", ""], "row 2: CLR is missing"), (["", "", "", "WHT"], "GEN_ART_NUMBER is missing"),
                         (["", "1.21E+12", "121", "WHT"], "Excel shortened it"), (["H B", "", "121", "WHT"], "ST_CD")):
            with self.assertRaises(V.ExportError) as e:
                V.parse_rows([h, row])
            self.assertIn(why, e.exception.message)
        with self.assertRaises(V.ExportError):
            V.parse_rows([["ST_CD", "GEN_ART_NUMBER"], ["HB05", "121"]])

    def test_paste_keeps_blank_first_cells_and_spaces_in_colours(self):
        self.assertEqual(V.parse_upload({"paste": "\t\t121\tDARK GREY\nHB05\t\t122\tWHT\n"})[0],
                         [(None, None, 121, "DARK GREY"), ("HB05", None, 122, "WHT")])


class Dates(unittest.TestCase):
    def test_rules(self):
        with mock.patch.object(V, "_today", return_value=dt.date(2026, 12, 1)):
            self.assertEqual(V.resolve_date("yesterday"), "2026-11-30")
            self.assertEqual(V.resolve_date("last_month"), "2026-11-30")
            self.assertEqual(V.resolve_date("2026-11-05"), "2026-11-05")
            for bad in ("2026-12-01", "2026-13-01", "x"):
                with self.assertRaises(V.ExportError):
                    V.resolve_date(bad)


class Sql(unittest.TestCase):
    def test_the_saved_report_shape_is_narrowed_in_all_three_sources(self):
        sql = ("SELECT * FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_SALE f JOIN (SELECT * FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_STOCK f) t "
               "JOIN (SELECT DISTINCT KPI FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_STOCK WHERE DT = 1) p JOIN (SELECT 1 FROM V2RETAIL.SILVER.VW_MATDOC_MOVEMENT m) x")
        out, hits = V.narrow(sql, "K", True)
        self.assertEqual(hits, 3)
        self.assertEqual(out.count("IN (SELECT ST FROM K)"), 3)
        self.assertNotIn("SELECT ST FROM K", V.narrow(sql, "K", False)[0])      # one row for every store: no store filter


class Parts(unittest.TestCase):
    CSV = b'"A","B"\n' + b"".join(b'%d,"x ""y"", %s"\n' % (i, b"two\nlines" if i % 4 == 0 else b"one") for i in range(1, 24))

    def parts(self, size, limit):
        out = {}
        for p, d in V.split_parts((self.CSV[i:i + size] for i in range(0, len(self.CSV), size)), limit):
            out[p] = out.get(p, b"") + d
        return out

    def test_every_row_once_with_headings_whatever_the_chunks(self):
        import csv
        import io
        for size in (1, 3, 7, 50, 10_000):
            for limit in (1, 2, 5, 23, 100):
                rows, parts = [], self.parts(size, limit)
                for d in parts.values():
                    r = list(csv.reader(io.StringIO(d.decode(), newline="")))
                    self.assertEqual(r[0], ["A", "B"])
                    self.assertTrue(1 <= len(r) - 1 <= limit, (size, limit))
                    rows += r[1:]
                self.assertEqual([int(r[0]) for r in rows], list(range(1, 24)))

    def test_no_empty_last_part(self):
        out = [p for p, _ in V.split_parts(iter([b"A\n1\n2\n3\n4\n"]), 2)]
        self.assertEqual(max(out), 2)

    def test_zip(self):
        import io
        import zipfile
        z = zipfile.ZipFile(io.BytesIO(b"".join(V.zip_parts(iter([b"A\n1\n2\n3\n"]), "L", 2))))
        self.assertIsNone(z.testzip())
        self.assertEqual({n: z.read(n) for n in z.namelist()}, {"L_PART1.csv": b"A\n1\n2\n", "L_PART2.csv": b"A\n3\n"})


class FastView(unittest.TestCase):
    def test_blocks_are_stacked_with_every_column_once(self):
        from app.routes import sf_mis_report as M
        a, sql, cols = M._stack_parts([("k", "S1", ["S_A"]), ("t", "S2", ["K_B"])], ["ST_CD", "GEN"])
        self.assertEqual((a, cols), ("k", ["S_A", "K_B"]))
        self.assertIn('SELECT ST_CD, GEN, "S_A", NULL AS "K_B" FROM (S1)', sql)
        self.assertIn('SELECT ST_CD, GEN, NULL AS "S_A", "K_B" FROM (S2)', sql)
        self.assertTrue(sql.endswith("GROUP BY ST_CD, GEN"))

    def test_movements_are_read_for_the_reports_dates(self):
        from app.routes import sf_mis_report as M
        sql = ("FROM V2RETAIL.SILVER.VW_MATDOC_MOVEMENT m JOIN X t ON 1=1 WHERE m.BWART = '311' "
               "AND m.BUDAT_D BETWEEN DATEADD('day', -365, '2026-12-15'::DATE) AND '2026-12-15'::DATE GROUP BY 1,2) x")
        out = M.prune_moves(sql)
        self.assertIn("BUDAT BETWEEN TO_CHAR(DATEADD('day', -365, '2026-12-15'::DATE), 'YYYYMMDD') AND TO_CHAR('2026-12-15'::DATE, 'YYYYMMDD')", out)
        self.assertIn("m.BWART = '311'", out)
        both, hits = V.narrow(out, "K", True)               # the page: articles and dates on the same scan
        self.assertEqual(hits, 1)
        self.assertRegex(both, r"MATDOC WHERE TRY_TO_NUMBER.*IN \(SELECT GEN FROM K\).*SELECT ST FROM K\) AND BUDAT BETWEEN")


class Job(unittest.TestCase):
    CFG = {"slug": V.SLUG, "slugs": [V.SLUG], "dateRule": "yesterday", "format": "raw", "base": r"\\mis\01-MIS\X", "levels": [],
           "exportListId": 7, "waitMinutes": 120}

    def check(self, cfg):
        return R.validate({"name": "A", "viewKind": "mis_report", "cronExpr": "30 7 * * *", "enabled": True, "config": cfg}, lambda o: [])

    def test_the_list_survives_the_schedulers_own_validation(self):
        v = self.check(self.CFG)
        self.assertTrue(v["ok"], v)
        self.assertEqual((v["data"]["config"]["exportListId"], v["data"]["config"]["waitMinutes"]), (7, 120))
        self.assertFalse(self.check({**self.CFG, "slug": "other", "slugs": ["other"]})["ok"])
        self.assertNotIn("exportListId", self.check({k: x for k, x in self.CFG.items() if k != "exportListId"})["data"]["config"])

    def test_dispatch_never_runs_the_whole_report(self):
        from app.api import dump_engine as DE
        dm = mock.Mock()
        with mock.patch.object(DE, "_dumps", return_value=dm):
            DE._dispatch("mis_report", self.CFG)
            dm.start_variant_export.assert_called_once_with(self.CFG)
            dm.start_mis.assert_not_called()
            DE._dispatch("mis_report", {"slug": "a", "slugs": ["a"]})
            dm.start_mis.assert_called_once()

    @mock.patch("app.api.dumps._dump_roots", return_value=[r"\\mis\01-mis"])      # not the server's .env
    def test_folder_must_be_an_allowed_share(self, _roots):
        self.assertEqual(V.check_folder(r"\\mis\01-MIS\SnowFlake\A"), r"\\mis\01-MIS\SnowFlake\A")
        for bad in ("", r"C:\temp", r"\\evil\x", r"\\mis\other"):
            with self.assertRaises(V.ExportError):
                V.check_folder(bad)


class GenLevel(unittest.TestCase):
    """Gen Art Export (18-Dec-2026): ST_CD and GEN_ART_NUMBER optional, CLR needed, no variants."""

    def test_upload(self):
        keys, dup = V.parse_rows([["Store", "Generic Article", "CLR"], ["hb05", 1241093127.0, "a_mix"], ["", "", "WHT"],
                                  [None, "1210054449", "ASSORTED MIX"], ["", "", "wht"]], V.GEN)
        self.assertEqual(keys, [("HB05", None, 1241093127, "A_MIX"), (None, None, None, "WHT"), (None, None, 1210054449, "ASSORTED MIX")])
        self.assertEqual(dup, 1)
        self.assertEqual(V.parse_rows([["121", "WHT"]], V.GEN)[0], [(None, None, 121, "WHT")])
        self.assertEqual(V.parse_rows([["HB05", "", "WHT"]], V.GEN)[0], [("HB05", None, None, "WHT")])
        for rows, why in (([["ST_CD", "GEN_ART_NUMBER", "CLR"], ["HB05", "121", ""]], "CLR is missing"),
                          ([["ST_CD", "GEN_ART_NUMBER"], ["HB05", "121"]], "heading CLR"),
                          ([["ST_CD", "ARTICLE_NUMBER", "GEN_ART_NUMBER", "CLR"], ["", "1", "121", "WHT"]], "generic article level"),
                          ([["CLR", "GEN_ART_NUMBER"], ["WHT", "1.21E+12"]], "Excel shortened it")):
            with self.assertRaises(V.ExportError) as e:
                V.parse_rows(rows, V.GEN)
            self.assertIn(why, e.exception.message)

    def test_no_generic_narrows_by_store_only_or_not_at_all(self):
        sql = "SELECT * FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_SALE f JOIN (SELECT 1 FROM V2RETAIL.SILVER.VW_MATDOC_MOVEMENT m) x"
        self.assertEqual(V.narrow(sql, "K", False, None), (sql, 0))
        out, hits = V.narrow(sql, "K", True, None)
        self.assertEqual(hits, 2)
        self.assertNotIn("GEN", out)
        out, _ = V.narrow(sql, "K", False, "G")
        self.assertIn("GEN_ART_NUMBER IN (SELECT GEN FROM G)", out)

    def test_the_category_block_is_cut_to_categories_not_articles(self):
        sql = ("WITH cm AS (SELECT 1 AN, 2 MAJ_CAT FROM X),\n u AS (SELECT DT, ST_CD, ARTICLE_NUMBER, GEN_ART_NUMBER, MAJ_CAT FROM Y),\n dd AS (SELECT * "
               "FROM u LEFT JOIN cm ON cm.AN = u.ARTICLE_NUMBER), k AS (SELECT 1 FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_STOCK s JOIN p) SELECT 1")
        cur = mock.Mock()
        out, hits = V.deep_narrow(cur, sql, "K", False, "G", "T")
        self.assertEqual(hits, 2)
        self.assertIn("FROM (SELECT * FROM V2RETAIL.BRONZE.DAY_WISE_ST_VAR_STOCK WHERE GEN_ART_NUMBER IN (SELECT GEN FROM G)) s JOIN", out)
        self.assertIn("MAJ_CAT)) IN (SELECT MC FROM T_MC)", out)
        self.assertNotIn("u WHERE GEN_ART_NUMBER", out)                 # the category average needs every article in it
        self.assertIn("LEFT JOIN (SELECT 1 AN, 2 MAJ_CAT FROM X) cm", cur.execute.call_args[0][0])
        self.assertEqual(V.deep_narrow(mock.Mock(), sql, "K", False, None, "T"), (sql, 0))

    def test_schedule_and_dispatch(self):
        cfg = {**Job.CFG, "slug": V.GEN_SLUG, "slugs": [V.GEN_SLUG]}
        v = Job.check(Job, cfg)
        self.assertTrue(v["ok"], v)
        self.assertIs(V.profile_for(V.GEN_SLUG), V.GEN)
        with self.assertRaises(V.ExportError):
            V.profile_for("st-mj-gen-clr")


class Snapshot(unittest.TestCase):
    """31-Dec-2026: Gen Art Export reads the morning's stored copy; any doubt = calculated as before."""
    DEF = {"group_by": ["ST_CD"], "conditions": []}

    def ask(self, as_of=None, full=None, have=("ST_CD", "S_Q", "TR_X", "SNAPSHOT_DATE"), row=(10, True), p=V.GEN, boom=None):
        cur, M = mock.Mock(), mock.Mock(DEF_TBL="D")
        M._clean_def.side_effect = lambda d: d
        M._load_def.return_value = {"definition": full or {**self.DEF, "dtw_measures": ["X"]}}
        M._load_def.side_effect = boom
        cur.description, cur.fetchone.return_value = [(c,) for c in have], row
        day = as_of or V.resolve_date("yesterday")
        return V.from_snapshot(cur, M, self.DEF, ["S_Q", "ST_CD"], day, p)

    def test_reads_only_the_reports_own_columns_of_today(self):
        sql = self.ask()
        self.assertTrue(sql.startswith('SELECT "ST_CD", "S_Q" FROM V2RETAIL.REPORTING.T_ST_MJ_GEN_CLR WHERE SNAPSHOT_DATE = '))
        self.assertIn(V._today().isoformat(), sql)

    def test_any_doubt_calculates(self):
        for kw in ({"as_of": "2026-11-30"}, {"row": (0, None)}, {"row": (10, False)}, {"row": (10, None)}, {"have": ("ST_CD",)},
                   {"full": {**self.DEF, "conditions": [1]}}, {"boom": RuntimeError("down")}, {"p": V.VAR}):
            self.assertIsNone(self.ask(**kw), kw)
        with mock.patch.dict("os.environ", VARIANT_EXPORT_SNAPSHOT="0"):
            self.assertIsNone(self.ask())


if __name__ == "__main__":
    unittest.main()
