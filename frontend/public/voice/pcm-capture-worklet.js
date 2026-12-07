/* Voice Call mic capture (07-Dec-2026). Runs on the audio thread, loaded by components/voice/useVoiceCall.js.

   In : the mic at the AudioContext's own rate (44.1 / 48 kHz), mono (channel 0).
   Out: every 20 ms a message { pcm: ArrayBuffer (Int16 LE, 16 kHz, 320 samples), level: 0..1 }.
        pcm is transferred, not copied. Muted: level 0 and silent frames, so the stream keeps its clock.

   Resampling is a box-average decimator: the average of the input samples in each 1/16000 s slot. That is
   also a crude low-pass, enough for speech recognition, and costs nothing on a phone.
   A separate file (not a blob) because the production CSP allows scripts from 'self' only. */
const OUT_RATE = 16000;
const FRAME = 320;   // 20 ms at 16 kHz

class PcmCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / OUT_RATE;   // sampleRate: AudioWorkletGlobalScope
    this.t = 0;
    this.sum = 0;
    this.n = 0;
    this.frame = new Int16Array(FRAME);
    this.pos = 0;
    this.peak = 0;
    this.muted = false;
    this.port.onmessage = (e) => {
      if (e.data && typeof e.data.muted === 'boolean') this.muted = e.data.muted;
    };
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    let sq = 0;
    for (let i = 0; i < ch.length; i += 1) {
      const x = this.muted ? 0 : ch[i];
      sq += x * x;
      this.sum += x;
      this.n += 1;
      this.t += 1;
      if (this.t >= this.ratio) {
        this.t -= this.ratio;
        const v = Math.max(-1, Math.min(1, this.sum / this.n));
        this.sum = 0;
        this.n = 0;
        this.frame[this.pos] = v < 0 ? v * 0x8000 : v * 0x7fff;
        this.pos += 1;
        if (this.pos === FRAME) {
          const pcm = this.frame.buffer;
          this.port.postMessage({ pcm, level: this.peak }, [pcm]);
          this.frame = new Int16Array(FRAME);
          this.pos = 0;
          this.peak = 0;
        }
      }
    }
    // RMS of this 128-sample block; the loudest block of a frame is that frame's level.
    const rms = Math.sqrt(sq / ch.length);
    if (rms > this.peak) this.peak = rms;
    return true;
  }
}

registerProcessor('pcm-capture', PcmCapture);
