'use strict';
/* ============================================================================
   akash/aksMlEngine.js — the ONE place that decides which Python engine a
   mirrored AKASH route is allowed to talk to.
   ----------------------------------------------------------------------------
   WHY THIS FILE EXISTS

   ml-engine serves TWO families of compute route on the SAME process and port:

     /compute/*        the ORIGINAL engines. pyodbc -> SQL Server DEMANFORCASTING.
     /aks/compute/*    the Snowflake ports.  sfdb   -> V2RETAIL AKS_*.
     /aks/space-plan   the Snowflake Space Plan engine (mounted at /aks, not
                       /aks/compute — it mirrors the original's /compute/space-plan).

   They answer with the same status codes and the same JSON shapes. A mirrored
   route that posts to the wrong one therefore returns HTTP 200 with SQL Server
   numbers under an AKASH SIR MODULE heading, and NOTHING downstream can tell.
   That is not hypothetical: it was measured in akash/salePlan.js at 185,217,169
   bytes for month-plan-agg and 384,259,738 for the week twin, and it is written
   up as §9 of docs/AKASH_SIR_MODULE_BUILD_STATUS.md — "the single worst defect
   of the project, and the exact failure the whole design was meant to prevent".

   THE TRAP IN THE ENV VAR
   The obvious fix — "just set AKS_ML_ENGINE_URL" — RE-CREATES the bug. Both
   families live on one port, so the natural value (http://localhost:8188) points
   at the MSSQL engine. An operator who sets it correctly today has still left a
   loaded gun for whoever edits .env next.

   So the env var is never trusted verbatim. The /aks segment is appended HERE,
   once, and assertAks() re-checks the FINAL url before any request leaves the
   process. A call site cannot get it wrong, and a mis-set env var cannot make it
   wrong either. Verified across the env permutations in the header of
   akash/salePlan.js, including the trap value.

   This is deliberately a copy of the corrected ML_ENGINE() in akash/salePlan.js,
   hoisted into a module so spacePlan / transferIn / transferInMonth /
   purchasePlan share one implementation instead of four. salePlan.js keeps its
   own local copy (it is owned by another workstream) — the two are identical and
   this comment is the note that says so.
   ========================================================================== */

const { Readable } = require('stream');
const { postStream } = require('../../utils/mlHttp');

const AKS = '/aks';

/**
 * Base URL of the SNOWFLAKE half of ml-engine, with `/aks` guaranteed.
 *
 * Falls back through AKS_ML_ENGINE_URL -> ML_ENGINE_URL -> localhost:8188
 * (ml-engine's real port here — NOT 8000; see docs ref_mlengine_port).
 */
function aksMlBase() {
  const raw = process.env.AKS_ML_ENGINE_URL || process.env.ML_ENGINE_URL || 'http://localhost:8188';
  const base = String(raw).trim().replace(/\/+$/, '');
  return base.endsWith(AKS) ? base : `${base}${AKS}`;
}

/**
 * Last line of defence. Throws unless the URL's PATH begins with /aks/.
 *
 * Checked on the assembled URL rather than on the base, so a call site passing
 * an absolute '/compute/transfer-in' (which would override the base's path
 * under any URL-join implementation) is caught too.
 */
function assertAks(url) {
  let path;
  try { path = new URL(url).pathname; } catch { path = String(url); }
  if (!path.startsWith(`${AKS}/`)) {
    const err = new Error(
      `Refusing to call ml-engine at ${url}: an AKASH SIR MODULE route may only ` +
      `reach /aks/*. Everything under /compute/* is the ORIGINAL engine and reads ` +
      `SQL Server (DEMANFORCASTING) — it would answer 200 with the wrong database's ` +
      `numbers under a Snowflake heading. Check AKS_ML_ENGINE_URL.`);
    err.status = 500;
    throw err;
  }
  return url;
}

/** Full URL for a Snowflake-engine path, e.g. aksMlUrl('/compute/transfer-in'). */
const aksMlUrl = (path) => assertAks(`${aksMlBase()}${path.startsWith('/') ? path : `/${path}`}`);

/** Only for error messages / diagnostics. */
const aksMlDescribe = () => aksMlBase();

/* ── Response forwarding ──────────────────────────────────────────────────
   The Space Plan export returns a banded .xlsx and the pivot exports return
   binary too, so a proxy that JSON-parses everything corrupts them. These two
   helpers are the whole difference between "forwards a file" and "forwards a
   file as mojibake".
   ----------------------------------------------------------------------- */

const FILE_CT = ['spreadsheetml', 'text/csv', 'octet-stream', 'ms-excel', 'zip'];
const isFileResponse = (ct) => FILE_CT.some(t => String(ct || '').includes(t));

/**
 * Forward a fetch Response to Express, preserving binary bodies and status.
 *
 * `fallbackName` is used only when ml-engine sends no Content-Disposition.
 */
async function forward(res, pyRes, { fallbackName } = {}) {
  const ct = pyRes.headers.get('content-type') || '';
  if (isFileResponse(ct)) {
    res.setHeader('Content-Type', ct || 'application/octet-stream');
    res.setHeader('Content-Disposition',
      pyRes.headers.get('content-disposition') ||
      `attachment; filename="${fallbackName || 'download.bin'}"`);
    // A non-2xx file response is small (an error page) — buffer it so the status
    // is preserved. A 204/304 has no body at all and Readable.fromWeb(null)
    // throws, which would turn "nothing to send" into a 500.
    if (!pyRes.ok || !pyRes.body) {
      return res.status(pyRes.status).send(Buffer.from(await pyRes.arrayBuffer()));
    }
    return Readable.fromWeb(pyRes.body).pipe(res);
  }
  const text = await pyRes.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { error: text.slice(0, 4000) }; }
  return res.status(pyRes.ok ? 200 : (pyRes.status || 500)).json(data);
}

/**
 * The same forwarding, for a node:http response (utils/mlHttp) instead of a
 * fetch Response.
 *
 * WHY THERE ARE TWO. Global fetch (undici) applies its OWN headersTimeout of
 * 300 s, and AbortSignal.timeout is only a total budget layered on top — it
 * cannot raise that floor. The Snowflake compute engines send NOTHING, not even
 * response headers, until the whole run is written to AKS_GOLD, and an
 * all-stores TRF IN run is ~14-27 min. So every one of them died at exactly
 * 5 min with UND_ERR_HEADERS_TIMEOUT, which this proxy reported as
 * "ml-engine unreachable" (HTTP 502) while the run carried on and SUCCEEDED —
 * measured 2026-08-24: a 502 at 301.6 s against a run that wrote 13,519,134
 * rows at 869 s. utils/mlHttp drops to node:http, which has no default response
 * timeout, and imposes one total-elapsed budget instead.
 *
 * `r.stream` is an IncomingMessage — already a Node Readable, so it is piped
 * directly. Readable.fromWeb() (what forward() uses) would throw on it.
 */
async function forwardNode(res, r, { fallbackName } = {}) {
  const h = (r.stream && r.stream.headers) || {};
  const ct = h['content-type'] || '';
  if (isFileResponse(ct)) {
    res.setHeader('Content-Type', ct || 'application/octet-stream');
    res.setHeader('Content-Disposition',
      h['content-disposition'] || `attachment; filename="${fallbackName || 'download.bin'}"`);
    if (!r.ok) {
      return res.status(r.status).send(Buffer.from(await r.text(), 'utf8'));
    }
    return r.stream.pipe(res);
  }
  const text = await r.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { error: String(text).slice(0, 4000) }; }
  return res.status(r.ok ? 200 : (r.status || 500)).json(data);
}

/**
 * POST JSON to the Snowflake engine and forward the reply.
 * Never throws for a non-2xx — the status is forwarded, as the originals do.
 */
async function aksMlPost(res, path, body, { timeoutMs = 600_000, fallbackName } = {}) {
  const url = aksMlUrl(path);            // throws before any socket is opened
  let pyRes;
  try {
    // node:http, NOT fetch — see forwardNode() for why. `timeoutMs` is the one
    // total-elapsed budget, and it is now actually honoured: under fetch it was
    // silently floored at undici's 300 s headersTimeout.
    pyRes = await postStream(url, body || {}, { totalMs: timeoutMs });
  } catch (e) {
    return res.status(502).json({
      error: `ml-engine unreachable at ${url}`,
      detail: e?.cause?.code || e?.message || String(e),
      engine: 'snowflake',
    });
  }
  return forwardNode(res, pyRes, { fallbackName });
}

/** GET from the Snowflake engine and forward the reply. */
async function aksMlGet(res, path, { timeoutMs = 120_000, fallbackName, onUnreachable } = {}) {
  const url = aksMlUrl(path);
  let pyRes;
  try {
    pyRes = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    if (onUnreachable) return onUnreachable(e, url);
    return res.status(502).json({
      error: `ml-engine unreachable at ${url}`,
      detail: e?.cause?.code || e?.message || String(e),
      engine: 'snowflake',
    });
  }
  return forward(res, pyRes, { fallbackName });
}

module.exports = { aksMlBase, aksMlUrl, aksMlDescribe, assertAks, aksMlPost, aksMlGet, forward, forwardNode };
