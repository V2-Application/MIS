/* Page enter for the app shell: when the pathname changes, the routed content fades in with a
   soft 8px rise (shell.css .ck-page-enter, 240 ms, CSS only) and - if the viewer turned
   interface sounds on - a soft whoosh plays.

   It restarts the CSS animation on the EXISTING container rather than keying it by pathname:
   a key would remount the page (and reset its state and refetch) on every /x/:slug change,
   which is a behaviour change, not a presentation one. Nothing runs on the first render, and
   nothing at all when motion is off (Performance mode / reduced motion). */
import { useLayoutEffect, useRef } from 'react';
import { useMotionPrefs } from '../../lib/motionPrefs';
import { routeWhoosh } from './shellSound';

export default function usePageEnter(ref, pathname) {
  const { motionOK } = useMotionPrefs();
  const first = useRef(true);
  useLayoutEffect(() => {
    if (first.current) { first.current = false; return; }
    routeWhoosh();                                   // silent unless sound was turned on
    const el = ref.current;
    if (!el || !motionOK) return;
    el.classList.remove('ck-page-enter');
    void el.offsetWidth;                             // restart the animation
    el.classList.add('ck-page-enter');
    // Page children bubble their own animationend events; only ours ends the enter.
    const done = (e) => { if (e.target === el) { el.classList.remove('ck-page-enter'); el.removeEventListener('animationend', done); } };
    el.addEventListener('animationend', done);
    return () => el.removeEventListener('animationend', done);
    // motionOK deliberately not a dependency: toggling Performance mode must not animate.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname]);
}
