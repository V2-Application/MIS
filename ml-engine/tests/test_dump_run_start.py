"""A run's start time is when it began running, not when it joined the queue.

Run from ml-engine:  python -m unittest tests.test_dump_run_start
"""
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

from app.api import dump_sched_rules as R
from app.api import dump_scheduler as DS

T0 = datetime(2026, 12, 30, 8, 20, tzinfo=timezone(timedelta(hours=5, minutes=30)))
MIN = timedelta(minutes=1)


def run(**k):
    return DS.with_start({"STATUS": "DONE", "STARTED_AT": T0, "COMPLETED_AT": T0 + 12 * MIN, "TIMING_INFO": None, **k})


class RunStart(unittest.TestCase):
    def test_saved_start_wins(self):
        r = run(RAN_AT=T0 + 10 * MIN, TIMING_INFO="waited 9m · ran 2m")
        self.assertEqual((r["RUN_START_AT"], r["RAN_MS"]), (T0 + 10 * MIN, 120_000))

    def test_older_run_uses_its_waited_note(self):
        self.assertEqual(run(TIMING_INFO="waited 10m · ran 2m")["RUN_START_AT"], T0 + 10 * MIN)
        self.assertEqual(run(TIMING_INFO="waited 1h 18m · ran 49m")["RUN_START_AT"], T0 + 78 * MIN)
        self.assertEqual(run(TIMING_INFO="waited <1m · ran 2m")["RUN_START_AT"], T0)
        self.assertEqual(run()["RUN_START_AT"], T0)

    def test_queued_has_not_started(self):
        r = run(STATUS="QUEUED", COMPLETED_AT=None)
        self.assertEqual((r["RUN_START_AT"], r["RAN_MS"]), (None, None))

    def test_running_has_a_start_and_no_duration(self):
        r = run(STATUS="RUNNING", COMPLETED_AT=None, RAN_AT=T0 + MIN)
        self.assertEqual((r["RUN_START_AT"], r["RAN_MS"]), (T0 + MIN, None))

    def test_no_run_at_all(self):
        self.assertEqual(DS.with_start({})["RUN_START_AT"], None)

    def ensure(self, one):
        with mock.patch.dict(R.COLS, {"ranAt": False}), mock.patch.dict(DS._ran_state, {"checked_at": 0.0}), \
                mock.patch.object(DS.D, "one", side_effect=one), mock.patch.object(DS.D, "exec") as x:
            return DS.ran_col("r."), [c.args[0] for c in x.call_args_list]

    def test_column_is_added_only_when_missing(self):
        self.assertEqual(self.ensure([None]), (", r.RAN_AT", []))
        col, sent = self.ensure([Exception("invalid identifier"), None])
        self.assertEqual((col, len(sent)), (", r.RAN_AT", 1))
        self.assertIn("ADD COLUMN IF NOT EXISTS RAN_AT", sent[0])

    def test_page_still_loads_without_the_column(self):
        self.assertEqual(self.ensure([Exception("x"), Exception("x")])[0], "")


if __name__ == "__main__":
    unittest.main()
