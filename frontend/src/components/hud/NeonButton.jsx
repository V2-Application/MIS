/* NeonButton - V2 Retail button (name kept from the Command HUD).

   Props:
   - variant: 'primary' (solid V2 red, deeper red + lift on hover) | 'secondary' (charcoal outline)
              | 'ghost' | 'danger'
   - size: 'sm' | 'md' (default) | 'lg'
   - loading (bool): shows a spinner, sets aria-busy and disables the button
   - leftIcon / rightIcon: lucide component or element
   - className, type (default 'button'), ref and every other <button> prop are forwarded. */
import { forwardRef } from 'react';
import { Loader2 } from 'lucide-react';
import { useMotionPrefs } from '../../lib/motionPrefs';
import { renderIcon } from './HudCard';

const BASE = 'relative inline-flex select-none items-center justify-center gap-2 whitespace-nowrap font-hud font-medium '
  + 'uppercase tracking-[0.12em] rounded-md border transition-[background-color,border-color,color,box-shadow,transform] '
  + 'duration-base ease-premium focus:outline-none focus-visible:ring-2 focus-visible:ring-neon-cyan '
  + 'focus-visible:ring-offset-2 focus-visible:ring-offset-card disabled:cursor-not-allowed disabled:opacity-50 '
  + 'disabled:shadow-none';

// V2 Retail: primary = solid V2 red (fixed stops, white label AA in both themes), secondary =
// charcoal outline that fills on hover, ghost = quiet text, danger = deep red.
const VARIANT = {
  primary: 'border-transparent bg-[#E31E25] text-white shadow-sm '
    + 'enabled:hover:bg-[#C4161D] enabled:hover:shadow-glow-1',
  secondary: 'border-content/80 bg-transparent text-content '
    + 'enabled:hover:bg-content enabled:hover:text-card enabled:hover:border-content',
  ghost: 'border-transparent bg-transparent text-content-secondary enabled:hover:bg-raised enabled:hover:text-content',
  danger: 'border-transparent bg-[#B3141B] text-white shadow-sm enabled:hover:bg-[#96060D] enabled:hover:shadow-glow-1',
};

const SIZE = {
  sm: 'h-8 px-3 text-xs',
  md: 'h-9 px-4 text-sm',
  lg: 'h-11 px-6 text-base',
};
const ICON = { sm: 'h-3.5 w-3.5', md: 'h-4 w-4', lg: 'h-5 w-5' };

const NeonButton = forwardRef(function NeonButton({
  variant = 'primary', size = 'md', loading = false, leftIcon, rightIcon,
  disabled, className = '', type = 'button', children, ...rest
}, ref) {
  const { motionOK } = useMotionPrefs();
  const ic = ICON[size] || ICON.md;
  const cls = [BASE, VARIANT[variant] || VARIANT.primary, SIZE[size] || SIZE.md,
    motionOK ? 'enabled:hover:-translate-y-px enabled:active:translate-y-0' : '', className].join(' ');

  return (
    <button
      ref={ref}
      type={type}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={cls}
      {...rest}
    >
      {loading
        ? <Loader2 className={`${ic} hud-spin`} aria-hidden="true" />
        : renderIcon(leftIcon, ic)}
      {children}
      {!loading && renderIcon(rightIcon, ic)}
    </button>
  );
});

export default NeonButton;
