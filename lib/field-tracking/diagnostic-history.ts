import { z } from 'zod';
import type { TrackingGapDiagnostic } from './gap-diagnostics';

const id = z.string().min(1).max(128);
const at = z.string().datetime();
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const optionalTime = at.nullable();
export const diagnosticSampleSchema = z.object({
  id, sessionId: id, employeeId: id, companyId: id, observedAt: at, sessionStartedAt: at,
  attendanceStartedAt: optionalTime, heartbeatAt: optionalTime, localRetentionDropped: count,
  capture: z.object({
    deliveries: count.nullable(), fixes: count, stored: count, accepted: count, rejected: count, storageFailures: count,
    lastCallbackAt: optionalTime, lastAcceptedAt: optionalTime, firstAcceptedAt: optionalTime, lastRejectedAt: optionalTime,
    rejection: z.enum(['weak_accuracy','missing_accuracy','invalid_accuracy','invalid_latitude','invalid_longitude','invalid_timestamp',
      'future_timestamp','out_of_order_timestamp','mock_location','reported_speed_impossible','impossible_jump','stationary_noise','other']).nullable(),
    accuracy: z.number().finite().min(0).max(10000).nullable(),
  }).strict().nullable(),
  pendingPoints: count, oldestPendingAt: optionalTime,
  upload: z.object({ attempts: count, failures: count, lastAttemptAt: optionalTime, lastFailureAt: optionalTime,
    lastAcknowledgedAt: optionalTime, lastOutcome: z.enum(['attempt','offline','failed','acknowledged']),
    failureCode: z.enum(['upload_failed','server_error','session_rejected','access_denied','request_rejected','conflict','timeout',
      'rate_limited','invalid_acknowledgement','local_ack_failed']).nullable() }).strict().nullable(),
  environment: z.object({ registration: z.enum(['registered','stopped','unknown']),
    foreground: z.enum(['precise','approximate','denied','unknown']), background: z.enum(['granted','denied','unknown']),
    services: z.enum(['enabled','disabled','unknown']), foregroundService: z.literal('unobserved'), batteryOptimization: z.literal('unobserved'),
  }).strict(),
}).strict();
export type DiagnosticSample = z.infer<typeof diagnosticSampleSchema>;
export type DiagnosticHistory = { samples: DiagnosticSample[]; complete: boolean; retentionDays: number; available: boolean };
export const diagnosticBatchSchema = z.object({ samples: z.array(diagnosticSampleSchema).min(1).max(24) }).strict();
export const gapStorageEvidenceSchema = z.object({ inspectedPoints: count.max(500), usablePoints: count.max(500),
  complete: z.boolean(), checkedAt: at }).strict().refine(value => value.usablePoints <= value.inspectedPoints);
export type GapStorageEvidence = z.infer<typeof gapStorageEvidenceSchema>;
export function describeStoredGap(evidence: GapStorageEvidence): string {
  if (evidence.usablePoints > 0) return `E check: The server now holds ${evidence.usablePoints}${evidence.complete ? '' : '+'} usable fixes inside this interval. Refresh the route: recent offline uploads or an API/map omission may explain the difference. This does not establish a continuous path.`;
  return evidence.complete ? 'No usable fixes are stored inside this interval at this check. This does not identify where capture or delivery stopped.'
    : 'No usable fixes in the first 500 stored records. The inspection is partial; later records remain unchecked.';
}
export const diagnosticPageSchema = z.object({ samples: z.array(diagnosticSampleSchema).max(200), snapshot: count, total: count,
  nextCursor: count.nullable(), retentionDays: z.literal(30) });

/** Evidence at observed moments only. Absence of observations never proves a native failure. */
export function explainHistoricalGap(gap: TrackingGapDiagnostic, history: DiagnosticHistory): string[] {
  if (!history.available) return ['Historical device diagnostics unavailable. Cause remains unknown.'];
  const from = Date.parse(gap.from), to = Date.parse(gap.to);
  const samples = history.samples.filter(sample => (!gap.sessionId || sample.sessionId === gap.sessionId)
    && Date.parse(sample.observedAt) >= from && Date.parse(sample.observedAt) <= to);
  if (!samples.length) return ['No device observation in this interval. Missing callbacks, local loss and upload failure cannot be distinguished.', ...(!history.complete ? ['Diagnostic coverage is partial.'] : [])];
  const messages: string[] = [];
  if (samples.some(sample => sample.capture && (!sample.capture.lastCallbackAt
    || Date.parse(sample.observedAt) - Date.parse(sample.capture.lastCallbackAt) > 300000))) messages.push('A: A recorded observation had no recent callback. This does not establish the entire interval.');
  if (samples.some(sample => sample.capture?.lastRejectedAt && Date.parse(sample.capture.lastRejectedAt) >= from
    && Date.parse(sample.capture.lastRejectedAt) <= to && sample.capture.rejection !== 'stationary_noise')) messages.push('B: Rejected GPS fixes were recorded during this interval.');
  if (samples.some(sample => sample.pendingPoints > 0)) messages.push('C: Saved route points were waiting locally at a recorded observation.');
  if (samples.some(sample => (sample.capture?.storageFailures ?? 0) > 0)) messages.push('The segment had recorded local storage failures by an observation in this interval. Their exact times were not retained, so they cannot be assigned to the whole gap.');
  if (samples.some(sample => sample.upload?.lastFailureAt && Date.parse(sample.upload.lastFailureAt) >= from
    && Date.parse(sample.upload.lastFailureAt) <= to)) messages.push('D: An upload or local acknowledgement failure was recorded during this interval.');
  if (samples.some(sample => sample.upload?.lastAcknowledgedAt && Date.parse(sample.upload.lastAcknowledgedAt) >= from
    && Date.parse(sample.upload.lastAcknowledgedAt) <= to)) messages.push('E check: Server acknowledgement was reported. Confirm route API completeness and map evidence; acknowledgement alone does not prove display.');
  if (samples.some(sample => sample.environment.registration === 'stopped' || sample.environment.foreground === 'denied'
    || sample.environment.background === 'denied' || sample.environment.services === 'disabled')) messages.push('A device observation reported a stopped registration, denied permission or disabled location.');
  if (!messages.length) messages.push('Device observations exist, but they do not establish why this route interval is missing.');
  if (!history.complete || samples.some(sample => sample.localRetentionDropped > 0)) messages.push('Diagnostic coverage is partial; retained observations cannot reconstruct missing history.');
  return messages;
}

export function firstFixLatency(sample: DiagnosticSample): number | null {
  if (!sample.attendanceStartedAt || !sample.capture?.firstAcceptedAt) return null;
  const seconds = (Date.parse(sample.capture.firstAcceptedAt) - Date.parse(sample.attendanceStartedAt)) / 1000;
  return seconds >= 0 && Number.isFinite(seconds) ? Math.round(seconds) : null;
}
