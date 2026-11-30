import React, { useState } from 'react';
import { Trash2, AlertTriangle } from 'lucide-react';
import toast from 'react-hot-toast';

/**
 * "Truncate" — the toolbar twin of a master page's Delete-All, sitting beside Export Data.
 *
 * ONE definition, used by every master page, because this control is destructive and the
 * six copies it replaces would have drifted: a page whose confirm step was accidentally
 * dropped in a later edit would wipe a table on a single click.
 *
 * Renders NOTHING when `onDelete` is falsy. Every master page passes `A.del`, which the
 * api layer leaves undefined for a table whose module has no delete route — so the button
 * appears only where it actually works, instead of 404-ing at click time.
 *
 * Two-step by design: the first click arms it and shows the row count that is about to go.
 *
 * @param onDelete  () => Promise  — the delete request. Usually `A.del`.
 * @param total     rows currently in the table, shown in the confirmation.
 * @param label     what is being emptied, e.g. 'store master'. Used in the toast.
 * @param onDone    called after a successful delete, to refresh the grid.
 * @param note      optional extra sentence for the tooltip (e.g. the Snowflake wording).
 */
export default function TruncateButton({ onDelete, total, label = 'records', onDone, note }) {
  const [armed, setArmed]   = useState(false);
  const [busy, setBusy]     = useState(false);

  if (!onDelete) return null;

  const fmt = n => (n == null ? '—' : Number(n).toLocaleString('en-IN'));

  const run = async () => {
    setBusy(true);
    try {
      const res = await onDelete();
      const n = res?.data?.deleted;
      toast.success(n != null ? `Deleted ${fmt(n)} ${label} rows` : `All ${label} records deleted`);
      onDone?.();
    } catch (err) {
      toast.error(err?.response?.data?.error || 'Truncate failed');
    } finally {
      setBusy(false);
      setArmed(false);
    }
  };

  if (!armed) {
    return (
      <button
        onClick={() => setArmed(true)}
        title={`Delete every row of ${label}${note ? ` — ${note}` : ''}. This is the whole table, not just the rows currently filtered.`}
        className="flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded border border-red-200 text-red-600 hover:bg-red-50 transition"
      >
        <Trash2 size={11} /> Truncate
      </button>
    );
  }

  return (
    <span className="flex items-center gap-1.5 px-2 py-0.5 bg-red-50 border border-red-300 rounded">
      <AlertTriangle size={11} className="text-red-600 shrink-0" />
      <span className="text-[11px] text-red-700 font-medium">Delete all {fmt(total)} rows?</span>
      <button onClick={run} disabled={busy}
        className="px-2 py-0.5 text-[10px] font-semibold bg-red-600 text-white rounded hover:bg-red-700 disabled:opacity-50">
        {busy ? 'Deleting…' : 'Yes, Delete'}
      </button>
      <button onClick={() => setArmed(false)}
        className="px-2 py-0.5 text-[10px] font-medium border border-gray-300 text-gray-600 rounded hover:bg-gray-100">
        Cancel
      </button>
    </span>
  );
}
