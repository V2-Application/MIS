'use strict';

/* rasMonthSplit — Store x Category month-split balancing (2-way IPF / RAS).

   Used by the month-plan vetting (salePlan.js /month-plan-vet-cont*): the
   vetted value of every store x MAJ CAT row is spread over the picked months so
   that BOTH of these hold (operator spec, 10-Oct-2026):

     1. store x month : Σ output(rows of store s, month m) = target(s, m)
                        (W/O STR: the store's plan for that month)
     2. category      : Σ output(rows of category c, all months) = Σ J(c)
                        (the category's vetted total)

   A single row's output total need NOT equal its own J — value may move
   between stores inside a category. Rows with J = 0 stay 0; nothing negative.

   Input  rows: n rows, K months, as flat typed arrays (row-major n*K for plan):
     store[i]  integer store index      (0..nStore-1)
     cat[i]    integer category index   (0..nCat-1)
     plan[i*K+m]  plan value of row i in month m
     J[i]      vetted total of row i
   Options:
     tol (₹, default 0.5), maxIter (default 100),
     scale: 'category' (spec: ΣJ ≠ ΣI -> category targets x ΣI/ΣJ)
          | 'store'    (store-month targets x ΣJ/ΣI — keeps every category's
                        vetted total; used for With STR, whose vetted grand
                        total legitimately differs from plan)
   Output { out: Float64Array n*K, report } — O(n*K) per round, no lookups by key. */
function rasMonthSplit({ n, K, store, cat, plan, J, nStore, nCat, tol = 0.5, maxIter = 100, scale = 'category' }) {
  const out = new Float64Array(n * K);
  const I = new Float64Array(n);
  for (let i = 0; i < n; i++) { let s = 0; for (let m = 0; m < K; m++) s += plan[i * K + m]; I[i] = s; }

  // ── Step 0: aggregates ──
  const stPlan = new Float64Array(nStore * K);         // Σ Plan_m per store
  const stI = new Float64Array(nStore);
  const catJ = new Float64Array(nCat);
  let sumI = 0, sumJ = 0;
  for (let i = 0; i < n; i++) {
    const s = store[i];
    for (let m = 0; m < K; m++) stPlan[s * K + m] += plan[i * K + m];
    stI[s] += I[i];
    catJ[cat[i]] += J[i];
    sumI += I[i]; sumJ += J[i];
  }
  const warnings = [];
  const target = Float64Array.from(stPlan);            // store x month targets
  const catT = Float64Array.from(catJ);                // category targets
  if (Math.abs(sumJ - sumI) > Math.max(tol, 1e-9 * Math.abs(sumI))) {
    if (scale === 'store' && sumI > 0) {
      const f = sumJ / sumI;
      for (let x = 0; x < target.length; x++) target[x] *= f;
      warnings.push(`ΣJ ${sumJ.toFixed(2)} ≠ ΣI ${sumI.toFixed(2)}: store-month targets scaled by ${f.toFixed(6)}`);
    } else if (sumJ > 0) {
      const f = sumI / sumJ;
      for (let c = 0; c < nCat; c++) catT[c] *= f;
      warnings.push(`ΣJ ${sumJ.toFixed(2)} ≠ ΣI ${sumI.toFixed(2)}: category targets scaled by ${f.toFixed(6)}`);
    }
  }

  // ── Step 1: seed = J x mix (row mix, else store mix, else 1/K), clamped ──
  let clamped = 0;
  const mix = new Float64Array(K);
  for (let i = 0; i < n; i++) {
    if (!(J[i] > 0)) continue;                           // J = 0 (or bad) rows stay 0
    const s = store[i];
    let src = null, den = 0;
    if (I[i] > 0) { src = plan; den = I[i]; }
    else if (stI[s] > 0) { src = stPlan; den = stI[s]; }
    let tot = 0, wasClamped = false;
    for (let m = 0; m < K; m++) {
      let v = src ? (src === plan ? plan[i * K + m] : stPlan[s * K + m]) / den : 1 / K;
      if (!(v >= 0)) { v = 0; wasClamped = true; }
      if (v > 1) { v = 1; wasClamped = true; }
      mix[m] = v; tot += v;
    }
    if (wasClamped) clamped += 1;
    for (let m = 0; m < K; m++) out[i * K + m] = J[i] * (tot > 0 ? mix[m] / tot : 1 / K);
  }

  // ── Steps 2-4: alternate store-month and category scaling ──
  const cur = new Float64Array(nStore * K);
  const catCur = new Float64Array(nCat);
  const sumStore = () => {
    cur.fill(0);
    for (let i = 0; i < n; i++) { const b = store[i] * K; for (let m = 0; m < K; m++) cur[b + m] += out[i * K + m]; }
  };
  let rounds = 0, maxGap = Infinity;
  for (rounds = 1; rounds <= maxIter; rounds++) {
    // Step 2: store x month
    sumStore();
    const f = new Float64Array(nStore * K);
    for (let x = 0; x < f.length; x++) f[x] = cur[x] > 0 ? target[x] / cur[x] : 1;
    for (let i = 0; i < n; i++) { const b = store[i] * K; for (let m = 0; m < K; m++) out[i * K + m] *= f[b + m]; }
    // Step 3: category
    catCur.fill(0);
    for (let i = 0; i < n; i++) { let s = 0; for (let m = 0; m < K; m++) s += out[i * K + m]; catCur[cat[i]] += s; }
    for (let i = 0; i < n; i++) {
      const c = cat[i];
      if (!(catCur[c] > 0)) continue;
      const g = catT[c] / catCur[c];
      for (let m = 0; m < K; m++) out[i * K + m] *= g;
    }
    // Step 4: convergence on store x month
    sumStore();
    maxGap = 0;
    for (let x = 0; x < cur.length; x++) { const d = Math.abs(cur[x] - target[x]); if (d > maxGap) maxGap = d; }
    if (maxGap < tol) break;
  }
  if (rounds > maxIter) rounds = maxIter;

  // ── validation report ──
  sumStore();
  const infeasibleStore = [], infeasibleCat = [];
  let maxStoreMonth = 0, maxStoreTot = 0;
  const monthMax = new Float64Array(K);
  for (let s = 0; s < nStore; s++) {
    let a = 0, t = 0;
    for (let m = 0; m < K; m++) {
      const x = s * K + m, d = Math.abs(cur[x] - target[x]);
      if (d > monthMax[m]) monthMax[m] = d;
      if (d > maxStoreMonth) maxStoreMonth = d;
      if (target[x] > tol && !(cur[x] > 0)) infeasibleStore.push({ store: s, month: m, target: target[x] });
      a += cur[x]; t += target[x];
    }
    maxStoreTot = Math.max(maxStoreTot, Math.abs(a - t));
  }
  catCur.fill(0);
  let neg = 0;
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let m = 0; m < K; m++) { const v = out[i * K + m]; if (v < 0) neg += 1; s += v; }
    catCur[cat[i]] += s;
  }
  let maxCat = 0;
  for (let c = 0; c < nCat; c++) {
    const d = Math.abs(catCur[c] - catT[c]);
    if (d > maxCat) maxCat = d;
    if (catT[c] > tol && !(catCur[c] > 0)) infeasibleCat.push({ cat: c, target: catT[c] });
  }
  const grandOut = new Float64Array(K), grandPlan = new Float64Array(K);
  for (let i = 0; i < n; i++) for (let m = 0; m < K; m++) { grandOut[m] += out[i * K + m]; grandPlan[m] += plan[i * K + m]; }
  const report = {
    rounds, maxGap, converged: maxGap < tol,
    maxStoreMonthGapByMonth: Array.from(monthMax), maxStoreMonthGap: maxStoreMonth,
    maxStoreTotalGap: maxStoreTot, maxCategoryGap: maxCat,
    grandOutLakh: Array.from(grandOut, v => +(v / 1e5).toFixed(2)),
    grandPlanLakh: Array.from(grandPlan, v => +(v / 1e5).toFixed(2)),
    sumI, sumJ, negatives: neg, clampedSeeds: clamped,
    infeasibleStore, infeasibleCat, warnings,
  };
  return { out, report };
}

module.exports = { rasMonthSplit };
