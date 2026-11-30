/* Stop a running "Load from proc" CALL in Snowflake (24-Nov-2026).

   The job runners (routes/akash/masterData.js startProcJob, routes/akash/varRef.js
   startJob) run one CALL per step and stop the loop on a thrown error. So "stop"
   is two things: a flag the loop checks before each step, and cancelling the CALL
   that is in flight right now — Snowflake then throws in the awaiting sf.query and
   the loop breaks.

   The driver does not hand back a query id, so the in-flight CALL is found by its
   exact text in QUERY_HISTORY (the app's own user, still RUNNING/QUEUED)
   and cancelled with SYSTEM$CANCEL_QUERY. Cancelling a CALL also cancels the child
   statement it is running; a proc cancelled before its MERGE/INSERT writes nothing. */
const sf = require('./snowflake');

async function cancelRunningCall(callSql) {
  const rows = await sf.query(
    `SELECT QUERY_ID FROM TABLE(V2RETAIL.INFORMATION_SCHEMA.QUERY_HISTORY(RESULT_LIMIT => 10000))
      WHERE EXECUTION_STATUS IN ('RUNNING', 'QUEUED', 'RESUMING_WAREHOUSE', 'BLOCKED')
        AND TRIM(QUERY_TEXT) = @q`, { q: callSql.trim() });
  const cancelled = [];
  for (const r of rows) {
    const id = r.QUERY_ID;
    if (!/^[0-9a-f-]{20,}$/i.test(id)) continue;
    try { await sf.query(`SELECT SYSTEM$CANCEL_QUERY('${id}') AS R`); cancelled.push(id); }
    catch (e) { console.warn(`[aksProcCancel] cancel ${id} failed: ${e.message}`); }
  }
  return cancelled;
}

module.exports = { cancelRunningCall };
