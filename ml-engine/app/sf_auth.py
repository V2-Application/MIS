"""sf_auth.py — one place that decides HOW we authenticate to Snowflake.

Why this module exists
----------------------
On 2026-09-23 every scheduled job on this stack died at once with

    250001 (08001): Failed to authenticate: MFA with TOTP is required.
    To authenticate, provide both your password and a current TOTP passcode.

Nothing had expired and no password was wrong. Snowflake now enforces MFA on
users whose TYPE is PERSON *or NULL*, and the service user AKASHV2KART was
untyped — so Snowflake treated a batch account as a human and demanded a
6-digit code that no driver can produce. Password auth is a dead end here: the
web UI works only because a person is sitting there typing the code.

Key-pair auth is the way out. Snowflake exempts it from MFA, because possession
of the private key *is* the second factor. This module loads that key once and
hands every connection site the right kwargs.

Three call sites used to spell the credentials out by hand — sfdb.py, db.py and
worker/auto_gandola_sf.py — which is exactly how two of them would get fixed and
the third would keep failing at 6:30 some morning. They all come here now.

Configuration
-------------
Set ONE of these. Key-pair wins when both are present.

    SF_PRIVATE_KEY_PATH        path to a PKCS#8 .p8 private key
    SF_PRIVATE_KEY_PASSPHRASE  only if that key was generated encrypted
    SNOWFLAKE_PASSWORD         legacy password auth (now refused by Snowflake)

``AKS_SF_*`` variants override the ``SF_*`` ones, matching the precedence the
rest of this codebase already uses.

The password path is deliberately left working. It is how you roll back without
a deploy if something about the key goes wrong, and it keeps this module honest
about what changed. Once AKASHV2KART is switched to TYPE = SERVICE, Snowflake
itself stops accepting the password and the fallback becomes decoration.
"""

from __future__ import annotations

import logging
import os
from pathlib import Path

logger = logging.getLogger(__name__)

# The parsed key, cached. Loading a 2048-bit RSA key is ~1ms, but the compute
# paths open connections in loops and there is no reason to pay it repeatedly.
_key_der: bytes | None = None
_key_loaded = False


class SnowflakeAuthError(RuntimeError):
    """Raised when the configured credentials cannot be used at all."""


def _env(*names: str) -> str | None:
    """First non-empty value among ``names``. Blank strings count as unset.

    A key left as ``SF_PRIVATE_KEY_PATH=`` in a .env is a very common way to
    half-configure this; treating '' as None makes that fall back to password
    rather than crash on opening a file called ''.
    """
    for n in names:
        v = os.getenv(n)
        if v and v.strip():
            return v.strip()
    return None


def private_key_path() -> str | None:
    return _env("AKS_SF_PRIVATE_KEY_PATH", "SF_PRIVATE_KEY_PATH", "SNOWFLAKE_PRIVATE_KEY_PATH")


def _passphrase() -> bytes | None:
    p = _env(
        "AKS_SF_PRIVATE_KEY_PASSPHRASE",
        "SF_PRIVATE_KEY_PASSPHRASE",
        "SNOWFLAKE_PRIVATE_KEY_PASSPHRASE",
    )
    return p.encode() if p else None


def load_private_key() -> bytes | None:
    """Return the private key as DER bytes, or None if key-pair is not configured.

    DER bytes are passed as the connector's ``private_key`` argument rather than
    handing it ``private_key_file``. Both work on connector 3.7.1, but the bytes
    form behaves identically on every version this project has run, and it fails
    HERE — at startup, with a readable message — instead of inside the driver on
    the first query of a 6:30 AM batch.
    """
    global _key_der, _key_loaded
    if _key_loaded:
        return _key_der

    path = private_key_path()
    if not path:
        _key_loaded = True
        return None

    p = Path(path)
    if not p.is_file():
        raise SnowflakeAuthError(
            f"Snowflake key-pair auth is configured but the key file is missing: {p}\n"
            "  Set SF_PRIVATE_KEY_PATH to the .p8 file, or unset it to fall back to password auth."
        )

    try:
        from cryptography.hazmat.primitives import serialization
    except ImportError as e:  # pragma: no cover
        raise SnowflakeAuthError(
            "Snowflake key-pair auth needs the 'cryptography' package — pip install cryptography"
        ) from e

    try:
        key = serialization.load_pem_private_key(p.read_bytes(), password=_passphrase())
    except TypeError as e:
        # cryptography raises TypeError, not a crypto error, for exactly two cases:
        # an encrypted key with no passphrase, and a plain key given one.
        raise SnowflakeAuthError(
            f"Could not read {p.name}: the passphrase does not match the key.\n"
            "  An encrypted .p8 needs SF_PRIVATE_KEY_PASSPHRASE; a -nocrypt key must NOT have one."
        ) from e
    except Exception as e:
        raise SnowflakeAuthError(
            f"Could not parse {p.name} as a PKCS#8 private key: {e}\n"
            "  Regenerate with: openssl genrsa 2048 | openssl pkcs8 -topk8 -inform PEM -nocrypt -out key.p8"
        ) from e

    _key_der = key.private_bytes(
        encoding=serialization.Encoding.DER,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    )
    _key_loaded = True
    logger.info("[sf-auth] key-pair auth enabled (%s)", p.name)
    return _key_der


def credentials(user: str | None = None, password: str | None = None) -> dict:
    """Credential kwargs to splat into ``snowflake.connector.connect(...)``.

    Returns ``{'user': ..., 'private_key': <der>}`` when a key is configured,
    otherwise ``{'user': ..., 'password': ...}``. Callers pass their own already
    resolved user/password so each module keeps its existing env-var precedence.
    """
    u = user or _env("AKS_SF_USER", "SNOWFLAKE_USER", "SF_USER")
    if not u:
        raise SnowflakeAuthError(
            "Snowflake user is not configured — set SNOWFLAKE_USER (or SF_USER / AKS_SF_USER)."
        )

    der = load_private_key()
    if der is not None:
        return {"user": u, "private_key": der}

    pw = password if password is not None else _env("AKS_SF_PASSWORD", "SNOWFLAKE_PASSWORD", "SF_PASSWORD")
    if not pw:
        raise SnowflakeAuthError(
            "No Snowflake credentials configured — set SF_PRIVATE_KEY_PATH (preferred) "
            "or SNOWFLAKE_PASSWORD."
        )
    return {"user": u, "password": pw}


def mode() -> str:
    """'key-pair' or 'password' — for logs and the /health probe."""
    return "key-pair" if private_key_path() else "password"


def reset_cache() -> None:
    """Forget the cached key. Only for tests and key rotation."""
    global _key_der, _key_loaded
    _key_der, _key_loaded = None, False
