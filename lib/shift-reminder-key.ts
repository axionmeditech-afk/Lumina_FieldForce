export function reminderOwner(id: unknown): string {
  return String(id || '').trim().replace(/^dolibarr_(\d+)$/i, '$1');
}
export function shiftReminderKey(userId: unknown, companyId: unknown, date: string, kind: string): string {
  return JSON.stringify([reminderOwner(userId), String(companyId), date, kind]);
}

/** Serializes simultaneous push/local presentation; bounded persisted history. */
export function createReminderGate(deps: {
  owner: () => Promise<string | null>; read: () => Promise<string | null>; write: (value: string) => Promise<void>;
  now?: () => number;
}) {
  let tail = Promise.resolve(true);
  return (data: Record<string, unknown>): Promise<boolean> => {
    const next = tail.then(async () => {
      if (typeof data.reminderKey !== 'string') return true; // older deployments
      if (data.expiresAt !== undefined) {
        const expiry = Date.parse(String(data.expiresAt));
        if (!Number.isFinite(expiry) || expiry <= (deps.now?.() ?? Date.now())) return false;
      }
      const owner = await deps.owner();
      if (!owner || reminderOwner(data.userId) !== reminderOwner(owner)) return false;
      let parts: unknown;
      try { parts = JSON.parse(data.reminderKey); } catch { return false; }
      if (!Array.isArray(parts) || parts.length !== 4 || parts[0] !== reminderOwner(owner)
        || parts[1] !== String(data.companyId) || !/^\d{4}-\d{2}-\d{2}$/.test(String(parts[2]))
        || !['checkin_reminder', 'checkout_reminder'].includes(String(parts[3]))) return false;
      let keys: string[] = [];
      try {
        const parsed = JSON.parse(await deps.read() || '[]');
        if (Array.isArray(parsed)) keys = parsed.filter((value): value is string => typeof value === 'string').slice(-64);
      } catch { /* damaged or unavailable storage must not hide the reminder */ }
      if (keys.includes(data.reminderKey)) return false;
      await deps.write(JSON.stringify([...keys, data.reminderKey].slice(-64)));
      return true;
    });
    tail = next.catch(() => true); // storage errors fail open; a later retry still works
    return tail;
  };
}
