/* V2Pulse module - its sidebar entry and its on/off switch.

   Kept in its own tiny file so config/navTree.jsx and App.jsx only import a constant and an icon:
   the module's pages stay in their own lazy chunk (index.jsx), so the host bundle does not grow.

   ON by default since 09-Dec-2026 (owner's choice, so production needs no .env change): the menu entry
   shows and the /v2pulse routes are registered. VITE_FEATURE_V2PULSE=false at BUILD time switches it off
   (no menu entry, no route), and FEATURE_V2PULSE=false on the server makes /api/v2pulse/* a 404. */
import { Activity } from 'lucide-react';

export const V2PULSE_ON = String(import.meta.env.VITE_FEATURE_V2PULSE ?? 'true').toLowerCase() !== 'false';

// One permission module, 'v2pulse': view opens the library, reports and masters; admin the catalogue admin.
// Role Management draws it as one row (config/permissionTree.js reads this node).
export const V2PULSE_NAV = {
  label: 'V2Pulse', icon: Activity, perm: 'v2pulse:view', defaultOpen: false, children: [
    { to: '/v2pulse/reports', label: 'Report Library', icon: Activity, perm: 'v2pulse:view' },
    { to: '/v2pulse/masters', label: 'Masters Library', icon: Activity, perm: 'v2pulse:view' },
    { to: '/v2pulse/admin',   label: 'Catalogue Admin', icon: Activity, perm: 'v2pulse:admin' },
  ],
};
