import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import App from './App.jsx';
import './index.css';

/* StrictMode is OFF by default, for the same reason HMR is (see vite.config.js).

   This dev server is what people actually USE — deploy.ps1 starts the frontend with
   `npm run dev`, so React's development build is the one serving dfs.v2retail.net.
   In development React 18 StrictMode deliberately invokes every effect TWICE on mount
   to surface missing cleanups. In a real deployment that never happens, because a
   production build makes StrictMode a no-op. Here there is no production build, so the
   double-invoke is live for every user, on every page, in normal use.

   It is invisible until an effect's fetch is expensive. MEASURED on AKS_WH_L, 12-16 Sep
   2026: the Variant KPI report's three loaders each ran twice per mount — same query
   hash, 0-3 s apart, on two connections, both executing to completion.
     /sf-var-combined/result   54% of heavy queries duplicated
     /sf-var-combined/totals   60%   (~13 min and ~9 GB scanned, each)
     /sf-var-combined/summary  93%
   13.7 of that warehouse's 56.4 attributed credits over those five days — about $10/day —
   was the same answer computed twice and one copy thrown away.

   Set VITE_STRICT=1 to get it back for a session where you want the effect-cleanup
   warnings. It is worth doing after touching a data-loading effect; it is not worth
   leaving on while a 9 GB aggregate is a mount away. */
const strict = import.meta.env.VITE_STRICT === '1' || import.meta.env.VITE_STRICT === 'true';

const tree = (
  <BrowserRouter>
    <App />
  </BrowserRouter>
);

ReactDOM.createRoot(document.getElementById('root')).render(
  strict ? <React.StrictMode>{tree}</React.StrictMode> : tree
);
