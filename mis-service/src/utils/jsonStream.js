'use strict';
/* ============================================================================
   jsonStream.js — send a JSON response whose big array is written row by row
   ----------------------------------------------------------------------------
   The grid endpoints answer all=true with { data: [...up to 2,000,000 rows], total, ... }.
   res.json() builds that whole string in memory (plus the row array it came from), which
   is a few hundred MB for a large export. This writes the SAME bytes incrementally:

     splitEnvelope(obj, 'data') -> { head, tail } with
       head + JSON.stringify(rows) + tail === JSON.stringify({ ...obj, data: rows })
     JsonArrayWriter writes head, '[', each row's JSON.stringify joined by ',', ']', tail,
       in ~64 KB chunks, waiting for 'drain' when the socket is behind (backpressure).

   Byte-identical to res.json() for a plain object envelope as long as the app sets no
   'json replacer' / 'json spaces' / 'json escape' (this service sets none). Array elements
   follow JSON.stringify's own array rule: a row that serialises to undefined becomes null.
   Headers differ only in transport: chunked instead of Content-Length, and no ETag.
   ============================================================================ */

const { randomUUID } = require('crypto');

/**
 * Split JSON.stringify(obj) around the value of obj[key], keeping key order.
 * @returns {{ head: string, tail: string }}
 */
function splitEnvelope(obj, key) {
  if (!obj || typeof obj !== 'object' || !Object.prototype.hasOwnProperty.call(obj, key)) {
    throw new Error(`splitEnvelope: envelope has no "${key}" key`);
  }
  const token = `__aks_json_rows_${randomUUID()}__`;
  const text  = JSON.stringify({ ...obj, [key]: token });   // spread keeps the key's position
  const quoted = JSON.stringify(token);
  const at = text.indexOf(quoted);
  if (at < 0 || text.indexOf(quoted, at + 1) >= 0) throw new Error('splitEnvelope: placeholder not unique');
  return { head: text.slice(0, at), tail: text.slice(at + quoted.length) };
}

/** One array element exactly as JSON.stringify(array) would write it. */
function elementJson(v) {
  const s = JSON.stringify(v);
  return s === undefined ? 'null' : s;
}

function abortError() {
  const e = new Error('response aborted by the client');
  e.code = 'AKS_CLIENT_ABORT';
  return e;
}

class JsonArrayWriter {
  /**
   * @param {import('http').ServerResponse} res
   * @param {{head: string, tail: string}} parts  from splitEnvelope
   * @param {object} [o]
   * @param {number} [o.chunkBytes]  flush threshold (characters), default 64 KB
   */
  constructor(res, { head, tail }, { chunkBytes = 64 * 1024 } = {}) {
    this.res = res;
    this.head = head;
    this.tail = tail;
    this.chunkBytes = chunkBytes;
    this.buf = '';
    this.n = 0;
    this.started = false;
  }

  /** Status + Content-Type exactly as res.json() sends them, then the head. */
  start() {
    if (this.started) return;
    this.started = true;
    if (!this.res.getHeader('Content-Type')) this.res.setHeader('Content-Type', 'application/json; charset=utf-8');
    this.buf = this.head + '[';
  }

  /** Add one row. Returns a promise only when the socket is behind; await it before the next row. */
  push(row) {
    if (!this.started) this.start();
    if (this.res.destroyed) return Promise.reject(abortError());
    this.buf += (this.n++ ? ',' : '') + elementJson(row);
    if (this.buf.length >= this.chunkBytes) return this._flush();
    return undefined;
  }

  _flush() {
    const chunk = this.buf;
    this.buf = '';
    if (!chunk) return undefined;
    if (this.res.write(chunk)) return undefined;
    return new Promise((resolve, reject) => {
      const res = this.res;
      const done = (err) => {
        res.off('drain', onDrain);
        res.off('close', onClose);
        if (err) reject(err); else resolve();
      };
      const onDrain = () => done();
      const onClose = () => done(abortError());
      res.on('drain', onDrain);
      res.on('close', onClose);
    });
  }

  /** Close the array and the envelope, and end the response. */
  async end() {
    if (!this.started) this.start();
    if (this.res.destroyed) throw abortError();
    this.buf += ']' + this.tail;
    const chunk = this.buf;
    this.buf = '';
    await new Promise((resolve, reject) => {
      this.res.end(chunk, (err) => (err ? reject(err) : resolve()));
    });
  }
}

/**
 * Stream `rows` as the `key` array of the JSON object `envelope()` resolves to.
 *
 * Nothing is written until the FIRST row has arrived (or the rows ended) AND the envelope has
 * resolved, so a failure of the rows query or of the envelope (e.g. a COUNT run alongside) still
 * throws to the caller with no headers sent — the normal error handler answers, as before. A
 * failure after the body started cannot change the status any more: the socket is destroyed so
 * the client sees a failed request, never a body that parses.
 *
 * @param {import('http').ServerResponse} res
 * @param {object}   o
 * @param {function(): Promise<object>} o.envelope  the full response object
 * @param {function(function(object): (void|Promise<void>)): Promise<any>} o.rows  calls onRow per
 *        row and honours a returned promise (snowflake.js stream() does)
 * @param {string}   [o.key='data']
 */
async function sendJsonWithStreamedArray(res, { envelope, rows, key = 'data', chunkBytes }) {
  let writer = null;
  let opening = null;
  const open = () => (opening = opening || Promise.resolve().then(envelope).then(env => {
    writer = new JsonArrayWriter(res, splitEnvelope(env, key), chunkBytes ? { chunkBytes } : undefined);
    writer.start();
  }));
  try {
    await rows(row => (writer ? writer.push(row) : open().then(() => writer.push(row))));
    if (!writer) await open();
    await writer.end();
  } catch (err) {
    if (!res.headersSent) throw err;
    if (err && err.code !== 'AKS_CLIENT_ABORT') {
      console.error('[json-stream] failed after the body started; closing the connection:', err.message);
    }
    res.destroy();
  }
}

module.exports = { splitEnvelope, elementJson, JsonArrayWriter, sendJsonWithStreamedArray };
