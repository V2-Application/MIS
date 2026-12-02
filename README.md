# V2 MIS

The MIS reporting module, split out of the Sale Plan application (`E:\AKASH\SALE_PLAN`) on 30-Nov-2026.
Planning stays in Sale Plan; both apps keep **Admin** (users / roles) and the **Dump Scheduler**.

```
frontend (5174, vite preview) ──► ml-engine (127.0.0.1:3101, Python / FastAPI) ──► Snowflake
```

Two things to run: the **frontend** and the **ml-engine**. Since 02-Dec-2026 the ml-engine is the whole
backend (the Node `mis-service` was merged into it and deleted): the web API under `/api/*`
(`ml-engine/app/api/`), the report engines (`ml-engine/app/routes/`), sign-in, the Dump Scheduler and the
CEO chat. It reads and writes **Snowflake only**. Vite proxies `/api` and `/health` to it.

`ml-engine/app/frontdoor.py` does what the Node front door did — security headers, CORS, rate limits,
`/health` — when `MIS_FRONT_DOOR=1` (set in `ml-engine/.env`). It answers local callers only
(`app/local_only.py`); browsers, the LAN and Cloudflare reach it through the frontend on :5174.

| Service   | Port | Sale Plan equivalent  |
|-----------|------|-----------------------|
| frontend  | 5174 | 5173                  |
| ml-engine | 3101 | planning-service 3001 |

Python 3.12 (ml-engine), Node 22 (frontend build only).

**Run it as ONE process** (no `--workers`): running dumps, the Dump Scheduler and its run guard live in memory.

## What is in it

* **MIS menu** — Command Center (with Ask / chat), report builders (MIS / Inventory / Day Trend / PO /
  PO Pending / TNA), Sale & Stock, Inventory, Purchase & Supply, Plans (Plan Live 360, Plan Store Live),
  Allocation, Masters & Admin (MIS Store Master, Product Master, Dependencies, Monitor).
* **Dump Scheduler** — only the MIS kinds (see below).
* **Admin** — User / Role Management.

## Shared with Sale Plan

* **Users, roles, permissions, sessions** — Snowflake `V2RETAIL.APP_AUTH`. Same login and password in both
  apps; each app signs in separately (the refresh cookie here is `mis_rt`, Sale Plan's is `rt`).
* **Dump Scheduler tables** — Snowflake `APP_OPS.DUMP_SCHEDULE / _RUN / DUMP_MAIL_LOG`. Each app lists,
  registers, runs and reaps only its own kinds (`APP_MODULE=mis|planning`, `app/api/dump_engine.py`).
  MIS owns: `mis_report, inv_report, vert_inv_build, mis_day_load, mis_health_check, mis_var_po_load,
  mis_month_stock_load, mis_cc_rebuild, bin_wise, day_trend, tna, var_po_pend, var_po_report, scm_report,
  alloc_gap, stmj_gap`. Planning owns the rest.

## Start

Double-click `restart-mis.bat` (or Task Scheduler `\DFS\MIS-Restart`): it stops everything, rebuilds the
frontend and opens two windows, "MIS app" and "MIS frontend". By hand:

```powershell
cd E:\AKASH\MIS_APPLICATION\ml-engine; .\venv\Scripts\python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 3101 --no-proxy-headers
cd E:\AKASH\MIS_APPLICATION\frontend;  npm run serve      # vite build + vite preview on :5174
```

**Never serve production with `npm run dev`.** It ships React's dev build, unminified, one request
per source file with no caching, and the Vite dev server carries dev-only CVEs. `npm run serve` also
sends the CSP / security headers.

After editing Python, restart the "MIS app" window (or run `restart-mis.bat -NoBuild`).

## Tests

```powershell
cd E:\AKASH\MIS_APPLICATION\ml-engine; .\venv\Scripts\python -m unittest discover -s tests -v
```

## MIS stays in Sale Plan too (decision 30-Nov-2026)

MIS is served by BOTH apps: this one and the MIS menu in Sale Plan. Sale Plan keeps firing every Dump
Scheduler cron, MIS kinds included, so here:

* **`DUMP_SCHEDULER_ENABLED=0` stays permanently** in `ml-engine/.env`. Turning it on would run every MIS
  schedule twice (once per app). With it off this app still lists the MIS schedules and **Run now** works.
* Both apps read and write the same Snowflake tables, so a report saved or a schedule edited in one shows
  in the other.
* A fix to an MIS page or endpoint must be made in BOTH code bases.
