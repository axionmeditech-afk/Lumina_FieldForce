import { makeCaptureArchive } from './capture-archive';

const SILENCE_MS = 5 * 60_000;
const RETRY_MS = 5 * 60_000;
type Attempt = { sessionId: string; callbackAt: string | null; at: number; attempts: number; registered?: boolean };
export type NativeRecoveryDecision = { action: 'keep' | 'start' | 'restart' | 'defer' | 'wait' | 'blocked'; attempt?: Attempt; message?: string; callbackObserved?: boolean };

/** Registration is not callback evidence. Repair only while visible, with durable
 * per-segment limits; new native deliveries re-arm the budget. Never use GPS
 * movement or an upload acknowledgement as the liveness signal. */
export function decideNativeRecovery(input: { sessionId: string; startedAt: string; captureRaw: string | null;
  attemptRaw: string | null; now: number; registered: boolean; visible: boolean; explicit: boolean }): NativeRecoveryDecision {
  const capture = makeCaptureArchive(input.captureRaw, input.sessionId, new Date(input.now).toISOString())?.capture;
  const callbackAt = capture?.lastCallbackAt ?? null;
  let previous: Attempt | null = null;
  try { const parsed = JSON.parse(input.attemptRaw || 'null');
    if (parsed?.sessionId === input.sessionId && parsed.callbackAt === callbackAt && Number.isFinite(parsed.at)
      && Number.isInteger(parsed.attempts) && parsed.attempts >= 1) previous = parsed;
  } catch { /* Unknown older state cannot be treated as successful recovery. */ }
  const attempt = () => ({ sessionId: input.sessionId, callbackAt, at: input.now, attempts: input.explicit ? 1 : Math.min(2, (previous?.attempts ?? 0) + 1) });
  const retryGate = (): NativeRecoveryDecision | undefined => {
    if (previous && (input.now < previous.at || input.now - previous.at < RETRY_MS)) return { action: 'wait', message: 'Tracking recovery is waiting for location updates. Check tracking setup if this continues.' };
    if (previous && previous.attempts >= 2) return { action: 'blocked', message: 'Location updates are still missing after recovery. Check device location and battery settings, then tap Retry tracking.' };
  };
  if (input.explicit || !input.registered) {
    if (!input.visible) return { action: 'defer', message: 'Open attendance while the app is visible to restart tracking. Saved points are retained.' };
    // One immediate repair of a registration known to have succeeded and then
    // disappeared. Failed starts still observe cooldown, and a second loss is
    // bounded until callbacks resume or the employee explicitly retries.
    const newlyLostRegistration = previous?.registered === true && previous.attempts < 2 && input.now >= previous.at;
    if (!input.explicit && !newlyLostRegistration) { const gate = retryGate(); if (gate) return gate; }
    return { action: input.registered ? 'restart' : 'start', attempt: attempt() };
  }
  const anchor = Date.parse(callbackAt || input.startedAt);
  if (!Number.isFinite(anchor)) return { action: 'keep', callbackObserved: false };
  if (anchor > input.now) return { action: 'blocked', message: 'Device clock changed. Check automatic date/time and retry tracking.' };
  if (input.now - anchor < SILENCE_MS) return { action: 'keep', callbackObserved: Boolean(callbackAt) };
  if (!input.visible) return { action: 'defer', message: 'Location updates are delayed. Open attendance to recover tracking.' };
  const gate = retryGate(); if (gate) return gate;
  return { action: 'restart', attempt: attempt() };
}
