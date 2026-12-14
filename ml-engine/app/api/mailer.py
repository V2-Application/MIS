"""The one SMTP transport this service sends from - port of mis-service/src/utils/mailer.js.

Same environment (SMTP_HOST / SMTP_PORT / SMTP_SECURE / SMTP_USER / SMTP_PASS / SMTP_FROM) and the
same bounded timeouts the Node transport carries (15 s to connect, 30 s per socket operation):
nodemailer's own defaults (2 min / 10 min) are what once left a password-reset mail hanging, so the
bound is the point, not a tuning knob. NOT pooled, for the reason recorded in mailer.js: a pooled
transport measured several times slower against Office 365 than one connection per message.

Nothing here touches the network on import. Callers that send unattended check mail_configured()
first so a box with no SMTP_USER stays silent instead of logging an auth failure on every run.
"""
import os
import re
import smtplib
import socket
import ssl
from email.message import EmailMessage

CONNECT_TIMEOUT_S = 15
SOCKET_TIMEOUT_S = 30


def mail_configured() -> bool:
    return bool(os.getenv("SMTP_USER") and os.getenv("SMTP_PASS"))


def mail_from():
    return os.getenv("SMTP_FROM") or os.getenv("SMTP_USER")


def _port() -> int:
    raw = (os.getenv("SMTP_PORT") or "587").strip()
    digits = ""
    for ch in raw.lstrip("+"):
        if not ch.isdigit():
            break
        digits += ch
    return int(digits) if digits else 587


class MailError(Exception):
    """A failed send, carrying what nodemailer's error carried: code / responseCode / response."""

    def __init__(self, message, *, code=None, response_code=None, response=None):
        super().__init__(message)
        self.code = code
        self.responseCode = response_code
        self.response = response


def _addrs(v) -> list:
    """'a@x, b@y' or a list -> ['a@x', 'b@y']: SMTP needs one RCPT per address, not the header text."""
    items = v if isinstance(v, (list, tuple)) else re.split(r"[,;]", str(v or ""))
    return [str(a).strip() for a in items if str(a).strip()]


def send_mail(to, subject, html, *, cc=None, from_addr=None) -> None:
    """One message, one connection - createTransporter().sendMail() in mailer.js. Raises MailError.
    Same positional signature as auth.py's send_mail(to, subject, html), so it can switch to this."""
    from_addr = from_addr or mail_from()
    host = os.getenv("SMTP_HOST") or "smtp.gmail.com"
    port = _port()
    secure = os.getenv("SMTP_SECURE") == "true"
    msg = EmailMessage()
    msg["From"] = from_addr or ""
    msg["To"] = to or ""
    if cc:
        msg["Cc"] = ", ".join(_addrs(cc))
    msg["Subject"] = subject
    msg.set_content("This message is HTML only.")
    msg.add_alternative(html, subtype="html")
    try:
        if secure:
            smtp = smtplib.SMTP_SSL(host, port, timeout=CONNECT_TIMEOUT_S, context=ssl.create_default_context())
        else:
            smtp = smtplib.SMTP(host, port, timeout=CONNECT_TIMEOUT_S)
        try:
            if smtp.sock is not None:
                smtp.sock.settimeout(SOCKET_TIMEOUT_S)
            smtp.ehlo()
            # nodemailer upgrades with STARTTLS whenever the server offers it (secure=false).
            if not secure and smtp.has_extn("starttls"):
                smtp.starttls(context=ssl.create_default_context())
                smtp.ehlo()
            user, pwd = os.getenv("SMTP_USER"), os.getenv("SMTP_PASS")
            if user:
                smtp.login(user, pwd or "")
            smtp.send_message(msg, from_addr=from_addr or None, to_addrs=_addrs(to) + _addrs(cc))
        finally:
            try:
                smtp.quit()
            except Exception:  # noqa: BLE001 - the send already succeeded or failed
                pass
    except MailError:
        raise
    except smtplib.SMTPAuthenticationError as e:
        text = e.smtp_error.decode("utf-8", "replace") if isinstance(e.smtp_error, bytes) else str(e.smtp_error)
        raise MailError(f"Invalid login: {e.smtp_code} {text}", code="EAUTH", response_code=e.smtp_code,
                        response=f"{e.smtp_code} {text}") from e
    except smtplib.SMTPRecipientsRefused as e:
        raise MailError(f"Can't send mail - all recipients were rejected: {e.recipients}", code="EENVELOPE") from e
    except smtplib.SMTPResponseException as e:
        text = e.smtp_error.decode("utf-8", "replace") if isinstance(e.smtp_error, bytes) else str(e.smtp_error)
        raise MailError(f"{e.smtp_code} {text}", code="EMESSAGE", response_code=e.smtp_code,
                        response=f"{e.smtp_code} {text}") from e
    except (socket.timeout, TimeoutError) as e:
        raise MailError(f"Connection timeout: {e}", code="ETIMEDOUT") from e
    except (ConnectionError, OSError, smtplib.SMTPException) as e:
        raise MailError(str(e) or type(e).__name__, code="ECONNECTION") from e


def error_text(e) -> str:
    """[e.code, e.responseCode, e.message, e.response].filter(Boolean).join(' | ') - what the run
    log keeps, so "password expired" can be told from "O365 throttled us"."""
    parts = [getattr(e, "code", None), getattr(e, "responseCode", None), str(e) or None, getattr(e, "response", None)]
    return " | ".join(str(p) for p in parts if p)
