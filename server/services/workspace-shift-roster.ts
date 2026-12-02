import type { AttendanceShift, WorkspaceShiftSettings } from '@/lib/types';
import { normalizeWorkspaceShift, workspaceShiftForUser } from './attendance-shifts';

type Member = { id?: unknown; companyId?: unknown; name?: unknown; role?: unknown };
type Active = { user_id: unknown; company_id: unknown; user_name?: unknown };
const identity = (value: unknown) => String(value || '').trim().replace(/^dolibarr_(\d+)$/i, '$1');

/** An existing attendance session keeps its workspace schedule after reassignment. */
export function resolveWorkspaceShiftRoster(
  companies: { id: string; attendanceShift?: WorkspaceShiftSettings }[], members: Member[], active: Active[],
): AttendanceShift[] {
  const settings = new Map(companies.map((company) => [company.id, normalizeWorkspaceShift(company.attendanceShift)]));
  const owners = new Map<string, { id: string; companyId: string; name: string }>();
  for (const member of members) {
    const id = String(member.id || '').trim();
    if (!id || member.role === 'admin' || owners.has(identity(id))) continue;
    owners.set(identity(id), { id, companyId: String(member.companyId || '').trim(), name: String(member.name || 'Employee') });
  }
  for (const row of active) {
    const id = String(row.user_id || '').trim();
    if (!id) continue;
    owners.set(identity(id), { id, companyId: String(row.company_id || '').trim(), name: String(row.user_name || 'Employee') });
  }
  return [...owners.values()].flatMap((owner) => {
    const shift = settings.get(owner.companyId);
    return shift?.active ? [workspaceShiftForUser(owner.companyId, owner.id, owner.name, shift)] : [];
  });
}
