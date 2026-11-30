import React from 'react';
import { AlertTriangle, CheckCircle2, CircleSlash, Crown, FileSpreadsheet, Loader2, MonitorPlay, RefreshCw, ShieldCheck } from 'lucide-react';
import { prettyDate, prettyTime } from '../../lib/commandCenterFormat';

/* The executive header band: title, the as-of day, one honest pill per feed (late feeds say so with
   their own date - never shown as zero), the as-of picker and the admin-only Rebuild / Verify. */

const FEED = {
  ok: { Icon: CheckCircle2, cls: 'bg-emerald-400/15 text-emerald-200 ring-emerald-300/30' },
  late: { Icon: AlertTriangle, cls: 'bg-amber-400/15 text-amber-200 ring-amber-300/40' },
  missing: { Icon: CircleSlash, cls: 'bg-rose-400/15 text-rose-200 ring-rose-300/40' },
};

function feedText(f) {
  if (f.name === 'Plan') return f.status === 'ok' ? `${prettyDate(f.from, { year: false })} – ${prettyDate(f.asOf, { year: false })}` : 'none';
  if (f.status === 'missing') return 'no data';
  return prettyDate(f.asOf, { year: false });
}

function CcPulseBar({ pulse, asOf, onAsOf, canManage, onRebuild, rebuilding, onVerify, verifying,
  onPresent, canExport, onBoardPack, packing }) {
  const dates = pulse?.dates || [];
  const lastBuild = pulse?.builds?.find((b) => b.status === 'SUCCESS');
  const isD1 = asOf && pulse?.yesterday && asOf === pulse.yesterday;
  return (
    <div className="rounded-2xl bg-gradient-to-r from-[#0b1b3a] via-[#10264f] to-[#0b1b3a] px-5 py-4 text-white shadow-lg dark:from-[#060d1d] dark:via-[#0a1630] dark:to-[#060d1d]">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <div className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-white/10 ring-1 ring-white/20">
            <Crown size={20} aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <h1 className="text-[20px] font-semibold tracking-tight">Command Center</h1>
            <div className="text-[13px] text-blue-100/80">
              Data as of <b className="text-white">{asOf ? prettyDate(asOf) : '—'}</b>
              {asOf ? (isD1 ? ' (D-1)' : ' (historic snapshot)') : ''}
              {lastBuild ? <span className="hidden sm:inline"> · built {prettyTime(lastBuild.finishedAt)}</span> : null}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {(pulse?.feeds || []).map((f) => {
            const { Icon, cls } = FEED[f.status] || FEED.missing;
            return (
              <span key={f.name} className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[12px] ring-1 ${cls}`}
                    title={`${f.name}: ${f.status === 'ok' ? 'up to date' : f.status}${f.at ? ` · loaded ${prettyTime(f.at)}` : ''}${f.detail ? ` · ${f.detail}` : ''}`}>
                <Icon size={13} aria-hidden="true" /><b className="font-semibold">{f.name}</b> {feedText(f)}
              </span>
            );
          })}
          <label className="sr-only" htmlFor="cc-asof">As of</label>
          <select id="cc-asof" value={asOf || ''} onChange={(e) => onAsOf(e.target.value)}
                  className="rounded-lg border-0 bg-white/10 px-2.5 py-1.5 text-[13px] text-white ring-1 ring-white/20 focus:ring-2 focus:ring-blue-300">
            {dates.map((d) => <option key={d} value={d} className="text-slate-900">{prettyDate(d)}{d === pulse?.latest ? ' · latest' : ''}</option>)}
          </select>
          {onPresent && (
            <button type="button" onClick={onPresent} title="Presentation mode for the boardroom screen (F)"
                    className="inline-flex items-center gap-1.5 rounded-lg bg-white/10 px-3 py-1.5 text-[13px] ring-1 ring-white/20 hover:bg-white/20">
              <MonitorPlay size={14} /> Present
            </button>
          )}
          {canExport && onBoardPack && (
            <button type="button" onClick={onBoardPack} disabled={packing} title="One workbook: summary, yesterday, insights, actions, regions, divisions and your saved reports"
                    className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500/90 px-3 py-1.5 text-[13px] font-medium hover:bg-emerald-500 disabled:opacity-60">
              {packing ? <Loader2 size={14} className="animate-spin" /> : <FileSpreadsheet size={14} />} Board pack
            </button>
          )}
          {canManage && (
            <>
              <button type="button" onClick={onVerify} disabled={verifying}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-white/10 px-3 py-1.5 text-[13px] ring-1 ring-white/20 hover:bg-white/20 disabled:opacity-60"
                      title="Re-derive the headline from the raw facts and compare with the snapshot">
                {verifying ? <Loader2 size={14} className="animate-spin" /> : <ShieldCheck size={14} />} Verify
              </button>
              <button type="button" onClick={onRebuild} disabled={rebuilding}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-blue-500 px-3 py-1.5 text-[13px] font-medium hover:bg-blue-400 disabled:opacity-60"
                      title="Rebuild this day's snapshot now (about 2 minutes)">
                {rebuilding ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />} Rebuild
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export default CcPulseBar;
