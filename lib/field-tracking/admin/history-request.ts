import { FieldRequestError } from '../request-error';

export class HistoryRequestError extends FieldRequestError {
  constructor(message: string, status?: number, readonly code?: string) {
    super(message, status);
  }
}

export function isHistoryAccessFailure(error: unknown): boolean {
  return error instanceof FieldRequestError && (error.status === 401 || error.status === 403);
}

/** Read-only transport. Credentials go only to configured backends; all hosts
 * share one deadline, including response-body reads. No attendance mutations. */
export function createHistoryReader(configuredBases: string[], isCurrent = () => true) {
  const bases = [...new Set(configuredBases.map(base => base.replace(/\/+$/, '')).filter(Boolean))];
  let preferred = bases[0];
  return async function read<T>(url: string, token: string, timeoutMs = 8_000): Promise<T> {
    const source = bases.find(base => url.startsWith(base + '/'));
    if (!source) throw new HistoryRequestError('Tracking request does not match a configured backend.');
    const path = url.slice(source.length);
    const candidates = [preferred, ...bases.filter(base => base !== preferred)].filter((base): base is string => Boolean(base));
    const deadline = Date.now() + timeoutMs;
    let failure: Error = new HistoryRequestError('Tracking server is unavailable. Use Refresh to retry.');
    for (const [index, base] of candidates.entries()) {
      if (!isCurrent()) throw new HistoryRequestError('History selection changed.');
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const request = (async () => {
          const response = await fetch(base + path, {
            method: 'GET', headers: { authorization: `Bearer ${token}` }, signal: controller.signal,
          });
          const body = await response.json().catch(() => null);
          return { response, body };
        })();
        const timeout = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new HistoryRequestError('Field history request timed out.'));
          }, Math.max(1, Math.floor(remaining / (candidates.length - index))));
        });
        const { response, body } = await Promise.race([request, timeout]);
        if (!isCurrent()) throw new HistoryRequestError('History selection changed.');
        if (!response.ok) {
          const message = response.status === 401 ? 'Your session expired. Sign in again to view tracking.'
            : response.status === 403 ? 'Tracking access was denied. Ask your administrator to check access.'
              : `Tracking request failed (HTTP ${response.status}). Use Refresh to retry.`;
          throw new HistoryRequestError(message, response.status, typeof body?.code === 'string' ? body.code : undefined);
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new HistoryRequestError('Tracking server returned an invalid response. Use Refresh to retry.', 502);
        }
        preferred = base;
        return body as T;
      } catch (error) {
        if (!isCurrent()) throw new HistoryRequestError('History selection changed.');
        if (error instanceof FieldRequestError && error.status != null
          && error.status < 500 && error.status !== 408 && error.status !== 429) throw error;
        failure = error instanceof FieldRequestError ? error
          : new HistoryRequestError('Tracking server could not be reached. Use Refresh to retry.');
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    }
    throw failure;
  };
}
