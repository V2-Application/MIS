'use strict';
// ============================================================================
// xlsxBookWriter.js — a lean, back-pressured, MULTI-SHEET .xlsx writer.
// ----------------------------------------------------------------------------
// fastXlsxWriter.js's approach (sheet XML emitted as strings into archiver,
// honouring `drain`), extended with what a working-sheet replica needs:
//   * several worksheets (Excel stops at 1,048,576 rows — a division of the
//     Auto Sale Gen-Art Colour plan is ~10 lakh, the estate several times that)
//   * a style registry: number formats, fonts, fills, borders, alignment;
//     data cells carry their column's style id (Excel ignores column styles on
//     cells that are written)
//   * formula cells with a cached result, hidden / outlined rows, frozen rows
//     AND columns, an AutoFilter (with its _FilterDatabase name)
// Measured against ExcelJS's WorkbookWriter on a 38,714-row x 212-column sheet:
// ExcelJS spent ~20 s building cell objects; this writes the same sheet in a few.
//
// Usage:
//   const book = createBook(res, { zlibLevel: 1 });
//   const sQty = book.style({ numFmt: '#,##0.00' });
//   const sh = book.sheet('Plan', { widths: [10, 12], freeze: { x: 2, y: 1 } });
//   await sh.row(1, ['A', 'B'], { styles: [sHead, sHead] });
//   const wait = sh.row(2, [1, 'x'], { styles: [sQty, 0] }); if (wait) await wait;
//   await sh.end({ autoFilter: 'A1:B2' });
//   await book.finish();
// Cell values: finite numbers → numbers; strings → inline text; null/undefined/''
// → empty (a styled empty cell when the row asks for `keepBlank`);
// { f: 'SUM(A1:A2)', v: 3 } → a formula with its cached result.
// ============================================================================
const archiver = require('archiver');
const { PassThrough } = require('stream');

const colName = (i) => {            // 0 -> A, 25 -> Z, 26 -> AA
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
};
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
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
  + 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const BUILTIN_FMT = { General: 0, '0': 1, '0.00': 2, '#,##0': 3, '#,##0.00': 4, '0%': 9, '0.00%': 10 };

/* Excel's day number for a 'YYYY-MM-DD' (or Date) — the 1900 system */
function excelDate(v) {
  const d = v instanceof Date ? v : new Date(`${String(v).slice(0, 10)}T00:00:00Z`);
  const t = d.getTime();
  return Number.isFinite(t) ? t / 86400000 + 25569 : null;
}

/* Office's default theme palette (dk1, lt1, dk2, lt2, accent1-6) and the tint rule */
const THEME = ['FFFFFF', '000000', 'E7E6E6', '44546A', '4472C4', 'ED7D31', 'A5A5A5', 'FFC000', '5B9BD5', '70AD47'];
function colorXml(tag, c) {
  if (!c) return '';
  if (c.argb) return `<${tag} rgb="${c.argb}"/>`;
  if (c.indexed != null) return `<${tag} indexed="${c.indexed}"/>`;
  if (c.theme != null) {
    let hex = THEME[c.theme] || '000000';
    const t = Number(c.tint || 0);
    if (t) {
      hex = [0, 2, 4].map(i => {
        const v = parseInt(hex.slice(i, i + 2), 16);
        const n = t > 0 ? v + (255 - v) * t : v * (1 + t);
        return Math.round(Math.max(0, Math.min(255, n))).toString(16).padStart(2, '0');
      }).join('').toUpperCase();
    }
    return `<${tag} rgb="FF${hex}"/>`;
  }
  return '';
}

function createBook(out, o = {}) {
  const archive = archiver('zip', { zlib: { level: o.zlibLevel ?? 1 } });
  const done = new Promise((resolve, reject) => {
    archive.on('error', reject);
    out.on('error', reject);
    out.on('finish', resolve);
    out.on('close', resolve);
  });
  archive.pipe(out);
  /* a client that leaves mid-download: nothing will drain again, so every wait ends and the next
     row throws EXPORT_ABANDONED — the caller's row source (sf.stream) stops instead of hanging */
  let gone = false;
  let wake = () => {};
  const goneP = new Promise(r => { wake = r; });
  out.on('close', () => { if (!out.writableFinished) { gone = true; wake(); } });
  const abandoned = () => Object.assign(new Error('The client closed the download.'), { code: 'EXPORT_ABANDONED' });

  /* ── styles: registered on demand, written at finish ── */
  const fonts = ['<font><sz val="10"/><name val="Calibri"/><family val="2"/></font>'];
  const fills = ['<fill><patternFill patternType="none"/></fill>', '<fill><patternFill patternType="gray125"/></fill>'];
  const borders = ['<border><left/><right/><top/><bottom/><diagonal/></border>'];
  const numFmts = [];   // [id, code]
  const xfs = ['<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'];
  const idx = (list, xml) => { let i = list.indexOf(xml); if (i < 0) { list.push(xml); i = list.length - 1; } return i; };
  const fmtId = (code) => {
    if (code == null) return 0;
    if (BUILTIN_FMT[code] != null) return BUILTIN_FMT[code];
    const hit = numFmts.find(([, c]) => c === code);
    if (hit) return hit[0];
    const id = 164 + numFmts.length;
    numFmts.push([id, code]);
    return id;
  };
  /** @returns {number} the style id for cells: { numFmt, font: {bold, sz, color}, fill: 'FFrrggbb', border: true, align: {h, v, wrap} } */
  function style(s = {}) {
    const f = s.font || {};
    const fontId = s.font ? idx(fonts, `<font>${f.bold ? '<b/>' : ''}<sz val="${f.sz || 10}"/>${f.color ? `<color rgb="${f.color}"/>` : ''}`
      + '<name val="Calibri"/><family val="2"/></font>') : 0;
    const fillId = s.fill ? idx(fills, `<fill><patternFill patternType="solid"><fgColor rgb="${s.fill}"/><bgColor indexed="64"/></patternFill></fill>`) : 0;
    const borderId = s.border ? idx(borders, '<border><left style="thin"><color rgb="FFBFBFBF"/></left><right style="thin"><color rgb="FFBFBFBF"/></right>'
      + '<top style="thin"><color rgb="FFBFBFBF"/></top><bottom style="thin"><color rgb="FFBFBFBF"/></bottom><diagonal/></border>') : 0;
    const nf = fmtId(s.numFmt);
    const a = s.align;
    const align = a ? `<alignment${a.h ? ` horizontal="${a.h}"` : ''}${a.v ? ` vertical="${a.v}"` : ''}${a.wrap ? ' wrapText="1"' : ''}/>` : '';
    const xml = `<xf numFmtId="${nf}" fontId="${fontId}" fillId="${fillId}" borderId="${borderId}" xfId="0"`
      + `${nf ? ' applyNumberFormat="1"' : ''}${fontId ? ' applyFont="1"' : ''}${fillId ? ' applyFill="1"' : ''}`
      + `${borderId ? ' applyBorder="1"' : ''}${align ? ' applyAlignment="1">' + align + '</xf>' : '/>'}`;
    return idx(xfs, xml);
  }
  /* An ExcelJS cell style (what a template's own cells carry) as a style id here — font, fill,
     borders, alignment, number format. Theme colours are resolved against Office's default theme,
     since this package ships no theme part. */
  const cache = new Map();
  function styleRaw(st) {
    if (!st) return 0;
    const k = JSON.stringify(st);
    if (cache.has(k)) return cache.get(k);
    const f = st.font || {};
    const fontId = st.font ? idx(fonts, `<font>${f.bold ? '<b/>' : ''}${f.italic ? '<i/>' : ''}${f.underline ? '<u/>' : ''}`
      + `<sz val="${f.size || 10}"/>${colorXml('color', f.color)}<name val="${esc(f.name || 'Calibri')}"/><family val="2"/></font>`) : 0;
    const fl = st.fill;
    const fillId = fl && fl.type === 'pattern' && fl.pattern && fl.pattern !== 'none'
      ? idx(fills, `<fill><patternFill patternType="${fl.pattern}">${colorXml('fgColor', fl.fgColor)}${colorXml('bgColor', fl.bgColor) || '<bgColor indexed="64"/>'}</patternFill></fill>`) : 0;
    const b = st.border || {};
    const side = n => (b[n] && b[n].style ? `<${n} style="${b[n].style}">${colorXml('color', b[n].color)}</${n}>` : `<${n}/>`);
    const borderId = ['left', 'right', 'top', 'bottom'].some(n => b[n] && b[n].style)
      ? idx(borders, `<border>${side('left')}${side('right')}${side('top')}${side('bottom')}<diagonal/></border>`) : 0;
    const nf = fmtId(st.numFmt);
    const a = st.alignment || {};
    const align = (a.horizontal || a.vertical || a.wrapText || a.textRotation)
      ? `<alignment${a.horizontal ? ` horizontal="${a.horizontal}"` : ''}${a.vertical ? ` vertical="${a.vertical === 'middle' ? 'center' : a.vertical}"` : ''}`
        + `${a.wrapText ? ' wrapText="1"' : ''}${a.textRotation ? ` textRotation="${a.textRotation === 'vertical' ? 255 : a.textRotation}"` : ''}/>` : '';
    const xml = `<xf numFmtId="${nf}" fontId="${fontId}" fillId="${fillId}" borderId="${borderId}" xfId="0"`
      + `${nf ? ' applyNumberFormat="1"' : ''}${fontId ? ' applyFont="1"' : ''}${fillId ? ' applyFill="1"' : ''}`
      + `${borderId ? ' applyBorder="1"' : ''}${align ? ' applyAlignment="1">' + align + '</xf>' : '/>'}`;
    const id = idx(xfs, xml);
    cache.set(k, id);
    return id;
  }
  const stylesXml = () => XML + `<styleSheet ${NS.split(' ')[0]}>`
    + (numFmts.length ? `<numFmts count="${numFmts.length}">${numFmts.map(([id, c]) => `<numFmt numFmtId="${id}" formatCode="${esc(c)}"/>`).join('')}</numFmts>` : '')
    + `<fonts count="${fonts.length}">${fonts.join('')}</fonts>`
    + `<fills count="${fills.length}">${fills.join('')}</fills>`
    + `<borders count="${borders.length}">${borders.join('')}</borders>`
    + '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
    + `<cellXfs count="${xfs.length}">${xfs.join('')}</cellXfs>`
    + '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';

  /* ── sheets: each streams through its own PassThrough; one open at a time ── */
  const sheets = [];   // { name, filter }
  const colRefs = [];
  const ref = i => colRefs[i] || (colRefs[i] = colName(i));

  function sheet(name, so = {}) {
    const no = sheets.length + 1;
    const meta = { name: String(name).slice(0, 31), filter: null };
    sheets.push(meta);
    const stream = new PassThrough({ highWaterMark: 1 << 20 });
    archive.append(stream, { name: `xl/worksheets/sheet${no}.xml` });
    let buf = []; let bufLen = 0;
    const flush = async (force) => {
      if (!bufLen || (!force && bufLen < 262144)) return;
      const chunk = buf.join('');
      buf = []; bufLen = 0;
      if (!stream.write(chunk)) await Promise.race([new Promise(r => stream.once('drain', r)), goneP]);
      if (gone) throw abandoned();
    };
    const push = (s) => { buf.push(s); bufLen += s.length; };
    const fx = so.freeze?.x || 0; const fy = so.freeze?.y || 0;
    const tl = `${ref(fx)}${fy + 1}`;
    const pane = fx || fy
      ? `<pane${fx ? ` xSplit="${fx}"` : ''}${fy ? ` ySplit="${fy}"` : ''} topLeftCell="${tl}" activePane="${fx && fy ? 'bottomRight' : fy ? 'bottomLeft' : 'topRight'}" state="frozen"/>`
        + `<selection pane="${fx && fy ? 'bottomRight' : fy ? 'bottomLeft' : 'topRight'}" activeCell="${tl}" sqref="${tl}"/>`
      : '';
    push(`${XML}<worksheet ${NS}><sheetPr><outlinePr summaryBelow="0"/></sheetPr>`
      + `<sheetViews><sheetView workbookViewId="0"${no === 1 ? ' tabSelected="1"' : ''}>${pane}</sheetView></sheetViews>`
      + `<sheetFormatPr defaultRowHeight="13.2"${so.outline ? ' outlineLevelRow="1"' : ''}/>`);
    if (so.widths?.length) {
      /* a width is a number, or { w, hidden } */
      push(`<cols>${so.widths.map((w, i) => {
        const o2 = typeof w === 'object' && w ? w : { w };
        return `<col min="${i + 1}" max="${i + 1}" width="${Number(o2.w) || 10}" customWidth="1"${o2.hidden ? ' hidden="1"' : ''}/>`;
      }).join('')}</cols>`);
    }
    push('<sheetData>');

    return {
      /** one row; `styles[i]` = the style id of column i (0 = none). Returns a promise only when the caller should wait. */
      row(r, values, ro = {}) {
        if (gone) return Promise.reject(abandoned());   // never throw: the caller is a stream 'data' handler
        const st = ro.styles; const keep = ro.keepBlank;
        let s = `<row r="${r}"${ro.ht ? ` ht="${ro.ht}" customHeight="1"` : ''}${ro.hidden ? ' hidden="1"' : ''}${ro.outline ? ` outlineLevel="${ro.outline}"` : ''}>`;
        /* a cell's r="AB123" is written only after a gap: the spec makes it optional and the
           position then follows the previous cell — on a wide sheet that is ~8 bytes a cell */
        let prev = -1;
        const at = i => (i === prev + 1 ? '' : ` r="${ref(i)}${r}"`);
        for (let i = 0; i < values.length; i++) {
          const v = values[i];
          const sid = st ? st[i] : 0;
          const sa = sid ? ` s="${sid}"` : '';
          if (v === null || v === undefined || v === '') { if (keep && sid) { s += `<c${at(i)}${sa}/>`; prev = i; } continue; }
          if (typeof v === 'number') { if (Number.isFinite(v)) { s += `<c${at(i)}${sa}><v>${v}</v></c>`; prev = i; } continue; }
          if (typeof v === 'object' && v.f) {
            s += `<c${at(i)}${sa}><f>${esc(v.f)}</f>${Number.isFinite(v.v) ? `<v>${v.v}</v>` : ''}</c>`;
            prev = i;
            continue;
          }
          s += `<c${at(i)}${sa} t="inlineStr"><is><t xml:space="preserve">${esc(v)}</t></is></c>`;
          prev = i;
        }
        push(`${s}</row>`);
        return bufLen >= 262144 ? flush(false) : undefined;
      },
      /** close the sheet; `autoFilter` = 'A108:HD5000' */
      async end(eo = {}) {
        push('</sheetData>');
        if (eo.autoFilter) { push(`<autoFilter ref="${eo.autoFilter}"/>`); meta.filter = eo.autoFilter; }
        if (eo.merges?.length) push(`<mergeCells count="${eo.merges.length}">${eo.merges.map(m => `<mergeCell ref="${m}"/>`).join('')}</mergeCells>`);
        push('<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/></worksheet>');
        await flush(true);
        stream.end();
      },
    };
  }

  async function finish() {
    const n = sheets.length;
    const abs = r => r.replace(/([A-Z]+)(\d+)/g, '$$$1$$$2');
    archive.append(XML + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
      + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
      + '<Default Extension="xml" ContentType="application/xml"/>'
      + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
      + sheets.map((_, k) => `<Override PartName="/xl/worksheets/sheet${k + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')
      + '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
      + '</Types>', { name: '[Content_Types].xml' });
    archive.append(XML + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
      + '</Relationships>', { name: '_rels/.rels' });
    const names = sheets.map((s, k) => (s.filter
      ? `<definedName name="_xlnm._FilterDatabase" localSheetId="${k}" hidden="1">'${esc(s.name.replace(/'/g, "''"))}'!${abs(s.filter)}</definedName>` : '')).join('');
    archive.append(XML + `<workbook ${NS}><bookViews><workbookView activeTab="0"/></bookViews><sheets>`
      + sheets.map((s, k) => `<sheet name="${esc(s.name)}" sheetId="${k + 1}" r:id="rId${k + 1}"/>`).join('')
      + `</sheets>${names ? `<definedNames>${names}</definedNames>` : ''}<calcPr calcId="191029" fullCalcOnLoad="1"/></workbook>`,
    { name: 'xl/workbook.xml' });
    archive.append(XML + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + sheets.map((_, k) => `<Relationship Id="rId${k + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${k + 1}.xml"/>`).join('')
      + `<Relationship Id="rId${n + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`
      + '</Relationships>', { name: 'xl/_rels/workbook.xml.rels' });
    archive.append(stylesXml(), { name: 'xl/styles.xml' });
    await archive.finalize();
    await done;
  }

  return { style, styleRaw, sheet, finish };
}

module.exports = { createBook, colName, excelDate };
