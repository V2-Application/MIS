"""The stuck-run sweep asks a cacheable question first, so an idle night does not wake the warehouse.

Run from ml-engine:  python -m unittest tests.test_dump_stale_gate
"""
import unittest
from unittest import mock

from app.api import dump_engine as E

STALE = {"ID": 7, "SCHEDULE_ID": 3, "HOST_NAME": "X", "AGE_MIN": 15, "NAME": "T"}


class StaleGate(unittest.TestCase):
    def sweep(self, open_rows, stale_rows):
        """(runs closed, queries sent, writes sent, mails) - nothing reaches Snowflake."""
        with mock.patch.object(E.D, "query", side_effect=[open_rows, stale_rows]) as q, \
                mock.patch.object(E.D, "exec", return_value=1) as x, mock.patch.object(E, "_bg") as bg:
            n = E.close_stale_runs()
        return n, [c.args[0] for c in q.call_args_list], [c.args[0] for c in x.call_args_list], bg.call_count

    def test_nothing_open_sends_only_the_gate(self):
        n, queries, writes, mails = self.sweep([], [STALE])
        self.assertEqual((n, len(queries), writes, mails), (0, 1, [], 0))

    def test_gate_is_cacheable(self):
        gate = self.sweep([], [])[1][0].upper()
        for word in ("CURRENT_", "@", "HEARTBEAT"):
            self.assertNotIn(word, gate)

    def test_stuck_run_is_still_closed_and_mailed(self):
        n, queries, writes, mails = self.sweep([{"ID": 7}], [STALE])
        self.assertEqual((n, len(queries), mails), (1, 2, 1))
        self.assertIn("HEARTBEAT_AT <", queries[1])
        self.assertIn("STATUS='FAILED'", writes[0])

    def test_healthy_open_run_is_left_alone(self):
        n, queries, writes, mails = self.sweep([{"ID": 7}], [])
        self.assertEqual((n, len(queries), writes, mails), (0, 2, [], 0))


if __name__ == "__main__":
    unittest.main()
