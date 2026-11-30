import React from 'react';
import { Info, EyeOff } from 'lucide-react';

/* ============================================================================
   ShowDetails — ONE toggle for the explanatory chrome on every uploader.
   ----------------------------------------------------------------------------
   WHY THIS EXISTS
   An uploader panel had stacked up six blocks of prose above the drop zone: the
   hub's paragraph, the slug/table strip, the page's own note, the blue
   description header, and the mode banner. On a laptop the thing you came to use
   — the drop zone and the grid — was below the fold. The words are worth having
   the first time and are noise the fiftieth, so they are now behind a switch
   rather than deleted.

   DEFAULT IS OFF: upload + data are what the page is for; everything else is
   opt-in. The choice is remembered per browser, so it survives a reload.

   WHY A WINDOW EVENT AND NOT CONTEXT
   Consumers are scattered across the shared BulkUpload component, the hub, and
   individual pages — and in the hub several uploaders are mounted at once
   (inactive ones are display:none so their state survives a switch). A provider
   high enough to cover all of them would have to wrap the router, and every page
   that renders BulkUpload outside that tree would silently miss it. A
   storage-backed value plus a same-tab broadcast has no such tree requirement:
   any component anywhere calls the hook and stays in step.

   `storage` alone is NOT enough — the browser fires it only in OTHER tabs, never
   the one that wrote. The custom event covers this tab; the storage listener
   covers the others.
   ========================================================================== */

// The hook, its storage key and its broadcast are in useShowDetails.js: this file
// exports only the button, so Fast Refresh can hot-patch it instead of reloading the
// app. Consumers import the hook from there directly - re-exporting it here would put
// a non-component back in this module's export list and undo the whole point.
import { useShowDetails } from './useShowDetails';

/**
 * The switch itself. Drop it in any panel header — every instance drives the
 * same value, so which one the operator clicks does not matter.
 */
export function DetailsToggle({ className = '', tone = 'light' }) {
  const [show, setShow] = useShowDetails();
  const light = tone === 'light';
  return (
    <button
      type='button'
      onClick={(e) => { e.stopPropagation(); setShow(s => !s); }}
      title={show
        ? 'Hide the descriptions and notes — leaves upload and data'
        : 'Show the descriptions and notes for this uploader'}
      className={`shrink-0 inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-medium transition ${
        light
          ? 'text-slate-500 hover:text-slate-700 hover:bg-slate-100 border border-slate-200'
          : 'text-white/80 hover:text-white hover:bg-white/15 border border-white/25'
      } ${className}`}
    >
      {show ? <EyeOff size={10} /> : <Info size={10} />}
      {show ? 'Hide details' : 'Details'}
    </button>
  );
}
