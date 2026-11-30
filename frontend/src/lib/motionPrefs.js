/* Motion preferences for the Command HUD (Phase 2, 30-Nov-2026).

   One place that answers "may this component animate / glow / blur?":
   - performance mode: a per-viewer toggle (Settings / header), saved in localStorage and
     mirrored to <html data-perf="on"> so CSS kills heavy effects (see styles/hud-theme.css);
   - reduced motion: the OS / browser prefers-reduced-motion setting, followed live.

   useMotionPrefs() → { perf, reducedMotion, motionOK, setPerf, togglePerf }
   motionOK is false when EITHER is on - check it before starting any animation in JS
   (counters, canvas, WebGL). A tiny external store rather than a React context, so it needs
   no provider and works in any component, including lazily loaded ones. */
import { useSyncExternalStore } from 'react';

const KEY = 'hud-perf-mode';
const listeners = new Set();
const mq = typeof window !== 'undefined' && window.matchMedia
  ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;

function readPerf() {
  try { return localStorage.getItem(KEY) === 'on'; } catch { return false; }
}

let state = compute(readPerf());

function compute(perf) {
  const reducedMotion = !!mq?.matches;
  return { perf, reducedMotion, motionOK: !perf && !reducedMotion };
}

function apply() {
  if (typeof document !== 'undefined') {
    document.documentElement.toggleAttribute('data-perf', false);
    if (state.perf) document.documentElement.setAttribute('data-perf', 'on');
  }
}

function emit(next) {
  state = next;
  apply();
  listeners.forEach(l => l());
}

mq?.addEventListener?.('change', () => emit(compute(state.perf)));
apply();

export function setPerf(on) {
  try { localStorage.setItem(KEY, on ? 'on' : 'off'); } catch { /* private mode: session only */ }
  emit(compute(!!on));
}
export function togglePerf() { setPerf(!state.perf); }
export function getMotionPrefs() { return state; }

function subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }

export function useMotionPrefs() {
  const s = useSyncExternalStore(subscribe, getMotionPrefs, getMotionPrefs);
  return { ...s, setPerf, togglePerf };
}
