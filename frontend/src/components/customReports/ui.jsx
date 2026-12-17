/* Custom Report Builder - shared styles, the check list and the operators (mirror of app/custom_report/model.py OPS). */
import React from 'react';
import { AlertTriangle, CheckCircle2, Info, XCircle } from 'lucide-react';

export const inp = 'w-full px-2 py-1 text-[12px] rounded border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800 dark:text-slate-100';
export const lbl = 'block text-[10px] font-semibold uppercase tracking-wide text-gray-500 dark:text-slate-400 mb-0.5';
export const btn = 'inline-flex items-center gap-1 px-2.5 py-1 text-[12px] font-semibold rounded border border-gray-300 dark:border-slate-600 hover:bg-gray-100 dark:hover:bg-slate-800 dark:text-slate-200 disabled:opacity-40';
export const primary = 'inline-flex items-center gap-1 px-3 py-1 text-[12px] font-semibold rounded bg-red-600 text-white hover:bg-red-700 disabled:opacity-40';

export const STEPS = [
  ['basics', 'Basics', 'Name and output'],
  ['base', 'Base dataset', 'One report row per row of it'],
  ['joins', 'Joins & keys', 'Related datasets and their key mapping'],
  ['columns', 'Columns', 'Pick, rename and order'],
  ['filters', 'Filters', 'Which rows'],
  ['validate', 'Validate & preview', 'Every check, 100-row preview'],
  ['publish', 'Publish', 'View or daily table'],
];

// op: [label, families (null = any), values: 0 | 1 | 2 | 'many']
export const OPS = {
  EQ: ['equals', null, 1], NE: ['not equal to', null, 1], IN: ['is one of', null, 'many'], NOT_IN: ['is not one of', null, 'many'],
  GT: ['>', ['NUMBER', 'DATE', 'TIMESTAMP'], 1], GE: ['>=', ['NUMBER', 'DATE', 'TIMESTAMP'], 1],
  LT: ['<', ['NUMBER', 'DATE', 'TIMESTAMP'], 1], LE: ['<=', ['NUMBER', 'DATE', 'TIMESTAMP'], 1],
  BETWEEN: ['between', ['NUMBER', 'DATE', 'TIMESTAMP'], 2],
  CONTAINS: ['contains', ['TEXT'], 1], STARTS_WITH: ['starts with', ['TEXT'], 1],
  IS_EMPTY: ['is empty', null, 0], NOT_EMPTY: ['is not empty', null, 0],
  TODAY: ['is today', ['DATE', 'TIMESTAMP'], 0], YESTERDAY: ['is yesterday', ['DATE', 'TIMESTAMP'], 0],
  LAST_N_DAYS: ['in the last N days', ['DATE', 'TIMESTAMP'], 1], THIS_MONTH: ['in this month', ['DATE', 'TIMESTAMP'], 0],
};
export const opsFor = (fam) => Object.entries(OPS).filter(([, [, f]]) => !f || f.includes(fam));

const SEV = {
  ERROR: ['bg-red-50 border-red-200 text-red-800', XCircle, 'Error'],
  WARNING: ['bg-amber-50 border-amber-200 text-amber-900', AlertTriangle, 'Warning'],
  INFO: ['bg-emerald-50 border-emerald-200 text-emerald-800', CheckCircle2, 'OK'],
};

export function IssueList({ issues, onGo, compact = false }) {
  if (!issues?.length) return null;
  const order = { ERROR: 0, WARNING: 1, INFO: 2 };
  return (
    <div className="space-y-1">
      {[...issues].sort((a, b) => order[a.severity] - order[b.severity]).map((i, n) => {
        const [cls, Icon, word] = SEV[i.severity] || SEV.INFO;
        return (
          <div key={`${i.code}-${n}`} className={`flex gap-2 rounded border px-2 py-1 text-[11px] ${cls}`}>
            <Icon className="w-3.5 h-3.5 shrink-0 mt-px" />
            <div className="min-w-0 flex-1">
              <span className="font-semibold">{word}: </span>{i.message}
              {i.fix && !compact && <div className="text-[10px] opacity-80 mt-0.5"><Info className="w-3 h-3 inline -mt-0.5" /> {i.fix}</div>}
              {i.queryId && !compact && <div className="text-[9px] opacity-60 font-mono">query {i.queryId}</div>}
            </div>
            {onGo && i.step && !['validate', 'publish'].includes(i.step) && (
              <button type="button" onClick={() => onGo(i.step)} className="shrink-0 text-[10px] underline">go to step</button>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function FamilyTag({ fam }) {
  return <span className="text-[9px] text-gray-400 font-normal">{fam}</span>;
}
