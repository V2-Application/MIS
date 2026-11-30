/* Header sound switch for the app shell. Off until the viewer turns it on (see shellSound.js).
   A quiet round icon button (shell.css .ck-ibtn); "on" shows in gold with a small dot. */
import { Volume2, VolumeX } from 'lucide-react';
import { useShellSound } from './shellSound';
import './shell.css';

export default function ShellSoundToggle({ className = '' }) {
  const { shellOn, toggle } = useShellSound();
  const Icon = shellOn ? Volume2 : VolumeX;
  return (
    <button
      type='button'
      onClick={toggle}
      aria-pressed={shellOn}
      aria-label='Interface sounds'
      title={shellOn ? 'Interface sounds: on' : 'Interface sounds: off — click to turn on'}
      className={`ck-ibtn ${shellOn ? 'is-on' : ''} ${className}`}
    >
      <Icon size={15} strokeWidth={1.75} aria-hidden='true' />
    </button>
  );
}
