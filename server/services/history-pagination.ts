import { createHash } from 'node:crypto';
import type { Pool } from 'mysql2/promise';
import { z } from 'zod';

const revisionSchema = z.object({ scope: z.string(), snapshot: z.string().datetime(), total: z.number().int().nonnegative() });
const cursorSchema = revisionSchema.extend({
  after: z.tuple([z.string().datetime(), z.string().min(1).max(64), z.number().int().positive()]),
  base: revisionSchema.optional(),
});
export class HistoryPageError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}

/** Cursors are positions, never authorization. Every page rechecks scope and identity. */
export async function readHistoryPage(pool: Pool, input: {
  companyId: string; aliases: string[]; start: Date; end: Date; cursor?: string; pageSize: number;
  revision?: string; delta?: boolean;
}) {
  const scope = createHash('sha256').update(JSON.stringify([
    input.companyId, [...input.aliases].sort(), input.start, input.end,
  ])).digest('hex');
  let cursor: z.infer<typeof cursorSchema> | undefined;
  let previous: z.infer<typeof revisionSchema> | undefined;
  if (input.cursor || input.revision) {
    try {
      const decode = (value: string) => { if (value.length > 4096) throw Error(); return JSON.parse(Buffer.from(value, 'base64url').toString()); };
      if (input.cursor) cursor = cursorSchema.parse(decode(input.cursor));
      if (input.revision) previous = revisionSchema.parse(decode(input.revision));
      for (const position of [cursor, previous, cursor?.base]) {
        if (position && (position.scope !== scope || Date.parse(position.snapshot) > Date.now() + 60_000
          || Date.now() - Date.parse(position.snapshot) > 30 * 60_000)) throw Error();
      }
      if (cursor?.base && previous && JSON.stringify(cursor.base) !== JSON.stringify(previous)) throw Error();
    } catch { throw new HistoryPageError(400, 'INVALID_HISTORY_CURSOR', 'History selection changed or expired. Refresh the route.'); }
  }
  const connection = await pool.getConnection();
  try {
    // One consistent read view per page. A late commit into the prior snapshot
    // changes its count and forces a restart instead of silently skipping a fix.
    await connection.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await connection.beginTransaction();
    const [clock] = await connection.query<any[]>('SELECT UTC_TIMESTAMP(3) AS snapshot');
    const snapshot = cursor?.snapshot ?? new Date(clock[0].snapshot).toISOString();
    const where = 'company_id=? AND employee_id IN (' + input.aliases.map(() => '?').join(',')
      + ') AND captured_at>=? AND captured_at<? AND created_at<=?';
    const params = [input.companyId, ...input.aliases, input.start, input.end, new Date(snapshot)];
    const [counts] = await connection.execute<any[]>('SELECT COUNT(*) AS total FROM lff_tracking_points WHERE ' + where, params);
    const total = Number(counts[0].total);
    if (cursor && total !== cursor.total) throw new HistoryPageError(409, 'HISTORY_CHANGED', 'New offline points arrived. Reloading the route is required.');
    const base = cursor?.base ?? (input.delta ? previous : undefined);
    const prior = base ?? previous;
    if (prior) {
      const [priorCounts] = await connection.execute<any[]>('SELECT COUNT(*) AS total FROM lff_tracking_points WHERE ' + where,
        [...params.slice(0, -1), new Date(prior.snapshot)]);
      if (Number(priorCounts[0].total) !== prior.total || prior.total > total || prior.snapshot > snapshot) {
        throw new HistoryPageError(409, 'HISTORY_CHANGED', 'Previously loaded history changed. Refresh the complete route.');
      }
    }
    const after = cursor?.after;
    const keyset = after ? ' AND (captured_at>? OR (captured_at=? AND session_id>?) OR (captured_at=? AND session_id=? AND sequence_no>?))' : '';
    const [rows] = await connection.execute<any[]>(
      'SELECT session_id, sequence_no, latitude, longitude, accuracy, speed, captured_at, route_eligible, rejection_reason FROM lff_tracking_points WHERE '
      + where + (base ? ' AND created_at>?' : '') + keyset + ' ORDER BY captured_at ASC, session_id ASC, sequence_no ASC LIMIT ' + (input.pageSize + 1),
      [...params, ...(base ? [new Date(base.snapshot)] : []), ...(after ? [new Date(after[0]), new Date(after[0]), after[1], new Date(after[0]), after[1], after[2]] : [])],
    );
    const more = rows.length > input.pageSize;
    const items = rows.slice(0, input.pageSize);
    const last = items.at(-1);
    const nextCursor = more && last ? Buffer.from(JSON.stringify({ scope, snapshot, total, ...(base ? { base } : {}),
      after: [new Date(last.captured_at).toISOString(), String(last.session_id), Number(last.sequence_no)],
    })).toString('base64url') : null;
    await connection.commit();
    const revision = Buffer.from(JSON.stringify({ scope, snapshot, total })).toString('base64url');
    return { rows: items, unchanged: Boolean(previous && previous.total === total),
      pagination: { nextCursor, snapshot, total: total - (base?.total ?? 0), sourceTotal: total,
        revision, delta: Boolean(base), pageSize: input.pageSize } };
  } catch (error) {
    await connection.rollback().catch(() => undefined);
    throw error;
  } finally { connection.release(); }
}
