// ============================================================================
// fastXlsxWriter.js — a lean, back-pressured, single-sheet .xlsx writer.
// ----------------------------------------------------------------------------
// WHY NOT EXCELJS. ExcelJS builds a Cell object (value, style, address, model)
// for every cell it writes. A saved Space Plan is ~240k rows x ~166 columns —
// ~40 million cells — and measured on save 103100 that is ~5.4 min of pure
// ExcelJS CPU, with no backpressure at all (see utils/xlsxBackpressure.js): rows
// pile up in archiver's queue until the heap dies. This writer emits the sheet
// XML directly as strings, one row at a time, into archiver through a
// PassThrough whose `drain` it honours — so memory stays flat and the cost is
// string building plus zlib.
//
// WHAT IT SUPPORTS — exactly what the saved-plan export needs, nothing more:
//   * one worksheet, optional frozen top rows, column widths
//   * styled header rows (bold, solid fill, thin border, centred + wrapped)
//     and merged cells (the band row)
//   * data cells: finite JS numbers as numbers, everything else as inline text,
//     null / undefined / '' left empty. No per-cell styles — matching the ExcelJS
//     export, which styled only the header rows.
//
// Usage:
//   const w = createXlsxWriter(outStream, { sheetName, colWidths, freezeRows, merges,
//                                            headerFills: ['FFDDEBF7', 'FFF2F2F2'] });
//   await w.headerRow(['A', null, 'B'], { height: 26, fill: 0 });
//   await w.row([1, 'x', null]);
//   await w.finish();
// ============================================================================
'use strict';
const archiver = require('archiver');
const { PassThrough } = require('stream');

const colName = (i) => {            // 0 -> A, 25 -> Z, 26 -> AA
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
};

// XML 1.0 forbids most C0 control characters outright; Excel refuses the file if one
// slips through. Strip them, then escape the five markup characters.
// eslint-disable-next-line no-control-regex
const BAD_XML_TEST = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/;
// eslint-disable-next-line no-control-regex
const BAD_XML_ALL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g;
const esc = (s) => {
  s = String(s);
  if (BAD_XML_TEST.test(s)) s = s.replace(BAD_XML_ALL, '');
  return /[&<>"]/.test(s)
    ? s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
    : s;
};

const STATIC = {
  contentTypes:
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
    + '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
    + '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
    + '</Types>',
  rels:
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
    + '</Relationships>',
  workbookRels:
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>'
    + '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
    + '</Relationships>',
};

// cellXfs: 0 = default; 1.. = one header style per entry in headerFills.
function stylesXml(headerFills) {
  const fills = headerFills.map(argb =>
    `<fill><patternFill patternType="solid"><fgColor rgb="${argb}"/><bgColor indexed="64"/></patternFill></fill>`).join('');
  const xfs = headerFills.map((_f, i) =>
    `<xf numFmtId="0" fontId="1" fillId="${i + 2}" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">`
    + '<alignment horizontal="center" vertical="center" wrapText="1"/></xf>').join('');
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    + '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + '<fonts count="2"><font><sz val="11"/><name val="Calibri"/><family val="2"/></font>'
    + '<font><b/><sz val="11"/><name val="Calibri"/><family val="2"/></font></fonts>'
    + `<fills count="${headerFills.length + 2}"><fill><patternFill patternType="none"/></fill>`
    + `<fill><patternFill patternType="gray125"/></fill>${fills}</fills>`
    + '<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border>'
    + '<border><left style="thin"><color indexed="64"/></left><right style="thin"><color indexed="64"/></right>'
    + '<top style="thin"><color indexed="64"/></top><bottom style="thin"><color indexed="64"/></bottom><diagonal/></border></borders>'
    + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
    + `<cellXfs count="${headerFills.length + 1}"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>${xfs}</cellXfs>`
    + '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>'
    + '</styleSheet>';
}

/**
 * @param {import('stream').Writable} out     where the .xlsx bytes go (a file or an HTTP response)
 * @param {object}   o
 * @param {string}   [o.sheetName]
 * @param {number[]} [o.colWidths]           one width (characters) per column
 * @param {number}   [o.freezeRows]          rows frozen at the top (0 = none)
 * @param {Array<[number,number,number,number]>} [o.merges]  [row1, col1, row2, col2], 1-based
 * @param {string[]} [o.headerFills]         ARGB fills; headerRow({fill:i}) uses the i-th
 * @param {number}   [o.zlibLevel]           1 (fast) .. 9 (small); default 3
 */
function createXlsxWriter(out, o = {}) {
  const sheetName = esc(String(o.sheetName || 'Sheet1').slice(0, 31));
  const headerFills = o.headerFills || [];
  const archive = archiver('zip', { zlib: { level: o.zlibLevel ?? 3 } });
  const done = new Promise((resolve, reject) => {
    archive.on('error', reject);
    out.on('error', reject);
    out.on('finish', resolve);
    out.on('close', resolve);
  });
  archive.pipe(out);
  archive.append(STATIC.contentTypes, { name: '[Content_Types].xml' });
  archive.append(STATIC.rels, { name: '_rels/.rels' });
  archive.append(
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
    + 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
    + `<sheets><sheet name="${sheetName}" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    { name: 'xl/workbook.xml' });
  archive.append(STATIC.workbookRels, { name: 'xl/_rels/workbook.xml.rels' });
  archive.append(stylesXml(headerFills), { name: 'xl/styles.xml' });

  const sheet = new PassThrough({ highWaterMark: 1 << 20 });
  archive.append(sheet, { name: 'xl/worksheets/sheet1.xml' });

  let rowNo = 0;
  const colRefs = [];           // grown lazily: 'A', 'B', ... per column index
  const ref = (i) => colRefs[i] || (colRefs[i] = colName(i));

  // Batch rows into ~256 KB chunks: one write per row would make the stream
  // machinery, not the XML, the bottleneck.
  let buf = [];
  let bufLen = 0;
  const flush = async (force) => {
    if (!bufLen || (!force && bufLen < 262144)) return;
    const chunk = buf.join('');
    buf = []; bufLen = 0;
    if (!sheet.write(chunk)) await new Promise(r => sheet.once('drain', r));
  };
  const push = (s) => { buf.push(s); bufLen += s.length; };

  const freeze = o.freezeRows > 0
    ? `<pane ySplit="${o.freezeRows}" topLeftCell="A${o.freezeRows + 1}" activePane="bottomLeft" state="frozen"/>`
      + `<selection pane="bottomLeft" activeCell="A${o.freezeRows + 1}" sqref="A${o.freezeRows + 1}"/>`
    : '';
  push('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
    + 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
    + `<sheetViews><sheetView workbookViewId="0">${freeze}</sheetView></sheetViews>`
    + '<sheetFormatPr defaultRowHeight="15"/>');
  if (o.colWidths && o.colWidths.length) {
    push('<cols>' + o.colWidths.map((w, i) =>
      `<col min="${i + 1}" max="${i + 1}" width="${Number(w) || 16}" customWidth="1"/>`).join('') + '</cols>');
  }
  push('<sheetData>');

  const cells = (values, style) => {
    const r = rowNo;
    let s = '';
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      const st = style ? ` s="${style}"` : '';
      if (v === null || v === undefined || v === '') {
        if (style) s += `<c r="${ref(i)}${r}"${st}/>`;       // styled blank keeps the fill/border
        continue;
      }
      if (typeof v === 'number') {
        if (Number.isFinite(v)) s += `<c r="${ref(i)}${r}"${st}><v>${v}</v></c>`;
        else if (style) s += `<c r="${ref(i)}${r}"${st}/>`;
        continue;
      }
      s += `<c r="${ref(i)}${r}"${st} t="inlineStr"><is><t xml:space="preserve">${esc(v)}</t></is></c>`;
    }
    return s;
  };

  return {
    /** A styled header row. fill = index into headerFills. */
    async headerRow(values, { height, fill = 0 } = {}) {
      rowNo++;
      const ht = height ? ` ht="${height}" customHeight="1"` : '';
      push(`<row r="${rowNo}"${ht}>${cells(values, fill + 1)}</row>`);
      await flush(false);
    },
    /** A plain data row. Returns a promise only when the caller should wait. */
    row(values) {
      rowNo++;
      push(`<row r="${rowNo}">${cells(values, 0)}</row>`);
      return bufLen >= 262144 ? flush(false) : undefined;
    },
    get rows() { return rowNo; },
    async finish() {
      push('</sheetData>');
      if (o.merges && o.merges.length) {
        push(`<mergeCells count="${o.merges.length}">`
          + o.merges.map(([r1, c1, r2, c2]) => `<mergeCell ref="${ref(c1 - 1)}${r1}:${ref(c2 - 1)}${r2}"/>`).join('')
          + '</mergeCells>');
      }
      push('</worksheet>');
      await flush(true);
      sheet.end();
      await archive.finalize();
      await done;
      return rowNo;
    },
  };
}

module.exports = { createXlsxWriter, colName };
