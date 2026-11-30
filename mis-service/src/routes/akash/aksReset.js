'use strict';
/* ============================================================================
   akash/aksReset.js — a Reset that cannot go off by accident.
   ----------------------------------------------------------------------------
   WHY THIS EXISTS, in one paragraph of measured fact.

   The mirrored Reset buttons were implemented the way the originals are:

       router.delete('/reset', perm, async (req, res) => {
         await sf.query(`TRUNCATE TABLE ${GLD}.TRF_IN_PLAN`);
         res.json({ ok: true });
       });

   No body, no scope, no confirmation — the URL IS the command. During endpoint
   verification an automated probe list issued a bare `DELETE /api/aks-trfin/reset`.
   It answered 200 and truncated AKS_GOLD.TRF_IN_PLAN: 3,064 rows, the entire
   parity result, gone. It was recovered only because Snowflake Time Travel was
   on (`INSERT … SELECT … AT(OFFSET => -2400)`). That is written up in
   docs/AKASH_SIR_MODULE_BUILD_STATUS.md §9.

   Two things follow, and this module is both of them.

   1. A DESTRUCTIVE ENDPOINT MUST NOT BE FIREABLE BY REACHING IT. Every reset
      registered here requires a body that names the exact target and states the
      intent. A bare DELETE — no body, wrong body, empty body — gets 400 and a
      description of what it would have deleted. A probe cannot destroy data by
      enumerating URLs, which is the property that was missing.

   2. RESET IS NOW SCOPED BY DEFAULT. `scope` narrows the delete to a whitelisted
      set of key columns (FY_YEAR / FY_WEEK / ST_CD / …). Wiping the whole table
      is still possible — the live module can do it, so the mirror must — but it
      is a SEPARATE, louder request: `all:true` plus the literal acknowledgement
      phrase. You cannot arrive at a full wipe by leaving a field blank.

   DELETE, NOT TRUNCATE. Three reasons, all practical: it takes a WHERE clause so
   scoping is possible at all; it reports how many rows went; and its result is
   checked against a pre-count so the response states the real effect rather than
   a hopeful {ok:true}. Time Travel covers both equally.

   BOTH VERBS ARE REGISTERED. DELETE keeps the live contract (the page's axios
   call sends `{ data: … }`). POST is registered on the same path because a body
   on DELETE is legal but not universally preserved by proxies and gateways, and
   a reset that silently loses its confirmation payload would fail closed —
   correct, but confusing. The POST twin is the reliable path for the UI.

   NEVER PUT THESE PATHS IN A PROBE LIST. The 400 makes that survivable now;
   it does not make it a good idea.
   ========================================================================== */

const sf = require('../../db/snowflake');

/** The literal words a caller must send to wipe an entire table. */
const ACK_PHRASE = 'DELETE ALL ROWS';

const asyncHandler = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/** Column-name whitelist check. Nothing user-supplied is ever interpolated. */
const isSafeCol = (c) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(String(c || ''));

/**
 * Build the WHERE for a scope object, binding every value.
 *
 * @param scope      { FY_YEAR: 2026, ST_CD: 'HA10' }  (case-insensitive keys)
 * @param scopeCols  the columns this target allows scoping on
 * @returns { where, binds, applied, rejected }
 */
function buildScope(scope, scopeCols) {
  const allow = new Map(scopeCols.map(c => [c.toUpperCase(), c]));
  const conds = [], binds = {}, applied = {}, rejected = [];
  let i = 0;
  for (const [rawKey, rawVal] of Object.entries(scope || {})) {
    const key = String(rawKey).toUpperCase();
    const col = allow.get(key);
    if (!col || !isSafeCol(col)) { rejected.push(rawKey); continue; }
    if (rawVal === undefined || rawVal === null || rawVal === '') { rejected.push(rawKey); continue; }
    const values = Array.isArray(rawVal) ? rawVal : [rawVal];
    const names = values.map(v => { const n = `s${i++}`; binds[n] = v; return `@${n}`; });
    conds.push(`${sf.q(col)} IN (${names.join(', ')})`);
    applied[col] = values.length === 1 ? values[0] : values;
  }
  return { where: conds.length ? `WHERE ${conds.join(' AND ')}` : '', binds, applied, rejected };
}

/**
 * Register a guarded reset on `path` for one or more Snowflake tables.
 *
 * @param router
 * @param opts.path       e.g. '/reset'
 * @param opts.perm       an express middleware (requirePermission(...))
 * @param opts.targets    [{ table: 'AKS_GOLD.TRF_IN_PLAN', scopeCols: [...] }, …]
 *                        More than one table = the sub-level resets, which clear
 *                        a matched pair and must stay atomic in intent.
 * @param opts.what       human name used in messages, e.g. 'the weekly Transfer In plan'
 * @param opts.rebuild    one sentence naming how the data can be rebuilt, shown in
 *                        the 400. Honest answer matters: "re-run Execute" is very
 *                        different advice from "it cannot be rebuilt".
 */
function registerReset(router, { path, perm, targets, what, rebuild }) {
  const confirmToken = targets.map(t => t.table).join(',');

  const counts = async () => {
    const out = {};
    for (const t of targets) {
      try { out[t.table] = Number(await sf.scalar(`SELECT COUNT(*) FROM ${t.table}`)); }
      catch { out[t.table] = null; }        // table absent — reported, not fatal
    }
    return out;
  };

  const refuse = async (res, reason, extra = {}) => res.status(400).json({
    error: reason,
    refused: true,
    what,
    target: confirmToken,
    currentRows: await counts(),
    rebuild,
    // The exact payload that WOULD work, so the 400 is a spec and not a riddle.
    requiredPayload: {
      scoped: { confirm: confirmToken, scope: Object.fromEntries(
        targets[0].scopeCols.slice(0, 2).map(c => [c, '<value>'])) },
      everything: { confirm: confirmToken, all: true, acknowledge: ACK_PHRASE },
    },
    allowedScopeColumns: targets[0].scopeCols,
    note:
      'Reset on the mirror is deliberately not fireable by reaching the URL. A bare '
      + 'DELETE with no body is refused — this endpoint truncated 3,064 rows of '
      + 'AKS_GOLD.TRF_IN_PLAN from an automated probe once, and Snowflake Time Travel '
      + 'is the only reason that was recoverable.',
    ...extra,
  });

  const handler = asyncHandler(async (req, res) => {
    // Body may be undefined (bare DELETE), a string (wrong content-type), or {}.
    const body = (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) ? req.body : null;
    if (!body || !Object.keys(body).length) {
      return refuse(res, 'A reset requires a confirmation payload. None was sent.');
    }
    if (String(body.confirm || '') !== confirmToken) {
      return refuse(res,
        `"confirm" must be exactly "${confirmToken}". Got ${JSON.stringify(body.confirm ?? null)}.`);
    }

    const hasScope = body.scope && typeof body.scope === 'object' && Object.keys(body.scope).length > 0;
    const wantsAll = body.all === true;

    if (hasScope && wantsAll) {
      return refuse(res, 'Send either "scope" or "all":true — not both. Ambiguous intent is not executed.');
    }
    if (!hasScope && !wantsAll) {
      return refuse(res,
        'Nothing to scope the reset to. Send "scope" with at least one key column, or '
        + `"all":true with "acknowledge":"${ACK_PHRASE}" to clear the whole table.`);
    }
    if (wantsAll && String(body.acknowledge || '') !== ACK_PHRASE) {
      return refuse(res,
        `A full wipe additionally requires "acknowledge":"${ACK_PHRASE}". `
        + 'Leaving a filter blank must never be a way to delete everything.');
    }

    const before = await counts();
    const results = [];

    for (const t of targets) {
      const { where, binds, applied, rejected } = hasScope
        ? buildScope(body.scope, t.scopeCols)
        : { where: '', binds: {}, applied: {}, rejected: [] };

      if (hasScope && !where) {
        return refuse(res,
          `None of the scope keys are valid for ${t.table}. `
          + `Allowed: ${t.scopeCols.join(', ')}.`, { rejectedScopeKeys: rejected });
      }
      if (rejected.length) {
        // An IGNORED filter on a DELETE is the worst possible silent failure: it
        // widens the blast radius. Refuse instead of dropping it.
        return refuse(res,
          `Scope key(s) ${rejected.join(', ')} are not accepted for ${t.table} and a `
          + 'reset never silently widens its own scope. '
          + `Allowed: ${t.scopeCols.join(', ')}.`, { rejectedScopeKeys: rejected });
      }

      try {
        await sf.query(`DELETE FROM ${t.table} ${where}`, binds);
      } catch (err) {
        // A missing table is not an error for the paired sub-level resets, which
        // the originals guard with TRUNCATE ... IF EXISTS.
        if (t.optional && /does not exist|not authorized/i.test(err.message)) {
          results.push({ table: t.table, skipped: 'table does not exist' });
          continue;
        }
        throw err;
      }
      results.push({ table: t.table, scope: applied });
    }

    const after = await counts();
    const deleted = Object.fromEntries(targets.map(t => [t.table,
      (before[t.table] == null || after[t.table] == null) ? null : before[t.table] - after[t.table]]));

    res.json({
      ok: true, what, mode: hasScope ? 'scoped' : 'all',
      scope: hasScope ? body.scope : null,
      rowsBefore: before, rowsAfter: after, rowsDeleted: deleted,
      targets: results,
      by: (req.user && req.user.username) || 'system',
      note: 'Snowflake Time Travel still holds the deleted rows for this schema\'s retention window.',
    });
  });

  // POST is the reliable verb (bodies always survive); DELETE keeps the live
  // contract. Both require the same payload, so neither is a back door.
  router.post(path, perm, handler);
  router.delete(path, perm, handler);

  // GET describes the reset WITHOUT performing it — what a probe should hit, and
  // what the UI reads to render an honest confirmation dialog with real counts.
  router.get(path, perm, asyncHandler(async (req, res) => res.json({
    what, target: confirmToken, currentRows: await counts(),
    allowedScopeColumns: targets[0].scopeCols, acknowledgePhrase: ACK_PHRASE, rebuild,
    destructive: true, requiresConfirmation: true,
  })));
}

module.exports = { registerReset, ACK_PHRASE, buildScope };
