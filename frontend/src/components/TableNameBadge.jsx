import React from 'react';
import { Database } from 'lucide-react';

/**
 * Small badge that shows the actual DemandForecasting DB table name
 * backing the current page. Rendered next to a page's <h1> title.
 *
 * Usage: <TableNameBadge table="ST_MASTER" />
 */
export default function TableNameBadge({ table, className = '' }) {
  if (!table) return null;
  return (
    <span
      title={`DemandForecasting table: ${table}`}
      className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-slate-200 bg-slate-50 text-slate-600 text-[10px] font-mono font-semibold leading-none dark:border-white/[0.08] dark:bg-white/[0.04] dark:text-slate-300 ${className}`}
    >
      <Database size={10} className="text-slate-400 shrink-0" />
      {table}
    </span>
  );
}
