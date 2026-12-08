/* Noise gate for the Voice Call's microphone stream (08-Dec-2026).

   The speech-to-text service ends a turn when it hears ~0.6 s of silence. In a shop, a car or a room
   with a fan it never hears silence, so it kept listening (one call: 12 s for a 15-word question).
   The gate turns the background down (FLOOR_GAIN, about -14 dB) between words and lets speech through
   at full level:
   - the noise floor starts at the first frame's level, falls fast to a quieter frame, rises in about a
     second through background frames and hardly at all through speech, so it settles on a fan or a shop
     floor within a second or two but a long sentence does not drag it up;
   - a frame clearly above the floor opens the gate; it stays open HANGOVER frames after the last one,
     so word endings and short pauses inside a sentence pass whole;
   - frames are held LOOKAHEAD frames (160 ms) before sending, so a word's first sound - often quieter
     than its middle - is already let through when the gate opens.
   The browser's own echo cancellation and noise suppression run before this (getUserMedia). */

const LOOKAHEAD = 8;      // 20 ms frames: 160 ms
const HANGOVER = 25;      // 500 ms
const FLOOR_GAIN = 0.2;
const OPEN_RATIO = 2.2;   // a frame this many times the noise floor is speech
const MIN_OPEN = 0.01;    // ... and never below this (a silent room)

/** The noise floor after one more frame: down fast, up in ~1 s through background, ~20 s through speech. */
export function nextFloor(floor, level, loud) {
  if (level < floor) return floor * 0.9 + level * 0.1;
  return loud ? floor * 0.999 + level * 0.001 : floor * 0.98 + level * 0.02;
}

function scaled(pcm, gain) {
  const src = new Int16Array(pcm);
  const out = new Int16Array(src.length);
  for (let i = 0; i < src.length; i += 1) out[i] = src[i] * gain;
  return out.buffer;
}

export function createNoiseGate() {
  let floor = null;
  let sinceLoud = HANGOVER + 1;
  const held = [];

  return {
    /** One 20 ms frame in (level 0..1, Int16 PCM); the frames ready to send out (160 ms later). */
    push(level, pcm) {
      if (floor === null) floor = Math.max(level, 0.002);
      const loud = level > Math.max(MIN_OPEN, floor * OPEN_RATIO);
      floor = nextFloor(floor, level, loud);
      if (loud) {
        sinceLoud = 0;
        for (const f of held) f.open = true;   // the look-ahead: the start of the word
      } else {
        sinceLoud += 1;
      }
      held.push({ pcm, open: loud || sinceLoud <= HANGOVER });
      const out = [];
      while (held.length > LOOKAHEAD) {
        const f = held.shift();
        out.push(f.open ? f.pcm : scaled(f.pcm, FLOOR_GAIN));
      }
      return out;
    },
    /** Muted / reconnecting: drop what is held. */
    reset() { held.length = 0; sinceLoud = HANGOVER + 1; },
  };
}
