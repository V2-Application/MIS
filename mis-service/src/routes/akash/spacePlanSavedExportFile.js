/* ============================================================================
   spacePlanSavedExportFile.js — ticketed saved-plan download, mounted BEFORE the
   authenticated Space Plan router
   ----------------------------------------------------------------------------
   Same reason, and same shape, as natModelRunExportFile.js and
   articlePlanExportFile.js: spacePlan.js opens with router.use(requireAuth), which
   Express runs for every request entering that router whether or not a route
   matches, so a ticketed browser download exempted inside it would still be 401'd.

   WHY A LINK DOWNLOAD AT ALL: see the ticket route in spacePlan.js. In short,
   a 200+ MB file saved from a blob after a long fetch is an "automatic" download
   to Chrome and gets held behind a prompt; a link download started inside the
   click is not.

   NO DATABASE WORK HAPPENS BEFORE THE TICKET IS VERIFIED. The export parameters
   come FROM the ticket, never the query string, so a ticket cannot be replayed
   against a different plan or filter.

   NO TICKET -> next(): header-authenticated callers fall through to the identical
   route in spacePlan.js under its normal permission check. This adds a way in, it
   does not take one away.
   ========================================================================== */
const express = require('express');
const router  = express.Router();

const sp = require('./spacePlan');

router.get('/space-plan-saved-export', async (req, res, next) => {
  if (!req.query.ticket) return next();

  let t;
  try {
    t = sp.savedExport.verifySavedExportTicket(req.query.ticket);
  } catch (e) {
    return res.status(401).json({
      error: e.name === 'TokenExpiredError'
        ? 'this download link has expired — click Export again'
        : 'a valid download ticket is required',
    });
  }

  // The job record the page is polling, so it can say "Chrome asked for the file" and
  // show build / send progress. Absent (an old ticket, a restarted server) = no progress.
  const progress = sp.savedExport.progressFor(t.jid);
  try {
    await sp.savedExport.writeSavedExport(t.q, res, { early: true, progress });
  } catch (e) {
    console.error('[aks-sp/saved-export] ticketed download failed:', e.message);
    // After the early headers the only honest signal left is a cut connection:
    // the browser then marks the download "Failed" instead of saving a broken file.
    if (res.headersSent) return res.destroy(e);
    return next(e);
  }
});

module.exports = router;
