/* A voice call's turns, written into the page's chat thread as the call goes (07-Dec-2026, Phase 4).

   The thread gets a "Voice call" line when the first turn finishes, then each turn as a normal question /
   answer (the answer with the tables it fetched, where the page shows tables). When the call ends the line
   becomes "Voice call · mm:ss". The page adopts the call's conversation id, so a question typed after the
   call continues the same conversation - the assistant remembers what was said on the call. */
import { useCallback, useRef } from 'react';

const clock = () => new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
export const mmss = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};

/** setMsgs / setConvId: the page's own state setters. rich: keep tables on answers (desktop panel). */
export function useCallTranscript({ setMsgs, setConvId, rich = false }) {
  const call = useRef(null);   // {key, question} of the call being written

  return useCallback((ev) => {
    if (!ev) return;
    if (ev.type === 'conv') {
      if (ev.convId) setConvId(ev.convId);
      if (ev.lost) setMsgs((m) => [...m, { role: 'note', text: 'The earlier conversation had expired, so the call started a new one.' }]);
      return;
    }
    if (ev.type === 'turn') {
      let c = call.current;
      const add = [];
      if (!c) {
        c = { key: `call-${Date.now()}`, question: '' };
        call.current = c;
        add.push({ role: 'call', text: 'Voice call', at: clock(), callKey: c.key });
      }
      if (ev.who === 'user') {
        c.question = ev.text;
        add.push({ role: 'user', text: ev.text, at: clock(), voice: true });
      } else {
        add.push({ role: 'assistant', text: ev.text, at: clock(), voice: true,
                   ...(rich ? { visuals: ev.visuals || [], question: c.question } : {}) });
      }
      setMsgs((m) => [...m, ...add]);
      return;
    }
    if (ev.type === 'end') {
      const c = call.current;
      call.current = null;
      if (!c) return;   // nothing was said: nothing goes in the thread
      setMsgs((m) => m.map((x) => (x.role === 'call' && x.callKey === c.key ? { ...x, text: `Voice call · ${mmss(ev.durationMs)}` } : x)));
    }
  }, [setMsgs, setConvId, rich]);
}
