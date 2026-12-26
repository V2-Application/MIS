# Vertical Day Wise Trend: ST-MJ-GEN-CLR-TR-V

**Why:** the owner's sheet needs one row per store x article x colour x DATE, not 31 blocks side by side, copied to a table daily.

**Approaches:** (1) a "vertical" layout in Day Wise Trend that groups the facts by date - **chosen by the owner**: one pass, reusable;
(2) unpivot the existing view - builds 31 wide blocks first; (3) Custom SQL in Report Snapshots - no report in the builder.

**Design:** same facts, filters, tags, formulas and 31-day window as ST-MJ-GEN-CLR-TR, which is not changed. Grain, DATE, then one day's
columns; no TD / L7D / L30D / MTD. Rows with no stock and no sale are left out. The page and exports need a store, category or
division filter (about 70 lakh rows a day). Snapshot: `REPORTING.T_ST_MJ_GEN_CLR_TR_V`, FULL_REFRESH, 06:40, waits up to 120 minutes for data.

**Code:** `ml-engine/app/routes/sf_day_trend_vertical.py`; the layout is `"layout": "vertical"` in the report definition.
