"""HTTPS for the MIS LAN address: a private "V2 MIS" certificate authority and a server certificate.

    ml-engine\\venv\\Scripts\\python.exe deploy\\tls\\make-lan-cert.py                  (IP 192.168.149.119)
    ml-engine\\venv\\Scripts\\python.exe deploy\\tls\\make-lan-cert.py 192.168.149.119 10.0.0.5

Writes to C:\\ProgramData\\V2MIS\\tls (outside the repo, so a private key can never be committed):

    V2-MIS-Root-CA.crt   the CA certificate - PUBLIC. Office PCs and phones must trust it once
                         (IT: Group Policy > Trusted Root Certification Authorities; one PC:
                         certutil -addstore -f Root V2-MIS-Root-CA.crt as administrator).
    ca.key               the CA's private key - keep it here; it is only needed to issue the next
                         server certificate (re-run this script). Never copy it anywhere else.
    mis-lan.crt/.key     the server certificate (+ CA) and its key; vite preview reads them
                         (frontend/vite.config.js) and serves https on :5174 when they exist.

Run it again when the server's IP address changes or the certificate nears its end (825 days, the most
Apple devices accept). The CA is made once and reused, so PCs keep trusting the new certificate.
"""
import datetime as dt
import ipaddress
import os
import sys

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

OUT = os.environ.get("MIS_TLS_DIR") or r"C:\ProgramData\V2MIS\tls"
IPS = sys.argv[1:] or ["192.168.149.119"]
NOW = dt.datetime.now(dt.timezone.utc) - dt.timedelta(minutes=5)


def _write(name, data: bytes):
    with open(os.path.join(OUT, name), "wb") as f:
        f.write(data)


def _pem_key(k):
    return k.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption())


def ca():
    kp, cp = os.path.join(OUT, "ca.key"), os.path.join(OUT, "V2-MIS-Root-CA.crt")
    if os.path.exists(kp) and os.path.exists(cp):
        with open(kp, "rb") as f:
            key = serialization.load_pem_private_key(f.read(), None)
        with open(cp, "rb") as f:
            return key, x509.load_pem_x509_certificate(f.read())
    key = ec.generate_private_key(ec.SECP384R1())
    name = x509.Name([x509.NameAttribute(NameOID.ORGANIZATION_NAME, "V2 Retail"),
                      x509.NameAttribute(NameOID.COMMON_NAME, "V2 MIS Root CA")])
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
            .serial_number(x509.random_serial_number()).not_valid_before(NOW)
            .not_valid_after(NOW + dt.timedelta(days=3650))
            .add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True)
            .add_extension(x509.KeyUsage(digital_signature=True, key_cert_sign=True, crl_sign=True,
                                         content_commitment=False, key_encipherment=False, data_encipherment=False,
                                         key_agreement=False, encipher_only=False, decipher_only=False), critical=True)
            .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), critical=False)
            # Only for these addresses: a stolen CA key cannot vouch for any real website.
            .add_extension(x509.NameConstraints(
                permitted_subtrees=[x509.IPAddress(ipaddress.ip_network("10.0.0.0/8")),
                                    x509.IPAddress(ipaddress.ip_network("172.16.0.0/12")),
                                    x509.IPAddress(ipaddress.ip_network("192.168.0.0/16")),
                                    x509.IPAddress(ipaddress.ip_network("127.0.0.0/8")),
                                    x509.DNSName("localhost")],
                excluded_subtrees=None), critical=True)
            .sign(key, hashes.SHA384()))
    _write("ca.key", _pem_key(key))
    _write("V2-MIS-Root-CA.crt", cert.public_bytes(serialization.Encoding.PEM))
    print("made a NEW CA - office PCs must trust V2-MIS-Root-CA.crt")
    return key, cert


def server(ca_key, ca_cert):
    key = ec.generate_private_key(ec.SECP256R1())
    sans = [x509.IPAddress(ipaddress.ip_address(i)) for i in [*IPS, "127.0.0.1"]] + [x509.DNSName("localhost")]
    cert = (x509.CertificateBuilder()
            .subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, f"V2 MIS {IPS[0]}")]))
            .issuer_name(ca_cert.subject).public_key(key.public_key())
            .serial_number(x509.random_serial_number()).not_valid_before(NOW)
            .not_valid_after(NOW + dt.timedelta(days=825))
            .add_extension(x509.SubjectAlternativeName(sans), critical=False)
            .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
            .add_extension(x509.KeyUsage(digital_signature=True, key_encipherment=False, content_commitment=False,
                                         data_encipherment=False, key_agreement=False, key_cert_sign=False,
                                         crl_sign=False, encipher_only=False, decipher_only=False), critical=True)
            .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), critical=False)
            .add_extension(x509.AuthorityKeyIdentifier.from_issuer_public_key(ca_key.public_key()), critical=False)
            .sign(ca_key, hashes.SHA256()))
    _write("mis-lan.key", _pem_key(key))
    _write("mis-lan.crt", cert.public_bytes(serialization.Encoding.PEM) + ca_cert.public_bytes(serialization.Encoding.PEM))
    print(f"server certificate for {', '.join(IPS)} (+127.0.0.1, localhost), valid until {cert.not_valid_after_utc:%d-%b-%Y}")


if __name__ == "__main__":
    os.makedirs(OUT, exist_ok=True)
    k, c = ca()
    server(k, c)
    print(f"files in {OUT}")
