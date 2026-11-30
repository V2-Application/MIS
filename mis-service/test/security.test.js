/* Phase 1a security tests (VAPT, 30-Nov-2026). Run: npm test  (node --test, no extra deps).
   Unit-level: no server, no database. The live checks (upload gate, rate limits, headers) are
   in test/smoke.js, which needs the service running. */
const test   = require('node:test');
const assert = require('node:assert');
const os     = require('os');

const {
  isResetLinkOrigin, isThisMachine, isOwnOrigin,
} = require('../src/config/appOrigins');

function ownLanIp() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) return a.address;
  }
  return null;
}
/** A private address that is NOT this machine (the attacker's laptop in the reset-link attack). */
function foreignLanIp() {
  const mine = new Set(Object.values(os.networkInterfaces()).flat().map(a => a && a.address));
  for (let i = 250; i > 1; i--) { const ip = `192.168.250.${i}`; if (!mine.has(ip)) return ip; }
  throw new Error('no foreign IP found');
}

test('reset link: loopback and this machine are accepted', () => {
  assert.ok(isResetLinkOrigin('http://localhost:5174'));
  assert.ok(isResetLinkOrigin('http://127.0.0.1:5174'));
  const ip = ownLanIp();
  if (ip) assert.ok(isResetLinkOrigin(`http://${ip}:5174`), `own LAN IP ${ip} must be accepted`);
});

test('reset link: another LAN host is refused (link poisoning)', () => {
  const ip = foreignLanIp();
  assert.equal(isThisMachine(ip), false);
  assert.equal(isResetLinkOrigin(`http://${ip}:8080`), false);
  // CORS is deliberately unchanged: the LAN may still CALL the API.
  assert.equal(isOwnOrigin(`http://${ip}:8080`), true);
});

test('reset link: company host needs https; foreign hosts never pass', () => {
  process.env.COMPANY_DOMAINS = process.env.COMPANY_DOMAINS || 'v2retail.net,v2retail.com';
  assert.ok(isResetLinkOrigin('https://dfs.v2retail.net'));
  assert.equal(isResetLinkOrigin('http://dfs.v2retail.net'), false);
  assert.equal(isResetLinkOrigin('https://v2retail.net.evil.com'), false);
  assert.equal(isResetLinkOrigin('https://evil.com'), false);
  assert.equal(isResetLinkOrigin('javascript:alert(1)'), false);
});

test('xlsx (SheetJS 0.20.3): write and read back a workbook', () => {
  const XLSX = require('xlsx');
  assert.equal(XLSX.version, '0.20.3');
  const ws = XLSX.utils.aoa_to_sheet([['ST_CD', 'QTY'], ['HB01', 12.5], ['DM02', 7]]);
  const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, 'S');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  const back = XLSX.utils.sheet_to_json(XLSX.read(buf, { type: 'buffer' }).Sheets.S);
  assert.deepEqual(back, [{ ST_CD: 'HB01', QTY: 12.5 }, { ST_CD: 'DM02', QTY: 7 }]);
});

test('multer 2 loads with the options routes/upload.js uses', () => {
  const multer = require('multer');
  const up = multer({ storage: multer.memoryStorage(), limits: { fileSize: 1024 } });
  assert.equal(typeof up.single, 'function');
});
