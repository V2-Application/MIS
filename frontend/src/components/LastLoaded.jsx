import React from 'react';
import { Clock } from 'lucide-react';

/* ============================================================================
   LastLoaded — "Last loaded <when> · <file> · <user> · <rows>"
   ----------------------------------------------------------------------------
   The uploader panels could not answer "when was this table last loaded?", and
   no per-row column can be made to answer it either: the plain reference tables
   (Month Calendar, Bin Capacity, Density, every *_STK snapshot) have no
   UPDATED_AT column, and the entire weekly TRF family has none anywhere in
   Bronze or Silver. AKS_OPS.PROMOTE_LOG does have the answer for every write to
   Silver — upload, "Sync from Snowflake" or import alike — so the panels read it
   from there. See db/aksOpsLog.js lastLoads().

   TIMEZONE: `at` arrives as a UTC ISO string precisely so that formatting can
   happen HERE, in the viewer's own timezone. The log stores wall-clock time in
   the Snowflake session zone (America/Los_Angeles on this account — a 15:44 IST
   load is written as 03:12), so anything that renders the stored string raw is
   half a day wrong. Never format a value taken straight from that column.

   Absent info is stated, not faked: a table the app has never loaded says so,
   rather than showing a blank where a date belongs.
   ========================================================================== */

// useLastLoad() is in useLastLoad.js: a hook exported beside this component made every
// save of this file reload the whole app. Consumers import it from there.

/** UTC ISO -> "19 Aug 2026, 3:42 pm" in the viewer's timezone. */
function formatLoadedAt(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso);
  return d.toLocaleString(undefined, {
    day: '2-digit', month: 'short', year: 'numeric',
    hour: 'numeric', minute: '2-digit',
  });
}

/**
 * @param {object|null} info    { at, file, via, rows, by } — or null/undefined for "never"
 * @param {boolean} loading     hide entirely while the one page-level fetch is in flight
 * @param {boolean} known       false when this variant has no upload log at all (SQL Server),
 *                              in which case nothing is claimed either way
 * @param {string} className    colour/size overrides for the surface it sits on
 */
export default function LastLoaded({ info, loading = false, known = true, className = '' }) {
  // Nothing is rendered until the answer is known, so the line never flickers
  // from "not uploaded" to a real date.
  if (!known || loading) return null;

  const when = formatLoadedAt(info && info.at);
  if (!when) {
    return (
      <p className={`text-[11px] flex items-center gap-1 mt-0.5 ${className || 'text-slate-400'}`}>
        <Clock size={10} className="shrink-0" />
        No load recorded yet
      </p>
    );
  }

  // The file name is only present for a file upload; a Sync or an import names
  // what triggered it instead, so the line is never left without a "how".
  const parts = [
    info.file || info.via || null,
    info.by || null,
    info.rows == null ? null : `${Number(info.rows).toLocaleString()} rows`,
  ].filter(Boolean);

  return (
    <p className={`text-[11px] flex items-center gap-1 mt-0.5 ${className || 'text-slate-500'}`}
       title={`Last successful load: ${when}${parts.length ? ` — ${parts.join(' · ')}` : ''}`}>
      <Clock size={10} className="shrink-0" />
      <span className="truncate">
        Last loaded {when}
        {parts.length > 0 && <span className="opacity-80"> · {parts.join(' · ')}</span>}
      </span>
    </p>
  );
}
