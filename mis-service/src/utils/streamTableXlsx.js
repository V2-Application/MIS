/* streamTableXlsx — a flat table streamed to the response as .xlsx, FAST.

   HISTORY. The Transfer-In exports first built the whole workbook in memory
   (5.4 GB for a 3,676,320-row session, never finished). The ExcelJS streaming
   writer fixed the memory but not the time: it builds an object per cell, and
   at ~130 million cells it wrote ~0.5 MB/s — 700 MB after 22 minutes, still
   going, while the page gives up at 10 (2026-10-09).

   NOW. The sheet XML is written as text straight into a streaming zip
   (archiver): no per-cell objects, rows batched into ~1 MB writes, deflate
   level 1. Same file a user opens: bold frozen header, numbers as numbers,
   text as inline strings. Memory stays flat — a full zip input pauses the
   Snowflake stream (the row callback returns a promise until 'drain').

   An Excel sheet holds 1,048,576 rows, so past `maxRowsPerSheet` data rows the
   file continues on a new sheet ("<name> (2)", …), each with its header.

   `mapRow(row)` returns the cell values in header order (number -> numeric
   cell, null/'' -> empty, anything else -> text). Returns the row count; an
   empty result answers 404 JSON before any file byte. The browser leaving
   mid-download stops the Snowflake read. */
const { PassThrough } = require('stream');
const archiver = require('archiver');
const sf = require('../db/snowflake');

const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const NS_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
// XML 1.0 forbids most control characters; a stray one in a name makes Excel
// call the whole file corrupt, so they are dropped, not escaped.
const BAD_XML = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g;
const esc = s => String(s).replace(BAD_XML, '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function cellXml(v, style = '') {
  if (v === null || v === undefined || v === '') return '<c/>';
  if (typeof v === 'number') return Number.isFinite(v) ? `<c${style}><v>${v}</v></c>` : '<c/>';
  if (typeof v === 'boolean') return `<c${style} t="b"><v>${v ? 1 : 0}</v></c>`;
  const s = v instanceof Date ? v.toISOString().slice(0, 10) : String(v);
  return `<c${style} t="inlineStr"><is><t xml:space="preserve">${esc(s)}</t></is></c>`;
}

const sheetName = (base, i) =>
  (i === 1 ? base : `${base} (${i})`).replace(/[\[\]:*?/\\]/g, '_').slice(0, 31);

async function streamTableXlsx(res, {
  sql, binds = {}, headers, mapRow, sheetName: baseName, filename, streamOpts = {},
  maxRowsPerSheet = 1_000_000,
}) {
  let zip = null, cur = null, buf = [], bufLen = 0;
  let sheets = 0, inSheet = 0, n = 0, abandoned = false;
  const t0 = Date.now();
  const headerRow = `<row>${headers.map(h => cellXml(h, ' s="1"')).join('')}</row>`;
  const cols = `<cols><col min="1" max="${Math.max(headers.length, 1)}" width="14" customWidth="1"/></cols>`;

  const flush = () => {
    if (!bufLen) return true;
    const ok = cur.write(buf.join(''));
    buf = []; bufLen = 0;
    return ok;
  };
  const push = (s) => { buf.push(s); bufLen += s.length; };
  const openSheet = () => {
    sheets += 1;
    cur = new PassThrough({ highWaterMark: 4 * 1024 * 1024 });
    zip.append(cur, { name: `xl/worksheets/sheet${sheets}.xml` });
    push(`${XML}<worksheet xmlns="${NS}" xmlns:r="${NS_R}"><sheetViews><sheetView workbookViewId="0">`
      + '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>'
      + `${cols}<sheetData>${headerRow}`);
    inSheet = 0;
  };
  const closeSheet = () => { push('</sheetData></worksheet>'); flush(); cur.end(); };
  const open = () => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    zip = archiver('zip', { zlib: { level: 1 } });
    zip.on('warning', e => console.warn(`[xlsx-stream] ${filename}: ${e.message}`));
    zip.on('error', e => { console.error(`[xlsx-stream] ${filename}: zip error ${e.message}`); res.destroy(e); });
    res.on('close', () => { if (!res.writableFinished) abandoned = true; });
    zip.pipe(res);
    openSheet();
  };
  // A full zip input (or a slow browser behind it) pauses the Snowflake read.
  const waitDrain = () => new Promise((resolve, reject) => {
    const onDrain = () => { cleanup(); resolve(); };
    const onClose = () => { cleanup(); const e = new Error('client went away'); e.code = 'EXPORT_ABANDONED'; reject(e); };
    const cleanup = () => { cur.off('drain', onDrain); res.off('close', onClose); };
    cur.once('drain', onDrain);
    res.once('close', onClose);
  });

  try {
    await sf.stream(sql, binds, (row) => {
      if (abandoned) { const e = new Error('client went away'); e.code = 'EXPORT_ABANDONED'; throw e; }
      if (!zip) open();
      if (inSheet >= maxRowsPerSheet) { closeSheet(); openSheet(); }
      push(`<row>${mapRow(row).map(v => cellXml(v)).join('')}</row>`);
      inSheet += 1; n += 1;
      if (bufLen >= 1 << 20 && !flush()) return waitDrain();
      return undefined;
    }, streamOpts);
  } catch (err) {
    if (err && err.code === 'EXPORT_ABANDONED') {
      console.log(`[xlsx-stream] ${filename}: abandoned by the client after ${n} rows`);
      if (zip) zip.abort();
      return n;
    }
    if (!res.headersSent) { res.removeHeader('Content-Disposition'); throw err; }
    console.error(`[xlsx-stream] ${filename}: failed after ${n} rows: ${err.message}`);
    if (zip) zip.abort();
    res.destroy(err);
    return n;
  }
  if (!zip) {
    res.status(404).json({ error: 'No data to export' });
    return 0;
  }
  closeSheet();

  // The package parts — written last, once the sheet count is known.
  const ids = Array.from({ length: sheets }, (_, i) => i + 1);
  zip.append(`${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
    + '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
    + ids.map(i => `<Override PartName="/xl/worksheets/sheet${i}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')
    + '</Types>', { name: '[Content_Types].xml' });
  zip.append(`${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
    + '</Relationships>', { name: '_rels/.rels' });
  zip.append(`${XML}<workbook xmlns="${NS}" xmlns:r="${NS_R}"><sheets>`
    + ids.map(i => `<sheet name="${esc(sheetName(baseName, i))}" sheetId="${i}" r:id="rId${i}"/>`).join('')
    + '</sheets></workbook>', { name: 'xl/workbook.xml' });
  zip.append(`${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
    + ids.map(i => `<Relationship Id="rId${i}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i}.xml"/>`).join('')
    + `<Relationship Id="rId${sheets + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`
    + '</Relationships>', { name: 'xl/_rels/workbook.xml.rels' });
  zip.append(`${XML}<styleSheet xmlns="${NS}">`
    + '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>'
    + '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>'
    + '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
    + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
    + '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
    + '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>'
    + '</styleSheet>', { name: 'xl/styles.xml' });
  await zip.finalize();
  console.log(`[xlsx-stream] ${filename}: ${n} rows on ${sheets} sheet(s) in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
  return n;
}

module.exports = { streamTableXlsx };
