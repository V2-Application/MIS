/* Shared pieces of the sign-in card (fashion landing, 30-Nov-2026): the view header (Jost caps
   kicker + Playfair italic title + optional back button), the error line, the underline field
   shell, a spinner and the class strings for inputs / buttons / links.
   Every view of the card (sign in, forgot password, change password - and later an OTP step)
   uses the same pieces, so a new step only supplies its own form body. */
import { ArrowLeft } from 'lucide-react';

/* Underline input: a hairline that turns into a 2 px V2-red line on focus (.si-focusline,
   a later sibling, driven by `peer-focus`). Left padding leaves room for the field icon. */
export const INPUT = 'peer block w-full h-11 rounded-none border-0 border-b border-line-strong bg-transparent '
  + 'pl-7 pr-2 text-[15px] text-content placeholder:text-content-muted/80 transition-colors '
  + 'focus:outline-none focus:ring-0 focus:border-transparent hover:border-content-muted';

export const PRIMARY = 'si-primary group relative inline-flex w-full h-12 items-center justify-center gap-2.5 overflow-hidden '
  + 'rounded-md bg-brand font-hud text-[13px] font-semibold uppercase tracking-[0.22em] text-white shadow-glow-1 '
  + 'transition enabled:hover:bg-brand-hover enabled:hover:shadow-glow-2 enabled:active:scale-[0.99] '
  + 'focus:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-2 '
  + 'focus-visible:ring-offset-card disabled:cursor-not-allowed disabled:opacity-75';

export const LINK = 'rounded-sm font-hud text-[12px] font-medium uppercase tracking-[0.16em] text-neon-cyan '
  + 'underline decoration-transparent underline-offset-4 transition hover:decoration-current '
  + 'focus:outline-none focus-visible:ring-2 focus-visible:ring-neon-cyan';

export const ICON_BTN = 'absolute right-0 top-1/2 -translate-y-1/2 rounded p-1.5 text-content-muted transition '
  + 'hover:text-content focus:outline-none focus-visible:ring-2 focus-visible:ring-brand';

export function CardHeader({ kicker, title, onBack, children }) {
  return (
    <div className="mb-7">
      <div className="flex items-center gap-2">
        {onBack && (
          <button type="button" onClick={onBack} aria-label="Back to sign in"
            className="-ml-1.5 rounded p-1.5 text-content-muted transition hover:text-brand focus:outline-none focus-visible:ring-2 focus-visible:ring-brand">
            <ArrowLeft size={16} />
          </button>
        )}
        <p className="flex items-center gap-3 font-hud text-[11px] font-semibold uppercase tracking-[0.34em] text-content-secondary">
          <span className="h-px w-6 bg-brand" aria-hidden="true" />
          {kicker}
        </p>
      </div>
      <h1 className="mt-3 font-serif text-[2rem] font-normal italic leading-tight tracking-normal text-content">{title}</h1>
      {children && <p className="mt-2 text-sm leading-relaxed text-content-secondary">{children}</p>}
    </div>
  );
}

export function ErrorNote({ children }) {
  return (
    <div role="alert" className="mb-5 border-l-2 border-brand bg-brand-soft/70 px-3 py-2.5 text-[13px] font-medium text-danger">
      {children}
    </div>
  );
}

export function Field({ id, label, icon: Icon, children }) {
  return (
    <div>
      <label htmlFor={id} className="block font-hud text-[11px] font-semibold uppercase tracking-[0.2em] text-content-secondary">
        {label}
      </label>
      <div className="relative">
        <Icon size={15} aria-hidden="true" className="pointer-events-none absolute left-0 top-1/2 -translate-y-1/2 text-content-muted" />
        {children}
        <span className="si-focusline" aria-hidden="true" />
      </div>
    </div>
  );
}

/* Thin ring spinner for buttons in a loading state. */
export function Spinner() {
  return <span className="si-spinner" aria-hidden="true" />;
}
