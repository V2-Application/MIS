import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import toast from 'react-hot-toast';
import { AlertTriangle, CheckCircle2, Filter, RotateCcw, X, XCircle } from 'lucide-react';
import {
  getCcPulse, getCcOptions, getCcKpis, getCcYesterday, getCcTieout, getCcDrill, getCcStore, rebuildCc,
  getCcInsights, getCcActions, createCcAction, updateCcAction,
  getCcViews, saveCcView, deleteCcView, runCcReport, exportCcTable, exportCcBoardpack,
  getCcDeep, getCcArticle, getCcFilterOptions,
} from '../services/commandCenterApi';
import { pageCan } from '../services/permGate';
import { CC_WINDOWS, CC_COMPARES, CC_COHORTS } from '../config/commandCenterRegistry';
import { inr, count, prettyDate, saveBlob } from '../lib/commandCenterFormat';
import {
  crumbs, drillPatch, nodeParams, ATTR_PARAMS, isDeepScope, needsDeep, merchChildLevel, geoChildLevel,
} from '../lib/commandCenterDrill';
import CcPulseBar from '../components/commandCenter/CcPulseBar';
import CcYesterdayStrip from '../components/commandCenter/CcYesterdayStrip';
import { CcKpiTile, CcKpiTileSkeleton } from '../components/commandCenter/CcKpiTile';
import CcBreadcrumbs from '../components/commandCenter/CcBreadcrumbs';
import CcDrillTable from '../components/commandCenter/CcDrillTable';
import CcWhyDrawer from '../components/commandCenter/CcWhyDrawer';
import CcStoreCard from '../components/commandCenter/CcStoreCard';
import CcAskPanel from '../components/commandCenter/CcAskPanel';
import CcInsightRail from '../components/commandCenter/CcInsightRail';
import CcAssignModal from '../components/commandCenter/CcAssignModal';
import CcActionTracker from '../components/commandCenter/CcActionTracker';
import CcReportBuilder from '../components/commandCenter/CcReportBuilder';
import CcReportView from '../components/commandCenter/CcReportView';
import CcPresentation from '../components/commandCenter/CcPresentation';
import CcDeepStrip from '../components/commandCenter/CcDeepStrip';
import CcArticleCard from '../components/commandCenter/CcArticleCard';

/* ─────────────────────────────────────────────────────────────────────────────
   MIS → COMMAND CENTER  (/sf-mis-command-center, permission sfwg_mis_ceo)

   The whole business on one screen, read the way a retail leader reads it, from the
   nightly D-1 snapshot (db-scripts/529, ml-engine sf_ceo.py). Plan and sign-off:
   docs/CEO_COMMAND_CENTER_PLAN.md. P1 = header + freshness, the Yesterday strip and
   the eight hero tiles. P2 = drill-down (breadcrumbs, the children table by
   geography or merchandise, the Store Card) and "Why?" behind every tile.

   Every choice lives in the URL (?win=&cmp=&coh=&zone=&reg=&area=&state=&store=
   &seg=&div=&sub=&mj=&by=&asof=) so any view is a link someone can be sent.
   Region and State are two different axes in the store master (a region spans
   many states), so picking one clears the other.
   ───────────────────────────────────────────────────────────────────────────── */

const errText = (e) => e?.response?.data?.error || e?.response?.data?.detail || e?.message || 'Request failed';

function Segmented({ label, options, value, onChange }) {
  return (
    <div className="flex items-center gap-2">
      <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">{label}</span>
      <div className="inline-flex rounded-lg bg-slate-100 dark:bg-slate-800 p-0.5" role="radiogroup" aria-label={label}>
        {options.map((o) => (
          <button key={o.key} type="button" role="radio" aria-checked={value === o.key} title={o.hint || undefined}
                  onClick={() => onChange(o.key)}
                  className={`rounded-md px-2.5 py-1 text-[12px] font-medium transition ${value === o.key
                    ? 'bg-white dark:bg-slate-600 text-slate-900 dark:text-white shadow-sm'
                    : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'}`}>
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );
}

function Pick({ label, value, onChange, items, allLabel }) {
  return (
    <label className="flex min-w-0 items-center gap-1.5">
      <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">{label}</span>
      <select value={value || ''} onChange={(e) => onChange(e.target.value || null)}
              className="max-w-[170px] rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-2 py-1 text-[12px] text-slate-800 dark:text-slate-100">
        <option value="">{allLabel}</option>
        {items.map((i) => <option key={i.key} value={i.key}>{i.label}</option>)}
      </select>
    </label>
  );
}

function TieoutPanel({ result, onClose }) {
  if (!result) return null;
  return (
    <div className="rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4 shadow-sm">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2 text-[14px] font-semibold text-slate-800 dark:text-slate-100">
          {result.pass ? <CheckCircle2 size={16} className="text-[#0ca30c]" /> : <XCircle size={16} className="text-[#d03b3b]" />}
          Number check {result.pass ? 'passed' : 'FAILED'} · snapshot vs raw facts · {result.window}
        </div>
        <button type="button" onClick={onClose} className="text-slate-400 hover:text-slate-700" aria-label="Close"><X size={16} /></button>
      </div>
      <div className="mt-2 overflow-x-auto">
        <table className="w-full text-[12px]">
          <thead><tr className="text-left text-slate-500"><th className="py-1 pr-4">Check</th><th className="pr-4 text-right">Raw facts</th><th className="pr-4 text-right">Snapshot</th><th className="pr-4 text-right">Diff</th><th>Result</th></tr></thead>
          <tbody className="tabular-nums">
            {result.checks.map((c) => (
              <tr key={c.check} className="border-t border-slate-100 dark:border-slate-800 text-slate-700 dark:text-slate-200">
                <td className="py-1 pr-4">{c.check}</td>
                <td className="pr-4 text-right">{/stock|SALE_V|GM_V|DISC_V/.test(c.check) ? inr(c.raw, { digits: 2 }) : count(c.raw)}</td>
                <td className="pr-4 text-right">{/stock|SALE_V|GM_V|DISC_V/.test(c.check) ? inr(c.snapshot, { digits: 2 }) : count(c.snapshot)}</td>
                <td className="pr-4 text-right">{c.diff === null ? '—' : `₹${count(c.diff, 2)}`}</td>
                <td>{c.pass === null ? <span className="text-slate-400" title={c.note}>info</span> : c.pass ? 'pass' : <b className="text-[#d03b3b]">fail</b>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function SfCommandCenter() {
  const [sp, setSp] = useSearchParams();
  const win = sp.get('win') || 'MTD';
  const cmp = sp.get('cmp') || 'LYSP';
  const coh = sp.get('coh') || 'ALL';
  const zone = sp.get('zone');
  const reg = sp.get('reg');
  const state = sp.get('state');
  const seg = sp.get('seg');
  const div = sp.get('div');
  const area = sp.get('area');
  const store = sp.get('store');
  const sub = sp.get('sub');
  const mj = sp.get('mj');
  const by = sp.get('by') === 'merch' ? 'merch' : 'geo';
  // Phase D: style / variant, product attribute filters, slice-by, server-side sort and search.
  const gen = sp.get('gen');
  const art = sp.get('art');
  const attrKey = ATTR_PARAMS.map((k) => sp.get(k) || '').join('|');
  const attrs = useMemo(() => Object.fromEntries(ATTR_PARAMS.map((k) => [k, sp.get(k)])), [attrKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const slice = sp.get('slice');
  const dsort = sp.get('dsort') || 'saleV';
  const ddesc = sp.get('ddesc') === '0' ? 0 : 1;
  const dq = sp.get('dq') || '';
  const [dlimit, setDlimit] = useState(100);
  const node = useMemo(() => nodeParams({ zone, reg, area, state, store, seg, div, sub, mj, gen, art, ...attrs }),
    [zone, reg, area, state, store, seg, div, sub, mj, gen, art, attrs]);
  const nodeKey = JSON.stringify(node);
  // The category snapshot answers everything down to category (division for one store); anything deeper
  // - a style, a variant, an attribute filter, store x sub-division - comes from the store x variant table.
  const deepScope = isDeepScope(node);
  const deepDrill = needsDeep(node, by, slice);
  useEffect(() => { setDlimit(100); }, [nodeKey, by, slice, dsort, ddesc, dq]);

  const [pulse, setPulse] = useState(null);
  const [drill, setDrill] = useState(null);
  const [drillLoading, setDrillLoading] = useState(false);
  const [storeCard, setStoreCard] = useState(null);
  const [why, setWhy] = useState(null);
  const [options, setOptions] = useState(null);
  const [fopts, setFopts] = useState(null);   // full store / product hierarchy + grid values (Phase D)
  const [kpis, setKpis] = useState(null);
  const [yday, setYday] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [rebuilding, setRebuilding] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [tieout, setTieout] = useState(null);
  const [nonce, setNonce] = useState(0);   // bumped after a Rebuild to refetch everything
  const reqId = useRef(0);
  const canManage = pageCan('manage');
  const canExport = pageCan('export');

  const asOf = sp.get('asof') || pulse?.latest || null;

  // Filter changes replace the URL; a drill (push) adds a history step, so the browser's Back goes up a level.
  const setParams = useCallback((patch, push = false) => {
    const next = new URLSearchParams(sp);
    Object.entries(patch).forEach(([k, v]) => { if (v === null || v === undefined || v === '') next.delete(k); else next.set(k, v); });
    setSp(next, { replace: !push });
  }, [sp, setSp]);

  const loadPulse = useCallback(() => getCcPulse({ asof: sp.get('asof') })
    .then(setPulse).catch((e) => setError(errText(e))), [sp]);

  useEffect(() => { loadPulse(); }, [loadPulse]);

  useEffect(() => {
    if (!asOf) return;
    getCcOptions({ asof: asOf }).then(setOptions).catch(() => setOptions(null));
    getCcFilterOptions({ asof: asOf }).then(setFopts).catch(() => setFopts(null));
  }, [asOf, nonce]);

  useEffect(() => {
    if (!asOf) return;
    const id = ++reqId.current;
    if (deepScope) { setKpis(null); setYday(null); setLoading(false); return; }   // tiles come from the deep strip
    const filt = { asof: asOf, ...node };
    setLoading(true);
    setError(null);
    Promise.all([getCcKpis({ ...filt, win, cmp, cohort: coh }), getCcYesterday(filt)])
      .then(([k, y]) => { if (id === reqId.current) { setKpis(k); setYday(y); } })
      .catch((e) => { if (id === reqId.current) setError(errText(e)); })
      .finally(() => { if (id === reqId.current) setLoading(false); });
  }, [asOf, win, cmp, coh, nodeKey, nonce]); // eslint-disable-line react-hooks/exhaustive-deps

  // The children table - its own request, so switching Geography / Merchandise does not reload tiles.
  useEffect(() => {
    if (!asOf) return undefined;
    let live = true;
    setDrillLoading(true);
    if (deepDrill) {
      // A single variant has no merchandise below it - show where it sells instead.
      const level = slice || (by === 'merch' ? merchChildLevel(node) || geoChildLevel(node) : geoChildLevel(node));
      if (!level) {
        setDrill({ rows: [], deep: true, reason: art ? 'This is a single variant - its stores, colours and sizes are in the Article Card above.'
          : 'A store is the last geography level - switch to Merchandise or Slice by.' });
        setDrillLoading(false);
        return () => { live = false; };
      }
      getCcDeep({ asof: asOf, ...node, level, win, cmp, cohort: coh, sort: dsort, desc: ddesc, limit: dlimit, q: dq || null })
        .then((d) => { if (live) setDrill({ ...d, deep: true, childLevel: d.level, node: { merchLevel: 'DEEP' } }); })
        .catch((e) => { if (live) setDrill({ rows: [], deep: true, reason: errText(e) }); })
        .finally(() => { if (live) setDrillLoading(false); });
      return () => { live = false; };
    }
    getCcDrill({ asof: asOf, ...node, win, cmp, cohort: coh, by })
      .then((d) => { if (live) setDrill(d); })
      .catch((e) => { if (live) setDrill({ rows: [], reason: errText(e) }); })
      .finally(() => { if (live) setDrillLoading(false); });
    return () => { live = false; };
  }, [asOf, win, cmp, coh, nodeKey, by, slice, dsort, ddesc, dq, dlimit, nonce]); // eslint-disable-line react-hooks/exhaustive-deps

  // Article Card for a single variant.
  const [articleCard, setArticleCard] = useState(null);
  const [articleLoading, setArticleLoading] = useState(false);
  useEffect(() => {
    if (!asOf || !art) { setArticleCard(null); return undefined; }
    let live = true;
    setArticleLoading(true);
    getCcArticle(art, { asof: asOf, win, cmp, zone, reg, area, state, store })
      .then((d) => { if (live) setArticleCard(d); })
      .catch(() => { if (live) setArticleCard(null); })
      .finally(() => { if (live) setArticleLoading(false); });
    return () => { live = false; };
  }, [asOf, art, win, cmp, zone, reg, area, state, store, nonce]);

  useEffect(() => {
    if (!asOf || !store) { setStoreCard(null); return undefined; }
    let live = true;
    setStoreCard(null);
    getCcStore(store, { asof: asOf, win, cmp }).then((d) => { if (live) setStoreCard(d); }).catch(() => {});
    return () => { live = false; };
  }, [asOf, store, win, cmp, nonce]);

  // P3: insights for the selection, and the Action Tracker (independent of the selection).
  const [insights, setInsights] = useState(null);
  const [insLoading, setInsLoading] = useState(false);
  const [actions, setActions] = useState(null);
  const [actStatus, setActStatus] = useState('open');
  const [actNonce, setActNonce] = useState(0);
  const [assigning, setAssigning] = useState(null);

  // P4: My Reports (?rep=<id> keeps the open report in the URL), exports, board pack, presentation.
  const [views, setViews] = useState([]);
  const [viewsNonce, setViewsNonce] = useState(0);
  const [builder, setBuilder] = useState({ open: false, editing: null });
  const [report, setReport] = useState({ data: null, loading: false, error: null });
  const [busyExport, setBusyExport] = useState(null);
  const [presenting, setPresenting] = useState(false);
  const repId = sp.get('rep');
  const activeView = views.find((v) => v.id === repId) || null;
  useEffect(() => {
    getCcViews().then((d) => setViews(d.views || [])).catch(() => setViews([]));
  }, [viewsNonce]);
  useEffect(() => {
    if (!asOf || !activeView) { setReport({ data: null, loading: false, error: null }); return undefined; }
    let live = true;
    setReport((r) => ({ ...r, loading: true, error: null }));
    runCcReport(activeView.def, node, asOf)
      .then((d) => { if (live) setReport({ data: d, loading: false, error: null }); })
      .catch((e) => { if (live) setReport({ data: null, loading: false, error: errText(e) }); });
    return () => { live = false; };
  }, [asOf, activeView?.id, activeView?.def?.followFilters ? nodeKey : '', nonce]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const k = (e) => {
      if ((e.key === 'f' || e.key === 'F') && !e.ctrlKey && !e.metaKey && !/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) setPresenting(true);
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, []);
  const download = async (key, fn, name) => {
    setBusyExport(key);
    try { saveBlob(await fn(), name); } catch (e) {
      let msg = errText(e);
      try { msg = JSON.parse(await e.response.data.text()).error || msg; } catch { /* not a JSON blob */ }
      toast.error(msg);
    } finally { setBusyExport(null); }
  };
  const saveView = async (body) => {
    const v = await saveCcView(body);
    toast.success(`Report "${v.name}" saved`);
    setBuilder({ open: false, editing: null });
    setViewsNonce((n) => n + 1);
    setParams({ rep: v.id });
  };
  const removeView = async (v) => {
    await deleteCcView(v.id);
    toast.success(`Report "${v.name}" deleted`);
    setBuilder({ open: false, editing: null });
    setViewsNonce((n) => n + 1);
    setParams({ rep: null });
  };
  useEffect(() => {
    if (!asOf) return undefined;
    let live = true;
    setInsLoading(true);
    if (deepScope) {
      setInsights({ insights: [], note: 'Insights run down to category level - go up to a category to see them.' });
      setInsLoading(false);
      return () => { live = false; };
    }
    getCcInsights({ asof: asOf, ...node, win, cmp })
      .then((d) => { if (live) setInsights(d); })
      .catch(() => { if (live) setInsights({ insights: [] }); })
      .finally(() => { if (live) setInsLoading(false); });
    return () => { live = false; };
  }, [asOf, win, cmp, nodeKey, nonce, actNonce]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    let live = true;
    getCcActions(actStatus).then((d) => { if (live) setActions(d); }).catch(() => { if (live) setActions(null); });
    return () => { live = false; };
  }, [actStatus, nonce, actNonce]);

  const scopeLabelOf = (s) => {
    const t = crumbs(nodeParams(s || {}));
    return [t.geo[t.geo.length - 1].label, t.merch.length > 1 ? t.merch[t.merch.length - 1].label : null].filter(Boolean).join(' · ');
  };
  const saveAction = async (f) => {
    const i = assigning;
    await createCcAction({
      ...f, detail: i.detail, insightId: i.id, rule: i.rule, scope: i.scope, scopeLabel: scopeLabelOf(i.scope),
      metric: i.metric, metricWin: i.metricWin, metricCmp: i.metricCmp, link: i.action?.link || null, asof: asOf,
    });
    toast.success(`Action assigned to ${f.ownerRole}`);
    setAssigning(null);
    setActNonce((n) => n + 1);
  };
  const moveAction = async (id, patch) => {
    try {
      await updateCcAction(id, patch);
      setActNonce((n) => n + 1);
    } catch (e) {
      toast.error(errText(e));
    }
  };

  const regions = useMemo(() => (options?.regions || [])
    .filter((r) => !zone || r.zone === zone), [options, zone]);
  const divs = useMemo(() => (options?.divs || [])
    .filter((d) => !seg || d.seg === seg), [options, seg]);
  const areas = useMemo(() => (fopts?.areas || [])
    .filter((a) => (!zone || a.zone === zone) && (!reg || a.reg === reg)), [fopts, zone, reg]);
  const storeList = useMemo(() => (fopts?.stores || []).filter((x) => (!zone || x.zone === zone) && (!reg || x.reg === reg)
    && (!area || x.area === area) && (!state || x.state === state) && (!attrs.rdc || x.rdc === attrs.rdc)
    && (!attrs.zone_retail || x.zoneRetail === attrs.zone_retail) && (!attrs.oldnew || x.oldNew === attrs.oldnew)),
  [fopts, zone, reg, area, state, attrs]);
  const subs = useMemo(() => (fopts?.subs || [])
    .filter((x) => (!seg || x.seg === seg) && (!div || x.div === div)), [fopts, seg, div]);
  const mjs = useMemo(() => (fopts?.mjs || [])
    .filter((x) => (!seg || x.seg === seg) && (!div || x.div === div) && (!sub || x.sub === sub)), [fopts, seg, div, sub]);
  const [code, setCode] = useState('');
  useEffect(() => { setCode(art || gen || ''); }, [art, gen]);
  const goCode = () => {
    const c = code.replace(/\D/g, '');
    if (!c) { setParams({ gen: null, art: null }); return; }
    // A variant is its style's number plus a 3-digit suffix (1124024225 -> 1124024225002).
    if (c.length >= 12) setParams({ art: c, gen: c.slice(0, -3) });
    else setParams({ gen: c, art: null });
  };
  const DEEPER = { gen: null, art: null };

  // Bottom-up: a style / variant or a store that arrives without its parents (typed code, a chatbot link,
  // a shared URL) gets them filled in, so the breadcrumbs lead back up the whole hierarchy.
  useEffect(() => {
    if (!asOf || !(gen || art) || mj) return undefined;
    let live = true;
    getCcDeep({ asof: asOf, level: 'MAJ_CAT', gen, art, limit: 1 })
      .then((d) => { const r = d?.rows?.[0]; if (live && r?.drill?.mj) setParams({ ...r.drill }); })
      .catch(() => {});
    return () => { live = false; };
  }, [asOf, gen, art, mj]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!store || state || zone || !fopts) return;
    const x = fopts.stores.find((r) => r.key === store);
    if (x) setParams({ zone: x.zone, reg: x.reg, area: x.area });
  }, [store, state, zone, fopts]); // eslint-disable-line react-hooks/exhaustive-deps
  const filtered = Object.values(node).some(Boolean);
  const savedName = (k) => { try { return sessionStorage.getItem(`cc-name:${k}`); } catch { return null; } };
  const ac = articleCard?.article;
  const trails = crumbs(node, storeCard?.store?.name, {
    art: (ac && ac.number === art ? `${ac.color} · ${ac.size}` : null) || (art && savedName(`art:${art}`)?.split(' · ').slice(0, 2).join(' · ')),
    gen: (ac && ac.genArticle === gen ? ac.genDescription : null) || (gen && savedName(`gen:${gen}`)),
  });
  // Style / variant names for the breadcrumbs, remembered from the row that was clicked (this tab only).
  const goDrill = (d, label) => {
    if (label && (d?.gen || d?.art)) {
      const k = d.art ? `art:${d.art}` : `gen:${d.gen}`;
      const name = String(label).replace(/\s*\([0-9]+\)\s*$/, '');
      try { sessionStorage.setItem(`cc-name:${k}`, name); } catch { /* names are a nicety */ }
    }
    setParams({ ...drillPatch(d), slice: null, dq: null }, true);
  };

  const onRebuild = async () => {
    setRebuilding(true);
    const t = toast.loading(`Rebuilding the ${prettyDate(asOf)} snapshot - about 2 minutes…`);
    try {
      const r = await rebuildCc(asOf);
      toast.success(`${r.message} (${r.seconds}s)`, { id: t, duration: 6000 });
      setKpis(null); setYday(null);
      await loadPulse();
      setNonce((n) => n + 1);
    } catch (e) {
      toast.error(errText(e), { id: t, duration: 8000 });
    } finally {
      setRebuilding(false);
    }
  };

  const onVerify = async () => {
    setVerifying(true);
    try { setTieout(await getCcTieout({ asof: asOf })); } catch (e) { toast.error(errText(e)); } finally { setVerifying(false); }
  };

  const tiles = kpis?.tiles || [];
  const scope = [trails.geo[trails.geo.length - 1].label,
    trails.merch.length > 1 ? trails.merch[trails.merch.length - 1].label : null,
    ...(trails.attrs || []).map((t) => t.label)].filter(Boolean).join(' · ');
  const whyTile = tiles.find((t) => t.key === why);

  return (
    <div className="min-h-full bg-slate-50 dark:bg-slate-950 p-3 md:p-5 space-y-4">
      <CcPulseBar pulse={pulse} asOf={asOf} onAsOf={(d) => setParams({ asof: d === pulse?.latest ? null : d })}
                   canManage={canManage} onRebuild={onRebuild} rebuilding={rebuilding}
                   onVerify={onVerify} verifying={verifying}
                   onPresent={() => setPresenting(true)} canExport={canExport} packing={busyExport === 'pack'}
                   onBoardPack={() => download('pack', () => exportCcBoardpack({ asof: asOf, ...node, win, cmp, cohort: coh }), `Board_Pack_${asOf}.xlsx`)} />

      <div className="sticky top-0 z-10 -mx-1 rounded-xl border border-slate-200 dark:border-slate-700 bg-white/90 dark:bg-slate-900/90 px-3 py-2 shadow-sm backdrop-blur">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <Segmented label="Window" options={CC_WINDOWS} value={win} onChange={(v) => setParams({ win: v === 'MTD' ? null : v })} />
          <Segmented label="Compare" options={CC_COMPARES} value={cmp} onChange={(v) => setParams({ cmp: v === 'LYSP' ? null : v })} />
          <Segmented label="Stores" options={CC_COHORTS} value={coh} onChange={(v) => setParams({ coh: v === 'ALL' ? null : v })} />
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-slate-100 dark:border-slate-800 pt-2">
          <Filter size={14} className="text-slate-400" aria-hidden="true" />
          <span className="w-14 text-[11px] font-bold uppercase tracking-wide text-slate-400">Store</span>
          <Pick label="Zone" value={zone} allLabel="All zones" items={options?.zones || []}
                onChange={(v) => setParams({ zone: v, reg: null, area: null, store: null, state: null })} />
          <Pick label="Region" value={reg} allLabel="All regions" items={regions}
                onChange={(v) => setParams({ reg: v, zone: v ? v.split('|')[0] : zone, area: null, store: null, state: null })} />
          <Pick label="Area" value={area} allLabel="All areas" items={areas}
                onChange={(v) => setParams({ area: v, reg: v ? v.split('|').slice(0, 2).join('|') : reg, zone: v ? v.split('|')[0] : zone, store: null, state: null })} />
          <Pick label="State" value={state} allLabel="All states" items={options?.states || []}
                onChange={(v) => setParams({ state: v, zone: null, reg: null, area: null, store: null })} />
          <Pick label="Store" value={store} allLabel={`All stores (${storeList.length})`} items={storeList}
                onChange={(v) => {
                  const x = (fopts?.stores || []).find((r) => r.key === v);
                  setParams(!v || !x ? { store: null } : state ? { store: v } : { store: v, zone: x.zone, reg: x.reg, area: x.area });
                }} />
          <Pick label="RDC" value={attrs.rdc} allLabel="All RDCs" items={fopts?.rdcs || []} onChange={(v) => setParams({ rdc: v })} />
          <Pick label="Retail zone" value={attrs.zone_retail} allLabel="All" items={fopts?.zoneRetails || []} onChange={(v) => setParams({ zone_retail: v })} />
          <Pick label="Old / New" value={attrs.oldnew} allLabel="All" items={fopts?.oldNew || []} onChange={(v) => setParams({ oldnew: v })} />
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2">
          <span className="ml-[18px] w-14 text-[11px] font-bold uppercase tracking-wide text-slate-400">Product</span>
          <Pick label="Segment" value={seg} allLabel="All segments" items={options?.segs || []}
                onChange={(v) => setParams({ seg: v, div: null, sub: null, mj: null, ...DEEPER })} />
          <Pick label="Division" value={div} allLabel="All divisions" items={divs}
                onChange={(v) => setParams({ div: v, seg: v ? v.split('|')[0] : seg, sub: null, mj: null, ...DEEPER })} />
          <Pick label="Sub-division" value={sub} allLabel="All sub-divisions" items={subs}
                onChange={(v) => { const x = subs.find((r) => r.key === v); setParams(x ? { sub: v, div: x.div, seg: x.seg, mj: null, ...DEEPER } : { sub: null, mj: null, ...DEEPER }); }} />
          <Pick label="Category" value={mj} allLabel={`All categories (${mjs.length})`} items={mjs}
                onChange={(v) => { const x = mjs.find((r) => r.key === v); setParams(x ? { mj: v, sub: x.sub, div: x.div, seg: x.seg, ...DEEPER } : { mj: null, ...DEEPER }); }} />
          <form onSubmit={(e) => { e.preventDefault(); goCode(); }} className="flex items-center gap-1.5">
            <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">Style / article</span>
            <input value={code} onChange={(e) => setCode(e.target.value)} onBlur={() => { if (code !== (art || gen || '')) goCode(); }}
                   placeholder="code, Enter" inputMode="numeric"
                   className="w-32 rounded-lg border border-slate-200 bg-white px-2 py-1 text-[12px] text-slate-800 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100" />
          </form>
          <Pick label="MRP" value={attrs.mrp_band} allLabel="All" items={fopts?.attrs?.mrp_band || []} onChange={(v) => setParams({ mrp_band: v })} />
          <Pick label="Season" value={attrs.season} allLabel="All" items={fopts?.attrs?.season || []} onChange={(v) => setParams({ season: v })} />
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2">
          <span className="ml-[18px] w-14 text-[11px] font-bold uppercase tracking-wide text-slate-400">Grid</span>
          {[['size', 'SZ'], ['range_seg', 'SEG'], ['vendor', 'VND'], ['yarn', 'YRN'], ['fabric', 'WVE'], ['fit', 'FIT'], ['color', 'CLR']].map(([k, l]) => (
            <Pick key={k} label={l} value={attrs[k]} allLabel="All" items={fopts?.attrs?.[k] || []} onChange={(v) => setParams({ [k]: v })} />
          ))}
          {filtered && (
            <button type="button" onClick={() => setParams(Object.fromEntries(Object.keys(node).map((k) => [k, null])))}
                    className="inline-flex items-center gap-1 text-[12px] text-blue-600 dark:text-blue-400 hover:underline">
              <RotateCcw size={12} /> Clear filters
            </button>
          )}
          <span className="ml-auto text-[12px] text-slate-500 dark:text-slate-400">Showing: <b className="text-slate-700 dark:text-slate-200">{scope}</b></span>
        </div>
        {filtered && (
          <div className="mt-2 border-t border-slate-100 dark:border-slate-800 pt-2">
            <CcBreadcrumbs trails={trails} onGo={setParams} />
          </div>
        )}
        {(views.length > 0 || canManage) && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5 border-t border-slate-100 pt-2 dark:border-slate-800">
            <span className="mr-1 text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">My reports</span>
            {views.map((v) => (
              <button key={v.id} type="button" onClick={() => setParams({ rep: repId === v.id ? null : v.id })}
                      title={v.shared ? `Shared${v.owner ? ` by ${v.owner}` : ''}` : 'Private'}
                      className={`rounded-full px-2.5 py-0.5 text-[12px] ring-1 ${repId === v.id
                        ? 'bg-blue-600 text-white ring-blue-600' : 'bg-white text-slate-700 ring-slate-200 hover:ring-blue-300 dark:bg-slate-900 dark:text-slate-200 dark:ring-slate-700'}`}>
                {v.name}{v.shared ? ' (shared)' : ''}
              </button>
            ))}
            {canManage && (
              <button type="button" onClick={() => setBuilder({ open: true, editing: null })}
                      className="rounded-full px-2.5 py-0.5 text-[12px] font-semibold text-blue-600 ring-1 ring-blue-300 hover:bg-blue-50 dark:text-blue-400 dark:hover:bg-blue-950">
                + New report
              </button>
            )}
          </div>
        )}
      </div>

      {error && (
        <div className="flex items-start gap-2 rounded-xl border border-amber-300 bg-amber-50 dark:bg-amber-950/40 dark:border-amber-700 p-3 text-[13px] text-amber-900 dark:text-amber-200">
          <AlertTriangle size={16} className="mt-0.5 shrink-0" /> {error}
        </div>
      )}

      <TieoutPanel result={tieout} onClose={() => setTieout(null)} />

      {store && <CcStoreCard data={storeCard} />}

      {art && <CcArticleCard data={articleCard} loading={articleLoading} onDrill={goDrill} />}

      {activeView && (
        <CcReportView view={activeView} data={report.data} loading={report.loading} error={report.error}
                      canExport={canExport} canEdit={canManage} exporting={busyExport === 'rep'}
                      onExport={() => download('rep', () => exportCcTable({ kind: 'report', def: activeView.def, title: activeView.name,
                        params: { asof: asOf, ...node } }), `${activeView.name}_${asOf}.xlsx`)}
                      onEdit={() => setBuilder({ open: true, editing: activeView })}
                      onClose={() => setParams({ rep: null })} onDrill={goDrill} />
      )}

      {!deepScope && <CcYesterdayStrip data={yday} loading={loading && !yday} />}

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_380px]">
        <div className="min-w-0 space-y-4">
          {deepScope && <CcDeepStrip data={drill?.deep ? drill : null} loading={drillLoading} scopeLabel={scope} />}
          <div className={`grid grid-cols-1 gap-4 sm:grid-cols-2 2xl:grid-cols-4 ${deepScope ? 'hidden' : ''}`}>
            {loading && !tiles.length
              ? Array.from({ length: 8 }, (_, i) => <CcKpiTileSkeleton key={i} />)
              : tiles.map((t, i) => <CcKpiTile key={t.key} tile={t} hero={i < 2} onWhy={() => setWhy(t.key)} />)}
          </div>

          {kpis?.sparkNote && <div className="text-[12px] text-slate-500 dark:text-slate-400">{kpis.sparkNote}.</div>}

          <CcDrillTable data={drill} by={by} onBy={(b) => setParams({ by: b === 'geo' ? null : b, slice: null, dq: null })}
                        onDrill={goDrill} loading={drillLoading} canExport={canExport} exporting={busyExport === 'drill'}
                        slice={slice} onSlice={(v) => setParams({ slice: v, dq: null, dsort: null, ddesc: null })}
                        serverSort={{ key: dsort, desc: ddesc }}
                        onServerSort={(k, d) => setParams({ dsort: k === 'saleV' ? null : k, ddesc: d ? null : '0' })}
                        onSearch={(t) => setParams({ dq: t || null })} onMore={() => setDlimit((l) => l + 100)}
                        onExport={() => download('drill', () => exportCcTable(drill?.deep
                          ? { kind: 'deep', title: `By ${drill?.childLevel || 'level'} - ${scope}`,
                            params: { asof: asOf, ...node, level: drill?.childLevel, win, cmp, cohort: coh, sort: dsort, desc: ddesc, q: dq || null } }
                          : { kind: 'drill', title: `By ${drill?.childLevel || 'level'} - ${scope}`,
                            params: { asof: asOf, ...node, by, win, cmp, cohort: coh } }), `Breakdown_${scope}_${asOf}.xlsx`)} />
        </div>
        <div className="xl:sticky xl:top-28 xl:max-h-[calc(100vh-8rem)] xl:overflow-y-auto xl:pr-1">
          <CcInsightRail data={insights} loading={insLoading} onDrill={goDrill} onAssign={setAssigning} canManage={canManage} />
        </div>
      </div>

      <CcActionTracker data={actions} status={actStatus} onStatus={setActStatus} canManage={canManage}
                       onUpdate={moveAction} loading={!actions} canExport={canExport} exporting={busyExport === 'act'}
                       onExport={() => download('act', () => exportCcTable({ kind: 'actions', params: { status: actStatus } }), `Action_Tracker_${asOf}.xlsx`)}
                       onDrill={(s) => setParams({ ...Object.fromEntries(Object.keys(node).map((k) => [k, s[k] || null])) })} />

      <CcAssignModal insight={assigning} roles={insights?.roles} scopeLabel={assigning ? scopeLabelOf(assigning.scope) : ''}
                     onSave={saveAction} onClose={() => setAssigning(null)} />

      <CcReportBuilder open={builder.open} editing={builder.editing} scopeLabel={scope}
                       current={{ win, cmp, cohort: coh, filters: node }}
                       onSave={saveView} onDelete={removeView} onClose={() => setBuilder({ open: false, editing: null })} />

      <CcPresentation open={presenting} onClose={() => setPresenting(false)} kpis={kpis} yday={yday} insights={insights}
                      asOf={asOf} scope={scope} filters={node} win={win} cmp={cmp} />

      <CcWhyDrawer tile={why} label={whyTile?.label} scope={scope} onClose={() => setWhy(null)} onDrill={goDrill}
                   params={{ asof: asOf, ...node, win, cmp, cohort: coh }} />

      <CcAskPanel context={{ asof: asOf, win, cmp, cohort: coh, filters: node }}
                  onApplyView={(v) => setParams({
                    ...Object.fromEntries(Object.keys(node).map((k) => [k, v[k] || null])),
                    win: v.win && v.win !== 'MTD' ? v.win : null,
                    cmp: v.cmp && v.cmp !== 'LYSP' ? v.cmp : null,
                    coh: v.cohort && v.cohort !== 'ALL' ? v.cohort : null,
                  })} />

      <div className="text-[11px] leading-5 text-slate-500 dark:text-slate-400">
        Universe: {count(pulse?.stores?.universe)} active stores in the MIS store master
        ({count(pulse?.stores?.tradingMtd)} traded MTD, {count(pulse?.stores?.lflMtd)} like-for-like).
        LYSP = last year festival-aligned, per store. LFL = opened 12+ months before the window and selling in both periods.
        Stock = store tags 0001 + 0006; cover on quantity at the last-30-day sale rate. Plan = the accepted day-wise sale plan.
        Snapshot rebuilt every morning after the 05:30 IST loads.
      </div>
    </div>
  );
}

export default SfCommandCenter;
