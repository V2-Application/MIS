/**
 * The three MIS pages that used to be reached through the planning app's AkashModule hub.
 * Importing that hub pulled every planning page into the bundle, so the MIS app mounts
 * them from here instead. The pages themselves are unchanged.
 */
import React from 'react';
import InfoNote from '../components/InfoNote';
import StoreMaster from './StoreMaster';
import PlanLive360 from './PlanLive360';

function PageWithNote({ note, children }) {
  return (
    <div className='flex flex-col h-full min-h-0 gap-3'>
      <div className='shrink-0 px-3 py-2 rounded-lg
                      border border-sky-200 dark:border-sky-500/30 bg-sky-50/70 dark:bg-sky-500/[0.07]'>
        <InfoNote label='About this page' tone='sky' storageKey='aks.pageNote'>
          <span className='text-slate-600 dark:text-slate-400'>{note}</span>
        </InfoNote>
      </div>
      <div className='flex-1 min-h-0 flex flex-col'>{children}</div>
    </div>
  );
}

/** MIS Store Master: the MIS team's own 24-column workbook (AKS_SILVER.SLV_MIS_STORE_MASTER). */
export function MisStoreMaster() {
  return <StoreMaster variant='mis' />;
}

/** Plan Live 360: read-only view of all four monthly plans on one key (/api/aks-plan360). */
export function MisPlanLive360() {
  return (
    <PageWithNote note={
      <>Reads the <strong>newest save of each plan independently</strong> — the newest saved
      month plan, the latest accepted space save per month, and whatever the monthly
      transfer-in and purchase engines last wrote. Those are four separate clocks, so the
      banner at the top says when the sale plan on screen is <em>not</em> the one
      transfer-in and purchase were computed from. A <strong>blank cell means that plan has
      no row for that store-category</strong>; 0.00 means the plan says zero. Sale months are
      fiscal and transfer-in months are calendar, so the two sale columns cover overlapping
      but not identical windows and are not expected to tie exactly.</>
    }><PlanLive360 /></PageWithNote>
  );
}
