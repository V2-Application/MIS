"""Report Snapshots: the SQL guard, identifier whitelist, drift check and run order (no Snowflake needed).

The end-to-end scenarios (success, re-run same day, failed SQL, schema drift, dependency skip, overlap,
permission denied) run against Snowflake; see docs/REPORT_SNAPSHOTS.md "Test checklist".
"""
import unittest
from datetime import date
from unittest import mock

from app.report_snapshot import SnapError
from app.report_snapshot import engine as E
from app.report_snapshot import sqlguard as G


class ViewBodyGuard(unittest.TestCase):
    def ok(self, sql):
        return G.view_body(sql)

    def bad(self, sql, needle):
        with self.assertRaises(SnapError) as cm:
            G.view_body(sql)
        self.assertEqual(cm.exception.status, 400)
        self.assertIn(needle.lower(), cm.exception.message.lower())

    def test_plain_select_and_with(self):
        self.assertEqual(self.ok("SELECT 1 AS A"), "SELECT 1 AS A")
        self.assertTrue(self.ok("WITH x AS (SELECT 1 a) SELECT * FROM x").startswith("WITH"))

    def test_pasted_create_view_is_reduced_to_its_query(self):
        body = self.ok("-- header\nCREATE OR REPLACE SECURE VIEW DB.S.V (A) COMMENT='x' AS\nSELECT 1 AS A;\n")
        self.assertEqual(body, "SELECT 1 AS A")

    def test_trailing_semicolons_and_comments(self):
        self.assertEqual(self.ok("SELECT 1 ;; -- done"), "SELECT 1")

    def test_words_inside_strings_identifiers_and_comments_are_fine(self):
        self.ok("SELECT 'drop table x; delete' AS note, \"UPDATE\" FROM t /* delete */ -- grant\n")

    def test_column_names_containing_keywords_are_fine(self):
        self.ok("SELECT UPDATED_AT, DELETED_FLAG, CREATED_BY FROM t")

    def test_second_statement_refused(self):
        self.bad("SELECT 1; DROP TABLE x", "only one statement")
        self.bad("SELECT 'a'';' ; DELETE FROM x", "only one statement")

    def test_dml_ddl_grant_refused(self):
        for kw, sql in [("DELETE", "DELETE FROM x"), ("UPDATE", "WITH a AS (SELECT 1) UPDATE x SET y = 1"),
                        ("DROP", "SELECT * FROM (SELECT 1) WHERE 1 = 1 AND DROP"),
                        ("GRANT", "SELECT 1 UNION ALL SELECT 2 GRANT"), ("ALTER", "SELECT ALTER")]:
            with self.assertRaises(SnapError):
                G.view_body(sql)

    def test_create_inside_body_refused(self):
        self.bad("CREATE VIEW v AS SELECT 1 UNION SELECT (CREATE)", "create")

    def test_system_functions_refused(self):
        self.bad("SELECT SYSTEM$WHITELIST()", "system$")

    def test_empty_refused(self):
        self.bad("   ", "empty")

    def test_hash_ignores_whitespace(self):
        self.assertEqual(G.ddl_hash("SELECT  1\n FROM t"), G.ddl_hash("SELECT 1 FROM t"))
        self.assertNotEqual(G.ddl_hash("SELECT 1"), G.ddl_hash("SELECT 2"))


class Identifiers(unittest.TestCase):
    def test_valid(self):
        self.assertEqual(G.ident("t_daily_sale"), "T_DAILY_SALE")
        self.assertEqual(G.fqn("v2retail", "reporting", "t_x"), "V2RETAIL.REPORTING.T_X")

    def test_injection_refused(self):
        for v in ["T; DROP TABLE X", "T X", "1ABC", "T\"X", "T.X", "", "T--"]:
            with self.assertRaises(SnapError):
                G.ident(v)

    def test_database_whitelist(self):
        self.assertEqual(G.database("v2retail"), "V2RETAIL")
        with self.assertRaises(SnapError):
            G.database("SNOWFLAKE")

    def test_writes_only_in_reporting(self):
        G.writable("V2RETAIL", "REPORTING", "x")
        with self.assertRaises(SnapError):
            G.writable("V2RETAIL", "SILVER", "x")

    def test_column_quoting(self):
        self.assertEqual(G.col('A"B'), '"A""B"')

    def test_key_list(self):
        self.assertEqual(G.key_list("st_cd, maj_cat"), ["ST_CD", "MAJ_CAT"])


class Drift(unittest.TestCase):
    V = [{"name": "A", "family": "NUMBER"}, {"name": "B", "family": "TEXT"}]
    AUDIT = [{"name": "SNAPSHOT_DATE", "family": "DATE"}, {"name": "LOAD_TS", "family": "TIMESTAMP"}]

    def test_same(self):
        self.assertEqual(E.drift(self.V, self.V + self.AUDIT, "SNAPSHOT_DATE"), [])

    def test_new_view_column(self):
        d = E.drift(self.V + [{"name": "C", "family": "DATE"}], self.V + self.AUDIT, "SNAPSHOT_DATE")
        self.assertEqual(d, ["column C is in the view but not in the table"])

    def test_dropped_view_column(self):
        d = E.drift(self.V[:1], self.V + self.AUDIT, "SNAPSHOT_DATE")
        self.assertEqual(d, ["column B is in the table but no longer in the view"])

    def test_type_family_change(self):
        d = E.drift([{"name": "A", "family": "TEXT"}, self.V[1]], self.V + self.AUDIT, "SNAPSHOT_DATE")
        self.assertEqual(d, ["column A is TEXT in the view but NUMBER in the table"])


class Order(unittest.TestCase):
    def test_run_order_then_id(self):
        reps = [{"REPORT_ID": 3, "RUN_ORDER": 10}, {"REPORT_ID": 1, "RUN_ORDER": 20}, {"REPORT_ID": 2, "RUN_ORDER": 10}]
        self.assertEqual([r["REPORT_ID"] for r in E.plan_order(reps)], [2, 3, 1])

    def test_create_expr_widens(self):
        self.assertEqual(E._create_expr({"name": "V", "family": "TEXT", "type": "TEXT"}), 'CAST("V" AS VARCHAR) AS "V"')
        self.assertEqual(E._create_expr({"name": "N", "family": "NUMBER", "type": "FIXED", "scale": 2}),
                         'CAST("N" AS NUMBER(38, 2)) AS "N"')
        self.assertEqual(E._create_expr({"name": "D", "family": "DATE", "type": "DATE"}), '"D"')


class ColumnPick(unittest.TestCase):
    V = [{"name": "A"}, {"name": "B"}, {"name": "C"}]

    def test_none_is_every_column(self):
        self.assertEqual(E.pick_columns(self.V, None), (self.V, []))

    def test_view_order_kept_and_new_view_columns_ignored(self):
        cols, gone = E.pick_columns(self.V, ["C", "A"])
        self.assertEqual([c["name"] for c in cols], ["A", "C"])
        self.assertEqual(gone, [])

    def test_dropped_picked_column_reported(self):
        self.assertEqual(E.pick_columns(self.V, ["A", "Z"])[1], ["Z"])

    def test_parse(self):
        from app.report_snapshot import store as S
        self.assertIsNone(S.parse_columns(None))
        self.assertIsNone(S.parse_columns(""))
        self.assertIsNone(S.parse_columns("ALL"))
        self.assertEqual(S.parse_columns('["A", "B", "A"]'), ["A", "B"])
        self.assertEqual(S.parse_columns("A, B"), ["A", "B"])
        self.assertEqual(S.parse_columns(["Sale Qty"]), ["Sale Qty"])
        with self.assertRaises(SnapError):
            S.parse_columns([])
        with self.assertRaises(SnapError):
            S.parse_columns("[bad")


if __name__ == "__main__":
    unittest.main()


class Interrupted(unittest.TestCase):
    """A run whose server died is closed, so the page stops saying RUNNING and Run now works again."""
    def row(self, minutes, status="RUNNING"):
        t = E.datetime.now(E.IST) - E.timedelta(minutes=minutes)
        return {"LAST_STATUS": status, "LAST_START": t.isoformat()}

    def test_overdue(self):
        self.assertTrue(E._overdue(self.row(E.STALE_MIN + 1)))
        self.assertFalse(E._overdue(self.row(E.STALE_MIN - 1)))
        self.assertFalse(E._overdue(self.row(600, "SUCCESS")))
        self.assertFalse(E._overdue({"LAST_STATUS": None, "LAST_START": None}))
        naive = E.now_ist() - E.timedelta(minutes=E.STALE_MIN + 1)
        self.assertTrue(E._overdue({"LAST_STATUS": "RUNNING", "LAST_START": naive.isoformat()}))

    def test_list_writes_only_when_overdue(self):
        with mock.patch.object(E.S, "list_reports", return_value=[self.row(1)]) as ls, \
                mock.patch.object(E, "close_interrupted", return_value=1) as close:
            E.list_reports()
            close.assert_not_called()
            ls.return_value = [self.row(E.STALE_MIN + 5)]
            ls.reset_mock()
            E.list_reports()
            close.assert_called_once()
            self.assertEqual(ls.call_count, 2)            # read again after closing

    def test_own_live_batch_is_never_closed(self):
        with mock.patch.dict(E._live, {77: {"status": "RUNNING"}, 78: {"status": "SUCCESS"}}, clear=True), \
                mock.patch.object(E.S, "_x", return_value=0) as x:
            E.close_interrupted()
        for call in x.call_args_list:
            self.assertIn("NOT IN (77)", call.args[0])

    def test_failure_is_swallowed(self):
        with mock.patch.object(E.S, "_x", side_effect=RuntimeError("down")):
            self.assertEqual(E.close_interrupted(), 0)


class SourceDay(unittest.TestCase):
    """Every MIS report is copied for yesterday (its view reads the previous month end); other views as they are."""
    SLUGS = [{"SLUG": "dc-mj"}, {"SLUG": "st-mj-gen-clr"}, {"SLUG": "st-mj-weave_01"}]

    def rep(self, name, mode="EXISTING", schema="SILVER"):
        return {"VIEW_DATABASE": "V2RETAIL", "VIEW_SCHEMA": schema, "VIEW_NAME": name, "VIEW_MODE": mode}

    def test_mis_reports_are_copied_for_yesterday(self):
        with mock.patch.object(E.sfdb, "query", return_value=self.SLUGS), \
                mock.patch("app.routes.sf_mis_report.mis_dated_sql", return_value={"sql": "SELECT 1"}) as f:
            for name, slug in (("VW_MIS_ST_MJ_GEN_CLR", "st-mj-gen-clr"), ("VW_MIS_DC_MJ", "dc-mj"),
                               ("VW_MIS_ST_MJ_WEAVE_01", "st-mj-weave_01")):
                self.assertEqual(E.source_of(self.rep(name), "v", date(2026, 12, 23)), ("(SELECT 1)", "2026-12-22"))
                self.assertEqual((f.call_args[0][0].slug, f.call_args[0][0].as_of), (slug, "2026-12-22"))
            self.assertEqual(E.source_of(self.rep("VW_MIS_DC_MJ"), "v", date(2027, 1, 1))[1], "2026-12-31")

    def test_view_without_a_saved_report_is_read_as_it_is(self):
        with mock.patch.object(E.sfdb, "query", return_value=self.SLUGS):
            self.assertEqual(E.source_of(self.rep("VW_MIS_GONE"), "v", date(2026, 12, 23)), ("v", None))

    def test_others_keep_their_view(self):
        with mock.patch.object(E.sfdb, "query", side_effect=AssertionError("no lookup needed")):
            for r in (self.rep("VW_DT_ST_MJ_GEN_CLR_TR"), self.rep("VW_INV_ST_MJ"), self.rep("VW_MIS_DC_MJ", "MANAGED"),
                      self.rep("VW_MIS_DISP_VS_SALE", schema="AKS_GOLD")):
                self.assertEqual(E.source_of(r, "v", date(2026, 12, 23)), ("v", None))


class SharedCopy(unittest.TestCase):
    """A scheduled MIS report reads the dumps' build of the same SQL instead of aggregating it again."""
    OUT = {"table": "V2RETAIL.MIS_SNAP.MIS_SNAP_X", "reused": True}

    def call(self, enabled=True, readable=True):
        conn = mock.MagicMock()
        with mock.patch("app.routes.mis_snapshot.ENABLED", enabled), \
                mock.patch("app.routes.sf_var_combined._conn", return_value=conn), \
                mock.patch("app.routes.mis_snapshot.ensure", return_value=self.OUT) as ens, \
                mock.patch.object(E, "describe", side_effect=None if readable else RuntimeError("not authorized")):
            return E.shared_copy(mock.MagicMock(), "(SELECT (1))", "R"), ens, conn

    def test_same_sql_text_on_the_mis_connection(self):
        got, ens, conn = self.call()
        self.assertEqual(got, self.OUT["table"])
        self.assertEqual(ens.call_args[0], (conn.cursor(), "SELECT (1)"))      # the dumps' exact text = the same copy
        conn.close.assert_called_once()

    def test_live_when_off_or_unreadable(self):
        self.assertEqual(self.call(enabled=False)[0], "(SELECT (1))")
        self.assertEqual(self.call(readable=False)[0], "(SELECT (1))")

    def run_one(self, run_type, day="2026-12-27", shared=None):
        """run_report with a fake connection; returns (result, INSERT statement, the shared_copy mock)."""
        cur = mock.MagicMock(rowcount=5, sfqid="q")
        cur.fetchone.return_value = ("BASE TABLE",)
        ses = mock.MagicMock()
        ses.return_value.__enter__.return_value.cursor.return_value = cur
        rep = {"REPORT_ID": 1, "REPORT_NAME": "R", "VIEW_DATABASE": "V2RETAIL", "VIEW_SCHEMA": "SILVER",
               "VIEW_NAME": "VW_MIS_R", "VIEW_MODE": "EXISTING", "TARGET_DATABASE": "V2RETAIL",
               "TARGET_SCHEMA": "REPORTING", "TARGET_TABLE": "T_R", "LOAD_MODE": "FULL_REFRESH"}
        ctx = {"batch_id": 1, "snapshot_date": date(2026, 12, 28), "run_type": run_type, "triggered_by": "t",
               "progress": lambda *a: None}
        cols = [{"name": "A", "type": "TEXT", "family": "TEXT", "scale": None}]
        with mock.patch.object(E.sfdb, "session", ses), mock.patch.object(E.S, "log_step"), \
                mock.patch.object(E.S, "finish_report_row"), mock.patch.object(E, "drift", return_value=[]), \
                mock.patch.object(E, "describe", return_value=cols), \
                mock.patch.object(E, "source_of", return_value=("(LIVE)", day)), \
                mock.patch.object(E, "shared_copy", **(shared or {"return_value": "SHARED"})) as sh:
            res = E.run_report(rep, ctx)
        ins = [c.args[0] for c in cur.execute.call_args_list if c.args[0].startswith("INSERT")]
        return res, (ins or [None])[0], sh, cur

    def test_scheduled_reads_the_shared_copy(self):
        res, ins, _sh, _cur = self.run_one("SCHEDULED")
        self.assertEqual(res["status"], "SUCCESS", res["error"])
        self.assertTrue(ins.endswith("FROM SHARED"), ins)

    def test_run_now_and_other_views_stay_live(self):
        for run_type, day in (("MANUAL", "2026-12-27"), ("SCHEDULED", None)):
            res, ins, sh, _cur = self.run_one(run_type, day)
            self.assertEqual(res["status"], "SUCCESS", res["error"])
            self.assertTrue(ins.endswith("FROM (LIVE)"), ins)
            sh.assert_not_called()

    def test_failed_build_leaves_the_table_alone(self):
        res, ins, _sh, cur = self.run_one("SCHEDULED", shared={"side_effect": RuntimeError("timeout")})
        self.assertEqual((res["status"], ins), ("FAILED", None))
        self.assertFalse([c for c in cur.execute.call_args_list if c.args[0].startswith("DELETE")])


class SourceNames(unittest.TestCase):
    """The picker names each builder's view itself; it must match the builder's own view_name()."""

    def test_builder_view_names_match(self):
        from app.report_snapshot import sources as SRC
        from app.routes import (sf_mis_report, sf_inv_report, sf_day_trend, sf_var_po_report,
                                sf_var_po_pend_report, sf_alloc_report)
        own = {"mis": sf_mis_report._view_name, "inv": sf_inv_report._view_name, "dt": sf_day_trend.view_name,
               "var_po": sf_var_po_report.view_name, "po_pend": sf_var_po_pend_report.view_name,
               "alloc": sf_alloc_report.view_name}
        for key, _label, tbl, prefix, ident, _heavy in SRC.BUILDERS:
            self.assertTrue(tbl.startswith("V2RETAIL.BRONZE."), tbl)
            for slug in ("dc-mj", "Day-Wise RXL summary", "st_gen_clr-alc", "po--pending.artcle"):
                self.assertEqual(f"V2RETAIL.SILVER.{prefix}{ident(slug)}", own[key](slug), (key, slug))

    def test_target_for(self):
        from app.report_snapshot.sources import target_for
        self.assertEqual(target_for("DC-MJ"), "T_DC_MJ")
        self.assertEqual(target_for("day wise / rxl"), "T_DAY_WISE_RXL")
