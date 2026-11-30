/* ============================================================================
   autoSaleGenClrExportFile.js — the ticketed Auto Sale Gen-Art Colour export
   download, mounted BEFORE every /api/aks-saleplan router.

   Each of those routers begins with router.use(requireAuth), and Express runs a
   router-level use() for every request that enters the router — so a browser
   navigation (which cannot send an Authorization header) would get its 401 from
   the FIRST of them, long before autoSaleGenClr.js. Same trap, same fix as
   natModelRunExportFile.js and articlePlanExportFile.js.

   NO DATABASE WORK HAPPENS BEFORE THE TICKET IS VERIFIED. No ticket → next():
   a header-authenticated caller falls through to the identical route inside
   autoSaleGenClr.js. The file itself is written by autoSaleGenClr.exportHandler
   either way, from the query the ticket was minted with.
   ========================================================================== */
const express = require('express');
const router  = express.Router();

const agc = require('./autoSaleGenClr');

const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

router.get('/auto-genclr/export', asyncHandler(async (req, res, next) => {
  if (!req.query.ticket) return next();
  let t;
  try {
    t = agc.verifyExportTicket(req.query.ticket);
  } catch (e) {
    return res.status(401).json({
      error: e.name === 'TokenExpiredError'
        ? 'this download link has expired — click Export again'
        : 'a valid download ticket is required',
    });
  }
  return agc.exportHandler(t.q || {}, res);
}));

module.exports = router;
