import React, { useCallback, useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Alert, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import Ionicons from "@expo/vector-icons/Ionicons";
import { useAuth } from "@/contexts/AuthContext";
import { useAppTheme } from "@/contexts/ThemeContext";
import {
  deleteUserRemote,
  getAdminAccessRequests,
  getCompanyGeofences,
  getCompanyProfilesRemote,
  getAttendanceShiftsRemote,
  getUsersRemote,
  resetUserSessionRemote,
  saveAttendanceShiftRemote,
  reviewAdminAccessRequest,
  type DolibarrUser,
  updateGeofence,
  updateUserAccessRemote,
} from "@/lib/attendance-api";
import type { AttendanceShift, CompanyProfile, Geofence, UserAccessRequest, UserRole, WorkspaceShiftSettings } from "@/lib/types";

const ASSIGNABLE_ROLES: UserRole[] = ["employee", "salesperson", "manager", "hr", "admin"];
const SHIFT_DAYS = [{ value: 1, label: "M" }, { value: 2, label: "T" }, { value: 3, label: "W" }, { value: 4, label: "T" }, { value: 5, label: "F" }, { value: 6, label: "Sa" }, { value: 0, label: "Su" }];

function defaultShift(userId: string, userName: string, companyId: string, settings?: WorkspaceShiftSettings): AttendanceShift {
  return { userId, userName, companyId, timezone: "Asia/Kolkata", startTime: settings?.startTime || "09:00", endTime: settings?.endTime || "18:00", workingDays: settings?.workingDays || [1, 2, 3, 4, 5, 6], checkInReminderMinutes: settings?.checkInReminderMinutes ?? 15, checkoutReminderMinutes: settings?.checkoutReminderMinutes ?? 10, autoCloseMinutes: settings?.autoCloseMinutes ?? 120, active: settings?.active ?? false };
}

function normalize(value: string): string {
  return value.trim().toLowerCase();
}

function getRequestLabel(request: UserAccessRequest): string {
  return request.requestedCompanyName?.trim() || request.requestedBranch?.trim() || "New registration";
}

function getEmployeeId(employee: DolibarrUser): string {
  return String(employee.id || employee.rowid || employee.user_id || employee.email || employee.login || "").trim();
}

function getEmployeeName(employee: DolibarrUser): string {
  return (
    employee.name?.trim() ||
    `${employee.firstname || ""} ${employee.lastname || ""}`.trim() ||
    employee.email?.trim() ||
    employee.login?.trim() ||
    "Employee"
  );
}

function getEmployeeEmail(employee: DolibarrUser): string {
  return String(employee.email || "").trim().toLowerCase();
}

function getEmployeeRole(employee: DolibarrUser): UserRole {
  const role = employee.role;
  if (role === "admin" || role === "hr" || role === "manager" || role === "salesperson" || role === "employee") {
    return role;
  }
  return employee.admin === true || employee.admin === 1 || employee.admin === "1" ? "admin" : "employee";
}

function isAdminLikeEmployee(employee: DolibarrUser): boolean {
  return getEmployeeRole(employee) === "admin" || employee.admin === true || employee.admin === 1 || employee.admin === "1";
}

function getEmployeeCompanyIds(employee: DolibarrUser, fallbackCompanyId?: string | null): string[] {
  const ids = [
    ...(Array.isArray(employee.assignedCompanyIds) ? employee.assignedCompanyIds : []),
    employee.companyId,
  ]
    .map((item) => String(item || "").trim())
    .filter(Boolean);
  if (!ids.length && fallbackCompanyId) ids.push(String(fallbackCompanyId).trim());
  return Array.from(new Set(ids));
}

export function EmployeeAccessPanel() {
  const { user, company, refreshSession } = useAuth();
  const { colors } = useAppTheme();
  const [requests, setRequests] = useState<UserAccessRequest[]>([]);
  const [employees, setEmployees] = useState<DolibarrUser[]>([]);
  const [geofences, setGeofences] = useState<Geofence[]>([]);
  const [companies, setCompanies] = useState<CompanyProfile[]>([]);
  const [selectedRoleByRequest, setSelectedRoleByRequest] = useState<Record<string, UserRole>>({});
  const [selectedCompanyIdsByRequest, setSelectedCompanyIdsByRequest] = useState<Record<string, string[]>>({});
  const [selectedRoleByEmployee, setSelectedRoleByEmployee] = useState<Record<string, UserRole>>({});
  const [selectedCompanyIdsByEmployee, setSelectedCompanyIdsByEmployee] = useState<Record<string, string[]>>({});
  const [busy, setBusy] = useState(false);
  const [reviewingId, setReviewingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [resettingId, setResettingId] = useState<string | null>(null);
  const [savingAccessId, setSavingAccessId] = useState<string | null>(null);
  const [savingGeofenceId, setSavingGeofenceId] = useState<string | null>(null);
  const [shiftByEmployee, setShiftByEmployee] = useState<Record<string, AttendanceShift>>({});
  const [savingShiftKey, setSavingShiftKey] = useState<string | null>(null);
  const [error, setError] = useState("");

  const isAdmin = user?.role === "admin";
  const activeCompanyId = company?.id || "";
  const currentUserId = user?.id || "";
  const currentUserEmail = user?.email ? normalize(user.email) : "";

  const load = useCallback(async () => {
    if (!isAdmin) return;
    setBusy(true);
    setError("");
    try {
      const [pending, companyList, employeeList] = await Promise.all([
        getAdminAccessRequests("pending"),
        getCompanyProfilesRemote().catch(() => [] as CompanyProfile[]),
        getUsersRemote({ allCompanies: true }).catch(() => [] as DolibarrUser[]),
      ]);
      const geofenceCompanyIds = Array.from(
        new Set(
          [
            activeCompanyId,
            ...companyList.map((item) => item.id),
          ]
            .map((item) => String(item || "").trim())
            .filter(Boolean),
        ),
      );
      const geofenceGroups = await Promise.all(
        geofenceCompanyIds.map((companyId) => getCompanyGeofences(companyId).catch(() => [] as Geofence[])),
      );
      const shiftGroups = await Promise.all(
        companyList.map((item) => getAttendanceShiftsRemote(item.id).catch(() => [] as AttendanceShift[])),
      );
      const geofenceList = Array.from(
        new Map(
          geofenceGroups.flat().map((zone) => [zone.id, zone] as const),
        ).values(),
      );
      setRequests(pending);
      setCompanies(companyList);
      setEmployees(employeeList);
      setGeofences(geofenceList);
      setShiftByEmployee(Object.fromEntries(shiftGroups.flat().map((shift) => [`${shift.companyId}:${shift.userId}`, shift])));
      setSelectedRoleByRequest((current) => {
        const next = { ...current };
        for (const request of pending) {
          if (!next[request.id]) next[request.id] = request.approvedRole || request.requestedRole || "employee";
        }
        for (const requestId of Object.keys(next)) {
          if (!pending.some((request) => request.id === requestId)) delete next[requestId];
        }
        return next;
      });
      setSelectedCompanyIdsByRequest((current) => {
        const next = { ...current };
        for (const request of pending) {
          if (next[request.id]?.length) continue;
          const requestedCompany = request.requestedCompanyName
            ? companyList.find((item) => normalize(item.name) === normalize(request.requestedCompanyName || ""))
            : null;
          next[request.id] = requestedCompany?.id
            ? [requestedCompany.id]
            : activeCompanyId
              ? [activeCompanyId]
              : companyList[0]?.id
                ? [companyList[0].id]
                : [];
        }
        for (const requestId of Object.keys(next)) {
          if (!pending.some((request) => request.id === requestId)) delete next[requestId];
        }
        return next;
      });
      setSelectedRoleByEmployee((current) => {
        const next = { ...current };
        for (const employee of employeeList) {
          const employeeKey = getEmployeeId(employee) || getEmployeeEmail(employee);
          if (!employeeKey) continue;
          if (!next[employeeKey]) next[employeeKey] = getEmployeeRole(employee);
        }
        for (const employeeKey of Object.keys(next)) {
          if (!employeeList.some((employee) => (getEmployeeId(employee) || getEmployeeEmail(employee)) === employeeKey)) {
            delete next[employeeKey];
          }
        }
        return next;
      });
      setSelectedCompanyIdsByEmployee((current) => {
        const next = { ...current };
        for (const employee of employeeList) {
          const employeeKey = getEmployeeId(employee) || getEmployeeEmail(employee);
          if (!employeeKey) continue;
          next[employeeKey] = getEmployeeCompanyIds(employee, activeCompanyId);
        }
        for (const employeeKey of Object.keys(next)) {
          if (!employeeList.some((employee) => (getEmployeeId(employee) || getEmployeeEmail(employee)) === employeeKey)) {
            delete next[employeeKey];
          }
        }
        return next;
      });
    } catch (event) {
      setError(event instanceof Error ? event.message : "Unable to load pending registrations.");
    } finally {
      setBusy(false);
    }
  }, [activeCompanyId, isAdmin]);

  useEffect(() => {
    const timer = setTimeout(() => {
      void load();
    }, 0);
    return () => clearTimeout(timer);
  }, [load]);

  const companyById = useMemo(
    () => new Map(companies.map((item) => [item.id, item])),
    [companies],
  );
  const managedEmployees = useMemo(
    () =>
      employees.filter((employee) => {
        const id = getEmployeeId(employee);
        const email = getEmployeeEmail(employee);
        if (!id && !email) return false;
        if (currentUserId && id === currentUserId) return false;
        if (currentUserEmail && email && email === currentUserEmail) return false;
        return true;
      }),
    [currentUserEmail, currentUserId, employees],
  );

  if (!isAdmin) return null;

  const toggleCompany = (requestId: string, companyId: string) => {
    setSelectedCompanyIdsByRequest((current) => {
      const selected = current[requestId] || [];
      const next = selected.includes(companyId)
        ? selected.filter((id) => id !== companyId)
        : [...selected, companyId];
      return { ...current, [requestId]: next };
    });
  };

  const toggleEmployeeCompany = (employeeKey: string, companyId: string) => {
    setSelectedCompanyIdsByEmployee((current) => {
      const selected = current[employeeKey] || [];
      const next = selected.includes(companyId)
        ? selected.filter((id) => id !== companyId)
        : [...selected, companyId];
      return { ...current, [employeeKey]: next };
    });
  };

  const review = async (request: UserAccessRequest, action: "approved" | "rejected") => {
    if (reviewingId) return;
    const selectedCompanyIds = selectedCompanyIdsByRequest[request.id] || [];
    if (action === "approved" && selectedCompanyIds.length === 0) {
      Alert.alert("Company required", "Select at least one company before approving this registration.");
      return;
    }
    setReviewingId(request.id);
    try {
      const selectedCompanies = selectedCompanyIds
        .map((companyId) => companyById.get(companyId))
        .filter((item): item is CompanyProfile => Boolean(item));
      await reviewAdminAccessRequest({
        requestId: request.id,
        action,
        role: selectedRoleByRequest[request.id] || request.requestedRole || "employee",
        companyIds: selectedCompanyIds,
        companyProfiles: selectedCompanies.map((item) => ({
          id: item.id,
          name: item.name,
          primaryBranch: item.primaryBranch,
        })),
      });
      await Promise.all([load(), refreshSession()]);
    } catch (event) {
      Alert.alert("Review failed", event instanceof Error ? event.message : "Please retry.");
    } finally {
      setReviewingId(null);
    }
  };

  const confirmDeleteEmployee = (employee: DolibarrUser) => {
    const id = getEmployeeId(employee);
    const name = getEmployeeName(employee);
    const email = getEmployeeEmail(employee);
    if (!id && !email) {
      Alert.alert("Cannot delete", "This employee record is missing both id and email.");
      return;
    }
    Alert.alert(
      "Delete employee?",
      `Remove ${name} from app access and office geofence assignments? Previous attendance logs will stay in reports.`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Delete",
          style: "destructive",
          onPress: async () => {
            const deleteKey = id || email;
            if (deletingId) return;
            setDeletingId(deleteKey);
            try {
              await deleteUserRemote(id || email, {
                email,
                login: employee.login ? String(employee.login) : null,
                companyId: employee.companyId || company?.id || null,
                name,
              });
              await Promise.all([load(), refreshSession()]);
            } catch (event) {
              Alert.alert("Delete failed", event instanceof Error ? event.message : "Please retry.");
            } finally {
              setDeletingId(null);
            }
          },
        },
      ],
    );
  };

  const saveEmployeeAccess = (employee: DolibarrUser) => {
    const id = getEmployeeId(employee);
    const email = getEmployeeEmail(employee);
    const name = getEmployeeName(employee);
    const employeeKey = id || email;
    const role = selectedRoleByEmployee[employeeKey] || getEmployeeRole(employee);
    const companyIds = selectedCompanyIdsByEmployee[employeeKey] || [];
    const validCompanyIds = Array.from(new Set(companyIds.filter((companyId) => companyById.has(companyId))));
    if (!employeeKey) {
      Alert.alert("Cannot update", "This employee record is missing both id and email.");
      return;
    }
    if (!validCompanyIds.length) {
      Alert.alert("Company required", "Select at least one company before saving access.");
      return;
    }
    const performSave = async () => {
      if (savingAccessId) return;
      setSavingAccessId(employeeKey);
      try {
        await updateUserAccessRemote(id || email, {
          email,
          login: employee.login ? String(employee.login) : null,
          name,
          role,
          companyIds: validCompanyIds,
        });
        await Promise.all([load(), refreshSession()]);
      } catch (event) {
        Alert.alert("Access update failed", event instanceof Error ? event.message : "Please retry.");
      } finally {
        setSavingAccessId(null);
      }
    };
    if (role === "admin") {
      Alert.alert(
        "Make this user admin?",
        `${name} will get admin access after server verification. Only the primary admin can grant this role.`,
        [
          { text: "Cancel", style: "cancel" },
          { text: "Make Admin", onPress: () => void performSave() },
        ],
      );
      return;
    }
    void performSave();
  };

  const confirmResetEmployeeSession = (employee: DolibarrUser) => {
    const id = getEmployeeId(employee);
    const email = getEmployeeEmail(employee);
    const name = getEmployeeName(employee);
    const employeeKey = id || email;
    if (!employeeKey) {
      Alert.alert("Cannot reset", "This employee record is missing both id and email.");
      return;
    }
    Alert.alert(
      "Reset device session?",
      `${name} will be signed out from their current device. They can sign in again on the correct/new device after this reset.`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Reset",
          style: "destructive",
          onPress: async () => {
            if (resettingId) return;
            setResettingId(employeeKey);
            try {
              await resetUserSessionRemote(id || email, {
                email,
                login: employee.login ? String(employee.login) : null,
                name,
              });
              Alert.alert("Session reset", `${name} can now sign in on the correct device.`);
              void load().catch(() => undefined);
            } catch (event) {
              Alert.alert("Reset failed", event instanceof Error ? event.message : "Please retry.");
            } finally {
              setResettingId(null);
            }
          },
        },
      ],
    );
  };

  const toggleGeofenceEmployee = async (zone: Geofence, employee: DolibarrUser) => {
    const employeeId = getEmployeeId(employee);
    if (!employeeId || savingGeofenceId) return;
    const assigned = zone.assignedEmployeeIds || [];
    const nextAssigned = assigned.includes(employeeId)
      ? assigned.filter((id) => id !== employeeId)
      : [...assigned, employeeId];
    setSavingGeofenceId(zone.id);
    try {
      const updated = await updateGeofence(zone.id, { assignedEmployeeIds: nextAssigned });
      setGeofences((current) => current.map((item) => (item.id === zone.id ? updated : item)));
    } catch (event) {
      Alert.alert("Geofence update failed", event instanceof Error ? event.message : "Please retry.");
    } finally {
      setSavingGeofenceId(null);
    }
  };

  const updateShiftDraft = (key: string, fallback: AttendanceShift, change: Partial<AttendanceShift>) => {
    setShiftByEmployee((current) => ({ ...current, [key]: { ...(current[key] || fallback), ...change } }));
  };

  const saveShift = async (key: string, fallback: AttendanceShift) => {
    const shift = shiftByEmployee[key] || fallback;
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(shift.startTime) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(shift.endTime)) {
      Alert.alert("Invalid shift time", "Use 24-hour HH:MM format, for example 09:00 and 18:00.");
      return;
    }
    if (!shift.workingDays.length) {
      Alert.alert("Working day required", "Select at least one working day.");
      return;
    }
    if (!Number.isInteger(shift.autoCloseMinutes) || shift.autoCloseMinutes < 30 || shift.autoCloseMinutes > 720) {
      Alert.alert("Invalid auto-close time", "Enter a whole number from 30 to 720 minutes after shift end.");
      return;
    }
    setSavingShiftKey(key);
    try {
      const saved = await saveAttendanceShiftRemote(shift);
      setShiftByEmployee((current) => ({ ...current, [key]: saved }));
      Alert.alert("Shift saved", `${saved.userName}'s reminders are now active.`);
    } catch (event) {
      Alert.alert("Shift save failed", event instanceof Error ? event.message : "Please retry.");
    } finally {
      setSavingShiftKey(null);
    }
  };

  return (
    <View style={[styles.panel, { borderColor: colors.border, backgroundColor: colors.backgroundElevated }]}>
      <View style={styles.headerRow}>
        <View style={styles.headerIcon}>
          <Ionicons name="people-outline" size={20} color={colors.primary} />
        </View>
        <View style={styles.headerCopy}>
          <Text style={[styles.title, { color: colors.text }]}>Employee Registrations</Text>
          <Text style={[styles.subtitle, { color: colors.textSecondary }]}>
            Approve sign-ups, assign role, and attach company access.
          </Text>
        </View>
      </View>

      <Pressable
        disabled={busy}
        onPress={() => void load()}
        style={({ pressed }) => [
          styles.refreshButton,
          { borderColor: colors.border, backgroundColor: colors.surface, opacity: pressed || busy ? 0.75 : 1 },
        ]}
      >
        {busy ? <ActivityIndicator color={colors.primary} /> : <Ionicons name="refresh" size={17} color={colors.primary} />}
        <Text style={[styles.refreshText, { color: colors.text }]}>{busy ? "Loading registrations" : "Refresh registrations"}</Text>
      </Pressable>

      {!!error && (
        <Text style={[styles.errorText, { color: colors.danger }]}>
          {error}
        </Text>
      )}

      {!busy && !error && !requests.length ? (
        <View style={[styles.emptyBox, { borderColor: colors.borderLight, backgroundColor: colors.surface }]}>
          <Ionicons name="checkmark-circle-outline" size={22} color={colors.success} />
          <Text style={[styles.emptyText, { color: colors.textSecondary }]}>No pending registrations.</Text>
        </View>
      ) : null}

      {requests.map((request) => {
        const selectedRole = selectedRoleByRequest[request.id] || request.requestedRole || "employee";
        const selectedCompanies = selectedCompanyIdsByRequest[request.id] || [];
        const isReviewing = reviewingId === request.id;
        return (
          <View key={request.id} style={[styles.requestCard, { borderColor: colors.borderLight, backgroundColor: colors.surface }]}>
            <View style={styles.requestTopRow}>
              <View style={styles.requestCopy}>
                <Text style={[styles.requestName, { color: colors.text }]}>{request.name}</Text>
                <Text style={[styles.requestMeta, { color: colors.textSecondary }]}>{request.email}</Text>
                <Text style={[styles.requestMeta, { color: colors.textSecondary }]}>
                  {getRequestLabel(request)} - requested {request.requestedRole}
                </Text>
              </View>
              {isReviewing ? <ActivityIndicator color={colors.primary} /> : null}
            </View>

            <Text style={[styles.groupLabel, { color: colors.textSecondary }]}>Role</Text>
            <View style={styles.chipRow}>
              {ASSIGNABLE_ROLES.map((role) => {
                const active = selectedRole === role;
                return (
                  <Pressable
                    key={role}
                    onPress={() => setSelectedRoleByRequest((current) => ({ ...current, [request.id]: role }))}
                    style={[
                      styles.chip,
                      {
                        borderColor: active ? colors.primary : colors.border,
                        backgroundColor: active ? `${colors.primary}16` : colors.backgroundElevated,
                      },
                    ]}
                  >
                    <Text style={[styles.chipText, { color: active ? colors.primary : colors.textSecondary }]}>
                      {role}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            <Text style={[styles.groupLabel, { color: colors.textSecondary }]}>Companies</Text>
            <View style={styles.chipRow}>
              {companies.map((item) => {
                const active = selectedCompanies.includes(item.id);
                return (
                  <Pressable
                    key={item.id}
                    onPress={() => toggleCompany(request.id, item.id)}
                    style={[
                      styles.chip,
                      {
                        borderColor: active ? colors.success : colors.border,
                        backgroundColor: active ? `${colors.success}16` : colors.backgroundElevated,
                      },
                    ]}
                  >
                    <Text style={[styles.chipText, { color: active ? colors.success : colors.textSecondary }]}>
                      {item.name}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            <View style={styles.actionRow}>
              <Pressable
                disabled={Boolean(reviewingId)}
                onPress={() => void review(request, "approved")}
                style={({ pressed }) => [
                  styles.actionButton,
                  { backgroundColor: colors.success, opacity: reviewingId || pressed ? 0.75 : 1 },
                ]}
              >
                <Text style={styles.actionButtonText}>Approve</Text>
              </Pressable>
              <Pressable
                disabled={Boolean(reviewingId)}
                onPress={() => void review(request, "rejected")}
                style={({ pressed }) => [
                  styles.actionButton,
                  { backgroundColor: colors.danger, opacity: reviewingId || pressed ? 0.75 : 1 },
                ]}
              >
                <Text style={styles.actionButtonText}>Reject</Text>
              </Pressable>
            </View>
          </View>
        );
      })}

      <View style={[styles.sectionDivider, { backgroundColor: colors.borderLight }]} />

      <View style={styles.subHeaderRow}>
        <View style={styles.headerCopy}>
          <Text style={[styles.sectionTitle, { color: colors.text }]}>Current Employees</Text>
          <Text style={[styles.subtitle, { color: colors.textSecondary }]}>
            Update role, workspace access, device reset, and employee removal.
          </Text>
        </View>
        <Text style={[styles.countBadge, { color: colors.primary, backgroundColor: `${colors.primary}12` }]}>
          {managedEmployees.length}
        </Text>
      </View>

      {!busy && !error && !managedEmployees.length ? (
        <View style={[styles.emptyBox, { borderColor: colors.borderLight, backgroundColor: colors.surface }]}>
          <Ionicons name="people-outline" size={22} color={colors.textTertiary} />
          <Text style={[styles.emptyText, { color: colors.textSecondary }]}>No employees found.</Text>
        </View>
      ) : null}

      {managedEmployees.map((employee) => {
        const id = getEmployeeId(employee);
        const email = getEmployeeEmail(employee);
        const name = getEmployeeName(employee);
        const deleteKey = id || email;
        const role = selectedRoleByEmployee[deleteKey] || getEmployeeRole(employee);
        const selectedCompanies = selectedCompanyIdsByEmployee[deleteKey] || [];
        const isProtectedDelete = isAdminLikeEmployee(employee);
        const isDeleting = deletingId === deleteKey;
        const isResetting = resettingId === deleteKey;
        const isSavingAccess = savingAccessId === deleteKey;
        const shiftCompanyId = employee.companyId || selectedCompanies[0] || activeCompanyId;
        const shiftKey = `${shiftCompanyId}:${id}`;
        const shiftFallback = defaultShift(id, name, shiftCompanyId, companies.find((item) => item.id === shiftCompanyId)?.attendanceShift);
        const shift = shiftByEmployee[shiftKey] || shiftFallback;
        return (
          <View key={`${employee.companyId || company?.id || "company"}:${deleteKey}`} style={[styles.employeeCard, { borderColor: colors.borderLight, backgroundColor: colors.surface }]}>
            <View style={styles.employeeTopRow}>
              <View style={styles.employeeAvatar}>
                <Text style={[styles.employeeAvatarText, { color: colors.primary }]}>
                  {name.split(/\s+/).slice(0, 2).map((part) => part[0]?.toUpperCase() || "").join("") || "E"}
                </Text>
              </View>
              <View style={styles.employeeCopy}>
                <Text style={[styles.requestName, { color: colors.text }]} numberOfLines={1}>{name}</Text>
                <Text style={[styles.requestMeta, { color: colors.textSecondary }]} numberOfLines={1}>
                  {email || employee.login || "No email"} - current {getEmployeeRole(employee)}
                </Text>
                <Text style={[styles.requestMeta, { color: colors.textSecondary }]} numberOfLines={1}>
                  {employee.companyName || company?.name || "Company"}{employee.branch ? ` - ${employee.branch}` : ""}
                </Text>
              </View>
            </View>

            <Text style={[styles.groupLabel, { color: colors.textSecondary }]}>Role access</Text>
            <View style={styles.chipRow}>
              {ASSIGNABLE_ROLES.map((item) => {
                const active = role === item;
                return (
                  <Pressable
                    key={`${deleteKey}:role:${item}`}
                    onPress={() => setSelectedRoleByEmployee((current) => ({ ...current, [deleteKey]: item }))}
                    style={[
                      styles.chip,
                      {
                        borderColor: active ? colors.primary : colors.border,
                        backgroundColor: active ? `${colors.primary}16` : colors.backgroundElevated,
                      },
                    ]}
                  >
                    <Text style={[styles.chipText, { color: active ? colors.primary : colors.textSecondary }]}>
                      {item}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            <Text style={[styles.groupLabel, { color: colors.textSecondary }]}>Workspace & office access</Text>
            <View style={styles.chipRow}>
              {companies.map((item) => {
                const active = selectedCompanies.includes(item.id);
                return (
                  <Pressable
                    key={`${deleteKey}:company:${item.id}`}
                    onPress={() => toggleEmployeeCompany(deleteKey, item.id)}
                    style={[
                      styles.chip,
                      {
                        borderColor: active ? colors.success : colors.border,
                        backgroundColor: active ? `${colors.success}16` : colors.backgroundElevated,
                      },
                    ]}
                  >
                    <Text style={[styles.chipText, { color: active ? colors.success : colors.textSecondary }]}>
                      {item.name}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
            <Text style={[styles.helperText, { color: colors.textSecondary }]}>
              Saving access also syncs this employee with the selected workspace office geofences.
            </Text>

            {!!id && !!shiftCompanyId && (
              <View style={[styles.shiftBox, { borderColor: colors.borderLight, backgroundColor: colors.backgroundElevated }]}>
                <View style={styles.shiftHeaderRow}>
                  <View style={{ flex: 1 }}>
                    <Text style={[styles.groupLabel, { color: colors.textSecondary }]}>Individual shift exception</Text>
                    <Text style={[styles.helperText, { color: colors.textSecondary }]}>{shiftByEmployee[shiftKey] ? "This employee has a saved exception to the workspace schedule." : "Uses the workspace shift automatically. Save here only for a different schedule."}</Text>
                  </View>
                  <Pressable onPress={() => updateShiftDraft(shiftKey, shiftFallback, { active: !shift.active })} style={[styles.shiftToggle, { backgroundColor: shift.active ? colors.success + "18" : colors.borderLight }]}>
                    <Text style={[styles.shiftToggleText, { color: shift.active ? colors.success : colors.textTertiary }]}>{shift.active ? "ON" : "OFF"}</Text>
                  </Pressable>
                </View>
                <View style={styles.shiftTimeRow}>
                  <View style={styles.shiftTimeField}>
                    <Text style={[styles.shiftFieldLabel, { color: colors.textTertiary }]}>START</Text>
                    <TextInput value={shift.startTime} onChangeText={(startTime) => updateShiftDraft(shiftKey, shiftFallback, { startTime })} placeholder="09:00" maxLength={5} style={[styles.shiftInput, { color: colors.text, borderColor: colors.border, backgroundColor: colors.surface }]} />
                  </View>
                  <View style={styles.shiftTimeField}>
                    <Text style={[styles.shiftFieldLabel, { color: colors.textTertiary }]}>END</Text>
                    <TextInput value={shift.endTime} onChangeText={(endTime) => updateShiftDraft(shiftKey, shiftFallback, { endTime })} placeholder="18:00" maxLength={5} style={[styles.shiftInput, { color: colors.text, borderColor: colors.border, backgroundColor: colors.surface }]} />
                  </View>
                </View>
                <View style={styles.shiftTimeField}>
                  <Text style={[styles.shiftFieldLabel, { color: colors.textTertiary }]}>AUTO-CLOSE AFTER SHIFT END (MINUTES)</Text>
                  <TextInput value={String(shift.autoCloseMinutes)} onChangeText={(value) => updateShiftDraft(shiftKey, shiftFallback, { autoCloseMinutes: Number(value) })} placeholder="120" keyboardType="number-pad" maxLength={3} style={[styles.shiftInput, { color: colors.text, borderColor: colors.border, backgroundColor: colors.surface }]} />
                </View>
                <View style={styles.shiftDaysRow}>
                  {SHIFT_DAYS.map((day) => {
                    const selected = shift.workingDays.includes(day.value);
                    return <Pressable key={`${shiftKey}:day:${day.value}`} onPress={() => updateShiftDraft(shiftKey, shiftFallback, { workingDays: selected ? shift.workingDays.filter((value) => value !== day.value) : [...shift.workingDays, day.value] })} style={[styles.dayChip, { borderColor: selected ? colors.primary : colors.border, backgroundColor: selected ? colors.primary + "16" : colors.surface }]}><Text style={[styles.dayChipText, { color: selected ? colors.primary : colors.textTertiary }]}>{day.label}</Text></Pressable>;
                  })}
                </View>
                <Pressable disabled={Boolean(savingShiftKey)} onPress={() => void saveShift(shiftKey, shiftFallback)} style={[styles.saveShiftButton, { backgroundColor: colors.primary, opacity: savingShiftKey ? 0.7 : 1 }]}>
                  {savingShiftKey === shiftKey ? <ActivityIndicator size="small" color="#fff" /> : <Ionicons name="time-outline" size={15} color="#fff" />}
                  <Text style={styles.actionButtonText}>{savingShiftKey === shiftKey ? "Saving" : "Save Shift"}</Text>
                </Pressable>
              </View>
            )}

            <View style={styles.actionRow}>
              <Pressable
                disabled={Boolean(savingAccessId)}
                onPress={() => saveEmployeeAccess(employee)}
                style={({ pressed }) => [
                  styles.actionButton,
                  { backgroundColor: colors.primary, opacity: savingAccessId || pressed ? 0.75 : 1 },
                ]}
              >
                {isSavingAccess ? (
                  <ActivityIndicator color="#FFFFFF" size="small" />
                ) : (
                  <Ionicons name="save-outline" size={15} color="#FFFFFF" />
                )}
                <Text style={styles.actionButtonText}>{isSavingAccess ? "Saving" : "Save Access"}</Text>
              </Pressable>
              <Pressable
                disabled={Boolean(resettingId)}
                onPress={() => confirmResetEmployeeSession(employee)}
                style={({ pressed }) => [
                  styles.resetButton,
                  {
                    borderColor: `${colors.warning}55`,
                    backgroundColor: `${colors.warning}12`,
                    opacity: resettingId || pressed ? 0.72 : 1,
                  },
                ]}
              >
                {isResetting ? (
                  <ActivityIndicator color={colors.warning} size="small" />
                ) : (
                  <Ionicons name="phone-portrait-outline" size={17} color={colors.warning} />
                )}
                <Text style={[styles.resetText, { color: colors.warning }]}>
                  {isResetting ? "Resetting" : "Reset Session"}
                </Text>
              </Pressable>
              <Pressable
                disabled={Boolean(deletingId) || isProtectedDelete}
                onPress={() => confirmDeleteEmployee(employee)}
                style={({ pressed }) => [
                  styles.deleteButton,
                  {
                    borderColor: isProtectedDelete ? colors.border : `${colors.danger}44`,
                    backgroundColor: isProtectedDelete ? colors.backgroundElevated : `${colors.danger}10`,
                    opacity: deletingId || pressed || isProtectedDelete ? 0.72 : 1,
                  },
                ]}
              >
                {isDeleting ? (
                  <ActivityIndicator color={colors.danger} size="small" />
                ) : (
                  <Ionicons
                    name={isProtectedDelete ? "lock-closed-outline" : "trash-outline"}
                    size={17}
                    color={isProtectedDelete ? colors.textTertiary : colors.danger}
                  />
                )}
                <Text style={[styles.deleteText, { color: isProtectedDelete ? colors.textTertiary : colors.danger }]}>
                  {isProtectedDelete ? "Protected" : "Delete"}
                </Text>
              </Pressable>
            </View>
          </View>
        );
      })}

      <View style={[styles.sectionDivider, { backgroundColor: colors.borderLight }]} />

      <View style={styles.subHeaderRow}>
        <View style={styles.headerCopy}>
          <Text style={[styles.sectionTitle, { color: colors.text }]}>Office Geofence Assignments</Text>
          <Text style={[styles.subtitle, { color: colors.textSecondary }]}>
            Manual view for office GPS zones. Normal workspace access saves auto-sync these assignments.
          </Text>
        </View>
        <Text style={[styles.countBadge, { color: colors.primary, backgroundColor: `${colors.primary}12` }]}>
          {geofences.length}
        </Text>
      </View>

      {!busy && !error && !geofences.length ? (
        <View style={[styles.emptyBox, { borderColor: colors.borderLight, backgroundColor: colors.surface }]}>
          <Ionicons name="location-outline" size={22} color={colors.warning} />
          <Text style={[styles.emptyText, { color: colors.textSecondary }]}>No office geofence saved yet.</Text>
        </View>
      ) : null}

      {geofences.map((zone) => {
        const assigned = zone.assignedEmployeeIds || [];
        const isSaving = savingGeofenceId === zone.id;
        const zoneCompany = zone.companyId ? companyById.get(zone.companyId) : null;
        // The all-company roster can contain one row per employee/workspace.
        // A geofence assignment is identity-based, so render each employee
        // only once and prefer the row that actually belongs to this zone.
        const eligibleEmployeesById = new Map<string, (typeof managedEmployees)[number]>();
        for (const employee of managedEmployees) {
          const employeeId = getEmployeeId(employee);
          if (!employeeId) continue;
          const employeeCompanyIds = getEmployeeCompanyIds(employee, null);
          const belongsToZone = !zone.companyId || employeeCompanyIds.includes(zone.companyId);
          if (!belongsToZone && !assigned.includes(employeeId)) continue;
          const existing = eligibleEmployeesById.get(employeeId);
          if (!existing || belongsToZone) eligibleEmployeesById.set(employeeId, employee);
        }
        const eligibleEmployees = Array.from(eligibleEmployeesById.values());
        return (
          <View key={zone.id} style={[styles.requestCard, { borderColor: colors.borderLight, backgroundColor: colors.surface }]}>
            <View style={styles.requestTopRow}>
              <View style={styles.requestCopy}>
                <Text style={[styles.requestName, { color: colors.text }]}>{zone.name}</Text>
                <Text style={[styles.requestMeta, { color: colors.textSecondary }]}>
                  {zoneCompany?.name || zone.companyId || "Workspace"} - Radius {Math.round(zone.radiusMeters)}m - {assigned.length} assigned
                </Text>
                {!assigned.length ? (
                  <Text style={[styles.warningText, { color: colors.warning }]}>
                    No employee assigned. Auto-checkout cannot monitor anyone here.
                  </Text>
                ) : null}
              </View>
              {isSaving ? <ActivityIndicator color={colors.primary} /> : null}
            </View>

            <View style={styles.chipRow}>
              {eligibleEmployees.map((employee) => {
                const employeeId = getEmployeeId(employee);
                if (!employeeId) return null;
                const active = assigned.includes(employeeId);
                return (
                  <Pressable
                    key={`${zone.id}:${employeeId}`}
                    disabled={Boolean(savingGeofenceId)}
                    onPress={() => void toggleGeofenceEmployee(zone, employee)}
                    style={[
                      styles.chip,
                      {
                        borderColor: active ? colors.success : colors.border,
                        backgroundColor: active ? `${colors.success}16` : colors.backgroundElevated,
                        opacity: savingGeofenceId ? 0.72 : 1,
                      },
                    ]}
                  >
                    <Text style={[styles.chipText, { color: active ? colors.success : colors.textSecondary }]}>
                      {getEmployeeName(employee)}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
            {!eligibleEmployees.length ? (
              <Text style={[styles.warningText, { color: colors.warning }]}>
                No employee has access to this workspace yet. Give workspace access above and save once.
              </Text>
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  panel: {
    borderRadius: 18,
    borderWidth: 1,
    padding: 12,
    gap: 10,
  },
  headerRow: {
    flexDirection: "row",
    gap: 12,
    alignItems: "center",
  },
  headerIcon: {
    width: 42,
    height: 42,
    borderRadius: 21,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgba(14,95,216,0.12)",
  },
  headerCopy: {
    flex: 1,
    gap: 3,
  },
  title: {
    fontFamily: "Inter_700Bold",
    fontSize: 18,
  },
  subtitle: {
    fontFamily: "Inter_400Regular",
    fontSize: 13,
    lineHeight: 18,
  },
  refreshButton: {
    minHeight: 38,
    borderRadius: 12,
    borderWidth: 1,
    paddingHorizontal: 14,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
  },
  refreshText: {
    fontFamily: "Inter_600SemiBold",
    fontSize: 13,
  },
  errorText: {
    fontFamily: "Inter_500Medium",
    fontSize: 13,
    lineHeight: 18,
  },
  emptyBox: {
    minHeight: 64,
    borderRadius: 16,
    borderWidth: 1,
    paddingHorizontal: 14,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  emptyText: {
    fontFamily: "Inter_500Medium",
    fontSize: 13,
  },
  requestCard: {
    borderRadius: 18,
    borderWidth: 1,
    padding: 14,
    gap: 10,
  },
  requestTopRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
  },
  requestCopy: {
    flex: 1,
    gap: 3,
  },
  requestName: {
    fontFamily: "Inter_700Bold",
    fontSize: 16,
  },
  requestMeta: {
    fontFamily: "Inter_400Regular",
    fontSize: 12.5,
    lineHeight: 17,
  },
  groupLabel: {
    marginTop: 2,
    fontFamily: "Inter_700Bold",
    fontSize: 11,
    textTransform: "uppercase",
  },
  chipRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  chip: {
    minHeight: 34,
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: 12,
    alignItems: "center",
    justifyContent: "center",
  },
  chipText: {
    fontFamily: "Inter_600SemiBold",
    fontSize: 12,
  },
  helperText: {
    marginTop: -3,
    fontFamily: "Inter_400Regular",
    fontSize: 12,
    lineHeight: 17,
  },
  actionRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
    marginTop: 4,
  },
  actionButton: {
    minHeight: 36,
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
    flexDirection: "row",
    gap: 6,
    paddingHorizontal: 12,
  },
  actionButtonText: {
    color: "#FFFFFF",
    fontFamily: "Inter_700Bold",
    fontSize: 12,
  },
  sectionDivider: {
    height: 1,
    borderRadius: 999,
    marginVertical: 2,
  },
  subHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  sectionTitle: {
    fontFamily: "Inter_700Bold",
    fontSize: 17,
  },
  countBadge: {
    minWidth: 34,
    minHeight: 28,
    borderRadius: 999,
    paddingHorizontal: 10,
    textAlign: "center",
    textAlignVertical: "center",
    fontFamily: "Inter_700Bold",
    fontSize: 12,
  },
  employeeCard: {
    borderRadius: 14,
    borderWidth: 1,
    padding: 10,
    gap: 8,
  },
  employeeTopRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  employeeAvatar: {
    width: 42,
    height: 42,
    borderRadius: 21,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgba(14,95,216,0.12)",
  },
  employeeAvatarText: {
    fontFamily: "Inter_700Bold",
    fontSize: 13,
  },
  employeeCopy: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  deleteButton: {
    minHeight: 36,
    borderRadius: 12,
    borderWidth: 1,
    paddingHorizontal: 11,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  resetButton: {
    minHeight: 36,
    borderRadius: 12,
    borderWidth: 1,
    paddingHorizontal: 11,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  deleteText: {
    fontFamily: "Inter_700Bold",
    fontSize: 12,
  },
  resetText: {
    fontFamily: "Inter_700Bold",
    fontSize: 12,
  },
  shiftBox: { borderWidth: 1, borderRadius: 12, padding: 10, gap: 8 },
  shiftHeaderRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  shiftToggle: { minWidth: 42, minHeight: 28, borderRadius: 999, alignItems: "center", justifyContent: "center" },
  shiftToggleText: { fontFamily: "Inter_700Bold", fontSize: 10 },
  shiftTimeRow: { flexDirection: "row", gap: 8 },
  shiftTimeField: { flex: 1, gap: 4 },
  shiftFieldLabel: { fontFamily: "Inter_700Bold", fontSize: 9 },
  shiftInput: { height: 36, borderWidth: 1, borderRadius: 9, paddingHorizontal: 10, fontFamily: "Inter_600SemiBold", fontSize: 13 },
  shiftDaysRow: { flexDirection: "row", gap: 5, flexWrap: "wrap" },
  dayChip: { minWidth: 32, height: 30, borderWidth: 1, borderRadius: 8, alignItems: "center", justifyContent: "center", paddingHorizontal: 5 },
  dayChipText: { fontFamily: "Inter_700Bold", fontSize: 10 },
  saveShiftButton: { minHeight: 34, borderRadius: 9, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6 },
  warningText: {
    fontFamily: "Inter_600SemiBold",
    fontSize: 12,
    lineHeight: 17,
  },
});
