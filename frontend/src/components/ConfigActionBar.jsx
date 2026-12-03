import React from 'react';
import { Save, Loader2 } from 'lucide-react';
import { pageCan, pageDenyTitle } from '../services/permGate';

// Bottom action bar for every tab of the Sale Plan Configuration pages.
//
// ONE COMPONENT, TEN TABS. Reset and Save used to sit in each tab's own header or
// FY strip, in four slightly different shapes. They are the same two buttons doing
// the same two things, so they are defined once here and rendered at the BOTTOM of
// each tab, after the grid — where the user ends up once they have finished typing.
//
// The Save button turns AMBER while `dirty` is true. That is the only cue these
// pages have left: none of them auto-save any more, so a blue Save means the screen
// and the server agree, and an amber one means edits are still only in the browser.
//
// The permission is checked here rather than by each caller, so a tab cannot forget
// it: `pageCan('manage')` resolves against the page the user is actually on, which
// is how the AKASH mirror gets its own aks_* rights without a second code path.
export default function ConfigActionBar({
  onReset, onSave, dirty = false, saving = false, disabled = false,
  resetLabel = 'Reset', note = null, action = 'manage',
}) {
  // `action`: 'manage' for creating, 'edit' for saving changes to something that exists.
  const canManage = pageCan(action);
  return (
    <div className="flex items-center justify-end gap-2 flex-wrap pb-1">
      {note && <span className="text-[10.5px] text-gray-400 mr-auto">{note}</span>}
      {dirty && (
        <span className="text-xs font-semibold text-amber-600 mr-2">Unsaved changes</span>
      )}
      {onReset && (
        <button onClick={onReset} disabled={disabled || saving}
          className="px-3 py-1.5 border border-gray-300 text-gray-600 text-xs font-semibold rounded-lg hover:bg-gray-50 disabled:opacity-40 transition">
          {resetLabel}
        </button>
      )}
      <button title={!canManage ? pageDenyTitle(action) : undefined}
        onClick={onSave} disabled={disabled || saving || !canManage}
        className={`flex items-center gap-1.5 px-4 py-1.5 text-white text-xs font-semibold rounded-lg disabled:opacity-50 transition ${
          dirty ? 'bg-amber-600 hover:bg-amber-700' : 'bg-blue-600 hover:bg-blue-700'}`}>
        {saving ? <Loader2 size={12} className="animate-spin" /> : <Save size={12} />}
        Save
      </button>
    </div>
  );
}
