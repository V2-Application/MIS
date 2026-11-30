'use strict';
/* errText.js — turn a raw thrown error into a sentence somebody can act on.
 *
 * WHY THIS EXISTS.
 * The Dump Scheduler records `e.message` verbatim on the run row, and the two messages that
 * actually showed up there most often said nothing at all:
 *
 *   "fetch failed"            — undici's blanket message. The REAL cause lives on e.cause.code
 *                               (ECONNREFUSED / ECONNRESET / ETIMEDOUT / UND_ERR_HEADERS_TIMEOUT …)
 *                               and never made it into the string.
 *   "Internal Server Error"   — FastAPI's default body for an unhandled exception, read back with
 *                               `await r.text()` and re-thrown as-is. It carries neither the
 *                               endpoint that failed nor the Snowflake error underneath it.
 *
 * Both are classified here, once, so every caller writes the same vocabulary and the run log reads
 * "ml-engine refused the connection — the service is not running" instead of "fetch failed".
 *
 * The ml-engine end of the same problem is fixed in ml-engine/app/errors.py, which replaces the
 * bare "Internal Server Error" body with a classified JSON detail. This module is what makes that
 * detail visible even when the body is still the old generic one.
 *
 * DESIGN RULE: never lose the original text. Every branch APPENDS the raw message/code, so a cause
 * we have not learned to name yet is still fully diagnosable — the classification only ever adds a
 * plain-language lead-in.
 */

// The generic bodies that mean "nothing was said". Matched so we can replace them with the status
// line and the endpoint, which is strictly more than they carried.
const EMPTY_BODIES = new Set([
  'internal server error', 'internal error', 'bad gateway', 'service unavailable',
  'gateway timeout', 'error', 'null', 'undefined', '{}', '',
]);

/* What each socket-level code actually means for an operator. Kept as data: a code we have not
   seen yet falls through to the generic branch with its code still printed. */
const NET_CAUSES = {
  ECONNREFUSED:  'nothing is listening on that port — the service is stopped or still starting up',
  ECONNRESET:    'the connection was cut mid-response — the service crashed, was restarted, or a '
               + 'proxy/VPN dropped the socket',
  ECONNABORTED:  'the connection was aborted before the response finished',
  EPIPE:         'the connection closed while the request was still being sent',
  ETIMEDOUT:     'the connection timed out — the host is unreachable or the network is down',
  ENOTFOUND:     'the host name could not be resolved (DNS)',
  EAI_AGAIN:     'DNS lookup failed temporarily — the network connection is down or flapping',
  ENETUNREACH:   'the network is unreachable — check the VPN / network connection',
  EHOSTUNREACH:  'the host is unreachable — check the VPN / network connection',
  ENETDOWN:      'the local network interface is down',
  EHOSTDOWN:     'the host is down',
  EMFILE:        'the process ran out of file handles',
  UND_ERR_HEADERS_TIMEOUT:
    'no response headers arrived within the 5-minute limit Node imposes on fetch(); a long-running '
  + 'call must go through utils/mlHttp.js, which has no such cap',
  UND_ERR_BODY_TIMEOUT: 'the response body stalled part-way through',
  UND_ERR_SOCKET: 'the socket closed unexpectedly — the service restarted mid-request',
  ERR_SOCKET_CONNECTION_TIMEOUT: 'the connection attempt timed out before it was established',
  CERT_HAS_EXPIRED: 'the TLS certificate has expired',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'the TLS certificate is self-signed and not trusted',
};

/* Snowflake / SQL-Server / filesystem phrases that arrive as long driver strings. Matched on a
   fragment because the surrounding text differs per driver version. First hit wins. */
const DB_HINTS = [
  [/warehouse\b.*\b(suspended|not (?:running|available))/i,
   'The Snowflake warehouse is suspended and could not be resumed'],
  [/statement reached its statement or warehouse timeout|statement timed out|reached its .*timeout/i,
   'The Snowflake query hit its statement timeout and was aborted'],
  [/query .* (?:was|has been) cancell?ed|statement (?:is )?abort/i,
   'The Snowflake query was cancelled or aborted before it finished'],
  [/authenticat|incorrect username or password|jwt token is invalid|password.*expired/i,
   'Snowflake rejected the login — the credentials or key have expired'],
  [/does not exist or not authoriz/i,
   'Snowflake could not find a table/view/column, or the role has no grant on it'],
  [/sql compilation error/i, 'Snowflake refused to compile the SQL'],
  [/insufficient privileg|not authorized to perform/i,
   'The Snowflake role lacks a required privilege'],
  [/could not connect to snowflake|failed to connect to db|250003|max retries exceeded|ssl.*(?:eof|handshake)/i,
   'The connection to Snowflake could not be established — usually a dropped or throttled network link'],
  [/\bELOGIN\b|login failed for user/i, 'SQL Server rejected the login'],
  [/\bESOCKET\b|socket hang up/i, 'The SQL Server connection dropped mid-statement'],
  [/\bETIMEOUT\b|timeout: request failed to complete/i, 'The SQL Server request timed out'],
  [/\bECONNCLOSED\b/i, 'The SQL Server connection was closed by the server'],
  [/deadlock/i, 'The SQL Server statement was chosen as a deadlock victim'],
  [/out of memory|ERR_WORKER_OUT_OF_MEMORY|heap out of memory|Array buffer allocation failed/i,
   'The service ran out of memory building this dump — narrow the date range, the store split or '
 + 'the column set'],
  [/\bEPERM\b/i, 'Windows denied access to that path — the account running the service has no '
               + 'permission on the folder (a UNC share needs credentials the service does not have)'],
  [/\bENOENT\b/i, 'A file or folder in the dump path does not exist'],
  [/\bENOSPC\b/i, 'The disk holding the dump folder is full'],
  [/\bEXDEV\b/i, 'A file was moved across volumes — staging and the dump folder are on different disks'],
];

/* Secrets that can ride along in a driver string — an ODBC connection string echoed back in a
   login failure, a signed URL in a Snowflake stage error. Stripped BEFORE any of this text reaches
   a response body, because the whole point of the module is to put these messages in front of a
   user. Deliberately blunt: over-redacting a value costs a little diagnostic detail, printing one
   costs a credential. */
const SECRET_RE = [
  /(\b(?:password|pwd|passwd|secret|token|sig|signature|api[_-]?key|access[_-]?key|private[_-]?key)\b\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s;,&]+)/gi,
  /(\b(?:X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token|sv|sp|sig|se)=)([^\s;,&]+)/g,
  /(-----BEGIN [A-Z ]*PRIVATE KEY-----)[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----)/g,
];

const redact = (s) => SECRET_RE.reduce(
  (t, re) => t.replace(re, (_m, a, b) => `${a}***`), String(s));

const clip = (s, n = 1200) => {
  const t = redact(String(s == null ? '' : s)).replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

/* Prefix a driver string with what it means, when we recognise it. Returns '' otherwise. */
function dbHint(text) {
  const t = String(text || '');
  for (const [re, lead] of DB_HINTS) if (re.test(t)) return `${lead}. ${clip(t, 900)}`;
  return '';
}

/* The best text hiding inside an upstream body, plus WHETHER it was structured.
   FastAPI puts it on `detail`, our own routes on `error`, and an unhandled one hands back plain
   text. `structured` matters to the caller: a JSON `detail` came from a service that already
   classified its own failure (ml-engine/app/errors.py does), so re-classifying it here would stack
   two lead-ins on one sentence. A plain-text body is a raw driver string that nobody has explained
   yet, and that IS worth a lead-in. Returns text '' when the body says nothing. */
function upstreamDetailInfo(bodyText) {
  const raw = clip(bodyText, 4000);
  const none = { text: '', structured: false };
  if (!raw) return none;
  let j = null;
  try { j = JSON.parse(raw); } catch (_) { /* plain text */ }
  if (j && typeof j === 'object') {
    const d = j.detail != null ? j.detail
            : (j.error != null ? j.error
            : (j.message != null ? j.message : j.msg));
    if (typeof d === 'string' && d.trim()) return { text: clip(d), structured: true };
    // FastAPI validation errors arrive as a list of {loc, msg}
    if (Array.isArray(d)) {
      const parts = d.map(x => (x && (x.msg || x.message)) || '').filter(Boolean);
      if (parts.length) return { text: clip(parts.join('; ')), structured: true };
    }
    if (d != null) return { text: clip(JSON.stringify(d)), structured: true };
    return none;
  }
  // An HTML error page carries no usable sentence — strip it to the title/heading, or drop it.
  if (/^\s*<(?:!doctype|html)/i.test(raw)) {
    const m = raw.match(/<title[^>]*>([^<]+)<\/title>|<h1[^>]*>([^<]+)<\/h1>/i);
    const t = clip((m && (m[1] || m[2])) || '', 200);
    return EMPTY_BODIES.has(t.toLowerCase()) ? none : { text: t, structured: false };
  }
  return EMPTY_BODIES.has(raw.toLowerCase()) ? none : { text: raw, structured: false };
}

const upstreamDetail = (bodyText) => upstreamDetailInfo(bodyText).text;

/* What an HTTP status means when the body told us nothing. */
function statusMeaning(status) {
  if (status === 401 || status === 403) return 'the request was not authorised';
  if (status === 404) return 'that endpoint does not exist on this build of ml-engine — it is '
                          + 'running an older version, or the route was renamed';
  if (status === 413) return 'the request body was too large to accept';
  if (status === 422) return 'ml-engine rejected the request payload as invalid';
  if (status === 429) return 'ml-engine is rate-limiting or is already at capacity';
  if (status === 502 || status === 504) return 'a proxy in front of ml-engine gave up waiting for it';
  if (status === 503) return 'ml-engine is up but could not reach its database (usually Snowflake)';
  if (status >= 500) return 'ml-engine hit an unhandled error and logged no detail — check the '
                         + 'ml-engine console for the traceback';
  return 'the request was rejected';
}

/* A failed fetch()/http request: the transport never produced a response.
   `where` is a human label for the call ("ml-engine /sf-mis-report/run"). */
function describeFetchFailure(e, where, timeoutMs) {
  const label = where ? `${where}: ` : '';
  if (e && (e.name === 'TimeoutError' || e.name === 'AbortError' || e.code === 'ABORT_ERR')) {
    return `${label}no response within `
         + `${timeoutMs ? `${Math.round(timeoutMs / 1000)}s` : 'the time limit'}`
         + ' — the query is still running, the service is wedged, or the network is too slow to '
         + 'finish it. Nothing was written.';
  }
  const code = (e && (e.code || (e.cause && e.cause.code))) || '';
  const known = NET_CAUSES[code];
  const raw = clip((e && e.cause && e.cause.message) || (e && e.message) || e);
  const tail = raw && !/^fetch failed$/i.test(raw) ? raw : '';
  if (known) return `${label}${code} — ${known}.${tail ? ` (${tail})` : ''}`;
  // No code we recognise. Say what we DO know rather than repeating "fetch failed".
  return `${label}the connection failed before any response arrived`
       + `${code ? ` (${code})` : ''}${tail ? ` — ${tail}` : ''}`
       + '. The service is down, restarting, or unreachable on the network.';
}

/* A response that arrived but was not ok. */
function describeBadResponse(status, bodyText, where) {
  const label = where ? `${where} ` : '';
  const { text, structured } = upstreamDetailInfo(bodyText);
  if (!text) return `${label}failed (HTTP ${status}) — ${statusMeaning(status)}.`;
  /* ml-engine's own handler leads with the endpoint ("/sf-mis-report/run — …") because its body is
     also read straight by the browser, where nothing else names the call. Here `where` already
     said it, so drop the duplicate rather than printing the path twice in one sentence. */
  const path = (String(where || '').match(/(\/[\w./-]+)/) || [])[1];
  const body = path && text.startsWith(`${path} — `) ? text.slice(path.length + 3) : text;
  // Only an UNEXPLAINED body gets a lead-in — see upstreamDetailInfo on why `structured` decides.
  return `${label}failed (HTTP ${status}): ${(structured ? '' : dbHint(body)) || body}`;
}

/* THE CATCH-ALL, applied where an error is finally recorded (the scheduler's run row).
   Everything above is best applied at the call site, which knows the endpoint and the timeout.
   This is the safety net for an error that reached the top with a message nobody can read —
   including one raised by a call site that has not been converted yet. */
function explainError(e) {
  if (!e) return 'Failed with no error message';
  const msg = clip(typeof e === 'string' ? e : (e.message || String(e)), 3000);

  // undici's blanket message, thrown straight through by an unconverted fetch() call site.
  if (/^fetch failed$/i.test(msg)) return describeFetchFailure(e, 'The upstream service call');
  // FastAPI's default 500 body, re-thrown verbatim by `throw new Error(await r.text())`.
  if (EMPTY_BODIES.has(msg.toLowerCase())) {
    return `The upstream service returned "${msg}" with no detail — it hit an unhandled error. `
         + 'Check the ml-engine console for the traceback.';
  }
  const hint = dbHint(msg);
  if (hint) return hint;
  const code = e.code || (e.cause && e.cause.code);
  if (code && NET_CAUSES[code]) return `${code} — ${NET_CAUSES[code]}. ${msg}`;

  /* The same two useless messages, but with a PREFIX in front of them — the per-file warnings a
     dump collects read "STORE 1234 [raw]: fetch failed". Keep the prefix (it says which file) and
     rewrite only the empty half, otherwise every one of 666 warnings still says nothing. */
  const tail = msg.match(/^(.*?)[:\-—]\s*(fetch failed|internal server error)\s*$/i);
  if (tail) {
    return /^fetch failed$/i.test(tail[2])
      ? `${tail[1]}: the connection to the upstream service failed before any response arrived `
        + '(it is down, restarting, or unreachable on the network).'
      : `${tail[1]}: the upstream service hit an unhandled error and returned no detail — check `
        + 'the ml-engine console for the traceback.';
  }
  return msg || 'Failed with no error message';
}

module.exports = { describeFetchFailure, describeBadResponse, upstreamDetail, upstreamDetailInfo,
                   statusMeaning, explainError, dbHint };
