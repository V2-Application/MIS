/* useCountUp - animates a number from its previous value to the new one (Command HUD).

   @param {number} value                 target value
   @param {object} [opts]
   @param {number} [opts.duration=900]   ms; 0 = jump straight to the value
   @param {number} [opts.decimals]       round each frame to this many decimals (optional)
   @returns {number} the number to render this frame

   requestAnimationFrame + easeOutExpo. Jumps straight to the value when motion is off
   (Performance mode / prefers-reduced-motion, via useMotionPrefs). Cancels on unmount. */
import { useEffect, useRef, useState } from 'react';
import { useMotionPrefs } from '../../lib/motionPrefs';

const easeOutExpo = (t) => (t >= 1 ? 1 : 1 - Math.pow(2, -10 * t));

export default function useCountUp(value, { duration = 900, decimals } = {}) {
  const target = Number.isFinite(Number(value)) ? Number(value) : 0;
  const { motionOK } = useMotionPrefs();
  const [display, setDisplay] = useState(target);
  const fromRef = useRef(target);   // last value actually shown, start of the next run
  const rafRef = useRef(0);

  useEffect(() => {
    const round = (n) => (decimals == null ? n : Number(n.toFixed(decimals)));
    cancelAnimationFrame(rafRef.current);
    const from = fromRef.current;
    if (!motionOK || !duration || duration <= 0 || from === target) {
      fromRef.current = target;
      setDisplay(target);
      return undefined;
    }
    let start = 0;
    const tick = (now) => {
      if (!start) start = now;
      const t = Math.min(1, (now - start) / duration);
      const cur = t >= 1 ? target : from + (target - from) * easeOutExpo(t);
      fromRef.current = cur;
      setDisplay(t >= 1 ? target : round(cur));
      if (t < 1) rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafRef.current);
  }, [target, duration, decimals, motionOK]);

  return display;
}
