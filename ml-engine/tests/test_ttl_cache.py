"""In-process TTL cache for the metadata endpoints (app/ttl_cache.py). No Snowflake.

Run:  venv\\Scripts\\python -m unittest discover -s tests -v   (from ml-engine)
"""
import threading
import time
import unittest

from pydantic import BaseModel
from typing import Optional

from app.ttl_cache import TTLCache, is_refresh, make_key


class Clock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t


class Req(BaseModel):
    dim: Optional[str] = None
    filters: Optional[dict] = None
    search: Optional[str] = None


class KeyTests(unittest.TestCase):
    def test_dict_order_does_not_matter(self):
        a = make_key("x", {"a": 1, "b": [1, 2]})
        b = make_key("x", {"b": [1, 2], "a": 1})
        self.assertEqual(a, b)

    def test_every_field_is_part_of_the_key(self):
        base = Req(dim="SEG", filters={"ST_CD": ["HB05"]}, search="")
        self.assertNotEqual(make_key("v", base), make_key("v", Req(dim="SEG", filters={"ST_CD": ["HB06"]}, search="")))
        self.assertNotEqual(make_key("v", base), make_key("v", Req(dim="SEG", filters={"ST_CD": ["HB05"]}, search="x")))
        self.assertNotEqual(make_key("v", base), make_key("v", Req(dim="ZONE", filters={"ST_CD": ["HB05"]}, search="")))
        self.assertEqual(make_key("v", base), make_key("v", Req(search="", filters={"ST_CD": ["HB05"]}, dim="SEG")))

    def test_endpoint_name_is_part_of_the_key(self):
        self.assertNotEqual(make_key("a/values", {"k": 1}), make_key("b/values", {"k": 1}))

    def test_refresh_flag(self):
        for v in ("1", 1, "true", "yes", True):
            self.assertTrue(is_refresh(v), v)
        for v in (None, "", "0", 0, "no"):
            self.assertFalse(is_refresh(v), v)


class CacheTests(unittest.TestCase):
    def setUp(self):
        self.clock = Clock()
        self.c = TTLCache(max_entries=3, enabled=True, clock=self.clock)
        self.calls = 0

    def fn(self):
        self.calls += 1
        return {"n": self.calls, "rows": [1, 2]}

    def test_hit_within_ttl_and_expiry(self):
        self.assertEqual(self.c.get_or_compute("k", self.fn, 10)["n"], 1)
        self.clock.t += 9.9
        self.assertEqual(self.c.get_or_compute("k", self.fn, 10)["n"], 1)
        self.clock.t += 0.2
        self.assertEqual(self.c.get_or_compute("k", self.fn, 10)["n"], 2)

    def test_errors_are_never_cached(self):
        def boom():
            raise RuntimeError("snowflake down")
        with self.assertRaises(RuntimeError):
            self.c.get_or_compute("k", boom, 10)
        self.assertEqual(len(self.c), 0)
        self.assertEqual(self.c.get_or_compute("k", self.fn, 10)["n"], 1)

    def test_cacheable_veto(self):
        self.c.get_or_compute("k", self.fn, 10, cacheable=lambda v: False)
        self.c.get_or_compute("k", self.fn, 10, cacheable=lambda v: False)
        self.assertEqual(self.calls, 2)
        self.assertEqual(len(self.c), 0)

    def test_refresh_bypasses_and_restores(self):
        self.c.get_or_compute("k", self.fn, 10)
        self.assertEqual(self.c.get_or_compute("k", self.fn, 10, refresh=True)["n"], 2)
        self.assertEqual(self.c.get_or_compute("k", self.fn, 10)["n"], 2)

    def test_values_are_isolated_copies(self):
        v = self.c.get_or_compute("k", self.fn, 10)
        v["rows"].append(99)
        self.assertEqual(self.c.get_or_compute("k", self.fn, 10)["rows"], [1, 2])

    def test_max_entries_evicts_oldest(self):
        for i, k in enumerate("abcd"):
            self.clock.t += 1
            self.c.set(k, i, 100)
        self.assertEqual(len(self.c), 3)
        self.assertFalse(self.c.get("a")[0])
        self.assertTrue(self.c.get("d")[0])

    def test_invalidate_prefix(self):
        self.c.set("sf-day-trend/params|[]", 1, 100)
        self.c.set("sf-mis-report/catalogue|[]", 2, 100)
        self.c.invalidate("sf-day-trend/")
        self.assertFalse(self.c.get("sf-day-trend/params|[]")[0])
        self.assertTrue(self.c.get("sf-mis-report/catalogue|[]")[0])

    def test_disabled_always_computes(self):
        c = TTLCache(max_entries=3, enabled=False)
        c.get_or_compute("k", self.fn, 10)
        c.get_or_compute("k", self.fn, 10)
        self.assertEqual(self.calls, 2)

    def test_concurrent_misses_compute_once(self):
        c = TTLCache(max_entries=10, enabled=True)
        n = {"calls": 0}
        lock = threading.Lock()

        def slow():
            with lock:
                n["calls"] += 1
            time.sleep(0.2)
            return {"ok": True}

        out = []
        ts = [threading.Thread(target=lambda: out.append(c.get_or_compute("k", slow, 10))) for _ in range(8)]
        for t in ts:
            t.start()
        for t in ts:
            t.join()
        self.assertEqual(n["calls"], 1)
        self.assertEqual(out, [{"ok": True}] * 8)


if __name__ == "__main__":
    unittest.main()
