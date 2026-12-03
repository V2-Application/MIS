# HTTPS on the MIS LAN address

From 03-Dec-2026 the office server answers on **https://192.168.149.119:5174** (no longer plain http).
The public site https://v2pulse.v2retail.net is unaffected; Cloudflare provides its certificate.

## What it is

- `V2-MIS-Root-CA.crt`: the company's own certificate authority, "V2 MIS Root CA". This file is
  public and safe to share. It may only vouch for private addresses (10.x, 172.16-31.x, 192.168.x,
  127.x, localhost). Even if it were stolen, it could not be used to fake a real website.
- `make-lan-cert.py`: creates the CA once, then the server certificate. It writes them to
  `C:\ProgramData\V2MIS\tls`, which only administrators can read. The private keys never enter the
  repo.
- `frontend/vite.config.js` serves https whenever `mis-lan.crt` and `mis-lan.key` exist in that
  folder. `restart-mis.ps1` checks the https address.

## Make every office PC and phone trust it (once)

Until a device trusts the CA, its browser shows "Your connection is not private".

| Device | How |
|---|---|
| All domain PCs (IT) | Group Policy, Computer Configuration > Policies > Windows Settings > Security Settings > Public Key Policies > **Trusted Root Certification Authorities**, Import `V2-MIS-Root-CA.crt` |
| One Windows PC | As administrator: `certutil -addstore -f Root V2-MIS-Root-CA.crt` |
| Android | Settings > Security > Encryption & credentials > Install a certificate > **CA certificate** |
| iPhone / iPad | Open the file to install the profile, then Settings > General > About > Certificate Trust Settings and switch it on |

Chrome and Edge use the Windows store. Firefox needs `security.enterprise_roots.enabled = true`, which
is its default on Windows.

## When to run the script again

On the server, as administrator:

    ml-engine\venv\Scripts\python.exe deploy\tls\make-lan-cert.py 192.168.149.119

Run it again when either of these happens:

- the server's IP address changes. Pass the new IP; you can pass several.
- the server certificate is about to expire. It lasts 825 days; the current one runs until **07-Mar-2029**.

The script reuses the existing CA, so PCs that already trust it need nothing new. After running it,
run `restart-mis.bat`.

If you delete `ca.key`, a new CA is made the next time the script runs, and every device then has to
trust the new CA file.
