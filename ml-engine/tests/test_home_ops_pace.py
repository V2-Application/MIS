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


if __name__ == "__main__":
    unittest.main()
