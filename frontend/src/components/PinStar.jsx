import React from 'react';
import { Star } from 'lucide-react';
import { usePins } from '../lib/pins';

/** ☆/★ toggle for one page. Hidden until its row is hovered (Tailwind
 *  `group/row`), always shown once pinned. Never triggers the row's link. */
export default function PinStar({ path, size = 11, onPinned, className = '' }) {
  const { isPinned, toggle } = usePins();
  const on = isPinned(path);
  return (
    <button type="button" title={on ? 'Unpin' : 'Pin to My pages'}
      onMouseDown={e => e.preventDefault()}
      onClick={e => { e.preventDefault(); e.stopPropagation(); const now = toggle(path); if (now) onPinned?.(e); }}
      className={`pin-star shrink-0 rounded p-0.5 transition ${on ? 'text-amber-400 opacity-100' : 'text-gray-300 opacity-0 group-hover/row:opacity-100 hover:text-amber-400'} ${className}`}>
      <Star size={size} fill={on ? 'currentColor' : 'none'} />
    </button>
  );
}
