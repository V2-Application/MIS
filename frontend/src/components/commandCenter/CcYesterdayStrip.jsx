import React from 'react';
import { ArrowDownRight, ArrowUpRight, CalendarCheck2, Target, TrendingDown, TrendingUp } from 'lucide-react';
import { inr, pct, signedPct, prettyDate } from '../../lib/commandCenterFormat';
import Skeleton from '../hud/Skeleton';

/* The D-1 strip: yesterday against festival-aligned last year, the same weekday last week and the
   day's plan; the month's pace and where it lands at that pace; the top and bottom three.
   Presented as a row of compact HUD stat chips. */

const GOOD = 'text-success';
const BAD = 'text-danger';

function Chip({ label, value, good }) {
  if (value === null || value === undefined) {
    return (
      <span className="inline-flex items-center gap-1 rounded-full border border-line bg-subtle px-2.5 py-0.5 text-[11.5px] text-content-muted">
        <span className="font-hud font-semibold uppercase tracking-[0.06em]">{label}</span> <b className="font-semibold">n/a</b>
      </span>
    );
  }
  const cls = good ? 'border-success/30 bg-success/10 text-success' : 'border-danger/30 bg-danger/10 text-danger';
  const Arrow = good ? ArrowUpRight : ArrowDownRight;
  return (
    <span className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11.5px] ${cls}`}>
      <span className="font-hud font-semibold uppercase tracking-[0.06em] text-content-secondary">{label}</span>
      <Arrow size={12} aria-hidden="true" /><b className="hud-num font-semibold">{value}</b>
    </span>
  );
}

function Head({ icon: Icon, children }) {
  return (
    <div className="hud-label flex items-center gap-1.5 !text-[11px]">
      <Icon size={13} className="text-gold-ink" aria-hidden="true" /> {children}
    </div>
  );
}

function Rank({ title, rows, up }) {
  const Icon = up ? TrendingUp : TrendingDown;
  return (
    <div className="min-w-0">
      <div className={`mb-1 flex items-center gap-1 font-hud text-[11px] font-semibold uppercase tracking-[0.1em] ${up ? GOOD : BAD}`}>
        <Icon size={13} aria-hidden="true" />{title}
      </div>
      {rows.length ? rows.map((r) => (
        <div key={r.key} className="flex items-baseline justify-between gap-3 text-[12.5px] leading-6">
          <span className="truncate text-content-body" title={r.label}>{r.label}</span>
          <span className={`hud-num shrink-0 font-semibold ${r.growth >= 0 ? GOOD : BAD}`}>
            {signedPct(r.growth)}
          </span>
        </div>
      )) : <div className="text-[12px] text-content-muted">Not enough comparable sale</div>}
    </div>
  );
}

const CELL = 'min-w-0 rounded-md border border-line/80 bg-subtle/60 p-3';

function CcYesterdayStrip({ data, loading }) {
  if (loading || !data) {
    return (
      <div role="status" aria-busy="true" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-[1.1fr_1.3fr_1.2fr]">
        <span className="sr-only">Loading yesterday…</span>
        {[0, 1, 2].map((i) => (
          <div key={i} className="hud-panel space-y-2.5 p-3">
            <Skeleton w="45%" h={9} /><Skeleton w="65%" h={22} rounded="md" /><Skeleton w="85%" h={9} />
          </div>
        ))}
      </div>
    );
  }
  const { day, month } = data;
  const pacePct = month.monthPlanV ? Math.min(1, month.mtdV / month.monthPlanV) : null;
  const projPct = month.monthPlanV && month.projectedV ? Math.min(1, month.projectedV / month.monthPlanV) : null;
  const rankWord = data.rankLevel === 'REG' ? 'regions' : 'stores';

  return (
    <section aria-label="Yesterday" className="hud-panel p-3">
      <div className="grid gap-3 lg:grid-cols-[1.1fr_1.3fr_1.2fr]">
        <div className={CELL}>
          <Head icon={CalendarCheck2}>D-1 · {prettyDate(data.asOf)}</Head>
          <div className="hm-big hud-num mt-1 font-hud text-[28px] font-semibold leading-tight text-content">{inr(day.saleV, { digits: 2 })}</div>
          <div className="mt-2 flex flex-wrap gap-1.5">
            <Chip label="vs LYSP" value={signedPct(day.vsLysp)} good={day.vsLysp >= 0} />
            <Chip label="vs same weekday LW" value={day.vsLw === null ? null : signedPct(day.vsLw)} good={day.vsLw >= 0} />
            <Chip label="of day plan" value={day.vsPlan === null ? null : pct(day.vsPlan, 0)} good={day.vsPlan >= 1} />
          </div>
          <div className="hud-num mt-2 text-[12px] text-content-muted">{day.stores} stores traded · GM {pct(day.gmPct)}</div>
        </div>

        <div className={CELL}>
          <Head icon={Target}>Month pace</Head>
          <div className="mt-1 flex flex-wrap items-baseline gap-x-3">
            <span className="hm-big hud-num font-hud text-[22px] font-semibold text-content">{inr(month.mtdV)}</span>
            <span className="hud-num text-[12.5px] text-content-secondary">
              MTD{month.achievement !== null ? ` · ${pct(month.achievement)} of plan to date` : ''}
            </span>
          </div>
          {pacePct !== null && (
            <div className="mt-3" role="img"
                 aria-label={`MTD ${pct(pacePct, 0)} of month plan; projected ${projPct === null ? 'n/a' : pct(projPct, 0)}`}>
              <div className="relative h-1.5 rounded-full bg-brand/15">
                <div className="absolute inset-y-0 left-0 rounded-full bg-[#E31E25]" style={{ width: `${pacePct * 100}%` }} />
                {projPct !== null && (
                  <div className="absolute -top-1 h-4 w-[3px] rounded-sm bg-content"
                       style={{ left: `calc(${projPct * 100}% - 1px)` }} title="Projected month-end" />
                )}
              </div>
              <div className="hud-num mt-1 flex justify-between gap-2 text-[11px] text-content-muted">
                <span>MTD {pct(pacePct, 0)} of month plan</span><span>Month plan {inr(month.monthPlanV)}</span>
              </div>
            </div>
          )}
          <div className="hud-num mt-2 text-[12.5px] text-content-body">
            {month.projectedV ? (
              <>
                Projected month-end <b className="text-content">{inr(month.projectedV)}</b>
                {month.projectedBasis === 'plan' && month.projectedVsPlan !== null
                  ? <> · <b className={month.projectedVsPlan >= 1 ? GOOD : BAD}>{pct(month.projectedVsPlan, 0)}</b> of plan</>
                  : null}
                {month.projectedVsLysp !== null ? <> · {signedPct(month.projectedVsLysp - 1)} vs LYSP</> : null}
                <span className="text-content-muted"> · {month.daysLeft} day{month.daysLeft === 1 ? '' : 's'} left</span>
              </>
            ) : <span className="text-content-muted">No projection - no plan or LYSP for the rest of the month</span>}
          </div>
        </div>

        <div className={`${CELL} grid grid-cols-2 gap-3`}>
          <Rank title={`Top ${rankWord}`} rows={data.top || []} up />
          <Rank title={`Bottom ${rankWord}`} rows={data.bottom || []} />
          <div className="col-span-2 -mt-1 text-[11px] text-content-muted">Yesterday vs LYSP · tiny bases excluded</div>
        </div>
      </div>
    </section>
  );
}

export default CcYesterdayStrip;
