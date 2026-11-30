import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangle, CheckCircle2, ChevronRight, Loader2, ShieldAlert } from 'lucide-react';
import { getSfMisRangeHealth } from '../services/api';

/* ============================================================================
   MisRangeHealth — "is the range you are reporting on actually loaded?"
   ----------------------------------------------------------------------------
   This strip belongs ABOVE THE NUMBERS, on the report pages, not on the monitor
   page. Every MIS window (TD, MTD, YTD, LAST_6MONTH) is a SUM over a date range
   of the two day-wise facts, so a day that was loaded for ONE STORE contributes
   that one store and the report prints the result in the same typeface as a
   whole one. Measured when this was written: of 512 sale days stored, 479 held
   exactly one store, and a YTD therefore read as a fraction of itself with
   nothing on screen to say so.

   A monitor page alone would not have fixed that, because nobody opens a
   monitor while reading a report. So the check runs where the wrong number is
   READ.

   WHAT IT COSTS: nothing per keystroke. ml-engine TTL-caches /range-health per
   exact range, so however often the dates change, a range already asked about
   this cycle is answered from memory.

   FAILURE IS SILENT, DELIBERATELY. If the check itself cannot run, the strip
   renders nothing rather than an error: a red bar that means "the checker is
   down" trains people to ignore red bars that mean "your number is wrong".
   ========================================================================== */

const TONE = {
  // Half or more of the range unsound. This is not a caveat on the number, it
  // is a different number, so it gets the loudest treatment the page has.
  error: {
    box: 'bg-rose-50 border-rose-300 text-rose-900 dark:bg-rose-950/60 dark:border-rose-800 dark:text-rose-200',
    chip: 'bg-rose-600 text-white',
    Icon: ShieldAlert,
  },
  warn: {
    box: 'bg-amber-50 border-amber-300 text-amber-900 dark:bg-amber-950/60 dark:border-amber-800 dark:text-amber-200',
    chip: 'bg-amber-500 text-white',
    Icon: AlertTriangle,
  },
  ok: {
    box: 'bg-emerald-50 border-emerald-200 text-emerald-800 dark:bg-emerald-950/50 dark:border-emerald-800 dark:text-emerald-200',
    chip: 'bg-emerald-600 text-white',
    Icon: CheckCircle2,
  },
};

const pretty = (d) => (d ? String(d).split('-').reverse().join('-') : '');

/**
 * @param {string} from  YYYY-MM-DD — the range the page is about to report on
 * @param {string} to    YYYY-MM-DD
 * @param {boolean} showWhenOk  print a green "all loaded" line too. Off by
 *        default: a strip that is always present is furniture, and furniture is
 *        not read. On the monitor's own page it is on, because there the state
 *        of the data IS the subject.
 */
export default function MisRangeHealth({ from, to, showWhenOk = false, className = '' }) {
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!from || !to || from > to) { setData(null); return undefined; }
    let dead = false;
    setBusy(true);
    getSfMisRangeHealth(from, to)
      .then(r => { if (!dead) setData(r.data); })
      .catch(() => { if (!dead) setData(null); })   // silent — see the header
      .finally(() => { if (!dead) setBusy(false); });
    return () => { dead = true; };
  }, [from, to]);

  if (busy && !data) {
    return (
      <div className={`flex items-center gap-2 text-[11px] text-gray-400 dark:text-slate-500 ${className}`}>
        <Loader2 className="w-3 h-3 animate-spin" /> checking how much of this range is loaded…
      </div>
    );
  }
  if (!data) return null;
  if (data.level === 'ok' && !showWhenOk) return null;

  const tone = TONE[data.level] || TONE.warn;
  const { Icon } = tone;
  const worstSale = (data.worst?.sale || []);
  const worstStock = (data.worst?.stock || []);
  const hasDetail = worstSale.length > 0 || worstStock.length > 0;

  return (
    <div className={`rounded-lg border px-3 py-2 ${tone.box} ${className}`}>
      <div className="flex items-start gap-2">
        <Icon className="w-4 h-4 mt-0.5 shrink-0" />
        <div className="min-w-0 flex-1">
          <div className="text-[12px] leading-snug font-medium">{data.headline}</div>

          {hasDetail && (
            <button
              type="button"
              onClick={() => setOpen(o => !o)}
              className="mt-1 inline-flex items-center gap-1 text-[11px] font-semibold underline underline-offset-2 opacity-90 hover:opacity-100">
              <ChevronRight className={`w-3 h-3 transition-transform ${open ? 'rotate-90' : ''}`} />
              {open ? 'hide the worst days' : 'which days?'}
            </button>
          )}

          {open && hasDetail && (
            <div className="mt-2 grid gap-3 sm:grid-cols-2">
              {[['Sale', worstSale], ['Stock', worstStock]].map(([label, rows]) => (
                rows.length ? (
                  <div key={label}>
                    <div className="text-[10px] font-bold uppercase tracking-wide opacity-70">{label}</div>
                    <ul className="mt-1 space-y-0.5">
                      {rows.map(d => (
                        <li key={d.dt} className="text-[11px] font-mono flex items-baseline gap-2">
                          <span className="w-[74px] shrink-0">{pretty(d.dt)}</span>
                          {/* The reason, from the server, not a re-derivation here: the page and
                              the monitor must never explain the same day differently. */}
                          <span className="opacity-80 font-sans">{d.why}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null
              ))}
            </div>
          )}

          <div className="mt-1.5 text-[11px] opacity-80">
            <Link to="/sf-mis-monitor" className="font-semibold underline underline-offset-2">
              Open the MIS Monitor
            </Link>{' '}
            to see the full picture and load what is missing.
          </div>
        </div>

        <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full shrink-0 ${tone.chip}`}>
          {data.level === 'ok' ? 'LOADED' : data.level === 'error' ? 'MOSTLY UNLOADED' : 'PARTLY LOADED'}
        </span>
      </div>
    </div>
  );
}
