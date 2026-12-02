/** One scope owns publication; old requests cannot unlock or replace a new scope. */
export function createDashboardRefreshGate() {
  let scope = '', active: object | null = null, generation = 0, lastStarted = 0;
  return {
    select(next: string) { if (next !== scope) { scope = next; active = null; generation++; lastStarted = 0; } },
    invalidate() { active = null; generation++; lastStarted = 0; },
    capture() { const revision = generation; return () => revision === generation; },
    begin(force: boolean, now: number, minimumGap: number) {
      if (active || (!force && now - lastStarted < minimumGap)) return null;
      active = {}; lastStarted = now; return active;
    },
    current(ticket: object) { return active === ticket; },
    finish(ticket: object) { if (active === ticket) active = null; },
  };
}

/** Only immutable roster responses are cached; manual refresh bypasses the TTL. */
export function createDashboardRosterCache<T>(ttlMs: number) {
  let cache: { scope: string; value: T; expiresAt: number } | null = null;
  let generation = 0;
  return {
    clear() { generation++; cache = null; },
    async read(scope: string, force: boolean, load: () => Promise<T>, now = Date.now()) {
      if (!force && cache?.scope === scope && cache.expiresAt > now) return cache.value;
      const revision = generation;
      const value = await load();
      if (revision === generation) cache = { scope, value, expiresAt: now + ttlMs };
      return value;
    },
  };
}
