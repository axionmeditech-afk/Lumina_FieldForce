import type { AttendanceRecord } from './types';

export function isSystemAttendanceClose(record: Pick<AttendanceRecord, 'actionSource'>): boolean {
  return record.actionSource === 'shift_cutoff' || record.actionSource === 'workspace_change' || record.actionSource === 'account_deactivation';
}

export function systemAttendanceReviewLabel(status: AttendanceRecord['approvalStatus'] | null): string {
  return status === 'approved' ? 'HR approved' : status === 'rejected' ? 'HR rejected' : 'Needs HR review';
}

/** Display gate only; final worked-hours/payroll rules remain with HR. */
export function attendanceTimeReviewWarning(records: AttendanceRecord[]): string | null {
  const unresolved = records.filter(record => isSystemAttendanceClose(record)
    && (record.approvalStatus !== 'approved' || record.requiresReview));
  if (unresolved.some(record => record.approvalStatus === 'rejected')) return 'Review rejected';
  return unresolved.length ? 'Needs HR review' : null;
}
