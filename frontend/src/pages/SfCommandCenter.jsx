import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import toast from 'react-hot-toast';
import {
  Activity, AlertTriangle, BellRing, CheckCircle2, ChevronDown, ClipboardList, Filter, Gauge, LayoutDashboard,
  RotateCcw, Table2, Workflow, X, XCircle,
} from 'lucide-react';
import NeonButton from '../components/hud/NeonButton';
import Badge from '../components/hud/Badge';
import { SkeletonCard } from '../components/hud/Skeleton';
import { useMotionPrefs } from '../lib/motionPrefs';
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
import CcOpsBand from '../components/commandCenter/CcOpsBand';

// Stores & regions panels (map + leaderboard) load on demand so the first paint stays light.
// A crash in either of those panels must not take the page down - each has its own boundary.
import ErrorBoundary from '../components/ErrorBoundary';
const MissionRegionMap = lazy(() => import('../components/commandCenter/mission/MissionRegionMap'));
const MissionLeaderboard = lazy(() => import('../components/commandCenter/mission/MissionLeaderboard'));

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
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <span className="hud-label !text-[10.5px]">{label}</span>
      <div className="inline-flex max-w-full flex-wrap gap-0.5 rounded-full border border-line bg-subtle p-0.5" role="radiogroup" aria-label={label}>
        {options.map((o) => {
          const on = value === o.key;
          return (
            <button key={o.key} type="button" role="radio" aria-checked={on} title={o.hint || undefined}
                    onClick={() => onChange(o.key)}
                    className={`rounded-full px-3 py-1 font-hud text-[12px] font-medium uppercase tracking-[0.12em] transition-[background-color,color,box-shadow] duration-fast focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/50 ${on
                      ? 'bg-[#E31E25] text-white shadow-glow-1'
                      : 'text-content-secondary hover:bg-raised hover:text-content'}`}>
              {o.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function Pick({ label, value, onChange, items, allLabel }) {
  return (
    <label className="flex min-w-0 max-w-full items-center gap-1.5">
      <span className="hud-label shrink-0 !text-[10.5px]">{label}</span>
      <select value={value || ''} onChange={(e) => onChange(e.target.value || null)}
              className={`h-7 min-w-0 max-w-[170px] rounded-md border bg-card px-1.5 text-[12px] text-content focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/40 ${value
                ? 'border-brand/70 bg-brand-soft/60 [box-shadow:inset_0_-1px_0_rgb(var(--c-brand))]' : 'border-line-strong'}`}>
        <option value="">{allLabel}</option>
        {items.map((i) => <option key={i.key} value={i.key}>{i.label}</option>)}
      </select>
    </label>
  );
}

function RowTag({ children }) {
  return <span className="hud-label w-16 shrink-0 !text-[10.5px] text-gold-ink">{children}</span>;
}

/* 14-Dec-2026 layout: the long scroll became tabs. The choice lives in the URL (?tab=) like every
   other setting, so a link opens on the same tab. Overview = yesterday, key numbers and alerts side by side. */
const CC_TABS = [
  { key: 'overview', label: 'Overview', icon: LayoutDashboard },
  { key: 'stores', label: 'Stores & regions', icon: Activity },
  { key: 'breakdown', label: 'Breakdown', icon: Table2 },
  { key: 'ops', label: 'Operations', icon: Workflow },
  { key: 'actions', label: 'Action tracker', icon: ClipboardList },
];

function TabBar({ tabs, value, onChange, badges }) {
  return (
    <div role="tablist" aria-label="Command Center sections"
         className="-mb-px flex min-w-0 gap-1 overflow-x-auto [scrollbar-width:none]">
      {tabs.map(({ key, label, icon: Icon }) => {
        const on = value === key;
        return (
          <button key={key} type="button" role="tab" aria-selected={on} onClick={() => onChange(key)}
                  className={`inline-flex shrink-0 items-center gap-1.5 border-b-2 px-3 py-2 text-[12px] font-semibold transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/40 ${on
                    ? 'border-brand text-brand' : 'border-transparent text-content-secondary hover:border-line-strong hover:text-content'}`}>
            <Icon size={14} aria-hidden="true" />
            {label}
            {badges?.[key] ? (
              <span className={`hud-num rounded-full px-1.5 text-[10.5px] ${on ? 'bg-brand text-white' : 'bg-subtle text-content-secondary'}`}>{badges[key]}</span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

function SectionHead({ icon: Icon, title, children }) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      {Icon && <Icon size={14} className="shrink-0 text-gold-ink" aria-hidden="true" />}
      <h2 className="hud-title !text-[0.72rem]">{title}</h2>
      <span aria-hidden="true" className="hud-divider h-px min-w-[2rem] flex-1 opacity-80" />
      {children}
    </div>
  );
}

function TieoutPanel({ result, onClose }) {
  if (!result) return null;
  return (
    <div className={`hud-panel p-4 ${result.pass ? 'border-success/40' : 'border-danger/40'}`}>
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2 font-hud text-[14px] font-semibold uppercase tracking-[0.12em] text-content">
          {result.pass ? <CheckCircle2 size={16} className="text-success" /> : <XCircle size={16} className="text-danger" />}
          Number check {result.pass ? 'passed' : 'FAILED'} · snapshot vs raw facts · {result.window}
        </div>
        <button type="button" onClick={onClose} className="text-content-muted hover:text-content" aria-label="Close"><X size={16} /></button>
      </div>
      <div className="mt-2 overflow-x-auto">
        <table className="hud-grid">
          <thead><tr><th>Check</th><th className="num">Raw facts</th><th className="num">Snapshot</th><th className="num">Diff</th><th>Result</th></tr></thead>
          <tbody className="tabular-nums">
            {result.checks.map((c) => (
              <tr key={c.check}>
                <td>{c.check}</td>
                <td className="num">{/stock|SALE_V|GM_V|DISC_V/.test(c.check) ? inr(c.raw, { digits: 2 }) : count(c.raw)}</td>
                <td className="num">{/stock|SALE_V|GM_V|DISC_V/.test(c.check) ? inr(c.snapshot, { digits: 2 }) : count(c.snapshot)}</td>
                <td className="num">{c.diff === null ? '—' : `₹${count(c.diff, 2)}`}</td>
                <td>{c.pass === null ? <span className="text-content-muted" title={c.note}>info</span> : c.pass ? <span className="text-success">pass</span> : <b className="text-danger">fail</b>}</td>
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
  const { motionOK } = useMotionPrefs();
  const askRef = useRef(null);
  const [filtersOpen, setFiltersOpenRaw] = useState(() => { try { return localStorage.getItem('cc.filtersOpen') === '1'; } catch { return false; } });
  const setFiltersOpen = (f) => setFiltersOpenRaw((o) => {
    const v = typeof f === 'function' ? f(o) : f;
    try { localStorage.setItem('cc.filtersOpen', v ? '1' : '0'); } catch { /* private mode */ }
    return v;
  });   // header "Ask" just presses the Ask panel's own launcher button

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

  // Stores & regions panels: hidden once the scope is a single store (nothing left to map or rank) and below
  // category level (deep scope), where the category snapshot they read does not reach.
  const showMap = !store && !deepScope;
  const showBoard = !store && !deepScope;
  const openAsk = () => {
    const el = askRef.current;
    if (el && !el.querySelector('[role="dialog"]')) el.querySelector('button')?.click();
  };
  const missionFallback = <SkeletonCard lines={6} className="min-h-[320px]" label="Loading stores & regions…" />;

  // Tabs: Stores & regions drops out where it has nothing to show (one store, deep scope), and an
  // unknown or unavailable ?tab= falls back to Overview, which holds the store / article cards.
  const tabs = CC_TABS.filter((t) => t.key !== 'stores' || showMap || showBoard);
  const tab = tabs.some((t) => t.key === sp.get('tab')) ? sp.get('tab') : 'overview';
  const setTab = (k) => setParams({ tab: k === 'overview' ? null : k });
  const nFilters = Object.values(node).filter(Boolean).length;
  const tabBadges = {
    overview: insights?.insights?.length || 0,
    actions: actions?.counts?.open || 0,
  };

  return (
    <div className="relative min-h-full min-w-0 space-y-4 overflow-x-hidden p-3 md:p-5">
      <CcPulseBar pulse={pulse} asOf={asOf} onAsOf={(d) => setParams({ asof: d === pulse?.latest ? null : d })}
                   canManage={canManage} onRebuild={onRebuild} rebuilding={rebuilding}
                   onVerify={onVerify} verifying={verifying}
                   onPresent={() => setPresenting(true)} canExport={canExport} packing={busyExport === 'pack'}
                   onBoardPack={() => download('pack', () => exportCcBoardpack({ asof: asOf, ...node, win, cmp, cohort: coh }), `Board_Pack_${asOf}.xlsx`)}
                   onAsk={openAsk} />

      {/* Pinned toolbar: the three switches, a Filters button and the section tabs - one slim strip.
          The 30 filter pickers open below it on demand instead of covering the page while scrolling. */}
      <div className="hud-glass z-20 rounded-xl px-3 pt-2.5 shadow-glow-1 md:sticky md:top-0 md:px-4">
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
          <Segmented label="Window" options={CC_WINDOWS} value={win} onChange={(v) => setParams({ win: v === 'MTD' ? null : v })} />
          <Segmented label="Compare" options={CC_COMPARES} value={cmp} onChange={(v) => setParams({ cmp: v === 'LYSP' ? null : v })} />
          <Segmented label="Stores" options={CC_COHORTS} value={coh} onChange={(v) => setParams({ coh: v === 'ALL' ? null : v })} />
          <div className="ml-auto flex min-w-0 flex-wrap items-center gap-2">
            <Badge tone="cyan" className="max-w-full normal-case tracking-normal" title="Current scope">
              <span className="font-hud uppercase tracking-[0.12em] opacity-80">Showing</span>
              <span className="truncate">{scope}</span>
            </Badge>
            <button type="button" onClick={() => setFiltersOpen((o) => !o)} aria-expanded={filtersOpen} aria-controls="cc-filters"
                    className={`inline-flex h-7 items-center gap-1.5 rounded-full border px-3 text-[12px] font-semibold transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/40 ${nFilters
                      ? 'border-brand/70 bg-brand-soft/60 text-brand' : 'border-line-strong text-content-secondary hover:bg-raised hover:text-content'}`}>
              <Filter size={13} aria-hidden="true" />
              Filters{nFilters ? ` · ${nFilters}` : ''}
              <ChevronDown size={13} aria-hidden="true" className={`transition-transform ${filtersOpen ? 'rotate-180' : ''}`} />
            </button>
            {filtered && (
              <NeonButton variant="ghost" size="sm" leftIcon={RotateCcw} className="!h-7 text-gold-ink"
                          onClick={() => setParams(Object.fromEntries(Object.keys(node).map((k) => [k, null])))}>
                Clear
              </NeonButton>
            )}
          </div>
        </div>
        {filtered && (
          <div className="mt-2 border-t border-line/70 pt-2">
            <CcBreadcrumbs trails={trails} onGo={setParams} />
          </div>
        )}
        {filtersOpen && (
          <div id="cc-filters" className="mt-2 space-y-2 border-t border-line/70 pt-2 md:max-h-[45vh] md:overflow-y-auto">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <span className="w-[14px] shrink-0" aria-hidden="true" />
          <RowTag>Store</RowTag>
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
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <span className="w-[14px] shrink-0" aria-hidden="true" />
          <RowTag>Product</RowTag>
          <Pick label="Segment" value={seg} allLabel="All segments" items={options?.segs || []}
                onChange={(v) => setParams({ seg: v, div: null, sub: null, mj: null, ...DEEPER })} />
          <Pick label="Division" value={div} allLabel="All divisions" items={divs}
                onChange={(v) => setParams({ div: v, seg: v ? v.split('|')[0] : seg, sub: null, mj: null, ...DEEPER })} />
          <Pick label="Sub-division" value={sub} allLabel="All sub-divisions" items={subs}
                onChange={(v) => { const x = subs.find((r) => r.key === v); setParams(x ? { sub: v, div: x.div, seg: x.seg, mj: null, ...DEEPER } : { sub: null, mj: null, ...DEEPER }); }} />
          <Pick label="Category" value={mj} allLabel={`All categories (${mjs.length})`} items={mjs}
                onChange={(v) => { const x = mjs.find((r) => r.key === v); setParams(x ? { mj: v, sub: x.sub, div: x.div, seg: x.seg, ...DEEPER } : { mj: null, ...DEEPER }); }} />
          <form onSubmit={(e) => { e.preventDefault(); goCode(); }} className="flex min-w-0 items-center gap-1.5">
            <span className="hud-label shrink-0 !text-[10.5px]">Style / article</span>
            <input value={code} onChange={(e) => setCode(e.target.value)} onBlur={() => { if (code !== (art || gen || '')) goCode(); }}
                   placeholder="code, Enter" inputMode="numeric"
                   className={`hud-num h-7 w-32 min-w-0 rounded-md border bg-card px-2 text-[12px] text-content placeholder:text-content-muted focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/40 ${art || gen
                     ? 'border-brand/70 bg-brand-soft/60 [box-shadow:inset_0_-1px_0_rgb(var(--c-brand))]' : 'border-line-strong'}`} />
          </form>
          <Pick label="MRP" value={attrs.mrp_band} allLabel="All" items={fopts?.attrs?.mrp_band || []} onChange={(v) => setParams({ mrp_band: v })} />
          <Pick label="Season" value={attrs.season} allLabel="All" items={fopts?.attrs?.season || []} onChange={(v) => setParams({ season: v })} />
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <span className="w-[14px] shrink-0" aria-hidden="true" />
          <RowTag>Grid</RowTag>
          {[['size', 'SZ'], ['range_seg', 'SEG'], ['vendor', 'VND'], ['yarn', 'YRN'], ['fabric', 'WVE'], ['fit', 'FIT'], ['color', 'CLR']].map(([k, l]) => (
            <Pick key={k} label={l} value={attrs[k]} allLabel="All" items={fopts?.attrs?.[k] || []} onChange={(v) => setParams({ [k]: v })} />
          ))}
        </div>
        {(views.length > 0 || canManage) && (
          <div className="flex flex-wrap items-center gap-1.5 border-t border-line/70 pt-2">
            <span className="hud-label mr-1 !text-[10.5px]">My reports</span>
            {views.map((v) => (
              <button key={v.id} type="button" onClick={() => setParams({ rep: repId === v.id ? null : v.id })}
                      title={v.shared ? `Shared${v.owner ? ` by ${v.owner}` : ''}` : 'Private'} aria-pressed={repId === v.id}
                      className="rounded-full focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/50">
                <Badge tone="brand" variant={repId === v.id ? 'solid' : 'outline'} className="cursor-pointer normal-case tracking-normal transition-colors hover:border-brand">
                  {v.name}{v.shared ? ' (shared)' : ''}
                </Badge>
              </button>
            ))}
            {canManage && (
              <button type="button" onClick={() => setBuilder({ open: true, editing: null })}
                      className="rounded-full focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/50">
                <Badge tone="cyan" variant="outline" className="cursor-pointer transition-colors hover:bg-raised">+ New report</Badge>
              </button>
            )}
          </div>
        )}
          </div>
        )}
        <div className="mt-2 border-t border-line/70">
          <TabBar tabs={tabs} value={tab} onChange={setTab} badges={tabBadges} />
        </div>
      </div>

      {error && (
        <div role="alert" className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 p-3 text-[13px] text-content">
          <AlertTriangle size={16} className="mt-0.5 shrink-0 text-warning" /> {error}
        </div>
      )}

      <TieoutPanel result={tieout} onClose={() => setTieout(null)} />

      {store && <CcStoreCard data={storeCard} />}

      {art && <CcArticleCard data={articleCard} loading={articleLoading} onDrill={goDrill} />}

      {activeView && (
        <CcReportView view={activeView} data={report.data} loading={report.loading} error={report.error}
                      canExport={canExport} canEdit={pageCan('edit')} exporting={busyExport === 'rep'}
                      onExport={() => download('rep', () => exportCcTable({ kind: 'report', def: activeView.def, title: activeView.name,
                        params: { asof: asOf, ...node } }), `${activeView.name}_${asOf}.xlsx`)}
                      onEdit={() => setBuilder({ open: true, editing: activeView })}
                      onClose={() => setParams({ rep: null })} onDrill={goDrill} />
      )}


      {tab === 'overview' && (
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
          <div className="min-w-0 space-y-4 xl:col-span-8 2xl:col-span-9">
            {!deepScope && <CcYesterdayStrip data={yday} loading={loading && !yday} />}
            <section className="space-y-3" aria-label="Key numbers">
        <SectionHead icon={Gauge} title="Key numbers">
          <span className="hud-num text-[11px] text-content-muted">{win} · vs {cmp}{coh !== 'ALL' ? ` · ${coh}` : ''}</span>
        </SectionHead>
        {deepScope && <CcDeepStrip data={drill?.deep ? drill : null} loading={drillLoading} scopeLabel={scope} />}
        <div className={`grid grid-cols-2 gap-3 lg:grid-cols-4 min-[2200px]:grid-cols-8 ${deepScope ? 'hidden' : ''}`}>
          {loading && !tiles.length
            ? Array.from({ length: 8 }, (_, i) => <CcKpiTileSkeleton key={i} />)
            : tiles.map((t, i) => (
              <div key={t.key} className={`min-w-0 [&>*]:h-full ${motionOK ? 'animate-pop-in' : ''}`}
                   style={motionOK ? { animationDelay: `${i * 55}ms` } : undefined}>
                <CcKpiTile tile={t} hero={i < 2} onWhy={() => setWhy(t.key)} />
              </div>
            ))}
        </div>
        {kpis?.sparkNote && <div className="text-[12px] text-content-muted">{kpis.sparkNote}.</div>}
      </section>
          </div>
          <section className="min-w-0 space-y-3 xl:col-span-4 2xl:col-span-3" aria-label="Alerts feed">
            <div className="xl:sticky xl:top-36 xl:max-h-[calc(100vh-10rem)] xl:overflow-y-auto xl:pr-1">
              <CcInsightRail data={insights} loading={insLoading} onDrill={goDrill} onAssign={setAssigning} canManage={canManage} />
            </div>
          </section>
        </div>
      )}

      {tab === 'stores' && (
        <section className="space-y-3" aria-label="Stores & regions">
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
            {showMap && (
              <div className={`min-w-0 ${showBoard ? 'lg:col-span-8' : 'lg:col-span-12'}`}>
                <ErrorBoundary label="region map" resetKey={JSON.stringify(node)}>
                <Suspense fallback={missionFallback}>
                  <MissionRegionMap asOf={asOf} win={win} cmp={cmp} cohort={coh} filters={node}
                                    onPick={(row) => { if (row?.drill) goDrill(row.drill, row.label); }} />
                </Suspense>
                </ErrorBoundary>
              </div>
            )}
            {showBoard && (
              <div className={`min-w-0 ${showMap ? 'lg:col-span-4' : 'lg:col-span-12'}`}>
                <ErrorBoundary label="leaderboard" resetKey={JSON.stringify(node)}>
                <Suspense fallback={missionFallback}>
                  <MissionLeaderboard asOf={asOf} win={win} cmp={cmp} cohort={coh} filters={node}
                                      onPickStore={(row) => { if (row?.drill) goDrill(row.drill, row.label); }} />
                </Suspense>
                </ErrorBoundary>
              </div>
            )}
          </div>
        </section>
      )}

      {tab === 'breakdown' && (
        <section className="min-w-0 space-y-3" aria-label="Breakdown">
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
        </section>
      )}

      {tab === 'ops' && (
        <ErrorBoundary label="operations">
          {deepScope
            ? <p className="text-[12px] text-content-muted">Operations cover the whole company - clear the style / article and grid filters to see them.</p>
            : <CcOpsBand SectionHead={SectionHead} canManage={canManage} />}
        </ErrorBoundary>
      )}

      {tab === 'actions' && (
        <section className="min-w-0 space-y-3" aria-label="Action tracker">
          <CcActionTracker data={actions} status={actStatus} onStatus={setActStatus} canManage={pageCan('edit')}
                         onUpdate={moveAction} loading={!actions} canExport={canExport} exporting={busyExport === 'act'}
                         onExport={() => download('act', () => exportCcTable({ kind: 'actions', params: { status: actStatus } }), `Action_Tracker_${asOf}.xlsx`)}
                         onDrill={(s) => setParams({ ...Object.fromEntries(Object.keys(node).map((k) => [k, s[k] || null])) })} />
        </section>
      )}

      <CcAssignModal insight={assigning} roles={insights?.roles} scopeLabel={assigning ? scopeLabelOf(assigning.scope) : ''}
                     onSave={saveAction} onClose={() => setAssigning(null)} />

      <CcReportBuilder open={builder.open} editing={builder.editing} scopeLabel={scope}
                       current={{ win, cmp, cohort: coh, filters: node }}
                       onSave={saveView} onDelete={removeView} onClose={() => setBuilder({ open: false, editing: null })} />

      <CcPresentation open={presenting} onClose={() => setPresenting(false)} kpis={kpis} yday={yday} insights={insights}
                      asOf={asOf} scope={scope} filters={node} win={win} cmp={cmp} cohort={coh} />

      <CcWhyDrawer tile={why} label={whyTile?.label} scope={scope} onClose={() => setWhy(null)} onDrill={goDrill}
                   params={{ asof: asOf, ...node, win, cmp, cohort: coh }} />

      <div ref={askRef}>
        <CcAskPanel context={{ asof: asOf, win, cmp, cohort: coh, filters: node }}
                    onApplyView={(v) => setParams({
                      ...Object.fromEntries(Object.keys(node).map((k) => [k, v[k] || null])),
                      win: v.win && v.win !== 'MTD' ? v.win : null,
                      cmp: v.cmp && v.cmp !== 'LYSP' ? v.cmp : null,
                      coh: v.cohort && v.cohort !== 'ALL' ? v.cohort : null,
                    })} />
      </div>

      <div className="border-t border-line/70 pt-3 text-[11px] leading-5 text-content-muted">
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
