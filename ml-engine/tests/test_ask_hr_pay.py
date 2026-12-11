"""V2 Ask employee_pay: access check, audit, and the fixed query (no personal columns)."""
import asyncio
import os
import re
import unittest
from unittest import mock

os.environ.setdefault("JWT_SECRET", "unit-test-only")   # no real ml-engine/.env needed (CI)

from app.api import ask_hr_pay as hp

PERSONAL = ["A/c No", "IFSC", "Aadhar", "PAN No", "Universal A/c", "P.F. No", "ESIC_NO", "E.S.I. No", "Mob No",
            "Phone No", "Email", "Address", "Addess", "D.O.B", "Father", "Mother", "SPOUSE", "CHILD", "Passport", "Bank"]


def _run(user, inp=None, via=None):
    ctx = {"user": user} if user is not None else {}
    if via:
        ctx["via"] = via
    return asyncio.run(hp.run("employee_pay", inp or {"mode": "list", "top_n": 10}, ctx))


class Access(unittest.TestCase):
    def setUp(self):
        self.audit = mock.patch.object(hp, "audit").start()
        self.q = mock.patch.object(hp, "_run_blocking", return_value=(["emp_code"], [["E1"]])).start()
        self.addCleanup(mock.patch.stopall)

    def test_admin_without_permission_is_refused(self):
        out = _run({"id": 1, "username": "a", "roles": ["SUPER_ADMIN"], "permissions": ["admin:manage", "sfwg_mis_ceo:run"]})
        self.assertEqual(out["error"], "no_access")
        self.assertEqual(out["say"], hp.NO_ACCESS)
        self.q.assert_not_called()
        self.assertEqual(self.audit.call_args.kwargs["status"], "denied")

    def test_voice_call_has_no_user_and_is_refused(self):
        out = _run(None, via="voice")
        self.assertEqual(out["error"], "no_access")
        self.q.assert_not_called()

    def test_holder_gets_rows_and_is_audited(self):
        out = _run({"id": 7, "username": "boss", "permissions": [hp.PERM]})
        self.assertEqual(out["rows"], [["E1"]])
        self.q.assert_called_once()
        kw = self.audit.call_args.kwargs
        self.assertEqual((kw["status"], kw["username"], kw["action"]), ("success", "boss", "ASK_EMPLOYEE_PAY"))


class Query(unittest.TestCase):
    def _cols(self, sql):
        # every quoted column the query reads
        return set(re.findall(r'"([^"]+)"', sql))

    def test_reads_no_personal_column_in_any_mode(self):
        for inp in ({"mode": "list"}, {"mode": "summary", "group_by": "location"},
                    {"mode": "list", "department": "IT", "text": "x", "order": "lowest", "active_only": False}):
            sql, _ = hp.build_sql(inp)
            for c in self._cols(sql):
                self.assertFalse(any(p.lower() in c.lower() for p in PERSONAL), c)

    def test_filters_are_bound_not_pasted(self):
        sql, binds = hp.build_sql({"mode": "list", "department": "x' OR 1=1 --", "text": "a\"; DROP"})
        self.assertNotIn("OR 1=1", sql)
        self.assertNotIn("DROP", sql)
        self.assertIn("%(department)s", sql)
        self.assertNotIn("'", binds["department"])
        self.assertNotIn('"', binds["text"])

    def test_top_n_is_capped_and_bad_group_refused(self):
        sql, _ = hp.build_sql({"mode": "list", "top_n": 100000})
        self.assertTrue(sql.rstrip().endswith(f"LIMIT {hp.MAX_ROWS}"))
        with self.assertRaises(ValueError):
            hp.build_sql({"mode": "summary", "group_by": "A/c No."})

    def test_list_where_clause_joins_cleanly(self):
        sql, _ = hp.build_sql({"mode": "list", "active_only": False})
        self.assertIn("WHERE monthly_ctc > 0", sql)
        sql, _ = hp.build_sql({"mode": "list", "location": "Patna"})
        self.assertIn("WHERE active AND loc ILIKE %(location)s AND monthly_ctc > 0", sql)


if __name__ == "__main__":
    unittest.main()
