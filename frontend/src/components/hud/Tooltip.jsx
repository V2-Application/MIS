/* Tooltip - accessible tooltip rendered in a portal (V2 Retail: charcoal bubble with ivory type;
   inverted to an ivory bubble with charcoal type in Evening).

   Props:
   - content (node): tooltip text; nothing renders when empty
   - placement: 'top' (default) | 'bottom' | 'left' | 'right' (flips if it would leave the viewport)
   - delay (ms, default 300): open delay; closing is immediate
   - disabled (bool), className (extra classes for the bubble)
   - children: exactly ONE element (cloned; gets aria-describedby + hover/focus handlers).
   Shows on hover and keyboard focus; hides on mouseleave, blur and Escape. */
import { Children, cloneElement, isValidElement, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useMotionPrefs } from '../../lib/motionPrefs';
import { cssRect, viewH, viewW } from '../../lib/uiZoom';

const GAP = 8;
const MARGIN = 8;
const OPPOSITE = { top: 'bottom', bottom: 'top', left: 'right', right: 'left' };

function compute(place, t, b) {
  switch (place) {
    case 'bottom': return { top: t.bottom + GAP, left: t.left + t.width / 2 - b.width / 2 };
    case 'left': return { top: t.top + t.height / 2 - b.height / 2, left: t.left - b.width - GAP };
    case 'right': return { top: t.top + t.height / 2 - b.height / 2, left: t.right + GAP };
    default: return { top: t.top - b.height - GAP, left: t.left + t.width / 2 - b.width / 2 };
  }
}
function fits(p, b, vw, vh) {
  return p.top >= MARGIN && p.left >= MARGIN && p.top + b.height <= vh - MARGIN && p.left + b.width <= vw - MARGIN;
}

export default function Tooltip({ content, placement = 'top', delay = 300, disabled = false, className = '', children }) {
  const id = useId();
  const { motionOK } = useMotionPrefs();
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState(null);
  const triggerRef = useRef(null);
  const bubbleRef = useRef(null);
  const timer = useRef(0);

  const show = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setOpen(true), delay);
  }, [delay]);
  const hide = useCallback(() => {
    clearTimeout(timer.current);
    setOpen(false);
    setPos(null);
  }, []);

  useEffect(() => () => clearTimeout(timer.current), []);

  // Escape closes from anywhere while open.
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => { if (e.key === 'Escape') hide(); };
    window.addEventListener('keydown', onKey);
    window.addEventListener('scroll', hide, true);
    return () => { window.removeEventListener('keydown', onKey); window.removeEventListener('scroll', hide, true); };
  }, [open, hide]);

  // Measure before paint: pick a side that fits, then clamp into the viewport.
  useLayoutEffect(() => {
    if (!open || !triggerRef.current || !bubbleRef.current) return;
    const t = cssRect(triggerRef.current);
    const b = cssRect(bubbleRef.current);
    const vw = viewW(); const vh = viewH();
    let p = compute(placement, t, b);
    if (!fits(p, b, vw, vh)) {
      const alt = compute(OPPOSITE[placement] || 'bottom', t, b);
      if (fits(alt, b, vw, vh)) p = alt;
    }
    p.left = Math.max(MARGIN, Math.min(p.left, vw - b.width - MARGIN));
    p.top = Math.max(MARGIN, Math.min(p.top, vh - b.height - MARGIN));
    setPos(p);
  }, [open, placement, content]);

  const child = Children.only(children);
  if (!isValidElement(child)) return child;
  if (disabled || content == null || content === '') return child;

  const chain = (name, fn) => (e) => { child.props[name]?.(e); fn(e); };
  const setRef = (node) => {
    triggerRef.current = node;
    const { ref } = child;
    if (typeof ref === 'function') ref(node);
    else if (ref && typeof ref === 'object') ref.current = node;
  };

  const trigger = cloneElement(child, {
    ref: setRef,
    'aria-describedby': [child.props['aria-describedby'], open ? id : null].filter(Boolean).join(' ') || undefined,
    onMouseEnter: chain('onMouseEnter', show),
    onMouseLeave: chain('onMouseLeave', hide),
    onFocus: chain('onFocus', show),
    onBlur: chain('onBlur', hide),
  });

  return (
    <>
      {trigger}
      {open && typeof document !== 'undefined' && createPortal(
        <div
          ref={bubbleRef}
          id={id}
          role="tooltip"
          className={`hud-tip pointer-events-none fixed max-w-xs rounded-md bg-[#1E1C1B] px-2.5 py-1.5 text-xs leading-snug text-[#F6F2EC] shadow-glow-2 dark:bg-[#F6F2EC] dark:text-[#161616] ${pos ? (motionOK ? 'animate-pop-in' : '') : 'invisible'} ${className}`}
          style={{ top: pos ? pos.top : 0, left: pos ? pos.left : 0, zIndex: 'var(--z-tooltip)' }}
        >
          {content}
        </div>,
        document.body,
      )}
    </>
  );
}
