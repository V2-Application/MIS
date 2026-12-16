"""Report Snapshots auto refresh: one job per report, the lock queue, the data gate, cross-server schedule pick-up."""
import datetime as dt
import time
import unittest
from unittest import mock

from app.api import dump_engine as eng
from app.report_snapshot import SnapError
from app.report_snapshot import schedule as SCH


class Queue(unittest.TestCase):
    """Two reports at the same time: the second waits for the batch lock instead of failing."""
    def go(self, errors, cancel=False):
        t, it, notes = [0], iter(errors), []

        def start():
            e = next(it)
            if e:
                raise e
            return "ran"
        return SCH.run_when_free(start, cancelled=lambda: cancel, note=notes.append,
                                 sleep=lambda s: t.__setitem__(0, t[0] + s), clock=lambda: t[0]), notes

    def test_waits_for_the_lock(self):
        busy = SnapError(409, "busy")
        self.assertEqual(self.go([None]), ("ran", []))
        res, notes = self.go([busy, busy, None])
        self.assertEqual((res, len(notes)), ("ran", 2))

    def test_other_errors_and_stop(self):
        with self.assertRaisesRegex(SnapError, "bad"):
            self.go([SnapError(400, "bad")])
        with self.assertRaisesRegex(SnapError, "Stopped"):
            self.go([SnapError(409, "busy")] * 3, cancel=True)
        with self.assertRaisesRegex(SnapError, "busy"):
            self.go([SnapError(409, "busy")] * 5000)


class Job(unittest.TestCase):
    def run_one(self, **opts):
        from app.api import dumps
        seen = {}

        def batch(ids, *_a, group=None, **_k):
            seen.update(ids=ids, group=group, active=dumps._dump_active)
            return {"batchId": 1, "status": "SUCCESS", "success": 1, "failed": 0, "skipped": 0, "total": 1, "summary": "ok"}
        with mock.patch("app.report_snapshot.engine.run_batch", batch):
            jid = dumps.start_report_snapshot(opts)["jobId"]
            for _ in range(60):
                if dumps._dump_jobs[jid]["status"] in ("done", "failed"):
                    break
                time.sleep(0.05)
        self.assertEqual(dumps._dump_jobs[jid]["status"], "done")
        return seen

    def test_one_report_or_group_without_a_dump_slot(self):
        self.assertEqual(self.run_one(reportId=301), {"ids": [301], "group": None, "active": 0})
        self.assertEqual(self.run_one(), {"ids": None, "group": "DAILY", "active": 0})

    def test_config_rules(self):
        from app.api import dump_sched_rules as R
        v = lambda c: R.validate({"name": "x", "viewKind": "report_snapshot", "cronExpr": "30 7 * * *", "config": c}, None)["data"]["config"]  # noqa: E731
        self.assertEqual(v({"reportId": 301, "waitMinutes": 120}), {"reportId": 301, "waitMinutes": 120})
        self.assertEqual(v({}), {"group": "DAILY", "waitMinutes": 0})


class Save(unittest.TestCase):
    def test_server_is_fixed_whatever_the_request_says(self):
        from app.api import dump_scheduler as DS
        with mock.patch.object(SCH.S, "get_report", return_value={"REPORT_NAME": "A", "IS_ACTIVE": True}), \
                mock.patch.object(SCH.S, "audit"), mock.patch.object(SCH, "_rows", return_value={}), \
                mock.patch.object(DS, "_create", return_value={}) as create:
            SCH.save({}, 5, {"cronExpr": "30 7 * * *", "enabled": True, "waitMinutes": 0, "runHost": "MY-LAPTOP"}, "me", None)
        self.assertEqual(create.call_args[0][1]["runHost"], SCH.RUN_HOST)
        self.assertEqual(create.call_args[0][1]["config"], {"reportId": 5, "waitMinutes": 0})


class Gate(unittest.TestCase):
    SRC = {"table": "BRONZE.DAY_WISE_ST_VAR_SALE", "store": "ST_CD"}
    WANT = dt.date(2026, 12, 15)

    def days(self, st=600, n=1000, last=True):
        d = [{"d": self.WANT - dt.timedelta(days=i), "n": 1000, "st": 600} for i in range(7, 0, -1)]
        return d + ([{"d": self.WANT, "n": n, "st": st}] if last else [])

    def test_day_gap(self):
        self.assertIsNone(SCH.day_gap(self.SRC, self.days(), self.WANT))
        self.assertIn("no 15-Dec", SCH.day_gap(self.SRC, self.days(last=False), self.WANT))
        self.assertIn("stores", SCH.day_gap(self.SRC, self.days(st=100), self.WANT))
        self.assertIn("rows", SCH.day_gap(self.SRC, self.days(n=10), self.WANT))

    def wait(self, answers, minutes=10, cancel=False):
        t = [0]
        it = iter(answers)
        notes = []
        SCH.wait_for_data(minutes, cancelled=lambda: cancel, note=notes.append, gaps=lambda: next(it),
                          sleep=lambda s: t.__setitem__(0, t[0] + s), clock=lambda: t[0])
        return notes

    def test_waits_then_runs(self):
        self.assertEqual(self.wait([[]]), [])
        self.assertEqual(len(self.wait([["x"], ["x"], []])), 2)

    def test_gives_up_and_stops(self):
        with self.assertRaisesRegex(SnapError, "last good copy"):
            self.wait([["x"]] * 20)
        with self.assertRaisesRegex(SnapError, "Stopped"):
            self.wait([["x"]] * 20, cancel=True)


class Sync(unittest.TestCase):
    def row(self, **kw):
        return {"ID": 1, "NAME": "A", "VIEW_KIND": "report_snapshot", "CRON_EXPR": "30 7 * * *", "TIMEZONE": "Asia/Kolkata",
                "ENABLED": True, "CONFIG_JSON": "{}", "START_AT": None, "END_AT": None, "RUN_ONCE": False,
                "TIMEOUT_MIN": None, "RUN_HOST": eng.INSTANCE, **kw}

    def test_picks_up_add_change_move_and_delete(self):
        rows = []
        with mock.patch.multiple(eng, SCHEDULER_ENABLED=True, tasks={}, _seen={}, _ensure_ticker=lambda: None,
                                 _enabled_rows=lambda: rows), mock.patch.object(eng, "owns_view_kind", return_value=True):
            rows[:] = [self.row()]
            self.assertEqual(eng.sync_schedules(), 1)
            first = eng.tasks[1]
            self.assertEqual(eng.sync_schedules(), 0)
            self.assertIs(eng.tasks[1], first)                      # unchanged: left alone
            rows[:] = [self.row(CRON_EXPR="0 8 * * *")]
            self.assertEqual(eng.sync_schedules(), 1)
            self.assertIsNot(eng.tasks[1], first)
            rows[:] = [self.row(RUN_HOST="some-other-server")]
            eng.sync_schedules()
            self.assertNotIn(1, eng.tasks)
            rows[:] = [self.row()]
            eng.sync_schedules()
            rows[:] = []                                            # switched off or deleted elsewhere
            self.assertEqual(eng.sync_schedules(), 1)
            self.assertNotIn(1, eng.tasks)


if __name__ == "__main__":
    unittest.main()
