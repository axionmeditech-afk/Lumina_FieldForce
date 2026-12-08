/** Safe metadata only: no URL, credentials, response body or employee identity. */
export class FieldRequestError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = 'FieldRequestError';
  }
}

export function restorationFailure(error: unknown): { message: string; canContinueOffline: boolean; code: string } {
  const status = error instanceof FieldRequestError ? error.status : undefined;
  if (status === 401) return { code: 'session_rejected', canContinueOffline: false, message: 'Your tracking session was rejected. Sign in again, then retry tracking. Saved route points are retained.' };
  if (status === 403) return { code: 'access_denied', canContinueOffline: false, message: 'The server denied tracking access. Ask your administrator to check account access. Saved route points are retained.' };
  if (status === 404) return { code: 'restoration_unavailable', canContinueOffline: true, message: 'The server does not provide tracking restoration (HTTP 404). Ask your administrator to check the app/server versions. Saved route points are retained.' };
  if (status === 409) return { code: 'identity_conflict', canContinueOffline: false, message: 'Tracking identity could not be reconciled. Ask your administrator to review account identity. Saved route points are retained.' };
  if (status != null && status >= 400 && status < 500 && status !== 408 && status !== 429) return { code: 'request_rejected', canContinueOffline: false, message: `Tracking restoration was rejected (HTTP ${status}). Ask your administrator to check the account. Saved route points are retained.` };
  if (status != null) return { code: `http_${status}`, canContinueOffline: true, message: `Tracking server is unavailable (HTTP ${status}). Retry when it is reachable. Saved route points are retained.` };
  return { code: 'connection_unavailable', canContinueOffline: true, message: 'Connect to the server and retry tracking. Saved route points are retained.' };
}
