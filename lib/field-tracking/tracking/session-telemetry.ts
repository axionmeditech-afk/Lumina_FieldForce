/** A bounded receipt cannot be attributed to another shift or a legacy global timestamp. */
export function sessionReceiptTime(raw: string | null, sessionId: string): string | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw);
    return value?.sessionId === sessionId && typeof value.at === 'string' && Number.isFinite(Date.parse(value.at))
      ? new Date(value.at).toISOString() : null;
  } catch { return null; }
}
