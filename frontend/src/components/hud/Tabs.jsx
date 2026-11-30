/* Tabs - WAI-ARIA tabs with a sliding V2-red underline (V2 Retail).

   Props:
   - tabs: [{ id, label, icon?, badge?, disabled? }]
   - value: active tab id (controlled; falls back to the first tab)   - onChange(id)
   - variant: 'underline' (default) | 'pill'
   - children: render fn (activeId) => node, OR one panel element per tab (in tab order).
     Omit children to render only the tablist.
   - label (aria-label for the tablist), className, panelClassName.
   Keys: Left/Right move + activate (wrapping), Home/End jump. Roving tabindex. */
import { Children, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { useMotionPrefs } from '../../lib/motionPrefs';
import { renderIcon } from './HudCard';

export default function Tabs({
  tabs = [], value, onChange, variant = 'underline', label, className = '', panelClassName = '', children,
}) {
  const base = useId();
  const { motionOK } = useMotionPrefs();
  const listRef = useRef(null);
  const btnRefs = useRef({});
  const [ind, setInd] = useState(null);
  const activeId = tabs.some(t => t.id === value) ? value : tabs[0]?.id;
  const activeIdx = tabs.findIndex(t => t.id === activeId);
  const pill = variant === 'pill';

  const measure = useCallback(() => {
    const el = btnRefs.current[activeId];
    if (el) setInd({ x: el.offsetLeft, w: el.offsetWidth });
  }, [activeId]);

  useLayoutEffect(measure, [measure, tabs.length]);
  useEffect(() => {
    if (typeof ResizeObserver === 'undefined' || !listRef.current) return undefined;
    const ro = new ResizeObserver(() => measure());
    ro.observe(listRef.current);
    return () => ro.disconnect();
  }, [measure]);

  const tabId = (id) => `${base}-tab-${id}`;
  const panelId = (id) => `${base}-panel-${id}`;

  let panel = null;
  if (typeof children === 'function') panel = children(activeId);
  else if (children != null) panel = Children.toArray(children)[activeIdx] ?? null;
  const hasPanel = panel != null;

  const onKeyDown = (e) => {
    const enabled = tabs.filter(t => !t.disabled);
    if (!enabled.length) return;
    const i = enabled.findIndex(t => t.id === activeId);
    let next;
    if (e.key === 'ArrowRight') next = enabled[(i + 1) % enabled.length];
    else if (e.key === 'ArrowLeft') next = enabled[(i - 1 + enabled.length) % enabled.length];
    else if (e.key === 'Home') next = enabled[0];
    else if (e.key === 'End') next = enabled[enabled.length - 1];
    if (!next) return;
    e.preventDefault();
    onChange?.(next.id);
    btnRefs.current[next.id]?.focus();
  };

  const slide = motionOK ? 'transition-[transform,width] duration-slow ease-premium' : '';

  return (
    <div className={className}>
      <div
        ref={listRef}
        role="tablist"
        aria-label={label}
        aria-orientation="horizontal"
        onKeyDown={onKeyDown}
        className={`relative flex items-stretch gap-1 overflow-x-auto ${pill ? 'rounded-lg border border-line bg-subtle p-1' : 'border-b border-line'}`}
      >
        {ind && (
          <span aria-hidden="true" className={`pointer-events-none absolute left-0 ${slide} ${pill ? 'top-1 bottom-1 rounded-md bg-card shadow-glow-1' : 'bottom-0 h-0.5'}`}
            style={{ width: ind.w, transform: `translateX(${ind.x}px)` }}>
            <span className={`absolute inset-x-0 bottom-0 h-0.5 rounded-full bg-brand ${pill ? 'mx-2' : ''}`} />
          </span>
        )}
        {tabs.map((t) => {
          const sel = t.id === activeId;
          return (
            <button
              key={t.id}
              ref={(n) => { btnRefs.current[t.id] = n; }}
              type="button"
              role="tab"
              id={tabId(t.id)}
              aria-selected={sel}
              aria-controls={hasPanel && sel ? panelId(t.id) : undefined}
              tabIndex={sel ? 0 : -1}
              disabled={t.disabled}
              onClick={() => onChange?.(t.id)}
              className={`relative z-[1] inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap px-3 font-hud text-[13px] font-medium uppercase tracking-[0.14em] transition-colors duration-fast focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/60 focus-visible:ring-inset disabled:cursor-not-allowed disabled:opacity-40 ${pill ? 'h-8 rounded-md' : 'h-10'} ${sel ? 'text-content' : 'text-content-muted hover:text-content-body'}`}
            >
              {renderIcon(t.icon, `h-4 w-4 ${sel ? 'text-brand' : ''}`)}
              <span>{t.label}</span>
              {t.badge != null && t.badge !== false && (
                <span className="ml-0.5 rounded-full bg-brand-soft px-1.5 py-0.5 text-[10px] leading-none text-brand hud-num">{t.badge}</span>
              )}
            </button>
          );
        })}
      </div>
      {hasPanel && (
        <div role="tabpanel" id={panelId(activeId)} aria-labelledby={tabId(activeId)} tabIndex={0}
          className={`pt-3 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand/40 rounded-sm ${panelClassName}`}>
          {panel}
        </div>
      )}
    </div>
  );
}
