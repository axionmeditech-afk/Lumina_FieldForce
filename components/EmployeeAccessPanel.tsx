import { randomUUID } from "expo-crypto";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Alert, Pressable, StyleSheet, Text, TextInput, View } from "react-native";
import Ionicons from "@expo/vector-icons/Ionicons";
import { useAuth } from "@/contexts/AuthContext";
import { useAppTheme } from "@/contexts/ThemeContext";
import {
  deleteUserRemote,
  getAdminAutoCheckoutPoliciesRemote,
  getAdminTrackingPoliciesRemote,
  getAdminAccessRequests,
  getCompanyGeofences,
  getCompanyProfilesRemote,
  getUsersRemote,
  resetUserSessionRemote,
  reviewAdminAccessRequest,
  type DolibarrUser,
  updateGeofence,
  updateUserAccessRemote,
} from "@/lib/attendance-api";
import type { CompanyProfile, Geofence, UserAccessRequest, UserRole } from "@/lib/types";
import { coalesceEmployeeRoster } from "@/lib/employee-access-roster";
import { employeeAccessKey, retainEmployeeAccessDrafts, sameWorkspaceSelection } from "@/lib/employee-access-drafts";
import { CredentialRecoveryPanel } from './CredentialRecoveryPanel';
import { AccountRecoveryPanel } from './AccountRecoveryPanel';
import { assertAccessPanelData } from '@/lib/access-panel-data';

const ASSIGNABLE_ROLES: UserRole[] = ["employee", "salesperson", "manager", "hr", "admin"];

function normalize(value: string): string {
  return value.trim().toLowerCase();
}

function getRequestLabel(request: UserAccessRequest): string {
  return request.requestedCompanyName?.trim() || request.requestedBranch?.trim() || "New registration";
}

function getEmployeeId(employee: DolibarrUser): string {
  return employeeAccessKey(employee);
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

function getEmployeeCompanyIds(employee: DolibarrUser): string[] {
  const ids = [
    ...(Array.isArray(employee.assignedCompanyIds) ? employee.assignedCompanyIds : []),
    employee.companyId,
  ]
    .map((item) => String(item || "").trim())
    .filter(Boolean);
  return Array.from(new Set(ids));
}

export function EmployeeAccessPanel({ refreshToken = 0 }: { refreshToken?: number } = {}) {
  const { user, company, refreshSession } = useAuth();
  const { colors } = useAppTheme();
  const [requests, setRequests] = useState<UserAccessRequest[]>([]);
  const [employees, setEmployees] = useState<DolibarrUser[]>([]);
  const rosterRef = useRef<DolibarrUser[]>([]);
  const [geofences, setGeofences] = useState<Geofence[]>([]);
  const [companies, setCompanies] = useState<CompanyProfile[]>([]);
  const [selectedRoleByRequest, setSelectedRoleByRequest] = useState<Record<string, UserRole>>({});
  const [selectedCompanyIdsByRequest, setSelectedCompanyIdsByRequest] = useState<Record<string, string[]>>({});
  const [selectedRoleByEmployee, setSelectedRoleByEmployee] = useState<Record<string, UserRole>>({});
  const [selectedCompanyIdsByEmployee, setSelectedCompanyIdsByEmployee] = useState<Record<string, string[]>>({});
  const [autoCheckoutPolicies, setAutoCheckoutPolicies] = useState<Record<string, boolean>>({});
  const [autoCheckoutDrafts, setAutoCheckoutDrafts] = useState<Record<string, boolean>>({});
  const [autoCheckoutPoliciesLoaded, setAutoCheckoutPoliciesLoaded] = useState(false);
  const [trackingPolicies, setTrackingPolicies] = useState<Record<string, boolean>>({});
  const [trackingDrafts, setTrackingDrafts] = useState<Record<string, boolean>>({});
  const [trackingPoliciesLoaded, setTrackingPoliciesLoaded] = useState(false);
  const loadSequence = useRef(0);
  const [busy, setBusy] = useState(false);
  const [reviewingId, setReviewingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [resettingId, setResettingId] = useState<string | null>(null);
  const [savingAccessId, setSavingAccessId] = useState<string | null>(null);
  const savingAccessRef = useRef(false);
  const accountActionRef = useRef(false);
  const actionRequests = useRef(new Map<string, string>());
  const [savingGeofenceId, setSavingGeofenceId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [saveFeedback, setSaveFeedback] = useState<Record<string, { failed: boolean; message: string }>>({});
  const [employeeSearch, setEmployeeSearch] = useState('');
  const [employeeLimit, setEmployeeLimit] = useState(25);
  const [expandedEmployee, setExpandedEmployee] = useState<string | null>(null);
  const [geofencesOpen, setGeofencesOpen] = useState(false);
  const [geofencesLoading, setGeofencesLoading] = useState(false);
  const [geofencesError, setGeofencesError] = useState('');
  const geofenceSequence = useRef(0);
  const alive = useRef(true);

  const isAdmin = user?.role === "admin";
  const activeCompanyId = company?.id || "";
  const currentUserId = user?.id || "";
  const currentUserEmail = user?.email ? normalize(user.email) : "";

  const load = useCallback(async () => {
    if (!isAdmin || !alive.current) return;
    const sequence = ++loadSequence.current;
    setBusy(true);
    setError("");
    try {
      const [pending, companyList, employeeList, policies, tracking] = await Promise.all([
        getAdminAccessRequests("pending"),
        getCompanyProfilesRemote(),
        getUsersRemote({ allCompanies: true }),
        getAdminAutoCheckoutPoliciesRemote().catch(() => null),
        getAdminTrackingPoliciesRemote().catch(() => null),
      ]);
      if (sequence !== loadSequence.current) return;
      assertAccessPanelData(pending, companyList, employeeList);
      const roster = coalesceEmployeeRoster(employeeList);
      geofenceSequence.current++;
      setGeofencesOpen(false); setGeofences([]); setGeofencesLoading(false); setGeofencesError('');
      setRequests(pending);
      setCompanies(companyList);
      const previousRoster = rosterRef.current;
      setSelectedRoleByEmployee((current) => retainEmployeeAccessDrafts(current, previousRoster, roster));
      setSelectedCompanyIdsByEmployee((current) => retainEmployeeAccessDrafts(current, previousRoster, roster));
      setAutoCheckoutDrafts((current) => retainEmployeeAccessDrafts(current, previousRoster, roster));
      setTrackingDrafts((current) => retainEmployeeAccessDrafts(current, previousRoster, roster));
      setSaveFeedback((current) => retainEmployeeAccessDrafts(current, previousRoster, roster));
      rosterRef.current = roster;
      setEmployees(roster);
      setAutoCheckoutPolicies(policies || {});
      setAutoCheckoutPoliciesLoaded(Boolean(policies));
      if (!policies) setError("Auto-checkout settings could not be loaded. Check the server connection; switches are disabled until they load.");
      setTrackingPolicies(tracking || {});
      setTrackingPoliciesLoaded(Boolean(tracking));
      if (!tracking) setError("Tracking settings could not be loaded. Check the server connection; switches are disabled until they load.");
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
    } catch (event) {
      if (sequence !== loadSequence.current) return;
      setAutoCheckoutPoliciesLoaded(false);
      setTrackingPoliciesLoaded(false);
      setError(event instanceof Error ? event.message : "Unable to load pending registrations.");
    } finally {
      if (sequence === loadSequence.current) setBusy(false);
    }
  }, [activeCompanyId, isAdmin]);

  const loadGeofences = useCallback(async () => {
    if (!alive.current) return;
    const sequence = ++geofenceSequence.current;
    setGeofencesLoading(true); setGeofencesError('');
    try {
      const ids = [...new Set([activeCompanyId, ...companies.map(item => item.id)].filter(Boolean))];
      const groups = await Promise.all(ids.map(id => getCompanyGeofences(id)));
      if (sequence !== geofenceSequence.current) return;
      setGeofences([...new Map(groups.flat().map(zone => [zone.id, zone] as const)).values()]);
    } catch {
      if (sequence === geofenceSequence.current) setGeofencesError('Office assignments could not be refreshed. Retry before changing them.');
    } finally { if (sequence === geofenceSequence.current) setGeofencesLoading(false); }
  }, [activeCompanyId, companies]);

  useEffect(() => {
    alive.current = true;
    const requests = loadSequence, offices = geofenceSequence;
    const timer = setTimeout(() => {
      void load();
    }, 0);
    return () => { alive.current = false; clearTimeout(timer); requests.current++; offices.current++; };
  }, [load, refreshToken]);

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
        const canonical = (value: string) => value.replace(/^dolibarr_(\d+)$/i, '$1');
        if (currentUserId && canonical(id) === canonical(currentUserId)) return false;
        if (!id && !currentUserId && currentUserEmail && email === currentUserEmail) return false;
        return true;
      }),
    [currentUserEmail, currentUserId, employees],
  );
  const matchingEmployees = useMemo(() => {
    const search = employeeSearch.trim().toLowerCase();
    return managedEmployees.filter(employee => !search || [getEmployeeName(employee), getEmployeeEmail(employee), getEmployeeId(employee),
      ...getEmployeeCompanyIds(employee).map(id => companyById.get(id)?.name || id)].join(' ').toLowerCase().includes(search));
  }, [managedEmployees, employeeSearch, companyById]);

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

  const clearSaveFeedback = (employeeKey: string) => {
    setSaveFeedback((current) => {
      const next = { ...current };
      delete next[employeeKey];
      return next;
    });
  };

  const toggleEmployeeCompany = (employee: DolibarrUser, companyId: string) => {
    const employeeKey = getEmployeeId(employee);
    clearSaveFeedback(employeeKey);
    setSelectedCompanyIdsByEmployee((current) => {
      const selected = current[employeeKey] ?? getEmployeeCompanyIds(employee);
      const next = selected.includes(companyId)
        ? selected.filter((id) => id !== companyId)
        : [...selected, companyId];
      return { ...current, [employeeKey]: next };
    });
  };

  const toggleAutoCheckout = (employee: DolibarrUser) => {
    const id = getEmployeeId(employee);
    if (!id || !autoCheckoutPoliciesLoaded || savingAccessId) return;
    clearSaveFeedback(id);
    setAutoCheckoutDrafts((current) => ({
      ...current,
      [id]: !(current[id] ?? autoCheckoutPolicies[id] ?? true),
    }));
  };

  const toggleTracking = (employee: DolibarrUser) => {
    const id = getEmployeeId(employee);
    if (!id || !trackingPoliciesLoaded || savingAccessId) return;
    clearSaveFeedback(id);
    setTrackingDrafts((current) => ({
      ...current,
      [id]: !(current[id] ?? trackingPolicies[id] ?? true),
    }));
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
    if (!id) {
      Alert.alert("Cannot deactivate", "Refresh Account & Access to recover this account ID.");
      return;
    }
    Alert.alert(
      "Deactivate account?",
      `Remove app and office access for ${name}? History is retained. Any open attendance will be system-closed for administrator review.`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: "Deactivate",
          style: "destructive",
          onPress: async () => {
            const deleteKey = id || email;
            if (accountActionRef.current) return;
            accountActionRef.current = true;
            const actionKey = `deactivate:${id}:${email}`;
            const requestId = actionRequests.current.get(actionKey) || randomUUID();
            actionRequests.current.set(actionKey, requestId);
            setDeletingId(deleteKey);
            try {
              await deleteUserRemote(id, {
                requestId,
                email,
                login: employee.login ? String(employee.login) : null,
                companyId: employee.companyId || company?.id || null,
                name,
              });
              await Promise.all([load(), refreshSession()]);
            } catch (event) {
              Alert.alert("Deactivation not confirmed", event instanceof Error ? event.message : "Please retry.");
            } finally {
              accountActionRef.current = false;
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
    const autoCheckoutEnabled = autoCheckoutDrafts[id] ?? autoCheckoutPolicies[id] ?? true;
    const trackingEnabled = trackingDrafts[id] ?? trackingPolicies[id] ?? true;
    const companyIds = selectedCompanyIdsByEmployee[employeeKey] ?? getEmployeeCompanyIds(employee);
    const validCompanyIds = Array.from(new Set(companyIds.filter((companyId) => companyById.has(companyId))));
    if (!employeeKey) {
      Alert.alert("Cannot update", "This employee record is missing both id and email.");
      return;
    }
    if (!validCompanyIds.length) {
      Alert.alert("Company required", "Select at least one company before saving access.");
      return;
    }
    if (!autoCheckoutPoliciesLoaded || !trackingPoliciesLoaded) {
      Alert.alert("Settings unavailable", "Refresh the page before saving access and tracking settings.");
      return;
    }
    const performSave = async () => {
      if (savingAccessRef.current) return;
      savingAccessRef.current = true;
      // Discard any older roster/policy response started before this save.
      ++loadSequence.current;
      setSavingAccessId(employeeKey);
      clearSaveFeedback(employeeKey);
      let serverConfirmed = false;
      try {
        const result = await updateUserAccessRemote(id || email, {
          email,
          login: employee.login ? String(employee.login) : null,
          name,
          role,
          companyIds: validCompanyIds,
          autoCheckoutEnabled,
          trackingEnabled,
        });
        const savedId = String(result.user?.id || "").trim();
        if (!result.ok || !savedId || result.user?.autoCheckoutEnabled !== autoCheckoutEnabled || result.user?.trackingEnabled !== trackingEnabled) {
          throw new Error("The server did not confirm every access and tracking setting. Update the server before retrying.");
        }
        serverConfirmed = true;
        const [savedPolicies, savedTrackingPolicies, savedRosterRows] = await Promise.all([
          getAdminAutoCheckoutPoliciesRemote(),
          getAdminTrackingPoliciesRemote(),
          getUsersRemote({ allCompanies: true }),
        ]);
        if (savedPolicies[savedId] !== autoCheckoutEnabled) {
          throw new Error("Auto-checkout changed during access save. Please retry.");
        }
        if (savedTrackingPolicies[savedId] !== trackingEnabled) {
          throw new Error("Tracking changed during access save. Please retry.");
        }
        // Save returns the resolved canonical ID. A same-email account is not
        // proof that this account's role/workspace changes persisted.
        const savedEmployee = coalesceEmployeeRoster(savedRosterRows).find((item) =>
          getEmployeeId(item).replace(/^dolibarr_(\d+)$/i, '$1') === savedId.replace(/^dolibarr_(\d+)$/i, '$1'));
        const savedCompanyIds = savedEmployee ? getEmployeeCompanyIds(savedEmployee).filter((companyId) => companyById.has(companyId)) : [];
        if (!savedEmployee || savedCompanyIds.length !== validCompanyIds.length || validCompanyIds.some((companyId) => !savedCompanyIds.includes(companyId))) {
          throw new Error("Workspace access was not retained. Please retry; no success was reported.");
        }
        if (getEmployeeRole(savedEmployee) !== role) {
          throw new Error("Role access was not retained. Please retry; no success was reported.");
        }
        setAutoCheckoutPolicies(savedPolicies);
        setTrackingPolicies(savedTrackingPolicies);
        setAutoCheckoutDrafts((current) => {
          const next = { ...current };
          delete next[id];
          return next;
        });
        setTrackingDrafts((current) => {
          const next = { ...current };
          delete next[id];
          return next;
        });
        setSelectedRoleByEmployee((current) => {
          const next = { ...current };
          delete next[employeeKey];
          return next;
        });
        setSelectedCompanyIdsByEmployee((current) => {
          const next = { ...current };
          delete next[employeeKey];
          return next;
        });
        await load();
        await refreshSession().catch(console.warn);
        setSaveFeedback((current) => ({ ...current, [savedId]: { failed: Boolean(result.warning), message: result.warning || "Access saved and verified." } }));
        if (result.warning) Alert.alert("Saved with warning", result.warning);
      } catch (event) {
        const title = serverConfirmed ? "Saved, but verification failed" : "Access update failed";
        const message = event instanceof Error ? event.message : "Please retry.";
        setSaveFeedback((current) => ({ ...current, [employeeKey]: { failed: true, message: `${title}. ${message}` } }));
        Alert.alert(title, message);
        await load();
      } finally {
        savingAccessRef.current = false;
        setSavingAccessId(null);
      }
    };
    if (role === "admin" && getEmployeeRole(employee) !== "admin") {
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
    if (!id) {
      Alert.alert("Cannot reset", "Refresh Account & Access to recover this account ID.");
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
            if (accountActionRef.current) return;
            accountActionRef.current = true;
            const actionKey = `reset:${id}:${email}`;
            const requestId = actionRequests.current.get(actionKey) || randomUUID();
            actionRequests.current.set(actionKey, requestId);
            setResettingId(employeeKey);
            try {
              await resetUserSessionRemote(id, {
                requestId,
                email,
                login: employee.login ? String(employee.login) : null,
                name,
              });
              actionRequests.current.delete(actionKey);
              Alert.alert("Session reset", `${name} can now sign in on the correct device.`);
              void load().catch(() => undefined);
            } catch (event) {
              Alert.alert("Reset failed", event instanceof Error ? event.message : "Please retry.");
            } finally {
              accountActionRef.current = false;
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

  return (
    <View style={[styles.panel, { borderColor: colors.border, backgroundColor: colors.backgroundElevated }]}>
      <View style={styles.headerRow}>
        <View style={styles.headerCopy}>
          <Text style={[styles.title, { color: colors.text }]}>People & access</Text>
        </View>

      <Pressable
        accessibilityRole="button" accessibilityLabel={busy ? 'Loading people' : 'Refresh people'}
        disabled={busy}
        onPress={() => void load()}
        style={({ pressed }) => [
          styles.refreshButton,
          { borderColor: colors.border, backgroundColor: colors.surface, opacity: pressed || busy ? 0.75 : 1 },
        ]}
      >
        {busy ? <ActivityIndicator color={colors.primary} /> : <Ionicons name="refresh" size={17} color={colors.primary} />}
      </Pressable>
      </View>

      {!!error && (
        <Text style={[styles.errorText, { color: colors.danger }]}>
          {error}
        </Text>
      )}

      {!busy && !error && !requests.length ? (
        <Text style={[styles.emptyText, { color: colors.textSecondary }]}>No pending registrations</Text>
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

      <TextInput accessibilityLabel="Search people" value={employeeSearch} onChangeText={value => { setEmployeeSearch(value); setEmployeeLimit(25); }} placeholder="Search name, account or workspace" placeholderTextColor={colors.textSecondary} style={{ minHeight:44, padding:10, borderWidth:1, borderRadius:8, borderColor:colors.border, color:colors.text }}/>
      {!!managedEmployees.length && !matchingEmployees.length ? <Text style={{color:colors.textSecondary}}>No matching people.</Text> : null}
      {matchingEmployees.slice(0, employeeLimit).map((employee) => {
        const id = getEmployeeId(employee);
        const email = getEmployeeEmail(employee);
        const name = getEmployeeName(employee);
        const deleteKey = id || email;
        const role = selectedRoleByEmployee[deleteKey] || getEmployeeRole(employee);
        const selectedCompanies = selectedCompanyIdsByEmployee[deleteKey] ?? getEmployeeCompanyIds(employee);
        const savedCompanyNames = getEmployeeCompanyIds(employee)
          .map((companyId) => companyById.get(companyId)?.name)
          .filter(Boolean)
          .join(", ");
        const isProtectedDelete = isAdminLikeEmployee(employee);
        const isDeleting = deletingId === deleteKey;
        const isResetting = resettingId === deleteKey;
        const isSavingAccess = savingAccessId === deleteKey;
        const autoCheckoutOn = autoCheckoutPoliciesLoaded && (autoCheckoutDrafts[id] ?? autoCheckoutPolicies[id] ?? true);
        const trackingOn = trackingPoliciesLoaded && (trackingDrafts[id] ?? trackingPolicies[id] ?? true);
        const hasUnsavedChanges = role !== getEmployeeRole(employee) ||
          !sameWorkspaceSelection(selectedCompanies, getEmployeeCompanyIds(employee)) ||
          (autoCheckoutPoliciesLoaded && autoCheckoutOn !== (autoCheckoutPolicies[id] ?? true)) ||
          (trackingPoliciesLoaded && trackingOn !== (trackingPolicies[id] ?? true));
        const feedback = saveFeedback[deleteKey];
        return (
          <View key={`${employee.companyId || company?.id || "company"}:${deleteKey}`} style={[styles.employeeCard, { borderColor: colors.borderLight, backgroundColor: colors.surface }]}>
            <Pressable accessibilityRole="button" accessibilityLabel={`Edit access for ${name}`} accessibilityState={{ expanded: expandedEmployee === deleteKey }}
              onPress={() => setExpandedEmployee(current => current === deleteKey ? null : deleteKey)} style={styles.employeeTopRow}>
              <View style={styles.employeeAvatar}>
                <Text style={[styles.employeeAvatarText, { color: colors.primary }]}>
                  {name.split(/\s+/).slice(0, 2).map((part) => part[0]?.toUpperCase() || "").join("") || "E"}
                </Text>
              </View>
              <View style={styles.employeeCopy}>
                <Text style={[styles.requestName, { color: colors.text }]} numberOfLines={1}>{name}</Text>
                <Text style={[styles.requestMeta, { color: colors.textSecondary }]} numberOfLines={1}>
                  {email || employee.login || "No email"}
                </Text>
                <Text style={[styles.requestMeta, { color: colors.textSecondary }]} numberOfLines={1}>
                  {getEmployeeRole(employee)} · {savedCompanyNames || "Unassigned"}{savedCompanyNames && employee.branch ? ` - ${employee.branch}` : ""}
                </Text>
              </View>
              <Ionicons name={expandedEmployee === deleteKey ? 'chevron-up' : 'chevron-down'} size={18} color={colors.textSecondary} />
            </Pressable>

            {hasUnsavedChanges ? <Text accessibilityLiveRegion="polite" style={{color:colors.warning}}>Unsaved changes</Text> : null}
            {expandedEmployee === deleteKey ? <>
            <Text selectable style={[styles.requestMeta, { color: colors.textTertiary }]}>Account {id || "ID unavailable"}</Text>
            <Text style={[styles.groupLabel, { color: colors.textSecondary }]}>Role access</Text>
            <View style={styles.chipRow}>
              {ASSIGNABLE_ROLES.map((item) => {
                const active = role === item;
                return (
                  <Pressable
                    key={`${deleteKey}:role:${item}`}
                    accessibilityRole="radio"
                    accessibilityState={{ selected: active, disabled: Boolean(savingAccessId) }}
                    disabled={Boolean(savingAccessId)}
                    onPress={() => { clearSaveFeedback(deleteKey); setSelectedRoleByEmployee((current) => ({ ...current, [deleteKey]: item })); }}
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
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked: active, disabled: Boolean(savingAccessId) }}
                    disabled={Boolean(savingAccessId)}
                    onPress={() => toggleEmployeeCompany(employee, item.id)}
                    style={[
                      styles.chip,
                      {
                        borderColor: active ? colors.success : colors.border,
                        backgroundColor: active ? `${colors.success}16` : colors.backgroundElevated,
                      },
                    ]}
                  >
                    <Text style={[styles.chipText, { color: active ? colors.success : colors.textSecondary }]}>
                      {active ? "\u2713 " : ""}{item.name}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
            <View style={styles.autoCheckoutRow}>
              <View style={{ flex: 1 }}>
                <Text style={[styles.groupLabel, { color: colors.textSecondary }]}>Auto-checkout</Text>
              </View>
              <Pressable
                accessibilityRole="switch"
                accessibilityLabel="Auto-checkout"
                accessibilityState={{ checked: autoCheckoutOn, disabled: !autoCheckoutPoliciesLoaded || Boolean(savingAccessId) }}
                disabled={!autoCheckoutPoliciesLoaded || Boolean(savingAccessId)}
                onPress={() => toggleAutoCheckout(employee)}
                style={[styles.autoCheckoutToggle, { backgroundColor: autoCheckoutOn ? colors.success + "18" : colors.borderLight, opacity: !autoCheckoutPoliciesLoaded || savingAccessId ? 0.6 : 1 }]}
              >
                <Text style={{ color: autoCheckoutOn ? colors.success : colors.textSecondary, fontFamily: "Inter_700Bold", fontSize: 11 }}>
                  {!autoCheckoutPoliciesLoaded ? "..." : autoCheckoutOn ? "ON" : "OFF"}
                </Text>
              </Pressable>
            </View>
            <View style={styles.autoCheckoutRow}>
              <View style={{ flex: 1 }}>
                <Text style={[styles.groupLabel, { color: colors.textSecondary }]}>Live tracking during check-in</Text>
              </View>
              <Pressable
                accessibilityRole="switch"
                accessibilityLabel="Live tracking during check-in"
                accessibilityState={{ checked: trackingOn, disabled: !trackingPoliciesLoaded || Boolean(savingAccessId) }}
                disabled={!trackingPoliciesLoaded || Boolean(savingAccessId)}
                onPress={() => toggleTracking(employee)}
                style={[styles.autoCheckoutToggle, { backgroundColor: trackingOn ? colors.success + "18" : colors.borderLight, opacity: !trackingPoliciesLoaded || savingAccessId ? 0.6 : 1 }]}
              >
                <Text style={{ color: trackingOn ? colors.success : colors.textSecondary, fontFamily: "Inter_700Bold", fontSize: 11 }}>
                  {!trackingPoliciesLoaded ? "..." : trackingOn ? "ON" : "OFF"}
                </Text>
              </Pressable>
            </View>

            {hasUnsavedChanges ? <Text accessibilityLiveRegion="polite" style={[styles.requestMeta, { color: colors.warning }]}>Unsaved changes</Text> : null}
            {feedback ? <Text accessibilityLiveRegion="polite" style={[styles.requestMeta, { color: feedback.failed ? colors.danger : colors.success }]}>{feedback.message}</Text> : null}
            <View style={styles.actionRow}>
              <Pressable
                disabled={Boolean(savingAccessId) || !autoCheckoutPoliciesLoaded || !trackingPoliciesLoaded}
                onPress={() => saveEmployeeAccess(employee)}
                style={({ pressed }) => [
                  styles.actionButton,
                  { backgroundColor: colors.primary, opacity: savingAccessId || !autoCheckoutPoliciesLoaded || !trackingPoliciesLoaded || pressed ? 0.75 : 1 },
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
                    name={isProtectedDelete ? "lock-closed-outline" : "person-remove-outline"}
                    size={17}
                    color={isProtectedDelete ? colors.textTertiary : colors.danger}
                  />
                )}
                <Text style={[styles.deleteText, { color: isProtectedDelete ? colors.textTertiary : colors.danger }]}>
                  {isProtectedDelete ? "Protected" : "Deactivate"}
                </Text>
              </Pressable>
            </View>
            {isAdmin && /^\d+$/.test(String(employee.id)) && String(employee.id)!==String(user?.id) ? <CredentialRecoveryPanel key={`${user?.id}:${company?.id}:${employee.id}:${employee.email}`} userId={String(employee.id)} /> : null}
            </> : null}
          </View>
        );
      })}

      {matchingEmployees.length > employeeLimit ? <Pressable accessibilityRole="button" onPress={() => setEmployeeLimit(value => value + 25)} style={{minHeight:44,justifyContent:'center'}}><Text style={{color:colors.primary}}>Show more people ({employeeLimit} of {matchingEmployees.length})</Text></Pressable> : null}

      {isAdmin ? <AccountRecoveryPanel key={`${user?.id}:${company?.id || ''}`} /> : null}

      <View style={[styles.sectionDivider, { backgroundColor: colors.borderLight }]} />

      <View style={styles.subHeaderRow}>
        <View style={styles.headerCopy}>
          <Text style={[styles.sectionTitle, { color: colors.text }]}>Office Geofence Assignments</Text>
        </View>
        {geofencesOpen && !geofencesError ? <Text style={[styles.countBadge, { color: colors.primary, backgroundColor: `${colors.primary}12` }]}>
          {geofencesLoading ? '…' : geofences.length}
        </Text> : null}
      </View>

      <Pressable accessibilityRole="button" accessibilityState={{expanded:geofencesOpen}} disabled={busy} onPress={() => { setGeofencesOpen(value => !value); if (!geofencesOpen) void loadGeofences(); }} style={{minHeight:44,justifyContent:'center'}}><Text style={{color:colors.primary}}>{geofencesOpen ? 'Hide office assignments' : 'Manage office assignments'}</Text></Pressable>
      {geofencesOpen ? <>
      {geofencesLoading ? <ActivityIndicator color={colors.primary}/> : null}
      {geofencesError ? <><Text accessibilityRole="alert" style={{color:colors.danger}}>{geofencesError}</Text><Pressable accessibilityRole="button" onPress={() => void loadGeofences()} style={{minHeight:44}}><Text style={{color:colors.primary}}>Retry office assignments</Text></Pressable></> : null}
      {!busy && !geofencesLoading && !geofencesError && !geofences.length ? (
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
          const employeeCompanyIds = getEmployeeCompanyIds(employee);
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
                    disabled={Boolean(savingGeofenceId) || geofencesLoading || Boolean(geofencesError)}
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
      </> : null}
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
  refreshButton: {
    minHeight: 44,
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
    minHeight: 44,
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
  actionRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
    marginTop: 4,
  },
  actionButton: {
    minHeight: 44,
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
    minHeight: 60,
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
    minHeight: 44,
    borderRadius: 12,
    borderWidth: 1,
    paddingHorizontal: 11,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  resetButton: {
    minHeight: 44,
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
  autoCheckoutRow: { flexDirection: "row", alignItems: "center", gap: 12, paddingTop: 8 },
  autoCheckoutToggle: { minWidth: 52, minHeight: 44, borderRadius: 999, alignItems: "center", justifyContent: "center" },
  warningText: {
    fontFamily: "Inter_600SemiBold",
    fontSize: 12,
    lineHeight: 17,
  },
});
