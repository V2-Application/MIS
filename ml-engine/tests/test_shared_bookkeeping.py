"""Scheduler bookkeeping: one beat for all runs, on the compute warehouse only while our report is using it.

Run from ml-engine:  python -m unittest tests.test_shared_bookkeeping
"""
import threading
import unittest
from unittest import mock

from app import sf_busy as B
from app import sf_query_tag, sf_wh
from app.api import dump_engine as E


class Clock(unittest.TestCase):
    def setUp(self):
        self.now = 1000.0
        for p in (mock.patch.object(B.time, "monotonic", side_effect=lambda: self.now),
                  mock.patch.object(B, "_last_long_end", float("-inf")), mock.patch.dict(B._running, clear=True),
                  mock.patch.object(B, "ENABLED", True)):
            p.start()
            self.addCleanup(p.stop)

    def wh(self):
        return B.background_wh("XS")

    def test_only_a_long_statement_counts_and_the_ride_ends_soon_after(self):
        self.assertEqual(self.wh(), "XS")
        with B.running():
            self.assertEqual(self.wh(), "XS")
            self.now += B.MIN_S
            self.assertEqual(self.wh(), sf_wh.COMPUTE_WH)
        self.now += B.LINGER_S - 1
        self.assertEqual(self.wh(), sf_wh.COMPUTE_WH)
        self.now += 1
        self.assertEqual(self.wh(), "XS")

    def test_short_statement_leaves_no_trace(self):
        with B.running():
            self.now += 1
        self.assertEqual(self.wh(), "XS")

    def test_failed_statement_is_forgotten(self):
        with self.assertRaises(ValueError):
            with B.running():
                raise ValueError
        self.assertEqual(B._running, {})

    def test_page_request_stays_on_the_read_warehouse(self):
        with B.running():
            self.now += 60
            tok = sf_query_tag.bind({"app": "df", "ep": "GET /x"})
            try:
                self.assertEqual(self.wh(), "XS")
            finally:
                sf_query_tag.reset(tok)

    def test_switch_off(self):
        with B.running(), mock.patch.object(B, "ENABLED", False):
            self.now += 60
            self.assertEqual(self.wh(), "XS")

    def test_cursor_hook(self):
        from snowflake.connector.cursor import SnowflakeCursor
        seen = []

        def plain(cur, *a, **k):
            seen.append((a, k, len(B._running)))
            if a[0] == "bad":
                raise RuntimeError("sql")
            return "rows"
        with mock.patch.object(SnowflakeCursor, "execute", plain):
            B.install()
            hooked = SnowflakeCursor.execute
            B.install()
            self.assertIs(SnowflakeCursor.execute, hooked)
            cur = mock.Mock()
            cur.connection.warehouse = sf_wh.COMPUTE_WH
            self.assertEqual(hooked(cur, "q", [1], timeout=5), "rows")
            with B.quiet():
                hooked(cur, "beat")
            cur.connection.warehouse = "AKS_WH_XS"
            hooked(cur, "small")
            cur.connection.warehouse = sf_wh.COMPUTE_WH
            with self.assertRaises(RuntimeError):
                hooked(cur, "bad")
        self.assertEqual([(a, k, n) for a, k, n in seen],
                         [(("q", [1]), {"timeout": 5}, 1), (("beat",), {}, 0), (("small",), {}, 0), (("bad",), {}, 1)])
        self.assertEqual(B._running, {})


class Beat(unittest.TestCase):
    def setUp(self):
        self.b = E.Beats()
        self.b._alive = True                         # no thread: tick() is called by hand
        self.closed = []
        for i in (7, 9):
            self.b.add(i, lambda i=i: self.closed.append(i))

    def tick(self, rows=(), fail=False):
        with mock.patch.object(E.D, "exec", side_effect=RuntimeError("x") if fail else [2]) as x, \
                mock.patch.object(E.D, "query", return_value=list(rows)) as q:
            self.b.tick()
        return x.call_args_list, q.call_args_list

    def test_one_update_one_select_for_all_runs(self):
        x, q = self.tick()
        self.assertEqual((len(x), len(q)), (1, 1))
        self.assertIn("ID IN (7, 9) AND STATUS IN ('RUNNING','QUEUED')", x[0].args[0])
        self.assertNotIn("ROWS_SYNCED", x[0].args[0])

    def test_progress_goes_with_the_beat_once(self):
        self.b.progress(7, 1, "t1", "j")
        self.b.progress(7, 3, "t2", "j")
        x, _ = self.tick()
        self.assertIn("ROWS_SYNCED=CASE ID WHEN 7 THEN @p0_7 ELSE ROWS_SYNCED END", x[0].args[0])
        self.assertEqual(x[0].args[1], {"p0_7": 3, "p1_7": "t2", "p2_7": "j"})
        self.assertNotIn("CASE", self.tick()[0][0].args[0])

    def test_failed_beat_keeps_progress_and_still_checks_for_stop(self):
        self.b.progress(9, 5, None, "j")
        _, q = self.tick([{"ID": 7, "STATUS": "FAILED"}], fail=True)
        self.assertEqual((len(q), self.closed), (1, [7]))
        self.assertIn("p0_9", self.tick()[0][0].args[1])

    def test_only_the_run_closed_elsewhere_is_told(self):
        self.tick([{"ID": 7, "STATUS": "RUNNING"}, {"ID": 9, "STATUS": "FAILED"}])
        self.assertEqual(self.closed, [9])

    def test_ended_run_beats_no_more(self):
        self.b.remove(7)
        self.b.remove(7)
        self.assertIn("ID IN (9)", self.tick()[0][0].args[0])
        self.b.remove(9)
        self.assertEqual(self.tick(), ([], []))

    def test_thread_starts_ends_and_starts_again(self):
        b, ticks = E.Beats(), threading.Event()
        with mock.patch.object(E, "HEARTBEAT_MS", 10), mock.patch.object(b, "tick", side_effect=ticks.set):
            for _ in range(2):
                ticks.clear()
                b.add(1, lambda: None)
                self.assertTrue(ticks.wait(2))
                b.remove(1)
                for _ in range(200):
                    if not b._alive:
                        break
                    threading.Event().wait(.01)
                self.assertFalse(b._alive)


if __name__ == "__main__":
    unittest.main()
