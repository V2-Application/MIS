/* ============================================================================
   Month Plan Vetting: resolved row values and the two scope expanders (F2)
   ============================================================================
   Pure. No database, no Express. salePlan.js owns the reads and the write path;
   this module owns three small questions it asks of numbers it already has:

   1. liveValue(index, scope, algo): what one grid row resolves to under the
      stored vets. This is the server twin of liveValueOf() in the Vetting page
      (frontend/src/pages/MonthPlanVetGrid.jsx), built on the per-vet entries that
      resolveVets() in salePlan.js returns, so the precedence rule is still
      computed in one place and only READ here:

          live(S) = f_outer x ( algo(S) - sum of algo(maximal vets inside S) )
                  + sum over vets W inside S of contribution(W)

      f_outer is the factor of the deepest vet strictly above S (1 when none);
      contribution(W) is W's direct target, or its direct algo when W could not
      be spread (the server's own fallback). A caller that is not the Vetting
      page (PST's Edit plan tab) needs the resolved value per row and must not
      carry a third copy of the resolver in the browser.

   2. planCompanyEdits(): a COMPANY target turned into STATE vets. COMPANY is
      not a level in VET_LEVELS: adding a root would change every store-axis
      SCOPE_KEY (a key is a literal prefix of the keys beneath it). So a company
      target RESOLVES into the level below it, the way a stored parent vet would
      spread: states that carry a planner's own vet keep it, and the remainder
      spreads over the other states pro-rata on their algo plan. State vets an
      earlier company target wrote (NOTE starts with COMPANY_MARK) are the
      company's own and are replaced, not kept.

   3. planSssgEdits(): an SSSG % at COMPANY, STATE or ST_CD turned into ST_CD
      vets of LY x (1 + pct) for comparable stores only. Comparable is the
      engine's own STAT = 'OLD' (the column the grid's *_OLD measures already
      use). OLD-1, NEW and UPC stores keep what they had. A store under a
      STATE vet is refused: the state total is fixed there, so pinning its old
      stores would push the difference onto its new ones.

   4. The FLOOR of a store (F2b), a grid row and an edit form but not a ladder
      level. A floor's MAJ_CATs cut across SEG / DIV_CAT / SUB_DIV, so no prefix
      of STATE|ST_CD|SEG|DIV_CAT|SUB_DIV|MAJ_CAT names it and no vet is stored at
      it. Its key is its store's plus 'FLR=<floor>' (floorKey), so covers()
      reads it as inside its store and never as a SEG key: no SEG is spelt
      'FLR=...'. floorLiveValue() is its row value, the sum of liveValue() over
      its MAJ_CAT leaves; planFloorEdits() turns a floor target into ST_MAJ_CAT
      vets the way planCompanyEdits() turns a company one into STATE vets (the
      spread is the same function, planSpread()).

   Every edit these produce goes through applyVetEdits(), so the guards (zero
   algo, cross-axis, sign-off lock, duplicate) and the journal are the ones the
   Vetting page already uses.
   ------------------------------------------------------------------------- */

const COMPANY_MARK = '[COMPANY target]';
const SSSG_MARK = '[SSSG]';
const COMPANY_KEY = 'ALL';
const FLOOR_TAG = 'FLR=';
// A floor target's NOTE names its floor, so a category that has since moved to
// another floor is not taken for the new floor's own vet (and is not cleared by
// it): it stays the vet of the floor that wrote it until that floor clears it.
const floorMark = flr => `[FLOOR target ${FLOOR_TAG}${flr}]`;

// Keys nest: a child's SCOPE_KEY literally starts with its parent's plus '|'.
// COMPANY ('ALL') is above every store-axis key.
const covers = (vetKey, key) =>
  vetKey === COMPANY_KEY || key === vetKey || String(key).startsWith(`${vetKey}|`);

// A floor's key: STATE|ST_CD|FLR=<floor>. The state may be blank, as it may on
// every other store-axis key. The store code and the floor both reach SQL, so
// each must look like one: store codes are 4-9 characters of [A-Z0-9], and the
// snapshot's floors are 0, 1, 2, 3, 4, -1, 0&1 and NA (1-Oct-2026).
const ST_CD_RE = /^[A-Za-z0-9_-]{1,20}$/;
const FLR_RE = /^[A-Za-z0-9 _.+&-]{1,40}$/;
const floorKey = (storeKey, flr) => `${storeKey}|${FLOOR_TAG}${flr}`;
const FLOOR_KEY_RE = /^([^|]*)\|([^|]+)\|FLR=([^|]+)$/;
function parseFloorKey(key) {
  const m = FLOOR_KEY_RE.exec(String(key ?? '').trim());
  if (!m || !ST_CD_RE.test(m[2]) || !FLR_RE.test(m[3])) return null;
  return { storeKey: `${m[1]}|${m[2]}`, state: m[1], stCd: m[2], flr: m[3] };
}

/**
 * Index the resolveVets() entries of ONE month and ONE ladder for liveValue().
 * `entries` carry SCOPE_KEY, VET_LEVEL, ALGO_V, DIRECT_TARGET_V, DIRECT_ALGO_V,
 * FACTOR (null when the vet cannot be spread).
 */
function liveIndex(entries) {
  const list = (entries || []).filter(e => e && e.SCOPE_KEY != null)
    .map(e => ({ ...e, SCOPE_KEY: String(e.SCOPE_KEY) }));
  // The vet immediately above each vet, found once: the deepest other vet that
  // covers it. liveValue() asks "is this vet maximal inside S", which is true
  // exactly when its parent vet is not also inside S.
  const parentOf = new Map();
  const byDepth = [...list].sort((a, b) => b.SCOPE_KEY.length - a.SCOPE_KEY.length);
  for (const v of list) {
    const p = byDepth.find(o => o !== v && o.SCOPE_KEY !== v.SCOPE_KEY && covers(o.SCOPE_KEY, v.SCOPE_KEY));
    if (p) parentOf.set(v.SCOPE_KEY, p);
  }
  return { list, parentOf, byDepth };
}

const contribution = e => (e.FACTOR != null ? Number(e.DIRECT_TARGET_V || 0) : Number(e.DIRECT_ALGO_V || 0));

/**
 * One row's resolved value. `scope` is the row's SCOPE_KEY on the SAME ladder
 * as the index, or COMPANY_KEY for the whole month.
 * @returns {{live:number, governor:{level,scope}|null, self:object|null, childVets:number}}
 */
function liveValue(index, scope, algoV) {
  const algo = Number(algoV || 0);
  if (!index || !index.list.length) return { live: algo, governor: null, self: null, childVets: 0 };
  const key = String(scope);
  const inside = index.list.filter(v => covers(key, v.SCOPE_KEY));
  const insideTop = inside.filter(v => {
    const p = index.parentOf.get(v.SCOPE_KEY);
    return !p || !covers(key, p.SCOPE_KEY);
  });
  const outer = key === COMPANY_KEY ? null
    : index.byDepth.find(v => v.SCOPE_KEY !== key && covers(v.SCOPE_KEY, key)) || null;
  const f = outer && outer.FACTOR != null ? Number(outer.FACTOR) : 1;
  const live = f * (algo - insideTop.reduce((a, v) => a + Number(v.ALGO_V || 0), 0))
    + inside.reduce((a, v) => a + contribution(v), 0);
  return {
    live,
    governor: outer ? { level: outer.VET_LEVEL, scope: outer.SCOPE_KEY } : null,
    self: inside.find(v => v.SCOPE_KEY === key) || null,
    childVets: inside.filter(v => v.SCOPE_KEY !== key).length,
  };
}

const round2 = v => Math.round(v * 100) / 100;

/**
 * Does any vet sit strictly INSIDE `key`? A floor row needs its leaves only then;
 * without one, every leaf of the store shares the store's governor.
 */
const hasVetInside = (index, key) =>
  !!index && index.list.some(v => v.SCOPE_KEY.startsWith(`${key}|`));

/**
 * A FLOOR row's resolved value: the sum of liveValue() over its MAJ_CAT leaves.
 *
 * No single liveValue() call answers a floor, because a floor is not a node of
 * the store ladder: a SEG vet inside the store covers some of its leaves and not
 * others. So the leaves are summed. When no vet sits inside the store the sum
 * collapses: every leaf is governed by the deepest vet at or above the store, so
 * the floor moves by that one factor (1 when there is none, or when that vet
 * cannot be spread, as in liveValue()), and `leaves` may be null.
 *
 * @param {object} index      liveIndex() of the month's store-ladder vets
 * @param {string} storeKey   STATE|ST_CD
 * @param {number} algoV      the floor's algo
 * @param {Array<{scope:string, algoV:number}>|null} leaves  the floor's ST_MAJ_CAT keys
 * @returns {{live:number, governor:{level,scope}|null, childVets:number}}
 *          governor = the deepest vet covering the store (its own ST_CD vet included);
 *          childVets = vets on the floor's leaves
 */
function floorLiveValue(index, storeKey, algoV, leaves) {
  const key = String(storeKey);
  const gov = index ? index.byDepth.find(v => covers(v.SCOPE_KEY, key)) || null : null;
  const governor = gov ? { level: gov.VET_LEVEL, scope: gov.SCOPE_KEY } : null;
  if (!hasVetInside(index, key)) {
    const f = gov && gov.FACTOR != null ? Number(gov.FACTOR) : 1;
    return { live: f * Number(algoV || 0), governor, childVets: 0 };
  }
  if (!Array.isArray(leaves)) throw new Error(`floorLiveValue: a vet sits inside ${key}, so the floor's leaves are needed`);
  let live = 0, childVets = 0;
  for (const l of leaves) {
    const lv = liveValue(index, l.scope, l.algoV);
    live += lv.live;
    if (lv.self) childVets += 1;
  }
  return { live, governor, childVets };
}

/**
 * The spread a COMPANY and a FLOOR target share: a total over some scopes
 * (`parts`: the states of the month, or the MAJ_CATs of one floor), the planner's
 * own vets on those parts kept, and what is left spread pro-rata on algo over
 * the rest. A part whose vet NOTE starts with `mark` holds the target's own
 * earlier write, so it is replaced, not kept. Only the words differ.
 *
 * @param {{vetV?:number, pct?:number, base?:'ALGO'|'LY'}} p.want  one of vetV / pct
 * @param {Array<{scope:string, algoV:number, lyV:number}>} p.parts
 * @param {Map<string,{vetV:number, note:string|null}>} p.partVets  stored vets on the parts, by scope
 * @param {{target:string, one:string, many:string}} p.words  e.g. company target / state / states
 */
function planSpread({ month, want, parts, partVets, meta = {}, mark, level, words }) {
  const algoC = parts.reduce((a, s) => a + Number(s.algoV || 0), 0);
  const lyC = parts.reduce((a, s) => a + Number(s.lyV || 0), 0);
  const base = String(want.base || 'ALGO').toUpperCase();
  let target;
  if (want.vetV != null) target = Number(want.vetV);
  else if (base === 'LY') target = lyC * (1 + Number(want.pct) / 100);
  else target = algoC * (1 + Number(want.pct) / 100);
  const summary = { month, algo_v: algoC, ly_v: lyC, target_v: target };

  if (!Number.isFinite(target) || target < 0) return { edits: [], error: `That resolves to a negative or unreadable ${words.target}`, summary };
  if (want.vetV == null && base === 'LY' && lyC <= 0) {
    return { edits: [], error: `No LY sale in month ${month}, so a growth on LY has nothing to grow`, summary };
  }

  // Planner-typed vets stay; the target's own earlier ones are replaced.
  const kept = parts.filter(s => {
    const v = partVets.get(s.scope);
    return v && !String(v.note || '').startsWith(mark);
  });
  const keptV = kept.reduce((a, s) => a + Number(partVets.get(s.scope).vetV || 0), 0);
  const free = parts.filter(s => !kept.includes(s));
  const freeAlgo = free.reduce((a, s) => a + Number(s.algoV || 0), 0);
  const rest = target - keptV;
  Object.assign(summary, { [`kept_${words.many}`]: kept.length, kept_v: keptV,
    [`spread_${words.many}`]: free.length, spread_v: rest });

  if (rest < -0.005) {
    return { edits: [], summary,
      error: `The ${kept.length} ${words.many} with their own vets already total more than this ${words.target}. `
        + `Lower those ${words.one} vets or raise the target.` };
  }
  if (freeAlgo <= 0) {
    return { edits: [], summary,
      error: `Every ${words.one} without its own vet has no algorithm plan this month, so the target has nothing to spread across.` };
  }

  // Inside the half-paisa tolerance a rounding remainder is 0, not a negative
  // share that applyVetEdits() would then refuse without saying why.
  const share = Math.max(0, rest);
  const label = want.vetV != null ? `value ${round2(target)}`
    : `${want.pct > 0 ? '+' : ''}${want.pct}% on ${base === 'LY' ? 'LY' : 'the algorithm plan'}`;
  const note = `${mark} ${label}${meta.note ? ` | ${meta.note}` : ''}`.slice(0, 500);
  const edits = free.map(s => ({
    fy_month: month, vet_level: level, scope_key: s.scope,
    vet_v: Number(s.algoV || 0) * share / freeAlgo,
    reason_code: meta.reason || '', note,
  }));
  return { edits, error: null, summary };
}

/**
 * A COMPANY target for one month, as STATE edits.
 *
 * @param {object} p
 * @param {number} p.month
 * @param {{vetV?:number, pct?:number, base?:'ALGO'|'LY'}} p.want  one of vetV / pct
 * @param {Array<{scope:string, algoV:number, lyV:number}>} p.states  every state in the month
 * @param {Map<string,{vetV:number, note:string|null}>} p.stateVets  stored STATE vets, by scope
 * @param {{reason?:string, note?:string}} p.meta
 * @returns {{edits:object[], error:string|null, summary:object}}
 */
function planCompanyEdits({ month, want, states, stateVets, meta = {} }) {
  return planSpread({ month, want, parts: states, partVets: stateVets, meta, mark: COMPANY_MARK,
    level: 'STATE', words: { target: 'company target', one: 'state', many: 'states' } });
}

/**
 * A FLOOR target for one store and month, as ST_MAJ_CAT edits over that floor's
 * MAJ_CATs (F2b). The COMPANY rule one level down: MAJ_CATs carrying a planner's
 * own vet keep it, the rest share (target - kept) pro-rata on their algo, and each
 * edit's NOTE starts with floorMark(<this floor>) so the next target for this
 * floor, or a clear, can tell its own vets from the planner's. A vet another
 * floor's target wrote (a category that has since moved floors) is kept, like a
 * planner's.
 *
 * `want.clear` removes this floor's marked vets on its MAJ_CATs and nothing
 * else; a floor with none is refused rather than answered with an empty success.
 *
 * @param {object} p
 * @param {number} p.month
 * @param {string} p.scope  the floor's key, STATE|ST_CD|FLR=<floor> (messages only)
 * @param {{vetV?:number, pct?:number, base?:'ALGO'|'LY', clear?:boolean}} p.want
 * @param {Array<{scope:string, algoV:number, lyV:number}>} p.leaves  the floor's ST_MAJ_CAT keys this month
 * @param {Map<string,{vetV:number, note:string|null}>} p.leafVets  stored ST_MAJ_CAT vets, by scope
 * @param {{reason?:string, note?:string}} p.meta
 * @returns {{edits:object[], error:string|null, summary:object}}
 */
function planFloorEdits({ month, scope, want, leaves, leafVets, meta = {} }) {
  const mark = floorMark(parseFloorKey(scope)?.flr ?? '');
  if (want.clear) {
    const mine = leaves.filter(l => String(leafVets.get(l.scope)?.note || '').startsWith(mark));
    const summary = { month, categories: leaves.length, cleared: mine.length };
    if (!mine.length) return { edits: [], summary, error: `${scope} has no category vets from a floor target in month ${month} to clear` };
    return { edits: mine.map(l => ({ fy_month: month, vet_level: 'ST_MAJ_CAT', scope_key: l.scope, clear: true })),
      error: null, summary };
  }
  return planSpread({ month, want, parts: leaves, partVets: leafVets, meta, mark,
    level: 'ST_MAJ_CAT', words: { target: 'floor target', one: 'category', many: 'categories' } });
}

/**
 * A month's vets (resolveVets() input rows) with a floor's edits applied, the
 * way applyVetEdits() would store them: a clear, or a value equal to the
 * category's algo, removes the category's vet; any other value replaces it.
 */
function applyFloorPins(vets, edits, leaves, month) {
  const touched = new Set(edits.map(e => e.scope_key));
  const algo = new Map(leaves.map(l => [l.scope, Number(l.algoV || 0)]));
  const out = vets.filter(v => !(v.VET_LEVEL === 'ST_MAJ_CAT' && touched.has(String(v.SCOPE_KEY))));
  for (const e of edits) {
    if (e.clear || e.vet_v === algo.get(e.scope_key)) continue;
    out.push({ FY_MONTH: month, VET_LEVEL: 'ST_MAJ_CAT', SCOPE_KEY: e.scope_key, VET_V: e.vet_v });
  }
  return out;
}

const rs = v => `Rs ${round2(Number(v || 0)).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

/**
 * What a floor's pins do to the stored vets above them, read from resolveVets()
 * entries for the month without (`before`) and with (`after`) the floor's edits.
 * `pins` are the MAJ_CAT keys the floor writes.
 *
 *   error     a vet over the pins that could spread before and cannot after:
 *             every category under it with a plan is pinned and its target is
 *             not met, so the remainder has nothing to spread across (STATUS
 *             NO_BASE) and the session could not be accepted. The floor edit is
 *             refused with this, which names the vet and what to change.
 *   warnings  a vet over the pins whose vets inside it now total more than its
 *             target (CHILD_LED): allowed, as it is for any vet, but said, so a
 *             floor target never overrides a store's number silently.
 */
function floorPinEffects({ before, after, pins }) {
  const over = e => e.VET_LEVEL !== 'ST_MAJ_CAT' && pins.some(k => covers(String(e.SCOPE_KEY), k));
  const wasBroken = new Set(before.filter(e => e.STATUS === 'NO_BASE').map(e => String(e.SCOPE_KEY)));
  const b = after.find(e => over(e) && e.STATUS === 'NO_BASE' && !wasBroken.has(String(e.SCOPE_KEY)));
  return {
    error: b ? `This floor target would pin every category with a plan under the ${b.VET_LEVEL} vet `
      + `${b.SCOPE_KEY} (target ${rs(b.TARGET_V)}), leaving the ${rs(b.DIRECT_TARGET_V)} its pinned categories `
      + 'do not take with nothing to spread across, so the session could not be accepted. Clear that vet, '
      + `or change it to ${rs(b.CHILD_TARGET_V)}, what the vets inside it would total.` : null,
    warnings: after.filter(e => over(e) && e.CHILD_LED).map(e =>
      `The ${e.VET_LEVEL} vet ${e.SCOPE_KEY} has a target of ${rs(e.TARGET_V)} and the vets inside it would `
      + `total ${rs(e.CHILD_TARGET_V)}: it becomes the sum of its parts, and its own target stops binding.`),
  };
}

/**
 * An SSSG % over one scope, as ST_CD edits for the comparable stores in it.
 *
 * @param {object} p
 * @param {number} p.month
 * @param {number} p.pct
 * @param {Array<{scope:string, state:string, stat:string, algoV:number, lyV:number}>} p.stores  stores inside the scope
 * @param {Set<string>} p.vettedStates  states carrying a STATE vet this month
 * @returns {{edits:object[], refused:object[], summary:object}}
 */
function planSssgEdits({ month, pct, stores, vettedStates, meta = {} }) {
  const refused = [];
  const edits = [];
  const old = stores.filter(s => String(s.stat || '').toUpperCase() === 'OLD');
  const note = `${SSSG_MARK} ${pct > 0 ? '+' : ''}${pct}% on LY${meta.note ? ` | ${meta.note}` : ''}`.slice(0, 500);
  const blockedStates = new Set();
  for (const s of old) {
    if (vettedStates.has(s.state)) { blockedStates.add(s.state); continue; }
    if (!(Number(s.lyV) > 0)) {
      refused.push({ fy_month: month, vet_level: 'ST_CD', scope_key: s.scope,
        reason: `${s.scope} is a comparable store with no LY sale in month ${month}, so SSSG has nothing to grow.` });
      continue;
    }
    edits.push({ fy_month: month, vet_level: 'ST_CD', scope_key: s.scope,
      vet_pct: pct, pct_base: 'LY', reason_code: meta.reason || '', note });
  }
  for (const st of blockedStates) {
    refused.push({ fy_month: month, vet_level: 'STATE', scope_key: st,
      reason: `State ${st} has its own vet this month, which fixes its total: pinning its comparable stores `
        + 'to SSSG would push the difference onto its new stores. Clear the state vet first.' });
  }
  return {
    edits, refused,
    summary: { month, stores: stores.length, comparable: old.length, pinned: edits.length,
      not_comparable: stores.length - old.length },
  };
}

module.exports = {
  COMPANY_MARK, SSSG_MARK, COMPANY_KEY, FLOOR_TAG, ST_CD_RE, FLR_RE,
  covers, floorKey, parseFloorKey, floorMark, hasVetInside,
  liveIndex, liveValue, floorLiveValue, planSpread, planCompanyEdits, planFloorEdits, planSssgEdits,
  applyFloorPins, floorPinEffects,
};
