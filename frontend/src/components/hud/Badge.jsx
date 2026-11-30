/* Badge - small status / label pill (V2 Retail: refined pills, Jost caps).

   Badge props:
   - tone: 'neutral' (default) | 'brand' | 'cyan' | 'violet' | 'success' | 'warning' | 'danger'
   - variant: 'soft' (default) | 'solid' | 'outline'
   - size: 'sm' | 'md' (default)
   - dot (bool): leading status dot; pulses only when motion is allowed
   - className, children, other <span> props.

   RankBadge props (named export):
   - rank (number): 1/2/3 → gold/silver/bronze coin medal; others → numbered neutral chip
   - size: 'sm' | 'md' (default); className; label (accessible name, default "Rank N"). */
import { useMotionPrefs } from '../../lib/motionPrefs';

// Full class strings so Tailwind's scanner keeps them.
const SOFT = {
  neutral: 'bg-subtle text-content-secondary border-line',
  brand: 'bg-brand/10 text-brand border-brand/25',
  cyan: 'bg-neon-cyan/10 text-gold-ink border-neon-cyan/35',
  violet: 'bg-neon-violet/10 text-neon-violet border-neon-violet/30',
  success: 'bg-success/10 text-success border-success/30',
  warning: 'bg-warning/10 text-warning border-warning/30',
  danger: 'bg-danger/10 text-danger border-danger/30',
};
// Solid ink chosen per contrast (all >= 4.5:1): white where the fill is deep enough, black /
// charcoal ink on the lighter gold, amber and blush fills and on the lifted Evening fills.
const SOLID = {
  neutral: 'bg-content-secondary text-card border-transparent',
  brand: 'bg-brand text-white dark:text-[#161616] border-transparent',
  cyan: 'bg-neon-cyan text-black border-transparent',
  violet: 'bg-neon-violet text-black border-transparent',
  success: 'bg-success text-white dark:text-[#161616] border-transparent',
  warning: 'bg-warning text-black border-transparent',
  danger: 'bg-danger text-white dark:text-[#161616] border-transparent',
};
const OUTLINE = {
  neutral: 'bg-transparent text-content-secondary border-line-strong',
  brand: 'bg-transparent text-brand border-brand/60',
  cyan: 'bg-transparent text-gold-ink border-neon-cyan/60',
  violet: 'bg-transparent text-neon-violet border-neon-violet/60',
  success: 'bg-transparent text-success border-success/60',
  warning: 'bg-transparent text-warning border-warning/60',
  danger: 'bg-transparent text-danger border-danger/60',
};
const DOT = {
  neutral: 'bg-content-muted', brand: 'bg-brand', cyan: 'bg-neon-cyan', violet: 'bg-neon-violet',
  success: 'bg-success', warning: 'bg-warning', danger: 'bg-danger',
};
const SIZE = { sm: 'h-5 px-2 text-[10px] gap-1', md: 'h-6 px-2.5 text-[11px] gap-1.5' };

export default function Badge({
  tone = 'neutral', variant = 'soft', size = 'md', dot = false, className = '', children, ...rest
}) {
  const { motionOK } = useMotionPrefs();
  const map = variant === 'solid' ? SOLID : variant === 'outline' ? OUTLINE : SOFT;
  const dotCls = variant === 'solid' ? 'bg-current' : (DOT[tone] || DOT.neutral);
  return (
    <span
      className={`inline-flex items-center whitespace-nowrap rounded-full border font-hud font-medium uppercase leading-none tracking-[0.1em] ${map[tone] || map.neutral} ${SIZE[size] || SIZE.md} ${className}`}
      {...rest}
    >
      {dot && <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotCls} ${motionOK ? 'hud-pulse' : ''}`} />}
      {children}
    </span>
  );
}

// Medal palettes: [light stop, dark stop, edge, text]. Fixed metal colours read in both themes.
const MEDAL = {
  1: ['#FDE68A', '#D97706', '#92400E', '#451A03'],
  2: ['#F1F5F9', '#94A3B8', '#475569', '#0F172A'],
  3: ['#FDBA74', '#B45309', '#7C2D12', '#431407'],
};

export function RankBadge({ rank, size = 'md', label, className = '' }) {
  const n = Number(rank);
  const name = label || `Rank ${n}`;
  const px = size === 'sm' ? 22 : 28;
  const medal = MEDAL[n];
  if (!medal) {
    return (
      <span
        role="img" aria-label={name}
        className={`inline-flex items-center justify-center rounded-full border border-line-strong bg-card font-hud font-semibold text-content-secondary hud-num ${size === 'sm' ? 'h-[22px] min-w-[22px] text-[11px]' : 'h-7 min-w-[28px] text-xs'} px-1 ${className}`}
      >
        {n}
      </span>
    );
  }
  const [hi, lo, edge, ink] = medal;
  const gid = `hud-medal-${n}`;
  // A minted coin: soft metal gradient, a fine inner hairline ring, a V2-red ribbon on top.
  return (
    <svg role="img" aria-label={name} width={px} height={px * 1.15} viewBox="0 0 28 32"
      className={`inline-block shrink-0 ${className}`}>
      <title>{name}</title>
      <defs>
        <linearGradient id={gid} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor={hi} />
          <stop offset="1" stopColor={lo} />
        </linearGradient>
      </defs>
      <path d="M8.5 0h4.5l1 5.5-3 1.5zM19.5 0H15l-1 5.5 3 1.5z" fill="#E31E25" />
      <circle cx="14" cy="18.5" r="12.5" fill={`url(#${gid})`} stroke={edge} strokeOpacity="0.7" strokeWidth="1" />
      <circle cx="14" cy="18.5" r="9.75" fill="none" stroke="#fff" strokeOpacity="0.55" strokeWidth="0.75" />
      <text x="14" y="22.6" textAnchor="middle" fontSize="11.5" fontWeight="600" fill={ink}
        style={{ fontFamily: 'var(--font-hud)' }}>{n}</text>
    </svg>
  );
}
