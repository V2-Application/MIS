// shared Intl formatters: toLocaleString('en-IN') builds a new one on every call, per grid cell
const RC_NF = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 });
const RC_MON_DF = new Intl.DateTimeFormat('en-IN', { month: 'short' });
// portal: purchase-tab dates follow the newest snapshot's refresh day (meta.pur, ml-engine app/rdc_review/job.py)
const RC_PUR = (() => {
  const p = ((window.rcPortal && window.rcPortal.snaps && window.rcPortal.snaps[0]) || {}).pur || {};
  const t = p.today || '2026-11-02';
  const [y, m, d] = t.split('-').map(Number);
  const MN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const add = (k) => { const z = y * 12 + m - 1 + k; return [Math.floor(z / 12), z % 12 + 1]; };
  const two = (n) => String(n).padStart(2, '0');
  const fy = m >= 4 ? y : y - 1;
  const back = Math.max(7, (y - fy) * 12 + m - 4);
  const mon = [];
  for (let k = -back; k <= 0; k++) { const [a, b] = add(k); mon.push(a + '-' + two(b)); }
  return {
    today: t, asof: p.asof || d + ' ' + MN[m - 1] + ' ' + y, fy, m1: '1 ' + MN[m - 1] + ' ' + y, mon,
    pvp: Array.from({ length: 12 }, (_, i) => { const [a, b] = add(i); return a + two(b); }),
  };
})();
  // Purchase versus PO report tab: plan vs pending PO and OTB by month, by category and by Live Plan grid.
  (() => {
    const F = window.rcFmt;
    const $ = (id) => document.getElementById(id);
    const mon = (m) => { const [y, mo] = m.split('-'); return RC_MON_DF.format(new Date(+y, +mo - 1, 1)) + ' ' + y.slice(2); };
    const P = () => ({ node: dash.params().pnode || 'ALL' });
    const stat = (d) => (d.status === 'ok' ? 'ok' : d.status === 'loading' ? 'loading' : 'error');
    const rowClick = (id, fn) => {
      $(id).addEventListener('click', (e) => { const tr = e.target.closest('tr.rc-drill'); if (tr) fn(tr); });
      $(id).addEventListener('keydown', (e) => { const tr = e.target.closest('tr.rc-drill'); if (tr && e.key === 'Enter') fn(tr); });
    };
    function msg(body, n, text, fail) {
      const tr = document.createElement('tr'), td = document.createElement('td'); td.colSpan = n; td.className = 'rc-empty';
      if (fail) { const s = document.createElement('span'); s.className = 'rc-fail'; s.textContent = text; td.append(s); } else if (text) td.textContent = text; else td.classList.add('dash-skeleton');
      tr.append(td); body.replaceChildren(tr);
    }

    // Purchase plan vs PO (OTB) pivot: rows = the selected category and its children, column groups = months.
    // The grid report below it splits the same selection by a Live Plan grid (size, segment, vendor, …).
    const PVP_M = RC_PUR.pvp;
    const pvpSt = { show: { PLAN: true, AUTO: true, PO: true, OTB: true, CUM: true }, scale: 'K', base: 'PLAN', open: new Set(), shut: new Set(), auto: false,
      // filters: f = grid report (every grid tab), ft = category report above it; fGrid / fNode reset the lists when the grid or selection changes
      f: { q: '', mj: new Set(), val: new Set(), st: 'ALL' }, ft: { q: '', st: 'ALL' }, fGrid: '', fNode: '' };
    const GRIDS = { MJ: 'Major category', MVGR: 'Macro MVGR', SZ: 'Size', SEG: 'Segment', VND: 'Vendor', YRN: 'Fabric MVGR (Yarn)', WVE: 'Fabric MVGR (Weave)', FIT: 'Fit', CLR: 'Colour' };
    const pmon = (m) => mon(m.slice(0, 4) + '-' + m.slice(4));
    const SCALE = {
      L: { label: 'lakh units', fmt: (v) => (v / 1e5).toFixed(2) },
      K: { label: 'thousand units', fmt: (v) => (v / 1e3).toFixed(1) },
      U: { label: 'units', fmt: (v) => RC_NF.format(Math.round(v)) },
    };
    const pvFmt = (v) => { const n = F.num(v); if (n == null || Math.abs(n) < 0.5) return '–'; const t = SCALE[pvpSt.scale].fmt(Math.abs(n)); return (n < 0 ? '−' : '') + t; };
    $('pvp-show').addEventListener('click', (e) => { const b = e.target.closest('button[data-v]'); if (!b) return; const on = Object.values(pvpSt.show).filter(Boolean).length; if (pvpSt.show[b.dataset.v] && on === 1) return; pvpSt.show[b.dataset.v] = !pvpSt.show[b.dataset.v]; drawPvp(); });
    $('pvp-scale').addEventListener('click', (e) => { const b = e.target.closest('button[data-v]'); if (b) { pvpSt.scale = b.dataset.v; drawPvp(); } });
    $('pvg-base').addEventListener('click', (e) => { const b = e.target.closest('button[data-v]'); if (b) { pvpSt.base = b.dataset.v; drawPvp(); } });
    $('pvp-grid').addEventListener('click', (e) => { const b = e.target.closest('button[data-v]'); if (b) dash.setParams({ pgrid: b.dataset.v }); });
    rowClick('pvp-body', (tr) => dash.setParams({ pnode: tr.dataset.node }));
    // in the grid report a major category opens or closes its grid rows
    // with a value filter on, groups open by themselves, so a click closes (shut) instead of opening
    rowClick('pvg-body', (tr) => { if (!tr.dataset.mj) return; const s = pvpSt.auto ? pvpSt.shut : pvpSt.open; if (!s.delete(tr.dataset.mj)) s.add(tr.dataset.mj); drawPvp(); });

    // ---- filters ----
    // status of a row in the current month: no plan (no base to take OTB from), over plan (negative OTB) or within plan
    const stOf = (r, grid) => {
      const m = PVP_M[0], b = grid !== 'MJ' && pvpSt.base === 'AUTO' ? r[m + '_AUTO_Q'] : r[m + '_PLAN_Q'];
      if (F.num(b) == null) return 'NOPLAN';
      return F.num(r[m + '_OTB_Q']) < -0.5 ? 'OVER' : 'OK';
    };
    // a total over filtered rows, same summing rule as the group totals
    function sumRows(rows, name) {
      const s = { NAME: name, SV: '' };
      for (const r of rows) for (const [k, v] of Object.entries(r)) {
        if (k.endsWith('_HAS')) s[k] = s[k] || v;
        else if (typeof v === 'number' && !/_OTB(_CUM)?_Q$/.test(k)) s[k] = (s[k] || 0) + v;
      }
      return withOtb(s, pvpSt.base);
    }
    // multi-select dropdown: a button showing the choice and a popover with search, select all / clear and checkboxes
    function msel(host, title, sel, onChange) {
      let opts = [], key = '';
      const btn = document.createElement('button'); btn.type = 'button'; btn.className = 'pv-ms-btn'; btn.setAttribute('aria-haspopup', 'true'); btn.setAttribute('aria-expanded', 'false');
      const pop = document.createElement('div'); pop.className = 'pv-ms-pop'; pop.hidden = true;
      const q = document.createElement('input'); q.type = 'search'; q.className = 'rc-search'; q.placeholder = 'Search ' + title.toLowerCase(); q.setAttribute('aria-label', 'Search ' + title);
      const acts = document.createElement('div'); acts.className = 'pv-ms-acts';
      const all = document.createElement('button'); all.type = 'button'; all.textContent = 'Select shown';
      const clr = document.createElement('button'); clr.type = 'button'; clr.textContent = 'Clear';
      const n = document.createElement('span'); n.className = 'pv-ms-n';
      acts.append(all, clr, n);
      const list = document.createElement('div'); list.className = 'pv-ms-list'; list.setAttribute('role', 'group'); list.setAttribute('aria-label', title);
      pop.append(q, acts, list); host.append(btn, pop);
      const shown = () => { const t = q.value.trim().toLowerCase(); return t ? opts.filter((o) => o.label.toLowerCase().includes(t)) : opts; };
      const label = () => {
        btn.replaceChildren();
        const k = document.createElement('span'); k.className = 'pv-ms-k'; k.textContent = title;
        const v = document.createElement('span'); v.className = 'pv-ms-v';
        v.textContent = !sel.size ? 'All' : sel.size === 1 ? (opts.find((o) => sel.has(o.v)) || { label: [...sel][0] }).label : sel.size + ' selected';
        btn.classList.toggle('pv-ms-on', sel.size > 0); btn.append(k, v);
      };
      const drawList = () => {
        const s = shown();
        list.replaceChildren(...s.map((o) => {
          const l = document.createElement('label'), c = document.createElement('input'), t = document.createElement('span');
          c.type = 'checkbox'; c.checked = sel.has(o.v); c.dataset.v = o.v; t.textContent = o.label; l.append(c, t); return l;
        }));
        n.textContent = s.length + ' of ' + opts.length;
      };
      const open = (on) => { pop.hidden = !on; btn.setAttribute('aria-expanded', String(on)); if (on) { drawList(); q.focus(); } };
      btn.addEventListener('click', () => open(pop.hidden));
      document.addEventListener('pointerdown', (e) => { if (!pop.hidden && !host.contains(e.target)) open(false); });
      host.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !pop.hidden) { open(false); btn.focus(); } });
      q.addEventListener('input', drawList);
      list.addEventListener('change', (e) => { const c = e.target; if (!c.dataset.v) return; if (c.checked) sel.add(c.dataset.v); else sel.delete(c.dataset.v); label(); onChange(); });
      all.addEventListener('click', () => { for (const o of shown()) sel.add(o.v); drawList(); label(); onChange(); });
      clr.addEventListener('click', () => { sel.clear(); drawList(); label(); onChange(); });
      return {
        set(o, t) {   // new options (and title); the list is rebuilt only when they change, so an open popover keeps its search and scroll
          if (t && t !== title) { title = t; q.placeholder = 'Search ' + t.toLowerCase(); q.setAttribute('aria-label', 'Search ' + t); list.setAttribute('aria-label', t); }
          const k = o.map((x) => x.v).join('\u0001');
          opts = o; if (k !== key) { key = k; if (!pop.hidden) drawList(); }
          label();
        },
      };
    }
    const fDraw = () => drawPvp();
    const msMj = msel($('pvg-mj'), 'Major category', pvpSt.f.mj, fDraw);
    const msVal = msel($('pvg-val'), 'Value', pvpSt.f.val, fDraw);
    const segPick = (id, obj) => $(id).addEventListener('click', (e) => { const b = e.target.closest('button[data-v]'); if (b) { obj.st = b.dataset.v; drawPvp(); } });
    segPick('pvg-status', pvpSt.f); segPick('pvp-status', pvpSt.ft);
    $('pvg-q').addEventListener('input', (e) => { pvpSt.f.q = e.target.value.trim().toLowerCase(); drawPvp(); });
    $('pvp-q').addEventListener('input', (e) => { pvpSt.ft.q = e.target.value.trim().toLowerCase(); drawPvp(); });
    $('pvg-expand').addEventListener('click', () => {
      const ids = [...$('pvg-body').querySelectorAll('tr[data-mj]')].map((tr) => tr.dataset.mj);
      const anyClosed = $('pvg-body').querySelector('tr[data-mj][aria-expanded="false"]');
      pvpSt.shut.clear(); pvpSt.open.clear();
      if (anyClosed) ids.forEach((m) => pvpSt.open.add(m)); else if (pvpSt.auto) ids.forEach((m) => pvpSt.shut.add(m));
      drawPvp();
    });
    $('pvg-reset').addEventListener('click', () => { const f = pvpSt.f; f.q = ''; f.st = 'ALL'; f.mj.clear(); f.val.clear(); $('pvg-q').value = ''; drawPvp(); });
    $('pvp-reset').addEventListener('click', () => { pvpSt.ft.q = ''; pvpSt.ft.st = 'ALL'; $('pvp-q').value = ''; drawPvp(); });
    const PVP_TIP = {
      PLAN_Q: 'Purchase plan\nBGT PUR INIT of the approved Transfer In & Purchase Plan session (AKS_GOLD.MTF_PP_PLAN_SAVED via AKS_OPS.MTF_MONTH_APPROVAL), company level.',
      CUR_GRC_Q: 'GRC this month\nUnits received (net goods receipts) from ' + RC_PUR.m1 + ' to today, both RDCs.',
      PO_Q: 'PO pending\nUnits still pending on POs whose GRC delivery date falls in the month.',
      OD_PO_Q: 'PO overdue\nUnits still pending on POs whose GRC delivery date was before ' + RC_PUR.m1 + '. Shown for review only, not deducted from OTB.',
      OTB_Q: 'OTB\nPlan qty − pending PO qty of the month; October also − GRC qty received. Overdue POs are not deducted. Negative = beyond plan.',
      AUTO_Q: 'Auto purchase\nThe value’s share of this grid’s approved plan in the month × the major category’s approved purchase plan of the month. Blank where either plan is not approved.',
      OTB_AUTO_Q: 'OTB (from auto purchase)\nAuto purchase qty − pending PO qty of the month; October also − GRC qty received. Overdue POs are not deducted. Negative = beyond plan.',
      OTB_CUM_Q: 'Cumulative OTB\nThis month’s OTB + any over-buy (negative) carried from the previous month. Unused positive OTB is not carried forward.',
    };
    const GRID_PLAN_TIP = 'Purchase plan\nBGT PUR INIT of this grid’s approved Live Plan run (AKS_GOLD.MTF_PP_PLAN_SUB_SAVED via AKS_OPS.MTF_MONTH_SUB_APPROVAL), both RDCs.';
    // OTB and its running total, same rule as the major-category export: first month also − GRC; only negatives carry forward
    // base 'AUTO' takes auto purchase instead of the grid plan; a month with no base leaves OTB blank and the carry passes through
    function withOtb(r, base) {
      let cum = 0;
      PVP_M.forEach((m, i) => {
        if (!r[m + '_HAS']) r[m + '_PLAN_Q'] = null;
        const b = base === 'AUTO' ? F.num(r[m + '_AUTO_Q']) : r[m + '_HAS'] ? r[m + '_PLAN_Q'] || 0 : null;
        if (b == null) { r[m + '_OTB_Q'] = r[m + '_OTB_CUM_Q'] = null; return; }
        const otb = b - (r[m + '_PO_Q'] || 0) - (i === 0 ? r.CUR_GRC_Q || 0 : 0);
        cum = otb + Math.min(cum, 0);
        r[m + '_OTB_Q'] = otb; r[m + '_OTB_CUM_Q'] = cum;
      });
      return r;
    }
    // one major category's long grid rows (MJ, SV, M, PLAN_Q, PO_Q, PO_V, GRC_Q, GRC_V) -> one pivot row per grid value + a total
    // mjRow = the major category's pur_pvp row, for its approved purchase plan (auto purchase)
    function gridRows(data, mj, mjRow) {
      const by = new Map(), tot = { NAME: mj, SV: '' };
      const add = (row, k, v) => { row[k] = (row[k] || 0) + (F.num(v) || 0); };
      for (const r of data) {
        if (r.MJ !== mj) continue;
        let o = by.get(r.SV);
        if (!o) { o = { SV: r.SV, NAME: r.SV === '(NOT TAGGED)' ? 'Not tagged in article master' : r.NAME ? r.SV + ' · ' + r.NAME : r.SV }; by.set(r.SV, o); }
        for (const row of [o, tot]) {
          if (r.M === 'OD') { add(row, 'OD_PO_Q', r.PO_Q); add(row, 'OD_PO_V', r.PO_V); continue; }
          if (r.PLAN_Q !== '' && r.PLAN_Q != null) { add(row, r.M + '_PLAN_Q', r.PLAN_Q); row[r.M + '_HAS'] = true; }   // blank = no approved plan
          add(row, r.M + '_PO_Q', r.PO_Q); add(row, r.M + '_PO_V', r.PO_V);
          if (r.M === PVP_M[0]) { add(row, 'CUR_GRC_Q', r.GRC_Q); add(row, 'CUR_GRC_V', r.GRC_V); }
          add(row, 'PLAN_ALL', r.PLAN_Q);
        }
      }
      const kids = [...by.values()];
      // auto purchase: each value's share of the grid plan in the month x the major category's purchase plan of the month;
      // blank when the month has no approved grid plan or no approved major-category plan
      for (const m of PVP_M) {
        const gp = tot[m + '_PLAN_Q'], mp = mjRow ? F.num(mjRow[m + '_PLAN_Q']) : null, ok = tot[m + '_HAS'] && gp > 0 && mp != null;
        for (const r of kids) r[m + '_AUTO_Q'] = ok ? ((r[m + '_PLAN_Q'] || 0) / gp) * mp : null;
        tot[m + '_AUTO_Q'] = ok ? mp : null;
      }
      for (const r of kids) withOtb(r, pvpSt.base);
      if (by.size) withOtb(tot, pvpSt.base);
      return { top: by.size ? tot : null, kids };
    }
    function drawPvp() {
      if ($('pane-pvp').hidden) return;
      const { node } = P();
      const lvl = node === 'ALL' ? 0 : node.split('|').length - 1;
      const label = node === 'ALL' ? 'All categories' : node.split('|').pop();
      const gp = dash.params().pgrid, grid = GRIDS[gp] && gp !== 'MJ' ? gp : 'SZ';
      // value lists belong to one grid and one selection: clear them when either changes
      if (pvpSt.fGrid !== grid) { pvpSt.fGrid = grid; pvpSt.f.val.clear(); }
      if (pvpSt.fNode !== node) { pvpSt.fNode = node; pvpSt.f.mj.clear(); pvpSt.f.val.clear(); pvpSt.open.clear(); pvpSt.shut.clear(); }
      for (const [id, o] of [['pvg-status', pvpSt.f], ['pvp-status', pvpSt.ft]]) for (const b of $(id).querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.v === o.st));
      $('pvg-mj').hidden = lvl === 4;
      for (const b of $('pvp-show').querySelectorAll('button')) b.setAttribute('aria-pressed', String(!!pvpSt.show[b.dataset.v]));
      for (const b of $('pvp-scale').querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.v === pvpSt.scale));
      $('pvp-sub').textContent = label + ' · in ' + SCALE[pvpSt.scale].label + ' · both RDCs';
      pvpTable({ head: 'pvp-head', head2: 'pvp-head2', body: 'pvp-body', count: 'pvp-count', reset: 'pvp-reset' }, 'MJ', node, lvl, label);
      // the grid report below: the same selection split by a Live Plan grid
      for (const b of $('pvp-grid').querySelectorAll('button')) {
        b.setAttribute('aria-pressed', String(b.dataset.v === grid));
        b.dataset.tip = 'Split ' + (lvl === 4 ? label : 'each major category under ' + label) + ' by ' + GRIDS[b.dataset.v];
      }
      for (const b of $('pvg-base').querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.v === pvpSt.base));
      $('pvg-title').textContent = label + ' by ' + GRIDS[grid];
      $('pvg-sub').textContent = (lvl === 4 ? 'One row per ' + GRIDS[grid] : 'Each major category with its ' + GRIDS[grid] + ' total; click one to open its ' + GRIDS[grid] + ' rows') + ' · OTB from ' + (pvpSt.base === 'AUTO' ? 'auto purchase' : 'grid plan') + ' · in ' + SCALE[pvpSt.scale].label + ' · both RDCs';
      pvpTable({ head: 'pvg-head', head2: 'pvg-head2', body: 'pvg-body', noplan: 'pvg-noplan', count: 'pvg-count', reset: 'pvg-reset' }, grid, node, lvl, label);
    }
    // one plan vs PO table: grid 'MJ' = the hierarchy under the selection; else the grid split of its major categories
    function pvpTable(ids, grid, node, lvl, label) {
      const isMj = lvl === 4;
      const hier = dash.data('pur_pvp'), gd = grid === 'MJ' ? hier : dash.data('pur_grid_' + grid.toLowerCase());
      const s = stat(hier) === 'ok' ? stat(gd) : stat(hier);
      const hd = $(ids.head), hd2 = $(ids.head2), body = $(ids.body);
      let top = null, kids = [];
      const groups = [];   // grid mode above a major category: { mj, node, top, kids }
      // filters: the grid report reads f (major category, value, status, search) and recomputes its totals from the rows kept;
      // the category report reads ft (status, search) on its child rows and keeps its total for the whole selection
      const f = grid === 'MJ' ? pvpSt.ft : pvpSt.f;
      const valOn = grid !== 'MJ' && (f.val.size > 0 || f.st !== 'ALL' || !!f.q);
      const keep = (r, mjHit) => (grid === 'MJ' || !f.val.size || f.val.has(r.SV)) && (f.st === 'ALL' || stOf(r, grid) === f.st)
        && (!f.q || mjHit || String(r.NAME).toLowerCase().includes(f.q));
      let total = 0;   // rows before filtering, for the count
      if (s === 'ok' && grid === 'MJ') {
        top = hier.data.find((r) => r.NODE === node);
        kids = hier.data.filter((r) => +r.LVL === lvl + 1 && F.parentOf(r.NODE) === node);
        total = kids.length; kids = kids.filter((r) => keep(r, false));
      } else if (s === 'ok' && isMj) {
        ({ top, kids } = gridRows(gd.data, label, hier.data.find((r) => r.NODE === node)));
        msVal.set(kids.map((r) => ({ v: r.SV, label: r.NAME })).sort((a, b) => a.label.localeCompare(b.label)), GRIDS[grid]);
        total = kids.length;
        if (valOn) { kids = kids.filter((r) => keep(r, false)); top = kids.length ? sumRows(kids, label) : null; }
      } else if (s === 'ok') {
        const byMj = new Map();
        for (const r of gd.data) { let a = byMj.get(r.MJ); if (!a) byMj.set(r.MJ, (a = [])); a.push(r); }
        const majs = hier.data.filter((r) => +r.LVL === 4 && (node === 'ALL' || r.NODE.startsWith(node + '|')));
        const sum = { NAME: label }, mjOpts = [], vals = new Map();
        for (const m of majs) {
          const g = gridRows(byMj.get(m.NAME) || [], m.NAME, m);
          if (!g.top) continue;
          mjOpts.push({ v: m.NAME, label: m.NAME }); total++;
          if (f.mj.size && !f.mj.has(m.NAME)) continue;
          for (const r of g.kids) if (!vals.has(r.SV)) vals.set(r.SV, r.NAME);
          const mjHit = !!f.q && m.NAME.toLowerCase().includes(f.q);
          if (valOn) {
            g.kids = g.kids.filter((r) => keep(r, mjHit));
            if (!g.kids.length) continue;
            g.top = sumRows(g.kids, m.NAME);
          }
          groups.push({ mj: m.NAME, node: m.NODE, top: g.top, kids: g.kids });
          for (const [k, v] of Object.entries(g.top)) {
            if (k.endsWith('_HAS')) sum[k] = sum[k] || v;
            else if (typeof v === 'number' && !/_OTB(_CUM)?_Q$/.test(k)) sum[k] = (sum[k] || 0) + v;
          }
        }
        if (groups.length) top = withOtb(sum, pvpSt.base);
        msMj.set(mjOpts.sort((a, b) => a.label.localeCompare(b.label)), 'Major category');
        msVal.set([...vals].map(([v, l]) => ({ v, label: l })).sort((a, b) => a.label.localeCompare(b.label)), GRIDS[grid]);
        // major categories with a grid plan first (tightest OTB on top), then those without, by PO pending
        groups.sort((a, b) => (!a.top.PLAN_ALL - !b.top.PLAN_ALL) || (a.top.PLAN_ALL ? a.top[PVP_M[0] + '_OTB_Q'] - b.top[PVP_M[0] + '_OTB_Q'] : b.top[PVP_M[0] + '_PO_Q'] - a.top[PVP_M[0] + '_PO_Q']));
      }
      kids.sort((a, b) => (+a[PVP_M[0] + '_OTB_Q']) - (+b[PVP_M[0] + '_OTB_Q']));
      const fOn = valOn || (grid === 'MJ' ? f.st !== 'ALL' || !!f.q : f.mj.size > 0);
      const isOpen = (mj) => (valOn ? !pvpSt.shut.has(mj) : pvpSt.open.has(mj));
      if (grid !== 'MJ') pvpSt.auto = valOn;
      if (ids.count) {
        const shown = grid !== 'MJ' && !isMj ? groups.length : kids.length;
        const what = grid === 'MJ' ? 'rows' : isMj ? GRIDS[grid] + ' rows' : 'major categories';
        $(ids.count).textContent = s !== 'ok' ? '' : (fOn ? shown + ' of ' + total + ' ' + what + ' match' : total + ' ' + what)
          + (fOn && grid === 'MJ' ? ' · total is the whole selection' : fOn ? ' · totals are of the rows shown' : '');
        $(ids.reset).hidden = !fOn;
      }
      // no approved plan for this grid anywhere in view: say so above the table (its Plan and OTB cells are blank)
      const noPlan = grid !== 'MJ' && s === 'ok' && !fOn && !(top && PVP_M.some((m) => top[m + '_HAS']));
      if (ids.noplan) $(ids.noplan).hidden = !noPlan;
      if (noPlan) $(ids.noplan).textContent = 'No approved ' + GRIDS[grid] + ' purchase plan for ' + label + ' in the Live Plan yet, so Plan and OTB are blank; PO pending, overdue and GRC are shown by ' + GRIDS[grid] + '. Approve a ' + GRIDS[grid] + ' run in the Live Plan and refresh to add them.';
      const childName = grid !== 'MJ' ? (isMj ? GRIDS[grid] : 'Major category › ' + GRIDS[grid]) : lvl >= 4 ? 'Major category' : ['Segment', 'Division', 'Sub-division', 'Major category'][Math.min(lvl, 3)];
      const S = pvpSt.show, cols = [{ col: 'NAME', label: childName, g: -1 }];
      PVP_M.forEach((m, i) => {
        if (S.PLAN) cols.push({ col: m + '_PLAN_Q', label: 'Plan', m, g: i, tip: 'PLAN_Q', plan: true });
        if (S.AUTO && grid !== 'MJ') cols.push({ col: m + '_AUTO_Q', label: 'Auto pur', m, g: i, tip: 'AUTO_Q', plan: true });
        if (i === 0) cols.push({ col: 'CUR_GRC_Q', label: 'GRC', m, g: i, tip: 'CUR_GRC_Q' });
        if (S.PO) cols.push({ col: m + '_PO_Q', label: 'PO pend', m, g: i, tip: 'PO_Q' });
        if (i === 0 && S.PO) cols.push({ col: 'OD_PO_Q', label: 'Overdue', m, g: i, tip: 'OD_PO_Q' });
        if (S.OTB) cols.push({ col: m + '_OTB_Q', label: 'OTB', m, g: i, tip: 'OTB_Q', otb: true, plan: true });
        if (S.CUM) cols.push({ col: m + '_OTB_CUM_Q', label: 'Cum', m, g: i, tip: 'OTB_CUM_Q', otb: true, cum: true, plan: true });
      });
      const tipOf = (t) => (t === 'PLAN_Q' && grid !== 'MJ' ? GRID_PLAN_TIP : t === 'OTB_Q' && grid !== 'MJ' && pvpSt.base === 'AUTO' ? PVP_TIP.OTB_AUTO_Q : PVP_TIP[t]);
      const cls = (c) => ['pv-c', c.g < 0 ? 'pv-name' : 'pv-g' + (c.g % 2), c.g === 0 ? 'pv-cur' : '', c.m && c === cols.find((x) => x.m === c.m) ? 'pv-first' : '', c.cum ? 'pv-cum' : ''].filter(Boolean).join(' ');
      // header row 1: month groups; row 2: measures
      const mg = [];
      for (const c of cols) { const g = mg[mg.length - 1]; if (g && g.m === c.m) g.n++; else mg.push({ m: c.m, n: 1, g: c.g }); }
      hd.replaceChildren(...mg.map((g) => {
        const th = document.createElement('th'); th.colSpan = g.n; th.scope = 'colgroup';
        th.className = 'pv-mh ' + (g.g < 0 ? 'pv-name' : 'pv-g' + (g.g % 2) + ' pv-first' + (g.g === 0 ? ' pv-cur' : ''));
        if (g.m) { th.textContent = pmon(g.m); if (g.g === 0) { const t = document.createElement('span'); t.className = 'pv-tag'; t.textContent = 'current'; th.append(t); } }
        return th;
      }));
      hd2.replaceChildren(...cols.map((c) => {
        const th = document.createElement('th'); th.dataset.field = c.col; th.scope = 'col'; th.className = cls(c);
        if (c.tip) th.dataset.tip = tipOf(c.tip);
        th.textContent = c.label; return th;
      }));
      if (s !== 'ok') { msg(body, cols.length, s === 'error' ? 'Failed to load' : '', s === 'error'); return; }
      if (fOn && !kids.length && !groups.length) { msg(body, cols.length, 'No rows match the filters. Clear filters to see all rows.'); return; }
      if (!top && !kids.length) { msg(body, cols.length, grid === 'MJ' ? 'No plan or PO rows for this category.' : 'No ' + GRIDS[grid] + ' plan, PO or GRC rows for ' + label + '.'); return; }

      // kind: 'top' | 'kid' (hierarchy row or grid value at one major category) | 'mj' (major category group) | 'val' (grid value under a group)
      const rowEl = (r, kind, grp) => {
        const tr = document.createElement('tr');
        if (grid === 'MJ') { tr.dataset.key = F.enc(r.NODE); tr.dataset.node = r.NODE; }
        if (kind === 'top') tr.className = 'pv-total';
        else if (kind === 'mj') { const open = isOpen(grp.mj); tr.className = 'rc-drill pv-mj' + (open ? ' pv-open' : ''); tr.tabIndex = 0; tr.dataset.mj = grp.mj; tr.setAttribute('aria-expanded', String(open)); }
        else if (kind === 'val') tr.className = 'pv-gr';
        else if (grid === 'MJ' && +r.LVL < 5) { tr.className = 'rc-drill'; tr.tabIndex = 0; }
        const over = F.num(r[PVP_M[0] + '_OTB_Q']) < 0;
        for (const c of cols) {
          const td = document.createElement('td'); td.className = cls(c);
          if (c.col === 'NAME') {
            if (kind === 'mj') { const ch = document.createElement('i'); ch.className = 'pv-chev'; ch.setAttribute('aria-hidden', 'true'); td.append(ch); }
            const dot = document.createElement('i'); dot.className = 'pv-dot' + (over ? ' pv-dot-bad' : ''); dot.setAttribute('aria-hidden', 'true'); td.append(dot);
            const n = document.createElement('span'); n.className = 'pv-label'; n.textContent = kind === 'top' ? 'Total ' + r.NAME : r.NAME; td.append(n);
            td.dataset.tip = (kind === 'top' ? 'Total ' : '') + r.NAME + (grp && kind === 'val' ? ' · ' + grp.mj : '')
              + (F.num(r[PVP_M[0] + '_PLAN_Q']) == null ? '\nNo approved ' + (grid === 'MJ' ? 'purchase' : GRIDS[grid]) + ' plan for ' + pmon(PVP_M[0]) : over ? '\nOver plan in ' + pmon(PVP_M[0]) + ': OTB ' + pvFmt(r[PVP_M[0] + '_OTB_Q']) + ' ' + SCALE[pvpSt.scale].label : '\nWithin plan in ' + pmon(PVP_M[0]))
              + (kind === 'top' && grid !== 'MJ' ? '\nSum of the ' + GRIDS[grid] + ' rows; the ' + GRIDS[grid] + ' plan can differ from the major-category plan.' : '')
              + (kind === 'mj' ? (isOpen(grp.mj) ? '\nClick to close its ' + GRIDS[grid] + ' rows' : '\nClick to open its ' + GRIDS[grid] + ' rows') : '')
              + (grid === 'MJ' && kind === 'kid' ? (+r.LVL < 4 ? '\nClick to drill down' : '\nClick to open this major category') : '');
          } else if (c.plan && F.num(r[c.col]) == null) {
            td.dataset.tip = 'No approved ' + (grid === 'MJ' ? 'purchase' : GRIDS[grid]) + ' plan for ' + pmon(c.m) + '\n' + r.NAME + (grp && kind === 'val' ? ' · ' + grp.mj : '');
          } else {
            const v = F.num(r[c.col]);
            td.textContent = pvFmt(v);
            if (c.otb && v != null && v < -0.5) td.classList.add('pv-neg');
            if (td.textContent === '–') td.classList.add('pv-zero');
            const pv = c.col.endsWith('_PO_Q') ? r[c.col.replace(/_Q$/, '_V')] : c.col === 'CUR_GRC_Q' ? r.CUR_GRC_V : null;
            td.dataset.tip = tipOf(c.tip).split('\n')[0] + ' · ' + pmon(c.m) + '\n' + (kind === 'top' ? 'Total ' : '') + r.NAME + (grp && kind === 'val' ? ' · ' + grp.mj : '') + '\n= ' + F.qty(v) + ' units' + (pv != null && F.num(pv) ? ' · ' + F.inr(pv) : '');
          }
          tr.append(td);
        }
        return tr;
      };
      const rows = [];
      if (top) rows.push(rowEl(top, 'top'));
      for (const r of kids) rows.push(rowEl(r, 'kid'));
      for (const g of groups) {
        rows.push(rowEl(g.top, 'mj', g));
        if (isOpen(g.mj)) for (const r of g.kids) rows.push(rowEl(r, 'val', g));
      }
      body.replaceChildren(...rows);
      if (grid !== 'MJ') {
        const ex = $('pvg-expand'); ex.hidden = !groups.length;
        ex.textContent = groups.some((g) => !isOpen(g.mj)) ? 'Expand all' : 'Collapse all';
      }
    }

    dash.onData(drawPvp);
  })();

  // Purchase & PO tab: pending PO performance (how often delivery dates moved, and why) and vendor delivery
  // performance against the first delivery date set at PO creation.
  (() => {
    const F = window.rcFmt;
    const $ = (id) => document.getElementById(id);
    const TODAY = RC_PUR.today, ASOF = RC_PUR.asof;
    const MON = RC_PUR.mon;
    const RUN = MON[MON.length - 1];   // the running month (partial)
    const LAST6 = MON.slice(-7, -1);   // last 6 closed months: May–Oct 2026
    // reason = the T&A step the PO (its slowest article) had not reached on the day; side = who owns that step
    const RG = {
      ACK: ['PO not acknowledged by vendor', 'V'], FAB: ['Fabric not ordered / received', 'V'], PPM: ['Sample (PP) not made / sent', 'V'],
      PPA: ['PP sample awaiting V2 approval', 'O'], PRS: ['PP done, production not started', 'V'], PRD: ['In production (cutting to finishing)', 'V'],
      PCK: ['Barcoding / packing', 'V'], QC: ['Ready for QC, inspection pending', 'O'], ASN: ['QC done, ASN not applied', 'V'],
      ASA: ['ASN awaiting V2 approval', 'O'], DSP: ['ASN approved, not dispatched', 'V'], TRN: ['In transit', 'T'], DC: ['At DC, GRC pending', 'O'],
      NT: ['No T&A record in SRM', 'U'],
    };
    const SIDE = { V: 'Vendor side', O: 'V2 side', T: 'Transport', U: 'Not known' };
    const sideCol = (s) => ({ V: dash.colors[0], O: dash.colors[3], T: dash.colors[2] })[s] || 'var(--cds-chart-muted)';
    const rgName = (k) => (RG[k] ? RG[k][0] : '—');
    const rgSide = (k) => (RG[k] ? RG[k][1] : 'U');
    const LISTS = [['OD1', 'Overdue vs first date'], ['M3', 'Moved 3+ times'], ['SILENT', 'Overdue, never moved'], ['V2', 'Stuck on V2 side'], ['N7', 'First due in 7 days'], ['ALL', 'All pending']];
    const BKTS = [['0', 'Never moved'], ['1', 'Moved once'], ['2', 'Twice'], ['3', '3 times'], ['4', '4–5 times'], ['6', '6+ times']];
    const bktOf = (n) => (n >= 6 ? '6' : n >= 4 ? '4' : String(n));
    const GRADES = [['A', 0.9, '90%+ on time vs first date'], ['B', 0.75, '75–90%'], ['C', 0.5, '50–75%'], ['D', -1, 'below 50%']];
    const gradeOf = (p) => (p == null ? '' : GRADES.find((g) => p >= g[1])[0]);
    const dt = (d) => (d ? new Date(d + 'T00:00:00').toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: '2-digit' }) : '—');
    const dm = (d) => (d ? new Date(d + 'T00:00:00').toLocaleDateString('en-IN', { day: '2-digit', month: 'short' }) : '—');
    const days = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 864e5);
    const mon = (m) => { const [y, mo] = m.split('-'); return RC_MON_DF.format(new Date(+y, +mo - 1, 1)) + ' ' + y.slice(2); };
    const pct = (a, b) => (b > 0 ? a / b : null);
    const st = { list: 'OD1', rg: '', rgBy: 'chg', rgMode: 'chg', bkt: '', open: '', lSort: 'PEND_V', lDir: -1, cSort: 'OD1', cDir: -1, vSort: 'LATE1_Q', vDir: -1 };
    const P = () => {
      const p = dash.params();
      return { rdc: p.rdc || 'ALL', node: p.pnode || 'ALL', view: p.pview === 'vnd' ? 'vnd' : 'pend', U: p.punit === 'V' ? 'V' : 'Q', vnd: p.pvnd || '' };
    };
    const stat = (d) => (d.status === 'ok' ? 'ok' : d.status === 'loading' ? 'loading' : 'error');
    function msg(body, n, text, fail) {
      const tr = document.createElement('tr'), td = document.createElement('td'); td.colSpan = n; td.className = 'rc-empty';
      if (fail) { const s = document.createElement('span'); s.className = 'rc-fail'; s.textContent = text; td.append(s); } else if (text) td.textContent = text; else td.classList.add('dash-skeleton');
      tr.append(td); body.replaceChildren(tr);
    }
    const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
    const chip = (text, cls) => el('span', 'rc-chip ' + (cls || ''), text);
    const sorter = (key, dir) => (a, b) => {
      const x = F.num(a[key]), y = F.num(b[key]);
      if (x == null && y == null) return dir * String(a[key] || '').localeCompare(String(b[key] || ''));
      if (x == null) return 1; if (y == null) return -1; return dir * (x - y);
    };

    // ---- data: enrich once per load ----
    let C = null;
    function prep() {
      const po = dash.data('pp_po'), chg = dash.data('pp_chg'), mj = dash.data('pp_mj'), vm = dash.data('pp_vm');
      const s = [po, chg, mj, vm].map(stat);
      if (s.includes('error')) return { s: 'error' };
      if (s.includes('loading')) return { s: 'loading' };
      if (C && C.src === po.data && C.chgSrc === chg.data) return C;
      const node = new Map(mj.data.map((r) => [r.MJ, 'ALL|' + r.SEG + '|' + r.DV + '|' + r.SD + '|' + r.MJ]));
      const vname = new Map(vm.data.map((r) => [r.VND, r.NAME]));
      const hist = new Map();
      for (const c of chg.data) { let a = hist.get(c.PO); if (!a) hist.set(c.PO, (a = [])); a.push(c); }
      const rows = po.data.map((r) => {
        const h = hist.get(r.PO) || [];
        return Object.assign({}, r, {
          NODE: node.get(r.MJ) || 'ALL|?|?|?|' + r.MJ, VND_NM: vname.get(r.VND) || r.VND,
          PEND_Q: +r.PEND_Q || 0, PEND_V: +r.PEND_V || 0, N_CHG: +r.N_CHG || 0, DAYS_MOVED: +r.DAYS_MOVED || 0,
          PAST1: r.FIRST_DUE ? days(r.FIRST_DUE, TODAY) : null, PASTC: r.CUR_DUE ? days(r.CUR_DUE, TODAY) : null,
          RG_LAST: h.length ? h[h.length - 1].RG : '', hist: h,
        });
      });
      C = { s: 'ok', src: po.data, chgSrc: chg.data, rows, node, vname };
      return C;
    }
    const inScope = (r, p) => (p.rdc === 'ALL' || r.RDC === p.rdc) && (p.node === 'ALL' || r.NODE === p.node || r.NODE.startsWith(p.node + '|')) && (!p.vnd || r.VND === p.vnd);
    const vOf = (U) => (U === 'Q' ? (r) => r.PEND_Q : (r) => r.PEND_V);
    const fU = (U) => (U === 'Q' ? F.qty : F.inr);
    const uWord = (U) => (U === 'Q' ? 'units' : '');

    // ---- shared horizontal bars (svg) ----
    function bars(box, items, onPick, picked) {
      if (!items.length) { box.replaceChildren(el('p', 'rc-note', 'Nothing to show for this selection.')); return; }
      const W = Math.max(300, box.clientWidth || 420), rowH = 28, lw = Math.min(230, W * 0.46);
      const max = Math.max(...items.map((d) => d.v), 1);
      const x = d3.scaleLinear([0, max], [lw, W - 96]);
      const svg = d3.create('svg').attr('width', '100%').attr('viewBox', `0 0 ${W} ${items.length * rowH + 4}`).attr('role', 'list');
      const g = svg.append('g').selectAll('g').data(items).join('g').attr('transform', (d, i) => `translate(0,${i * rowH})`)
        .attr('opacity', (d) => (picked && picked !== d.k ? 0.35 : 1)).style('cursor', onPick ? 'pointer' : null).attr('role', 'listitem');
      g.append('text').attr('x', lw - 8).attr('y', rowH / 2).attr('dy', '0.35em').attr('text-anchor', 'end').attr('font-size', 12).attr('fill', 'var(--color-fg)')
        .text((d) => (d.label.length > 34 ? d.label.slice(0, 33) + '…' : d.label));
      g.append('rect').attr('x', lw).attr('y', 6).attr('height', rowH - 12).attr('rx', 3).attr('width', (d) => Math.max(1, x(d.v) - lw)).attr('fill', (d) => d.c);
      g.append('text').attr('x', (d) => x(d.v) + 6).attr('y', rowH / 2).attr('dy', '0.35em').attr('font-size', 11).attr('fill', 'var(--color-fg-muted)').text((d) => d.vt);
      g.append('rect').attr('width', W).attr('height', rowH).attr('fill', 'transparent').attr('data-tip', (d) => d.tip)
        .on('click', (ev, d) => onPick && onPick(d.k));
      box.replaceChildren(svg.node());
    }

    // ---- tiles ----
    function tiles(list) {
      $('pp-tiles').replaceChildren(...list.map(([label, big, sub, tip, bad]) => {
        const t = el('div', 'rc-tile'); t.dataset.tip = tip; t.tabIndex = 0;
        t.append(el('span', 'rc-label', label), el('span', 'rc-big' + (bad ? ' rc-down' : ''), big), el('span', 'rc-sub', sub));
        return t;
      }));
    }

    // ---- table head with sort buttons ----
    function head(row, cols, sort, dir) {
      row.replaceChildren(...cols.map((c) => {
        const th = document.createElement('th'); th.dataset.col = c.col;
        if (c.tip) th.dataset.tip = c.label + '\n' + c.tip;
        if (sort === c.col) th.setAttribute('aria-sort', dir > 0 ? 'ascending' : 'descending');
        if (c.nosort) th.textContent = c.label; else { const b = el('button', '', c.label); b.type = 'button'; th.append(b); }
        return th;
      }));
    }
    const onSort = (id, sk, dk, first) => $(id).addEventListener('click', (e) => {
      const th = e.target.closest('th[data-col]'); if (!th || !th.querySelector('button')) return;
      const c = th.dataset.col; st[dk] = st[sk] === c ? -st[dk] : (first[c] || -1); st[sk] = c; draw();
    });

    // ---- PO hover and actions ----
    const chgLine = (c, i) => (i + 1) + '. ' + dm(c.D) + ': ' + dm(c.OD) + ' → ' + dt(c.ND) + ' (' + (days(c.OD, c.ND) >= 0 ? '+' : '') + days(c.OD, c.ND) + ' d) · '
      + (c.SRC === 'S' ? 'SRM' : 'SAP ' + (c.BY_USER || '')) + ' · stuck at: ' + rgName(c.RG);
    function poAction(r) {
      const now = r.RG_NOW, side = rgSide(now);
      if (r.PAST1 > 60 && r.PEND_Q <= Math.max(5, 0.02 * (+r.PO_Q || 0))) return 'Small leftover balance on an old PO: short-close the line in SAP.';
      if (now === 'DC') return 'Goods are at the DC: push GRC posting today.';
      if (now === 'ASA') return 'ASN waiting for V2 approval: approve or reject today.';
      if (now === 'QC') return 'Ready for QC: book the inspection slot.';
      if (now === 'PPA') return 'PP sample waiting for V2 approval: approve or comment today.';
      if (r.PAST1 > 30 && ['ACK', 'FAB', 'PPM'].includes(now)) return 'Over 30 days past the first date and not in production: cancel the balance and re-buy.';
      if (r.N_CHG >= 3) return 'Moved ' + r.N_CHG + ' times: no further move without category-head sign-off; take a committed dispatch date.';
      if (now === 'TRN') return 'In transit: confirm the vehicle and ETA.';
      if (r.PAST1 > 0) return 'Overdue: get a committed dispatch date' + (side === 'V' ? ' from the vendor.' : '.');
      if (r.PAST1 > -8) return 'First date this week: confirm dispatch.';
      return '';
    }
    const poTip = (r) => [
      'PO ' + r.PO + ' · ' + r.MJ + ' · ' + r.RDC,
      'Vendor ' + r.VND + ' ' + r.VND_NM + (r.TA ? ' · T&A ' + r.TA : ''),
      'PO date ' + dt(r.PO_DT) + ' · first GRC due ' + dt(r.FIRST_DUE) + ' · current GRC due ' + dt(r.CUR_DUE),
      r.PAST1 > 0 ? r.PAST1 + ' days past the first date' : 'First date in ' + -r.PAST1 + ' days',
      'Pending ' + F.qty(r.PEND_Q) + ' units · ' + F.inr(r.PEND_V) + ' (PO ' + F.qty(r.PO_Q) + ', received ' + F.qty(r.GRC_Q) + ')',
      'Stuck now: ' + rgName(r.RG_NOW) + ' (' + SIDE[rgSide(r.RG_NOW)] + ')' + (r.CSTAT ? ' · SRM status ' + r.CSTAT : ''),
      r.N_CHG ? 'Delivery date moved ' + r.N_CHG + ' time(s), +' + r.DAYS_MOVED + ' days (' + r.N_SRM + ' via SRM, ' + (r.N_CHG - r.N_SRM) + ' manually in SAP):' : 'Delivery date never moved',
      ...r.hist.map(chgLine),
      poAction(r) ? 'Next step: ' + poAction(r) : '',
    ].filter(Boolean).join('\n');

    // ---- listeners ----
    const segClick = (id, fn) => $(id).addEventListener('click', (e) => { const b = e.target.closest('button[data-v]'); if (b) fn(b.dataset.v); });
    segClick('pp-view', (v) => dash.setParams({ pview: v }));
    segClick('pp-unit', (v) => dash.setParams({ punit: v }));
    segClick('pp-rsn-mode', (v) => { st.rgMode = v; draw(); });
    segClick('pp-list', (v) => { st.list = v; draw(); });
    $('pp-vclear').addEventListener('click', () => dash.setParams({ pvnd: '' }));
    $('pp-search').addEventListener('input', () => draw());
    $('pp-vsearch').addEventListener('input', () => draw());
    $('pp-active').addEventListener('click', (e) => { const b = e.target.closest('button[data-x]'); if (!b) return; if (b.dataset.x === 'vnd') dash.setParams({ pvnd: '' }); else { st[b.dataset.x] = ''; draw(); } });
    onSort('pp-cat-head', 'cSort', 'cDir', {});
    onSort('pp-list-head', 'lSort', 'lDir', { FIRST_DUE: 1, CUR_DUE: 1 });
    onSort('pp-v-head', 'vSort', 'vDir', { OT1_PCT: 1, OT_PCT: 1, VND_NM: 1 });
    const rowNav = (id, fn) => {
      $(id).addEventListener('click', (e) => { const tr = e.target.closest('tr.rc-drill'); if (tr) fn(tr); });
      $(id).addEventListener('keydown', (e) => { const tr = e.target.closest('tr.rc-drill'); if (tr && e.key === 'Enter') fn(tr); });
    };
    rowNav('pp-cat-body', (tr) => { if (tr.dataset.node) dash.setParams({ pnode: tr.dataset.node }); else if (tr.dataset.vnd) dash.setParams({ pvnd: tr.dataset.vnd }); });
    rowNav('pp-list-body', (tr) => { st.open = st.open === tr.dataset.k ? '' : tr.dataset.k; draw(); });
    rowNav('pp-v-body', (tr) => { dash.setParams({ pvnd: tr.dataset.vnd, pview: 'pend' }); st.list = 'ALL'; $('pp-list-card').scrollIntoView({ block: 'start' }); });

    function draw() {
      if ($('pane-pur').hidden) return;
      const p = P(), U = p.U, val = vOf(U), fmt = fU(U);
      const label = p.node === 'ALL' ? 'All categories' : p.node.split('|').pop();
      const lvl = p.node === 'ALL' ? 0 : p.node.split('|').length - 1;
      for (const [id, v] of [['pp-view', p.view], ['pp-unit', U], ['pp-rsn-mode', st.rgMode], ['pp-list', st.list]])
        for (const b of $(id).querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.v === v));
      $('pp-pend').hidden = p.view !== 'pend'; $('pp-vnd').hidden = p.view !== 'vnd';
      const d = prep();
      $('pp-title').textContent = (p.view === 'pend' ? 'Pending PO performance' : 'Vendor delivery performance') + ' · ' + label + (p.rdc === 'ALL' ? ', both RDCs' : ', ' + p.rdc);
      $('pp-sub').textContent = p.view === 'pend'
        ? 'Every merchandise PO with qty still pending on ' + ASOF + '. Judged against the first delivery date set at PO creation; each move of the date is listed with the T&A step the PO was stuck at that day.'
        : 'POs whose first GRC due date fell 1 Apr ' + RC_PUR.fy + ' to ' + ASOF + ', judged on qty received by that first date (extensions do not help) and by the current date.';
      $('pp-vfilter').hidden = !p.vnd;
      if (p.vnd) $('pp-vname').textContent = 'Vendor: ' + ((d.vname && d.vname.get(p.vnd)) || p.vnd);
      if (d.s !== 'ok') {
        tiles([['Loading', d.s === 'error' ? 'Failed to load' : '…', '', '']]);
        for (const b of ['pp-cat-body', 'pp-list-body', 'pp-v-body']) msg($(b), 1, d.s === 'error' ? 'Failed to load' : '', d.s === 'error');
        return;
      }
      const rows = d.rows.filter((r) => inScope(r, p));
      if (p.view === 'pend') drawPend(p, rows, val, fmt, label, lvl); else drawVnd(p, d, rows, label);
    }

    function drawPend(p, rows, val, fmt, label, lvl) {
      const U = p.U, sum = (a) => a.reduce((s, r) => s + val(r), 0), npo = (a) => new Set(a.map((r) => r.PO)).size;
      const tot = sum(rows), od1 = rows.filter((r) => r.PAST1 > 0), odc = rows.filter((r) => r.PASTC > 0);
      const moved = rows.filter((r) => r.N_CHG > 0), m3 = rows.filter((r) => r.N_CHG >= 3), v2 = rows.filter((r) => rgSide(r.RG_NOW) === 'O');
      const nChg = moved.reduce((s, r) => s + r.N_CHG, 0), push = moved.reduce((s, r) => s + r.DAYS_MOVED, 0);
      const avgPast = od1.length ? Math.round(od1.reduce((s, r) => s + r.PAST1, 0) / od1.length) : 0;
      const ofTot = (x) => (tot > 0 ? ' · ' + F.pct(x / tot) + ' of pending' : '');
      tiles([
        ['Pending now', fmt(tot), F.count(npo(rows)) + ' POs · ' + (U === 'Q' ? F.inr(rows.reduce((s, r) => s + r.PEND_V, 0)) : F.qty(rows.reduce((s, r) => s + r.PEND_Q, 0)) + ' units'), 'Pending now\nQty / value still to arrive on POs not delivery-complete, as of ' + ASOF + '.'],
        ['Overdue vs first date', fmt(sum(od1)), F.count(npo(od1)) + ' POs' + ofTot(sum(od1)) + ' · avg ' + avgPast + ' days late', 'Overdue vs first date\nPending on POs whose first GRC due date (set at PO creation + the vendor’s days to the DC) has passed.', sum(od1) > 0],
        ['Overdue vs current date', fmt(sum(odc)), F.count(npo(odc)) + ' POs' + ofTot(sum(odc)), 'Overdue vs current date\nPending past the date in SAP today, after all moves. The gap to the tile before it is what extensions hide.'],
        ['POs moved', F.count(npo(moved)), F.pct(pct(npo(moved), npo(rows))) + ' of pending POs · ' + F.count(nChg) + ' moves · +' + (moved.length ? Math.round(push / moved.length) : 0) + ' days avg', 'POs moved\nPending POs whose delivery date was changed at least once (SAP change log: SRM revalidations and manual changes; one move = one new date set on a day).'],
        ['Moved 3+ times', F.count(npo(m3)), fmt(sum(m3)) + ' ' + uWord(U) + ' pending', 'Moved 3+ times\nA PO moved three or more times is a planning failure, not a one-off.', m3.length > 0],
        ['Stuck on V2 side', fmt(sum(v2)), F.count(npo(v2)) + ' POs' + ofTot(sum(v2)) + ' · PP / QC / ASN approval, at DC', 'Stuck on V2 side\nPending POs whose next T&A step is ours: PP approval, QC inspection, ASN approval, or GRC at the DC.'],
      ]);

      // why dates moved
      const byRg = new Map();
      if (st.rgMode === 'chg') for (const r of rows) for (const c of r.hist) { const o = byRg.get(c.RG) || { n: 0, po: new Set() }; o.n++; o.po.add(r.PO); byRg.set(c.RG, o); }
      else for (const r of rows) { const o = byRg.get(r.RG_NOW) || { n: 0, po: new Set() }; o.n += val(r); o.po.add(r.PO); byRg.set(r.RG_NOW, o); }
      const allN = [...byRg.values()].reduce((s, o) => s + o.n, 0);
      const ri = [...byRg.entries()].map(([k, o]) => ({
        k, label: rgName(k), v: o.n, c: sideCol(rgSide(k)),
        vt: (st.rgMode === 'chg' ? F.count(o.n) + ' moves' : fmt(o.n)) + ' · ' + F.pct(pct(o.n, allN)),
        tip: rgName(k) + ' (' + SIDE[rgSide(k)] + ')\n' + (st.rgMode === 'chg' ? F.count(o.n) + ' date moves on ' : fmt(o.n) + ' ' + uWord(U) + ' pending on ') + F.count(o.po.size) + ' POs\nClick to list these POs',
      })).sort((a, b) => b.v - a.v);
      $('pp-rsn-note').textContent = st.rgMode === 'chg'
        ? 'Each move of a pending PO’s date, by the T&A step it was stuck at that day (its slowest article). SAP keeps no reason code, so the T&A step is the reason.'
        : 'Pending ' + (U === 'Q' ? 'qty' : 'value') + ' by the T&A step each PO is stuck at today.';
      const sides = [...new Set(ri.map((x) => rgSide(x.k)))];
      $('pp-rsn-legend').replaceChildren(...sides.map((s) => { const sp = el('span'); const i = el('i', 'rc-sw'); i.style.background = sideCol(s); sp.append(i, SIDE[s] + ' ' + F.pct(pct(ri.filter((x) => rgSide(x.k) === s).reduce((a, x) => a + x.v, 0), allN))); return sp; }));
      bars($('pp-rsn'), ri, (k) => { if (st.rg === k && st.rgBy === st.rgMode) st.rg = ''; else { st.rg = k; st.rgBy = st.rgMode; } st.list = 'ALL'; draw(); $('pp-list-card').scrollIntoView({ block: 'start' }); }, st.rg && st.rgBy === st.rgMode ? st.rg : '');

      // how often dates moved
      const fb = new Map(BKTS.map(([k]) => [k, { v: 0, po: new Set() }]));
      for (const r of rows) { const o = fb.get(bktOf(r.N_CHG)); o.v += val(r); o.po.add(r.PO); }
      $('pp-freq-note').textContent = 'Pending ' + (U === 'Q' ? 'qty' : 'value') + ' by how many times the PO’s delivery date has moved. Click a bar to list those POs.';
      bars($('pp-freq'), BKTS.map(([k, l]) => ({ k, label: l, v: fb.get(k).v, c: k === '0' ? 'var(--cds-chart-muted)' : +k >= 3 ? 'var(--color-bad)' : dash.colors[0],
        vt: fmt(fb.get(k).v) + ' · ' + F.count(fb.get(k).po.size) + ' POs', tip: l + '\n' + F.count(fb.get(k).po.size) + ' POs, ' + fmt(fb.get(k).v) + ' ' + uWord(U) + ' pending\nClick to list these POs' })),
        (k) => { st.bkt = st.bkt === k ? '' : k; st.list = 'ALL'; draw(); $('pp-list-card').scrollIntoView({ block: 'start' }); }, st.bkt);

      // category (or vendor) table
      const byVnd = lvl >= 4;
      const keyOf = byVnd ? (r) => r.VND : (r) => r.NODE.split('|').slice(0, lvl + 2).join('|');
      const grp = new Map();
      for (const r of rows) { const k = keyOf(r); let a = grp.get(k); if (!a) grp.set(k, (a = [])); a.push(r); }
      const agg = (k, a) => {
        const mv = a.filter((r) => r.N_CHG > 0), o1 = a.filter((r) => r.PAST1 > 0), rc = new Map(), vo = new Map();
        for (const r of a) { for (const c of r.hist) rc.set(c.RG, (rc.get(c.RG) || 0) + 1); if (r.PAST1 > 0) vo.set(r.VND, (vo.get(r.VND) || 0) + val(r)); }
        const top = [...rc.entries()].sort((x, y) => y[1] - x[1])[0], wv = [...vo.entries()].sort((x, y) => y[1] - x[1])[0];
        return { K: k, NAME: byVnd ? (a[0].VND_NM || k) : k.split('|').pop(), POS: new Set(a.map((r) => r.PO)).size, PEND: sum(a), OD1: sum(o1), OD1_PCT: pct(sum(o1), sum(a)),
          MOVED_PCT: pct(new Set(mv.map((r) => r.PO)).size, new Set(a.map((r) => r.PO)).size), CHG_PER: mv.length ? mv.reduce((s, r) => s + r.N_CHG, 0) / mv.length : null,
          M3: new Set(a.filter((r) => r.N_CHG >= 3).map((r) => r.PO)).size, PUSH: mv.length ? mv.reduce((s, r) => s + r.DAYS_MOVED, 0) / mv.length : null,
          TOP: top ? top[0] : '', TOP_N: top ? top[1] : 0, WV: wv ? wv[0] : '', WV_V: wv ? wv[1] : 0, VNM: wv ? (C.vname.get(wv[0]) || wv[0]) : '' };
      };
      const list = [...grp.entries()].map(([k, a]) => agg(k, a)).sort(sorter(st.cSort, st.cDir));
      const total = agg('', rows); total.NAME = 'Total ' + label;
      const childWord = byVnd ? 'Vendor' : ['Segment', 'Division', 'Sub-division', 'Major category'][Math.min(lvl, 3)];
      $('pp-cat-title').textContent = (byVnd ? 'Vendors in ' : childWord + 's in ') + label;
      $('pp-cat-note').textContent = byVnd ? 'Click a vendor to list its pending POs below.' : 'Click a row to drill down: segment › division › sub-division › major category › vendors. Sorted by overdue vs first date.';
      const CC = [
        { col: 'NAME', label: childWord }, { col: 'POS', label: 'Pending POs' }, { col: 'PEND', label: 'Pending ' + (U === 'Q' ? 'qty' : '₹') },
        { col: 'OD1', label: 'Overdue vs first', tip: 'Pending on POs past their first GRC due date.' }, { col: 'OD1_PCT', label: '% overdue', tip: 'Overdue vs first ÷ pending.' },
        { col: 'MOVED_PCT', label: 'POs moved', tip: 'Share of pending POs whose delivery date moved at least once.' }, { col: 'CHG_PER', label: 'Moves per moved PO' },
        { col: 'M3', label: 'Moved 3+', tip: 'POs moved three or more times.' }, { col: 'PUSH', label: 'Avg days pushed', tip: 'Average days the date moved in all, per moved PO.' },
        { col: 'TOP', label: 'Main reason for moves', nosort: true },
      ].concat(byVnd ? [] : [{ col: 'WV_V', label: 'Biggest overdue vendor', tip: 'Vendor with the most pending past the first date in this row.' }]);
      head($('pp-cat-head'), CC, st.cSort, st.cDir);
      const crow = (r, isTot) => {
        const tr = el('tr');
        if (isTot) tr.style.fontWeight = '600';
        else if (byVnd) { tr.className = 'rc-drill'; tr.dataset.vnd = r.K; tr.tabIndex = 0; }
        else if (lvl < 4) { tr.className = 'rc-drill'; tr.dataset.node = r.K; tr.tabIndex = 0; }
        for (const c of CC) {
          const td = el('td');
          if (c.col === 'NAME') { td.append(el('span', 'rc-name', r.NAME)); if (byVnd && !isTot) td.append(el('span', 'rc-desc', r.K)); }
          else if (c.col === 'POS' || c.col === 'M3') { td.textContent = F.count(r[c.col]); if (c.col === 'M3' && r.M3 > 0) td.className = 'rc-down'; }
          else if (c.col === 'PEND' || c.col === 'OD1') td.textContent = fmt(r[c.col]);
          else if (c.col === 'OD1_PCT' || c.col === 'MOVED_PCT') { td.textContent = F.pct(r[c.col]); if (c.col === 'OD1_PCT' && r.OD1_PCT > 0.3) td.className = 'rc-down'; }
          else if (c.col === 'CHG_PER') td.textContent = r.CHG_PER == null ? '—' : r.CHG_PER.toFixed(1);
          else if (c.col === 'PUSH') td.textContent = r.PUSH == null ? '—' : '+' + Math.round(r.PUSH) + ' d';
          else if (c.col === 'TOP') { td.className = 'rc-act'; td.textContent = r.TOP ? rgName(r.TOP) : '—'; if (r.TOP) td.dataset.tip = rgName(r.TOP) + ' (' + SIDE[rgSide(r.TOP)] + ')\n' + F.count(r.TOP_N) + ' moves'; }
          else if (c.col === 'WV_V') { td.className = 'rc-act'; td.textContent = r.WV ? r.VNM + ' · ' + fmt(r.WV_V) : '—'; }
          tr.append(td);
        }
        return tr;
      };
      $('pp-cat-body').replaceChildren(crow(total, true), ...list.map((r) => crow(r)));

      // PO list
      const SF = { ALL: () => true, OD1: (r) => r.PAST1 > 0, M3: (r) => r.N_CHG >= 3, SILENT: (r) => r.PAST1 > 0 && r.N_CHG === 0, V2: (r) => rgSide(r.RG_NOW) === 'O', N7: (r) => r.PAST1 <= 0 && r.PAST1 > -8 };
      let L = rows.filter(SF[st.list] || SF.ALL);
      if (st.rg) L = L.filter((r) => (st.rgBy === 'chg' ? r.hist.some((c) => c.RG === st.rg) : r.RG_NOW === st.rg));
      if (st.bkt) L = L.filter((r) => bktOf(r.N_CHG) === st.bkt);
      const q = $('pp-search').value.trim().toLowerCase();
      if (q) L = L.filter((r) => [r.PO, r.MJ, r.VND, r.VND_NM, r.TA, r.CSTAT, rgName(r.RG_NOW)].join(' ').toLowerCase().includes(q));
      L.sort(sorter(st.lSort, st.lDir));
      const act = [];
      if (p.vnd) act.push(['vnd', 'Vendor: ' + (C.vname.get(p.vnd) || p.vnd)]);
      if (st.rg) act.push(['rg', (st.rgBy === 'chg' ? 'Moved because: ' : 'Stuck now at: ') + rgName(st.rg)]);
      if (st.bkt) act.push(['bkt', BKTS.find((b) => b[0] === st.bkt)[1]]);
      $('pp-active').replaceChildren(...act.map(([k, t]) => { const b = el('button', 'rc-btn', t + '  ×'); b.type = 'button'; b.dataset.x = k; b.dataset.tip = 'Remove this filter'; return b; }));
      $('pp-list-count').textContent = F.count(new Set(L.map((r) => r.PO)).size) + ' POs · ' + F.qty(L.reduce((s, r) => s + r.PEND_Q, 0)) + ' units · ' + F.inr(L.reduce((s, r) => s + r.PEND_V, 0)) + ' pending' + (L.length > 200 ? ' · showing the first 200' : '');
      const LC = [
        { col: 'PO', label: 'PO' }, { col: 'VND_NM', label: 'Vendor' }, { col: 'FIRST_DUE', label: 'First GRC due', tip: 'Delivery date set at PO creation + the vendor’s days to the DC.' },
        { col: 'CUR_DUE', label: 'Current GRC due' }, { col: 'PAST1', label: 'Days past first', tip: 'Today − first GRC due. Negative = days left.' },
        { col: 'N_CHG', label: 'Times moved' }, { col: 'DAYS_MOVED', label: 'Days pushed', tip: 'Total days the date moved.' },
        { col: 'RG_LAST', label: 'Last move: stuck at', tip: 'The T&A step the PO was stuck at when its date last moved.' }, { col: 'RG_NOW', label: 'Stuck now at' },
        { col: 'PEND_Q', label: 'Pending qty' }, { col: 'PEND_V', label: 'Pending ₹' }, { col: 'ACT', label: 'Next step', nosort: true },
      ];
      head($('pp-list-head'), LC, st.lSort, st.lDir);
      const lb = $('pp-list-body');
      if (!L.length) { msg(lb, LC.length, 'No POs match.'); return; }
      const out = [];
      for (const r of L.slice(0, 200)) {
        const k = r.PO + '|' + r.MJ, tr = el('tr', 'rc-drill' + (st.open === k ? ' rc-open' : '')); tr.dataset.k = k; tr.tabIndex = 0; tr.dataset.tip = poTip(r);
        tr.setAttribute('aria-expanded', String(st.open === k));
        for (const c of LC) {
          const td = el('td');
          if (c.col === 'PO') { td.append(el('span', 'rc-name', r.PO), el('span', 'rc-desc', r.MJ + ' · ' + r.RDC)); }
          else if (c.col === 'VND_NM') { td.className = 'rc-sigcell'; td.append(el('span', '', r.VND_NM), el('span', 'rc-desc', r.VND)); }
          else if (c.col === 'FIRST_DUE') td.textContent = dt(r.FIRST_DUE);
          else if (c.col === 'CUR_DUE') { td.textContent = dt(r.CUR_DUE); if (r.CUR_DUE !== r.FIRST_DUE) td.className = 'rc-down'; }
          else if (c.col === 'PAST1') { td.textContent = r.PAST1 == null ? '—' : r.PAST1; if (r.PAST1 > 0) td.className = 'rc-down'; }
          else if (c.col === 'N_CHG') { td.textContent = r.N_CHG || '–'; if (r.N_CHG >= 3) td.className = 'rc-down'; }
          else if (c.col === 'DAYS_MOVED') td.textContent = r.N_CHG ? '+' + r.DAYS_MOVED : '–';
          else if (c.col === 'RG_LAST' || c.col === 'RG_NOW') { td.className = 'rc-act'; td.style.minWidth = '11rem'; const k2 = r[c.col]; td.textContent = k2 ? rgName(k2) : '—'; if (k2) td.append(el('span', 'rc-desc', SIDE[rgSide(k2)])); }
          else if (c.col === 'PEND_Q') td.textContent = F.qty(r.PEND_Q);
          else if (c.col === 'PEND_V') td.textContent = F.inr(r.PEND_V);
          else if (c.col === 'ACT') { td.className = 'rc-act'; td.textContent = poAction(r) || '—'; }
          tr.append(td);
        }
        out.push(tr);
        if (st.open === k) out.push(detailRow(r, LC.length));
      }
      lb.replaceChildren(...out);
    }

    // the date history of one PO, opened under its row
    function detailRow(r, n) {
      const tr = el('tr', 'pp-detail'), td = el('td'); td.colSpan = n;
      if (!r.hist.length) { td.append(el('p', 'rc-note', 'The delivery date of this PO has not moved since it was created. First GRC due ' + dt(r.FIRST_DUE) + '.')); tr.append(td); return tr; }
      const t = el('table', 'rc-table pp-hist'), h = el('tr');
      for (const x of ['#', 'Changed on', 'From', 'To', 'Moved', 'By', 'Stuck at that day', 'Side']) h.append(el('th', '', x));
      const th = el('thead'); th.append(h); const tb = el('tbody');
      let total = 0;
      r.hist.forEach((c, i) => {
        const row = el('tr'), mv = days(c.OD, c.ND); total += mv;
        for (const v of [String(i + 1), dt(c.D), dt(c.OD), dt(c.ND), (mv >= 0 ? '+' : '') + mv + ' d', c.SRC === 'S' ? 'SRM (vendor revalidation)' : 'Manual in SAP · ' + (c.BY_USER || ''), rgName(c.RG), SIDE[rgSide(c.RG)]]) row.append(el('td', '', v));
        tb.append(row);
      });
      t.append(th, tb);
      td.append(el('p', 'rc-note', 'PO ' + r.PO + ': first GRC due ' + dt(r.FIRST_DUE) + ' → now ' + dt(r.CUR_DUE) + ', moved ' + r.hist.length + ' times, ' + (total >= 0 ? '+' : '') + total + ' days in all. Dates below are SAP delivery dates (before the vendor’s days to the DC).'), t);
      tr.append(td); return tr;
    }

    function drawVnd(p, d, prow, label) {
      const vv = dash.data('vp_vnd'), vm = dash.data('vp_month'), s = [stat(vv), stat(vm)];
      const vb = $('pp-v-body');
      if (s.includes('error') || s.includes('loading')) { const e = s.includes('error'); msg(vb, 1, e ? 'Failed to load' : '', e); tiles([['Vendors', e ? 'Failed to load' : '…', '', '']]); return; }
      const inN = (mj) => { const n = d.node.get(mj) || ''; return p.node === 'ALL' || n === p.node || n.startsWith(p.node + '|'); };
      const by = new Map();
      for (const r of vv.data) {
        if ((p.rdc !== 'ALL' && r.RDC !== p.rdc) || !inN(r.MJ)) continue;
        let o = by.get(r.VND);
        if (!o) by.set(r.VND, (o = { VND: r.VND, VND_NM: d.vname.get(r.VND) || r.VND, POS: 0, LATE1_POS: 0, CHG_POS: 0, CHG_N: 0, DUE_Q: 0, DUE_V: 0, OT1_Q: 0, OT_Q: 0, RCV_Q: 0, DLY1_SUM: 0, DLY1_MAX: 0, months: new Set(), mjs: new Map() }));
        for (const k of ['POS', 'LATE1_POS', 'CHG_POS', 'CHG_N', 'DUE_Q', 'DUE_V', 'OT1_Q', 'OT_Q', 'RCV_Q', 'DLY1_SUM']) o[k] += +r[k] || 0;
        o.DLY1_MAX = Math.max(o.DLY1_MAX, +r.DLY1_MAX || 0);
        for (const m of String(r.LATE_MONTHS || '').split(' ').filter(Boolean)) o.months.add(m);
        o.mjs.set(r.MJ, (o.mjs.get(r.MJ) || 0) + (+r.DUE_Q || 0));
      }
      // pending now per vendor (same RDC / category scope, any vendor filter ignored here)
      const pn = new Map();
      for (const r of prow) { const o = pn.get(r.VND) || { P: 0, OD1: 0, rg: new Map() }; o.P += r.PEND_Q; if (r.PAST1 > 0) o.OD1 += r.PEND_Q; o.rg.set(r.RG_NOW, (o.rg.get(r.RG_NOW) || 0) + r.PEND_Q); pn.set(r.VND, o); }
      const V = [...by.values()].map((o) => {
        const n = pn.get(o.VND) || { P: 0, OD1: 0, rg: new Map() }, top = [...n.rg.entries()].sort((a, b) => b[1] - a[1])[0];
        const ot1 = pct(o.OT1_Q, o.DUE_Q), ot = pct(o.OT_Q, o.DUE_Q), late6 = LAST6.filter((m) => o.months.has(m)).length;
        return Object.assign(o, { OT1_PCT: ot1, OT_PCT: ot, GAP: ot != null && ot1 != null ? ot - ot1 : null, LATE1_Q: o.DUE_Q - o.OT1_Q,
          AVG_DLY1: o.LATE1_POS ? o.DLY1_SUM / o.LATE1_POS : null, MOVED_PCT: pct(o.CHG_POS, o.POS), CHG_PER: o.POS ? o.CHG_N / o.POS : null,
          LATE6: late6, REPEAT: late6 >= 4 && o.POS >= 5 && o.LATE1_POS >= 0.5 * o.POS, GRADE: gradeOf(ot1), PEND_Q: n.P, OD1_Q: n.OD1, RG_NOW: top ? top[0] : '',
          MAIN_MJ: [...o.mjs.entries()].sort((a, b) => b[1] - a[1])[0][0] });
      });
      const T = V.reduce((a, o) => { for (const k of ['POS', 'LATE1_POS', 'CHG_POS', 'DUE_Q', 'OT1_Q', 'OT_Q', 'DLY1_SUM']) a[k] += o[k]; return a; }, { POS: 0, LATE1_POS: 0, CHG_POS: 0, DUE_Q: 0, OT1_Q: 0, OT_Q: 0, DLY1_SUM: 0 });
      const t1 = pct(T.OT1_Q, T.DUE_Q), tc = pct(T.OT_Q, T.DUE_Q), reps = V.filter((o) => o.REPEAT);
      const sel = p.vnd ? V.find((o) => o.VND === p.vnd) : null;
      tiles(sel ? [
        ['Grade', sel.GRADE || '—', GRADES.find((g) => g[0] === sel.GRADE)?.[2] || '', 'Grade on qty received by the first date: A 90%+, B 75–90%, C 50–75%, D below 50%.'],
        ['On time vs first date', F.pct(sel.OT1_PCT), F.qty(sel.OT1_Q) + ' of ' + F.qty(sel.DUE_Q) + ' units', 'Qty received by the first GRC due date ÷ qty due.', sel.OT1_PCT < 0.75],
        ['On time vs current date', F.pct(sel.OT_PCT), 'extensions add ' + Math.round((sel.GAP || 0) * 100) + ' pts', 'Qty received by the current (moved) date ÷ qty due.'],
        ['Avg delay vs first', sel.AVG_DLY1 == null ? '—' : Math.round(sel.AVG_DLY1) + ' days', F.count(sel.LATE1_POS) + ' of ' + F.count(sel.POS) + ' POs late · max ' + sel.DLY1_MAX + ' d', 'Average days past the first date over its late POs.'],
        ['POs moved', F.pct(sel.MOVED_PCT), (sel.CHG_PER || 0).toFixed(1) + ' moves per PO', 'Share of its due POs whose delivery date moved.'],
        ['Pending now', F.qty(sel.PEND_Q) + ' units', F.qty(sel.OD1_Q) + ' past the first date', 'Qty still pending on its POs today.', sel.OD1_Q > 0],
      ] : [
        ['Vendors with POs due', F.count(V.length), F.count(T.POS) + ' POs due since 1 Apr ' + RC_PUR.fy + '', 'Vendors with at least one PO whose first GRC due date fell 1 Apr ' + RC_PUR.fy + ' to today.'],
        ['On time vs first date', F.pct(t1), F.qty(T.OT1_Q) + ' of ' + F.qty(T.DUE_Q) + ' units', 'Qty received by the first GRC due date (set at PO creation) ÷ qty due. Extensions do not help here.', t1 < 0.75],
        ['On time vs current date', F.pct(tc), 'extensions hide ' + Math.round(((tc || 0) - (t1 || 0)) * 100) + ' pts', 'Qty received by the current, moved date ÷ qty due. The gap to the first-date figure is what extensions hide.'],
        ['Avg delay vs first', T.LATE1_POS ? Math.round(T.DLY1_SUM / T.LATE1_POS) + ' days' : '—', F.count(T.LATE1_POS) + ' late POs', 'Average days past the first date, over POs not delivered on time against it (more than 5% of qty late).'],
        ['POs moved', F.pct(pct(T.CHG_POS, T.POS)), F.count(T.CHG_POS) + ' POs', 'Share of due POs whose delivery date moved at least once.'],
        ['Repeat delayers', F.count(reps.length), F.pct(pct(reps.reduce((s, o) => s + o.DUE_Q, 0), T.DUE_Q)) + ' of due qty · late in 4+ of 6 months', 'Repeat delayers\nVendors late against the first date in 4 or more of May–Oct 2026 (first-due months), with at least 5 POs due and half or more of them late.', reps.length > 0],
      ]);

      // monthly on-time: first date vs current date
      const mm = new Map(MON.map((m) => [m, { D: 0, O1: 0, O: 0 }]));
      for (const r of vm.data) { if ((p.rdc !== 'ALL' && r.RDC !== p.rdc) || !inN(r.MJ) || !mm.has(r.M)) continue; const o = mm.get(r.M); o.D += +r.DUE_Q || 0; o.O1 += +r.OT1_Q || 0; o.O += +r.OT_Q || 0; }
      drawMonth($('pp-mon'), mm);
      $('pp-mon-note').textContent = 'Qty due by first-due month' + (p.vnd ? ' for ' + label + ' (all vendors)' : '') + '; October is still running.';
      // grade mix
      const gm = GRADES.map(([g, , txt]) => { const a = V.filter((o) => o.GRADE === g); return { k: g, label: g + ' · ' + txt, v: a.reduce((s, o) => s + o.DUE_Q, 0), n: a.length }; });
      const gq = gm.reduce((s, x) => s + x.v, 0);
      bars($('pp-grade'), gm.map((x, i) => ({ k: x.k, label: x.label, v: x.v, c: ['var(--color-ok)', dash.colors[0], 'var(--color-warn)', 'var(--color-bad)'][i], vt: F.count(x.n) + ' vendors · ' + F.pct(pct(x.v, gq)) + ' of qty', tip: 'Grade ' + x.label + '\n' + F.count(x.n) + ' vendors, ' + F.qty(x.v) + ' units due' })), null, '');

      // vendor table
      const q = $('pp-vsearch').value.trim().toLowerCase();
      let L = V.filter((o) => !q || (o.VND + ' ' + o.VND_NM + ' ' + o.MAIN_MJ).toLowerCase().includes(q)).sort(sorter(st.vSort, st.vDir));
      $('pp-v-count').textContent = F.count(L.length) + ' vendors' + (L.length > 150 ? ', showing the first 150' : '') + '. Click a vendor to see its pending POs.';
      const VC = [
        { col: 'VND_NM', label: 'Vendor' }, { col: 'GRADE', label: 'Grade', tip: 'On time vs first date: A 90%+, B 75–90%, C 50–75%, D below 50%.' },
        { col: 'POS', label: 'POs due' }, { col: 'DUE_Q', label: 'Due qty' }, { col: 'LATE1_Q', label: 'Not on time vs first', tip: 'Due qty not received by the first date.' },
        { col: 'OT1_PCT', label: 'On time vs first', tip: 'Qty received by the first GRC due date ÷ due.' }, { col: 'OT_PCT', label: 'On time vs current', tip: 'Qty received by the current (moved) date ÷ due.' },
        { col: 'GAP', label: 'Hidden by moves', tip: 'On time vs current − vs first: how much the extensions flatter the vendor.' },
        { col: 'AVG_DLY1', label: 'Avg delay vs first', tip: 'Average days past the first date, over its late POs.' }, { col: 'MOVED_PCT', label: 'POs moved' }, { col: 'CHG_PER', label: 'Moves per PO' },
        { col: 'LATE6', label: 'Late months (May–Oct)', tip: 'First-due months with a late PO. 4+ with half its POs late = repeat delayer.' },
        { col: 'PEND_Q', label: 'Pending now' }, { col: 'OD1_Q', label: 'Overdue now vs first' }, { col: 'RG_NOW', label: 'Most pending stuck at', nosort: true }, { col: 'ACT', label: 'Next step', nosort: true },
      ];
      head($('pp-v-head'), VC, st.vSort, st.vDir);
      if (!L.length) { msg(vb, VC.length, 'No vendors with POs due here.'); return; }
      vb.replaceChildren(...L.slice(0, 150).map((o) => {
        const tr = el('tr', 'rc-drill' + (o.VND === p.vnd ? ' rc-open' : '')); tr.dataset.vnd = o.VND; tr.tabIndex = 0;
        tr.dataset.tip = o.VND_NM + ' (' + o.VND + ')\nMain category ' + o.MAIN_MJ + '\n' + F.count(o.POS) + ' POs due · ' + F.qty(o.DUE_Q) + ' units · ' + F.inr(o.DUE_V)
          + '\nOn time vs first ' + F.pct(o.OT1_PCT) + ' · vs current ' + F.pct(o.OT_PCT) + '\nLate months: ' + ([...o.months].sort().map(mon).join(', ') || 'none') + '\nClick to see its pending POs';
        for (const c of VC) {
          const td = el('td');
          if (c.col === 'VND_NM') { td.className = 'rc-sigcell'; td.append(el('span', 'rc-name', o.VND_NM), el('span', 'rc-desc', o.VND + ' · ' + o.MAIN_MJ)); if (o.REPEAT) td.append(chip('Repeat delayer', 'rc-bad')); }
          else if (c.col === 'GRADE') td.append(chip(o.GRADE || '—', { A: 'rc-ok', C: 'rc-warn', D: 'rc-bad' }[o.GRADE] || ''));
          else if (c.col === 'POS') td.textContent = F.count(o.POS);
          else if (['DUE_Q', 'LATE1_Q', 'PEND_Q', 'OD1_Q'].includes(c.col)) { td.textContent = F.qty(o[c.col]); if ((c.col === 'OD1_Q' || c.col === 'LATE1_Q') && o[c.col] > 0) td.className = 'rc-down'; }
          else if (c.col === 'OT1_PCT' || c.col === 'OT_PCT' || c.col === 'MOVED_PCT') { td.textContent = F.pct(o[c.col]); if (c.col === 'OT1_PCT' && o.OT1_PCT < 0.5) td.className = 'rc-down'; }
          else if (c.col === 'GAP') td.textContent = o.GAP == null ? '—' : '+' + Math.round(o.GAP * 100) + ' pts';
          else if (c.col === 'AVG_DLY1') td.textContent = o.AVG_DLY1 == null ? '—' : Math.round(o.AVG_DLY1) + ' d';
          else if (c.col === 'CHG_PER') td.textContent = o.CHG_PER == null ? '—' : o.CHG_PER.toFixed(1);
          else if (c.col === 'LATE6') { const s = el('span', 'pp-dots'); for (const m of LAST6) { const i = el('i', o.months.has(m) ? 'pp-dot-bad' : ''); i.dataset.tip = mon(m) + (o.months.has(m) ? ': late' : ': on time or nothing due'); s.append(i); } td.append(s); }
          else if (c.col === 'RG_NOW') { td.className = 'rc-act'; td.textContent = o.RG_NOW ? rgName(o.RG_NOW) : '—'; }
          else if (c.col === 'ACT') { td.className = 'rc-act'; td.textContent = vndAction(o); }
          tr.append(td);
        }
        return tr;
      }));
    }
    function vndAction(o) {
      if (o.REPEAT) return 'Repeat delayer: review meeting, cut its share of new POs and add buffer days to its dates.';
      if (o.GRADE === 'D' && o.POS >= 5) return 'Under 50% on time vs the first date: no new POs until the open ones land.';
      if (o.GAP > 0.3) return 'Meets dates only after moving them: set realistic first dates and stop routine extensions.';
      if (rgSide(o.RG_NOW) === 'O') return 'Most pending is waiting on V2 (' + rgName(o.RG_NOW) + '): clear our side first.';
      if (o.OD1_Q > 0) return 'Chase the overdue POs for committed dates.';
      return '';
    }
    function drawMonth(box, mm) {
      const pts = MON.map((m) => ({ m, o1: pct(mm.get(m).O1, mm.get(m).D), o: pct(mm.get(m).O, mm.get(m).D), d: mm.get(m).D })).filter((x) => x.d > 0);
      if (!pts.length) { box.replaceChildren(el('p', 'rc-note', 'No POs due here.')); return; }
      const W = Math.max(300, box.clientWidth || 420), H = 220, m = { l: 40, r: 12, t: 10, b: 26 };
      const x = d3.scalePoint(pts.map((p) => p.m), [m.l, W - m.r]).padding(0.4), y = d3.scaleLinear([0, 1], [H - m.b, m.t]);
      const svg = d3.create('svg').attr('width', '100%').attr('viewBox', `0 0 ${W} ${H}`);
      svg.append('g').selectAll('line').data(y.ticks(4)).join('line').attr('x1', m.l).attr('x2', W - m.r).attr('y1', y).attr('y2', y).attr('stroke', 'var(--cds-chart-grid)');
      svg.append('g').selectAll('text').data(y.ticks(4)).join('text').attr('x', m.l - 6).attr('y', y).attr('dy', '0.35em').attr('text-anchor', 'end').attr('font-size', 11).attr('fill', 'var(--color-fg-muted)').text((v) => Math.round(v * 100) + '%');
      svg.append('g').selectAll('text').data(pts).join('text').attr('x', (p) => x(p.m)).attr('y', H - 8).attr('text-anchor', 'middle').attr('font-size', 11).attr('fill', 'var(--color-fg-muted)').text((p) => mon(p.m));
      const S = [['o', dash.colors[0], 'vs current date'], ['o1', 'var(--color-bad)', 'vs first date']];
      for (const [k, c] of S) {
        svg.append('path').attr('fill', 'none').attr('stroke', c).attr('stroke-width', 2).attr('d', d3.line().x((p) => x(p.m)).y((p) => y(p[k]))(pts.filter((p) => p[k] != null)));
        svg.append('g').selectAll('circle').data(pts).join('circle').attr('cx', (p) => x(p.m)).attr('cy', (p) => y(p[k] || 0)).attr('r', 3.5).attr('fill', (p) => (p.m === RUN ? 'var(--color-panel)' : c)).attr('stroke', c);
      }
      svg.append('g').selectAll('rect').data(pts).join('rect').attr('x', (p) => x(p.m) - x.step() / 2).attr('width', x.step()).attr('y', 0).attr('height', H - m.b).attr('fill', 'transparent')
        .attr('data-tip', (p) => mon(p.m) + (p.m === RUN ? ' (running)' : '') + '\nOn time vs first date ' + F.pct(p.o1) + '\nOn time vs current date ' + F.pct(p.o) + '\nQty due ' + F.qty(p.d));
      $('pp-mon-legend').replaceChildren(...S.map(([, c, t]) => { const s = el('span'); const i = el('i', 'rc-sw'); i.style.background = c; s.append(i, 'On time ' + t); return s; }));
      box.replaceChildren(svg.node());
    }

    window.rcPurDraw = draw;
    dash.onData(draw);
  })();
