/* RDC Category Review — portal runtime.
 *
 * The page (index.html + pur.js) was built for a dashboard runtime that hands it
 * a global `dash`: datasets by id, derived datasets (calc), URL-style params and
 * a re-render callback. This file is that runtime for the portal. Data comes
 * through the parent React page (pages/AksRdcCategoryReview.jsx), which owns the
 * login token: window.parent.rcPortal = { snaps, versions, fetchCsv(ds, v) }.
 *
 * Contract the page relies on:
 *   dash.data(id)        -> { status: 'loading' | 'ok' | 'error', data: rows[] }
 *                           rows are objects of strings, '' for an empty cell;
 *                           the first call starts the load, a later onData pass
 *                           sees the result
 *   dash.calc(id, def)   -> registers { inputs: [ids], fn(...rowsets) } so that
 *                           dash.data(id) is fn over its inputs once all are ok
 *   dash.onData(cb)      -> cb runs now and after every load or params change
 *   dash.params()        -> current params; dash.setParams(obj) merges and redraws
 *   dash.setLink(tab)    -> keeps the tab in the address (#tab)
 *   dash.colors          -> series colours
 */
(function () {
  const portal = (window.parent && window.parent !== window && window.parent.rcPortal) || null;
  window.rcPortal = portal || { snaps: [], versions: {}, fetchCsv: () => Promise.reject(new Error('Open this page from the portal menu.')) };

  // ── theme follows the portal (Tailwind 'dark' class on the parent <html>) ──
  const root = document.documentElement;
  const syncTheme = () => {
    let dark = false;
    try { dark = window.parent.document.documentElement.classList.contains('dark'); } catch (_) { /* not same-origin */ }
    root.dataset.theme = dark ? 'dark' : 'light';
  };
  syncTheme();
  try { new MutationObserver(syncTheme).observe(window.parent.document.documentElement, { attributes: true, attributeFilter: ['class'] }); } catch (_) { /* standalone */ }

  // ── CSV (RFC 4180: quoted fields, doubled quotes, CRLF) ──
  function parseCsv(text) {
    const rows = []; let row = []; let f = ''; let q = false; let i = 0; const n = text.length;
    if (text.charCodeAt(0) === 0xfeff) i = 1;
    for (; i < n; i++) {
      const c = text[i];
      if (q) {
        if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c;
      } else if (c === '"') q = true;
      else if (c === ',') { row.push(f); f = ''; }
      else if (c === '\n') { row.push(f); rows.push(row); row = []; f = ''; }
      else if (c !== '\r') f += c;
    }
    if (f !== '' || row.length) { row.push(f); rows.push(row); }
    const head = rows.shift() || [];
    return rows.filter((r) => r.length > 1 || r[0] !== '').map((r) => {
      const o = {};
      for (let k = 0; k < head.length; k++) o[head[k]] = r[k] === undefined ? '' : r[k];
      return o;
    });
  }

  // ── datasets ──
  const sets = new Map();   // id -> { status, data, error }
  const calcs = new Map();  // id -> { inputs, fn, key, out }
  const subs = [];
  let queued = false;
  const notify = () => {
    if (queued) return; queued = true;
    setTimeout(() => { queued = false; for (const cb of subs) { try { cb(); } catch (e) { console.error(e); } } }, 0);
  };

  function load(id) {
    const s = { status: 'loading', data: [] };
    sets.set(id, s);
    window.rcPortal.fetchCsv(id, (window.rcPortal.versions || {})[id])
      .then((text) => { s.data = parseCsv(text); s.status = 'ok'; })
      .catch((e) => { s.status = 'error'; s.error = e; console.error('dataset ' + id, e); })
      .then(notify);
    return s;
  }

  function data(id) {
    const c = calcs.get(id);
    if (c) {
      const ins = c.inputs.map(data);
      if (ins.some((x) => x.status === 'error')) return { status: 'error', data: [] };
      if (ins.some((x) => x.status !== 'ok')) return { status: 'loading', data: [] };
      const key = ins.map((x) => x.data);
      if (!c.key || c.key.some((d, i) => d !== key[i])) {
        c.key = key;
        try { c.out = { status: 'ok', data: c.fn(...key) || [] }; } catch (e) { console.error('calc ' + id, e); c.out = { status: 'error', data: [] }; }
      }
      return c.out;
    }
    const s = sets.get(id) || load(id);
    return { status: s.status, data: s.data };
  }

  // ── params: kept for the session so a reload lands on the same view ──
  const KEY = 'aks-rdc-review:params';
  let params = {};
  try { params = JSON.parse(sessionStorage.getItem(KEY) || '{}') || {}; } catch (_) { params = {}; }
  const fromUrl = new URLSearchParams(location.search);
  for (const [k, v] of fromUrl) params[k] = v;
  const save = () => { try { sessionStorage.setItem(KEY, JSON.stringify(params)); } catch (_) { /* private mode */ } };

  window.dash = {
    data,
    calc(id, def) { calcs.set(id, { inputs: def.inputs || [], fn: def.fn }); },
    onData(cb) { subs.push(cb); notify(); },
    params() { return Object.assign({}, params); },
    setParams(p) {
      for (const [k, v] of Object.entries(p || {})) { if (v === undefined || v === null) delete params[k]; else params[k] = v; }
      save(); notify();
    },
    setLink(tab) { try { history.replaceState(null, '', '#' + tab); } catch (_) { /* sandboxed */ } },
    colors: ['#24508f', '#d9822b', '#1d7a4b', '#7a4fb5', '#b83232', '#0e7a8a'],
  };
})();
