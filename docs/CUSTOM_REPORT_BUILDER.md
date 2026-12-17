# Custom Report Builder (wizard) - design

Status: phase 1 in progress, 17-Dec-2026. Owner decisions in section 9.

## 1. Goal

A new tab where a business user builds a report from several datasets **without writing SQL**: pick a base
dataset, add related datasets through their **key columns** (mapping shown and checked), pick and rename
columns, add filters (later: totals and calculated columns), **validate** with clear messages, preview, and
publish it as a **view** (live) or a **table** (daily copy) - then **monitor** it.

## 2. Facts that shape the design (measured 17-Dec)

| Fact | Consequence |
|---|---|
| V2RETAIL has ~19,000 tables/views; most are noise (8,094 PULSE views, Excel dumps with C1..C16 columns) | The wizard never lists INFORMATION_SCHEMA raw. It offers a **curated Dataset Catalogue**. |
| 277 declared primary keys, **1** foreign key in the whole account | Joins cannot come from Snowflake constraints. A **Key Map** (relationships) is kept by us: seeded from PKs + common business keys (ST_CD in 1,192 objects, MAJ_CAT in 1,043, ARTICLE_NUMBER, GEN_ART...), verified by data checks. |
| Report Snapshots already does view -> table, drift rebuild, run log, lock, schedules (Dump Scheduler) | "Publish as table" **registers a Report Snapshot**. No second engine, no second scheduler. |
| sqlguard, REPORTING write-only rule, ColumnPicker exist | Reused as they are. |

## 3. Principles

1. **The definition is data, not SQL.** The wizard saves a JSON model (datasets, joins, columns, filters).
   The server alone generates the SQL from it. Users never type SQL, so nothing can be injected; every name
   is checked against catalogue metadata; every value is a bound/escaped literal; the result passes sqlguard.
2. **Nothing is published unvalidated.** Errors block; warnings must be acknowledged with a reason (stored).
3. **Versioned and audited.** Every publish = a new version (model + generated SQL + hash + who/when/why);
   diff and roll back like Report Snapshots.
4. **Writes only in V2RETAIL.REPORTING**, registry in V2RETAIL.APP_OPS (existing schemas, owner rule 09-Dec).
5. **Cost-aware.** Previews run with LIMIT on the read warehouse with a timeout; heavy datasets need a filter;
   the expected scan size is shown before publishing.

## 4. The wizard (7 steps, a left-side stepper; each step validates before Next)

| # | Step | What the user does | Checks (E = error blocks, W = warning) |
|---|---|---|---|
| 1 | Basics | Name, category, description, output: **View** / **Table (daily copy)** / both | E name empty/taken; E bad characters |
| 2 | Base dataset | Pick from the catalogue (search, group, row count, last refreshed, grain = its key) | W heavy dataset (filter required in step 5); W stale (not refreshed today) |
| 3 | Joins & key mapping | Add datasets; the app **suggests the keys** from the Key Map (shown as `STORE.ST_CD = SALE.ST_CD`); user can map other columns; join type LEFT (default) / INNER | E key types differ (text vs number); W **fan-out**: right-side key not unique -> rows multiply (shows "1 store row -> 14 rows"); W **match rate** < 95% (share of base keys found); E join without a key |
| 4 | Columns | Grouped picker per dataset (reuse ColumnPicker), rename (alias), order by drag; (phase 2: totals = group by + SUM/AVG/COUNT/MIN/MAX, calculated columns from a safe formula builder) | E duplicate output names; E reserved names (SNAPSHOT_DATE, LOAD_TS); W > 500 columns |
| 5 | Filters | Column, operator (=, in, between, >, <, is empty, contains), values; dates relative (today, last N days, this month) | E value does not fit the column type; E heavy dataset without a filter |
| 6 | Validate & preview | One click runs every check: compile (LIMIT 0), keys, fan-out, match rate, row estimate, scan size (EXPLAIN), 100-row preview | The full list with severity, message and the fix ("Pick a unique key on STORE or switch to an aggregated dataset") |
| 7 | Publish | View name `V_CR_<NAME>` in REPORTING; for Table: load mode, retention, **schedule** (Dump Scheduler form), wait-for-data; change note | E not validated since the last edit; W warnings not acknowledged |

Drafts save at any step. A published report reopens in the wizard; publishing again = a new version.

## 5. Monitoring tab

Per report: status (draft / published / failing / paused), last refresh, rows, duration, trend of rows
(sudden drop = W), **source freshness** (a source older than its usual refresh), **column drift** of sources
(a mapped column vanished -> E, the report is marked failing and the owner mailed), last validation, versions.
Run history and failure mail come from Report Snapshots / Dump Scheduler. Phase 3: usage (who queried the view)
and credits per report from ACCOUNT_USAGE, if the app's role is granted it.

## 6. Storage (V2RETAIL.APP_OPS, created by an idempotent SQL file like report_snapshots.sql)

| Table | Holds |
|---|---|
| CR_DATASET | Curated catalogue: object, label, group, grain key columns, heavy flag, allowed roles, active |
| CR_RELATIONSHIP | Key Map: left dataset + columns, right dataset + columns, cardinality (1:1, N:1, N:N), source (declared / curated / user), last verified, match rate |
| CR_REPORT | Report header: name, owner, output type, status, current version, linked snapshot REPORT_ID |
| CR_REPORT_VERSION | Model JSON, generated SQL, hash, validation result JSON, published by/on, note |
| CR_VALIDATION_RUN | Every validation: checks, severities, messages, query ids, duration |
| CR_AUDIT | Create / edit / publish / rollback / delete / acknowledge warning |

## 7. Backend (ml-engine/app/custom_report/)

`catalog.py` (datasets, key suggestions), `model.py` (JSON schema + strict validation), `compiler.py`
(model -> SQL, pure and unit-tested), `checks.py` (each check a function returning {code, severity, message,
fix}), `publish.py` (CREATE OR REPLACE VIEW ... COPY GRANTS; table -> Report Snapshots register + schedule),
API `/api/custom-reports/*`. Permissions: module `custom_report` with view / manage (build drafts) /
publish / delete / run / admin (catalogue + key map). Every check on the server.

## 8. Phases

| Phase | Scope |
|---|---|
| 1 | Catalogue + Key Map (seeded, admin screen), wizard steps 1-7 with joins, columns, filters, full validation, preview, publish view/table, versions, audit |
| 2 | Totals (group by + aggregates), calculated columns, Monitoring tab (freshness, drift, row trend, alerts) |
| 3 | Maker-checker approval, usage + cost per report, share a published report to report viewers / Excel export |

## 9. Owner decisions (17-Dec-2026)

- Admin only builds and publishes in phase 1 (ADMIN / SUPER_ADMIN, module `custom_report`).
- Curated catalogue only: datasets an admin adds, each with its key columns.
- The tab sits under Report Builders ("Custom Report Builder").
- Totals and calculated columns go to phase 2; phase 1 = joins + key mapping, columns, filters, validation,
  preview, publish as view / table, versions, audit.

## 10. Built on the two MIS masters (17-Dec-2026, owner)

- The catalogue group **Masters** holds the two MIS masters (the same pair Report Snapshots lists):
  **Store Master** `AKS_SILVER.SLV_MIS_STORE_MASTER` (key ST_CD, 632 stores, verified unique) and
  **Product Master** `SILVER.VW_PRODUCT_MASTER` (key ARTICLE_NUMBER, one row per 13-digit article, verified unique).
- **Auto-link** (`store.link_masters`): saving any dataset links it to each master whose key columns it carries
  (dataset -> master, many to one, note "linked automatically - run Verify"); saving a master links every dataset
  that carries its key. A pair that is already linked (either direction) is left alone.
- **Text / number keys** (`model.key_compat`, `model.key_sql`): ARTICLE_NUMBER is TEXT in the Product Master but
  NUMBER in some stock tables (e.g. AKS_SILVER.SLV_MD_ST_VAR_ART_STK). Such a pair is allowed and compared as text
  (`TO_VARCHAR(number side) = text side`) in the report, in Verify and in the match-rate check; the wizard shows the
  warning KEY_AS_TEXT. Other type pairs (e.g. date with text) stay an error.
- The wizard lists the Masters group first (base step and join picker).
- Checked on real data: stock table x Store Master (ST_CD) and x Product Master (ARTICLE_NUMBER) - both many to one,
  100% match; a report joining both compiled, previewed 100 rows, scanned 2.77 GB.
