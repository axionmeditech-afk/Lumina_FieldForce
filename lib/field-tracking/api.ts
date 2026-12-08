import { getPreferredApiBaseUrlCandidates } from '@/lib/attendance-api';
import { getApiToken, getApiTokenForUser } from '@/lib/storage';
import type { Coordinate, FieldSessionKpis, PlaceSearchResult, RoutePlan, RoutePoint, TrackingRuntimeState, TrackingSamplingProfile, TrackingSession } from './types';
import type { VisitLocationEvidence } from './visit-policy';
import { FieldRequestError } from './request-error';
import type { DiagnosticSample } from './diagnostic-history';

export function uploadDiagnosticSamples(samples: DiagnosticSample[], employeeId: string): Promise<{ acknowledged: string[]; receivedAt: string }> {
  return requestJson('/field-tracking/diagnostics/batch', { method: 'POST', employeeId, timeoutMs: 10000, body: JSON.stringify({ samples }) });
}
export function getDiagnosticHistoryPage(query: string): Promise<unknown> {
  return requestJson('/field-tracking/diagnostics/history?' + query, { timeoutMs: 12000, retryAcrossBases: true, retryNotFoundAcrossBases: true });
}
export function getDiagnosticGapEvidence(query: string): Promise<unknown> {
  return requestJson('/field-tracking/diagnostics/gap?' + query, { timeoutMs: 12000 });
}

type RequestOptions = RequestInit & {
  employeeId?: string;
  timeoutMs?: number;
  retryAcrossBases?: boolean;
  retryNotFoundAcrossBases?: boolean;
  validateResponse?: (body: unknown) => boolean;
};

class NonRetryableFieldRequestError extends FieldRequestError {}

export type FieldVisitAssignment = {
  assignmentId: string;
  companyId: string;
  employeeId: string;
  assignedBy: string;
  placeId: string;
  placeName: string;
  placeAddress: string;
  latitude: number;
  longitude: number;
  queueOrder: number;
  scheduledDate: string;
  scheduledTime: string;
  executionDate: string | null;
  notes: string;
  status: 'pending' | 'in_progress' | 'completed' | 'cancelled';
  createdAt: string;
  arrivedAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  arrivalLocation: (Coordinate & { accuracy: number | null }) | null;
  completionLocation: (Coordinate & { accuracy: number | null }) | null;
};

export type VisitEvidenceLocation = VisitLocationEvidence;
export type VisitEvidencePayload = { samples: VisitEvidenceLocation[]; activeAttendanceId?: string };

async function requestJson<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const token = options.employeeId ? await getApiTokenForUser(options.employeeId) : await getApiToken();
  if (!token) throw new FieldRequestError('Please sign in again to use field tracking.', 401);
  const bases = await getPreferredApiBaseUrlCandidates();
  if (!bases.length) throw new Error('Backend is not configured.');
  const { employeeId: _employeeId, timeoutMs = 12_000, retryAcrossBases = false, retryNotFoundAcrossBases = false, validateResponse, ...requestInit } = options;
  const method = (requestInit.method || 'GET').toUpperCase();
  const candidates = ['GET', 'HEAD'].includes(method) || retryAcrossBases ? bases : bases.slice(0, 1);
  const deadline = Date.now() + timeoutMs;
  let finalError: Error | null = null;
  for (const [index, base] of candidates.entries()) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;
    const controller = new AbortController();
    // Reserve a fair share of the total deadline for the remaining hosts.
    // Otherwise an eight-second first-host stall prevents failover entirely.
    const candidateTimeoutMs = Math.min(20_000, Math.max(1, Math.floor(remainingMs / (candidates.length - index))));
    let timeout: ReturnType<typeof setTimeout> | null = null;
    try {
      // React Native's fetch implementation does not consistently reject when
      // AbortController fires (notably after a network hand-off or a sleeping
      // Render instance). Race the complete fetch + body read against a real
      // rejection so a directions button can never spin forever.
      const request = (async () => {
        const response = await fetch(`${base}${path}`, {
          ...requestInit,
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${token}`,
            ...(options.headers || {}),
          },
          signal: controller.signal,
        });
        const body = await response.json().catch(() => null) as { message?: string; error?: string } | null;
        return { response, body };
      })();
      const hardTimeout = new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => {
          controller.abort();
          reject(new Error('Field tracking request timed out.'));
        }, candidateTimeoutMs);
      });
      const { response, body } = await Promise.race([request, hardTimeout]);
      if (!response.ok) {
        const message = body?.message || body?.error || `Field tracking request failed (${response.status}).`;
        // During a rolling Render deploy one service can expose a newly added
        // route a few minutes before the other. Explicitly opted-in requests
        // may try the secondary service instead of surfacing a false 404.
        if (response.status === 404 && retryNotFoundAcrossBases) {
          finalError = new FieldRequestError(message, response.status);
          continue;
        }
        // Business/auth failures are deterministic across both services.
        // Retry only transient gateway/server failures on the secondary host.
        if (response.status < 500 && response.status !== 408 && response.status !== 429) {
          throw new NonRetryableFieldRequestError(message, response.status);
        }
        finalError = new FieldRequestError(message, response.status);
        continue;
      }
      if (body == null || typeof body !== 'object' || (validateResponse && !validateResponse(body))) {
        finalError = new FieldRequestError('The tracking server returned an invalid response. Please retry.', 502);
        continue;
      }
      return body as T;
    } catch (error) {
      if (error instanceof NonRetryableFieldRequestError) throw error;
      finalError = error instanceof Error
        ? new Error(error.name === 'AbortError' ? 'Field tracking request timed out.' : error.message)
        : new Error('Field tracking request failed.');
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }
  throw finalError ?? new Error('Field tracking backend is unavailable.');
}

export async function getFieldHealth(): Promise<{ apiReachable: boolean; provider?: 'stadia' | 'self-hosted' | 'unconfigured'; routerReachable: boolean; geocoderReachable: boolean }> {
  try {
    return await requestJson('/field-tracking/health', { timeoutMs: 5_000 });
  } catch {
    return { apiReachable: false, routerReachable: false, geocoderReachable: false };
  }
}

export async function getMyTrackingPolicy(): Promise<{ enabled: boolean }> {
  return requestJson('/field-tracking/policy', { timeoutMs: 8_000, retryAcrossBases: true, retryNotFoundAcrossBases: true });
}

export async function searchFieldPlaces(query: string, bias?: Coordinate): Promise<PlaceSearchResult[]> {
  const params = new URLSearchParams({ q: query.trim() });
  if (bias) {
    params.set('lat', String(bias.latitude));
    params.set('lon', String(bias.longitude));
  }
  const result = await requestJson<{ places: PlaceSearchResult[] }>(`/field-tracking/places/search?${params}`);
  return result.places;
}

export function planFieldRoute(origin: Coordinate, destination: PlaceSearchResult, travelMode: 'auto' | 'pedestrian' | 'bicycle', assignmentId?: string): Promise<RoutePlan> {
  return requestJson('/field-tracking/route', {
    method: 'POST',
    // Render cold-start plus the upstream route computation can legitimately
    // exceed the previous 18 second limit. Keep it bounded, but allow enough
    // time for one cold production request to finish.
    timeoutMs: 35_000,
    retryAcrossBases: true,
    body: JSON.stringify({ origin, destination, travelMode, assignmentId }),
  });
}

export async function fetchMatchedRoute(sessionId: string): Promise<{ source: 'stadia-valhalla' | 'self-hosted-valhalla' | 'raw'; points: Coordinate[]; lastSequence: number }> {
  return requestJson(`/field-tracking/sessions/${encodeURIComponent(sessionId)}/matched-route`, { timeoutMs: 14_000 });
}

export async function fetchFieldSessionKpis(sessionId: string): Promise<FieldSessionKpis> {
  return requestJson(`/field-tracking/sessions/${encodeURIComponent(sessionId)}/kpis`, { timeoutMs: 10_000 });
}

export async function getMyTrackingIdentity(employeeId: string): Promise<{ aliases: string[] }> {
  return requestJson('/field-tracking/outbox/identity', { employeeId, timeoutMs: 8_000 });
}

export async function uploadFieldPoints(session: TrackingSession, points: RoutePoint[], authenticatedEmployeeId?: string): Promise<{
  accepted: { pointId: string }[];
  rejected: { pointId?: string; reason?: string }[];
  committedAt: string;
}> {
  return requestJson('/field-tracking/locations/batch', {
    method: 'POST',
    employeeId: authenticatedEmployeeId ?? session.employeeId,
    body: JSON.stringify({
      recoverHistoricalIdentity: authenticatedEmployeeId != null,
      sessionId: session.id,
      employeeId: session.employeeId,
      companyId: session.companyId,
      sessionStartedAt: session.startedAt,
      points,
    }),
  });
}

export type TrackingRestorationContext = {
  aliases: string[];
  enabled: boolean;
  active: { id: string; userId: string; companyId?: string | null; timestamp: string } | null;
};

function isTrackingRestorationContext(value: unknown, employeeId: string): value is TrackingRestorationContext {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const context = value as Partial<TrackingRestorationContext>;
  const nonEmptyText = (text: unknown): text is string => typeof text === 'string' && text.trim().length > 0;
  if (!Array.isArray(context.aliases) || !context.aliases.includes(employeeId)
    || !context.aliases.every(nonEmptyText) || typeof context.enabled !== 'boolean') return false;
  // Only explicit null proves there is no open attendance. Missing/false active
  // must not close a valid local segment or overwrite its verified policy.
  if (context.active === null) return true;
  const active = context.active;
  return !!active && typeof active === 'object' && !Array.isArray(active)
    && nonEmptyText(active.id) && nonEmptyText(active.userId) && context.aliases.includes(active.userId)
    && nonEmptyText(active.companyId) && nonEmptyText(active.timestamp) && Number.isFinite(Date.parse(active.timestamp));
}

export function getTrackingRestorationContext(employeeId: string): Promise<TrackingRestorationContext> {
  return requestJson('/field-tracking/restoration', {
    employeeId, timeoutMs: 8_000, validateResponse: body => isTrackingRestorationContext(body, employeeId),
  });
}

export function completeFieldSession(sessionId: string, endedAt: string, employeeId: string): Promise<{ ok: boolean }> {
  return requestJson(`/field-tracking/sessions/${encodeURIComponent(sessionId)}/complete`, {
    method: 'POST',
    employeeId,
    body: JSON.stringify({ endedAt, recoverHistoricalIdentity: true }),
  });
}

export async function getFieldVisitAssignments(options?: { companyId?: string | null; allCompanies?: boolean }): Promise<FieldVisitAssignment[]> {
  const params = new URLSearchParams();
  if (options?.companyId) params.set('companyId', options.companyId);
  if (options?.allCompanies) params.set('allCompanies', '1');
  const query = params.toString();
  const result = await requestJson<{ assignments: FieldVisitAssignment[] }>(`/field-tracking/assignments${query ? `?${query}` : ''}`);
  return result.assignments;
}

export function sendFieldTrackingHeartbeat(input: {
  sessionId: string;
  employeeId: string;
  companyId: string;
  runtimeState: TrackingRuntimeState;
  pendingPoints: number;
  lastCapturedAt: string | null;
  accuracy: number | null;
  lastError: string | null;
  samplingProfile: TrackingSamplingProfile;
}, authenticatedEmployeeId = input.employeeId): Promise<{ ok: boolean; trackingEnabled?: boolean; receivedAt: string }> {
  return requestJson('/field-tracking/heartbeat', {
    method: 'POST',
    employeeId: authenticatedEmployeeId,
    timeoutMs: 8_000,
    retryAcrossBases: true,
    retryNotFoundAcrossBases: true,
    body: JSON.stringify(input),
  });
}

export function createFieldVisitAssignment(input: {
  employeeId: string;
  companyId?: string;
  place: PlaceSearchResult;
  scheduledDate: string;
  scheduledTime: string;
  notes?: string;
}): Promise<{ assignment: FieldVisitAssignment }> {
  return requestJson('/field-tracking/assignments', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function deleteFieldVisitAssignment(assignmentId: string): Promise<{ ok: boolean; assignmentId: string; status: 'cancelled' }> {
  return requestJson(`/field-tracking/assignments/${encodeURIComponent(assignmentId)}`, {
    method: 'DELETE',
    retryAcrossBases: true,
    retryNotFoundAcrossBases: true,
  });
}

export function confirmFieldVisitArrival(assignmentId: string, evidence: VisitEvidencePayload): Promise<{ assignment: FieldVisitAssignment; arrival: { distanceMetres: number; radiusMetres: number } }> {
  return requestJson(`/field-tracking/assignments/${encodeURIComponent(assignmentId)}/arrive`, {
    method: 'POST',
    body: JSON.stringify(evidence),
  });
}

export function startFieldVisitAssignment(assignmentId: string, evidence: VisitEvidencePayload): Promise<{ assignment: FieldVisitAssignment }> {
  return requestJson(`/field-tracking/assignments/${encodeURIComponent(assignmentId)}/start`, {
    method: 'POST',
    body: JSON.stringify(evidence),
  });
}

export type FieldCheckInEligibility = {
  remoteCheckInAllowed: boolean;
  visitCount: number;
  scheduledDate: string;
  reason?: 'available' | 'not_open' | 'remote_window_expired' | 'no_active_visit' | 'not_eligible';
  remoteCheckInOpensAt?: string | null;
  remoteCheckInExpiresAt?: string | null;
};

export function getFieldCheckInEligibility(): Promise<FieldCheckInEligibility> {
  return requestJson('/field-tracking/check-in-eligibility', { timeoutMs: 8_000 });
}

export function completeFieldVisitAssignment(assignmentId: string, evidence: VisitEvidencePayload): Promise<{ ok: boolean; nextAssignment: FieldVisitAssignment | null }> {
  return requestJson(`/field-tracking/assignments/${encodeURIComponent(assignmentId)}/complete`, {
    method: 'POST',
    body: JSON.stringify(evidence),
  });
}
