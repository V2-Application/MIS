import React from 'react';
import { AlertTriangle, CheckCircle2, CircleSlash, FileSpreadsheet, MonitorPlay, RefreshCw, ShieldCheck, Sparkles } from 'lucide-react';
import { prettyDate, prettyTime } from '../../lib/commandCenterFormat';
import NeonButton from '../hud/NeonButton';
import Badge from '../hud/Badge';
import V2Mark from '../brand/V2Mark';

/* The executive header band - "Command Center": title, the as-of day, one honest pill per feed (late
   feeds say so with their own date - never shown as zero), the as-of picker and the actions (Present,
   Board pack, Ask; admin-only Verify / Rebuild). V2 Retail look: a silk-toned band with the bag mark,
   Jost caps title and a Playfair italic accent line. */

const FEED = {
  ok: { Icon: CheckCircle2, tone: 'success' },
  late: { Icon: AlertTriangle, tone: 'warning' },
  missing: { Icon: CircleSlash, tone: 'danger' },
};

function feedText(f) {
  if (f.name === 'Plan') return f.status === 'ok' ? `${prettyDate(f.from, { year: false })} – ${prettyDate(f.asOf, { year: false })}` : 'none';
  if (f.status === 'missing') return 'no data';
  return prettyDate(f.asOf, { year: false });
}

function CcPulseBar({ pulse, asOf, onAsOf, canManage, onRebuild, rebuilding, onVerify, verifying,
  onPresent, canExport, onBoardPack, packing, onAsk }) {
  const dates = pulse?.dates || [];
  const lastBuild = pulse?.builds?.find((b) => b.status === 'SUCCESS');
  const isD1 = asOf && pulse?.yesterday && asOf === pulse.yesterday;
  const feeds = pulse?.feeds || [];
  const healthy = feeds.length > 0 && feeds.every((f) => f.status === 'ok');
  return (
    <header className="hud-panel fx-silk overflow-hidden px-4 py-4 md:px-6 md:py-5">
      <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 top-0 h-[3px] bg-[#E31E25]" />
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
        <div className="flex min-w-0 items-center gap-3">
          <div className="grid h-12 w-12 shrink-0 place-items-center rounded-full border border-line bg-card shadow-glow-1">
            <V2Mark size={26} title="" />
          </div>
          <div className="min-w-0">
            <div className="hud-label !text-[10px] !tracking-[0.24em]">V2 Retail · MIS</div>
            <h1 className="font-display text-[20px] font-semibold leading-tight tracking-[0.2em] text-content sm:text-[26px]">
              COMMAND CENTER
            </h1>
            <div className="fx-editorial text-[14px] leading-snug text-brand sm:text-[15px]">Value &amp; Variety, store by store</div>
            <div className="mt-1 text-[12.5px] text-content-secondary">
              Data as of <b className="hud-num font-semibold text-content">{asOf ? prettyDate(asOf) : '—'}</b>
              {asOf ? (isD1 ? ' (D-1)' : ' (historic snapshot)') : ''}
            </div>
          </div>
        </div>

        <div className="flex w-full flex-wrap items-center gap-1.5 sm:w-auto sm:justify-end sm:gap-2">
          <label className="sr-only" htmlFor="cc-asof">As of</label>
          <select id="cc-asof" value={asOf || ''} onChange={(e) => onAsOf(e.target.value)}
                  className="h-8 max-w-full rounded-md border border-line-strong bg-card px-2 font-hud text-[13px] font-medium tracking-[0.04em] text-content focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/50">
            {dates.map((d) => <option key={d} value={d}>{prettyDate(d)}{d === pulse?.latest ? ' · latest' : ''}</option>)}
          </select>
          {onPresent && (
            <NeonButton variant="secondary" size="sm" leftIcon={MonitorPlay} onClick={onPresent}
                        title="Presentation mode for the boardroom screen (F)">
              <span className="max-sm:sr-only">Present</span>
            </NeonButton>
          )}
          {canExport && onBoardPack && (
            <NeonButton variant="secondary" size="sm" leftIcon={FileSpreadsheet} onClick={onBoardPack} loading={packing}
                        title="One workbook: summary, yesterday, insights, actions, regions, divisions and your saved reports">
              <span className="max-sm:sr-only">Board pack</span>
            </NeonButton>
          )}
          {onAsk && (
            <NeonButton variant="secondary" size="sm" leftIcon={Sparkles} onClick={onAsk} title="Ask Command Center">
              Ask
            </NeonButton>
          )}
          {canManage && (
            <>
              <NeonButton variant="ghost" size="sm" leftIcon={ShieldCheck} onClick={onVerify} loading={verifying}
                          className="border-line-strong"
                          title="Re-derive the headline from the raw facts and compare with the snapshot">
                Verify
              </NeonButton>
              <NeonButton variant="primary" size="sm" leftIcon={RefreshCw} onClick={onRebuild} loading={rebuilding}
                          title="Rebuild this day's snapshot now (about 2 minutes)">
                Rebuild
              </NeonButton>
            </>
          )}
        </div>
      </div>

      {/* Status bar: live dot, last build, one chip per feed. */}
      <div className="mt-4 flex flex-wrap items-center gap-1.5 border-t border-content/10 pt-3">
        <Badge tone={feeds.length ? (healthy ? 'success' : 'warning') : 'neutral'} variant="outline" dot>
          {feeds.length ? (healthy ? 'Feeds live' : 'Feeds check') : 'Linking…'}
        </Badge>
        {lastBuild && (
          <Badge tone="cyan" title="Last successful snapshot build">
            Built <span className="hud-num normal-case tracking-normal">{prettyTime(lastBuild.finishedAt)}</span>
          </Badge>
        )}
        <span aria-hidden="true" className="mx-1 hidden h-4 w-px bg-line-strong sm:inline-block" />
        {feeds.map((f) => {
          const { Icon, tone } = FEED[f.status] || FEED.missing;
          return (
            <Badge key={f.name} tone={tone}
                   title={`${f.name}: ${f.status === 'ok' ? 'up to date' : f.status}${f.at ? ` · loaded ${prettyTime(f.at)}` : ''}${f.detail ? ` · ${f.detail}` : ''}`}>
              <Icon size={12} aria-hidden="true" />{f.name}
              <span className="hud-num font-medium normal-case tracking-normal opacity-90">{feedText(f)}</span>
            </Badge>
          );
        })}
      </div>
    </header>
  );
}

export default CcPulseBar;
