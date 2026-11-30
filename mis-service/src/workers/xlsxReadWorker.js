'use strict';
/**
 * Worker thread for the large multi-sheet contribution UPLOAD (seg_cont%.xlsb, …).
 *
 * Runs the whole parse + DB write off the main event loop so login and other requests stay
 * responsive during a big upload. Only small progress messages cross the thread boundary.
 *
 * Two paths:
 *   • store-level (storeWide)  — parse DIRECTLY into WIDE rows (one per ST_CD×MAJ_CAT×SUB_VALUE,
 *                                12 month slots) and bulk-insert into MTF_ST_CONT_<LVL>_W. Never
 *                                builds the millions-of-rows long intermediate. Reports rows/total.
 *                                An .xlsx STREAMS (see below); .xlsb still goes through XLSX.read.
 *   • RDC-level (long)         — parse to long rows, upsert one month at a time.
 *
 * WHY AN .xlsx DOES NOT GO THROUGH XLSX.read ANY MORE. SheetJS materialises a worksheet's
 * XML as ONE STRING. The real ST-MAJ-SEG CONT% extract has an xl/worksheets/sheet1.xml of
 * 607,963,159 bytes — past Node's ~512 MB maximum string length — and XLSX.read does not
 * throw for that: it hands back a sheet with no cells, which surfaced in the browser as
 * "No contribution rows found" on a file that was entirely valid. utils/xlsxToCsv.js walks
 * the sheet XML as a stream, one worksheet at a time, and never builds that string. The
 * Snowflake twin (routes/akash/transferInMonth.js) already read these files this way.
 *
 * messages to parent: { type:'progress', patch } | { type:'error', error } | { type:'done', result }
 */
const { workerData, parentPort } = require('worker_threads');
const fs = require('fs');
const os = require('os');
const path = require('path');
const XLSX = require('xlsx');
const { getPool } = require('../db/connection');
const { parseSegContLong, parseSegContWideSheet, parseSegContWideCsv } = require('../utils/segContParser');
const { xlsxWorksheets, xlsxToCsvStream } = require('../utils/xlsxToCsv');
const { createContValidator, validationSummary } = require('../utils/contValidation');
const { longUpsert } = require('../utils/longUpsert');
const { insertWideRows } = require('../utils/wideContUpsert');

const post = (type, payload) => parentPort.postMessage({ type, ...payload });

(async () => {
  const { buffer, subValueAliases, primaryKey, keyCols, longCfg, mode, dbTable, multiSheet, storeWide, ext } = workerData;
  try {
    // Node structured-clones a Buffer's bytes into workerData; normalise back to a Buffer.
    const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);

    /* ── Streaming .xlsx → wide rows ───────────────────────────────────────
       Taken before XLSX.read is reached, because for the big extracts XLSX.read
       is the failure (see the file header). Every worksheet streams to its own
       CSV and they fold into ONE map, so a multi-sheet workbook still loads as
       one set of rows — the gender-split files depend on that. The anchor is
       threaded through `first` exactly as the multi-sheet worksheet loop does. */
    if (storeWide && ext === 'xlsx') {
      const tmpBase = path.join(os.tmpdir(), `segcont_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`);
      const xlsxPath = `${tmpBase}.xlsx`;
      const csvPaths = [];
      const kc  = longCfg.keyCols;
      const ac  = longCfg.attrCols || [];
      const map = new Map();
      /* Validation runs DURING the parse and blocks the write. A contribution file
         that repeats a key or whose shares do not reach 1.00 loaded silently before
         this, and the plan read it as fact — see utils/contValidation.js. The CSVs
         are written with rowNumbers so every complaint can name a cell. */
      const V = createContValidator({ keyCols: kc, subLabel: longCfg.subLabel || 'sub-value' });
      let first = null, rowsScanned = 0, dropped = 0, monthCount = 0;
      try {
        await fs.promises.writeFile(xlsxPath, buf);
        const sheets = await xlsxWorksheets(xlsxPath);
        const sTotal = multiSheet ? sheets.length : 1;
        post('progress', { patch: { parseSubStage: `Streaming ${sTotal} sheet${sTotal === 1 ? '' : 's'}…`, sheetsTotal: sTotal } });
        for (let i = 0; i < sTotal; i++) {
          const label = sTotal > 1 ? `Streaming sheet ${i + 1}/${sTotal} (${sheets[i].name})…` : 'Streaming sheet…';
          post('progress', { patch: { stage: 'parsing', wide: true, parseSubStage: label, sheetsDone: i } });
          const csvPath = `${tmpBase}_${i}.csv`;
          await xlsxToCsvStream(xlsxPath, csvPath, { sheetPath: sheets[i].path, rowNumbers: true });
          csvPaths.push(csvPath);
          const scannedBefore = rowsScanned;
          const res = await parseSegContWideCsv(csvPath, subValueAliases, {
            primaryKey, keyCols: kc, map, first, validator: V, sheetName: sheets[i].name,
            onProgress: (rd, keys) => post('progress', { patch: {
              parseSubStage: `${label} ${(scannedBefore + rd).toLocaleString()} rows`,
              scannedRows: scannedBefore + rd, totalRows: keys,
            } }),
          });
          first = first || res.first;
          rowsScanned += res.rowsScanned;
          dropped     += res.dropped;
          monthCount   = Math.max(monthCount, res.monthCount);
          post('progress', { patch: { scannedRows: rowsScanned, totalRows: map.size, sheetsDone: i + 1 } });
        }
      } finally {
        for (const f of [xlsxPath, ...csvPaths]) {
          try { await fs.promises.unlink(f); } catch (_) { /* best effort */ }
        }
      }
      if (!map.size) {
        const keyLabel = primaryKey === 'ST_CD' ? 'ST_CD' : 'RDC_CD';
        post('error', { error: `No contribution rows found. Expected ${keyLabel}, MAJ_CAT/MAJCAT, a sub-value column (e.g. SEG / MVGR / SZ / VND) and 12 dated month columns (e.g. 1-JUN-26 … 31-MAY-27).` });
        return;
      }
      const wideRows = [...map.values()];

      /* The 100% check runs on the COLLAPSED rows — what would actually be stored —
         and is the last thing before the write, so a file that fails it leaves the
         table exactly as it was. */
      post('progress', { patch: { stage: 'parsing', parseSubStage: 'Validating contributions…' } });
      const groups = V.finishGroups(wideRows);
      const report = V.report({ sheets: csvPaths.length, months: monthCount, ...groups });
      if (!report.ok) {
        post('error', { error: validationSummary(report), validation: report });
        return;
      }

      const stores = new Set(wideRows.map(r => r[kc[0]])).size;
      const pool = await getPool();
      post('progress', { patch: { stage: 'inserting', wide: true, parseSubStage: null, totalRows: wideRows.length, insertedRows: 0 } });
      const { inserted } = await insertWideRows(pool, longCfg.baseTable, wideRows, first, mode,
        (ins, tot) => post('progress', { patch: { stage: 'inserting', wide: true, insertedRows: ins, totalRows: tot } }),
        { keyCols: kc, attrCols: ac });
      if (dropped) console.warn(`[wide] ${dropped} cell(s) outside the 12-month window were skipped for ${dbTable}`);
      post('done', { result: { ok: true, inserted, rows: inserted, table: dbTable, mode, stores, months: monthCount, validation: report } });
      return;
    }

    post('progress', { patch: { stage: 'parsing', wide: !!storeWide, parseSubStage: 'Reading workbook into memory…', scannedRows: 0, totalRows: 0 } });
    // dense:true → SheetJS stores each sheet as a 2-D array (faster + lighter for big matrices).
    const wb = XLSX.read(buf, { type: 'buffer', cellDates: true, dense: true });

    const sheetNames  = multiSheet ? wb.SheetNames : [wb.SheetNames[0]];
    const sheetsTotal = sheetNames.length;
    post('progress', { patch: { parseSubStage: `Workbook loaded — parsing ${sheetsTotal} sheet${sheetsTotal === 1 ? '' : 's'}…`, sheetsTotal } });

    // ── Store-level: parse straight to WIDE rows, then bulk-insert reporting rows/total ──
    if (storeWide) {
      const keyCols  = longCfg.keyCols;
      const attrCols = longCfg.attrCols || [];
      const map = new Map();
      // Same validator, same rules, same refusal as the streaming path above — an
      // .xlsb must not be the way a file with 400% contributions gets in.
      const V = createContValidator({ keyCols, subLabel: longCfg.subLabel || 'sub-value' });
      let first = null, rowsScanned = 0, dropped = 0, monthCount = 0;
      for (let s = 0; s < sheetNames.length; s++) {
        const sn = sheetNames[s];
        const sheet = wb.Sheets[sn];
        if (!sheet) continue;
        const label = multiSheet ? `Parsing sheet ${s + 1}/${sheetsTotal} (${sn})…` : 'Parsing rows…';
        post('progress', { patch: { stage: 'parsing', wide: true, parseSubStage: label, sheetsDone: s } });
        const res = parseSegContWideSheet(sheet, subValueAliases, {
          primaryKey, keyCols, map, first, validator: V, sheetName: sn,
          onProgress: (rd, keys) => post('progress', { patch: {
            parseSubStage: `${label} ${(rowsScanned + rd).toLocaleString()} rows`,
            scannedRows: rowsScanned + rd, totalRows: keys,
          } }),
        });
        first = first || res.first;
        rowsScanned += res.rowsScanned;
        dropped     += res.dropped;
        monthCount   = Math.max(monthCount, res.monthCount);
        post('progress', { patch: { scannedRows: rowsScanned, totalRows: map.size, sheetsDone: s + 1 } });
        delete wb.Sheets[sn]; // free each sheet's cells as we go — bounds peak memory
      }

      if (!map.size) {
        const keyLabel = primaryKey === 'ST_CD' ? 'ST_CD' : 'RDC_CD';
        post('error', { error: `No contribution rows found. Expected ${keyLabel}, MAJ_CAT/MAJCAT, a sub-value column (e.g. SEG / MVGR / SZ / VND) and 12 dated month columns (e.g. 1-JUN-26 … 31-MAY-27).` });
        return;
      }
      const wideRows = [...map.values()];

      post('progress', { patch: { stage: 'parsing', parseSubStage: 'Validating contributions…' } });
      const groups = V.finishGroups(wideRows);
      const report = V.report({ sheets: sheetNames.length, months: monthCount, ...groups });
      if (!report.ok) {
        post('error', { error: validationSummary(report), validation: report });
        return;
      }

      const stores = new Set(wideRows.map(r => r[keyCols[0]])).size;
      const pool = await getPool();
      post('progress', { patch: { stage: 'inserting', wide: true, parseSubStage: null, totalRows: wideRows.length, insertedRows: 0 } });
      const { inserted } = await insertWideRows(pool, longCfg.baseTable, wideRows, first, mode,
        (ins, tot) => post('progress', { patch: { stage: 'inserting', wide: true, insertedRows: ins, totalRows: tot } }),
        { keyCols, attrCols });
      if (dropped) console.warn(`[wide] ${dropped} cell(s) outside the 12-month window were skipped for ${dbTable}`);
      post('done', { result: { ok: true, inserted, rows: inserted, table: dbTable, mode, stores, months: monthCount, validation: report } });
      return;
    }

    // ── RDC-level (long) path ──
    const records = [];
    let rowsScanned = 0;
    for (let s = 0; s < sheetNames.length; s++) {
      const sn = sheetNames[s];
      const sheet = wb.Sheets[sn];
      if (!sheet) continue;
      const label = multiSheet ? `Parsing sheet ${s + 1}/${sheetsTotal} (${sn})…` : 'Parsing rows…';
      post('progress', { patch: { parseSubStage: label, sheetsDone: s } });
      const { records: recs, rowsScanned: rs } = parseSegContLong(sheet, subValueAliases, {
        primaryKey,
        onProgress: (rowsDone, recsDone) => post('progress', { patch: {
          parseSubStage: `${label} ${(rowsScanned + rowsDone).toLocaleString()} rows`,
          totalRows: rowsScanned + rowsDone, totalRecords: records.length + recsDone,
        } }),
      });
      for (let x = 0; x < recs.length; x++) records.push(recs[x]);
      rowsScanned += rs;
      post('progress', { patch: { totalRows: rowsScanned, totalRecords: records.length, sheetsDone: s + 1 } });
      delete wb.Sheets[sn];
    }

    if (!records.length) {
      const keyLabel = primaryKey === 'ST_CD' ? 'ST_CD' : 'RDC_CD';
      post('error', { error: `No contribution rows found. Expected ${keyLabel}, MAJ_CAT/MAJCAT, a sub-value column and 12 dated month columns (e.g. 1-JUN-26 … 31-MAY-27).` });
      return;
    }

    const pool = await getPool();
    const groups = new Set(records.map(r => r[keyCols[0]])).size;
    const byMonth = new Map();
    for (const r of records) {
      let g = byMonth.get(r.MONTH_YEAR);
      if (!g) { g = { monthDate: r.MONTH_DATE, recs: [] }; byMonth.set(r.MONTH_YEAR, g); }
      g.recs.push(r);
    }
    const months = [...byMonth.entries()].sort((a, b) => String(a[1].monthDate).localeCompare(String(b[1].monthDate)));

    post('progress', { patch: {
      stage: 'inserting', parseSubStage: null,
      monthsTotal: months.length, totalRows: rowsScanned, totalRecords: records.length,
      currentMonth: months[0] ? months[0][0] : null,
    } });

    let inserted = 0, monthsDone = 0;
    for (const [my, g] of months) {
      post('progress', { patch: { currentMonth: my } });
      inserted += await longUpsert(pool, longCfg, g.recs, mode);
      monthsDone += 1;
      post('progress', { patch: { inserted, monthsDone } });
    }

    post('done', { result: { ok: true, inserted, table: dbTable, mode, stores: groups, months: months.length } });
  } catch (e) {
    post('error', { error: e && e.message ? e.message : String(e) });
  }
})();
