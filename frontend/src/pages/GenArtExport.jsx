/* Gen Art Export (/gen-art-export, 18-Dec-2026): the Variant Art Export page at generic article level -
 * rows of ST-MJ-GEN-CLR-RETAIL for uploaded colour (+ optional store, generic article). It replaced the old
 * view-based Gen Art Export (/sf-mis-gen-export). Backend: app/api/variant_export.py (gen_router). */
import React from 'react';
import VariantArtExport from './VariantArtExport';

export default function GenArtExport() {
  return <VariantArtExport kind="gen" />;
}
