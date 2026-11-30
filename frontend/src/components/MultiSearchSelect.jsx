import React, { useState, useRef, useEffect } from 'react';
import { ChevronDown, Search, X, Check } from 'lucide-react';

/**
 * MultiSearchSelect — multiselect dropdown with live search and checkboxes.
 *
 * Props:
 *  value       – string[] of selected values
 *  onChange    – (string[]) => void
 *  options     – string[] OR {value, label}[]
 *  placeholder – shown when nothing is selected
 *  disabled    – greys out and prevents interaction
 *  emptyLabel  – "All" option label (default "All")
 *  className   – extra classes on trigger button
 *  maxHeight   – max px height of options list (default 208)
 */
export default function MultiSearchSelect({
  value = [],
  onChange,
  options = [],
  placeholder = '— select —',
  disabled = false,
  emptyLabel = 'All',
  className = '',
  maxHeight = 208,
}) {
  const [open, setOpen]     = useState(false);
  const [search, setSearch] = useState('');
  const containerRef        = useRef(null);
  const inputRef            = useRef(null);

  useEffect(() => {
    const handler = (e) => {
      if (containerRef.current && !containerRef.current.contains(e.target)) {
        setOpen(false); setSearch('');
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, []);

  useEffect(() => { if (open) inputRef.current?.focus(); }, [open]);

  const normalised = options.map(o =>
    typeof o === 'object' && o !== null ? o : { value: String(o), label: String(o) }
  );

  const filtered = normalised.filter(o =>
    String(o.label).toLowerCase().includes(search.toLowerCase()) ||
    String(o.value).toLowerCase().includes(search.toLowerCase())
  );

  const toggle = (v) => {
    const next = value.includes(v) ? value.filter(x => x !== v) : [...value, v];
    onChange(next);
  };

  const selectAll   = () => onChange(normalised.map(o => o.value));
  const clearAll    = () => onChange([]);

  const displayLabel = value.length === 0
    ? <span className="text-slate-400">{placeholder}</span>
    : value.length === 1
      ? <span className="text-slate-800 truncate">{normalised.find(o => o.value === value[0])?.label ?? value[0]}</span>
      : <span className="text-slate-800">{value.length} selected</span>;

  return (
    <div ref={containerRef} className={`relative ${className}`}>
      {/* Trigger */}
      <button
        type="button"
        onClick={() => !disabled && setOpen(o => !o)}
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        className="w-full flex items-center justify-between border border-slate-200 rounded-lg px-2.5 py-1.5 text-xs bg-slate-50 text-left
                   focus:outline-none focus:ring-1 focus:ring-blue-500 hover:border-slate-300
                   disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
      >
        <span className="truncate flex-1 min-w-0">{displayLabel}</span>
        <div className="flex items-center gap-1 shrink-0 ml-1">
          {value.length > 0 && (
            <span className="bg-blue-100 text-blue-700 text-[9px] font-bold px-1.5 py-0.5 rounded-full leading-none">
              {value.length}
            </span>
          )}
          {value.length > 0 && (
            /* A <button> inside a <button> is invalid HTML and browsers disagree on
               how to handle the nested click target, so this is a span acting as a
               button instead — same behaviour, valid DOM, still keyboard-reachable. */
            <span
              role="button"
              tabIndex={0}
              aria-label="Clear selection"
              title="Clear selection"
              onClick={e => { e.stopPropagation(); clearAll(); }}
              onKeyDown={e => {
                if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); clearAll(); }
              }}
              className="text-slate-400 hover:text-slate-600 cursor-pointer rounded"
            >
              <X size={11} />
            </span>
          )}
          <ChevronDown size={13} className={`text-slate-400 transition-transform ${open ? 'rotate-180' : ''}`} />
        </div>
      </button>

      {/* Dropdown */}
      {open && (
        <div className="absolute z-50 mt-1 w-full min-w-[160px] bg-white border border-slate-200 rounded-lg shadow-lg overflow-hidden">
          {/* Search */}
          <div className="p-1.5 border-b border-slate-100">
            <div className="flex items-center gap-1.5 px-2 py-1 bg-slate-50 rounded border border-slate-200">
              <Search size={11} className="text-slate-400 shrink-0" />
              <input
                ref={inputRef}
                value={search}
                onChange={e => setSearch(e.target.value)}
                placeholder="Search…"
                className="flex-1 bg-transparent text-xs outline-none text-slate-700 placeholder-slate-400 min-w-0"
              />
              {search && (
                <button type="button" onClick={() => setSearch('')} aria-label="Clear search" title="Clear search" className="shrink-0">
                  <X size={10} className="text-slate-400 hover:text-slate-600" />
                </button>
              )}
            </div>
          </div>

          {/* All / Clear */}
          <div className="flex border-b border-slate-100">
            <button type="button" onClick={selectAll}
              className="flex-1 px-3 py-1 text-[10px] font-medium text-blue-600 hover:bg-blue-50 transition-colors">
              {emptyLabel}
            </button>
            <div className="w-px bg-slate-100" />
            <button type="button" onClick={clearAll}
              className="flex-1 px-3 py-1 text-[10px] font-medium text-slate-500 hover:bg-slate-50 transition-colors">
              Clear
            </button>
          </div>

          {/* Options */}
          <div className="overflow-y-auto" style={{ maxHeight }}>
            {filtered.length === 0 ? (
              <p className="px-3 py-2 text-xs text-slate-400 text-center">No results</p>
            ) : (
              filtered.map(opt => {
                const checked = value.includes(opt.value);
                return (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => toggle(opt.value)}
                    className={`w-full flex items-center gap-2 px-3 py-1 text-xs transition-colors hover:bg-blue-50
                      ${checked ? 'text-blue-700 bg-blue-50/60' : 'text-slate-700'}`}
                  >
                    <span className={`w-3.5 h-3.5 rounded border flex items-center justify-center shrink-0 transition-colors
                      ${checked ? 'bg-blue-600 border-blue-600' : 'border-slate-300 bg-white'}`}>
                      {checked && <Check size={9} className="text-white" strokeWidth={3} />}
                    </span>
                    <span className="truncate">{opt.label}</span>
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
}
