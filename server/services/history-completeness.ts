export function limitHistoryRows<T>(rows: T[], limit: number) {
  return { rows: rows.slice(0, limit), coverage: {
    complete: rows.length <= limit,
    pointLimit: limit,
    returnedRawPoints: Math.min(rows.length, limit),
    reason: rows.length > limit ? "point_limit" as const : null,
  } };
}

export function groupHistoryByDate<T>(rows: T[], dateKey: (row: T) => string): Map<string, T[]> {
  const days = new Map<string, T[]>();
  for (const row of rows) {
    const key = dateKey(row);
    const values = days.get(key);
    if (values) values.push(row); else days.set(key, [row]);
  }
  return days;
}
