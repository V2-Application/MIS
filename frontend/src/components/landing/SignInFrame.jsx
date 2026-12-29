/* Shared pieces of the sign-in form (redesigned 29-Dec-2026): the view header, the error line, the
   field shell, a spinner and the class strings for inputs / buttons / links (styles in signin.css).
   Every view (sign in, forgot password, change password - and later an OTP step) uses the same
   pieces, so a new step only supplies its own form body. */
import { ArrowLeft } from 'lucide-react';

export const INPUT = 'si-input';
export const PRIMARY = 'si-primary';
export const LINK = 'si-link';
export const ICON_BTN = 'absolute right-[6px] top-1/2 -translate-y-1/2 rounded p-[12px] text-content-muted transition '
  + 'hover:text-content focus:outline-none focus-visible:ring-2 focus-visible:ring-brand';

export function CardHeader({ title, onBack, children }) {
  return (
    <div className="mb-[34px]">
      {onBack && (
        <button type="button" onClick={onBack} className={`${LINK} mb-[18px] inline-flex items-center gap-2`}>
          <ArrowLeft size={17} aria-hidden="true" /> Back to sign in
        </button>
      )}
      <h1 className="si-title">{title}</h1>
      {children && <p className="si-lead">{children}</p>}
    </div>
  );
}

export function ErrorNote({ children }) {
  return (
    <div role="alert" className="mb-[22px] rounded-[6px] bg-brand-soft px-[16px] py-[12px] text-[15px] font-medium text-danger">
      {children}
    </div>
  );
}

export function Field({ id, label, icon: Icon, children }) {
  return (
    <div className="si-field">
      <label htmlFor={id} className="si-label">{label}</label>
      <div className="relative">
        {children}
        <Icon size={18} aria-hidden="true" className="si-field-icon" />
      </div>
    </div>
  );
}

/* Thin ring spinner for buttons in a loading state. */
export function Spinner() {
  return <span className="si-spinner" aria-hidden="true" />;
}
