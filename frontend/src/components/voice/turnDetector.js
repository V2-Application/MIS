/* Client-side voice activity detection for the Voice Call (07-Dec-2026).

   Fed one 20 ms frame at a time (level = RMS 0..1 from the capture worklet, pcm = Int16 16 kHz).
   - The noise floor follows the quietest recent frames, so a fan or a shop floor does not count as speech.
   - Speech starts after START_FRAMES loud frames in a row. While the AI is talking the bar is higher
     (BARGE_FRAMES and a louder threshold): what is left of the AI's own voice after echo cancellation
     must not interrupt it.
   - A turn ends after endMs of quiet. A turn with less than MIN_SPEECH_MS of speech is a noise burst
     (a cough, a door) and is dropped.
   - 300 ms before the first loud frame are kept (pre-roll), so the first syllable is not cut off.

   Phase 1 uses the whole turn (loopback test). From Phase 2 the server's STT endpointing decides the
   end of a turn; this detector stays for barge-in, which must react locally in < 200 ms. */

import { nextFloor } from './noiseGate';

const FRAME_MS = 20;
const START_FRAMES = 3;     // 60 ms
const BARGE_FRAMES = 8;     // 160 ms
const PRE_ROLL = 15;        // 300 ms
const MIN_SPEECH_MS = 250;
const MAX_TURN_MS = 30000;

export function createTurnDetector({ endMs = 600, onSpeechStart, onTurnEnd, onNoise } = {}) {
  let floor = null;
  let loudRun = 0;
  let quietRun = 0;
  let inSpeech = false;
  let speechFrames = 0;
  let frames = [];
  const pre = [];
  let bargeMode = false;

  const reset = () => {
    inSpeech = false; loudRun = 0; quietRun = 0; speechFrames = 0; frames = [];
  };

  return {
    /** true while the AI is speaking: a higher bar to start (barge-in). */
    setBargeMode(on) { bargeMode = !!on; },
    inSpeech: () => inSpeech,
    reset,
    push(level, pcm) {
      // Floor: tracks the background, not the voice (noiseGate.nextFloor: down fast, up in ~1 s through
      // background). Until 08-Dec it rose over ~10 s, so for the first seconds of a call in a noisy place
      // the background could count as the caller talking over the answer.
      if (floor === null) floor = Math.max(level, 0.002);
      const bar = Math.max(bargeMode ? 0.04 : 0.018, floor * (bargeMode ? 4 : 2.8));
      const loud = level > bar;
      floor = nextFloor(floor, level, loud);

      if (!inSpeech) {
        pre.push(pcm);
        if (pre.length > PRE_ROLL) pre.shift();
        loudRun = loud ? loudRun + 1 : 0;
        if (loudRun >= (bargeMode ? BARGE_FRAMES : START_FRAMES)) {
          inSpeech = true;
          speechFrames = loudRun;
          quietRun = 0;
          frames = pre.splice(0, pre.length);
          onSpeechStart?.();
        }
        return;
      }

      frames.push(pcm);
      if (loud) { speechFrames += 1; quietRun = 0; } else quietRun += 1;
      const turnMs = frames.length * FRAME_MS;
      if (quietRun * FRAME_MS >= endMs || turnMs >= MAX_TURN_MS) {
        const done = frames;
        const spokeMs = speechFrames * FRAME_MS;
        reset();
        if (spokeMs < MIN_SPEECH_MS) onNoise?.(spokeMs);
        else onTurnEnd?.(done, spokeMs);
      }
    },
  };
}

/** Join Int16 frames into one ArrayBuffer. */
export function joinPcm(frames) {
  const n = frames.reduce((a, f) => a + f.byteLength / 2, 0);
  const out = new Int16Array(n);
  let o = 0;
  for (const f of frames) { const a = new Int16Array(f); out.set(a, o); o += a.length; }
  return out.buffer;
}
