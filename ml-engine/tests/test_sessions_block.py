"""Admin > Sessions > Block / Unblock (11-Dec-2026), with a fake auth store."""
import json
import os
import unittest
from unittest import mock

os.environ.setdefault("JWT_SECRET", "test-secret")

from app.api import admin  # noqa: E402


class _Req:
    headers = {}
    client = type("C", (), {"host": "10.0.0.1"})()


ME = {"id": 1, "username": "admin", "roles": ["ADMIN"], "permissions": ["admin_sessions:manage", "admin_users:edit"]}


class BlockTest(unittest.TestCase):
    def setUp(self):
        self.users = {1: {"username": "admin", "is_active": True}, 5: {"username": "v00743", "is_active": True}}
        self.sa = set()
        self.execs, self.ended, self.audits = [], [], []
        p = [mock.patch.object(admin.db, "one", side_effect=lambda sql, params=None, conn=None:
                               self.users.get((params or {}).get("id"))),
             mock.patch.object(admin.db, "exec_", side_effect=self._exec),
             mock.patch.object(admin, "_is_sa_user", side_effect=lambda uid: uid in self.sa),
             mock.patch.object(admin, "_active_sa_count", side_effect=lambda excluding=None: len(self.sa - {excluding})),
             mock.patch.object(admin, "_end_sessions", side_effect=lambda uid, u, r, reason: self.ended.append((uid, reason))),
             mock.patch.object(admin, "audit", side_effect=lambda **k: self.audits.append(k)),
             mock.patch.object(admin, "client_ip", return_value="10.0.0.1")]
        for x in p:
            x.start()
            self.addCleanup(x.stop)

    def _exec(self, sql, params=None, conn=None):
        self.execs.append(sql)
        u = self.users[params["id"]]
        u["is_active"] = "is_active = TRUE" in sql
        return 1

    def test_block_deactivates_ends_sessions_and_logs_reason(self):
        out = json.loads(admin.block_user("5", _Req(), {"reason": "left company"}, ME).body)
        self.assertFalse(self.users[5]["is_active"])
        self.assertEqual(self.ended, [(5, "Blocked: left company")])
        self.assertEqual(self.audits[0]["action"], admin.BLOCK_ACTION)
        self.assertEqual(self.audits[0]["resource"], "user:5")
        self.assertIn("cannot sign in", out["message"])

    def test_unblock_reactivates_and_clears_lock(self):
        self.users[5]["is_active"] = False
        admin.unblock_user("5", _Req(), ME)
        self.assertTrue(self.users[5]["is_active"])
        self.assertIn("locked_until = NULL", self.execs[-1])
        self.assertEqual(self.audits[0]["action"], admin.UNBLOCK_ACTION)

    def test_needs_user_edit_permission(self):
        me = {**ME, "permissions": ["admin_sessions:manage"]}
        with self.assertRaises(admin.ApiError) as e:
            admin.block_user("5", _Req(), {}, me)
        self.assertEqual(e.exception.status_code if hasattr(e.exception, "status_code") else 403, 403)
        self.assertTrue(self.users[5]["is_active"])

    def test_cannot_block_self(self):
        with self.assertRaises(admin.ApiError):
            admin.block_user("1", _Req(), {}, ME)
        self.assertTrue(self.users[1]["is_active"])

    def test_non_sa_cannot_block_sa(self):
        self.sa = {5, 9}
        with self.assertRaises(admin.ApiError):
            admin.block_user("5", _Req(), {}, ME)
        self.assertEqual(self.ended, [])

    def test_last_sa_cannot_be_blocked(self):
        self.sa = {5}
        me = {**ME, "roles": ["SUPER_ADMIN"]}
        with self.assertRaises(admin.ApiError):
            admin.block_user("5", _Req(), {}, me)
        self.assertTrue(self.users[5]["is_active"])

    def test_already_blocked(self):
        self.users[5]["is_active"] = False
        with self.assertRaises(admin.ApiError):
            admin.block_user("5", _Req(), {}, ME)


if __name__ == "__main__":
    unittest.main()
