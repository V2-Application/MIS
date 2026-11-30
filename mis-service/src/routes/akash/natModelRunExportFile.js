/* ============================================================================
   natModelRunExportFile.js — ticketed export download, mounted BEFORE the
   authenticated NAT Model Studio router
   ----------------------------------------------------------------------------
   THIS EXISTS FOR ONE REASON: ORDER.

   natModelRun.js begins with router.use(requireAuth). Express runs a
   router-level use() for EVERY request that enters the router, whether or not
   any of its routes match — so exempting the download path inside that file does
   nothing: the 401 has already been sent. This is the third time the same trap
   has been paid for in this codebase; see articlePlanExportFile.js, which
   measured it (the download answered {"error":"Authentication required"} in
   1.1ms with a perfectly valid ticket in the query string), and
   spacePlanExportFile.js before it.

   Mounted in index.js AHEAD of natModelRoutes, and it is the ONLY pre-auth route
   on /api/aks-nat-model.

   NO DATABASE WORK HAPPENS BEFORE THE TICKET IS VERIFIED.

   IF THERE IS NO TICKET IT CALLS next(). A header-authenticated caller — a
   script, or anything using the API directly — then falls through to the
   identical route inside natModelRun.js and is handled there under the normal
   permission check. This file adds a way in, it does not take one away.

   THE FILE ITSELF IS WRITTEN BY natModelRun.writeExport, shared with that
   authenticated twin, so the two entry points cannot drift into producing
   different files for the same run.
   ========================================================================== */
const express = require('express');
const router  = express.Router();

const nm = require('./natModelRun');

const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

router.get('/run/:runId/export', asyncHandler(async (req, res, next) => {
  // No ticket: not our business. Let the authenticated router answer it.
  if (!req.query.ticket) return next();

  try {
    nm.verifyExportTicket(req.query.ticket, req.params.runId);
  } catch (e) {
    return res.status(401).json({
      error: e.name === 'TokenExpiredError'
        ? 'this download link has expired — click Export again'
        : 'a valid download ticket is required',
    });
  }

  const loaded = await nm.loadRun(req.params.runId);
  if (!loaded) return res.status(404).json({ error: 'No such run.' });

  return nm.writeExport(res, loaded, req.query.format, req.query.levels);
}));

/* ── THE SAME FILE, AT A URL OFFICE WILL ACCEPT ──────────────────────────────
   `ms-excel:ofv|u|<url>` hands a URL to desktop Excel and Excel fetches it, so
   nothing reaches the Downloads folder. Office decides whether it can open that
   URL by LOOKING AT IT, before any request is made, and it refused the route
   above with "Office doesn't recognize the command it was given" for two
   reasons, both about the shape of the URL rather than what it serves:

     1. THE PATH HAD NO .xlsx ON IT. `/run/<id>/export?format=xlsx` names the
        format in a query parameter, which Office never reads. Microsoft's own
        example for the scheme is `ms-excel:ofv|u|http://host/q4/budget.xlsx` —
        the extension is how the verb is resolved.

     2. THE QUERY STRING ITSELF. Everything after `|u|` is one command argument,
        so an unencoded `?` and `&` inside it are ambiguous, and encoding them
        trades one parsing problem for another.

   So this variant carries BOTH the ticket and the filename in the PATH and has
   no query string at all. A JWT is base64url plus dots, every character of which
   is legal in a path segment.

   THE FILENAME IS THE CALLER'S, AND IT IS CHECKED. It only ever reaches
   writeExport's Content-Disposition, but a path segment is still user input:
   anything but a plain .xlsx name is refused rather than echoed into a header.

   XLSX ONLY, because the extension in the path is a promise about the bytes. */
const XLSX_NAME_RE = /^[A-Za-z0-9 ._-]{1,120}\.xlsx$/;

router.get('/run/:runId/xlsx/:ticket/:filename', asyncHandler(async (req, res) => {
  if (!XLSX_NAME_RE.test(req.params.filename)) {
    return res.status(400).json({ error: 'The filename must be a plain .xlsx name.' });
  }
  try {
    nm.verifyExportTicket(req.params.ticket, req.params.runId);
  } catch (e) {
    return res.status(401).json({
      error: e.name === 'TokenExpiredError'
        ? 'this link has expired — click Open in Excel again'
        : 'a valid ticket is required',
    });
  }

  const loaded = await nm.loadRun(req.params.runId);
  if (!loaded) return res.status(404).json({ error: 'No such run.' });

  return nm.writeExport(res, loaded, 'xlsx', null);
}));

module.exports = router;
