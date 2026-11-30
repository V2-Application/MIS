/* ============================================================================
   autoSaleAjayExportFile.js — the ticketed Auto Sale Plan (Ajay) sandbox (Execution / Saved / Live)
   CSV download, mounted BEFORE every /api/aks-saleplan router.

   Each of those routers begins with router.use(requireAuth), and Express runs a
   router-level use() for every request that enters the router — so a browser
   navigation (which cannot send an Authorization header) would get its 401 from
   the first of them. Same trap, same fix as autoSaleGenClrExportFile.js.

   NO DATABASE WORK HAPPENS BEFORE THE TICKET IS VERIFIED. The file is written by
   autoSaleNew.exportHandler, streamed row by row, from the ticket's own query.
   ========================================================================== */
const express = require('express');
const router  = express.Router();

const asn = require('./autoSaleAjay');

const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

router.get('/auto-sale-ajay/export', asyncHandler(async (req, res, next) => {
  if (!req.query.ticket) return next();
  let t;
  try {
    t = asn.verifyExportTicket(req.query.ticket);
  } catch (e) {
    return res.status(401).json({
      error: e.name === 'TokenExpiredError'
        ? 'this download link has expired — click Export again'
        : 'a valid download ticket is required',
    });
  }
  return asn.exportHandler(t.q || {}, res);
}));

module.exports = router;
