# Variant Art Export

Sidebar: **Report Builders > Variant Art Export** (`/variant-art-export`). It has its own permissions
(`sfwg_mis_var_export:view / upload / export`, set in Role Management); scheduling also needs `dump_sched:manage`.

Upload (xlsx / csv / txt) or paste rows and get only those rows of the saved report `st-mj-var-art-retail`.
The same page at generic article level is [Gen Art Export](GEN_ART_EXPORT.md) (18-Dec-2026).

| Column | |
|---|---|
| `GEN_ART_NUMBER` | needed on every row |
| `CLR` | needed on every row; the code (`A_MIX`) or the name (`ASSORTED`); `NA` = no colour |
| `ST_CD` | optional, blank = all stores |
| `ARTICLE_NUMBER` (variant) | optional, blank = all variants of that article + colour |

* **Export now** downloads a CSV (about a minute, up to 50,000 uploaded rows).
* **Save and schedule to a folder** keeps the list and writes `<folder>\<YYYY_MM_DD>\<list>_<data date>.csv` at the
  set time. The folder must be under an allowed dump root (`DUMP_ALLOWED_ROOTS`). A list can be replaced with a new
  file without touching its schedule. Only its creator or an administrator can change it.
* More than 10,00,000 result rows (an Excel sheet holds 10,48,576) are split into `_PART1.csv`, `_PART2.csv` ..., each
  with the headings: one ZIP for a download, separate files in the folder for a schedule.

## How it works (`ml-engine/app/variant_export.py`)
* The published view is always as at the last day of the previous month, so it is not read. The same report is built
  for the wanted date (default yesterday) with the uploaded articles applied inside the sale, stock and goods
  movement sources, then matched row by row. Checked 16-Dec-2026 against the unfiltered report: 3,000 uploaded rows,
  7,773 result rows, every column identical, 44 s instead of 264 s.
* Lists: `APP_OPS.VARIANT_EXPORT_LIST` and `_ROW` (created on first use).
* The schedule is a Dump Scheduler job of kind `mis_report` with `exportListId`. It is not a new kind on purpose: the
  Planning app shares the scheduler tables and fires every kind missing from its `MIS_VIEW_KINDS`.
* Deploy to the server BEFORE saving a schedule: older code ignores `exportListId` and would dump the whole report.

## The view itself (16-Dec-2026)
`SILVER.VW_MIS_ST_MJ_VAR_ART_RETAIL` was republished in a form a `WHERE` can reach into (`FAST_VIEW_SLUGS`,
`_stack_parts` and `prune_moves` in `sf_mis_report.py`): the FULL OUTER JOINs became UNION ALL + GROUP BY, and goods
movements are read for the report's dates only. One article: about 240 s before, 12-15 s now. Compared on 559,271 rows:
every column identical (263 s against 24 s). It is still as at the last day of the previous month.
A server running older code puts the slow form back when the report is saved there; save it again after deploying.
