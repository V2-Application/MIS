'use strict';
const express      = require('express');
const asyncHandler = require('express-async-handler');
const { getPool, sql } = require('../db/connection');
const { requireAuth }  = require('../middleware/auth');

/* ============================================================================
   Home page "Today" bar (user, 10-Nov-2026).

     GET    /api/home/freshness      -> is yesterday's sale / stock data in?
     GET    /api/home/events         -> current + upcoming events for MY roles
     GET    /api/home/events?all=1   -> every event (admin:manage) for the editor
     POST   /api/home/events         (admin:manage)  { title, kind, startDate, endDate, roles }
     PUT    /api/home/events/:id     (admin:manage)
     DELETE /api/home/events/:id     (admin:manage)

   Freshness reads the MIS Monitor overview (ml-engine /sf-mis-monitor) — the
   same per-day FULL / PARTIAL / MISSING verdicts the Monitor page shows — and
   boils it down to one light per kind. Every signed-in user may read it: it
   says only "loaded up to <date>", no numbers. ml-engine caches the overview
   for 10 min; we keep our own 5-min copy on top so a room full of people
   opening Home does not queue requests at the engine.

   Events are a short admin-kept list (sale events, plan freezes, deadlines,
   holidays), optionally limited to some roles (HOME_EVENTS, db-scripts/547 —
   also created here on first use).
   ============================================================================ */
const router = express.Router();
router.use(requireAuth);

const ML = () => process.env.ML_ENGINE_URL || 'http://localhost:8188';
const isAdmin = req => !!req.user?.permissions?.includes('admin:manage');
const KINDS = ['sale', 'deadline', 'holiday', 'info'];

// ── freshness ────────────────────────────────────────────────────────────────
const FRESH_TTL = 5 * 60 * 1000;
let fresh = null;          // { at, data }
let freshInflight = null;

function ymdMinus(ymd, n) {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
}

/** One kind's coverage list -> a single light. Today is still being billed, so
 *  the check is on YESTERDAY (IST), like the Monitor's own health endpoint. */
function light(kind, days, todayIst, freshest, lastRun) {
  const y = ymdMinus(todayIst, 1);
  const yd = (days || []).find(d => d.dt === y);
  let level = 'green', note = 'Yesterday fully loaded';
  if (!yd) { level = 'amber'; note = 'Yesterday not scored yet'; }
  else if (yd.verdict === 'MISSING')  { level = 'red';   note = `Yesterday not loaded — ${yd.why}`; }
  else if (yd.verdict === 'PARTIAL')  { level = 'amber'; note = `Yesterday partly loaded — ${yd.why}`; }
  else if (yd.verdict === 'NOT_IN_SOURCE') note = 'No billing yesterday';
  if (lastRun && /fail|error/i.test(lastRun.status || '') && level === 'green') {
    level = 'amber'; note += ' · last load run failed';
  }
  return {
    kind, level, note, upTo: freshest || null,
    lastLoadedAt: yd?.lastLoadedAt || lastRun?.finishedAt || null,
    lastRunStatus: lastRun?.status || null,
  };
}

async function loadFreshness() {
  const r = await fetch(`${ML()}/sf-mis-monitor/overview?days=7`, { signal: AbortSignal.timeout(120_000) });
  if (!r.ok) throw new Error(`MIS monitor answered ${r.status}`);
  const o = await r.json();
  const today = o.todayIst;
  return {
    todayIst: today,
    kinds: ['sale', 'stock'].map(k =>
      light(k, o.coverage?.[k], today, o.freshestSoundDay?.[k], o.lastRuns?.[k])),
    stale: (o.staleRuns || []).length,
    checkedAt: new Date().toISOString(),
  };
}

router.get('/freshness', asyncHandler(async (req, res) => {
  if (fresh && Date.now() - fresh.at < FRESH_TTL) return res.json(fresh.data);
  try {
    freshInflight = freshInflight || loadFreshness().finally(() => { freshInflight = null; });
    const data = await freshInflight;
    fresh = { at: Date.now(), data };
    res.json(data);
  } catch (e) {
    // The bar just hides the chip — say why for whoever opens devtools.
    res.json({ unavailable: true, error: String(e.message || e).slice(0, 200), kinds: [] });
  }
}));

// ── events ───────────────────────────────────────────────────────────────────
let ready = false;
async function ensureTable(pool) {
  if (ready) return;
  await pool.request().query(`
    IF OBJECT_ID('dbo.HOME_EVENTS', 'U') IS NULL
      CREATE TABLE dbo.HOME_EVENTS (
        ID         INT IDENTITY(1,1) PRIMARY KEY,
        TITLE      NVARCHAR(120) NOT NULL,
        KIND       NVARCHAR(20)  NOT NULL DEFAULT 'info',
        START_DATE DATE          NOT NULL,
        END_DATE   DATE          NULL,
        ROLES      NVARCHAR(400) NULL,
        CREATED_BY NVARCHAR(100) NULL,
        CREATED_AT DATETIME2     NOT NULL DEFAULT SYSDATETIME(),
        UPDATED_AT DATETIME2     NULL
      );`);
  ready = true;
}

const COLS = `ID AS id, TITLE AS title, KIND AS kind,
  CONVERT(VARCHAR(10), START_DATE, 23) AS startDate, CONVERT(VARCHAR(10), END_DATE, 23) AS endDate,
  ROLES AS roles, CREATED_BY AS createdBy`;

const rolesOf = csv => String(csv || '').split(',').map(x => x.trim().toUpperCase()).filter(Boolean);

router.get('/events', asyncHandler(async (req, res) => {
  const pool = await getPool();
  await ensureTable(pool);
  if (req.query.all === '1') {
    if (!isAdmin(req)) return res.status(403).json({ error: 'Only administrators can list every event' });
    const r = await pool.request().query(`SELECT ${COLS} FROM dbo.HOME_EVENTS ORDER BY START_DATE DESC, ID DESC`);
    return res.json({ events: r.recordset, canEdit: true });
  }
  // Running now, or starting within 60 days.
  const r = await pool.request().query(`
    SELECT ${COLS} FROM dbo.HOME_EVENTS
     WHERE COALESCE(END_DATE, START_DATE) >= CAST(GETDATE() AS DATE)
       AND START_DATE <= DATEADD(day, 60, CAST(GETDATE() AS DATE))
     ORDER BY START_DATE, ID`);
  const mine = new Set((req.user.roles || []).map(x => String(x).toUpperCase()));
  const events = r.recordset.filter(e => {
    const allowed = rolesOf(e.roles);
    return !allowed.length || isAdmin(req) || allowed.some(x => mine.has(x));
  });
  res.json({ events, canEdit: isAdmin(req) });
}));

function validate(b) {
  const title = String(b?.title || '').trim().slice(0, 120);
  const kind = KINDS.includes(b?.kind) ? b.kind : 'info';
  const re = /^\d{4}-\d{2}-\d{2}$/;
  const startDate = String(b?.startDate || '');
  const endDate = b?.endDate ? String(b.endDate) : null;
  if (!title) return { error: 'Title is required' };
  if (!re.test(startDate)) return { error: 'Start date is required (YYYY-MM-DD)' };
  if (endDate && !re.test(endDate)) return { error: 'End date must be YYYY-MM-DD' };
  if (endDate && endDate < startDate) return { error: 'End date is before the start date' };
  const roles = (Array.isArray(b?.roles) ? b.roles : rolesOf(b?.roles))
    .map(x => String(x).trim().toUpperCase()).filter(Boolean).join(',').slice(0, 400) || null;
  return { title, kind, startDate, endDate, roles };
}

const bind = (rq, v) => rq
  .input('title', sql.NVarChar(120), v.title)
  .input('kind',  sql.NVarChar(20),  v.kind)
  .input('sd',    sql.Date,          v.startDate)
  .input('ed',    sql.Date,          v.endDate)
  .input('roles', sql.NVarChar(400), v.roles);

router.post('/events', asyncHandler(async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Only administrators can add events' });
  const v = validate(req.body);
  if (v.error) return res.status(400).json(v);
  const pool = await getPool();
  await ensureTable(pool);
  const r = await bind(pool.request(), v)
    .input('by', sql.NVarChar(100), req.user.username || String(req.user.id))
    .query(`INSERT INTO dbo.HOME_EVENTS (TITLE, KIND, START_DATE, END_DATE, ROLES, CREATED_BY)
            OUTPUT INSERTED.ID VALUES (@title, @kind, @sd, @ed, @roles, @by)`);
  res.json({ ok: true, id: r.recordset[0].ID });
}));

router.put('/events/:id', asyncHandler(async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Only administrators can edit events' });
  const v = validate(req.body);
  if (v.error) return res.status(400).json(v);
  const pool = await getPool();
  await ensureTable(pool);
  const r = await bind(pool.request(), v).input('id', sql.Int, parseInt(req.params.id, 10))
    .query(`UPDATE dbo.HOME_EVENTS SET TITLE=@title, KIND=@kind, START_DATE=@sd, END_DATE=@ed,
                   ROLES=@roles, UPDATED_AT=SYSDATETIME() WHERE ID=@id`);
  if (!r.rowsAffected[0]) return res.status(404).json({ error: 'Event not found' });
  res.json({ ok: true });
}));

router.delete('/events/:id', asyncHandler(async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: 'Only administrators can delete events' });
  const pool = await getPool();
  await ensureTable(pool);
  await pool.request().input('id', sql.Int, parseInt(req.params.id, 10))
    .query(`DELETE FROM dbo.HOME_EVENTS WHERE ID=@id`);
  res.json({ ok: true });
}));

module.exports = router;
