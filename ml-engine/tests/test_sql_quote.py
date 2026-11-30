"""Snowflake string-literal quoting (VAPT Phase 1a, 30-Nov-2026).

The MIS report SQL is assembled as text, and every request value goes through a `_q` helper.
Those helpers used to double `'` only. Snowflake ALSO treats `\\` as an escape inside '...',
so `\\'` closed the literal: a filter value of  \\') OR 1=1 --  ran as SQL. They now escape
`\\` first. This test proves two things without touching Snowflake:

1. PARITY - for any value with no backslash the new literal is byte-identical to the old one,
   so no report query (and no report number) changes.
2. SAFETY - for any value at all, a Snowflake-rules lexer reads the literal back as exactly the
   original value and nothing after it: there is no way out of the string.

Run:  venv\\Scripts\\python -m unittest discover -s tests -v   (from ml-engine)
"""
import importlib
import random
import string
import unittest

# Every module whose `_q` was patched, plus the shared base the report modules delegate to.
MODULES = [
    "app.routes.sf_var_combined", "app.routes.sf_kpi", "app.routes.sf_art_kpi",
    "app.routes.sf_mis_monitor", "app.routes.sf_gandola", "app.routes.sf_inv_report",
    "app.routes.sf_tna_report", "app.routes.sf_var_po_report", "app.routes.sf_var_po_pend_report",
    "app.routes.sf_day_trend_report", "app.routes.sf_vert_inv", "app.routes.sf_month",
    "app.routes.sf_rollup_store", "app.routes.sf_rdc_majcat_month", "app.routes.sf_flr_seg",
    "app.routes.sf_flr_revdiv", "app.routes.sf_flr_revsubdiv", "app.routes.sf_flr_rollup_month",
    "app.routes.sf_flr_majcat_month", "app.mis_run_log",
]


def old_q(v):
    return "'" + str(v).replace("'", "''") + "'"


def read_snowflake_literal(sql):
    """Lex one Snowflake single-quoted literal at the start of `sql`.
    Returns (value, rest). Rules: '' is a quote, backslash escapes the next character."""
    assert sql[0] == "'", sql
    out, i = [], 1
    while i < len(sql):
        c = sql[i]
        if c == "\\":
            nxt = sql[i + 1]
            out.append({"n": "\n", "t": "\t", "r": "\r", "0": "\0", "b": "\b"}.get(nxt, nxt))
            i += 2
            continue
        if c == "'":
            if i + 1 < len(sql) and sql[i + 1] == "'":
                out.append("'")
                i += 2
                continue
            return "".join(out), sql[i + 1:]
        out.append(c)
        i += 1
    raise ValueError("unterminated literal")


PAYLOADS = [
    "\\') OR 1=1 --", "\\'", "abc\\", "\\\\'", "a'b", "''", "\\n", "x\\'; DROP TABLE T; --",
    "O'NEIL", "MEN'S WEAR", "", "  ", "unicode ✓ é", "%_like!", "a\\b\\c",
]


class QuoteTests(unittest.TestCase):
    def setUp(self):
        self.helpers = []
        for name in MODULES:
            mod = importlib.import_module(name)
            self.helpers.append((name, mod._q))

    def test_parity_without_backslash(self):
        rnd = random.Random(42)
        alphabet = string.ascii_letters + string.digits + " '%_-.,/()&\"!@#"
        samples = ["", "A", "O'NEIL", "2025-26", "HB%", "DM_01", "KURTA'S ST"] + [
            "".join(rnd.choice(alphabet) for _ in range(rnd.randint(0, 40))) for _ in range(2000)]
        for name, q in self.helpers:
            for s in samples:
                self.assertEqual(q(s), old_q(s), f"{name} changed output for {s!r}")

    def test_no_escape_from_literal(self):
        rnd = random.Random(7)
        alphabet = "ab'\\ ;-)(\n"
        samples = PAYLOADS + ["".join(rnd.choice(alphabet) for _ in range(rnd.randint(0, 12)))
                              for _ in range(3000)]
        for name, q in self.helpers:
            for s in samples:
                lit = q(s) + " AND INJECTED"
                value, rest = read_snowflake_literal(lit)
                self.assertEqual(value, str(s), f"{name}: {s!r} read back as {value!r}")
                self.assertEqual(rest, " AND INJECTED", f"{name}: {s!r} escaped the literal")

    def test_old_helper_was_injectable(self):
        # Documents the bug this fixes: the OLD helper lets the payload out of the string.
        _, rest = read_snowflake_literal(old_q("\\') OR 1=1 --") + " AND X")
        self.assertTrue(rest.startswith(") OR 1=1"), rest)


if __name__ == "__main__":
    unittest.main()
