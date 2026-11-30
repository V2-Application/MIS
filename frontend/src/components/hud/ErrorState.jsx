import React from 'react';
import { AlertTriangle, RotateCcw } from 'lucide-react';

/* V2 Retail error panel: danger-toned frame, optional technical details and a retry button. */

const TONES = {
  danger:  { frame: 'border-danger/45 bg-danger/[0.06]', icon: 'border-danger/40 bg-danger/10 text-danger', btn: 'border-danger/50 text-danger hover:bg-danger/10 focus-visible:ring-danger/50' },
  warning: { frame: 'border-warning/45 bg-warning/[0.06]', icon: 'border-warning/40 bg-warning/10 text-warning', btn: 'border-warning/50 text-warning hover:bg-warning/10 focus-visible:ring-warning/50' },
};

function detailsText(error) {
  if (!error) return '';
  if (typeof error === 'string') return error;
  if (error instanceof Error) return error.stack || `${error.name}: ${error.message}`;
  try { return JSON.stringify(error, null, 2); } catch { return String(error); }
}

/**
 * @param {object} props
 * @param {React.ReactNode} [props.title='Something went wrong']
 * @param {React.ReactNode} [props.message]  Human-readable explanation.
 * @param {Error|string}    [props.error]    Technical details, shown in a collapsible block.
 * @param {() => void}      [props.onRetry]  Renders a Retry button when given.
 * @param {string}          [props.retryLabel='Retry']
 * @param {'danger'|'warning'} [props.tone='danger']
 * @param {boolean}         [props.compact=false]
 * @param {string}          [props.className]
 */
export default function ErrorState({
  title = 'Something went wrong', message, error, onRetry, retryLabel = 'Retry', tone = 'danger', compact = false, className = '',
}) {
  const t = TONES[tone] || TONES.danger;
  const details = detailsText(error);
  return (
    <div role="alert"
         className={`relative flex flex-col items-center text-center rounded-xl border ${t.frame} ${compact ? 'gap-1.5 px-4 py-5' : 'gap-2.5 px-6 py-8'} ${className}`}>
      <span className={`flex items-center justify-center rounded-full border ${t.icon} ${compact ? 'h-9 w-9' : 'h-12 w-12'}`} aria-hidden="true">
        <AlertTriangle size={compact ? 17 : 22} strokeWidth={1.8} />
      </span>
      <p className={`font-display font-semibold uppercase tracking-[0.2em] text-content ${compact ? 'text-[11px]' : 'text-[13px]'}`}>{title}</p>
      {message && <p className="max-w-md text-[12.5px] text-content-secondary">{message}</p>}
      {details && (
        <details className="w-full max-w-xl text-left">
          <summary className="cursor-pointer select-none text-center font-hud text-[11px] font-semibold uppercase tracking-[0.12em] text-content-muted hover:text-content">
            Technical details
          </summary>
          <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-md border border-line bg-subtle p-2.5 font-mono text-[11px] leading-relaxed text-content-body">
            {details}
          </pre>
        </details>
      )}
      {onRetry && (
        <button type="button" onClick={onRetry}
                className={`mt-1 inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 font-hud text-[12px] font-semibold uppercase tracking-[0.1em] transition-colors focus-visible:outline-none focus-visible:ring-2 ${t.btn}`}>
          <RotateCcw size={13} aria-hidden="true" /> {retryLabel}
        </button>
      )}
    </div>
  );
}
