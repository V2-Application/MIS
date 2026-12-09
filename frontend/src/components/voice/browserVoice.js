/* Browser voice for a Voice Call (08-Dec-2026): used when Sarvam (the server's speech-to-text and voice) has run
   out of credit. The phone's own speech recognition writes the caller's question down and its own voice reads
   the answer; the server still answers (the call sends "heard" text and receives "speak" text).
   It behaves like a call (user, 08-Dec-2026): it listens all the time, also while the answer is read, and the
   caller can talk over the answer to stop it.
   - The recogniser hears the phone's own voice too. echo() compares what it heard with what the phone said in
     the last 30 s (Devanagari written in Roman letters, vowels and spelling variants folded, number words
     ignored): mostly the same words = its own voice, ignored; two or more new words = the caller.
   - Recognition runs one question at a time (continuous mode stops by itself after a while on Android) and is
     restarted after each question, after silence, and by a heartbeat if the browser stops it without saying so.
   - Speech is said a sentence at a time (the server sends one per "speak"); each piece is held in a list
     (Chrome can drop an utterance it holds no reference to) and a watchdog checks the engine, so a stuck or
     silent engine cannot leave the call "speaking" for good. */
import { toHinglish } from '../../lib/hinglish';

export const SpeechRec = typeof window !== 'undefined' ? (window.SpeechRecognition || window.webkitSpeechRecognition) : null;
export const browserVoiceOk = () => !!SpeechRec && typeof window !== 'undefined' && 'speechSynthesis' in window;

/* ── echo check ── */
const skel = (w) => w.replace(/ph/g, 'f').replace(/[cq]/g, 'k').replace(/w/g, 'v').replace(/[jz]/g, 's')
  .replace(/[aeiouyh]/g, '').replace(/(.)\1+/g, '$1');
const wordsOf = (t) => (toHinglish(String(t || '')).toLowerCase().match(/[a-z0-9]+/g) || []);
// Said as numbers or filler: the recogniser writes them in many ways, so they never count as the caller's words.
const NEUTRAL = new Set([
  'ek', 'do', 'teen', 'tin', 'char', 'chaar', 'paanch', 'panch', 'chhe', 'che', 'saat', 'sat', 'aath', 'aat', 'nau', 'das',
  'gyarah', 'barah', 'bees', 'tees', 'chalis', 'pachas', 'sau', 'hazaar', 'hajar', 'hazar', 'lakh', 'crore', 'karod', 'karor',
  'point', 'dashamlav', 'percent', 'pratishat', 'pratisat', 'rupees', 'rupaye', 'rupay', 'rs',
  'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'hundred', 'thousand', 'million',
  'and', 'the', 'a', 'to', 'of', 'hai', 'hain', 'ka', 'ki', 'ke', 'ko', 'se', 'me', 'mein', 'par', 'aur', 'ji', 'haan', 'na',
].map(skel));
// Initials said one by one ("B.K.") are one word when heard ("bike"): join runs of single letters.
const withInitials = (ws) => {
  const out = [...ws];
  let run = '';
  for (const w of [...ws, '']) {
    if (/^[a-z]$/.test(w)) run += w;
    else { if (run.length > 1) out.push(run, `${run.split('').join('i')}i`); run = ''; }
  }
  return out;
};
const stem = (k) => k.slice(0, 4);   // endings differ by spelling ("enterprises" / "entarapraijej")
// One of these from the caller stops the answer by itself (the phone never says them in an answer).
const STOP = new Set(['ruko', 'ruk', 'rukiye', 'rukiyen', 'stop', 'bas', 'wait', 'thaharo', 'chup']);
const isNeutral = (w) => /^\d+$/.test(w) || NEUTRAL.has(skel(w)) || skel(w).length < 2;

/** onInterim(text), onFinal(text), onBlocked(): needs a tap (permission / iOS), onBroken(): gave up. */
export function createBrowserEars({ lang, onInterim, onFinal, onBlocked, onBroken }) {
  let rec = null;
  let on = false;          // wanted: listening
  let blocked = false;
  let errors = 0;          // in a row, without a result
  let timer = null;
  let lastEnd = 0;

  const begin = () => {
    clearTimeout(timer);
    if (!on || rec || blocked) return;
    const r = new SpeechRec();
    r.lang = lang;
    r.interimResults = true;
    r.continuous = false;
    r.maxAlternatives = 1;
    let done = '';
    r.onresult = (e) => {
      errors = 0;
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i += 1) {
        const t = e.results[i][0]?.transcript || '';
        if (e.results[i].isFinal) done += ` ${t}`; else interim += ` ${t}`;
      }
      onInterim?.(`${done} ${interim}`.replace(/\s+/g, ' ').trim());
    };
    r.onerror = (e) => {
      const why = e?.error;
      if (why === 'not-allowed' || why === 'service-not-allowed') { blocked = true; onBlocked?.(); return; }
      if (why !== 'no-speech' && why !== 'aborted') errors += 1;
    };
    r.onend = () => {
      if (rec !== r) return;   // replaced (pause / restart): its result is not wanted
      rec = null;
      lastEnd = Date.now();
      const heard = done.replace(/\s+/g, ' ').trim();
      if (heard) { errors = 0; onFinal?.(heard); } else onInterim?.('');
      if (errors >= 5) { on = false; onBroken?.(); return; }
      if (on && !blocked) timer = setTimeout(begin, heard ? 50 : 250);
    };
    rec = r;
    try { r.start(); } catch { rec = null; blocked = true; onBlocked?.(); }
  };
  // Heartbeat: some browsers stop recognition without an "end" (tab switch, audio focus); start it again.
  const beat = setInterval(() => { if (on && !rec && !blocked && Date.now() - lastEnd > 1500) begin(); }, 2000);

  return {
    /** Listen (again). From a tap, also clears a "blocked" state. */
    listen(fromTap = false) { on = true; if (fromTap) blocked = false; begin(); },
    pause() {
      on = false;
      clearTimeout(timer);
      const r = rec;
      rec = null;
      try { r?.abort(); } catch { /* ended */ }
    },
    get blocked() { return blocked; },
    destroy() { this.pause(); clearInterval(beat); },
  };
}

/** What the call said lately, so the phone's recogniser can tell its own voice from the caller's. */
function createEcho() {
  let said = [];             // [{w: skeleton, at}]
  return {
    remember(t) {
      const now = Date.now();
      said = said.filter((x) => now - x.at < 30000);
      withInitials(wordsOf(t)).forEach((w) => said.push({ w: skel(w), at: now }));
    },
    /** How many of the heard words the call did not say itself (numbers and fillers left out). */
    novel(text) {
      const mine = new Set(said.map((x) => x.w));
      const stems = new Set(said.filter((x) => x.w.length >= 4).map((x) => stem(x.w)));
      const ws = wordsOf(text);
      if (ws.some((w) => STOP.has(w))) return 9;   // "ruko" / "stop" alone is enough to stop the reading
      return ws.filter((w) => {
        const k = skel(w);
        return !isNeutral(w) && !mine.has(k) && !(k.length >= 4 && stems.has(stem(k)));
      }).length;
    },
  };
}

/** The phone listens but the server's voice (Gemini, 09-Dec-2026) still plays through the call's audio player:
    the same face as createBrowserMouth for the ears' echo check and barge-in. getPlayer() - the player can be
    made again on a reconnect. heard(text): the AI's caption, i.e. what is being spoken. */
export function createServerMouth(getPlayer) {
  const echo = createEcho();
  let lastEnd = 0;
  let was = false;
  const tick = setInterval(() => {
    const p = !!getPlayer()?.isPlaying();
    if (was && !p) lastEnd = Date.now();
    was = p;
  }, 200);
  return {
    kind: 'server',
    setGender() {},
    say() {},
    heard(text) { echo.remember(text); },
    get busy() { return !!getPlayer()?.isPlaying(); },
    get recent() { return this.busy || Date.now() - lastEnd < 1800; },
    novel: (t) => echo.novel(t),
    stop() { getPlayer()?.flush(); lastEnd = Date.now(); },
    unlock() {},
    destroy() { clearInterval(tick); },
  };
}

/** onStart(), onIdle(): the queue started / emptied. */
export function createBrowserMouth({ lang, onStart, onIdle }) {
  const synth = typeof window !== 'undefined' ? window.speechSynthesis : null;
  const held = [];
  let busy = 0;
  let gen = 0;               // stop() starts a new one: callbacks of older pieces are ignored
  let gender = null;
  let lastEnd = 0;
  const echo = createEcho(); // what the phone said lately (the echo check)
  let quietSince = 0;        // the engine reported nothing playing while pieces were queued (watchdog)

  const pickVoice = () => {
    const all = synth?.getVoices() || [];
    const want = lang === 'en-IN' ? ['en-IN', 'hi-IN'] : ['hi-IN', 'en-IN'];
    const re = gender === 'female' ? /female|woman|swara|kalpana|heera|lekha|neerja|priya/i
      : gender === 'male' ? /male|man|madhur|hemant|prabhat|ravi/i : null;
    for (const l of want) {
      const of = all.filter((v) => v.lang?.replace('_', '-') === l);
      const g = re ? of.filter((v) => re.test(v.name) && !(gender === 'male' && /female/i.test(v.name))) : of;
      const v = g.find((x) => x.localService) || g[0] || of.find((x) => x.localService) || of[0];
      if (v) return v;
    }
    return null;
  };

  const idle = () => { busy = 0; lastEnd = Date.now(); onIdle?.(); };
  // A piece whose end never comes (Edge / Chrome online voices) or an engine that went quiet: move on.
  const dog = setInterval(() => {
    if (!busy || !synth) { quietSince = 0; return; }
    if (synth.speaking || synth.pending) { quietSince = 0; return; }
    if (!quietSince) { quietSince = Date.now(); return; }
    if (Date.now() - quietSince > 1500) { quietSince = 0; gen += 1; held.splice(0); idle(); }
  }, 500);

  return {
    kind: 'phone',
    setGender(g) { gender = g || null; },
    say(text) {
      const t = String(text || '').trim();
      if (!synth || !t) return;
      echo.remember(t);
      const u = new window.SpeechSynthesisUtterance(t);
      const v = pickVoice();
      if (v) u.voice = v;
      u.lang = v?.lang || lang;
      u.rate = 1.05;
      const g = gen;
      let over = false;
      const fin = () => {
        if (over || g !== gen) return;
        over = true;
        const i = held.indexOf(u);
        if (i >= 0) held.splice(i, 1);
        busy = Math.max(0, busy - 1);
        if (!busy) idle();
      };
      u.onend = fin;
      u.onerror = fin;
      held.push(u);
      busy += 1;
      if (busy === 1) onStart?.();
      synth.resume();
      synth.speak(u);
    },
    get busy() { return busy > 0; },
    /** Speaking now, or just stopped (the last words can still be in the room). */
    get recent() { return busy > 0 || Date.now() - lastEnd < 1800; },
    /** How many of the heard words the phone did not say itself (numbers and fillers left out). */
    novel: (t) => echo.novel(t),
    stop() {
      gen += 1;
      held.splice(0);
      const was = busy;
      try { synth?.cancel(); } catch { /* fine */ }
      if (was) idle();
    },
    /** From a tap: iOS speaks only after a tap has started speech once. */
    unlock() {
      if (!synth) return;
      try { const u = new window.SpeechSynthesisUtterance(' '); u.volume = 0; synth.speak(u); } catch { /* fine */ }
    },
    destroy() { gen += 1; held.splice(0); busy = 0; clearInterval(dog); try { synth?.cancel(); } catch { /* fine */ } },
  };
}
