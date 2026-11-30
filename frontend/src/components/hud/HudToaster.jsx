import React from 'react';
import toast, { Toaster } from 'react-hot-toast';
import { CheckCircle2, XCircle, Info, Loader2 } from 'lucide-react';

/* V2 Retail toasts: white card, hairline border, a slim accent bar per type, Jost caps titles.
 * Colours come straight from the theme tokens on :root, so one config serves light
 * and dark. Mount <HudToaster /> once (replaces the bare <Toaster> in App.jsx) and
 * use `hudToast.*` (or plain `toast.*` - both get the HUD look). */

const accent = token => `2px solid rgb(var(${token}))`;

const BASE_STYLE = {
  background: 'rgb(var(--c-bg-card))',
  color: 'rgb(var(--c-text-primary))',
  border: '1px solid rgb(var(--c-border))',
  borderLeft: accent('--c-brand'),
  borderRadius: 'var(--r-lg)',
  boxShadow: 'var(--glow-2)',
  fontFamily: 'var(--font-ui)',
  fontSize: '12.5px',
  lineHeight: 1.4,
  padding: '10px 14px',
  maxWidth: 380,
};

const TOAST_OPTIONS = {
  duration: 4000,
  style: BASE_STYLE,
  success: {
    style: { ...BASE_STYLE, borderLeft: accent('--c-success') },
    iconTheme: { primary: 'rgb(var(--c-success))', secondary: 'rgb(var(--c-bg-card))' },
  },
  error: {
    style: { ...BASE_STYLE, borderLeft: accent('--c-danger') },
    iconTheme: { primary: 'rgb(var(--c-danger))', secondary: 'rgb(var(--c-bg-card))' },
  },
  loading: {
    style: { ...BASE_STYLE, borderLeft: accent('--c-cyan') },
    iconTheme: { primary: 'rgb(var(--c-cyan))', secondary: 'rgb(var(--c-border))' },
  },
};

const CONTAINER_STYLE = { zIndex: 'var(--z-toast)' };

/**
 * The app-wide toast host, styled as HUD toasts. Position top-right, 4 s default duration.
 * @param {object} [props] Any extra <Toaster> props (merged over the HUD defaults).
 */
export default function HudToaster(props) {
  return (
    <Toaster position="top-right" toastOptions={TOAST_OPTIONS} containerStyle={CONTAINER_STYLE} {...props} />
  );
}

const ICONS = {
  success: <CheckCircle2 size={16} className="shrink-0 text-success" aria-hidden="true" />,
  error:   <XCircle size={16} className="shrink-0 text-danger" aria-hidden="true" />,
  info:    <Info size={16} className="shrink-0 text-brand" aria-hidden="true" />,
  loading: <Loader2 size={16} className="hud-spin shrink-0 text-neon-cyan" aria-hidden="true" />,
};

/** Message body: optional HUD-font title over the message text. */
function body(message, title) {
  if (!title) return message;
  return (
    <span className="block min-w-0">
      <span className="block font-hud text-[11.5px] font-semibold uppercase tracking-[0.14em] text-content">{title}</span>
      {message != null && <span className="block text-content-body">{message}</span>}
    </span>
  );
}

function split(opts = {}) {
  const { title, ...rest } = opts;
  return [title, rest];
}

/**
 * Toast helpers with consistent lucide icons. Each takes (message, opts) where
 * opts are react-hot-toast options plus an optional `title`. Returns the toast id.
 */
export const hudToast = {
  success(message, opts) { const [t, o] = split(opts); return toast.success(body(message, t), { icon: ICONS.success, ...o }); },
  error(message, opts)   { const [t, o] = split(opts); return toast.error(body(message, t), { icon: ICONS.error, ...o }); },
  info(message, opts)    { const [t, o] = split(opts); return toast(body(message, t), { icon: ICONS.info, ...o }); },
  loading(message, opts) { const [t, o] = split(opts); return toast.loading(body(message, t), { icon: ICONS.loading, ...o }); },
  /** toast.promise with HUD icons: (promise, { loading, success, error }, opts). */
  promise(promise, msgs, opts = {}) {
    return toast.promise(promise, msgs, {
      ...opts,
      loading: { icon: ICONS.loading, ...opts.loading },
      success: { icon: ICONS.success, ...opts.success },
      error:   { icon: ICONS.error, ...opts.error },
    });
  },
  dismiss: toast.dismiss,
};
