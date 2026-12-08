import { diagnosticPageSchema, type DiagnosticHistory } from '../diagnostic-history';

/** One bounded immutable snapshot; only explicitly opened diagnostics use this path. */
export async function loadDiagnosticHistory(scope: { employeeId: string; companyId: string; date: string },
  fetchPage: (query: string) => Promise<unknown>, isCurrent: () => boolean): Promise<DiagnosticHistory> {
  const samples: DiagnosticHistory['samples'] = [], ids = new Set<string>();
  let after = 0, snapshot: number | undefined, total: number | undefined;
  for (let pageNo = 0; pageNo < 32; pageNo++) {
    if (!isCurrent()) throw Error('Diagnostic selection changed.');
    const query = new URLSearchParams({ ...scope, tzOffsetMinutes: '330', after: String(after),
      ...(snapshot == null ? {} : { snapshot: String(snapshot), total: String(total) }) });
    let raw: unknown;
    try { raw = await fetchPage(query.toString()); }
    catch (error) {
      if ([404,405].includes((error as {status?:number}).status ?? 0)) return { samples: [], complete: false, available: false, retentionDays: 30 };
      throw error;
    }
    if (!isCurrent()) throw Error('Diagnostic selection changed.');
    const page = diagnosticPageSchema.parse(raw);
    if (snapshot != null && (snapshot !== page.snapshot || total !== page.total)) throw Error('Diagnostic history changed. Refresh to retry.');
    snapshot = page.snapshot; total = page.total;
    for (const sample of page.samples) {
      // Employee may be a server-proven historical alias; the server owns that mapping.
      // Workspace/day never broaden, and selection changes discard the whole response.
      const istDay = new Date(Date.parse(sample.observedAt)+330*60000).toISOString().slice(0,10);
      if (sample.companyId !== scope.companyId || istDay !== scope.date || ids.has(sample.id)) throw Error('Invalid diagnostic scope or duplicate page.');
      ids.add(sample.id); samples.push(sample);
    }
    if (page.nextCursor == null) {
      if (samples.length !== total) throw Error('Incomplete diagnostic snapshot. Refresh to retry.');
      return { samples, complete: true, available: true, retentionDays: page.retentionDays };
    }
    if (page.nextCursor <= after || page.nextCursor > snapshot || !page.samples.length || samples.length >= total) throw Error('Invalid diagnostic cursor.');
    after = page.nextCursor;
  }
  return { samples, complete: false, available: true, retentionDays: 30 };
}
