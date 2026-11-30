/* sfx - tiny synthesized sound engine for the sign-in landing page (30-Nov-2026).

   Everything is generated with the Web Audio API: no audio files, no CDN, no dependency.
   - The AudioContext is created lazily, and only after a user gesture (unlock(), or the
     listeners armUnlock() installs). Before that every effect is a silent no-op, so the page
     never makes a sound on its own.
   - One master gain (~0.35) feeds a compressor used as a safety limiter, so stacked effects
     cannot clip.
   - Mute is a per-viewer flag in localStorage 'hud-sound' ('on' | 'off', default on).
     useSound() → { soundOn, toggleSound } via useSyncExternalStore, like lib/motionPrefs.
   - Every node is disconnected when its source ends. */
import { useSyncExternalStore } from 'react';

const KEY = 'hud-sound';
const MASTER = 0.35;
const listeners = new Set();

let on = readOn();
let unlocked = false;
let ctx = null;
let master = null;
let noiseBuf = null;
let curve = null;
let idle = null;

function readOn() {
  try { return localStorage.getItem(KEY) !== 'off'; } catch { return true; }
}

function disc(n) { try { n.disconnect(); } catch { /* already gone */ } }

/* The context, or null when muted / not yet unlocked / unsupported. */
function ac() {
  if (!on || !unlocked) return null;
  if (!ctx) {
    const AC = typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext);
    if (!AC) return null;
    try {
      ctx = new AC();
      const limiter = ctx.createDynamicsCompressor();
      limiter.threshold.value = -12;
      limiter.ratio.value = 12;
      master = ctx.createGain();
      master.gain.value = MASTER;
      master.connect(limiter);
      limiter.connect(ctx.destination);
    } catch { ctx = null; return null; }
  }
  if (ctx.state === 'suspended') ctx.resume().catch(() => {});
  return ctx;
}

/** Call from inside a user gesture (click / key): allows sound and creates or resumes the context. */
export function unlock() { unlocked = true; return !!ac(); }

/** Unlocks on the first pointer or key gesture anywhere on the page. Returns a cleanup. */
export function armUnlock() {
  if (typeof window === 'undefined') return () => {};
  const go = () => { unlock(); off(); };
  const off = () => {
    window.removeEventListener('pointerdown', go, true);
    window.removeEventListener('keydown', go, true);
  };
  window.addEventListener('pointerdown', go, true);
  window.addEventListener('keydown', go, true);
  return off;
}

function distCurve() {
  if (curve) return curve;
  const n = 1024, k = 16, deg = Math.PI / 180;
  curve = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = (i * 2) / n - 1;
    curve[i] = ((3 + k) * x * 20 * deg) / (Math.PI + k * Math.abs(x));
  }
  return curve;
}

function noise(c) {
  if (noiseBuf && noiseBuf.sampleRate === c.sampleRate) return noiseBuf;
  const len = Math.floor(c.sampleRate * 1.2);
  noiseBuf = c.createBuffer(1, len, c.sampleRate);
  const d = noiseBuf.getChannelData(0);
  for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
  return noiseBuf;
}

/* One enveloped oscillator note. */
function tone(c, { type = 'sine', f, f2, t = 0, dur = 0.15, g = 0.2, out = master }) {
  const now = c.currentTime + t;
  const o = c.createOscillator();
  const a = c.createGain();
  o.type = type;
  o.frequency.setValueAtTime(f, now);
  if (f2) o.frequency.exponentialRampToValueAtTime(f2, now + dur);
  a.gain.setValueAtTime(0.0001, now);
  a.gain.exponentialRampToValueAtTime(g, now + Math.min(0.012, dur / 3));
  a.gain.setValueAtTime(g, now + dur * 0.6);
  a.gain.exponentialRampToValueAtTime(0.0001, now + dur);
  o.connect(a); a.connect(out);
  o.start(now); o.stop(now + dur + 0.02);
  o.onended = () => { disc(o); disc(a); };
}

/* Engine voice: saw + sub square through a distortion curve and a lowpass, with a firing-pulse
   tremolo. Returns its nodes so the caller can automate frequency / gain. */
function engineVoice(c) {
  const o1 = c.createOscillator(); o1.type = 'sawtooth';
  const o2 = c.createOscillator(); o2.type = 'square';
  const lfo = c.createOscillator(); lfo.type = 'sine';
  const lfoG = c.createGain(); lfoG.gain.value = 0.3;
  const sh = c.createWaveShaper(); sh.curve = distCurve(); sh.oversample = '2x';
  const lp = c.createBiquadFilter(); lp.type = 'lowpass'; lp.Q.value = 3;
  const amp = c.createGain(); amp.gain.value = 0.7;
  const env = c.createGain(); env.gain.value = 0.0001;
  o1.connect(sh); o2.connect(sh); sh.connect(lp); lp.connect(amp); amp.connect(env); env.connect(master);
  lfo.connect(lfoG); lfoG.connect(amp.gain);
  return { o1, o2, lfo, lp, env, oscs: [o1, o2, lfo], nodes: [o1, o2, lfo, lfoG, sh, lp, amp, env] };
}

/** Engine rev: rpm ramps up, then settles to an idle rumble and fades. */
export function engineRev(duration = 1.2) {
  const c = ac(); if (!c) return;
  const d = Math.max(0.4, duration);
  const t = c.currentTime, peak = t + d * 0.55, end = t + d;
  const v = engineVoice(c);
  const ramp = (p, a, b, z) => {
    p.setValueAtTime(a, t);
    p.exponentialRampToValueAtTime(b, peak);
    p.exponentialRampToValueAtTime(z, end);
  };
  ramp(v.o1.frequency, 46, 205, 58);
  ramp(v.o2.frequency, 23, 102, 29);
  ramp(v.lfo.frequency, 11, 48, 14);
  ramp(v.lp.frequency, 450, 2800, 650);
  v.env.gain.setValueAtTime(0.0001, t);
  v.env.gain.exponentialRampToValueAtTime(0.45, t + 0.06);
  v.env.gain.setValueAtTime(0.45, peak);
  v.env.gain.exponentialRampToValueAtTime(0.16, end);
  v.env.gain.exponentialRampToValueAtTime(0.0001, end + 0.35);
  v.oscs.forEach(o => { o.start(t); o.stop(end + 0.4); });
  v.o1.onended = () => v.nodes.forEach(disc);
}

/** Low, very quiet looping rumble. engineIdleStop() fades it out. */
export function engineIdleStart() {
  const c = ac(); if (!c || idle) return;
  const t = c.currentTime;
  const v = engineVoice(c);
  v.o1.frequency.value = 44; v.o2.frequency.value = 22; v.lfo.frequency.value = 12;
  v.lp.frequency.value = 320;
  v.env.gain.setValueAtTime(0.0001, t);
  v.env.gain.exponentialRampToValueAtTime(0.09, t + 0.4);
  v.oscs.forEach(o => o.start(t));
  v.o1.onended = () => v.nodes.forEach(disc);
  idle = v;
}
export function engineIdleStop() {
  const v = idle; idle = null;
  if (!v || !ctx) return;
  const t = ctx.currentTime;
  v.env.gain.cancelScheduledValues(t);
  v.env.gain.setValueAtTime(Math.max(v.env.gain.value, 0.0001), t);
  v.env.gain.exponentialRampToValueAtTime(0.0001, t + 0.5);
  v.oscs.forEach(o => { try { o.stop(t + 0.55); } catch { /* not started */ } });
}
export const engineIdle = { start: engineIdleStart, stop: engineIdleStop };

/** Turbo: band-passed white-noise sweep plus a faint spool whistle. */
export function turboWhoosh() {
  const c = ac(); if (!c) return;
  const t = c.currentTime;
  const src = c.createBufferSource(); src.buffer = noise(c);
  const bp = c.createBiquadFilter(); bp.type = 'bandpass'; bp.Q.value = 1.3;
  bp.frequency.setValueAtTime(350, t);
  bp.frequency.exponentialRampToValueAtTime(4200, t + 0.45);
  bp.frequency.exponentialRampToValueAtTime(1100, t + 1.0);
  const g = c.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(0.38, t + 0.3);
  g.gain.exponentialRampToValueAtTime(0.0001, t + 1.05);
  src.connect(bp); bp.connect(g); g.connect(master);
  src.start(t); src.stop(t + 1.1);
  src.onended = () => { disc(src); disc(bp); disc(g); };
  tone(c, { f: 1500, f2: 3400, dur: 0.6, g: 0.035 });
}

/** Start-light beep; the last (green) one is higher and longer. */
export function startBeep(high = false) {
  const c = ac(); if (!c) return;
  tone(c, { f: high ? 880 : 440, dur: high ? 0.42 : 0.14, g: 0.22 });
}

/** Subtle tick for buttons. */
export function uiClick() {
  const c = ac(); if (!c) return;
  tone(c, { type: 'triangle', f: 2200, f2: 1300, dur: 0.045, g: 0.07 });
}

/** Rising arpeggio on sign-in success. */
export function success() {
  const c = ac(); if (!c) return;
  [523.25, 659.25, 783.99, 1046.5].forEach((f, i) =>
    tone(c, { type: 'triangle', f, t: i * 0.075, dur: i === 3 ? 0.35 : 0.2, g: 0.16 }));
}

/** One soft bell-like chime (fundamental + a quiet octave partial, slow decay). Used by the
    sign-in page once a sign-in succeeds; silent when muted / not unlocked like every effect. */
export function chime() {
  const c = ac(); if (!c) return;
  const now = c.currentTime;
  [[1046.5, 0.07, 1.2], [2093, 0.018, 0.7]].forEach(([f, g, dur]) => {
    const o = c.createOscillator();
    const a = c.createGain();
    o.type = 'sine';
    o.frequency.setValueAtTime(f, now);
    a.gain.setValueAtTime(0.0001, now);
    a.gain.exponentialRampToValueAtTime(g, now + 0.015);
    a.gain.exponentialRampToValueAtTime(0.0001, now + dur);
    o.connect(a); a.connect(master);
    o.start(now); o.stop(now + dur + 0.02);
    o.onended = () => { disc(o); disc(a); };
  });
}

/** Low double buzz when an error is shown. */
export function error() {
  const c = ac(); if (!c) return;
  const lp = c.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 900;
  lp.connect(master);
  tone(c, { type: 'sawtooth', f: 110, dur: 0.12, g: 0.18, out: lp });
  tone(c, { type: 'sawtooth', f: 98, t: 0.15, dur: 0.16, g: 0.18, out: lp });
  setTimeout(() => disc(lp), 600);
}

/* ── Mute flag store ──────────────────────────────────────────────────────────────── */
function subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }
function getOn() { return on; }

export function setSoundOn(next) {
  on = !!next;
  try { localStorage.setItem(KEY, on ? 'on' : 'off'); } catch { /* private mode: session only */ }
  if (!on) {
    engineIdleStop();
    if (ctx && ctx.state === 'running') ctx.suspend().catch(() => {});
  }
  listeners.forEach(l => l());
}
/** Toggle from a click handler (a gesture), so turning sound on can confirm with a tick. */
export function toggleSound() {
  setSoundOn(!on);
  if (on) { unlock(); uiClick(); }
}

export function useSound() {
  const soundOn = useSyncExternalStore(subscribe, getOn, getOn);
  return { soundOn, toggleSound };
}
