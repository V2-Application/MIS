'use strict';
/* ============================================================================
   dumpScheduler/runGuard.js — the run executor's safety helpers (30-Nov-2026 hardening)

   Pure, dependency-free pieces used by dumpScheduler/index.js runSchedule, kept here so they can be
   unit-tested without a database (test/dumpScheduler.test.js):

     createScheduleMutex()  one run per schedule at a time IN THIS PROCESS
     isTransientError(e)    "worth retrying": a dropped connection / expired session / timeout
     withRetry(fn, opts)    bounded exponential backoff + full jitter, transient errors only
     checkOverlap(fn)       the cross-host overlap guard's query, FAIL-CLOSED

   WHAT IS RETRIED, AND WHAT IS NOT. withRetry is only ever wrapped around the scheduler's OWN
   bookkeeping statements on APP_OPS.DUMP_SCHEDULE / _RUN, each of which is safe to send twice:
     - SELECTs (the overlap guard, the heartbeat read-back)        read-only
     - SEQ.NEXTVAL                                                  a retry just burns a number
     - UPDATE ... SET <fixed values> WHERE ID=@id                   same end state if applied twice
     - the RUN-row INSERT                                           retried only after a read-back
                                                                    shows the first try did not land
   The JOB ITSELF (dumps.start* / kpiLoad.start) is NEVER retried here: several kinds write as they
   go (files, MERGE/INSERT loads, mail), and a transient error part-way through would make a blind
   re-run double-write. Which kinds are safe to re-run by hand is noted at runSchedule's dispatch.
   Failure mail (nodemailer) is not retried either - a timed-out SMTP send may still have been
   delivered, and two "Dump failed" mails are worse than one DUMP_MAIL_LOG row saying FAILED.
   ============================================================================ */

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/* ── Per-schedule in-process mutex ────────────────────────────────────────────
   The cross-host guard deliberately ignores rows from THIS host (HOST_NAME <> @host), and the
   in-memory duplicate lock in routes/saleplan.js (_dumpLocks) only covers the report-dump kinds.
   Every other kind (MIS loads, KPI load, health check, morning chain, ...) could therefore run
   twice at once on one host - two Run now clicks, or a Run now landing on a cron fire. It also
   kept index.js's activeJobs honest: a second run overwrote the first one's jobId and its
   `finally` then deleted it, so Stop could no longer reach the first.
   Keys are normalised with Number(): the route passes parseInt(id), a cron fire passes the row's ID. */
function createScheduleMutex() {
  const held = new Map();   // scheduleId -> { since, trigger }
  return {
    /** Claim `id`. Returns null when claimed, else the current holder ({ since, trigger }). */
    tryAcquire(id, info = {}) {
      const k = Number(id);
      if (held.has(k)) return held.get(k);
      held.set(k, { since: Date.now(), ...info });
      return null;
    },
    release(id) { held.delete(Number(id)); },
    isHeld(id) { return held.has(Number(id)); },
    get size() { return held.size; },
  };
}

/* ── Transient-error classifier ───────────────────────────────────────────────
   CONSERVATIVE BY DESIGN: anything not positively recognised is NOT transient. A false "transient"
   costs a duplicate write; a false "permanent" only costs a FAILED row someone re-runs.
   Recognised:
     - socket-level errno: ECONNRESET, ECONNREFUSED, ECONNABORTED, ETIMEDOUT, EPIPE, EAI_AGAIN,
       ESOCKETTIMEDOUT, EHOSTUNREACH, ENETUNREACH, ENETRESET, UND_ERR_SOCKET / _CONNECT_TIMEOUT
       (on err.code, err.cause.code or in the text)
     - Snowflake session expiry: 390114 (auth token expired), 390111 (session no longer exists),
       390112 (session expired) - the statement never ran
     - Snowflake 000630 statement timeout: the server cancelled (and rolled back) the statement
     - db/snowflake.js openConnection's "Snowflake connect failed after N attempts": nothing ran
     - "socket hang up", "network error", "connection reset", "connection terminated"
   Deliberately NOT recognised: SQL compilation / constraint / permission errors, undici's bare
   "fetch failed" without a known cause code, and HTTP 5xx bodies - those can follow work that
   already happened on the other side. */
const TRANSIENT_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'ESOCKETTIMEDOUT',
  'EHOSTUNREACH', 'ENETUNREACH', 'ENETRESET', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT',
  '390111', '390112', '390114', '630', '000630',
]);
const TRANSIENT_TEXT = [
  /\bECONNRESET\b/, /\bECONNREFUSED\b/, /\bECONNABORTED\b/, /\bETIMEDOUT\b/, /\bEPIPE\b/, /\bEAI_AGAIN\b/,
  /\bESOCKETTIMEDOUT\b/, /\bEHOSTUNREACH\b/, /\bENETUNREACH\b/,
  /code=(?:390111|390112|390114|0*630)\b/,          // db/snowflake.js enrich() suffix
  /authentication token has expired/i,
  /session (?:no longer exists|(?:has )?expired)/i,
  /statement or warehouse timeout/i,
  /Snowflake connect failed after \d+ attempts/,
  /socket hang up/i, /\bnetwork error\b/i, /connection (?:reset|terminated)/i,
];

function isTransientError(err) {
  if (!err) return false;
  const codes = [err.code, err.errno, err.cause && err.cause.code].filter(c => c != null).map(String);
  if (codes.some(c => TRANSIENT_CODES.has(c))) return true;
  const text = String(err.message || err);
  return TRANSIENT_TEXT.some(re => re.test(text));
}

/* ── Bounded retry ────────────────────────────────────────────────────────────
   attempts = TOTAL tries (default 3). Delay before try n+1 = random(0, min(maxMs, baseMs * 2^(n-1)))
   ("full jitter"), so two hosts that hit the same hiccup do not retry in lock-step.
   `isRetryable` defaults to isTransientError; `beforeRetry(err, attempt)` may resolve true to say
   "the failed try actually landed - stop and treat it as success" (used for the RUN-row INSERT).
   Every retry is logged through `log` with the operation label. */
async function withRetry(fn, {
  label = 'op', attempts = 3, baseMs = 500, maxMs = 8000,
  isRetryable = isTransientError, beforeRetry = null,
  log = (m) => console.warn(m), sleepFn = sleep, random = Math.random,
} = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (e) {
      if (attempt >= attempts || !isRetryable(e)) throw e;
      const delay = Math.round(random() * Math.min(maxMs, baseMs * 2 ** (attempt - 1)));
      log(`[dump-sched] ${label}: transient error on try ${attempt}/${attempts}, retrying in ${delay} ms - `
        + String(e && e.message || e).split('\n')[0].slice(0, 300));
      await sleepFn(delay);
      if (beforeRetry && await beforeRetry(e, attempt)) return undefined;
    }
  }
}

/* ── Cross-host overlap guard, FAIL-CLOSED ────────────────────────────────────
   `queryFn` runs the guard SELECT and resolves to the conflicting row or null. Returns
     { proceed: true }                               no live older run on another host
     { proceed: false, conflict: row }               another host owns it -> SKIPPED (as before)
     { proceed: false, error: Error }                the check itself failed -> do NOT run
   The old code `.catch(() => null)`-ed the query, so a Snowflake hiccup read as "no conflict" and
   let two hosts run the same schedule (the 24-Nov-2026 triple day-wise load shows what that costs).
   Transient errors are retried first, so a one-off blip does not cost the run. */
async function checkOverlap(queryFn, retryOpts = {}) {
  try {
    const conflict = await withRetry(queryFn, { label: 'overlap check', ...retryOpts });
    return conflict ? { proceed: false, conflict } : { proceed: true };
  } catch (error) {
    return { proceed: false, error };
  }
}

module.exports = { createScheduleMutex, isTransientError, withRetry, checkOverlap, TRANSIENT_CODES };
