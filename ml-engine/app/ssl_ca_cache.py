"""ssl_ca_cache.py — load the CA bundle ONCE instead of on every Snowflake connect.

Why (2026-11-02, LAP_NIKHILVIG): the Snowflake connector passes
``ca_certs=certifi.where()`` on every new HTTPS connection, and its vendored
urllib3 hands that path to pyOpenSSL's ``Context.load_verify_locations``. With
the OpenSSL 3.2 that ships inside ``cryptography`` that FILE load cost 1.29 s
per connection on this laptop (parsing the same 118 certs from memory: 0.006 s),
and it holds the GIL, so N parallel connects queue for ~N x 1.3 s. Command
Center opens ~16 at once -> every login waited ~23-60 s, the sf-connect pool
(16 threads) filled, /health/snowflake timed out and the page sat on skeletons.

The fix keeps verification identical — the same certifi roots are trusted — but
parses them once per process and adds the parsed X509 objects to each new
context's store. Any other cafile/capath/cadata, or any failure here, falls back
to the connector's original code path.

AKS_SSL_CA_CACHE=0 turns it off.
"""

from __future__ import annotations

import logging
import os
import threading

logger = logging.getLogger(__name__)

_lock = threading.Lock()
_cache: dict[str, list] = {}
_installed = False


def _parsed(cafile: str):
    with _lock:
        certs = _cache.get(cafile)
        if certs is None:
            from OpenSSL import crypto
            marker = b"-----BEGIN CERTIFICATE-----"
            with open(cafile, "rb") as fh:
                pem = fh.read()
            certs = [crypto.load_certificate(crypto.FILETYPE_PEM, marker + part)
                     for part in pem.split(marker)[1:]]
            _cache[cafile] = certs
            logger.info("[ssl-ca-cache] parsed %d CA certs from %s once", len(certs), cafile)
        return certs


def install() -> None:
    global _installed
    if _installed or os.getenv("AKS_SSL_CA_CACHE", "1").strip().lower() in ("0", "false", "no"):
        return
    try:
        import certifi
        from snowflake.connector.vendored.urllib3.contrib import pyopenssl as _p
    except Exception as e:  # noqa: BLE001 — connector layout changed: leave it alone
        logger.warning("[ssl-ca-cache] not installed: %s", e)
        return

    original = _p.PyOpenSSLContext.load_verify_locations
    bundle = os.path.normcase(os.path.abspath(certifi.where()))

    def load_verify_locations(self, cafile=None, capath=None, cadata=None):
        if (cafile is not None and capath is None and cadata is None
                and os.path.normcase(os.path.abspath(cafile)) == bundle):
            try:
                store = self._ctx.get_cert_store()
                for cert in _parsed(cafile):
                    try:
                        store.add_cert(cert)
                    except Exception:  # noqa: BLE001 — duplicate cert in this store: harmless
                        pass
                return
            except Exception as e:  # noqa: BLE001
                logger.warning("[ssl-ca-cache] cached load failed (%s) — using the file load", e)
        return original(self, cafile, capath, cadata)

    _p.PyOpenSSLContext.load_verify_locations = load_verify_locations
    _installed = True
    logger.info("[ssl-ca-cache] installed: Snowflake connections reuse the parsed certifi bundle")
