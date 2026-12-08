import { readCaptureDiagnostics, type CaptureDiagnostics } from './capture-diagnostics';
import type { UploadDiagnostics } from './upload-diagnostics';

/** Local end-of-segment evidence, not a continuous timeline or a cause verdict. */
export type CaptureArchive = {
  sessionId: string;
  recordedAt: string;
  capture: CaptureDiagnostics;
  upload?: UploadDiagnostics | null;
};

const reasons = new Set(['weak_accuracy', 'missing_accuracy', 'invalid_accuracy', 'invalid_latitude', 'invalid_longitude',
  'invalid_timestamp', 'future_timestamp', 'out_of_order_timestamp', 'mock_location', 'reported_speed_impossible',
  'impossible_jump', 'stationary_noise', 'other']);

export function makeCaptureArchive(raw: string | null, sessionId: string, recordedAt: string): CaptureArchive | null {
  if (!raw || !sessionId || !Number.isFinite(Date.parse(recordedAt))) return null;
  try {
    const value = JSON.parse(raw);
    if (!value || value.sessionId !== sessionId || !['receivedFixes', 'callbacks', 'stored', 'accepted', 'rejected', 'coalesced', 'storageFailures']
      .every(key => Number.isSafeInteger(value[key]) && value[key] >= 0)) return null;
    const capture = readCaptureDiagnostics(raw, sessionId);
    // Never persist arbitrary exception text, credentials or coordinates in summaries.
    if (capture.lastRejectedReason && !reasons.has(capture.lastRejectedReason)) capture.lastRejectedReason = 'other';
    return { sessionId, recordedAt: new Date(recordedAt).toISOString(), capture };
  } catch { return null; }
}

export function readCaptureArchive(raw: string, sessionId: string): CaptureArchive | null {
  try {
    const value = JSON.parse(raw);
    if (value?.sessionId !== sessionId || typeof value.recordedAt !== 'string') return null;
    return makeCaptureArchive(JSON.stringify(value.capture), sessionId, value.recordedAt);
  } catch { return null; }
}
