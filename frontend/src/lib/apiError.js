/* apiError.js — one place that turns an axios failure into a sentence.
 *
 * Every page was writing `err.response?.data?.error || 'Save failed'`, which has two blind spots:
 *
 *  1. A request that never reached the server has NO `response` at all, so the fallback fired and
 *     the toast said "Save failed" / "Run failed". The actual cause — the browser offline, the
 *     Wi-Fi dropping mid-request, the service restarting, a proxy timing out — was in `err.code`
 *     and never shown. This is the one the user asked about: "fetch failed" and "low network" look
 *     identical to a real rejection.
 *  2. A 500 whose body is a generic string ("Internal Server Error") was printed verbatim.
 *
 * The backend half of this lives in planning-service/src/utils/errText.js (which classifies what
 * the server itself hit) and ml-engine/app/errors.py (which stops FastAPI answering with a bare
 * "Internal Server Error"). This module handles only the browser->server hop.
 */

const OFFLINE_HINT = 'Your device reports no network connection.';

const NET_CODES = {
  ERR_NETWORK:
    'the request never reached the server — the connection dropped, the service is down, or a '
  + 'proxy/VPN blocked it',
  ECONNABORTED: 'the connection was cut before the response arrived',
  ETIMEDOUT: 'the server did not answer in time',
  ERR_CANCELED: 'the request was cancelled',
  ERR_BAD_RESPONSE: 'the server answered with something this page could not read',
  ERR_INSUFFICIENT_RESOURCES: 'the browser refused to open another connection — too many requests '
                            + 'are already in flight',
};

// The generic bodies that carry no information. Replaced with the status line, which carries more.
const EMPTY = new Set(['internal server error', 'internal error', 'error', 'bad gateway',
                       'service unavailable', 'gateway timeout', '{}', 'null', 'undefined', '']);

function statusMeaning(status) {
  if (status === 401) return 'your session has expired — sign in again';
  if (status === 403) return 'you do not have permission for this';
  if (status === 404) return 'that endpoint does not exist on this build of the service';
  if (status === 409) return 'something else is already doing this';
  if (status === 413) return 'the request was too large to accept';
  if (status === 429) return 'too many requests — wait and retry';
  if (status === 502 || status === 504)
    return 'the service did not answer in time and a proxy gave up — it may still be working, so '
         + 'check before re-running';
  if (status === 503) return 'the service is up but could not reach its database';
  if (status >= 500) return 'the service hit an unhandled error — check its console for the traceback';
  return 'the request was rejected';
}

/* `err` is an axios error (or anything thrown). `what` is what the user was doing ("Save",
   "Run now") and is used only as the lead-in, so the toast still reads as an action that failed. */
export function apiError(err, what = 'Request') {
  if (!err) return `${what} failed.`;

  const body = err.response && err.response.data;
  const raw = body && typeof body === 'object'
    ? (body.error || body.detail || body.message || '')
    : (typeof body === 'string' ? body : '');
  const detail = String(raw || '').trim();

  // The server answered and said something real — print exactly that, it is already classified.
  if (detail && !EMPTY.has(detail.toLowerCase())) return detail;

  // The server answered but said nothing useful.
  if (err.response) {
    return `${what} failed (HTTP ${err.response.status}) — ${statusMeaning(err.response.status)}.`;
  }

  // Nothing came back at all. THIS is the "low network" case.
  const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
  const code = err.code || '';
  const known = NET_CODES[code];
  const timedOut = code === 'ECONNABORTED' && /timeout/i.test(err.message || '');
  if (timedOut) {
    return `${what} timed out before the server answered. On a slow connection the work often `
         + 'finishes anyway — check the run log before trying again.';
  }
  if (offline) return `${what} failed: ${OFFLINE_HINT} Reconnect and retry.`;
  if (known) return `${what} failed: ${known} (${code}).`;
  return `${what} failed: no response from the server — it is down, restarting, or unreachable on `
       + `the network${code ? ` (${code})` : ''}.`;
}

export default apiError;
