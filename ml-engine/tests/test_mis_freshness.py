"""MIS Monitor - Data Freshness verdicts (app/routes/mis_freshness.py). No Snowflake.

Run:  venv\\Scripts\\python -m unittest tests.test_mis_freshness -v   (from ml-engine)
"""
import datetime as dt
import unittest

from app.routes import mis_freshness as m

IST = m.IST


def at(y, mo, d, h=9, mi=0):
    return dt.datetime(y, mo, d, h, mi, tzinfo=IST)


def src(**kw):
    base = dict(day=m._date("DT"), store="ST_CD", due="06:00")
    base.update(kw)
    return m.S("t", "Test", "BRONZE.T", **base)


def days(start, n, rows=1000, stores=400, skip=(), override=None):
    out = []
    for i in range(n):
        d = start + dt.timedelta(days=i)
        if d in skip:
            continue
        r = {"d": d, "n": rows, "st": stores}
        if override and d in override:
            r.update(override[d])
        out.append(r)
    return out


D = dt.date


class SourceListTests(unittest.TestCase):
    def test_every_entry_is_well_formed(self):
        keys = set()
        for s in m.SOURCES:
            self.assertNotIn(s["key"], keys)
            keys.add(s["key"])
            self.assertEqual(len(s["table"].split(".")), 2, s["table"])
            self.assertEqual(len(s["alter_of"].split(".")), 2, s["alter_of"])
            h, mi = (int(x) for x in s["due"].split(":"))
            self.assertTrue(0 <= h < 24 and 0 <= mi < 60)
            if not s["day"]:
                self.assertTrue(s["max_age_h"], f"{s['table']} has no date and no max_age_h")

    def test_retired_po_tables_are_not_watched(self):
        # Every PO page reads GOLD.*_DAILY_SNAP since 05-Nov-2026; the old tables are frozen.
        tables = {s["table"] for s in m.SOURCES}
        self.assertNotIn("BRONZE.ST_VAR_PO", tables)
        self.assertNotIn("BRONZE.ST_VAR_PO_GRC", tables)

    def test_profile_sql_is_windowed_and_counts_stores(self):
        s = next(x for x in m.SOURCES if x["key"] == "vbrp")
        sql = m.profile_sql(s, D(2026, 12, 14))
        self.assertIn("FKART_ANA = 'FP'", sql)
        self.assertIn("FKDAT_ANA >= '20261205'", sql)
        self.assertIn("COUNT(DISTINCT WERKS)", sql)


class ExpectedDayTests(unittest.TestCase):
    def test_before_and_after_due(self):
        s = src(due="06:00")
        self.assertEqual(m.expected_day(s, at(2026, 12, 14, 5, 59)), D(2026, 12, 12))
        self.assertEqual(m.expected_day(s, at(2026, 12, 14, 6, 0)), D(2026, 12, 13))


class JudgeTests(unittest.TestCase):
    now = at(2026, 12, 14, 9, 0)

    def test_up_to_date(self):
        v = m.judge(src(), self.now, days=days(D(2026, 12, 5), 9))
        self.assertEqual(v["status"], "OK", v["reasons"])
        self.assertEqual(v["dataDay"], "2026-12-13")
        self.assertEqual(v["behindDays"], 0)

    def test_one_day_behind_is_late(self):
        v = m.judge(src(), self.now, days=days(D(2026, 12, 4), 9))   # ends 12-Dec
        self.assertEqual(v["status"], "LATE")

    def test_two_days_behind_is_stale(self):
        v = m.judge(src(), self.now, days=days(D(2026, 12, 3), 9))   # ends 11-Dec
        self.assertEqual(v["status"], "STALE")

    def test_future_rows_do_not_win(self):
        # VBRP on 14-Dec-2026: one row dated 2029 made MAX() say the table was years ahead.
        d = days(D(2026, 12, 5), 9) + [{"d": D(2029, 2, 23), "n": 1, "st": 1}]
        v = m.judge(src(), self.now, days=d)
        self.assertEqual(v["dataDay"], "2026-12-13")
        self.assertEqual(v["futureRows"], 1)
        self.assertEqual(v["status"], "OK")

    def test_short_newest_day_is_late(self):
        v = m.judge(src(), self.now, days=days(D(2026, 12, 5), 9,
                                               override={D(2026, 12, 13): {"st": 40}}))
        self.assertEqual(v["status"], "LATE")
        self.assertTrue(any("13-Dec has 40 stores" in r for r in v["reasons"]))

    def test_broken_older_day_still_reported(self):
        # MIS_VERT_INV_ART 12-Dec: 74,865 rows against ~25M, with 13-Dec fine.
        v = m.judge(src(store=None), self.now, days=days(D(2026, 12, 5), 9, rows=25_000_000,
                                                         override={D(2026, 12, 12): {"n": 74_865}}))
        self.assertEqual(v["status"], "LATE")
        self.assertTrue(any("12-Dec has 74,865 rows" in r for r in v["reasons"]))

    def test_missing_day_reported_only_for_every_day_sources(self):
        d = days(D(2026, 12, 5), 9, skip={D(2026, 12, 12)})
        self.assertEqual(m.judge(src(every_day=True), self.now, days=d)["status"], "LATE")
        self.assertEqual(m.judge(src(), self.now, days=d)["status"], "OK")

    def test_missing_day_empty_at_feed_is_not_late(self):
        # GRC_DAILY_SNAP 20-Dec-2026: no vendor GRC was posted, so there was nothing to snapshot.
        s = src(every_day=True, feed=("SILVER.F", "D"))
        gap = D(2026, 12, 12)
        d = days(D(2026, 12, 5), 9, skip={gap})
        feed = {r["d"]: 10 for r in d}
        v = m.judge(s, self.now, days=d, feed_days=feed)
        self.assertEqual((v["status"], v["badDays"]), ("OK", 0))
        self.assertTrue(any("12-Dec has no rows at source" in r for r in v["reasons"]))
        # Rows at the feed, or a feed that was not read / came back empty: still a problem.
        v = m.judge(s, self.now, days=d, feed_days={**feed, gap: 349})
        self.assertEqual((v["status"], v["reasons"]), ("LATE", ["12-Dec is missing (349 rows at source)"]))
        for f in (None, {}):
            self.assertEqual(m.judge(s, self.now, days=d, feed_days=f)["status"], "LATE")

    def test_newest_day_empty_at_feed(self):
        s = src(every_day=True, feed=("SILVER.F", "D"))
        d = days(D(2026, 12, 4), 9)                                  # ends 12-Dec, 13-Dec expected
        feed = {r["d"]: 10 for r in d}
        self.assertEqual(m.judge(s, self.now, days=d, feed_days=feed)["status"], "OK")
        self.assertEqual(m.judge(s, self.now, days=d, feed_days={**feed, D(2026, 12, 13): 5})["status"], "LATE")
        # Two empty days in a row may be the feed itself stopped.
        self.assertEqual(m.judge(s, self.now, days=d[:-1], feed_days=feed)["status"], "STALE")

    def test_low_day_that_matches_the_feed_is_not_late(self):
        # GRC_DAILY_SNAP 27-Dec-2026, a Sunday: 50 rows against ~968, and exactly 50 at the feed.
        s = src(store=None, every_day=True, feed=("SILVER.F", "D"))
        low = D(2026, 12, 13)
        d = days(D(2026, 12, 5), 9, override={low: {"n": 50}})
        feed = {r["d"]: r["n"] for r in d}
        v = m.judge(s, self.now, days=d, feed_days=feed)
        self.assertEqual((v["status"], v["badDays"]), ("OK", 0))
        self.assertTrue(any("13-Dec has 50 rows" in r and "quiet day" in r for r in v["reasons"]))
        # More rows at the feed, none there, or a feed that was not read: still a problem.
        for f in ({**feed, low: 900}, {k: n for k, n in feed.items() if k != low}, {}, None):
            self.assertEqual(m.judge(s, self.now, days=d, feed_days=f)["status"], "LATE", f)

    def test_short_stores_stay_late_even_when_rows_match_the_feed(self):
        s = src(every_day=True, feed=("SILVER.F", "D"))
        d = days(D(2026, 12, 5), 9, override={D(2026, 12, 13): {"n": 50, "st": 40}})
        v = m.judge(s, self.now, days=d, feed_days={r["d"]: r["n"] for r in d})
        self.assertEqual(v["status"], "LATE")

    def test_event_dated_tables_skip_volume(self):
        d = days(D(2026, 12, 5), 9, override={D(2026, 12, 13): {"st": 15, "n": 10}})
        self.assertEqual(m.judge(src(volume=False), self.now, days=d)["status"], "OK")

    def test_nothing_in_window_uses_fallback(self):
        v = m.judge(src(), self.now, days=[], fallback_day=D(2026, 11, 4))
        self.assertEqual(v["status"], "STALE")
        self.assertEqual(v["dataDay"], "2026-11-04")
        v = m.judge(src(), self.now, days=[], fallback_day=None)
        self.assertEqual(v["status"], "STALE")
        self.assertIsNone(v["dataDay"])

    def test_error_is_never_ok(self):
        v = m.judge(src(), self.now, error="boom")
        self.assertEqual(v["status"], "ERROR")


class LoadOnlyTests(unittest.TestCase):
    now = at(2026, 12, 14, 9, 0)

    def s(self, **kw):
        return m.S("x", "Test", "BRONZE.X", max_age_h=30, **kw)

    def test_age_bands(self):
        for hours, want in ((10, "OK"), (40, "LATE"), (70, "STALE")):
            v = m.judge(self.s(), self.now, last_changed=self.now - dt.timedelta(hours=hours))
            self.assertEqual(v["status"], want, hours)

    def test_not_in_catalogue(self):
        self.assertEqual(m.judge(self.s(), self.now, last_changed=None)["status"], "ERROR")

    def test_info_never_goes_red(self):
        v = m.judge(self.s(info=True), self.now, last_changed=self.now - dt.timedelta(days=20))
        self.assertEqual(v["status"], "INFO")


class EmailTests(unittest.TestCase):
    def test_html_escapes_and_lists_problems_first(self):
        item = dict(status="OK", group="Sale", table="BRONZE.A", dataDay="2026-12-13", hasDay=True,
                    lastChanged="2026-12-14T03:18:00+05:30", reasons=[])
        bad = dict(item, status="STALE", table="BRONZE.<B>", reasons=["2 days behind"])
        v = {"checkedAt": "2026-12-14T09:30:00+05:30", "problems": 1,
             "tally": {"OK": 1, "LATE": 0, "STALE": 1, "INFO": 0, "ERROR": 0}, "items": [item, bad]}
        h = m.email_html(v)
        self.assertIn("BRONZE.&lt;B&gt;", h)
        self.assertLess(h.index("STALE"), h.index("BRONZE.A"))


class ScheduledTests(unittest.TestCase):
    def setUp(self):
        self.sent = []
        self._get, self._send = m.get_cached, m.send_email
        self.cc = []
        m.send_email = lambda refresh=True, to=None, v=None, cc=None: (
            self.sent.append(to) or self.cc.append(cc) or {"to": to, "cc": cc or ""})

    def tearDown(self):
        m.get_cached, m.send_email = self._get, self._send

    def fake(self, problems):
        item = dict(status="LATE" if problems else "OK", table="BRONZE.A", reasons=["12-Dec is missing"] if problems else [])
        m.get_cached = lambda refresh=False: {"checkedAt": "x", "problems": problems, "items": [item],
                                              "tally": {"OK": 0 if problems else 1, "LATE": problems, "STALE": 0, "INFO": 0, "ERROR": 0}}

    def test_recipients_parsed_and_deduped(self):
        self.assertEqual(m.parse_recipients("a@x.com; b@y.com, A@x.com"), ["a@x.com", "b@y.com"])
        self.assertEqual(m.parse_recipients(""), [])
        with self.assertRaises(ValueError):
            m.parse_recipients("nobody")

    def test_problem_lines_and_email(self):
        self.fake(1)
        out = m.scheduled({"emailTo": "a@x.com"})
        self.assertEqual(out["lines"], ["LATE BRONZE.A: 12-Dec is missing"])
        self.assertEqual(self.sent, ["a@x.com"])

    def test_only_problems_skips_mail_when_all_ok(self):
        self.fake(0)
        out = m.scheduled({"emailTo": "a@x.com", "onlyProblems": True})
        self.assertEqual(self.sent, [])
        self.assertIsNone(out["emailed"])

    def test_no_recipients_no_mail(self):
        self.fake(1)
        m.scheduled({})
        self.assertEqual(self.sent, [])

    def test_success_mailed_with_cc(self):
        self.fake(0)
        out = m.scheduled({"emailTo": "a@x.com", "emailCc": "b@y.com", "onlyProblems": False})
        self.assertEqual((self.sent, self.cc), (["a@x.com"], ["b@y.com"]))
        self.assertEqual(out["emailed"], "a@x.com (cc b@y.com)")


class RecipientRuleTests(unittest.TestCase):
    def cfg(self, **c):
        from app.api.dump_sched_rules import validate_kind
        return validate_kind({"name": "T", "viewKind": "mis_freshness_check", "cronExpr": "30 9 * * *",
                              "config": c}, lambda o: [])

    def test_cc_kept_and_deduped_against_to(self):
        r = self.cfg(emailTo="a@x.com", emailCc="A@x.com, b@y.com")
        self.assertTrue(r["ok"], r)
        self.assertEqual((r["data"]["config"]["emailTo"], r["data"]["config"]["emailCc"]), ("a@x.com", "b@y.com"))

    def test_cc_without_to_refused(self):
        self.assertFalse(self.cfg(emailCc="b@y.com")["ok"])

    def test_mailer_one_rcpt_per_address(self):
        from app.api.mailer import _addrs
        self.assertEqual(_addrs("a@x.com, b@y.com"), ["a@x.com", "b@y.com"])
        self.assertEqual(_addrs(["c@z.com"]) + _addrs(None), ["c@z.com"])


if __name__ == "__main__":
    unittest.main()
