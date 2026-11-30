'use strict';

/* ============================================================================
   minQtyAdjust.js — the "Option PR QTY — Min Adjustment" rule, ported from
   option_pr_min_majcat_app.py (v4.3.1), for the Option PR page's
   "Min Qty · MAJ-CAT" tab.

   READ-ONLY BY DESIGN. It is handed the stored Option PR lines
   (RDC × MAJ_CAT × RNG_SEG × OPT_NO × MONTH, qty = PUR_OP_QTY), works on copies,
   and returns a MAJ-CAT roll-up. Nothing is written back: the Options, Option PR
   and Summary numbers are exactly what those tabs stored.

   The mapping onto the desktop tool:
     option row      = RDC_CD + MAJ_CAT + RNG_SEG + OPT_NO
     month columns   = the months in scope, in date order
     SSN TTL         = the option's own month sum (no separate season total here,
                       so the tool's ±1 rounding residual cannot arise)
     lift pool       = RDC_CD + MAJ_CAT + RNG_SEG — the tool's RDC + MAJ-CAT + RNG
   Month groups are not ported: the stored data has no phase row, which is the
   tool's "one phase over the whole season" case.

   forward_pass / backward_merge / _fund_pool / scale_months_to_total /
   _allocate_proportional follow the Python line for line; keep them that way so
   a number here can be checked against the desktop tool.
   ========================================================================== */

const normKey = v => String(v ?? '').trim().toUpperCase();

/** Floor for a MAJ-CAT: an override wins, else the default. 0 = rule off. */
function resolveFloor(majCat, defaultMin, overrides) {
  const k = normKey(majCat);
  if (overrides && Object.prototype.hasOwnProperty.call(overrides, k)) return overrides[k];
  return defaultMin;
}

// ── Stage 2 — the month rule ────────────────────────────────────────────────

/** Left → right through originally-active months (option_pr_min_majcat_app.py forward_pass). */
function forwardPass(orig, ssn, minQty) {
  const n = orig.length;
  if (ssn === 0) return new Array(n).fill(0);
  const q = orig.slice();

  const s = q.reduce((a, b) => a + b, 0);
  if (s !== ssn && s > 0 && Math.abs(s - ssn) <= 2) {
    for (let i = n - 1; i >= 0; i--) {
      if (q[i] > 0) { q[i] = Math.max(0, q[i] + ssn - s); break; }
    }
  }

  const active = [];
  for (let i = 0; i < n; i++) if (q[i] > 0) active.push(i);
  if (!active.length) return new Array(n).fill(0);

  const m = active.length;
  const qa = active.map(i => q[i]);
  for (let k = 0; k < m; k++) {
    if (qa[k] < minQty) {
      let future = 0;
      for (let j = k + 1; j < m; j++) future += qa[j];
      if (future < minQty) {
        // Rule 2: what is left is itself below MIN — consolidate it all here.
        qa[k] += future;
        for (let j = k + 1; j < m; j++) qa[j] = 0;
        break;
      }
      // Rule 1: bump to MIN, borrow the shortfall from the next active month(s).
      let shortfall = minQty - qa[k];
      qa[k] = minQty;
      for (let j = k + 1; j < m; j++) {
        const take = Math.min(qa[j], shortfall);
        qa[j] -= take;
        shortfall -= take;
        if (shortfall === 0) break;
      }
    }
  }

  const result = new Array(n).fill(0);
  for (let k = 0; k < m; k++) result[active[k]] = qa[k];
  const total = result.reduce((a, b) => a + b, 0);
  if (total !== ssn) {
    for (let k = m - 1; k >= 0; k--) {
      if (result[active[k]] > 0) { result[active[k]] += ssn - total; break; }
    }
  }
  return result;
}

/** Right → left, gap-aware: a sub-min tail merges into the nearest previous active month. */
function backwardMerge(s1, orig, ssn, minQty) {
  const n = s1.length;
  const eff = s1.slice();
  for (let i = n - 1; i >= 0; i--) {
    if (orig[i] === 0) { eff[i] = 0; continue; }
    for (let j = i + 1; j < n; j++) {
      if (orig[j] > 0) {
        if (eff[j] > 0 && eff[j] < minQty) { eff[i] += eff[j]; eff[j] = 0; }
        break;
      }
    }
  }
  const total = eff.reduce((a, b) => a + b, 0);
  const active = [];
  for (let i = 0; i < n; i++) if (orig[i] > 0) active.push(i);
  if (total !== ssn && active.length) {
    for (let k = active.length - 1; k >= 0; k--) {
      if (eff[active[k]] > 0) { eff[active[k]] += ssn - total; break; }
    }
  }
  return eff;
}

function adjustOption(months, ssn, minQty) {
  return backwardMerge(forwardPass(months, ssn, minQty), months, ssn, minQty);
}

// ── Stage 1 — the option lift ───────────────────────────────────────────────

/** Re-spread months pro-rata to a new total; gap months stay 0; integer-exact. */
function scaleMonthsToTotal(orig, newTotal) {
  const n = orig.length;
  if (newTotal <= 0) return new Array(n).fill(0);
  const s = orig.reduce((a, b) => a + b, 0);
  if (s <= 0) return new Array(n).fill(0);
  const raw = orig.map(v => (v > 0 ? (v / s) * newTotal : 0));
  const out = raw.map(v => Math.trunc(v));
  let rem = newTotal - out.reduce((a, b) => a + b, 0);
  const order = [];
  for (let i = 0; i < n; i++) if (orig[i] > 0) order.push(i);
  order.sort((a, b) => (raw[b] - Math.trunc(raw[b])) - (raw[a] - Math.trunc(raw[a])));
  let k = 0;
  while (rem > 0 && order.length) { out[order[k % order.length]] += 1; rem -= 1; k += 1; }
  return out;
}

/** Split `amount` pro-rata to weights, never giving a key more than its weight. */
function allocateProportional(amount, weights) {
  const keys = Object.keys(weights);
  const out = Object.fromEntries(keys.map(k => [k, 0]));
  const totalW = keys.reduce((a, k) => a + weights[k], 0);
  if (amount <= 0 || totalW <= 0) return out;
  const raw = Object.fromEntries(keys.map(k => [k, amount * weights[k] / totalW]));
  for (const k of keys) out[k] = Math.min(Math.trunc(raw[k]), weights[k]);
  let rem = amount - keys.reduce((a, k) => a + out[k], 0);
  const order = keys.slice().sort((a, b) => (raw[b] - Math.trunc(raw[b])) - (raw[a] - Math.trunc(raw[a])));
  while (rem > 0) {
    let moved = false;
    for (const k of order) {
      if (rem === 0) break;
      if (out[k] < weights[k]) { out[k] += 1; rem -= 1; moved = true; }
    }
    if (!moved) break;
  }
  return out;
}

/** One pool's funding decision: smallest need first, complete fills only. */
function fundPool(opts, donorMult) {
  const usable = opts.filter(o => o.floor > 0 && o.total > 0);
  const recv = usable.filter(o => o.total < o.floor);
  const need = new Map(recv.map(o => [o, o.floor - o.total]));
  const donors = usable.filter(o => o.total > Math.round(donorMult * o.floor));
  const head = {};
  donors.forEach((o, i) => { head[i] = o.total - Math.round(donorMult * o.floor); });

  const totalNeed = [...need.values()].reduce((a, b) => a + b, 0);
  const totalAvail = Object.values(head).reduce((a, b) => a + b, 0);
  let left = Math.min(totalNeed, totalAvail);
  const funded = [];
  const sorted = recv.slice().sort((a, b) => (need.get(a) - need.get(b)) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  for (const o of sorted) {
    if (need.get(o) <= left) { funded.push(o); left -= need.get(o); } else break;
  }
  const moved = funded.reduce((a, o) => a + need.get(o), 0);
  const take = allocateProportional(moved, head);
  return { recv, need, funded, donors, take, moved };
}

// ── The roll-up ─────────────────────────────────────────────────────────────

/**
 * rows: [{ RDC_CD, MAJ_CAT, RNG_SEG, OPT_NO, MONTH_YEAR, MONTH_DATE, PUR_OP_QTY }]
 * cfg:  { defaultMin, overrides: {MAJ_CAT: n}, lift: bool, donorMult }
 * Returns { data: [one row per MAJ_CAT], total: {grand-total row}, months, errors }.
 */
function minQtyMajCatSummary(rows, cfg) {
  const defaultMin = Math.max(0, Math.round(Number(cfg.defaultMin) || 0));
  const overrides = {};
  for (const [k, v] of Object.entries(cfg.overrides || {})) {
    const n = Number(v);
    if (normKey(k) && Number.isFinite(n) && n >= 0) overrides[normKey(k)] = Math.round(n);
  }
  const lift = !!cfg.lift;
  // Option level (one line per option, like the desktop tool's ADJUSTED PR QTY sheet) is
  // opt-in: ~40k lines at All Categories, so it is only built when asked for.
  const wantOptions = !!cfg.optionRows;
  const OPT_FIELDS = ['MAJ_CAT', 'RDC_CD', 'RNG_SEG', 'OPT_NO', 'MIN_QTY', 'MIN_SRC', 'ROLE', 'LIFT',
    'PR_QTY', 'ADJ_PR_QTY', 'ACT_MONTHS', 'MONTHS_BELOW_MIN', 'ADJ_MONTHS', 'ADJ_MONTHS_BELOW_MIN',
    'QTY_MOVED', 'ERRORS', 'ORIG_M', 'ADJ_M'];
  const optRows = [];
  const donorMult = Number(cfg.donorMult) > 0 ? Number(cfg.donorMult) : 2;

  // Months in scope, by real date — "later month" means the next column to the right.
  const mDate = new Map();
  for (const r of rows) {
    if (!mDate.has(r.MONTH_YEAR)) {
      const d = r.MONTH_DATE ? new Date(r.MONTH_DATE) : new Date(`01-${r.MONTH_YEAR}`);
      mDate.set(r.MONTH_YEAR, isNaN(d) ? 0 : d.getTime());
    }
  }
  const months = [...mDate.keys()].sort((a, b) => mDate.get(a) - mDate.get(b));
  const mIdx = new Map(months.map((m, i) => [m, i]));

  // Option lines → month vectors. Only positive quantities are active; the rest are gaps.
  const options = new Map();
  for (const r of rows) {
    const q = Math.round(Number(r.PUR_OP_QTY) || 0);
    if (q <= 0) continue;
    const key = [r.RDC_CD, r.MAJ_CAT, r.RNG_SEG, r.OPT_NO].join('\u0001');
    let o = options.get(key);
    if (!o) {
      o = { key, rdc: r.RDC_CD, cat: String(r.MAJ_CAT ?? ''), seg: r.RNG_SEG,
            orig: new Array(months.length).fill(0) };
      options.set(key, o);
    }
    o.orig[mIdx.get(r.MONTH_YEAR)] += q;
  }

  for (const o of options.values()) {
    o.floor = resolveFloor(o.cat, defaultMin, overrides);
    o.total = o.orig.reduce((a, b) => a + b, 0);
    o.target = o.total;
    o.role = o.floor === 0 ? 'Min rule off' : '';
  }

  // Stage 1 — lift, per RDC + MAJ_CAT + RNG_SEG pool.
  if (lift) {
    const pools = new Map();
    for (const o of options.values()) {
      const pk = [o.rdc, normKey(o.cat), o.seg].join('\u0001');
      if (!pools.has(pk)) pools.set(pk, []);
      pools.get(pk).push(o);
    }
    for (const opts of pools.values()) {
      const r = fundPool(opts, donorMult);
      for (const o of r.funded) { o.target = o.total + r.need.get(o); o.role = 'Lifted'; }
      for (const o of r.recv) if (!r.funded.includes(o)) o.role = 'Short — unfunded';
      r.donors.forEach((o, i) => { if (r.take[i]) { o.target = o.total - r.take[i]; o.role = 'Donor'; } });
    }
  }

  /* Stage 2 — month rule, then the checks, rolled up at THREE levels:
       MAJ_CAT  ▸  MAJ_CAT × RDC  ▸  MAJ_CAT × RDC × RNG_SEG
     Every level carries the same measures plus the month vectors ORIG_M / ADJ_M (aligned
     with `months`), so the tab can show the month-wise ADJ columns at any depth. */
  const blank = (level, cat, rdc = null, seg = null) => ({
    LEVEL: level, MAJ_CAT: cat, RDC_CD: rdc, RNG_SEG: seg,
    MIN_QTY: null, MIN_SRC: '', OPTIONS: 0, PR_QTY: 0,
    OPT_BELOW_MIN: 0, ACT_MONTHS: 0, MONTHS_BELOW_MIN: 0,
    LIFTED: 0, UNFUNDED: 0, DONORS: 0, QTY_LIFTED: 0,
    OPT_ADJUSTED: 0, QTY_MOVED: 0, ADJ_MONTHS: 0, ADJ_MONTHS_BELOW_MIN: 0,
    ADJ_PR_QTY: 0, ERRORS: 0,
    ORIG_M: new Array(months.length).fill(0), ADJ_M: new Array(months.length).fill(0),
  });
  const byCat = new Map(), byRdc = new Map(), bySeg = new Map();
  const bucket = (map, key, make) => { let b = map.get(key); if (!b) { b = make(); map.set(key, b); } return b; };
  const errors = [];

  for (const o of options.values()) {
    const ck = normKey(o.cat);
    const catLabel = o.cat || '(blank)';
    const rdc = String(o.rdc ?? ''), seg = String(o.seg ?? '');
    const lv = [
      bucket(byCat, ck, () => blank('MAJ_CAT', catLabel)),
      bucket(byRdc, `${ck}\u0001${rdc}`, () => blank('RDC', catLabel, rdc)),
      bucket(bySeg, `${ck}\u0001${rdc}\u0001${seg}`, () => blank('RNG_SEG', catLabel, rdc, seg)),
    ];

    const base = o.target !== o.total ? scaleMonthsToTotal(o.orig, o.target) : o.orig;
    const adj = o.floor > 0 ? adjustOption(base, o.target, o.floor) : o.orig.slice();
    const adjTotal = adj.reduce((a, b) => a + b, 0);

    // Per-option facts, computed once and added to every level.
    let actM = 0, belowM = 0, adjM = 0, adjBelowM = 0, moved = 0, changed = false, rowErr = 0;
    for (let i = 0; i < months.length; i++) {
      const a = o.orig[i], b = adj[i];
      if (a > 0) { actM += 1; if (o.floor > 0 && a < o.floor) belowM += 1; }
      if (b > 0) { adjM += 1; if (o.floor > 0 && b < o.floor) adjBelowM += 1; }
      if (b > a) moved += b - a;          // quantity arriving in a month (moves + lift)
      if (b !== a) changed = true;
      // The tool's validation: no gap month filled, no negative month.
      if (a === 0 && b !== 0) rowErr += 1;
      if (b < 0) rowErr += 1;
    }
    if (adjTotal !== o.target) rowErr += 1;
    // A sub-min month is only an ERROR when the option's own total could have met the floor.
    if (o.floor > 0 && o.target >= o.floor && adj.some(v => v > 0 && v < o.floor)) rowErr += 1;
    if (rowErr && errors.length < 50) errors.push(`${o.rdc} | ${o.cat} | ${o.seg} | OPT ${o.key.split('\u0001')[3]}`);

    if (wantOptions) {
      // Compact: values in OPT_FIELDS order (field names are sent once, not per line).
      optRows.push([o.cat, rdc, seg, o.key.split('')[3], o.floor,
        o.floor === 0 ? 'Rule off' : Object.prototype.hasOwnProperty.call(overrides, ck) ? 'Override' : 'Default',
        o.role || '—', o.target - o.total, o.total, adjTotal, actM, belowM, adjM, adjBelowM,
        moved, rowErr ? 1 : 0, o.orig, adj]);
    }
    for (const c of lv) {
      c.MIN_QTY = o.floor;
      c.MIN_SRC = o.floor === 0 ? 'Rule off' : Object.prototype.hasOwnProperty.call(overrides, ck) ? 'Override' : 'Default';
      c.OPTIONS += 1;
      c.PR_QTY += o.total;
      c.ADJ_PR_QTY += adjTotal;
      if (o.floor > 0 && o.total < o.floor) c.OPT_BELOW_MIN += 1;
      if (o.role === 'Lifted') { c.LIFTED += 1; c.QTY_LIFTED += o.target - o.total; }
      if (o.role === 'Short — unfunded') c.UNFUNDED += 1;
      if (o.role === 'Donor') c.DONORS += 1;
      c.ACT_MONTHS += actM; c.MONTHS_BELOW_MIN += belowM;
      c.ADJ_MONTHS += adjM; c.ADJ_MONTHS_BELOW_MIN += adjBelowM;
      c.QTY_MOVED += moved;
      if (changed) c.OPT_ADJUSTED += 1;
      if (rowErr) c.ERRORS += 1;
      for (let i = 0; i < months.length; i++) { c.ORIG_M[i] += o.orig[i]; c.ADJ_M[i] += adj[i]; }
    }
  }

  // Assemble the tree: MAJ_CAT ▸ RDC ▸ RNG_SEG, each level sorted by its own key.
  const cmp = (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true });
  const segsOf = new Map();
  for (const [k, r] of bySeg) {
    const parent = k.split('\u0001').slice(0, 2).join('\u0001');
    if (!segsOf.has(parent)) segsOf.set(parent, []);
    segsOf.get(parent).push(r);
  }
  const rdcsOf = new Map();
  for (const [k, r] of byRdc) {
    r.children = (segsOf.get(k) || []).sort((a, b) => cmp(a.RNG_SEG, b.RNG_SEG));
    const parent = k.split('\u0001')[0];
    if (!rdcsOf.has(parent)) rdcsOf.set(parent, []);
    rdcsOf.get(parent).push(r);
  }
  for (const [k, r] of byCat) r.children = (rdcsOf.get(k) || []).sort((a, b) => cmp(a.RDC_CD, b.RDC_CD));

  const data = [...byCat.values()].sort((a, b) => cmp(a.MAJ_CAT, b.MAJ_CAT));
  const total = blank('TOTAL', 'GRAND TOTAL');
  for (const r of data) {
    for (const k of Object.keys(total)) if (typeof total[k] === 'number') total[k] += r[k];
    for (let i = 0; i < months.length; i++) { total.ORIG_M[i] += r.ORIG_M[i]; total.ADJ_M[i] += r.ADJ_M[i]; }
  }
  total.MIN_QTY = null;
  const optionTable = wantOptions ? { fields: OPT_FIELDS, rows: optRows } : null;
  return { data, total, months, errors, defaultMin, overrides, lift, donorMult, optionTable };
}

module.exports = {
  forwardPass, backwardMerge, adjustOption, scaleMonthsToTotal, allocateProportional,
  fundPool, minQtyMajCatSummary, normKey,
};
