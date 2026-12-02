/** Bounded, coordinate-free counters for the current native capture session. */
export type CaptureDiagnostics = {
  sessionId: string;
  receivedFixes: number;
  callbacks: number;
  stored: number;
  accepted: number;
  rejected: number;
  coalesced: number;
  storageFailures: number;
  lastCallbackAt: string | null;
  lastFixAt: string | null;
  lastAcceptedAt: string | null;
  lastRejectedReason: string | null;
  lastRejectedAccuracy: number | null;
};

export function readCaptureDiagnostics(raw: string | null, sessionId: string): CaptureDiagnostics {
  const empty: CaptureDiagnostics = {
    sessionId, receivedFixes: 0, callbacks: 0, stored: 0, accepted: 0, rejected: 0, coalesced: 0,
    storageFailures: 0, lastCallbackAt: null, lastFixAt: null, lastAcceptedAt: null,
    lastRejectedReason: null, lastRejectedAccuracy: null,
  };
  if (!raw) return empty;
  try {
    const value = JSON.parse(raw) as CaptureDiagnostics;
    if (value.sessionId !== sessionId) return empty;
    for (const key of ['receivedFixes', 'callbacks', 'stored', 'accepted', 'rejected', 'coalesced', 'storageFailures'] as const) {
      if (!Number.isSafeInteger(value[key]) || value[key] < 0) return empty;
    }
    // Pick fields explicitly; never copy arbitrary payloads or location data.
    return {
      ...empty, receivedFixes: value.receivedFixes, callbacks: value.callbacks, stored: value.stored, accepted: value.accepted,
      rejected: value.rejected, coalesced: value.coalesced, storageFailures: value.storageFailures,
      lastCallbackAt: validIso(value.lastCallbackAt), lastFixAt: validIso(value.lastFixAt),
      lastAcceptedAt: validIso(value.lastAcceptedAt),
      lastRejectedReason: typeof value.lastRejectedReason === 'string' ? value.lastRejectedReason.slice(0, 64) : null,
      lastRejectedAccuracy: finite(value.lastRejectedAccuracy),
    };
  } catch { return empty; }
}

function validIso(value: unknown): string | null {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
}
function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
const increment = (value: number) => Math.min(Number.MAX_SAFE_INTEGER, value + 1);

export function recordCaptureDiagnostic(
  current: CaptureDiagnostics,
  input: { source?: 'action' | 'background' | 'foreground'; callbackAt: number; fixAt: number; accuracy: number | null; rejectionReason: string | null;
    outcome: 'stored' | 'coalesced' | 'invalid' | 'storage_failed' },
): CaptureDiagnostics {
  const accepted = input.outcome === 'stored' && !input.rejectionReason;
  return {
    ...current,
    receivedFixes: increment(current.receivedFixes),
    callbacks: input.source === 'action' ? current.callbacks : increment(current.callbacks),
    stored: input.outcome === 'stored' ? increment(current.stored) : current.stored,
    accepted: accepted ? increment(current.accepted) : current.accepted,
    rejected: input.rejectionReason ? increment(current.rejected) : current.rejected,
    coalesced: input.outcome === 'coalesced' ? increment(current.coalesced) : current.coalesced,
    storageFailures: input.outcome === 'storage_failed' ? increment(current.storageFailures) : current.storageFailures,
    lastCallbackAt: input.source === 'action' ? current.lastCallbackAt : new Date(input.callbackAt).toISOString(),
    lastFixAt: Number.isFinite(input.fixAt) && Math.abs(input.fixAt) <= 8.64e15 ? new Date(input.fixAt).toISOString() : null,
    lastAcceptedAt: accepted ? new Date(input.fixAt).toISOString() : current.lastAcceptedAt,
    lastRejectedReason: input.rejectionReason?.slice(0, 64) ?? current.lastRejectedReason,
    lastRejectedAccuracy: input.rejectionReason ? finite(input.accuracy) : current.lastRejectedAccuracy,
  };
}
