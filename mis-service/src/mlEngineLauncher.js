/* ── ml-engine launcher ────────────────────────────────────────────────────────
   The MIS app runs as TWO processes: frontend and this service. The Python ml-engine (which the
   MIS reports run on) is started from here instead of by hand, so nobody has to open a third window.

   HOW
   - On start: if something already answers on the ml-engine port it is reused (a manual
     `uvicorn` keeps working). Otherwise the venv's Python is started HIDDEN through
     PowerShell Start-Process, bound to 127.0.0.1 only.
   - It is started through Start-Process ON PURPOSE, not spawned as our child. nodemon restarts
     this service with `taskkill /T /F`, which kills the whole process tree. As a child, the
     engine would die and reload pandas etc. on every save. Started this way its parent is a
     PowerShell that has already exited, so it survives the restart and the next start reuses it.
   - Its PID goes to ml-engine/logs/ml-engine.pid. That file means "this service started it".
     On Ctrl+C or SIGTERM that PID is stopped. An engine someone started by hand (no PID file)
     is never stopped from here.
   - Output: ml-engine/logs/uvicorn.out.log and uvicorn.err.log (uvicorn writes its log to stderr).

   ML_ENGINE_AUTOSTART=0 turns all of this off (run the engine yourself, as before).
   ML_ENGINE_DIR overrides where the engine lives (default ../ml-engine next to this service). */
const fs   = require('fs');
const net  = require('net');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const ENGINE_DIR = process.env.ML_ENGINE_DIR || path.join(__dirname, '..', '..', 'ml-engine');
const LOG_DIR    = path.join(ENGINE_DIR, 'logs');
const PID_FILE   = path.join(LOG_DIR, 'ml-engine.pid');
const READY_TIMEOUT_MS = 180_000;

function enginePort() {
  try { return Number(new URL(process.env.ML_ENGINE_URL || 'http://localhost:8188').port) || 8188; }
  catch (_) { return 8188; }
}

/** True when something accepts a TCP connection on 127.0.0.1:port. */
function portOpen(port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port });
    const done = (ok) => { s.destroy(); resolve(ok); };
    s.setTimeout(timeoutMs, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function readPid() {
  try { const n = Number(fs.readFileSync(PID_FILE, 'utf8').trim()); return n > 0 ? n : null; }
  catch (_) { return null; }
}

const psQuote = (s) => `'${String(s).replace(/'/g, "''")}'`;

function startHidden(port) {
  const python = path.join(ENGINE_DIR, 'venv', 'Scripts', 'python.exe');
  if (!fs.existsSync(python)) {
    throw new Error(`venv Python not found at ${python} - create the ml-engine venv first`);
  }
  fs.mkdirSync(LOG_DIR, { recursive: true });
  const args = ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(port)];
  const ps = [
    `$p = Start-Process -FilePath ${psQuote(python)}`,
    `-ArgumentList ${args.map(psQuote).join(',')}`,
    `-WorkingDirectory ${psQuote(ENGINE_DIR)}`,
    `-WindowStyle Hidden -PassThru`,
    `-RedirectStandardOutput ${psQuote(path.join(LOG_DIR, 'uvicorn.out.log'))}`,
    `-RedirectStandardError ${psQuote(path.join(LOG_DIR, 'uvicorn.err.log'))};`,
    `Set-Content -Path ${psQuote(PID_FILE)} -Value $p.Id -Encoding ascii`,
  ].join(' ');
  /* NO PIPES to PowerShell. Start-Process with -Redirect* starts the engine with handle
     inheritance on, so a stdout pipe given to PowerShell is inherited by Python and stays open
     for the engine's whole life: waiting for that pipe to close never returns. So PowerShell
     writes the PID file itself, and we wait for PowerShell's 'exit', not for its output. */
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps],
      { windowsHide: true, stdio: 'ignore' });
    child.once('error', reject);
    child.once('exit', (code) => {
      const pid = readPid();
      if (code !== 0 || !pid) return reject(new Error(`Start-Process failed (exit ${code})`));
      resolve(pid);
    });
  });
}

/** Stop the engine only if this service started it (PID file present and alive). */
function stopMlEngine() {
  const pid = readPid();
  if (!pid) return;
  try {
    if (pidAlive(pid)) {
      execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      console.log(`[ml-engine] stopped (pid ${pid})`);
    }
  } catch (_) { /* already gone */ }
  try { fs.unlinkSync(PID_FILE); } catch (_) {}
}

async function startMlEngine() {
  const flag = String(process.env.ML_ENGINE_AUTOSTART ?? '1').trim();
  if (flag === '0' || flag.toLowerCase() === 'false') {
    console.log('[ml-engine] autostart off (ML_ENGINE_AUTOSTART=0) - start it yourself');
    return;
  }
  if (process.platform !== 'win32') {
    console.log('[ml-engine] autostart supports Windows only - start it yourself');
    return;
  }
  const port = enginePort();

  // Stop it with this service. nodemon's restart is a taskkill /F, which runs no handler,
  // so the engine survives a restart and is reused. Only a real Ctrl+C or stop ends it.
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK']) {
    process.once(sig, () => { stopMlEngine(); process.exit(0); });
  }

  if (await portOpen(port)) {
    const pid = readPid();
    console.log(`[ml-engine] already running on 127.0.0.1:${port}${pid && pidAlive(pid) ? ` (pid ${pid})` : ' (started outside this service)'} - reusing it`);
    return;
  }
  // A stale PID file from an engine that died: forget it before starting a new one.
  try { fs.unlinkSync(PID_FILE); } catch (_) {}

  let pid;
  try {
    pid = await startHidden(port);
  } catch (err) {
    console.error(`[ml-engine] could not start: ${err.message}`);
    return;
  }
  console.log(`[ml-engine] starting on 127.0.0.1:${port} (pid ${pid}) - log: ${path.join(LOG_DIR, 'uvicorn.err.log')}`);

  const t0 = Date.now();
  while (Date.now() - t0 < READY_TIMEOUT_MS) {
    if (!pidAlive(pid)) {
      console.error(`[ml-engine] exited during startup - see ${path.join(LOG_DIR, 'uvicorn.err.log')}`);
      try { fs.unlinkSync(PID_FILE); } catch (_) {}
      return;
    }
    if (await portOpen(port)) {
      console.log(`[ml-engine] ready in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      return;
    }
    await new Promise(r => setTimeout(r, 1000));
  }
  console.error(`[ml-engine] not answering on :${port} after ${READY_TIMEOUT_MS / 1000}s - see ${path.join(LOG_DIR, 'uvicorn.err.log')}`);
}

module.exports = { startMlEngine, stopMlEngine };
