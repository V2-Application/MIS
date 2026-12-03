"""Regression tests for the security review of 03-Dec-2026 (no Snowflake, no network).

1. The Ask SQL guard (app/api/mis_ask_sql.check_sql) refuses the bypasses found in review:
   db..object names, GET_DDL and other metadata functions, quoted function names. Ordinary
   allow-listed SELECTs still pass.
2. The client IP used for rate limits and the audit log is the hop our own proxy saw, not the
   forgeable first entry of X-Forwarded-For.

Run:  venv\\Scripts\\python -m unittest discover -s tests -v   (from ml-engine)
"""
import os
import unittest

os.environ.setdefault("JWT_SECRET", "unit-test-only")

from app.api import mis_ask_sql as ask  # noqa: E402
from app.api.http import real_client_ip  # noqa: E402

T = "V2RETAIL.AKS_GOLD.VW_MIS_DISP_VS_SALE"


class AskSqlGuard(unittest.TestCase):
    def ok(self, sql):
        ask.check_sql(sql)

    def bad(self, sql):
        with self.assertRaises(ask.SqlError, msg=sql):
            ask.check_sql(sql)

    def test_plain_select_still_allowed(self):
        self.assertIn(T, ask.ALLOW)
        self.ok(f"SELECT * FROM {T} LIMIT 10")
        self.ok(f"WITH x AS (SELECT * FROM {T}) SELECT COUNT(*) FROM x")
        self.ok(f"SELECT 1.5 * 2, 'a..b', 'GET_DDL(' FROM {T}")      # inside literals: harmless

    def test_empty_name_part_refused(self):
        self.bad("WITH V2RETAIL AS (SELECT 1 x FROM " + T + ") SELECT * FROM V2RETAIL..ANY_TABLE")
        self.bad("SELECT * FROM V2RETAIL . . AUTH_USERS")

    def test_metadata_functions_refused(self):
        self.bad(f"SELECT GET_DDL('DATABASE','V2RETAIL') FROM {T} LIMIT 1")
        self.bad(f"SELECT get_ddl ('schema','V2RETAIL.APP_AUTH') FROM {T}")
        self.bad(f"SELECT GET_PRESIGNED_URL('@s','f') FROM {T}")

    def test_quoted_function_name_refused(self):
        self.bad(f'SELECT "GET_DDL"(\'DATABASE\',\'V2RETAIL\') FROM {T}')
        self.bad(f'SELECT "SYSTEM$CANCEL_ALL_QUERIES"(1) FROM {T}')

    def test_old_guards_still_hold(self):
        self.bad(f"SELECT * FROM {T}; DROP TABLE X")
        self.bad("SELECT * FROM V2RETAIL.APP_AUTH.AUTH_USERS")
        self.bad(f"DELETE FROM {T}")


class ClientIp(unittest.TestCase):
    def test_forged_first_entry_ignored(self):
        # browser sent "X-Forwarded-For: 1.2.3.4"; vite appended the real peer
        self.assertEqual(real_client_ip("127.0.0.1", "1.2.3.4, 10.0.0.7"), "10.0.0.7")

    def test_cloudflared_hop_skipped(self):
        # forged, then the address Cloudflare saw, then cloudflared on this machine
        self.assertEqual(real_client_ip("127.0.0.1", "1.2.3.4, 203.0.113.9, 127.0.0.1"), "203.0.113.9")

    def test_header_ignored_from_remote_peer(self):
        self.assertEqual(real_client_ip("10.0.0.7", "1.2.3.4"), "10.0.0.7")

    def test_no_header(self):
        self.assertEqual(real_client_ip("10.0.0.7", None), "10.0.0.7")
        self.assertEqual(real_client_ip("127.0.0.1", ""), "127.0.0.1")


class DumpFolders(unittest.TestCase):
    def setUp(self):
        from app.api import dumps
        self.ok = dumps.out_dir_allowed
        self._env = {k: os.environ.pop(k, None) for k in ("DUMP_ALLOWED_ROOTS", "DUMP_UNLOAD_DIR")}

    def tearDown(self):
        for k, v in self._env.items():
            if v is not None:
                os.environ[k] = v

    def test_schedule_roots_allowed(self):
        self.assertTrue(self.ok(r"\\mis\01-MIS\SnowFlake\01-MR-ST\2026-12-03"))
        self.assertTrue(self.ok(r"\\Mis\01-mis\SnowFlake\03-PR-PO\x"))           # case differs
        self.assertTrue(self.ok(r"\\192.168.151.21\01-central- reports\01-DAILY\x"))

    def test_other_places_refused(self):
        self.assertFalse(self.ok(r"\\attacker-host\x\2026-12-03"))                 # NTLM capture
        self.assertFalse(self.ok(r"C:\inetpub\wwwroot\x"))
        self.assertFalse(self.ok(r"\\mis\01-MIS-evil\x"))                          # prefix, not a parent
        self.assertFalse(self.ok(""))

    def test_env_override(self):
        os.environ["DUMP_ALLOWED_ROOTS"] = r"D:\dumps"
        self.assertTrue(self.ok(r"D:\dumps\a"))
        self.assertFalse(self.ok(r"\\mis\01-MIS\a"))
        self.assertFalse(self.ok(r"D:\dumps\..\secrets"))                          # .. folded away first


class LoginPasswordEncryption(unittest.TestCase):
    """app/api/login_crypto.py: the password arrives RSA-OAEP-SHA256 encrypted with a one-time nonce."""

    def seal(self, issued, password, nonce=None):
        import base64
        import json
        from cryptography.hazmat.primitives import hashes, serialization
        from cryptography.hazmat.primitives.asymmetric import padding
        pub = serialization.load_der_public_key(base64.b64decode(issued["key"]))
        ct = pub.encrypt(json.dumps({"p": password, "n": nonce or issued["nonce"]}).encode(),
                         padding.OAEP(mgf=padding.MGF1(hashes.SHA256()), algorithm=hashes.SHA256(), label=None))
        return base64.b64encode(ct).decode()

    def test_round_trip_and_single_use(self):
        from app.api import login_crypto as lc
        k = lc.issue()
        blob = self.seal(k, "Pässw0rd ✓")
        self.assertEqual(lc.open_password(blob, k["kid"]), "Pässw0rd ✓")
        with self.assertRaises(lc.LoginCryptoError) as cm:          # the same request again: a replay
            lc.open_password(blob, k["kid"])
        self.assertEqual(cm.exception.code, "stale")

    def test_old_key_and_garbage(self):
        from app.api import login_crypto as lc
        k = lc.issue()
        with self.assertRaises(lc.LoginCryptoError) as cm:
            lc.open_password(self.seal(k, "x"), "not-this-process")
        self.assertEqual(cm.exception.code, "stale")
        for junk in ("", "AAAA", "!!not base64!!", None):
            with self.assertRaises(lc.LoginCryptoError) as cm:
                lc.open_password(junk, k["kid"])
            self.assertEqual(cm.exception.code, "bad")

    def test_unknown_nonce_refused(self):
        from app.api import login_crypto as lc
        k = lc.issue()
        with self.assertRaises(lc.LoginCryptoError):
            lc.open_password(self.seal(k, "x", nonce="made-up"), k["kid"])


class PlainTextLoginRefused(unittest.TestCase):
    def setUp(self):
        self._env = {k: os.environ.pop(k, None) for k in ("LOGIN_REQUIRE_ENCRYPTED", "LOGIN_PLAINTEXT_USERS")}

    def tearDown(self):
        for k, v in self._env.items():
            os.environ.pop(k, None)
            if v is not None:
                os.environ[k] = v

    def test_default_refuses_people_but_not_the_pst_service(self):
        from app.api.auth import _require_encrypted
        self.assertTrue(_require_encrypted("v12345"))
        self.assertTrue(_require_encrypted("admin"))
        self.assertFalse(_require_encrypted("PST-Proxy "))

    def test_switches(self):
        from app.api.auth import _require_encrypted
        os.environ["LOGIN_REQUIRE_ENCRYPTED"] = "0"
        self.assertFalse(_require_encrypted("admin"))
        os.environ["LOGIN_REQUIRE_ENCRYPTED"] = "1"
        os.environ["LOGIN_PLAINTEXT_USERS"] = "svc-a, svc-b"
        self.assertFalse(_require_encrypted("svc-b"))
        self.assertTrue(_require_encrypted("pst-proxy"))


if __name__ == "__main__":
    unittest.main()
