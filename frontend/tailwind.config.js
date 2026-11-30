/** @type {import('tailwindcss').Config} */

// Every colour is declared as space-separated RGB channels in index.css
// (`--c-brand: 99 102 241`) so Tailwind's slash-opacity modifier keeps working:
// `bg-brand/20` → rgb(99 102 241 / 0.2). Wrapping them here is what lets pages
// use `bg-card`, `text-muted`, `border-line` as ordinary utilities.
const token = (name) => `rgb(var(--c-${name}) / <alpha-value>)`;

export default {
  darkMode: 'class',
  content: ['./index.html', './src/**/*.{js,jsx}'],
  safelist: [
    // Rose color classes for Base 4 badge/row (dynamic class names not picked up by scanner)
    'text-rose-700', 'text-rose-600', 'bg-rose-600', 'bg-rose-100', 'bg-rose-50',
    'border-rose-600', 'border-rose-200', 'hover:bg-rose-50', 'hover:bg-rose-100',
    'hover:border-rose-400',
  ],
  theme: {
    extend: {
      colors: {
        // ── Semantic surfaces ────────────────────────────────────
        // base   = page canvas      subtle = recessed strip / table head
        // card   = elevated panel   raised = hover / active surface
        base:   token('bg-base'),
        subtle: token('bg-subtle'),
        card:   token('bg-card'),
        raised: token('bg-hover'),

        // ── Brand & accent ───────────────────────────────────────
        brand: {
          DEFAULT: token('brand'),
          hover:   token('brand-hover'),
          soft:    token('brand-soft'),
        },
        accent: token('accent'),
        // Command HUD neon accents (styles/hud-theme.css).
        neon: {
          cyan:   token('cyan'),
          violet: token('violet'),
        },

        // ── Status ───────────────────────────────────────────────
        success: token('success'),
        warning: token('warning'),
        danger:  token('danger'),

        // ── Content ──────────────────────────────────────────────
        content: {
          DEFAULT:   token('text-primary'),
          body:      token('text-body'),
          secondary: token('text-secondary'),
          muted:     token('text-muted'),
        },

        // ── Lines ────────────────────────────────────────────────
        line: {
          DEFAULT: token('border'),
          strong:  token('border-strong'),
        },

        // Kept so existing `primary-*` usages keep resolving, now pointed at
        // the indigo brand rather than the old blue.
        primary: {
          DEFAULT: token('brand'),
          50:  'rgb(238 242 255 / <alpha-value>)',
          100: 'rgb(224 231 255 / <alpha-value>)',
          600: token('brand'),
          700: token('brand'),
          800: token('brand'),
        },
      },

      borderRadius: {
        sm: 'var(--r-sm)',
        DEFAULT: 'var(--r-md)',
        md: 'var(--r-md)',
        lg: 'var(--r-lg)',
        xl: 'var(--r-xl)',
        '2xl': 'var(--r-2xl)',
      },

      boxShadow: {
        xs:   'var(--sh-xs)',
        sm:   'var(--sh-sm)',
        DEFAULT: 'var(--sh-md)',
        md:   'var(--sh-md)',
        lg:   'var(--sh-lg)',
        xl:   'var(--sh-xl)',
        ring: 'var(--sh-ring)',
        // Command HUD glow levels; flatten to plain shadows in Performance mode.
        'glow-1': 'var(--glow-1)',
        'glow-2': 'var(--glow-2)',
        'glow-3': 'var(--glow-3)',
        'glow-cyan': 'var(--glow-cyan)',
        'glow-violet': 'var(--glow-violet)',
      },

      zIndex: {
        dropdown: 'var(--z-dropdown)', overlay: 'var(--z-overlay)', modal: 'var(--z-modal)',
        palette: 'var(--z-palette)', toast: 'var(--z-toast)', tooltip: 'var(--z-tooltip)',
      },

      transitionDuration: {
        fast: 'var(--dur-fast)', base: 'var(--dur-base)', slow: 'var(--dur-slow)',
      },

      fontFamily: {
        // V2 Retail fashion type (styles/hud-theme.css): Jost ~ the V2 wordmark; Playfair = editorial.
        display: ['Jost', 'Inter Variable', 'ui-sans-serif', 'sans-serif'],
        hud: ['Jost', 'Inter Variable', 'ui-sans-serif', 'sans-serif'],
        serif: ['Playfair Display', 'Georgia', 'serif'],
        sans: ['Inter Variable', 'Inter var', 'Inter', 'ui-sans-serif', '-apple-system', 'BlinkMacSystemFont',
               'Segoe UI', 'Roboto', 'Helvetica Neue', 'Arial', 'sans-serif'],
        mono: ['ui-monospace', 'SFMono-Regular', 'JetBrains Mono', 'Menlo', 'Consolas', 'monospace'],
      },

      transitionTimingFunction: {
        premium: 'cubic-bezier(0.22, 1, 0.36, 1)',
        'out-expo': 'cubic-bezier(0.16, 1, 0.3, 1)',
        snap: 'cubic-bezier(0.34, 1.56, 0.64, 1)',
      },

      keyframes: {
        skeleton: { '100%': { transform: 'translateX(100%)' } },
        popIn: {
          from: { opacity: '0', transform: 'translateY(6px) scale(0.98)' },
          to:   { opacity: '1', transform: 'translateY(0) scale(1)' },
        },
      },
      animation: {
        skeleton: 'skeleton 1.4s infinite',
        'pop-in': 'popIn 0.16s cubic-bezier(0.22, 1, 0.36, 1) both',
      },
    },
  },
  plugins: [],
};
