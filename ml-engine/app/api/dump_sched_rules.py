"""Dump Scheduler - the pure rules of routes/dumpScheduler.js: who may see / edit / own a schedule
(ownership, VISIBILITY private|users|roles|everyone, SHARED_USERS, ALLOWED_ROLES, the admin override)
and validate()/validateKind() for every MIS kind, with every message as Node wrote it.

No HTTP and no database except the two AUTH_USERS lookups normalise_owner / normalise_sharing make
(passed in as callables so the parity harness can run them against the same rows). Values are read
with JavaScript semantics (jscompat): `||`, String(v), parseInt, `!!`, new Date(v), because the body
arrives from the same page and must save to the same row whichever service answers.
"""
from __future__ import annotations

import json
import re

from . import dump_engine as engine
from .jscompat import UNDEF, collapse_ws, get, js_str, nn, slice_, trim, truthy

DEFAULT_TZ = engine.DEFAULT_TZ
OVERRIDE_PERM = "admin:manage"
VISIBILITIES = ("private", "users", "roles", "everyone")
ACCESS_RANK = {"view": 1, "edit": 2, "owner": 3}
VIEW_KINDS = list(engine.MIS_VIEW_KINDS)

# Optional-column state (cols() / ensureCols() in Node). `share` is settled by the routes module.
COLS = {"allowedRoles": True, "owner": True, "triggeredBy": True, "folder": True, "share": False, "ranAt": False}


def cols():
    return COLS


# ── small JS helpers ─────────────────────────────────────────────────────────────────────────
def s_(v) -> str:
    """String(v)."""
    return js_str(v)


def or_s(v, d=""):
    """String(v || d)"""
    return js_str(v if truthy(v) else d)


def uniq(seq):
    return list(dict.fromkeys(seq))


def body_get(body, k):
    return get(body, k) if isinstance(body, dict) else UNDEF


# ── Who a schedule belongs to ────────────────────────────────────────────────────────────────
def parse_roles(csv):
    return [trim(x).upper() for x in or_s(csv).split(",") if trim(x)]


def norm_name(v) -> str:
    return trim(or_s(v)).lower()


def caller_name(user) -> str:
    return norm_name((user or {}).get("username"))


def is_admin(user) -> bool:
    return OVERRIDE_PERM in ((user or {}).get("permissions") or [])


def owns_row(user, row) -> bool:
    owner = norm_name((row or {}).get("OWNER_USERNAME"))
    me = caller_name(user)
    return bool(owner) and bool(me) and owner == me


def norm_access(v) -> str:
    return "edit" if trim(or_s(v)).lower() == "edit" else "view"


def parse_shared_users(raw):
    if not truthy(raw):
        return []
    try:
        lst = json.loads(raw) if isinstance(raw, str) else raw
    except ValueError:
        return []
    if not isinstance(lst, list):
        return []
    out = []
    for x in lst:
        u = trim(js_str(nn(nn(get(x, "u"), get(x, "username")), "")))
        if u:
            out.append({"u": u, "a": norm_access(nn(get(x, "a"), get(x, "access")))})
    return out


def visibility_of(row) -> str:
    v = trim(or_s((row or {}).get("VISIBILITY"))).lower()
    if v in VISIBILITIES:
        return v
    return "roles" if parse_roles((row or {}).get("ALLOWED_ROLES")) else "private"


def _my_roles(user):
    return [js_str(x).upper() for x in ((user or {}).get("roles") or [])]


def access_for(user, row):
    """'owner' | 'edit' | 'view' | None."""
    if is_admin(user) or owns_row(user, row):
        return "owner"
    row = row or {}
    if not cols()["owner"]:
        allowed = parse_roles(row.get("ALLOWED_ROLES"))
        mine = _my_roles(user)
        return "edit" if not allowed or any(a in mine for a in allowed) else None
    vis = visibility_of(row) if cols()["share"] else ("roles" if parse_roles(row.get("ALLOWED_ROLES")) else "private")
    if vis == "everyone":
        return norm_access(row.get("EVERYONE_ACCESS"))
    if vis == "users":
        me = caller_name(user)
        hit = next((x for x in parse_shared_users(row.get("SHARED_USERS")) if norm_name(x["u"]) == me), None)
        return hit["a"] if hit else None
    if vis == "roles":
        allowed = parse_roles(row.get("ALLOWED_ROLES"))
        mine = _my_roles(user)
        return "edit" if any(a in mine for a in allowed) else None
    return None


def shared_with_me(user, row) -> bool:
    if owns_row(user, row):
        return False
    return bool(access_for({**(user or {}), "permissions": []}, row))


def allowed_for(user, row) -> bool:
    return bool(access_for(user, row))


def has_access(acc, need) -> bool:
    return ACCESS_RANK.get(acc or "", 0) >= ACCESS_RANK.get(need or "", 1)


def normalise_allowed_roles(body):
    raw = body_get(body, "allowedRoles")
    raw = raw if isinstance(raw, list) else parse_roles(raw)
    wanted = uniq(x for x in (trim(js_str(r)).upper() for r in raw) if x)
    if not wanted:
        return {"ok": True, "value": None}
    return {"ok": True, "value": slice_(",".join(wanted), 0, 500)}


def _keep_sharing(current):
    return {"ok": True, "value": {"vis": current.get("VISIBILITY"), "roles": current.get("ALLOWED_ROLES"),
                                  "users": current.get("SHARED_USERS"), "everyone": current.get("EVERYONE_ACCESS")}}


def normalise_sharing(body, current, is_owner_or_admin, owner, all_usernames):
    """all_usernames(): every AUTH_USERS.username (raises when auth is unreachable)."""
    if current and not is_owner_or_admin:
        return _keep_sharing(current)
    body = body if isinstance(body, dict) else {}
    ar = normalise_allowed_roles(body)
    vis_raw = body_get(body, "visibility")
    vis = trim(js_str(nn(vis_raw, ""))).lower()
    if not vis:
        if ar["value"]:
            vis = "roles"
        elif current:
            return _keep_sharing(current)
        else:
            vis = "private"
    if vis not in VISIBILITIES:
        return {"ok": False, "error": f"Unknown visibility: {js_str(vis_raw)}"}
    if vis in ("users", "everyone") and not cols()["share"]:
        return {"ok": False, "status": 503,
                "error": "Sharing with users / everyone is not available on this server yet (db-scripts/584 not applied). Use Private or Roles."}
    if vis == "roles":
        if not ar["value"]:
            return {"ok": False, "error": "Pick at least one role to share with, or choose Private."}
        return {"ok": True, "value": {"vis": vis, "roles": ar["value"], "users": None, "everyone": None}}
    if vis == "everyone":
        return {"ok": True, "value": {"vis": vis, "roles": None, "users": None,
                                      "everyone": norm_access(body_get(body, "everyoneAccess"))}}
    if vis == "private":
        return {"ok": True, "value": {"vis": vis, "roles": None, "users": None, "everyone": None}}
    raw = body_get(body, "sharedUsers")
    raw = raw if isinstance(raw, list) else []
    owner_key = norm_name(owner)
    by_name: dict = {}
    for x in raw:
        u = trim(js_str(nn(nn(get(x, "username"), get(x, "u")), "")))
        if not u or norm_name(u) == owner_key:
            continue
        k = norm_name(u)
        by_name.pop(k, None)                      # Map.set keeps first insertion order; value replaced
        by_name[k] = {"u": u, "a": norm_access(nn(get(x, "access"), get(x, "a")))}
    if not by_name:
        return {"ok": False, "error": "Pick at least one user to share with, or choose Private."}
    if len(by_name) > 100:
        return {"ok": False, "error": "A schedule can be shared with at most 100 users."}
    lst = list(by_name.values())
    try:
        known = all_usernames()
        canon = {norm_name(u): u for u in known}
        missing = [x["u"] for x in lst if norm_name(x["u"]) not in canon]
        if missing:
            return {"ok": False, "error": f"No such user: {', '.join(missing)}"}
        lst = [{"u": canon[norm_name(x["u"])], "a": x["a"]} for x in lst]
    except Exception:  # noqa: BLE001 - auth unreachable: keep as typed
        pass
    text = json.dumps(lst, separators=(",", ":"), ensure_ascii=False)
    if len(text) > 8000:
        return {"ok": False, "error": "Too many users in the share list."}
    return {"ok": True, "value": {"vis": vis, "roles": None, "users": text, "everyone": None}}


def normalise_owner(user, body, current, find_user):
    """find_user(lowercased name) -> canonical username or None (raises when auth is unreachable)."""
    me = trim(or_s((user or {}).get("username"))) or None
    if not is_admin(user):
        return {"ok": True, "value": (current.get("OWNER_USERNAME") or None) if current else me}
    owner = body_get(body, "owner")
    if owner is UNDEF:
        return {"ok": True, "value": (current.get("OWNER_USERNAME") or None) if current else me}
    wanted = trim(or_s(owner))
    if not wanted:
        return {"ok": True, "value": None}
    try:
        u = find_user(wanted.lower())
        if not u:
            return {"ok": False, "error": f"No such user: {wanted}"}
        return {"ok": True, "value": u}
    except Exception:  # noqa: BLE001
        return {"ok": True, "value": slice_(wanted, 0, 100)}


def normalise_run_host(body):
    if not isinstance(body, dict) or "runHost" not in body:
        return UNDEF
    h = slice_(trim(re.sub(r"[\r\n\t]+", " ", js_str(nn(body.get("runHost"), "")))), 0, 150)
    return h or None


def normalise_folder(body):
    if not isinstance(body, dict) or "folder" not in body:
        return UNDEF
    f = slice_(trim(collapse_ws(js_str(nn(body.get("folder"), "")))), 0, 100)
    return f or None


def for_caller(user, row):
    out = {**row, "MY_ACCESS": access_for(user, row),
           "VISIBILITY": visibility_of(row) if cols()["share"] else (
               "roles" if parse_roles(row.get("ALLOWED_ROLES")) else "private")}
    if "SHARED_USERS" in row:
        out["SHARED_USERS"] = [{"username": x["u"], "access": x["a"]} for x in parse_shared_users(row["SHARED_USERS"])]
    return out


# ── validate / validateKind ──────────────────────────────────────────────────────────────────
MIS_DATE_RULES = ["yesterday", "last7", "last30", "mtd", "last_month"]
MIS_FORMATS = ["raw", "template"]
INV_DATE_RULES = ["latest", "yesterday"]
VIB_DATE_RULES = ["latest", "yesterday"]
DAY_TREND_ARTICLE_DIMS = ["VAR_ART", "GEN_ART_NUMBER", "GEN_ART_DESC", "COLOR", "SIZE_1"]
DAY_TREND_FORMATS = ["xlsx", "csv"]
DAY_TREND_MAX_DAYS = 30
TNA_FORMATS = ["xlsx", "csv"]
VAR_PO_PEND_FORMATS = ["xlsx", "csv"]
SCM_REPORTS = ["msa_scanning", "hu_clearance", "prd_report", "in_transit", "wazirpur_dispatch", "v01_stock",
               "picking_vs_pending", "dh24_bin_mvmt", "grc_vs_putaway", "rec4_purchase"]
SCM_SLUG_RE = re.compile(r"^[a-z][a-z0-9_]{1,60}\Z")
SCM_FORMATS = ["csv", "xlsx"]
BIN_SPLIT_COLS = ["WERKS", "FLR", "LGTYP", "SEC", "GND", "AGING"]
BIN_FORMATS = ["raw", "template"]
_SLUG = re.compile(r"^[a-z0-9][a-z0-9-]{1,60}\Z")
_LEVEL_BAD_SPLIT = ("Level split works on one report at a time. With several reports "
                    "they go into one workbook, a sheet each - clear Level, or pick a single report.")


class JsDate:
    """A validated startAt / endAt: new Date(v) kept as epoch ms."""
    __slots__ = ("ms",)

    def __init__(self, ms):
        self.ms = ms

    def iso(self):
        return engine.iso_ms(self.ms)


def pick_level_values(levels, raw):
    out = {}
    src = raw if isinstance(raw, dict) else {}
    for lv in levels:
        r = src.get(lv, UNDEF)
        if r is UNDEF or r is None:
            k = next((k for k in src if k.upper() == lv), None)
            r = src.get(k, UNDEF) if k is not None else UNDEF
        vs = uniq(v for v in (trim(js_str(nn(x, ""))) for x in r) if v and len(v) <= 200) if isinstance(r, list) else []
        if vs:
            out[lv] = vs[:5000]
    return out


def _names(v, upper=True):
    if not isinstance(v, list):
        return []
    xs = uniq(x for x in (trim(js_str(i)) for i in v) if x)
    return [x.upper() for x in xs] if upper else xs


def _names_upper_first(v):
    """[...new Set(v.map(x => String(x).trim().toUpperCase()).filter(Boolean))]"""
    if not isinstance(v, list):
        return []
    return uniq(x for x in (trim(js_str(i)).upper() for i in v) if x)


def _col_filters(raw):
    raw = raw if isinstance(raw, dict) else {}
    out = {}
    for k, v in raw.items():
        vals = uniq(x for x in (trim(js_str(i)) for i in v) if x) if isinstance(v, list) else []
        if vals:
            out[trim(js_str(k)).upper()] = vals
    return out


def _pd(v):
    if not truthy(v):
        return None
    ms = engine.js_date_ms(v)
    return None if engine._isnan(ms) else JsDate(ms)


def _common(body, name, view_kind, cron_expr, tz, config):
    """The tail every branch shares: window, timeout, flags. Returns (error|None, data)."""
    sa, ea = _pd(body_get(body, "startAt")), _pd(body_get(body, "endAt"))
    if sa and ea and ea.ms <= sa.ms:
        return {"ok": False, "error": "Expire must be after Start"}
    tm_raw = body_get(body, "timeoutMin")
    tm = None if tm_raw == "" or tm_raw is None or tm_raw is UNDEF else engine.js_parse_int(tm_raw)
    if tm is not None and tm <= 0:
        tm = None
    en = body_get(body, "enabled")
    desc = body_get(body, "description")
    return {"ok": True, "data": {
        "name": name, "viewKind": view_kind, "cronExpr": cron_expr, "timezone": tz, "config": config,
        "startAt": sa, "endAt": ea, "runOnce": truthy(body_get(body, "runOnce")), "timeoutMin": tm,
        "enabled": True if en is UNDEF else truthy(en),
        "description": slice_(js_str(desc), 0, 500) if truthy(desc) else None}}


def _clamp_int(v, default, lo, hi, *, lt1_default=False):
    n = engine.js_parse_int(v)
    if n is None or (lt1_default and n < 1):
        n = default
    return max(lo, min(n, hi))


def _slugs_in(cfg):
    sheets, slugs, slug = get(cfg, "sheets"), get(cfg, "slugs"), get(cfg, "slug")
    if isinstance(sheets, list) and sheets:
        return [(get(s, "slug") if truthy(s) and truthy(get(s, "slug")) else "") for s in sheets]
    if isinstance(slugs, list) and slugs:
        return slugs
    return [slug] if truthy(slug) else []


def validate(body, mis_book_plan):
    v = validate_kind(body, mis_book_plan)
    if not v["ok"]:
        return v
    cfg = body_get(body, "config")
    cfg_fn = (get(cfg, "fileName") if truthy(cfg) else cfg)
    raw = nn(body_get(body, "fileName"), nn(cfg_fn, ""))
    fn = re.sub(r'[\\/:*?"<>|\r\n\t]+', "_", js_str(raw))
    fn = slice_(re.sub(r"[. ]+$", "", trim(collapse_ws(fn))), 0, 120)
    if fn:
        v["data"]["config"] = {**(v["data"]["config"] or {}), "fileName": fn}
    return v


def validate_kind(body, mis_book_plan):
    """mis_book_plan(opts) -> sheets, raising with the message to show (dumps.mis_book_plan)."""
    name = trim(or_s(body_get(body, "name")))
    view_kind = trim(or_s(body_get(body, "viewKind"))).lower()
    cron_expr = trim(or_s(body_get(body, "cronExpr")))
    tz = trim(or_s(body_get(body, "timezone"), DEFAULT_TZ)) or DEFAULT_TZ
    c = body_get(body, "config")
    cfg = c if isinstance(c, (dict, list)) else {}

    if not name:
        return {"ok": False, "error": "Name is required"}
    if view_kind not in VIEW_KINDS:
        return {"ok": False, "error": f"View must be one of: {', '.join(VIEW_KINDS)}"}
    if not engine.cron_validate(cron_expr):
        return {"ok": False, "error": "Invalid cron expression"}
    try:
        engine.next_runs(cron_expr, tz, 1)
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": f"Invalid schedule: {e}"}

    def done(config):
        return _common(body, name, view_kind, cron_expr, tz, config)

    g = lambda k: get(cfg, k)  # noqa: E731

    if view_kind == "mis_day_load":
        date_rule = trim(or_s(g("dateRule"), "yesterday"))
        if date_rule not in MIS_DATE_RULES:
            return {"ok": False, "error": f"Date range must be one of {', '.join(MIS_DATE_RULES)}"}
        st = g("stores")
        stores = uniq(x for x in (trim(js_str(v)).upper() for v in st) if x) if isinstance(st, list) else []
        if any(not re.match(r"^[A-Z0-9_-]{1,20}\Z", v) for v in stores):
            return {"ok": False, "error": "Store must be a short store code like HA10"}
        return done({"dateRule": date_rule, "stores": stores})

    if view_kind == "report_snapshot":
        # waitMinutes: hold until yesterday's sale and stock are in (report_snapshot/schedule.py); 0 = start at once.
        wait = _clamp_int(g("waitMinutes"), 0, 0, 600)
        # One report (set on the Report Snapshots page), or every active report of a group (default DAILY).
        rid = engine.js_parse_int(g("reportId"))
        if rid is not None:
            # dump: the optional file after the copy (report_snapshot/dump.py); absent = snapshot only.
            from ..report_snapshot import SnapError
            from ..report_snapshot import dump as DP
            try:
                dump = DP.clean(g("dump"))
            except SnapError as e:
                return {"ok": False, "error": str(e.message if hasattr(e, "message") else e)}
            return done({"reportId": rid, "waitMinutes": wait, **({"dump": dump} if dump else {})})
        grp = trim(js_str(g("group") or "DAILY")).upper() or "DAILY"
        if not re.match(r"^[A-Z_][A-Z0-9_]{0,39}\Z", grp):
            return {"ok": False, "error": "Group must be a short name like DAILY"}
        return done({"group": grp, "waitMinutes": wait})
    if view_kind == "mis_cc_rebuild":
        return done({"waitMinutes": _clamp_int(g("waitMinutes"), 180, 0, 600), "force": truthy(g("force"))})
    if view_kind == "mis_month_stock_load":
        return done({"monthsBack": _clamp_int(g("monthsBack"), 1, 0, 18)})
    if view_kind == "mis_var_po_load":
        return done({"monthsBack": _clamp_int(g("monthsBack"), 12, 1, 26)})
    if view_kind == "mis_health_check":
        return done({"days": _clamp_int(g("days"), 7, 2, 90)})
    if view_kind == "mis_freshness_check":
        # MIS Monitor > Data Freshness on a cron (14-Dec-2026). Recipients live in the schedule.
        from ..routes.mis_freshness import parse_recipients
        try:
            rcpt = parse_recipients(g("emailTo") or "")
            cc = [a for a in parse_recipients(g("emailCc") or "") if a.lower() not in {r.lower() for r in rcpt}]
        except ValueError as e:
            return {"ok": False, "error": str(e)}
        if cc and not rcpt:
            return {"ok": False, "error": "Pick at least one To recipient (CC alone is not enough)"}
        return done({"emailTo": ", ".join(rcpt), "emailCc": ", ".join(cc), "onlyProblems": truthy(g("onlyProblems")),
                     "failOnProblems": g("failOnProblems") in (None, UNDEF) or truthy(g("failOnProblems"))})

    if view_kind == "vert_inv_build":
        date_rule = trim(or_s(g("dateRule"), "latest"))
        if date_rule not in VIB_DATE_RULES:
            return {"ok": False, "error": f"As-of must be one of {', '.join(VIB_DATE_RULES)}"}
        return done({"dateRule": date_rule})

    if view_kind in ("inv_report", "mis_report"):
        is_inv = view_kind == "inv_report"
        slug_in = _slugs_in(cfg)
        slugs = uniq(x for x in (trim(js_str(v)).lower() for v in slug_in) if x)
        if not slugs or any(not _SLUG.match(v) for v in slugs):
            return {"ok": False, "error": "Pick a saved Inventory report" if is_inv else "Pick a saved MIS report"}
        sheets = None
        if len(slug_in) > 1:
            try:
                sheets = mis_book_plan({"sheets": g("sheets"), "slugs": g("slugs"), "format": g("format")})
            except Exception as e:  # noqa: BLE001
                return {"ok": False, "error": str(e)}
        slug = slugs[0]
        if is_inv:
            date_rule = trim(or_s(g("dateRule"), "latest"))
            if date_rule not in INV_DATE_RULES:
                return {"ok": False, "error": f"As-of must be one of {', '.join(INV_DATE_RULES)}"}
            units = js_str(g("units")) if or_s(g("units")) in ("raw", "kl") else None
            fmt = "template" if or_s(g("format"), "raw") == "template" else "raw"
            base = trim(or_s(g("base")))
            if not base:
                return {"ok": False, "error": "Dump folder is required"}
            levels = _names_upper_first(g("levels"))
            if any(not re.match(r"^((SM|PM):)?[A-Z0-9_]{1,64}\Z", v) for v in levels):
                return {"ok": False, "error": "Level must be report column names"}
        else:
            date_rule = trim(or_s(g("dateRule"), "yesterday"))
            if date_rule not in MIS_DATE_RULES:
                return {"ok": False, "error": f"Date range must be one of {', '.join(MIS_DATE_RULES)}"}
            fmt = trim(or_s(g("format"), "raw"))
            if fmt not in MIS_FORMATS:
                return {"ok": False, "error": "Format must be 'raw' or 'template'"}
            base = trim(or_s(g("base")))
            if not base:
                return {"ok": False, "error": "Dump folder is required"}
            levels = _names_upper_first(g("levels"))
            if any(not re.match(r"^[A-Z0-9_]{1,64}\Z", v) for v in levels):
                return {"ok": False, "error": "Level must be report column names"}
        if sheets and levels:
            return {"ok": False, "error": _LEVEL_BAD_SPLIT}
        book_name = slice_(trim(or_s(g("bookName"))), 0, 60) if sheets else ""
        level_values = pick_level_values(levels, g("levelValues"))
        if is_inv:
            config = {"slug": slug, "slugs": slugs, "dateRule": date_rule, "base": base, "levels": levels, "format": fmt}
            if units:
                config["units"] = units
        else:
            config = {"slug": slug, "slugs": slugs, "dateRule": date_rule, "format": fmt, "base": base, "levels": levels}
            # An uploaded list of articles (Variant / Gen Art Export page): only those rows are written.
            lid = engine.js_parse_int(g("exportListId"))
            if lid is not None:
                from .. import variant_export as VX
                if len(slugs) != 1 or slugs[0] not in VX.PROFILES or sheets or levels:
                    return {"ok": False, "error": "This job exports an uploaded article list - change it on the Variant / Gen Art Export page"}
                return done({**config, "exportListId": lid, "waitMinutes": _clamp_int(g("waitMinutes"), 0, 0, 600)})
            # Hold the dump until yesterday's sale and stock are in (dumps.wait_for_day); absent = start at once.
            wait = _clamp_int(g("waitMinutes"), 0, 0, 600)
            if wait and not sheets:
                config["waitMinutes"] = wait
            # Snowflake writes the CSV files (dumps.mis_fast_export); a template dump cannot use it.
            if fmt == "raw" and not sheets and truthy(g("fastCsv")):
                config["fastCsv"] = True
        if level_values:
            config["levelValues"] = level_values
        if levels and truthy(g("packRows")):
            config["packRows"] = True
        if sheets:
            config["sheets"], config["bookName"] = sheets, book_name
        return done(config)

    if view_kind == "day_trend":
        base = trim(or_s(g("base")))
        if not base:
            return {"ok": False, "error": "Dump folder is required"}
        fmt = trim(or_s(g("format"), "xlsx"))
        if fmt not in DAY_TREND_FORMATS:
            return {"ok": False, "error": "Format must be 'xlsx' or 'csv'"}
        days = _clamp_int(g("days"), 30, -10**18, DAY_TREND_MAX_DAYS, lt1_default=True)
        group_by, stock_tags = _names(g("groupBy")), _names(g("stockTags"))
        measures, levels = _names(g("measures")), _names(g("levels"))
        col_filters = _col_filters(g("colFilters"))
        rs = trim(or_s(g("reportSlug"))).lower()
        report_slug = trim(js_str(g("reportSlug"))).lower() if _SLUG.match(rs) else ""
        deep = [] if report_slug else [d for d in group_by if d in DAY_TREND_ARTICLE_DIMS]
        if deep and not col_filters and not levels:
            return {"ok": False, "error": f"Grouping by {', '.join(deep)} is one row per article - add a filter or a "
                                          f"split, or the dump is about 1.52 crore rows and will fail on every run"}
        config = {"base": base, "days": days, "format": fmt, "groupBy": group_by, "stockTags": stock_tags,
                  "measures": measures, "levels": levels, "colFilters": col_filters}
        if levels and truthy(g("packRows")):
            config["packRows"] = True
        if fmt == "csv" and truthy(g("fastCsv")):
            config["fastCsv"] = True     # Snowflake writes the CSV files (sf_day_trend._split_unload)
        if report_slug:
            config["reportSlug"] = report_slug
        return done(config)

    if view_kind == "tna":
        base = trim(or_s(g("base")))
        if not base:
            return {"ok": False, "error": "Dump folder is required"}
        fmt = trim(or_s(g("format"), "xlsx"))
        if fmt not in TNA_FORMATS:
            return {"ok": False, "error": "Format must be 'xlsx' or 'csv'"}
        group_by, measures, stages = _names(g("groupBy")), _names(g("measures")), _names(g("stages"))
        stage_cols, levels = _names(g("stageCols")), _names(g("levels"))
        col_filters = _col_filters(g("colFilters"))
        rs = trim(or_s(g("reportSlug"))).lower()
        report_slug = trim(js_str(g("reportSlug"))).lower() if _SLUG.match(rs) else ""
        if not report_slug and not measures and stages and not stage_cols:
            return {"ok": False, "error": "Picking stages with no stage columns writes the grain and nothing else - "
                                          "add a stage column, or a measure"}
        config = {"base": base, "format": fmt, "groupBy": group_by, "measures": measures, "stages": stages,
                  "stageCols": stage_cols, "levels": levels, "colFilters": col_filters}
        if levels and truthy(g("packRows")):
            config["packRows"] = True
        if report_slug:
            config["reportSlug"] = report_slug
        return done(config)

    if view_kind in ("var_po_pend", "var_po_report"):
        base = trim(or_s(g("base")))
        if not base:
            return {"ok": False, "error": "Dump folder is required"}
        fmt = trim(or_s(g("format"), "xlsx"))
        if fmt not in VAR_PO_PEND_FORMATS:
            return {"ok": False, "error": "Format must be 'xlsx' or 'csv'"}
        report_slug = trim(or_s(g("reportSlug"))).lower()
        if not _SLUG.match(report_slug):
            return {"ok": False, "error": f"Pick a saved {'PO Variant' if view_kind == 'var_po_report' else 'PO Pending'} report"}
        level = trim(or_s(g("level"))).upper()
        if level and not re.match(r"^[A-Z0-9_ -]{1,60}\Z", level):
            return {"ok": False, "error": f"'{level}' is not a column name"}
        config = {"base": base, "format": fmt, "reportSlug": report_slug}
        if level:
            config["level"] = level
            lv = pick_level_values([level], g("levelValues"))
            if lv:
                config["levelValues"] = lv
            if truthy(g("packRows")):
                config["packRows"] = True
        return done(config)

    if view_kind == "scm_report":
        report = trim(or_s(g("report"))).lower()
        if not report:
            return {"ok": False, "error": "Report is required"}
        if report not in SCM_REPORTS and not SCM_SLUG_RE.match(report):
            return {"ok": False, "error": f"Report must be one of: {', '.join(SCM_REPORTS)}, or a "
                                          "user-added SCM report's slug"}
        base = trim(or_s(g("base")))
        if not base:
            return {"ok": False, "error": "Dump folder is required"}
        fmt = trim(or_s(g("format"), "csv"))
        if fmt not in SCM_FORMATS:
            return {"ok": False, "error": "Format must be 'csv' or 'xlsx'"}
        columns, levels = _names_upper_first(g("columns")), _names_upper_first(g("levels"))
        search = slice_(trim(or_s(g("search"))), 0, 200)
        config = {"report": report, "base": base, "format": fmt, "columns": columns, "levels": levels,
                  "search": search, "colFilters": _col_filters(g("colFilters"))}
        if levels and truthy(g("packRows")):
            config["packRows"] = True
        return done(config)

    if view_kind == "stmj_gap":
        base = trim(or_s(g("base")))
        if not base:
            return {"ok": False, "error": "Dump folder is required"}
        return done({"base": base, "withRows": g("withRows") is not False})

    if view_kind == "alloc_gen_clr":
        base = trim(or_s(g("base")))
        if not base:
            return {"ok": False, "error": "Dump folder is required"}
        level = trim(or_s(g("level"))).upper()
        split_cols = ("RDC", "ST_CD", "MAJ_CAT", "SEG", "DIV", "SUB_DIV")
        if level and level not in split_cols:
            return {"ok": False, "error": f"Split by must be one of {', '.join(split_cols)}"}
        return done({"base": base, **({"level": level} if level else {}),
                     "colFilters": _col_filters(g("colFilters"))})

    if view_kind == "alloc_gap":
        base = trim(or_s(g("base")))
        if not base:
            return {"ok": False, "error": "Dump folder is required"}
        rp = g("reports")
        reports = uniq(x for x in (trim(js_str(i)).lower() for i in rp) if x) if isinstance(rp, list) else []
        session = slice_(trim(or_s(g("session"))), 0, 64) or None
        config = {"base": base, "reports": reports}
        if session:
            config["session"] = session
        return done(config)

    if view_kind == "bin_wise":
        base = trim(or_s(g("base")))
        if not base:
            return {"ok": False, "error": "Dump folder is required"}
        fmt = trim(or_s(g("format"), "raw"))
        if fmt not in BIN_FORMATS:
            return {"ok": False, "error": "Format must be 'raw' or 'template'"}
        levels = _names_upper_first(g("levels"))
        bad = next((v for v in levels if v not in BIN_SPLIT_COLS), None)
        if bad:
            return {"ok": False, "error": f"Split by must be one of {', '.join(BIN_SPLIT_COLS)} (got {bad})"}
        sheet_per = truthy(g("sheetPer")) if levels else False
        raw_cf = g("colFilters")
        raw_cf = raw_cf if isinstance(raw_cf, dict) else {}
        col_filters = {}
        for col in BIN_SPLIT_COLS:
            v = raw_cf.get(col)
            vals = uniq(x for x in (trim(js_str(i)) for i in v) if x) if isinstance(v, list) else []
            if vals:
                col_filters[col] = vals
        config = {"base": base, "format": fmt, "levels": levels, "sheetPer": sheet_per, "colFilters": col_filters}
        if levels and not sheet_per and truthy(g("packRows")):
            config["packRows"] = True
        return done(config)

    return {"ok": False, "error": f'Schedule kind "{view_kind}" is not run by the MIS app'}


# NEXT_RUN / PREV_RUN cost ~10 slow cron steps per schedule, and the list holds 100+ schedules, so
# GET /schedules and /day-status each spent ~3 s here on every page load. Both values only change
# when the next fire passes, so a result is reused until then (capped at 5 min, for crons with no
# next fire). The key is everything the two values depend on.
_NEXT_CACHE: dict = {}


def with_next_run(row):
    key = (str(row.get("CRON_EXPR")), str(row.get("TIMEZONE") or DEFAULT_TZ), str(row.get("START_AT")),
           str(row.get("END_AT")), truthy(row.get("RUN_ONCE")))
    now = engine.now_ms()
    hit = _NEXT_CACHE.get(key)
    if hit and hit[0] > now:
        return {**row, "NEXT_RUN": hit[1], "PREV_RUN": hit[2]}
    res = _next_and_prev(row)
    nxt_ms = engine.js_date_ms(res["NEXT_RUN"]) if res["NEXT_RUN"] else None
    until = now + 300000
    if nxt_ms is not None and nxt_ms == nxt_ms:  # not NaN
        until = min(until, nxt_ms)
    if len(_NEXT_CACHE) > 2000:
        _NEXT_CACHE.clear()
    _NEXT_CACHE[key] = (until, res["NEXT_RUN"], res["PREV_RUN"])
    return res


def _next_and_prev(row):
    nxt = None
    try:
        runs = engine.next_runs(row.get("CRON_EXPR"), row.get("TIMEZONE") or DEFAULT_TZ, 1,
                                start_at=row.get("START_AT"), end_at=row.get("END_AT"))
        nxt = runs[0] if runs else None
    except Exception:  # noqa: BLE001
        pass
    # PREV_RUN: the slot it should already have run for. Against LAST_RUN_AT it tells "ran" from
    # "missed today" - a DONE pill four days old is not a job that ran today.
    prv = None
    if not truthy(row.get("RUN_ONCE")):
        try:
            prv = engine.prev_run(row.get("CRON_EXPR"), row.get("TIMEZONE") or DEFAULT_TZ,
                                  start_at=row.get("START_AT"))
        except Exception:  # noqa: BLE001
            pass
    return {**row, "NEXT_RUN": nxt, "PREV_RUN": prv}
