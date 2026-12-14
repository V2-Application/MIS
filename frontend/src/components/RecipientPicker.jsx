import React, { useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';

/* Email recipients as chips (14-Dec-2026, Dump Scheduler To / CC). Pick any app user that has an
 * email (GET /dump-scheduler/mail-users), or type an address and press Enter / comma.
 * value / onChange use the stored form: "a@x.com, b@y.com". */

const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;
const split = v => String(v || '').split(/[,;\s]+/).map(s => s.trim()).filter(Boolean);

export default function RecipientPicker({ id, value, onChange, users = [], placeholder = 'Type a name or email…' }) {
  const list = useMemo(() => split(value), [value]);
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const [hi, setHi] = useState(0);
  const inputRef = useRef(null);
  const byEmail = useMemo(() => new Map(users.map(u => [String(u.email).toLowerCase(), u])), [users]);

  const has = e => list.some(x => x.toLowerCase() === e.toLowerCase());
  const set = next => onChange(next.join(', '));
  const add = e => { const v = e.trim(); if (v && EMAIL_RE.test(v) && !has(v)) set([...list, v]); setQ(''); setHi(0); };
  const remove = e => set(list.filter(x => x.toLowerCase() !== e.toLowerCase()));

  const matches = useMemo(() => {
    const t = q.trim().toLowerCase();
    return users.filter(u => !has(u.email) && (!t || [u.full_name, u.username, u.email].some(s => String(s || '').toLowerCase().includes(t))))
      .slice(0, 8);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, users, list]);

  const onKey = e => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); setHi(h => Math.min(h + 1, matches.length - 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setHi(h => Math.max(h - 1, 0)); }
    else if (e.key === 'Enter' || e.key === ',' || e.key === ';') {
      if (open && matches[hi] && !EMAIL_RE.test(q.trim())) { e.preventDefault(); add(matches[hi].email); }
      else if (q.trim()) { e.preventDefault(); add(q); }
    } else if (e.key === 'Backspace' && !q && list.length) remove(list[list.length - 1]);
    else if (e.key === 'Escape') setOpen(false);
  };
  const bad = q.trim() && /[@.]/.test(q) && !EMAIL_RE.test(q.trim()) && !matches.length;

  return (
    <div className="relative">
      <div onClick={() => inputRef.current?.focus()}
           className="flex min-h-[34px] flex-wrap items-center gap-1 rounded border border-gray-300 bg-white px-1.5 py-1 focus-within:border-sky-500 focus-within:ring-1 focus-within:ring-sky-500">
        {list.map(e => {
          const u = byEmail.get(e.toLowerCase());
          return (
            <span key={e} title={e} className="inline-flex items-center gap-1 rounded-full bg-sky-50 px-2 py-0.5 text-[11px] text-sky-900 ring-1 ring-sky-200">
              {u ? (u.full_name || u.username) : e}
              <button type="button" aria-label={`Remove ${e}`} onClick={() => remove(e)} className="text-sky-700 hover:text-rose-600">
                <X className="h-3 w-3" />
              </button>
            </span>
          );
        })}
        <input id={id} ref={inputRef} value={q} placeholder={list.length ? '' : placeholder} autoComplete="off"
               onChange={e => { setQ(e.target.value); setOpen(true); setHi(0); }}
               onFocus={() => setOpen(true)} onBlur={() => { setOpen(false); if (EMAIL_RE.test(q.trim())) add(q); }}
               onKeyDown={onKey}
               className="min-w-[160px] flex-1 border-0 bg-transparent p-0.5 text-[12px] outline-none focus:ring-0" />
      </div>
      {bad && <p className="mt-0.5 text-[11px] text-rose-600">Not a full email address yet</p>}
      {open && matches.length > 0 && (
        <ul onMouseDown={e => e.preventDefault()}
            className="absolute z-50 mt-1 max-h-56 w-full overflow-y-auto rounded border border-gray-200 bg-white py-1 shadow-lg">
          {matches.map((u, i) => (
            <li key={u.email}>
              <button type="button" onMouseEnter={() => setHi(i)} onClick={() => add(u.email)}
                      className={`flex w-full items-baseline gap-2 px-2 py-1 text-left text-[12px] ${i === hi ? 'bg-sky-50' : ''}`}>
                <span className="font-medium text-gray-900">{u.full_name || u.username}</span>
                <span className="truncate text-[11px] text-gray-500">{u.email}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
