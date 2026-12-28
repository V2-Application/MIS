# Report Snapshots

Sidebar: **Report Snapshots** (`/report-snapshots`), just under Dump Scheduler. Admin only to start
(`report_snap:*`, granted to ADMIN and SUPER_ADMIN on 09-Dec-2026); widen it in Admin → Role Management.

| Term | What it is | Where |
|---|---|---|
| Dynamic report | what already exists: a Report Builder view or a master | `V2RETAIL.SILVER.VW_MIS_* / VW_INV_* / VW_DT_* / VW_VAR_PO_* / VW_PO_PEND_* / VW_ALC_*`, `AKS_SILVER.SLV_MIS_STORE_MASTER`, `SILVER.VW_PRODUCT_MASTER` |
| Static report | a **table** holding a daily frozen copy of it | `V2RETAIL.REPORTING.T_<NAME>` |

The page copies what the Report Builders and masters already keep. It never writes or changes their SQL:
each builder creates, updates and drops its own views (09-Dec-2026, owner).

**Which day the copy is for.** A MIS report's view (`SILVER.VW_MIS_*`) always reads the previous month end. Its copy
does not read the view: it runs the same report SQL for **yesterday** (all MIS reports from 26-Dec-2026), and the run
history says "sale and stock as of <date>". The view itself is unchanged. Views of the other builders and the masters
are copied as they are. Give a MIS report's schedule a wait time, so it does not run before yesterday's data is in.

## How to add reports

1. Open **Report Snapshots → Add reports**. The list is read live from Snowflake, grouped as in the sidebar:
   MIS Reports, Inventory, Day Wise Trend, PO Variant, PO Pending, Allocation, and Masters (Store Master,
   Product Master). A report saved in a builder appears here straight away.
   * Reports already added are greyed out.
   * **heavy** marks sources that re-read the day-wise sale / stock facts (or every article): each daily copy
     of one of these costs warehouse time (AKS_RM credits).
   * TNA reports are not listed: they have no Snowflake view (each run is calculated live).
2. Tick one or more reports, or **all** for a group.
3. Choose the **Load mode** for them:
   * **Daily snapshot**: one copy per day, kept **Keep days** days (0 = keep all). Running again the same day
     replaces that day's copy.
   * **Full refresh**: the table holds only the latest copy.
4. Leave **switch on now** clear to add them paused, or tick it so they run in the daily batch.
5. Click **Add**. Each gets the table `REPORTING.T_<NAME>`, created by its first run from the source's columns
   plus `SNAPSHOT_DATE` and `LOAD_TS`. Use **Run** (▶) on a row, and **Preview** (👁) to see the copied table (top 100 rows).

In **Edit** you can change the load mode, retention, **Schedule group**, **Run order** and **Depends on**:
the daily batch runs every active report of group `DAILY`, lowest run order first, up to 2 at a time, and a
report whose parent failed is **skipped**. **Incremental** (replace the rows of given key columns) is
available there too.

**When a builder report changes or goes away**
* Its columns changed (someone edited the report in its builder): that day's copy stops at VALIDATE with the
  differences listed, and the table is not touched. If the change is wanted, click **Start a new table** in
  Edit (twice, to confirm): the table is renamed to `T_<NAME>_OLD_<yyyymmdd_hhmmss>`, keeping every snapshot,
  and the next run creates a fresh table. Nothing is dropped.
* It was deleted in its builder: the copy fails with "The source ... no longer exists". Switch the report off,
  or point it at the new view in Edit.

**Custom SQL (advanced).** For a report no builder has, **Add reports → Custom SQL** opens the old form: paste
one `SELECT` (or `CREATE VIEW ... AS SELECT ...`), click **Validate SQL** (compiled with `LIMIT 0`, no rows
read), and save. The page keeps that view as `REPORTING.V_<NAME>`, recreates it every run, and keeps every
version of the SQL (compare and roll back in Edit).

## The daily run

Every report has **its own schedule**: **Set time** on its row (once, hourly, daily, weekly, monthly or a cron).
It needs `report_snap:edit` and `dump_sched:manage`. Changes go to `REPORT_SNAPSHOT_AUDIT` (action `SCHEDULE`).

It is stored as an ordinary Dump Scheduler job (kind `report_snapshot`, config `{reportId, waitMinutes}`), so it
shows on both pages. The server is fixed: the page shows "MIS" and
saves `DataCenter`, the live server's real name (`REPORT_SNAP_RUN_HOST` in `.env` changes it). The row's power button
pauses the report and its schedule together, and deleting the report deletes its schedule. A job without a
`reportId` still runs every active report of its `group`; the page does not create those.

* **Same time for several reports** is fine: two load at once (`REPORT_SNAP_PARALLEL`) and the others wait in the order they fired (up to 4 h).
  A waiting snapshot does not hold a Dump Scheduler slot.
* **Waiting for data** (`waitMinutes`): the run holds until yesterday's `DAY_WISE_ST_VAR_SALE` and
  `DAY_WISE_ST_VAR_STOCK` are in and not short (the Data Freshness limits), checking every 3 minutes. If they
  are still missing at the end of the wait, the run fails, the mail goes out, and the table is not touched. 0 = off.
* **Saved on another server**: the server that fires crons re-reads the schedule table about every 2 minutes
  (`dump_engine.sync_schedules`), so a time saved on a PC's copy of the app reaches DataCenter without a restart.

The Dump Scheduler takes care of the following:

* Cron firing on the server only (`DUMP_SCHEDULER_ENABLED=1`).
* Server pinning (`RUN_HOST`).
* Run now and Stop.
* Run history.
* The failure mail. If any report fails or is skipped, the run is marked FAILED and the mail carries the batch
  summary: which report, which step, and why.

**Per report, in run order:**

1. **VIEW_RECREATE** (managed only): `CREATE OR REPLACE VIEW ... COPY GRANTS`. This is atomic, so the view is
   never missing.
2. **VALIDATE**: checks the view's columns against the table.
   * If the table is missing, it is created.
   * If the columns differ (**schema drift**), the report **fails** and the table is **not** changed. Alter or
     re-create the table deliberately, then run again.
3. **LOAD**: `BEGIN`, delete what this run replaces, `INSERT INTO t (explicit columns) SELECT ...`, `COMMIT`.
   Any error rolls the load back.
4. **PURGE**: deletes snapshots older than the retention days.

Every step writes a row to the run log, with its Snowflake query id. One failure does not stop the others.
Two batches run at a time across all servers, never both on the same report; a batch of several reports runs alone. Each holds a lock row with a heartbeat, taken over after 20 minutes of
silence.

If the app stops during a run (restart, new deploy), nothing is left to finish its rows. After the same 20 minutes
the page closes the run as **Interrupted** (stored as FAILED, error starting `Interrupted`) and Run now works again.
Snowflake may still have finished the load: check Preview before running again.

## Dump to a folder, owner and sharing (18-Dec-2026)

A report's schedule dialog has a **Dump** section. Unticked = the run only copies the report into its table (as before).
Ticked = after a good copy the run also writes a file **from the table** (never the view), like the Dump Scheduler:

- **Optional Filters** - pick any column of the table and its values. They narrow the FILE only; the table keeps
  every row. No filters = the full data.
- **Output** - Raw (CSV, `_PART1`, `_PART2` ... past an Excel sheet) or Template (the MIS / Inventory report's
  uploaded format template, the same one the Dump Scheduler uses; a report with no template gets CSV and the run
  note says so). Folder must be under DUMP_ALLOWED_ROOTS; files go to `<folder>/YYYY_MM_DD/<REPORT>_<date>.csv|xlsx`.
- Stored in the Dump Scheduler row's CONFIG_JSON as `dump: {base, format, filters}` (report_snapshot/dump.py).
- **Owner** and **Who can see this** are the Dump Scheduler's own (components/schedule/OwnerShare.jsx, shared by both pages).

## Objects (all in existing schemas)

* **Tables, in `V2RETAIL.APP_OPS`**:
  * `REPORT_SNAPSHOT_CONFIG`
  * `REPORT_VIEW_DDL_HISTORY`
  * `REPORT_SNAPSHOT_RUN_LOG`
  * `REPORT_SNAPSHOT_BATCH`
  * `REPORT_SNAPSHOT_LOCK`
  * `REPORT_SNAPSHOT_AUDIT`
  * DDL: `deploy/snowflake/report_snapshots.sql`. It is idempotent, and the app also runs it on first use.
* **Managed views and static tables**: `V2RETAIL.REPORTING` only. The page refuses to write anywhere else.
* **Warehouse**: `AKS_WH_L`, the app's compute warehouse. Override it with `REPORT_SNAP_WAREHOUSE`.

| `ml-engine\.env` (optional) | Default | Meaning |
|---|---|---|
| `REPORT_SNAP_WAREHOUSE` | AKS_WH_L | warehouse for recreate and load |
| `REPORT_SNAP_CONCURRENCY` | 2 | reports run at the same time (1-8) |
| `REPORT_SNAP_STMT_TIMEOUT_S` | 3600 | statement limit per load |
| `REPORT_SNAP_PARALLEL` | 2 | batches at once, all servers together (1 = one at a time, as before 28-Dec-2026) |
| `REPORT_SNAP_STALE_MIN` | 20 | minutes before a silent batch's lock is taken over |
| `REPORT_SNAP_WRITE_SCHEMAS` | V2RETAIL.REPORTING | where views and tables may be created |
| `REPORT_SNAP_DATABASES` | V2RETAIL | databases a view may be read from |

## Security

* **Server-side permission checks** on every endpoint:
  * `view`: the page and history
  * `export`: Excel
  * `manage`: new report, Validate
  * `edit`: edit, activate, roll back
  * `delete`: remove
  * `run`: Run Now, Stop
* **View SQL must be one `SELECT`/`WITH` query.** These are refused outside strings and comments: `DROP`,
  `DELETE`, `UPDATE`, `INSERT`, `MERGE`, `TRUNCATE`, `GRANT`, `REVOKE`, `ALTER`, `CREATE`, `CALL`, `EXECUTE`,
  `UNDROP`, `COMMIT`, `ROLLBACK`, `PUT`, `REMOVE` and `SYSTEM$`. The check runs on save and again on every run,
  and the server compiles the SQL before storing it.
* **Object names** are checked against a strict pattern (no quotes, dots or spaces). All values are bind
  parameters.
* **Audit**: every create, edit, activate, delete, rollback, run and stop is written to
  `REPORT_SNAPSHOT_AUDIT`, with old and new values.
* **Remaining risk**: the app logs in to Snowflake as ACCOUNTADMIN, so a permitted SELECT can read any table in
  the account. Keep `report_snap:manage` and `report_snap:edit` with trusted roles.

## Deploy (Windows PowerShell)

```powershell
# 1. Tables. Optional: the app creates them on first use. Already applied on 09-Dec-2026.
#    Run deploy\snowflake\report_snapshots.sql in Snowsight with the app's role.

# 2. Permissions. Already applied on 09-Dec-2026. Idempotent; a dry run without --apply.
cd E:\AKASH\MIS_APPLICATION\ml-engine
.\venv\Scripts\python -m scripts.rbac_page_actions --apply

# 3. Example reports. Already applied on 09-Dec-2026. Idempotent.
.\venv\Scripts\python -m scripts.report_snapshot_seed --apply

# 4. Tests
.\venv\Scripts\python -m unittest tests.test_report_snapshot -v

# 5. Production: push main (the runner deploys and restarts). Then create the 06:00 schedule in Dump Scheduler.
```

## Test checklist

| # | Case | Expected | 09-Dec-2026 |
|---|---|---|---|
| 1 | Run a report the first time | table created; LOAD inserted N rows with a query id | pass (632 rows) |
| 2 | Run it again the same day | LOAD deleted N and inserted N; the row count is unchanged | pass |
| 3 | SQL that does not compile | Save refused; a stored bad SQL fails at VIEW_RECREATE with Snowflake's message | pass |
| 4 | Schema drift (view gains a column) | FAILED at VALIDATE: "column C is in the view but not in the table"; table unchanged | pass |
| 5 | Report depending on a failed report | SKIPPED: "depends on 'X', which failed"; others continue; batch PARTIAL | pass |
| 6 | Second batch while one runs | refused with 409 (this server, or another via the lock row) | pass |
| 7 | Non-admin calls list / run / validate | 403 "Insufficient permissions" with the permission name; no token gives 401 | pass |
| 8 | DROP / DELETE / UPDATE / SYSTEM$ in the SQL, or a second statement | refused with 400 | pass |
| 9 | Target outside REPORTING | refused with 400 | pass |
| 10 | INCREMENTAL / FULL_REFRESH / PURGE | keys replaced / whole table replaced / old snapshots deleted | pass |
| 11 | Daily batch through the Dump Scheduler job | a failure fails the job with the summary, which sends the failure mail | pass (job level) |
| 12 | Preview, history filters, Excel export, versions | top 100 rows of the static table; .xlsx downloads | pass (API) |
| 13 | Add reports picker | all 99 builder reports and both masters listed; each maps to a view that exists | pass |
| 14 | Add a source that another report already copies | refused: "... is already copied by report X" | pass |
| 15 | A table as the source (Store Master) | copied as is, 632 rows; no extra view created | pass |
| 16 | Source columns changed, then Start a new table | run fails with the difference; old table renamed `_OLD_<ts>`; next run succeeds | pass |
| 17 | Source deleted | FAILED: "The source ... no longer exists" | pass |

## One build a day, shared with the folder dumps (28-Dec-2026)

A SCHEDULED copy of a MIS report reads the same stored build as that report's folder dump (`V2RETAIL.MIS_SNAP`,
`routes/mis_snapshot.py`): whichever runs first builds it, the other reuses it. **Run now** always recalculates.
A plan or master change made after the day's build reaches the scheduled copy the next morning, as in the dumps.
`MIS_DUMP_SNAPSHOT=0` switches sharing off for both.

A MIS dump in the Dump Scheduler can also hold for yesterday's data (**Wait for data**, minutes; 0 = start at once,
the default). It keeps no dump slot while it waits, and fails without writing a file when the data does not come.
