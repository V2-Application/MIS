"""Admin > Sessions: Block system / Unblock (devices) and Unblock user (11-Dec-2026), with a fake auth store."""
import json
import os
import unittest
from types import SimpleNamespace
from unittest import mock

os.environ.setdefault("JWT_SECRET", "test-secret")

from app.api import admin, devices, sessiontrack  # noqa: E402

DEV_A, DEV_B = "a" * 64, "b" * 64


class _Req:
    headers = {}
    client = type("C", (), {"host": "10.0.0.1"})()


ADMIN = {"id": 1, "username": "admin", "sid": "sid-me", "roles": ["ADMIN"],
         "permissions": ["admin_sessions:manage", "admin_users:edit"]}


class BlockDeviceTest(unittest.TestCase):
    def setUp(self):
        # refresh rows: 1 = admin on DEV_B (own), 2 and 3 = two users on DEV_A, 4 = old session, no device
        self.refresh = {1: {"id": 1, "token_hash": "me", "user_id": 1, "username": "admin", "device_hash": DEV_B},
                        2: {"id": 2, "token_hash": "h2", "user_id": 5, "username": "v00743", "device_hash": DEV_A},
                        3: {"id": 3, "token_hash": "h3", "user_id": 6, "username": "ajay", "device_hash": DEV_A},
                        4: {"id": 4, "token_hash": "h4", "user_id": 7, "username": "old", "device_hash": None}}
        self.blocked, self.revoked, self.audits, self.sa = [], [], [], set()
        p = [mock.patch.object(devices, "ensure", return_value=True),
             mock.patch.object(admin.db, "one", side_effect=self._one),
             mock.patch.object(admin.db, "rows", side_effect=self._rows),
             mock.patch.object(admin.db, "exec_", side_effect=self._exec),
             mock.patch.object(sessiontrack, "sid_of_hash", side_effect=lambda h: "sid-me" if h == "me" else f"sid-{h}" if h else None),
             mock.patch.object(sessiontrack, "revoke", side_effect=self.revoked.append),
             mock.patch.object(admin, "_is_sa_user", side_effect=lambda uid: uid in self.sa),
             mock.patch.object(admin, "audit", side_effect=lambda **k: self.audits.append(k)),
             mock.patch.object(admin, "client_ip", return_value="10.0.0.1")]
        for x in p:
            x.start()
            self.addCleanup(x.stop)

    def _one(self, sql, params=None, conn=None):
        if devices.BLOCKED in sql:
            return {"x": 1} if any(b["d"] == params["d"] for b in self.blocked) else None
        r = self.refresh.get(params["id"])
        return {**r, "user_agent": "Chrome", "ip_address": "1.2.3.4"} if r else None

    def _rows(self, sql, params=None, conn=None):
        return [r for r in self.refresh.values() if r["device_hash"] == params["d"] and not r.get("revoked")]

    def _exec(self, sql, params=None, conn=None):
        if sql.lstrip().startswith("INSERT"):
            self.blocked.append(params)
        elif "revoked_at" in sql:
            self.refresh[params["id"]]["revoked"] = True
        return 1

    def test_block_system_ends_every_session_on_it_and_records_it(self):
        out = json.loads(admin.block_device("2", _Req(), {"reason": "home PC"}, ADMIN).body)
        self.assertEqual(out["ended"], 2)
        self.assertEqual(self.blocked[0]["d"], DEV_A)
        self.assertEqual(self.blocked[0]["reason"], "home PC")
        self.assertEqual(sorted(self.revoked), ["sid-h2", "sid-h3"])
        self.assertFalse(self.refresh[1].get("revoked"))          # other systems untouched
        self.assertIn(devices.BLOCK_ACTION, [a["action"] for a in self.audits])

    def test_session_without_device_cannot_be_blocked(self):
        with self.assertRaises(admin.ApiError) as e:
            admin.block_device("4", _Req(), {}, ADMIN)
        self.assertEqual(e.exception.status, 409)
        self.assertEqual(self.blocked, [])

    def test_cannot_block_own_system(self):
        with self.assertRaises(admin.ApiError) as e:
            admin.block_device("1", _Req(), {}, ADMIN)
        self.assertEqual(e.exception.status, 400)

    def test_non_sa_cannot_block_system_with_sa_on_it(self):
        self.sa = {6}
        with self.assertRaises(admin.ApiError) as e:
            admin.block_device("2", _Req(), {}, ADMIN)
        self.assertEqual(e.exception.status, 403)
        self.assertEqual(self.revoked, [])

    def test_already_blocked(self):
        self.blocked.append({"d": DEV_A})
        with self.assertRaises(admin.ApiError) as e:
            admin.block_device("2", _Req(), {}, ADMIN)
        self.assertEqual(e.exception.status, 409)

    def test_unblock_rejects_bad_id(self):
        with self.assertRaises(admin.ApiError):
            admin.unblock_device("not-a-hash", _Req(), ADMIN)


class DeviceCheckTest(unittest.TestCase):
    def test_cookie_id_format(self):
        good = "0123456789abcdef" * 3
        self.assertEqual(devices.cookie_id(SimpleNamespace(cookies={devices.DEV_COOKIE: good})), good)
        self.assertIsNone(devices.cookie_id(SimpleNamespace(cookies={devices.DEV_COOKIE: "x' OR 1=1"})))

    def test_new_browser_gets_an_id(self):
        with mock.patch.object(devices, "ensure", return_value=True):
            h, raw = devices.for_request(SimpleNamespace(cookies={}))
        self.assertEqual(h, devices.hash_of(raw))
        self.assertRegex(raw, r"^[0-9a-f]{48}$")

    def test_off_until_schema_ready(self):
        with mock.patch.object(devices, "ensure", return_value=False):
            self.assertEqual(devices.for_request(SimpleNamespace(cookies={})), (None, None))
            self.assertFalse(devices.is_blocked(DEV_A))

    def test_lookup_failure_lets_sign_in_through(self):
        with mock.patch.object(devices, "ensure", return_value=True), \
             mock.patch.object(devices.db, "one", side_effect=RuntimeError("snowflake down")):
            self.assertFalse(devices.is_blocked(DEV_A))


class UnblockUserTest(unittest.TestCase):
    def test_unblock_reactivates_and_clears_lock(self):
        user = {"username": "v04512", "is_active": False}
        sqls = []
        with mock.patch.object(admin.db, "one", return_value=user), \
             mock.patch.object(admin.db, "exec_", side_effect=lambda sql, params=None, conn=None: sqls.append(sql) or 1), \
             mock.patch.object(admin, "_is_sa_user", return_value=False), \
             mock.patch.object(admin, "audit"), mock.patch.object(admin, "client_ip", return_value="x"):
            admin.unblock_user("12", _Req(), ADMIN)
        self.assertIn("is_active = TRUE", sqls[0])
        self.assertIn("locked_until = NULL", sqls[0])

    def test_unblock_user_needs_user_edit(self):
        with self.assertRaises(admin.ApiError):
            admin.unblock_user("12", _Req(), {**ADMIN, "permissions": ["admin_sessions:manage"]})


if __name__ == "__main__":
    unittest.main()
