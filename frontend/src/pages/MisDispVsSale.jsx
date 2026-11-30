/* ============================================================================
   MisDispVsSale — /sf-mis-disp-vs-sale  (MIS → Disp vs Sale)
   ----------------------------------------------------------------------------
   Two gaps per Store x MAJ_CAT x month, read live (routes/akash/dispVsSale.js):
     BGT DISP  (approved TRF IN, BGT_DISP_CL_Q)  vs  AUTO DISP (auto fix x density)
     BGT SALE  (Auto Sale Live BGT_SALE_Q / V)   vs  AUTO SALE (Auto Sale Live FINAL_Q / V)
   The auto fix exists per reference window (L-30 / MTD / L-7), picked here.
   Fixtures beside them: ST INSTALLED FIX (SP store floor master, store level), MODEL / CURRENT /
   LYSP FIX (newest D-Monthly save). The grid rolls up to Store, MAJ_CAT or Division. Value columns in lakhs.
   ========================================================================== */
import React, { useEffect, useState } from 'react';
import { Scale, Database } from 'lucide-react';
import toast from 'react-hot-toast';
import AsnGrid from '../components/AsnGrid';
import { dispVsSaleApi as A } from '../services/akashApi';

const REF_LABEL = { L30: 'L-30', MTD: 'MTD', L7: 'L-7' };
const LEVEL_LABEL = { SM: 'Store × MAJ_CAT', ST: 'Store', MC: 'MAJ_CAT', DIV: 'Division' };

/* Column groups: the grid's group header band and its Columns picker (21-Oct-2026) */
const dvsGroup = h => (/^(ST_INSTALLED|MODEL|CURR|LYSP|AUTO)_FIX$/.test(h) ? 'Fixture'
  : /DISP|FINAL_DENSITY/.test(h) ? 'Display'
    : /^CURR_.*_GAP/.test(h) ? 'Fixture Gap'
      : /_Q(_PCT)?$/.test(h) && /SALE/.test(h) ? 'Sale Q'
        : /_V(_PCT)?$/.test(h) && /SALE/.test(h) ? 'Sale V (L)'
          : 'Store · Category');

const fmt = (v, dp = 0) => (v == null || Number.isNaN(v) ? 'NA'
  : Number(v).toLocaleString('en-IN', { maximumFractionDigits: dp, minimumFractionDigits: dp }));
const pct = (g, b) => { if (g == null || !b) return 'NA'; const p = (g / b) * 100; return `${p > 0 ? '+' : ''}${p.toFixed(1)}%`; };
const gapCls = v => (v == null ? 'text-slate-400' : v > 0 ? 'text-amber-700' : v < 0 ? 'text-blue-700' : '');

/* The month table, in the grid's groups: [key, label, decimals] for a value, gap(key, base, label)
   for a gap and its signed % of the base. */
const gap = (k, base, label, dp = 0) => [[k, label, dp, 'gap'], [`${k}%`, 'GAP %', 1, 'pct', k, base]];
const sumGroups = ref => [
  { g: 'Fixture', cols: [['ST_INSTALLED_FIX', 'INSTALLED'], ['CURR_FIX', 'CURR'], ['MODEL_FIX', 'MODEL'],
    ['LYSP_FIX', 'LYSP'], ['AUTO_FIX', `${REF_LABEL[ref]} AUTO`]] },
  { g: 'Fixture Gap', cols: [...gap('CURR_MODEL_GAP', 'MODEL_FIX', 'CURR − MODEL'),
    ...gap('CURR_AUTO_GAP', 'AUTO_FIX', 'CURR − AUTO'), ...gap('CURR_LYSP_GAP', 'LYSP_FIX', 'CURR − LYSP')] },
  { g: 'Display', cols: [['CURR_DISP_Q', 'CURR'], ['MODEL_DISP_Q', 'MODEL'], ['LYSP_DISP_Q', 'LYSP'],
    ['AUTO_DISP_Q', 'AUTO'], ['BGT_DISP_Q', 'BGT'],
    ...gap('CURR_MODEL_DISP_GAP', 'MODEL_DISP_Q', 'CURR − MODEL'), ...gap('CURR_AUTO_DISP_GAP', 'AUTO_DISP_Q', 'CURR − AUTO'),
    ...gap('CURR_LYSP_DISP_GAP', 'LYSP_DISP_Q', 'CURR − LYSP'), ...gap('DISP_GAP_Q', 'AUTO_DISP_Q', 'BGT − AUTO'),
    ['BGT_DISP_NO_DENSITY', 'BGT no density']] },
  { g: 'Sale Q', cols: [['BGT_SALE_Q', 'BGT'], ['AUTO_SALE_Q', 'AUTO'], ...gap('SALE_GAP_Q', 'AUTO_SALE_Q', 'BGT − AUTO')] },
  { g: 'Sale V (L)', cols: [['BGT_SALE_V', 'BGT', 1], ['AUTO_SALE_V', 'AUTO', 1], ...gap('SALE_GAP_V', 'AUTO_SALE_V', 'BGT − AUTO', 1)] },
];
const SUM_TONES = ['bg-indigo-100 text-indigo-800', 'bg-rose-100 text-rose-800', 'bg-sky-100 text-sky-800',
  'bg-emerald-100 text-emerald-800', 'bg-amber-100 text-amber-800'];

function Pill({ on, onClick, children, title }) {
  return (
    <button onClick={onClick} title={title}
      className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border inline-flex items-center gap-1 ${on ? 'bg-blue-600 text-white border-blue-600' : 'border-blue-200 text-blue-700 bg-white hover:bg-blue-50'}`}>
      {children}
    </button>
  );
}

export default function MisDispVsSale() {
  const [meta, setMeta] = useState(null);
  const [ref, setRef] = useState('L30');
  const [level, setLevel] = useState('SM');
  const [sel, setSel] = useState([]);   // months picked ([] = all)
  const [sum, setSum] = useState(null);

  useEffect(() => {
    A.meta().then(r => setMeta(r.data)).catch(e => toast.error(e?.response?.data?.error || e.message));
  }, []);

  const key = (meta?.months || []).filter(m => sel.includes(m.MONTH_YEAR)).map(m => m.MONTH_YEAR).join(',');
  useEffect(() => {
    setSum(null);
    A.summary({ ref, months: key }).then(r => setSum(r.data.months)).catch(e => toast.error(e?.response?.data?.error || e.message));
  }, [ref, key]);

  const groups = sumGroups(ref);
  const toggle = m => setSel(s => (s.includes(m) ? s.filter(x => x !== m) : [...s, m]));

  return (
    <div className="flex flex-col h-full gap-3 min-h-0 overflow-y-auto">
      <div className="shrink-0">
        <h1 className="text-base font-semibold text-gray-900 dark:text-gray-100 flex items-center gap-1.5">
          <Scale size={15} className="text-blue-600 shrink-0" /> Disp vs Sale
          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-sky-200 bg-sky-50 text-[10px] font-medium text-sky-700">
            <Database size={9} /> AKS_GOLD.VW_AUTO_SALE_LIVE + MTF_IN_PLAN_SAVED (approved)
          </span>
        </h1>
        <p className="text-gray-400 text-xs mt-0.5 max-w-5xl">
          Gap report per Store × Major Category × Month, for the months Auto Sale Live has. DISPLAY: BGT DISP (approved Transfer In,
          BGT DISP CL Q) vs AUTO DISP = {REF_LABEL[ref]} AUTO FIX × FINAL DENSITY. SALE: BGT SALE vs AUTO SALE (the month's auto sale, FINAL Q / V)
          of Auto Sale Live. GAP = BGT − AUTO (positive = budget above auto), GAP % = gap / auto. Values in lakhs.
          AUTO DISP is NA where the row has no Space Plan density; no stock = auto display 0.
          FIXTURES: ST INSTALLED FIX = SP store floor master, summed over floors (a store number — NA when viewed by MAJ_CAT / Division);
          MODEL FIX = FINAL ST MODEL FIX, CURR FIX = FINAL FIX ROUNDOFF, LYSP FIX = LYSP MONTH F ST FIX of the newest D-Monthly save.
          FIXTURE GAPS: CURR − MODEL, CURR − AUTO ({REF_LABEL[ref]}), CURR − LYSP.
          DISPLAY Q: CURR = DISPLAY STK, MODEL = MODEL STK QTY, LYSP = LYSP FIX × FINAL DENSITY (newest D-Monthly save);
          display gaps CURR − MODEL, CURR − AUTO, CURR − LYSP sit in the Display group. Every GAP % = gap / the side it is measured against
          (+ = above, − = below).
        </p>
      </div>

      <div className="shrink-0 flex items-center gap-x-4 gap-y-2 flex-wrap text-[11px]">
        <div className="flex items-center gap-1.5">
          <span className="text-slate-500 font-semibold">Auto fix ref</span>
          {Object.entries(REF_LABEL).map(([k, l]) => <Pill key={k} on={ref === k} onClick={() => setRef(k)}>{l}</Pill>)}
        </div>
        <div className="flex items-center gap-1.5">
          <span className="text-slate-500 font-semibold">View by</span>
          {Object.entries(LEVEL_LABEL).map(([k, l]) => <Pill key={k} on={level === k} onClick={() => setLevel(k)}>{l}</Pill>)}
        </div>
      </div>

      {!!meta?.months?.length && (
        <div className="shrink-0 flex items-center gap-1.5 flex-wrap">
          <Pill on={!sel.length} onClick={() => setSel([])}>All months</Pill>
          {meta.months.map(m => (
            <Pill key={m.MONTH_YEAR} on={sel.includes(m.MONTH_YEAR)} onClick={() => toggle(m.MONTH_YEAR)}>
              {m.MONTH_YEAR}
              {!m.HAS_DENSITY && <span className="text-[9px] px-1 rounded bg-slate-100 text-slate-600">no auto disp</span>}
              {!m.HAS_BGT && <span className="text-[9px] px-1 rounded bg-amber-100 text-amber-800">no BGT</span>}
            </Pill>
          ))}
        </div>
      )}

      <div className="shrink-0 overflow-x-auto rounded-lg border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800">
        <table className="min-w-full text-[11px]">
          <thead className="text-slate-500">
            <tr>
              <th rowSpan={2} className="px-2 py-1 text-left bg-slate-50 dark:bg-gray-900 border-b border-slate-200">Month</th>
              {groups.map((G, i) => (
                <th key={G.g} colSpan={G.cols.length}
                  className={`px-2 py-1 text-center text-[10px] font-bold uppercase tracking-wide border-l-2 border-white ${SUM_TONES[i % SUM_TONES.length]}`}>
                  {G.g}
                </th>
              ))}
            </tr>
            <tr className="bg-slate-50 dark:bg-gray-900">
              {groups.map(G => G.cols.map(([k, label], j) => (
                <th key={k} className={`px-2 py-1 text-right whitespace-nowrap border-b border-slate-200 ${j ? '' : 'border-l border-slate-200'}`}
                  title={k === 'BGT_DISP_NO_DENSITY' ? 'BGT display on rows with no density - outside the BGT − AUTO display gap' : undefined}>
                  {label}
                </th>
              )))}
            </tr>
          </thead>
          <tbody>
            {!sum && <tr><td colSpan={1 + groups.reduce((n, G) => n + G.cols.length, 0)} className="px-2 py-2 text-slate-400">Loading…</td></tr>}
            {sum?.map(r => (
              <tr key={r.MONTH_YEAR} className="border-t border-slate-100 dark:border-gray-700 text-right">
                <td className="px-2 py-1 text-left font-semibold">{r.MONTH_YEAR}</td>
                {groups.map(G => G.cols.map(([k, , dp = 0, kind, g, b], j) => (
                  <td key={k} className={`px-2 py-1 whitespace-nowrap ${j ? '' : 'border-l border-slate-100'}
                    ${kind === 'gap' ? `font-semibold ${gapCls(r[k])}` : ''} ${k === 'BGT_DISP_NO_DENSITY' ? 'text-slate-400' : ''}`}>
                    {kind === 'pct' ? pct(r[g], r[b]) : fmt(r[k], dp)}
                  </td>
                )))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <AsnGrid
        reloadKey={`${ref}|${level}|${key}`}
        fetchPage={p => A.rows({ ...p, ref, level, months: key })}
        fetchDistinct={(col, search) => A.distinct({ ref, level, months: key, col, search })}
        pageId={`mis-disp-vs-sale-${level}`}
        groupOf={dvsGroup}
        groupHeader
        fileName={`disp_vs_sale_${ref}_${level}_${key ? key.replace(/,/g, '_') : 'all'}.csv`} />
    </div>
  );
}
