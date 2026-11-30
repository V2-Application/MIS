import React, { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { useMotionPrefs } from '../../lib/motionPrefs';

/* V2 Retail modal dialog: white panel, hairline border, soft deep shadow, portalled to <body>.
 * Accessible (role=dialog, aria-modal, labelled/described, focus trap, Escape, focus
 * return, body scroll lock). Stays mounted during its exit transition. */

const SIZES = {
  sm: 'w-full max-w-sm',
  md: 'w-full max-w-lg',
  lg: 'w-full max-w-2xl',
  xl: 'w-full max-w-4xl',
  full: 'w-[calc(100vw-2rem)] h-[calc(100vh-2rem)]',
};
const DURATION = 200;
const FOCUSABLE = 'a[href], area[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), '
  + 'select:not([disabled]), textarea:not([disabled]), iframe, [tabindex]:not([tabindex="-1"]), [contenteditable="true"]';

function focusables(root) {
  if (!root) return [];
  return Array.from(root.querySelectorAll(FOCUSABLE))
    .filter(el => !el.hasAttribute('disabled') && el.getAttribute('aria-hidden') !== 'true' && el.getClientRects().length > 0);
}

/**
 * @param {object}   props
 * @param {boolean}  props.open                 Whether the dialog is shown.
 * @param {() => void} props.onClose            Called on Escape, backdrop click or the close button.
 * @param {React.ReactNode} [props.title]       Dialog title (display font).
 * @param {React.ReactNode} [props.description] Short text under the title (aria-describedby).
 * @param {'sm'|'md'|'lg'|'xl'|'full'} [props.size='md']
 * @param {React.ReactNode} [props.footer]      Footer content, usually action buttons.
 * @param {React.RefObject<HTMLElement>} [props.initialFocusRef] Element to focus on open.
 * @param {boolean}  [props.closeOnBackdrop=true] Close when the dimmed backdrop is clicked.
 * @param {React.ReactNode} [props.children]    Body content.
 */
export default function GlassModal({
  open, onClose, title, description, size = 'md', footer, initialFocusRef, closeOnBackdrop = true, children,
}) {
  const { motionOK } = useMotionPrefs();
  const [mounted, setMounted] = useState(open);
  const [visible, setVisible] = useState(false);
  const panelRef = useRef(null);
  const returnFocusRef = useRef(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const titleId = useId();
  const descId = useId();

  // Mount → next frame show (enter); hide → wait for the transition → unmount (exit).
  useEffect(() => {
    if (open) {
      setMounted(true);
      if (!motionOK) { setVisible(true); return undefined; }
      let r2;
      const r1 = requestAnimationFrame(() => { r2 = requestAnimationFrame(() => setVisible(true)); });
      return () => { cancelAnimationFrame(r1); if (r2) cancelAnimationFrame(r2); };
    }
    setVisible(false);
    if (!motionOK) { setMounted(false); return undefined; }
    const t = setTimeout(() => setMounted(false), DURATION);
    return () => clearTimeout(t);
  }, [open, motionOK]);

  // While open: remember + restore focus, lock body scroll, initial focus.
  useEffect(() => {
    if (!open) return undefined;
    returnFocusRef.current = document.activeElement;
    const prevOverflow = document.body.style.overflow;
    const prevPad = document.body.style.paddingRight;
    const gap = window.innerWidth - document.documentElement.clientWidth;
    document.body.style.overflow = 'hidden';
    if (gap > 0) document.body.style.paddingRight = `${gap}px`;
    const raf = requestAnimationFrame(() => {
      const target = initialFocusRef?.current || focusables(panelRef.current)[0] || panelRef.current;
      target?.focus?.({ preventScroll: true });
    });
    return () => {
      cancelAnimationFrame(raf);
      document.body.style.overflow = prevOverflow;
      document.body.style.paddingRight = prevPad;
      const el = returnFocusRef.current;
      if (el && typeof el.focus === 'function' && document.contains(el)) el.focus({ preventScroll: true });
    };
  }, [open, initialFocusRef]);

  // Escape closes; Tab / Shift+Tab cycle inside the panel.
  useEffect(() => {
    if (!open) return undefined;
    const onKey = e => {
      if (e.key === 'Escape') { e.stopPropagation(); onCloseRef.current?.(); return; }
      if (e.key !== 'Tab') return;
      const panel = panelRef.current;
      if (!panel) return;
      const items = focusables(panel);
      if (items.length === 0) { e.preventDefault(); panel.focus(); return; }
      const first = items[0];
      const last = items[items.length - 1];
      const cur = document.activeElement;
      if (e.shiftKey && (cur === first || !panel.contains(cur))) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && (cur === last || !panel.contains(cur))) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [open]);

  if (!mounted || typeof document === 'undefined') return null;

  const trans = motionOK
    ? `opacity ${DURATION}ms var(--ease-out-expo), transform ${DURATION}ms var(--ease-out-expo)`
    : 'none';
  const isFull = size === 'full';

  return createPortal(
    <div className="app-overlay fixed inset-0 flex items-center justify-center p-4"
         style={{ zIndex: 'var(--z-modal)' }}>
      <div aria-hidden="true"
           className="absolute inset-0 bg-[rgb(22_18_16/0.42)] backdrop-blur-[3px] dark:bg-black/60"
           style={{ opacity: visible ? 1 : 0, transition: motionOK ? `opacity ${DURATION}ms var(--ease-out-expo)` : 'none' }}
           onMouseDown={closeOnBackdrop ? () => onCloseRef.current?.() : undefined} />
      <div ref={panelRef} role="dialog" aria-modal="true" tabIndex={-1}
           aria-labelledby={title ? titleId : undefined}
           aria-describedby={description ? descId : undefined}
           className={`hud-modal relative flex flex-col rounded-xl border border-line bg-card shadow-glow-3 outline-none text-content-body ${SIZES[size] || SIZES.md} ${isFull ? '' : 'max-h-[calc(100vh-2rem)]'}`}
           style={{ opacity: visible ? 1 : 0, transform: visible ? 'scale(1)' : 'scale(0.96)', transition: trans }}>
        <div className="flex items-start gap-3 px-6 pt-5 pb-3">
          <div className="min-w-0 flex-1">
            {title && (
              <h2 id={titleId} className="font-display text-[13px] font-semibold uppercase tracking-[0.2em] text-content">
                {title}
              </h2>
            )}
            {description && (
              <p id={descId} className="mt-1 text-[12.5px] text-content-secondary">{description}</p>
            )}
          </div>
          <button type="button" onClick={() => onCloseRef.current?.()} aria-label="Close dialog"
                  className="-mr-1 -mt-0.5 shrink-0 rounded-full p-1.5 text-content-muted transition-colors hover:text-content hover:bg-raised focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/60">
            <X size={16} aria-hidden="true" />
          </button>
        </div>
        <hr className="hud-divider mx-6" />
        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4 text-[13px]">{children}</div>
        {footer && (
          <>
            <div className="h-px bg-line" aria-hidden="true" />
            <div className="flex flex-wrap items-center justify-end gap-2 rounded-b-xl bg-subtle px-6 py-3">{footer}</div>
          </>
        )}
      </div>
    </div>,
    document.body,
  );
}
