'use strict';
/* ============================================================================
   akash/foundation.js — AKASH SIR MODULE : foundation endpoints (phase P0)
   ----------------------------------------------------------------------------
   These exist so the Snowflake foundation is verifiable from the running
   application, not only from a terminal. They are mounted under /api/aks-upload
   because that is where the Master Data module (P1) lands next, and its promote
   endpoints belong on the same prefix.

   Endpoints
     GET  /ping                     Snowflake connectivity + which AKS_* schemas exist
     GET  /promote/registry         every promotable table and its merge mode
     GET  /promote/:table/spec      one table's promotion contract
     POST /promote/:table           re-run Bronze -> Silver WITHOUT a re-upload
     GET  /schema-check             does the medallion match what the code expects?

   Everything here is read-only EXCEPT POST /promote/:table, which is guarded by
   aks_master:view (the section permission) — a promote rewrites Silver, so it is
   deliberately not open to any authenticated user.
   ============================================================================ */

const express = require('express');
const router  = express.Router();

const sf      = require('../../db/snowflake');
const promote = require('../../db/aksPromote');
const { requireAuth }      = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/rbac');

// Every /api/aks-* endpoint requires a logged-in user, exactly like the modules
// it mirrors. Applied at the router level so no handler can be added without it.
router.use(requireAuth);

// ── GET /ping ───────────────────────────────────────────────────────────────
// The first thing to call after applying db-scripts/200_aks_schemas.sql.
// Reports which of the four schemas exist, so a partially applied foundation
// is visible rather than showing up later as a confusing "table not found".
router.get('/ping', async (req, res) => {
  try {
    const info     = await sf.ping();
    const expected = ['AKS_BRONZE', 'AKS_GOLD', 'AKS_OPS', 'AKS_SILVER'];
    const found    = info.AKS_SCHEMAS || [];
    const missing  = expected.filter(s => !found.includes(s));
    res.json({
      ok: missing.length === 0,
      account:   info.ACCOUNT,
      database:  info.DATABASE,
      schema:    info.SCHEMA,
      warehouse: info.WAREHOUSE,
      role:      info.ROLE,
      version:   info.VERSION,
      schemas:   { expected, found, missing },
      ...(missing.length
        ? { hint: `Apply db-scripts/200_aks_schemas.sql — missing schema(s): ${missing.join(', ')}` }
        : {}),
    });
  } catch (err) {
    // 502 not 500: the failure is a downstream dependency, and the sfqid the
    // adapter attaches is the only practical way to find the statement in
    // QUERY_HISTORY. Swallowing it is what made the old D-Report 500s so slow
    // to diagnose.
    res.status(502).json({ ok: false, error: err.message, sfqid: err.sfqid || null });
  }
});

// ── GET /promote/registry ───────────────────────────────────────────────────
router.get('/promote/registry', (req, res) => {
  const rows = promote.listTables().map(name => {
    const s = promote.spec(name);
    return {
      table: name, mode: s.mode,
      bronze: s.bronze, silver: s.silver,
      key: s.key, scopeCols: s.scopeCols || null,
      upper: s.upper || [], note: s.note || null,
    };
  });
  const byMode = rows.reduce((a, r) => { a[r.mode] = (a[r.mode] || 0) + 1; return a; }, {});
  res.json({ count: rows.length, byMode, tables: rows });
});

// ── GET /promote/:table/spec ────────────────────────────────────────────────
router.get('/promote/:table/spec', (req, res) => {
  try {
    res.json(promote.spec(req.params.table));
  } catch (err) {
    res.status(404).json({ error: err.message });
  }
});

// ── POST /promote/:table ────────────────────────────────────────────────────
// Rebuild Silver from whatever is already in Bronze, for a scope, WITHOUT a
// re-upload. This is the escape hatch from plan sheet 07 §8 rule 3: when a
// transform bug is found in week 3 of production, this is the difference
// between one command and re-collecting 40 files.
router.post('/promote/:table', requirePermission('aks_master:view'), async (req, res) => {
  const { table } = req.params;
  const scope = (req.body && req.body.scope) || {};
  try {
    const report = await promote.repromote(table, scope, req.user && req.user.username);
    res.json({ ok: true, report });
  } catch (err) {
    // A failed assertion is a real failure, not a warning — Snowflake does not
    // enforce UNIQUE, so this assertion IS the constraint. Return the report so
    // the caller can see WHICH assertion failed and on how many rows.
    res.status(422).json({
      ok: false,
      error: err.message,
      report: err.report || null,
      sfqid: err.sfqid || null,
    });
  }
});

// ── GET /schema-check ───────────────────────────────────────────────────────
// Reconciliation rung R-1 (plan sheet 12 §3), scoped to what the promotion
// registry expects: for every registered table, do its Bronze and Silver
// objects exist, and do they share the columns the promote needs?
//
// Run this after each DDL script. It answers "is the medallion actually ready?"
// in one call instead of 41 manual checks.
router.get('/schema-check', async (req, res) => {
  try {
    const results = [];
    for (const name of promote.listTables()) {
      const s = promote.spec(name);
      if (s.mode === promote.MODE.DERIVED) {
        results.push({ table: name, status: 'SKIPPED', reason: 'MODE.DERIVED — refreshed from its Silver parent' });
        continue;
      }
      const [bronzeCols, silverCols] = await Promise.all([
        sf.columnsOf(sf.SCHEMA.BRONZE, s.bronze).catch(() => []),
        sf.columnsOf(sf.SCHEMA.SILVER, s.silver).catch(() => []),
      ]);
      const problems = [];
      if (!bronzeCols.length) problems.push(`Bronze table ${s.bronze} missing`);
      if (!silverCols.length) problems.push(`Silver table ${s.silver} missing`);
      if (bronzeCols.length && silverCols.length) {
        const b = new Set(bronzeCols.map(c => c.COLUMN_NAME.toUpperCase()));
        const v = new Set(silverCols.map(c => c.COLUMN_NAME.toUpperCase()));
        for (const k of s.key.map(x => x.toUpperCase())) {
          if (!b.has(k)) problems.push(`key ${k} missing from Bronze`);
          if (!v.has(k)) problems.push(`key ${k} missing from Silver`);
        }
        for (const c of (s.scopeCols || []).map(x => x.toUpperCase())) {
          if (!v.has(c)) problems.push(`scope column ${c} missing from Silver`);
        }
      }
      results.push({
        table: name,
        status: problems.length ? 'FAIL' : 'PASS',
        bronzeColumns: bronzeCols.length,
        silverColumns: silverCols.length,
        ...(problems.length ? { problems } : {}),
      });
    }
    const fail = results.filter(r => r.status === 'FAIL').length;
    res.json({
      ok: fail === 0,
      summary: {
        total:   results.length,
        pass:    results.filter(r => r.status === 'PASS').length,
        fail,
        skipped: results.filter(r => r.status === 'SKIPPED').length,
      },
      results,
    });
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message, sfqid: err.sfqid || null });
  }
});

module.exports = router;
