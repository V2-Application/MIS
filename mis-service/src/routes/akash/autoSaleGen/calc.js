'use strict';
/* ============================================================================
   autoSaleGen/calc.js — Auto Sale Gen formulas, one row at a time (pure JS)
   ----------------------------------------------------------------------------
   The reference copy of BRD section 5B ("4.8 SALE & DISP NEW TEMPLATE –
   GEN_ART_CLR", row 111). sql.js emits the same steps as Snowflake SQL; the
   parity script (scripts/asg_parity.js) checks one against the other. Template
   column letters are noted beside each step. Excel-exact by default (spec D4).
   ========================================================================== */

const DAY = 86400000;
const MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const parse = s => new Date(`${s}T00:00:00Z`);
const pad = n => String(n).padStart(2, '0');
const ymd = d => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const diffDays = (a, b) => Math.round((parse(a) - parse(b)) / DAY);
const eom = s => { const d = parse(s); return ymd(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0))); };
const div = (a, b) => (b ? a / b : 0);
const OLD_OP = '1900-01-01';

/** M0..M+5 from the run date: label 'OCT-2026', first day, days in month. */
function monthsFrom(rd) {
  const d = parse(rd);
  return Array.from({ length: 6 }, (_, i) => {
    const f = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + i, 1));
    return {
      i, label: `${MON[f.getUTCMonth()]}-${f.getUTCFullYear()}`, date: ymd(f),
      days: new Date(Date.UTC(f.getUTCFullYear(), f.getUTCMonth() + 1, 0)).getUTCDate(),
    };
  });
}

/** 5.1 — D store age, E MTD days, F LW days, G remaining days, H month days. */
function dayCounts(rd, op) {
  const o = op || OLD_OP;
  const age = diffDays(rd, o);                                     // RD − OP
  const D = Math.max(age, 0);
  const E = Math.min(parse(rd).getUTCDate(), Math.max(age + 1, 0));
  const F = age >= 7 ? 7 : Math.max(age + 1, 0);
  const G = Math.max(diffDays(eom(rd), rd > o ? rd : o), 0);
  return { D, E, F, G, H: E + G };
}

/* ── reference blocks: the five sales windows, editable on the page (user, 21-Oct-2026) ── */
const BLOCK_ROLES = ['LW', 'LTLW', 'MTD', 'L30', 'LM'];
const addD = (s, k) => ymd(new Date(parse(s).getTime() + k * DAY));
const isDate = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && ymd(parse(s)) === s;
const span = (frm, to) => diffDays(to, frm) + 1;

/** The BRD windows for a run date — what the Excel uses (BRD section 3). */
function defaultBlocks(rd, P) {
  const d = parse(rd);
  const mk = (label, frm, to) => ({ label, frm, to, days: span(frm, to) });
  return {
    LW: mk('LW', addD(rd, -6), rd),
    LTLW: mk('L to LW', addD(rd, -13), addD(rd, -7)),
    MTD: mk('MTD', ymd(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1))), rd),
    L30: mk('L-30D', addD(rd, -((P?.l30Window || 30) - 1)), rd),
    LM: mk('LM', ymd(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1))), ymd(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 0)))),
  };
}

/** Posted blocks, checked; a block not posted is its default. Throws a 400 error. */
function parseBlocks(input, rd, P) {
  const def = defaultBlocks(rd, P);
  const out = {};
  for (const role of BLOCK_ROLES) {
    const b = input?.[role];
    if (!b) { out[role] = def[role]; continue; }
    const label = String(b.label || def[role].label).slice(0, 60);
    const bad = msg => Object.assign(new Error(`${role} (${label}): ${msg}`), { status: 400 });
    if (!isDate(b.frm) || !isDate(b.to)) throw bad('needs From and To.');
    if (b.to < b.frm) throw bad(`runs backwards (${b.frm} to ${b.to}).`);
    if (b.to > rd) throw bad(`ends after the run date ${rd}.`);
    out[role] = { label, frm: b.frm, to: b.to, days: span(b.frm, b.to) };
  }
  return out;
}

/** 5.1 / 5.2 divisors over the blocks. On the default blocks these are the Excel's:
    F = 7 (or days open), E = MTD days open, L-30D = MIN(30, store age), LM = 31. */
function blockDivisors(blocks, op, rd, P) {
  const o = op || OLD_OP;
  const lwAge = diffDays(blocks.LW.to, o);
  const F = lwAge >= blocks.LW.days ? blocks.LW.days : Math.max(lwAge + 1, 0);
  const E = Math.min(blocks.MTD.days, Math.max(diffDays(blocks.MTD.to, o) + 1, 0));
  const L30 = Math.min(blocks.L30.days, Math.max(diffDays(blocks.L30.to, o), 0));
  return { F, E, L30, LM: P.lmDivisor };
}

/** 5.3 — margin-adjusted rate (BG / CO / DF / DW). */
function revRate({ rate, saleV, gmV, window }, P) {
  if (!(saleV > 0) || gmV / saleV >= P.gmThreshold) return Math.max(rate, 0);
  const numr = gmV < 0 && P.negGmWindows.includes(window) ? saleV * P.negGmFactor : saleV;
  const scale = Math.max(P.minScale, div(numr, (saleV - gmV) / (1 - P.gmThreshold)));
  return Math.max(rate * scale, 0);
}

/** 5.4 — FD, the base daily rate for the rest of the run month. */
function baseRate({ revLw, revL30, isNew2, growth }, P) {
  const k = isNew2 ? P.new2Factor : 1;
  const g = growth === null || growth === undefined || !Number.isFinite(growth) ? 1 : growth;
  const gUse = P.allowDegrowth ? g : Math.max(1, g);
  return Math.max(revLw * k * gUse, revLw === 0 ? P.l30Fallback * revL30 : 0, 0);
}

/** 5.5 — FE, the run month's average daily rate. */
const currentAvg = ({ mtdQ, FD, G, H }) => div(Math.max(mtdQ, 0) + FD * G, H);

/** 5.6 — month-on-month budget index (EI..EM). */
function budgetIndex(bPrev, bCur, P) {
  let idx;
  if (bCur > 0 && !(bPrev > 0)) idx = P.idxStart;
  else if (bPrev > 0 && !(bCur > 0)) idx = 0;
  else if (bPrev > 0 && bCur > 0) idx = bCur / bPrev;
  else idx = 0;
  return Math.min(idx, P.idxCap);
}

/** 5.7 — listed (AJ..AQ). Non-GM has no M9 table: budget > 0 (spec D7). */
const isListed = ({ isGm, dispQty, budget }) => (isGm ? (dispQty > 0 ? 1 : 0) : (budget > 0 ? 1 : 0));

/** 5.9 — qty gate. */
const gate = ({ isUpc, isGm, majDispQty }) => (isUpc ? 0 : majDispQty > 0 ? 1 : isGm ? 0 : 1);

/** One Store × Gen Article × Colour row, every intermediate value (O2). */
function computeRow(inp, P) {
  const months = monthsFrom(inp.rd);
  const days = dayCounts(inp.rd, inp.op);
  const dv = blockDivisors(inp.blocks || defaultBlocks(inp.rd, P), inp.op, inp.rd, P);
  Object.assign(days, { E: dv.E, F: dv.F, H: dv.E + days.G });
  const isGm = P.gmSegs.includes(String(inp.seg || '').toUpperCase());
  const isUpc = inp.status === 'UPC';
  const isNew2 = inp.status === 'NEW-2';
  const w = inp.win;
  const divisor = { LW: dv.F, LTLW: dv.F, MTD: dv.E, L30: dv.L30, LM: dv.LM };
  const rateQ = {}, rateV = {};
  for (const k of Object.keys(divisor)) {                          // 5.2 BF BW CN DE DV
    rateQ[k] = div(w[k].q, divisor[k]);
    rateV[k] = div(w[k].v, divisor[k]);
  }
  const rev = {};
  for (const k of ['LW', 'MTD', 'L30', 'LM']) {
    rev[k] = revRate({ rate: rateQ[k], saleV: w[k].v, gmV: w[k].gm, window: k }, P);
  }
  const FD = baseRate({ revLw: rev.LW, revL30: rev.L30, isNew2, growth: inp.growth }, P);
  const FE = currentAvg({ mtdQ: w.MTD.q, FD, G: days.G, H: days.H });

  const b = inp.budgets, dq = inp.majDisp;
  const idx = [null], fwd = [null];
  const listed = months.map((_, m) => isListed({ isGm, dispQty: dq[m], budget: b[m] }));
  for (let k = 1; k < 6; k++) {                                    // 5.8 FF..FJ
    idx[k] = budgetIndex(b[k - 1], b[k], P);
    fwd[k] = k === 1
      ? Math.max(FE * idx[k], FD, 0) * listed[k]
      : Math.max(fwd[k - 1] * idx[k], 0) * listed[k];
  }
  const cap0 = isGm ? P.cap0.GM : P.cap0.OTHER;
  const capF = isGm ? P.capF.GM : P.capF.OTHER;
  const final = [Math.min(Math.max(rev.LW, rev.L30) * cap0, FD)];  // FL
  for (let k = 1; k < 6; k++) final[k] = Math.min(Math.max(rev.LW, rev.MTD) * capF, fwd[k]);  // FM..FQ

  const gates = months.map((_, m) => gate({ isUpc, isGm, majDispQty: dq[m] }));
  const remQty = final[0] * days.G * gates[0];                     // FS
  const qty = [Math.max(w.MTD.q, 0) + remQty];                     // FT
  for (let k = 1; k < 6; k++) {                                    // FU..FY (FY uses G in the Excel)
    const d = k === 5 && P.m5UsesRemDays ? days.G : months[k].days;
    qty[k] = final[k] * d * gates[k];
  }
  const disp = listed.map(l => (inp.accDen || 0) * 1 * l);         // EW..FB, ACC = 1

  return { days, isGm, rateQ, rateV, rev, FD, FE, idx, listed, fwd, final, gate: gates, remQty, qty, disp };
}

module.exports = { BLOCK_ROLES, defaultBlocks, parseBlocks, blockDivisors, isDate, monthsFrom, dayCounts, revRate, baseRate, currentAvg, budgetIndex, isListed, gate, computeRow };
