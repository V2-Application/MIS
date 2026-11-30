'use strict';
/* autoSaleGen/validate.js — the compute request checks, kept apart from the
   router so they can be tested without a Snowflake connection. */

const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && !isNaN(Date.parse(s));

/** null when the request may run, else { status, error }. */
function validateCompute(body, { yesterday, running }) {
  const rd = body?.rd;
  if (!isDate(rd)) return { status: 400, error: 'rd (run date, YYYY-MM-DD) is required.' };
  if (rd > yesterday) return { status: 400, error: `Run date ${rd} is today or later — pick ${yesterday} or an earlier day.` };
  if (running) return { status: 409, error: `A run is already in progress (run ${running}).` };
  return null;
}

module.exports = { validateCompute, isDate };

/** One run start at a time in this process: taken before the first await of a
    compute request, so a double click cannot pass the RUNNING check twice. */
function createRunGate() {
  let held = false;
  return {
    tryAcquire() { if (held) return false; held = true; return true; },
    release() { held = false; },
    get held() { return held; },
  };
}

module.exports.createRunGate = createRunGate;
