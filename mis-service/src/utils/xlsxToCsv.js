'use strict';
/* ============================================================================
   xlsxToCsv.js — stream an .xlsx worksheet straight out to a CSV file.
   ----------------------------------------------------------------------------
   LIFTED VERBATIM from routes/sfGandolaUpload.js so a second uploader can use it
   without importing a route module. Behaviour is unchanged; sfGandolaUpload now
   requires it from here, so there is exactly one copy.

   WHY IT EXISTS. XLSX.read() inflates a whole workbook and holds every sheet's
   XML as one JavaScript string, then sheet_to_json() materialises a JS object
   per row. On a multi-million-row sheet that is gigabytes of heap and minutes of
   CPU before a single byte reaches the database. This walks the sheet XML with a
   streaming regex instead and appends CSV lines as it goes, so memory stays flat
   whatever the row count.

   .XLSX ONLY — AND THAT LIMIT IS REAL. It reads xl/worksheets/sheet*.xml out of
   the OOXML zip via JSZip. A .xlsb is BIFF12, a binary format with no such XML,
   so this cannot read one and callers must keep an in-memory fallback for it.
   sfGandolaUpload has always done exactly that (its in-Node path "owns ... .xlsb").

   MULTI-SHEET. The streamer walks ONE worksheet per call, and the sheet it walks
   used to be hard-wired to sheet1.xml — so a workbook whose data is split across
   sheets could only be read by the in-memory reader, which is exactly the reader
   that silently returns an EMPTY sheet once the sheet XML passes Node's ~512 MB
   maximum string length. The real contribution workbooks are split that way (SZ
   ×2, FABRIC2 ×2, VND ×3, up to 1.9 M rows), so `xlsxWorksheets()` enumerates the
   sheets in WORKBOOK ORDER and `sheetPath` streams a chosen one; a caller loops.
   Sheet order comes from xl/workbook.xml + its rels, because the zip entry names
   are not ordered and sheet3.xml is not necessarily the third tab.
   ========================================================================== */

const fs = require('fs');

/* Worksheets in workbook (tab) order: [{ name, path }].
   Falls back to a numeric sort of the zip's own worksheet entries when the
   workbook part or its rels are missing/unparseable — an unordered list still
   beats refusing to read the file. */
async function xlsxWorksheets(inPath) {
  const JSZip = require('jszip');
  const zip = await JSZip.loadAsync(await fs.promises.readFile(inPath));
  return _worksheetsFromZip(zip);
}

async function _worksheetsFromZip(zip) {
  const entries = Object.keys(zip.files).filter(f => /^xl\/worksheets\/[^/]+\.xml$/.test(f));
  if (!entries.length) throw new Error('No worksheet found inside the .xlsx');

  const numeric = entries.slice().sort((a, b) => {
    const n = s => parseInt((s.match(/(\d+)\.xml$/) || [])[1] || '0', 10);
    return n(a) - n(b) || a.localeCompare(b);
  });

  try {
    const wbFile = zip.file('xl/workbook.xml');
    const relFile = zip.file('xl/_rels/workbook.xml.rels');
    if (!wbFile || !relFile) throw new Error('no workbook part');

    const rels = {};
    for (const m of (await relFile.async('string')).matchAll(/<Relationship\b[^>]*>/g)) {
      const id = (/\bId="([^"]+)"/.exec(m[0]) || [])[1];
      const target = (/\bTarget="([^"]+)"/.exec(m[0]) || [])[1];
      if (!id || !target) continue;
      // Targets are relative to xl/ ("worksheets/sheet1.xml") or absolute ("/xl/...").
      rels[id] = ('xl/' + String(target).replace(/^\.?\//, '').replace(/^xl\//, '')).replace(/^xl\/\//, 'xl/');
    }

    const out = [];
    for (const m of (await wbFile.async('string')).matchAll(/<sheet\b[^>]*\/?>/g)) {
      const rid = (/\br:id="([^"]+)"/.exec(m[0]) || /\bid="([^"]+)"/.exec(m[0]) || [])[1];
      const path = rels[rid];
      if (!path || !zip.files[path]) continue;
      const name = _xlsxUnesc((/\bname="([^"]*)"/.exec(m[0]) || [])[1] || `Sheet${out.length + 1}`);
      out.push({ name, path });
    }
    if (out.length) return out;
  } catch (_) { /* fall through to the positional list */ }

  return numeric.map((p, i) => ({ name: `Sheet${i + 1}`, path: p }));
}

function _xlsxUnesc(s) {
  return s.indexOf('&') === -1 ? s : s
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(+d))
    .replace(/&amp;/g, '&');
}
function _colIx(ref) {                       // 'A' -> 0, 'AA' -> 26
  let n = 0;
  for (let i = 0; i < ref.length; i++) {
    const c = ref.charCodeAt(i);
    if (c < 65 || c > 90) break;
    n = n * 26 + (c - 64);
  }
  return n - 1;
}
/* `sheetPath` names the worksheet zip entry to walk (from xlsxWorksheets()).
   Omitted, it keeps the historical behaviour: sheet1.xml, else the first entry. */
/* `rowNumbers` prepends the sheet's OWN row number (the <row r="..."> attribute) as
   an extra first field on every line, header included. Opt-in, because the existing
   callers COPY these CSVs positionally into C1..C<n> and an extra column would shift
   every one of them. It exists so a validator can name the cell a bad value came
   from: line order alone cannot, since a sheet emits no <row> element for an empty
   row, and one gap makes every row number after it wrong. */
async function xlsxToCsvStream(inPath, outPath, { dp = 4, onProgress, sheetPath: want, rowNumbers = false } = {}) {
  const JSZip = require('jszip');
  const zip = await JSZip.loadAsync(await fs.promises.readFile(inPath));
  if (want && !zip.files[want]) throw new Error(`Worksheet "${want}" not found inside the .xlsx`);
  const sheetPath = want
    || Object.keys(zip.files).find(f => /^xl\/worksheets\/sheet1\.xml$/.test(f))
    || Object.keys(zip.files).find(f => /^xl\/worksheets\/.*\.xml$/.test(f));
  if (!sheetPath) throw new Error('No worksheet found inside the .xlsx');

  // Shared strings hold only the DISTINCT text values, so this part is small even for a 1 GB sheet.
  let shared = [];
  const ss = zip.file('xl/sharedStrings.xml');
  if (ss) {
    shared = ((await ss.async('string')).match(/<si>[\s\S]*?<\/si>/g) || []).map(si =>
      _xlsxUnesc((si.match(/<t[^>]*>([\s\S]*?)<\/t>/g) || []).map(t => t.replace(/<[^>]+>/g, '')).join('')));
  }

  const esc = (v) => {
    const s = v == null ? '' : String(v);
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const fmt = (raw) => {
    if (dp < 0) return raw;
    const n = Number(raw);
    if (!isFinite(n)) return raw;
    return String(Math.round(n * 10 ** dp) / 10 ** dp);
  };

  const out = fs.createWriteStream(outPath, { encoding: 'utf8' });
  const write = (s) => new Promise(res => { out.write(s) ? res() : out.once('drain', res); });
  const ROW_RE = /<row\b[^>]*>([\s\S]*?)<\/row>|<row\b[^>]*\/>/g;
  const CELL_RE = /<c\b([^>]*)(?:\/>|>([\s\S]*?)<\/c>)/g;
  let rows = 0, widest = 0, pending = '', buf = '';

  const rowToCsv = (inner, rowNum) => {
    const cells = [];
    CELL_RE.lastIndex = 0;
    let m;
    while ((m = CELL_RE.exec(inner)) !== null) {
      const attrs = m[1] || '', body = m[2] || '';
      const refM = /\br="([A-Z]+)\d+"/.exec(attrs);
      const ix = refM ? _colIx(refM[1]) : cells.length;
      const t = (/\bt="([^"]+)"/.exec(attrs) || [])[1];
      let val = '';
      if (t === 's') {
        const vi = (/<v>([\s\S]*?)<\/v>/.exec(body) || [])[1];
        val = vi != null ? (shared[+vi] ?? '') : '';
      } else if (t === 'inlineStr') {
        val = _xlsxUnesc((body.match(/<t[^>]*>([\s\S]*?)<\/t>/g) || [])
          .map(x => x.replace(/<[^>]+>/g, '')).join(''));
      } else {
        const vi = (/<v>([\s\S]*?)<\/v>/.exec(body) || [])[1];
        val = vi == null ? '' : (t === 'str' || t === 'b' ? _xlsxUnesc(vi) : fmt(vi));
      }
      cells[ix] = val;
    }
    // The header row sets the width; later short rows are padded so every line has the same field
    // count, which is what lets COPY load positionally into C1..C<n>.
    if (cells.length > widest) widest = cells.length;
    const line = [];
    if (rowNumbers) line.push(rowNum == null ? '' : String(rowNum));
    for (let i = 0; i < widest; i++) line.push(esc(cells[i]));
    return line.join(',') + '\n';
  };

  /* The row number as the SHEET states it, not as the reader counts. Read off the
     opening tag only: ROW_RE's first alternative captures the row's contents in m[0]
     too, and a cell ref like r="A5" in there would otherwise match first. */
  const rowNumOf = (full) => {
    const tag = full.slice(0, full.indexOf('>') + 1);
    const m = /\br="(\d+)"/.exec(tag);
    return m ? Number(m[1]) : null;
  };

  const stream = zip.file(sheetPath).nodeStream();
  await new Promise((resolve, reject) => {
    stream.on('error', reject);
    stream.on('data', async (chunk) => {
      buf += chunk.toString('utf8');
      // Scan only as far as the last COMPLETE </row>, so a row split across chunks is not lost.
      const cut = buf.lastIndexOf('</row>');
      if (cut === -1) return;
      const scan = buf.slice(0, cut + 6);
      buf = buf.slice(cut + 6);
      ROW_RE.lastIndex = 0;
      let m;
      while ((m = ROW_RE.exec(scan)) !== null) {
        pending += rowToCsv(m[1] || '', rowNumOf(m[0]));
        rows++;
      }
      if (pending.length > (4 << 20)) {
        stream.pause();
        await write(pending);
        pending = '';
        stream.resume();
      }
      if (onProgress && rows % 100000 < 2) onProgress(rows);
    });
    stream.on('end', resolve);
    stream.resume();
  });
  ROW_RE.lastIndex = 0;
  let m;
  while ((m = ROW_RE.exec(buf)) !== null) { pending += rowToCsv(m[1] || '', rowNumOf(m[0])); rows++; }
  if (pending) await write(pending);
  await new Promise(res => out.end(res));
  return { rows, columns: widest, outPath, bytes: fs.statSync(outPath).size };
}

module.exports = { xlsxToCsvStream, xlsxWorksheets, _xlsxUnesc, _colIx };
