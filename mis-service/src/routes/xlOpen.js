'use strict';

/* ============================================================================
   xlOpen.js — "Open in Excel" without a download.

   A browser cannot hand data to Excel; Excel on Windows can open a URL itself through
   the ms-excel: protocol (ms-excel:ofv|u|<url>). So:

     POST /api/aks-opt-pr/xl-open          (logged in)  { name, csv }  -> { path }
     GET  /api/aks-opt-pr/xl-open/:token/:name.csv      the table, for Excel to fetch

   Mounted in index.js AHEAD of the OPT PR router (whose requireAuth would otherwise answer
   the tokenless GET first), under a prefix the api-gateway already forwards.

   The GET carries no login — Excel fetches the URL on its own and has no token — so the
   link IS the credential: 32 random hex characters, living 10 minutes in this process's
   memory and nowhere else. Nothing touches a database or the disk. A restart forgets
   every link, which is the right failure: the page simply makes a new one.
   ========================================================================== */

const express = require('express');
const crypto  = require('crypto');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();
const TTL_MS   = 10 * 60 * 1000;
const MAX_KEEP = 50;                         // links alive at once, oldest dropped first
const store = new Map();                     // token -> { csv, name, expires }

const sweep = () => {
  const now = Date.now();
  for (const [k, v] of store) if (v.expires < now) store.delete(k);
  while (store.size > MAX_KEEP) store.delete(store.keys().next().value);
};

/* ── STYLED .xlsx (2026-10-09) ────────────────────────────────────────────────
   A CSV cannot carry colour or number formats, so a page that wants its sheet
   to look like the screen sends a SHEET SPEC instead of csv text:

     { title, freezeCols?,
       groups:  [{ label, span, fill?, font? }],       banded row above the headers
       columns: [{ label, fmt?, width?, highlight? }], fmt: 'text'|'int'|'num'|'pct'
       rows:    [[...], ...] }                          values in column order
                                                         (pct values are FRACTIONS)
   -> bold coloured band row + header row, frozen, with filter buttons; numbers
   in Indian grouping, % with 2 decimals, highlighted columns tinted and bold.

   FAST WRITER (2026-10-10). The first version used ExcelJS, which builds an
   object per cell: the vetting STORE sheet with every MAJ CAT (~3 lakh rows x
   20 columns) ran past the page's 2-minute limit. The sheet XML is now written
   as text straight into a zip (archiver), styles as a small hand-built
   styles.xml — the same approach as utils/streamTableXlsx.js. */
const IN_INT = '[&gt;=10000000]##\\,##\\,##\\,##0;[&gt;=100000]##\\,##\\,##0;##,##0';
const IN_NUM = '[&gt;=10000000]##\\,##\\,##\\,##0.00;[&gt;=100000]##\\,##\\,##0.00;##,##0.00';
const NUMFMT_ID = { int: 164, num: 165, pct: 10 };            // 10 = Excel's built-in 0.00%
const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const NS_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const XMLH = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const BAD_XML = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g;
const esc = s => String(s).replace(BAD_XML, '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const rgb = c => `FF${String(c || '').replace('#', '').toUpperCase()}`;
const colName = n => { let s = ''; for (n += 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; };

async function buildStyledXlsx(spec) {
  const archiver = require('archiver');
  const { PassThrough } = require('stream');
  const cols = Array.isArray(spec.columns) ? spec.columns : [];
  const groups = Array.isArray(spec.groups) ? spec.groups : [];
  const nCol = Math.max(cols.length, 1);

  // ── style table: fonts / fills / borders / xfs, de-duplicated by key ──
  const fonts = ['<font><sz val="11"/><name val="Calibri"/></font>', '<font><b/><sz val="11"/><name val="Calibri"/></font>'];
  const fontId = color => {
    const x = `<font><b/><sz val="11"/><color rgb="${rgb(color)}"/><name val="Calibri"/></font>`;
    let i = fonts.indexOf(x); if (i < 0) { fonts.push(x); i = fonts.length - 1; } return i;
  };
  const fills = ['<fill><patternFill patternType="none"/></fill>', '<fill><patternFill patternType="gray125"/></fill>'];
  const fillId = color => {
    if (!color) return 0;
    const x = `<fill><patternFill patternType="solid"><fgColor rgb="${rgb(color)}"/><bgColor indexed="64"/></patternFill></fill>`;
    let i = fills.indexOf(x); if (i < 0) { fills.push(x); i = fills.length - 1; } return i;
  };
  const borders = ['<border><left/><right/><top/><bottom/><diagonal/></border>',
    '<border><left style="thin"><color rgb="FFE5E7EB"/></left><right style="thin"><color rgb="FFE5E7EB"/></right>'
      + '<top style="thin"><color rgb="FFE5E7EB"/></top><bottom style="thin"><color rgb="FFE5E7EB"/></bottom><diagonal/></border>',
    '<border><left/><right/><top/><bottom style="medium"><color rgb="FFC7D2FE"/></bottom><diagonal/></border>'];
  const xfs = ['<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'];
  const xfId = ({ font = 0, fill = 0, numFmt = 0, border = 0, h = null, wrap = false }) => {
    const al = h || wrap ? `<alignment${h ? ` horizontal="${h}"` : ''} vertical="center"${wrap ? ' wrapText="1"' : ''}/>` : '';
    const x = `<xf numFmtId="${numFmt}" fontId="${font}" fillId="${fill}" borderId="${border}" xfId="0"`
      + `${numFmt ? ' applyNumberFormat="1"' : ''}${font ? ' applyFont="1"' : ''}${fill ? ' applyFill="1"' : ''}`
      + `${border ? ' applyBorder="1"' : ''}${al ? ' applyAlignment="1">' + al + '</xf>' : '/>'}`;
    let i = xfs.indexOf(x); if (i < 0) { xfs.push(x); i = xfs.length - 1; } return i;
  };
  const hlColor = (c, header) => (c.highlight === true ? (header ? '#FEF3C7' : '#FFFBEA') : c.highlight);
  const isNum = c => c.fmt && c.fmt !== 'text';
  // data cell style per column
  const dataS = cols.map(c => xfId({ numFmt: NUMFMT_ID[c.fmt] || 0, font: c.highlight ? 1 : 0,
    fill: c.highlight ? fillId(hlColor(c, false)) : 0, h: isNum(c) ? 'right' : null }));
  // header cell style per column: tinted like its band (or its own highlight)
  const bandOf = []; groups.forEach(g => { for (let i = 0; i < (g.span || 1); i++) bandOf.push(g); });
  const headS = cols.map((c, i) => xfId({ font: fontId('#374151'), border: 2, wrap: true, h: isNum(c) ? 'right' : 'left',
    fill: fillId(c.highlight ? hlColor(c, true) : (bandOf[i]?.headerFill || '#F9FAFB')) }));

  // ── sheet XML ──
  const cell = (ref, v, s) => {
    if (v === null || v === undefined || v === '') return s ? `<c r="${ref}" s="${s}"/>` : '';
    if (typeof v === 'number') return Number.isFinite(v) ? `<c r="${ref}" s="${s}"><v>${v}</v></c>` : `<c r="${ref}" s="${s}"/>`;
    return `<c r="${ref}" s="${s}" t="inlineStr"><is><t xml:space="preserve">${esc(v)}</t></is></c>`;
  };
  const CN = cols.map((_, i) => colName(i));
  const parts = [];
  let r = 0;
  const merges = [];
  if (groups.length) {
    r += 1;
    let c = 0, row = `<row r="${r}" ht="20" customHeight="1">`;
    for (const g of groups) {
      const span = g.span || 1, s = xfId({ font: fontId(g.font || '#3730A3'), fill: fillId(g.fill || '#EEF2FF'), border: 1, h: 'center' });
      for (let i = 0; i < span; i++) row += cell(`${CN[c + i] || colName(c + i)}${r}`, i === 0 ? (g.label || '') : '', s);
      if (span > 1) merges.push(`${colName(c)}${r}:${colName(c + span - 1)}${r}`);
      c += span;
    }
    parts.push(row + '</row>');
  }
  r += 1;
  const headerRow = r;
  parts.push(`<row r="${r}" ht="30" customHeight="1">${cols.map((c, i) => cell(`${CN[i]}${r}`, c.label || '', headS[i])).join('')}</row>`);
  for (const row of spec.rows || []) {
    r += 1;
    let x = `<row r="${r}">`;
    for (let i = 0; i < cols.length; i++) x += cell(`${CN[i]}${r}`, row[i], dataS[i]);
    parts.push(x + '</row>');
  }
  const fx = Number(spec.freezeCols) || 0;
  const pane = fx
    ? `<pane xSplit="${fx}" ySplit="${headerRow}" topLeftCell="${colName(fx)}${headerRow + 1}" activePane="bottomRight" state="frozen"/>`
    : `<pane ySplit="${headerRow}" topLeftCell="A${headerRow + 1}" activePane="bottomLeft" state="frozen"/>`;
  const colsXml = `<cols>${cols.map((c, i) => `<col min="${i + 1}" max="${i + 1}" width="${c.width || (isNum(c) ? 14 : 16)}" customWidth="1"/>`).join('')}</cols>`;
  const sheetHead = `${XMLH}<worksheet xmlns="${NS}" xmlns:r="${NS_R}"><sheetViews><sheetView workbookViewId="0">${pane}</sheetView></sheetViews>`
    + `${colsXml}<sheetData>`;
  const sheetTail = `</sheetData><autoFilter ref="A${headerRow}:${colName(nCol - 1)}${Math.max(r, headerRow)}"/>`
    + `${merges.length ? `<mergeCells count="${merges.length}">${merges.map(m => `<mergeCell ref="${m}"/>`).join('')}</mergeCells>` : ''}</worksheet>`;
  const title = esc(String(spec.title || 'Sheet').replace(/[[\]:*?/\\]/g, '_').slice(0, 31));

  // ── zip into a buffer ──
  const zip = archiver('zip', { zlib: { level: 1 } });
  const sink = new PassThrough();
  const chunks = [];
  sink.on('data', c => chunks.push(c));
  const done = new Promise((resolve, reject) => { sink.on('end', resolve); zip.on('error', reject); });
  zip.pipe(sink);
  // the sheet in ~1 MB pieces, so a 3-lakh-row sheet never becomes one giant string
  const body = new PassThrough();
  zip.append(body, { name: 'xl/worksheets/sheet1.xml' });
  body.write(sheetHead);
  let buf = '';
  for (const p of parts) {
    buf += p;
    if (buf.length > (1 << 20)) { if (!body.write(buf)) await new Promise(res => body.once('drain', res)); buf = ''; }
  }
  body.end(buf + sheetTail);
  zip.append(`${XMLH}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
    + '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
    + '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
    + '</Types>', { name: '[Content_Types].xml' });
  zip.append(`${XMLH}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
    + '</Relationships>', { name: '_rels/.rels' });
  zip.append(`${XMLH}<workbook xmlns="${NS}" xmlns:r="${NS_R}"><sheets><sheet name="${title}" sheetId="1" r:id="rId1"/></sheets>`
    + `<definedNames><definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">'${title.replace(/'/g, "''")}'!$A$${headerRow}:$${colName(nCol - 1)}$${Math.max(r, headerRow)}</definedName></definedNames></workbook>`,
  { name: 'xl/workbook.xml' });
  zip.append(`${XMLH}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>'
    + '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
    + '</Relationships>', { name: 'xl/_rels/workbook.xml.rels' });
  zip.append(`${XMLH}<styleSheet xmlns="${NS}">`
    + `<numFmts count="2"><numFmt numFmtId="164" formatCode="${IN_INT}"/><numFmt numFmtId="165" formatCode="${IN_NUM}"/></numFmts>`
    + `<fonts count="${fonts.length}">${fonts.join('')}</fonts>`
    + `<fills count="${fills.length}">${fills.join('')}</fills>`
    + `<borders count="${borders.length}">${borders.join('')}</borders>`
    + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
    + `<cellXfs count="${xfs.length}">${xfs.join('')}</cellXfs>`
    + '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>'
    + '</styleSheet>', { name: 'xl/styles.xml' });
  await zip.finalize();
  await done;
  return Buffer.concat(chunks);
}

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const cleanName = n => String(n || 'table').replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 80) || 'table';

router.post('/', requireAuth, async (req, res) => {
  // The file name Excel shows in its title bar — letters, digits, - and _ only.
  const name = cleanName(req.body?.name);
  // A sheet spec -> a styled .xlsx link; csv text -> the plain .csv link, as before.
  if (req.body?.sheet && typeof req.body.sheet === 'object') {
    const buf = await buildStyledXlsx(req.body.sheet);
    sweep();
    const token = crypto.randomBytes(16).toString('hex');
    store.set(token, { buf, name, expires: Date.now() + TTL_MS });
    return res.json({ token, path: `${req.baseUrl}/${token}/${name}.xlsx`, expiresInSec: TTL_MS / 1000 });
  }
  const csv = typeof req.body?.csv === 'string' ? req.body.csv : '';
  if (!csv) return res.status(400).json({ error: 'csv (text) or sheet is required' });
  sweep();
  const token = crypto.randomBytes(16).toString('hex');
  store.set(token, { csv, name, expires: Date.now() + TTL_MS });
  res.json({ token, path: `${req.baseUrl}/${token}/${name}.csv`, expiresInSec: TTL_MS / 1000 });
});

// POST /download — the same styled .xlsx, as an ordinary file download (Export button).
router.post('/download', requireAuth, async (req, res) => {
  if (!req.body?.sheet || typeof req.body.sheet !== 'object') return res.status(400).json({ error: 'sheet is required' });
  const buf = await buildStyledXlsx(req.body.sheet);
  res.set('Content-Type', XLSX_TYPE);
  res.set('Content-Disposition', `attachment; filename="${cleanName(req.body?.name)}.xlsx"`);
  res.set('Cache-Control', 'no-store');
  res.send(buf);
});

// Excel may ask more than once (HEAD, then GET, sometimes a retry) — so a link is good for
// its whole 10 minutes rather than single-use.
router.get('/:token/:file', (req, res) => {
  const hit = /^[0-9a-f]{32}$/.test(req.params.token) ? store.get(req.params.token) : null;
  if (!hit || hit.expires < Date.now()) {
    return res.status(404).type('text/plain').send('This Excel link has expired. Open it again from the portal.');
  }
  if (hit.buf) {                                   // a styled .xlsx link
    res.set('Content-Type', XLSX_TYPE);
    res.set('Content-Disposition', `inline; filename="${hit.name}.xlsx"`);
    res.set('Cache-Control', 'no-store');
    return res.send(hit.buf);
  }
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `inline; filename="${hit.name}.csv"`);
  res.set('Cache-Control', 'no-store');
  // BOM so Excel reads the file as UTF-8 (rupee signs, arrows, em dashes survive).
  res.send('﻿' + hit.csv);
});

module.exports = router;
