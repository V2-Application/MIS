"""One permission per PAGE, one row per ACTION on it - the catalogue Role Management draws.

    venv\\Scripts\\python -m scripts.rbac_page_actions            (dry run: prints what would change)
    venv\\Scripts\\python -m scripts.rbac_page_actions --apply    (writes, in one transaction)
    venv\\Scripts\\python -m scripts.rbac_page_actions --apply --retire   (after the new code is live)

Why (03-Dec-2026): seven menu pages rode a sibling's permission (ST-MJ Gap and Gen Art Export on
the Reports builder, MAJCAT Month on Sale Trend, three Allocation pages on one row, the three plan
pages on Plan Live 360, the three Admin pages on admin:*), so none of them could be granted alone;
and ~25 buttons - Rebuild, Sync, Upload, Delete, Write to folder, several Exports - had no
permission at all. Every page now has its own module and every control on it maps to one action.

IDEMPOTENT. A row that exists only gets its description refreshed. A NEW row is granted to exactly
the roles that could already use that control (the `mirror` rule), so applying this changes what
nobody can do - it only makes each thing separately switchable. Afterwards the switches belong to
Admin -> Role Management.

`mirror` is a list of ALTERNATIVES, each a list of perms a role must hold ALL of:
    [["a:view"], ["b:view", "c:sync"]]  ->  holders of a:view, plus holders of both b:view and c:sync
    "ALL"                                ->  every role
"""
from __future__ import annotations

import argparse
import datetime as _dt
import sys

from app.api import authstore as db

T, SEQ = db.T, db.SEQ

# Shorthands for the saved-report families: builder + saved views share one module.
def _family(mod: str, noun: str, extra: list | None = None) -> list:
    return [
        (mod, "view",   f"Open {noun} and every saved report under it.", None),
        (mod, "export", f"{noun}: Excel / CSV / Format downloads and the toolbar Excel icon.", None),
        (mod, "manage", f"{noun}: New report, Duplicate, Preview, Save, Share with everyone, Show in sidebar.", None),
        (mod, "edit",   f"{noun}: Edit an existing saved report (your own).", [[f"{mod}:manage"]]),
        (mod, "delete", f"{noun}: Delete a saved report (your own).", [[f"{mod}:manage"]]),
    ] + (extra or [])


SPEC: list[tuple[str, str, str, list | str | None]] = [
    # ── Home ────────────────────────────────────────────────────────────────
    ("home", "view",   "Open Home (freshness, pins, today bar). Without it sign-in lands on the first page the role can open.", "ALL"),
    ("home", "manage", "Home: add a Home event.", [["admin:manage"]]),
    ("home", "edit",   "Home: edit a Home event.", [["admin:manage"]]),
    ("home", "delete", "Home: delete a Home event.", [["admin:manage"]]),

    # ── Command Center (+ the /m mobile Ask) ────────────────────────────────
    ("sfwg_mis_ceo", "view",   "Open Command Center and the mobile Ask (/m): pulse, KPIs, drill, insights, saved reports.", None),
    ("sfwg_mis_ceo", "export", "Command Center: Board pack, report / breakdown / action-tracker exports, answer Excel and PNG/PDF snapshots.", None),
    ("sfwg_mis_ceo", "manage", "Command Center: + New report, Save report, Share with leadership, Assign insight, Verify, Rebuild.", None),
    ("sfwg_mis_ceo", "edit",   "Command Center: edit a saved report; Start / Done / Drop / note on the action tracker.", [["sfwg_mis_ceo:manage"]]),
    ("sfwg_mis_ceo", "delete", "Command Center: delete a saved report.", [["sfwg_mis_ceo:manage"]]),
    ("sfwg_mis_ceo", "run",    "Command Center / mobile Ask: send a question, new conversation, download the answer file.", [["sfwg_mis_ceo:view"]]),
    ("sfwg_mis_ceo", "upload", "Command Center Ask: attach an .xlsx template to a question.", [["sfwg_mis_ceo:view"]]),
    # 11-Dec-2026: employee pay in Ask (ask_hr_pay.py). Granted to no existing role; the FULL_ACCESS role holds it.
    ("sfwg_mis_ceo", "confidential", "Ask: employee pay (CTC, gross, basic) per employee and by department / location. Bank, ID and contact details stay hidden.", []),

    # ── Report builders ─────────────────────────────────────────────────────
    *_family("sfwg_mis_reports", "MIS Reports", [
        ("sfwg_mis_reports", "upload", "MIS Reports (saved view): Upload Template.", [["sfwg_mis_reports:manage"]]),
        ("sfwg_mis_reports", "run",    "MIS Reports (saved view): Write to folder (server dump).", [["sfwg_mis_reports:view", "dump_sched:sync"]]),
    ]),
    ("sfwg_mis_stmj_gap", "view",   "Open ST-MJ Gap Dashboard.", [["sfwg_mis_reports:view"]]),
    ("sfwg_mis_stmj_gap", "export", "ST-MJ Gap Dashboard: Excel export.", [["sfwg_mis_reports:view"]]),
    ("sfwg_mis_stmj_gap", "sync",   "ST-MJ Gap Dashboard: Refresh (rebuilds the gap tables, 4-8 min).", [["sfwg_mis_reports:view"]]),
    # 18-Dec-2026: the page became the generic-level Variant Art Export (ST-MJ-GEN-CLR-RETAIL, saved lists, schedules).
    ("sfwg_mis_gen_export", "view",   "Open Gen Art Export and see the scheduled lists.", [["sfwg_mis_reports:view"]]),
    ("sfwg_mis_gen_export", "upload", "Gen Art Export: upload a list; save, replace or delete a scheduled list (scheduling also needs Dump Scheduler manage).", [["sfwg_mis_reports:view"]]),
    ("sfwg_mis_gen_export", "export", "Gen Art Export: Export now, and download a saved list's data.", [["sfwg_mis_reports:view"]]),
    # 16-Dec-2026: its own rights, not Gen Art Export's. Administrators only; everyone else is given it by hand.
    ("sfwg_mis_var_export", "view",   "Open Variant Art Export and see the scheduled lists.", [["admin:manage"]]),
    ("sfwg_mis_var_export", "upload", "Variant Art Export: upload a list; save, replace or delete a scheduled list (scheduling also needs Dump Scheduler manage).", [["admin:manage"]]),
    ("sfwg_mis_var_export", "export", "Variant Art Export: Export now, and download a saved list's data.", [["admin:manage"]]),
    *_family("sfwg_mis_inv_reports", "Inventory Reports", [
        ("sfwg_mis_inv_reports", "upload", "Inventory Reports (saved view): Upload Template.", [["sfwg_mis_inv_reports:manage"]]),
        ("sfwg_mis_inv_reports", "sync",   "Inventory Reports (saved view): Rebuild the stored slice for the as-of date.", [["sfwg_mis_inv_reports:view"]]),
        ("sfwg_mis_inv_reports", "run",    "Inventory Reports (saved view): Write to folder (server dump).", [["sfwg_mis_inv_reports:view", "dump_sched:sync"]]),
    ]),
    *_family("sfwg_mis_day_trend_reports", "Day Wise Trend Reports"),
    *_family("sfwg_mis_var_po_reports", "PO Variant Reports"),
    *_family("sfwg_mis_var_po_pend_reports", "PO Pending Reports"),
    *_family("sfwg_mis_tna_reports", "TNA Reports"),
    ("sfwg_mis_alloc_reports", "view",   "Open Allocation Reports and every saved one.", [["sfwg_mis_alloc:view"]]),
    ("sfwg_mis_alloc_reports", "export", "Allocation Reports: XLSX / CSV export.", [["sfwg_mis_alloc:view"]]),
    ("sfwg_mis_alloc_reports", "manage", "Allocation Reports: New report, Duplicate, Preview, Save, Share, Show in sidebar.", [["sfwg_mis_alloc:manage"]]),
    ("sfwg_mis_alloc_reports", "edit",   "Allocation Reports: Edit an existing saved report (your own).", [["sfwg_mis_alloc:manage"]]),
    ("sfwg_mis_alloc_reports", "delete", "Allocation Reports: Delete a saved report (your own).", [["sfwg_mis_alloc:manage"]]),

    # ── Sale & Stock ────────────────────────────────────────────────────────
    ("sfwg_mis_var_kpi", "view",   "Open Variant Article Data.", None),
    ("sfwg_mis_var_kpi", "export", "Variant Article Data: CSV.", None),
    ("sfwg_mis_var_kpi", "manage", "Variant Article Data: Load from proc, Store KPI windows (writes day-wise facts).", None),
    ("sfwg_mis_day_trend", "view",   "Open Day Wise Trend.", None),
    ("sfwg_mis_day_trend", "export", "Day Wise Trend: Excel, CSV, toolbar Excel.", None),
    ("sfwg_mis_sale_trend", "view",   "Open Sale Trend.", None),
    ("sfwg_mis_sale_trend", "export", "Sale Trend: Export CSV.", None),
    ("sfwg_mis_sale_trend", "sync",   "Sale Trend: Refresh from SAP (skips the 30-minute cache).", [["sfwg_mis_sale_trend:view"]]),
    ("sfwg_mis_majcat_month", "view",   "Open MAJCAT Month MIS.", [["sfwg_mis_sale_trend:view"]]),
    ("sfwg_mis_majcat_month", "export", "MAJCAT Month MIS: Download Excel.", [["sfwg_mis_sale_trend:export"]]),
    ("sfwg_mis_majcat_month", "sync",   "MAJCAT Month MIS: Refresh (rebuilds the server cache).", [["sfwg_mis_sale_trend:view"]]),
    ("sfwg_mis_stock_trend", "view",   "Open Stock Trend.", None),
    ("sfwg_mis_stock_trend", "export", "Stock Trend: Export CSV.", None),
    ("sfwg_mis_stock_trend", "sync",   "Stock Trend: Refresh from SAP (skips the 30-minute cache).", [["sfwg_mis_stock_trend:view"]]),
    ("sfwg_mis_bin", "view",   "Open Bin Wise.", None),
    ("sfwg_mis_bin", "export", "Bin Wise: Export CSV / Format / workbook / per-level, Template download.", None),
    ("sfwg_mis_bin", "upload", "Bin Wise: Upload Template.", [["sfwg_mis_bin:view", "sfwg_mis_reports:manage"]]),
    ("sfwg_mis_bin", "run",    "Bin Wise: Write to folder (server dump).", [["sfwg_mis_bin:view", "dump_sched:sync"]]),
    ("sfwg_mis_disp_sale", "view",   "Open Disp vs Sale.", None),
    ("sfwg_mis_disp_sale", "export", "Disp vs Sale: Export CSV.", None),

    # ── Inventory ───────────────────────────────────────────────────────────
    ("sfwg_mis_vert_inv_art", "view",   "Open Vertical Inventory (Article).", None),
    ("sfwg_mis_vert_inv_art", "export", "Vertical Inventory: CSV and toolbar Excel.", None),
    ("sfwg_mis_vert_inv_art", "sync",   "Vertical Inventory: Rebuild the stored slice for the as-of date.", [["sfwg_mis_vert_inv_art:view"]]),
    ("sfwg_mis_inv_dash", "view", "Open Inventory Dashboard.", [["sfwg_mis_vert_inv_art:view"]]),
    ("sfwg_mis_inv_dash", "sync", "Inventory Dashboard: Rebuild.", [["sfwg_mis_vert_inv_art:view"]]),

    # ── Purchase & Supply ───────────────────────────────────────────────────
    ("sfwg_mis_var_po", "view",   "Open PO Variant Article.", None),
    ("sfwg_mis_var_po", "export", "PO Variant Article: Excel, CSV, toolbar Excel.", None),
    ("sfwg_mis_var_po", "sync",   "PO Variant Article: reload ST_VAR_PO from the proc (API only; the page button is retired).", None),
    ("sfwg_mis_var_po_pend", "view",   "Open Variant Article PO Pending.", None),
    ("sfwg_mis_var_po_pend", "export", "PO Pending: Excel, CSV, toolbar Excel.", None),
    ("sfwg_mis_tna", "view",   "Open TNA Report.", None),
    ("sfwg_mis_tna", "export", "TNA Report: Excel, CSV, toolbar Excel.", None),
    ("sfwg_mis_scm", "view",   "Open SCM Report (all seven views).", None),
    ("sfwg_mis_scm", "export", "SCM Report: Export CSV / XLSX / per-level.", None),
    ("sfwg_mis_scm", "manage", "SCM Report: Add view, Validate & preview, Save (CREATE OR REPLACE VIEW).", None),
    ("sfwg_mis_scm", "edit",   "SCM Report: edit a custom view.", [["sfwg_mis_scm:manage"]]),
    ("sfwg_mis_scm", "delete", "SCM Report: delete a custom view (optionally DROP VIEW).", [["sfwg_mis_scm:manage"]]),
    ("sfwg_mis_scm", "run",    "SCM Report: Write to folder (server dump).", [["sfwg_mis_scm:view", "dump_sched:sync"]]),

    # ── Plans ───────────────────────────────────────────────────────────────
    ("aks_plan360", "view",   "Open Plan Live 360.", None),
    ("aks_plan360", "export", "Plan Live 360: Excel.", None),
    ("aks_plan360", "sync",   "Plan Live 360: Refresh snapshot (rebuilds the snapshot tables).", [["aks_plan360:view"]]),
    ("aks_plan_store_live", "view",   "Open Plan Store Live.", [["aks_plan360:view"]]),
    ("aks_plan_store_live", "export", "Plan Store Live: Export CSV.", [["aks_plan360:export"]]),
    ("aks_plan_store_live", "sync",   "Plan Store Live: Sync (rebuilds VW_PLAN_STORE_LIVE).", [["aks_plan360:view"]]),
    ("sfwg_mis_fest_split", "view",   "Open Day Wise Festival Split.", [["aks_plan360:view"]]),
    ("sfwg_mis_fest_split", "export", "Day Wise Festival Split: Excel.", [["aks_plan360:view"]]),

    # ── Allocation ──────────────────────────────────────────────────────────
    ("sfwg_mis_alloc", "view",   "Open Allocation (store x variant / gen x colour / MAJ_CAT).", None),
    ("sfwg_mis_alloc", "export", "Allocation: Export.", None),
    ("sfwg_mis_alloc_gen_clr", "view",   "Open ARS Gen x Colour.", [["sfwg_mis_alloc:view"]]),
    ("sfwg_mis_alloc_gen_clr", "export", "ARS Gen x Colour: Export.", [["sfwg_mis_alloc:export"]]),
    ("sfwg_mis_alloc_gap", "view",   "Open Allocation Gaps.", [["sfwg_mis_alloc:view"]]),
    ("sfwg_mis_alloc_gap", "export", "Allocation Gaps: Download workbook.", [["sfwg_mis_alloc:export"]]),
    ("sfwg_mis_alloc_gap", "sync",   "Allocation Gaps: Re-count (re-runs the 27 gap counts).", [["sfwg_mis_alloc:view"]]),

    # ── Masters & Admin (MIS) ───────────────────────────────────────────────
    ("sfwg_mis_store_master", "view",   "Open Store Master.", None),
    ("sfwg_mis_store_master", "export", "Store Master: Export Data.", None),
    ("sfwg_mis_store_master", "upload", "Store Master: Upload a workbook; Download Sample CSV.", [["sfwg_mis_store_master:view"]]),
    ("sfwg_mis_store_master", "delete", "Store Master: Delete All Records / Truncate.", [["sfwg_mis_store_master:view"]]),
    ("sfwg_mis_prod_master", "view",   "Open Product Master.", None),
    ("sfwg_mis_prod_master", "export", "Product Master: CSV.", None),
    ("sfwg_mis_lineage", "view",   "Open Dependencies.", None),
    ("sfwg_mis_lineage", "export", "Dependencies: CSV.", [["sfwg_mis_lineage:view"]]),
    ("sfwg_mis_lineage", "delete", "Dependencies: Drop orphan view(s) (DROP VIEW in Snowflake).", [["sfwg_mis_monitor:manage"]]),
    ("sfwg_mis_monitor", "view",   "Open Monitor.", None),
    ("sfwg_mis_monitor", "manage", "Monitor: Clear cache.", None),
    ("sfwg_mis_monitor", "sync",   "Monitor: Load this day / Load a gap (writes day-wise facts).", [["sfwg_mis_monitor:manage"]]),

    # ── Dump Scheduler ──────────────────────────────────────────────────────
    ("dump_sched", "view",   "Open Dump Scheduler and run history.", None),
    ("dump_sched", "sync",   "Dump Scheduler: Run now / Stop.", None),
    ("dump_sched", "manage", "Dump Scheduler: New, Save, Duplicate, Enable/Disable, Move to folder, Share.", None),
    ("dump_sched", "delete", "Dump Scheduler: Delete a schedule.", None),

    # ── Report Snapshots (09-Dec-2026) - admin only to start; Role Management can widen it ──
    ("report_snap", "view",   "Open Report Snapshots: registered reports, dashboard, preview, versions, run history.", [["admin:manage"]]),
    ("report_snap", "export", "Report Snapshots: run history to Excel.", [["admin:manage"]]),
    ("report_snap", "manage", "Report Snapshots: register a new report, Validate SQL.", [["admin:manage"]]),
    ("report_snap", "edit",   "Report Snapshots: edit a report and its view SQL, activate / deactivate, roll back a version.", [["admin:manage"]]),
    ("report_snap", "delete", "Report Snapshots: remove a report from the registry (view and table are kept).", [["admin:manage"]]),
    ("report_snap", "run",    "Report Snapshots: Run Now (one, selected or all) and Stop.", [["admin:manage"]]),

    # ── Custom Report Builder (17-Dec-2026) - admin only to start (owner); Role Management can widen it ──
    ("custom_report", "view",    "Open Custom Report Builder: custom reports with their health, versions, catalogue and key map.", [["admin:manage"]]),
    ("custom_report", "manage",  "Custom Report Builder: new report, save draft, key suggestions, Validate.", [["admin:manage"]]),
    ("custom_report", "publish", "Custom Report Builder: publish a validated report (creates / replaces its view in REPORTING; table output registers a Report Snapshot).", [["admin:manage"]]),
    ("custom_report", "delete",  "Custom Report Builder: remove a report (its view and table are kept).", [["admin:manage"]]),
    ("custom_report", "admin",   "Custom Report Builder: dataset catalogue and key map - add, edit, Verify.", [["admin:manage"]]),

    # ── Admin ───────────────────────────────────────────────────────────────
    ("admin", "view",   "Admin section. admin:manage is also the global override (any schedule owner, Home events fallback).", None),
    ("admin", "manage", "Global admin override: reassign any schedule, act on any owner's rows.", None),
    ("admin_users", "view",   "Open User Management: users, effective permissions, activity log.", [["admin:view"]]),
    ("admin_users", "export", "User Management: CSV.", [["admin:view"]]),
    ("admin_users", "manage", "User Management: New user, Unlock.", [["admin:manage"]]),
    ("admin_users", "edit",   "User Management: Edit (name, email, roles), Reset password, Activate / Deactivate.", [["admin:manage"]]),
    ("admin_users", "delete", "User Management: Delete permanently.", [["admin:manage"]]),
    ("admin_roles", "view",   "Open Role Management (this screen).", [["admin:view"]]),
    ("admin_roles", "manage", "Role Management: New role, Clone, Save permission changes.", [["admin:manage"]]),
    ("admin_roles", "edit",   "Role Management: Rename / describe a role.", [["admin:manage"]]),
    ("admin_roles", "delete", "Role Management: Delete a custom role.", [["admin:manage"]]),
    ("admin_sessions", "view",   "Open Sessions.", [["admin:view"]]),
    ("admin_sessions", "manage", "Sessions: Sign out (revoke) another session.", [["admin:manage"]]),
]

# Rows the new code no longer reads. Removed only with --retire, AFTER the new build is live:
# the old backend still checks sfwg_mis_alloc:manage on Allocation Reports saves.
RETIRE = [("sfwg_mis_alloc", "manage"), ("admin", "delete"), ("admin", "export")]


# Read-only roles never inherit a NEW write action, even where the old button was ungated and so
# technically usable: "read-only" is what these roles promise (VIEWER PLUS is already blocked from
# those POSTs by aks_read_only_block), and PST_PROXY is a service login.
READ_ONLY_ROLES = {"VIEWER", "VIEWER PLUS", "PST_PROXY", "MODULE-VIEWER", "SALE-VIEWER", "AUTO SALE VIEWER"}
READ_ACTIONS = {"view", "export"}


def _holders(mirror, role_perms: dict[int, set[str]], roles: dict[int, str], action: str) -> set[int]:
    if mirror == "ALL":
        return {r for r in role_perms if roles.get(r) != "PST_PROXY"}
    out = set()
    for need in mirror:
        out |= {rid for rid, ps in role_perms.items() if all(p in ps for p in need)}
    out = {r for r in out if roles.get(r) != "PST_PROXY"}   # service login: its grant set is fixed
    if action not in READ_ACTIONS:
        out = {r for r in out if roles.get(r) not in READ_ONLY_ROLES}
    return out


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--retire", action="store_true")
    a = ap.parse_args()

    seen = set()
    for m, act, _d, _r in SPEC:
        assert (m, act) not in seen, f"duplicate {m}:{act}"
        seen.add((m, act))

    perms = {(r["module"], r["action"]): r for r in db.rows(f"SELECT id, module, action, description FROM {T['PERMISSIONS']}")}
    roles = {int(r["id"]): r["name"] for r in db.rows(f"SELECT id, name FROM {T['ROLES']}")}
    role_perms: dict[int, set[str]] = {rid: set() for rid in roles}
    for r in db.rows(f"""SELECT rp.role_id, p.module || ':' || p.action AS p FROM {T['ROLE_PERMS']} rp
                           JOIN {T['PERMISSIONS']} p ON p.id = rp.permission_id"""):
        role_perms.setdefault(int(r["role_id"]), set()).add(r["p"])

    new_rows, redesc, grants = [], [], []
    for m, act, desc, mirror in SPEC:
        cur = perms.get((m, act))
        if cur:
            if (cur.get("description") or "") != desc:
                redesc.append((int(cur["id"]), m, act, desc))
            continue
        if mirror is None:
            print(f"!! {m}:{act} is missing and has no mirror rule - add one", file=sys.stderr)
            return 2
        who = _holders(mirror, role_perms, roles, act)
        new_rows.append((m, act, desc, who))

    print(f"{len(new_rows)} new permission(s), {len(redesc)} description(s) refreshed")
    for m, act, _d, who in new_rows:
        print(f"  + {m}:{act:<8} -> {', '.join(sorted(roles[r] for r in who)) or '(no role)'}")
    retire = [perms[k] for k in RETIRE if k in perms] if a.retire else []
    for r in retire:
        print(f"  - {r['module']}:{r['action']} (retired)")
    if not a.apply:
        print("dry run - pass --apply to write")
        return 0

    stamp = _dt.datetime.now().strftime("%Y%m%d_%H%M%S")
    with db.transaction() as tx:
        # Safety net: the grant table as it was, one CREATE away from a rollback.
        db.exec_(f"CREATE TABLE {T['ROLE_PERMS']}_BAK_{stamp} AS SELECT * FROM {T['ROLE_PERMS']}", conn=tx)
        for pid, _m, _a, desc in redesc:
            db.exec_(f"UPDATE {T['PERMISSIONS']} SET description = @d WHERE id = @id", {"d": desc[:255], "id": pid}, conn=tx)
        for m, act, desc, who in new_rows:
            pid = db.next_id(SEQ["PERMISSIONS"])
            db.exec_(f"INSERT INTO {T['PERMISSIONS']} (id, module, action, description) VALUES (@id, @m, @a, @d)",
                     {"id": pid, "m": m, "a": act, "d": desc[:255]}, conn=tx)
            for rid in sorted(who):
                db.exec_(f"INSERT INTO {T['ROLE_PERMS']} (role_id, permission_id) VALUES (@r, @p)",
                         {"r": rid, "p": pid}, conn=tx)
        for r in retire:
            db.exec_(f"DELETE FROM {T['ROLE_PERMS']} WHERE permission_id = @p", {"p": int(r["id"])}, conn=tx)
            db.exec_(f"DELETE FROM {T['PERMISSIONS']} WHERE id = @p", {"p": int(r["id"])}, conn=tx)
    print(f"applied; grant table backed up as {T['ROLE_PERMS']}_BAK_{stamp}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
