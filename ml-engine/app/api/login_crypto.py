"""The sign-in password travels encrypted inside the request body, not as plain text (03-Dec-2026).

HTTPS already encrypts the whole request on https://v2pulse.v2retail.net. The LAN address
(http://192.168.149.119:5174) is plain HTTP, so there the password could be read off the network;
security testers also flag a readable `"password"` field even under HTTPS.

    GET  /api/auth/login-key  ->  {kid, alg: "RSA-OAEP-256", key: <SPKI DER, base64>, nonce, expiresIn}
    POST /api/auth/login      <-  {username, kid, password_enc: base64(RSA-OAEP-SHA256({"p": pw, "n": nonce}))}

- The key pair is made when the process starts and lives only in memory (this service is ONE
  process - README). A restart changes `kid`; the page then fetches a new key and tries once more.
- Each nonce works ONCE and for NONCE_TTL_S, so a captured request cannot be replayed.
- The private key never leaves this process; nothing is written to disk.

A plain-text `password` is refused (LOGIN_REQUIRE_ENCRYPTED, on by default since 03-Dec-2026), except
for the service logins in LOGIN_PLAINTEXT_USERS (default "pst-proxy") - see auth._require_encrypted.

This protects against someone READING the traffic. Against someone who can CHANGE it on plain HTTP
(they could change the page's JavaScript too), only HTTPS helps.
"""
import base64
import json
import secrets
import threading
import time

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa

ALG = "RSA-OAEP-256"
NONCE_TTL_S = 300
_MAX_NONCES = 20_000

_KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
KID = secrets.token_hex(8)
_PUB_B64 = base64.b64encode(_KEY.public_key().public_bytes(
    serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)).decode()
_OAEP = padding.OAEP(mgf=padding.MGF1(algorithm=hashes.SHA256()), algorithm=hashes.SHA256(), label=None)

_nonces: dict[str, float] = {}          # nonce -> monotonic expiry
_lock = threading.Lock()


class LoginCryptoError(Exception):
    """`stale`: the key or nonce is no longer valid - fetch a new one and retry. `bad`: not decryptable."""

    def __init__(self, code: str, msg: str):
        super().__init__(msg)
        self.code = code


def issue() -> dict:
    """A fresh one-time nonce with the current public key."""
    now = time.monotonic()
    n = secrets.token_urlsafe(18)
    with _lock:
        if len(_nonces) >= _MAX_NONCES:            # an anonymous endpoint: never grow without bound
            live = {k: v for k, v in _nonces.items() if v > now}
            if len(live) >= _MAX_NONCES:           # still full: drop the oldest half
                live = dict(sorted(live.items(), key=lambda kv: kv[1])[len(live) // 2:])
            _nonces.clear()
            _nonces.update(live)
        _nonces[n] = now + NONCE_TTL_S
    return {"kid": KID, "alg": ALG, "key": _PUB_B64, "nonce": n, "expiresIn": NONCE_TTL_S}


def open_password(blob, kid) -> str:
    """The password inside `blob`, after checking its key and using up its nonce."""
    if kid != KID:
        raise LoginCryptoError("stale", "The sign-in key has changed")
    try:
        ct = base64.b64decode(str(blob or ""), validate=True)
        if len(ct) != _KEY.key_size // 8:
            raise ValueError("wrong length")
        d = json.loads(_KEY.decrypt(ct, _OAEP).decode("utf-8"))
        pw, n = d.get("p"), d.get("n")
        if not isinstance(pw, str) or not isinstance(n, str):
            raise ValueError("bad payload")
    except Exception as e:  # noqa: BLE001 - say nothing about why; it could only help a forger
        raise LoginCryptoError("bad", "The encrypted password could not be read") from e
    with _lock:
        exp = _nonces.pop(n, None)
    if exp is None or exp < time.monotonic():
        raise LoginCryptoError("stale", "The sign-in key has expired or was already used")
    return pw
