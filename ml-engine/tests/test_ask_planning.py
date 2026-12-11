"""V2 Ask planning reference + daily DFS change check (11-Dec-2026).

    venv\\Scripts\\python -m unittest tests.test_ask_planning
"""
import asyncio
import os
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
os.environ.setdefault("JWT_SECRET", "test-secret-test-secret-test-secret-1234")

from app.api import ask_planning, ask_planning_watch as watch  # noqa: E402

DOC = """# Planning reference

## Transfer-in plan
How the transfer-in plan works. TRF_IN_STK_Q = closing MBQ - opening stock.
Sources: `ml-engine/app/algorithms/transfer_in_month.py`, `db-scripts/71_mtf_st_cont_seg.sql`

## Sale budget
Budget = LYSP x growth.
Sources: `ml-engine/app/algorithms/sale_budget.py`
"""


class PlanningWatch(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        t = self.tmp.name
        self.repo = os.path.join(t, "dfs")
        for p, body in (("ml-engine/app/algorithms/transfer_in_month.py", b"a = 1\r\n"),
                        ("db-scripts/71_mtf_st_cont_seg.sql", b"select 1"),
                        ("ml-engine/app/algorithms/sale_budget.py", b"b = 2")):
            os.makedirs(os.path.dirname(os.path.join(self.repo, p)), exist_ok=True)
            with open(os.path.join(self.repo, p), "wb") as f:
                f.write(body)
        doc = os.path.join(t, "planning.md")
        with open(doc, "w", encoding="utf-8") as f:
            f.write(DOC)
        self.patches = [mock.patch.object(watch, "DOC", doc), mock.patch.object(ask_planning, "_PATH", doc),
                        mock.patch.object(watch, "BASELINE", os.path.join(t, "base.json")),
                        mock.patch.object(watch, "STATUS", os.path.join(t, "logs", "status.json")),
                        mock.patch.dict(os.environ, {"DFS_REPO_PATH": self.repo, "DFS_GITHUB_TOKEN": ""})]
        for p in self.patches:
            p.start()
        ask_planning._CACHE.clear()

    def tearDown(self):
        for p in self.patches:
            p.stop()
        self.tmp.cleanup()

    def test_sources_parsed(self):
        s = watch.section_sources()
        self.assertEqual(s["transfer_in_plan"], ["ml-engine/app/algorithms/transfer_in_month.py",
                                                 "db-scripts/71_mtf_st_cont_seg.sql"])

    def test_no_change_no_warning(self):
        asyncio.run(watch.write_baseline())
        st = asyncio.run(watch.check())
        self.assertEqual(st["changed"], {})
        self.assertNotIn("warning", ask_planning.lookup("transfer_in_plan", ""))

    def test_line_endings_only_is_not_a_change(self):
        asyncio.run(watch.write_baseline())
        with open(os.path.join(self.repo, "ml-engine/app/algorithms/transfer_in_month.py"), "wb") as f:
            f.write(b"a = 1\n")
        self.assertEqual(asyncio.run(watch.check())["changed"], {})

    def test_change_warns_only_its_section_and_keeps_first_date(self):
        asyncio.run(watch.write_baseline())
        with open(os.path.join(self.repo, "ml-engine/app/algorithms/transfer_in_month.py"), "wb") as f:
            f.write(b"a = 2\n")
        st = asyncio.run(watch.check())
        self.assertIn("ml-engine/app/algorithms/transfer_in_month.py", st["changed"])
        first = st["changed"]["ml-engine/app/algorithms/transfer_in_month.py"]
        r = ask_planning.lookup("transfer_in_plan", "")
        self.assertIn("may be out of date", r["warning"])
        self.assertNotIn("warning", ask_planning.lookup("sale_budget", ""))
        self.assertEqual(asyncio.run(watch.check())["changed"]["ml-engine/app/algorithms/transfer_in_month.py"], first)
        asyncio.run(watch.write_baseline())          # reference rewritten -> warning clears
        self.assertNotIn("warning", ask_planning.lookup("transfer_in_plan", ""))

    def test_missing_file_warns(self):
        asyncio.run(watch.write_baseline())
        os.remove(os.path.join(self.repo, "ml-engine/app/algorithms/sale_budget.py"))
        asyncio.run(watch.check())
        self.assertIn("warning", ask_planning.lookup("sale_budget", ""))

    def test_unreadable_source_keeps_known_changes(self):
        asyncio.run(watch.write_baseline())
        with open(os.path.join(self.repo, "ml-engine/app/algorithms/sale_budget.py"), "wb") as f:
            f.write(b"b = 3")
        asyncio.run(watch.check())
        with mock.patch.dict(os.environ, {"DFS_REPO_PATH": os.path.join(self.repo, "nope")}):
            st = asyncio.run(watch.check())
        self.assertTrue(st["error"])
        self.assertIn("ml-engine/app/algorithms/sale_budget.py", st["changed"])

    def test_git_clone_reads_origin_main_not_local_branch(self):
        import subprocess

        def git(cwd, *a):
            subprocess.run(["git", "-c", "user.email=t@t", "-c", "user.name=t", *a], cwd=cwd, check=True, capture_output=True)
        t = self.tmp.name
        origin, clone = os.path.join(t, "origin.git"), os.path.join(t, "clone")
        git(self.repo, "init", "-q", "-b", "main")
        git(self.repo, "add", "-A")
        git(self.repo, "commit", "-q", "-m", "x")
        git(t, "clone", "-q", "--bare", self.repo, origin)
        git(t, "clone", "-q", origin, clone)
        with mock.patch.dict(os.environ, {"DFS_REPO_PATH": clone}):
            asyncio.run(watch.write_baseline())
            git(clone, "checkout", "-q", "-b", "feature")          # local branch edit: not main -> no warning
            with open(os.path.join(clone, "ml-engine/app/algorithms/sale_budget.py"), "wb") as f:
                f.write(b"b = 99")
            git(clone, "commit", "-q", "-am", "local")
            st = asyncio.run(watch.check())
            self.assertEqual(st["changed"], {})
            self.assertIn("origin/main", st["source"])
            with open(os.path.join(self.repo, "ml-engine/app/algorithms/sale_budget.py"), "wb") as f:
                f.write(b"b = 5")                                   # change merged to main upstream
            git(self.repo, "commit", "-q", "-am", "main change")
            git(self.repo, "push", "-q", origin, "main")
            st = asyncio.run(watch.check())
            self.assertEqual(list(st["changed"]), ["ml-engine/app/algorithms/sale_budget.py"])

    def test_search_and_index(self):
        r = ask_planning.lookup("", "budget growth")
        self.assertEqual(r["topics_returned"][0], "sale_budget")
        idx = ask_planning.lookup("index", "")
        self.assertEqual([t["topic"] for t in idx["topics"]], ["transfer_in_plan", "sale_budget"])
        self.assertIn("freshness", idx)


PULSE_DOC = """# V2Pulse reference

## ALC gap report
GAP = plan - allocated.
Sources: `deploy/31_alc_gap_views.sql`
"""


class V2PulseRef(unittest.TestCase):
    """The second reference: own repo setting, own fingerprints, warnings never cross over to planning."""
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        t = self.tmp.name
        self.dfs, self.pulse = os.path.join(t, "dfs"), os.path.join(t, "pulse")
        for root, p, body in ((self.dfs, "ml-engine/app/algorithms/sale_budget.py", b"b = 2"),
                              (self.pulse, "deploy/31_alc_gap_views.sql", b"create view x")):
            os.makedirs(os.path.dirname(os.path.join(root, p)), exist_ok=True)
            with open(os.path.join(root, p), "wb") as f:
                f.write(body)
        docs = {}
        for name, body in (("planning.md", DOC), ("v2pulse.md", PULSE_DOC)):
            docs[name] = os.path.join(t, name)
            with open(docs[name], "w", encoding="utf-8") as f:
                f.write(body)
        self.patches = [
            mock.patch.object(watch, "DOC", docs["planning.md"]), mock.patch.object(ask_planning, "_PATH", docs["planning.md"]),
            mock.patch.object(watch, "PULSE_DOC", docs["v2pulse.md"]),
            mock.patch.object(ask_planning, "_PULSE_PATH", docs["v2pulse.md"]),
            mock.patch.object(watch, "BASELINE", os.path.join(t, "pb.json")),
            mock.patch.object(watch, "STATUS", os.path.join(t, "logs", "ps.json")),
            mock.patch.object(watch, "PULSE_BASELINE", os.path.join(t, "vb.json")),
            mock.patch.object(watch, "PULSE_STATUS", os.path.join(t, "logs", "vs.json")),
            mock.patch.dict(os.environ, {"DFS_REPO_PATH": self.dfs, "PULSE_REPO_PATH": self.pulse,
                                         "DFS_GITHUB_TOKEN": "", "PULSE_GITHUB_TOKEN": ""})]
        for p in self.patches:
            p.start()
        ask_planning._CACHE.clear()

    def tearDown(self):
        for p in self.patches:
            p.stop()
        self.tmp.cleanup()

    def test_own_repo_and_no_cross_warning(self):
        asyncio.run(watch.write_baseline("planning"))
        base = asyncio.run(watch.write_baseline("v2pulse"))
        self.assertIn(self.pulse, base["source"])
        with open(os.path.join(self.pulse, "deploy/31_alc_gap_views.sql"), "wb") as f:
            f.write(b"create view y")
        st = asyncio.run(watch.check("v2pulse"))
        self.assertEqual(list(st["changed"]), ["deploy/31_alc_gap_views.sql"])
        self.assertEqual(asyncio.run(watch.check("planning"))["changed"], {})
        r = asyncio.run(ask_planning.run("v2pulse_logic", {"topic": "alc_gap_report", "text": ""}, None))
        self.assertIn("V2Pulse code", r["warning"])
        self.assertNotIn("warning", asyncio.run(ask_planning.run("planning_logic", {"topic": "sale_budget", "text": ""}, None)))

    def test_pulse_token_falls_back_to_dfs_token(self):
        with mock.patch.dict(os.environ, {"PULSE_REPO_PATH": "", "PULSE_GITHUB_TOKEN": "", "DFS_GITHUB_TOKEN": "x"}):
            self.assertEqual(watch._source("v2pulse"), ("github", "V2-Application/v2-pulse@main"))

    def test_missing_reference_says_so(self):
        os.remove(watch.PULSE_DOC)
        r = ask_planning.lookup("index", "", "v2pulse")
        self.assertIn("V2Pulse reference is not installed", r["error"])


if __name__ == "__main__":
    unittest.main()
