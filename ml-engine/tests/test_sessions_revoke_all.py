"""Admin > Sessions > Sign out all (09-Dec-2026): POST /api/admin/sessions/revoke-all, with a fake auth store."""
import json
import os
import unittest
from unittest import mock

os.environ.setdefault("JWT_SECRET", "test-secret")

from app.api import admin, sessiontrack  # noqa: E402


class _Req:
    headers = {}
    client = type("C", (), {"host": "10.0.0.1"})()


def _sid(h):
    return f"sid-{h}"


class RevokeAllTest(unittest.TestCase):
    def setUp(self):
        self.live = [{"id": 1, "token_hash": "h1", "user_id": 10, "username": "ME"},
                     {"id": 2, "token_hash": "h2", "user_id": 11, "username": "A"},
                     {"id": 3, "token_hash": "h3", "user_id": 11, "username": "A"}]
        self.execs = []
        self.revoked = []
        p = [mock.patch.object(admin.db, "rows", side_effect=self._rows),
             mock.patch.object(admin.db, "exec_", side_effect=lambda sql, params=None, conn=None: self.execs.append((sql, params)) or 1),
             mock.patch.object(sessiontrack, "sid_of_hash", side_effect=_sid),
             mock.patch.object(sessiontrack, "revoke", side_effect=self.revoked.append),
             mock.patch.object(admin, "client_ip", return_value="10.0.0.1")]
        for x in p:
            x.start()
            self.addCleanup(x.stop)
        self.me = {"id": 10, "username": "ME", "sid": "sid-h1"}

    def _rows(self, sql, params=None, conn=None):
        self.last_rows_params = params
        ids = set((params or {}).values())
        return [r for r in self.live if not ids or r["id"] in ids]

    def _call(self, body):
        r = admin.revoke_all_sessions(_Req(), body, self.me)
        return json.loads(r.body)

    def test_all_keeps_own_session(self):
        out = self._call(None)
        self.assertEqual(out["ended"], 2)
        self.assertEqual(out["users"], 1)
        self.assertEqual(sorted(self.revoked), ["sid-h2", "sid-h3"])
        upd = [e for e in self.execs if e[0].startswith("UPDATE")][0]
        self.assertEqual(sorted(upd[1].values()), [2, 3])
        ins = [e for e in self.execs if e[0].startswith("INSERT")][0]
        self.assertEqual(ins[1]["action"], sessiontrack.REVOKE_ACTION)
        self.assertEqual({ins[1]["r0"], ins[1]["r1"]}, {"sid-h2", "sid-h3"})

    def test_only_given_ids(self):
        out = self._call({"ids": [3, "3", None]})
        self.assertEqual(out["ended"], 1)
        self.assertEqual(self.revoked, ["sid-h3"])

    def test_own_only_is_nothing(self):
        out = self._call({"ids": [1]})
        self.assertEqual(out["ended"], 0)
        self.assertEqual(self.execs, [])

    def test_bad_ids(self):
        with self.assertRaises(admin.ApiError):
            self._call({"ids": "all"})

    def test_audit_failure_does_not_undo(self):
        def ex(sql, params=None, conn=None):
            if sql.startswith("INSERT"):
                raise RuntimeError("quota")
            self.execs.append((sql, params))
            return 1
        admin.db.exec_.side_effect = ex
        out = self._call(None)
        self.assertEqual(out["ended"], 2)


if __name__ == "__main__":
    unittest.main()
