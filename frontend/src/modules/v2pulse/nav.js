/* V2Pulse module - its on/off switch.

   Kept in its own tiny file so App.jsx only imports a constant: the module's pages stay in their own
   lazy chunk (index.jsx), so the host bundle does not grow.

   No sidebar entry since 28-Dec-2026 (user): the pages open by URL only (v2pulse:view / v2pulse:admin,
   listed in Role Management under "Pages with a route but no menu entry").

   ON by default since 09-Dec-2026: the /v2pulse routes are registered. VITE_FEATURE_V2PULSE=false at
   BUILD time removes them, and FEATURE_V2PULSE=false on the server makes /api/v2pulse/* a 404. */
export const V2PULSE_ON = String(import.meta.env.VITE_FEATURE_V2PULSE ?? 'true').toLowerCase() !== 'false';
