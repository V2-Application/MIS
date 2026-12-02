# V2 MIS

The MIS reporting module, split out of the Sale Plan application (`E:\AKASH\SALE_PLAN`) on 30-Nov-2026.
Planning stays in Sale Plan; both apps keep **Admin** (users / roles) and the **Dump Scheduler**.

```
frontend (5174) ──► mis-service (3101) ──► Snowflake (V2RETAIL, APP_AUTH, APP_OPS)
                          └──► ml-engine (8188, localhost only — started by mis-service)
```

Two things to run: **frontend** and **mis-service**. There is no api-gateway (removed 30-Nov-2026);
Vite proxies `/api` straight to mis-service. mis-service starts the Python ml-engine itself, hidden
(`mis-service/src/mlEngineLauncher.js`), reuses one that is already running, and stops it on Ctrl+C.
The engine survives nodemon restarts. Engine log: `ml-engine/logs/uvicorn.err.log`.
Set `ML_ENGINE_AUTOSTART=0` in `mis-service/.env` to run the engine yourself instead.

| Service      | Port | Sale Plan equivalent          |
|--------------|------|-------------------------------|
| frontend     | 5174 | 5173                          |
| mis-service  | 3101 | planning-service 3001         |
| ml-engine    | 8188 | 8088 (auto-started, internal) |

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

## Start (two windows)

```powershell
# Production (what users and Cloudflare should hit)
cd E:\AKASH\MIS_APPLICATION\mis-service; npm start          # also starts ml-engine
cd E:\AKASH\MIS_APPLICATION\frontend;    npm run serve      # vite build + vite preview on :5174

# Development
cd E:\AKASH\MIS_APPLICATION\mis-service; npm run dev
cd E:\AKASH\MIS_APPLICATION\frontend;    npm run dev
```

On the server this is automated: every push to `main` is tested, built and deployed, and PM2 runs both
processes. Setup and day-to-day commands: [deploy/README.md](deploy/README.md).

**Never serve production with `npm run dev`.** It ships React's dev build, unminified, one request
per source file with no caching: Lighthouse mobile 55 (LCP 25 s) against 98 for `npm run serve`,
and the Vite dev server carries dev-only CVEs. `npm run serve` also sends the CSP / security headers.

## Tests

```powershell
cd E:\AKASH\MIS_APPLICATION\mis-service; npm test                 # unit (no server, no DB)
cd E:\AKASH\MIS_APPLICATION\mis-service; npm run test:smoke       # live, read-only; service must be running
cd E:\AKASH\MIS_APPLICATION\ml-engine;   .\venv\Scripts\python -m unittest discover -s tests -v
```

After editing Python in `ml-engine`, restart the engine: Ctrl+C mis-service and start it again.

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
