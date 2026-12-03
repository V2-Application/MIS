/* The sign-in password is sent ENCRYPTED, never as plain text (03-Dec-2026).
   See ml-engine/app/api/login_crypto.py for the server half.

   1. GET /api/auth/login-key -> the server's RSA public key + a one-time nonce.
   2. Encrypt {"p": password, "n": nonce} with RSA-OAEP / SHA-256 and send it as password_enc.

   WebCrypto (crypto.subtle) is used where the browser offers it: https://v2pulse.v2retail.net and
   localhost. Browsers switch it OFF on plain-http pages such as the LAN address
   http://192.168.149.119:5174, so there node-forge does the same RSA-OAEP / SHA-256 in JavaScript.
   It is loaded only then, so it never weighs on the normal https page. */

const b64ToBytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
const bytesToB64 = (buf) => {
  let s = '';
  new Uint8Array(buf).forEach((b) => { s += String.fromCharCode(b); });
  return btoa(s);
};

async function encryptWebCrypto(keyB64, text) {
  const key = await window.crypto.subtle.importKey(
    'spki', b64ToBytes(keyB64), { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt']);
  const ct = await window.crypto.subtle.encrypt({ name: 'RSA-OAEP' }, key, new TextEncoder().encode(text));
  return bytesToB64(ct);
}

async function encryptForge(keyB64, text) {
  const forge = (await import('node-forge')).default;
  const der = forge.util.decode64(keyB64);
  const pub = forge.pki.publicKeyFromAsn1(forge.asn1.fromDer(der));
  const ct = pub.encrypt(forge.util.encodeUtf8(text), 'RSA-OAEP', {
    md: forge.md.sha256.create(),
    mgf1: { md: forge.md.sha256.create() },
  });
  return forge.util.encode64(ct);
}

/** {kid, password_enc} for POST /api/auth/login. `client` is the axios instance on /api/auth. */
export async function sealPassword(client, password) {
  const { data } = await client.get('/login-key', { headers: { 'Cache-Control': 'no-store' } });
  if (!data?.key || !data?.nonce || data.alg !== 'RSA-OAEP-256') {
    throw new Error('Could not prepare a secure sign-in. Please reload the page.');
  }
  const text = JSON.stringify({ p: String(password), n: data.nonce });
  // RSA-2048 with OAEP/SHA-256 holds at most 190 bytes; that leaves room for ~150 characters.
  if (new TextEncoder().encode(text).length > 190) {
    throw new Error('That password is too long (150 characters at most).');
  }
  const password_enc = window.crypto?.subtle
    ? await encryptWebCrypto(data.key, text)
    : await encryptForge(data.key, text);
  return { kid: data.kid, password_enc };
}
