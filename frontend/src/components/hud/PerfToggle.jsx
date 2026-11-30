import React from 'react';
import { Gauge } from 'lucide-react';
import { useMotionPrefs } from '../../lib/motionPrefs';
import '../shell/shell.css';

// Header button for Performance mode (heavy effects off: shadows, blur, animations).
// A quiet round icon button (shell.css .ck-ibtn); "on" shows in gold with a small dot.
// A tiny "R" shows when the OS / browser asks for reduced motion, which already
// stops animations regardless of this toggle.
export default function PerfToggle({ className = '' }) {
  const { perf, reducedMotion, togglePerf } = useMotionPrefs();
  const title = (perf ? 'Performance mode: on — heavy effects off' : 'Performance mode: off — click to turn heavy effects off')
    + (reducedMotion ? '. R: your system asks for reduced motion, so animations are already off' : '');
  return (
    <button
      type='button'
      onClick={togglePerf}
      aria-pressed={perf}
      aria-label='Performance mode'
      title={title}
      className={`ck-ibtn ${perf ? 'is-on' : ''} ${className}`}
    >
      <Gauge size={15} strokeWidth={1.75} aria-hidden='true' />
      {reducedMotion && (
        <span
          aria-hidden='true'
          className='absolute top-0.5 right-0.5 font-display text-[8px] font-semibold leading-none text-content-muted'
        >R</span>
      )}
    </button>
  );
}
