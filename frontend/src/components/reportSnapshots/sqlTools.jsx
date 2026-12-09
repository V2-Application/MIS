/* SQL editor with syntax colouring, and a line diff, for Report Snapshots.
   No editor library: a transparent <textarea> over a coloured <pre> with the same font and padding,
   scrolled together. Keeps the app light (no CodeMirror / Monaco bundle). */
import React, { useMemo, useRef } from 'react';

const KEYWORDS = new Set(`SELECT FROM WHERE AND OR NOT AS ON JOIN LEFT RIGHT INNER OUTER FULL CROSS GROUP BY ORDER
HAVING UNION ALL DISTINCT CASE WHEN THEN ELSE END WITH IN IS NULL LIKE ILIKE BETWEEN EXISTS LIMIT OFFSET QUALIFY OVER
PARTITION ROWS RANGE ASC DESC NULLS FIRST LAST CAST TRY_CAST INTERVAL LATERAL FLATTEN PIVOT UNPIVOT USING TRUE FALSE
CREATE OR REPLACE VIEW SECURE COPY GRANTS INTERSECT EXCEPT MINUS TOP`.split(/\s+/));
const DANGER = new Set('DROP DELETE UPDATE INSERT MERGE TRUNCATE GRANT REVOKE ALTER CALL EXECUTE UNDROP COMMIT ROLLBACK PUT REMOVE'.split(' '));

const TOKEN = /(--[^\n]*|\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:[^'\\]|\\.|'')*'?|"(?:[^"]|"")*"?|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_$]*\b)/g;

function esc(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function highlightSql(sql) {
  let out = '';
  let last = 0;
  for (const m of sql.matchAll(TOKEN)) {
    out += esc(sql.slice(last, m.index));
    const t = m[0];
    let cls = '';
    if (t.startsWith('--') || t.startsWith('//') || t.startsWith('/*')) cls = 'text-gray-400 italic';
    else if (t.startsWith("'")) cls = 'text-emerald-600 dark:text-emerald-400';
    else if (t.startsWith('"')) cls = 'text-amber-700 dark:text-amber-300';
    else if (/^\d/.test(t)) cls = 'text-purple-600 dark:text-purple-300';
    else if (DANGER.has(t.toUpperCase())) cls = 'text-white bg-red-600 rounded-sm';
    else if (KEYWORDS.has(t.toUpperCase())) cls = 'text-blue-700 dark:text-sky-300 font-semibold';
    out += cls ? `<span class="${cls}">${esc(t)}</span>` : esc(t);
    last = m.index + t.length;
  }
  return out + esc(sql.slice(last)) + '\n';
}

const BOX = 'font-mono text-[12px] leading-[18px] p-2 whitespace-pre-wrap break-words';

export function SqlEditor({ value, onChange, readOnly = false, rows = 16 }) {
  const pre = useRef(null);
  const html = useMemo(() => highlightSql(value || ''), [value]);
  const h = rows * 18 + 16;
  return (
    <div className="relative rounded border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-900" style={{ height: h }}>
      <pre ref={pre} aria-hidden className={`${BOX} absolute inset-0 m-0 overflow-hidden text-gray-800 dark:text-slate-100 pointer-events-none`}
           dangerouslySetInnerHTML={{ __html: html }} />
      <textarea value={value || ''} readOnly={readOnly} spellCheck={false}
                onChange={e => onChange?.(e.target.value)}
                onScroll={e => { if (pre.current) { pre.current.scrollTop = e.target.scrollTop; pre.current.scrollLeft = e.target.scrollLeft; } }}
                onKeyDown={e => {
                  if (e.key === 'Tab' && !readOnly) {
                    e.preventDefault();
                    const t = e.target; const s = t.selectionStart;
                    const v = t.value.slice(0, s) + '  ' + t.value.slice(t.selectionEnd);
                    onChange?.(v);
                    requestAnimationFrame(() => { t.selectionStart = t.selectionEnd = s + 2; });
                  }
                }}
                className={`${BOX} absolute inset-0 w-full h-full resize-none bg-transparent text-transparent caret-gray-900 dark:caret-white outline-none overflow-auto`} />
    </div>
  );
}

/** Line diff (LCS). Returns [{type: 'same'|'add'|'del', text}] from a (old) to b (new). */
export function lineDiff(a, b) {
  const A = String(a || '').replace(/\r/g, '').split('\n');
  const B = String(b || '').replace(/\r/g, '').split('\n');
  if (A.length * B.length > 4_000_000) {
    return [...A.map(text => ({ type: 'del', text })), ...B.map(text => ({ type: 'add', text }))];
  }
  const n = A.length, m = B.length;
  const L = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
    L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  }
  const out = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) { out.push({ type: 'same', text: A[i] }); i++; j++; }
    else if (L[i + 1][j] >= L[i][j + 1]) out.push({ type: 'del', text: A[i++] });
    else out.push({ type: 'add', text: B[j++] });
  }
  while (i < n) out.push({ type: 'del', text: A[i++] });
  while (j < m) out.push({ type: 'add', text: B[j++] });
  return out;
}

export function DiffView({ oldText, newText, oldLabel, newLabel }) {
  const d = useMemo(() => lineDiff(oldText, newText), [oldText, newText]);
  const adds = d.filter(x => x.type === 'add').length;
  const dels = d.filter(x => x.type === 'del').length;
  return (
    <div className="rounded border border-gray-300 dark:border-slate-600">
      <div className="flex gap-3 px-2 py-1 text-[11px] bg-gray-50 dark:bg-slate-800 border-b border-gray-200 dark:border-slate-700">
        <span className="text-red-600">− {oldLabel} ({dels})</span>
        <span className="text-emerald-600">+ {newLabel} ({adds})</span>
        {!adds && !dels && <span className="text-gray-500">no difference</span>}
      </div>
      <pre className="m-0 max-h-[360px] overflow-auto font-mono text-[11px] leading-[16px]">
        {d.map((x, k) => (
          <div key={k} className={x.type === 'add' ? 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-800 dark:text-emerald-200'
            : x.type === 'del' ? 'bg-red-50 dark:bg-red-950/50 text-red-800 dark:text-red-200' : 'text-gray-600 dark:text-slate-400'}>
            <span className="inline-block w-4 text-center select-none">{x.type === 'add' ? '+' : x.type === 'del' ? '−' : ' '}</span>{x.text || ' '}
          </div>
        ))}
      </pre>
    </div>
  );
}
