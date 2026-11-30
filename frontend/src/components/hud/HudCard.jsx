/* HudCard - the panel wrapper (V2 Retail: white card, hairline border, soft shadow on hover).

   Props:
   - title (node), subtitle (node), icon (lucide component or element), actions (node)
   - variant: 'panel' (default, gradient panel) | 'glass' (translucent + blur)
   - cut (bool): angular cut corners (.hud-cut)      - brackets (bool): corner brackets (.hud-brackets)
   - glow: 0 | 1 | 2 | 3 | 'cyan' | 'violet'           - padding: 'none' | 'sm' | 'md' (default)
   - as: element/component to render (default 'section')
   - className, children, plus any other prop is passed to the root element. */
import { forwardRef, isValidElement, createElement, useId } from 'react';

const GLOW = { 1: 'hud-glow-1', 2: 'hud-glow-2', 3: 'hud-glow-3', cyan: 'hud-glow-cyan', violet: 'hud-glow-violet' };
const PAD = { none: '', sm: 'p-3', md: 'p-4' };
const HEAD_PAD = { none: 'px-4 pt-3', sm: '', md: '' };

export function renderIcon(icon, className) {
  if (!icon) return null;
  if (isValidElement(icon)) return icon;
  return createElement(icon, { className, 'aria-hidden': true });
}

const HudCard = forwardRef(function HudCard({
  title, subtitle, icon, actions,
  variant = 'panel', cut = false, brackets = false, glow = 0, padding = 'md',
  as: Tag = 'section', className = '', children, ...rest
}, ref) {
  const titleId = useId();
  const hasHeader = title || subtitle || icon || actions;
  const cls = [
    variant === 'glass' ? 'hud-glass rounded-lg' : 'hud-panel',
    cut && 'hud-cut', brackets && 'hud-brackets', GLOW[glow] || '',
    PAD[padding] ?? PAD.md, 'text-content-body', className,
  ].filter(Boolean).join(' ');

  return (
    <Tag ref={ref} className={cls} aria-labelledby={title && Tag === 'section' ? titleId : undefined} {...rest}>
      {hasHeader && (
        <div className={HEAD_PAD[padding] || ''}>
          <div className="flex items-start gap-2.5">
            {icon && (
              <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-brand-soft text-brand">
                {renderIcon(icon, 'h-4 w-4')}
              </span>
            )}
            <div className="min-w-0 flex-1">
              {title && <h3 id={titleId} className="hud-title truncate leading-7">{title}</h3>}
              {subtitle && <p className="text-xs text-content-muted truncate">{subtitle}</p>}
            </div>
            {actions && <div className="flex shrink-0 items-center gap-1.5">{actions}</div>}
          </div>
          <hr className="hud-divider mt-2.5 mb-3" />
        </div>
      )}
      {children}
    </Tag>
  );
});

export default HudCard;
