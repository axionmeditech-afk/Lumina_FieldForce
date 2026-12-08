import { FieldRequestError } from '../request-error';

export type UploadFailureCode = 'upload_failed' | 'server_error' | 'session_rejected' | 'access_denied' | 'request_rejected'
  | 'conflict' | 'timeout' | 'rate_limited' | 'invalid_acknowledgement' | 'local_ack_failed';
const failureCodes: UploadFailureCode[] = ['upload_failed', 'server_error', 'session_rejected', 'access_denied', 'request_rejected',
  'conflict', 'timeout', 'rate_limited', 'invalid_acknowledgement', 'local_ack_failed'];
export type UploadDiagnosticEvent = { at: string } & (
  { kind: 'attempt' | 'offline' } | { kind: 'failed'; code: UploadFailureCode }
  | { kind: 'acknowledged'; committedAt: string; accepted: number; rejected: number }
);
export type UploadDiagnostics = {
  sessionId: string; countingSince: string; lastObservedAt: string;
  attempts: number; failures: number; acknowledgedBatches: number; acceptedPoints: number; rejectedPoints: number; offlineObservations: number;
  lastOutcome: UploadDiagnosticEvent['kind']; lastAttemptAt: string | null; lastFailureAt: string | null;
  lastFailureCode: UploadFailureCode | null; lastAcknowledgedAt: string | null;
};
const counts = ['attempts', 'failures', 'acknowledgedBatches', 'acceptedPoints', 'rejectedPoints', 'offlineObservations'] as const;
const validTime = (value: unknown): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value)) && Date.parse(value) > 0;
const time = (value: unknown) => validTime(value) ? new Date(value).toISOString() : null;

export function readUploadDiagnostics(raw: string | null, sessionId: string): UploadDiagnostics | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw);
    if (!value || value.sessionId !== sessionId || !validTime(value.countingSince) || !validTime(value.lastObservedAt)
      || !counts.every(key => Number.isSafeInteger(value[key]) && value[key] >= 0)
      || !['attempt', 'offline', 'failed', 'acknowledged'].includes(value.lastOutcome)) return null;
    return { sessionId, countingSince: time(value.countingSince)!, lastObservedAt: time(value.lastObservedAt)!,
      attempts: value.attempts, failures: value.failures, acknowledgedBatches: value.acknowledgedBatches,
      acceptedPoints: value.acceptedPoints, rejectedPoints: value.rejectedPoints, offlineObservations: value.offlineObservations,
      lastOutcome: value.lastOutcome, lastAttemptAt: time(value.lastAttemptAt), lastFailureAt: time(value.lastFailureAt),
      lastFailureCode: failureCodes.includes(value.lastFailureCode) ? value.lastFailureCode : null, lastAcknowledgedAt: time(value.lastAcknowledgedAt) };
  } catch { return null; }
}

export function recordUploadDiagnostic(raw: string | null, sessionId: string, event: UploadDiagnosticEvent): UploadDiagnostics {
  if (!sessionId || !validTime(event.at) || !['attempt', 'offline', 'failed', 'acknowledged'].includes(event.kind)) throw Error('invalid_upload_diagnostic');
  const at = time(event.at)!;
  const current = readUploadDiagnostics(raw, sessionId) ?? {
    sessionId, countingSince: at, lastObservedAt: at, attempts: 0, failures: 0, acknowledgedBatches: 0, acceptedPoints: 0,
    rejectedPoints: 0, offlineObservations: 0, lastOutcome: event.kind, lastAttemptAt: null, lastFailureAt: null,
    lastFailureCode: null, lastAcknowledgedAt: null,
  };
  const result: UploadDiagnostics = { ...current, lastObservedAt: at, lastOutcome: event.kind };
  const add = (value: number, amount = 1) => Math.min(Number.MAX_SAFE_INTEGER, value + amount);
  if (event.kind === 'attempt') { result.attempts = add(result.attempts); result.lastAttemptAt = at; }
  if (event.kind === 'offline') result.offlineObservations = add(result.offlineObservations);
  if (event.kind === 'failed') {
    if (!failureCodes.includes(event.code)) throw Error('invalid_upload_diagnostic');
    result.failures = add(result.failures); result.lastFailureAt = at; result.lastFailureCode = event.code;
  }
  if (event.kind === 'acknowledged') {
    if (!validTime(event.committedAt) || ![event.accepted, event.rejected].every(value => Number.isSafeInteger(value) && value >= 0)) throw Error('invalid_upload_diagnostic');
    result.acknowledgedBatches = add(result.acknowledgedBatches); result.lastAcknowledgedAt = time(event.committedAt);
    result.acceptedPoints = add(result.acceptedPoints, event.accepted); result.rejectedPoints = add(result.rejectedPoints, event.rejected);
  }
  return result;
}

/** No response body, URL, token, coordinates or arbitrary error message is retained. */
export function uploadFailureCode(error: unknown, localAcknowledgement = false): UploadFailureCode {
  if (localAcknowledgement) return 'local_ack_failed';
  if (error instanceof Error && ['invalid_server_acknowledgement', 'server_acknowledged_zero_points'].includes(error.message)) return 'invalid_acknowledgement';
  if (!(error instanceof FieldRequestError) || error.status == null) return 'upload_failed';
  if (error.status === 401) return 'session_rejected';
  if (error.status === 403) return 'access_denied';
  if (error.status === 409) return 'conflict';
  if (error.status === 408) return 'timeout';
  if (error.status === 429) return 'rate_limited';
  return error.status >= 500 ? 'server_error' : 'request_rejected';
}

export function validateUploadAcknowledgement(value: unknown, requested: readonly string[]): {
  accepted: string[]; rejected: { pointId: string; reason: string }[]; committedAt: string;
} {
  const data = value as { accepted?: unknown; rejected?: unknown; committedAt?: unknown } | null;
  const invalid = () => { throw Error('invalid_server_acknowledgement'); };
  if (!data || !Array.isArray(data.accepted) || !Array.isArray(data.rejected) || !validTime(data.committedAt)) return invalid();
  const wanted = new Set(requested), seen = new Set<string>();
  const readId = (item: unknown): string => {
    const id = (item as { pointId?: unknown } | null)?.pointId;
    if (typeof id !== 'string' || !wanted.has(id) || seen.has(id)) return invalid();
    seen.add(id); return id;
  };
  const accepted = data.accepted.map(readId);
  const rejected = data.rejected.map((item: unknown) => {
    const pointId = readId(item), reason = (item as { reason?: unknown }).reason;
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 128) return invalid();
    return { pointId, reason: reason === 'sequence_conflict' ? reason : 'rejected' };
  });
  if (!seen.size) throw Error('server_acknowledged_zero_points');
  return { accepted, rejected, committedAt: time(data.committedAt)! };
}

export function uploadOutcomeLabel(summary: UploadDiagnostics): string {
  if (summary.lastOutcome === 'acknowledged') return 'Server acknowledgement recorded';
  if (summary.lastOutcome === 'attempt') return 'Attempt started; outcome not recorded';
  if (summary.lastOutcome === 'offline') return 'Offline when last checked';
  const labels: Record<UploadFailureCode, string> = {
    upload_failed: 'Upload failed; cause unclassified', server_error: 'Server error', session_rejected: 'Sign-in rejected',
    access_denied: 'Tracking access denied', request_rejected: 'Request rejected', conflict: 'Server conflict',
    timeout: 'Request timed out', rate_limited: 'Server asked to slow down', invalid_acknowledgement: 'Invalid server acknowledgement',
    local_ack_failed: 'Server replied; local acknowledgement failed',
  };
  return summary.lastFailureCode ? labels[summary.lastFailureCode] : 'Failure recorded; cause unknown';
}
