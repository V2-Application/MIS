/* Sound for the signed-in app shell (30-Nov-2026).

   Built on lib/sfx (same mute flag, same AudioContext, same gesture unlock), with one
   difference: the landing page treats "never chosen" as ON, the shell treats it as OFF.
   The shell only makes a sound once the viewer has explicitly turned sound on
   (localStorage 'hud-sound' === 'on'), either here or on the sign-in page.

   - useShellSound() → { shellOn, toggle } for the header toggle.
   - navClick()      → very quiet tick on nav activation (call from a click handler).
   - routeWhoosh()   → soft air sweep on route change. Never plays before a user gesture,
                       because sfx only creates its context inside one.
   Nothing here plays on page load: the shell calls these only from clicks / route changes. */
import { useSound, setSoundOn, unlock, uiClick, armUnlock } from '../../lib/sfx';

const KEY = 'hud-sound';

/** True only when the viewer explicitly chose "sound on". */
export function shellSoundOn() {
  try { return localStorage.getItem(KEY) === 'on'; } catch { return false; }
}

export function useShellSound() {
  const { soundOn } = useSound();           // re-renders whenever the flag changes
  const shellOn = soundOn && shellSoundOn();
  const toggle = () => {
    if (shellOn) { setSoundOn(false); return; }
    setSoundOn(true);                        // writes 'on' explicitly
    unlock();                                // this is a click: allowed to start audio
    uiClick();                               // confirm
  };
  return { shellOn, toggle };
}

/** Arms the gesture unlock once for the shell (sounds stay silent until a click / key). */
export function armShellSound() {
  return shellSoundOn() ? armUnlock() : () => {};
}

/** Nav activation tick. Must be called from inside a click / key handler. */
export function navClick() {
  if (!shellSoundOn()) return;
  unlock();
  uiClick();
}

/* A softer whoosh than sfx.turboWhoosh: 0.32 s band-passed noise at a fraction of the level.
   It needs the raw context, which sfx keeps private, so it borrows one lazily here - created
   only when sound is on AND sfx has been unlocked by a gesture (navClick / toggle / armUnlock). */
let ctx = null;
let buf = null;
let gestured = false;
if (typeof window !== 'undefined') {
  const mark = () => { gestured = true; };
  window.addEventListener('pointerdown', mark, { capture: true, once: true });
  window.addEventListener('keydown', mark, { capture: true, once: true });
}

function context() {
  if (!gestured || !shellSoundOn()) return null;
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  if (!ctx) { try { ctx = new AC(); } catch { return null; } }
  if (ctx.state === 'suspended') ctx.resume().catch(() => {});
  return ctx;
}

export function routeWhoosh() {
  const c = context(); if (!c) return;
  if (!buf || buf.sampleRate !== c.sampleRate) {
    const len = Math.floor(c.sampleRate * 0.4);
    buf = c.createBuffer(1, len, c.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
  }
  const t = c.currentTime;
  const src = c.createBufferSource(); src.buffer = buf;
  const bp = c.createBiquadFilter(); bp.type = 'bandpass'; bp.Q.value = 0.9;
  bp.frequency.setValueAtTime(500, t);
  bp.frequency.exponentialRampToValueAtTime(2600, t + 0.16);
  bp.frequency.exponentialRampToValueAtTime(900, t + 0.32);
  const g = c.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(0.035, t + 0.08);
  g.gain.exponentialRampToValueAtTime(0.0001, t + 0.32);
  src.connect(bp); bp.connect(g); g.connect(c.destination);
  src.start(t); src.stop(t + 0.34);
  src.onended = () => { try { src.disconnect(); bp.disconnect(); g.disconnect(); } catch { /* gone */ } };
}
