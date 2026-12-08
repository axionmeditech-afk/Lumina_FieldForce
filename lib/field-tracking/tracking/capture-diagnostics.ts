/** Bounded, coordinate-free counters for the current native capture session. */
export type CaptureDiagnostics = {
  sessionId: string;
  receivedFixes: number;
  callbacks: number;
  /** Native deliveries are batches; callbacks above is the legacy native-fix count. */
  deliveryCount: number | null;
  deliveryCountingSince: string | null;
  stored: number;
  accepted: number;
  rejected: number;
  coalesced: number;
  storageFailures: number;
  lastStorageOutcome: 'stored' | 'failed' | null;
  lastCallbackAt: string | null;
  lastFixAt: string | null;
  lastAcceptedAt: string | null;
  firstAcceptedAt: string | null;
  lastRejectedAt: string | null;
  lastRejectedReason: string | null;
  lastRejectedAccuracy: number | null;
};

export function readCaptureDiagnostics(raw: string | null, sessionId: string): CaptureDiagnostics {
  const empty: CaptureDiagnostics = {
    sessionId, receivedFixes: 0, callbacks: 0, stored: 0, accepted: 0, rejected: 0, coalesced: 0,
    deliveryCount: 0, deliveryCountingSince: null,
    storageFailures: 0, lastStorageOutcome: null, lastCallbackAt: null, lastFixAt: null, lastAcceptedAt: null,
    firstAcceptedAt: null, lastRejectedAt: null, lastRejectedReason: null, lastRejectedAccuracy: null,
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
      deliveryCount: Number.isSafeInteger(value.deliveryCount) && value.deliveryCount != null && value.deliveryCount >= 0 ? value.deliveryCount : null,
      deliveryCountingSince: validIso(value.deliveryCountingSince),
      rejected: value.rejected, coalesced: value.coalesced, storageFailures: value.storageFailures,
      lastStorageOutcome: value.lastStorageOutcome === 'stored' || value.lastStorageOutcome === 'failed' ? value.lastStorageOutcome : null,
      lastCallbackAt: validIso(value.lastCallbackAt), lastFixAt: validIso(value.lastFixAt),
      lastAcceptedAt: validIso(value.lastAcceptedAt),
      firstAcceptedAt: validIso(value.firstAcceptedAt), lastRejectedAt: validIso(value.lastRejectedAt),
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

export function recordNativeDelivery(current: CaptureDiagnostics, receivedAt: number): CaptureDiagnostics {
  if (!Number.isFinite(receivedAt) || receivedAt <= 0 || receivedAt > 8.64e15) return current;
  const at = new Date(receivedAt).toISOString();
  return { ...current, deliveryCount: increment(current.deliveryCount ?? 0),
    deliveryCountingSince: current.deliveryCountingSince ?? at, lastCallbackAt: at };
}

export function recordCaptureDiagnostic(
  current: CaptureDiagnostics,
  input: { source?: 'action' | 'background' | 'foreground'; deliveryRecorded?: boolean; callbackAt: number; fixAt: number; accuracy: number | null; rejectionReason: string | null;
    outcome: 'stored' | 'coalesced' | 'invalid' | 'storage_failed' },
): CaptureDiagnostics {
  const accepted = input.outcome === 'stored' && !input.rejectionReason;
  const delivery = input.source !== 'action' && !input.deliveryRecorded ? recordNativeDelivery(current, input.callbackAt) : current;
  return {
    ...delivery,
    receivedFixes: increment(current.receivedFixes),
    callbacks: input.source === 'action' ? current.callbacks : increment(current.callbacks),
    stored: input.outcome === 'stored' ? increment(current.stored) : current.stored,
    accepted: accepted ? increment(current.accepted) : current.accepted,
    rejected: input.rejectionReason ? increment(current.rejected) : current.rejected,
    coalesced: input.outcome === 'coalesced' ? increment(current.coalesced) : current.coalesced,
    storageFailures: input.outcome === 'storage_failed' ? increment(current.storageFailures) : current.storageFailures,
    lastStorageOutcome: input.outcome === 'storage_failed' ? 'failed' : input.outcome === 'stored' ? 'stored' : current.lastStorageOutcome,
    lastCallbackAt: delivery.lastCallbackAt,
    lastFixAt: Number.isFinite(input.fixAt) && Math.abs(input.fixAt) <= 8.64e15 ? new Date(input.fixAt).toISOString() : null,
    lastAcceptedAt: accepted ? new Date(input.fixAt).toISOString() : current.lastAcceptedAt,
    // Older diagnostics with accepted fixes cannot establish the first fix time.
    firstAcceptedAt: accepted && current.accepted === 0 ? new Date(input.fixAt).toISOString() : current.firstAcceptedAt,
    lastRejectedAt: input.rejectionReason && Number.isFinite(input.callbackAt) && input.callbackAt > 0 && input.callbackAt <= 8.64e15 ? new Date(input.callbackAt).toISOString() : current.lastRejectedAt,
    lastRejectedReason: input.rejectionReason?.slice(0, 64) ?? current.lastRejectedReason,
    lastRejectedAccuracy: input.rejectionReason ? finite(input.accuracy) : current.lastRejectedAccuracy,
  };
}
