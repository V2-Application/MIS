'use strict';
/* ============================================================================
   spLive.js — keep AKS_GOLD.GLD_SP_LIVE in step with the accepted Space Plans
   ----------------------------------------------------------------------------
   ONE table, every live month, one copy per month-year (db-scripts/508 has the
   contract). The month's copy is the ACCEPTED save with the newest REVIEWED_AT,
   whichever floor mode; refreshMonth() re-derives that and replaces the month
   when it moved. Called by the accept / reject / revert / delete routes and by
   POST /space-plan-live/sync (which is also the backfill).

   COLUMN MAPPING. Each save is its own table whose REFERENCE bands carry the
   month in their column names ("BGT SALE OCT-26 Sale Q (avg)"). Stored as is,
   every month would add ~50 columns of its own to the one table, so a REF band
   is stored by POSITION: band "REF-1 BGT SALE OCT-26" -> columns "REF-1 Sale Q
   (avg)", ..., and the label "BGT SALE OCT-26" in REF_1_LABEL. Every other
   column keeps its name. A column the live table does not have yet is added.
   The band list comes from the save's LAYOUT_JSON; a save without one falls
   back to spotting month-named columns by their metric suffix.
   ============================================================================ */

const sf = require('./snowflake');

const LIVE_BARE = 'GLD_SP_LIVE';
const LIVE      = `${sf.SCHEMA.GOLD}.${LIVE_BARE}`;
const SAVE_LOG  = `${sf.SCHEMA.OPS}.SP_SAVE_LOG`;
const SP_TABLE_RE = /^SPACE_PLAN_[0-9A-Za-z_]+$/;
const WITH_FLOOR_SQL = `COALESCE(TRY_PARSE_JSON(FILTER_JSON):with_floor::BOOLEAN, TRUE)`;

const META = ['PLAN_MONTH', 'MONTH_ID', 'SAVE_ID', 'SOURCE_TABLE', 'SOURCE_PLAN_MONTH',
              'WITH_FLOOR', 'APPROVED_BY', 'APPROVED_AT', 'LIVE_AT'];
// Shown as the last band on the page / in the export.
const LIVE_BAND = { band: 'LIVE', cols: ['PLAN_MONTH', 'WITH_FLOOR', 'SAVE_ID', 'SOURCE_PLAN_MONTH', 'APPROVED_BY', 'APPROVED_AT'] };

const MON3 = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const MON_RE = /(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)/;
// The metric tail of a reference column — the fallback for a save with no LAYOUT_JSON.
const REF_SUFFIX_RE = /^(.*?) ((?:Stk Q|Stk V|Sale Q|Sale V|GM V) \(avg\)|GM V%|Ref GM V%|Fix|Rev Area|Fix Cont%|Sale Cont%|GP PSF|St Flr GP PSF|Flr GP PSF ACH%|Initial Algo \(AutoFix\)|Algo\(FIN\) \(AutoFix\)|AutoFix Cont%)$/;

/** 'OCT-26', 'oct-26_NEW' -> { month: 'OCT-26', monthId: 202610 }; anything else -> null. */
function normMonth(pm) {
  const m = /^([A-Z]{3})-(\d{2})/.exec(String(pm || '').trim().toUpperCase());
  const i = m ? MON3.indexOf(m[1]) : -1;
  if (i < 0) return null;
  return { month: `${m[1]}-${m[2]}`, monthId: (2000 + Number(m[2])) * 100 + i + 1 };
}

const jparse = (raw) => {
  if (!raw) return null;
  try { return typeof raw === 'string' ? JSON.parse(raw) : raw; } catch (_) { return null; }
};

/** Snowflake type for an INFORMATION_SCHEMA.COLUMNS row. */
function typeOf(c) {
  const t = String(c.DATA_TYPE || '').toUpperCase();
  if (t === 'TEXT') return c.CHARACTER_MAXIMUM_LENGTH ? `VARCHAR(${c.CHARACTER_MAXIMUM_LENGTH})` : 'VARCHAR';
  if (t === 'NUMBER') return `NUMBER(${c.NUMERIC_PRECISION ?? 38},${c.NUMERIC_SCALE ?? 0})`;
  return t || 'VARCHAR';
}

/** Source column -> live column for one save, plus the REF labels and the live layout.
 *  `cols` are the save table's column names in order; `layout` its LAYOUT_JSON bands. */
function mapColumns(cols, layout) {
  const map = new Map();          // source name -> live name
  const labels = [];              // REF_n_LABEL values, index n-1
  const metaUp = new Set(META.map(c => c.toUpperCase()));
  const bands = Array.isArray(layout) ? layout : null;

  if (bands) {
    for (const b of bands) {
      const r = /^REF-(\d+)\s+(.*)$/i.exec(String(b.band || '').trim());
      if (!r) continue;
      const n = Number(r[1]);
      const label = r[2].trim();
      labels[n - 1] = label;
      for (const c of (b.cols || [])) {
        const s = String(c);
        const tail = s.startsWith(label) ? s.slice(label.length).trim() : s;
        map.set(s, `REF-${n} ${tail}`);
      }
    }
  } else {
    // No layout: month-named columns grouped by their prefix, in order of appearance.
    const order = [];
    for (const c of cols) {
      if (!MON_RE.test(c)) continue;
      const m = REF_SUFFIX_RE.exec(c);
      if (!m) continue;
      let n = order.indexOf(m[1]);
      if (n < 0) { order.push(m[1]); n = order.length - 1; }
      labels[n] = m[1];
      map.set(c, `REF-${n + 1} ${m[2]}`);
    }
  }
  for (const c of cols) if (!map.has(c)) map.set(c, c);
  // A plan column can never overwrite a meta column.
  for (const [s, d] of map) if (metaUp.has(d.toUpperCase())) map.delete(s);

  const liveLayout = bands
    ? [...bands.map(b => ({ band: b.band, cols: (b.cols || []).map(c => map.get(String(c))).filter(Boolean) })), LIVE_BAND]
    : null;
  return { map, labels, liveLayout };
}

/** Make sure GLD_SP_LIVE has every column in `want` ([{name, type}]). DDL — outside any transaction. */
async function ensureLiveColumns(want) {
  const have = new Set((await sf.columnsOf(sf.SCHEMA.GOLD, LIVE_BARE)).map(c => String(c.COLUMN_NAME).toUpperCase()));
  for (const { name, type } of want) {
    if (have.has(name.toUpperCase())) continue;
    await sf.query(`ALTER TABLE ${LIVE} ADD COLUMN IF NOT EXISTS ${sf.q(name)} ${type}`);
    have.add(name.toUpperCase());
  }
}

/** Replace `month`'s rows in the live table with save `save`'s rows. */
async function copySave(month, save) {
  const nm = normMonth(month);
  const srcCols = await sf.columnsOf(sf.SCHEMA.GOLD, save.TABLE_NAME);
  if (!srcCols.length) throw new Error(`save ${save.ID}: table ${save.TABLE_NAME} has no columns`);
  const names = srcCols.map(c => String(c.COLUMN_NAME));
  const { map, labels } = mapColumns(names, jparse(save.LAYOUT_JSON));

  const pairs = srcCols.filter(c => map.has(String(c.COLUMN_NAME)))
    .map(c => ({ src: String(c.COLUMN_NAME), dst: map.get(String(c.COLUMN_NAME)), type: typeOf(c) }));
  await ensureLiveColumns([
    ...labels.map((_, i) => ({ name: `REF_${i + 1}_LABEL`, type: 'VARCHAR(200)' })),
    ...pairs.map(p => ({ name: p.dst, type: p.type })),
  ]);

  const labelCols = labels.map((_, i) => `REF_${i + 1}_LABEL`);
  const binds = { m: nm.month, mid: nm.monthId, sid: Number(save.ID), src: save.TABLE_NAME };
  labels.forEach((l, i) => { binds[`l${i}`] = l ?? null; });
  const insertCols = [...META, ...labelCols, ...pairs.map(p => p.dst)].map(sf.q).join(', ');
  const selectCols = [
    '@m', '@mid', '@sid', '@src', 'l.PLAN_MONTH', `l.WF`, 'l.REVIEWED_BY', 'l.REVIEWED_AT',
    'CURRENT_TIMESTAMP()::TIMESTAMP_NTZ',
    ...labels.map((_, i) => `@l${i}`),
    ...pairs.map(p => `t.${sf.q(p.src)}`),
  ].join(', ');

  await sf.transaction(async (x) => {
    await x(`DELETE FROM ${LIVE} WHERE PLAN_MONTH = @m`, { m: nm.month });
    await x(`
      INSERT INTO ${LIVE} (${insertCols})
      SELECT ${selectCols}
        FROM ${sf.SCHEMA.GOLD}.${sf.q(save.TABLE_NAME)} t
       CROSS JOIN (SELECT PLAN_MONTH, ${WITH_FLOOR_SQL} AS WF,
                          NVL(REVIEWED_BY, SAVED_BY) AS REVIEWED_BY,
                          COALESCE(REVIEWED_AT, SAVED_AT)::TIMESTAMP_NTZ AS REVIEWED_AT
                     FROM ${SAVE_LOG} WHERE ID = @sid) l`, binds);
  });
  console.log(`[sp-live] ${nm.month} <- save ${save.ID} (${save.TABLE_NAME}), ${pairs.length} cols`);
}

/** Accepted saves for a month-year, newest accept first, with a live table behind them. */
async function candidates(month) {
  const rows = await sf.query(`
    SELECT ID, PLAN_MONTH, TABLE_NAME, LAYOUT_JSON
      FROM ${SAVE_LOG}
     WHERE NVL(STATUS, 'ACCEPTED') = 'ACCEPTED' AND TABLE_NAME IS NOT NULL
       AND UPPER(TRIM(PLAN_MONTH)) LIKE @p
     ORDER BY COALESCE(REVIEWED_AT, SAVED_AT) DESC, ID DESC`, { p: `${month}%` });
  return rows.filter(r => normMonth(r.PLAN_MONTH)?.month === month
                       && SP_TABLE_RE.test(String(r.TABLE_NAME).toUpperCase()));
}

/** Bring one month in line with the rule. `force` re-copies even when the save is unchanged
 *  (an accept of the save that is already live). Returns what happened. */
async function refreshMonth(planMonth, { force = false } = {}) {
  const nm = normMonth(planMonth);
  if (!nm) return { month: planMonth, action: 'skipped', reason: 'not a MON-YY plan month' };
  const cur = Number(await sf.scalar(`SELECT MAX(SAVE_ID) FROM ${LIVE} WHERE PLAN_MONTH = @m`, { m: nm.month })) || null;
  for (const save of await candidates(nm.month)) {
    if (!(await sf.tableExists(sf.SCHEMA.GOLD, save.TABLE_NAME))) continue;
    if (!force && cur === Number(save.ID)) return { month: nm.month, action: 'unchanged', save_id: cur };
    await copySave(nm.month, save);
    return { month: nm.month, action: cur ? 'replaced' : 'added', save_id: Number(save.ID), previous: cur };
  }
  if (cur) {
    await sf.query(`DELETE FROM ${LIVE} WHERE PLAN_MONTH = @m`, { m: nm.month });
    console.log(`[sp-live] ${nm.month} removed (no accepted save left)`);
    return { month: nm.month, action: 'removed', previous: cur };
  }
  return { month: nm.month, action: 'none' };
}

/** As refreshMonth, but never throws — the review routes have already committed the status. */
async function refreshQuietly(planMonth, opts) {
  try { return await refreshMonth(planMonth, opts); } catch (err) {
    console.error(`[sp-live] refresh ${planMonth} failed: ${err.message}`);
    return null;
  }
}

/** Every month that is live or has an accepted save. The backfill, and the page's Sync. */
async function syncAll({ force = false } = {}) {
  const [saved, live] = await Promise.all([
    sf.query(`SELECT DISTINCT PLAN_MONTH FROM ${SAVE_LOG} WHERE NVL(STATUS, 'ACCEPTED') = 'ACCEPTED' AND PLAN_MONTH IS NOT NULL`),
    sf.query(`SELECT DISTINCT PLAN_MONTH FROM ${LIVE}`),
  ]);
  const months = [...new Set([...saved, ...live].map(r => normMonth(r.PLAN_MONTH)?.month).filter(Boolean))];
  const out = [];
  for (const m of months) out.push(await refreshMonth(m, { force }));
  return out;
}

/** The live months, one row each, for the page's month strip. */
async function liveMonths() {
  return sf.query(`
    SELECT PLAN_MONTH, MONTH_ID, MAX(SAVE_ID) AS SAVE_ID, MAX(SOURCE_TABLE) AS SOURCE_TABLE,
           MAX(SOURCE_PLAN_MONTH) AS SOURCE_PLAN_MONTH, BOOLAND_AGG(WITH_FLOOR) AS WITH_FLOOR,
           MAX(APPROVED_BY) AS APPROVED_BY, TO_CHAR(MAX(APPROVED_AT), 'YYYY-MM-DD HH24:MI:SS') AS APPROVED_AT,
           TO_CHAR(MAX(LIVE_AT), 'YYYY-MM-DD HH24:MI:SS') AS LIVE_AT, COUNT(*) AS ROW_COUNT
      FROM ${LIVE}
     GROUP BY PLAN_MONTH, MONTH_ID
     ORDER BY MONTH_ID`);
}

/** The banded layout of a live month: its source save's layout, REF columns renamed. */
async function liveLayout(month) {
  const r = await sf.queryOne(`
    SELECT l.LAYOUT_JSON
      FROM (SELECT MAX(SAVE_ID) AS SID FROM ${LIVE} WHERE PLAN_MONTH = @m) v
      JOIN ${SAVE_LOG} l ON l.ID = v.SID`, { m: month });
  const layout = jparse(r?.LAYOUT_JSON);
  if (!layout) return null;
  const cols = layout.flatMap(b => b.cols || []).map(String);
  return mapColumns(cols, layout).liveLayout;
}

module.exports = {
  LIVE, LIVE_BARE, normMonth, mapColumns, refreshMonth, refreshQuietly, syncAll, liveMonths, liveLayout,
};
