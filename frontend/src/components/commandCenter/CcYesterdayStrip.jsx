import React from 'react';
import { ArrowDownRight, ArrowUpRight, CalendarCheck2, Target, TrendingDown, TrendingUp } from 'lucide-react';
import { inr, pct, signedPct, prettyDate } from '../../lib/commandCenterFormat';

/* The D-1 strip: yesterday against festival-aligned last year, the same weekday last week and the
   day's plan; the month's pace and where it lands at that pace; the top and bottom three. */

function Chip({ label, value, good }) {
  if (value === null || value === undefined) {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-slate-500/10 px-2.5 py-1 text-[12px] text-slate-500">
        {label} <b className="font-semibold">n/a</b>
      </span>
    );
  }
  const cls = good ? 'text-[#006300] dark:text-[#0ca30c] bg-[#0ca30c]/10' : 'text-[#b42318] dark:text-[#f2795f] bg-[#d03b3b]/10';
  const Arrow = good ? ArrowUpRight : ArrowDownRight;
  return (
    <span className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[12px] ${cls}`}>
      <span className="text-slate-600 dark:text-slate-300">{label}</span>
      <Arrow size={13} aria-hidden="true" /><b className="font-semibold">{value}</b>
    </span>
  );
}

function Rank({ title, rows, up }) {
  const Icon = up ? TrendingUp : TrendingDown;
  return (
    <div className="min-w-0">
      <div className="mb-1 flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
        <Icon size={13} aria-hidden="true" />{title}
      </div>
      {rows.length ? rows.map((r) => (
        <div key={r.key} className="flex items-baseline justify-between gap-3 text-[13px] leading-6">
          <span className="truncate text-slate-700 dark:text-slate-200" title={r.label}>{r.label}</span>
          <span className={`shrink-0 font-semibold ${r.growth >= 0 ? 'text-[#006300] dark:text-[#0ca30c]' : 'text-[#b42318] dark:text-[#f2795f]'}`}>
            {signedPct(r.growth)}
          </span>
        </div>
      )) : <div className="text-[12px] text-slate-400">Not enough comparable sale</div>}
    </div>
  );
}

function CcYesterdayStrip({ data, loading }) {
  if (loading || !data) {
    return <div className="h-[150px] rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 animate-pulse" />;
  }
  const { day, month } = data;
  const pacePct = month.monthPlanV ? Math.min(1, month.mtdV / month.monthPlanV) : null;
  const projPct = month.monthPlanV && month.projectedV ? Math.min(1, month.projectedV / month.monthPlanV) : null;
  const rankWord = data.rankLevel === 'REG' ? 'regions' : 'stores';

  return (
    <div className="grid gap-4 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4 shadow-sm lg:grid-cols-[1.1fr_1.3fr_1.2fr]">
      <div className="min-w-0">
        <div className="flex items-center gap-1.5 text-[12px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
          <CalendarCheck2 size={14} aria-hidden="true" /> Yesterday · {prettyDate(data.asOf)}
        </div>
        <div className="mt-1 text-[30px] font-semibold text-slate-900 dark:text-white">{inr(day.saleV, { digits: 2 })}</div>
        <div className="mt-2 flex flex-wrap gap-1.5">
          <Chip label="vs LYSP" value={signedPct(day.vsLysp)} good={day.vsLysp >= 0} />
          <Chip label="vs same weekday LW" value={day.vsLw === null ? null : signedPct(day.vsLw)} good={day.vsLw >= 0} />
          <Chip label="of day plan" value={day.vsPlan === null ? null : pct(day.vsPlan, 0)} good={day.vsPlan >= 1} />
        </div>
        <div className="mt-2 text-[12px] text-slate-500 dark:text-slate-400">{day.stores} stores traded · GM {pct(day.gmPct)}</div>
      </div>

      <div className="min-w-0 lg:border-l lg:border-slate-200 lg:dark:border-slate-700 lg:pl-4">
        <div className="flex items-center gap-1.5 text-[12px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
          <Target size={14} aria-hidden="true" /> Month pace
        </div>
        <div className="mt-1 flex flex-wrap items-baseline gap-x-3">
          <span className="text-[22px] font-semibold text-slate-900 dark:text-white">{inr(month.mtdV)}</span>
          <span className="text-[13px] text-slate-600 dark:text-slate-300">
            MTD{month.achievement !== null ? ` · ${pct(month.achievement)} of plan to date` : ''}
          </span>
        </div>
        {pacePct !== null && (
          <div className="mt-3" role="img"
               aria-label={`MTD ${pct(pacePct, 0)} of month plan; projected ${projPct === null ? 'n/a' : pct(projPct, 0)}`}>
            <div className="relative h-2.5 rounded-full bg-blue-100 dark:bg-blue-950">
              <div className="absolute inset-y-0 left-0 rounded-full bg-blue-600" style={{ width: `${pacePct * 100}%` }} />
              {projPct !== null && (
                <div className="absolute -top-1 h-[18px] w-[3px] rounded bg-slate-800 dark:bg-slate-100"
                     style={{ left: `calc(${projPct * 100}% - 1px)` }} title="Projected month-end" />
              )}
            </div>
            <div className="mt-1 flex justify-between text-[11px] text-slate-500 dark:text-slate-400">
              <span>MTD {pct(pacePct, 0)} of month plan</span><span>Month plan {inr(month.monthPlanV)}</span>
            </div>
          </div>
        )}
        <div className="mt-2 text-[13px] text-slate-700 dark:text-slate-200">
          {month.projectedV ? (
            <>
              Projected month-end <b>{inr(month.projectedV)}</b>
              {month.projectedBasis === 'plan' && month.projectedVsPlan !== null
                ? <> · <b className={month.projectedVsPlan >= 1 ? 'text-[#006300] dark:text-[#0ca30c]' : 'text-[#b42318] dark:text-[#f2795f]'}>{pct(month.projectedVsPlan, 0)}</b> of plan</>
                : null}
              {month.projectedVsLysp !== null ? <> · {signedPct(month.projectedVsLysp - 1)} vs LYSP</> : null}
              <span className="text-slate-500 dark:text-slate-400"> · {month.daysLeft} day{month.daysLeft === 1 ? '' : 's'} left</span>
            </>
          ) : <span className="text-slate-500">No projection - no plan or LYSP for the rest of the month</span>}
        </div>
      </div>

      <div className="grid min-w-0 grid-cols-2 gap-4 lg:border-l lg:border-slate-200 lg:dark:border-slate-700 lg:pl-4">
        <Rank title={`Top ${rankWord}`} rows={data.top || []} up />
        <Rank title={`Bottom ${rankWord}`} rows={data.bottom || []} />
        <div className="col-span-2 -mt-2 text-[11px] text-slate-400">Yesterday vs LYSP · tiny bases excluded</div>
      </div>
    </div>
  );
}

export default CcYesterdayStrip;
