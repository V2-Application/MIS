/* Voice Call playback queue (07-Dec-2026).

   The AI's voice arrives as PCM16 chunks (Phase 1: the caller's own words played back; Phase 3: TTS).
   Each chunk becomes an AudioBuffer and is scheduled right after the previous one, so the chunks play
   gap-free. flush() is barge-in: every scheduled source stops at once and the queue is emptied
   (target < 200 ms from "the user spoke" to silence - stopping a source is immediate).

   level() is the playback loudness (0..1) for the call screen's orb, read from an AnalyserNode.
   Output goes ctx -> gain -> analyser -> destination; setVolume() drives the gain. */

const LEAD_S = 0.06;   // first chunk starts this far ahead, so a slow main thread cannot make it skip

export function pcm16ToFloat(buf) {
  const src = new Int16Array(buf);
  const out = new Float32Array(src.length);
  for (let i = 0; i < src.length; i += 1) out[i] = src[i] / (src[i] < 0 ? 0x8000 : 0x7fff);
  return out;
}

export function createPlayer(ctx, { onStart, onIdle } = {}) {
  const gain = ctx.createGain();
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 512;
  analyser.smoothingTimeConstant = 0.6;
  gain.connect(analyser);
  analyser.connect(ctx.destination);
  const probe = new Float32Array(analyser.fftSize);

  let sources = new Set();
  let nextAt = 0;
  let playing = false;
  let gen = 0;   // bumped by flush(): an 'ended' from before a flush is ignored

  const settle = (g) => {
    if (g !== gen || sources.size) return;
    playing = false;
    nextAt = 0;
    onIdle?.();
  };

  return {
    /** Queue one chunk. pcm: ArrayBuffer of Int16 LE mono; rate: its sample rate. */
    enqueue(pcm, rate = 16000) {
      if (ctx.state === 'closed' || !pcm || !pcm.byteLength) return;
      const data = pcm16ToFloat(pcm);
      const buf = ctx.createBuffer(1, data.length, rate);
      buf.copyToChannel(data, 0);
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(gain);
      const at = Math.max(ctx.currentTime + LEAD_S, nextAt);
      src.start(at);
      nextAt = at + buf.duration;
      sources.add(src);
      const g = gen;
      src.onended = () => { sources.delete(src); settle(g); };
      if (!playing) { playing = true; onStart?.(); }
    },
    /** Barge-in / end: silence now, drop everything queued. */
    flush() {
      gen += 1;
      for (const s of sources) {
        try { s.onended = null; s.stop(); s.disconnect(); } catch { /* already stopped */ }
      }
      sources = new Set();
      nextAt = 0;
      const was = playing;
      playing = false;
      return was;
    },
    isPlaying: () => playing,
    /** Seconds of audio still queued. */
    pending: () => (playing ? Math.max(0, nextAt - ctx.currentTime) : 0),
    level() {
      if (!playing) return 0;
      analyser.getFloatTimeDomainData(probe);
      let sq = 0;
      for (let i = 0; i < probe.length; i += 1) sq += probe[i] * probe[i];
      return Math.sqrt(sq / probe.length);
    },
    setVolume(v) { gain.gain.setTargetAtTime(v, ctx.currentTime, 0.02); },
    destroy() {
      this.flush();
      try { gain.disconnect(); analyser.disconnect(); } catch { /* fine */ }
    },
  };
}
