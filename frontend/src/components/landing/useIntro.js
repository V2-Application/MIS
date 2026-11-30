/* useIntro - the sign-in page's opening reveal (once per browser session).

   While `playing` is true the page root carries the `si-intro` class and signin.css runs the
   reveal: the red bag mark assembles and its "V2" strokes draw, the headline words slide up
   in turn and the sign-in card fades in (~1.4 s in all). It never blocks: the card is live
   from the first frame, and any key, click or tap skips straight to the finished page.
   Without motion (Performance mode / reduced motion) or when already seen this session, it
   does not play at all. Silent - no sound. */
import { useCallback, useEffect, useState } from 'react';

const KEY = 'v2-mis-intro-seen';
const DURATION_MS = 1500;

function seen() { try { return sessionStorage.getItem(KEY) === '1'; } catch { return true; } }
function markSeen() { try { sessionStorage.setItem(KEY, '1'); } catch { /* private mode */ } }

export default function useIntro(motionOK) {
  const [playing, setPlaying] = useState(() => motionOK && !seen());
  const [shown] = useState(playing);               // was the intro shown on this visit?
  const skip = useCallback(() => setPlaying(false), []);

  useEffect(() => {
    if (!playing) return undefined;
    markSeen();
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
