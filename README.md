# V2 MIS

The MIS reporting module, split out of the Sale Plan application (`E:\AKASH\SALE_PLAN`) on 30-Nov-2026.
Planning stays in Sale Plan; both apps keep **Admin** (users / roles) and the **Dump Scheduler**.

```
frontend (5174) ──► api-gateway (3100) ──► mis-service (3101) ──► Snowflake (V2RETAIL, APP_AUTH, APP_OPS)
                                                      └──► ml-engine (8188, localhost only)
```

| Service      | Port | Sale Plan equivalent        |
|--------------|------|-----------------------------|
| frontend     | 5174 | 5173                        |
| api-gateway  | 3100 | 3000                        |
| mis-service  | 3101 | planning-service 3001       |
| ml-engine    | 8188 | 8088                        |

Node 22 (not 26 — it breaks the SQL login), Python 3.12.

## What is in it

* **MIS menu** — Command Center, report builders (MIS / Inventory / Day Trend / PO / PO Pending / TNA),
  Sale & Stock, Inventory, Purchase & Supply, Plans (Plan Live 360, Plan Store Live), Allocation,
  Masters & Admin (MIS Store Master, Product Master, Dependencies, Monitor).
* **Dump Scheduler** — only the MIS kinds (see below).
* **Admin** — User / Role Management.

## Shared with Sale Plan

* **Users, roles, permissions, sessions** — Snowflake `V2RETAIL.APP_AUTH`. Same login and password in both
  apps; each app signs in separately (the refresh cookie here is `mis_rt`, Sale Plan's is `rt`).
  Role Management here shows only the MIS permissions, and saving a role keeps its planning grants.
* **Dump Scheduler tables** — Snowflake `APP_OPS.DUMP_SCHEDULE / _RUN / DUMP_MAIL_LOG`. Each app lists,
  registers, runs and reaps only its own kinds — `mis-service/src/config/appModule.js`
  (`APP_MODULE=mis|planning`). MIS owns: `mis_report, inv_report, vert_inv_build, mis_day_load,
  mis_health_check, mis_var_po_load, mis_month_stock_load, mis_cc_rebuild, bin_wise, day_trend, tna,
  var_po_pend, var_po_report, scm_report, alloc_gap, stmj_gap`. Planning owns the rest.

## Start (each in its own window)

```powershell
cd E:\AKASH\MIS_APPLICATION\ml-engine;   .\venv\Scripts\python -m uvicorn app.main:app --port 8188
cd E:\AKASH\MIS_APPLICATION\mis-service; npm run dev
cd E:\AKASH\MIS_APPLICATION\api-gateway; npm run dev
cd E:\AKASH\MIS_APPLICATION\frontend;    npm run dev        # or: npm run build; npm run preview
```

## MIS stays in Sale Plan too (decision 30-Nov-2026)

MIS is served by BOTH apps: this one and the MIS menu in Sale Plan. Sale Plan keeps firing every Dump
Scheduler cron, MIS kinds included, so here:

* **`DUMP_SCHEDULER_ENABLED=0` stays permanently** in `mis-service/.env`. Turning it on would run every MIS
  schedule twice (once per app). With it off this app still lists the MIS schedules and **Run now** works.
* Both apps read and write the same Snowflake tables, so a report saved or a schedule edited in one shows
  in the other.

## Notes

* `mis-service/src/routes/saleplan.js` still contains the planning endpoints (it is a copy of Sale Plan's);
  `index.js` only lets the MIS path families through (`MIS_SALEPLAN_PREFIXES`).
* `ml-engine` is a full copy of Sale Plan's (all routers). It only listens on localhost.
* A fix to an MIS page or endpoint must be made in BOTH code bases.
* Frontend files no longer reachable were moved to `_pruned/` (git-ignored); safe to delete.
