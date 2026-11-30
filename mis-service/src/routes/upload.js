const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { randomUUID } = require('crypto');
const asyncHandler = require('express-async-handler');
// parseUploadedFile — CSV parsed locally in Node; xlsx/xlsb delegated to Python ml-engine.
// Falls back to the Node.js parser if the ml-engine is unreachable.
const _ML_PARSE_URL = `${process.env.ML_ENGINE_URL || 'http://localhost:8188'}/parse/excel`;
const { parseUploadedFile: _nodeParseFile } = require('../utils/excelParser');
async function parseUploadedFile(filePath, opts = {}, onProgress) {
  const ext = path.extname(filePath).toLowerCase();
  // CSV never needs the Python service — parse directly in Node.
  if (ext === '.csv') return _nodeParseFile(filePath, opts, onProgress);
  // For xlsx/xlsb try the ml-engine, fall back to Node parser on connectivity errors.
  // The Python service is faster and more memory-efficient for large files, but it can be down or unreachable.
  try {
    const pyRes = await fetch(_ML_PARSE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file_path: filePath, raw_values: !!opts.rawValues, max_rows: opts.maxRows ?? null }),
      signal: AbortSignal.timeout(30 * 60 * 1000),
    });
    // The parser can crash/OOM on very large files — the worker then returns a plain-text
    // "Internal Server Error" body, not JSON. Read as text first and parse defensively so the
    // caller gets a clean message instead of "Unexpected token 'I', "Internal S"...".
    const bodyText = await pyRes.text();
    let data;
    try { data = JSON.parse(bodyText); }
    catch { throw new Error(`Excel parser failed (${pyRes.status}): ${bodyText.slice(0, 200)}`); }
    if (!pyRes.ok || !data.ok) throw new Error(data.error || `Python parse/excel failed (${pyRes.status})`);
    return { headers: data.headers, rows: data.rows };
  } catch (err) {
    const msg = err.message || '';
    if (msg.includes('fetch failed') || msg.includes('ECONNREFUSED') || msg.includes('ENOTFOUND')) {
      return _nodeParseFile(filePath, opts, onProgress);
    }
    throw err;
  }
}
const { getPool, sql } = require('../db/connection');

// ── Multer storage ─────────────────────────────────────────
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const uploadDir = path.join(__dirname, '../../uploads');
    if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
    cb(null, uploadDir);
  },
  filename: (req, file, cb) => {
    const ts = Date.now();
    cb(null, `${ts}_${file.originalname}`);
  },
});

const fileFilter = (req, file, cb) => {
  const allowed = ['.xlsx', '.xls', '.xlsb', '.csv'];
  const ext = path.extname(file.originalname).toLowerCase();
  if (allowed.includes(ext)) cb(null, true);
  else cb(new Error('Only Excel (.xlsx, .xls, .xlsb) and CSV files are allowed'), false);
};

const upload = multer({ storage, fileFilter, limits: { fileSize: 200 * 1024 * 1024 } });

// ── Helpers ────────────────────────────────────────────────
async function logUpload(pool, type, fileName, total, success, failed, errors, status) {
  await pool.request()
    .input('UPLOAD_TYPE', sql.NVarChar, type)
    .input('FILE_NAME', sql.NVarChar, fileName)
    .input('TOTAL_ROWS', sql.Int, total)
    .input('SUCCESS_ROWS', sql.Int, success)
    .input('FAILED_ROWS', sql.Int, failed)
    .input('ERROR_DETAILS', sql.NVarChar(sql.MAX), errors)
    .input('STATUS', sql.NVarChar, status)
    .query(`INSERT INTO UPLOAD_LOG (UPLOAD_TYPE, FILE_NAME, TOTAL_ROWS, SUCCESS_ROWS, FAILED_ROWS, ERROR_DETAILS, STATUS)
            VALUES (@UPLOAD_TYPE, @FILE_NAME, @TOTAL_ROWS, @SUCCESS_ROWS, @FAILED_ROWS, @ERROR_DETAILS, @STATUS)`);
}

function safeDate(val) {
  if (!val) return null;
  const d = new Date(val);
  return isNaN(d.getTime()) ? null : d;
}

function safeNum(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = parseFloat(val);
  return isNaN(n) ? null : n;
}

function yesNo(val) {
  if (!val) return null;
  return String(val).trim().toUpperCase();
}

const _MONTHS = {jan:1,feb:2,mar:3,apr:4,may:5,jun:6,jul:7,aug:8,sep:9,oct:10,nov:11,dec:12};
function normalizeDate(val) {
  if (val == null) return null;
  const s = String(val).trim();
  if (!s) return null;
  // Already YYYY-MM-DD
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  // ISO datetime from ExcelJS: "2024-01-15T18:30:00.000Z"
  if (/^\d{4}-\d{2}-\d{2}T/.test(s)) return s.slice(0, 10);
  // DD-MM-YYYY or DD/MM/YYYY (Indian format, 4-digit year)
  let m = s.match(/^(\d{1,2})[-\/](\d{1,2})[-\/](\d{4})$/);
  if (m) return `${m[3]}-${m[2].padStart(2,'0')}-${m[1].padStart(2,'0')}`;
  // DD-MM-YY (2-digit year)
  m = s.match(/^(\d{1,2})[-\/](\d{1,2})[-\/](\d{2})$/);
  if (m) {
    const year = parseInt(m[3]) >= 50 ? `19${m[3]}` : `20${m[3]}`;
    return `${year}-${m[2].padStart(2,'0')}-${m[1].padStart(2,'0')}`;
  }
  // "01-Apr-2024" or "01-APR-24"
  m = s.match(/^(\d{1,2})[-\s]([a-zA-Z]{3})[-\s](\d{2,4})$/);
  if (m) {
    const mo = _MONTHS[m[2].toLowerCase()];
    if (mo) {
      const year = m[3].length === 2 ? (parseInt(m[3]) >= 50 ? `19${m[3]}` : `20${m[3]}`) : m[3];
      return `${year}-${String(mo).padStart(2,'0')}-${m[1].padStart(2,'0')}`;
    }
  }
  return null;
}

// Like normalizeDate but also handles bare Excel date serials (e.g. 45748).
// Returns a 'YYYY-MM-DD' string, or null if the value isn't a recognisable date.
function toIsoDate(val) {
  if (val === null || val === undefined || val === '') return null;
  const norm = normalizeDate(val);
  if (norm) return norm;
  const n = Number(val);
  if (Number.isFinite(n) && n > 40000 && n < 90000) { // plausible Excel serial (≈2009–2146)
    const d = new Date((n - 25569) * 86400000);        // Excel serial → JS epoch (serial 25569 = 1970-01-01)
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth()+1).padStart(2,'0')}-${String(d.getUTCDate()).padStart(2,'0')}`;
  }
  return null;
}

// ── 1. STORE MASTER UPLOAD ─────────────────────────────────
// POST /api/upload/store-master
router.delete('/store-master', asyncHandler(async (req, res) => {
  const pool = await getPool();
  await pool.request().query('TRUNCATE TABLE ST_MASTER');
  res.json({ success: true, message: 'All store master records deleted' });
}));

router.post('/store-master', upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

  const mode = (req.body.mode || 'append').toLowerCase(); // 'append' | 'truncate'
  const pool = await getPool();

  // Self-heal: ensure the columns the MERGE writes exist, so the upload works even if the
  // startup migration (connection.js REQUIRED_STM_COLS) hasn't run yet (e.g. service not
  // restarted after the schema change) or the table was recreated without them. Idempotent;
  // a missing column here otherwise surfaces as a raw "Invalid column name" → generic 500
  // "Internal server error" on the client. UPDATED_AT is set by the MERGE's UPDATE branch —
  // if the table was rebuilt without it, every store-master upload fails until it's re-added.
  for (const col of [
    { name: 'WINTER_GROUP',     def: 'NVARCHAR(50)' },
    { name: 'BK_FLD_STATUS',    def: 'NVARCHAR(50)' },
    { name: 'IS_DIMAPUR_MODEL', def: 'NVARCHAR(10)' },
    { name: 'PUJA_STAT',        def: 'NVARCHAR(50)' },
    { name: 'UPDATED_AT',       def: 'DATETIME2' },
  ]) {
    await pool.request().query(`
      IF NOT EXISTS (
        SELECT 1 FROM sys.columns
        WHERE object_id = OBJECT_ID('dbo.ST_MASTER') AND name = '${col.name}'
      )
      ALTER TABLE dbo.ST_MASTER ADD ${col.name} ${col.def};
    `);
  }

  if (mode === 'truncate') {
    await pool.request().query('TRUNCATE TABLE ST_MASTER');
  }

  const { rows } = await parseUploadedFile(req.file.path);

  const records = [];
  const errors  = [];

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const stCd = (r['ST CD'] || r['ST_CD'] || '').toString().trim();
    if (!stCd) { errors.push(`Row ${i + 2}: ST_CD is required`); continue; }

    const rawOpDate = String(r['OP-DATE'] || r['OP_DATE'] || '').trim();
    const parsedOpDate = normalizeDate(rawOpDate);
    if (rawOpDate && !parsedOpDate) errors.push(`Row ${i + 2}: OP_DATE — invalid date format "${rawOpDate}" (use DD-MM-YYYY or YYYY-MM-DD)`);

    records.push({
      ST_CD:       stCd,
      ST_NM:       (r['ST NM']       || r['ST_NM']      || '').toString().trim(),
      RDC_CD:      (r['RDC_CD']      || '').toString().trim(),
      RDC_NM:      (r['RDC_NM']      || '').toString().trim(),
      HUB_CD:      (r['HUB_CD']      || '').toString().trim(),
      HUB_NM:      (r['HUB_NM']      || '').toString().trim(),
      STATUS:      (r['STATUS']      || '').toString().trim(),
      OP_DATE:     parsedOpDate,
      AREA:        safeNum(r['AREA']),
      STATE:       (r['STATE']       || '').toString().trim(),
      CLUSTER:     (r['CLUSTER']     || '').toString().trim(),
      REF_STATE:   (r['REF STATE']   || r['REF_STATE']   || '').toString().trim(),
      REF_ST_CD:   (r['REF_ST CD']   || r['REF_ST_CD']   || '').toString().trim(),
      REF_ST_NM:   (r['REF_ST NM']   || r['REF_ST_NM']   || '').toString().trim(),
      REF_GRP_NEW: (r['REF-GRP-NEW'] || r['REF_GRP_NEW'] || '').toString().trim(),
      REF_GRP_OLD: (r['REF-GRP-OLD'] || r['REF_GRP_OLD'] || '').toString().trim(),
      D_PUJA:      yesNo(r['D.PUJA'] || r['D_PUJA']),
      DIWALI:      yesNo(r['DIWALI']),
      CHHAT:       yesNo(r['CHHAT']),
      EID:         yesNo(r['EID']),
      B_EID:       yesNo(r['B.EID']    || r['B_EID']),
      UGADI:       yesNo(r['UGADI']),
      HOLI:        yesNo(r['HOLI']),
      G_PUJA:      yesNo(r['G.PUJA']   || r['G_PUJA']),
      S_PUJA:      yesNo(r['S.PUJA']   || r['S_PUJA']),
      P_ASTHMI:    yesNo(r['P.ASTHMI'] || r['P_ASTHMI']),
      PONGAL:      yesNo(r['PONGAL']),
      RAJJO:       yesNo(r['RAJJO']),
      BIHU:        yesNo(r['BIHU']),
      CHAITRO:     yesNo(r['CHAITRO']),
      APF:         safeNum(r['APF']),
      WINTER_GROUP:     (r['WINTER GROUP']     || r['WINTER_GROUP']     || '').toString().trim(),
      BK_FLD_STATUS:    (r['BK FLD STATUS']    || r['BK_FLD_STATUS']    || r['BOOK-FOLD'] || '').toString().trim(),
      IS_DIMAPUR_MODEL: (r['IS DIMAPUR MODEL'] || r['IS_DIMAPUR_MODEL'] || r['DIMAPUR MODEL'] || '').toString().trim(),
      // PUJA / NON PUJA — the ST-MASTER workbook carries this per fiscal year ("PUJA STAT"
      // repeated once per year block); a blank never overwrites the stored value (see MERGE).
      PUJA_STAT:        (r['PUJA STAT']        || r['PUJA_STAT']        || '').toString().trim().toUpperCase(),
    });
  }

  let success = 0, failed = errors.length;
  if (records.length > 0) {
    // Some ST_MASTER schemas (recreated by the DEMANFORCASTING ETL) omit UPDATED_AT — only stamp it
    // when the column actually exists, so the upload never fails with "Invalid column name 'UPDATED_AT'".
    const hasUpdatedAt = (await pool.request().query(
      `SELECT 1 FROM sys.columns WHERE object_id=OBJECT_ID('dbo.ST_MASTER') AND name='UPDATED_AT'`
    )).recordset.length > 0;
    const mergeRes = await pool.request()
      .input('json', sql.NVarChar(sql.MAX), JSON.stringify(records))
      .query(`
        MERGE ST_MASTER AS t
        USING (
          SELECT ST_CD, ST_NM, RDC_CD, RDC_NM, HUB_CD, HUB_NM, STATUS,
                 TRY_CAST(OP_DATE AS DATE) AS OP_DATE, TRY_CAST(AREA AS DECIMAL(18,2)) AS AREA,
                 STATE, CLUSTER, REF_STATE,
                 REF_ST_CD, REF_ST_NM, REF_GRP_NEW, REF_GRP_OLD,
                 D_PUJA, DIWALI, CHHAT, EID, B_EID, UGADI, HOLI,
                 G_PUJA, S_PUJA, P_ASTHMI, PONGAL, RAJJO, BIHU, CHAITRO,
                 TRY_CAST(APF AS DECIMAL(18,6)) AS APF,
                 WINTER_GROUP, BK_FLD_STATUS, IS_DIMAPUR_MODEL, PUJA_STAT
          FROM OPENJSON(@json) WITH (
            ST_CD NVARCHAR(10) '$.ST_CD', ST_NM NVARCHAR(100) '$.ST_NM',
            RDC_CD NVARCHAR(10) '$.RDC_CD', RDC_NM NVARCHAR(100) '$.RDC_NM',
            HUB_CD NVARCHAR(10) '$.HUB_CD', HUB_NM NVARCHAR(100) '$.HUB_NM',
            STATUS NVARCHAR(10) '$.STATUS', OP_DATE NVARCHAR(30) '$.OP_DATE',
            AREA NVARCHAR(50) '$.AREA', STATE NVARCHAR(100) '$.STATE',
            CLUSTER NVARCHAR(50) '$.CLUSTER',
            REF_STATE NVARCHAR(100) '$.REF_STATE',
            REF_ST_CD NVARCHAR(10) '$.REF_ST_CD', REF_ST_NM NVARCHAR(100) '$.REF_ST_NM',
            REF_GRP_NEW NVARCHAR(50) '$.REF_GRP_NEW', REF_GRP_OLD NVARCHAR(50) '$.REF_GRP_OLD',
            D_PUJA NVARCHAR(5) '$.D_PUJA', DIWALI NVARCHAR(5) '$.DIWALI',
            CHHAT NVARCHAR(5) '$.CHHAT', EID NVARCHAR(5) '$.EID',
            B_EID NVARCHAR(5) '$.B_EID', UGADI NVARCHAR(5) '$.UGADI',
            HOLI NVARCHAR(5) '$.HOLI', G_PUJA NVARCHAR(5) '$.G_PUJA',
            S_PUJA NVARCHAR(5) '$.S_PUJA', P_ASTHMI NVARCHAR(5) '$.P_ASTHMI',
            PONGAL NVARCHAR(5) '$.PONGAL', RAJJO NVARCHAR(5) '$.RAJJO',
            BIHU NVARCHAR(5) '$.BIHU', CHAITRO NVARCHAR(5) '$.CHAITRO',
            APF NVARCHAR(30) '$.APF',
            WINTER_GROUP NVARCHAR(50) '$.WINTER_GROUP',
            BK_FLD_STATUS NVARCHAR(50) '$.BK_FLD_STATUS',
            IS_DIMAPUR_MODEL NVARCHAR(10) '$.IS_DIMAPUR_MODEL',
            PUJA_STAT NVARCHAR(50) '$.PUJA_STAT'
          )
        ) AS s ON t.ST_CD = s.ST_CD
        WHEN MATCHED THEN UPDATE SET
          ST_NM=s.ST_NM, RDC_CD=s.RDC_CD, RDC_NM=s.RDC_NM, HUB_CD=s.HUB_CD,
          HUB_NM=s.HUB_NM, STATUS=s.STATUS, OP_DATE=s.OP_DATE, AREA=s.AREA,
          STATE=s.STATE, CLUSTER=s.CLUSTER, REF_STATE=s.REF_STATE,
          REF_ST_CD=s.REF_ST_CD, REF_ST_NM=s.REF_ST_NM,
          REF_GRP_NEW=s.REF_GRP_NEW, REF_GRP_OLD=s.REF_GRP_OLD,
          D_PUJA=s.D_PUJA, DIWALI=s.DIWALI,
          CHHAT=s.CHHAT, EID=s.EID,
          B_EID=s.B_EID, UGADI=s.UGADI, HOLI=s.HOLI, G_PUJA=s.G_PUJA, S_PUJA=s.S_PUJA,
          P_ASTHMI=s.P_ASTHMI, PONGAL=s.PONGAL, RAJJO=s.RAJJO, BIHU=s.BIHU,
          CHAITRO=s.CHAITRO, APF=s.APF,
          WINTER_GROUP=s.WINTER_GROUP, BK_FLD_STATUS=s.BK_FLD_STATUS, IS_DIMAPUR_MODEL=s.IS_DIMAPUR_MODEL,
          -- PUJA_STAT lives in a per-year block of the source workbook, so most uploaded
          -- files don't carry it (or carry a blank current-year column). Keep the stored
          -- value in that case instead of wiping it.
          PUJA_STAT=ISNULL(NULLIF(s.PUJA_STAT,''), t.PUJA_STAT)${hasUpdatedAt ? ',\n          UPDATED_AT=GETDATE()' : ''}
        WHEN NOT MATCHED THEN INSERT
          (ST_CD,ST_NM,RDC_CD,RDC_NM,HUB_CD,HUB_NM,STATUS,OP_DATE,AREA,STATE,CLUSTER,
           REF_STATE,REF_ST_CD,REF_ST_NM,REF_GRP_NEW,REF_GRP_OLD,
           D_PUJA,DIWALI,CHHAT,EID,B_EID,UGADI,HOLI,G_PUJA,S_PUJA,P_ASTHMI,
           PONGAL,RAJJO,BIHU,CHAITRO,APF,
           WINTER_GROUP,BK_FLD_STATUS,IS_DIMAPUR_MODEL,PUJA_STAT)
        VALUES
          (s.ST_CD,s.ST_NM,s.RDC_CD,s.RDC_NM,s.HUB_CD,s.HUB_NM,s.STATUS,s.OP_DATE,s.AREA,s.STATE,s.CLUSTER,
           s.REF_STATE,s.REF_ST_CD,s.REF_ST_NM,s.REF_GRP_NEW,s.REF_GRP_OLD,
           s.D_PUJA,s.DIWALI,s.CHHAT,s.EID,s.B_EID,s.UGADI,s.HOLI,s.G_PUJA,s.S_PUJA,s.P_ASTHMI,
           s.PONGAL,s.RAJJO,s.BIHU,s.CHAITRO,s.APF,
           s.WINTER_GROUP,s.BK_FLD_STATUS,s.IS_DIMAPUR_MODEL,NULLIF(s.PUJA_STAT,''));
      `);
    success = (mergeRes.rowsAffected || [0]).reduce((a, b) => a + b, 0);
  }

  fs.unlink(req.file.path, () => {});
  const status = failed === 0 ? 'COMPLETED' : success === 0 ? 'FAILED' : 'PARTIAL';
  await logUpload(pool, 'ST_MASTER', req.file.originalname, rows.length, success, failed, errors.slice(0, 100).join('\n'), status);

  res.json({ total: rows.length, success, failed, errors: errors.slice(0, 20), status });
}));

// ── 1b. STORE MASTER — UPDATE OP_DATE ONLY ─────────────────
// POST /api/upload/store-master/update-op-date
// CSV must have: ST_CD, OP_DATE   (only these two columns are touched)
router.post('/store-master/update-op-date', upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

  const pool = await getPool();
  const { rows } = await parseUploadedFile(req.file.path);

  const records = [];
  const errors  = [];

  for (let i = 0; i < rows.length; i++) {
    const r     = rows[i];
    const stCd  = (r['ST_CD'] || r['ST CD'] || '').toString().trim();
    if (!stCd) { errors.push(`Row ${i + 2}: ST_CD is required`); continue; }

    const rawDate   = String(r['OP_DATE'] || r['OP-DATE'] || '').trim();
    const parsedDate = normalizeDate(rawDate);
    if (rawDate && !parsedDate) {
      errors.push(`Row ${i + 2}: OP_DATE — invalid date format "${rawDate}" (use DD-MM-YYYY or YYYY-MM-DD)`);
      continue; // skip row — don't store a NULL when user clearly intended a date
    }

    records.push({ ST_CD: stCd, OP_DATE: parsedDate });
  }

  let success = 0, failed = errors.length;
  if (records.length > 0) {
    const upd = await pool.request()
      .input('json', sql.NVarChar(sql.MAX), JSON.stringify(records))
      .query(`
        UPDATE t
        SET t.OP_DATE = TRY_CAST(s.OP_DATE AS DATE), t.UPDATED_AT = GETDATE()
        FROM ST_MASTER t
        JOIN (
          SELECT ST_CD, OP_DATE
          FROM OPENJSON(@json) WITH (
            ST_CD   NVARCHAR(10)  '$.ST_CD',
            OP_DATE NVARCHAR(30)  '$.OP_DATE'
          )
        ) s ON t.ST_CD = s.ST_CD;
      `);
    success = (upd.rowsAffected || [0]).reduce((a, b) => a + b, 0);
    failed += records.length - success; // rows where ST_CD didn't match any store
  }

  fs.unlink(req.file.path, () => {});
  const status = failed === 0 ? 'COMPLETED' : success === 0 ? 'FAILED' : 'PARTIAL';
  await logUpload(pool, 'ST_MASTER_OP_DATE', req.file.originalname, rows.length, success, failed, errors.slice(0, 100).join('\n'), status);

  res.json({ total: rows.length, success, failed, errors: errors.slice(0, 20), status });
}));

// ── GENERIC PREVIEW ────────────────────────────────────────
// Rows parsed for a preview. The response reports `capped` when the file reached this, so the
// UI can say "50+" rather than presenting the cap as the file's size.
const PREVIEW_MAX_ROWS = 50;

// POST /api/upload/preview  — parse file, return first 20 rows + headers (no DB write)
router.post('/preview', upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  let headers, rows;
  try {
    // Preview only shows the first 20 rows — cap the parse so a large multi-sheet .xlsb isn't
    // loaded whole into memory (which OOM-kills the parser worker → 500 "Internal Server Error").
    ({ headers, rows } = await parseUploadedFile(req.file.path, { maxRows: PREVIEW_MAX_ROWS }));
  } catch (err) {
    fs.unlink(req.file.path, () => {});
    const msg = err.message || '';
    const friendly = (msg.includes('fetch failed') || msg.includes('ECONNREFUSED') || msg.includes('ENOTFOUND'))
      ? 'File parser service is unavailable — please try again in a moment.'
      : msg.length > 300 ? msg.slice(0, 300) + '…' : msg || 'Failed to parse file';
    return res.status(422).json({ error: friendly });
  }
  fs.unlink(req.file.path, () => {});
  const preview = rows.slice(0, 20).map(r => {
    const out = {};
    for (const h of headers) out[h] = r[h] != null ? String(r[h]) : '';
    return out;
  });
  // `total` IS NOT THE FILE'S ROW COUNT when the parse hit the cap — it is the cap. Reporting
  // it bare read as "your file holds 49 rows" for a 401-row National Model, which is exactly
  // how a good upload gets mistaken for a broken one. Counting the file properly would mean
  // parsing it whole, which is what the cap exists to prevent, so say it is a floor instead.
  res.json({ headers, rows: preview, total: rows.length,
             capped: rows.length >= PREVIEW_MAX_ROWS, cap: PREVIEW_MAX_ROWS });
}));

// ── 2. PRODUCT MASTER UPLOAD ───────────────────────────────
router.delete('/product-master', asyncHandler(async (req, res) => {
  const pool = await getPool();
  await pool.request().query('TRUNCATE TABLE PRODUCT_MASTER');
  res.json({ success: true, message: 'All product master records deleted' });
}));

// POST /api/upload/product-master
router.post('/product-master', upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

  const mode = (req.body.mode || 'append').toLowerCase();
  const pool = await getPool();

  if (mode === 'truncate') {
    await pool.request().query('TRUNCATE TABLE PRODUCT_MASTER');
  }

  const { rows } = await parseUploadedFile(req.file.path);

  // ── Dynamic column mapping ──────────────────────────────────────────────
  // Match the file's headers to the columns that ACTUALLY EXIST in PRODUCT_MASTER (by normalised
  // name), so any column — including ones added later via Table Management (e.g. BOOK_FOLD_*) — is
  // populated from the file automatically, instead of a fixed hardcoded list.
  const colRes = await pool.request().query(`
    SELECT c.name, ty.name AS base_type, c.max_length, c.precision, c.scale
    FROM sys.columns c JOIN sys.types ty ON ty.user_type_id = c.user_type_id
    WHERE c.object_id = OBJECT_ID('dbo.PRODUCT_MASTER') ORDER BY c.column_id`);
  const liveCols = colRes.recordset;
  const SKIP = new Set(['ID', '_ROW_ID', 'CREATED_AT', 'UPDATED_AT']);   // never taken from the file
  const nrm = s => String(s).trim().toUpperCase().replace(/[\s\-.]+/g, '_');
  const byNorm = new Map(liveCols.filter(c => !SKIP.has(c.name.toUpperCase())).map(c => [nrm(c.name), c]));
  // Friendly header aliases → canonical column name.
  const ALIAS = {
    SEGMENT: 'SEG', DIVISION: 'DIV', SUB_DIVISION: 'SUB_DIV', SUBDIVISION: 'SUB_DIV', SUBDIV: 'SUB_DIV',
    MAJ_CAT_CD: 'MAJ_CAT', MAJOR_CATEGORY: 'MAJ_CAT', '7_FT_DENSITY': 'DENSITY_7FT', ACC_DENSTIY: 'ACC_DENSITY',
  };
  const fileHeaders = rows.length ? Object.keys(rows[0]) : [];
  const seen = new Set();
  const mapping = [];   // { header, col }
  for (const h of fileHeaders) {
    let n = nrm(h); if (ALIAS[n]) n = ALIAS[n];
    const col = byNorm.get(n);
    if (col && !seen.has(col.name)) { mapping.push({ header: h, col }); seen.add(col.name); }
  }
  if (!seen.has('MAJ_CAT')) { fs.unlink(req.file.path, () => {}); return res.status(400).json({ error: 'File must include a MAJ_CAT column.' }); }
  // Ensure the SSN merge-key is present (defaults to '' when absent — preserves prior merge behaviour).
  if (!seen.has('SSN') && byNorm.has('SSN')) { mapping.push({ header: null, col: byNorm.get('SSN') }); seen.add('SSN'); }

  const isNum  = t => /int|decimal|numeric|float|real|money|bit/i.test(t);
  const isDate = t => /date|time/i.test(t);
  const fmtType = c => {
    const t = c.base_type.toUpperCase();
    if (['NVARCHAR', 'NCHAR'].includes(t)) return `${t}(${c.max_length === -1 ? 'MAX' : c.max_length / 2})`;
    if (['VARCHAR', 'CHAR', 'VARBINARY', 'BINARY'].includes(t)) return `${t}(${c.max_length === -1 ? 'MAX' : c.max_length})`;
    if (['DECIMAL', 'NUMERIC'].includes(t)) return `${t}(${c.precision},${c.scale})`;
    return t;
  };
  const castExpr = m => (isNum(m.col.base_type) || isDate(m.col.base_type))
    ? `TRY_CAST([${m.col.name}] AS ${fmtType(m.col)})` : `[${m.col.name}]`;

  const records = [];
  const errors  = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const rec = {};
    for (const m of mapping) {
      const v = m.header == null ? '' : r[m.header];
      rec[m.col.name] = v == null ? '' : (typeof v === 'string' ? v.trim() : v);
    }
    const majCat = String(rec.MAJ_CAT || '').trim();
    if (!majCat) { errors.push(`Row ${i + 2}: MAJ_CAT is required`); continue; }
    rec.MAJ_CAT = majCat;
    records.push(rec);
  }

  let success = 0, failed = errors.length;
  if (records.length > 0) {
    const keyCols  = ['MAJ_CAT', 'SSN'].filter(k => seen.has(k));
    const allNames = mapping.map(m => m.col.name);
    const valCols  = allNames.filter(n => !keyCols.includes(n));
    const hasUpdatedAt = liveCols.some(c => c.name.toUpperCase() === 'UPDATED_AT');
    const openjson   = mapping.map(m => `[${m.col.name}] NVARCHAR(MAX) '$.${m.col.name}'`).join(',\n            ');
    const selectList = mapping.map(m => `${castExpr(m)} AS [${m.col.name}]`).join(',\n                 ');
    const onClause   = keyCols.map(k => `t.[${k}] = s.[${k}]`).join(' AND ');
    const setClause  = valCols.map(n => `[${n}]=s.[${n}]`).concat(hasUpdatedAt ? ['UPDATED_AT=GETDATE()'] : []).join(', ');
    const mergeRes = await pool.request()
      .input('json', sql.NVarChar(sql.MAX), JSON.stringify(records))
      .query(`
        MERGE PRODUCT_MASTER AS t
        USING (
          SELECT ${selectList}
          FROM OPENJSON(@json) WITH (
            ${openjson}
          )
        ) AS s ON ${onClause}
        ${valCols.length ? `WHEN MATCHED THEN UPDATE SET ${setClause}` : ''}
        WHEN NOT MATCHED THEN INSERT (${allNames.map(n => `[${n}]`).join(', ')})
        VALUES (${allNames.map(n => `s.[${n}]`).join(', ')});
      `);
    success = (mergeRes.rowsAffected || [0]).reduce((a, b) => a + b, 0);
  }

  fs.unlink(req.file.path, () => {});
  const status = failed === 0 ? 'COMPLETED' : success === 0 ? 'FAILED' : 'PARTIAL';
  await logUpload(pool, 'PRODUCT_MASTER', req.file.originalname, rows.length, success, failed, errors.slice(0, 100).join('\n'), status);

  res.json({ total: rows.length, success, failed, errors: errors.slice(0, 20), status });
}));


// ── 4. SYNC REF DATA  (DataV2 → local AUTO_DISPLAY_PLAN_REF_DATA) ─────────
// POST /api/upload/sync-ref-data   body: { fy, fy_week? }
router.post('/sync-ref-data', asyncHandler(async (req, res) => {
  const { fy, fy_week } = req.body;
  if (!fy) return res.status(400).json({ error: 'fy is required' });

  const pool = await getPool();

  // Reject if already running
  const running = await pool.request().query(
    `SELECT TOP 1 1 AS r FROM dbo.REF_SYNC_LOG WHERE STATUS='RUNNING'`
  );
  if (running.recordset.length) {
    return res.status(409).json({ error: 'A sync is already running — check status first' });
  }

  const fyClean  = String(fy).replace(/'/g, "''");
  const weekInt  = fy_week ? parseInt(fy_week, 10) : null;
  const weekFilter = weekInt ? `AND FY_WEEK = ${weekInt}` : '';

  // Create log entry
  const logRes = await pool.request()
    .input('FY',      sql.NVarChar(20), fyClean)
    .input('FY_WEEK', sql.Int,          weekInt)
    .query(`INSERT INTO dbo.REF_SYNC_LOG (FY, FY_WEEK) OUTPUT INSERTED.ID VALUES (@FY, @FY_WEEK)`);
  const logId = logRes.recordset[0].ID;

  res.json({ message: 'Sync started', logId, fy: fyClean, fy_week: weekInt });

  setImmediate(async () => {
    try {
      const t0 = Date.now();

      const mergeSql = `
        MERGE dbo.AUTO_DISPLAY_PLAN_REF_DATA AS target
        USING (
          -- Deduplicate source: MERGE requires at most one source row per target key.
          -- If DataV2 has duplicate (FY_YEAR,FY_WEEK,ST_CD,MAJ_CAT) rows,
          -- pick the one with the latest UPDATE_DT (ties broken by highest FY_WEEK).
          SELECT FY_YEAR, FY_WEEK, WK_START_DT, WK_END_DT, ST_CD, MAJ_CAT,
                 LYSP_SALE_Q, LYSP_SALE_V, LYSP_GM_VAL, LYSP_AVG_STK_Q, LYSP_AVG_STK_V,
                 ACT_SALE_Q,  ACT_SALE_V,  GM_VAL,      AVG_STK_Q,      AVG_STK_V, UPDATE_DT
          FROM (
            SELECT FY_YEAR, FY_WEEK, WK_START_DT, WK_END_DT, ST_CD, MAJ_CAT,
                   LYSP_SALE_Q, LYSP_SALE_V, LYSP_GM_VAL, LYSP_AVG_STK_Q, LYSP_AVG_STK_V,
                   ACT_SALE_Q,  ACT_SALE_V,  GM_VAL,      AVG_STK_Q,      AVG_STK_V, UPDATE_DT,
                   ROW_NUMBER() OVER (
                     PARTITION BY FY_YEAR, FY_WEEK, ST_CD, MAJ_CAT
                     ORDER BY UPDATE_DT DESC
                   ) AS _rn
            FROM DataV2.dbo.AUTO_DISPLAY_PLAN_REF_DATA WITH (NOLOCK)
            WHERE FY_YEAR = '${fyClean}' ${weekFilter}
              AND ST_CD   IS NOT NULL AND ST_CD   <> ''
              AND MAJ_CAT IS NOT NULL AND MAJ_CAT <> ''
              AND FY_WEEK IS NOT NULL
          ) _src
          WHERE _rn = 1
        ) AS source ON (
              target.FY_YEAR = source.FY_YEAR
          AND target.FY_WEEK = source.FY_WEEK
          AND target.ST_CD   = source.ST_CD
          AND target.MAJ_CAT = source.MAJ_CAT
        )
        WHEN MATCHED THEN UPDATE SET
          target.WK_START_DT    = source.WK_START_DT,
          target.WK_END_DT      = source.WK_END_DT,
          target.LYSP_SALE_Q    = source.LYSP_SALE_Q,
          target.LYSP_SALE_V    = source.LYSP_SALE_V,
          target.LYSP_GM_VAL    = source.LYSP_GM_VAL,
          target.LYSP_AVG_STK_Q = source.LYSP_AVG_STK_Q,
          target.LYSP_AVG_STK_V = source.LYSP_AVG_STK_V,
          target.ACT_SALE_Q     = source.ACT_SALE_Q,
          target.ACT_SALE_V     = source.ACT_SALE_V,
          target.GM_VAL         = source.GM_VAL,
          target.AVG_STK_Q      = source.AVG_STK_Q,
          target.AVG_STK_V      = source.AVG_STK_V,
          target.UPDATE_DT      = source.UPDATE_DT,
          target.SYNCED_AT      = GETDATE()
        WHEN NOT MATCHED THEN INSERT (
          FY_YEAR, FY_WEEK, WK_START_DT, WK_END_DT, ST_CD, MAJ_CAT,
          LYSP_SALE_Q, LYSP_SALE_V, LYSP_GM_VAL, LYSP_AVG_STK_Q, LYSP_AVG_STK_V,
          ACT_SALE_Q, ACT_SALE_V, GM_VAL, AVG_STK_Q, AVG_STK_V, UPDATE_DT, SYNCED_AT
        ) VALUES (
          source.FY_YEAR, source.FY_WEEK, source.WK_START_DT, source.WK_END_DT, source.ST_CD, source.MAJ_CAT,
          source.LYSP_SALE_Q, source.LYSP_SALE_V, source.LYSP_GM_VAL, source.LYSP_AVG_STK_Q, source.LYSP_AVG_STK_V,
          source.ACT_SALE_Q, source.ACT_SALE_V, source.GM_VAL, source.AVG_STK_Q, source.AVG_STK_V, source.UPDATE_DT, GETDATE()
        );
      `;

      const mergeRes = await pool.request().query(mergeSql);
      const rows = (mergeRes.rowsAffected || [0]).reduce((a, b) => a + b, 0);
      console.log(`[sync-ref-data] logId=${logId} DONE in ${Date.now()-t0}ms rows=${rows}`);

      await pool.request()
        .input('ID',   sql.Int, logId)
        .input('ROWS', sql.Int, rows)
        .query(`UPDATE dbo.REF_SYNC_LOG SET STATUS='DONE', ROWS_SYNCED=@ROWS, COMPLETED_AT=GETDATE() WHERE ID=@ID`);
    } catch (err) {
      console.error('[sync-ref-data] failed:', err.message);
      await pool.request()
        .input('ID',  sql.Int,           logId)
        .input('ERR', sql.NVarChar(sql.MAX), err.message)
        .query(`UPDATE dbo.REF_SYNC_LOG SET STATUS='FAILED', ERROR_MSG=@ERR, COMPLETED_AT=GETDATE() WHERE ID=@ID`)
        .catch(() => {});
    }
  });
}));

// GET /api/upload/sync-ref-data-weeks?fy=X  – distinct weeks for a FY from DataV2
router.get('/sync-ref-data-weeks', asyncHandler(async (req, res) => {
  const pool = await getPool();
  const fy = req.query.fy || '';
  if (!fy) return res.json([]);
  const fyClean = fy.replace(/'/g, "''");
  const result = await pool.request().query(
    `SELECT DISTINCT FY_WEEK
     FROM DataV2.dbo.AUTO_DISPLAY_PLAN_REF_DATA WITH (NOLOCK)
     WHERE FY_YEAR = '${fyClean}' AND FY_WEEK IS NOT NULL
     ORDER BY FY_WEEK`
  );
  // Return as integer array — frontend formats as WK-N
  res.json(result.recordset.map(r => r.FY_WEEK));
}));

// GET /api/upload/sync-ref-data-fys  – available FYs from DataV2 (source) + local
router.get('/sync-ref-data-fys', asyncHandler(async (req, res) => {
  const pool = await getPool();
  const result = await pool.request().query(`
    SELECT DISTINCT FY_YEAR AS FY
    FROM DataV2.dbo.AUTO_DISPLAY_PLAN_REF_DATA WITH (NOLOCK)
    WHERE FY_YEAR IS NOT NULL AND FY_YEAR <> ''
    UNION
    SELECT DISTINCT FY_YEAR
    FROM dbo.AUTO_DISPLAY_PLAN_REF_DATA WITH (NOLOCK)
    WHERE FY_YEAR IS NOT NULL AND FY_YEAR <> ''
    ORDER BY FY DESC
  `);
  res.json(result.recordset.map(r => r.FY));
}));

// GET /api/upload/sync-ref-data-status  – last 10 sync log entries
router.get('/sync-ref-data-status', asyncHandler(async (req, res) => {
  const pool = await getPool();
  const result = await pool.request().query(
    `SELECT TOP 10 ID, FY, FY_WEEK, STATUS, ROWS_SYNCED, ERROR_MSG, STARTED_AT, COMPLETED_AT
     FROM dbo.REF_SYNC_LOG ORDER BY STARTED_AT DESC`
  );
  res.json(result.recordset);
}));

// GET /api/upload/sync-ref-data-count  – local table row count + last synced
router.get('/sync-ref-data-count', asyncHandler(async (req, res) => {
  const pool = await getPool();
  const result = await pool.request().query(`
    DECLARE @latest_fy NVARCHAR(20) =
      (SELECT TOP 1 FY_YEAR FROM dbo.AUTO_DISPLAY_PLAN_REF_DATA
       ORDER BY SYNCED_AT DESC);

    SELECT
      COUNT(*)                        AS total_rows,
      MAX(SYNCED_AT)                  AS last_synced,
      COUNT(DISTINCT FY_YEAR)         AS fy_count,
      @latest_fy                      AS latest_fy,
      (SELECT COUNT(DISTINCT FY_WEEK)
       FROM dbo.AUTO_DISPLAY_PLAN_REF_DATA
       WHERE FY_YEAR = @latest_fy)    AS week_count
    FROM dbo.AUTO_DISPLAY_PLAN_REF_DATA;
  `);
  res.json(result.recordset[0]);
}));

// ── Month-Wise Ref Data Sync ───────────────────────────────

// GET /api/upload/sync-month-ref-fys
router.get('/sync-month-ref-fys', asyncHandler(async (req, res) => {
  const pool = await getPool();
  // Query DataV2 source first; fall back to local if source fails
  try {
    const r = await pool.request().query(`
      SELECT DISTINCT FY_YEAR AS FY
      FROM DataV2.dbo.AUTO_DISP_PLAN_MONTH_WISE_REF_DATA WITH (NOLOCK)
      WHERE FY_YEAR IS NOT NULL AND FY_YEAR <> ''
      ORDER BY FY DESC
    `);
    if (r.recordset.length) return res.json(r.recordset.map(x => x.FY));
  } catch (_) {}
  // Fallback: local table (exists after first sync)
  try {
    const r = await pool.request().query(`
      SELECT DISTINCT FY_YEAR AS FY
      FROM dbo.AUTO_DISP_PLAN_MONTH_WISE_REF_DATA WITH (NOLOCK)
      WHERE FY_YEAR IS NOT NULL AND FY_YEAR <> ''
      ORDER BY FY DESC
    `);
    res.json(r.recordset.map(x => x.FY));
  } catch (_) { res.json([]); }
}));

// GET /api/upload/sync-month-ref-status
router.get('/sync-month-ref-status', asyncHandler(async (req, res) => {
  const pool = await getPool();
  try {
    const result = await pool.request().query(
      `SELECT TOP 10 ID, FY, STATUS, ROWS_SYNCED, ERROR_MSG, STARTED_AT, COMPLETED_AT
       FROM dbo.MONTH_WISE_REF_SYNC_LOG ORDER BY STARTED_AT DESC`
    );
    res.json(result.recordset);
  } catch (_) { res.json([]); }
}));

// GET /api/upload/sync-month-ref-count
router.get('/sync-month-ref-count', asyncHandler(async (req, res) => {
  const pool = await getPool();
  try {
    const result = await pool.request().query(`
      SELECT
        COUNT(*)                AS total_rows,
        MAX(SYNCED_AT)          AS last_synced,
        COUNT(DISTINCT FY_YEAR) AS fy_count
      FROM dbo.AUTO_DISP_PLAN_MONTH_WISE_REF_DATA
    `);
    res.json(result.recordset[0]);
  } catch (_) { res.json({ total_rows: 0, fy_count: 0, last_synced: null }); }
}));

// POST /api/upload/sync-month-ref-data
router.post('/sync-month-ref-data', asyncHandler(async (req, res) => {
  const { fy } = req.body;
  if (!fy) return res.status(400).json({ error: 'fy is required' });

  const pool = await getPool();

  // Ensure tables exist
  await pool.request().query(`
    IF NOT EXISTS (SELECT * FROM sysobjects WHERE name='AUTO_DISP_PLAN_MONTH_WISE_REF_DATA' AND xtype='U')
    CREATE TABLE dbo.AUTO_DISP_PLAN_MONTH_WISE_REF_DATA (
      ID             INT IDENTITY(1,1) PRIMARY KEY,
      FY_YEAR        NVARCHAR(20),
      FY_MONTH       INT,
      MONTH_DATE     DATE,
      MONTH_NAME     NVARCHAR(20),
      ST_CD          NVARCHAR(20),
      MAJ_CAT        NVARCHAR(200),
      ACT_SALE_Q     DECIMAL(18,4),
      ACT_SALE_V     DECIMAL(18,4),
      ACT_GM_VAL     DECIMAL(18,4),
      ACT_AVG_STK_Q  DECIMAL(18,4),
      ACT_AVG_STK_V  DECIMAL(18,4),
      LYSP_SALE_Q    DECIMAL(18,4),
      LYSP_SALE_V    DECIMAL(18,4),
      LYSP_GM_VAL    DECIMAL(18,4),
      LYSP_AVG_STK_Q DECIMAL(18,4),
      LYSP_AVG_STK_V DECIMAL(18,4),
      CREATE_DT      DATETIME,
      UPDATE_DT      DATETIME,
      SYNCED_AT      DATETIME DEFAULT GETDATE()
    )
  `);
  await pool.request().query(`
    IF NOT EXISTS (SELECT * FROM sysobjects WHERE name='MONTH_WISE_REF_SYNC_LOG' AND xtype='U')
    CREATE TABLE dbo.MONTH_WISE_REF_SYNC_LOG (
      ID           INT IDENTITY(1,1) PRIMARY KEY,
      FY           NVARCHAR(20),
      STATUS       NVARCHAR(20)  DEFAULT 'RUNNING',
      ROWS_SYNCED  INT,
      ERROR_MSG    NVARCHAR(MAX),
      STARTED_AT   DATETIME      DEFAULT GETDATE(),
      COMPLETED_AT DATETIME
    )
  `);

  const running = await pool.request().query(
    `SELECT TOP 1 1 AS r FROM dbo.MONTH_WISE_REF_SYNC_LOG WHERE STATUS='RUNNING'`
  );
  if (running.recordset.length) {
    return res.status(409).json({ error: 'A sync is already running — check status first' });
  }

  const fyClean = String(fy).replace(/'/g, "''");
  const logRes  = await pool.request()
    .input('FY', sql.NVarChar(20), fyClean)
    .query(`INSERT INTO dbo.MONTH_WISE_REF_SYNC_LOG (FY) OUTPUT INSERTED.ID VALUES (@FY)`);
  const logId = logRes.recordset[0].ID;

  res.json({ message: 'Sync started', logId, fy: fyClean });

  setImmediate(async () => {
    try {
      const t0 = Date.now();
      const mergeSql = `
        MERGE dbo.AUTO_DISP_PLAN_MONTH_WISE_REF_DATA AS target
        USING (
          SELECT FY_YEAR, FY_MONTH, MONTH_DATE, MONTH_NAME, ST_CD, MAJ_CAT,
                 ACT_SALE_Q, ACT_SALE_V, ACT_GM_VAL, ACT_AVG_STK_Q, ACT_AVG_STK_V,
                 LYSP_SALE_Q, LYSP_SALE_V, LYSP_GM_VAL, LYSP_AVG_STK_Q, LYSP_AVG_STK_V,
                 CREATE_DT, UPDATE_DT
          FROM (
            SELECT FY_YEAR, FY_MONTH, MONTH_DATE, MONTH_NAME, ST_CD, MAJ_CAT,
                   ACT_SALE_Q, ACT_SALE_V, ACT_GM_VAL, ACT_AVG_STK_Q, ACT_AVG_STK_V,
                   LYSP_SALE_Q, LYSP_SALE_V, LYSP_GM_VAL, LYSP_AVG_STK_Q, LYSP_AVG_STK_V,
                   CREATE_DT, UPDATE_DT,
                   ROW_NUMBER() OVER (
                     PARTITION BY FY_YEAR, FY_MONTH, ST_CD, MAJ_CAT
                     ORDER BY UPDATE_DT DESC
                   ) AS _rn
            FROM DataV2.dbo.AUTO_DISP_PLAN_MONTH_WISE_REF_DATA WITH (NOLOCK)
            WHERE FY_YEAR  = '${fyClean}'
              AND ST_CD    IS NOT NULL AND ST_CD    <> ''
              AND MAJ_CAT  IS NOT NULL AND MAJ_CAT  <> ''
              AND FY_MONTH IS NOT NULL
          ) _src
          WHERE _rn = 1
        ) AS source ON (
              target.FY_YEAR  = source.FY_YEAR
          AND target.FY_MONTH = source.FY_MONTH
          AND target.ST_CD    = source.ST_CD
          AND target.MAJ_CAT  = source.MAJ_CAT
        )
        WHEN MATCHED THEN UPDATE SET
          target.MONTH_DATE     = source.MONTH_DATE,
          target.MONTH_NAME     = source.MONTH_NAME,
          target.ACT_SALE_Q     = source.ACT_SALE_Q,
          target.ACT_SALE_V     = source.ACT_SALE_V,
          target.ACT_GM_VAL     = source.ACT_GM_VAL,
          target.ACT_AVG_STK_Q  = source.ACT_AVG_STK_Q,
          target.ACT_AVG_STK_V  = source.ACT_AVG_STK_V,
          target.LYSP_SALE_Q    = source.LYSP_SALE_Q,
          target.LYSP_SALE_V    = source.LYSP_SALE_V,
          target.LYSP_GM_VAL    = source.LYSP_GM_VAL,
          target.LYSP_AVG_STK_Q = source.LYSP_AVG_STK_Q,
          target.LYSP_AVG_STK_V = source.LYSP_AVG_STK_V,
          target.CREATE_DT      = source.CREATE_DT,
          target.UPDATE_DT      = source.UPDATE_DT,
          target.SYNCED_AT      = GETDATE()
        WHEN NOT MATCHED THEN INSERT (
          FY_YEAR, FY_MONTH, MONTH_DATE, MONTH_NAME, ST_CD, MAJ_CAT,
          ACT_SALE_Q, ACT_SALE_V, ACT_GM_VAL, ACT_AVG_STK_Q, ACT_AVG_STK_V,
          LYSP_SALE_Q, LYSP_SALE_V, LYSP_GM_VAL, LYSP_AVG_STK_Q, LYSP_AVG_STK_V,
          CREATE_DT, UPDATE_DT, SYNCED_AT
        ) VALUES (
          source.FY_YEAR, source.FY_MONTH, source.MONTH_DATE, source.MONTH_NAME, source.ST_CD, source.MAJ_CAT,
          source.ACT_SALE_Q, source.ACT_SALE_V, source.ACT_GM_VAL, source.ACT_AVG_STK_Q, source.ACT_AVG_STK_V,
          source.LYSP_SALE_Q, source.LYSP_SALE_V, source.LYSP_GM_VAL, source.LYSP_AVG_STK_Q, source.LYSP_AVG_STK_V,
          source.CREATE_DT, source.UPDATE_DT, GETDATE()
        );
      `;
      const mergeRes = await pool.request().query(mergeSql);
      const rows = (mergeRes.rowsAffected || [0]).reduce((a, b) => a + b, 0);
      console.log(`[sync-month-ref-data] logId=${logId} DONE in ${Date.now()-t0}ms rows=${rows}`);
      await pool.request()
        .input('ID',   sql.Int, logId)
        .input('ROWS', sql.Int, rows)
        .query(`UPDATE dbo.MONTH_WISE_REF_SYNC_LOG SET STATUS='DONE', ROWS_SYNCED=@ROWS, COMPLETED_AT=GETDATE() WHERE ID=@ID`);
    } catch (err) {
      console.error('[sync-month-ref-data] failed:', err.message);
      await pool.request()
        .input('ID',  sql.Int,              logId)
        .input('ERR', sql.NVarChar(sql.MAX), err.message)
        .query(`UPDATE dbo.MONTH_WISE_REF_SYNC_LOG SET STATUS='FAILED', ERROR_MSG=@ERR, COMPLETED_AT=GETDATE() WHERE ID=@ID`)
        .catch(() => {});
    }
  });
}));

// ── Day-Wise Ref Data Sync ─────────────────────────────────

// GET /api/upload/sync-day-ref-fys
router.get('/sync-day-ref-fys', asyncHandler(async (req, res) => {
  const pool = await getPool();
  // Query DataV2 source first; fall back to local if source fails
  try {
    const r = await pool.request().query(`
      SELECT DISTINCT FY_YEAR AS FY
      FROM DataV2.dbo.AUTO_DISP_PLAN_Day_WISE_REF_DATA WITH (NOLOCK)
      WHERE FY_YEAR IS NOT NULL AND FY_YEAR <> ''
      ORDER BY FY DESC
    `);
    if (r.recordset.length) return res.json(r.recordset.map(x => x.FY));
  } catch (_) {}
  // Fallback: local table (exists after first sync)
  try {
    const r = await pool.request().query(`
      SELECT DISTINCT FY_YEAR AS FY
      FROM dbo.AUTO_DISP_PLAN_Day_WISE_REF_DATA WITH (NOLOCK)
      WHERE FY_YEAR IS NOT NULL AND FY_YEAR <> ''
      ORDER BY FY DESC
    `);
    res.json(r.recordset.map(x => x.FY));
  } catch (_) { res.json([]); }
}));

// GET /api/upload/sync-day-ref-status
router.get('/sync-day-ref-status', asyncHandler(async (req, res) => {
  const pool = await getPool();
  try {
    const result = await pool.request().query(
      `SELECT TOP 10 ID, FY, STATUS, ROWS_SYNCED, ERROR_MSG, STARTED_AT, COMPLETED_AT
       FROM dbo.DAY_WISE_REF_SYNC_LOG ORDER BY STARTED_AT DESC`
    );
    res.json(result.recordset);
  } catch (_) { res.json([]); }
}));

// GET /api/upload/sync-day-ref-count
router.get('/sync-day-ref-count', asyncHandler(async (req, res) => {
  const pool = await getPool();
  try {
    const result = await pool.request().query(`
      SELECT
        COUNT(*)                AS total_rows,
        MAX(SYNCED_AT)          AS last_synced,
        COUNT(DISTINCT FY_YEAR) AS fy_count
      FROM dbo.AUTO_DISP_PLAN_Day_WISE_REF_DATA
    `);
    res.json(result.recordset[0]);
  } catch (_) { res.json({ total_rows: 0, fy_count: 0, last_synced: null }); }
}));

// POST /api/upload/sync-day-ref-data
router.post('/sync-day-ref-data', asyncHandler(async (req, res) => {
  const { fy } = req.body;
  if (!fy) return res.status(400).json({ error: 'fy is required' });

  const pool = await getPool();

  // Ensure tables exist
  await pool.request().query(`
    IF NOT EXISTS (SELECT * FROM sysobjects WHERE name='AUTO_DISP_PLAN_Day_WISE_REF_DATA' AND xtype='U')
    CREATE TABLE dbo.AUTO_DISP_PLAN_Day_WISE_REF_DATA (
      ID             INT IDENTITY(1,1) PRIMARY KEY,
      FY_YEAR        NVARCHAR(20),
      FY_MONTH       INT,
      CAL_DATE       DATE,
      LYSP_DATE      DATE,
      ST_CD          NVARCHAR(20),
      MAJ_CAT        NVARCHAR(200),
      ACT_SALE_Q     DECIMAL(18,4),
      ACT_SALE_V     DECIMAL(18,4),
      ACT_GM_VAL     DECIMAL(18,4),
      ACT_AVG_STK_Q  DECIMAL(18,4),
      ACT_AVG_STK_V  DECIMAL(18,4),
      LYSP_SALE_Q    DECIMAL(18,4),
      LYSP_SALE_V    DECIMAL(18,4),
      LYSP_GM_VAL    DECIMAL(18,4),
      LYSP_AVG_STK_Q DECIMAL(18,4),
      LYSP_AVG_STK_V DECIMAL(18,4),
      LYSM_SALE_Q    DECIMAL(18,4),
      LYSM_SALE_V    DECIMAL(18,4),
      LYSM_GM_VAL    DECIMAL(18,4),
      LYSM_AVG_STK_Q DECIMAL(18,4),
      LYSM_AVG_STK_V DECIMAL(18,4),
      CREATE_DT      DATETIME,
      UPDATE_DT      DATETIME,
      SYNCED_AT      DATETIME DEFAULT GETDATE()
    )
  `);
  await pool.request().query(`
    IF NOT EXISTS (SELECT * FROM sysobjects WHERE name='DAY_WISE_REF_SYNC_LOG' AND xtype='U')
    CREATE TABLE dbo.DAY_WISE_REF_SYNC_LOG (
      ID           INT IDENTITY(1,1) PRIMARY KEY,
      FY           NVARCHAR(20),
      STATUS       NVARCHAR(20)  DEFAULT 'RUNNING',
      ROWS_SYNCED  INT,
      ERROR_MSG    NVARCHAR(MAX),
      STARTED_AT   DATETIME      DEFAULT GETDATE(),
      COMPLETED_AT DATETIME
    )
  `);

  const running = await pool.request().query(
    `SELECT TOP 1 1 AS r FROM dbo.DAY_WISE_REF_SYNC_LOG WHERE STATUS='RUNNING'`
  );
  if (running.recordset.length) {
    return res.status(409).json({ error: 'A sync is already running — check status first' });
  }

  const fyClean = String(fy).replace(/'/g, "''");
  const logRes  = await pool.request()
    .input('FY', sql.NVarChar(20), fyClean)
    .query(`INSERT INTO dbo.DAY_WISE_REF_SYNC_LOG (FY) OUTPUT INSERTED.ID VALUES (@FY)`);
  const logId = logRes.recordset[0].ID;

  res.json({ message: 'Sync started', logId, fy: fyClean });

  setImmediate(async () => {
    try {
      const t0 = Date.now();
      const mergeSql = `
        MERGE dbo.AUTO_DISP_PLAN_Day_WISE_REF_DATA AS target
        USING (
          SELECT FY_YEAR, MONTH(CAL_DATE) AS FY_MONTH, CAL_DATE, LYSP_DATE, ST_CD, MAJ_CAT,
                 ACT_SALE_Q, ACT_SALE_V, ACT_GM_VAL, ACT_AVG_STK_Q, ACT_AVG_STK_V,
                 LYSP_SALE_Q, LYSP_SALE_V, LYSP_GM_VAL, LYSP_AVG_STK_Q, LYSP_AVG_STK_V,
                 LYSM_SALE_Q, LYSM_SALE_V, LYSM_GM_VAL, LYSM_AVG_STK_Q, LYSM_AVG_STK_V,
                 CREATE_DT, UPDATE_DT
          FROM (
            SELECT FY_YEAR, CAL_DATE, LYSP_DATE, ST_CD, MAJ_CAT,
                   ACT_SALE_Q, ACT_SALE_V, ACT_GM_VAL, ACT_AVG_STK_Q, ACT_AVG_STK_V,
                   LYSP_SALE_Q, LYSP_SALE_V, LYSP_GM_VAL, LYSP_AVG_STK_Q, LYSP_AVG_STK_V,
                   LYSM_SALE_Q, LYSM_SALE_V, LYSM_GM_VAL, LYSM_AVG_STK_Q, LYSM_AVG_STK_V,
                   CREATE_DT, UPDATE_DT,
                   ROW_NUMBER() OVER (
                     PARTITION BY CAL_DATE, ST_CD, MAJ_CAT
                     ORDER BY UPDATE_DT DESC
                   ) AS _rn
            FROM DataV2.dbo.AUTO_DISP_PLAN_Day_WISE_REF_DATA WITH (NOLOCK)
            WHERE FY_YEAR  = '${fyClean}'
              AND ST_CD    IS NOT NULL AND ST_CD   <> ''
              AND MAJ_CAT  IS NOT NULL AND MAJ_CAT <> ''
              AND CAL_DATE IS NOT NULL
          ) _src
          WHERE _rn = 1
        ) AS source ON (
              target.CAL_DATE = source.CAL_DATE
          AND target.ST_CD    = source.ST_CD
          AND target.MAJ_CAT  = source.MAJ_CAT
        )
        WHEN MATCHED THEN UPDATE SET
          target.FY_YEAR        = source.FY_YEAR,
          target.FY_MONTH       = source.FY_MONTH,
          target.LYSP_DATE      = source.LYSP_DATE,
          target.ACT_SALE_Q     = source.ACT_SALE_Q,
          target.ACT_SALE_V     = source.ACT_SALE_V,
          target.ACT_GM_VAL     = source.ACT_GM_VAL,
          target.ACT_AVG_STK_Q  = source.ACT_AVG_STK_Q,
          target.ACT_AVG_STK_V  = source.ACT_AVG_STK_V,
          target.LYSP_SALE_Q    = source.LYSP_SALE_Q,
          target.LYSP_SALE_V    = source.LYSP_SALE_V,
          target.LYSP_GM_VAL    = source.LYSP_GM_VAL,
          target.LYSP_AVG_STK_Q = source.LYSP_AVG_STK_Q,
          target.LYSP_AVG_STK_V = source.LYSP_AVG_STK_V,
          target.LYSM_SALE_Q    = source.LYSM_SALE_Q,
          target.LYSM_SALE_V    = source.LYSM_SALE_V,
          target.LYSM_GM_VAL    = source.LYSM_GM_VAL,
          target.LYSM_AVG_STK_Q = source.LYSM_AVG_STK_Q,
          target.LYSM_AVG_STK_V = source.LYSM_AVG_STK_V,
          target.CREATE_DT      = source.CREATE_DT,
          target.UPDATE_DT      = source.UPDATE_DT,
          target.SYNCED_AT      = GETDATE()
        WHEN NOT MATCHED THEN INSERT (
          FY_YEAR, FY_MONTH, CAL_DATE, LYSP_DATE, ST_CD, MAJ_CAT,
          ACT_SALE_Q, ACT_SALE_V, ACT_GM_VAL, ACT_AVG_STK_Q, ACT_AVG_STK_V,
          LYSP_SALE_Q, LYSP_SALE_V, LYSP_GM_VAL, LYSP_AVG_STK_Q, LYSP_AVG_STK_V,
          LYSM_SALE_Q, LYSM_SALE_V, LYSM_GM_VAL, LYSM_AVG_STK_Q, LYSM_AVG_STK_V,
          CREATE_DT, UPDATE_DT, SYNCED_AT
        ) VALUES (
          source.FY_YEAR, source.FY_MONTH, source.CAL_DATE, source.LYSP_DATE, source.ST_CD, source.MAJ_CAT,
          source.ACT_SALE_Q, source.ACT_SALE_V, source.ACT_GM_VAL, source.ACT_AVG_STK_Q, source.ACT_AVG_STK_V,
          source.LYSP_SALE_Q, source.LYSP_SALE_V, source.LYSP_GM_VAL, source.LYSP_AVG_STK_Q, source.LYSP_AVG_STK_V,
          source.LYSM_SALE_Q, source.LYSM_SALE_V, source.LYSM_GM_VAL, source.LYSM_AVG_STK_Q, source.LYSM_AVG_STK_V,
          source.CREATE_DT, source.UPDATE_DT, GETDATE()
        );
      `;
      const mergeRes = await pool.request().query(mergeSql);
      const rows = (mergeRes.rowsAffected || [0]).reduce((a, b) => a + b, 0);
      console.log(`[sync-day-ref-data] logId=${logId} DONE in ${Date.now()-t0}ms rows=${rows}`);
      await pool.request()
        .input('ID',   sql.Int, logId)
        .input('ROWS', sql.Int, rows)
        .query(`UPDATE dbo.DAY_WISE_REF_SYNC_LOG SET STATUS='DONE', ROWS_SYNCED=@ROWS, COMPLETED_AT=GETDATE() WHERE ID=@ID`);
    } catch (err) {
      console.error('[sync-day-ref-data] failed:', err.message);
      await pool.request()
        .input('ID',  sql.Int,              logId)
        .input('ERR', sql.NVarChar(sql.MAX), err.message)
        .query(`UPDATE dbo.DAY_WISE_REF_SYNC_LOG SET STATUS='FAILED', ERROR_MSG=@ERR, COMPLETED_AT=GETDATE() WHERE ID=@ID`)
        .catch(() => {});
    }
  });
}));

// ── Upload Log ─────────────────────────────────────────────
// GET /api/upload/logs
router.get('/logs', asyncHandler(async (req, res) => {
  const pool = await getPool();
  const result = await pool.request().query(
    `SELECT TOP 50 * FROM UPLOAD_LOG ORDER BY UPLOADED_AT DESC`
  );
  res.json(result.recordset);
}));

// ── Master Data Read ───────────────────────────────────────
router.get('/store-master', asyncHandler(async (req, res) => {
  const pool = await getPool();
  const page = parseInt(req.query.page) || 1;
  const limit = parseInt(req.query.limit) || 50;
  const offset = (page - 1) * limit;
  const search = req.query.search || '';

  const countResult = await pool.request()
    .input('search', sql.NVarChar, `%${search}%`)
    .query(`SELECT COUNT(*) AS total FROM ST_MASTER WHERE ST_CD LIKE @search OR ST_NM LIKE @search OR STATE LIKE @search`);

  const result = await pool.request()
    .input('search', sql.NVarChar, `%${search}%`)
    .input('offset', sql.Int, offset)
    .input('limit', sql.Int, limit)
    .query(`SELECT * FROM ST_MASTER WHERE ST_CD LIKE @search OR ST_NM LIKE @search OR STATE LIKE @search
            ORDER BY ST_CD OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY`);

  res.json({ data: result.recordset, total: countResult.recordset[0].total, page, limit });
}));

router.get('/product-master', asyncHandler(async (req, res) => {
  const pool = await getPool();
  const page = parseInt(req.query.page) || 1;
  const limit = parseInt(req.query.limit) || 50;
  const offset = (page - 1) * limit;
  const search = req.query.search || '';

  const countResult = await pool.request()
    .input('search', sql.NVarChar, `%${search}%`)
    .query(`SELECT COUNT(*) AS total FROM PRODUCT_MASTER WHERE MAJ_CAT LIKE @search OR SEG LIKE @search OR DIV LIKE @search`);

  const result = await pool.request()
    .input('search', sql.NVarChar, `%${search}%`)
    .input('offset', sql.Int, offset)
    .input('limit', sql.Int, limit)
    .query(`SELECT * FROM PRODUCT_MASTER WHERE MAJ_CAT LIKE @search OR SEG LIKE @search OR DIV LIKE @search
            ORDER BY ID OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY`);

  res.json({ data: result.recordset, total: countResult.recordset[0].total, page, limit });
}));

// GET /api/upload/master-table-list
router.get('/master-table-list', asyncHandler(async (req, res) => {
  const pool = await getPool();
  const TABLES = [
    { id: 'store_master',      label: 'Store Master',         tbl: 'ST_MASTER'         },
    { id: 'product_master',    label: 'Product Master',       tbl: 'PRODUCT_MASTER'    },
    { id: 'store_month_rxl',   label: 'Store Month RXL',      tbl: 'STORE_RXL'         },
    { id: 'store_week_rxl',    label: 'Store Week RXL',       tbl: 'STORE_WEEK_RXL'    },
    { id: 'store_month_disp',  label: 'Store Month Display',  tbl: 'STORE_MONTH_DISP'  },
    { id: 'store_week_disp',   label: 'Store Week Display',   tbl: 'STORE_WEEK_DISP'   },
    { id: 'store_calendar',    label: 'Store Calendar',       tbl: 'STG_ST_CALENDAR'   },
  ];
  const results = await Promise.all(TABLES.map(async t => {
    const [rows, cols] = await Promise.all([
      pool.request().query(`SELECT COUNT(*) AS n FROM dbo.${t.tbl} WITH (NOLOCK)`).catch(() => ({ recordset: [{ n: 0 }] })),
      pool.request().query(`SELECT COUNT(*) AS n FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='${t.tbl}' AND TABLE_SCHEMA='dbo'`).catch(() => ({ recordset: [{ n: 0 }] })),
    ]);
    return { id: t.id, label: t.label, rows: rows.recordset[0].n, cols: cols.recordset[0].n };
  }));
  res.json(results);
}));

// GET /api/upload/opt-pr-table-list
router.get('/opt-pr-table-list', asyncHandler(async (req, res) => {
  const pool = await getPool();
  const TABLES = [
    { id: 'dc_grt_stk',        label: 'DC GRT Stock',          tbl: 'OPT_PR_DC_GRT_STK'        },
    { id: 'grt_cons_pct',      label: 'GRT Cons %',            tbl: 'OPT_PR_GRT_CONS_PCT'       },
    { id: 'store_month_disp',  label: 'Store Month Display',   tbl: 'OPT_PR_STORE_MONTH_DISP'   },
    { id: 'store_month_sale',  label: 'Store Month Sale',      tbl: 'OPT_PR_STORE_MONTH_SALE'   },
    { id: 'st_stk',            label: 'Store Stock',           tbl: 'OPT_PR_ST_STK'             },
    { id: 'store_week_disp',   label: 'Store Week Display',    tbl: 'OPT_PR_STORE_WEEK_DISP'    },
    { id: 'store_week_sale',   label: 'Store Week Sale',       tbl: 'OPT_PR_STORE_WEEK_SALE'    },
    { id: 'acc_density',       label: 'Acc Density',           tbl: 'OPT_PR_ACC_DENSITY'        },
    { id: 'maj_seg_pr',        label: 'Maj Seg PR',            tbl: 'OPT_PR_MAJ_SEG_PR'         },
  ];
  const results = await Promise.all(TABLES.map(async t => {
    const [rows, cols] = await Promise.all([
      pool.request().query(`SELECT COUNT(*) AS n FROM dbo.${t.tbl} WITH (NOLOCK)`).catch(() => ({ recordset: [{ n: 0 }] })),
      pool.request().query(`SELECT COUNT(*) AS n FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME='${t.tbl}' AND TABLE_SCHEMA='dbo'`).catch(() => ({ recordset: [{ n: 0 }] })),
    ]);
    return { id: t.id, label: t.label, rows: rows.recordset[0].n, cols: cols.recordset[0].n };
  }));
  res.json(results);
}));

// GET /api/upload/store-master-export
router.get('/store-master-export', asyncHandler(async (req, res) => {
  const XLSX = require('xlsx');
  const pool   = await getPool();
  const search = req.query.search || '';
  const result = await pool.request()
    .input('search', sql.NVarChar, `%${search}%`)
    .query(`SELECT * FROM dbo.ST_MASTER
            WHERE ST_CD LIKE @search OR ST_NM LIKE @search OR STATE LIKE @search
            ORDER BY ST_CD`);
  const fmtDate = v => v instanceof Date ? v.toLocaleDateString('en-IN') : (v ?? '');
  const rows = result.recordset.map(r => {
    const out = {};
    Object.entries(r).forEach(([k, v]) => { out[k] = fmtDate(v); });
    return out;
  });
  const headers = rows.length > 0 ? Object.keys(rows[0]) : [];
  const ws = XLSX.utils.json_to_sheet(rows, { header: headers });
  ws['!cols'] = headers.map(() => ({ wch: 16 }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Store Master');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsb' });
  res.setHeader('Content-Type', 'application/vnd.ms-excel.sheet.binary.macroEnabled.12');
  res.setHeader('Content-Disposition', 'attachment; filename="StoreMaster.xlsb"');
  res.send(buf);
}));

// GET /api/upload/product-master-export
router.get('/product-master-export', asyncHandler(async (req, res) => {
  const XLSX = require('xlsx');
  const pool   = await getPool();
  const search = req.query.search || '';
  const result = await pool.request()
    .input('search', sql.NVarChar, `%${search}%`)
    .query(`SELECT * FROM dbo.PRODUCT_MASTER
            WHERE MAJ_CAT LIKE @search OR SEG LIKE @search OR DIV LIKE @search
            ORDER BY ID`);
  const fmtDate = v => v instanceof Date ? v.toLocaleDateString('en-IN') : (v ?? '');
  const rows = result.recordset.map(r => {
    const out = {};
    Object.entries(r).forEach(([k, v]) => { out[k] = fmtDate(v); });
    return out;
  });
  const headers = rows.length > 0 ? Object.keys(rows[0]) : [];
  const ws = XLSX.utils.json_to_sheet(rows, { header: headers });
  ws['!cols'] = headers.map(() => ({ wch: 16 }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Product Master');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsb' });
  res.setHeader('Content-Type', 'application/vnd.ms-excel.sheet.binary.macroEnabled.12');
  res.setHeader('Content-Disposition', 'attachment; filename="ProductMaster.xlsb"');
  res.send(buf);
}));

// ── Generic table export helper ────────────────────────────
function tblExport(tableName, searchCols, orderBy, sheetName) {
  return asyncHandler(async (req, res) => {
    const XLSX = require('xlsx');
    const pool   = await getPool();
    const search = req.query.search || '';
    const where  = search
      ? `WHERE (${searchCols.map(c => `${c} LIKE @search`).join(' OR ')})`
      : '';
    const result = await pool.request()
      .input('search', sql.NVarChar, `%${search}%`)
      .query(`SELECT * FROM dbo.${tableName} WITH (NOLOCK) ${where} ORDER BY ${orderBy}`);
    const fmtDate = v => v instanceof Date ? v.toLocaleDateString('en-IN') : (v ?? '');
    const rows = result.recordset.map(r => {
      const out = {};
      Object.entries(r).forEach(([k, v]) => { out[k] = fmtDate(v); });
      return out;
    });
    const headers = rows.length > 0 ? Object.keys(rows[0]) : [];
    const ws = XLSX.utils.json_to_sheet(rows, { header: headers });
    ws['!cols'] = headers.map(() => ({ wch: 16 }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, sheetName);
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsb' });
    res.setHeader('Content-Type', 'application/vnd.ms-excel.sheet.binary.macroEnabled.12');
    res.setHeader('Content-Disposition', `attachment; filename="${sheetName.replace(/ /g,'_')}.xlsb"`);
    res.send(buf);
  });
}

// Master Data exports
router.get('/store-rxl-export',        tblExport('STORE_RXL',          ['ST_CD','MONTH_YEAR'],       'ST_CD, MONTH_DATE, MONTH_YEAR',           'Store Month RXL'));
router.get('/store-week-rxl-export',   tblExport('STORE_WEEK_RXL',     ['ST_CD','FY_YEAR'],          'ST_CD, FY_YEAR, FY_WEEK',                 'Store Week RXL'));
router.get('/store-month-disp-export', tblExport('STORE_MONTH_DISP',   ['ST_CD','MAJCAT'],           'ST_CD, MAJCAT, MONTH_DATE, MONTH_YEAR',   'Store Month Display'));
router.get('/store-week-disp-export',  tblExport('STORE_WEEK_DISP',    ['ST_CD','MAJCAT'],           'ST_CD, MAJCAT, FY_YEAR, FY_WEEK',         'Store Week Display'));

// Opt PR input table exports
router.get('/opt-pr/dc-grt-stk-export',       tblExport('OPT_PR_DC_GRT_STK',       ['GRT_CD','MAJ_CAT'],          'GRT_CD, MAJ_CAT, RNG_SEG',                        'OPT PR DC GRT STK'));
router.get('/opt-pr/grt-cons-pct-export',     tblExport('OPT_PR_GRT_CONS_PCT',     ['GRT_CD','MAJ_CAT'],          'GRT_CD, MAJ_CAT, RNG_SEG, MONTH_DATE, MONTH_YEAR', 'OPT PR GRT CONS PCT'));
router.get('/opt-pr/grt-consideration-export', tblExport('OPT_PR_GRT_CONSIDERATION', ['RDC_CD','MAJ_CAT'],         'RDC_CD, MAJ_CAT, MONTH_DATE, MONTH_YEAR',          'OPT PR GRT Consideration'));
router.get('/opt-pr/store-month-disp-export', tblExport('OPT_PR_STORE_MONTH_DISP', ['ST_CD','MAJCAT'],            'ST_CD, MAJCAT, RNG_SEG, MONTH_DATE, MONTH_YEAR',   'OPT PR Store Month Disp'));
router.get('/opt-pr/store-month-sale-export', tblExport('OPT_PR_STORE_MONTH_SALE', ['ST_CD','MAJCAT'],            'ST_CD, MAJCAT, RNG_SEG, MONTH_DATE, MONTH_YEAR',   'OPT PR Store Month Sale'));
router.get('/opt-pr/st-stk-export',           tblExport('OPT_PR_ST_STK',           ['ST_CD','MAJ_CAT'],           'ST_CD, MAJ_CAT, RNG_SEG',                         'OPT PR Store Stock'));
router.get('/opt-pr/store-week-disp-export',  tblExport('OPT_PR_STORE_WEEK_DISP',  ['ST_CD','MAJCAT'],            'ST_CD, MAJCAT, RNG_SEG, WEEK_KEY',                'OPT PR Store Week Disp'));
router.get('/opt-pr/store-week-sale-export',  tblExport('OPT_PR_STORE_WEEK_SALE',  ['ST_CD','MAJCAT'],            'ST_CD, MAJCAT, RNG_SEG, WEEK_KEY',                'OPT PR Store Week Sale'));
router.get('/opt-pr/acc-density-export',      tblExport('OPT_PR_ACC_DENSITY',      ['ST_CD','MAJ_CAT'],           'ST_CD, MAJ_CAT',                                  'OPT PR Acc Density'));
router.get('/opt-pr/maj-seg-pr-export',       tblExport('OPT_PR_MAJ_SEG_PR',       ['DC_CD','MAJ_CAT'],           'DC_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR',             'OPT PR Maj Seg PR'));


// ── 3. STORE RXL UPLOAD ────────────────────────────────────
async function ensureStoreRxlTable(pool) {
  await pool.request().query(`
    IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name='STORE_RXL' AND schema_id=SCHEMA_ID('dbo'))
    CREATE TABLE dbo.STORE_RXL (
      ST_CD      NVARCHAR(10)   NOT NULL,
      MONTH_YEAR NVARCHAR(10)   NOT NULL,
      MONTH_DATE DATE           NULL,
      RXL_VALUE  DECIMAL(18,2)  NULL,
      LYSP_RXL   DECIMAL(18,2)  NULL,
      CREATED_AT DATETIME       DEFAULT GETDATE(),
      UPDATED_AT DATETIME       DEFAULT GETDATE(),
      CONSTRAINT PK_STORE_RXL PRIMARY KEY (ST_CD, MONTH_YEAR)
    )
  `);
  // Ensure LYSP_RXL exists on older tables
  await pool.request().query(`
    IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id=OBJECT_ID('dbo.STORE_RXL') AND name='LYSP_RXL')
    ALTER TABLE dbo.STORE_RXL ADD LYSP_RXL DECIMAL(18,2) NULL
  `);
}

// Convert an Excel date serial number (e.g. 45748) to MMM-YYYY (e.g. APR-2025).
// Returns null if the input is not a valid serial number.
function excelSerialToMonthYear(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n < 1 || n > 99999) return null;
  const MONTHS = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'];
  // Excel epoch offset: serial 1 = Jan 1, 1900; JS epoch = Jan 1, 1970 = serial 25569
  const d = new Date((n - 25569) * 86400000);
  return `${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()}`;
}

// Resolve a spreadsheet header to a canonical MMM-YYYY month, or null if it isn't a month column.
// Accepts MMM-YYYY, MMM/YYYY, MMM YYYY, MMMYYYY and the 2-digit-year forms (AUG-26 → AUG-2026),
// plus raw Excel date serials. The month name is validated, so stray text columns are ignored.
const MONTH_NAMES = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'];
function canonicalMonthCol(raw) {
  const s = String(raw ?? '').trim().toUpperCase();
  const m = s.match(/^([A-Z]{3})[-\/. ]?(\d{2}|\d{4})$/);
  if (m && MONTH_NAMES.includes(m[1])) {
    const yr = m[2].length === 2 ? `20${m[2]}` : m[2];
    return `${m[1]}-${yr}`;
  }
  return excelSerialToMonthYear(raw);
}

function parseMonthDate(str) {
  const months = { JAN:1,FEB:2,MAR:3,APR:4,MAY:5,JUN:6,JUL:7,AUG:8,SEP:9,OCT:10,NOV:11,DEC:12 };
  const parts = str.toUpperCase().trim().split(/[-\/]/); // accept MMM-YYYY or MMM/YYYY
  if (parts.length !== 2) return null;
  const mon = months[parts[0]], yr = parseInt(parts[1]);
  if (!mon || isNaN(yr)) return null;
  return new Date(yr, mon - 1, 1);
}

// DELETE /api/upload/store-rxl   — ?month=APR-2026 (one month) | ?all=true (every row)
router.delete('/store-rxl', asyncHandler(async (req, res) => {
  const { month } = req.query;
  const wipeAll = String(req.query.all || '').toLowerCase() === 'true';
  const pool = await getPool();
  await ensureStoreRxlTable(pool);

  if (wipeAll) {
    const cnt = await pool.request().query('SELECT COUNT(*) AS n FROM dbo.STORE_RXL');
    await pool.request().query('TRUNCATE TABLE dbo.STORE_RXL');
    return res.json({ success: true, deleted: cnt.recordset[0].n, month: 'ALL' });
  }

  if (!month) return res.status(400).json({ error: 'month param required (e.g. APR-2026), or all=true to delete every row' });
  const result = await pool.request()
    .input('month', sql.NVarChar, month.trim().toUpperCase())
    .query('DELETE FROM dbo.STORE_RXL WHERE MONTH_YEAR = @month');
  res.json({ success: true, deleted: result.rowsAffected[0], month: month.trim().toUpperCase() });
}));

// POST /api/upload/store-rxl
router.post('/store-rxl', upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

  const pool = await getPool();
  await ensureStoreRxlTable(pool);

  // field: 'rxl' → writes RXL_VALUE; 'lysp' → writes LYSP_RXL
  const field = (req.body.field || 'rxl').toLowerCase() === 'lysp' ? 'lysp' : 'rxl';
  const dbCol = field === 'lysp' ? 'LYSP_RXL' : 'RXL_VALUE';

  // mode: 'append' → upsert only | 'replace' → drop the file's months first | 'truncate' → wipe the table first
  const rawMode = (req.body.mode || 'append').toLowerCase();
  const mode    = ['append', 'replace', 'truncate'].includes(rawMode) ? rawMode : 'append';

  // The live table can differ from the fresh-install DDL above: on existing deployments LYSP_RXL is
  // DECIMAL(18,4) NOT NULL DEFAULT 0. So "clearing" a column writes NULL only where the column
  // permits it and 0 otherwise, rather than failing the NOT NULL constraint.
  const nullChk = await pool.request()
    .input('col', sql.NVarChar, dbCol)
    .query(`SELECT is_nullable FROM sys.columns
             WHERE object_id = OBJECT_ID('dbo.STORE_RXL') AND name = @col`);
  const colNullable = !!nullChk.recordset[0]?.is_nullable;
  const clearExpr   = colNullable ? 'NULL' : '0';
  const clearGuard  = colNullable ? `${dbCol} IS NOT NULL` : `${dbCol} <> 0`;

  const { rows } = await parseUploadedFile(req.file.path);
  fs.unlink(req.file.path, () => {});

  const idCols = new Set(['st cd', 'st_cd', 'st nm', 'st_nm']);
  const sampleRow = rows[0] || {};
  const rawMonthCols = Object.keys(sampleRow).filter(k => !idCols.has(k.toLowerCase().trim()));

  // Resolve each raw column name to a canonical MMM-YYYY string.
  const monthColMap = {}; // rawColName → MMM-YYYY
  for (const col of rawMonthCols) {
    const converted = canonicalMonthCol(col);
    if (converted) monthColMap[col] = converted;
  }
  if (Object.keys(monthColMap).length === 0) {
    return res.status(400).json({
      error: `No month columns recognised. Expected headers like APR-2026 or APR-26 — found: ${rawMonthCols.slice(0, 12).join(', ') || '(none)'}`,
    });
  }

  // Build flat record array — skip null values at build time
  const records = [];
  const errors  = [];
  const monthColEntries = Object.entries(monthColMap);
  for (let i = 0; i < rows.length; i++) {
    const r    = rows[i];
    const stCd = (r['ST CD'] || r['ST_CD'] || '').toString().trim();
    if (!stCd) { errors.push(`Row ${i + 2}: ST_CD missing`); continue; }
    for (const [col, my] of monthColEntries) {
      const val = safeNum(r[col]);
      if (val === null || val === undefined) continue; // skip blank cells
      const md = parseMonthDate(my);
      records.push({ ST_CD: stCd, MONTH_YEAR: my, MONTH_DATE: md || null, VAL: val });
    }
  }

  // Pre-clear according to the chosen mode. 'append' clears nothing and relies on the MERGE below.
  // The clear is scoped to the SELECTED field's column — RXL_VALUE and LYSP_RXL are fed by two
  // separate files, so an RXL upload must never destroy LYSP figures (and vice versa).
  let cleared = 0;
  if (mode === 'truncate') {
    const upd = await pool.request().query(
      `UPDATE dbo.STORE_RXL SET ${dbCol}=${clearExpr}, UPDATED_AT=GETDATE() WHERE ${clearGuard}`);
    cleared = upd.rowsAffected[0] || 0;
  } else if (mode === 'replace') {
    const fileMonths = [...new Set(records.map(r => r.MONTH_YEAR))];
    for (let i = 0; i < fileMonths.length; i += 200) {
      const batch = fileMonths.slice(i, i + 200);
      const rq    = pool.request();
      batch.forEach((m, j) => rq.input(`m${j}`, sql.NVarChar(10), m));
      const upd = await rq.query(
        `UPDATE dbo.STORE_RXL SET ${dbCol}=${clearExpr}, UPDATED_AT=GETDATE()
          WHERE ${clearGuard} AND MONTH_YEAR IN (${batch.map((_, j) => `@m${j}`).join(',')})`
      );
      cleared += upd.rowsAffected[0] || 0;
    }
  }

  // MERGE per field column — only updates the target column, leaving the other untouched
  let success = 0, failed = 0;
  const CHUNK = 50000;

  for (let i = 0; i < records.length; i += CHUNK) {
    const chunk     = records.slice(i, i + CHUNK);
    const stageName = `##SRX_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const table = new sql.Table(stageName);
    table.create = true;
    table.columns.add('ST_CD',      sql.NVarChar(10),   { nullable: false });
    table.columns.add('MONTH_YEAR', sql.NVarChar(10),   { nullable: false });
    table.columns.add('MONTH_DATE', sql.Date,            { nullable: true  });
    table.columns.add('VAL',        sql.Decimal(18, 2), { nullable: true  });
    for (const r of chunk) table.rows.add(r.ST_CD, r.MONTH_YEAR, r.MONTH_DATE, r.VAL);
    try {
      await pool.request().bulk(table);
      const result = await pool.request().query(`
        MERGE dbo.STORE_RXL AS t
        USING [${stageName}] AS s ON t.ST_CD=s.ST_CD AND t.MONTH_YEAR=s.MONTH_YEAR
        WHEN MATCHED THEN
          UPDATE SET ${dbCol}=s.VAL, MONTH_DATE=s.MONTH_DATE, UPDATED_AT=GETDATE()
        WHEN NOT MATCHED THEN
          INSERT (ST_CD, MONTH_YEAR, MONTH_DATE, ${dbCol})
          VALUES (s.ST_CD, s.MONTH_YEAR, s.MONTH_DATE, s.VAL);
      `);
      success += result.rowsAffected[0] ?? chunk.length;
    } catch (err2) {
      errors.push(err2.message);
      failed += chunk.length;
    } finally {
      pool.request().query(`DROP TABLE IF EXISTS [${stageName}]`).catch(() => {});
    }
  }

  // A column-scoped clear can leave rows with nothing in either measure — sweep those away.
  let purged = 0;
  if (mode !== 'append') {
    const del = await pool.request().query(
      'DELETE FROM dbo.STORE_RXL WHERE RXL_VALUE IS NULL AND LYSP_RXL IS NULL');
    purged = del.rowsAffected[0] || 0;
  }

  const status = failed === 0 ? 'COMPLETED' : success === 0 ? 'FAILED' : 'PARTIAL';
  await logUpload(pool, 'STORE_RXL', req.file.originalname, records.length, success, failed, errors.slice(0,100).join('\n'), status);
  res.json({ total: records.length, success, failed, errors: errors.slice(0,20), status, stores: rows.length, months: monthColEntries.length, field, mode, cleared, purged });
}));

// GET /api/upload/store-rxl
router.get('/store-rxl', asyncHandler(async (req, res) => {
  const pool  = await getPool();
  await ensureStoreRxlTable(pool);
  const page   = Math.max(1, parseInt(req.query.page  || '1'));
  const limit  = Math.min(100000, parseInt(req.query.limit || '50'));
  const offset = (page - 1) * limit;
  const search = (req.query.search || '').trim();
  const like   = `%${search}%`;

  const [countRes, dataRes] = await Promise.all([
    pool.request()
      .input('like', sql.NVarChar, like)
      .query(`SELECT COUNT(*) AS total FROM dbo.STORE_RXL WHERE ST_CD LIKE @like OR MONTH_YEAR LIKE @like`),
    pool.request()
      .input('like',   sql.NVarChar, like)
      .input('offset', sql.Int, offset)
      .input('limit',  sql.Int, limit)
      .query(`SELECT ST_CD, MONTH_YEAR, RXL_VALUE, LYSP_RXL, UPDATED_AT
              FROM dbo.STORE_RXL
              WHERE ST_CD LIKE @like OR MONTH_YEAR LIKE @like
              ORDER BY ST_CD, MONTH_DATE, MONTH_YEAR
              OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY`),
  ]);

  res.json({ data: dataRes.recordset, total: countRes.recordset[0].total, page, limit });
}));

// ── 4. STORE WEEK RXL UPLOAD ───────────────────────────────
async function ensureStoreWeekRxlTable(pool) {
  await pool.request().query(`
    IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name='STORE_WEEK_RXL' AND schema_id=SCHEMA_ID('dbo'))
    CREATE TABLE dbo.STORE_WEEK_RXL (
      ST_CD     NVARCHAR(10)  NOT NULL,
      FY_YEAR   NVARCHAR(10)  NOT NULL,
      FY_WEEK   INT           NOT NULL,
      RXL_VALUE DECIMAL(18,2) NULL,
      CREATED_AT DATETIME     DEFAULT GETDATE(),
      UPDATED_AT DATETIME     DEFAULT GETDATE(),
      CONSTRAINT PK_STORE_WEEK_RXL PRIMARY KEY (ST_CD, FY_YEAR, FY_WEEK)
    )
  `);
}

// Parse "2025-26-W01" → { fy_year: "2025-26", fy_week: 1 }
function parseWeekKey(str) {
  const m = String(str).trim().match(/^(.+)-W(\d+)$/i);
  if (!m) return null;
  const fy_week = parseInt(m[2], 10);
  if (isNaN(fy_week) || fy_week < 1 || fy_week > 53) return null;
  return { fy_year: m[1].trim(), fy_week };
}

// POST /api/upload/store-week-rxl
// Uploader removed 10-Nov-2026 (operator). Registered first, so it answers before the original
// handler below; the table keeps its last load and stays readable.
router.post('/store-week-rxl', (req, res) => res.status(410).json({ error: 'The Store Week RXL uploader was removed on 10-Nov-2026.' }));
router.post('/store-week-rxl', upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

  const pool = await getPool();
  await ensureStoreWeekRxlTable(pool);
  const { rows } = await parseUploadedFile(req.file.path);
  fs.unlink(req.file.path, () => {});

  const idCols = new Set(['st cd', 'st_cd', 'st nm', 'st_nm']);
  const sampleRow = rows[0] || {};
  const weekCols = Object.keys(sampleRow).filter(k => !idCols.has(k.toLowerCase().trim()));

  const records = [];
  const errors  = [];
  for (let i = 0; i < rows.length; i++) {
    const r    = rows[i];
    const stCd = (r['ST CD'] || r['ST_CD'] || '').toString().trim();
    if (!stCd) { errors.push(`Row ${i + 2}: ST_CD missing`); continue; }
    for (const col of weekCols) {
      const parsed = parseWeekKey(col);
      if (!parsed) { errors.push(`Cannot parse week key "${col}"`); continue; }
      records.push({ ST_CD: stCd, FY_YEAR: parsed.fy_year, FY_WEEK: parsed.fy_week, RXL_VALUE: safeNum(r[col]) });
    }
  }

  let success = 0, failed = 0;
  if (records.length) {
    try {
      const result = await pool.request()
        .input('json', sql.NVarChar(sql.MAX), JSON.stringify(records))
        .query(`
          MERGE dbo.STORE_WEEK_RXL AS t
          USING (
            SELECT ST_CD, FY_YEAR, CAST(FY_WEEK AS INT) AS FY_WEEK,
                   TRY_CAST(RXL_VALUE AS DECIMAL(18,2)) AS RXL_VALUE
            FROM OPENJSON(@json) WITH (
              ST_CD     NVARCHAR(10) '$.ST_CD',
              FY_YEAR   NVARCHAR(10) '$.FY_YEAR',
              FY_WEEK   NVARCHAR(5)  '$.FY_WEEK',
              RXL_VALUE NVARCHAR(30) '$.RXL_VALUE'
            )
          ) AS s ON t.ST_CD=s.ST_CD AND t.FY_YEAR=s.FY_YEAR AND t.FY_WEEK=s.FY_WEEK
          WHEN MATCHED THEN
            UPDATE SET RXL_VALUE=s.RXL_VALUE, UPDATED_AT=GETDATE()
          WHEN NOT MATCHED THEN
            INSERT (ST_CD,FY_YEAR,FY_WEEK,RXL_VALUE) VALUES (s.ST_CD,s.FY_YEAR,s.FY_WEEK,s.RXL_VALUE);
        `);
      success = result.rowsAffected[0] ?? records.length;
      failed  = records.length - success;
    } catch (err) {
      errors.push(err.message);
      failed = records.length;
    }
  }

  const status = failed === 0 ? 'COMPLETED' : success === 0 ? 'FAILED' : 'PARTIAL';
  await logUpload(pool, 'STORE_WEEK_RXL', req.file.originalname, records.length, success, failed, errors.slice(0,100).join('\n'), status);
  res.json({ total: records.length, success, failed, errors: errors.slice(0,20), status, stores: rows.length, weeks: weekCols.length });
}));

// GET /api/upload/store-week-rxl
router.get('/store-week-rxl', asyncHandler(async (req, res) => {
  const pool  = await getPool();
  await ensureStoreWeekRxlTable(pool);
  const page   = Math.max(1, parseInt(req.query.page  || '1'));
  const limit  = Math.min(100000, parseInt(req.query.limit || '50'));
  const offset = (page - 1) * limit;
  const search = (req.query.search || '').trim();
  const like   = `%${search}%`;

  const [countRes, dataRes] = await Promise.all([
    pool.request()
      .input('like', sql.NVarChar, like)
      .query(`SELECT COUNT(*) AS total FROM dbo.STORE_WEEK_RXL WHERE ST_CD LIKE @like OR FY_YEAR LIKE @like`),
    pool.request()
      .input('like',   sql.NVarChar, like)
      .input('offset', sql.Int, offset)
      .input('limit',  sql.Int, limit)
      .query(`SELECT ST_CD, FY_YEAR, FY_WEEK, RXL_VALUE, UPDATED_AT
              FROM dbo.STORE_WEEK_RXL
              WHERE ST_CD LIKE @like OR FY_YEAR LIKE @like
              ORDER BY ST_CD, FY_YEAR, FY_WEEK
              OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY`),
  ]);

  res.json({ data: dataRes.recordset, total: countRes.recordset[0].total, page, limit });
}));

// GET /api/upload/store-rxl-sample  – generate & stream sample Month RXL Excel
router.get('/store-rxl-sample', asyncHandler(async (req, res) => {
  const XLSX = require('xlsx');
  const pool = await getPool();

  const stRes = await pool.request().query(`SELECT TOP 10 ST_CD, ISNULL(ST_NM,'') AS ST_NM FROM dbo.ST_MASTER ORDER BY ST_CD`);
  const stores = stRes.recordset;

  const mnRes = await pool.request().query(`
    SELECT DISTINCT TOP 12
      UPPER(LEFT(DATENAME(MONTH,MONTH_DATE),3))+'-'+CAST(YEAR(MONTH_DATE) AS NVARCHAR) AS MONTH_YEAR
    FROM dbo.AUTO_DISP_PLAN_MONTH_WISE_REF_DATA
    WHERE MONTH_DATE IS NOT NULL
    ORDER BY MONTH_YEAR
  `);
  const months = mnRes.recordset.map(r => r.MONTH_YEAR).filter(Boolean);
  if (!months.length) months.push('APR-2026','MAY-2026','JUN-2026');

  const rows = stores.map(s => {
    const row = { 'ST CD': s.ST_CD, 'ST NM': s.ST_NM };
    months.forEach(m => { row[m] = Math.round((100000 + Math.random() * 1900000) / 1000) * 1000; });
    return row;
  });
  const ws = XLSX.utils.json_to_sheet(rows, { header: ['ST CD','ST NM',...months] });
  ws['!cols'] = [{ wch:10 },{ wch:30 },...months.map(()=>({ wch:14 }))];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Store Month RXL');
  // .xlsx, not .xlsb: SheetJS 0.18.5's XLSB writer emits an xl/metadata.bin part
  // that Excel refuses -- "the file format or file extension is not valid" on a
  // file that is otherwise a well-formed package. Nothing here needs the binary
  // format; the uploader reads .xlsx through the same XLSX.read() path.
  const buf = XLSX.write(wb, { type:'buffer', bookType:'xlsx' });
  res.setHeader('Content-Type','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition','attachment; filename="STORE_MONTH_RXL_SAMPLE.xlsx"');
  res.send(buf);
}));

// GET /api/upload/store-week-rxl-sample  – generate & stream sample Week RXL Excel
router.get('/store-week-rxl-sample', asyncHandler(async (req, res) => {
  const XLSX = require('xlsx');
  const pool = await getPool();

  const stRes = await pool.request().query(`SELECT TOP 10 ST_CD, ISNULL(ST_NM,'') AS ST_NM FROM dbo.ST_MASTER ORDER BY ST_CD`);
  const stores = stRes.recordset;

  const wkRes = await pool.request().query(`
    SELECT DISTINCT TOP 12 FY_YEAR, FY_WEEK
    FROM dbo.AUTO_DISPLAY_PLAN_REF_DATA
    ORDER BY FY_YEAR DESC, FY_WEEK
  `);
  const weeks = wkRes.recordset.map(r => `${r.FY_YEAR}-W${String(r.FY_WEEK).padStart(2,'0')}`);
  if (!weeks.length) weeks.push('2025-26-W01','2025-26-W02','2025-26-W03');

  const rows = stores.map(s => {
    const row = { 'ST CD': s.ST_CD, 'ST NM': s.ST_NM };
    weeks.forEach(w => { row[w] = Math.round((50000 + Math.random() * 1450000) / 1000) * 1000; });
    return row;
  });
  const ws = XLSX.utils.json_to_sheet(rows, { header: ['ST CD','ST NM',...weeks] });
  ws['!cols'] = [{ wch:10 },{ wch:30 },...weeks.map(()=>({ wch:16 }))];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Store Week RXL');
  // .xlsx, not .xlsb: SheetJS 0.18.5's XLSB writer emits an xl/metadata.bin part
  // that Excel refuses -- "the file format or file extension is not valid" on a
  // file that is otherwise a well-formed package. Nothing here needs the binary
  // format; the uploader reads .xlsx through the same XLSX.read() path.
  const buf = XLSX.write(wb, { type:'buffer', bookType:'xlsx' });
  res.setHeader('Content-Type','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition','attachment; filename="STORE_WEEK_RXL_SAMPLE.xlsx"');
  res.send(buf);
}));

// ── Store Month DISP Upload ────────────────────────────────
let _smdTableEnsured = false;
async function ensureStoreMonthDispTable(pool) {
  if (_smdTableEnsured) return;
  await pool.request().query(`
    IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name='STORE_MONTH_DISP' AND schema_id=SCHEMA_ID('dbo'))
    CREATE TABLE dbo.STORE_MONTH_DISP (
      ST_CD      NVARCHAR(10)   NOT NULL,
      MAJCAT     NVARCHAR(100)  NOT NULL,
      MONTH_YEAR NVARCHAR(10)   NOT NULL,
      MONTH_DATE DATE           NULL,
      DISP_QTY   DECIMAL(18,2)  NULL,
      DISP_VALUE DECIMAL(18,2)  NULL,
      CREATED_AT DATETIME       DEFAULT GETDATE(),
      UPDATED_AT DATETIME       DEFAULT GETDATE(),
      CONSTRAINT PK_STORE_MONTH_DISP PRIMARY KEY (ST_CD, MAJCAT, MONTH_YEAR)
    )
  `);
  // Ensure DISP_QTY exists on older tables that only have DISP_VALUE
  await pool.request().query(`
    IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id=OBJECT_ID('dbo.STORE_MONTH_DISP') AND name='DISP_QTY')
    ALTER TABLE dbo.STORE_MONTH_DISP ADD DISP_QTY DECIMAL(18,2) NULL
  `);
  _smdTableEnsured = true;
}

// DELETE /api/upload/store-month-disp
router.delete('/store-month-disp', asyncHandler(async (req, res) => {
  const { month } = req.query;
  if (!month) return res.status(400).json({ error: 'month param required (e.g. APR-2026)' });
  const pool = await getPool();
  const result = await pool.request()
    .input('month', sql.NVarChar, month.trim().toUpperCase())
    .query('DELETE FROM dbo.STORE_MONTH_DISP WHERE MONTH_YEAR = @month');
  res.json({ success: true, deleted: result.rowsAffected[0], month: month.trim().toUpperCase() });
}));

// POST /api/upload/store-month-disp
router.post('/store-month-disp', upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

  const pool = await getPool();
  await ensureStoreMonthDispTable(pool);

  // field: 'qty'→DISP_QTY  'value'→DISP_VALUE  'bgt_fix'→BGT_DISP_FIX  'bgt_qty'→BGT_DISP_QTY  'bgt_area'→BGT_DISP_AREA
  const FIELD_MAP = { qty: 'DISP_QTY', value: 'DISP_VALUE', bgt_fix: 'BGT_DISP_FIX', bgt_qty: 'BGT_DISP_QTY', bgt_area: 'BGT_DISP_AREA' };
  const field = (req.body.field || 'qty').toLowerCase();
  const dbCol = FIELD_MAP[field] || 'DISP_QTY';

  const { rows } = await parseUploadedFile(req.file.path, { rawValues: true });
  fs.unlink(req.file.path, () => {});

  const idCols = new Set(['st cd','st_cd','st nm','st_nm','majcat','maj_cat_cd']);
  const sampleRow = rows[0] || {};
  const rawMonthCols = Object.keys(sampleRow).filter(k => !idCols.has(k.toLowerCase().trim()));

  // Resolve each raw column name to a canonical MMM-YYYY string.
  // Handles both string headers (e.g. "APR-2025") and Excel date serial headers (e.g. "45748").
  const monthColMap = {}; // rawColName → MMM-YYYY
  for (const col of rawMonthCols) {
    const upper = col.trim().toUpperCase();
    if (/^[A-Z]{3}-\d{4}$/.test(upper)) {
      monthColMap[col] = upper;
    } else if (/^[A-Z]{3}\/\d{4}$/.test(upper)) {
      monthColMap[col] = upper.replace('/', '-'); // normalize MMM/YYYY → MMM-YYYY
    } else {
      const converted = excelSerialToMonthYear(col);
      if (converted) monthColMap[col] = converted;
    }
  }

  // Build records — skip nulls at build time (sparse file optimisation)
  const records = [];
  const errors  = [];
  const monthColEntries = Object.entries(monthColMap);
  for (let i = 0; i < rows.length; i++) {
    const r      = rows[i];
    const stCd   = (r['ST CD'] || r['ST_CD'] || '').toString().trim();
    const majcat = (r['MAJCAT'] || r['MAJ_CAT_CD'] || '').toString().trim();
    if (!stCd)   { errors.push(`Row ${i + 2}: ST_CD missing`); continue; }
    if (!majcat) { errors.push(`Row ${i + 2}: MAJCAT missing`); continue; }
    for (const [col, my] of monthColEntries) {
      const val = safeNum(r[col]);
      if (val === null || val === undefined) continue; // skip blank cells
      const md = parseMonthDate(my);
      records.push({ ST_CD: stCd, MAJCAT: majcat, MONTH_YEAR: my, MONTH_DATE: md || null, VAL: val });
    }
  }

  // MERGE per field column — only updates the target column, leaving the other untouched
  let success = 0, failed = 0;
  const CHUNK = 50000;

  for (let i = 0; i < records.length; i += CHUNK) {
    const chunk     = records.slice(i, i + CHUNK);
    const stageName = `##SMD_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const table = new sql.Table(stageName);
    table.create = true;
    table.columns.add('ST_CD',      sql.NVarChar(20),   { nullable: false });
    table.columns.add('MAJCAT',     sql.NVarChar(100),  { nullable: false });
    table.columns.add('MONTH_YEAR', sql.NVarChar(10),   { nullable: false });
    table.columns.add('MONTH_DATE', sql.Date,            { nullable: true  });
    table.columns.add('VAL',        sql.Decimal(18, 2), { nullable: true  });
    for (const r of chunk) table.rows.add(r.ST_CD, r.MAJCAT, r.MONTH_YEAR, r.MONTH_DATE, r.VAL);
    try {
      await pool.request().bulk(table);
      const result = await pool.request().query(`
        MERGE dbo.STORE_MONTH_DISP AS t
        USING [${stageName}] AS s ON t.ST_CD=s.ST_CD AND t.MAJCAT=s.MAJCAT AND t.MONTH_YEAR=s.MONTH_YEAR
        WHEN MATCHED THEN
          UPDATE SET ${dbCol}=s.VAL, MONTH_DATE=s.MONTH_DATE, UPDATED_AT=GETDATE()
        WHEN NOT MATCHED THEN
          INSERT (ST_CD, MAJCAT, MONTH_YEAR, MONTH_DATE, ${dbCol})
          VALUES (s.ST_CD, s.MAJCAT, s.MONTH_YEAR, s.MONTH_DATE, s.VAL);
      `);
      success += result.rowsAffected[0] ?? chunk.length;
    } catch (err2) {
      errors.push(err2.message);
      failed += chunk.length;
    } finally {
      pool.request().query(`DROP TABLE IF EXISTS [${stageName}]`).catch(() => {});
    }
  }

  const status = failed === 0 ? 'COMPLETED' : success === 0 ? 'FAILED' : 'PARTIAL';
  await logUpload(pool, 'STORE_MONTH_DISP', req.file.originalname, records.length, success, failed, errors.slice(0,100).join('\n'), status);
  res.json({ total: records.length, success, failed, errors: errors.slice(0,20), status, stores: rows.length, months: monthColEntries.length, field });
}));

// GET /api/upload/store-month-disp
router.get('/store-month-disp', asyncHandler(async (req, res) => {
  const pool  = await getPool();
  await ensureStoreMonthDispTable(pool);
  const page   = Math.max(1, parseInt(req.query.page  || '1'));
  const limit  = Math.min(100000, parseInt(req.query.limit || '50'));
  const offset = (page - 1) * limit;
  const search    = (req.query.search || '').trim();
  const like      = `%${search}%`;
  const hasSearch = search.length > 0;
  const whereSql  = hasSearch ? `WHERE ST_CD LIKE @like OR MAJCAT LIKE @like OR MONTH_YEAR LIKE @like` : '';

  const [countRes, dataRes] = await Promise.all([
    pool.request()
      .input('like', sql.NVarChar, like)
      .query(`SELECT COUNT(*) AS total FROM dbo.STORE_MONTH_DISP WITH (NOLOCK) ${whereSql}`),
    pool.request()
      .input('like',   sql.NVarChar, like)
      .input('offset', sql.Int, offset)
      .input('limit',  sql.Int, limit)
      .query(`SELECT ST_CD, MAJCAT, MONTH_YEAR, DISP_QTY, DISP_VALUE, UPDATED_AT
              FROM dbo.STORE_MONTH_DISP WITH (NOLOCK)
              ${whereSql}
              ORDER BY ST_CD, MAJCAT, MONTH_DATE, MONTH_YEAR
              OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY`),
  ]);

  res.json({ data: dataRes.recordset, total: countRes.recordset[0].total, page, limit });
}));

// GET /api/upload/store-month-disp-sample
router.get('/store-month-disp-sample', asyncHandler(async (req, res) => {
  const XLSX = require('xlsx');
  const pool = await getPool();

  const [stRes, catRes, mnRes] = await Promise.all([
    pool.request().query(`SELECT DISTINCT TOP 5 ST_CD FROM dbo.ST_MASTER ORDER BY ST_CD`),
    pool.request().query(`SELECT DISTINCT TOP 10 MAJ_CAT FROM dbo.PRODUCT_MASTER ORDER BY MAJ_CAT`),
    pool.request().query(`SELECT DISTINCT TOP 12 MONTH_YEAR FROM dbo.STORE_RXL WHERE MONTH_DATE IS NOT NULL ORDER BY MONTH_YEAR`).catch(() => ({ recordset: [] })),
  ]);

  const stores  = stRes.recordset;
  const cats    = catRes.recordset.map(r => r.MAJ_CAT).filter(Boolean);
  let months    = mnRes.recordset.map(r => r.MONTH_YEAR).filter(Boolean);
  if (!months.length) months = ['APR-2026','MAY-2026','JUN-2026'];
  if (!cats.length)   cats.push('SAMPLE_CATEGORY');

  const sampleRows = [];
  for (const s of stores) {
    for (const cat of cats) {
      const row = { 'ST CD': s.ST_CD, 'MAJCAT': cat };
      months.forEach(m => { row[m] = Math.round((10000 + Math.random() * 90000) / 1000) * 1000; });
      sampleRows.push(row);
    }
  }

  const ws = XLSX.utils.json_to_sheet(sampleRows, { header: ['ST CD','MAJCAT',...months] });
  ws['!cols'] = [{ wch:10 },{ wch:30 },...months.map(()=>({ wch:14 }))];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Store Month DISP');
  // .xlsx, not .xlsb: SheetJS 0.18.5's XLSB writer emits an xl/metadata.bin part
  // that Excel refuses -- "the file format or file extension is not valid" on a
  // file that is otherwise a well-formed package. Nothing here needs the binary
  // format; the uploader reads .xlsx through the same XLSX.read() path.
  const buf = XLSX.write(wb, { type:'buffer', bookType:'xlsx' });
  res.setHeader('Content-Type','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition','attachment; filename="STORE_MONTH_DISP_SAMPLE.xlsx"');
  res.send(buf);
}));

// ── Store Week DISP Upload ─────────────────────────────────
// In-memory progress store for background upload jobs
const swdProgress = new Map();

async function ensureStoreWeekDispTable(pool) {
  await pool.request().query(`
    IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name='STORE_WEEK_DISP' AND schema_id=SCHEMA_ID('dbo'))
    CREATE TABLE dbo.STORE_WEEK_DISP (
      ST_CD      NVARCHAR(10)   NOT NULL,
      MAJCAT     NVARCHAR(100)  NOT NULL,
      FY_YEAR    NVARCHAR(10)   NOT NULL,
      FY_WEEK    INT            NOT NULL,
      DISP_VALUE DECIMAL(18,2)  NULL,
      CREATED_AT DATETIME       DEFAULT GETDATE(),
      UPDATED_AT DATETIME       DEFAULT GETDATE(),
      CONSTRAINT PK_STORE_WEEK_DISP PRIMARY KEY (ST_CD, MAJCAT, FY_YEAR, FY_WEEK)
    )
  `);
}

// GET /api/upload/store-week-disp/progress/:jobId
router.get('/store-week-disp/progress/:jobId', (req, res) => {
  const job = swdProgress.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  res.json(job);
});

// POST /api/upload/store-week-disp  — responds immediately with jobId, processes in background
// Uploader removed 10-Nov-2026 (operator). Registered first, so it answers before the original
// handler below; the table keeps its last load and stays readable.
router.post('/store-week-disp', (req, res) => res.status(410).json({ error: 'The Store Week Display uploader was removed on 10-Nov-2026.' }));
router.post('/store-week-disp', upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

  const jobId = `swd_${Date.now()}`;
  const job = {
    stage: 'queued', fileName: req.file.originalname,
    totalRows: 0, weekCols: 0,
    totalRecords: 0, processedRecords: 0,
    totalChunks: 0, doneChunks: 0,
    status: 'running', result: null, error: null,
  };
  swdProgress.set(jobId, job);
  res.json({ jobId });   // ← client starts polling immediately

  setImmediate(async () => {
    const t0 = Date.now();
    console.log(`[SWD:${jobId}] job started — file: ${job.fileName}`);
    try {
      const pool = await getPool();
      await ensureStoreWeekDispTable(pool);

      job.stage = 'parsing';
      console.log(`[SWD:${jobId}] parsing Excel…`);
      const { rows } = await parseUploadedFile(req.file.path, { rawValues: true }, (subStage, rowCount) => {
        job.parseSubStage = subStage;
        if (rowCount > 0) job.totalRows = rowCount;
      });
      fs.unlink(req.file.path, () => {});
      console.log(`[SWD:${jobId}] parsed ${rows.length} rows in ${Date.now()-t0}ms`);

      const idCols = new Set(['st cd','st_cd','st nm','st_nm','majcat']);
      const sampleRow = rows[0] || {};
      const weekCols = Object.keys(sampleRow).filter(k => !idCols.has(k.toLowerCase().trim()));
      console.log(`[SWD:${jobId}] weekCols detected: ${weekCols.length} (sample: ${weekCols.slice(0,3).join(', ')}…)`);

      job.stage = 'building';
      job.totalRows = rows.length;
      job.weekCols  = weekCols.length;

      const records = [];
      const errors  = [];
      for (let i = 0; i < rows.length; i++) {
        const r      = rows[i];
        const stCd   = (r['ST CD'] || r['ST_CD'] || '').toString().trim();
        const majcat = (r['MAJCAT'] || '').toString().trim();
        if (!stCd)   { errors.push(`Row ${i + 2}: ST_CD missing`); continue; }
        if (!majcat) { errors.push(`Row ${i + 2}: MAJCAT missing`); continue; }
        for (const col of weekCols) {
          const parsed = parseWeekKey(col);
          if (!parsed) { errors.push(`Cannot parse week key "${col}"`); continue; }
          records.push({ ST_CD: stCd, MAJCAT: majcat, FY_YEAR: parsed.fy_year, FY_WEEK: parsed.fy_week, DISP_VALUE: safeNum(r[col]) });
        }
        if (i % 5000 === 0 && i > 0) {
          job.processedRecords = records.length;
          await new Promise(resolve => setImmediate(resolve));
        }
      }
      job.totalRecords    = records.length;
      job.processedRecords = records.length;
      console.log(`[SWD:${jobId}] built ${records.length} records, errors: ${errors.length}`);

      let success = 0, failed = 0;
      if (records.length > 0) {
        const CHUNK     = 50_000;
        const stageName = `##SWD_${Date.now()}`;
        job.stage       = 'inserting';
        job.totalChunks = Math.ceil(records.length / CHUNK);
        console.log(`[SWD:${jobId}] inserting ${records.length} records in ${job.totalChunks} chunks…`);
        try {
          for (let offset = 0; offset < records.length; offset += CHUNK) {
            const chunk = records.slice(offset, offset + CHUNK);
            const table = new sql.Table(stageName);
            table.create = offset === 0;
            table.columns.add('ST_CD',      sql.NVarChar(20),   { nullable: false });
            table.columns.add('MAJCAT',     sql.NVarChar(100),  { nullable: false });
            table.columns.add('FY_YEAR',    sql.NVarChar(10),   { nullable: false });
            table.columns.add('FY_WEEK',    sql.Int,             { nullable: false });
            table.columns.add('DISP_VALUE', sql.Decimal(18, 2), { nullable: true  });
            for (const r of chunk) table.rows.add(r.ST_CD, r.MAJCAT, r.FY_YEAR, r.FY_WEEK, r.DISP_VALUE);
            const tc = Date.now();
            await pool.request().bulk(table);
            job.doneChunks = Math.floor(offset / CHUNK) + 1;
            console.log(`[SWD:${jobId}] chunk ${job.doneChunks}/${job.totalChunks} done in ${Date.now()-tc}ms`);
            await new Promise(resolve => setImmediate(resolve));
          }
          job.stage = 'merging';
          const result = await pool.request().query(`
            MERGE dbo.STORE_WEEK_DISP AS t
            USING [${stageName}] AS s ON t.ST_CD=s.ST_CD AND t.MAJCAT=s.MAJCAT AND t.FY_YEAR=s.FY_YEAR AND t.FY_WEEK=s.FY_WEEK
            WHEN MATCHED THEN
              UPDATE SET DISP_VALUE=s.DISP_VALUE, UPDATED_AT=GETDATE()
            WHEN NOT MATCHED THEN
              INSERT (ST_CD,MAJCAT,FY_YEAR,FY_WEEK,DISP_VALUE)
              VALUES (s.ST_CD,s.MAJCAT,s.FY_YEAR,s.FY_WEEK,s.DISP_VALUE);
          `);
          success = result.rowsAffected[0] ?? records.length;
        } catch (err) {
          errors.push(err.message);
          failed = records.length;
        } finally {
          pool.request().query(`DROP TABLE IF EXISTS [${stageName}]`).catch(() => {});
        }
      }

      const status = failed === 0 ? 'COMPLETED' : success === 0 ? 'FAILED' : 'PARTIAL';
      await logUpload(pool, 'STORE_WEEK_DISP', job.fileName, records.length, success, failed, errors.slice(0,100).join('\n'), status);
      job.stage  = 'done';
      job.status = 'completed';
      job.result = { total: records.length, success, failed, errors: errors.slice(0,20), status, stores: rows.length, weeks: weekCols.length };
      console.log(`[SWD:${jobId}] DONE — ${status}, success:${success}, failed:${failed}, total time:${Date.now()-t0}ms`);
    } catch (err) {
      job.status = 'failed';
      job.error  = err.message;
      console.error(`[SWD:${jobId}] FAILED — ${err.message}`);
    }
    setTimeout(() => swdProgress.delete(jobId), 60 * 60 * 1000); // clean up after 1 h
  });
}));

// GET /api/upload/store-week-disp
router.get('/store-week-disp', asyncHandler(async (req, res) => {
  const pool  = await getPool();
  await ensureStoreWeekDispTable(pool);
  const page   = Math.max(1, parseInt(req.query.page  || '1'));
  const limit  = Math.min(100000, parseInt(req.query.limit || '50'));
  const offset = (page - 1) * limit;
  const search = (req.query.search || '').trim();
  const like   = `%${search}%`;

  const [countRes, dataRes] = await Promise.all([
    pool.request()
      .input('like', sql.NVarChar, like)
      .query(`SELECT COUNT(*) AS total FROM dbo.STORE_WEEK_DISP WHERE ST_CD LIKE @like OR MAJCAT LIKE @like OR FY_YEAR LIKE @like`),
    pool.request()
      .input('like',   sql.NVarChar, like)
      .input('offset', sql.Int, offset)
      .input('limit',  sql.Int, limit)
      .query(`SELECT ST_CD, MAJCAT, FY_YEAR, FY_WEEK, DISP_VALUE, UPDATED_AT
              FROM dbo.STORE_WEEK_DISP
              WHERE ST_CD LIKE @like OR MAJCAT LIKE @like OR FY_YEAR LIKE @like
              ORDER BY ST_CD, MAJCAT, FY_YEAR, FY_WEEK
              OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY`),
  ]);

  res.json({ data: dataRes.recordset, total: countRes.recordset[0].total, page, limit });
}));

// GET /api/upload/store-week-disp-sample
router.get('/store-week-disp-sample', asyncHandler(async (req, res) => {
  const XLSX = require('xlsx');
  const pool = await getPool();

  const [stRes, catRes, wkRes] = await Promise.all([
    pool.request().query(`SELECT DISTINCT TOP 5 ST_CD, ISNULL(ST_NM,'') AS ST_NM FROM dbo.ST_MASTER ORDER BY ST_CD`),
    pool.request().query(`SELECT DISTINCT TOP 10 MAJ_CAT FROM dbo.PRODUCT_MASTER ORDER BY MAJ_CAT`),
    pool.request().query(`SELECT DISTINCT TOP 12 FY_YEAR, FY_WEEK FROM dbo.AUTO_DISPLAY_PLAN_REF_DATA ORDER BY FY_YEAR DESC, FY_WEEK`).catch(() => ({ recordset: [] })),
  ]);

  const stores = stRes.recordset;
  const cats   = catRes.recordset.map(r => r.MAJ_CAT).filter(Boolean);
  let weeks    = wkRes.recordset.map(r => `${r.FY_YEAR}-W${String(r.FY_WEEK).padStart(2,'0')}`);
  if (!weeks.length) weeks = ['2026-27-W01','2026-27-W02','2026-27-W03'];
  if (!cats.length)  cats.push('SAMPLE_CATEGORY');

  const sampleRows = [];
  for (const s of stores) {
    for (const cat of cats.slice(0, 3)) {
      const row = { 'ST CD': s.ST_CD, 'ST NM': s.ST_NM, 'MAJCAT': cat };
      weeks.forEach(w => { row[w] = Math.round((5000 + Math.random() * 45000) / 1000) * 1000; });
      sampleRows.push(row);
    }
  }

  const ws = XLSX.utils.json_to_sheet(sampleRows, { header: ['ST CD','ST NM','MAJCAT',...weeks] });
  ws['!cols'] = [{ wch:10 },{ wch:30 },{ wch:30 },...weeks.map(()=>({ wch:16 }))];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Store Week DISP');
  // .xlsx, not .xlsb: SheetJS 0.18.5's XLSB writer emits an xl/metadata.bin part
  // that Excel refuses -- "the file format or file extension is not valid" on a
  // file that is otherwise a well-formed package. Nothing here needs the binary
  // format; the uploader reads .xlsx through the same XLSX.read() path.
  const buf = XLSX.write(wb, { type:'buffer', bookType:'xlsx' });
  res.setHeader('Content-Type','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition','attachment; filename="STORE_WEEK_DISP_SAMPLE.xlsx"');
  res.send(buf);
}));

// ── Store Week DISP Sync (DataV2.VW_STORE_WEEK_DISP → local STORE_WEEK_DISP) ──

async function ensureWeekDispSyncLog(pool) {
  await pool.request().query(`
    IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name='STORE_WEEK_DISP_SYNC_LOG' AND schema_id=SCHEMA_ID('dbo'))
      CREATE TABLE dbo.STORE_WEEK_DISP_SYNC_LOG (
        ID           INT IDENTITY(1,1) PRIMARY KEY,
        FY           NVARCHAR(20) NULL,
        STATUS       NVARCHAR(20) NOT NULL DEFAULT 'RUNNING',
        ROWS_SYNCED  INT NULL,
        ERROR_MSG    NVARCHAR(MAX) NULL,
        STARTED_AT   DATETIME NOT NULL DEFAULT GETDATE(),
        COMPLETED_AT DATETIME NULL
      );
  `);
}

// GET /api/upload/sync-store-week-disp-fys
router.get('/sync-store-week-disp-fys', asyncHandler(async (req, res) => {
  const pool = await getPool();
  try {
    const r = await pool.request().query(
      `SELECT DISTINCT FY_YEAR AS FY FROM [DataV2].[dbo].[VW_STORE_WEEK_DISP] WHERE FY_YEAR IS NOT NULL ORDER BY FY_YEAR DESC`
    );
    res.json(r.recordset.map(x => x.FY));
  } catch (_) { res.json([]); }
}));

// POST /api/upload/sync-store-week-disp  body: { fy? }
// Uploader removed 10-Nov-2026 (operator). Registered first, so it answers before the original
// handler below; the table keeps its last load and stays readable.
router.post('/sync-store-week-disp', (req, res) => res.status(410).json({ error: 'The Store Week Display uploader was removed on 10-Nov-2026.' }));
router.post('/sync-store-week-disp', asyncHandler(async (req, res) => {
  const pool = await getPool();
  await ensureStoreWeekDispTable(pool);
  await ensureWeekDispSyncLog(pool);

  const { fy } = req.body || {};
  const fyClean = fy ? String(fy).replace(/'/g, "''") : null;

  const running = await pool.request().query(
    `SELECT TOP 1 1 AS r FROM dbo.STORE_WEEK_DISP_SYNC_LOG WHERE STATUS='RUNNING'`
  );
  if (running.recordset.length) {
    return res.status(409).json({ error: 'A Store Week DISP sync is already running' });
  }

  const logRes = await pool.request()
    .input('FY', sql.NVarChar(20), fyClean)
    .query(`INSERT INTO dbo.STORE_WEEK_DISP_SYNC_LOG (FY) VALUES (@FY); SELECT SCOPE_IDENTITY() AS ID`);
  const logId = logRes.recordset[0].ID;

  res.json({ message: 'Store Week DISP sync started', logId, fy: fyClean });

  setImmediate(async () => {
    try {
      const t0 = Date.now();
      const fyFilter = fyClean ? `WHERE FY_YEAR = '${fyClean}'` : '';
      const mergeRes = await pool.request().query(`
        MERGE dbo.STORE_WEEK_DISP AS tgt
        USING (
          SELECT ST_CD, MAJCAT, FY_YEAR, FY_WEEK, DISP_VALUE
          FROM [DataV2].[dbo].[VW_STORE_WEEK_DISP]
          ${fyFilter}
        ) AS src ON (
          tgt.ST_CD   = src.ST_CD   AND
          tgt.MAJCAT  = src.MAJCAT  AND
          tgt.FY_YEAR = src.FY_YEAR AND
          tgt.FY_WEEK = src.FY_WEEK
        )
        WHEN MATCHED THEN
          UPDATE SET tgt.DISP_VALUE = src.DISP_VALUE, tgt.UPDATED_AT = GETDATE()
        WHEN NOT MATCHED THEN
          INSERT (ST_CD, MAJCAT, FY_YEAR, FY_WEEK, DISP_VALUE)
          VALUES (src.ST_CD, src.MAJCAT, src.FY_YEAR, src.FY_WEEK, src.DISP_VALUE);
      `);
      const rows = (mergeRes.rowsAffected || [0]).reduce((a, b) => a + b, 0);
      console.log(`[sync-store-week-disp] logId=${logId} fy=${fyClean||'ALL'} DONE in ${Date.now()-t0}ms rows=${rows}`);
      await pool.request()
        .input('ID',   sql.Int, logId)
        .input('ROWS', sql.Int, rows)
        .query(`UPDATE dbo.STORE_WEEK_DISP_SYNC_LOG SET STATUS='DONE', ROWS_SYNCED=@ROWS, COMPLETED_AT=GETDATE() WHERE ID=@ID`);
    } catch (err) {
      console.error('[sync-store-week-disp] failed:', err.message);
      await pool.request()
        .input('ID',  sql.Int,              logId)
        .input('ERR', sql.NVarChar(sql.MAX), err.message)
        .query(`UPDATE dbo.STORE_WEEK_DISP_SYNC_LOG SET STATUS='FAILED', ERROR_MSG=@ERR, COMPLETED_AT=GETDATE() WHERE ID=@ID`)
        .catch(() => {});
    }
  });
}));

// GET /api/upload/sync-store-week-disp-status
router.get('/sync-store-week-disp-status', asyncHandler(async (req, res) => {
  const pool = await getPool();
  try {
    const result = await pool.request().query(
      `SELECT TOP 10 ID, FY, STATUS, ROWS_SYNCED, ERROR_MSG, STARTED_AT, COMPLETED_AT
       FROM dbo.STORE_WEEK_DISP_SYNC_LOG ORDER BY STARTED_AT DESC`
    );
    res.json(result.recordset);
  } catch (_) { res.json([]); }
}));

// ── Store Calendar Sync (DataV2.stg_st_calendar → local STG_ST_CALENDAR) ──

// Ensure local table + log table exist on first use
async function ensureCalendarTables(pool) {
  await pool.request().query(`
    IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name='STG_ST_CALENDAR' AND schema_id=SCHEMA_ID('dbo'))
      SELECT TOP 0 * INTO dbo.STG_ST_CALENDAR FROM DataV2.dbo.stg_st_calendar;

    IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name='CALENDAR_SYNC_LOG' AND schema_id=SCHEMA_ID('dbo'))
      CREATE TABLE dbo.CALENDAR_SYNC_LOG (
        ID           INT IDENTITY(1,1) PRIMARY KEY,
        FY           NVARCHAR(20) NULL,
        STATUS       NVARCHAR(20) NOT NULL DEFAULT 'RUNNING',
        ROWS_SYNCED  INT NULL,
        ERROR_MSG    NVARCHAR(MAX) NULL,
        STARTED_AT   DATETIME NOT NULL DEFAULT GETDATE(),
        COMPLETED_AT DATETIME NULL
      );

    -- Add FY column if upgrading from older schema
    IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id=OBJECT_ID('dbo.CALENDAR_SYNC_LOG') AND name='FY')
      ALTER TABLE dbo.CALENDAR_SYNC_LOG ADD FY NVARCHAR(20) NULL;
  `);

  // Reconcile local mirror with the source schema. The old sync did a positional
  // `INSERT ... SELECT *`, which breaks the moment the source gains/re-orders a
  // column (e.g. a new `date` column landing on a local `tinyint` slot →
  // "Operand type clash: date is incompatible with tinyint"). Keep the local
  // table a faithful, name-for-name mirror of DataV2.dbo.stg_st_calendar:
  //   1. add columns present in the source but missing locally (with their exact type),
  //   2. drop local-only columns that the source doesn't have (stray/manual additions).
  await reconcileCalendarSchema(pool);
}

// Add source-missing columns and drop local-only columns so STG_ST_CALENDAR
// matches DataV2.dbo.stg_st_calendar by name. Idempotent; safe to call every sync.
async function reconcileCalendarSchema(pool) {
  const srcCols = (await pool.request().query(`
    SELECT COLUMN_NAME nm,
           DATA_TYPE dt,
           CHARACTER_MAXIMUM_LENGTH len,
           NUMERIC_PRECISION prec,
           NUMERIC_SCALE scale
    FROM DataV2.INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_NAME='stg_st_calendar' AND TABLE_SCHEMA='dbo'
    ORDER BY ORDINAL_POSITION`)).recordset;

  const locCols = (await pool.request().query(`
    SELECT COLUMN_NAME nm
    FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_NAME='STG_ST_CALENDAR' AND TABLE_SCHEMA='dbo'`)).recordset;

  const locSet = new Set(locCols.map(c => c.nm.toLowerCase()));
  const srcSet = new Set(srcCols.map(c => c.nm.toLowerCase()));

  // Render a source column's SQL type declaration
  const typeDecl = (c) => {
    const dt = c.dt.toLowerCase();
    if (['varchar', 'nvarchar', 'char', 'nchar'].includes(dt)) {
      const len = c.len === -1 ? 'MAX' : (c.len || 255);
      return `${dt.toUpperCase()}(${len})`;
    }
    if (['decimal', 'numeric'].includes(dt)) {
      return `${dt.toUpperCase()}(${c.prec || 18},${c.scale || 6})`;
    }
    return dt.toUpperCase(); // date, datetime, int, tinyint, bit, float, etc.
  };

  // 1. Add columns the source has but the local mirror is missing
  for (const c of srcCols) {
    if (!locSet.has(c.nm.toLowerCase())) {
      try {
        await pool.request().query(
          `ALTER TABLE dbo.STG_ST_CALENDAR ADD [${c.nm}] ${typeDecl(c)} NULL`
        );
        console.log(`[sync-calendar] added missing column [${c.nm}] ${typeDecl(c)}`);
      } catch (e) { console.warn(`[sync-calendar] add col [${c.nm}]:`, e.message); }
    }
  }

  // 2. Drop local-only columns that the source no longer has (keeps mirror faithful).
  //    These are stray/manual additions (e.g. an ID column) that would otherwise
  //    break a name-matched insert.
  for (const c of locCols) {
    if (!srcSet.has(c.nm.toLowerCase())) {
      try {
        // drop any default constraint bound to the column first, then the column
        await pool.request().query(`
          DECLARE @df NVARCHAR(200);
          SELECT @df = dc.name FROM sys.default_constraints dc
            JOIN sys.columns col ON col.default_object_id = dc.object_id
           WHERE col.object_id = OBJECT_ID('dbo.STG_ST_CALENDAR') AND col.name = '${c.nm.replace(/'/g, "''")}';
          IF @df IS NOT NULL EXEC('ALTER TABLE dbo.STG_ST_CALENDAR DROP CONSTRAINT [' + @df + ']');
          ALTER TABLE dbo.STG_ST_CALENDAR DROP COLUMN [${c.nm}];
        `);
        console.log(`[sync-calendar] dropped local-only column [${c.nm}]`);
      } catch (e) { console.warn(`[sync-calendar] drop col [${c.nm}]:`, e.message); }
    }
  }
}

// Build the explicit, name-matched shared column list for INSERT ... SELECT.
// Only columns present in BOTH tables are synced — immune to column re-ordering
// and to either side having extra columns.
async function calendarSharedColumns(pool) {
  const src = (await pool.request().query(`
    SELECT COLUMN_NAME nm, ORDINAL_POSITION pos FROM DataV2.INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_NAME='stg_st_calendar' AND TABLE_SCHEMA='dbo'`)).recordset;
  const loc = new Set((await pool.request().query(`
    SELECT COLUMN_NAME nm FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_NAME='STG_ST_CALENDAR' AND TABLE_SCHEMA='dbo'`)).recordset
    .map(c => c.nm.toLowerCase()));
  return src
    .filter(c => loc.has(c.nm.toLowerCase()))
    .sort((a, b) => a.pos - b.pos)
    .map(c => `[${c.nm}]`);
}

// Ensure STG_ST_CALENDAR exists for an upload. Prefer mirroring the DataV2 source
// schema (preserves date/number column types); if DataV2 is unreachable and the
// table is absent, create a best-effort all-NVARCHAR table from the uploaded file
// headers so the uploader still works standalone.
async function ensureStoreCalendarTableForUpload(pool, headers) {
  const exists = (await pool.request().query(
    `SELECT 1 FROM sys.tables WHERE name='STG_ST_CALENDAR' AND schema_id=SCHEMA_ID('dbo')`
  )).recordset.length > 0;
  if (exists) return;

  try {
    await pool.request().query(
      `SELECT TOP 0 * INTO dbo.STG_ST_CALENDAR FROM DataV2.dbo.stg_st_calendar`
    );
    return;
  } catch (e) {
    console.warn('[store-calendar upload] DataV2 mirror unavailable, creating table from file headers:', e.message);
  }

  const seen = new Set();
  const colDefs = [];
  for (const h of headers) {
    const clean = String(h).trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    colDefs.push(`[${clean.replace(/]/g, ']]')}] NVARCHAR(255) NULL`);
  }
  if (!colDefs.length) throw new Error('Cannot create STG_ST_CALENDAR: file had no usable headers');
  await pool.request().query(`CREATE TABLE dbo.STG_ST_CALENDAR (${colDefs.join(', ')})`);
}

// GET /api/upload/sync-calendar-fys  – FY list from local table (falls back to DataV2)
router.get('/sync-calendar-fys', asyncHandler(async (req, res) => {
  const pool = await getPool();
  try {
    // Try local table first; if empty/missing fall back to DataV2
    const local = await pool.request().query(
      `SELECT DISTINCT FY FROM dbo.STG_ST_CALENDAR WHERE FY IS NOT NULL ORDER BY FY DESC`
    );
    if (local.recordset.length) {
      return res.json(local.recordset.map(r => r.FY));
    }
    const remote = await pool.request().query(
      `SELECT DISTINCT FY FROM DataV2.dbo.stg_st_calendar WHERE FY IS NOT NULL ORDER BY FY DESC`
    );
    res.json(remote.recordset.map(r => r.FY));
  } catch (_) {
    res.json([]);
  }
}));

// POST /api/upload/sync-calendar  body: { fy? }
router.post('/sync-calendar', asyncHandler(async (req, res) => {
  const pool = await getPool();
  await ensureCalendarTables(pool);

  const { fy } = req.body || {};
  const fyClean = fy ? String(fy).replace(/'/g, "''") : null;

  // Reject if already running
  const running = await pool.request().query(
    `SELECT TOP 1 1 AS r FROM dbo.CALENDAR_SYNC_LOG WHERE STATUS='RUNNING'`
  );
  if (running.recordset.length) {
    return res.status(409).json({ error: 'A calendar sync is already running' });
  }

  const logRes = await pool.request()
    .input('FY', sql.NVarChar(20), fyClean)
    .query(`INSERT INTO dbo.CALENDAR_SYNC_LOG (FY) VALUES (@FY); SELECT SCOPE_IDENTITY() AS ID`);
  const logId = logRes.recordset[0].ID;

  res.json({ message: 'Calendar sync started', logId, fy: fyClean });

  setImmediate(async () => {
    try {
      const t0 = Date.now();
      let rows;

      // Explicit, name-matched column list (shared between source & local).
      // NEVER `SELECT *` here — positional inserts break on any schema drift.
      const colList = (await calendarSharedColumns(pool)).join(', ');

      if (fyClean) {
        // FY-specific: delete that FY and re-insert
        await pool.request().query(`DELETE FROM dbo.STG_ST_CALENDAR WHERE FY = '${fyClean}'`);
        const insertRes = await pool.request().query(
          `INSERT INTO dbo.STG_ST_CALENDAR (${colList})
           SELECT ${colList} FROM DataV2.dbo.stg_st_calendar WHERE FY = '${fyClean}'`
        );
        rows = (insertRes.rowsAffected || [0]).reduce((a, b) => a + b, 0);
      } else {
        // Full refresh
        await pool.request().query(`TRUNCATE TABLE dbo.STG_ST_CALENDAR`);
        const insertRes = await pool.request().query(
          `INSERT INTO dbo.STG_ST_CALENDAR (${colList})
           SELECT ${colList} FROM DataV2.dbo.stg_st_calendar`
        );
        rows = (insertRes.rowsAffected || [0]).reduce((a, b) => a + b, 0);
      }

      console.log(`[sync-calendar] logId=${logId} fy=${fyClean||'ALL'} DONE in ${Date.now()-t0}ms rows=${rows}`);
      await pool.request()
        .input('ID',   sql.Int, logId)
        .input('ROWS', sql.Int, rows)
        .query(`UPDATE dbo.CALENDAR_SYNC_LOG SET STATUS='DONE', ROWS_SYNCED=@ROWS, COMPLETED_AT=GETDATE() WHERE ID=@ID`);
    } catch (err) {
      console.error('[sync-calendar] failed:', err.message);
      await pool.request()
        .input('ID',  sql.Int,              logId)
        .input('ERR', sql.NVarChar(sql.MAX), err.message)
        .query(`UPDATE dbo.CALENDAR_SYNC_LOG SET STATUS='FAILED', ERROR_MSG=@ERR, COMPLETED_AT=GETDATE() WHERE ID=@ID`)
        .catch(() => {});
    }
  });
}));

// GET /api/upload/sync-calendar-status
router.get('/sync-calendar-status', asyncHandler(async (req, res) => {
  const pool = await getPool();
  try {
    const result = await pool.request().query(
      `SELECT TOP 10 ID, FY, STATUS, ROWS_SYNCED, ERROR_MSG, STARTED_AT, COMPLETED_AT
       FROM dbo.CALENDAR_SYNC_LOG ORDER BY STARTED_AT DESC`
    );
    res.json(result.recordset);
  } catch (_) {
    res.json([]);
  }
}));

// GET /api/upload/sync-calendar-count
router.get('/sync-calendar-count', asyncHandler(async (req, res) => {
  const pool = await getPool();
  try {
    const result = await pool.request().query(`
      SELECT
        (SELECT COUNT(*) FROM dbo.STG_ST_CALENDAR)          AS total_rows,
        (SELECT COUNT(DISTINCT FY) FROM dbo.STG_ST_CALENDAR) AS fy_count,
        (SELECT TOP 1 COMPLETED_AT FROM dbo.CALENDAR_SYNC_LOG
         WHERE STATUS='DONE' ORDER BY ID DESC)               AS last_synced
    `);
    res.json(result.recordset[0]);
  } catch (_) {
    res.json({ total_rows: 0, fy_count: 0, last_synced: null });
  }
}));

// ── Store Calendar Browse ──────────────────────────────────
// GET /api/upload/store-calendar
router.get('/store-calendar', asyncHandler(async (req, res) => {
  const pool = await getPool();
  const page   = parseInt(req.query.page)  || 1;
  const limit  = parseInt(req.query.limit) || 50;
  const offset = (page - 1) * limit;
  const search = req.query.search || '';
  const fy     = req.query.fy     || '';
  const stCd   = req.query.st_cd  || '';

  try {
    // Discover columns dynamically
    const colRes = await pool.request().query(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_NAME = 'STG_ST_CALENDAR' AND TABLE_SCHEMA = 'dbo'
       ORDER BY ORDINAL_POSITION`
    );
    const cols   = colRes.recordset.map(r => r.COLUMN_NAME);
    const hasCol = name => cols.some(c => c.toUpperCase() === name.toUpperCase());

    const stCol      = hasCol('ST_CD')        ? 'ST_CD'        : null;
    const nmCol      = hasCol('ST_NM')        ? 'ST_NM'        : null;
    const fyCol      = hasCol('FY')           ? 'FY'           : hasCol('FY_YEAR')    ? 'FY_YEAR'    : null;
    const fyWkCol    = hasCol('FY_FY_WK')     ? 'FY_FY_WK'     : hasCol('FY_WEEK')   ? 'FY_WEEK'    : null;
    const wkStartCol = hasCol('FY_WK_ST_DT')  ? 'FY_WK_ST_DT'  : hasCol('WK_START_DT') ? 'WK_START_DT' : null;
    const wkEndCol   = hasCol('FY_WK_END_DT') ? 'FY_WK_END_DT' : hasCol('WK_END_DT')   ? 'WK_END_DT'   : null;

    // Derive MONTH_YEAR from wkStartCol; LY date columns are already native in this table
    const canDerive = !!(wkStartCol);
    const DERIVED   = ['MONTH_YEAR'];
    let augCols = cols;
    if (canDerive) {
      const anchorCol = wkEndCol || wkStartCol;
      const anchorIdx = anchorCol ? cols.findIndex(c => c.toUpperCase() === anchorCol.toUpperCase()) : -1;
      const insertAt  = anchorIdx >= 0 ? anchorIdx + 1 : cols.length;
      augCols = [...cols.slice(0, insertAt), ...DERIVED, ...cols.slice(insertAt)];
    }

    let where = 'WHERE 1=1';
    if (fy && fyCol)     where += ` AND c.${fyCol} = @fy`;
    if (stCd && stCol)   where += ` AND c.${stCol} LIKE @stCd`;
    if (search && stCol) where += ` AND (c.${stCol} LIKE @search${nmCol ? ` OR c.${nmCol} LIKE @search` : ''})`;

    // Build LY join condition (FY format 'YYYY-YY' → previous year)
    const lyFyExpr = fyCol
      ? `CAST(CAST(LEFT(c.${fyCol}, 4) AS INT) - 1 AS VARCHAR(4)) + '-' + SUBSTRING(c.${fyCol}, 3, 2)`
      : 'NULL';

    const selectDerived = canDerive ? `,
      CASE WHEN c.${wkStartCol} IS NOT NULL
        THEN LEFT(DATENAME(MONTH, c.${wkStartCol}), 3) + '-' + CAST(YEAR(c.${wkStartCol}) AS VARCHAR(4))
      END AS MONTH_YEAR` : '';

    const fromClause = `FROM dbo.STG_ST_CALENDAR c`;

    const buildReq = () => pool.request()
      .input('search', sql.NVarChar, `%${search}%`)
      .input('stCd',   sql.NVarChar, `%${stCd}%`)
      .input('fy',     sql.NVarChar, fy)
      .input('offset', sql.Int, offset)
      .input('limit',  sql.Int, limit);

    const countSql = `SELECT COUNT(*) AS total FROM dbo.STG_ST_CALENDAR c ${where}`;
    const dataSql  = `SELECT c.*${selectDerived} ${fromClause} ${where}
                      ORDER BY (SELECT NULL) OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY`;

    const [cntRes, dataRes] = await Promise.all([
      buildReq().query(countSql),
      buildReq().query(dataSql),
    ]);

    res.json({
      data:    dataRes.recordset,
      columns: augCols,
      total:   cntRes.recordset[0].total,
      page, limit,
    });
  } catch (_) {
    // Table not created yet (no sync done)
    res.json({ data: [], columns: [], total: 0, page, limit });
  }
}));

// GET /api/upload/store-calendar-export  – full Excel download (no pagination)
router.get('/store-calendar-export', asyncHandler(async (req, res) => {
  const XLSX = require('xlsx');
  const pool = await getPool();
  const search = req.query.search || '';
  const fy     = req.query.fy     || '';

  const colRes = await pool.request().query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_NAME='STG_ST_CALENDAR' AND TABLE_SCHEMA='dbo'
     ORDER BY ORDINAL_POSITION`
  );
  const cols   = colRes.recordset.map(r => r.COLUMN_NAME);
  const hasCol = name => cols.some(c => c.toUpperCase() === name.toUpperCase());

  const stCol      = hasCol('ST_CD')        ? 'ST_CD'        : null;
  const nmCol      = hasCol('ST_NM')        ? 'ST_NM'        : null;
  const fyCol      = hasCol('FY')           ? 'FY'           : hasCol('FY_YEAR')    ? 'FY_YEAR'    : null;
  const fyWkCol    = hasCol('FY_FY_WK')     ? 'FY_FY_WK'     : hasCol('FY_WEEK')   ? 'FY_WEEK'    : null;
  const wkStartCol = hasCol('FY_WK_ST_DT')  ? 'FY_WK_ST_DT'  : hasCol('WK_START_DT') ? 'WK_START_DT' : null;
  const wkEndCol   = hasCol('FY_WK_END_DT') ? 'FY_WK_END_DT' : hasCol('WK_END_DT')   ? 'WK_END_DT'   : null;

  const canDerive = !!(wkStartCol);
  const DERIVED   = ['MONTH_YEAR'];
  let augCols = cols;
  if (canDerive) {
    const anchorCol = wkEndCol || wkStartCol;
    const anchorIdx = anchorCol ? cols.findIndex(c => c.toUpperCase() === anchorCol.toUpperCase()) : -1;
    const insertAt  = anchorIdx >= 0 ? anchorIdx + 1 : cols.length;
    augCols = [...cols.slice(0, insertAt), ...DERIVED, ...cols.slice(insertAt)];
  }

  // Excel-friendly labels
  const COL_EXCEL_LABELS = {
    FY_WK_ST_DT:     'FY WK ST DT',
    FY_WK_END_DT:    'FY WK END DT',
    LY_FY_WK_ST_DT:  'LY FY WK ST DT',
    LY_FY_WK_END_DT: 'LY FY WK END DT',
    MONTH_YEAR:      'Month-Year',
  };

  let where = 'WHERE 1=1';
  if (fy && fyCol)     where += ` AND c.${fyCol} = @fy`;
  if (search && stCol) where += ` AND (c.${stCol} LIKE @search${nmCol ? ` OR c.${nmCol} LIKE @search` : ''})`;

  const selectDerived = canDerive ? `,
    CASE WHEN c.${wkStartCol} IS NOT NULL
      THEN LEFT(DATENAME(MONTH, c.${wkStartCol}), 3) + '-' + CAST(YEAR(c.${wkStartCol}) AS VARCHAR(4))
    END AS MONTH_YEAR` : '';

  const fromClause = `FROM dbo.STG_ST_CALENDAR c`;

  const dataRes = await pool.request()
    .input('search', sql.NVarChar, `%${search}%`)
    .input('fy',     sql.NVarChar, fy)
    .query(`SELECT c.*${selectDerived} ${fromClause} ${where} ORDER BY (SELECT NULL)`);

  const fmtDate = v => (v instanceof Date) ? v.toLocaleDateString('en-IN') : (v ?? '');
  const rows = dataRes.recordset.map(r => {
    const out = {};
    augCols.forEach(c => {
      const label = COL_EXCEL_LABELS[c] || c;
      const v = r[c];
      out[label] = fmtDate(v);
    });
    return out;
  });

  const headers = augCols.map(c => COL_EXCEL_LABELS[c] || c);
  const ws = XLSX.utils.json_to_sheet(rows, { header: headers });
  ws['!cols'] = headers.map(() => ({ wch: 15 }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Store Calendar');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsb' });
  const fyLabel = fy ? `_${fy.replace('-', '')}` : '';
  res.setHeader('Content-Type', 'application/vnd.ms-excel.sheet.binary.macroEnabled.12');
  res.setHeader('Content-Disposition', `attachment; filename="StoreCalendar${fyLabel}.xlsb"`);
  res.send(buf);
}));

// POST /api/upload/store-calendar  – bulk upload rows into STG_ST_CALENDAR.
//   mode: 'append' (default) adds rows; 'replace' truncates the whole table first.
// File headers are matched to table columns by name (case/space/underscore-insensitive);
// unmatched file columns (e.g. the derived Month-Year) are ignored. Date columns accept
// ISO/Indian date strings and Excel serials; values are converted per destination type.
router.post('/store-calendar', upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

  const mode = (req.body.mode || 'append').toLowerCase() === 'replace' ? 'replace' : 'append';
  const pool = await getPool();

  // Parse first so we can build the table from headers if it doesn't exist yet.
  let { headers, rows } = await parseUploadedFile(req.file.path);
  fs.unlink(req.file.path, () => {});
  rows = rows || [];
  if (!headers || !headers.length) headers = rows.length ? Object.keys(rows[0]) : [];

  if (!rows.length) {
    await logUpload(pool, 'STORE_CALENDAR', req.file.originalname, 0, 0, 0, 'File had no data rows', 'FAILED');
    return res.status(400).json({ error: 'File has no data rows', total: 0, success: 0, failed: 0 });
  }

  await ensureStoreCalendarTableForUpload(pool, headers);

  // Discover destination columns + types
  const destCols = (await pool.request().query(
    `SELECT COLUMN_NAME nm, DATA_TYPE dt
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_NAME='STG_ST_CALENDAR' AND TABLE_SCHEMA='dbo'
     ORDER BY ORDINAL_POSITION`
  )).recordset;

  const norm = s => String(s).toLowerCase().replace(/[\s_]+/g, '').trim();
  const destByNorm = new Map(destCols.map(c => [norm(c.nm), c]));

  // Map file headers → destination columns (first match wins; unmatched ignored)
  const mapping = []; // { header, col, dt }
  const usedCols = new Set();
  for (const h of headers) {
    const dc = destByNorm.get(norm(h));
    if (dc && !usedCols.has(dc.nm)) {
      mapping.push({ header: h, col: dc.nm, dt: dc.dt.toLowerCase() });
      usedCols.add(dc.nm);
    }
  }

  if (!mapping.length) {
    return res.status(400).json({
      error: 'No file columns matched STG_ST_CALENDAR. Expected headers like ST_CD, FY, CAL_DATE, FY_FY_WK, FY_WK_ST_DT, FY_WK_END_DT.',
      total: rows.length, success: 0, failed: rows.length,
    });
  }
  if (!mapping.some(m => m.col.toUpperCase() === 'ST_CD')) {
    return res.status(400).json({ error: 'ST_CD column is required but was not found in the file.', total: rows.length, success: 0, failed: rows.length });
  }

  const DATE_TYPES = new Set(['date', 'datetime', 'datetime2', 'smalldatetime']);
  const NUM_TYPES  = new Set(['int', 'bigint', 'smallint', 'tinyint', 'decimal', 'numeric', 'float', 'real', 'money', 'smallmoney']);

  // Coerce a raw cell to the JS value appropriate for its destination column type.
  const coerce = (val, dt) => {
    if (val === null || val === undefined || val === '') return null;
    if (DATE_TYPES.has(dt)) { const iso = toIsoDate(val); return iso ? new Date(`${iso}T00:00:00Z`) : null; }
    if (NUM_TYPES.has(dt))  return safeNum(val);
    return String(val).trim();
  };
  // Staging column type per destination type (decoupled from the exact destination
  // precision; INSERT ... SELECT does the final implicit conversion).
  const stageType = (dt) => DATE_TYPES.has(dt) ? sql.DateTime2 : NUM_TYPES.has(dt) ? sql.Decimal(38, 6) : sql.NVarChar(sql.MAX);

  if (mode === 'replace') {
    await pool.request().query(`TRUNCATE TABLE dbo.STG_ST_CALENDAR`);
  }

  let success = 0, failed = 0;
  const errors = [];
  const CHUNK = 50000;
  const colListSql = mapping.map(m => `[${m.col}]`).join(', ');

  for (let i = 0; i < rows.length; i += CHUNK) {
    const chunk = rows.slice(i, i + CHUNK);
    const stageName = `##CAL_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const tbl = new sql.Table(stageName);
    tbl.create = true;
    for (const m of mapping) tbl.columns.add(m.col, stageType(m.dt), { nullable: true });
    for (const r of chunk) tbl.rows.add(...mapping.map(m => coerce(r[m.header], m.dt)));
    try {
      await pool.request().bulk(tbl);
      const ins = await pool.request().query(
        `INSERT INTO dbo.STG_ST_CALENDAR (${colListSql}) SELECT ${colListSql} FROM [${stageName}]`
      );
      success += (ins.rowsAffected || [0]).reduce((a, b) => a + b, 0) || chunk.length;
    } catch (err) {
      errors.push(err.message);
      failed += chunk.length;
    } finally {
      pool.request().query(`DROP TABLE IF EXISTS [${stageName}]`).catch(() => {});
    }
  }

  const status = failed === 0 ? 'COMPLETED' : success === 0 ? 'FAILED' : 'PARTIAL';
  await logUpload(pool, 'STORE_CALENDAR', req.file.originalname, rows.length, success, failed, errors.slice(0, 100).join('\n'), status);
  res.json({ total: rows.length, success, failed, errors: errors.slice(0, 20), status, columns: mapping.map(m => m.col), mode });
}));

// ── Store Master Sync (DataV2.PLANNING_STORE_PLANT_MASTER → local ST_MASTER) ──
// POST /api/upload/sync-store-master
router.post('/sync-store-master', asyncHandler(async (req, res) => {
  const pool   = await getPool();

  // ── Ensure log table exists ──────────────────────────────
  await pool.request().query(`
    IF NOT EXISTS (SELECT * FROM sysobjects WHERE name='STORE_MASTER_SYNC_LOG' AND xtype='U')
    CREATE TABLE dbo.STORE_MASTER_SYNC_LOG (
      ID INT IDENTITY(1,1) PRIMARY KEY,
      STATUS NVARCHAR(20) DEFAULT 'RUNNING',
      ROWS_SYNCED INT,
      ERROR_MSG NVARCHAR(MAX),
      STARTED_AT DATETIME DEFAULT GETDATE(),
      COMPLETED_AT DATETIME
    );
  `);

  const logRes = await pool.request().query(
    `INSERT INTO dbo.STORE_MASTER_SYNC_LOG (STATUS) OUTPUT INSERTED.ID VALUES ('RUNNING')`
  );
  const logId = logRes.recordset[0].ID;
  res.json({ message: 'Sync started', logId });

  // ── Background sync ──────────────────────────────────────
  setImmediate(async () => {
    const t0 = Date.now();
    try {
      // Add new columns to ST_MASTER if missing
      const addCols = [
        `IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id=OBJECT_ID('dbo.ST_MASTER') AND name='GRID_ST_STS')   ALTER TABLE dbo.ST_MASTER ADD GRID_ST_STS   NVARCHAR(20)  NULL;`,
        `IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id=OBJECT_ID('dbo.ST_MASTER') AND name='REF_ST_CD_1')   ALTER TABLE dbo.ST_MASTER ADD REF_ST_CD_1   NVARCHAR(20)  NULL;`,
        `IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id=OBJECT_ID('dbo.ST_MASTER') AND name='REF_ST_NM_1')   ALTER TABLE dbo.ST_MASTER ADD REF_ST_NM_1   NVARCHAR(100) NULL;`,
        `IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id=OBJECT_ID('dbo.ST_MASTER') AND name='REF_GRP_NEW_1') ALTER TABLE dbo.ST_MASTER ADD REF_GRP_NEW_1 NVARCHAR(50)  NULL;`,
        `IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id=OBJECT_ID('dbo.ST_MASTER') AND name='REF_GRP_OLD_1') ALTER TABLE dbo.ST_MASTER ADD REF_GRP_OLD_1 NVARCHAR(50)  NULL;`,
        `IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id=OBJECT_ID('dbo.ST_MASTER') AND name='OLD_CD')        ALTER TABLE dbo.ST_MASTER ADD OLD_CD        NVARCHAR(20)  NULL;`,
        `IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id=OBJECT_ID('dbo.ST_MASTER') AND name='OLD_NM')        ALTER TABLE dbo.ST_MASTER ADD OLD_NM        NVARCHAR(100) NULL;`,
        `IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id=OBJECT_ID('dbo.ST_MASTER') AND name='OLD_AREA')      ALTER TABLE dbo.ST_MASTER ADD OLD_AREA      DECIMAL(18,2) NULL;`,
        `IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id=OBJECT_ID('dbo.ST_MASTER') AND name='OLD_DT')        ALTER TABLE dbo.ST_MASTER ADD OLD_DT        DATETIME      NULL;`,
        `IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id=OBJECT_ID('dbo.ST_MASTER') AND name='REGION_GRP_OLD')  ALTER TABLE dbo.ST_MASTER ADD REGION_GRP_OLD  NVARCHAR(100) NULL;`,
        `IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id=OBJECT_ID('dbo.ST_MASTER') AND name='PUJA_STAT')       ALTER TABLE dbo.ST_MASTER ADD PUJA_STAT       NVARCHAR(50)  NULL;`,
        `IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id=OBJECT_ID('dbo.ST_MASTER') AND name='WINTER_GRP_STAT') ALTER TABLE dbo.ST_MASTER ADD WINTER_GRP_STAT NVARCHAR(50)  NULL;`,
        `IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id=OBJECT_ID('dbo.ST_MASTER') AND name='WINTER_GROUP')    ALTER TABLE dbo.ST_MASTER ADD WINTER_GROUP    NVARCHAR(50)  NULL;`,
        `IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id=OBJECT_ID('dbo.ST_MASTER') AND name='REGION_GRP_OLD_2') ALTER TABLE dbo.ST_MASTER ADD REGION_GRP_OLD_2 NVARCHAR(50) NULL;`,
        `IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id=OBJECT_ID('dbo.ST_MASTER') AND name='DIWALI_1')   ALTER TABLE dbo.ST_MASTER ADD DIWALI_1   NVARCHAR(5)   NULL;`,
        `IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id=OBJECT_ID('dbo.ST_MASTER') AND name='CHHAT_1')    ALTER TABLE dbo.ST_MASTER ADD CHHAT_1    NVARCHAR(5)   NULL;`,
        `IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id=OBJECT_ID('dbo.ST_MASTER') AND name='REMARKS')    ALTER TABLE dbo.ST_MASTER ADD REMARKS    NVARCHAR(500) NULL;`,
        `IF NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id=OBJECT_ID('dbo.ST_MASTER') AND name='SYNCED_AT')  ALTER TABLE dbo.ST_MASTER ADD SYNCED_AT  DATETIME      NULL;`,
      ];
      for (const s of addCols) await pool.request().query(s);

      const mergeRes = await pool.request().query(`
        MERGE dbo.ST_MASTER AS target
        USING (
          SELECT * FROM (
            SELECT
              ST_CD, ST_NM, RDC_CD, RDC_NM, HUB_CD, HUB_NM,
              STATUS, GRID_ST_STS, OP_DATE, CAST(AREA AS NVARCHAR(50)) AS AREA,
              STATE, REF_STATE,
              REF_ST_CD, REF_ST_NM,
              CAST(REF_GRP_NEW AS NVARCHAR(50)) AS REF_GRP_NEW,
              CAST(REF_GRP_OLD AS NVARCHAR(50)) AS REF_GRP_OLD,
              REF_ST_CD_1, REF_ST_NM_1,
              CAST(REF_GRP_NEW_1 AS NVARCHAR(50)) AS REF_GRP_NEW_1,
              CAST(REF_GRP_OLD_1 AS NVARCHAR(50)) AS REF_GRP_OLD_1,
              D_PUJA, DIWALI, CHHAT, EID, B_EID, UGADI, HOLI,
              G_PUJA, S_PUJA, P_ASTHMI, PONGAL, RAJJO, BIHU, CHAITRO,
              OLD_CD, OLD_NM,
              CAST(OLD_AREA AS DECIMAL(18,2)) AS OLD_AREA, OLD_DT,
              REGION_GRP_OLD, PUJA_STAT, WINTER_GRP_STAT, WINTER_GROUP,
              REGION_GRP_OLD_2, DIWALI_1, CHHAT_1, REMARKS,
              ROW_NUMBER() OVER (PARTITION BY ST_CD ORDER BY (SELECT NULL)) AS _rn
            FROM DataV2.dbo.PLANNING_STORE_PLANT_MASTER WITH (NOLOCK)
            WHERE ST_CD IS NOT NULL AND ST_CD <> ''
          ) _src WHERE _rn = 1
        ) AS source ON target.ST_CD = source.ST_CD
        WHEN MATCHED THEN UPDATE SET
          target.ST_NM=source.ST_NM, target.RDC_CD=source.RDC_CD, target.RDC_NM=source.RDC_NM,
          target.HUB_CD=source.HUB_CD, target.HUB_NM=source.HUB_NM,
          target.STATUS=source.STATUS, target.GRID_ST_STS=source.GRID_ST_STS,
          target.OP_DATE=source.OP_DATE, target.AREA=source.AREA,
          target.STATE=source.STATE, target.REF_STATE=source.REF_STATE,
          target.REF_ST_CD=source.REF_ST_CD, target.REF_ST_NM=source.REF_ST_NM,
          target.REF_GRP_NEW=source.REF_GRP_NEW, target.REF_GRP_OLD=source.REF_GRP_OLD,
          target.REF_ST_CD_1=source.REF_ST_CD_1, target.REF_ST_NM_1=source.REF_ST_NM_1,
          target.REF_GRP_NEW_1=source.REF_GRP_NEW_1, target.REF_GRP_OLD_1=source.REF_GRP_OLD_1,
          target.D_PUJA=source.D_PUJA, target.DIWALI=source.DIWALI, target.CHHAT=source.CHHAT,
          target.EID=source.EID, target.B_EID=source.B_EID, target.UGADI=source.UGADI,
          target.HOLI=source.HOLI, target.G_PUJA=source.G_PUJA, target.S_PUJA=source.S_PUJA,
          target.P_ASTHMI=source.P_ASTHMI, target.PONGAL=source.PONGAL, target.RAJJO=source.RAJJO,
          target.BIHU=source.BIHU, target.CHAITRO=source.CHAITRO,
          target.OLD_CD=source.OLD_CD, target.OLD_NM=source.OLD_NM,
          target.OLD_AREA=source.OLD_AREA, target.OLD_DT=source.OLD_DT,
          target.REGION_GRP_OLD=source.REGION_GRP_OLD, target.PUJA_STAT=source.PUJA_STAT,
          target.WINTER_GRP_STAT=source.WINTER_GRP_STAT, target.WINTER_GROUP=source.WINTER_GROUP,
          target.REGION_GRP_OLD_2=source.REGION_GRP_OLD_2,
          target.DIWALI_1=source.DIWALI_1, target.CHHAT_1=source.CHHAT_1,
          target.REMARKS=source.REMARKS, target.SYNCED_AT=GETDATE(), target.UPDATED_AT=GETDATE()
        WHEN NOT MATCHED THEN INSERT (
          ST_CD, ST_NM, RDC_CD, RDC_NM, HUB_CD, HUB_NM, STATUS, GRID_ST_STS,
          OP_DATE, AREA, STATE, REF_STATE,
          REF_ST_CD, REF_ST_NM, REF_GRP_NEW, REF_GRP_OLD,
          REF_ST_CD_1, REF_ST_NM_1, REF_GRP_NEW_1, REF_GRP_OLD_1,
          D_PUJA, DIWALI, CHHAT, EID, B_EID, UGADI, HOLI,
          G_PUJA, S_PUJA, P_ASTHMI, PONGAL, RAJJO, BIHU, CHAITRO,
          OLD_CD, OLD_NM, OLD_AREA, OLD_DT,
          REGION_GRP_OLD, PUJA_STAT, WINTER_GRP_STAT, WINTER_GROUP,
          REGION_GRP_OLD_2, DIWALI_1, CHHAT_1, REMARKS, SYNCED_AT
        ) VALUES (
          source.ST_CD, source.ST_NM, source.RDC_CD, source.RDC_NM, source.HUB_CD, source.HUB_NM,
          source.STATUS, source.GRID_ST_STS, source.OP_DATE, source.AREA, source.STATE,
          source.REF_STATE,
          source.REF_ST_CD, source.REF_ST_NM, source.REF_GRP_NEW, source.REF_GRP_OLD,
          source.REF_ST_CD_1, source.REF_ST_NM_1, source.REF_GRP_NEW_1, source.REF_GRP_OLD_1,
          source.D_PUJA, source.DIWALI, source.CHHAT, source.EID, source.B_EID, source.UGADI,
          source.HOLI, source.G_PUJA, source.S_PUJA, source.P_ASTHMI, source.PONGAL,
          source.RAJJO, source.BIHU, source.CHAITRO,
          source.OLD_CD, source.OLD_NM, source.OLD_AREA, source.OLD_DT,
          source.REGION_GRP_OLD, source.PUJA_STAT, source.WINTER_GRP_STAT, source.WINTER_GROUP,
          source.REGION_GRP_OLD_2, source.DIWALI_1, source.CHHAT_1, source.REMARKS, GETDATE()
        );
      `);

      const rows = (mergeRes.rowsAffected || [0]).reduce((a, b) => a + b, 0);
      console.log(`[sync-store-master] logId=${logId} DONE in ${Date.now()-t0}ms rows=${rows}`);
      await pool.request()
        .input('ID',   sql.Int, logId)
        .input('ROWS', sql.Int, rows)
        .query(`UPDATE dbo.STORE_MASTER_SYNC_LOG SET STATUS='DONE', ROWS_SYNCED=@ROWS, COMPLETED_AT=GETDATE() WHERE ID=@ID`);
    } catch (err) {
      console.error('[sync-store-master] failed:', err.message);
      await pool.request()
        .input('ID',  sql.Int,              logId)
        .input('ERR', sql.NVarChar(sql.MAX), err.message)
        .query(`UPDATE dbo.STORE_MASTER_SYNC_LOG SET STATUS='FAILED', ERROR_MSG=@ERR, COMPLETED_AT=GETDATE() WHERE ID=@ID`)
        .catch(() => {});
    }
  });
}));

// GET /api/upload/sync-store-master-status
router.get('/sync-store-master-status', asyncHandler(async (req, res) => {
  const pool = await getPool();
  try {
    const result = await pool.request().query(
      `SELECT TOP 10 ID, STATUS, ROWS_SYNCED, ERROR_MSG, STARTED_AT, COMPLETED_AT
       FROM dbo.STORE_MASTER_SYNC_LOG ORDER BY STARTED_AT DESC`
    );
    res.json(result.recordset);
  } catch (_) { res.json([]); }
}));

// GET /api/upload/sync-store-master-count
router.get('/sync-store-master-count', asyncHandler(async (req, res) => {
  const pool = await getPool();
  try {
    const [cnt, log] = await Promise.all([
      pool.request().query(`
        SELECT
          (SELECT COUNT(*) FROM dbo.ST_MASTER) AS total_rows,
          (SELECT COUNT(DISTINCT STATE) FROM dbo.ST_MASTER WHERE STATE IS NOT NULL) AS state_count
      `),
      pool.request().query(`
        IF OBJECT_ID('dbo.STORE_MASTER_SYNC_LOG','U') IS NOT NULL
          SELECT TOP 1 COMPLETED_AT AS last_synced FROM dbo.STORE_MASTER_SYNC_LOG WHERE STATUS='DONE' ORDER BY ID DESC
        ELSE
          SELECT NULL AS last_synced
      `).catch(() => ({ recordset: [{ last_synced: null }] })),
    ]);
    res.json({ ...cnt.recordset[0], last_synced: log.recordset[0]?.last_synced || null });
  } catch (_) {
    res.json({ total_rows: 0, state_count: 0, last_synced: null });
  }
}));

// ── Ref Data Browse ────────────────────────────────────────
router.get('/ref-data', asyncHandler(async (req, res) => {
  const pool    = await getPool();
  const page    = parseInt(req.query.page)    || 1;
  const limit   = parseInt(req.query.limit)   || 100;
  const offset  = (page - 1) * limit;
  const fy      = req.query.fy      || null;
  const st_cd   = req.query.st_cd   || null;
  const maj_cat = req.query.maj_cat || null;

  const where = [];
  if (fy)      where.push(`FY_YEAR = @fy`);
  if (st_cd)   where.push(`ST_CD   = @st_cd`);
  if (maj_cat) where.push(`MAJ_CAT = @maj_cat`);
  const wClause = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const rq = () => {
    const r = pool.request();
    if (fy)      r.input('fy',      sql.NVarChar, fy);
    if (st_cd)   r.input('st_cd',   sql.NVarChar, st_cd);
    if (maj_cat) r.input('maj_cat', sql.NVarChar, maj_cat);
    return r;
  };

  const [countRes, dataRes] = await Promise.all([
    rq().query(`SELECT COUNT(*) AS total FROM dbo.AUTO_DISPLAY_PLAN_REF_DATA WITH (NOLOCK) ${wClause}`),
    rq().input('offset', sql.Int, offset).input('limit', sql.Int, limit)
        .query(`SELECT * FROM dbo.AUTO_DISPLAY_PLAN_REF_DATA WITH (NOLOCK) ${wClause}
                ORDER BY FY_YEAR, FY_WEEK, ST_CD, MAJ_CAT
                OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY`),
  ]);

  const total = countRes.recordset[0].total;
  res.json({ data: dataRes.recordset, total, total_rows: total, page, limit });
}));

// ── Dashboard Stats ────────────────────────────────────────
router.get('/stats', asyncHandler(async (req, res) => {
  const pool = await getPool();

  const safeCount = (table) =>
    pool.request().query(`
      IF OBJECT_ID('dbo.${table}','U') IS NOT NULL SELECT COUNT(*) AS cnt FROM dbo.${table}
      ELSE SELECT 0 AS cnt
    `).then(r => r.recordset[0].cnt).catch(() => 0);

  const safeLastSync = (table) =>
    pool.request().query(`
      IF OBJECT_ID('dbo.${table}','U') IS NOT NULL
        SELECT TOP 1 COMPLETED_AT AS ts FROM dbo.${table} WHERE STATUS='DONE' ORDER BY ID DESC
      ELSE SELECT NULL AS ts
    `).then(r => r.recordset[0]?.ts || null).catch(() => null);

  const [
    storeMaster, productMaster, refDataRows,
    monthRefRows, calendarRows,
    optDcGrt, optDcGrtMonthly, optGrtCons, optStMonthDisp, optStMonthSale, optStStk,
    optDispConsPct, optStWeekDisp, optStWeekSale,
    lastRefSync, lastMonthRefSync,
    configs, recentUploads,
  ] = await Promise.all([
    safeCount('ST_MASTER'),
    safeCount('PRODUCT_MASTER'),
    safeCount('AUTO_DISPLAY_PLAN_REF_DATA'),
    safeCount('AUTO_DISP_PLAN_MONTH_WISE_REF_DATA'),
    safeCount('STORE_WEEK_MASTER'),
    safeCount('OPT_PR_DC_GRT_STK'),
    safeCount('OPT_PR_DC_GRT_MONTHLY'),
    safeCount('OPT_PR_GRT_CONS_PCT'),
    safeCount('OPT_PR_STORE_MONTH_DISP'),
    safeCount('OPT_PR_STORE_MONTH_SALE'),
    safeCount('OPT_PR_ST_STK'),
    safeCount('OPT_PR_DISP_CONS_PCT'),
    safeCount('OPT_PR_STORE_WEEK_DISP'),
    safeCount('OPT_PR_STORE_WEEK_SALE'),
    safeLastSync('REF_SYNC_LOG'),
    safeLastSync('MONTH_WISE_REF_SYNC_LOG'),
    pool.request().query(`SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN STATUS='DONE'    THEN 1 ELSE 0 END) AS done,
      SUM(CASE WHEN STATUS='RUNNING' THEN 1 ELSE 0 END) AS running,
      SUM(CASE WHEN STATUS='FAILED'  THEN 1 ELSE 0 END) AS failed
    FROM SALE_PLAN_CONFIG`),
    pool.request().query(
      `SELECT TOP 6 UPLOAD_TYPE, FILE_NAME, TOTAL_ROWS, SUCCESS_ROWS, FAILED_ROWS, STATUS, UPLOADED_AT
       FROM UPLOAD_LOG ORDER BY UPLOADED_AT DESC`
    ).catch(() => ({ recordset: [] })),
  ]);

  res.json({
    store_master:        storeMaster,
    product_master:      productMaster,
    ref_data_rows:       refDataRows,
    month_ref_rows:      monthRefRows,
    calendar_rows:       calendarRows,
    opt_pr: {
      dc_grt_stk:        optDcGrt,
      dc_grt_monthly:    optDcGrtMonthly,
      grt_cons_pct:      optGrtCons,
      store_month_disp:  optStMonthDisp,
      store_month_sale:  optStMonthSale,
      st_stk:            optStStk,
      disp_cons_pct:     optDispConsPct,
      store_week_disp:   optStWeekDisp,
      store_week_sale:   optStWeekSale,
    },
    last_ref_sync:        lastRefSync,
    last_month_ref_sync:  lastMonthRefSync,
    plan_total:           configs.recordset[0].total,
    plan_done:            configs.recordset[0].done,
    plan_running:         configs.recordset[0].running,
    plan_failed:          configs.recordset[0].failed,
    recent_uploads:       recentUploads.recordset,
  });
}));

// ══════════════════════════════════════════════════════════════
// ── OPT PR INPUT TABLES ────────────────────────────────────────
// Five inputs: DC_STK & GRT STK-Q, GRT CONS %, STORE_MONTH_DISP,
//              STORE_MONTH_SALE, ST-STK-Q
// ══════════════════════════════════════════════════════════════

const optPrProgress = new Map();

// ── 1. DC + GRT Stock Quantities (DC_STK & GRT STK-Q.xlsx) ────
async function ensureOptPrDcGrtStkTable(pool) {
  // Drop if missing RNG_SEG column
  await pool.request().query(`
    IF OBJECT_ID('dbo.OPT_PR_DC_GRT_STK','U') IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id=OBJECT_ID('dbo.OPT_PR_DC_GRT_STK') AND name='RNG_SEG')
      DROP TABLE dbo.OPT_PR_DC_GRT_STK
  `);
  await pool.request().query(`
    IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name='OPT_PR_DC_GRT_STK' AND schema_id=SCHEMA_ID('dbo'))
    CREATE TABLE dbo.OPT_PR_DC_GRT_STK (
      GRT_CD    NVARCHAR(20)   NOT NULL,
      MAJ_CAT   NVARCHAR(100)  NOT NULL,
      RNG_SEG   NVARCHAR(20)   NOT NULL,
      DC_STK_Q  DECIMAL(18,2)  NULL,
      GRT_STK_Q DECIMAL(18,2)  NULL,
      STK_Q     DECIMAL(18,2)  NULL,
      CREATED_AT DATETIME DEFAULT GETDATE(),
      UPDATED_AT DATETIME DEFAULT GETDATE(),
      CONSTRAINT PK_OPT_PR_DC_GRT_STK PRIMARY KEY (GRT_CD, MAJ_CAT, RNG_SEG)
    )
  `);
}

// POST /api/upload/opt-pr/dc-grt-stk
// File format: DC, MAJ-CAT, RNG_SEG, DC-STK-Q, GRT-STK-Q (flat, no months)
router.post('/opt-pr/dc-grt-stk', upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const pool = await getPool();
  await ensureOptPrDcGrtStkTable(pool);
  const { rows } = await parseUploadedFile(req.file.path, { rawValues: true });
  fs.unlink(req.file.path, () => {});

  const agg = new Map(), errors = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const grtCd  = (r['DC'] || r['GRT CD'] || r['GRT_CD'] || r['DC CD'] || r['DC_CD'] || '').toString().trim();
    const majCat = (r['MAJ-CAT'] || r['MAJ CAT'] || r['MAJ_CAT'] || r['MAJCAT'] || '').toString().trim();
    const rngSeg = (r['RNG_SEG'] || r['RNG-SEG'] || r['RNG SEG'] || '').toString().trim();
    if (!grtCd)  { errors.push(`Row ${i + 2}: DC/GRT_CD missing`); continue; }
    if (!majCat) { errors.push(`Row ${i + 2}: MAJ_CAT missing`);   continue; }
    const dcStk  = safeNum(r['DC-STK-Q']  || r['DC_STK_Q']  || r['DC STK Q']  || 0) || 0;
    const grtStk = safeNum(r['GRT-STK-Q'] || r['GRT_STK_Q'] || r['GRT STK Q'] || 0) || 0;
    const key = `${grtCd}|${majCat}|${rngSeg}`;
    if (!agg.has(key)) agg.set(key, { GRT_CD: grtCd, MAJ_CAT: majCat, RNG_SEG: rngSeg, DC_STK_Q: 0, GRT_STK_Q: 0, STK_Q: 0 });
    const rec = agg.get(key); rec.DC_STK_Q += dcStk; rec.GRT_STK_Q += grtStk; rec.STK_Q += dcStk + grtStk;
  }
  const records = [...agg.values()];

  let success = 0, failed = 0;
  if (records.length > 0) {
    const stageName = `##OPGDC_${Date.now()}`;
    const table = new sql.Table(stageName);
    table.create = true;
    table.columns.add('GRT_CD',    sql.NVarChar(20),   { nullable: false });
    table.columns.add('MAJ_CAT',   sql.NVarChar(100),  { nullable: false });
    table.columns.add('RNG_SEG',   sql.NVarChar(20),   { nullable: false });
    table.columns.add('DC_STK_Q',  sql.Decimal(18, 2), { nullable: true  });
    table.columns.add('GRT_STK_Q', sql.Decimal(18, 2), { nullable: true  });
    table.columns.add('STK_Q',     sql.Decimal(18, 2), { nullable: true  });
    for (const r of records) table.rows.add(r.GRT_CD, r.MAJ_CAT, r.RNG_SEG, r.DC_STK_Q, r.GRT_STK_Q, r.STK_Q);
    try {
      await pool.request().bulk(table);
      const result = await pool.request().query(`
        MERGE dbo.OPT_PR_DC_GRT_STK AS t
        USING [${stageName}] AS s ON t.GRT_CD=s.GRT_CD AND t.MAJ_CAT=s.MAJ_CAT AND t.RNG_SEG=s.RNG_SEG
        WHEN MATCHED THEN UPDATE SET DC_STK_Q=s.DC_STK_Q, GRT_STK_Q=s.GRT_STK_Q, STK_Q=s.STK_Q, UPDATED_AT=GETDATE()
        WHEN NOT MATCHED THEN INSERT (GRT_CD,MAJ_CAT,RNG_SEG,DC_STK_Q,GRT_STK_Q,STK_Q)
          VALUES (s.GRT_CD,s.MAJ_CAT,s.RNG_SEG,s.DC_STK_Q,s.GRT_STK_Q,s.STK_Q);
      `);
      success = result.rowsAffected[0] ?? records.length;
    } catch (err) {
      errors.push(err.message); failed = records.length;
    } finally {
      pool.request().query(`DROP TABLE IF EXISTS [${stageName}]`).catch(() => {});
    }
  }

  const status = failed === 0 ? 'COMPLETED' : success === 0 ? 'FAILED' : 'PARTIAL';
  await logUpload(pool, 'OPT_PR_DC_GRT_STK', req.file.originalname, records.length, success, failed, errors.slice(0,100).join('\n'), status);
  res.json({ total: records.length, success, failed, errors: errors.slice(0,20), status, rows: rows.length });
}));

// GET /api/upload/opt-pr/dc-grt-stk
router.get('/opt-pr/dc-grt-stk', asyncHandler(async (req, res) => {
  const pool   = await getPool();
  await ensureOptPrDcGrtStkTable(pool);
  const page   = Math.max(1, parseInt(req.query.page  || '1'));
  const limit  = Math.min(100000, parseInt(req.query.limit || '50'));
  const offset = (page - 1) * limit;
  const like   = `%${(req.query.search || '').trim()}%`;
  const [countRes, dataRes] = await Promise.all([
    pool.request().input('like', sql.NVarChar, like)
      .query(`SELECT COUNT(*) AS total FROM dbo.OPT_PR_DC_GRT_STK WHERE GRT_CD LIKE @like OR MAJ_CAT LIKE @like`),
    pool.request().input('like', sql.NVarChar, like).input('offset', sql.Int, offset).input('limit', sql.Int, limit)
      .query(`SELECT GRT_CD, MAJ_CAT, RNG_SEG, DC_STK_Q, GRT_STK_Q, STK_Q, UPDATED_AT
              FROM dbo.OPT_PR_DC_GRT_STK
              WHERE GRT_CD LIKE @like OR MAJ_CAT LIKE @like
              ORDER BY GRT_CD, MAJ_CAT, RNG_SEG
              OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY`),
  ]);
  res.json({ data: dataRes.recordset, total: countRes.recordset[0].total, page, limit });
}));

// ── 2. GRT Consumption % (GRT CONS %.xlsx) ─────────────────────
function excelSerialToMonthYear(serial) {
  const n = typeof serial === 'number' ? serial : parseFloat(serial);
  if (isNaN(n) || n <= 0) return null;
  const d = new Date(Math.round((n - 25569) * 86400000));
  const months = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'];
  return `${months[d.getUTCMonth()]}-${d.getUTCFullYear()}`;
}

async function ensureOptPrGrtConsPctTable(pool) {
  // Drop if missing RNG_SEG column
  await pool.request().query(`
    IF OBJECT_ID('dbo.OPT_PR_GRT_CONS_PCT','U') IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id=OBJECT_ID('dbo.OPT_PR_GRT_CONS_PCT') AND name='RNG_SEG')
      DROP TABLE dbo.OPT_PR_GRT_CONS_PCT
  `);
  await pool.request().query(`
    IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name='OPT_PR_GRT_CONS_PCT' AND schema_id=SCHEMA_ID('dbo'))
    CREATE TABLE dbo.OPT_PR_GRT_CONS_PCT (
      GRT_CD     NVARCHAR(20)   NOT NULL,
      MAJ_CAT    NVARCHAR(100)  NOT NULL,
      RNG_SEG    NVARCHAR(20)   NOT NULL,
      MONTH_YEAR NVARCHAR(10)   NOT NULL,
      MONTH_DATE DATE           NULL,
      CONS_PCT   DECIMAL(10,4)  NULL,
      CREATED_AT DATETIME       DEFAULT GETDATE(),
      UPDATED_AT DATETIME       DEFAULT GETDATE(),
      CONSTRAINT PK_OPT_PR_GRT_CONS_PCT PRIMARY KEY (GRT_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR)
    )
  `);
}

// POST /api/upload/opt-pr/grt-cons-pct
// File format: ID cols at END (DC, MAJ-CAT, RNG_SEG), month cols at START (Excel serials OR MON-YYYY)
router.post('/opt-pr/grt-cons-pct', upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const pool = await getPool();
  await ensureOptPrGrtConsPctTable(pool);
  const { rows } = await parseUploadedFile(req.file.path, { rawValues: true });
  fs.unlink(req.file.path, () => {});

  const NON_MONTH_KEYS = new Set(['dc','grt cd','grt_cd','st cd','st_cd','st nm','st_nm','maj cat','maj-cat','maj_cat','majcat','rng_seg','rng seg','rng-seg']);
  const sampleRow = rows[0] || {};
  // month cols = numeric (Excel serials) OR parseable MON-YYYY; exclude known ID cols
  const monthCols = Object.keys(sampleRow).filter(k => {
    const lk = k.toLowerCase().trim();
    if (NON_MONTH_KEYS.has(lk)) return false;
    const asNum = parseFloat(k);
    if (!isNaN(asNum) && asNum > 40000) return true; // Excel serial date
    return parseMonthDate(k.trim().toUpperCase()) !== null;
  });

  const records = [], errors = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const grtCd  = (r['DC'] || r['GRT CD'] || r['GRT_CD'] || r['ST CD'] || r['ST_CD'] || '').toString().trim();
    const majCat = (r['MAJ-CAT'] || r['MAJ CAT'] || r['MAJ_CAT'] || r['MAJCAT'] || '').toString().trim();
    const rngSeg = (r['RNG_SEG'] || r['RNG-SEG'] || '').toString().trim();
    if (!grtCd)  { errors.push(`Row ${i + 2}: DC/GRT_CD missing`); continue; }
    if (!majCat) { errors.push(`Row ${i + 2}: MAJ_CAT missing`); continue; }
    for (const col of monthCols) {
      const asNum = parseFloat(col);
      const my = !isNaN(asNum) && asNum > 40000 ? excelSerialToMonthYear(asNum) : col.trim().toUpperCase();
      if (!my) continue;
      const md = parseMonthDate(my);
      records.push({ GRT_CD: grtCd, MAJ_CAT: majCat, RNG_SEG: rngSeg, MONTH_YEAR: my, MONTH_DATE: md || null, CONS_PCT: safeNum(r[col]) });
    }
  }

  let success = 0, failed = 0;
  if (records.length > 0) {
    const stageName = `##OPGCP_${Date.now()}`;
    const table = new sql.Table(stageName);
    table.create = true;
    table.columns.add('GRT_CD',     sql.NVarChar(20),   { nullable: false });
    table.columns.add('MAJ_CAT',    sql.NVarChar(100),  { nullable: false });
    table.columns.add('RNG_SEG',    sql.NVarChar(20),   { nullable: false });
    table.columns.add('MONTH_YEAR', sql.NVarChar(10),   { nullable: false });
    table.columns.add('MONTH_DATE', sql.Date,            { nullable: true  });
    table.columns.add('CONS_PCT',   sql.Decimal(10, 4), { nullable: true  });
    for (const r of records) table.rows.add(r.GRT_CD, r.MAJ_CAT, r.RNG_SEG, r.MONTH_YEAR, r.MONTH_DATE, r.CONS_PCT);
    try {
      await pool.request().bulk(table);
      const result = await pool.request().query(`
        MERGE dbo.OPT_PR_GRT_CONS_PCT AS t
        USING [${stageName}] AS s ON t.GRT_CD=s.GRT_CD AND t.MAJ_CAT=s.MAJ_CAT AND t.RNG_SEG=s.RNG_SEG AND t.MONTH_YEAR=s.MONTH_YEAR
        WHEN MATCHED THEN UPDATE SET CONS_PCT=s.CONS_PCT, MONTH_DATE=s.MONTH_DATE, UPDATED_AT=GETDATE()
        WHEN NOT MATCHED THEN INSERT (GRT_CD,MAJ_CAT,RNG_SEG,MONTH_YEAR,MONTH_DATE,CONS_PCT)
          VALUES (s.GRT_CD,s.MAJ_CAT,s.RNG_SEG,s.MONTH_YEAR,s.MONTH_DATE,s.CONS_PCT);
      `);
      success = result.rowsAffected[0] ?? records.length;
    } catch (err) {
      errors.push(err.message); failed = records.length;
    } finally {
      pool.request().query(`DROP TABLE IF EXISTS [${stageName}]`).catch(() => {});
    }
  }

  const status = failed === 0 ? 'COMPLETED' : success === 0 ? 'FAILED' : 'PARTIAL';
  await logUpload(pool, 'OPT_PR_GRT_CONS_PCT', req.file.originalname, records.length, success, failed, errors.slice(0,100).join('\n'), status);
  res.json({ total: records.length, success, failed, errors: errors.slice(0,20), status, rows: rows.length, months: monthCols.length });
}));

// GET /api/upload/opt-pr/grt-cons-pct
router.get('/opt-pr/grt-cons-pct', asyncHandler(async (req, res) => {
  const pool   = await getPool();
  await ensureOptPrGrtConsPctTable(pool);
  const page   = Math.max(1, parseInt(req.query.page  || '1'));
  const limit  = Math.min(100000, parseInt(req.query.limit || '50'));
  const offset = (page - 1) * limit;
  const like   = `%${(req.query.search || '').trim()}%`;
  const [countRes, dataRes] = await Promise.all([
    pool.request().input('like', sql.NVarChar, like)
      .query(`SELECT COUNT(*) AS total FROM dbo.OPT_PR_GRT_CONS_PCT WHERE GRT_CD LIKE @like OR MAJ_CAT LIKE @like OR MONTH_YEAR LIKE @like`),
    pool.request().input('like', sql.NVarChar, like).input('offset', sql.Int, offset).input('limit', sql.Int, limit)
      .query(`SELECT GRT_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR, CONS_PCT, UPDATED_AT
              FROM dbo.OPT_PR_GRT_CONS_PCT
              WHERE GRT_CD LIKE @like OR MAJ_CAT LIKE @like OR MONTH_YEAR LIKE @like
              ORDER BY GRT_CD, MAJ_CAT, RNG_SEG, MONTH_DATE, MONTH_YEAR
              OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY`),
  ]);
  res.json({ data: dataRes.recordset, total: countRes.recordset[0].total, page, limit });
}));

// ── 2b. GRT Considerations (GRT-Considerations.xlsx) ─────────────────
// Horizontal upload: RDC, SEG, DIV, SUB_DIV, MAJ, SSN, COMB + 12 month columns
// (headers are month-end dates / Excel serials). Stored VERTICAL: one row per
// RDC × MAJ_CAT × Month with the cell value in GRT_CONS_Q.
async function ensureOptPrGrtConsiderationTable(pool) {
  await pool.request().query(`
    IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name='OPT_PR_GRT_CONSIDERATION' AND schema_id=SCHEMA_ID('dbo'))
    CREATE TABLE dbo.OPT_PR_GRT_CONSIDERATION (
      RDC_CD     NVARCHAR(20)   NOT NULL,
      SEG        NVARCHAR(20)   NULL,
      DIV        NVARCHAR(50)   NULL,
      SUB_DIV    NVARCHAR(50)   NULL,
      MAJ_CAT    NVARCHAR(100)  NOT NULL,
      RNG_SEG    NVARCHAR(20)   NOT NULL DEFAULT '',
      SSN        NVARCHAR(10)   NULL,
      COMB       NVARCHAR(150)  NULL,
      MONTH_YEAR NVARCHAR(10)   NOT NULL,
      MONTH_DATE DATE           NULL,
      GRT_CONS_Q DECIMAL(18,6)  NULL,
      CREATED_AT DATETIME       DEFAULT GETDATE(),
      UPDATED_AT DATETIME       DEFAULT GETDATE(),
      CONSTRAINT PK_OPT_PR_GRT_CONSIDERATION PRIMARY KEY (RDC_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR)
    )
  `);
  // migration: pre-RNG_SEG tables get the column + the widened primary key
  await pool.request().query(`
    IF OBJECT_ID('dbo.OPT_PR_GRT_CONSIDERATION','U') IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id=OBJECT_ID('dbo.OPT_PR_GRT_CONSIDERATION') AND name='RNG_SEG')
    BEGIN
      ALTER TABLE dbo.OPT_PR_GRT_CONSIDERATION ADD RNG_SEG NVARCHAR(20) NOT NULL DEFAULT '';
      ALTER TABLE dbo.OPT_PR_GRT_CONSIDERATION DROP CONSTRAINT PK_OPT_PR_GRT_CONSIDERATION;
      ALTER TABLE dbo.OPT_PR_GRT_CONSIDERATION ADD CONSTRAINT PK_OPT_PR_GRT_CONSIDERATION PRIMARY KEY (RDC_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR);
    END
  `);
}

// POST /api/upload/opt-pr/grt-consideration
// mode=upsert (default): MERGE by RDC × MAJ × Month. mode=replace: wipe the table first, then insert.
router.post('/opt-pr/grt-consideration', upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const mode = (req.body.mode || 'upsert').toString().trim().toLowerCase() === 'replace' ? 'replace' : 'upsert';
  const pool = await getPool();
  await ensureOptPrGrtConsiderationTable(pool);
  const { rows } = await parseUploadedFile(req.file.path, { rawValues: true });
  fs.unlink(req.file.path, () => {});

  const NON_MONTH_KEYS = new Set(['rdc','rdc_cd','rdc cd','dc','grt_cd','grt cd','seg','div','sub_div','sub-div','sub div','maj','maj_cat','maj-cat','maj cat','majcat','rng_seg','rng-seg','rng seg','ssn','comb']);
  const sampleRow = rows[0] || {};
  // month cols = Excel serial dates, MON-YYYY strings, or ISO YYYY-MM-DD headers
  const monthCols = Object.keys(sampleRow).filter(k => {
    const lk = k.toLowerCase().trim();
    if (NON_MONTH_KEYS.has(lk)) return false;
    const asNum = parseFloat(k);
    if (!isNaN(asNum) && asNum > 40000) return true; // Excel serial date
    if (/^\d{4}-\d{2}-\d{2}/.test(k.trim())) return true; // ISO date header
    return parseMonthDate(k.trim().toUpperCase()) !== null;
  });

  const MONTHS3 = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'];
  const colToMonthYear = (col) => {
    const asNum = parseFloat(col);
    if (!isNaN(asNum) && asNum > 40000) return excelSerialToMonthYear(asNum);
    const iso = col.trim().match(/^(\d{4})-(\d{2})-\d{2}/);
    if (iso) return `${MONTHS3[parseInt(iso[2]) - 1]}-${iso[1]}`;
    const my = col.trim().toUpperCase();
    // 'JUL-26' -> 'JUL-2026' so MONTH_YEAR / MONTH_DATE are always 4-digit-year
    const m2 = my.match(/^([A-Z]{3})[-\/](\d{2})$/);
    if (m2) return `${m2[1]}-20${m2[2]}`;
    return my;
  };

  const recMap = new Map(), errors = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const rdcCd  = (r['RDC'] || r['RDC_CD'] || r['RDC CD'] || r['DC'] || r['GRT_CD'] || '').toString().trim();
    const majCat = (r['MAJ'] || r['MAJ_CAT'] || r['MAJ-CAT'] || r['MAJ CAT'] || r['MAJCAT'] || '').toString().trim();
    if (!rdcCd)  { errors.push(`Row ${i + 2}: RDC missing`); continue; }
    if (!majCat) { errors.push(`Row ${i + 2}: MAJ missing`); continue; }
    const seg    = (r['SEG'] || '').toString().trim() || null;
    const div    = (r['DIV'] || '').toString().trim() || null;
    const subDiv = (r['SUB_DIV'] || r['SUB-DIV'] || r['SUB DIV'] || '').toString().trim() || null;
    const rngSeg = (r['RNG_SEG'] || r['RNG-SEG'] || r['RNG SEG'] || '').toString().trim();
    const ssn    = (r['SSN'] || '').toString().trim() || null;
    const comb   = ((r['COMB'] || '').toString().trim()) || `${majCat}${rdcCd}`;
    for (const col of monthCols) {
      const my = colToMonthYear(col);
      if (!my) continue;
      const md = parseMonthDate(my);
      // last occurrence wins on duplicate RDC × MAJ × RNG_SEG × month keys
      recMap.set(`${rdcCd}|${majCat}|${rngSeg}|${my}`, {
        RDC_CD: rdcCd, SEG: seg, DIV: div, SUB_DIV: subDiv, MAJ_CAT: majCat, RNG_SEG: rngSeg, SSN: ssn, COMB: comb,
        MONTH_YEAR: my, MONTH_DATE: md || null, GRT_CONS_Q: safeNum(r[col]),
      });
    }
  }
  const records = [...recMap.values()];

  let success = 0, failed = 0;
  if (records.length > 0) {
    const stageName = `##OPGCN_${Date.now()}`;
    const table = new sql.Table(stageName);
    table.create = true;
    table.columns.add('RDC_CD',     sql.NVarChar(20),   { nullable: false });
    table.columns.add('SEG',        sql.NVarChar(20),   { nullable: true  });
    table.columns.add('DIV',        sql.NVarChar(50),   { nullable: true  });
    table.columns.add('SUB_DIV',    sql.NVarChar(50),   { nullable: true  });
    table.columns.add('MAJ_CAT',    sql.NVarChar(100),  { nullable: false });
    table.columns.add('RNG_SEG',    sql.NVarChar(20),   { nullable: false });
    table.columns.add('SSN',        sql.NVarChar(10),   { nullable: true  });
    table.columns.add('COMB',       sql.NVarChar(150),  { nullable: true  });
    table.columns.add('MONTH_YEAR', sql.NVarChar(10),   { nullable: false });
    table.columns.add('MONTH_DATE', sql.Date,            { nullable: true  });
    table.columns.add('GRT_CONS_Q', sql.Decimal(18, 6), { nullable: true  });
    for (const r of records) table.rows.add(r.RDC_CD, r.SEG, r.DIV, r.SUB_DIV, r.MAJ_CAT, r.RNG_SEG, r.SSN, r.COMB, r.MONTH_YEAR, r.MONTH_DATE, r.GRT_CONS_Q);
    try {
      await pool.request().bulk(table);
      if (mode === 'replace') {
        // full replace: wipe everything, the MERGE below then inserts all staged rows
        try { await pool.request().query('TRUNCATE TABLE dbo.OPT_PR_GRT_CONSIDERATION'); }
        catch { await pool.request().query('DELETE FROM dbo.OPT_PR_GRT_CONSIDERATION'); }
      }
      const result = await pool.request().query(`
        MERGE dbo.OPT_PR_GRT_CONSIDERATION AS t
        USING [${stageName}] AS s ON t.RDC_CD=s.RDC_CD AND t.MAJ_CAT=s.MAJ_CAT AND t.RNG_SEG=s.RNG_SEG AND t.MONTH_YEAR=s.MONTH_YEAR
        WHEN MATCHED THEN UPDATE SET SEG=s.SEG, DIV=s.DIV, SUB_DIV=s.SUB_DIV, SSN=s.SSN, COMB=s.COMB,
          MONTH_DATE=s.MONTH_DATE, GRT_CONS_Q=s.GRT_CONS_Q, UPDATED_AT=GETDATE()
        WHEN NOT MATCHED THEN INSERT (RDC_CD,SEG,DIV,SUB_DIV,MAJ_CAT,RNG_SEG,SSN,COMB,MONTH_YEAR,MONTH_DATE,GRT_CONS_Q)
          VALUES (s.RDC_CD,s.SEG,s.DIV,s.SUB_DIV,s.MAJ_CAT,s.RNG_SEG,s.SSN,s.COMB,s.MONTH_YEAR,s.MONTH_DATE,s.GRT_CONS_Q);
      `);
      success = result.rowsAffected[0] ?? records.length;
    } catch (err) {
      errors.push(err.message); failed = records.length;
    } finally {
      pool.request().query(`DROP TABLE IF EXISTS [${stageName}]`).catch(() => {});
    }
  }

  const status = failed === 0 ? 'COMPLETED' : success === 0 ? 'FAILED' : 'PARTIAL';
  await logUpload(pool, 'OPT_PR_GRT_CONSIDERATION', `${req.file.originalname} [${mode}]`, records.length, success, failed, errors.slice(0,100).join('\n'), status);
  res.json({ total: records.length, success, failed, errors: errors.slice(0,20), status, rows: rows.length, months: monthCols.length, mode });
}));

// GET /api/upload/opt-pr/grt-consideration
router.get('/opt-pr/grt-consideration', asyncHandler(async (req, res) => {
  const pool   = await getPool();
  await ensureOptPrGrtConsiderationTable(pool);
  const page   = Math.max(1, parseInt(req.query.page  || '1'));
  const limit  = Math.min(100000, parseInt(req.query.limit || '50'));
  const offset = (page - 1) * limit;
  const like   = `%${(req.query.search || '').trim()}%`;
  const [countRes, dataRes] = await Promise.all([
    pool.request().input('like', sql.NVarChar, like)
      .query(`SELECT COUNT(*) AS total FROM dbo.OPT_PR_GRT_CONSIDERATION WHERE RDC_CD LIKE @like OR MAJ_CAT LIKE @like OR RNG_SEG LIKE @like OR MONTH_YEAR LIKE @like OR SSN LIKE @like`),
    pool.request().input('like', sql.NVarChar, like).input('offset', sql.Int, offset).input('limit', sql.Int, limit)
      .query(`SELECT RDC_CD, SEG, DIV, SUB_DIV, MAJ_CAT, RNG_SEG, SSN, MONTH_YEAR, GRT_CONS_Q, UPDATED_AT
              FROM dbo.OPT_PR_GRT_CONSIDERATION
              WHERE RDC_CD LIKE @like OR MAJ_CAT LIKE @like OR RNG_SEG LIKE @like OR MONTH_YEAR LIKE @like OR SSN LIKE @like
              ORDER BY RDC_CD, MAJ_CAT, RNG_SEG, MONTH_DATE, MONTH_YEAR
              OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY`),
  ]);
  res.json({ data: dataRes.recordset, total: countRes.recordset[0].total, page, limit });
}));

// DELETE /api/upload/opt-pr/grt-consideration — empty the whole table (Truncate button).
// TRUNCATE first, DELETE as the fallback: TRUNCATE needs ALTER on the table and fails if
// anything references it, and the 'replace' upload mode above already relies on the same
// two-step. Row count is read BEFORE the wipe so the response can report what went.
router.delete('/opt-pr/grt-consideration', asyncHandler(async (req, res) => {
  const pool = await getPool();
  await ensureOptPrGrtConsiderationTable(pool);
  const cnt = await pool.request().query('SELECT COUNT(*) AS n FROM dbo.OPT_PR_GRT_CONSIDERATION');
  try { await pool.request().query('TRUNCATE TABLE dbo.OPT_PR_GRT_CONSIDERATION'); }
  catch { await pool.request().query('DELETE FROM dbo.OPT_PR_GRT_CONSIDERATION'); }
  res.json({ success: true, deleted: cnt.recordset[0].n });
}));

// ── 2c. BGT Data (SALE V-Q.xlsx → SALE_BGT_DATA) — processed by ml-engine ──
// Two wide sheets (SALE-Q + SALE-V) unpivot to ~3M long rows, far too heavy for
// Node — the file path is handed to the ml-engine (shared filesystem, same
// pattern as /parse/excel), which loads it in a background thread. The ml-engine
// deletes the temp file when the job ends.
router.post('/bgt-data', upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const ML = process.env.ML_ENGINE_URL || 'http://localhost:8188';
  try {
    const pyRes = await fetch(`${ML}/bgt-data/load`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file_path: req.file.path, file_name: req.file.originalname }),
      signal: AbortSignal.timeout(60_000),
    });
    const data = await pyRes.json();
    if (!pyRes.ok) throw new Error(data.detail || data.error || `ml-engine returned ${pyRes.status}`);
    res.json({ jobId: data.job_id, fileName: req.file.originalname });
  } catch (err) {
    fs.unlink(req.file.path, () => {});
    res.status(502).json({ error: `BGT load failed to start: ${err.message}` });
  }
}));

// GET /api/upload/bgt-data/progress/:jobId — proxy to ml-engine job status
router.get('/bgt-data/progress/:jobId', asyncHandler(async (req, res) => {
  const ML = process.env.ML_ENGINE_URL || 'http://localhost:8188';
  const pyRes = await fetch(`${ML}/bgt-data/progress/${encodeURIComponent(req.params.jobId)}?ack_log=true`,
    { signal: AbortSignal.timeout(15_000) });
  const data = await pyRes.json();
  // `logged` is the pre-claim flag from the ml-engine — exactly one poll gets false
  if ((data.status === 'completed' || data.status === 'failed') && data.logged === false) {
    try {
      const pool = await getPool();
      const r = data.result || {};
      await logUpload(pool, 'SALE_BGT_DATA', data.file_name || 'SALE V-Q.xlsx',
        r.inserted || 0, data.status === 'completed' ? (r.inserted || 0) : 0,
        data.status === 'failed' ? 1 : 0, data.error || '',
        data.status === 'completed' ? 'COMPLETED' : 'FAILED');
    } catch { /* log failure must not break polling */ }
  }
  res.status(pyRes.status).json(data);
}));

// GET /api/upload/bgt-data — paginated view of SALE_BGT_DATA
router.get('/bgt-data', asyncHandler(async (req, res) => {
  const pool   = await getPool();
  const page   = Math.max(1, parseInt(req.query.page  || '1'));
  const limit  = Math.min(100000, parseInt(req.query.limit || '50'));
  const offset = (page - 1) * limit;
  const like   = `%${(req.query.search || '').trim()}%`;
  const [countRes, dataRes] = await Promise.all([
    pool.request().input('like', sql.NVarChar, like)
      .query(`SELECT COUNT(*) AS total FROM dbo.SALE_BGT_DATA WITH (NOLOCK) WHERE ST_CD LIKE @like OR MAJ_CAT LIKE @like OR FY_YEAR LIKE @like`),
    pool.request().input('like', sql.NVarChar, like).input('offset', sql.Int, offset).input('limit', sql.Int, limit)
      .query(`SELECT ST_CD, MAJ_CAT, MONTH_DATE, FY_YEAR, FY_MONTH, SALE_Q, SALE_V
              FROM dbo.SALE_BGT_DATA WITH (NOLOCK)
              WHERE ST_CD LIKE @like OR MAJ_CAT LIKE @like OR FY_YEAR LIKE @like
              ORDER BY ST_CD, MAJ_CAT, MONTH_DATE
              OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY`),
  ]);
  res.json({ data: dataRes.recordset, total: countRes.recordset[0].total, page, limit });
}));

// ── 3. Store Month DISP (STORE_MONTH_DISP_SAMPLE.xlsx) — background ──
async function ensureOptPrStoreMonthDispTable(pool) {
  // Drop if missing RNG_SEG column
  await pool.request().query(`
    IF OBJECT_ID('dbo.OPT_PR_STORE_MONTH_DISP','U') IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id=OBJECT_ID('dbo.OPT_PR_STORE_MONTH_DISP') AND name='RNG_SEG')
      DROP TABLE dbo.OPT_PR_STORE_MONTH_DISP
  `);
  await pool.request().query(`
    IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name='OPT_PR_STORE_MONTH_DISP' AND schema_id=SCHEMA_ID('dbo'))
    CREATE TABLE dbo.OPT_PR_STORE_MONTH_DISP (
      ST_CD      NVARCHAR(20)   NOT NULL,
      RDC_CD     NVARCHAR(20)   NULL,
      MAJCAT     NVARCHAR(100)  NOT NULL,
      RNG_SEG    NVARCHAR(20)   NOT NULL,
      MONTH_YEAR NVARCHAR(10)   NOT NULL,
      MONTH_DATE DATE           NULL,
      DISP_VALUE DECIMAL(18,2)  NULL,
      CREATED_AT DATETIME       DEFAULT GETDATE(),
      UPDATED_AT DATETIME       DEFAULT GETDATE(),
      CONSTRAINT PK_OPT_PR_STORE_MONTH_DISP PRIMARY KEY (ST_CD, MAJCAT, RNG_SEG, MONTH_YEAR)
    )
  `);
  // Add RDC_CD if table exists without it (migration)
  await pool.request().query(`
    IF OBJECT_ID('dbo.OPT_PR_STORE_MONTH_DISP','U') IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id=OBJECT_ID('dbo.OPT_PR_STORE_MONTH_DISP') AND name='RDC_CD')
      ALTER TABLE dbo.OPT_PR_STORE_MONTH_DISP ADD RDC_CD NVARCHAR(20) NULL
  `);
}

// GET /api/upload/opt-pr/store-month-disp/progress/:jobId
router.get('/opt-pr/store-month-disp/progress/:jobId', (req, res) => {
  const job = optPrProgress.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  res.json(job);
});

// POST /api/upload/opt-pr/store-month-disp
router.post('/opt-pr/store-month-disp', upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const jobId = `oprsmd_${Date.now()}`;
  const job = { stage: 'queued', fileName: req.file.originalname, totalRows: 0, monthCols: 0, totalRecords: 0, processedRecords: 0, totalChunks: 0, doneChunks: 0, status: 'running', result: null, error: null };
  optPrProgress.set(jobId, job);
  res.json({ jobId });

  setImmediate(async () => {
    try {
      const pool = await getPool();
      await ensureOptPrStoreMonthDispTable(pool);
      job.stage = 'parsing';
      const { rows } = await parseUploadedFile(req.file.path, { rawValues: true });
      fs.unlink(req.file.path, () => {});

      const NON_MONTH_DISP = new Set(['st cd','st_cd','st nm','st_nm','st-nm','st-cd','majcat','maj cat','maj_cat','rdc_cd','rdc_nm','rng_seg','rng seg','rng-seg']);
      const sampleRow = rows[0] || {};
      const monthCols = Object.keys(sampleRow).filter(k => parseMonthDate(k.trim().toUpperCase()) !== null || (!NON_MONTH_DISP.has(k.toLowerCase().trim()) && !isNaN(parseFloat(k)) && parseFloat(k) > 40000));
      job.stage = 'building'; job.totalRows = rows.length; job.monthCols = monthCols.length;

      const records = [], errors = [];
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        const stCd   = (r['ST CD'] || r['ST_CD'] || r['ST-CD'] || '').toString().trim();
        const rdcCd  = (r['RDC_CD'] || r['RDC CD'] || '').toString().trim() || null;
        const majcat = (r['MAJCAT'] || r['MAJ CAT'] || r['MAJ_CAT'] || r['MAJ-CAT'] || '').toString().trim();
        const rngSeg = (r['RNG_SEG'] || r['RNG-SEG'] || '').toString().trim();
        if (!stCd)   { errors.push(`Row ${i + 2}: ST_CD missing`);  continue; }
        if (!majcat) { errors.push(`Row ${i + 2}: MAJCAT missing`); continue; }
        for (const col of monthCols) {
          const my = col.trim().toUpperCase();
          records.push({ ST_CD: stCd, RDC_CD: rdcCd, MAJCAT: majcat, RNG_SEG: rngSeg, MONTH_YEAR: my, MONTH_DATE: parseMonthDate(my) || null, DISP_VALUE: safeNum(r[col]) });
        }
        if (i % 5000 === 0 && i > 0) { job.processedRecords = records.length; await new Promise(resolve => setImmediate(resolve)); }
      }
      job.totalRecords = records.length; job.processedRecords = records.length;

      let success = 0, failed = 0;
      if (records.length > 0) {
        const CHUNK = 50_000;
        const stageName = `##OPRSMD_${Date.now()}`;
        job.stage = 'inserting'; job.totalChunks = Math.ceil(records.length / CHUNK);
        try {
          for (let off = 0; off < records.length; off += CHUNK) {
            const chunk = records.slice(off, off + CHUNK);
            const table = new sql.Table(stageName);
            table.create = off === 0;
            table.columns.add('ST_CD',      sql.NVarChar(20),   { nullable: false });
            table.columns.add('RDC_CD',     sql.NVarChar(20),   { nullable: true  });
            table.columns.add('MAJCAT',     sql.NVarChar(100),  { nullable: false });
            table.columns.add('RNG_SEG',    sql.NVarChar(20),   { nullable: false });
            table.columns.add('MONTH_YEAR', sql.NVarChar(10),   { nullable: false });
            table.columns.add('MONTH_DATE', sql.Date,            { nullable: true  });
            table.columns.add('DISP_VALUE', sql.Decimal(18, 2), { nullable: true  });
            for (const rec of chunk) table.rows.add(rec.ST_CD, rec.RDC_CD, rec.MAJCAT, rec.RNG_SEG, rec.MONTH_YEAR, rec.MONTH_DATE, rec.DISP_VALUE);
            await pool.request().bulk(table);
            job.doneChunks = Math.floor(off / CHUNK) + 1;
            await new Promise(resolve => setImmediate(resolve));
          }
          job.stage = 'merging';
          const result = await pool.request().query(`
            MERGE dbo.OPT_PR_STORE_MONTH_DISP AS t
            USING [${stageName}] AS s ON t.ST_CD=s.ST_CD AND t.MAJCAT=s.MAJCAT AND t.RNG_SEG=s.RNG_SEG AND t.MONTH_YEAR=s.MONTH_YEAR
            WHEN MATCHED THEN UPDATE SET RDC_CD=s.RDC_CD, DISP_VALUE=s.DISP_VALUE, MONTH_DATE=s.MONTH_DATE, UPDATED_AT=GETDATE()
            WHEN NOT MATCHED THEN INSERT (ST_CD,RDC_CD,MAJCAT,RNG_SEG,MONTH_YEAR,MONTH_DATE,DISP_VALUE)
              VALUES (s.ST_CD,s.RDC_CD,s.MAJCAT,s.RNG_SEG,s.MONTH_YEAR,s.MONTH_DATE,s.DISP_VALUE);
          `);
          success = result.rowsAffected[0] ?? records.length;
        } catch (err) {
          errors.push(err.message); failed = records.length;
        } finally {
          pool.request().query(`DROP TABLE IF EXISTS [${stageName}]`).catch(() => {});
        }
      }
      const status = failed === 0 ? 'COMPLETED' : success === 0 ? 'FAILED' : 'PARTIAL';
      await logUpload(pool, 'OPT_PR_STORE_MONTH_DISP', job.fileName, records.length, success, failed, errors.slice(0,100).join('\n'), status);
      job.stage = 'done'; job.status = 'completed';
      job.result = { total: records.length, success, failed, errors: errors.slice(0,20), status, stores: rows.length, months: monthCols.length };
    } catch (err) {
      job.status = 'failed'; job.error = err.message;
    }
    setTimeout(() => optPrProgress.delete(jobId), 60 * 60 * 1000);
  });
}));

// GET /api/upload/opt-pr/store-month-disp
router.get('/opt-pr/store-month-disp', asyncHandler(async (req, res) => {
  const pool   = await getPool();
  await ensureOptPrStoreMonthDispTable(pool);
  const page   = Math.max(1, parseInt(req.query.page  || '1'));
  const limit  = Math.min(100000, parseInt(req.query.limit || '50'));
  const offset = (page - 1) * limit;
  const like   = `%${(req.query.search || '').trim()}%`;
  const [countRes, dataRes] = await Promise.all([
    pool.request().input('like', sql.NVarChar, like)
      .query(`SELECT COUNT(*) AS total FROM dbo.OPT_PR_STORE_MONTH_DISP WHERE ST_CD LIKE @like OR MAJCAT LIKE @like OR MONTH_YEAR LIKE @like`),
    pool.request().input('like', sql.NVarChar, like).input('offset', sql.Int, offset).input('limit', sql.Int, limit)
      .query(`SELECT ST_CD, RDC_CD, MAJCAT, RNG_SEG, MONTH_YEAR, DISP_VALUE, UPDATED_AT
              FROM dbo.OPT_PR_STORE_MONTH_DISP
              WHERE ST_CD LIKE @like OR MAJCAT LIKE @like OR MONTH_YEAR LIKE @like
              ORDER BY ST_CD, MAJCAT, RNG_SEG, MONTH_DATE, MONTH_YEAR
              OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY`),
  ]);
  res.json({ data: dataRes.recordset, total: countRes.recordset[0].total, page, limit });
}));

// ── 4. Store Month SALE (STORE_MONTH_SALE_SAMPLE.xlsx) — background ──
async function ensureOptPrStoreMonthSaleTable(pool) {
  // Drop if missing RNG_SEG column
  await pool.request().query(`
    IF OBJECT_ID('dbo.OPT_PR_STORE_MONTH_SALE','U') IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id=OBJECT_ID('dbo.OPT_PR_STORE_MONTH_SALE') AND name='RNG_SEG')
      DROP TABLE dbo.OPT_PR_STORE_MONTH_SALE
  `);
  await pool.request().query(`
    IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name='OPT_PR_STORE_MONTH_SALE' AND schema_id=SCHEMA_ID('dbo'))
    CREATE TABLE dbo.OPT_PR_STORE_MONTH_SALE (
      ST_CD      NVARCHAR(20)   NOT NULL,
      RDC_CD     NVARCHAR(20)   NULL,
      MAJCAT     NVARCHAR(100)  NOT NULL,
      RNG_SEG    NVARCHAR(20)   NOT NULL,
      MONTH_YEAR NVARCHAR(10)   NOT NULL,
      MONTH_DATE DATE           NULL,
      SALE_QTY   DECIMAL(18,2)  NULL,
      CREATED_AT DATETIME       DEFAULT GETDATE(),
      UPDATED_AT DATETIME       DEFAULT GETDATE(),
      CONSTRAINT PK_OPT_PR_STORE_MONTH_SALE PRIMARY KEY (ST_CD, MAJCAT, RNG_SEG, MONTH_YEAR)
    )
  `);
  // Add RDC_CD if table exists without it (migration)
  await pool.request().query(`
    IF OBJECT_ID('dbo.OPT_PR_STORE_MONTH_SALE','U') IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id=OBJECT_ID('dbo.OPT_PR_STORE_MONTH_SALE') AND name='RDC_CD')
      ALTER TABLE dbo.OPT_PR_STORE_MONTH_SALE ADD RDC_CD NVARCHAR(20) NULL
  `);
}

// GET /api/upload/opt-pr/store-month-sale/progress/:jobId
router.get('/opt-pr/store-month-sale/progress/:jobId', (req, res) => {
  const job = optPrProgress.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  res.json(job);
});

// POST /api/upload/opt-pr/store-month-sale
router.post('/opt-pr/store-month-sale', upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const jobId = `oprsms_${Date.now()}`;
  const job = { stage: 'queued', fileName: req.file.originalname, totalRows: 0, monthCols: 0, totalRecords: 0, processedRecords: 0, totalChunks: 0, doneChunks: 0, status: 'running', result: null, error: null };
  optPrProgress.set(jobId, job);
  res.json({ jobId });

  setImmediate(async () => {
    try {
      const pool = await getPool();
      await ensureOptPrStoreMonthSaleTable(pool);
      job.stage = 'parsing';
      const { rows } = await parseUploadedFile(req.file.path, { rawValues: true });
      fs.unlink(req.file.path, () => {});

      const NON_MONTH_SALE = new Set(['st cd','st_cd','st nm','st_nm','st-nm','st-cd','majcat','maj cat','maj_cat','rdc_cd','rdc_nm','rng_seg','rng seg','rng-seg']);
      const sampleRow = rows[0] || {};
      const monthCols = Object.keys(sampleRow).filter(k => parseMonthDate(k.trim().toUpperCase()) !== null || (!NON_MONTH_SALE.has(k.toLowerCase().trim()) && !isNaN(parseFloat(k)) && parseFloat(k) > 40000));
      job.stage = 'building'; job.totalRows = rows.length; job.monthCols = monthCols.length;

      const records = [], errors = [];
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        const stCd   = (r['ST CD'] || r['ST_CD'] || r['ST-CD'] || '').toString().trim();
        const rdcCd  = (r['RDC_CD'] || r['RDC CD'] || '').toString().trim() || null;
        const majcat = (r['MAJCAT'] || r['MAJ CAT'] || r['MAJ_CAT'] || r['MAJ-CAT'] || '').toString().trim();
        const rngSeg = (r['RNG_SEG'] || r['RNG-SEG'] || '').toString().trim();
        if (!stCd)   { errors.push(`Row ${i + 2}: ST_CD missing`);  continue; }
        if (!majcat) { errors.push(`Row ${i + 2}: MAJCAT missing`); continue; }
        for (const col of monthCols) {
          const my = col.trim().toUpperCase();
          records.push({ ST_CD: stCd, RDC_CD: rdcCd, MAJCAT: majcat, RNG_SEG: rngSeg, MONTH_YEAR: my, MONTH_DATE: parseMonthDate(my) || null, SALE_QTY: safeNum(r[col]) });
        }
        if (i % 5000 === 0 && i > 0) { job.processedRecords = records.length; await new Promise(resolve => setImmediate(resolve)); }
      }
      job.totalRecords = records.length; job.processedRecords = records.length;

      let success = 0, failed = 0;
      if (records.length > 0) {
        const CHUNK = 50_000;
        const stageName = `##OPRSMS_${Date.now()}`;
        job.stage = 'inserting'; job.totalChunks = Math.ceil(records.length / CHUNK);
        try {
          for (let off = 0; off < records.length; off += CHUNK) {
            const chunk = records.slice(off, off + CHUNK);
            const table = new sql.Table(stageName);
            table.create = off === 0;
            table.columns.add('ST_CD',      sql.NVarChar(20),   { nullable: false });
            table.columns.add('RDC_CD',     sql.NVarChar(20),   { nullable: true  });
            table.columns.add('MAJCAT',     sql.NVarChar(100),  { nullable: false });
            table.columns.add('RNG_SEG',    sql.NVarChar(20),   { nullable: false });
            table.columns.add('MONTH_YEAR', sql.NVarChar(10),   { nullable: false });
            table.columns.add('MONTH_DATE', sql.Date,            { nullable: true  });
            table.columns.add('SALE_QTY',   sql.Decimal(18, 2), { nullable: true  });
            for (const rec of chunk) table.rows.add(rec.ST_CD, rec.RDC_CD, rec.MAJCAT, rec.RNG_SEG, rec.MONTH_YEAR, rec.MONTH_DATE, rec.SALE_QTY);
            await pool.request().bulk(table);
            job.doneChunks = Math.floor(off / CHUNK) + 1;
            await new Promise(resolve => setImmediate(resolve));
          }
          job.stage = 'merging';
          const result = await pool.request().query(`
            MERGE dbo.OPT_PR_STORE_MONTH_SALE AS t
            USING [${stageName}] AS s ON t.ST_CD=s.ST_CD AND t.MAJCAT=s.MAJCAT AND t.RNG_SEG=s.RNG_SEG AND t.MONTH_YEAR=s.MONTH_YEAR
            WHEN MATCHED THEN UPDATE SET RDC_CD=s.RDC_CD, SALE_QTY=s.SALE_QTY, MONTH_DATE=s.MONTH_DATE, UPDATED_AT=GETDATE()
            WHEN NOT MATCHED THEN INSERT (ST_CD,RDC_CD,MAJCAT,RNG_SEG,MONTH_YEAR,MONTH_DATE,SALE_QTY)
              VALUES (s.ST_CD,s.RDC_CD,s.MAJCAT,s.RNG_SEG,s.MONTH_YEAR,s.MONTH_DATE,s.SALE_QTY);
          `);
          success = result.rowsAffected[0] ?? records.length;
        } catch (err) {
          errors.push(err.message); failed = records.length;
        } finally {
          pool.request().query(`DROP TABLE IF EXISTS [${stageName}]`).catch(() => {});
        }
      }
      const status = failed === 0 ? 'COMPLETED' : success === 0 ? 'FAILED' : 'PARTIAL';
      await logUpload(pool, 'OPT_PR_STORE_MONTH_SALE', job.fileName, records.length, success, failed, errors.slice(0,100).join('\n'), status);
      job.stage = 'done'; job.status = 'completed';
      job.result = { total: records.length, success, failed, errors: errors.slice(0,20), status, stores: rows.length, months: monthCols.length };
    } catch (err) {
      job.status = 'failed'; job.error = err.message;
    }
    setTimeout(() => optPrProgress.delete(jobId), 60 * 60 * 1000);
  });
}));

// GET /api/upload/opt-pr/store-month-sale
router.get('/opt-pr/store-month-sale', asyncHandler(async (req, res) => {
  const pool   = await getPool();
  await ensureOptPrStoreMonthSaleTable(pool);
  const page   = Math.max(1, parseInt(req.query.page  || '1'));
  const limit  = Math.min(100000, parseInt(req.query.limit || '50'));
  const offset = (page - 1) * limit;
  const like   = `%${(req.query.search || '').trim()}%`;
  const [countRes, dataRes] = await Promise.all([
    pool.request().input('like', sql.NVarChar, like)
      .query(`SELECT COUNT(*) AS total FROM dbo.OPT_PR_STORE_MONTH_SALE WHERE ST_CD LIKE @like OR MAJCAT LIKE @like OR MONTH_YEAR LIKE @like`),
    pool.request().input('like', sql.NVarChar, like).input('offset', sql.Int, offset).input('limit', sql.Int, limit)
      .query(`SELECT ST_CD, RDC_CD, MAJCAT, RNG_SEG, MONTH_YEAR, SALE_QTY, UPDATED_AT
              FROM dbo.OPT_PR_STORE_MONTH_SALE
              WHERE ST_CD LIKE @like OR MAJCAT LIKE @like OR MONTH_YEAR LIKE @like
              ORDER BY ST_CD, MAJCAT, RNG_SEG, MONTH_DATE, MONTH_YEAR
              OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY`),
  ]);
  res.json({ data: dataRes.recordset, total: countRes.recordset[0].total, page, limit });
}));

// ── 5. Store Stock Quantities (ST-STK-Q.xlsx) — background ─────
async function ensureOptPrStStkTable(pool) {
  // Drop if missing RNG_SEG column
  await pool.request().query(`
    IF OBJECT_ID('dbo.OPT_PR_ST_STK','U') IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id=OBJECT_ID('dbo.OPT_PR_ST_STK') AND name='RNG_SEG')
      DROP TABLE dbo.OPT_PR_ST_STK
  `);
  await pool.request().query(`
    IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name='OPT_PR_ST_STK' AND schema_id=SCHEMA_ID('dbo'))
    CREATE TABLE dbo.OPT_PR_ST_STK (
      ST_CD      NVARCHAR(20)   NOT NULL,
      MAJ_CAT    NVARCHAR(100)  NOT NULL,
      RNG_SEG    NVARCHAR(20)   NOT NULL,
      STK_Q      DECIMAL(18,2)  NULL,
      CREATED_AT DATETIME       DEFAULT GETDATE(),
      UPDATED_AT DATETIME       DEFAULT GETDATE(),
      CONSTRAINT PK_OPT_PR_ST_STK PRIMARY KEY (ST_CD, MAJ_CAT, RNG_SEG)
    )
  `);
}

/* ── POST /api/upload/opt-pr/st-stk/sync ────────────────────────────────────────
   Refresh OPT_PR_ST_STK from dbo.MTF_SUB_ST_STK_SEG — the Store Sub-Stock (SEG)
   snapshot uploaded on Transfer In Plan (Monthly) → Sub-Level — instead of re-uploading
   ST-STK-Q.xlsx. The two tables are the same measure at the same grain: SUB_VALUE is the
   range segment (identical E / P / SP / V domain as RNG_SEG) and STK_QTY carries the same
   thousands unit as STK_Q.

   ONE set-based MERGE, no row-by-row work. Only the LATEST SNAP_DATE is read and the
   quantity is SUMmed inside the key, so a stale snapshot left on the source cannot
   double a store's stock.

   UPSERT, NOT REPLACE. The source covers fewer stores than the target (392 vs 656 when
   this was written), so rows the snapshot does not mention keep their previous value
   rather than dropping to zero — deleting them would silently inflate TRF-IN for every
   store the sub-stock upload has not reached yet. The response REPORTS that count so a
   partial snapshot is visible instead of implied.
   --------------------------------------------------------------------------- */
router.post('/opt-pr/st-stk/sync', asyncHandler(async (req, res) => {
  const pool = await getPool();
  const SRC = 'MTF_SUB_ST_STK_SEG';
  const have = await pool.request().input('t', sql.NVarChar, SRC).query(
    `SELECT COUNT(*) AS n FROM sys.objects WHERE name = @t AND schema_id = SCHEMA_ID('dbo') AND type IN ('U','V')`);
  if (!have.recordset[0].n) {
    return res.status(422).json({ error: `dbo.${SRC} does not exist — upload Store Sub-Stock (SEG) on `
      + `Transfer In Plan (Monthly) → Sub-Level first.` });
  }
  await ensureOptPrStStkTable(pool);

  const r = await pool.request().query(`
    SET NOCOUNT ON;
    DECLARE @snap DATE = (SELECT MAX(CAST(SNAP_DATE AS DATE)) FROM dbo.${SRC} WITH (NOLOCK));

    ;WITH src AS (
      SELECT ST_CD, MAJ_CAT, CAST(SUB_VALUE AS NVARCHAR(20)) AS RNG_SEG,
             SUM(CAST(STK_QTY AS FLOAT)) AS STK_Q
      FROM dbo.${SRC} WITH (NOLOCK)
      WHERE CAST(SNAP_DATE AS DATE) = @snap
        AND ST_CD IS NOT NULL AND MAJ_CAT IS NOT NULL AND SUB_VALUE IS NOT NULL
      GROUP BY ST_CD, MAJ_CAT, CAST(SUB_VALUE AS NVARCHAR(20))
    )
    MERGE dbo.OPT_PR_ST_STK WITH (HOLDLOCK) AS t
    USING src AS s
      ON t.ST_CD = s.ST_CD AND t.MAJ_CAT = s.MAJ_CAT AND t.RNG_SEG = s.RNG_SEG
    WHEN MATCHED THEN UPDATE SET STK_Q = s.STK_Q, UPDATED_AT = GETDATE()
    WHEN NOT MATCHED BY TARGET THEN
      INSERT (ST_CD, MAJ_CAT, RNG_SEG, STK_Q) VALUES (s.ST_CD, s.MAJ_CAT, s.RNG_SEG, s.STK_Q)
    OUTPUT $action AS act;`);

  const acts = r.recordset || [];
  const updated  = acts.filter(x => x.act === 'UPDATE').length;
  const inserted = acts.filter(x => x.act === 'INSERT').length;

  const info = await pool.request().query(`
    SELECT (SELECT CONVERT(VARCHAR(10), MAX(CAST(SNAP_DATE AS DATE)), 120) FROM dbo.${SRC} WITH (NOLOCK)) AS snap_date,
           (SELECT COUNT(*) FROM dbo.OPT_PR_ST_STK WITH (NOLOCK)) AS target_rows,
           (SELECT COUNT(DISTINCT ST_CD) FROM dbo.${SRC} WITH (NOLOCK)) AS src_stores,
           (SELECT COUNT(DISTINCT ST_CD) FROM dbo.OPT_PR_ST_STK WITH (NOLOCK)) AS target_stores`);
  const i = info.recordset[0];
  const untouched = i.target_rows - (updated + inserted);

  try {
    await logUpload(pool, 'OPT_PR_ST_STK', `sync:${SRC}@${i.snap_date}`,
                    updated + inserted, updated + inserted, 0, '', 'COMPLETED');
  } catch (_) { /* the log is not the job */ }

  res.json({
    ok: true, source: SRC, snap_date: i.snap_date,
    updated, inserted, untouched,
    target_rows: i.target_rows, src_stores: i.src_stores, target_stores: i.target_stores,
  });
}));

// GET /api/upload/opt-pr/st-stk/progress/:jobId
router.get('/opt-pr/st-stk/progress/:jobId', (req, res) => {
  const job = optPrProgress.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  res.json(job);
});

// POST /api/upload/opt-pr/st-stk
// File format: ST-CD, RDC_CD, RDC_NM, ST-NM, MAJ-CAT, RNG_SEG, ST-OP\nSTK-Q (flat, no months)
router.post('/opt-pr/st-stk', upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const jobId = `oprss_${Date.now()}`;
  const job = { stage: 'queued', fileName: req.file.originalname, totalRows: 0, totalRecords: 0, status: 'running', result: null, error: null };
  optPrProgress.set(jobId, job);
  res.json({ jobId });

  setImmediate(async () => {
    try {
      const pool = await getPool();
      await ensureOptPrStStkTable(pool);
      job.stage = 'parsing';
      const { rows } = await parseUploadedFile(req.file.path, { rawValues: true });
      fs.unlink(req.file.path, () => {});
      job.stage = 'building'; job.totalRows = rows.length;

      const records = [], errors = [];
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        const stCd   = (r['ST-CD'] || r['ST CD'] || r['ST_CD'] || '').toString().trim();
        // STK_Q column may have a newline in the key
        const stkKey = Object.keys(r).find(k => k.replace(/\n/g,' ').toUpperCase().includes('STK')) || '';
        const majCat = (r['MAJ-CAT'] || r['MAJ CAT'] || r['MAJ_CAT'] || r['MAJCAT'] || '').toString().trim();
        const rngSeg = (r['RNG_SEG'] || r['RNG-SEG'] || '').toString().trim();
        if (!stCd)   { errors.push(`Row ${i + 2}: ST_CD missing`);  continue; }
        if (!majCat) { errors.push(`Row ${i + 2}: MAJ_CAT missing`); continue; }
        records.push({ ST_CD: stCd, MAJ_CAT: majCat, RNG_SEG: rngSeg, STK_Q: safeNum(stkKey ? r[stkKey] : null) });
        if (i % 5000 === 0 && i > 0) { job.totalRecords = records.length; await new Promise(resolve => setImmediate(resolve)); }
      }
      job.totalRecords = records.length;

      let success = 0, failed = 0;
      if (records.length > 0) {
        const stageName = `##OPRSS_${Date.now()}`;
        job.stage = 'inserting';
        const table = new sql.Table(stageName);
        table.create = true;
        table.columns.add('ST_CD',   sql.NVarChar(20),   { nullable: false });
        table.columns.add('MAJ_CAT', sql.NVarChar(100),  { nullable: false });
        table.columns.add('RNG_SEG', sql.NVarChar(20),   { nullable: false });
        table.columns.add('STK_Q',   sql.Decimal(18, 2), { nullable: true  });
        for (const rec of records) table.rows.add(rec.ST_CD, rec.MAJ_CAT, rec.RNG_SEG, rec.STK_Q);
        try {
          await pool.request().bulk(table);
          job.stage = 'merging';
          const result = await pool.request().query(`
            MERGE dbo.OPT_PR_ST_STK AS t
            USING [${stageName}] AS s ON t.ST_CD=s.ST_CD AND t.MAJ_CAT=s.MAJ_CAT AND t.RNG_SEG=s.RNG_SEG
            WHEN MATCHED THEN UPDATE SET STK_Q=s.STK_Q, UPDATED_AT=GETDATE()
            WHEN NOT MATCHED THEN INSERT (ST_CD,MAJ_CAT,RNG_SEG,STK_Q) VALUES (s.ST_CD,s.MAJ_CAT,s.RNG_SEG,s.STK_Q);
          `);
          success = result.rowsAffected[0] ?? records.length;
        } catch (err) {
          errors.push(err.message); failed = records.length;
        } finally {
          pool.request().query(`DROP TABLE IF EXISTS [${stageName}]`).catch(() => {});
        }
      }
      const status = failed === 0 ? 'COMPLETED' : success === 0 ? 'FAILED' : 'PARTIAL';
      await logUpload(pool, 'OPT_PR_ST_STK', job.fileName, records.length, success, failed, errors.slice(0,100).join('\n'), status);
      job.stage = 'done'; job.status = 'completed';
      job.result = { total: records.length, success, failed, errors: errors.slice(0,20), status };
    } catch (err) {
      job.status = 'failed'; job.error = err.message;
    }
    setTimeout(() => optPrProgress.delete(jobId), 60 * 60 * 1000);
  });
}));

// GET /api/upload/opt-pr/st-stk
router.get('/opt-pr/st-stk', asyncHandler(async (req, res) => {
  const pool   = await getPool();
  await ensureOptPrStStkTable(pool);
  const page   = Math.max(1, parseInt(req.query.page  || '1'));
  const limit  = Math.min(100000, parseInt(req.query.limit || '50'));
  const offset = (page - 1) * limit;
  const like   = `%${(req.query.search || '').trim()}%`;
  const [countRes, dataRes] = await Promise.all([
    pool.request().input('like', sql.NVarChar, like)
      .query(`SELECT COUNT(*) AS total FROM dbo.OPT_PR_ST_STK WHERE ST_CD LIKE @like OR MAJ_CAT LIKE @like`),
    pool.request().input('like', sql.NVarChar, like).input('offset', sql.Int, offset).input('limit', sql.Int, limit)
      .query(`SELECT ST_CD, MAJ_CAT, RNG_SEG, STK_Q, UPDATED_AT
              FROM dbo.OPT_PR_ST_STK
              WHERE ST_CD LIKE @like OR MAJ_CAT LIKE @like
              ORDER BY ST_CD, MAJ_CAT, RNG_SEG
              OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY`),
  ]);
  res.json({ data: dataRes.recordset, total: countRes.recordset[0].total, page, limit });
}));

// ══════════════════════════════════════════════════════════════
// ── 7. Monthly DC+GRT Stock (optional — overrides static per-month) ─────────
// File format: GRT_CD, MAJ_CAT, RNG_SEG, then month columns (e.g. MAY-2026)
// Each month column has DC_STK_Q|GRT_STK_Q separated — or two separate columns
// Simple flat format: GRT_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR, DC_STK_Q, GRT_STK_Q
// ══════════════════════════════════════════════════════════════
async function ensureOptPrDcGrtMonthlyTable(pool) {
  await pool.request().query(`
    IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name='OPT_PR_DC_GRT_MONTHLY' AND schema_id=SCHEMA_ID('dbo'))
    CREATE TABLE dbo.OPT_PR_DC_GRT_MONTHLY (
      ID         INT IDENTITY(1,1) PRIMARY KEY,
      GRT_CD     NVARCHAR(20)   NOT NULL,
      MAJ_CAT    NVARCHAR(100)  NOT NULL,
      RNG_SEG    NVARCHAR(50)   NOT NULL,
      MONTH_YEAR NVARCHAR(20)   NOT NULL,
      DC_STK_Q   DECIMAL(18,4)  NULL,
      GRT_STK_Q  DECIMAL(18,4)  NULL,
      UPDATED_AT DATETIME       NOT NULL DEFAULT GETDATE(),
      CONSTRAINT UQ_OPT_PR_DC_GRT_MONTHLY UNIQUE (GRT_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR)
    );
  `);
}

// GET /api/upload/opt-pr/dc-grt-monthly/progress/:jobId
router.get('/opt-pr/dc-grt-monthly/progress/:jobId', (req, res) => {
  const job = optPrProgress.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  res.json(job);
});

// POST /api/upload/opt-pr/dc-grt-monthly
// Flat format: GRT_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR, DC_STK_Q, GRT_STK_Q
router.post('/opt-pr/dc-grt-monthly', upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const jobId = `oprdcmon_${Date.now()}`;
  const job = { stage: 'queued', fileName: req.file.originalname, totalRows: 0, totalRecords: 0, status: 'running', result: null, error: null };
  optPrProgress.set(jobId, job);
  res.json({ jobId });

  setImmediate(async () => {
    try {
      const pool = await getPool();
      await ensureOptPrDcGrtMonthlyTable(pool);
      job.stage = 'parsing';
      const { rows } = await parseUploadedFile(req.file.path, { rawValues: true });
      fs.unlink(req.file.path, () => {});
      job.stage = 'building'; job.totalRows = rows.length;

      const records = [], errors = [];
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        const grtCd   = (r['GRT_CD'] || r['GRT CD'] || r['DC'] || '').toString().trim();
        const majCat  = (r['MAJ_CAT'] || r['MAJ CAT'] || r['MAJ-CAT'] || r['MAJCAT'] || '').toString().trim();
        const rngSeg  = (r['RNG_SEG'] || r['RNG-SEG'] || r['RNG SEG'] || '').toString().trim();
        const monthYr = (r['MONTH_YEAR'] || r['MONTH'] || r['MONTH-YEAR'] || '').toString().trim().toUpperCase();
        if (!grtCd || !majCat || !monthYr) { errors.push(`Row ${i + 2}: GRT_CD, MAJ_CAT or MONTH_YEAR missing`); continue; }
        const dcStk  = safeNum(r['DC_STK_Q']  || r['DC-STK-Q']  || r['DC STK Q']  || 0) || 0;
        const grtStk = safeNum(r['GRT_STK_Q'] || r['GRT-STK-Q'] || r['GRT STK Q'] || 0) || 0;
        records.push({ GRT_CD: grtCd, MAJ_CAT: majCat, RNG_SEG: rngSeg, MONTH_YEAR: monthYr, DC_STK_Q: dcStk, GRT_STK_Q: grtStk });
      }
      job.totalRecords = records.length;

      let success = 0, failed = 0;
      if (records.length > 0) {
        const stageName = `##OPRDCMON_${Date.now()}`;
        job.stage = 'inserting';
        const table = new sql.Table(stageName);
        table.create = true;
        table.columns.add('GRT_CD',    sql.NVarChar(20),   { nullable: false });
        table.columns.add('MAJ_CAT',   sql.NVarChar(100),  { nullable: false });
        table.columns.add('RNG_SEG',   sql.NVarChar(50),   { nullable: false });
        table.columns.add('MONTH_YEAR',sql.NVarChar(20),   { nullable: false });
        table.columns.add('DC_STK_Q',  sql.Decimal(18, 4), { nullable: true  });
        table.columns.add('GRT_STK_Q', sql.Decimal(18, 4), { nullable: true  });
        for (const rec of records) table.rows.add(rec.GRT_CD, rec.MAJ_CAT, rec.RNG_SEG, rec.MONTH_YEAR, rec.DC_STK_Q, rec.GRT_STK_Q);
        try {
          await pool.request().bulk(table);
          job.stage = 'merging';
          const result = await pool.request().query(`
            MERGE dbo.OPT_PR_DC_GRT_MONTHLY AS t
            USING [${stageName}] AS s ON t.GRT_CD=s.GRT_CD AND t.MAJ_CAT=s.MAJ_CAT AND t.RNG_SEG=s.RNG_SEG AND t.MONTH_YEAR=s.MONTH_YEAR
            WHEN MATCHED THEN UPDATE SET DC_STK_Q=s.DC_STK_Q, GRT_STK_Q=s.GRT_STK_Q, UPDATED_AT=GETDATE()
            WHEN NOT MATCHED THEN INSERT (GRT_CD,MAJ_CAT,RNG_SEG,MONTH_YEAR,DC_STK_Q,GRT_STK_Q)
              VALUES (s.GRT_CD,s.MAJ_CAT,s.RNG_SEG,s.MONTH_YEAR,s.DC_STK_Q,s.GRT_STK_Q);
          `);
          success = result.rowsAffected[0] ?? records.length;
        } catch (err) {
          errors.push(err.message); failed = records.length;
        } finally {
          pool.request().query(`DROP TABLE IF EXISTS [${stageName}]`).catch(() => {});
        }
      }
      const status = failed === 0 ? 'COMPLETED' : success === 0 ? 'FAILED' : 'PARTIAL';
      await logUpload(pool, 'OPT_PR_DC_GRT_MONTHLY', job.fileName, records.length, success, failed, errors.slice(0, 100).join('\n'), status);
      job.stage = 'done'; job.status = 'completed';
      job.result = { total: records.length, success, failed, errors: errors.slice(0, 20), status };
    } catch (err) {
      job.status = 'failed'; job.error = err.message;
    }
    setTimeout(() => optPrProgress.delete(jobId), 60 * 60 * 1000);
  });
}));

// GET /api/upload/opt-pr/dc-grt-monthly
router.get('/opt-pr/dc-grt-monthly', asyncHandler(async (req, res) => {
  const pool   = await getPool();
  await ensureOptPrDcGrtMonthlyTable(pool);
  const page   = Math.max(1, parseInt(req.query.page  || '1'));
  const limit  = Math.min(100000, parseInt(req.query.limit || '50'));
  const offset = (page - 1) * limit;
  const like   = `%${(req.query.search || '').trim()}%`;
  const [countRes, dataRes] = await Promise.all([
    pool.request().input('like', sql.NVarChar, like)
      .query(`SELECT COUNT(*) AS total FROM dbo.OPT_PR_DC_GRT_MONTHLY WHERE GRT_CD LIKE @like OR MAJ_CAT LIKE @like OR MONTH_YEAR LIKE @like`),
    pool.request().input('like', sql.NVarChar, like).input('offset', sql.Int, offset).input('limit', sql.Int, limit)
      .query(`SELECT GRT_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR, DC_STK_Q, GRT_STK_Q, UPDATED_AT
              FROM dbo.OPT_PR_DC_GRT_MONTHLY
              WHERE GRT_CD LIKE @like OR MAJ_CAT LIKE @like OR MONTH_YEAR LIKE @like
              ORDER BY GRT_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR
              OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY`),
  ]);
  res.json({ data: dataRes.recordset, total: countRes.recordset[0].total, page, limit });
}));

// ══════════════════════════════════════════════════════════════
// ── 8. Display Consumption % (optional — per zone/month multiplier) ──────────
// Flat format: GRT_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR, DISP_CONS_PCT
// 1.0 = 100% (no adjustment); 0.8 = 80% of display is actually displayed
// ══════════════════════════════════════════════════════════════
async function ensureOptPrDispConsPctTable(pool) {
  await pool.request().query(`
    IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name='OPT_PR_DISP_CONS_PCT' AND schema_id=SCHEMA_ID('dbo'))
    CREATE TABLE dbo.OPT_PR_DISP_CONS_PCT (
      ID            INT IDENTITY(1,1) PRIMARY KEY,
      GRT_CD        NVARCHAR(20)   NOT NULL,
      MAJ_CAT       NVARCHAR(100)  NOT NULL,
      RNG_SEG       NVARCHAR(50)   NOT NULL,
      MONTH_YEAR    NVARCHAR(20)   NOT NULL,
      DISP_CONS_PCT FLOAT          NOT NULL DEFAULT 1.0,
      UPDATED_AT    DATETIME       NOT NULL DEFAULT GETDATE(),
      CONSTRAINT UQ_OPT_PR_DISP_CONS_PCT UNIQUE (GRT_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR)
    );
  `);
}

// GET /api/upload/opt-pr/disp-cons-pct/progress/:jobId
router.get('/opt-pr/disp-cons-pct/progress/:jobId', (req, res) => {
  const job = optPrProgress.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  res.json(job);
});

// POST /api/upload/opt-pr/disp-cons-pct
// Flat format: GRT_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR, DISP_CONS_PCT
router.post('/opt-pr/disp-cons-pct', upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const jobId = `oprdcp_${Date.now()}`;
  const job = { stage: 'queued', fileName: req.file.originalname, totalRows: 0, totalRecords: 0, status: 'running', result: null, error: null };
  optPrProgress.set(jobId, job);
  res.json({ jobId });

  setImmediate(async () => {
    try {
      const pool = await getPool();
      await ensureOptPrDispConsPctTable(pool);
      job.stage = 'parsing';
      const { rows } = await parseUploadedFile(req.file.path, { rawValues: true });
      fs.unlink(req.file.path, () => {});
      job.stage = 'building'; job.totalRows = rows.length;

      const records = [], errors = [];
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        const grtCd   = (r['GRT_CD'] || r['GRT CD'] || r['DC'] || '').toString().trim();
        const majCat  = (r['MAJ_CAT'] || r['MAJ CAT'] || r['MAJ-CAT'] || r['MAJCAT'] || '').toString().trim();
        const rngSeg  = (r['RNG_SEG'] || r['RNG-SEG'] || r['RNG SEG'] || '').toString().trim();
        const monthYr = (r['MONTH_YEAR'] || r['MONTH'] || r['MONTH-YEAR'] || '').toString().trim().toUpperCase();
        if (!grtCd || !majCat || !monthYr) { errors.push(`Row ${i + 2}: GRT_CD, MAJ_CAT or MONTH_YEAR missing`); continue; }
        const pct = safeNum(r['DISP_CONS_PCT'] || r['DISP CONS PCT'] || r['DISP_CONS%'] || 1.0) ?? 1.0;
        records.push({ GRT_CD: grtCd, MAJ_CAT: majCat, RNG_SEG: rngSeg, MONTH_YEAR: monthYr, DISP_CONS_PCT: pct });
      }
      job.totalRecords = records.length;

      let success = 0, failed = 0;
      if (records.length > 0) {
        const stageName = `##OPRDCP_${Date.now()}`;
        job.stage = 'inserting';
        const table = new sql.Table(stageName);
        table.create = true;
        table.columns.add('GRT_CD',       sql.NVarChar(20),  { nullable: false });
        table.columns.add('MAJ_CAT',      sql.NVarChar(100), { nullable: false });
        table.columns.add('RNG_SEG',      sql.NVarChar(50),  { nullable: false });
        table.columns.add('MONTH_YEAR',   sql.NVarChar(20),  { nullable: false });
        table.columns.add('DISP_CONS_PCT',sql.Float,         { nullable: false });
        for (const rec of records) table.rows.add(rec.GRT_CD, rec.MAJ_CAT, rec.RNG_SEG, rec.MONTH_YEAR, rec.DISP_CONS_PCT);
        try {
          await pool.request().bulk(table);
          job.stage = 'merging';
          const result = await pool.request().query(`
            MERGE dbo.OPT_PR_DISP_CONS_PCT AS t
            USING [${stageName}] AS s ON t.GRT_CD=s.GRT_CD AND t.MAJ_CAT=s.MAJ_CAT AND t.RNG_SEG=s.RNG_SEG AND t.MONTH_YEAR=s.MONTH_YEAR
            WHEN MATCHED THEN UPDATE SET DISP_CONS_PCT=s.DISP_CONS_PCT, UPDATED_AT=GETDATE()
            WHEN NOT MATCHED THEN INSERT (GRT_CD,MAJ_CAT,RNG_SEG,MONTH_YEAR,DISP_CONS_PCT)
              VALUES (s.GRT_CD,s.MAJ_CAT,s.RNG_SEG,s.MONTH_YEAR,s.DISP_CONS_PCT);
          `);
          success = result.rowsAffected[0] ?? records.length;
        } catch (err) {
          errors.push(err.message); failed = records.length;
        } finally {
          pool.request().query(`DROP TABLE IF EXISTS [${stageName}]`).catch(() => {});
        }
      }
      const status = failed === 0 ? 'COMPLETED' : success === 0 ? 'FAILED' : 'PARTIAL';
      await logUpload(pool, 'OPT_PR_DISP_CONS_PCT', job.fileName, records.length, success, failed, errors.slice(0, 100).join('\n'), status);
      job.stage = 'done'; job.status = 'completed';
      job.result = { total: records.length, success, failed, errors: errors.slice(0, 20), status };
    } catch (err) {
      job.status = 'failed'; job.error = err.message;
    }
    setTimeout(() => optPrProgress.delete(jobId), 60 * 60 * 1000);
  });
}));

// GET /api/upload/opt-pr/disp-cons-pct
router.get('/opt-pr/disp-cons-pct', asyncHandler(async (req, res) => {
  const pool   = await getPool();
  await ensureOptPrDispConsPctTable(pool);
  const page   = Math.max(1, parseInt(req.query.page  || '1'));
  const limit  = Math.min(100000, parseInt(req.query.limit || '50'));
  const offset = (page - 1) * limit;
  const like   = `%${(req.query.search || '').trim()}%`;
  const [countRes, dataRes] = await Promise.all([
    pool.request().input('like', sql.NVarChar, like)
      .query(`SELECT COUNT(*) AS total FROM dbo.OPT_PR_DISP_CONS_PCT WHERE GRT_CD LIKE @like OR MAJ_CAT LIKE @like OR MONTH_YEAR LIKE @like`),
    pool.request().input('like', sql.NVarChar, like).input('offset', sql.Int, offset).input('limit', sql.Int, limit)
      .query(`SELECT GRT_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR, DISP_CONS_PCT, UPDATED_AT
              FROM dbo.OPT_PR_DISP_CONS_PCT
              WHERE GRT_CD LIKE @like OR MAJ_CAT LIKE @like OR MONTH_YEAR LIKE @like
              ORDER BY GRT_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR
              OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY`),
  ]);
  res.json({ data: dataRes.recordset, total: countRes.recordset[0].total, page, limit });
}));

// ══════════════════════════════════════════════════════════════
// ── OPT PR NETWORK IMPORT ──────────────────────────────────════
// Reads all 5 files directly from \\mis\01-MIS\NIKHIL\DEMANDFORCASTING\OPT PR
// ══════════════════════════════════════════════════════════════

const OPT_PR_NET_DIR = '\\\\mis\\01-MIS\\NIKHIL\\DEMANDFORCASTING\\OPT PR\\INPUT';

// ── per-file import handlers ────────────────────────────────────
async function netImportDcGrtStk(pool, filePath, job) {
  job.stage = 'parsing';
  const { rows } = await parseUploadedFile(filePath, { rawValues: true });
  job.rows = rows.length;
  // Key by (GRT_CD, MAJ_CAT, RNG_SEG) — preserve segment granularity
  const agg = new Map();
  const errors = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const grtCd  = (r['DC'] || r['GRT CD'] || r['GRT_CD'] || '').toString().trim();
    const majCat = (r['MAJ-CAT'] || r['MAJ CAT'] || r['MAJ_CAT'] || r['MAJCAT'] || '').toString().trim();
    const rngSeg = (r['RNG_SEG'] || r['RNG-SEG'] || r['RNG SEG'] || '').toString().trim();
    if (!grtCd || !majCat) { errors.push(`Row ${i + 2}: DC or MAJ-CAT missing`); continue; }
    const dcStk  = safeNum(r['DC-STK-Q']  || r['DC_STK_Q']  || 0) || 0;
    const grtStk = safeNum(r['GRT-STK-Q'] || r['GRT_STK_Q'] || 0) || 0;
    const key = `${grtCd}|${majCat}|${rngSeg}`;
    if (!agg.has(key)) agg.set(key, { GRT_CD: grtCd, MAJ_CAT: majCat, RNG_SEG: rngSeg, DC_STK_Q: 0, GRT_STK_Q: 0, STK_Q: 0 });
    const rec = agg.get(key);
    rec.DC_STK_Q += dcStk; rec.GRT_STK_Q += grtStk; rec.STK_Q += dcStk + grtStk;
  }
  const records = [...agg.values()];
  job.stage = 'inserting'; job.totalRecords = records.length;
  let success = 0, failed = 0;
  if (records.length > 0) {
    const sn = `##NETDC_${Date.now()}`;
    const t = new sql.Table(sn); t.create = true;
    t.columns.add('GRT_CD',    sql.NVarChar(20),   { nullable: false });
    t.columns.add('MAJ_CAT',   sql.NVarChar(100),  { nullable: false });
    t.columns.add('RNG_SEG',   sql.NVarChar(20),   { nullable: false });
    t.columns.add('DC_STK_Q',  sql.Decimal(18, 2), { nullable: true  });
    t.columns.add('GRT_STK_Q', sql.Decimal(18, 2), { nullable: true  });
    t.columns.add('STK_Q',     sql.Decimal(18, 2), { nullable: true  });
    for (const r of records) t.rows.add(r.GRT_CD, r.MAJ_CAT, r.RNG_SEG, r.DC_STK_Q, r.GRT_STK_Q, r.STK_Q);
    try {
      await pool.request().bulk(t);
      const res = await pool.request().query(`
        MERGE dbo.OPT_PR_DC_GRT_STK AS tgt USING [${sn}] AS s ON tgt.GRT_CD=s.GRT_CD AND tgt.MAJ_CAT=s.MAJ_CAT AND tgt.RNG_SEG=s.RNG_SEG
        WHEN MATCHED THEN UPDATE SET DC_STK_Q=s.DC_STK_Q, GRT_STK_Q=s.GRT_STK_Q, STK_Q=s.STK_Q, UPDATED_AT=GETDATE()
        WHEN NOT MATCHED THEN INSERT (GRT_CD,MAJ_CAT,RNG_SEG,DC_STK_Q,GRT_STK_Q,STK_Q) VALUES (s.GRT_CD,s.MAJ_CAT,s.RNG_SEG,s.DC_STK_Q,s.GRT_STK_Q,s.STK_Q);`);
      success = res.rowsAffected[0] ?? records.length;
    } catch (err) { errors.push(err.message); failed = records.length; }
    finally { pool.request().query(`DROP TABLE IF EXISTS [${sn}]`).catch(() => {}); }
  }
  const status = failed===0?'COMPLETED':success===0?'FAILED':'PARTIAL';
  await logUpload(pool,'OPT_PR_DC_GRT_STK','DC_STK & GRT STK-Q.xlsx',records.length,success,failed,errors.slice(0,100).join('\n'),status);
  job.stage='done'; job.status=status.toLowerCase(); job.inserted=success;
  job.result={total:records.length,success,failed,errors:errors.slice(0,20),status};
}

async function netImportGrtConsPct(pool, filePath, job) {
  job.stage = 'parsing';
  const { rows } = await parseUploadedFile(filePath, { rawValues: true });
  const sampleRow = rows[0] || {};
  const NON_MONTH = new Set(['dc','grt cd','grt_cd','st cd','st_cd','maj cat','maj-cat','maj_cat','majcat','rng_seg','rng-seg','rng seg','st nm','st_nm','st-nm']);
  const monthCols = Object.keys(sampleRow).filter(k => {
    const lk = k.toLowerCase().trim();
    if (NON_MONTH.has(lk)) return false;
    const n = parseFloat(k);
    return !isNaN(n) && n > 40000; // Excel serial
  });
  job.rows = rows.length; job.months = monthCols.length;
  // Key by (GRT_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR) — preserve segment granularity
  const agg = new Map();
  const errors = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const grtCd  = (r['DC'] || r['GRT CD'] || r['GRT_CD'] || '').toString().trim();
    const majCat = (r['MAJ-CAT'] || r['MAJ CAT'] || r['MAJ_CAT'] || r['MAJCAT'] || '').toString().trim();
    const rngSeg = (r['RNG_SEG'] || r['RNG-SEG'] || '').toString().trim();
    if (!grtCd || !majCat) { errors.push(`Row ${i + 2}: DC or MAJ-CAT missing`); continue; }
    for (const col of monthCols) {
      const my = excelSerialToMonthYear(parseFloat(col));
      if (!my) continue;
      const md = parseMonthDate(my);
      const key = `${grtCd}|${majCat}|${rngSeg}|${my}`;
      if (!agg.has(key)) agg.set(key, { GRT_CD: grtCd, MAJ_CAT: majCat, RNG_SEG: rngSeg, MONTH_YEAR: my, MONTH_DATE: md||null, CONS_PCT: null });
      const rec = agg.get(key);
      const v = safeNum(r[col]);
      if (v !== null) rec.CONS_PCT = v;
    }
  }
  const records = [...agg.values()];
  job.stage = 'inserting'; job.totalRecords = records.length;
  let success = 0, failed = 0;
  const CHUNK = 50000;
  for (let off = 0; off < records.length; off += CHUNK) {
    const chunk = records.slice(off, off + CHUNK);
    const sn = `##NETCP_${Date.now()}`;
    const t = new sql.Table(sn); t.create = true;
    t.columns.add('GRT_CD',     sql.NVarChar(20),   { nullable: false });
    t.columns.add('MAJ_CAT',    sql.NVarChar(100),  { nullable: false });
    t.columns.add('RNG_SEG',    sql.NVarChar(20),   { nullable: false });
    t.columns.add('MONTH_YEAR', sql.NVarChar(10),   { nullable: false });
    t.columns.add('MONTH_DATE', sql.Date,            { nullable: true  });
    t.columns.add('CONS_PCT',   sql.Decimal(10, 4), { nullable: true  });
    for (const r of chunk) t.rows.add(r.GRT_CD, r.MAJ_CAT, r.RNG_SEG, r.MONTH_YEAR, r.MONTH_DATE, r.CONS_PCT);
    try {
      await pool.request().bulk(t);
      const res = await pool.request().query(`
        MERGE dbo.OPT_PR_GRT_CONS_PCT AS tgt USING [${sn}] AS s ON tgt.GRT_CD=s.GRT_CD AND tgt.MAJ_CAT=s.MAJ_CAT AND tgt.RNG_SEG=s.RNG_SEG AND tgt.MONTH_YEAR=s.MONTH_YEAR
        WHEN MATCHED THEN UPDATE SET CONS_PCT=s.CONS_PCT, MONTH_DATE=s.MONTH_DATE, UPDATED_AT=GETDATE()
        WHEN NOT MATCHED THEN INSERT (GRT_CD,MAJ_CAT,RNG_SEG,MONTH_YEAR,MONTH_DATE,CONS_PCT) VALUES (s.GRT_CD,s.MAJ_CAT,s.RNG_SEG,s.MONTH_YEAR,s.MONTH_DATE,s.CONS_PCT);`);
      success += res.rowsAffected[0] ?? chunk.length; job.inserted = success;
    } catch (err) { errors.push(err.message); failed += chunk.length; }
    finally { pool.request().query(`DROP TABLE IF EXISTS [${sn}]`).catch(() => {}); }
  }
  const status = failed===0?'COMPLETED':success===0?'FAILED':'PARTIAL';
  await logUpload(pool,'OPT_PR_GRT_CONS_PCT','GRT CONS %.xlsx',records.length,success,failed,errors.slice(0,100).join('\n'),status);
  job.stage='done'; job.status=status.toLowerCase();
  job.result={total:records.length,success,failed,errors:errors.slice(0,20),status};
}

async function netImportStoreMonthPivot(pool, filePath, job, tableName, valCol, sqlValType, mergeSql) {
  job.stage = 'parsing';
  const { rows } = await parseUploadedFile(filePath, { rawValues: true });
  const sampleRow = rows[0] || {};
  const NON_MONTH_COLS = new Set(['st cd','st_cd','st-cd','st nm','st_nm','st-nm','rdc_cd','rdc cd','rdc_nm','rdc nm','majcat','maj cat','maj_cat','maj-cat','rng_seg','rng seg','rng-seg']);
  const monthCols = Object.keys(sampleRow).filter(k => {
    if (NON_MONTH_COLS.has(k.toLowerCase().trim())) return false;
    return parseMonthDate(k.trim().toUpperCase()) !== null;
  });
  // Pre-compute month metadata once
  const monthMeta = monthCols.map(col => ({ col, my: col.trim().toUpperCase(), md: parseMonthDate(col.trim().toUpperCase()) || null }));
  job.rows = rows.length; job.months = monthCols.length;
  job.stage = 'inserting'; job.totalRecords = rows.length * monthCols.length;

  // Process in ROW_BATCH chunks to avoid OOM — each batch ~60K pivot records
  const ROW_BATCH = 5000;
  const CHUNK = 50000;
  let success = 0, failed = 0, totalInserted = 0;
  const errors = [];

  for (let bStart = 0; bStart < rows.length; bStart += ROW_BATCH) {
    const batchRows = rows.slice(bStart, Math.min(bStart + ROW_BATCH, rows.length));
    // Build mini aggregation map for this batch
    const agg = new Map();
    for (const r of batchRows) {
      const stCd   = (r['ST CD'] || r['ST_CD'] || r['ST-CD'] || '').toString().trim();
      const rdcCd  = (r['RDC_CD'] || r['RDC CD'] || '').toString().trim() || null;
      const majcat = (r['MAJCAT'] || r['MAJ CAT'] || r['MAJ_CAT'] || r['MAJ-CAT'] || '').toString().trim();
      const rngSeg = (r['RNG_SEG'] || r['RNG-SEG'] || '').toString().trim();
      if (!stCd || !majcat) { errors.push(`ST CD or MAJCAT missing`); continue; }
      for (const { col, my, md } of monthMeta) {
        const key = `${stCd}|${majcat}|${rngSeg}|${my}`;
        if (!agg.has(key)) agg.set(key, { ST_CD: stCd, RDC_CD: rdcCd, MAJCAT: majcat, RNG_SEG: rngSeg, MONTH_YEAR: my, MONTH_DATE: md, val: 0 });
        agg.get(key).val += safeNum(r[col]) || 0;
      }
    }
    const records = [...agg.values()];
    totalInserted += records.length;

    // Chunk-insert + merge
    for (let off = 0; off < records.length; off += CHUNK) {
      const chunk = records.slice(off, off + CHUNK);
      const sn = `##NET${tableName.slice(-3)}_${Date.now()}`;
      const t = new sql.Table(sn); t.create = true;
      t.columns.add('ST_CD',      sql.NVarChar(20),   { nullable: false });
      t.columns.add('RDC_CD',     sql.NVarChar(20),   { nullable: true  });
      t.columns.add('MAJCAT',     sql.NVarChar(100),  { nullable: false });
      t.columns.add('RNG_SEG',    sql.NVarChar(20),   { nullable: false });
      t.columns.add('MONTH_YEAR', sql.NVarChar(10),   { nullable: false });
      t.columns.add('MONTH_DATE', sql.Date,            { nullable: true  });
      t.columns.add(valCol,       sqlValType,          { nullable: true  });
      for (const r of chunk) t.rows.add(r.ST_CD, r.RDC_CD, r.MAJCAT, r.RNG_SEG, r.MONTH_YEAR, r.MONTH_DATE, r.val);
      try {
        await pool.request().bulk(t);
        const res = await pool.request().query(mergeSql(sn, valCol));
        success += res.rowsAffected[0] ?? chunk.length; job.inserted = success;
      } catch (err) { errors.push(err.message); failed += chunk.length; }
      finally { pool.request().query(`DROP TABLE IF EXISTS [${sn}]`).catch(() => {}); }
    }
    await new Promise(r => setImmediate(r));
  }

  const status = failed===0?'COMPLETED':success===0?'FAILED':'PARTIAL';
  await logUpload(pool, tableName, `${tableName}.xlsx`, totalInserted, success, failed, errors.slice(0,100).join('\n'), status);
  job.stage='done'; job.status=status.toLowerCase();
  job.result={total:totalInserted,success,failed,errors:errors.slice(0,20),status};
}

async function netImportStStk(pool, filePath, job) {
  job.stage = 'parsing';
  const { rows } = await parseUploadedFile(filePath, { rawValues: true });
  job.rows = rows.length;
  // Find the STK column (header has newline)
  const stkKey = Object.keys(rows[0] || {}).find(k => k.replace(/\n/g,' ').toUpperCase().includes('STK')) || '';
  // Key by (ST_CD, MAJ_CAT, RNG_SEG) — preserve segment granularity
  const agg = new Map();
  const errors = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const stCd   = (r['ST-CD'] || r['ST CD'] || r['ST_CD'] || '').toString().trim();
    const majCat = (r['MAJ-CAT'] || r['MAJ CAT'] || r['MAJ_CAT'] || r['MAJCAT'] || '').toString().trim();
    const rngSeg = (r['RNG_SEG'] || r['RNG-SEG'] || '').toString().trim();
    if (!stCd || !majCat) { errors.push(`Row ${i + 2}: ST-CD or MAJ-CAT missing`); continue; }
    const key = `${stCd}|${majCat}|${rngSeg}`;
    if (!agg.has(key)) agg.set(key, { ST_CD: stCd, MAJ_CAT: majCat, RNG_SEG: rngSeg, STK_Q: 0 });
    agg.get(key).STK_Q += safeNum(stkKey ? r[stkKey] : null) || 0;
  }
  const records = [...agg.values()];
  job.stage = 'inserting'; job.totalRecords = records.length;
  let success = 0, failed = 0;
  if (records.length > 0) {
    const sn = `##NETSS_${Date.now()}`;
    const t = new sql.Table(sn); t.create = true;
    t.columns.add('ST_CD',   sql.NVarChar(20),   { nullable: false });
    t.columns.add('MAJ_CAT', sql.NVarChar(100),  { nullable: false });
    t.columns.add('RNG_SEG', sql.NVarChar(20),   { nullable: false });
    t.columns.add('STK_Q',   sql.Decimal(18, 2), { nullable: true  });
    for (const r of records) t.rows.add(r.ST_CD, r.MAJ_CAT, r.RNG_SEG, r.STK_Q);
    try {
      await pool.request().bulk(t);
      const res = await pool.request().query(`
        MERGE dbo.OPT_PR_ST_STK AS tgt USING [${sn}] AS s ON tgt.ST_CD=s.ST_CD AND tgt.MAJ_CAT=s.MAJ_CAT AND tgt.RNG_SEG=s.RNG_SEG
        WHEN MATCHED THEN UPDATE SET STK_Q=s.STK_Q, UPDATED_AT=GETDATE()
        WHEN NOT MATCHED THEN INSERT (ST_CD,MAJ_CAT,RNG_SEG,STK_Q) VALUES (s.ST_CD,s.MAJ_CAT,s.RNG_SEG,s.STK_Q);`);
      success = res.rowsAffected[0] ?? records.length;
    } catch (err) { errors.push(err.message); failed = records.length; }
    finally { pool.request().query(`DROP TABLE IF EXISTS [${sn}]`).catch(() => {}); }
  }
  const status = failed===0?'COMPLETED':success===0?'FAILED':'PARTIAL';
  await logUpload(pool,'OPT_PR_ST_STK','ST-STK-Q.xlsx',records.length,success,failed,errors.slice(0,100).join('\n'),status);
  job.stage='done'; job.status=status.toLowerCase(); job.inserted=success;
  job.result={total:records.length,success,failed,errors:errors.slice(0,20),status};
}

const DISP_MERGE = (sn, vc) => `
  MERGE dbo.OPT_PR_STORE_MONTH_DISP AS tgt USING [${sn}] AS s ON tgt.ST_CD=s.ST_CD AND tgt.MAJCAT=s.MAJCAT AND tgt.RNG_SEG=s.RNG_SEG AND tgt.MONTH_YEAR=s.MONTH_YEAR
  WHEN MATCHED THEN UPDATE SET RDC_CD=s.RDC_CD, ${vc}=s.${vc}, MONTH_DATE=s.MONTH_DATE, UPDATED_AT=GETDATE()
  WHEN NOT MATCHED THEN INSERT (ST_CD,RDC_CD,MAJCAT,RNG_SEG,MONTH_YEAR,MONTH_DATE,${vc}) VALUES (s.ST_CD,s.RDC_CD,s.MAJCAT,s.RNG_SEG,s.MONTH_YEAR,s.MONTH_DATE,s.${vc});`;
const SALE_MERGE = (sn, vc) => `
  MERGE dbo.OPT_PR_STORE_MONTH_SALE AS tgt USING [${sn}] AS s ON tgt.ST_CD=s.ST_CD AND tgt.MAJCAT=s.MAJCAT AND tgt.RNG_SEG=s.RNG_SEG AND tgt.MONTH_YEAR=s.MONTH_YEAR
  WHEN MATCHED THEN UPDATE SET RDC_CD=s.RDC_CD, ${vc}=s.${vc}, MONTH_DATE=s.MONTH_DATE, UPDATED_AT=GETDATE()
  WHEN NOT MATCHED THEN INSERT (ST_CD,RDC_CD,MAJCAT,RNG_SEG,MONTH_YEAR,MONTH_DATE,${vc}) VALUES (s.ST_CD,s.RDC_CD,s.MAJCAT,s.RNG_SEG,s.MONTH_YEAR,s.MONTH_DATE,s.${vc});`;

async function netImportAccDensity(pool, filePath, job) {
  job.stage = 'parsing';
  const { rows } = await parseUploadedFile(filePath, { rawValues: true });
  job.rows = rows.length;
  const errors = [];
  const records = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const stCd   = (r['ST-CD'] || r['ST_CD'] || r['ST CD'] || '').toString().trim();
    const stNm   = (r['ST-NM'] || r['ST_NM'] || r['ST NM'] || '').toString().trim();
    const majCat = (r['MAJ CAT'] || r['MAJ-CAT'] || r['MAJ_CAT'] || r['MAJCAT'] || '').toString().trim();
    const dispQ  = safeNum(r['OPT-DISP-Q'] || r['OPT_DISP_Q'] || r['OPT DISP Q']);
    if (!stCd || !majCat) { errors.push(`Row ${i + 2}: ST-CD or MAJ-CAT missing`); continue; }
    records.push({ ST_CD: stCd, ST_NM: stNm, MAJ_CAT: majCat, OPT_DISP_Q: dispQ });
  }
  job.stage = 'inserting'; job.totalRecords = records.length;
  let success = 0, failed = 0;
  const CHUNK = 50000;
  for (let off = 0; off < records.length; off += CHUNK) {
    const chunk = records.slice(off, off + CHUNK);
    const sn = `##NETAD_${Date.now()}`;
    const t = new sql.Table(sn); t.create = true;
    t.columns.add('ST_CD',      sql.NVarChar(20),   { nullable: false });
    t.columns.add('ST_NM',      sql.NVarChar(200),  { nullable: true  });
    t.columns.add('MAJ_CAT',    sql.NVarChar(100),  { nullable: false });
    t.columns.add('OPT_DISP_Q', sql.Decimal(18, 2), { nullable: true  });
    for (const r of chunk) t.rows.add(r.ST_CD, r.ST_NM || null, r.MAJ_CAT, r.OPT_DISP_Q);
    try {
      await pool.request().bulk(t);
      const res = await pool.request().query(`
        MERGE dbo.OPT_PR_ACC_DENSITY AS tgt USING [${sn}] AS s ON tgt.ST_CD=s.ST_CD AND tgt.MAJ_CAT=s.MAJ_CAT
        WHEN MATCHED THEN UPDATE SET ST_NM=s.ST_NM, OPT_DISP_Q=s.OPT_DISP_Q, UPDATED_AT=GETDATE()
        WHEN NOT MATCHED THEN INSERT (ST_CD,ST_NM,MAJ_CAT,OPT_DISP_Q) VALUES (s.ST_CD,s.ST_NM,s.MAJ_CAT,s.OPT_DISP_Q);`);
      success += res.rowsAffected[0] ?? chunk.length; job.inserted = success;
    } catch (err) { errors.push(err.message); failed += chunk.length; }
    finally { pool.request().query(`DROP TABLE IF EXISTS [${sn}]`).catch(() => {}); }
  }
  const status = failed===0?'COMPLETED':success===0?'FAILED':'PARTIAL';
  await logUpload(pool,'OPT_PR_ACC_DENSITY','ACC DENSITY.xlsx',records.length,success,failed,errors.slice(0,100).join('\n'),status);
  job.stage='done'; job.status=status.toLowerCase(); job.inserted=success;
  job.result={total:records.length,success,failed,errors:errors.slice(0,20),status};
}

async function netImportMajSegPr(pool, filePath, job) {
  job.stage = 'parsing';
  const { rows } = await parseUploadedFile(filePath, { rawValues: true });
  const sampleRow = rows[0] || {};
  const NON_MONTH = new Set(['dc','grt cd','grt_cd','dc cd','dc_cd','maj cat','maj-cat','maj_cat','majcat','rng_seg','rng-seg','rng seg']);
  const monthCols = Object.keys(sampleRow).filter(k => {
    const lk = k.toLowerCase().trim();
    if (NON_MONTH.has(lk)) return false;
    const n = parseFloat(k);
    return !isNaN(n) && n > 40000;
  });
  job.rows = rows.length; job.months = monthCols.length;
  const agg = new Map();
  const errors = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const dcCd   = (r['DC'] || r['DC CD'] || r['DC_CD'] || r['GRT CD'] || r['GRT_CD'] || '').toString().trim();
    const majCat = (r['MAJ-CAT'] || r['MAJ CAT'] || r['MAJ_CAT'] || r['MAJCAT'] || '').toString().trim();
    const rngSeg = (r['RNG_SEG'] || r['RNG-SEG'] || r['RNG SEG'] || '').toString().trim();
    if (!dcCd || !majCat) { errors.push(`Row ${i + 2}: DC or MAJ-CAT missing`); continue; }
    for (const col of monthCols) {
      const my = excelSerialToMonthYear(parseFloat(col));
      if (!my) continue;
      const md = parseMonthDate(my);
      const key = `${dcCd}|${majCat}|${rngSeg}|${my}`;
      if (!agg.has(key)) agg.set(key, { DC_CD: dcCd, MAJ_CAT: majCat, RNG_SEG: rngSeg, MONTH_YEAR: my, MONTH_DATE: md||null, PR_VALUE: null });
      const rec = agg.get(key);
      const v = safeNum(r[col]);
      if (v !== null) rec.PR_VALUE = v;
    }
  }
  const records = [...agg.values()];
  job.stage = 'inserting'; job.totalRecords = records.length;
  let success = 0, failed = 0;
  const CHUNK = 50000;
  for (let off = 0; off < records.length; off += CHUNK) {
    const chunk = records.slice(off, off + CHUNK);
    const sn = `##NETMSP_${Date.now()}`;
    const t = new sql.Table(sn); t.create = true;
    t.columns.add('DC_CD',      sql.NVarChar(20),   { nullable: false });
    t.columns.add('MAJ_CAT',    sql.NVarChar(100),  { nullable: false });
    t.columns.add('RNG_SEG',    sql.NVarChar(20),   { nullable: false });
    t.columns.add('MONTH_YEAR', sql.NVarChar(10),   { nullable: false });
    t.columns.add('MONTH_DATE', sql.Date,            { nullable: true  });
    t.columns.add('PR_VALUE',   sql.Decimal(18, 6), { nullable: true  });
    for (const r of chunk) t.rows.add(r.DC_CD, r.MAJ_CAT, r.RNG_SEG, r.MONTH_YEAR, r.MONTH_DATE, r.PR_VALUE);
    try {
      await pool.request().bulk(t);
      const res = await pool.request().query(`
        MERGE dbo.OPT_PR_MAJ_SEG_PR AS tgt USING [${sn}] AS s ON tgt.DC_CD=s.DC_CD AND tgt.MAJ_CAT=s.MAJ_CAT AND tgt.RNG_SEG=s.RNG_SEG AND tgt.MONTH_YEAR=s.MONTH_YEAR
        WHEN MATCHED THEN UPDATE SET PR_VALUE=s.PR_VALUE, MONTH_DATE=s.MONTH_DATE, UPDATED_AT=GETDATE()
        WHEN NOT MATCHED THEN INSERT (DC_CD,MAJ_CAT,RNG_SEG,MONTH_YEAR,MONTH_DATE,PR_VALUE) VALUES (s.DC_CD,s.MAJ_CAT,s.RNG_SEG,s.MONTH_YEAR,s.MONTH_DATE,s.PR_VALUE);`);
      success += res.rowsAffected[0] ?? chunk.length; job.inserted = success;
    } catch (err) { errors.push(err.message); failed += chunk.length; }
    finally { pool.request().query(`DROP TABLE IF EXISTS [${sn}]`).catch(() => {}); }
  }
  const status = failed===0?'COMPLETED':success===0?'FAILED':'PARTIAL';
  await logUpload(pool,'OPT_PR_MAJ_SEG_PR','MAJ SEG PR.xlsx',records.length,success,failed,errors.slice(0,100).join('\n'),status);
  job.stage='done'; job.status=status.toLowerCase(); job.inserted=success;
  job.result={total:records.length,success,failed,errors:errors.slice(0,20),status};
}

const OPT_PR_NET_TASKS = [
  { fileName: 'DC_STK & GRT STK-Q.xlsx',      label: 'DC + GRT Stock',   table: 'OPT_PR_DC_GRT_STK',       fn: netImportDcGrtStk },
  { fileName: 'GRT CONS %.xlsx',               label: 'GRT Cons %',       table: 'OPT_PR_GRT_CONS_PCT',     fn: netImportGrtConsPct },
  { fileName: 'STORE_MONTH_DISP_SAMPLE.xlsx',  label: 'Store Month Disp', table: 'OPT_PR_STORE_MONTH_DISP', fn: (pool, fp, job) => netImportStoreMonthPivot(pool, fp, job, 'OPT_PR_STORE_MONTH_DISP', 'DISP_VALUE', sql.Decimal(18,2), DISP_MERGE) },
  { fileName: 'STORE_MONTH_SALE_SAMPLE.xlsx',  label: 'Store Month Sale', table: 'OPT_PR_STORE_MONTH_SALE', fn: (pool, fp, job) => netImportStoreMonthPivot(pool, fp, job, 'OPT_PR_STORE_MONTH_SALE', 'SALE_QTY',   sql.Decimal(18,2), SALE_MERGE) },
  { fileName: 'ST-STK-Q.xlsx',                 label: 'Store Stock',      table: 'OPT_PR_ST_STK',           fn: netImportStStk },
  { fileName: 'ACC DENSITY.xlsx',              label: 'Acc Density',      table: 'OPT_PR_ACC_DENSITY',      fn: netImportAccDensity },
  { fileName: 'MAJ SEG PR.xlsx',               label: 'MAJ SEG PR',       table: 'OPT_PR_MAJ_SEG_PR',       fn: netImportMajSegPr },
];

const ENSURE_FNS = {
  OPT_PR_DC_GRT_STK:        ensureOptPrDcGrtStkTable,
  OPT_PR_GRT_CONS_PCT:      ensureOptPrGrtConsPctTable,
  OPT_PR_STORE_MONTH_DISP:  ensureOptPrStoreMonthDispTable,
  OPT_PR_STORE_MONTH_SALE:  ensureOptPrStoreMonthSaleTable,
  OPT_PR_ST_STK:            ensureOptPrStStkTable,
  OPT_PR_ACC_DENSITY:       ensureOptPrAccDensityTable,
  OPT_PR_MAJ_SEG_PR:        ensureOptPrMajSegPrTable,
};

// GET /api/upload/opt-pr/import-network/progress/:jobId
router.get('/opt-pr/import-network/progress/:jobId', (req, res) => {
  const job = optPrProgress.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  res.json(job);
});

// POST /api/upload/opt-pr/import-network
router.post('/opt-pr/import-network', asyncHandler(async (req, res) => {
  const jobId = `opnet_${Date.now()}`;
  const job = {
    jobId,
    status: 'running',
    files: OPT_PR_NET_TASKS.map(f => ({
      fileName: f.fileName, label: f.label, table: f.table,
      stage: 'pending', status: 'pending', inserted: 0, totalRecords: 0,
    })),
  };
  optPrProgress.set(jobId, job);
  res.json({ jobId });

  setImmediate(async () => {
    const pool = await getPool();
    for (let i = 0; i < OPT_PR_NET_TASKS.length; i++) {
      const task    = OPT_PR_NET_TASKS[i];
      const fileJob = job.files[i];
      fileJob.stage = 'checking';
      try {
        await ENSURE_FNS[task.table](pool);
        // Check existing row count — skip if table already has data
        const countRes = await pool.request().query(
          `SELECT COUNT(*) AS cnt FROM dbo.[${task.table}]`
        );
        const existingCount = countRes.recordset[0].cnt;
        if (existingCount > 0) {
          fileJob.stage    = 'skipped';
          fileJob.status   = 'skipped';
          fileJob.existingRows = existingCount;
          continue;
        }
        fileJob.stage = 'starting';
        const filePath = path.join(OPT_PR_NET_DIR, task.fileName);
        await task.fn(pool, filePath, fileJob);
      } catch (err) {
        fileJob.stage = 'error'; fileJob.status = 'failed'; fileJob.error = err.message;
      }
    }
    const anyFailed  = job.files.some(f => f.status === 'failed');
    const allFailed  = job.files.every(f => f.status === 'failed' || f.status === 'skipped')
                       && job.files.some(f => f.status === 'failed');
    const allSkipped = job.files.every(f => f.status === 'skipped');
    job.status = allFailed ? 'failed' : allSkipped ? 'skipped' : anyFailed ? 'partial' : 'completed';
    setTimeout(() => optPrProgress.delete(jobId), 2 * 60 * 60 * 1000);
  });
}));

// ═══════════════════════════════════════════════════════════════════
// OPT PR — Store Week DISP
// ═══════════════════════════════════════════════════════════════════
async function ensureOptPrStoreWeekDispTable(pool) {
  // Drop if missing RNG_SEG column
  await pool.request().query(`
    IF OBJECT_ID('dbo.OPT_PR_STORE_WEEK_DISP','U') IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id=OBJECT_ID('dbo.OPT_PR_STORE_WEEK_DISP') AND name='RNG_SEG')
      DROP TABLE dbo.OPT_PR_STORE_WEEK_DISP
  `);
  await pool.request().query(`
    IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name='OPT_PR_STORE_WEEK_DISP' AND schema_id=SCHEMA_ID('dbo'))
    CREATE TABLE dbo.OPT_PR_STORE_WEEK_DISP (
      ST_CD      NVARCHAR(20)   NOT NULL,
      MAJCAT     NVARCHAR(100)  NOT NULL,
      RNG_SEG    NVARCHAR(20)   NOT NULL,
      WEEK_KEY   NVARCHAR(20)   NOT NULL,
      DISP_VALUE DECIMAL(18,2)  NULL,
      CREATED_AT DATETIME       DEFAULT GETDATE(),
      UPDATED_AT DATETIME       DEFAULT GETDATE(),
      CONSTRAINT PK_OPT_PR_STORE_WEEK_DISP PRIMARY KEY (ST_CD, MAJCAT, RNG_SEG, WEEK_KEY)
    )
  `);
  // Seed dummy data if empty
  const cnt = await pool.request().query(`SELECT COUNT(*) AS c FROM dbo.OPT_PR_STORE_WEEK_DISP`);
  if (cnt.recordset[0].c === 0) {
    const stores = ['ST01','ST02','ST03','ST04','ST05'];
    const cats   = ['FW_K_SLIPPER','FW_M_SHOES','HF_BATH_TOWEL','HF_BED_SHEET','HAND_WASH'];
    const segs   = ['E','V'];
    const weeks  = ['WK01-2026','WK02-2026','WK03-2026','WK04-2026'];
    const rows   = [];
    for (const s of stores) for (const c of cats) for (const seg of segs) for (const w of weeks)
      rows.push(`('${s}','${c}','${seg}','${w}',${(Math.random()*500+10).toFixed(2)})`);
    await pool.request().query(
      `INSERT INTO dbo.OPT_PR_STORE_WEEK_DISP (ST_CD,MAJCAT,RNG_SEG,WEEK_KEY,DISP_VALUE) VALUES ${rows.join(',')}`
    );
  }
}

router.get('/opt-pr/store-week-disp/progress/:jobId', (req, res) => {
  const job = optPrProgress.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  res.json(job);
});

router.post('/opt-pr/store-week-disp', upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const jobId = `oprwd_${Date.now()}`;
  const job = { stage: 'queued', fileName: req.file.originalname, totalRows: 0, totalRecords: 0, status: 'running', result: null, error: null };
  optPrProgress.set(jobId, job);
  res.json({ jobId });

  setImmediate(async () => {
    try {
      const pool = await getPool();
      await ensureOptPrStoreWeekDispTable(pool);
      const { rows } = await parseUploadedFile(req.file.path, { rawValues: true });
      job.totalRows = rows.length;
      const sampleRow = rows[0] || {};
      const stKey  = Object.keys(sampleRow).find(k => /ST[-_]?CD/i.test(k.replace(/\n/g,' '))) || Object.keys(sampleRow)[0];
      const majKey = Object.keys(sampleRow).find(k => /MAJ/i.test(k)) || '';
      const weekCols = Object.keys(sampleRow).filter(k => /WK\d+|W\d{2}|WEEK/i.test(k));
      const agg = new Map();
      for (const r of rows) {
        const stCd  = String(r[stKey] || '').trim();
        const majcat = String(r[majKey] || '').trim();
        if (!stCd || !majcat) continue;
        for (const wk of weekCols) {
          const wkKey = wk.trim().toUpperCase();
          const val   = parseFloat(r[wk]) || 0;
          const k     = `${stCd}|${majcat}|${wkKey}`;
          if (!agg.has(k)) agg.set(k, { stCd, majcat, wkKey, val: 0 });
          agg.get(k).val += val;
        }
      }
      const records = [...agg.values()];
      job.totalRecords = records.length; job.stage = 'inserting';
      let success = 0, failed = 0; const errors = [];
      const CHUNK = 50000;
      for (let off = 0; off < records.length; off += CHUNK) {
        const chunk = records.slice(off, off + CHUNK);
        const sn = `##OPRWD_${Date.now()}`;
        const t = new sql.Table(sn); t.create = true;
        t.columns.add('ST_CD',      sql.NVarChar(20));
        t.columns.add('MAJCAT',     sql.NVarChar(100));
        t.columns.add('WEEK_KEY',   sql.NVarChar(20));
        t.columns.add('DISP_VALUE', sql.Decimal(18,2));
        chunk.forEach(r => t.rows.add(r.stCd, r.majcat, r.wkKey, r.val));
        try {
          await pool.request().bulk(t);
          const r2 = await pool.request().query(`
            MERGE dbo.OPT_PR_STORE_WEEK_DISP AS tgt USING [${sn}] AS s
              ON tgt.ST_CD=s.ST_CD AND tgt.MAJCAT=s.MAJCAT AND tgt.WEEK_KEY=s.WEEK_KEY
            WHEN MATCHED THEN UPDATE SET DISP_VALUE=s.DISP_VALUE, UPDATED_AT=GETDATE()
            WHEN NOT MATCHED THEN INSERT (ST_CD,MAJCAT,WEEK_KEY,DISP_VALUE) VALUES (s.ST_CD,s.MAJCAT,s.WEEK_KEY,s.DISP_VALUE);`);
          success += r2.rowsAffected[0] ?? chunk.length;
        } catch (err) { errors.push(err.message); failed += chunk.length; }
        finally { pool.request().query(`DROP TABLE IF EXISTS [${sn}]`).catch(() => {}); }
      }
      const status = failed===0?'COMPLETED':success===0?'FAILED':'PARTIAL';
      await logUpload(pool,'OPT_PR_STORE_WEEK_DISP',job.fileName,records.length,success,failed,errors.slice(0,100).join('\n'),status);
      job.stage='done'; job.status='completed';
      job.result={ total:records.length, success, failed, stores: new Set(records.map(r=>r.stCd)).size, weeks: weekCols.length, status };
    } catch (err) { job.status='failed'; job.error=err.message; }
    setTimeout(() => optPrProgress.delete(jobId), 60*60*1000);
  });
}));

router.get('/opt-pr/store-week-disp', asyncHandler(async (req, res) => {
  const pool   = await getPool();
  await ensureOptPrStoreWeekDispTable(pool);
  const page   = Math.max(1, parseInt(req.query.page  || '1'));
  const limit  = Math.min(100000, parseInt(req.query.limit || '50'));
  const offset = (page - 1) * limit;
  const like   = `%${(req.query.search || '').trim()}%`;
  const [countRes, dataRes] = await Promise.all([
    pool.request().input('like', sql.NVarChar, like)
      .query(`SELECT COUNT(*) AS total FROM dbo.OPT_PR_STORE_WEEK_DISP WHERE ST_CD LIKE @like OR MAJCAT LIKE @like`),
    pool.request().input('like', sql.NVarChar, like).input('offset', sql.Int, offset).input('limit', sql.Int, limit)
      .query(`SELECT ST_CD, MAJCAT, RNG_SEG, WEEK_KEY, DISP_VALUE, UPDATED_AT FROM dbo.OPT_PR_STORE_WEEK_DISP
              WHERE ST_CD LIKE @like OR MAJCAT LIKE @like
              ORDER BY ST_CD, MAJCAT, RNG_SEG, WEEK_KEY
              OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY`),
  ]);
  res.json({ total: countRes.recordset[0].total, data: dataRes.recordset });
}));

// ═══════════════════════════════════════════════════════════════════
// OPT PR — Store Week SALE
// ═══════════════════════════════════════════════════════════════════
async function ensureOptPrStoreWeekSaleTable(pool) {
  // Drop if missing RNG_SEG column
  await pool.request().query(`
    IF OBJECT_ID('dbo.OPT_PR_STORE_WEEK_SALE','U') IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM sys.columns WHERE object_id=OBJECT_ID('dbo.OPT_PR_STORE_WEEK_SALE') AND name='RNG_SEG')
      DROP TABLE dbo.OPT_PR_STORE_WEEK_SALE
  `);
  await pool.request().query(`
    IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name='OPT_PR_STORE_WEEK_SALE' AND schema_id=SCHEMA_ID('dbo'))
    CREATE TABLE dbo.OPT_PR_STORE_WEEK_SALE (
      ST_CD    NVARCHAR(20)   NOT NULL,
      MAJCAT   NVARCHAR(100)  NOT NULL,
      RNG_SEG  NVARCHAR(20)   NOT NULL,
      WEEK_KEY NVARCHAR(20)   NOT NULL,
      SALE_QTY DECIMAL(18,2)  NULL,
      CREATED_AT DATETIME     DEFAULT GETDATE(),
      UPDATED_AT DATETIME     DEFAULT GETDATE(),
      CONSTRAINT PK_OPT_PR_STORE_WEEK_SALE PRIMARY KEY (ST_CD, MAJCAT, RNG_SEG, WEEK_KEY)
    )
  `);
  // Seed dummy data if empty
  const cnt = await pool.request().query(`SELECT COUNT(*) AS c FROM dbo.OPT_PR_STORE_WEEK_SALE`);
  if (cnt.recordset[0].c === 0) {
    const stores = ['ST01','ST02','ST03','ST04','ST05'];
    const cats   = ['FW_K_SLIPPER','FW_M_SHOES','HF_BATH_TOWEL','HF_BED_SHEET','HAND_WASH'];
    const segs   = ['E','V'];
    const weeks  = ['WK01-2026','WK02-2026','WK03-2026','WK04-2026'];
    const rows   = [];
    for (const s of stores) for (const c of cats) for (const seg of segs) for (const w of weeks)
      rows.push(`('${s}','${c}','${seg}','${w}',${(Math.random()*300+5).toFixed(2)})`);
    await pool.request().query(
      `INSERT INTO dbo.OPT_PR_STORE_WEEK_SALE (ST_CD,MAJCAT,RNG_SEG,WEEK_KEY,SALE_QTY) VALUES ${rows.join(',')}`
    );
  }
}

router.get('/opt-pr/store-week-sale/progress/:jobId', (req, res) => {
  const job = optPrProgress.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  res.json(job);
});

router.post('/opt-pr/store-week-sale', upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const jobId = `oprws_${Date.now()}`;
  const job = { stage: 'queued', fileName: req.file.originalname, totalRows: 0, totalRecords: 0, status: 'running', result: null, error: null };
  optPrProgress.set(jobId, job);
  res.json({ jobId });

  setImmediate(async () => {
    try {
      const pool = await getPool();
      await ensureOptPrStoreWeekSaleTable(pool);
      const { rows } = await parseUploadedFile(req.file.path, { rawValues: true });
      job.totalRows = rows.length;
      const sampleRow = rows[0] || {};
      const stKey  = Object.keys(sampleRow).find(k => /ST[-_]?CD/i.test(k.replace(/\n/g,' '))) || Object.keys(sampleRow)[0];
      const majKey = Object.keys(sampleRow).find(k => /MAJ/i.test(k)) || '';
      const weekCols = Object.keys(sampleRow).filter(k => /WK\d+|W\d{2}|WEEK/i.test(k));
      const agg = new Map();
      for (const r of rows) {
        const stCd  = String(r[stKey] || '').trim();
        const majcat = String(r[majKey] || '').trim();
        if (!stCd || !majcat) continue;
        for (const wk of weekCols) {
          const wkKey = wk.trim().toUpperCase();
          const val   = parseFloat(r[wk]) || 0;
          const k     = `${stCd}|${majcat}|${wkKey}`;
          if (!agg.has(k)) agg.set(k, { stCd, majcat, wkKey, val: 0 });
          agg.get(k).val += val;
        }
      }
      const records = [...agg.values()];
      job.totalRecords = records.length; job.stage = 'inserting';
      let success = 0, failed = 0; const errors = [];
      const CHUNK = 50000;
      for (let off = 0; off < records.length; off += CHUNK) {
        const chunk = records.slice(off, off + CHUNK);
        const sn = `##OPRWS_${Date.now()}`;
        const t = new sql.Table(sn); t.create = true;
        t.columns.add('ST_CD',    sql.NVarChar(20));
        t.columns.add('MAJCAT',   sql.NVarChar(100));
        t.columns.add('WEEK_KEY', sql.NVarChar(20));
        t.columns.add('SALE_QTY', sql.Decimal(18,2));
        chunk.forEach(r => t.rows.add(r.stCd, r.majcat, r.wkKey, r.val));
        try {
          await pool.request().bulk(t);
          const r2 = await pool.request().query(`
            MERGE dbo.OPT_PR_STORE_WEEK_SALE AS tgt USING [${sn}] AS s
              ON tgt.ST_CD=s.ST_CD AND tgt.MAJCAT=s.MAJCAT AND tgt.WEEK_KEY=s.WEEK_KEY
            WHEN MATCHED THEN UPDATE SET SALE_QTY=s.SALE_QTY, UPDATED_AT=GETDATE()
            WHEN NOT MATCHED THEN INSERT (ST_CD,MAJCAT,WEEK_KEY,SALE_QTY) VALUES (s.ST_CD,s.MAJCAT,s.WEEK_KEY,s.SALE_QTY);`);
          success += r2.rowsAffected[0] ?? chunk.length;
        } catch (err) { errors.push(err.message); failed += chunk.length; }
        finally { pool.request().query(`DROP TABLE IF EXISTS [${sn}]`).catch(() => {}); }
      }
      const status = failed===0?'COMPLETED':success===0?'FAILED':'PARTIAL';
      await logUpload(pool,'OPT_PR_STORE_WEEK_SALE',job.fileName,records.length,success,failed,errors.slice(0,100).join('\n'),status);
      job.stage='done'; job.status='completed';
      job.result={ total:records.length, success, failed, stores: new Set(records.map(r=>r.stCd)).size, weeks: weekCols.length, status };
    } catch (err) { job.status='failed'; job.error=err.message; }
    setTimeout(() => optPrProgress.delete(jobId), 60*60*1000);
  });
}));

router.get('/opt-pr/store-week-sale', asyncHandler(async (req, res) => {
  const pool   = await getPool();
  await ensureOptPrStoreWeekSaleTable(pool);
  const page   = Math.max(1, parseInt(req.query.page  || '1'));
  const limit  = Math.min(100000, parseInt(req.query.limit || '50'));
  const offset = (page - 1) * limit;
  const like   = `%${(req.query.search || '').trim()}%`;
  const [countRes, dataRes] = await Promise.all([
    pool.request().input('like', sql.NVarChar, like)
      .query(`SELECT COUNT(*) AS total FROM dbo.OPT_PR_STORE_WEEK_SALE WHERE ST_CD LIKE @like OR MAJCAT LIKE @like`),
    pool.request().input('like', sql.NVarChar, like).input('offset', sql.Int, offset).input('limit', sql.Int, limit)
      .query(`SELECT ST_CD, MAJCAT, RNG_SEG, WEEK_KEY, SALE_QTY, UPDATED_AT FROM dbo.OPT_PR_STORE_WEEK_SALE
              WHERE ST_CD LIKE @like OR MAJCAT LIKE @like
              ORDER BY ST_CD, MAJCAT, WEEK_KEY
              OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY`),
  ]);
  res.json({ total: countRes.recordset[0].total, data: dataRes.recordset });
}));

// ═══════════════════════════════════════════════════════════════════
// OPT PR — ACC DENSITY (Store × MAJ_CAT optimal display qty)
// ═══════════════════════════════════════════════════════════════════
async function ensureOptPrAccDensityTable(pool) {
  await pool.request().query(`
    IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name='OPT_PR_ACC_DENSITY' AND schema_id=SCHEMA_ID('dbo'))
    CREATE TABLE dbo.OPT_PR_ACC_DENSITY (
      ST_CD      NVARCHAR(20)   NOT NULL,
      MAJ_CAT    NVARCHAR(100)  NOT NULL,
      ST_NM      NVARCHAR(200)  NULL,
      OPT_DISP_Q DECIMAL(18,2)  NULL,
      CREATED_AT DATETIME       DEFAULT GETDATE(),
      UPDATED_AT DATETIME       DEFAULT GETDATE(),
      CONSTRAINT PK_OPT_PR_ACC_DENSITY PRIMARY KEY (ST_CD, MAJ_CAT)
    )
  `);
}

router.get('/opt-pr/acc-density/progress/:jobId', (req, res) => {
  const job = optPrProgress.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  res.json(job);
});

// POST /api/upload/opt-pr/acc-density
// File: ST-CD | ST-NM | MAJ CAT | OPT-DISP-Q  (~252K rows → background job)
router.post('/opt-pr/acc-density', upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const jobId = `oprad_${Date.now()}`;
  const job = { stage: 'queued', fileName: req.file.originalname, totalRows: 0, totalRecords: 0, inserted: 0, status: 'running', result: null, error: null };
  optPrProgress.set(jobId, job);
  res.json({ jobId });

  setImmediate(async () => {
    try {
      const pool = await getPool();
      await ensureOptPrAccDensityTable(pool);
      const { rows } = await parseUploadedFile(req.file.path, { rawValues: true });
      fs.unlink(req.file.path, () => {});
      job.totalRows = rows.length; job.stage = 'processing';

      const agg = new Map(); const errors = [];
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        const stCd   = (r['ST-CD'] || r['ST CD'] || r['ST_CD'] || '').toString().trim();
        const majCat = (r['MAJ CAT'] || r['MAJ-CAT'] || r['MAJ_CAT'] || r['MAJCAT'] || '').toString().trim();
        if (!stCd || !majCat) { errors.push(`Row ${i+2}: ST-CD or MAJ CAT missing`); continue; }
        const stNm     = (r['ST-NM'] || r['ST NM'] || r['ST_NM'] || '').toString().trim() || null;
        const optDispQ = safeNum(r['OPT-DISP-Q'] || r['OPT DISP-Q'] || r['OPT_DISP_Q'] || r['OPT-DISP Q'] || r['OPT DISP Q'] || 0) || 0;
        agg.set(`${stCd}|${majCat}`, { ST_CD: stCd, MAJ_CAT: majCat, ST_NM: stNm, OPT_DISP_Q: optDispQ });
      }
      const records = [...agg.values()];
      job.totalRecords = records.length; job.stage = 'inserting';
      let success = 0, failed = 0;
      const CHUNK = 50000;
      for (let off = 0; off < records.length; off += CHUNK) {
        const chunk = records.slice(off, off + CHUNK);
        const sn = `##OPRAD_${Date.now()}`;
        const t = new sql.Table(sn); t.create = true;
        t.columns.add('ST_CD',      sql.NVarChar(20),  { nullable: false });
        t.columns.add('MAJ_CAT',    sql.NVarChar(100), { nullable: false });
        t.columns.add('ST_NM',      sql.NVarChar(200), { nullable: true  });
        t.columns.add('OPT_DISP_Q', sql.Decimal(18,2), { nullable: true  });
        for (const r of chunk) t.rows.add(r.ST_CD, r.MAJ_CAT, r.ST_NM, r.OPT_DISP_Q);
        try {
          await pool.request().bulk(t);
          const r2 = await pool.request().query(`
            MERGE dbo.OPT_PR_ACC_DENSITY AS tgt USING [${sn}] AS s ON tgt.ST_CD=s.ST_CD AND tgt.MAJ_CAT=s.MAJ_CAT
            WHEN MATCHED THEN UPDATE SET ST_NM=s.ST_NM, OPT_DISP_Q=s.OPT_DISP_Q, UPDATED_AT=GETDATE()
            WHEN NOT MATCHED THEN INSERT (ST_CD,MAJ_CAT,ST_NM,OPT_DISP_Q) VALUES (s.ST_CD,s.MAJ_CAT,s.ST_NM,s.OPT_DISP_Q);`);
          success += r2.rowsAffected[0] ?? chunk.length; job.inserted = success;
        } catch (err) { errors.push(err.message); failed += chunk.length; }
        finally { pool.request().query(`DROP TABLE IF EXISTS [${sn}]`).catch(() => {}); }
        await new Promise(r => setImmediate(r));
      }
      const status = failed===0?'COMPLETED':success===0?'FAILED':'PARTIAL';
      await logUpload(pool,'OPT_PR_ACC_DENSITY',job.fileName,records.length,success,failed,errors.slice(0,100).join('\n'),status);
      job.stage='done'; job.status='completed';
      job.result={ total:records.length, success, failed, errors:errors.slice(0,20), status };
    } catch (err) { job.status='failed'; job.error=err.message; }
    setTimeout(() => optPrProgress.delete(jobId), 60*60*1000);
  });
}));

// GET /api/upload/opt-pr/acc-density
router.get('/opt-pr/acc-density', asyncHandler(async (req, res) => {
  const pool   = await getPool();
  await ensureOptPrAccDensityTable(pool);
  const page   = Math.max(1, parseInt(req.query.page  || '1'));
  const limit  = Math.min(100000, parseInt(req.query.limit || '50'));
  const offset = (page - 1) * limit;
  const like   = `%${(req.query.search || '').trim()}%`;
  const [countRes, dataRes] = await Promise.all([
    pool.request().input('like', sql.NVarChar, like)
      .query(`SELECT COUNT(*) AS total FROM dbo.OPT_PR_ACC_DENSITY WHERE ST_CD LIKE @like OR MAJ_CAT LIKE @like OR ST_NM LIKE @like`),
    pool.request().input('like', sql.NVarChar, like).input('offset', sql.Int, offset).input('limit', sql.Int, limit)
      .query(`SELECT ST_CD, MAJ_CAT, ST_NM, OPT_DISP_Q, UPDATED_AT FROM dbo.OPT_PR_ACC_DENSITY
              WHERE ST_CD LIKE @like OR MAJ_CAT LIKE @like OR ST_NM LIKE @like
              ORDER BY ST_CD, MAJ_CAT
              OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY`),
  ]);
  res.json({ data: dataRes.recordset, total: countRes.recordset[0].total, page, limit });
}));

// ═══════════════════════════════════════════════════════════════════
// OPT PR — MAJ SEG PR (DC × MAJ_CAT × RNG_SEG × Month PR values)
// ═══════════════════════════════════════════════════════════════════
async function ensureOptPrMajSegPrTable(pool) {
  await pool.request().query(`
    IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name='OPT_PR_MAJ_SEG_PR' AND schema_id=SCHEMA_ID('dbo'))
    CREATE TABLE dbo.OPT_PR_MAJ_SEG_PR (
      DC_CD      NVARCHAR(20)   NOT NULL,
      MAJ_CAT    NVARCHAR(100)  NOT NULL,
      RNG_SEG    NVARCHAR(20)   NOT NULL,
      MONTH_YEAR NVARCHAR(10)   NOT NULL,
      MONTH_DATE DATE           NULL,
      PR_VALUE   DECIMAL(18,6)  NULL,
      CREATED_AT DATETIME       DEFAULT GETDATE(),
      UPDATED_AT DATETIME       DEFAULT GETDATE(),
      CONSTRAINT PK_OPT_PR_MAJ_SEG_PR PRIMARY KEY (DC_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR)
    )
  `);
}

router.get('/opt-pr/maj-seg-pr/progress/:jobId', (req, res) => {
  const job = optPrProgress.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  res.json(job);
});

// POST /api/upload/opt-pr/maj-seg-pr
// File: DC | MAJ-CAT | RNG_SEG | [12 monthly cols as excel-serial date headers]
router.post('/opt-pr/maj-seg-pr', upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const jobId = `oprmsp_${Date.now()}`;
  const job = { stage: 'queued', fileName: req.file.originalname, totalRows: 0, totalRecords: 0, inserted: 0, status: 'running', result: null, error: null };
  optPrProgress.set(jobId, job);
  res.json({ jobId });

  setImmediate(async () => {
    try {
      const pool = await getPool();
      await ensureOptPrMajSegPrTable(pool);
      const { rows } = await parseUploadedFile(req.file.path, { rawValues: true });
      fs.unlink(req.file.path, () => {});
      job.totalRows = rows.length; job.stage = 'processing';

      const NON_MONTH = new Set(['dc','grt cd','grt_cd','maj cat','maj-cat','maj_cat','majcat','rng_seg','rng-seg','rng seg']);
      const sampleRow = rows[0] || {};
      const monthCols = Object.keys(sampleRow).filter(k => {
        if (NON_MONTH.has(k.toLowerCase().trim())) return false;
        const n = parseFloat(k);
        return !isNaN(n) && n > 40000;
      });

      const agg = new Map(); const errors = [];
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        const dcCd   = (r['DC'] || r['GRT CD'] || r['DC_CD'] || r['DC CD'] || '').toString().trim();
        const majCat = (r['MAJ-CAT'] || r['MAJ CAT'] || r['MAJ_CAT'] || r['MAJCAT'] || '').toString().trim();
        const rngSeg = (r['RNG_SEG'] || r['RNG-SEG'] || r['RNG SEG'] || '').toString().trim();
        if (!dcCd || !majCat) { errors.push(`Row ${i+2}: DC or MAJ-CAT missing`); continue; }
        for (const col of monthCols) {
          const my = excelSerialToMonthYear(parseFloat(col));
          if (!my) continue;
          const md  = parseMonthDate(my);
          const key = `${dcCd}|${majCat}|${rngSeg}|${my}`;
          if (!agg.has(key)) agg.set(key, { DC_CD: dcCd, MAJ_CAT: majCat, RNG_SEG: rngSeg, MONTH_YEAR: my, MONTH_DATE: md||null, PR_VALUE: null });
          const v = safeNum(r[col]);
          if (v !== null) agg.get(key).PR_VALUE = v;
        }
      }
      const records = [...agg.values()];
      job.totalRecords = records.length; job.stage = 'inserting';
      let success = 0, failed = 0;
      const CHUNK = 50000;
      for (let off = 0; off < records.length; off += CHUNK) {
        const chunk = records.slice(off, off + CHUNK);
        const sn = `##OPRMSP_${Date.now()}`;
        const t = new sql.Table(sn); t.create = true;
        t.columns.add('DC_CD',      sql.NVarChar(20),  { nullable: false });
        t.columns.add('MAJ_CAT',    sql.NVarChar(100), { nullable: false });
        t.columns.add('RNG_SEG',    sql.NVarChar(20),  { nullable: false });
        t.columns.add('MONTH_YEAR', sql.NVarChar(10),  { nullable: false });
        t.columns.add('MONTH_DATE', sql.Date,           { nullable: true  });
        t.columns.add('PR_VALUE',   sql.Decimal(18,6), { nullable: true  });
        for (const r of chunk) t.rows.add(r.DC_CD, r.MAJ_CAT, r.RNG_SEG, r.MONTH_YEAR, r.MONTH_DATE, r.PR_VALUE);
        try {
          await pool.request().bulk(t);
          const r2 = await pool.request().query(`
            MERGE dbo.OPT_PR_MAJ_SEG_PR AS tgt USING [${sn}] AS s
              ON tgt.DC_CD=s.DC_CD AND tgt.MAJ_CAT=s.MAJ_CAT AND tgt.RNG_SEG=s.RNG_SEG AND tgt.MONTH_YEAR=s.MONTH_YEAR
            WHEN MATCHED THEN UPDATE SET PR_VALUE=s.PR_VALUE, MONTH_DATE=s.MONTH_DATE, UPDATED_AT=GETDATE()
            WHEN NOT MATCHED THEN INSERT (DC_CD,MAJ_CAT,RNG_SEG,MONTH_YEAR,MONTH_DATE,PR_VALUE)
              VALUES (s.DC_CD,s.MAJ_CAT,s.RNG_SEG,s.MONTH_YEAR,s.MONTH_DATE,s.PR_VALUE);`);
          success += r2.rowsAffected[0] ?? chunk.length; job.inserted = success;
        } catch (err) { errors.push(err.message); failed += chunk.length; }
        finally { pool.request().query(`DROP TABLE IF EXISTS [${sn}]`).catch(() => {}); }
      }
      const status = failed===0?'COMPLETED':success===0?'FAILED':'PARTIAL';
      await logUpload(pool,'OPT_PR_MAJ_SEG_PR',job.fileName,records.length,success,failed,errors.slice(0,100).join('\n'),status);
      job.stage='done'; job.status='completed';
      job.result={ total:records.length, success, failed, errors:errors.slice(0,20), status };
    } catch (err) { job.status='failed'; job.error=err.message; }
    setTimeout(() => optPrProgress.delete(jobId), 60*60*1000);
  });
}));

// GET /api/upload/opt-pr/maj-seg-pr
router.get('/opt-pr/maj-seg-pr', asyncHandler(async (req, res) => {
  const pool   = await getPool();
  await ensureOptPrMajSegPrTable(pool);
  const page   = Math.max(1, parseInt(req.query.page  || '1'));
  const limit  = Math.min(100000, parseInt(req.query.limit || '50'));
  const offset = (page - 1) * limit;
  const like   = `%${(req.query.search || '').trim()}%`;
  const [countRes, dataRes] = await Promise.all([
    pool.request().input('like', sql.NVarChar, like)
      .query(`SELECT COUNT(*) AS total FROM dbo.OPT_PR_MAJ_SEG_PR WHERE DC_CD LIKE @like OR MAJ_CAT LIKE @like`),
    pool.request().input('like', sql.NVarChar, like).input('offset', sql.Int, offset).input('limit', sql.Int, limit)
      .query(`SELECT DC_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR, MONTH_DATE, PR_VALUE, UPDATED_AT
              FROM dbo.OPT_PR_MAJ_SEG_PR
              WHERE DC_CD LIKE @like OR MAJ_CAT LIKE @like
              ORDER BY DC_CD, MAJ_CAT, RNG_SEG, MONTH_YEAR
              OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY`),
  ]);
  res.json({ data: dataRes.recordset, total: countRes.recordset[0].total, page, limit });
}));

// ══════════════════════════════════════════════════════════════
// PLANOGRAM UPLOAD ROUTES
// Each table is a full-replace (TRUNCATE + INSERT) staging table.
// POST = upload Excel/CSV  |  GET = paginated view
// ══════════════════════════════════════════════════════════════

// ── PLG_NM_UPLOAD ─────────────────────────────────────────────
// Columns mirror planogram_planogram_master_new (Excel header names = DB column names)
router.post('/planogram/nm-upload', upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const pool = await getPool();
  const { rows } = await parseUploadedFile(req.file.path);
  const records = [], errors = [];
  const STR  = (r, ...keys) => { for (const k of keys) { const v = r[k]; if (v != null && v !== '') return String(v).trim(); } return ''; };
  const NUM  = (r, ...keys) => { for (const k of keys) { const v = r[k]; if (v != null && v !== '') { const n = parseFloat(v); if (!isNaN(n)) return n; } } return null; };
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const combo = STR(r, 'COMBINATION');
    if (!combo) { errors.push(`Row ${i + 2}: COMBINATION is required`); continue; }
    records.push({
      STATUS: STR(r,'STATUS'), SEG: STR(r,'SEG'), DIV: STR(r,'DIV'), SUB_DIV: STR(r,'SUB_DIV'),
      MJ: STR(r,'MJ'), COMBINATION: combo, SSN: STR(r,'SSN'), MJ_STAT: STR(r,'MJ_STAT'),
      DISP_TYPE: STR(r,'DISP_TYPE'), HANGING_TYPE_UPPER_LAYER: STR(r,'HANGING_TYPE_UPPER_LAYER'),
      HANGING_TYPE_LOWER_LAYER: STR(r,'HANGING_TYPE_LOWER_LAYER'), DPN: STR(r,'DPN'),
      ACCESSORIES_DENSITY_NORMAL_I_ROD:          NUM(r,'ACCESSORIES_DENSITY_NORMAL_I_ROD'),
      ACCESSORIES_DENSITY_NORMAL_BOOKFOLD_I_ROD: NUM(r,'ACCESSORIES_DENSITY_NORMAL_BOOKFOLD_I_ROD'),
      ACCESSORIES_DENSITY_MAXI_ROD:              NUM(r,'ACCESSORIES_DENSITY_MAXI_ROD'),
      ACCESSORIES_DENSITY_MAXI_BOOKFOLD_I_ROD:   NUM(r,'ACCESSORIES_DENSITY_MAXI_BOOKFOLD_I_ROD'),
      ACCESSORIES_DENSITY_PIN_P_ROD:             NUM(r,'ACCESSORIES_DENSITY_PIN_P_ROD'),
      ACCESSORIES_DENSITY_SHELF_FACEING:         NUM(r,'ACCESSORIES_DENSITY_SHELF_FACEING'),
      ACCESSORIES_DENSITY_SHELF_STACKING:        NUM(r,'ACCESSORIES_DENSITY_SHELF_STACKING'),
      ACCESSORIES_DENSITY_PER_SELF:              NUM(r,'ACCESSORIES_DENSITY_PER_SELF'),
      I_ROD_PER_FACING:                          NUM(r,'I_ROD_PER_FACING'),
      ACCESSORIES_DENSITY_FACING_PER_STAND:      NUM(r,'ACCESSORIES_DENSITY_FACING_PER_STAND'),
      ACCESSORIES_DENSITY_STACKING_PER_STAND:    NUM(r,'ACCESSORIES_DENSITY_STACKING_PER_STAND'),
      ACCESSORIES_DENSITY_DENSITY_PER_STAND:     NUM(r,'ACCESSORIES_DENSITY_DENSITY_PER_STAND'),
      NO_OF_STAND_PER_LAYER:   NUM(r,'NO_OF_STAND_PER_LAYER','NO._OF_STAND_PER_LAYER'),
      DENSITY_PER_LAYER_NORMAL:NUM(r,'DENSITY_PER_LAYER_NORMAL'),
      DENSITY_PER_LAYER_MAXI:  NUM(r,'DENSITY_PER_LAYER_MAXI'),
      PIN_DENSITY_PER_LAYER_FACING: NUM(r,'PIN_DENSITY_PER_LAYER_FACING'),
      PINS_14I_DENSITY_HANNING:     NUM(r,'PINS_14I_DENSITY_HANNING'),
      IMPULSE_LAYERS:         NUM(r,'IMPULSE_LAYERS'),
      IMPULSE_FACING:         NUM(r,'IMPULSE_FACING'),
      IMPULSE_STACKING:       NUM(r,'IMPULSE_STACKING'),
      IMPILSE_DENSITY_PER_LAYER: NUM(r,'IMPILSE_DENSITY_PER_LAYER'),
      TTL_IMPULSE_DENSITY:    NUM(r,'TTL_IMPULSE_DENSITY'),
      FT7_FIX_NO_OF_LAYER:            NUM(r,'FT7_FIX_NO_OF_LAYER','7FT_FIX_NO_OF_LAYER'),
      FT7_FIX_NO_OF_NORMAL_I_ROD:     NUM(r,'FT7_FIX_NO_OF_NORMAL_I_ROD','7FT_FIX_NO_OF_NORMAL_I_ROD'),
      FT7_FIX_NO_OF_BOOKFOLD_I_ROD:   NUM(r,'FT7_FIX_NO_OF_BOOKFOLD_I_ROD','7FT_FIX_NO_OF_BOOKFOLD_I_ROD'),
      FT7_FIX_NO_OF_P_ROD:            NUM(r,'FT7_FIX_NO_OF_P_ROD','7FT_FIX_NO_OF_P_ROD'),
      FT7_FIX_NO_OF_SHELF:            NUM(r,'FT7_FIX_NO_OF_SHELF','7FT_FIX_NO_OF_SHELF'),
      FT7_NO_OF_HORIZONTAL_BAR:       NUM(r,'FT7_NO_OF_HORIZONTAL_BAR'),
      FT7_NO_OF_STAND_PER_SHELF:      NUM(r,'FT7_NO_OF_STAND_PER_SHELF'),
      FINAL_7FT_NORMAL_DENSITY:       NUM(r,'FINAL_7FT_NORMAL_DENSITY'),
      FINAL_7FT_MAXI_DENSITY:         NUM(r,'FINAL_7FT_MAXI_DENSITY'),
      BOOKFOLD_HANGER_STATUS:     STR(r,'BOOKFOLD_HANGER_STATUS'),
      BOOKFOLD_HANGER_ARTICLE_NO: STR(r,'BOOKFOLD_HANGER_ARTICLE_NO'),
      BOOKFOLD_HANGER_NM:         STR(r,'BOOKFOLD_HANGER_NM'),
      BOOKFOLD_LAYER:             NUM(r,'BOOKFOLD_LAYER'),
      UPPER_LAYER_HANGER_ARTICLE_NO: STR(r,'UPPER_LAYER_HANGER_ARTICLE_NO'),
      UPPER_LAYER_HANGER_NM:         STR(r,'UPPER_LAYER_HANGER_NM'),
      LOWER_LAYER_HANGER_ARTICLE_NO: STR(r,'LOWER_LAYER_HANGER_ARTICLE_NO'),
      LOWER_LAYER_HANGER_NM:         STR(r,'LOWER_LAYER_HANGER_NM'),
      SET_HANGER_ARTICLE_NO:   STR(r,'SET_HANGER_ARTICLE_NO'),
      SET_HANGER_NM:           STR(r,'SET_HANGER_NM'),
      SET_HANGER_ARTICLE_NO_1: STR(r,'SET_HANGER_ARTICLE_NO_1'),
      SET_HANGER_NM_1:         STR(r,'SET_HANGER_NM_1'),
      FIX_BREAKUP_7FT:     NUM(r,'FIX_BREAKUP_7FT'),
      FIX_BREAKUP_IMPULSE: NUM(r,'FIX_BREAKUP_IMPULSE'),
      FIX_BREAKUP_TW:      NUM(r,'FIX_BREAKUP_TW'),
      FIX_BREAKUP_PILLAR:  NUM(r,'FIX_BREAKUP_PILLAR'),
    });
  }
  let success = 0, failed = errors.length;
  if (records.length > 0) {
    const batchId = randomUUID();
    const r2 = await pool.request()
      .input('json', sql.NVarChar(sql.MAX), JSON.stringify(records))
      .input('batchId', sql.NVarChar(36), batchId)
      .input('fileName', sql.NVarChar(500), req.file.originalname)
      .query(`INSERT INTO dbo.PLG_NM_UPLOAD (
        UPLOAD_BATCH_ID,FILE_NAME,
        STATUS,SEG,DIV,SUB_DIV,MJ,COMBINATION,SSN,MJ_STAT,DISP_TYPE,
        HANGING_TYPE_UPPER_LAYER,HANGING_TYPE_LOWER_LAYER,DPN,
        ACCESSORIES_DENSITY_NORMAL_I_ROD,ACCESSORIES_DENSITY_NORMAL_BOOKFOLD_I_ROD,
        ACCESSORIES_DENSITY_MAXI_ROD,ACCESSORIES_DENSITY_MAXI_BOOKFOLD_I_ROD,
        ACCESSORIES_DENSITY_PIN_P_ROD,ACCESSORIES_DENSITY_SHELF_FACEING,
        ACCESSORIES_DENSITY_SHELF_STACKING,ACCESSORIES_DENSITY_PER_SELF,
        I_ROD_PER_FACING,ACCESSORIES_DENSITY_FACING_PER_STAND,
        ACCESSORIES_DENSITY_STACKING_PER_STAND,ACCESSORIES_DENSITY_DENSITY_PER_STAND,
        NO_OF_STAND_PER_LAYER,DENSITY_PER_LAYER_NORMAL,DENSITY_PER_LAYER_MAXI,
        PIN_DENSITY_PER_LAYER_FACING,PINS_14I_DENSITY_HANNING,
        IMPULSE_LAYERS,IMPULSE_FACING,IMPULSE_STACKING,IMPILSE_DENSITY_PER_LAYER,TTL_IMPULSE_DENSITY,
        FT7_FIX_NO_OF_LAYER,FT7_FIX_NO_OF_NORMAL_I_ROD,FT7_FIX_NO_OF_BOOKFOLD_I_ROD,
        FT7_FIX_NO_OF_P_ROD,FT7_FIX_NO_OF_SHELF,FT7_NO_OF_HORIZONTAL_BAR,FT7_NO_OF_STAND_PER_SHELF,
        FINAL_7FT_NORMAL_DENSITY,FINAL_7FT_MAXI_DENSITY,
        BOOKFOLD_HANGER_STATUS,BOOKFOLD_HANGER_ARTICLE_NO,BOOKFOLD_HANGER_NM,BOOKFOLD_LAYER,
        UPPER_LAYER_HANGER_ARTICLE_NO,UPPER_LAYER_HANGER_NM,
        LOWER_LAYER_HANGER_ARTICLE_NO,LOWER_LAYER_HANGER_NM,
        SET_HANGER_ARTICLE_NO,SET_HANGER_NM,SET_HANGER_ARTICLE_NO_1,SET_HANGER_NM_1,
        FIX_BREAKUP_7FT,FIX_BREAKUP_IMPULSE,FIX_BREAKUP_TW,FIX_BREAKUP_PILLAR
      )
      SELECT @batchId,@fileName,STATUS,SEG,DIV,SUB_DIV,MJ,COMBINATION,SSN,MJ_STAT,DISP_TYPE,
        HANGING_TYPE_UPPER_LAYER,HANGING_TYPE_LOWER_LAYER,DPN,
        TRY_CAST(ACCESSORIES_DENSITY_NORMAL_I_ROD AS FLOAT),TRY_CAST(ACCESSORIES_DENSITY_NORMAL_BOOKFOLD_I_ROD AS FLOAT),
        TRY_CAST(ACCESSORIES_DENSITY_MAXI_ROD AS FLOAT),TRY_CAST(ACCESSORIES_DENSITY_MAXI_BOOKFOLD_I_ROD AS FLOAT),
        TRY_CAST(ACCESSORIES_DENSITY_PIN_P_ROD AS FLOAT),TRY_CAST(ACCESSORIES_DENSITY_SHELF_FACEING AS FLOAT),
        TRY_CAST(ACCESSORIES_DENSITY_SHELF_STACKING AS FLOAT),TRY_CAST(ACCESSORIES_DENSITY_PER_SELF AS FLOAT),
        TRY_CAST(I_ROD_PER_FACING AS FLOAT),TRY_CAST(ACCESSORIES_DENSITY_FACING_PER_STAND AS FLOAT),
        TRY_CAST(ACCESSORIES_DENSITY_STACKING_PER_STAND AS FLOAT),TRY_CAST(ACCESSORIES_DENSITY_DENSITY_PER_STAND AS FLOAT),
        NO_OF_STAND_PER_LAYER,TRY_CAST(DENSITY_PER_LAYER_NORMAL AS FLOAT),
        TRY_CAST(DENSITY_PER_LAYER_MAXI AS FLOAT),TRY_CAST(PIN_DENSITY_PER_LAYER_FACING AS FLOAT),
        TRY_CAST(PINS_14I_DENSITY_HANNING AS FLOAT),
        TRY_CAST(IMPULSE_LAYERS AS FLOAT),TRY_CAST(IMPULSE_FACING AS FLOAT),
        TRY_CAST(IMPULSE_STACKING AS FLOAT),TRY_CAST(IMPILSE_DENSITY_PER_LAYER AS FLOAT),
        TRY_CAST(TTL_IMPULSE_DENSITY AS FLOAT),
        TRY_CAST(FT7_FIX_NO_OF_LAYER AS FLOAT),TRY_CAST(FT7_FIX_NO_OF_NORMAL_I_ROD AS FLOAT),
        TRY_CAST(FT7_FIX_NO_OF_BOOKFOLD_I_ROD AS FLOAT),TRY_CAST(FT7_FIX_NO_OF_P_ROD AS FLOAT),
        TRY_CAST(FT7_FIX_NO_OF_SHELF AS FLOAT),TRY_CAST(FT7_NO_OF_HORIZONTAL_BAR AS FLOAT),
        TRY_CAST(FT7_NO_OF_STAND_PER_SHELF AS FLOAT),
        TRY_CAST(FINAL_7FT_NORMAL_DENSITY AS FLOAT),TRY_CAST(FINAL_7FT_MAXI_DENSITY AS FLOAT),
        BOOKFOLD_HANGER_STATUS,TRY_CAST(BOOKFOLD_HANGER_ARTICLE_NO AS FLOAT),BOOKFOLD_HANGER_NM,
        TRY_CAST(BOOKFOLD_LAYER AS FLOAT),
        TRY_CAST(UPPER_LAYER_HANGER_ARTICLE_NO AS FLOAT),UPPER_LAYER_HANGER_NM,
        TRY_CAST(LOWER_LAYER_HANGER_ARTICLE_NO AS FLOAT),LOWER_LAYER_HANGER_NM,
        TRY_CAST(SET_HANGER_ARTICLE_NO AS FLOAT),SET_HANGER_NM,TRY_CAST(SET_HANGER_ARTICLE_NO_1 AS FLOAT),SET_HANGER_NM_1,
        TRY_CAST(FIX_BREAKUP_7FT AS FLOAT),TRY_CAST(FIX_BREAKUP_IMPULSE AS FLOAT),
        TRY_CAST(FIX_BREAKUP_TW AS FLOAT),TRY_CAST(FIX_BREAKUP_PILLAR AS FLOAT)
      FROM OPENJSON(@json) WITH (
        STATUS NVARCHAR(50) '$.STATUS', SEG NVARCHAR(50) '$.SEG', DIV NVARCHAR(50) '$.DIV',
        SUB_DIV NVARCHAR(50) '$.SUB_DIV', MJ NVARCHAR(200) '$.MJ', COMBINATION NVARCHAR(300) '$.COMBINATION',
        SSN NVARCHAR(20) '$.SSN', MJ_STAT NVARCHAR(50) '$.MJ_STAT', DISP_TYPE NVARCHAR(100) '$.DISP_TYPE',
        HANGING_TYPE_UPPER_LAYER NVARCHAR(100) '$.HANGING_TYPE_UPPER_LAYER',
        HANGING_TYPE_LOWER_LAYER NVARCHAR(100) '$.HANGING_TYPE_LOWER_LAYER', DPN NVARCHAR(100) '$.DPN',
        ACCESSORIES_DENSITY_NORMAL_I_ROD NVARCHAR(30) '$.ACCESSORIES_DENSITY_NORMAL_I_ROD',
        ACCESSORIES_DENSITY_NORMAL_BOOKFOLD_I_ROD NVARCHAR(30) '$.ACCESSORIES_DENSITY_NORMAL_BOOKFOLD_I_ROD',
        ACCESSORIES_DENSITY_MAXI_ROD NVARCHAR(30) '$.ACCESSORIES_DENSITY_MAXI_ROD',
        ACCESSORIES_DENSITY_MAXI_BOOKFOLD_I_ROD NVARCHAR(30) '$.ACCESSORIES_DENSITY_MAXI_BOOKFOLD_I_ROD',
        ACCESSORIES_DENSITY_PIN_P_ROD NVARCHAR(30) '$.ACCESSORIES_DENSITY_PIN_P_ROD',
        ACCESSORIES_DENSITY_SHELF_FACEING NVARCHAR(30) '$.ACCESSORIES_DENSITY_SHELF_FACEING',
        ACCESSORIES_DENSITY_SHELF_STACKING NVARCHAR(30) '$.ACCESSORIES_DENSITY_SHELF_STACKING',
        ACCESSORIES_DENSITY_PER_SELF NVARCHAR(30) '$.ACCESSORIES_DENSITY_PER_SELF',
        I_ROD_PER_FACING NVARCHAR(30) '$.I_ROD_PER_FACING',
        ACCESSORIES_DENSITY_FACING_PER_STAND NVARCHAR(30) '$.ACCESSORIES_DENSITY_FACING_PER_STAND',
        ACCESSORIES_DENSITY_STACKING_PER_STAND NVARCHAR(30) '$.ACCESSORIES_DENSITY_STACKING_PER_STAND',
        ACCESSORIES_DENSITY_DENSITY_PER_STAND NVARCHAR(30) '$.ACCESSORIES_DENSITY_DENSITY_PER_STAND',
        NO_OF_STAND_PER_LAYER NVARCHAR(30) '$.NO_OF_STAND_PER_LAYER',
        DENSITY_PER_LAYER_NORMAL NVARCHAR(30) '$.DENSITY_PER_LAYER_NORMAL',
        DENSITY_PER_LAYER_MAXI NVARCHAR(30) '$.DENSITY_PER_LAYER_MAXI',
        PIN_DENSITY_PER_LAYER_FACING NVARCHAR(30) '$.PIN_DENSITY_PER_LAYER_FACING',
        PINS_14I_DENSITY_HANNING NVARCHAR(30) '$.PINS_14I_DENSITY_HANNING',
        IMPULSE_LAYERS NVARCHAR(30) '$.IMPULSE_LAYERS', IMPULSE_FACING NVARCHAR(30) '$.IMPULSE_FACING',
        IMPULSE_STACKING NVARCHAR(30) '$.IMPULSE_STACKING',
        IMPILSE_DENSITY_PER_LAYER NVARCHAR(30) '$.IMPILSE_DENSITY_PER_LAYER',
        TTL_IMPULSE_DENSITY NVARCHAR(30) '$.TTL_IMPULSE_DENSITY',
        FT7_FIX_NO_OF_LAYER NVARCHAR(30) '$.FT7_FIX_NO_OF_LAYER',
        FT7_FIX_NO_OF_NORMAL_I_ROD NVARCHAR(30) '$.FT7_FIX_NO_OF_NORMAL_I_ROD',
        FT7_FIX_NO_OF_BOOKFOLD_I_ROD NVARCHAR(30) '$.FT7_FIX_NO_OF_BOOKFOLD_I_ROD',
        FT7_FIX_NO_OF_P_ROD NVARCHAR(30) '$.FT7_FIX_NO_OF_P_ROD',
        FT7_FIX_NO_OF_SHELF NVARCHAR(30) '$.FT7_FIX_NO_OF_SHELF',
        FT7_NO_OF_HORIZONTAL_BAR NVARCHAR(30) '$.FT7_NO_OF_HORIZONTAL_BAR',
        FT7_NO_OF_STAND_PER_SHELF NVARCHAR(30) '$.FT7_NO_OF_STAND_PER_SHELF',
        FINAL_7FT_NORMAL_DENSITY NVARCHAR(30) '$.FINAL_7FT_NORMAL_DENSITY',
        FINAL_7FT_MAXI_DENSITY NVARCHAR(30) '$.FINAL_7FT_MAXI_DENSITY',
        BOOKFOLD_HANGER_STATUS NVARCHAR(50) '$.BOOKFOLD_HANGER_STATUS',
        BOOKFOLD_HANGER_ARTICLE_NO NVARCHAR(100) '$.BOOKFOLD_HANGER_ARTICLE_NO',
        BOOKFOLD_HANGER_NM NVARCHAR(200) '$.BOOKFOLD_HANGER_NM',
        BOOKFOLD_LAYER NVARCHAR(30) '$.BOOKFOLD_LAYER',
        UPPER_LAYER_HANGER_ARTICLE_NO NVARCHAR(100) '$.UPPER_LAYER_HANGER_ARTICLE_NO',
        UPPER_LAYER_HANGER_NM NVARCHAR(200) '$.UPPER_LAYER_HANGER_NM',
        LOWER_LAYER_HANGER_ARTICLE_NO NVARCHAR(100) '$.LOWER_LAYER_HANGER_ARTICLE_NO',
        LOWER_LAYER_HANGER_NM NVARCHAR(200) '$.LOWER_LAYER_HANGER_NM',
        SET_HANGER_ARTICLE_NO NVARCHAR(100) '$.SET_HANGER_ARTICLE_NO',
        SET_HANGER_NM NVARCHAR(200) '$.SET_HANGER_NM',
        SET_HANGER_ARTICLE_NO_1 NVARCHAR(100) '$.SET_HANGER_ARTICLE_NO_1',
        SET_HANGER_NM_1 NVARCHAR(200) '$.SET_HANGER_NM_1',
        FIX_BREAKUP_7FT NVARCHAR(30) '$.FIX_BREAKUP_7FT',
        FIX_BREAKUP_IMPULSE NVARCHAR(30) '$.FIX_BREAKUP_IMPULSE',
        FIX_BREAKUP_TW NVARCHAR(30) '$.FIX_BREAKUP_TW',
        FIX_BREAKUP_PILLAR NVARCHAR(30) '$.FIX_BREAKUP_PILLAR'
      )`);
    success = (r2.rowsAffected || [0]).reduce((a, b) => a + b, 0);
  }
  fs.unlink(req.file.path, () => {});
  const status = failed === 0 ? 'COMPLETED' : success === 0 ? 'FAILED' : 'PARTIAL';
  res.json({ total: rows.length, success, failed, errors: errors.slice(0, 20), status });
}));

router.get('/planogram/nm-upload', asyncHandler(async (req, res) => {
  const pool   = await getPool();
  const page   = Math.max(1, parseInt(req.query.page  || '1',   10));
  const limit  = Math.min(100000, parseInt(req.query.limit || '100', 10));
  const offset = (page - 1) * limit;
  const like   = `%${req.query.search || ''}%`;
  const [cnt, dat] = await Promise.all([
    pool.request().input('like', sql.NVarChar, like)
      .query(`SELECT COUNT(*) AS total FROM dbo.PLG_NM_UPLOAD
              WHERE COMBINATION LIKE @like OR STATUS LIKE @like OR SEG LIKE @like`),
    pool.request().input('like', sql.NVarChar, like)
      .input('offset', sql.Int, offset).input('limit', sql.Int, limit)
      .query(`SELECT STATUS,SEG,DIV,SUB_DIV,MJ,COMBINATION,SSN,MJ_STAT,DISP_TYPE,
                     HANGING_TYPE_UPPER_LAYER,HANGING_TYPE_LOWER_LAYER,
                     FIX_BREAKUP_7FT,FIX_BREAKUP_IMPULSE,FIX_BREAKUP_TW,FIX_BREAKUP_PILLAR
              FROM dbo.PLG_NM_UPLOAD
              WHERE COMBINATION LIKE @like OR STATUS LIKE @like OR SEG LIKE @like
              ORDER BY SEG,DIV,COMBINATION OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY`),
  ]);
  res.json({ data: dat.recordset, total: cnt.recordset[0].total, page, limit });
}));

// ── PLG_ST_BOM_UPLOAD ──────────────────────────────────────────
router.post('/planogram/st-bom-upload', upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const pool = await getPool();
  const { rows } = await parseUploadedFile(req.file.path);
  const records = [], errors = [];
  const STR = (r, ...keys) => { for (const k of keys) { const v = r[k]; if (v != null && v !== '') return String(v).trim(); } return ''; };
  const NUM = (r, ...keys) => { for (const k of keys) { const v = r[k]; if (v != null && v !== '') { const n = parseFloat(v); if (!isNaN(n)) return n; } } return null; };
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const stCd  = STR(r, 'ST_CD', 'ST CD');
    const combo = STR(r, 'COMBINATION');
    if (!stCd)  { errors.push(`Row ${i + 2}: ST_CD is required`); continue; }
    if (!combo) { errors.push(`Row ${i + 2}: COMBINATION is required`); continue; }
    records.push({
      ST_CD: stCd, ST: STR(r,'ST'), BOOKFOLD_STORE_STATUS: STR(r,'BOOKFOLD_STORE_STATUS'),
      STATUS: STR(r,'STATUS'), SEG: STR(r,'SEG'), DIV: STR(r,'DIV'), SUB_DIV: STR(r,'SUB_DIV'),
      MAJ_CAT: STR(r,'MAJ_CAT'), COMBINATION: combo, SSN: STR(r,'SSN'),
      DISP_STATUS: STR(r,'DISP_STATUS'), BOOKFOLD_STATUS: STR(r,'BOOKFOLD_STATUS'), FL: STR(r,'FL'),
      BGT_FIX: NUM(r,'BGT_FIX','BGT FIX'), BGT_FIX_PCT: NUM(r,'BGT_FIX_PCT','BGT FIX PCT'),
    });
  }
  let success = 0, failed = errors.length;
  if (records.length > 0) {
    const batchId = randomUUID();
    const r2 = await pool.request()
      .input('json', sql.NVarChar(sql.MAX), JSON.stringify(records))
      .input('batchId', sql.NVarChar(36), batchId)
      .input('fileName', sql.NVarChar(500), req.file.originalname)
      .query(`INSERT INTO dbo.PLG_ST_BOM_UPLOAD
                (UPLOAD_BATCH_ID,FILE_NAME,ST_CD,ST,BOOKFOLD_STORE_STATUS,STATUS,SEG,DIV,SUB_DIV,MAJ_CAT,
                 COMBINATION,SSN,DISP_STATUS,BOOKFOLD_STATUS,FL,BGT_FIX,BGT_FIX_PCT)
              SELECT @batchId,@fileName,ST_CD,ST,BOOKFOLD_STORE_STATUS,STATUS,SEG,DIV,SUB_DIV,MAJ_CAT,
                COMBINATION,SSN,DISP_STATUS,BOOKFOLD_STATUS,FL,
                TRY_CAST(BGT_FIX AS DECIMAL(18,4)),TRY_CAST(BGT_FIX_PCT AS DECIMAL(18,4))
              FROM OPENJSON(@json) WITH (
                ST_CD NVARCHAR(20) '$.ST_CD', ST NVARCHAR(200) '$.ST',
                BOOKFOLD_STORE_STATUS NVARCHAR(50) '$.BOOKFOLD_STORE_STATUS',
                STATUS NVARCHAR(50) '$.STATUS', SEG NVARCHAR(50) '$.SEG',
                DIV NVARCHAR(50) '$.DIV', SUB_DIV NVARCHAR(50) '$.SUB_DIV',
                MAJ_CAT NVARCHAR(200) '$.MAJ_CAT', COMBINATION NVARCHAR(300) '$.COMBINATION',
                SSN NVARCHAR(20) '$.SSN', DISP_STATUS NVARCHAR(100) '$.DISP_STATUS',
                BOOKFOLD_STATUS NVARCHAR(50) '$.BOOKFOLD_STATUS', FL NVARCHAR(20) '$.FL',
                BGT_FIX NVARCHAR(30) '$.BGT_FIX', BGT_FIX_PCT NVARCHAR(30) '$.BGT_FIX_PCT'
              )`);
    success = (r2.rowsAffected || [0]).reduce((a, b) => a + b, 0);
    // Phase 2 auto-enrich: fill ST, STATUS, SEG, DIV, SUB_DIV, MAJ_CAT, SSN from ST_MASTER + PLG_NM_UPLOAD
    await pool.request().input('batchId2', sql.NVarChar(36), batchId).query(`
      UPDATE U SET
        U.ST      = COALESCE(NULLIF(U.ST,''),      SM.ST_NM),
        U.STATUS  = COALESCE(NULLIF(U.STATUS,''),  SM.STATUS),
        U.SEG     = COALESCE(NULLIF(U.SEG,''),     NM.SEG),
        U.DIV     = COALESCE(NULLIF(U.DIV,''),     NM.DIV),
        U.SUB_DIV = COALESCE(NULLIF(U.SUB_DIV,''), NM.SUB_DIV),
        U.MAJ_CAT = COALESCE(NULLIF(U.MAJ_CAT,''), NM.MJ),
        U.SSN     = COALESCE(NULLIF(U.SSN,''),     NM.SSN)
      FROM dbo.PLG_ST_BOM_UPLOAD U
      LEFT JOIN dbo.ST_MASTER SM ON U.ST_CD = SM.ST_CD
      LEFT JOIN dbo.PLG_NM_UPLOAD NM ON U.COMBINATION = NM.COMBINATION
      WHERE U.UPLOAD_BATCH_ID = @batchId2
    `);
  }
  fs.unlink(req.file.path, () => {});
  const status = failed === 0 ? 'COMPLETED' : success === 0 ? 'FAILED' : 'PARTIAL';
  res.json({ total: rows.length, success, failed, errors: errors.slice(0, 20), status });
}));

router.get('/planogram/st-bom-upload', asyncHandler(async (req, res) => {
  const pool   = await getPool();
  const page   = Math.max(1, parseInt(req.query.page  || '1',   10));
  const limit  = Math.min(100000, parseInt(req.query.limit || '100', 10));
  const offset = (page - 1) * limit;
  const like   = `%${req.query.search || ''}%`;
  const [cnt, dat] = await Promise.all([
    pool.request().input('like', sql.NVarChar, like)
      .query(`SELECT COUNT(*) AS total FROM dbo.PLG_ST_BOM_UPLOAD
              WHERE ST_CD LIKE @like OR ST LIKE @like OR COMBINATION LIKE @like`),
    pool.request().input('like', sql.NVarChar, like)
      .input('offset', sql.Int, offset).input('limit', sql.Int, limit)
      .query(`SELECT ST_CD,ST,STATUS,SEG,DIV,MAJ_CAT,COMBINATION,SSN,DISP_STATUS,BGT_FIX,BGT_FIX_PCT
              FROM dbo.PLG_ST_BOM_UPLOAD
              WHERE ST_CD LIKE @like OR ST LIKE @like OR COMBINATION LIKE @like
              ORDER BY ST_CD,COMBINATION OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY`),
  ]);
  res.json({ data: dat.recordset, total: cnt.recordset[0].total, page, limit });
}));

// ── PLG_ST_BOM_SUMMARY_UPLOAD ──────────────────────────────────
router.post('/planogram/st-bom-summary-upload', upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const pool = await getPool();
  const { rows } = await parseUploadedFile(req.file.path);
  const records = [], errors = [];
  const STR = (r, ...keys) => { for (const k of keys) { const v = r[k]; if (v != null && v !== '') return String(v).trim(); } return ''; };
  const NUM = (r, ...keys) => { for (const k of keys) { const v = r[k]; if (v != null && v !== '') { const n = parseFloat(v); if (!isNaN(n)) return n; } } return null; };
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const stCd  = STR(r, 'ST_CD', 'ST CD');
    const attr1 = STR(r, 'CHILD_ATTRIBUTES_1', 'CHILD ATTRIBUTES 1');
    if (!stCd)  { errors.push(`Row ${i + 2}: ST_CD is required`); continue; }
    if (!attr1) { errors.push(`Row ${i + 2}: CHILD_ATTRIBUTES_1 is required`); continue; }
    records.push({
      ST_CD: stCd, ST_NM: STR(r,'ST_NM','ST NM'), STATUS: STR(r,'STATUS'),
      TAG_DC: STR(r,'TAG_DC','TAG DC'), ST_AREA: STR(r,'ST_AREA','ST AREA'),
      FATHER_ATTRIBUTES_NEW: STR(r,'FATHER_ATTRIBUTES_NEW','FATHER ATTRIBUTES NEW'),
      ARTICLE: STR(r,'ARTICLE'), COMBI: STR(r,'COMBI','COMBINATION'),
      CHILD_ATTRIBUTES_1: attr1,
      CHILD_ATTRIBUTES_2: STR(r,'CHILD_ATTRIBUTES_2','CHILD ATTRIBUTES 2'),
      ST_STK: NUM(r,'ST_STK','ST STK'), MRST_STK: NUM(r,'MRST_STK'),
      ST_MANUAL_REQ: NUM(r,'ST_MANUAL_REQ'),
    });
  }
  let success = 0, failed = errors.length;
  if (records.length > 0) {
    const batchId = randomUUID();
    const r2 = await pool.request()
      .input('json', sql.NVarChar(sql.MAX), JSON.stringify(records))
      .input('batchId', sql.NVarChar(36), batchId)
      .input('fileName', sql.NVarChar(500), req.file.originalname)
      .query(`INSERT INTO dbo.PLG_ST_BOM_SUMMARY_UPLOAD
                (UPLOAD_BATCH_ID,FILE_NAME,ST_CD,ST_NM,STATUS,TAG_DC,ST_AREA,FATHER_ATTRIBUTES_NEW,
                 ARTICLE,COMBI,CHILD_ATTRIBUTES_1,CHILD_ATTRIBUTES_2,ST_STK,MRST_STK,ST_MANUAL_REQ)
              SELECT @batchId,@fileName,ST_CD,ST_NM,STATUS,TAG_DC,ST_AREA,FATHER_ATTRIBUTES_NEW,
                ARTICLE,COMBI,CHILD_ATTRIBUTES_1,CHILD_ATTRIBUTES_2,
                TRY_CAST(ST_STK AS DECIMAL(18,4)),TRY_CAST(MRST_STK AS DECIMAL(18,4)),
                TRY_CAST(ST_MANUAL_REQ AS DECIMAL(18,4))
              FROM OPENJSON(@json) WITH (
                ST_CD NVARCHAR(20) '$.ST_CD', ST_NM NVARCHAR(200) '$.ST_NM',
                STATUS NVARCHAR(50) '$.STATUS', TAG_DC NVARCHAR(50) '$.TAG_DC',
                ST_AREA NVARCHAR(50) '$.ST_AREA',
                FATHER_ATTRIBUTES_NEW NVARCHAR(200) '$.FATHER_ATTRIBUTES_NEW',
                ARTICLE NVARCHAR(100) '$.ARTICLE', COMBI NVARCHAR(300) '$.COMBI',
                CHILD_ATTRIBUTES_1 NVARCHAR(200) '$.CHILD_ATTRIBUTES_1',
                CHILD_ATTRIBUTES_2 NVARCHAR(200) '$.CHILD_ATTRIBUTES_2',
                ST_STK NVARCHAR(30) '$.ST_STK', MRST_STK NVARCHAR(30) '$.MRST_STK',
                ST_MANUAL_REQ NVARCHAR(30) '$.ST_MANUAL_REQ'
              )`);
    success = (r2.rowsAffected || [0]).reduce((a, b) => a + b, 0);
    // Phase 2 auto-enrich: fill ST_NM, STATUS, TAG_DC, ST_AREA from ST_MASTER
    await pool.request().input('batchId2', sql.NVarChar(36), batchId).query(`
      UPDATE B SET
        B.ST_NM  = COALESCE(NULLIF(B.ST_NM,''),  SM.ST_NM),
        B.STATUS = COALESCE(NULLIF(B.STATUS,''), SM.STATUS),
        B.TAG_DC = COALESCE(NULLIF(B.TAG_DC,''), SM.RDC_CD),
        B.ST_AREA = COALESCE(NULLIF(B.ST_AREA,''), SM.AREA)
      FROM dbo.PLG_ST_BOM_SUMMARY_UPLOAD B
      LEFT JOIN dbo.ST_MASTER SM ON B.ST_CD = SM.ST_CD
      WHERE B.UPLOAD_BATCH_ID = @batchId2
    `);
  }
  fs.unlink(req.file.path, () => {});
  const status = failed === 0 ? 'COMPLETED' : success === 0 ? 'FAILED' : 'PARTIAL';
  res.json({ total: rows.length, success, failed, errors: errors.slice(0, 20), status });
}));

router.get('/planogram/st-bom-summary-upload', asyncHandler(async (req, res) => {
  const pool   = await getPool();
  const page   = Math.max(1, parseInt(req.query.page  || '1',   10));
  const limit  = Math.min(100000, parseInt(req.query.limit || '100', 10));
  const offset = (page - 1) * limit;
  const like   = `%${req.query.search || ''}%`;
  const [cnt, dat] = await Promise.all([
    pool.request().input('like', sql.NVarChar, like)
      .query(`SELECT COUNT(*) AS total FROM dbo.PLG_ST_BOM_SUMMARY_UPLOAD
              WHERE ST_CD LIKE @like OR ST_NM LIKE @like OR CHILD_ATTRIBUTES_1 LIKE @like`),
    pool.request().input('like', sql.NVarChar, like)
      .input('offset', sql.Int, offset).input('limit', sql.Int, limit)
      .query(`SELECT ST_CD,ST_NM,STATUS,TAG_DC,FATHER_ATTRIBUTES_NEW,
                     CHILD_ATTRIBUTES_1,CHILD_ATTRIBUTES_2,ST_STK,MRST_STK,ST_MANUAL_REQ
              FROM dbo.PLG_ST_BOM_SUMMARY_UPLOAD
              WHERE ST_CD LIKE @like OR ST_NM LIKE @like OR CHILD_ATTRIBUTES_1 LIKE @like
              ORDER BY ST_CD,CHILD_ATTRIBUTES_1 OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY`),
  ]);
  res.json({ data: dat.recordset, total: cnt.recordset[0].total, page, limit });
}));

// ── PLG_DC_BOM_SUMMARY_UPLOAD ──────────────────────────────────
// Reference table: maps accessory name (ART_DEC) to procurement article code (REF_ART).
// Only 2 required columns: ART_DEC + REF_ART. All other columns are legacy/unused by the pipeline.
router.post('/planogram/dc-bom-summary-upload', upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const pool = await getPool();
  const { rows } = await parseUploadedFile(req.file.path);
  const records = [], errors = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const artDec = (r['ART_DEC'] || r['ART DEC'] || '').toString().trim();
    if (!artDec) { errors.push(`Row ${i + 2}: ART_DEC is required`); continue; }
    records.push({
      ART_DEC: artDec,
      REF_ART: (r['REF_ART'] || r['REF ART'] || '').toString().trim(),
    });
  }
  let success = 0, failed = errors.length;
  if (records.length > 0) {
    const batchId = randomUUID();
    const r2 = await pool.request()
      .input('json', sql.NVarChar(sql.MAX), JSON.stringify(records))
      .input('batchId', sql.NVarChar(36), batchId)
      .input('fileName', sql.NVarChar(500), req.file.originalname)
      .query(`INSERT INTO dbo.PLG_DC_BOM_SUMMARY_UPLOAD
                (UPLOAD_BATCH_ID,FILE_NAME,FATHER_ATTRIBUTES_NEW,REF_ART,ART_DEC)
              SELECT @batchId, @fileName, ART_DEC, REF_ART, ART_DEC
              FROM OPENJSON(@json) WITH (
                ART_DEC NVARCHAR(300) '$.ART_DEC',
                REF_ART NVARCHAR(100) '$.REF_ART'
              )`);
    success = (r2.rowsAffected || [0]).reduce((a, b) => a + b, 0);
  }
  fs.unlink(req.file.path, () => {});
  const status = failed === 0 ? 'COMPLETED' : success === 0 ? 'FAILED' : 'PARTIAL';
  res.json({ total: rows.length, success, failed, errors: errors.slice(0, 20), status });
}));

router.get('/planogram/dc-bom-summary-upload', asyncHandler(async (req, res) => {
  const pool   = await getPool();
  const page   = Math.max(1, parseInt(req.query.page  || '1',   10));
  const limit  = Math.min(100000, parseInt(req.query.limit || '100', 10));
  const offset = (page - 1) * limit;
  const like   = `%${req.query.search || ''}%`;
  const [cnt, dat] = await Promise.all([
    pool.request().input('like', sql.NVarChar, like)
      .query(`SELECT COUNT(*) AS total FROM dbo.PLG_DC_BOM_SUMMARY_UPLOAD
              WHERE FATHER_ATTRIBUTES_NEW LIKE @like OR TAG_DC LIKE @like OR ARTICLE LIKE @like`),
    pool.request().input('like', sql.NVarChar, like)
      .input('offset', sql.Int, offset).input('limit', sql.Int, limit)
      .query(`SELECT FATHER_ATTRIBUTES_NEW,TAG_DC,COMBI,ARTICLE,REF_ART,ART_DEC
              FROM dbo.PLG_DC_BOM_SUMMARY_UPLOAD
              WHERE FATHER_ATTRIBUTES_NEW LIKE @like OR TAG_DC LIKE @like OR ARTICLE LIKE @like
              ORDER BY FATHER_ATTRIBUTES_NEW,TAG_DC OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY`),
  ]);
  res.json({ data: dat.recordset, total: cnt.recordset[0].total, page, limit });
}));

// ── PLG_CO_BOM_SUMMARY_UPLOAD ──────────────────────────────────
// Reference table: maps accessory name (ART_DEC) to procurement article code (REF_ART).
// Only 2 required columns: ART_DEC + REF_ART. All other columns are legacy/unused by the pipeline.
router.post('/planogram/co-bom-summary-upload', upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const pool = await getPool();
  const { rows } = await parseUploadedFile(req.file.path);
  const records = [], errors = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const artDec = (r['ART_DEC'] || r['ART DEC'] || '').toString().trim();
    if (!artDec) { errors.push(`Row ${i + 2}: ART_DEC is required`); continue; }
    records.push({
      ART_DEC: artDec,
      REF_ART: (r['REF_ART'] || r['REF ART'] || '').toString().trim(),
    });
  }
  let success = 0, failed = errors.length;
  if (records.length > 0) {
    const batchId = randomUUID();
    const r2 = await pool.request()
      .input('json', sql.NVarChar(sql.MAX), JSON.stringify(records))
      .input('batchId', sql.NVarChar(36), batchId)
      .input('fileName', sql.NVarChar(500), req.file.originalname)
      .query(`INSERT INTO dbo.PLG_CO_BOM_SUMMARY_UPLOAD (UPLOAD_BATCH_ID,FILE_NAME,FATHER_ATTRIBUTES_NEW,ARTICLE,REF_ART,ART_DEC)
              SELECT @batchId, @fileName, ART_DEC, ART_DEC, REF_ART, ART_DEC
              FROM OPENJSON(@json) WITH (
                ART_DEC NVARCHAR(300) '$.ART_DEC',
                REF_ART NVARCHAR(100) '$.REF_ART'
              )`);
    success = (r2.rowsAffected || [0]).reduce((a, b) => a + b, 0);
  }
  fs.unlink(req.file.path, () => {});
  const status = failed === 0 ? 'COMPLETED' : success === 0 ? 'FAILED' : 'PARTIAL';
  res.json({ total: rows.length, success, failed, errors: errors.slice(0, 20), status });
}));

router.get('/planogram/co-bom-summary-upload', asyncHandler(async (req, res) => {
  const pool   = await getPool();
  const page   = Math.max(1, parseInt(req.query.page  || '1',   10));
  const limit  = Math.min(100000, parseInt(req.query.limit || '100', 10));
  const offset = (page - 1) * limit;
  const like   = `%${req.query.search || ''}%`;
  const [cnt, dat] = await Promise.all([
    pool.request().input('like', sql.NVarChar, like)
      .query(`SELECT COUNT(*) AS total FROM dbo.PLG_CO_BOM_SUMMARY_UPLOAD
              WHERE FATHER_ATTRIBUTES_NEW LIKE @like OR ARTICLE LIKE @like`),
    pool.request().input('like', sql.NVarChar, like)
      .input('offset', sql.Int, offset).input('limit', sql.Int, limit)
      .query(`SELECT FATHER_ATTRIBUTES_NEW,ARTICLE,REF_ART,ART_DEC
              FROM dbo.PLG_CO_BOM_SUMMARY_UPLOAD
              WHERE FATHER_ATTRIBUTES_NEW LIKE @like OR ARTICLE LIKE @like
              ORDER BY FATHER_ATTRIBUTES_NEW OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY`),
  ]);
  res.json({ data: dat.recordset, total: cnt.recordset[0].total, page, limit });
}));

// ════════════════════════════════════════════════════════════════════════════
//  NEW TABLE MANAGEMENT  —  create custom tables manually or from Excel/CSV
//  Security: dynamic DDL. All identifiers are strictly sanitized, types are a
//  fixed whitelist, inserts are typed/parameterized via mssql bulk, and only
//  tables recorded in USER_TABLE_REGISTRY can be listed or dropped (never
//  system/master tables).
// ════════════════════════════════════════════════════════════════════════════

const NT_ALLOWED_TYPES = new Set(['NVARCHAR', 'INT', 'BIGINT', 'DECIMAL', 'FLOAT', 'DATE', 'DATETIME', 'BIT']);

function ntClamp(v, lo, hi, dflt) {
  const n = parseInt(v, 10);
  if (isNaN(n)) return dflt;
  return Math.min(hi, Math.max(lo, n));
}

// Strict SQL identifier: UPPERCASE, [A-Z0-9_], must start with a letter, max 128.
function ntSanitizeIdent(raw, fallback = 'COL') {
  let s = String(raw == null ? '' : raw).trim().toUpperCase();
  s = s.replace(/[^A-Z0-9_]/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '');
  if (!s) s = fallback;
  if (!/^[A-Z]/.test(s)) s = 'T_' + s;
  return s.slice(0, 128);
}

/* ── "Last updated" for a table, and how it is formatted ────────────────────
   TWO SOURCES, IN THIS ORDER, because they answer different questions:

     1. MAX(<audit column>) — when the DATA was last written. This is the real
        answer wherever a table carries its own stamp (SPACE_PLAN_NAT_MODEL has
        CREATED_AT, the importers set it on every insert), and it survives a
        SQL Server restart.
     2. sys.dm_db_index_usage_stats.last_user_update — engine metadata, used only
        when the table has no stamp of its own. It is RESET WHEN THE SERVICE
        RESTARTS, so it can legitimately be null on a table that has rows; that
        is reported as "unknown" rather than as "never updated", and the source
        is returned alongside the value so the UI can say which one it is.

   A table with neither gets `null` — a missing timestamp, not a wrong one. */
const NT_AUDIT_COLS = [
  'UPDATED_AT', 'UPDATED_DT', 'UPDATE_DT', 'MODIFIED_AT', 'MODIFIED_DT',
  'LOADED_AT', 'LOAD_DATE', 'UPLOADED_AT',
  'CREATED_AT', 'CREATED_DT', 'CREATE_DT', 'INSERTED_AT',
];

/* A DATETIME formatted from its LOCAL components. Never hand a Date to res.json():
   it serialises through toISOString(), so an IST 2026-09-11 09:41 load reaches the
   browser as 2026-09-11T04:11:00.000Z and renders as the wrong time (and, before
   05:30, the wrong DAY). Same reason the row formatter below has its own `ymd`. */
function localStamp(v) {
  if (!(v instanceof Date) || isNaN(v)) return v == null ? null : String(v);
  const p = n => String(n).padStart(2, '0');
  return `${v.getFullYear()}-${p(v.getMonth() + 1)}-${p(v.getDate())} `
       + `${p(v.getHours())}:${p(v.getMinutes())}:${p(v.getSeconds())}`;
}

async function ntLastUpdated(pool, name) {
  try {
    // Which audit column this table actually has, in preference order. Restricted to
    // date/time types so a NVARCHAR called CREATED_AT cannot be MAX()'d into nonsense.
    const cand = await pool.request().input('t', sql.NVarChar, name).query(`
      SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = 'dbo' AND TABLE_NAME = @t
         AND DATA_TYPE IN ('datetime','datetime2','smalldatetime','datetimeoffset','date')`);
    const have = new Set(cand.recordset.map(r => r.COLUMN_NAME.toUpperCase()));
    const col = NT_AUDIT_COLS.find(c => have.has(c));
    if (col) {
      const r = await pool.request().query(`SELECT MAX([${col}]) AS v FROM dbo.[${name}] WITH (NOLOCK)`);
      const v = localStamp(r.recordset[0].v);
      if (v) return { lastUpdated: v, lastUpdatedSource: `MAX(${col})`, lastUpdatedIsData: true };
    }
    // No stamp of its own — fall back to what the engine remembers.
    const r = await pool.request().input('t', sql.NVarChar, name).query(`
      SELECT MAX(last_user_update) AS v
        FROM sys.dm_db_index_usage_stats
       WHERE database_id = DB_ID() AND object_id = OBJECT_ID('dbo.' + @t)`);
    const v = localStamp(r.recordset[0].v);
    return {
      lastUpdated: v || null,
      lastUpdatedSource: v ? 'sys.dm_db_index_usage_stats' : null,
      lastUpdatedIsData: false,
    };
  } catch (e) {
    // Never let the timestamp take the preview down — it is a detail on the header.
    return { lastUpdated: null, lastUpdatedSource: null, lastUpdatedIsData: false };
  }
}

// Infer a SQL type from a column's sample values.
function ntDetectType(values) {
  const nonEmpty = values.filter(v => v !== null && v !== undefined && String(v).trim() !== '');
  if (!nonEmpty.length) return { type: 'NVARCHAR', length: 255 };
  let allInt = true, allNum = true, allDate = true, maxLen = 0, big = false;
  for (const v of nonEmpty) {
    const s = String(v).trim();
    if (s.length > maxLen) maxLen = s.length;
    if (allInt && !/^-?\d{1,15}$/.test(s)) allInt = false;
    if (allInt && Math.abs(Number(s)) > 2147483647) big = true;
    if (allNum) { const n = Number(s.replace(/,/g, '')); if (!isFinite(n)) allNum = false; }
    if (allDate && normalizeDate(s) === null) allDate = false;
  }
  if (allInt)  return { type: big ? 'BIGINT' : 'INT' };
  if (allNum)  return { type: 'DECIMAL', precision: 18, scale: 4 };
  if (allDate) return { type: 'DATE' };
  if (maxLen > 4000) return { type: 'NVARCHAR', length: -1 };          // NVARCHAR(MAX)
  return { type: 'NVARCHAR', length: Math.min(4000, Math.max(50, Math.ceil(maxLen * 1.5 / 50) * 50)) };
}

// Build the DDL type string for a validated column spec.
function ntDdlType(col) {
  const t = String(col.type || 'NVARCHAR').toUpperCase();
  switch (t) {
    case 'INT':      return 'INT';
    case 'BIGINT':   return 'BIGINT';
    case 'FLOAT':    return 'FLOAT';
    case 'DECIMAL':  return `DECIMAL(${ntClamp(col.precision, 1, 38, 18)},${ntClamp(col.scale, 0, 18, 4)})`;
    case 'DATE':     return 'DATE';
    case 'DATETIME': return 'DATETIME';
    case 'BIT':      return 'BIT';
    case 'NVARCHAR':
    default: {
      const len = col.length;
      if (len === -1 || len === 'MAX' || (typeof len === 'number' && len > 4000)) return 'NVARCHAR(MAX)';
      return `NVARCHAR(${ntClamp(len, 1, 4000, 255)})`;
    }
  }
}

// mssql bulk column type for a validated column spec.
function ntBulkType(col) {
  const t = String(col.type || 'NVARCHAR').toUpperCase();
  switch (t) {
    case 'INT':      return sql.Int;
    case 'BIGINT':   return sql.BigInt;
    case 'FLOAT':    return sql.Float;
    case 'DECIMAL':  return sql.Decimal(ntClamp(col.precision, 1, 38, 18), ntClamp(col.scale, 0, 18, 4));
    case 'DATE':     return sql.Date;
    case 'DATETIME': return sql.DateTime;
    case 'BIT':      return sql.Bit;
    case 'NVARCHAR':
    default: {
      const len = col.length;
      if (len === -1 || len === 'MAX' || (typeof len === 'number' && len > 4000)) return sql.NVarChar(sql.MAX);
      return sql.NVarChar(ntClamp(len, 1, 4000, 255));
    }
  }
}

// Coerce a raw cell value to the chosen column type (null on blank/parse-fail).
function ntCoerce(col, v) {
  if (v === null || v === undefined || String(v).trim() === '') return null;
  const t = String(col.type || 'NVARCHAR').toUpperCase();
  if (t === 'INT' || t === 'BIGINT') { const n = parseInt(String(v).replace(/,/g, ''), 10); return isNaN(n) ? null : n; }
  if (t === 'FLOAT' || t === 'DECIMAL') { const n = parseFloat(String(v).replace(/,/g, '')); return isNaN(n) ? null : n; }
  if (t === 'DATE' || t === 'DATETIME') { const d = normalizeDate(v); return d ? new Date(d) : safeDate(v); }
  if (t === 'BIT') {
    const s = String(v).trim().toUpperCase();
    if (['1', 'Y', 'YES', 'TRUE', 'T'].includes(s)) return 1;
    if (['0', 'N', 'NO', 'FALSE', 'F'].includes(s)) return 0;
    return null;
  }
  return String(v).slice(0, 4000);
}

async function ensureUserTableRegistry(pool) {
  await pool.request().query(`
    IF OBJECT_ID('dbo.USER_TABLE_REGISTRY','U') IS NULL
    CREATE TABLE dbo.USER_TABLE_REGISTRY (
      TBL_NAME   NVARCHAR(128) NOT NULL PRIMARY KEY,
      LABEL      NVARCHAR(255) NULL,
      SRC_FILE   NVARCHAR(255) NULL,
      COL_COUNT  INT NULL,
      CREATED_BY NVARCHAR(100) NULL,
      CREATED_AT DATETIME NOT NULL DEFAULT GETDATE()
    )`);
}

// Validate + normalize a raw column spec array into safe, de-duplicated columns.
function ntBuildColumns(rawCols) {
  const seen = new Set();
  const out = [];
  for (let i = 0; i < (rawCols || []).length; i++) {
    const rc = rawCols[i] || {};
    let name = ntSanitizeIdent(rc.name, `COL_${i + 1}`);
    if (name === '_ROW_ID') name = 'COL_ROW_ID';        // reserve our PK name
    let candidate = name, n = 2;
    while (seen.has(candidate)) candidate = `${name}_${n++}`.slice(0, 128);
    seen.add(candidate);
    let type = String(rc.type || 'NVARCHAR').toUpperCase();
    if (!NT_ALLOWED_TYPES.has(type)) type = 'NVARCHAR';
    const pk = rc.pk === true;
    out.push({
      src: rc.src != null ? rc.src : rc.name,   // original header (for mapping data)
      name: candidate,
      type,
      length: rc.length,
      precision: rc.precision,
      scale: rc.scale,
      // PK columns are always NOT NULL regardless of the nullable flag.
      nullable: pk ? false : rc.nullable !== false,
      pk,
    });
  }
  return out;
}

// ── POST /api/upload/new-table/detect  (multipart file) ──────────────────────
// Parse an Excel/CSV and return a suggested table name + per-column type guesses.
router.post('/new-table/detect', upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  let headers, rows;
  try {
    ({ headers, rows } = await parseUploadedFile(req.file.path));
  } catch (err) {
    fs.unlink(req.file.path, () => {});
    return res.status(422).json({ error: (err.message || 'Failed to parse file').slice(0, 300) });
  }
  fs.unlink(req.file.path, () => {});

  const SAMPLE = rows.slice(0, 500);
  const columns = headers.map((h, i) => {
    const vals = SAMPLE.map(r => r[h]);
    const det = ntDetectType(vals);
    const samples = vals.filter(v => v != null && String(v).trim() !== '').slice(0, 3).map(v => String(v));
    return {
      src: h,
      name: ntSanitizeIdent(h, `COL_${i + 1}`),
      type: det.type,
      length: det.length != null ? det.length : null,
      precision: det.precision != null ? det.precision : null,
      scale: det.scale != null ? det.scale : null,
      nullable: true,
      samples,
    };
  });

  // Suggested table name from the original filename (strip extension).
  const base = (req.file.originalname || 'NEW_TABLE').replace(/\.[^.]+$/, '');
  const tableName = ntSanitizeIdent(base, 'NEW_TABLE');

  const sampleRows = rows.slice(0, 10).map(r => {
    const o = {}; for (const h of headers) o[h] = r[h] != null ? String(r[h]) : ''; return o;
  });

  res.json({ tableName, totalRows: rows.length, headers, columns, sampleRows });
}));

// ── POST /api/upload/new-table/create  (multipart: optional file + spec JSON) ─
// spec = { tableName, columns:[{src,name,type,length,precision,scale,nullable}], overwrite }
// If a file is attached, its rows are inserted; otherwise an empty table is made.
router.post('/new-table/create', upload.single('file'), asyncHandler(async (req, res) => {
  let spec;
  try { spec = JSON.parse(req.body.spec || '{}'); }
  catch { if (req.file) fs.unlink(req.file.path, () => {}); return res.status(400).json({ error: 'Invalid spec JSON' }); }

  const tableName = ntSanitizeIdent(spec.tableName, 'USER_TABLE');
  const columns   = ntBuildColumns(spec.columns);
  if (!columns.length) { if (req.file) fs.unlink(req.file.path, () => {}); return res.status(400).json({ error: 'At least one column is required' }); }

  const pool = await getPool();
  await ensureUserTableRegistry(pool);

  // Existence check — refuse to clobber unless overwrite explicitly set.
  const exists = await pool.request()
    .input('t', sql.NVarChar, tableName)
    .query(`SELECT COUNT(*) AS n FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME=@t AND TABLE_SCHEMA='dbo'`);
  if (exists.recordset[0].n > 0) {
    if (!spec.overwrite) {
      if (req.file) fs.unlink(req.file.path, () => {});
      return res.status(409).json({ error: `Table ${tableName} already exists. Enable overwrite to replace it.` });
    }
    // Only allow overwrite of a table we created ourselves.
    const owned = await pool.request().input('t', sql.NVarChar, tableName)
      .query(`SELECT COUNT(*) AS n FROM dbo.USER_TABLE_REGISTRY WHERE TBL_NAME=@t`);
    if (owned.recordset[0].n === 0) {
      if (req.file) fs.unlink(req.file.path, () => {});
      return res.status(403).json({ error: `Refusing to overwrite ${tableName} — it was not created by this tool.` });
    }
    await pool.request().query(`DROP TABLE dbo.[${tableName}]`);
  }

  // CREATE TABLE — use chosen PK column(s); otherwise add a surrogate identity PK.
  const pkCols  = columns.filter(c => c.pk);
  const colDdl  = columns.map(c => `[${c.name}] ${ntDdlType(c)} ${c.nullable ? 'NULL' : 'NOT NULL'}`).join(',\n  ');
  let createSql;
  if (pkCols.length) {
    const pkList = pkCols.map(c => `[${c.name}]`).join(', ');
    createSql = `CREATE TABLE dbo.[${tableName}] (\n  ${colDdl},\n  CONSTRAINT [PK_${tableName}] PRIMARY KEY (${pkList})\n)`;
  } else {
    createSql = `CREATE TABLE dbo.[${tableName}] (\n  [_ROW_ID] INT IDENTITY(1,1) PRIMARY KEY,\n  ${colDdl}\n)`;
  }
  await pool.request().query(createSql);
  const hasSurrogate = pkCols.length === 0;

  // Insert data if a file was provided.
  let rowsInserted = 0, failed = 0;
  const errors = [];
  if (req.file) {
    let parsed;
    try { parsed = await parseUploadedFile(req.file.path); }
    catch (err) { fs.unlink(req.file.path, () => {}); return res.status(422).json({ error: (err.message || 'parse failed').slice(0, 300), tableName, created: true, rowsInserted: 0 }); }
    fs.unlink(req.file.path, () => {});
    const dataRows = parsed.rows;
    const CHUNK = 20000;
    for (let i = 0; i < dataRows.length; i += CHUNK) {
      const chunk = dataRows.slice(i, i + CHUNK);
      const tbl = new sql.Table(`dbo.[${tableName}]`);
      for (const c of columns) tbl.columns.add(c.name, ntBulkType(c), { nullable: c.nullable });
      for (const r of chunk) tbl.rows.add(...columns.map(c => ntCoerce(c, r[c.src])));
      try { const rs = await pool.request().bulk(tbl); rowsInserted += (rs.rowsAffected ?? chunk.length); }
      catch (err) { failed += chunk.length; errors.push(err.message); }
    }
  }

  // Register the table.
  await pool.request()
    .input('t', sql.NVarChar, tableName)
    .input('l', sql.NVarChar, (spec.label || tableName).slice(0, 255))
    .input('f', sql.NVarChar, (req.file && req.file.originalname || '').slice(0, 255))
    .input('cc', sql.Int, columns.length)
    .input('by', sql.NVarChar, (req.user && req.user.username) || 'system')
    .query(`MERGE dbo.USER_TABLE_REGISTRY AS t USING (SELECT @t AS TBL_NAME) s ON t.TBL_NAME=s.TBL_NAME
            WHEN MATCHED THEN UPDATE SET LABEL=@l, SRC_FILE=@f, COL_COUNT=@cc, CREATED_BY=@by, CREATED_AT=GETDATE()
            WHEN NOT MATCHED THEN INSERT (TBL_NAME,LABEL,SRC_FILE,COL_COUNT,CREATED_BY) VALUES (@t,@l,@f,@cc,@by);`);

  try { await logUpload(pool, `NEW_TABLE:${tableName}`, (req.file && req.file.originalname) || '(manual)', rowsInserted + failed, rowsInserted, failed, errors.slice(0, 50).join('\n'), failed === 0 ? 'COMPLETED' : 'PARTIAL'); } catch (_) {}

  res.json({ created: true, tableName, columns: columns.length, rowsInserted, failed, errors: errors.slice(0, 10) });
}));

// ── GET /api/upload/new-table/list ───────────────────────────────────────────
router.get('/new-table/list', asyncHandler(async (req, res) => {
  const pool = await getPool();
  await ensureUserTableRegistry(pool);
  const reg = await pool.request().query(`
    SELECT r.TBL_NAME, r.LABEL, r.SRC_FILE, r.COL_COUNT, r.CREATED_BY, r.CREATED_AT
    FROM dbo.USER_TABLE_REGISTRY r ORDER BY r.CREATED_AT DESC`);
  const out = await Promise.all(reg.recordset.map(async t => {
    let rows = 0;
    const cols = t.COL_COUNT || 0;   // authoritative user-column count (excludes any surrogate _ROW_ID)
    try { rows = (await pool.request().query(`SELECT COUNT(*) AS n FROM dbo.[${t.TBL_NAME}] WITH (NOLOCK)`)).recordset[0].n; } catch (_) {}
    return { tbl: t.TBL_NAME, label: t.LABEL, srcFile: t.SRC_FILE, rows, cols, createdBy: t.CREATED_BY, createdAt: t.CREATED_AT };
  }));
  res.json(out);
}));

// ── GET /api/upload/new-table/all-tables  (every dbo base table) ─────────────
// Fast row counts via sys.partitions; flags which were created by this tool.
router.get('/new-table/all-tables', asyncHandler(async (req, res) => {
  const pool = await getPool();
  await ensureUserTableRegistry(pool);
  const r = await pool.request().query(`
    SELECT t.name AS tbl,
           ISNULL(SUM(CASE WHEN p.index_id IN (0,1) THEN p.rows END), 0) AS rows,
           (SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS c WHERE c.TABLE_NAME=t.name AND c.TABLE_SCHEMA='dbo') AS cols,
           CASE WHEN reg.TBL_NAME IS NOT NULL THEN 1 ELSE 0 END AS custom
    FROM sys.tables t
    LEFT JOIN sys.partitions p ON p.object_id=t.object_id
    LEFT JOIN dbo.USER_TABLE_REGISTRY reg ON reg.TBL_NAME=t.name
    WHERE SCHEMA_NAME(t.schema_id)='dbo'
    GROUP BY t.name, reg.TBL_NAME
    ORDER BY custom DESC, t.name`);
  res.json(r.recordset.map(x => ({ tbl: x.tbl, rows: x.rows, cols: x.cols, custom: !!x.custom })));
}));

// ── GET /api/upload/new-table/columns/:name  (schema of a registered table) ──
router.get('/new-table/columns/:name', asyncHandler(async (req, res) => {
  const pool = await getPool();
  const name = ntSanitizeIdent(req.params.name);
  const exists = await pool.request().input('t', sql.NVarChar, name)
    .query(`SELECT COUNT(*) AS n FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME=@t AND TABLE_SCHEMA='dbo' AND TABLE_TYPE='BASE TABLE'`);
  if (!exists.recordset[0].n) return res.status(404).json({ error: 'Table not found' });
  const c = await pool.request().input('t', sql.NVarChar, name).query(`
    SELECT COLUMN_NAME, DATA_TYPE, CHARACTER_MAXIMUM_LENGTH, IS_NULLABLE,
           COLUMNPROPERTY(OBJECT_ID('dbo.'+@t), COLUMN_NAME, 'IsIdentity') AS IS_IDENTITY
    FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME=@t AND TABLE_SCHEMA='dbo' ORDER BY ORDINAL_POSITION`);
  res.json(c.recordset);
}));

// ── GET /api/upload/new-table/primary-key/:name ──────────────────────────────
// The table's PK columns in key order, [] when it has none.
router.get('/new-table/primary-key/:name', asyncHandler(async (req, res) => {
  const pool = await getPool();
  const name = ntSanitizeIdent(req.params.name);
  const r = await pool.request().input('t', sql.NVarChar, name).query(`
    SELECT i.name AS pk_name, c.name AS col, ic.key_ordinal
    FROM sys.indexes i
    JOIN sys.index_columns ic ON ic.object_id=i.object_id AND ic.index_id=i.index_id
    JOIN sys.columns c ON c.object_id=ic.object_id AND c.column_id=ic.column_id
    WHERE i.object_id=OBJECT_ID('dbo.'+@t) AND i.is_primary_key=1
    ORDER BY ic.key_ordinal`);
  res.json({
    name: r.recordset[0]?.pk_name || null,
    columns: r.recordset.map(x => x.col),
  });
}));

// ── PUT /api/upload/new-table/primary-key/:name  { columns: [...] } ──────────
// Set / replace / drop the PK. Pass [] to drop it.
//
// Guarded, because getting this wrong is expensive: a PK that omits a distinguishing
// column silently caps what the table can hold. SALE_BGT_DATA keyed on
// (ST_CD, MAJ_CAT, FY_MONTH) — a bare month name, no year — could never hold more than
// 12 months, and a 13-month load died on a duplicate key AFTER its truncate had already
// emptied the table. So the checks below run BEFORE anything is altered, and report what
// would break instead of half-applying it.
router.put('/new-table/primary-key/:name', asyncHandler(async (req, res) => {
  const pool = await getPool();
  const name = ntSanitizeIdent(req.params.name);
  const cols = Array.isArray(req.body?.columns) ? req.body.columns.map(ntSanitizeIdent) : null;
  if (!cols) return res.status(400).json({ error: 'columns[] required ([] to drop the PK)' });

  const info = await pool.request().input('t', sql.NVarChar, name).query(`
    SELECT COLUMN_NAME, DATA_TYPE, CHARACTER_MAXIMUM_LENGTH, IS_NULLABLE
    FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME=@t AND TABLE_SCHEMA='dbo'`);
  if (!info.recordset.length) return res.status(404).json({ error: 'Table not found' });
  const byName = new Map(info.recordset.map(r => [r.COLUMN_NAME.toUpperCase(), r]));

  const missing = cols.filter(c => !byName.has(c.toUpperCase()));
  if (missing.length) return res.status(400).json({ error: `No such column(s): ${missing.join(', ')}` });
  if (new Set(cols.map(c => c.toUpperCase())).size !== cols.length)
    return res.status(400).json({ error: 'Duplicate column in the key' });

  // Clustered key width limit is 900 bytes; nvarchar counts double.
  const width = cols.reduce((n, c) => {
    const r = byName.get(c.toUpperCase());
    const len = r.CHARACTER_MAXIMUM_LENGTH;
    const dt = String(r.DATA_TYPE).toLowerCase();
    if (len === -1) return n + 901;                                  // MAX -> never allowed
    if (len != null) return n + len * (dt.startsWith('n') ? 2 : 1);
    return n + ({ bigint: 8, int: 4, smallint: 2, tinyint: 1, bit: 1, date: 3,
                  datetime: 8, datetime2: 8, float: 8, real: 4, decimal: 9, numeric: 9 }[dt] || 8);
  }, 0);
  if (cols.length && width > 900)
    return res.status(400).json({ error: `Key is ${width} bytes; the 900-byte clustered limit would reject it.` });

  if (cols.length) {
    const dupQ = `SELECT COUNT(*) AS n FROM (SELECT ${cols.map(c => `[${c}]`).join(',')} FROM dbo.[${name}] ` +
                 `GROUP BY ${cols.map(c => `[${c}]`).join(',')} HAVING COUNT(*)>1) d`;
    const dup = await pool.request().query(dupQ);
    if (dup.recordset[0].n)
      return res.status(409).json({ error: `${dup.recordset[0].n.toLocaleString()} duplicate key value(s) already in the table — the PK cannot be created. Add a column that distinguishes them.` });
  }

  const existing = await pool.request().input('t', sql.NVarChar, name)
    .query(`SELECT name FROM sys.indexes WHERE object_id=OBJECT_ID('dbo.'+@t) AND is_primary_key=1`);
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    if (existing.recordset.length)
      await new sql.Request(tx).query(`ALTER TABLE dbo.[${name}] DROP CONSTRAINT [${existing.recordset[0].name}]`);
    const madeNotNull = [];
    for (const c of cols) {
      const r = byName.get(c.toUpperCase());
      if (r.IS_NULLABLE === 'YES') {                                 // PK columns must be NOT NULL
        const dt = String(r.DATA_TYPE);
        const len = r.CHARACTER_MAXIMUM_LENGTH;
        const type = len != null ? `${dt}(${len === -1 ? 'MAX' : len})` : dt;
        await new sql.Request(tx).query(`ALTER TABLE dbo.[${name}] ALTER COLUMN [${c}] ${type} NOT NULL`);
        madeNotNull.push(c);
      }
    }
    if (cols.length) {
      await new sql.Request(tx).query(
        `ALTER TABLE dbo.[${name}] ADD CONSTRAINT [PK_${name}] PRIMARY KEY CLUSTERED (${cols.map(c => `[${c}]`).join(', ')})`);
    }
    await tx.commit();
    res.json({ ok: true, table: name, columns: cols, dropped: existing.recordset[0]?.name || null,
               madeNotNull, keyBytes: width });
  } catch (e) {
    try { await tx.rollback(); } catch { /* already rolled back */ }
    res.status(500).json({ error: e.message });
  }
}));

// Build a column spec (for ntBulkType/ntCoerce) from an INFORMATION_SCHEMA row.
function ntSpecFromInfo(row) {
  const dt = String(row.DATA_TYPE || '').toLowerCase();
  let type = 'NVARCHAR', length = null, precision = null, scale = null;
  if (dt === 'int' || dt === 'smallint' || dt === 'tinyint') type = 'INT';
  else if (dt === 'bigint') type = 'BIGINT';
  else if (dt === 'float' || dt === 'real') type = 'FLOAT';
  else if (dt === 'decimal' || dt === 'numeric' || dt === 'money') { type = 'DECIMAL'; precision = row.NUMERIC_PRECISION || 18; scale = row.NUMERIC_SCALE || 4; }
  else if (dt === 'date') type = 'DATE';
  else if (dt === 'datetime' || dt === 'datetime2' || dt === 'smalldatetime') type = 'DATETIME';
  else if (dt === 'bit') type = 'BIT';
  else { type = 'NVARCHAR'; const l = row.CHARACTER_MAXIMUM_LENGTH; length = (l === -1 || l == null) ? -1 : l; }
  return { name: row.COLUMN_NAME, type, length, precision, scale, nullable: row.IS_NULLABLE === 'YES' };
}

// ── POST /api/upload/new-table/upload  (multipart: file + tableName + mode) ──
// Append (mode=insert) or replace-then-insert (mode=replace) data into an
// existing registered user table. File headers are matched to table columns by
// sanitized name; values are coerced to each column's actual SQL type.
/* ─── Which columns should an UPSERT match rows on? ─────────────────────────────
   Upsert used to read `is_primary_key = 1` and nothing else. That makes it
   STRUCTURALLY UNUSABLE on any table whose primary key is a surrogate IDENTITY: no
   exported file can carry an identity value, so the key can never be matched and the
   only possible outcome is "The file is missing key column(s): ID". Twelve SPACE_PLAN
   tables are in exactly that shape — STORE_FLOOR, MIN_MAX, MODEL_CONS, NAT_MODEL,
   STORE_CAT, RESULT, … — so upsert was unreachable for all of them.

   THE FALLBACK IS DELIBERATELY NARROW. It applies ONLY when the declared PK is a
   single IDENTITY column, i.e. a key the file could not supply even in principle. When
   the PK is a real business key and the file is simply missing one of its columns, that
   is a bad file and it still errors — falling back there would silently match on the
   wrong key and overwrite the wrong rows.

   Order of preference once the fallback applies:
     1. a UNIQUE index whose every column is in the file — a real declared key;
     2. a NON-unique index whose every column is in the file AND which is VERIFIED
        unique in the target data right now.

   Step 2 is verified rather than assumed because MERGE raises error 8672 when one
   source row matches more than one target row. SPACE_PLAN_STORE_FLOOR is precisely
   this case: IX_SPSF_KEY on (ST_CD, FL) is not declared unique, yet the data is
   (1,134 rows, 1,134 distinct pairs). Probing costs one COUNT and turns a guess into
   a fact.

   Returns { keyCols, source, pk, pkIsSurrogate, candidates } — `keyCols` empty means
   nothing usable was found, and `candidates` then names the column sets that WOULD
   have worked so the error can say something actionable.
   ───────────────────────────────────────────────────────────────────────────── */
async function resolveUpsertKey(pool, tableName, availableCols) {
  const have = new Set(availableCols);
  const q = async (text) => (await pool.request()
    .input('t', sql.NVarChar, tableName).query(text)).recordset;

  const pk = (await q(`
    SELECT c.name FROM sys.index_columns ic
    JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
    JOIN sys.indexes i ON i.object_id = ic.object_id AND i.index_id = ic.index_id
    WHERE ic.object_id = OBJECT_ID('dbo.' + @t) AND i.is_primary_key = 1
      AND ic.is_included_column = 0
    ORDER BY ic.key_ordinal`)).map(r => r.name);

  // The declared PK wins whenever the file can actually supply it.
  if (pk.length && pk.every(c => have.has(c))) {
    return { keyCols: pk, source: 'primary key', pk, pkIsSurrogate: false, candidates: [] };
  }

  const identity = new Set((await q(`
    SELECT name FROM sys.columns
    WHERE object_id = OBJECT_ID('dbo.' + @t) AND is_identity = 1`)).map(r => r.name));
  // Two shapes let the fallback run. Both mean "the declared PK cannot be the match key":
  //   * a single IDENTITY column — the file could not supply it even in principle;
  //   * no PK at all — there is nothing to be faithful to, and a declared unique index
  //     is a perfectly good key. ST_FLR_SUBDIVISION is in this second shape since its
  //     PK was replaced by UX_STFS_KEY_MONTH to admit a nullable MONTH_DATE.
  const pkIsSurrogate = pk.length === 1 && identity.has(pk[0]);

  // ── A PK THAT MIXES IDENTITY WITH BUSINESS COLUMNS ──────────────────────────────
  // SPACE_PLAN_STORE_FLOOR is keyed (ID, ST_CD, FL) where ID is IDENTITY. Every export
  // omits ID — the uploader itself strips identity columns — so upsert demanded a column
  // it had already decided to ignore and could never match a single row. Adding FL to the
  // key did not help, because the check below only forgave a PK that was ENTIRELY one
  // identity column.
  // Dropping the identity part is safe only if what remains still identifies a row, so it
  // is verified unique in the data first. That guard is what stops (ID, ST_CD) collapsing
  // to ST_CD, which holds 497 distinct values across 1,184 rows and would have overwritten
  // every other floor of a store.
  const pkReal = pk.filter(c => !identity.has(c));
  if (pk.length && pkReal.length && pkReal.length < pk.length && pkReal.every(c => have.has(c))) {
    const cols = pkReal.map(c => `[${c}]`).join(', ');
    const dup = await pool.request().query(`
      SELECT TOP 1 1 AS dup FROM dbo.[${tableName}] WITH (NOLOCK)
      GROUP BY ${cols} HAVING COUNT(*) > 1`);
    if (!dup.recordset.length) {
      return {
        keyCols: pkReal,
        source: `primary key minus IDENTITY column(s) ${pk.filter(c => identity.has(c)).join(', ')}`,
        pk, pkIsSurrogate, candidates: [],
      };
    }
  }

  const canFallBack   = pkIsSurrogate || pk.length === 0;

  // Every non-PK index, with its key columns in order.
  const idx = (await q(`
    SELECT i.name, i.is_unique,
           STUFF((SELECT ',' + c.name FROM sys.index_columns ic
                  JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
                  WHERE ic.object_id = i.object_id AND ic.index_id = i.index_id
                    AND ic.is_included_column = 0
                  ORDER BY ic.key_ordinal FOR XML PATH('')), 1, 1, '') AS cols
    FROM sys.indexes i
    WHERE i.object_id = OBJECT_ID('dbo.' + @t) AND i.name IS NOT NULL AND i.is_primary_key = 0`))
    .map(r => ({ name: r.name, unique: !!r.is_unique, cols: String(r.cols || '').split(',').filter(Boolean) }))
    .filter(i => i.cols.length);

  const usable = idx.filter(i => i.cols.every(c => have.has(c)));
  const candidates = usable.map(i => i.cols.join(', '));

  if (!canFallBack) {
    // A real business key with a column missing — the file is wrong. Say so, and do NOT
    // substitute a different key: matching on something else would overwrite other rows.
    // pkIdentityCols / pkRest let the caller explain a mixed key that could not be stripped.
    return { keyCols: [], source: null, pk, pkIsSurrogate: false, candidates,
             pkIdentityCols: pk.filter(c => identity.has(c)), pkRest: pkReal };
  }

  // 1. a declared unique key the file covers
  const uniq = usable.find(i => i.unique);
  if (uniq) {
    return { keyCols: uniq.cols, source: `unique index ${uniq.name}`, pk, pkIsSurrogate, candidates };
  }

  // 2. a non-unique index the file covers, only if the data is unique on it TODAY
  for (const i of usable) {
    const cols = i.cols.map(c => `[${c}]`).join(', ');
    const dup = await pool.request().query(`
      SELECT TOP 1 1 AS dup FROM dbo.[${tableName}] WITH (NOLOCK)
      GROUP BY ${cols} HAVING COUNT(*) > 1`);
    if (!dup.recordset.length) {
      return {
        keyCols: i.cols,
        source: `index ${i.name} — not declared unique, but verified unique in the data`,
        pk, pkIsSurrogate, candidates,
      };
    }
  }
  return { keyCols: [], source: null, pk, pkIsSurrogate, candidates };
}

router.post('/new-table/upload', upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const pool = await getPool();
  await ensureUserTableRegistry(pool);

  const tableName = ntSanitizeIdent(req.body.tableName || '');
  const rawMode = String(req.body.mode || 'insert').toLowerCase();
  const mode = ['replace', 'upsert'].includes(rawMode) ? rawMode : 'insert';

  const tblExists = await pool.request().input('t', sql.NVarChar, tableName)
    .query(`SELECT COUNT(*) AS n FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME=@t AND TABLE_SCHEMA='dbo' AND TABLE_TYPE='BASE TABLE'`);
  if (!tblExists.recordset[0].n) { fs.unlink(req.file.path, () => {}); return res.status(404).json({ error: `Table ${tableName} not found.` }); }

  // Live schema (skip identity columns like _ROW_ID — they can't be inserted).
  const schema = await pool.request().input('t', sql.NVarChar, tableName).query(`
    SELECT COLUMN_NAME, DATA_TYPE, CHARACTER_MAXIMUM_LENGTH, NUMERIC_PRECISION, NUMERIC_SCALE, IS_NULLABLE,
           COLUMNPROPERTY(OBJECT_ID('dbo.'+@t), COLUMN_NAME, 'IsIdentity') AS IS_IDENTITY
    FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME=@t AND TABLE_SCHEMA='dbo' ORDER BY ORDINAL_POSITION`);
  const tableCols = schema.recordset.filter(c => !c.IS_IDENTITY).map(ntSpecFromInfo);
  if (!tableCols.length) { fs.unlink(req.file.path, () => {}); return res.status(400).json({ error: 'Table has no insertable columns.' }); }

  let parsed;
  try { parsed = await parseUploadedFile(req.file.path); }
  catch (err) { fs.unlink(req.file.path, () => {}); return res.status(422).json({ error: (err.message || 'parse failed').slice(0, 300) }); }
  fs.unlink(req.file.path, () => {});
  const { headers, rows } = parsed;

  // Match file headers → table columns by sanitized name.
  const hdrMap = {};               // sanitized -> original header
  for (const h of headers) hdrMap[ntSanitizeIdent(h)] = h;
  const matched = [];              // { col, srcHeader }
  for (const c of tableCols) if (hdrMap[c.name] != null) matched.push({ col: c, srcHeader: hdrMap[c.name] });
  const matchedNames   = matched.map(m => m.col.name);
  const unmatchedTbl   = tableCols.filter(c => !matchedNames.includes(c.name)).map(c => c.name);
  const unmatchedFile  = headers.filter(h => !matchedNames.includes(ntSanitizeIdent(h)));
  if (!matched.length) return res.status(422).json({ error: 'No file columns match this table. Headers must match the table column names.' });

  // Replace mode: clear existing rows first (TRUNCATE; fall back to DELETE).
  let cleared = 0;
  if (mode === 'replace') {
    const before = await pool.request().query(`SELECT COUNT(*) AS n FROM dbo.[${tableName}] WITH (NOLOCK)`);
    cleared = before.recordset[0].n;
    try { await pool.request().query(`TRUNCATE TABLE dbo.[${tableName}]`); }
    catch (_) { await pool.request().query(`DELETE FROM dbo.[${tableName}]`); }
  }

  // ── UPSERT: update rows whose key already exists, insert the rest ───────────
  // Plain insert cannot re-load a period that is already present — the PK rejects it
  // ("Cannot insert duplicate key … (HA10, FW_K_FUR_SLIPPER, 2026-27, jul)") — and replace
  // would wipe every other month to correct one. Upsert stages the file, then MERGEs on the
  // table's own primary key.
  if (mode === 'upsert') {
    const resolved = await resolveUpsertKey(pool, tableName, matchedNames);
    const keyCols  = resolved.keyCols;
    if (!keyCols.length) {
      const why = resolved.pkIsSurrogate
        ? `${tableName}'s primary key is ${resolved.pk.join(', ')} — an auto-generated IDENTITY `
          + `column that no exported file can carry — and no other index in the table is both `
          + `covered by your file and unique in the data.`
        : resolved.pk.length
          ? `The file is missing key column(s): `
            + `${resolved.pk.filter(k => !matchedNames.includes(k)).join(', ')}. `
            + `Upsert needs every primary-key column to match rows on.`
            + (resolved.pkIdentityCols && resolved.pkIdentityCols.length
                ? ` ${resolved.pkIdentityCols.join(', ')} is auto-generated (IDENTITY), so no file`
                  + ` can carry it; the rest of the key`
                  + `${resolved.pkRest && resolved.pkRest.length ? ` (${resolved.pkRest.join(', ')})` : ''}`
                  + ` is not unique in the table, so it cannot stand in for it.`
                : '')
          : `${tableName} has no primary key, so there is nothing to match rows on. `
            + `Set one first (Primary key -> Set), or use Insert / Replace.`;
      return res.status(400).json({
        error: why + (resolved.candidates.length
          ? ` Column sets your file DOES cover: ${resolved.candidates.join(' | ')}`
            + ` — make one of them unique, or choose it with Change primary key.`
          : ` Add the key columns to the file, or use Insert / Replace.`),
        keyCandidates: resolved.candidates,
      });
    }
    if (resolved.source !== 'primary key') {
      console.log(`[upload] ${tableName}: upsert matching on (${keyCols.join(', ')}) `
                + `via ${resolved.source} — PK ${resolved.pk.join(', ') || '(none)'} is not in the file.`);
    }

    const stage = `ZZ_UPSERT_${Date.now().toString(36).toUpperCase()}`;
    const colDdl = matched.map(m => {
      const c = m.col;
      const t = c.type === 'NVARCHAR' ? `NVARCHAR(${c.length === -1 ? 'MAX' : (c.length || 255)})`
              : c.type === 'DECIMAL'  ? `DECIMAL(${c.precision || 18},${c.scale || 4})` : c.type;
      return `[${c.name}] ${t} NULL`;
    }).join(', ');

    let staged = 0, failedU = 0;
    const errU = [];
    try {
      await pool.request().query(`CREATE TABLE dbo.[${stage}] (${colDdl})`);
      const CHUNK = 20000;
      for (let i = 0; i < rows.length; i += CHUNK) {
        const chunk = rows.slice(i, i + CHUNK);
        const tbl = new sql.Table(`dbo.[${stage}]`);
        for (const m of matched) tbl.columns.add(m.col.name, ntBulkType(m.col), { nullable: true });
        for (const r of chunk) tbl.rows.add(...matched.map(m => ntCoerce(m.col, r[m.srcHeader])));
        try { const rs = await pool.request().bulk(tbl); staged += (rs.rowsAffected ?? chunk.length); }
        catch (err) { failedU += chunk.length; errU.push(err.message); }
      }

      // A file carrying the same key twice would make MERGE fail outright
      // ("attempted to UPDATE or DELETE the same row more than once"), so collapse to the
      // LAST occurrence — the natural reading of a corrected row appearing later in a sheet.
      const keyList = keyCols.map(k => `[${k}]`).join(', ');
      const dedup = await pool.request().query(`
        WITH d AS (SELECT *, ROW_NUMBER() OVER (PARTITION BY ${keyList} ORDER BY (SELECT NULL) DESC) rn
                   FROM dbo.[${stage}])
        DELETE FROM d WHERE rn > 1`);
      const dupsCollapsed = dedup.rowsAffected?.[0] || 0;

      const setCols = matched.map(m => m.col.name).filter(n => !keyCols.includes(n));
      const onClause = keyCols.map(k => `t.[${k}] = s.[${k}]`).join(' AND ');
      const insCols = matched.map(m => `[${m.col.name}]`).join(', ');
      const insVals = matched.map(m => `s.[${m.col.name}]`).join(', ');
      const merge = `
        MERGE dbo.[${tableName}] AS t
        USING dbo.[${stage}] AS s ON ${onClause}
        ${setCols.length ? `WHEN MATCHED THEN UPDATE SET ${setCols.map(c => `t.[${c}] = s.[${c}]`).join(', ')}` : ''}
        WHEN NOT MATCHED BY TARGET THEN INSERT (${insCols}) VALUES (${insVals})
        OUTPUT $action INTO @acts;`;
      const r2 = await pool.request().query(
        `DECLARE @acts TABLE(a NVARCHAR(10)); ${merge}
         SELECT SUM(CASE WHEN a='INSERT' THEN 1 ELSE 0 END) AS ins,
                SUM(CASE WHEN a='UPDATE' THEN 1 ELSE 0 END) AS upd FROM @acts;`);
      const out = r2.recordset?.[0] || {};
      return res.json({
        tableName, mode: 'upsert', fileRows: rows.length, staged,
        inserted: out.ins || 0, updated: out.upd || 0,
        duplicateKeysInFile: dupsCollapsed, failed: failedU,
        matchedColumns: matchedNames, keyColumns: keyCols,
        keySource: resolved.source,
        unmatchedTableColumns: unmatchedTbl, unmatchedFileColumns: unmatchedFile,
        errors: errU.slice(0, 10),
      });
    } finally {
      try { await pool.request().query(`IF OBJECT_ID('dbo.[${stage}]','U') IS NOT NULL DROP TABLE dbo.[${stage}]`); }
      catch { /* staging cleanup is best-effort */ }
    }
  }

  // Bulk insert matched columns, coerced to each column's type.
  let inserted = 0, failed = 0;
  const errors = [];
  const CHUNK = 20000;
  for (let i = 0; i < rows.length; i += CHUNK) {
    const chunk = rows.slice(i, i + CHUNK);
    const tbl = new sql.Table(`dbo.[${tableName}]`);
    for (const m of matched) tbl.columns.add(m.col.name, ntBulkType(m.col), { nullable: m.col.nullable });
    for (const r of chunk) tbl.rows.add(...matched.map(m => ntCoerce(m.col, r[m.srcHeader])));
    try { const rs = await pool.request().bulk(tbl); inserted += (rs.rowsAffected ?? chunk.length); }
    catch (err) {
      failed += chunk.length;
      // Turn the raw PK violation into the actionable next step.
      errors.push(/duplicate key/i.test(err.message)
        ? `${err.message}  →  These rows already exist. Use "Update existing & insert new" to overwrite them instead of appending.`
        : err.message);
    }
  }

  try { await logUpload(pool, `TABLE_UPLOAD:${tableName}`, req.file.originalname, rows.length, inserted, failed, errors.slice(0, 50).join('\n'), failed === 0 ? 'COMPLETED' : 'PARTIAL'); } catch (_) {}

  res.json({ tableName, mode, cleared, inserted, failed, matchedColumns: matchedNames, unmatchedTableColumns: unmatchedTbl, ignoredFileHeaders: unmatchedFile, errors: errors.slice(0, 10) });
}));

/* ── FILTERING A PREVIEWED TABLE, SERVER-SIDE ────────────────────────────────
   ACROSS EVERY ROW, NOT ACROSS THE PAGE. The viewer serves a 100-row page of
   tables that run to millions of rows, so a funnel over what has already been
   fetched searches a fraction of a percent of the table and answers "no matches"
   for values that are plainly in it. That is the same failure the sort above was
   added to fix, wearing a different control.

   COLUMNS ARE A WHITELIST, resolved against INFORMATION_SCHEMA for that table and
   bracketed; VALUES are bound parameters. Nothing the caller sends is
   interpolated.

   A BLANK MEANS NULL *OR* EMPTY STRING, because the grid draws both as an empty
   cell and the user ticked what they saw. */
async function ntFilterSql(pool, name, rawFilters, req) {
  let spec = rawFilters;
  if (typeof spec === 'string') { try { spec = JSON.parse(spec); } catch (_) { spec = null; } }
  if (!spec || typeof spec !== 'object') return { clause: '', unknown: [] };

  const cols = await pool.request().input('t', sql.NVarChar, name)
    .query(`SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
             WHERE TABLE_SCHEMA='dbo' AND TABLE_NAME=@t`);
  const known = new Map(cols.recordset.map(r => [String(r.COLUMN_NAME).toUpperCase(), r.COLUMN_NAME]));

  const parts = [];
  const unknown = [];
  let i = 0;
  for (const [rawCol, rawVals] of Object.entries(spec)) {
    const col = known.get(String(rawCol || '').trim().toUpperCase());
    if (!col) { unknown.push(rawCol); continue; }
    const vals = Array.isArray(rawVals) ? rawVals : [rawVals];
    if (!vals.length) continue;                       // [] means "no filter"
    const ins = [];
    let blank = false;
    for (const v of vals) {
      if (v === null || v === undefined || String(v) === '') { blank = true; continue; }
      const p = `ntf${i}_${ins.length}`;
      req.input(p, sql.NVarChar, String(v));
      ins.push(`@${p}`);
    }
    const alt = [];
    /* CAST THE COLUMN, not the parameter: the grid renders every value as text and
       sends back what it rendered, so a numeric column compared against a string
       would fail the whole list. */
    if (ins.length) alt.push(`CAST([${col}] AS NVARCHAR(MAX)) IN (${ins.join(', ')})`);
    if (blank) alt.push(`([${col}] IS NULL OR CAST([${col}] AS NVARCHAR(MAX)) = '')`);
    if (alt.length) parts.push(`(${alt.join(' OR ')})`);
    i++;
  }
  return { clause: parts.length ? `WHERE ${parts.join(' AND ')}` : '', unknown };
}

// ── GET /api/upload/new-table/data/:name  (paginated rows of any dbo table) ──
router.get('/new-table/data/:name', asyncHandler(async (req, res) => {
  const pool = await getPool();
  const name = ntSanitizeIdent(req.params.name);
  const page  = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(500, Math.max(1, parseInt(req.query.limit, 10) || 100));
  const offset = (page - 1) * limit;

  const exists = await pool.request().input('t', sql.NVarChar, name)
    .query(`SELECT COUNT(*) AS n FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME=@t AND TABLE_SCHEMA='dbo' AND TABLE_TYPE='BASE TABLE'`);
  if (!exists.recordset[0].n) return res.status(404).json({ error: 'Table not found' });

  // ── Optional server-side sort ────────────────────────────────────────────
  // Default stays ORDER BY (SELECT NULL) — no sort — because this viewer serves EVERY
  // dbo table, including 3.9M-row ones where an unindexed sort would be far more
  // expensive than the page it returns.
  //
  // But no ordering means physical order, which is insertion order, and that makes newly
  // added rows unreachable: ST_FLR_SUBDIVISION went from 22,295 rows to 532,217 when it
  // became month-wise, and because the 22,295 older rows were written first, page 1 of
  // 5,323 was ENTIRELY the old generation. The new rows existed and looked missing. The
  // column funnels in the UI only filter the 100 rows already fetched, so there was no way
  // to reach page 224 from the grid.
  //
  // The column is validated against INFORMATION_SCHEMA and quoted, so it is a whitelist,
  // never interpolated user text.
  const sortReq = String(req.query.sort_by || '').trim();
  const sortDir = String(req.query.sort_dir || 'asc').toLowerCase() === 'desc' ? 'DESC' : 'ASC';
  let orderBy = '(SELECT NULL)';
  if (sortReq) {
    const okCol = await pool.request()
      .input('t', sql.NVarChar, name).input('c', sql.NVarChar, sortReq)
      .query(`SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
               WHERE TABLE_SCHEMA='dbo' AND TABLE_NAME=@t AND COLUMN_NAME=@c`);
    if (!okCol.recordset.length) {
      return res.status(400).json({ error: `${name} has no column "${sortReq}"` });
    }
    // NULLs last on the way up, so a nullable column sorts to the rows that HAVE a value
    // first — which is the whole point when the blanks are the legacy generation.
    orderBy = `CASE WHEN [${okCol.recordset[0].COLUMN_NAME}] IS NULL THEN 1 ELSE 0 END, `
            + `[${okCol.recordset[0].COLUMN_NAME}] ${sortDir}`;
  }

  // Two requests, because a bound parameter belongs to the request it was set on.
  const cntReq = pool.request();
  const rowReq = pool.request();
  const fA = await ntFilterSql(pool, name, req.query.filters, cntReq);
  const fB = await ntFilterSql(pool, name, req.query.filters, rowReq);
  if (fA.unknown.length) {
    return res.status(400).json({
      error: `${name} has no column ${fA.unknown.map(c => `"${c}"`).join(', ')}`,
    });
  }

  try {
    // The freshness stamp rides along with the count — the preview header shows both,
    // and asking for it in the same round trip keeps the modal to one wait.
    //
    // THE COUNT IS TAKEN UNDER THE FILTER, so the pager cannot offer pages the grid
    // has no rows for; `totalAll` keeps the unfiltered size for the header.
    const [cnt, data, stamp, all] = await Promise.all([
      cntReq.query(`SELECT COUNT(*) AS n FROM dbo.[${name}] WITH (NOLOCK) ${fA.clause}`),
      rowReq.query(`SELECT * FROM dbo.[${name}] WITH (NOLOCK) ${fB.clause}
        ORDER BY ${orderBy} OFFSET ${offset} ROWS FETCH NEXT ${limit} ROWS ONLY`),
      ntLastUpdated(pool, name),
      fA.clause
        ? pool.request().query(`SELECT COUNT(*) AS n FROM dbo.[${name}] WITH (NOLOCK)`)
        : Promise.resolve(null),
    ]);
    const columns = data.recordset.columns ? Object.keys(data.recordset.columns) : (data.recordset[0] ? Object.keys(data.recordset[0]) : []);

    // DATE columns must be formatted from their LOCAL components, never serialised as a
    // JS Date. The mssql driver hands back midnight in the server's zone, and res.json()
    // then calls toISOString() — so on an IST box 2026-08-01 goes out as
    // "2026-07-31T18:30:00.000Z" and the grid shows every date A DAY EARLY. Measured on
    // ST_FLR_SUBDIVISION.MONTH_DATE: the whole 18-month span rendered 2026-07-31 …
    // 2027-12-31 instead of 2026-08-01 … 2028-01-01.
    //
    // The full-table export at /new-table/export/:name already does exactly this, for
    // exactly this reason (see its `ymd` helper) — this path was simply never given the
    // same treatment, and nothing showed a date in it until MONTH_DATE arrived.
    //
    // Midnight-only values are dates; anything with a time component keeps its timestamp.
    const ymd = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-`
                   + `${String(d.getDate()).padStart(2, '0')}`;
    const rows = data.recordset.map(r => {
      let out = r;
      for (const k of columns) {
        const v = r[k];
        if (v instanceof Date) {
          if (out === r) out = { ...r };
          out[k] = (v.getHours() || v.getMinutes() || v.getSeconds() || v.getMilliseconds())
            ? `${ymd(v)} ${String(v.getHours()).padStart(2, '0')}:${String(v.getMinutes()).padStart(2, '0')}`
            : ymd(v);
        }
      }
      return out;
    });
    res.json({ columns, data: rows, total: cnt.recordset[0].n,
               totalAll: all ? all.recordset[0].n : cnt.recordset[0].n,
               filtered: !!fA.clause, page, limit, ...stamp });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}));

/* ── GET /api/upload/new-table/distinct/:name?column=X ───────────────────────
   The values a column actually holds, for the header funnel — over the WHOLE
   table, which is the only reason the funnel is worth having.

   CAPPED, AND THE CAP IS REPORTED, because a free-text column on a multi-million
   row table holds more distinct values than a menu should try to carry. The menu
   has a search box, so `q` narrows server-side first and the cap applies to what
   matched. */
router.get('/new-table/distinct/:name', asyncHandler(async (req, res) => {
  const pool = await getPool();
  const name = ntSanitizeIdent(req.params.name);
  const exists = await pool.request().input('t', sql.NVarChar, name)
    .query(`SELECT COUNT(*) AS n FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME=@t AND TABLE_SCHEMA='dbo' AND TABLE_TYPE='BASE TABLE'`);
  if (!exists.recordset[0].n) return res.status(404).json({ error: 'Table not found' });

  const wanted = String(req.query.column || '').trim();
  const okCol = await pool.request().input('t', sql.NVarChar, name).input('c', sql.NVarChar, wanted)
    .query(`SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
             WHERE TABLE_SCHEMA='dbo' AND TABLE_NAME=@t AND COLUMN_NAME=@c`);
  if (!okCol.recordset.length) {
    return res.status(400).json({ error: `${name} has no column "${wanted}"` });
  }
  const col = okCol.recordset[0].COLUMN_NAME;
  const limit = Math.min(5000, Math.max(1, parseInt(req.query.limit, 10) || 1000));
  const q = String(req.query.q || '').trim();

  const r = pool.request();
  let where = '';
  if (q) { r.input('q', sql.NVarChar, `%${q}%`); where = `WHERE CAST([${col}] AS NVARCHAR(MAX)) LIKE @q`; }
  try {
    // One more than the cap, so "there are more" is measured rather than assumed.
    const out = await r.query(
      `SELECT DISTINCT TOP ${limit + 1} CAST([${col}] AS NVARCHAR(MAX)) AS V
         FROM dbo.[${name}] WITH (NOLOCK) ${where} ORDER BY V`);
    const values = out.recordset.map(x => (x.V === null || x.V === undefined ? '' : String(x.V)));
    res.json({ column: col, values: values.slice(0, limit), truncated: values.length > limit });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
}));

// ── GET /api/upload/new-table/export/:name  (whole table, streamed) ──────────
//   The preview modal shows one 100-row page; this downloads everything.
//   CSV is streamed row-by-row straight to the response, so a multi-million-row table costs
//   almost no server memory and has no row ceiling — SPACE_PLAN_NAT_MODEL is ~29k rows but
//   AUTO_DISP_PLAN_MONTH_WISE_REF_DATA is ~3.9M, well past Excel's 1,048,576-row limit, which
//   is why the full export is CSV and not xlsx.
router.get('/new-table/export/:name', asyncHandler(async (req, res) => {
  const pool = await getPool();
  const name = ntSanitizeIdent(req.params.name);

  const exists = await pool.request().input('t', sql.NVarChar, name)
    .query(`SELECT COUNT(*) AS n FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME=@t AND TABLE_SCHEMA='dbo' AND TABLE_TYPE='BASE TABLE'`);
  if (!exists.recordset[0].n) return res.status(404).json({ error: 'Table not found' });

  // Format a DATE from its LOCAL components, not via toISOString(). The mssql driver hands back
  // midnight in the server's zone, so toISOString() on an IST box turns 2026-02-01 into
  // 2026-01-31T18:30Z and the sliced date is a day early — silently wrong on every date column.
  const ymd = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-`
                 + `${String(d.getDate()).padStart(2, '0')}`;
  const esc = v => {
    if (v === null || v === undefined) return '';
    if (v instanceof Date) return ymd(v);
    if (typeof v === 'boolean') return v ? 1 : 0;
    const s = String(v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${name}.csv"`);
  res.write('﻿');            // BOM so Excel reads accents correctly

  // Row-streaming request: emit each row as it arrives instead of buffering the whole set.
  const request = new sql.Request(pool);
  request.stream = true;
  let cols = null;
  let wrote = 0;

  request.on('recordset', (columns) => {
    cols = Object.keys(columns);
    res.write(cols.map(esc).join(',') + '\r\n');
  });
  request.on('row', (row) => {
    if (!cols) return;
    const ok = res.write(cols.map(c => esc(row[c])).join(',') + '\r\n');
    wrote += 1;
    // Backpressure: res.write() returning false means the socket buffer is full. Without
    // pausing, a multi-million-row table is produced far faster than it drains and the rows
    // pile up in Node's memory. Resume once the client has caught up.
    if (!ok) {
      request.pause();
      res.once('drain', () => request.resume());
    }
  });
  // Client closed the tab / cancelled the download — stop querying rather than stream to nobody.
  res.on('close', () => {
    if (!res.writableEnded) {
      try { request.cancel(); } catch (_) {}
    }
  });
  request.on('error', (err) => {
    // A cancel triggered by the client disconnecting is expected, not a failure.
    if (res.writableEnded || /cancel/i.test(err.message || '')) return;
    // Headers are already sent, so the only honest signal left is a marker in the body.
    console.error(`[new-table/export] ${name} failed after ${wrote} rows:`, err.message);
    try { res.write(`\r\n#ERROR,${esc(err.message)}\r\n`); } catch (_) {}
    try { res.end(); } catch (_) {}
  });
  request.on('done', () => {
    console.log(`[new-table/export] ${name}: ${wrote} rows streamed`);
    res.end();
  });

  request.query(`SELECT * FROM dbo.[${name}] WITH (NOLOCK)`);
}));

// ── GET /api/upload/new-table/template/:name  (blank Excel with the headers) ─
router.get('/new-table/template/:name', asyncHandler(async (req, res) => {
  const XLSX = require('xlsx');
  const pool = await getPool();
  const name = ntSanitizeIdent(req.params.name);
  const exists = await pool.request().input('t', sql.NVarChar, name)
    .query(`SELECT COUNT(*) AS n FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME=@t AND TABLE_SCHEMA='dbo' AND TABLE_TYPE='BASE TABLE'`);
  if (!exists.recordset[0].n) return res.status(404).json({ error: 'Table not found' });

  // Header = all insertable columns (skip identity like _ROW_ID).
  const c = await pool.request().input('t', sql.NVarChar, name).query(`
    SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_NAME=@t AND TABLE_SCHEMA='dbo'
      AND COLUMNPROPERTY(OBJECT_ID('dbo.'+@t), COLUMN_NAME, 'IsIdentity') <> 1
    ORDER BY ORDINAL_POSITION`);
  const headers = c.recordset.map(x => x.COLUMN_NAME);
  if (!headers.length) return res.status(400).json({ error: 'Table has no insertable columns' });

  // Data-aware template: if the table already holds rows, pre-fill ONLY the
  // primary-key column(s) — one row per existing record — so the user sees which
  // keys exist and fills the rest. Empty table (or no declared PK) → headers only.
  //
  // HARD CAP. This used to select EVERY key row unbounded, which is fine for a 3k-row
  // master and fatal for a real one: SALE_BGT_DATA at 3.8M rows x 7 columns is 26.6M
  // cells marshalled into an array-of-arrays and handed to SheetJS, which exhausts the
  // heap and the request dies with no file — the "Download Template does nothing" bug.
  // Past the cap a template full of keys is useless anyway (nobody hand-fills 3.8M rows),
  // so emit headers only and say so in a response header.
  // `?keys=0` forces headers-only at any size.
  const KEY_ROW_CAP = 50000;
  const wantKeys = String(req.query.keys ?? '1') !== '0';
  const cnt = await pool.request().query(`SELECT COUNT(*) AS n FROM dbo.[${name}]`);
  const rowCount = cnt.recordset[0].n;

  const pkq = await pool.request().input('t', sql.NVarChar, name).query(`
    SELECT kcu.COLUMN_NAME
    FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc
    JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE kcu
      ON tc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME AND tc.TABLE_SCHEMA = kcu.TABLE_SCHEMA
    WHERE tc.CONSTRAINT_TYPE = 'PRIMARY KEY' AND tc.TABLE_NAME = @t AND tc.TABLE_SCHEMA = 'dbo'
    ORDER BY kcu.ORDINAL_POSITION`);
  const pkCols = pkq.recordset.map(x => x.COLUMN_NAME).filter(pc => headers.includes(pc));

  const aoa = [headers];
  const prefill = pkCols.length && wantKeys && rowCount > 0 && rowCount <= KEY_ROW_CAP;
  if (prefill) {
    const sel = pkCols.map(pc => `[${pc}]`).join(', ');
    const d = await pool.request().query(
      `SELECT TOP ${KEY_ROW_CAP} ${sel} FROM dbo.[${name}] ORDER BY ${sel}`);
    const pkSet = new Set(pkCols);
    for (const row of d.recordset) {
      aoa.push(headers.map(h => (pkSet.has(h) ? (row[h] ?? '') : '')));
    }
  }
  res.setHeader('X-Template-Rows', String(aoa.length - 1));
  res.setHeader('X-Template-Keys',
    !pkCols.length ? 'no-primary-key'
      : !wantKeys ? 'skipped-by-request'
      : rowCount > KEY_ROW_CAP ? `skipped-too-many-rows:${rowCount}`
      : 'prefilled');

  const ws = XLSX.utils.aoa_to_sheet(aoa);
  ws['!cols'] = headers.map(h => ({ wch: Math.max(12, h.length + 2) }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, name.slice(0, 31));
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${name}_template.xlsx"`);
  res.send(buf);
}));

// ── DELETE /api/upload/new-table/:name  (only registered user tables) ────────
router.delete('/new-table/:name', asyncHandler(async (req, res) => {
  const pool = await getPool();
  await ensureUserTableRegistry(pool);
  const name = ntSanitizeIdent(req.params.name);
  const owned = await pool.request().input('t', sql.NVarChar, name)
    .query(`SELECT COUNT(*) AS n FROM dbo.USER_TABLE_REGISTRY WHERE TBL_NAME=@t`);
  if (!owned.recordset[0].n) return res.status(403).json({ error: 'Refusing to drop a table not created by this tool.' });
  await pool.request().query(`DROP TABLE IF EXISTS dbo.[${name}]`);
  await pool.request().input('t', sql.NVarChar, name).query(`DELETE FROM dbo.USER_TABLE_REGISTRY WHERE TBL_NAME=@t`);
  res.json({ dropped: true, tableName: name });
}));

// ════════════════════════════════════════════════════════════════════════════
//  NATIONAL MODEL IMPORTER  →  dbo.SPACE_PLAN_NAT_MODEL (dimension-aware, long form)
//  Forwards the uploaded file to ml-engine, which detects the file's dimension
//  (FLAT / STATE / WINTER / STATE_PUJA), unpivots the model columns and loads it
//  tagged with the period.
// ════════════════════════════════════════════════════════════════════════════
router.post('/national-model', upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  // Months this file covers (multi-select in the UI). The engine stores PERIOD = the month,
  // so a quarter can arrive as two files (JUL+AUG, then SEP) without the second wiping the first.
  const FY_MONTHS = ['APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC','JAN','FEB','MAR'];
  const months = [...new Set(String(req.body.months || '').toUpperCase().split(/[^A-Z]+/)
    .map(m => m.slice(0, 3)).filter(m => FY_MONTHS.includes(m)))];
  let period = String(req.body.period || '').toUpperCase().replace(/[^A-Z0-9 \-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 30);
  if (!period && !months.length) {
    const base = (req.file.originalname || '').replace(/\.[^.]+$/, '');
    period = base.toUpperCase().replace(/[^A-Z0-9 \-]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 30) || 'DEFAULT';
  }
  const ML = process.env.ML_ENGINE_URL || 'http://localhost:8188';
  try {
    const pyRes = await fetch(`${ML}/nat-model/import`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file_path: req.file.path, period, months }),
      signal: AbortSignal.timeout(30 * 60 * 1000),
    });
    // Read as TEXT first, then parse. A FastAPI 500 has a plain-text body ("Internal Server
    // Error"), and calling .json() on that threw inside this handler — the browser then showed
    //   Unexpected token 'I', "Internal S"... is not valid JSON
    // which hid the real cause. Surface the body instead.
    const raw = await pyRes.text();
    let data = null;
    try { data = raw ? JSON.parse(raw) : null; } catch (_) { data = null; }
    fs.unlink(req.file.path, () => {});
    if (!data) {
      return res.status(502).json({
        error: `Import engine returned a non-JSON response (HTTP ${pyRes.status}): `
             + `${raw.slice(0, 300) || '(empty body)'}`,
      });
    }
    if (!pyRes.ok || !data.ok) return res.status(pyRes.ok ? 422 : 500).json({ error: data.detail || data.error || 'National Model import failed' });
    try { const pool = await getPool(); await logUpload(pool, `NAT_MODEL:${data.period}`, req.file.originalname, data.rows, data.rows, 0, '', 'COMPLETED'); } catch (_) {}
    res.json(data);
  } catch (err) {
    fs.unlink(req.file.path, () => {});
    res.status(500).json({ error: err.message });
  }
}));

// ════════════════════════════════════════════════════════════════════════════
//  STATE-SSN MODEL CONT% IMPORTER  →  dbo.STATE_SSN_MODEL + dbo.STATE_SSN_MODEL_REF
//  Same forward-the-path shape as /national-model above: multer writes the workbook
//  to uploads/, we hand ml-engine the PATH (the two services share the filesystem),
//  and delete the temp file either way.
//
//  Two things differ, and both matter to the card that calls this:
//    * `reconcileOnly` runs the whole parse + engine + validation and writes NOTHING.
//      The UI offers it as "Check file" so a planner can read the validation panel
//      before touching a live period.
//    * A 422 here carries a STRUCTURED body (validation + reconciliation), not just a
//      message. It is forwarded whole rather than flattened to `error`, because the
//      panel renders per-state findings. `error` is still set for older callers.
//
//  These tables are deliberately NOT named SPACE_PLAN_* and nothing in the space plan
//  reads them — see db-scripts/315_state_ssn_model.sql.
// ════════════════════════════════════════════════════════════════════════════
router.post('/state-ssn-model', upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  // The sheet carries its plan period only in a title banner ("MAJ_CAT MODEL JUL TO SEP
  // 2026"); the engine parses that and uses it when the caller sends none, so loading Q3
  // never wipes Q2 by landing on a shared DEFAULT.
  const period = String(req.body.period || '').toUpperCase()
    .replace(/[^A-Z0-9 \-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 30);
  const reconcileOnly = ['1', 'true', 'yes'].includes(String(req.body.reconcileOnly || '').toLowerCase());
  const ML = process.env.ML_ENGINE_URL || 'http://localhost:8188';
  try {
    const pyRes = await fetch(`${ML}/state-ssn-model/import`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file_path: req.file.path, period,
                             reconcile_only: reconcileOnly,
                             saved_by: req.user?.username || 'system' }),
      signal: AbortSignal.timeout(30 * 60 * 1000),
    });
    // TEXT first, then parse — a FastAPI 500 has a plain-text body, and calling .json()
    // on it is what used to surface in the browser as
    //   Unexpected token 'I', "Internal S"... is not valid JSON
    const raw = await pyRes.text();
    let data = null;
    try { data = raw ? JSON.parse(raw) : null; } catch (_) { data = null; }
    fs.unlink(req.file.path, () => {});
    if (!data) {
      return res.status(502).json({
        error: `Import engine returned a non-JSON response (HTTP ${pyRes.status}): `
             + `${raw.slice(0, 300) || '(empty body)'}`,
      });
    }
    if (!pyRes.ok) {
      // FastAPI wraps our payload in `detail`. A refused load's detail is an OBJECT
      // carrying the validation summary — forward it whole so the panel can render it.
      const d = data.detail;
      const body = (d && typeof d === 'object') ? d : {};
      return res.status(pyRes.status).json({
        ...body,
        error: (typeof d === 'string' ? d : (body.message || data.error || 'STATE-SSN MODEL import failed')),
      });
    }
    if (!reconcileOnly) {
      try {
        const pool = await getPool();
        await logUpload(pool, `STATE_SSN_MODEL:${data.period}`, req.file.originalname,
                        data.model_rows + data.ref_rows, data.model_rows + data.ref_rows,
                        0, '', 'COMPLETED');
      } catch (_) {}
    }
    res.json(data);
  } catch (err) {
    fs.unlink(req.file.path, () => {});
    res.status(500).json({ error: err.message });
  }
}));

// ════════════════════════════════════════════════════════════════════════════
//  GM MIN/MAX IMPORTER  →  dbo.SPACE_PLAN_GM_MIN_MAX_MONTH  (month-wise, long form)
//  The single source of all four GM columns in Fixture Core: GM MIN, GM MAX,
//  GM MIN DIMAPUR, GM MAX DIMAPUR. Forwards to ml-engine, which accepts either the
//  wide planners' workbook (a month date over each block of four columns) or the
//  long ALL_MONTHS export, and replaces only the months the file carries.
// ════════════════════════════════════════════════════════════════════════════
router.post('/gm-min-max', upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const ML = process.env.ML_ENGINE_URL || 'http://localhost:8188';
  try {
    const pyRes = await fetch(`${ML}/gm-min-max/import`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file_path: req.file.path }),
      signal: AbortSignal.timeout(30 * 60 * 1000),
    });
    // Read as text then parse: a FastAPI 500 has a plain-text body, and calling .json()
    // on it throws here and surfaces in the browser as an unreadable JSON parse error.
    const raw = await pyRes.text();
    let data = null;
    try { data = raw ? JSON.parse(raw) : null; } catch (_) { data = null; }
    fs.unlink(req.file.path, () => {});
    if (!data) {
      return res.status(502).json({
        error: `Import engine returned a non-JSON response (HTTP ${pyRes.status}): `
             + `${raw.slice(0, 300) || '(empty body)'}`,
      });
    }
    if (!pyRes.ok || !data.ok) {
      return res.status(pyRes.ok ? 422 : 500)
                .json({ error: data.detail || data.error || 'GM MIN/MAX import failed' });
    }
    try {
      const pool = await getPool();
      await logUpload(pool, 'SPACE_PLAN_GM_MIN_MAX_MONTH', req.file.originalname,
                      data.rows, data.rows, 0, '', 'COMPLETED');
    } catch (_) {}
    res.json(data);
  } catch (err) {
    fs.unlink(req.file.path, () => {});
    res.status(500).json({ error: err.message });
  }
}));

// ════════════════════════════════════════════════════════════════════════════
//  ST-MAJ CAT FIX IMPORTER  →  dbo.SPACE_PLAN_ST_MAJCAT_FIX  (month-wise, long form)
//  Reads ONLY the SUMMARY sheet of the planners' V-0060 ST-MAJ_CAT DISP workbook
//  (ST CD x MAJ-CAT x SSN, then one FIX column per month) and unpivots it on the
//  engine. Replaces only the months the file carries.
//  The 30-minute timeout is not padding: the source sheet is ~292 k rows and
//  unpivots to ~4.1 M, so this is minutes of work, not seconds.
// ════════════════════════════════════════════════════════════════════════════
router.post('/st-majcat-fix', upload.single('file'), asyncHandler(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const ML = process.env.ML_ENGINE_URL || 'http://localhost:8188';
  try {
    const pyRes = await fetch(`${ML}/st-majcat-fix/import`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file_path: req.file.path }),
      signal: AbortSignal.timeout(30 * 60 * 1000),
    });
    // Read as text then parse — a FastAPI 500 returns plain text, and .json() on that
    // throws here and reaches the browser as an unreadable parse error.
    const raw = await pyRes.text();
    let data = null;
    try { data = raw ? JSON.parse(raw) : null; } catch (_) { data = null; }
    fs.unlink(req.file.path, () => {});
    if (!data) {
      return res.status(502).json({
        error: `Import engine returned a non-JSON response (HTTP ${pyRes.status}): `
             + `${raw.slice(0, 300) || '(empty body)'}`,
      });
    }
    if (!pyRes.ok || !data.ok) {
      return res.status(pyRes.ok ? 422 : 500)
                .json({ error: data.detail || data.error || 'ST-MAJ CAT FIX import failed' });
    }
    try {
      const pool = await getPool();
      await logUpload(pool, 'SPACE_PLAN_ST_MAJCAT_FIX', req.file.originalname,
                      data.rows, data.rows, 0, '', 'COMPLETED');
    } catch (_) {}
    res.json(data);
  } catch (err) {
    fs.unlink(req.file.path, () => {});
    res.status(500).json({ error: err.message });
  }
}));

// ST-MAJ CAT FIX — months currently loaded, for the card's LOADED strip.
router.get('/st-majcat-fix/months', asyncHandler(async (req, res) => {
  const ML = process.env.ML_ENGINE_URL || 'http://localhost:8188';
  try {
    const pyRes = await fetch(`${ML}/st-majcat-fix/months`, { signal: AbortSignal.timeout(120000) });
    const raw = await pyRes.text();
    let data = null;
    try { data = raw ? JSON.parse(raw) : null; } catch (_) { data = null; }
    res.json(data || { ok: false, months: [] });
  } catch (e) {
    res.json({ ok: false, months: [], error: String(e.message || e) });
  }
}));

// GM MIN/MAX — months currently loaded, for the card's LOADED strip.
router.get('/gm-min-max/months', asyncHandler(async (req, res) => {
  const ML = process.env.ML_ENGINE_URL || 'http://localhost:8188';
  try {
    const pyRes = await fetch(`${ML}/gm-min-max/months`, { signal: AbortSignal.timeout(120000) });
    const raw = await pyRes.text();
    let data = null;
    try { data = raw ? JSON.parse(raw) : null; } catch (_) { data = null; }
    res.json(data || { ok: false, months: [] });
  } catch (e) {
    // Engine down / table absent → the card just shows no LOADED strip.
    res.json({ ok: false, months: [], error: String(e.message || e) });
  }
}));

// National Model periods — served directly from SQL via the Node (mssql) pool.
// Previously this proxied to the ML engine (Python/pyodbc); that fails on hosts
// without "ODBC Driver 17 for SQL Server" installed. The Node mssql driver is
// pure JS and uses the same DB connection that already works for everything else.
router.get('/national-model/periods', asyncHandler(async (req, res) => {
  try {
    const pool = await getPool();
    // Each month is imported as REPLACE (the month's rows are deleted, then re-inserted),
    // so MAX(CREATED_AT) within a PERIOD is exactly when that month was last loaded — not
    // when the table was first built. Probed rather than assumed: db-scripts/24 declares
    // CREATED_AT, but a deployment that predates it would otherwise take the whole chip
    // strip down with an "invalid column name" instead of just losing the timestamp.
    const hasTs = await pool.request()
      .query(`SELECT COL_LENGTH('dbo.SPACE_PLAN_NAT_MODEL','CREATED_AT') AS n`);
    const tsCol = hasTs.recordset[0].n != null;
    const r = await pool.request().query(`
      SELECT PERIOD,
             MAX(DIM_TYPE) AS DIM_TYPE,
             COUNT(*) AS n,
             COUNT(DISTINCT DIM_KEY) AS dimkeys,
             COUNT(DISTINCT CONCAT(DIV,'|',SUB_DIV,'|',ISNULL(MAJ_CAT,''),'|',SSN)) AS cats
             ${tsCol ? ', MAX(CREATED_AT) AS LOADED_AT' : ''}
      FROM dbo.SPACE_PLAN_NAT_MODEL WITH (NOLOCK)
      GROUP BY PERIOD
      ORDER BY PERIOD
    `);
    res.json(r.recordset.map(row => ({
      period: row.PERIOD, dim_type: row.DIM_TYPE, rows: row.n,
      dimKeys: row.dimkeys, categories: row.cats,
      // Sent as a formatted LOCAL string, never a Date: res.json() would call
      // toISOString() on it and an IST 09:41 load would reach the browser as 04:11Z.
      loadedAt: localStamp(row.LOADED_AT),
    })));
  } catch (e) {
    // Table missing / transient error → empty list (matches prior behaviour, no 500).
    req.log?.warn?.(`[national-model/periods] query failed: ${e.message}`);
    res.json([]);
  }
}));

// National Model TEMPLATE — a ready-to-fill NAT-MODEL workbook for a given shape.
// The importer requires TWO header rows (row 1 = group banner, row 2 = column
// labels) and reads the fixed columns BY POSITION: SEG, DIV, SUB DIV, MAJ CAT,
// SSN, MAJ-STS, MIN, MAXI — then the model dimension columns. The `shape` chooses
// those model columns so the file auto-detects as FLAT / STATE / WINTER / STATE_PUJA.
router.get('/national-model/template', asyncHandler(async (req, res) => {
  const XLSX = require('xlsx');
  const shape = String(req.query.shape || 'flat').toLowerCase();
  const FIXED = ['SEG', 'DIV', 'SUB DIV', 'MAJ CAT', 'SSN', 'MAJ-STS', 'MIN', 'MAXI'];

  // The live winter bands, exactly as ST_MASTER.WINTER_GROUP spells them. The template used
  // to invent its own ('W<=15', 'W>15 W<=25', 'W>25'), which match no store on this database —
  // a file filled from that template resolves for nobody and silently loads zeros.
  const WBANDS = ['W<=20%', 'W>20%', 'W>30%', 'W>40%', 'W>60%'];

  // `groups` is PER COLUMN, not one banner for the block: winter_puja needs NON PUJA over the
  // first five bands and PUJA over the repeat, which is what makes the importer read it as a
  // combined dimension (the banner is also what its de-dupe splits the repeated labels on).
  const SHAPES = {
    flat:        { cols: ['NAT MODEL'],                                    group: '' },
    state:       { cols: ['MAHARASHTRA', 'GUJARAT', 'KARNATAKA', 'WEST BENGAL'], group: '' },
    winter:      { cols: WBANDS,                                           group: '' },
    state_puja:  { cols: ['WEST BENGAL', 'ODISHA', 'ASSAM'],               group: 'PUJA' },
    winter_puja: { cols: [...WBANDS, ...WBANDS],
                   groups: [...WBANDS.map(() => 'NON PUJA'), ...WBANDS.map(() => 'PUJA')] },
  };
  const spec = SHAPES[shape] || SHAPES.flat;

  // Row 0 = group banner (blank over fixed cols; e.g. "PUJA" over the model block for state x puja).
  const banners = spec.groups || spec.cols.map(() => spec.group || '');
  const row0 = [...new Array(FIXED.length).fill(''), ...banners];
  // Row 1 = the detailed column labels the importer reads (falls back to row 0 if a cell is blank).
  const row1 = [...FIXED, ...spec.cols];

  // Two illustrative data rows so the expected layout is unmistakable.
  const modelVals = (base) => spec.cols.map((_, i) => base[i % base.length]);
  const ex1 = ['APPAREL', 'MENS',   'SHIRTS', 'FORMAL SHIRTS',  'AW', 'A', 2, 8,  ...modelVals([4, 3, 5, 2])];
  const ex2 = ['APPAREL', 'WOMENS', 'KURTIS', 'PRINTED KURTIS', 'AW', 'A', 3, 12, ...modelVals([6, 4, 5, 3])];

  // Data-aware: if National Model rows already exist for this shape's dimension
  // type, pre-fill ONLY the category key columns — DIV, SUB DIV, MAJ CAT, SSN at
  // positions 1..4 (one row per distinct category) — leaving SEG, MAJ-STS, MIN,
  // MAXI and the model columns blank. (SEG / MAJ-STS aren't stored in
  // SPACE_PLAN_NAT_MODEL; DIM_TYPE maps to the shape.) Empty / missing table →
  // keep the two illustrative example rows.
  const width = row1.length;
  let dataRows = [ex1, ex2];
  try {
    const pool = await getPool();
    const d = await pool.request().input('dt', sql.NVarChar, shape.toUpperCase()).query(`
      SELECT DISTINCT DIV, SUB_DIV, MAJ_CAT, SSN
      FROM dbo.SPACE_PLAN_NAT_MODEL WITH (NOLOCK)
      WHERE UPPER(DIM_TYPE) = @dt
      ORDER BY DIV, SUB_DIV, MAJ_CAT, SSN`);
    if (d.recordset.length) {
      dataRows = d.recordset.map(r => {
        const row = new Array(width).fill('');
        row[1] = r.DIV ?? ''; row[2] = r.SUB_DIV ?? ''; row[3] = r.MAJ_CAT ?? ''; row[4] = r.SSN ?? '';
        return row;
      });
    }
  } catch (_) { /* table missing → fall back to example rows */ }

  const ws = XLSX.utils.aoa_to_sheet([row0, row1, ...dataRows]);
  ws['!cols'] = row1.map(h => ({ wch: Math.max(10, String(h).length + 2) }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, `NAT_MODEL_${shape}`.slice(0, 31).toUpperCase());
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="NAT_MODEL_${shape}_template.xlsx"`);
  res.send(buf);
}));

/* ── GET /space-plan-master/template?kind=… ──────────────────────────────────
   Ready-to-fill workbooks for the three Space Plan month-wise importers that had
   no template: GM MIN / MAX, ST-MAJ CAT FIX and BGT Data. National Model already
   has its own route above; this one covers the rest of the SP Masters page.

   EVERY HEADER BELOW IS COPIED FROM THE PARSER, NOT FROM THE UI DESCRIPTION.
   A template whose labels are merely plausible is worse than none: the importers
   locate their header row and their month block BY THESE LABELS, so a near-miss
   ('MAJ CAT' where the parser wants 'MAJ-CAT') produces a file that uploads and
   then fails, or worse, one that parses with the wrong column as the key. The
   parser each label came from is named at its definition.

   MONTHS ARE REAL DATE CELLS, not strings. All three parsers find their month
   block by asking whether a header cell IS a date — bgt_data._sheet_layout takes
   the first date header as the start of the block, st_majcat_fix reads month cells
   to the right of SSN, and gm_min_max._as_date accepts a datetime and folds it to
   the first of that month. A text header like 'Aug-26' is accepted by GM (it
   parses '%b-%y') but NOT by the other two, so writing dates keeps one rule.
   Month-END dates are written because that is what the planners' own workbooks
   carry (st_majcat_fix's docstring records 46265 = 2026-08-31) and every consumer
   normalises to the first of the month anyway.
   ------------------------------------------------------------------------- */
router.get('/space-plan-master/template', asyncHandler(async (req, res) => {
  const XLSX = require('xlsx');
  const kind = String(req.query.kind || '').toLowerCase().replace(/[^a-z_]/g, '');

  // Month-end Date cells for a fiscal year, in fiscal order (Apr … Mar). `fy` is the
  // 'YYYY-YY' label the rest of the module uses; anything unparseable falls back to the
  // FY containing today, so a template is never empty because of a bad query string.
  const fyStart = (() => {
    const m = /^(\d{4})/.exec(String(req.query.fy || ''));
    if (m) return parseInt(m[1], 10);
    const now = new Date();
    return now.getMonth() + 1 >= 4 ? now.getFullYear() : now.getFullYear() - 1;
  })();
  const monthCount = Math.min(24, Math.max(1, parseInt(req.query.months, 10) || 12));

  /* MONTH HEADERS ARE WRITTEN AS EXACT INTEGER EXCEL SERIALS, not JS Dates, and this
     is the one decision in this route that was arrived at by testing rather than by
     reading. Handing aoa_to_sheet a JS Date makes it derive the serial through the
     server's LOCAL timezone, and neither available choice survives all four parsers:

       local midnight -> a whole serial one day EARLY on any east-of-Greenwich box
                         (measured here, IST +05:30: 30-Apr was written as 29-Apr)
       local noon     -> the right calendar day, but a serial ending in ~.52, and
                         handleStFlrSubdivisionMonthUpload does Math.round(raw) on it
                         (spacePlan.js:479) — which rounds UP into the next month, so
                         a 12-month April..March template parsed as May..April.

     Computing the serial from Date.UTC removes the timezone from the arithmetic
     entirely and yields a whole number, which every consumer reads correctly:
       · spacePlan.js:478 wants `typeof raw === 'number' && raw >= 20000` — a serial IS
         what it wants, and Math.round of an integer is a no-op;
       · bgt_data._sheet_layout wants isinstance(h, date) — openpyxl returns a datetime
         for a numeric cell carrying a DATE number format, which is why `z` is stamped
         on these cells below rather than left as General;
       · st_majcat_fix._month_start and gm_min_max._as_date both accept Excel serials
         explicitly.
     Day 0 of the next month is the last day of this one, and it rolls the year over. */
  const EXCEL_EPOCH_UTC = Date.UTC(1899, 11, 30);
  const DATE_FMT = 'dd-mmm-yyyy';
  const monthEnds = Array.from({ length: monthCount }, (_, i) => {
    const end = new Date(Date.UTC(fyStart, 3 + i + 1, 0));   // 0-based March + 1 = April
    return Math.round((end.getTime() - EXCEL_EPOCH_UTC) / 86400000);
  });
  const fyLabel = `${fyStart}-${String(fyStart + 1).slice(-2)}`;

  const wb = XLSX.utils.book_new();
  /* `dateRows` names the row indices whose month serials must carry a DATE number
     format. Without it those cells are plain numbers: Excel shows 46142 instead of
     30-Apr-2026, and openpyxl hands bgt_data a float where it tests for a date, so
     _sheet_layout raises "no date headers found". Restricted to the header rows on
     purpose — a data cell can legitimately hold a number above the serial threshold
     (the SALE-V examples are 45000), and formatting one as a date would be wrong. */
  const addSheet = (name, aoa, widths, dateRows = []) => {
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    ws['!cols'] = widths;
    for (const r of dateRows) {
      for (let c = 0; c < (aoa[r] || []).length; c++) {
        const cell = ws[XLSX.utils.encode_cell({ r, c })];
        if (cell && cell.t === 'n' && cell.v >= 20000) cell.z = DATE_FMT;
      }
    }
    XLSX.utils.book_append_sheet(wb, ws, name.slice(0, 31));
  };
  let fileName;

  if (kind === 'gm_min_max') {
    /* ml-engine/app/routes/gm_min_max_import.py — WIDE shape.
       FIXED = 5 and the five key columns are read BY POSITION (:181-187):
         0 SEG · 1 REV DIV · 2 NEW SUB DIV · 3 MAJ CAT · 4 SSN
       so their order matters and their spelling does not. From column 6 on, row 2
       carries the four labels in LABELS (:48-51) and row 1 carries the month date
       over the START of each block — a new block begins at every date cell (:160-163). */
    const FIXED = ['SEG', 'REV DIV', 'NEW SUB DIV', 'MAJ CAT', 'SSN'];
    const GM = ['GM MIN', 'GM MAX', 'GM MIN DIMAPUR', 'GM MAX DIMAPUR'];
    const row0 = [...FIXED.map(() => '')];
    const row1 = [...FIXED];
    for (const d of monthEnds) {
      row0.push(d, '', '', '');                   // date over the first cell of the block
      row1.push(...GM);
    }
    const width = row1.length;

    // Data-aware, and cheap here because this master is CATEGORY grain: 422 rows, not
    // 292k. Pre-fills the five key columns only and leaves every GM cell blank, so the
    // planner fills numbers rather than re-typing the category list.
    let dataRows = null;
    try {
      const pool = await getPool();
      const d = await pool.request().query(`
        SELECT DISTINCT SEG, DIV, SUB_DIV, MAJ_CAT, SSN
        FROM dbo.SPACE_PLAN_GM_MIN_MAX_MONTH WITH (NOLOCK)
        WHERE MAJ_CAT IS NOT NULL AND LTRIM(RTRIM(MAJ_CAT)) <> ''
        ORDER BY SEG, DIV, SUB_DIV, MAJ_CAT, SSN`);
      if (d.recordset.length) {
        dataRows = d.recordset.map(r => {
          const row = new Array(width).fill('');
          row[0] = r.SEG ?? ''; row[1] = r.DIV ?? ''; row[2] = r.SUB_DIV ?? '';
          row[3] = r.MAJ_CAT ?? ''; row[4] = r.SSN ?? '';
          return row;
        });
      }
    } catch (_) { /* table missing → example rows below */ }
    if (!dataRows) {
      const ex = (seg, div, sub, cat, ssn, vals) => {
        const row = [seg, div, sub, cat, ssn];
        for (let i = 0; i < monthEnds.length; i++) row.push(...vals);
        return row;
      };
      dataRows = [
        ex('GM', 'LS', 'LS', 'LS_FACE SCRUB', 'AW', [2, 8, 1, 4]),
        ex('APP', 'MENS', 'SHIRTS', 'M_SHIRT_FS', 'AW', [3, 12, 2, 6]),
      ];
    }
    addSheet('GM MIN MAX', [row0, row1, ...dataRows],
      row1.map(h => ({ wch: Math.max(10, String(h).length + 2) })),
      [0]);                                   // row 0 carries the month serials
    fileName = `GM_MIN_MAX_${fyLabel}_template.xlsx`;

  } else if (kind === 'st_majcat_fix') {
    /* ml-engine/app/routes/st_majcat_fix_import.py.
       SHEET = 'SUMMARY' and nothing else is read (:39). The header row is located by
       col 0 == 'ST CD' AND col 1 == 'MAJ-CAT' within the first 40 rows (:132-133), so
       the sheet name and those two exact labels are what make the file parse at all.
       Month cells are read from column index 3 onwards (:141), i.e. to the right of SSN.
       No pre-fill: this master is store x category x season, ~292k rows on the live
       file, which is a template nobody can open comfortably. */
    const row0 = ['ST CD', 'MAJ-CAT', 'SSN', ...monthEnds];
    const ex1 = ['HA10', 'M_SHIRT_FS', 'AW', ...monthEnds.map(() => 24)];
    const ex2 = ['HB20', 'L_KURTI_FS', 'AW', ...monthEnds.map(() => 36)];
    addSheet('SUMMARY', [row0, ex1, ex2],
      row0.map((h, i) => ({ wch: i < 3 ? 14 : 12 })),
      [0]);
    fileName = `ST_MAJCAT_FIX_${fyLabel}_template.xlsx`;

  } else if (kind === 'bgt_data') {
    /* ml-engine/app/routes/bgt_data.py.
       TWO sheets, SALE-Q and SALE-V (:34-35), merged by (ST_CD, MAJ_CAT). The key
       columns are found BY NAME among the headers before the first DATE header
       (_sheet_layout :86-99): ST-CD from STCD/STORECD/STORE, MAJ-CAT from
       MAJCAT/MAJORCAT/MAJCATEGORY, compared with punctuation stripped. ST-NM is
       optional — the parser handles the shape without it — but it is included here
       because the planners' own SALE V-Q workbook carries it.
       No pre-fill, for the same reason as ST-MAJ CAT FIX. */
    const hdr = ['ST-CD', 'ST-NM', 'MAJ-CAT', ...monthEnds];
    const widths = hdr.map((h, i) => ({ wch: i < 3 ? 16 : 12 }));
    for (const [sheet, q] of [['SALE-Q', 120], ['SALE-V', 45000]]) {
      addSheet(sheet, [
        hdr,
        ['HA10', 'AGRA', 'M_SHIRT_FS', ...monthEnds.map(() => q)],
        ['HB20', 'KANPUR', 'L_KURTI_FS', ...monthEnds.map(() => q)],
      ], widths, [0]);
    }
    fileName = `BGT_DATA_SALE_V_Q_${fyLabel}_template.xlsx`;

  } else if (kind === 'st_flr_subdiv') {
    /* planning-service/src/routes/spacePlan.js::handleStFlrSubdivisionMonthUpload —
       the only one of these four parsed in NODE, not ml-engine, which is why its rules
       differ from the three above and why they are restated here.

       SHEET: the first name matching /MONTH/i, else sheet 1 (:444) — 'MONTH-WISE'.
       HEADER ROW: found by a cell reading ST-CD / ST_CD / STCD (:450), so the title and
         F.Y rows above it are expected rather than tolerated.
       COLUMNS BY NAME (:458-462), not position: ST-CD, ST-NM, SEG, DIV, and
         NEW SUB DIV / SUB DIV / SUB_DIV / SUBDIV. Only ST-CD, DIV and SUB DIV are
         REQUIRED (:463) — ST-NM and SEG may be absent.

       MONTHS MUST BE EXCEL SERIALS, NOT TEXT, and this is the one that would silently
       produce an empty load: the sheet is read with cellDates:false and a header cell
       is taken as a month only when `typeof raw === 'number' && raw >= 20000` (:478).
       A Date written by aoa_to_sheet is stored as exactly that serial, so real Date
       cells are correct here — but a 'Aug-26' string would be skipped and the upload
       would 422 with "No month columns found".

       THE F.Y BAND IS INCLUDED DELIBERATELY. The nearest row within 4 above the header
       carrying a 'YYYY-YY' cell is AUTHORITATIVE for the year, per column (:468-486):
       the real workbook has month headers whose years disagree with it, and the parser
       re-dates them and counts the corrections. Writing the band means a planner who
       edits a month header cannot silently shift a month into the wrong fiscal year,
       and it makes the template the same shape as the file it replaces. The years below
       already agree with the band, so a clean fill reports zero corrections. */
    const FIXED = ['ST-CD', 'ST-NM', 'SEG', 'DIV', 'NEW SUB DIV'];
    const title = [`MONTH ST-FLR MASTER — MONTH-WISE (${fyLabel})`];
    const fyBand = [...FIXED.map(() => ''), ...monthEnds.map(() => fyLabel)];
    const header = [...FIXED, ...monthEnds];

    // Data-aware and worth it here: this master de-duplicates to ~28k rows (the card
    // says ~218k source rows collapse to ~28k), so the real key list is a usable
    // template. Capped anyway — a template is for filling in, not for bulk export.
    let dataRows = null;
    try {
      const pool = await getPool();
      const d = await pool.request().query(`
        SELECT DISTINCT TOP (30000) ST_CD, SEG, DIV, SUB_DIV
        FROM dbo.ST_FLR_SUBDIVISION WITH (NOLOCK)
        WHERE ST_CD IS NOT NULL AND DIV IS NOT NULL AND SUB_DIV IS NOT NULL
        ORDER BY ST_CD, SEG, DIV, SUB_DIV`);
      if (d.recordset.length) {
        dataRows = d.recordset.map(r => [
          r.ST_CD ?? '', '', r.SEG ?? '', r.DIV ?? '', r.SUB_DIV ?? '',
          ...monthEnds.map(() => ''),     // floors left blank — that is what is being filled
        ]);
      }
    } catch (_) { /* table missing → example rows below */ }
    if (!dataRows) {
      // The floor tokens the parser passes through verbatim (_flrToken :429-433):
      // a plain floor, a split placement, the -1 sentinel and NA for "not that month".
      dataRows = [
        ['HA10', 'AGRA',   'APP', 'MENS',   'SHIRTS', ...monthEnds.map((_, i) => (i % 4 === 3 ? 'NA' : '1'))],
        ['HA10', 'AGRA',   'GM',  'LS',     'LS',     ...monthEnds.map(() => '0&1')],
        ['HB20', 'KANPUR', 'APP', 'LADIES', 'KURTIS', ...monthEnds.map((_, i) => (i % 5 === 4 ? '-1' : '0'))],
      ];
    }
    addSheet('MONTH-WISE', [title, fyBand, header, ...dataRows],
      header.map((h, i) => ({ wch: i < FIXED.length ? 16 : 11 })),
      [2]);                                   // row 2 is the header with the serials
    fileName = `MONTH_ST_FLR_MASTER_${fyLabel}_template.xlsx`;

  } else {
    return res.status(400).json({
      error: 'unknown template kind',
      expected: ['gm_min_max', 'st_majcat_fix', 'bgt_data', 'st_flr_subdiv'],
    });
  }

  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
  res.send(buf);
}));

module.exports = router;
