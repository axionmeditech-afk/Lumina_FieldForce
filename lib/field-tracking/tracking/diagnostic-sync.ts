import { getCurrentUser } from '@/lib/storage';
import { getMyTrackingIdentity, uploadDiagnosticSamples } from '../api';
import { FieldRequestError } from '../request-error';
import { getDiagnosticOwners, getPendingDiagnosticSamples, acknowledgeDiagnosticSamples } from './diagnostic-database';

let running: Promise<void> | null = null, nextAttempt = 0;
/** Independent of location upload/heartbeat success. Unsupported servers retain the queue. */
export function syncFieldDiagnosticOutbox(force = false): Promise<void> {
  if (running) return running;
  const now = Date.now();
  if (!force && nextAttempt > now && nextAttempt - now <= 600000) return Promise.resolve();
  nextAttempt = now + 60000;
  running = run().finally(() => { running = null; });
  return running;
}
async function run(): Promise<void> {
  try {
    const user = await getCurrentUser(); if (!user) return;
    const pendingOwners = await getDiagnosticOwners(); if (!pendingOwners.length) return;
    let owners = [user.id];
    if (pendingOwners.some(owner => owner !== user.id)) {
      try {
        const proof = await getMyTrackingIdentity(user.id);
        if (Array.isArray(proof.aliases) && proof.aliases.includes(user.id) && proof.aliases.every(id => typeof id === 'string' && id)) owners = proof.aliases;
      } catch { /* Current-owner telemetry may still retry; historical owners remain queued. */ }
    }
    for (let batch = 0; batch < 4; batch++) {
      if ((await getCurrentUser())?.id !== user.id) return;
      const samples = await getPendingDiagnosticSamples(owners); if (!samples.length) return;
      const response = await uploadDiagnosticSamples(samples, user.id);
      if (!Array.isArray(response?.acknowledged) || !response.acknowledged.length
        || new Set(response.acknowledged).size !== response.acknowledged.length
        || response.acknowledged.some(id => !samples.some(sample => sample.id === id))
        || typeof response.receivedAt !== 'string' || !Number.isFinite(Date.parse(response.receivedAt))) return;
      // Delayed acknowledgement still belongs to these immutable original samples.
      await acknowledgeDiagnosticSamples(response.acknowledged, response.receivedAt);
    }
  } catch (error) {
    if (error instanceof FieldRequestError && [404,405].includes(error.status ?? 0)) nextAttempt = Date.now() + 600000;
    // Optional telemetry failure never rejects capture, attendance or point upload.
  }
}
