// ============================================================================
// xlsxBackpressure.js — the throttle a streaming .xlsx export has to supply
//                       itself, because ExcelJS does not.
// ----------------------------------------------------------------------------
// WHY THIS EXISTS
//
// `ExcelJS.stream.xlsx.WorkbookWriter` looks like a streaming writer and is not
// a back-pressuring one. Each worksheet writes into an ExcelJS `StreamBuf`
// opened as `new StreamBuf({bufSize: 65536, batch: true})`, and in that class
// (exceljs 4.4.0, lib/utils/stream-buf.js):
//
//   * `write()` ends with a bare `return true` — ALWAYS. It never returns false,
//     so the usual `if (!stream.write(x)) await once(stream,'drain')` idiom has
//     nothing to test.
//   * in `batch` mode the pipe promise is DISCARDED: `this._pipe(buffers.shift())`
//     is called without `await`, so an unfinished write to the zip leaves no
//     trace the caller can see.
//
// Nothing downstream of `row.commit()` can therefore tell a producer to slow
// down. Feed it rows faster than zlib can compress them and they accumulate in
// archiver's queue until the process dies — which is exactly what
// "FATAL ERROR: Reached heap limit" was on 2026-09-12, and what a measured
// Day Wise pivot run still does: 244 MB -> 818 MB of RSS and climbing, with
// `dest.writableNeedDrain` never once true (waits=0) because the destination is
// not the bottleneck — the zip pipeline in front of it is.
//
// So the export has to bound ITSELF. `gate()` returns a promise when the
// producer should wait and `undefined` when it should carry on, which is the
// shape both row sources already understand:
//
//   sf.stream(sql, {}, row => { ...; ws.addRow(v).commit(); return gate(); })
//        -- a returned promise makes sf.stream pause the Snowflake row stream
//   mssql `request.on('row')` -- pause()/resume() around the same promise
//
// FOUR THINGS ARE WATCHED, because they fail in four different places:
//
//   0. a DESTROYED destination — the browser went away mid-download. Rejecting
//      is what stops the query rather than streaming into a dead socket.
//   1. the DESTINATION (`dest.writableNeedDrain`) — a slow HTTP client. Never
//      trips against a local disk, always the one that matters for a browser
//      download over a slow link.
//   2. MEMORY (heapUsed + external) — the zip pipeline's own buffering, which
//      has no other signal. This is the one that actually fires on a wide pivot,
//      and it must count `external`: the backlog is Buffers, not V8 objects.
//   3. the EVENT LOOP — a periodic `setImmediate` so archiver's and zlib's
//      callbacks get turns even while neither of the above has tripped. Without
//      it a tight producer can starve the very consumer it is waiting for.
//
// The memory ceiling is a CEILING, not a target: it does nothing until the export
// is genuinely running away, so a small export pays one `memoryUsage()` read per
// `sampleEvery` rows and nothing else.
// ============================================================================

/** Default memory ceiling for ONE export's backlog.
 *
 *  MEASURED, NOT GUESSED: `heapUsed` is the wrong number here and a first cut of
 *  this file used it. An ExcelJS StreamBuf chunk is a Buffer and archiver's zlib
 *  queue is Buffers, and Buffers are EXTERNAL to the V8 heap — so a run whose
 *  RSS climbed 481 -> 754 MB never once reported heapUsed above 1 GiB and the
 *  gate sat there doing nothing. What this watches is heapUsed + external, which
 *  is where the backlog actually is.
 *
 *  1.5 GiB is a ceiling, not a target. The service runs with
 *  --max-old-space-size=8192 and serves other traffic while an export streams,
 *  so this leaves room for both and is still far below the limit that produced
 *  "FATAL ERROR: Reached heap limit". */
const DEFAULT_BUDGET_MB = 1536;

/** How often to read memory. `process.memoryUsage()` walks real accounting
 *  structures, so it is not read per row — at 200 rows the sample is noise next
 *  to the work of writing a row of 186 cells. */
const DEFAULT_SAMPLE_EVERY = 200;

/** How long one over-budget wait lasts before the heap is re-read. Long enough
 *  for zlib to make progress, short enough that the producer is not idled for
 *  nothing. */
const WAIT_MS = 25;

/** Give up waiting after this long and let the row through rather than hanging
 *  the export. Over budget for a minute with no recovery is a problem the
 *  throttle cannot solve, and stalling for ever is worse than finishing big. */
const MAX_WAIT_MS = 60_000;

const delay = ms => new Promise(r => setTimeout(r, ms));
const tick = () => new Promise(r => setImmediate(r));

/**
 * Build the gate for one streaming .xlsx export.
 *
 * @param {import('stream').Writable} dest  what the WorkbookWriter writes to —
 *        the HTTP response, or a file stream in a test harness.
 * @param {object}   [opts]
 * @param {number}   [opts.budgetMb]     pause above this much heap + external
 * @param {number}   [opts.sampleEvery]  rows between memory reads
 * @param {function} [opts.onStall]      called once per pause, for logging
 * @returns {{gate: function(): (Promise<void>|undefined), stats: object}}
 */
function xlsxBackpressure(dest, opts = {}) {
  // `> 0` rather than `||`, so an explicit 0 is a real (if useless) budget
  // instead of silently becoming the default - which is what made the first
  // unit test of this gate quietly pass while testing nothing.
  const budget = (opts.budgetMb > 0 ? opts.budgetMb : DEFAULT_BUDGET_MB) * 1048576;
  const sampleEvery = opts.sampleEvery > 0 ? opts.sampleEvery : DEFAULT_SAMPLE_EVERY;
  const onStall = typeof opts.onStall === 'function' ? opts.onStall : null;

  /** Where a buffered spreadsheet actually sits: V8 objects plus the Buffers
   *  that hold every pending chunk of sheet XML and compressed zip output. */
  const inUse = () => {
    const m = process.memoryUsage();
    return m.heapUsed + m.external;
  };

  let rows = 0;
  const stats = { rows: 0, drainWaits: 0, memWaits: 0, waitMs: 0, peakMb: 0, aborted: false };

  /** Wait for the destination to drain, but never for ever: a client that has
   *  gone away emits neither 'drain' nor, on some paths, 'close' promptly. */
  const drained = () => new Promise(resolve => {
    const done = () => {
      dest.removeListener('drain', done);
      dest.removeListener('error', done);
      dest.removeListener('close', done);
      clearTimeout(t);
      resolve();
    };
    const t = setTimeout(done, MAX_WAIT_MS);
    dest.once('drain', done);
    dest.once('error', done);
    dest.once('close', done);
  });

  /** Hold the producer until the backlog comes back under budget. */
  const underBudget = async () => {
    const t0 = Date.now();
    while (inUse() > budget) {
      if (Date.now() - t0 > MAX_WAIT_MS) break;
      await delay(WAIT_MS);
    }
    stats.waitMs += Date.now() - t0;
  };

  return {
    stats,
    gate() {
      rows++;
      stats.rows = rows;

      // 0. THE CLIENT HAS GONE. Checked first, because every other branch below
      //    would otherwise wait on a socket nobody is reading: `drain` never
      //    comes, and the export would carry on burning warehouse time writing
      //    rows into a dead response until the 60 s cap let each one through.
      //    Rejecting unwinds the whole read - sf.stream turns a rejected gate
      //    into a rejected stream (`maybe.then(resume, reject)`), and the mssql
      //    route passes the same rejection to its promise - so the query stops
      //    and holdExportSlot's 'close' handler gives the slot back.
      if (dest.destroyed) {
        stats.aborted = true;
        const err = new Error('export abandoned: the client closed the connection');
        err.code = 'EXPORT_ABANDONED';
        return Promise.reject(err);
      }

      // 1. A destination that cannot take more. Cheap: a boolean already on the
      //    stream, so this is tested every row.
      if (dest.writableNeedDrain) {
        stats.drainWaits++;
        if (onStall) onStall('drain', stats);
        const t0 = Date.now();
        return drained().then(() => { stats.waitMs += Date.now() - t0; });
      }

      if (rows % sampleEvery) return undefined;

      // 2. The zip pipeline buffering with no signal of its own.
      const used = inUse();
      if (used / 1048576 > stats.peakMb) stats.peakMb = Math.round(used / 1048576);
      if (used > budget) {
        stats.memWaits++;
        if (onStall) onStall('memory', stats);
        return underBudget();
      }

      // 3. Nothing is wrong — just let the consumer have the loop for a turn.
      return tick();
    },
  };
}

module.exports = { xlsxBackpressure, DEFAULT_BUDGET_MB };
