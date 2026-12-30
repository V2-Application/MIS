"""30-Dec-2026: MIS Report dumps written by Snowflake (schedule option fastCsv). No Snowflake needed."""
import csv
import json
import os
import tempfile
import unittest
from types import SimpleNamespace as NS
from unittest import mock

from app.api import dump_sched_rules as R
from app.api import dumps as D
from app.routes import sf_mis_report as M


class Resp:
    ok, status = True, 200

    def __init__(self, data, step):
        self.data, self.step = data, step

    def chunks(self):
        for i in range(0, len(self.data), self.step):
            yield self.data[i:i + self.step]

    def close(self):
        pass


def wire(files, end=True, block=50):
    out = json.dumps({"header": ["REG", "A,B"]}).encode() + b"\n"
    for vals, n, data in files:
        out += json.dumps({"values": vals, "rows": n}).encode() + b"\n"
        for i in range(0, len(data), block):
            b = data[i:i + block]
            out += b"%d\n" % len(b) + b
        out += b"0\n"
    return out + (b'{"end": true}\n' if end else b"")


def rows(reg, n):
    return b"".join(b'"%s",%d\r\n' % (reg.encode(), i) for i in range(n))


class FastExport(unittest.TestCase):
    def setUp(self):
        t = tempfile.TemporaryDirectory()
        self.addCleanup(t.cleanup)
        self.dir = t.name
        p = mock.patch.object(D, "MIS_PACK_CSV_ROWS", 10)
        p.start()
        self.addCleanup(p.stop)

    def run_(self, data, levels=("REG",), step=7, job=None):
        self.job = job or {"errors": [], "files": 0}
        with mock.patch.object(D, "post_stream", return_value=Resp(data, step)):
            return D.mis_fast_export(self.job, defn={}, slug="st-x", frm="a", to="b", colFilters=[],
                                     levels=list(levels), base=self.dir)

    def read(self, name):
        with open(os.path.join(self.dir, name), newline="") as f:
            return list(csv.reader(f))

    def test_files_parts_and_header(self):
        for step in (1, 7, 100000):
            for block in (3, 50, 100000):
                n = self.run_(wire([(["R1"], 25, rows("R1", 25)), (["R2"], 10, rows("R2", 10))], block=block), step=step)
                self.assertEqual(n, 4)
                self.assertEqual(sorted(os.listdir(self.dir)),
                                 [f"st-x_a_to_b__REG_{x}.csv" for x in ("R1_part1", "R1_part2", "R1_part3", "R2")])
                got = []
                for i, want in ((1, 10), (2, 10), (3, 5)):
                    r = self.read(f"st-x_a_to_b__REG_R1_part{i}.csv")
                    self.assertEqual(r[0], ["REG", "A,B"])
                    self.assertEqual(len(r) - 1, want)
                    got += r[1:]
                self.assertEqual(got, [["R1", str(i)] for i in range(25)])
                self.assertIn("3 _part files", self.job["errors"][0])

    def test_packed_file_name_and_cut(self):
        with mock.patch.object(D, "post_stream", return_value=Resp(wire([([], 25, rows("R", 25))]), 7)):
            job = {"errors": [], "files": 0}
            self.assertEqual(D.mis_fast_export(job, defn={}, slug="st-x", frm="a", to="b", colFilters=[], levels=[],
                                               base=self.dir, suffix="DIV_KIDS", cap=20), 2)
        self.assertEqual(sorted(os.listdir(self.dir)), [f"st-x_a_to_b__DIV_KIDS_part{i}.csv" for i in (1, 2)])
        self.assertEqual([len(self.read(n)) - 1 for n in sorted(os.listdir(self.dir))], [20, 5])

    def test_one_file_is_never_cut(self):
        self.assertEqual(self.run_(wire([([], 25, rows("R", 25))]), levels=()), 1)
        self.assertEqual(len(self.read("st-x_a_to_b.csv")), 26)

    def test_bad_streams_leave_no_file(self):
        bad = [wire([(["R1"], 25, rows("R1", 25))], end=False),           # cut off
               wire([(["R1"], 25, rows("R1", 25))])[:200],
               wire([(["R1"], 24, rows("R1", 25))]),                      # a line break inside a value
               wire([(["R1"], 5, rows("R1", 4))]),                        # rows missing
               wire([(["R/1"], 1, rows("x", 1)), (["r/1"], 1, rows("x", 1))])]    # one name twice
        for data in bad:
            with self.assertRaises(Exception):
                self.run_(data)
            self.assertEqual(os.listdir(self.dir), [])

    def test_stop_leaves_no_file(self):
        self.assertEqual(self.run_(wire([(["R1"], 5, rows("R1", 5))]), job={"errors": [], "cancel": True}), 0)
        self.assertEqual(os.listdir(self.dir), [])


class Dump(unittest.TestCase):
    def dump(self, snap=None, fast=None, packs=(), **kw):
        job = {"errors": [], "files": 0}
        snap = {"defn": {}, "pre": [], "columns": ["REG"]} if snap is None else snap
        with mock.patch.object(D, "_job", return_value=job), mock.patch.object(D, "ensure_out_dir"), \
                mock.patch.object(D, "dump_report_def", return_value={"definition": {}}), \
                mock.patch.object(D, "mis_dump_snapshot", return_value=snap or None), \
                mock.patch.object(D, "mis_pack_plan", return_value=list(packs)), \
                mock.patch.object(D, "mis_write_file", return_value=True) as self.w, \
                mock.patch.object(D, "mis_fast_export", side_effect=fast or (lambda *a, **k: 3)) as self.f, \
                mock.patch.object(D, "mis_slice_export", return_value=2) as s:
            D._run_mis_dump("j", slug="st-x", dateRule="yesterday", format="raw", base="x", levels=["REG"],
                            fixed={"from": "a", "to": "b"}, filters={}, colFilters=[], **kw)
        return job, self.f.called, s.called

    def test_paths(self):
        job, f, s = self.dump(fastCsv=True)
        self.assertEqual((job["status"], job["files"], f, s), ("done", 3, True, False))
        self.assertEqual(self.dump()[1:], (False, True))                       # off = exactly as before
        pk = [{"values": ["R1", "R2"], "rows": 5}, {"values": ["R3"], "rows": 2_000_000}]
        job, f, s = self.dump(fastCsv=True, packRows=True, packs=pk)
        self.assertEqual((job["files"], s, self.w.called), (6, False, False))
        a, b = (c.kwargs for c in self.f.call_args_list)
        self.assertEqual((a["cap"], b["cap"], a["levels"]), (0, D.MIS_PACK_CSV_ROWS, []))
        self.assertEqual(a["suffix"], D.mis_pack_suffix("REG", ["R1", "R2"]))
        self.assertEqual(a["colFilters"][-1]["vals"], ["R1", "R2"])
        job, f, s = self.dump(fastCsv=True, packRows=True, packs=pk, fast=Exception("boom"))
        self.assertEqual((job["files"], self.w.call_count), (2, 2))
        self.assertFalse(self.dump(packRows=True, packs=pk)[1])
        job, f, s = self.dump(fastCsv=True, fast=Exception("boom"))            # falls back
        self.assertEqual((job["status"], job["files"], s), ("done", 2, True))
        self.assertIn("written the normal way", job["errors"][0])
        job, f, s = self.dump(fastCsv=True, snap={})                           # no stored report
        self.assertEqual((job["files"], f, s), (2, False, True))


class Sql(unittest.TestCase):
    def test_plan(self):
        c = lambda n, t: NS(name=n, type_code=t)  # noqa: E731
        sel, keys = M._unload_plan([c("REG", 2), c("Q", 1), c("D", 3)], ["REG"])
        self.assertIn("'NA', \"REG\") AS \"REG\", \"Q\" AS \"Q\", \"D\" AS \"D\"", sel)
        self.assertEqual(len(keys), 1)
        for meta, split in (([c("T", 8)], []), ([c("Q", 1)], ["Q"]), ([c("Q", 1)], ["X"])):
            with self.assertRaises(ValueError):
                M._unload_plan(meta, split)


class Rule(unittest.TestCase):
    def test_saved_only_where_it_works(self):
        def saved(**x):
            cfg = {"slug": "st-x", "slugs": ["st-x"], "dateRule": "yesterday", "format": "raw",
                   "base": "\\\\Mis\\01-mis\\x", "levels": ["REG"], **x}
            v = R.validate_kind({"name": "T", "viewKind": "mis_report", "cronExpr": "30 7 * * *", "config": cfg}, None)
            self.assertTrue(v["ok"], v)
            return v
        self.assertIn("'fastCsv': True", str(saved(fastCsv=True)))
        self.assertIn("'fastCsv': True", str(saved(fastCsv=True, levels=[])))
        self.assertIn("'fastCsv': True", str(saved(fastCsv=True, packRows=True)))
        for x in ({}, {"fastCsv": True, "format": "template"}):
            self.assertNotIn("fastCsv", str(saved(**x)))


if __name__ == "__main__":
    unittest.main()
