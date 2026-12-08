/* Browser voice for a Voice Call (08-Dec-2026): used when Sarvam (the server's speech-to-text and voice) has run
   out of credit. The phone's own speech recognition writes the caller's question down and its own voice reads
   the answer; the server still answers (the call sends "heard" text and receives "speak" text).
   - Ears and mouth never overlap: recognition stops while the phone speaks, so it cannot hear its own voice.
     (No talking over the answer in this mode - the caller waits for the sentence to end, or ends the call.)
   - Recognition runs one question at a time (continuous mode stops by itself after a while on Android) and
     restarts after each question, after silence, and after the answer has been spoken.
   - Speech is said a sentence at a time (the server sends one per "speak"); each piece is held in a list
     (Chrome can drop an utterance it holds no reference to) and has a watchdog, so a stuck engine cannot leave
     the call silent for good. */

export const SpeechRec = typeof window !== 'undefined' ? (window.SpeechRecognition || window.webkitSpeechRecognition) : null;
export const browserVoiceOk = () => !!SpeechRec && typeof window !== 'undefined' && 'speechSynthesis' in window;

/** onInterim(text), onFinal(text), onBlocked(): needs a tap (permission / iOS), onBroken(): gave up. */
export function createBrowserEars({ lang, onInterim, onFinal, onBlocked, onBroken }) {
  let rec = null;
  let on = false;          // wanted: listening between answers
  let blocked = false;
  let errors = 0;          // in a row, without a result
  let timer = null;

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
        if (e.results[i].isFinal) done += t; else interim += t;
      }
      onInterim?.(`${done} ${interim}`.trim());
    };
    r.onerror = (e) => {
      const why = e?.error;
      if (why === 'not-allowed' || why === 'service-not-allowed') { blocked = true; onBlocked?.(); return; }
      if (why !== 'no-speech' && why !== 'aborted') errors += 1;
    };
    r.onend = () => {
      if (rec === r) rec = null;
      const heard = done.trim();
      if (heard) { errors = 0; onFinal?.(heard); }
      else onInterim?.('');
      if (errors >= 5) { on = false; onBroken?.(); return; }
      if (on && !blocked) timer = setTimeout(begin, heard ? 50 : 300);
    };
    rec = r;
    try { r.start(); } catch { rec = null; blocked = true; onBlocked?.(); }
  };

  return {
    /** Listen (again). From a tap, also clears a "blocked" state. */
    listen(fromTap = false) { on = true; if (fromTap) blocked = false; begin(); },
    pause() { on = false; clearTimeout(timer); try { rec?.abort(); } catch { /* ended */ } rec = null; },
    get blocked() { return blocked; },
    destroy() { this.pause(); },
  };
}

/** onStart(), onIdle(): the queue started / emptied. gender: 'female' | 'male' | null (best effort). */
export function createBrowserMouth({ lang, onStart, onIdle }) {
  const synth = typeof window !== 'undefined' ? window.speechSynthesis : null;
  const held = [];
  let busy = 0;
  let gender = null;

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

  return {
    setGender(g) { gender = g || null; },
    say(text) {
      const t = String(text || '').trim();
      if (!synth || !t) return;
      const u = new window.SpeechSynthesisUtterance(t);
      const v = pickVoice();
      if (v) u.voice = v;
      u.lang = v?.lang || lang;
      u.rate = 1.05;
      let over = false;
      const fin = () => {
        if (over) return;
        over = true;
        clearTimeout(dog);
        const i = held.indexOf(u);
        if (i >= 0) held.splice(i, 1);
        busy = Math.max(0, busy - 1);
        if (!busy) onIdle?.();
      };
      // Waits behind the pieces before it: allow for them, then give up on this one.
      const dog = setTimeout(() => { fin(); if (!busy) synth.cancel(); }, 12000 + t.length * 110 + busy * 6000);
      u.onend = fin;
      u.onerror = fin;
      held.push(u);
      busy += 1;
      if (busy === 1) onStart?.();
      synth.resume();
      synth.speak(u);
    },
    get busy() { return busy > 0; },
    stop() {
      held.splice(0);
      const was = busy;
      busy = 0;
      try { synth?.cancel(); } catch { /* fine */ }
      if (was) onIdle?.();
    },
    /** From a tap: iOS speaks only after a tap has started speech once. */
    unlock() {
      if (!synth) return;
      try { const u = new window.SpeechSynthesisUtterance(' '); u.volume = 0; synth.speak(u); } catch { /* fine */ }
    },
    destroy() { held.splice(0); busy = 0; try { synth?.cancel(); } catch { /* fine */ } },
  };
}
