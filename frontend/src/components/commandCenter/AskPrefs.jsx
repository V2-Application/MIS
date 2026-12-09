import React, { useEffect, useState } from 'react';
import { AudioLines, Check, Sparkles } from 'lucide-react';
import { getAskPrefs, saveAskPrefs } from '../../services/commandCenterApi';
import { rememberVoice } from '../voice/useVoiceCall';

/* ── Ask settings (08-Dec-2026) ───────────────────────────────────────────────────────────────
   The user's own choices, kept on the server per user (they follow the person to any device):
   - AI model: the model for typed questions - Standard (Sonnet 5.5, about half the cost) or Advanced (Opus 5.5).
     (Not the Ask panel's Quick / Detailed answer mode, which is about answer length and dashboards.)
     The server offers only the models the administrator allows (CC_CHAT_MODELS).
   - Assistant voice: the Voice Call voice, female or male (the call screen's own picker saves here too).
   Used in the mobile Ask settings sheet and the desktop Ask panel's settings popover. Mounted when opened,
   so it always shows the latest (a voice picked during a call included). */

const label = 'mb-2 flex items-center gap-1.5 text-[12.5px] font-semibold text-content-secondary';
const hint = 'mt-1.5 text-[11.5px] leading-snug text-content-muted';

export default function AskPrefs({ compact = false }) {
  const [p, setP] = useState(null);
  const [err, setErr] = useState(null);
  const [saving, setSaving] = useState(null);

  useEffect(() => {
    let live = true;
    getAskPrefs().then((d) => { if (live) setP(d); }).catch(() => { if (live) setErr('Settings could not be loaded.'); });
    return () => { live = false; };
  }, []);

  const change = async (patch) => {
    const prev = p;
    setErr(null);
    setP({ ...p, ...patch });
    setSaving(Object.keys(patch)[0]);
    try {
      setP(await saveAskPrefs(patch));
      if (patch.voice) rememberVoice(patch.voice);
    } catch {
      setP(prev);
      setErr('Could not save - please try again.');
    } finally {
      setSaving(null);
    }
  };

  if (!p) {
    return err ? <p className="text-[12.5px] text-danger">{err}</p>
      : <div className="h-24 animate-pulse rounded-xl bg-subtle" aria-label="Loading settings" />;
  }
  const size = compact ? 'text-[12.5px]' : 'text-[13.5px]';

  return (
    <div className="space-y-5">
      {p.models.length > 1 && (
        <div>
          <div className={label}><Sparkles size={14} /> AI model</div>
          <div role="radiogroup" aria-label="AI model" className="grid grid-cols-2 gap-2">
            {p.models.map((m) => {
              const on = m.id === p.model;
              return (
                <button key={m.id} type="button" role="radio" aria-checked={on} disabled={!!saving} onClick={() => !on && change({ model: m.id })}
                        className={`rounded-xl border p-3 text-left transition-colors ${on ? 'border-brand bg-brand-soft ring-1 ring-brand/40' : 'border-line bg-card hover:bg-raised'}`}>
                  <span className={`flex items-center gap-1.5 font-semibold text-content ${size}`}>
                    {on && <Check size={14} className="text-brand" />}{m.name}
                  </span>
                  <span className="mt-0.5 block text-[11.5px] leading-snug text-content-muted">{m.note}</span>
                </button>
              );
            })}
          </div>
          <div className={hint}>For typed questions: Standard gives a short answer, Advanced a full, detailed one with dashboard. Voice calls always use Standard, so they answer quickly.</div>
        </div>
      )}

      {p.voices.length > 1 && (
        <div>
          <div className={label}><AudioLines size={14} /> Assistant voice</div>
          {[['female', 'Female'], ['male', 'Male']].map(([g, name]) => {
            const list = p.voices.filter((v) => v.gender === g);
            return list.length ? (
              <div key={g} className="mb-2 flex flex-wrap items-center gap-2">
                <span className="w-14 text-[11.5px] font-medium text-content-muted">{name}</span>
                {list.map((v) => {
                  const on = v.id === p.voice;
                  return (
                    <button key={v.id} type="button" aria-pressed={on} disabled={!!saving} onClick={() => !on && change({ voice: v.id })}
                            className={`inline-flex min-h-[36px] items-center gap-1 rounded-full border px-3.5 font-medium ${size} ${on
                              ? 'border-brand bg-brand text-white' : 'border-line bg-card text-content hover:bg-raised'}`}>
                      {on && <Check size={13} />}{v.name}
                    </button>
                  );
                })}
              </div>
            ) : null;
          })}
          <div className={hint}>Used in voice calls, on all your devices. You can also change it during a call.</div>
        </div>
      )}
      {err && <p className="text-[12.5px] text-danger" role="alert">{err}</p>}
    </div>
  );
}
