'use strict';
/* ============================================================================
   akash/purchasePlanDump.js — the WEEKLY PURCHASE PLAN, written to a folder
   ----------------------------------------------------------------------------
   The cron'd twin of the Purchase Plan page's own Export CSV / Template buttons
   (routes/akash/purchasePlan.js: GET /export-csv and GET /export-formatted). Same
   table, same two orderings, same sheet — the only difference is that the bytes
   land on a share instead of in a browser download.

   IT DUMPS, IT DOES NOT COMPUTE. AKS_GOLD.PURCHASE_PLAN is written by the ml-engine
   (POST /aks/compute/purchase-plan, driven by "Execute Purchase Plan Generation"), and
   nothing here runs it: a scheduled dump that silently recomputed the plan would move a
   15-minute Transfer-In-dependent job onto a nightly cron nobody asked for. A week with
   no rows is therefore reported as "no rows", not generated on the spot.

   WHY THIS FILE AND NOT routes/saleplan.js. Every other dump runner lives there because
   every other dump reads DataV2/ml-engine through _misPost. This one reads AKS_GOLD
   directly through ../../db/snowflake, which is the AKASH module's own adapter — so the
   AKS-shaped half (the week calendar, the scope SQL, the template's row sidecar) stays
   in the AKS folder. saleplan.js keeps only the starter, because it owns the job
   registry, the concurrency slot, the stall watchdog and the dated output folder, and
   those must stay shared: a Purchase Plan dump has to queue behind a D-Report exactly
   like every other one.

   THE PERIOD AXIS IS SELECTABLE, and both halves exist for a reason:

     rolling  the current fiscal week plus N ahead, resolved from the week calendar ON
              EVERY FIRING. This is what a weekly cron wants — a schedule created in
              week 23 keeps meaning "this week" in week 24.
     fixed    an explicit FY + week list, exactly like the report dumps. This is what a
              one-off or a back-fill wants, and it is honest about being frozen.

   The rolling side walks the calendar by WK_ST_DT rather than doing arithmetic on the
   week number, because FY_WEEK restarts at 1 every fiscal year (db-scripts/281): week
   52 + 2 is week 1 and 2 of the NEXT FY, not weeks 53 and 54, and `WEEK_SEQ` in
   V_AKS_TRF_WEEK_CALENDAR is a copy of the week number, not a running sequence, so it
   cannot be added to either. Ordering by the start date crosses the year boundary for
   free and returns each week with the FY it belongs to.
   ========================================================================== */

const fs = require('fs');
const path = require('path');
const sf = require('../../db/snowflake');

const SLV = sf.SCHEMA.SILVER;
const GLD = sf.SCHEMA.GOLD;
const PP = `${GLD}.PURCHASE_PLAN`;
/* The STORE calendar view, not the standalone SLV_TRF_WEEK_CALENDAR — the same source
   GET /aks-trfin/weeks and the compute engine read (db-scripts/281). */
const CAL = `${SLV}.V_AKS_TRF_WEEK_CALENDAR`;

/* IST, never CURRENT_DATE. The Snowflake session timezone is America/Los_Angeles, so
   CURRENT_DATE is a day behind IST until 12:30 IST — and a dump scheduled for 06:00 IST
   runs squarely inside that window, which would silently resolve "the current week" to
   the previous one for one week in seven (every Monday morning). */
const IST_TODAY = "CONVERT_TIMEZONE('Asia/Kolkata', CURRENT_TIMESTAMP())::DATE";

/* The columns a purchase-plan dump may split (and filter) on. PURCHASE_PLAN's grain is
   RDC × MAJ_CAT × WEEK, and the week is already the period axis, so these two ARE the
   split vocabulary — the same two the page's Filter Output row offers. They double as
   the filter vocabulary because a split IS a filter re-run per value. */
const PP_SPLIT_COLS = ['RDC_CD', 'MAJ_CAT'];
const PP_FORMATS = ['csv', 'template'];
/* How far ahead a rolling schedule may reach. 12 is a quarter — beyond that the plan is
   being dumped for weeks the Transfer In plan has not been run for, which produces files
   full of zeroes rather than an error. */
const MAX_AHEAD = 12;
/* Excel's hard row limit. The template pourer builds the whole workbook in memory (as
   the page's own formatted export does), so this is both a memory guard and the truth:
   past this the sheet cannot hold the rows at all. The whole table is ~27.6k rows today,
   so this is a fuse, not a limit anyone will meet. */
const XLSX_MAX_ROWS = 1048575;

/* Identical to the cell() in purchasePlan.js's /export-csv, deliberately: the scheduled
   file and the downloaded one must be byte-identical, and dates in particular differ
   between "2026-09-05" and an ISO timestamp depending on who formats them.
   A blank TEXT cell is written 'NA' (= ISNULL(col,'NA')), as in every other report file; a
   numeric blank stays empty so the template's OTB / formula columns keep computing. */
function textColsOf(cols) {
  return new Set((cols || []).filter(c => /^(text|varchar|string)$/i.test(String(c.type || '')))
    .map(c => c.name));
}
function csvCell(v, isText = false) {
  if (v === null || v === undefined) return isText ? 'NA' : '';
  if (typeof v === 'string' && v.trim() === '') return 'NA';
  if (v instanceof Date) {
    return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
  }
  const s = String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** A week list as a filename tag: "WK23" for one, "WK23-27" for a span. */
function weekTag(weeks) {
  const ws = [...new Set(weeks.map(Number))].sort((a, b) => a - b);
  if (!ws.length) return 'WK';
  return ws.length === 1 ? `WK${ws[0]}` : `WK${ws[0]}-${ws[ws.length - 1]}`;
}

/**
 * The (FY, week) pairs this run covers.
 *
 * Rolling asks the calendar; fixed is taken as given. Neither is checked against
 * PURCHASE_PLAN — a week the plan has not been generated for is reported per file as
 * "no rows", which names the week, where a check here could only say the range was
 * partly empty.
 */
async function resolveWeeks({ weekRule, fy, weeks, ahead }) {
  if (weekRule === 'fixed') {
    const _fy = parseInt(fy, 10);
    const ws = [...new Set((weeks || []).map(w => parseInt(w, 10)).filter(Number.isFinite))]
      .sort((a, b) => a - b);
    if (!Number.isFinite(_fy)) throw new Error('Financial year is required for a fixed week list');
    if (!ws.length) throw new Error('Pick at least one week');
    return ws.map(wk => ({ fy: _fy, wk }));
  }

  const n = Math.max(0, Math.min(parseInt(ahead, 10) || 0, MAX_AHEAD)) + 1;
  // LIMIT takes the clamped integer inline: Snowflake accepts a bind there, but the value
  // has already been forced into 1..13 above, so interpolating it keeps the plan cacheable
  // and cannot carry anything but a small number.
  const rows = await sf.query(
    `SELECT FY_YEAR, FY_WEEK
       FROM ${CAL}
      WHERE WK_ST_DT >= (SELECT MAX(WK_ST_DT) FROM ${CAL} WHERE WK_ST_DT <= ${IST_TODAY})
      ORDER BY WK_ST_DT
      LIMIT ${n}`);
  if (!rows.length) {
    throw new Error(
      `the week calendar (${CAL}) has no week covering today in IST, so "current week" cannot be `
      + 'resolved — upload the store calendar for the current fiscal year, or switch this schedule '
      + 'to a fixed week list');
  }
  return rows.map(r => ({ fy: Number(r.FY_YEAR), wk: Number(r.FY_WEEK) }));
}

/**
 * One output group = one file's period scope.
 *
 * Split ON: a group per week. Split OFF: a group per FISCAL YEAR, not one group for
 * everything — a rolling range that crosses 31 March holds two fiscal years, and one file
 * named for a single FY holding both would be mislabelled. Two files, each honestly named,
 * is the only correct answer.
 */
function groupWeeks(pairs, weekSplit) {
  if (weekSplit) return pairs.map(p => ({ fy: p.fy, weeks: [p.wk] }));
  const byFy = new Map();
  for (const p of pairs) {
    if (!byFy.has(p.fy)) byFy.set(p.fy, []);
    byFy.get(p.fy).push(p.wk);
  }
  return [...byFy.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([fy, weeks]) => ({ fy, weeks: [...new Set(weeks)].sort((a, b) => a - b) }));
}

/** WHERE + binds for one group, narrowed by the schedule's filters and (optionally) a split combo. */
function scopeOf({ fy, weeks }, colFilters, combo) {
  const conds = ['FY_YEAR = @fy'];
  const binds = { fy };
  weeks.forEach((w, i) => { binds[`w${i}`] = w; });
  conds.push(`FY_WEEK IN (${weeks.map((_, i) => `@w${i}`).join(', ')})`);
  for (const col of PP_SPLIT_COLS) {
    // A split value WINS over the schedule's filter on the same column: the combos were
    // themselves read through that filter, so the two can never disagree — but stating the
    // precedence keeps a future third source of values from quietly ANDing into nothing.
    const vals = (combo && combo[col] !== undefined) ? [combo[col]] : (colFilters || {})[col];
    if (!vals || !vals.length) continue;
    vals.forEach((v, i) => { binds[`f_${col}_${i}`] = String(v); });
    conds.push(`${col} IN (${vals.map((_, i) => `@f_${col}_${i}`).join(', ')})`);
  }
  return { where: `WHERE ${conds.join(' AND ')}`, binds };
}

/**
 * The split combinations that actually OCCUR in this group's scope.
 *
 * Crossing the two RDCs with 383 categories blindly would order 766 files where the plan
 * holds a few hundred — the rest empty. Same reasoning as the Bin Wise dump's `values`
 * probe, and the same cost: one small DISTINCT per group.
 */
async function combosOf(group, colFilters, levels) {
  if (!levels.length) return [null];
  const { where, binds } = scopeOf(group, colFilters, null);
  const cols = levels.join(', ');
  const rows = await sf.query(
    `SELECT DISTINCT ${cols} FROM ${PP} ${where} ORDER BY ${cols}`, binds);
  return rows.map(r => {
    const c = {};
    for (const l of levels) c[l] = r[l];
    return c;
  });
}

/** Streams the scope into a CSV file. Returns the row count; writes nothing when it is 0. */
async function writeCsvFile(sqlText, binds, outPath) {
  const out = fs.createWriteStream(outPath);
  let headers = null;
  let text = new Set();
  let rows = 0;
  // write() returning false means the OS buffer is full; handing the drain promise back to
  // sf.stream pauses the result set, which is what keeps a wide table off the heap.
  const push = (line) => (out.write(line) ? null : new Promise(r => out.once('drain', r)));
  try {
    await sf.stream(sqlText, binds, (row) => {
      let first = null;
      if (!headers) {
        headers = Object.keys(row);
        first = push(headers.join(',') + '\r\n');
      }
      rows++;
      const line = headers.map(h => csvCell(row[h], text.has(h))).join(',') + '\r\n';
      return first ? Promise.resolve(first).then(() => push(line)) : push(line);
    }, { onColumns: (c) => { text = textColsOf(c); } });
  } finally {
    await new Promise((res, rej) => out.end(err => (err ? rej(err) : res())));
  }
  return rows;
}

/**
 * Pours the scope into the client's RDC-WISE-MJ-WK-PR-PO-REPORT sheet.
 *
 * ORDERED BY RDC_CD, MAJ_CAT, then week — NOT the CSV's order, and the difference is
 * load-bearing rather than cosmetic. Column AB (OTB) is a running balance that reads the
 * row above it and is guarded by the (RDC, MAJ_CAT) key matching, so rows arriving in any
 * other order leave that column silently wrong. /export-formatted orders exactly this way
 * for the same reason.
 */
async function writeTemplateFile(where, binds, fy, outPath) {
  const { buildTemplateWorkbook } = require('../../utils/dReportClusterTemplate');
  const { tplRows } = require('./purchasePlan');

  const lines = [];
  let headers = null;
  let text = new Set();
  await sf.stream(
    `SELECT * FROM ${PP} ${where} ORDER BY RDC_CD, MAJ_CAT, FY_YEAR, FY_WEEK`, binds,
    (row) => {
      if (!headers) { headers = Object.keys(row); lines.push(headers.join(',')); }
      if (lines.length > XLSX_MAX_ROWS) {
        throw new Error(`more than ${XLSX_MAX_ROWS.toLocaleString('en-IN')} rows — too many for one `
          + 'sheet; turn Week-wise split on, or split by RDC / Category');
      }
      lines.push(headers.map(h => csvCell(row[h], text.has(h))).join(','));
    }, { onColumns: (c) => { text = textColsOf(c); } });
  if (!headers) return 0;

  const { nameRow, dataRow } = tplRows();
  /* dateCell A1: the sheet titles itself from a Date there. Left alone every file would
     announce itself as the day the template was authored. */
  const buf = await buildTemplateWorkbook(lines.join('\n'), String(fy || ''), 'wk_purchase',
    { nameRow, patternRow: dataRow, dateCell: 'A1' });
  fs.writeFileSync(outPath, Buffer.from(buf));
  return lines.length - 1;
}

/**
 * Run one dump. `job` is saleplan.js's own registry entry — this function only moves it
 * along (status / total / files / current / errors), so status, Stop and the stall
 * watchdog need no knowledge of this kind.
 *
 * `helpers` are saleplan.js's shared file-system pieces: dateStamp() for the dated
 * subfolder, ensureOutDir() for the UNC access-denied explanation, safe() for turning a
 * category name into something a filename can hold.
 */
async function run(job, opts, helpers) {
  const { base, weekRule, fy, weeks, ahead, formats, weekSplit, levels, colFilters } = opts;
  const { dateStamp, ensureOutDir, safe } = helpers;

  job.status = 'running';
  job.current = 'resolving weeks';

  const outDir = path.join(base, dateStamp());
  ensureOutDir(outDir);

  const pairs = await resolveWeeks({ weekRule, fy, weeks, ahead });
  const groups = groupWeeks(pairs, weekSplit);

  /* Every (group × combo) pair is resolved BEFORE anything is written, so job.total is a
     real denominator from the first file rather than a number that grows while the run is
     watched — the progress bar in the scheduler reads (files / total). */
  const work = [];
  for (const g of groups) {
    if (job.cancel) break;
    job.current = `scanning ${g.fy} ${weekTag(g.weeks)}`;
    const combos = await combosOf(g, colFilters, levels);
    if (!combos.length) {
      job.errors.push(`${g.fy} ${weekTag(g.weeks)}: no ${levels.join(' + ')} values — nothing written`);
      continue;
    }
    for (const combo of combos) work.push({ g, combo });
  }
  job.total = Math.max(1, work.length * formats.length);

  for (const { g, combo } of work) {
    if (job.cancel) break;
    const { where, binds } = scopeOf(g, colFilters, combo);
    const suffix = combo
      ? '__' + levels.map(l => `${l}_${safe(combo[l])}`).join('__')
      : '';
    const label = `${g.fy} ${weekTag(g.weeks)}${combo ? ` · ${levels.map(l => combo[l]).join(' / ')}` : ''}`;

    for (const format of formats) {
      if (job.cancel) break;
      job.current = `${label} (${format})`;
      // job.fileName: the Dump Scheduler's per-schedule file name (dumps.setFileName in saleplan.js).
      // csv and template differ by extension, so one name serves both formats.
      const head = job.fileName
        || (format === 'template' ? 'RDC-WISE-MJ-WK-PR-PO-REPORT' : 'PURCHASE_PLAN');
      const stem = `${head}_${g.fy}_${weekTag(g.weeks)}${suffix}`;
      const outPath = path.join(outDir, `${stem}.${format === 'template' ? 'xlsx' : 'csv'}`);
      // Staged then renamed INSIDE the same directory: a reader watching the share must
      // never see a half-written file, and a cross-device rename would fail with EXDEV.
      const tmpPath = `${outPath}.part`;
      try {
        const rows = format === 'template'
          ? await writeTemplateFile(where, binds, g.fy, tmpPath)
          : await writeCsvFile(
            `SELECT * FROM ${PP} ${where} ORDER BY FY_YEAR, FY_WEEK, RDC_CD, MAJ_CAT`,
            binds, tmpPath);
        if (job.cancel || !rows) {
          try { fs.unlinkSync(tmpPath); } catch (_) { /* nothing to clean */ }
          if (!rows && !job.cancel) {
            job.errors.push(`${label}: no rows in PURCHASE_PLAN — generate this week first`);
          }
          continue;
        }
        fs.renameSync(tmpPath, outPath);
        job.files++;
      } catch (e) {
        try { fs.unlinkSync(tmpPath); } catch (_) { /* nothing to clean */ }
        // One bad file must not abandon the rest; the run ends with the failures listed.
        job.errors.push(`${label} (${format}): ${e.message}`.slice(0, 300));
      }
    }
  }

  if (job.cancel) {
    job.status = 'failed';
    job.error = `Stopped by user — ${job.files} file(s) written`;
    return;
  }
  job.status = job.files ? 'done' : 'failed';
  if (!job.files) job.error = job.errors[0] || 'No files written';
  job.current = '';
}

module.exports = { run, PP_SPLIT_COLS, PP_FORMATS, MAX_AHEAD, csvCell, textColsOf };
