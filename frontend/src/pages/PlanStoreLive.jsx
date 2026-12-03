/* ============================================================================
   PlanStoreLive — /aks/plan-store-live
   ----------------------------------------------------------------------------
   The LIVE plans per Store x Major Category x Month (db-scripts/505):
   sale WITH / WITHOUT STR (Month Plan Live), Fixture Core FINAL FIX WITH INC
   (PUR) and FINAL DISP QTY (accepted Space Plan save), TRF IN QTY and BGT PUR
   INIT (approved Transfer In / Purchase session; purchase split to the stores
   by TRF IN share). Sync rebuilds AKS_GOLD.VW_PLAN_STORE_LIVE.
   ========================================================================== */
import React, { useEffect, useState } from 'react';
import { Layers, RefreshCw, AlertTriangle, CheckCircle2, Database } from 'lucide-react';
import toast from 'react-hot-toast';
import AsnGrid from '../components/AsnGrid';
import { planStoreLiveApi as A } from '../services/akashApi';
import { pageCan, pageDenyTitle } from '../services/permGate';

/* Columns picker groups: one per live plan (19-Oct-2026) */
const pslGroup = h => (/^SALE_BGT_/.test(h) ? 'Sale (Month Plan Live)'
  : h === 'GANDOLA' || h === 'DISPLAY' || h === 'DISPLAY_V' || h === 'ST_MODEL_FIX' ? 'Store BGT Fix'
    : h === 'TRANSFER_QTY' ? 'Transfer In'
      : h === 'PURCHASE_QTY' ? 'Purchase'
        : /^AUTO_FIX_/.test(h) ? 'Auto fix (Auto Sale Live)'
        : /^SYNCED_/.test(h) ? 'Sync' : 'Store · category · month');

export default function PlanStoreLive() {
  const [st, setSt] = useState(null);
  const [syncing, setSyncing] = useState(false);
  const [sel, setSel] = useState([]);   // months picked ([] = all)
  const [reload, setReload] = useState(0);

  const loadStatus = async () => {
    try { const { data } = await A.status(); setSt(data); } catch (e) { toast.error(e?.response?.data?.error || e.message); }
  };
  useEffect(() => { loadStatus(); }, []);

  const sync = async () => {
    setSyncing(true);
    try {
      const { data } = await A.sync();
      toast.success(`Synced — ${data.rows.toLocaleString('en-IN')} rows in ${Math.round(data.ms / 1000)}s.`);
      await loadStatus(); setReload(r => r + 1);
    } catch (e) { toast.error(e?.response?.data?.error || e.message || 'Sync failed.'); await loadStatus(); } finally { setSyncing(false); }
  };

  const toggle = m => setSel(s => (s.includes(m) ? s.filter(x => x !== m) : [...s, m]));
  const key = (st?.months || []).filter(m => sel.includes(m.MONTH_YEAR)).map(m => m.MONTH_YEAR).join(',');
  const un = st?.sources?.purchaseUnallocated;

  return (
    <div className="flex flex-col h-full gap-3 min-h-0 overflow-y-auto">
      <div className="shrink-0 flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h1 className="text-base font-semibold text-gray-900 dark:text-gray-100 flex items-center gap-1.5">
            <Layers size={15} className="text-blue-600 shrink-0" /> Plan Store Live
            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-sky-200 bg-sky-50 text-[10px] font-medium text-sky-700">
              <Database size={9} /> {st?.view || 'AKS_GOLD.VW_PLAN_STORE_LIVE'}
            </span>
          </h1>
          <p className="text-gray-400 text-xs mt-0.5 max-w-5xl">
            The live plans per Store × Major Category × Month: SALE_BGT_Q / SALE_BGT_V (sale WITH STR, Month Plan Live),
            GANDOLA (FINAL FIX WITH INC (PUR)) and DISPLAY (FINAL DISP QTY) from the accepted Space Plan save, TRANSFER_QTY (TRF IN) and
            PURCHASE_QTY (BGT PUR INIT) from the approved Transfer In / Purchase session. Purchase has no store, so it is split to the
            stores by their TRANSFER_QTY share of the RDC. RDC_CD = the store's RDC from the store master. Raw units, value in Rs.
            An empty cell = that plan has no row.
          </p>
        </div>
        <button onClick={sync} disabled={syncing || !pageCan('sync')}
          title={pageCan('sync') ? undefined : pageDenyTitle('sync')}
          className="flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-semibold bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50 transition shrink-0">
          <RefreshCw size={13} className={syncing ? 'animate-spin' : ''} /> {syncing ? 'Syncing…' : 'Sync'}
        </button>
      </div>

      {st && (
        <div className="shrink-0 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-slate-600 dark:text-gray-300">
          {st.status === 'DONE'
            ? <span className="flex items-center gap-1"><CheckCircle2 size={12} className="text-emerald-500" /> Synced {st.syncedAt} by {st.syncedBy} · {st.rows.toLocaleString('en-IN')} rows · {Math.round((st.durationMs || 0) / 1000)}s</span>
            : st.status === 'FAILED'
              ? <span className="flex items-center gap-1 text-red-600"><AlertTriangle size={12} /> Last sync failed: {st.error}</span>
              : st.status === 'RUNNING' ? <span>Sync running…</span> : <span>Never synced — click Sync.</span>}
          {st.stale && st.status === 'DONE' && (
            <span className="flex items-center gap-1 text-amber-700 bg-amber-50 border border-amber-200 px-2 py-0.5 rounded-lg">
              <AlertTriangle size={11} /> A live plan changed since the last sync — click Sync to update.
            </span>
          )}
          {un && un.keys > 0 && (
            <span className="text-amber-700">Purchase without a store to split to: {un.keys} RDC × category × month ({Math.round(un.qty).toLocaleString('en-IN')} qty).</span>
          )}
        </div>
      )}

      {!!st?.months?.length && (
        <div className="shrink-0 flex items-center gap-1.5 flex-wrap">
          <button onClick={() => setSel([])}
            className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border ${!sel.length ? 'bg-blue-600 text-white border-blue-600' : 'border-blue-200 text-blue-700 bg-white'}`}>
            All months
          </button>
          {st.months.map(m => (
            <button key={m.MONTH_YEAR} onClick={() => toggle(m.MONTH_YEAR)}
              title={`${m.N.toLocaleString('en-IN')} rows · sale ${m.SALE.toLocaleString('en-IN')} · fixture ${m.FIX.toLocaleString('en-IN')} · TRF ${m.TRF.toLocaleString('en-IN')} · purchase ${m.PUR.toLocaleString('en-IN')}`}
              className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border inline-flex items-center gap-1 ${sel.includes(m.MONTH_YEAR) ? 'bg-blue-600 text-white border-blue-600' : 'border-blue-200 text-blue-700 bg-white hover:bg-blue-50'}`}>
              {m.MONTH_YEAR}
              {!m.SALE && <span className="text-[9px] px-1 rounded bg-amber-100 text-amber-800">no sale</span>}
              {!m.FIX && <span className="text-[9px] px-1 rounded bg-slate-100 text-slate-600">no fix</span>}
              {!m.TRF && <span className="text-[9px] px-1 rounded bg-slate-100 text-slate-600">no TRF</span>}
            </button>
          ))}
        </div>
      )}

      {st?.status === 'DONE' || st?.rows ? (
        <AsnGrid
          reloadKey={`${key}|${reload}`}
          fetchPage={p => A.rows({ ...p, months: key })}
          fetchDistinct={(col, search) => A.distinct({ months: key, col, search })}
          pageId="aks-plan-store-live-grid"
          groupOf={pslGroup}
          fileName={`plan_store_live_${key ? key.replace(/,/g, '_') : 'all'}.csv`} />
      ) : null}
    </div>
  );
}
