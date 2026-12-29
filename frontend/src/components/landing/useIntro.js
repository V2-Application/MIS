/* useIntro - the sign-in page's opening reveal (every time the page opens).

   While `playing` is true the page root carries the `si-intro` class and signin.css runs the
   reveal: the brand panel slides in from the left while the sign-in side slides in from the
   right (29-Dec-2026), then the V2 bag zooms in and draws itself and the headline rises (~3.4 s in
   all). It never blocks: any key, click or tap skips straight to the finished page. Without
   motion (Performance mode / reduced motion) it does not play at all. Silent - no sound. */
import { useCallback, useEffect, useState } from 'react';

const DURATION_MS = 3500;   // the last reveal in signin.css ends at 3.4 s

export default function useIntro(motionOK) {
  const [playing, setPlaying] = useState(motionOK);
  const [shown] = useState(playing);               // was the intro shown on this visit?
  const skip = useCallback(() => setPlaying(false), []);

  useEffect(() => {
    if (!playing) return undefined;
    const id = setTimeout(skip, DURATION_MS);
    const opts = { capture: true, passive: true };
    window.addEventListener('keydown', skip, opts);
    window.addEventListener('pointerdown', skip, opts);
    return () => {
      clearTimeout(id);
      window.removeEventListener('keydown', skip, opts);
      window.removeEventListener('pointerdown', skip, opts);
    };
  }, [playing, skip]);

  // Motion switched off mid-intro → finished page at once.
  useEffect(() => { if (!motionOK && playing) skip(); }, [motionOK, playing, skip]);

  return { playing, shown, skip };
}
