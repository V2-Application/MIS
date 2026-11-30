'use strict';
// Minimal POST-JSON client for ml-engine (FastAPI, http://localhost:8188) built on node:http.
//
// Why not global fetch: some ml-engine dump endpoints — notably POST /sf-gandola/report-unload —
// are synchronous and send NOTHING, not even response headers, until the whole Snowflake COPY-unload
// plus hundreds of per-key file GETs have finished. That is routinely 20+ minutes. Node 22's fetch
// (undici) applies headersTimeout = 300 s and bodyTimeout = 300 s of its own, and AbortSignal.timeout
// is only a TOTAL budget layered on top — it cannot raise those. So every such call died at exactly
// 5 min with UND_ERR_HEADERS_TIMEOUT and took the dump with it. undici's Agent isn't reachable via
// require() from the Node runtime we ship, so we drop to node:http, which has no default response
// timeout at all, and impose our own single elapsed-time budget.
const http = require('node:http');
const https = require('node:https');

const DEFAULT_TOTAL_MS = 4 * 60 * 60 * 1000;   // 4 h — long enough for the widest full-year unload

function drain(res) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    res.on('error', reject);
  });
}

function request(method, url, body, opts, buffered) {
  const u = new URL(url);
  const mod = u.protocol === 'https:' ? https : http;
  const totalMs = (opts && opts.totalMs) || DEFAULT_TOTAL_MS;
  // GET carries no body, and must not announce one: a Content-Length: 2 with an empty payload is
  // how a GET ends up looking like a malformed POST to the server.
  const hasBody = method !== 'GET' && method !== 'HEAD';
  const payload = hasBody ? Buffer.from(JSON.stringify(body == null ? {} : body), 'utf8') : null;

  return new Promise((resolve, reject) => {
    const req = mod.request(u, {
      method,
      headers: hasBody
        ? { 'Content-Type': 'application/json', 'Content-Length': payload.length }
        : {},
    });

    // ONE total-elapsed timer. Deliberately NOT req/socket.setTimeout(): those fire on socket IDLE
    // time, and the socket is idle for the entire unload — that is precisely the bug being fixed.
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; req.destroy(new Error('elapsed budget')); }, totalMs);
    const done = () => clearTimeout(timer);

    const fail = (err) => {
      done();
      if (timedOut) {
        // transient=false on purpose: hitting the budget does NOT mean ml-engine died — it is still
        // grinding through the same COPY/GET work. Retrying would double the Snowflake + disk load.
        const e = new Error(`ml-engine ${u.pathname} unreachable: timeout after ${Math.round(totalMs / 1000)}s`);
        e.transient = false;
        reject(e);
        return;
      }
      // ECONNREFUSED / ECONNRESET / socket hang up / DNS — ml-engine is down or restarting, so the
      // work never started and the caller is safe to retry.
      const detail = [err && err.code, err && err.message].filter(Boolean).join(' ') || 'unknown';
      const e = new Error(`ml-engine ${u.pathname} unreachable: ${detail}`);
      e.transient = true;
      reject(e);
    };

    req.on('error', fail);
    req.on('response', (res) => {
      const ok = res.statusCode >= 200 && res.statusCode < 300;
      if (!buffered) {
        // Resolve on HEADERS, but keep the budget armed until the body is actually finished —
        // a stalled body must still be killed. 'close' fires in every terminal case; 'end'/'error'
        // are belt-and-braces so the timer can never outlive the response.
        res.on('close', done);
        res.on('end', done);
        res.on('error', done);
        resolve({ ok, status: res.statusCode, stream: res, text: () => drain(res) });
        return;
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('error', fail);
      res.on('end', () => {
        done();
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ ok, status: res.statusCode, text: () => text, json: () => JSON.parse(text) });
      });
    });

    req.end(payload || undefined);
  });
}

const post = (url, body, opts, buffered) => request('POST', url, body, opts, buffered);

// Buffers the whole response before resolving — these endpoints return small JSON manifests.
const postJson = (url, body, opts) => post(url, body, opts, true);
// Resolves as soon as headers arrive; caller owns the IncomingMessage (e.g. pipes a file through).
const postStream = (url, body, opts) => post(url, body, opts, false);
// GET, buffered. Same reason as postJson: a scheduled health score or a load can sit well past the
// 5-minute headers cap fetch() imposes, and the caller's own timeout cannot raise it.
const getJson = (url, opts) => request('GET', url, null, opts, true);
// GET, streamed. The allocation GAP export is a GET that hands back a whole workbook, and it sends
// no headers until the sheet is built — a quarter of a million rows of xlsx, well past the five
// minutes fetch() allows before first byte. Same shape as postStream: resolves on headers, the
// caller owns the IncomingMessage and pipes it to a file.
const getStream = (url, opts) => request('GET', url, null, opts, false);

// fetch()-shaped, minus fetch's 300 s headers cap. Resolves to a real WHATWG Response, so code
// written against fetch (res.ok, res.status, res.headers.get, res.text(), res.json(),
// Readable.fromWeb(res.body)) runs unchanged. The ONLY limit is the caller's `signal`, exactly as
// the caller meant it. Measured 14-30 Sep: 7 of 33 Month Plan jobs died at 306-308 s with
// UND_ERR_HEADERS_TIMEOUT while their own AbortSignal allowed 1 h, because /compute/month-plan-agg
// sends no headers until the aggregate is built.
// Errors keep fetch's shape too: a network failure is TypeError('fetch failed') with the socket
// error as `cause`, and an abort rejects with signal.reason (AbortError / TimeoutError).
function fetchCompat(url, init = {}) {
  const { Readable } = require('node:stream');
  const u = new URL(url);
  const mod = u.protocol === 'https:' ? https : http;
  const { method = 'GET', headers = {}, body = null, signal = null } = init;
  const payload = body == null ? null : (Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8'));
  const abortReason = () => (signal && signal.reason !== undefined
    ? signal.reason : new DOMException('This operation was aborted', 'AbortError'));

  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) { reject(abortReason()); return; }
    const req = mod.request(u, {
      method,
      headers: payload ? { ...headers, 'Content-Length': payload.length } : headers,
    });
    let settled = false;
    let response = null;
    const onAbort = () => {
      const reason = abortReason();
      if (response) response.destroy(reason);
      req.destroy(reason);
      if (!settled) { settled = true; reject(reason); }
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const cleanup = () => { if (signal) signal.removeEventListener('abort', onAbort); };

    req.on('error', (err) => {
      cleanup();
      if (settled) return;
      settled = true;
      reject(signal && signal.aborted ? abortReason() : Object.assign(new TypeError('fetch failed'), { cause: err }));
    });
    req.on('response', (res) => {
      response = res;
      res.on('close', cleanup);
      const h = new Headers();
      for (const [k, v] of Object.entries(res.headers)) {
        for (const one of (Array.isArray(v) ? v : [v])) {
          if (one != null) { try { h.append(k, String(one)); } catch (_) { /* skip a header fetch would reject */ } }
        }
      }
      const noBody = [101, 204, 205, 304].includes(res.statusCode) || method === 'HEAD';
      if (noBody) res.resume();
      settled = true;
      // Inside an event listener a throw would be an uncaught exception, not a rejection.
      try {
        resolve(new Response(noBody ? null : Readable.toWeb(res), {
          status: res.statusCode, statusText: res.statusMessage || '', headers: h,
        }));
      } catch (err) {
        res.destroy();
        reject(Object.assign(new TypeError('fetch failed'), { cause: err }));
      }
    });
    req.end(payload || undefined);
  });
}

module.exports = { postJson, postStream, getJson, getStream, fetchCompat };
