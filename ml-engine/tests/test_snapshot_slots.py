"""Two snapshots at a time, in line order, never the same report twice; and dumps that wait for yesterday's data.

Run from ml-engine:  python -m unittest tests.test_snapshot_slots
"""
import threading
import time
import unittest
from unittest import mock

from app.api import dump_sched_rules as R
from app.api import dumps as DM
from app.report_snapshot import SnapError
from app.report_snapshot import engine as E
from app.report_snapshot import schedule as SCH


def until(cond, secs=5):
    end = time.time() + secs
    while time.time() < end:
        if cond():
            return True
        time.sleep(0.01)
    return False


class FakeLocks:
    """The LOCK table in memory: what the engine's UPDATEs and SELECTs do to it."""

    def __init__(self):
        self.rows, self.mutex, self.batch = {n: None for n in E.S.LOCK_NAMES}, threading.Lock(), 0

    def execute(self, sql, params=None, **_k):
        p = params or {}
        with self.mutex:
            if "SET BATCH_ID = @b" in sql:
                if self.rows[p["n"]] is None:
                    self.rows[p["n"]] = (p["b"], p["h"])
                    return 1
                return 0
            if "SET BATCH_ID = NULL" in sql:
                for n, v in self.rows.items():
                    if v and v[0] == p["b"]:
                        self.rows[n] = None
            return 1

    def scalar(self, *_a, **_k):
        with self.mutex:
            self.batch += 1
            return self.batch

    def q(self, sql, params=None):
        with self.mutex:
            return [{"BATCH_ID": v[0], "HOLDER": v[1]} for v in self.rows.values() if v and v[0] != (params or {}).get("b")]

    def held(self):
        return sum(1 for v in self.rows.values() if v)


class Slots(unittest.TestCase):
    def setUp(self):
        self.t = FakeLocks()
        for p in (mock.patch.object(E.sfdb, "execute", self.t.execute), mock.patch.object(E.sfdb, "scalar", self.t.scalar),
                  mock.patch.object(E.S, "_q", self.t.q), mock.patch.object(E.S, "ensure_tables"),
                  mock.patch.object(E, "close_interrupted", return_value=0),
                  mock.patch.object(E.S, "reports_for_run", side_effect=lambda ids, g: [
                      {"REPORT_ID": i, "REPORT_NAME": f"R{i}", "RUN_ORDER": 1} for i in (ids or [1, 2, 3])])):
            p.start()
            self.addCleanup(p.stop)

    def finish(self, b):
        with mock.patch.object(E, "run_report", return_value={"status": "SUCCESS"}):
            return E._execute(b, "SCHEDULED", "t")

    def test_two_at_a_time_then_409_and_all_given_back(self):
        self.assertEqual(E.S.SLOTS, 2)
        a, b = E._begin([1], "SCHEDULED", "t", None), E._begin([2], "SCHEDULED", "t", None)
        with self.assertRaises(SnapError) as c:
            E._begin([3], "SCHEDULED", "t", None)
        self.assertEqual((c.exception.status, self.t.held()), (409, 2))
        self.assertEqual(self.finish(a)["status"], "SUCCESS")
        self.assertEqual(self.t.held(), 1)
        third = E._begin([3], "SCHEDULED", "t", None)
        self.finish(b)
        self.finish(third)
        self.assertEqual(self.t.held(), 0)

    def test_same_report_never_twice(self):
        a = E._begin([1], "MANUAL", "me", None)
        with self.assertRaisesRegex(SnapError, "already being loaded"):
            E._begin([1], "SCHEDULED", "t", None)
        self.assertEqual(self.t.held(), 1)                       # the refused one gave its slot back
        self.finish(a)
        self.finish(E._begin([1], "SCHEDULED", "t", None))

    def test_report_11_is_not_report_1(self):
        a, b = E._begin([11], "MANUAL", "me", None), E._begin([1], "MANUAL", "me", None)
        self.finish(a)
        self.finish(b)

    def test_several_reports_run_alone(self):
        a = E._begin([1], "SCHEDULED", "t", None)
        for ids in ([2, 3], None):
            with self.assertRaises(SnapError):
                E._begin(ids, "MANUAL", "me", None)
            self.assertEqual(self.t.held(), 1)
        self.finish(a)
        b = E._begin([2, 3], "MANUAL", "me", None)
        self.assertEqual(self.t.held(), 2)
        with self.assertRaises(SnapError):
            E._begin([1], "SCHEDULED", "t", None)
        self.finish(b)
        self.assertEqual(self.t.held(), 0)

    def test_server_on_the_old_code_blocks(self):
        self.t.rows["BATCH"] = (99, "DataCenter scheduler")      # no #report tag
        with self.assertRaisesRegex(SnapError, "DataCenter"):
            E._begin([1], "SCHEDULED", "t", None)
        self.assertEqual(self.t.held(), 1)
        self.t.rows["BATCH"] = None
        self.finish(E._begin([1], "SCHEDULED", "t", None))       # and this process's slot came back

    def test_line_order_two_at_a_time(self):
        """Six scheduled reports: started in the order they fired, never more than two together."""
        order, now, peak, lock = [], [0], [0], threading.Lock()

        def load(rep, _ctx):
            with lock:
                order.append(rep["REPORT_ID"])
                now[0] += 1
                peak[0] = max(peak[0], now[0])
            time.sleep(0.05)
            with lock:
                now[0] -= 1
            return {"status": "SUCCESS"}

        tickets = [SCH.Ticket() for _ in range(6)]

        def go(i):
            SCH.run_when_free(lambda: E.run_batch([i], began=tickets[i].leave), cancelled=lambda: False,
                              note=lambda m: None, sleep=lambda s: time.sleep(0.002), ticket=tickets[i])
        with mock.patch.object(E, "run_report", side_effect=load):
            for t in tickets:
                t.join()                                         # all in line before the first thread runs
            ths = [threading.Thread(target=go, args=(i,)) for i in reversed(range(6))]
            for t in ths:
                t.start()
            for t in ths:
                t.join(20)
        self.assertEqual(peak[0], 2)
        self.assertEqual(sorted(order), list(range(6)))
        for pos, rid in enumerate(order):
            self.assertLessEqual(abs(pos - rid), 1, order)       # two start together, so neighbours may swap
        self.assertEqual((SCH.Ticket._line, self.t.held()), ([], 0))

    def test_stop_and_failure_leave_the_line(self):
        t = SCH.Ticket()
        with self.assertRaisesRegex(SnapError, "Stopped"):
            SCH.run_when_free(mock.Mock(side_effect=SnapError(409, "busy")), cancelled=lambda: True,
                              note=lambda m: None, sleep=lambda s: None, ticket=t)
        with self.assertRaisesRegex(SnapError, "bad"):
            SCH.run_when_free(mock.Mock(side_effect=SnapError(400, "bad")), cancelled=lambda: False,
                              note=lambda m: None, ticket=t)
        self.assertEqual(SCH.Ticket._line, [])


class DumpWait(unittest.TestCase):
    CFG = {"slug": "dc-mj", "slugs": ["dc-mj"], "dateRule": "yesterday", "format": "raw", "base": "X:/none"}

    def setUp(self):
        self.ran = []

        def run(jid, **_k):
            self.ran.append(jid)
            DM._job(jid).update(status="done")
        p = mock.patch.object(DM, "_run_mis_dump", side_effect=run)
        p.start()
        self.addCleanup(p.stop)

    def start(self, **opts):
        return DM._dump_jobs[DM.start_mis({**self.CFG, **opts})["jobId"]]

    def idle(self):
        self.assertTrue(until(lambda: DM._dump_active == 0 and not DM._dump_locks))

    def test_waits_without_a_slot_then_runs(self):
        ready = threading.Event()

        def wait(_m, **k):
            k["note"]("waiting for data")
            ready.wait(5)
        with mock.patch.object(SCH, "wait_for_data", side_effect=wait) as w:
            job = self.start(waitMinutes=60)
            self.assertTrue(until(lambda: job["current"] == "waiting for data"))
            self.assertEqual((job["status"], DM._dump_active, self.ran), ("queued", 0, []))
            ready.set()
            self.assertTrue(until(lambda: job["status"] == "done"))
            self.assertEqual((w.call_args[0][0], len(self.ran)), (60, 1))
            self.idle()

    def test_no_data_fails_without_a_file(self):
        with mock.patch.object(SCH, "wait_for_data", side_effect=SnapError(409, "not complete")):
            job = self.start(waitMinutes=60)
            self.assertTrue(until(lambda: job["status"] == "failed"))
            self.assertEqual((job["error"], self.ran), ("not complete", []))
            self.idle()

    def test_stop_while_waiting(self):
        with mock.patch.object(SCH, "data_gaps", return_value=["no sale"]), \
                mock.patch.object(SCH.wait_for_data, "__kwdefaults__",
                                  {**SCH.wait_for_data.__kwdefaults__, "gaps": lambda: ["no sale"],
                                   "sleep": lambda s: time.sleep(0.01)}):
            jid = DM.start_mis({**self.CFG, "waitMinutes": 60})["jobId"]
            job = DM._dump_jobs[jid]
            self.assertTrue(until(lambda: "no sale" in job["current"]))
            self.assertTrue(DM.cancel(jid))
            self.idle()
            self.assertEqual((job["status"], self.ran), ("failed", []))

    def test_todays_schedules_do_not_wait(self):
        with mock.patch.object(SCH, "wait_for_data", side_effect=AssertionError("must not wait")):
            for opts in ({}, {"waitMinutes": 0}, {"waitMinutes": 60, "dateRule": "last_month"},
                         {"waitMinutes": 60, "from": "2026-12-01", "to": "2026-12-01"}):
                job = self.start(**opts)
                self.assertTrue(until(lambda: job["status"] == "done"), opts)
                self.idle()

    def test_message(self):
        with self.assertRaisesRegex(SnapError, "nothing was written. no sale yet"):
            SCH.wait_for_data(0, cancelled=lambda: False, note=lambda m: None, gaps=lambda: ["no sale yet"], kept="written")

    def test_saved_only_when_set(self):
        def saved(c):
            return R.validate({"name": "x", "viewKind": "mis_report", "cronExpr": "0 6 * * *", "config": c}, None)["data"]["config"]
        self.assertNotIn("waitMinutes", saved(self.CFG))         # an existing schedule is stored exactly as before
        self.assertNotIn("waitMinutes", saved({**self.CFG, "waitMinutes": 0}))
        self.assertEqual(saved({**self.CFG, "waitMinutes": "240"})["waitMinutes"], 240)


if __name__ == "__main__":
    unittest.main()
