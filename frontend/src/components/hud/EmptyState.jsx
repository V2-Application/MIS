import React, { isValidElement } from 'react';
import { ShoppingBag } from 'lucide-react';

/* Empty-result panel (V2 Retail): a quiet dashed hairline frame, a blush bag icon, Jost caps title. */

/**
 * @param {object} props
 * @param {React.ElementType|React.ReactNode} [props.icon=ShoppingBag] A lucide component or any node.
 * @param {React.ReactNode} [props.title='No data']
 * @param {React.ReactNode} [props.message] Supporting text.
 * @param {React.ReactNode} [props.action]  Button(s) / link(s).
 * @param {boolean} [props.compact=false]   Tighter padding and smaller icon, for cards/tables.
 * @param {string}  [props.className]
 */
export default function EmptyState({ icon = ShoppingBag, title = 'No data', message, action, compact = false, className = '' }) {
  const iconSize = compact ? 18 : 26;
  let iconNode = null;
  const isComponent = !isValidElement(icon)
    && (typeof icon === 'function' || (typeof icon === 'object' && icon !== null && '$$typeof' in icon));
  if (!isComponent) iconNode = icon || null;
  else {
    const Icon = icon;
    iconNode = <Icon size={iconSize} strokeWidth={1.6} aria-hidden="true" />;
  }

  return (
    <div className={`relative flex flex-col items-center justify-center text-center rounded-xl border border-dashed border-line-strong bg-card/60 ${compact ? 'gap-1.5 px-4 py-5' : 'gap-2.5 px-6 py-10'} ${className}`}>
      {iconNode && (
        <span className={`flex items-center justify-center rounded-full border border-brand/20 bg-brand-soft text-brand ${compact ? 'h-9 w-9' : 'h-14 w-14'}`}
              aria-hidden="true">
          {iconNode}
        </span>
      )}
      {title && (
        <p className={`font-display font-semibold uppercase tracking-[0.2em] text-content ${compact ? 'text-[11px]' : 'text-[13px]'}`}>{title}</p>
      )}
      {message && (
        <p className={`max-w-md text-content-secondary ${compact ? 'text-[11.5px]' : 'text-[12.5px]'}`}>{message}</p>
      )}
      {action && <div className={`flex flex-wrap items-center justify-center gap-2 ${compact ? 'mt-1' : 'mt-2'}`}>{action}</div>}
    </div>
  );
}
