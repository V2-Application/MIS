"""Home > Operations today: 'slower / faster than usual' rule (app/api/home.py, 14-Dec-2026)."""
import unittest

from app.api.home import _median, _pace, _ran_ms, _wait_ms

MIN = 60_000


class PaceTests(unittest.TestCase):
    def test_median(self):
        self.assertEqual(_median([5, 1, 3]), 3)
        self.assertEqual(_median([1, 2, 3, 4]), 2.5)
        self.assertIsNone(_median([]))

    def test_slow_needs_ratio_and_gap(self):
        self.assertEqual(_pace(12 * MIN, 2 * MIN), "slow")       # 6x and 10 min over
        self.assertIsNone(_pace(40_000, 20_000))                  # 2x but only 20 s over
        self.assertIsNone(_pace(13 * MIN, 10 * MIN))              # 3 min over, 1.3x

    def test_fast_needs_ratio_and_gap(self):
        self.assertEqual(_pace(6_000, 13 * MIN), "fast")          # seconds instead of 13 min
        self.assertIsNone(_pace(5_000, 20_000))                   # tiny job
        self.assertIsNone(_pace(8 * MIN, 10 * MIN))

    def test_no_history_no_verdict(self):
        self.assertIsNone(_pace(99 * MIN, None))
        self.assertIsNone(_pace(None, 5 * MIN))


    def test_queue_wait_is_not_run_time(self):
        self.assertEqual(_wait_ms("waited 8m · ran 1m"), 8 * MIN)
        self.assertEqual(_wait_ms("waited 1h 05m · ran 2m"), 65 * MIN)
        self.assertEqual(_wait_ms("waited <1m · ran <1m"), 0)
        self.assertEqual(_wait_ms(None), 0)
        self.assertEqual(_ran_ms(10 * MIN, "waited 9m · ran 1m"), 1 * MIN)
        self.assertIsNone(_pace(_ran_ms(10 * MIN, "waited 9m · ran 1m"), 1.4 * MIN))   # batch queue, not slow


class QueuedIsNotRunning(unittest.TestCase):
    def test_wait_never_counts_as_run_time(self):
        from datetime import datetime, timedelta, timezone
        from unittest import mock
        from app.api import dump_engine as E, dump_sched_rules as R, home
        now = datetime.now(timezone(timedelta(hours=5, minutes=30)))
        if now.hour < 2:
            self.skipTest("needs two hours of today")
        ago = lambda m: now - timedelta(minutes=m)
        sch = [{"ID": i, "NAME": n, "VIEW_KIND": "mis_report", "CRON_EXPR": "0 5 * * *", "ENABLED": True}
               for i, n in ((1, "RUN"), (2, "WAIT"), (3, "DONE"))]
        run = lambda i, st, **k: {"ID": i, "SCHEDULE_ID": i, "STATUS": st, "STARTED_AT": ago(60), **k}
        runs = [run(1, "RUNNING", RAN_AT=ago(3)), run(2, "QUEUED"),
                run(3, "DONE", RAN_AT=ago(10), COMPLETED_AT=ago(8), DURATION_MS=52 * MIN)]
        hist = [{"SCHEDULE_ID": i, "DURATION_MS": 4 * MIN, "TIMING_INFO": None} for i in (1, 2, 3) for _ in range(3)]
        with mock.patch.object(E.D, "query", side_effect=[sch, runs, hist]), mock.patch.dict(R.COLS, {"ranAt": True}), \
                mock.patch.object(E, "owns_view_kind", return_value=True):
            d = home._load_ops()
        self.assertEqual((d["tally"]["running"], d["tally"]["queued"], d["tally"]["done"], d["tally"]["slow"]), (1, 1, 1, 0))
        self.assertEqual(round(d["running"][0]["elapsedMs"] / MIN), 3)
        self.assertEqual([w["name"] for w in d["waiting"]], ["WAIT"])
        self.assertEqual(round(d["runtime"]["queued"][0]["waitMs"] / MIN), 50)
        self.assertEqual(d["runtime"]["longest"][0]["durMs"], 2 * MIN)


if __name__ == "__main__":
    unittest.main()
