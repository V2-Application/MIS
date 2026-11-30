"""Snowflake session pool behind get_sf_connection() (app/sf_pool.py). Stub connector, no network.

Run:  venv\\Scripts\\python -m unittest discover -s tests -v   (from ml-engine)
"""
import itertools
import threading
import unittest

from app import sf_query_tag
from app.sf_cancel import QueryGuard
from app.sf_pool import PooledConnection, SessionPool, changes_session

_ids = itertools.count(1)


class FakeCursor:
    def __init__(self, conn):
        self.connection = conn
        self.closed = False

    def execute(self, sql, *a, **kw):
        if self.connection._closed:
            raise RuntimeError("Connection is closed")
        self.connection.log.append(sql)
        if self.connection.fail_on and self.connection.fail_on in sql:
            raise RuntimeError("390114 Authentication token has expired")
        self.connection.busy += 1
        try:
            if self.connection.hold is not None:
                self.connection.hold.wait(5)
        finally:
            self.connection.busy -= 1
        return self

    def fetchall(self):
        return [(1,)]

    def fetchone(self):
        return (1,)

    def close(self):
        self.closed = True


class FakeConn:
    def __init__(self):
        self.session_id = next(_ids)
        self._closed = False
        self.log = []
        self.fail_on = None
        self.hold = None
        self.busy = 0

    def cursor(self, *a, **kw):
        if self._closed:
            raise RuntimeError("Connection is closed")
        return FakeCursor(self)

    def close(self):
        self._closed = True

    def is_closed(self):
        return self._closed

    def commit(self):
        pass

    def rollback(self):
        pass


class Clock:
    def __init__(self):
        self.t = 0.0

    def __call__(self):
        return self.t


class PoolTests(unittest.TestCase):
    def setUp(self):
        self.clock = Clock()
        self.pool = SessionPool(enabled=True, max_idle=2, idle_s=300, ping_s=60, clock=self.clock)
        self.opened = []
        self.tok = sf_query_tag.bind(None)

    def tearDown(self):
        sf_query_tag.reset(self.tok)

    def open(self):
        c = FakeConn()
        self.opened.append(c)
        return c

    def get(self, key="k"):
        return self.pool.connect(key, self.open)

    def exec_(self, conn, sql):
        cur = conn.cursor()
        cur.execute(sql)
        cur.close()

    # -- reuse ---------------------------------------------------------------
    def test_clean_session_is_reused(self):
        c1 = self.get()
        self.assertIsInstance(c1, PooledConnection)
        self.exec_(c1, "SELECT DISTINCT SEG FROM T")
        c1.close()
        c2 = self.get()
        self.assertEqual(len(self.opened), 1)
        self.assertIs(c2._rawc, self.opened[0])
        self.assertFalse(self.opened[0].is_closed())

    def test_keys_are_separate(self):
        self.get("read").close()
        self.get("compute")
        self.assertEqual(len(self.opened), 2)

    def test_disabled_returns_raw_connection(self):
        pool = SessionPool(enabled=False)
        c = pool.connect("k", self.open)
        self.assertIs(c, self.opened[0])

    # -- what retires a session ---------------------------------------------
    def test_session_state_statements_are_not_pooled(self):
        for sql in ("USE WAREHOUSE AKS_WH_L", "use schema X", "ALTER SESSION SET TIMEZONE='UTC'",
                    "CREATE TEMPORARY TABLE t AS SELECT 1", "create or replace temp table t (a int)",
                    "BEGIN", "SET x = 1", "  -- c\n unset x", "CALL sp()", "EXECUTE IMMEDIATE 'x'",
                    "COMMIT"):
            with self.subTest(sql=sql):
                self.assertTrue(changes_session(sql))
                c = self.get()
                raw = c._rawc
                self.exec_(c, sql)
                c.close()
                self.assertTrue(raw.is_closed())
                self.assertEqual(self.pool.idle_count(), 0)

    def test_harmless_statements(self):
        for sql in ("SELECT 1", "UPDATE t\n SET x = 1", "SELECT * FROM t WHERE A = 'USER'",
                    "ALTER SESSION SET QUERY_TAG = '{\"app\":\"df\",\"x\":\"it''s\"}'",
                    "ALTER SESSION UNSET QUERY_TAG"):
            with self.subTest(sql=sql):
                self.assertFalse(changes_session(sql))
        self.assertTrue(changes_session("ALTER SESSION SET QUERY_TAG = 'a'; USE ROLE X"))

    def test_query_tag_statement_keeps_session_poolable_but_forces_retag(self):
        c = self.get()
        sf_query_tag.apply(c, {"app": "df", "mod": "x"})   # a route re-tagging its own session
        c.close()
        raw = self.opened[0]
        self.assertFalse(raw.is_closed())
        before = len(raw.log)
        self.get()
        self.assertEqual(len(self.opened), 1)
        self.assertTrue(raw.log[before].startswith("ALTER SESSION UNSET QUERY_TAG"))

    def test_failed_statement_retires_session(self):
        c = self.get()
        self.opened[0].fail_on = "BOOM"
        with self.assertRaises(RuntimeError):
            self.exec_(c, "SELECT BOOM")
        c.close()
        self.assertTrue(self.opened[0].is_closed())
        self.assertEqual(self.pool.idle_count(), 0)

    def test_cancel_guarded_session_is_never_pooled(self):
        c = self.get()
        g = QueryGuard("t")
        cur = c.cursor()
        g.execute(cur, "SELECT 1")
        self.assertEqual(g._session_id, self.opened[0].session_id)
        c.close()
        self.assertTrue(self.opened[0].is_closed())

    def test_close_while_running_retires_session(self):
        c = self.get()
        raw = self.opened[0]
        raw.hold = threading.Event()
        t = threading.Thread(target=lambda: self.exec_(c, "SELECT 1"))
        t.start()
        while raw.busy == 0:
            pass
        c.close()                                    # e.g. another thread aborting the request
        raw.hold.set()
        t.join()
        self.assertTrue(raw.is_closed())
        self.assertEqual(self.pool.idle_count(), 0)

    def test_double_close_and_use_after_close(self):
        c = self.get()
        c.close()
        c.close()
        self.assertEqual(self.pool.idle_count(), 1)
        self.assertTrue(c.is_closed())
        with self.assertRaises(Exception):
            c.cursor()
        self.assertEqual(c.session_id, self.opened[0].session_id)   # plain reads still answer

    def test_cursor_after_close_cannot_execute(self):
        c = self.get()
        cur = c.cursor()
        c.close()
        with self.assertRaises(Exception):
            cur.execute("SELECT 1")
        self.assertEqual(self.opened[0].log, [])

    def test_context_manager_error_retires_session(self):
        with self.assertRaises(ValueError):
            with self.get() as c:
                self.exec_(c, "SELECT 1")
                raise ValueError()
        self.assertTrue(self.opened[0].is_closed())
        with self.get() as c:
            self.exec_(c, "SELECT 1")
        self.assertEqual(self.pool.idle_count(), 1)

    # -- checkout health -----------------------------------------------------
    def test_dead_idle_session_is_discarded(self):
        self.get().close()
        self.opened[0]._closed = True
        self.get()
        self.assertEqual(len(self.opened), 2)

    def test_old_idle_session_is_closed(self):
        self.get().close()
        self.clock.t += 301
        self.get()
        self.assertEqual(len(self.opened), 2)
        self.assertTrue(self.opened[0].is_closed())

    def test_ping_after_idle_and_failed_ping_discards(self):
        self.get().close()
        self.clock.t += 10
        self.get().close()
        self.assertNotIn("SELECT 1", self.opened[0].log)        # fresh enough: no ping
        self.clock.t += 61
        self.get().close()
        self.assertIn("SELECT 1", self.opened[0].log)
        self.clock.t += 61
        self.opened[0].fail_on = "SELECT 1"
        self.get()
        self.assertEqual(len(self.opened), 2)
        self.assertTrue(self.opened[0].is_closed())

    def test_retag_for_a_different_request(self):
        tok = sf_query_tag.bind({"app": "df", "mod": "a", "ep": "GET /a"})
        try:
            self.get().close()
        finally:
            sf_query_tag.reset(tok)
        tok = sf_query_tag.bind({"app": "df", "mod": "b", "ep": "GET /b"})
        try:
            self.get().close()
            self.get().close()                   # same tag again: no second ALTER
        finally:
            sf_query_tag.reset(tok)
        alters = [s for s in self.opened[0].log if s.startswith("ALTER SESSION SET QUERY_TAG")]
        self.assertEqual(len(alters), 1)
        self.assertIn("GET /b", alters[0])

    def test_pool_is_bounded(self):
        cs = [self.get() for _ in range(5)]
        for c in cs:
            c.close()
        self.assertEqual(self.pool.idle_count(), 2)
        self.assertEqual(sum(c.is_closed() for c in self.opened), 3)

    # -- threads ---------------------------------------------------------------
    def test_threads_never_share_a_session(self):
        pool = SessionPool(enabled=True, max_idle=4, idle_s=300, ping_s=60)
        lock = threading.Lock()
        opened, in_use, errors = [], set(), []

        def open_():
            c = FakeConn()
            with lock:
                opened.append(c)
            return c

        def worker():
            for _ in range(200):
                c = pool.connect("k", open_)
                raw = c._rawc
                with lock:
                    if id(raw) in in_use:
                        errors.append("shared")
                    in_use.add(id(raw))
                cur = c.cursor()
                cur.execute("SELECT 1")
                with lock:
                    in_use.discard(id(raw))
                c.close()

        ts = [threading.Thread(target=worker) for _ in range(12)]
        for t in ts:
            t.start()
        for t in ts:
            t.join()
        self.assertEqual(errors, [])
        self.assertLessEqual(pool.idle_count(), 4)
        snap = pool.snapshot()
        self.assertEqual(snap["opened"] + snap["reused"], 12 * 200)


if __name__ == "__main__":
    unittest.main()
