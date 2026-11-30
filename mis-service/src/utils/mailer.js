'use strict';
/* mailer.js — the one SMTP transport this service sends from.
 *
 * Moved here out of routes/auth.js so the password-reset mail and the Dump Scheduler's failure mail
 * share ONE configuration. The reasoning behind that configuration is load-bearing and lives with it:
 *
 * THE TIMEOUTS ARE THE FIX HERE. The pooling is a minor extra - do not read this block
 * as a latency optimisation.
 *
 * Nodemailer's defaults are connectionTimeout 2 MINUTES, greetingTimeout 30s and
 * socketTimeout 10 MINUTES. A reset was observed on 2026-09-05 sitting on "Sending..."
 * for about two minutes and then failing - the shape of hitting that 2-minute default
 * when Office 365 stalls a connection. Bounded here to 15s to connect and 30s overall,
 * so a bad SMTP day is a prompt, actionable error rather than a frozen button.
 *
 * DO NOT ADD `pool: true` HERE. It was tried on 2026-09-05 and MEASURED WORSE against
 * Office 365, by a lot: three consecutive resets took 31.8s / 13.5s / 8.5s pooled,
 * against 1.46s / 1.25s / 1.21s for the plain transport on the same box minutes
 * earlier. A pooled transport queues each message onto one of `maxConnections` sockets
 * and O365 does not keep them cheaply usable, so the send waits on the pool instead of
 * just dialling out. The isolated connect-only benchmark did NOT show this (755 vs 953
 * ms, which is why it looked harmless) - only a real sendMail does, because the cost is
 * in the queueing, not the handshake. Measure end-to-end sends, not verify(), if this is
 * ever revisited.
 *
 * The transporter is still built once and kept on the module, which is free: a
 * non-pooled nodemailer transport opens its connection per sendMail regardless, so this
 * is the original behaviour plus the timeouts above and nothing else. Lazy, so importing
 * this module never touches the network.
 */
const nodemailer = require('nodemailer');

let _transporter = null;
function createTransporter() {
  if (_transporter) return _transporter;
  _transporter = nodemailer.createTransport({
    host:   process.env.SMTP_HOST   || 'smtp.gmail.com',
    port:   parseInt(process.env.SMTP_PORT || '587'),
    secure: process.env.SMTP_SECURE === 'true',
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS,
    },
    connectionTimeout: 15000, // vs nodemailer's 2-minute default - the observed hang
    greetingTimeout:   10000,
    socketTimeout:     30000, // vs 10 minutes
  });
  return _transporter;
}

// No SMTP_USER means no mail is configured on this box (a developer's laptop, typically) — callers
// that send unattended use this to stay silent rather than log an auth failure on every run.
const mailConfigured = () => !!(process.env.SMTP_USER && process.env.SMTP_PASS);

const mailFrom = () => process.env.SMTP_FROM || process.env.SMTP_USER;

module.exports = { createTransporter, mailConfigured, mailFrom };
