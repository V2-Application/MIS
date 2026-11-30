/**
 * docs.js — serves the project documentation library out of the repo's docs/ folder.
 *
 * WHY A ROUTE AND NOT frontend/public: docs/ is where the documents are written and
 * version-controlled, and several of them are .docx / .xlsx that a generator script
 * rewrites. Copying them into frontend/public meant two trees that drifted apart (the
 * public copies sat 5 weeks stale). Serving the real folder keeps ONE source of truth.
 *
 * SECURITY: the only filenames this route will ever open are the ones declared in
 * docs/manifest.json. A request for anything else 404s before it touches the disk, so
 * path traversal ('../../.env') is not merely sanitised — it is unrepresentable.
 */
const express      = require('express');
const asyncHandler = require('express-async-handler');
const fs           = require('fs');
const fsp          = require('fs/promises');
const path         = require('path');
const { requireAuth } = require('../middleware/auth');

const router = express.Router();

// planning-service/src/routes/docs.js → ../../../docs
const DOCS_DIR      = path.resolve(__dirname, '..', '..', '..', 'docs');
const MANIFEST_PATH = path.join(DOCS_DIR, 'manifest.json');

const MIME = {
  md:   'text/markdown; charset=utf-8',
  html: 'text/html; charset=utf-8',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pdf:  'application/pdf',
};

/**
 * Read + cache the manifest, invalidating on mtime so editing manifest.json during
 * development is picked up without a service restart.
 */
let _cache = { mtimeMs: 0, docs: [], allowed: new Map() };
async function loadManifest() {
  const st = await fsp.stat(MANIFEST_PATH);
  if (st.mtimeMs === _cache.mtimeMs) return _cache;

  const raw    = JSON.parse(await fsp.readFile(MANIFEST_PATH, 'utf8'));
  const docs   = Array.isArray(raw.docs) ? raw.docs : [];
  // filename → { id, fmt }. This Map IS the whitelist.
  const allowed = new Map();
  for (const d of docs) {
    for (const [fmt, file] of Object.entries(d.formats || {})) {
      allowed.set(file, { id: d.id, fmt });
    }
  }
  _cache = { mtimeMs: st.mtimeMs, docs, allowed };
  return _cache;
}

/**
 * GET /api/docs
 *   → { docs: [ { id, title, short, desc, icon, color, tags,
 *                 formats: { md: { file, bytes, updated_at } , … } } ] }
 *
 * Formats whose file is missing on disk are dropped, and a document left with no
 * surviving format is omitted entirely — the UI never renders a button that 404s.
 * ?tag=dmonthly filters to documents carrying that tag.
 */
router.get('/', requireAuth, asyncHandler(async (req, res) => {
  const { docs } = await loadManifest();
  const tag = (req.query.tag || '').trim();

  const out = [];
  for (const d of docs) {
    const formats = {};
    for (const [fmt, file] of Object.entries(d.formats || {})) {
      try {
        const st = await fsp.stat(path.join(DOCS_DIR, file));
        if (!st.isFile()) continue;
        formats[fmt] = { file, bytes: st.size, updated_at: st.mtime.toISOString() };
      } catch { /* not on disk — omit this format */ }
    }
    if (!Object.keys(formats).length) continue;
    if (tag && !(d.tags || []).includes(tag)) continue;
    out.push({
      id: d.id, title: d.title, short: d.short, desc: d.desc,
      icon: d.icon, color: d.color, tags: d.tags || [], formats,
    });
  }
  res.json({ docs: out });
}));

/**
 * GET /api/docs/file/<name>          — download (Content-Disposition: attachment)
 * GET /api/docs/file/<name>?inline=1 — serve for in-app viewing (no attachment header),
 *                                      which is how the Markdown viewer reads the text.
 *
 * A wildcard, not ':file', because some manifest entries sit in a subfolder
 * (MTF_Monthly_TransferIn_Purchase_Plan/…) and a named param will not match across '/'.
 */
router.get('/file/*', requireAuth, asyncHandler(async (req, res) => {
  const { allowed } = await loadManifest();
  const name = req.params[0] || '';

  // Whitelist check — anything not literally named in the manifest is a 404. Traversal
  // is unrepresentable rather than merely filtered: '../../.env' is simply not a key.
  const hit = allowed.get(name);
  if (!hit) return res.status(404).json({ error: 'Unknown document' });

  const full = path.resolve(DOCS_DIR, name);
  // Belt-and-braces: the manifest is trusted input, but assert the resolved path is
  // still under DOCS_DIR so a manifest typo can never escape the folder.
  if (full !== DOCS_DIR && !full.startsWith(DOCS_DIR + path.sep)) {
    return res.status(400).json({ error: 'Invalid document path' });
  }
  if (!fs.existsSync(full)) return res.status(404).json({ error: 'Document not found on disk' });

  res.setHeader('Content-Type', MIME[hit.fmt] || 'application/octet-stream');
  if (!req.query.inline) {
    // Only the basename goes in the header — a subfolder in the filename would make
    // some browsers reject the download.
    res.setHeader('Content-Disposition', `attachment; filename="${path.basename(name)}"`);
  }
  fs.createReadStream(full).pipe(res);
}));

module.exports = router;
