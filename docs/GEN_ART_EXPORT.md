# Gen Art Export

Sidebar: **Report Builders > Gen Art Export** (`/gen-art-export`; the old `/sf-mis-gen-export` address forwards here).
Permissions: `sfwg_mis_gen_export:view / upload / export` (the old page's module, so the same roles keep it);
scheduling also needs `dump_sched:manage`.

Since 18-Dec-2026 it is the Variant Art Export page one level up (see [VARIANT_ART_EXPORT.md](VARIANT_ART_EXPORT.md)):
upload or paste rows and get only those rows of the saved report `st-mj-gen-clr-retail`, every column.

| Column | |
|---|---|
| `CLR` | needed on every row: the code (`A_MIX`) or the name (`ASSORTED MIX`); `NA` = no colour |
| `ST_CD` | optional, blank = all stores |
| `GEN_ART_NUMBER` | optional, blank = every generic article that has that colour (large without a store) |

Export now, Save and schedule to a folder, ZIP / `_PART` files past 10,00,000 rows: all as on Variant Art Export.
Lists: `APP_OPS.GEN_EXPORT_LIST` and `_ROW` (created on first use). Schedules are Dump Scheduler jobs of kind
`mis_report` with `exportListId`; the config `slug` tells which page's list it is.

## How it works (`ml-engine/app/variant_export.py`, profile `GEN`)
* The published view `SILVER.VW_MIS_ST_MJ_GEN_CLR_RETAIL` is not read: it is always as at the last day of the
  previous month, and a filter on it cannot reach its sources. The report is built for the chosen date (default
  yesterday) with the wanted articles / stores applied inside sale, stock and goods movements, as Variant Art Export does.
* The colour name is turned into its code(s) from the product master, because the report shows the code only.
  A row without a generic article wants every article with a variant in that colour (`gen_keys`).
* This report also has a 28-day sale-per-area block that rates each article against its major category in the store.
  It cannot be cut to the uploaded articles (the category average needs every article in it), so it is cut to the
  categories of those articles (`deep_narrow`).
* Checked 18-Dec-2026 against the unfiltered report as at 17-Dec: 2 generic articles, 305 rows, every column
  identical, 64 s instead of 485 s.

## Morning snapshot (31-Dec-2026)

"Yesterday" reads `REPORTING.T_ST_MJ_GEN_CLR` (stored daily, ready about 07:45) instead of calculating: about 9 s
instead of 87 s for 2 articles. Allocation columns are the morning's. It calculates as before when the date is another
one, today's copy is not there yet, one of the two reports was edited after the copy, or a column is missing.
`VARIANT_EXPORT_SNAPSHOT=0` turns it off. Variant Art Export has no snapshot and always calculates.

## Store and product master columns (31-Dec-2026, both export pages)

Any store or product master column can be a heading of the upload (`app/export_filters.py`; the page lists them). Every
column is optional, each row needs one value. Values in a row must all match; rows are added together. A column the
report shows is compared with the report's own value, any other is looked up in the master. Dates and costs are not
offered. Headings that are not a filter are named as "Not used". On the variant page a row without any product column
may cover 10 stores at most. Lists with only the main keys run exactly as before. Saved rows keep the master columns
in `EXTRA` (JSON) of the `_ROW` tables; the column is added the first time the page opens after deployment.

## The page (redesigned 31-Dec-2026, both export pages)

One flow: 1. the user gives generic articles + colours (any mix of divisions, pasted or a file; colour optional, ST_CD
can be added), 2. filters their rows with dropdowns that hold only values of those articles, 3. downloads what is left.

- C-ART records only (`variant_export.CART_ONLY`), also in scheduled files. The generic report has the status
  (`E_NOW__C_ART_STATUS`); on the variant page it is joined in code (`base.cart_sql`) as the last column `C_ART_STATUS`.
- `app/export_table.py`: `prepare` stores the list's rows in `MIS_SNAP.MIS_SNAP_VX_*` (dropped after about 36 h) and
  names the articles without a row, with the reason. `page` / `values` filter that table, `export` downloads it.
- Store, region, segment, division, sub division and major category can be chosen before the articles are given: their
  values come from the masters (`/table/choices`) and apply when the rows arrive. The other filters need the rows.
- A filter that cannot be applied is refused, never dropped.
- Up to 50,000 rows: one .xlsx. Above: CSV. Above 10,00,000: one CSV workbook per 10,00,000, in a ZIP.
- A list can have 2,00,000 lines (`MAX_ROWS`). Variant page: it can cover 1 crore stock lines (`MAX_VARIANT_ROWS`). A real
  list of 71,909 lines = 15 lakh rows (generic, 1 minute) and 24 lakh (variant, about 2 minutes).
- Needs the page's `upload` and `export` permissions. Scheduled lists do not use the filters of step 2.
