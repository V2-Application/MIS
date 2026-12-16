/* Report Snapshots - one report's schedule, saved as a Dump Scheduler job.
 * Backend: PUT / DELETE /report-snapshots/reports/:id/schedule, app/report_snapshot/schedule.py. */
import React from 'react';
import ScheduleDialog, { lbl } from '../schedule/ScheduleDialog';
import { rsSetSchedule, rsRemoveSchedule } from '../../services/reportSnapshotApi';

export default function ScheduleForm({ report, schedule, canEdit, onClose, onSaved }) {
  return (
    <ScheduleDialog name={report.REPORT_NAME} schedule={schedule} canEdit={canEdit} onClose={onClose}
      denyTitle="You need the Report Snapshots edit and Dump Scheduler manage permissions"
      detailsHint="what is copied, and where it runs" onTimeout="fail and keep the last good copy"
      // A master is not built from the day's sale and stock, so there is nothing to wait for.
      defaultWait={report.CATEGORY === 'Masters' ? 0 : 120}
      details={(
        <div><span className={lbl}>Report</span>
          <div className="text-xs text-gray-700 font-mono leading-snug">{report.VIEW_SCHEMA}.{report.VIEW_NAME}<br />→ {report.TARGET_SCHEMA}.{report.TARGET_TABLE}</div></div>
      )}
      onSave={b => rsSetSchedule(report.REPORT_ID, b).then(({ data }) => onSaved(data.schedules))}
      onRemove={() => rsRemoveSchedule(report.REPORT_ID).then(({ data }) => onSaved(data.schedules))} />
  );
}
