import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AppState,
  Image,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { createDashboardRefreshGate, createDashboardRosterCache } from "@/lib/dashboard-refresh";
import { Ionicons } from "@expo/vector-icons";
import { router, useIsFocused } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { EmployeeAttendanceOverview } from "@/components/EmployeeAttendanceOverview";
import { AppCanvas } from "@/components/AppCanvas";
import { DrawerToggleButton } from "@/components/DrawerToggleButton";
import { useAuth } from "@/contexts/AuthContext";
import { useAppTheme } from "@/contexts/ThemeContext";
import { getAttendanceStatus, getCompanyAttendanceToday, getCompanyProfilesRemote, getUsersRemote, type DolibarrUser } from "@/lib/attendance-api";
import { isSystemAdministratorAccount } from "@/lib/attendance-roster";
import { formatMumbaiDateKey, formatMumbaiTime, toMumbaiDateKey } from "@/lib/ist-time";
import { getAttendance } from "@/lib/storage";
import type { AttendanceRecord } from "@/lib/types";

type DashboardSnapshot = {
  records: AttendanceRecord[];
  active: AttendanceRecord | null;
  companyRecords: AttendanceRecord[];
  syncedAt: string;
  scope: string;
};

type MetricCard = {
  id: string;
  label: string;
  value: string;
  hint: string;
  icon: keyof typeof Ionicons.glyphMap;
  tone: string;
};

type ActionCard = {
  id: string;
  title: string;
  subtitle: string;
  icon: keyof typeof Ionicons.glyphMap;
  tone: string;
  route: "/(tabs)/attendance" | "/(tabs)/account";
};

const SUPERVISOR_ROLES = new Set(["admin", "hr", "manager"]);
const SUPERVISOR_REFRESH_MS = 45_000;
const EMPLOYEE_REFRESH_MS = 90_000;
const MIN_REFRESH_GAP_MS = 12_000;

function getUserInitials(name?: string | null): string {
  const parts = (name || "LF")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2);
  return parts.map((part) => part[0]?.toUpperCase() || "").join("") || "LF";
}

function formatRole(role?: string | null): string {
  if (!role) return "Employee";
  return role
    .split("_")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function getLatestByUser(records: AttendanceRecord[]): Map<string, AttendanceRecord> {
  const latest = new Map<string, AttendanceRecord>();
  const sorted = [...records].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  for (const record of sorted) {
    const workspaceKey = (record.companyId || "workspace_default").trim() || "workspace_default";
    latest.set(`${workspaceKey}:${record.userId}`, record);
  }
  return latest;
}

function normalizeWorkspaceIds(values: (string | null | undefined)[]): string[] {
  return Array.from(new Set(values.map((value) => (value || "").trim()).filter(Boolean)));
}

async function resolveDashboardWorkspaceIds(
  user: { role?: string | null; companyId?: string | null; companyIds?: string[] } | null,
  activeCompanyId: string,
): Promise<string[]> {
  const assignedIds = normalizeWorkspaceIds([
    ...(Array.isArray(user?.companyIds) ? user.companyIds : []),
    user?.companyId,
    activeCompanyId,
  ]);
  if (user?.role !== "admin") return assignedIds;
  const companies = await getCompanyProfilesRemote().catch(() => []);
  return normalizeWorkspaceIds([...assignedIds, ...companies.map((company) => company.id)]);
}

function getActiveAttendanceForUser(records: AttendanceRecord[], userId?: string): AttendanceRecord | null {
  if (!userId) return null;
  const latest = records
    .filter((record) => record.userId === userId)
    .sort((a, b) => b.timestamp.localeCompare(a.timestamp))[0];
  return latest?.type === "checkin" ? latest : null;
}

function getTodayCompanyRecords(records: AttendanceRecord[], companyId?: string | null): AttendanceRecord[] {
  const today = toMumbaiDateKey(new Date());
  return records.filter((record) => {
    if (toMumbaiDateKey(record.timestamp) !== today) return false;
    if (!companyId) return true;
    return !record.companyId || record.companyId === companyId;
  });
}

function normalizeUserIdentity(value: unknown): string {
  return String(value || "").trim().toLowerCase();
}

function getApprovedRosterKeys(users: DolibarrUser[]): Set<string> {
  const keys = new Set<string>();
  for (const user of users) {
    for (const value of [user.id, user.rowid, user.user_id, user.email, user.login]) {
      const normalized = normalizeUserIdentity(value);
      if (!normalized) continue;
      keys.add(normalized);
      keys.add(normalized.replace(/^dolibarr_/, ""));
      keys.add(`dolibarr_${normalized.replace(/^dolibarr_/, "")}`);
    }
  }
  return keys;
}

function filterToApprovedRoster(records: AttendanceRecord[], users: DolibarrUser[]): AttendanceRecord[] {
  const approvedKeys = getApprovedRosterKeys(users);
  return records.filter((record) => {
    const userId = normalizeUserIdentity(record.userId);
    return Boolean(userId && approvedKeys.has(userId));
  });
}

function isRecordForCompany(record: AttendanceRecord | null | undefined, companyId?: string | null): boolean {
  if (!record || !companyId) return true;
  return !record.companyId || record.companyId === companyId;
}

function formatRecordTitle(record: AttendanceRecord, ownUserId?: string): string {
  const actor = record.userId === ownUserId ? "You" : record.userName || "Employee";
  return `${actor} ${record.type === "checkin" ? "checked in" : "checked out"}`;
}

function formatRecordSubtitle(record: AttendanceRecord): string {
  const zone = record.geofenceName?.trim() || "Office geofence";
  const locationState = record.isInsideGeofence === false ? "outside geofence" : "verified";
  return `${zone} - ${locationState} at ${formatMumbaiTime(record.timestamp)}`;
}

export default function Dashboard() {
  const { user, company } = useAuth();
  const { colors, isDark } = useAppTheme();
  const insets = useSafeAreaInsets();
  const focused = useIsFocused();
  const refreshGate = useRef(createDashboardRefreshGate());
  const rosterCache = useRef(createDashboardRosterCache<DolibarrUser[]>(300000));
  const hasSnapshotRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [storedSnapshot, setSnapshot] = useState<DashboardSnapshot | null>(null);

  const isSupervisor = SUPERVISOR_ROLES.has(user?.role || "");
  const isSuperAdminAttendanceExempt = user ? isSystemAdministratorAccount(user) : false;
  const activeCompanyId = company?.id || "";
  const scope = JSON.stringify([user?.id, user?.role, activeCompanyId, user?.companyIds]);
  const snapshot = storedSnapshot?.scope === scope ? storedSnapshot : null;
  const todayKey = toMumbaiDateKey(new Date());
  const todayLabel = formatMumbaiDateKey(todayKey);

  const hydrateFromCache = useCallback(async () => {
    if (!user) return;
    const currentRequest = refreshGate.current.capture();
    try {
      const cachedRecords = await getAttendance();
      if (!currentRequest()) return;
      setSnapshot((current) => {
        const ownRecords = cachedRecords
          .filter((record) => record.userId === user.id)
          .filter((record) => isRecordForCompany(record, activeCompanyId));
        const cachedActive = getActiveAttendanceForUser(cachedRecords, user.id);
        hasSnapshotRef.current = true;
        if (current?.scope === scope && current.syncedAt !== "Cached") return current;
        return {
          scope,
          records: ownRecords,
          active: isRecordForCompany(cachedActive, activeCompanyId)
            ? cachedActive
            : null,
          companyRecords: isSupervisor
            ? getTodayCompanyRecords(cachedRecords, user.role === "admin" ? undefined : activeCompanyId)
            : [],
          syncedAt: "Cached",
        };
      });
    } catch {
      // Cache hydration is best-effort; network refresh still runs.
    }
  }, [activeCompanyId, isSupervisor, scope, user]);

  const refresh = useCallback(async (force = false) => {
    if (!user || !focused || AppState.currentState !== "active") return;
    const ticket = refreshGate.current.begin(force, Date.now(), MIN_REFRESH_GAP_MS);
    if (!ticket) return;
    const currentRequest = () => refreshGate.current.current(ticket);
    setBusy(force || !hasSnapshotRef.current);
    try {
      const workspaceIds = isSupervisor && user.role !== "admin"
        ? await resolveDashboardWorkspaceIds(user, activeCompanyId)
        : [];
      const [status, companyRecords, roster] = await Promise.all([
        getAttendanceStatus(),
        isSupervisor
          ? user.role === "admin"
            ? getCompanyAttendanceToday(undefined, undefined, true)
            : Promise.all(workspaceIds.map((workspaceId) => getCompanyAttendanceToday(workspaceId))).then((groups) => groups.flat())
          : Promise.resolve([]),
        isSupervisor
          ? rosterCache.current.read(scope, force, () => getUsersRemote(user.role === "admin" ? { allCompanies: true } : { companyId: activeCompanyId }))
          : Promise.resolve([] as DolibarrUser[]),
      ]);
      if (!currentRequest()) return;
      const scopedRecords = activeCompanyId
        ? status.records.filter((record) => isRecordForCompany(record, activeCompanyId))
        : status.records;
      const scopedActive = isRecordForCompany(status.active, activeCompanyId) ? status.active : null;
      const nextSnapshot = {
        scope,
        records: scopedRecords,
        active: scopedActive,
        companyRecords: isSupervisor ? filterToApprovedRoster(companyRecords, roster) : companyRecords,
        syncedAt: formatMumbaiTime(new Date(), { includeZoneLabel: true }),
      };
      hasSnapshotRef.current = true;
      setSnapshot(nextSnapshot);
      setError("");
    } catch (event) {
      if (!currentRequest()) return;
      setError(event instanceof Error ? event.message : "Unable to refresh attendance");
      if (!hasSnapshotRef.current) void hydrateFromCache();
    } finally {
      if (currentRequest()) { refreshGate.current.finish(ticket); setBusy(false); }
    }
  }, [activeCompanyId, focused, hydrateFromCache, isSupervisor, scope, user]);

  useEffect(() => {
    refreshGate.current.select(scope);
    hasSnapshotRef.current = false;
    if (!focused) return;
    const initialTimer = setTimeout(() => {
      void hydrateFromCache();
      void refresh();
    }, 0);
    const timer = setInterval(() => {
      void refresh();
    }, isSupervisor ? SUPERVISOR_REFRESH_MS : EMPLOYEE_REFRESH_MS);
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") {
        void hydrateFromCache();
        void refresh();
      }
    });
    const gate = refreshGate.current;
    const cache = rosterCache.current;
    return () => {
      gate.invalidate(); cache.clear();
      clearTimeout(initialTimer);
      clearInterval(timer);
      subscription.remove();
    };
  }, [focused, hydrateFromCache, isSupervisor, refresh, scope]);

  const teamLatest = useMemo(
    () => getLatestByUser(snapshot?.companyRecords || []),
    [snapshot?.companyRecords],
  );
  const ownRecords = snapshot?.records || [];
  const visibleRecords = isSupervisor && snapshot?.companyRecords.length
    ? snapshot.companyRecords
    : ownRecords;
  const latestActivity = useMemo(
    () => [...visibleRecords].sort((a, b) => b.timestamp.localeCompare(a.timestamp)).slice(0, 5),
    [visibleRecords],
  );

  const checkedInNow = useMemo(
    () => [...teamLatest.values()].filter((record) => record.type === "checkin").length,
    [teamLatest],
  );
  const checkedOutToday = useMemo(
    () => [...teamLatest.values()].filter((record) => record.type === "checkout").length,
    [teamLatest],
  );
  const verifiedToday = useMemo(
    () => visibleRecords.filter((record) => record.isInsideGeofence !== false).length,
    [visibleRecords],
  );

  const heroInsights = useMemo(() => {
    const ownStatus = snapshot?.active ? "Checked in" : snapshot ? "Checked out" : "Loading";
    if (isSuperAdminAttendanceExempt) {
      return [
        { id: "owner", label: "My status", value: "Owner" },
        { id: "team", label: "Team active", value: snapshot ? String(checkedInNow) : "--" },
        { id: "verified", label: "Verified logs", value: snapshot ? String(verifiedToday) : "--" },
      ];
    }
    if (isSupervisor) {
      return [
        { id: "status", label: "My status", value: ownStatus },
        { id: "team", label: "Team active", value: snapshot ? String(checkedInNow) : "--" },
        { id: "verified", label: "Team logs", value: snapshot ? String(verifiedToday) : "--" },
      ];
    }
    return [
      { id: "status", label: "My status", value: ownStatus },
      { id: "office", label: "Office zone", value: snapshot?.active?.geofenceName || company?.attendanceZoneLabel || "--" },
      { id: "sync", label: "Last sync", value: snapshot?.syncedAt || "--" },
    ];
  }, [
    checkedInNow,
    checkedOutToday,
    company?.attendanceZoneLabel,
    isSupervisor,
    isSuperAdminAttendanceExempt,
    snapshot,
    verifiedToday,
  ]);

  const metricCards = useMemo<MetricCard[]>(() => {
    if (isSuperAdminAttendanceExempt) {
      return [
        {
          id: "owner",
          label: "Owner Mode",
          value: "Owner",
          hint: "Attendance is not required for the workspace owner",
          icon: "shield-checkmark-outline",
          tone: colors.primary,
        },
        {
          id: "active",
          label: "Active Now",
          value: snapshot ? String(checkedInNow) : "--",
          hint: "Employees currently checked in",
          icon: "radio-button-on-outline",
          tone: colors.success,
        },
        {
          id: "logs",
          label: "Team Logs",
          value: snapshot ? String(snapshot.companyRecords.length) : "--",
          hint: `Records for ${todayLabel}`,
          icon: "document-text-outline",
          tone: colors.warning,
        },
      ];
    }
    if (isSupervisor) {
      return [
        {
          id: "status",
          label: "My Status",
          value: snapshot?.active ? "IN" : snapshot ? "OUT" : "--",
          hint: snapshot?.active?.geofenceName || "Your own attendance is required",
          icon: "finger-print-outline",
          tone: snapshot?.active ? colors.success : colors.textTertiary,
        },
        {
          id: "active",
          label: "Active Now",
          value: snapshot ? String(checkedInNow) : "--",
          hint: "Employees currently checked in",
          icon: "radio-button-on-outline",
          tone: colors.success,
        },
        {
          id: "logs",
          label: "Attendance Logs",
          value: snapshot ? String(snapshot.companyRecords.length) : "--",
          hint: `Records for ${todayLabel}`,
          icon: "document-text-outline",
          tone: colors.primary,
        },
        {
          id: "geo",
          label: "Geofence Verified",
          value: snapshot ? String(verifiedToday) : "--",
          hint: "Accepted inside-office evidence",
          icon: "shield-checkmark-outline",
          tone: colors.warning,
        },
      ];
    }
    return [
      {
        id: "status",
        label: "Current Status",
        value: snapshot?.active ? "IN" : snapshot ? "OUT" : "--",
        hint: snapshot?.active?.geofenceName || "Open attendance to verify location",
        icon: "finger-print-outline",
        tone: snapshot?.active ? colors.success : colors.textTertiary,
      },
      {
        id: "today",
        label: "Today's Logs",
        value: snapshot ? String(snapshot.records.length) : "--",
        hint: "Confirmed server records",
        icon: "time-outline",
        tone: colors.primary,
      },
      {
        id: "sync",
        label: "Sync Health",
        value: error ? "Issue" : "Live",
        hint: error ? "Showing last confirmed data" : snapshot?.syncedAt || "Waiting for sync",
        icon: error ? "warning-outline" : "cloud-done-outline",
        tone: error ? colors.danger : colors.success,
      },
    ];
  }, [
    checkedInNow,
    colors,
    error,
    isSupervisor,
    isSuperAdminAttendanceExempt,
    snapshot,
    todayLabel,
    verifiedToday,
  ]);

  const actions = useMemo<ActionCard[]>(
    () => [
      {
        id: "attendance",
        title: "Attendance",
        subtitle: "Check in, check out and view your shifts",
        icon: "location-outline",
        tone: colors.primary,
        route: "/(tabs)/attendance",
      },
      {
        id: "account",
        title: user?.role === "admin" ? "Account & Access" : "Account",
        subtitle: user?.role === "admin" ? "Employee access approvals" : "Profile and session controls",
        icon: "person-circle-outline",
        tone: colors.secondary,
        route: "/(tabs)/account",
      },
    ],
    [colors.primary, colors.secondary, user?.role],
  );

  return (
    <AppCanvas>
      <ScrollView
        showsVerticalScrollIndicator={false}
        refreshControl={<RefreshControl refreshing={busy} onRefresh={() => void refresh(true)} tintColor={colors.primary} />}
        contentContainerStyle={[
          styles.scrollContent,
          {
            paddingTop: 0,
            paddingBottom: Math.max(insets.bottom, 20) + 28,
          },
        ]}
      >
        <View style={styles.heroWrap}>
          <View style={[styles.heroCard, { paddingTop: insets.top + 10, backgroundColor: colors.backgroundElevated, borderColor: colors.border, borderWidth: 1 }]}>
            <View style={styles.heroHeaderRow}>
              <DrawerToggleButton iconColor={colors.text} iconSize={34} style={styles.menuButton} />
              <View style={styles.heroDateChip}>
                <Ionicons name="calendar-outline" size={13} color={colors.textSecondary} />
                <Text style={[styles.heroDateText, { color: colors.textSecondary }]}>{todayLabel}</Text>
              </View>
            </View>

            <View style={[styles.heroProfileStack, !isSupervisor && styles.employeeProfile]}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Open your account"
                onPress={() => router.push("/(tabs)/account")}
                style={[
                  styles.heroAvatarWrap,
                  !isSupervisor && styles.employeeAvatar,
                  {
                    backgroundColor: isDark ? "rgba(255,255,255,0.08)" : "#FFFFFF",
                    borderColor: isDark ? "rgba(255,255,255,0.14)" : "rgba(15, 23, 42, 0.06)",
                  },
                ]}
              >
                {user?.avatar ? (
                  <Image source={{ uri: user.avatar }} style={styles.heroAvatarImage} />
                ) : (
                  <Text style={[styles.heroAvatarFallback, { color: colors.text }]}>
                    {getUserInitials(user?.name)}
                  </Text>
                )}
              </Pressable>
              <View style={!isSupervisor ? styles.employeeProfileCopy : undefined}>
              <Text style={[styles.heroGreetingText, { color: isDark ? "#8FB9FF" : colors.textTertiary }, !isSupervisor && styles.employeeProfileText]}>
                {formatRole(user?.role)} Dashboard
              </Text>
              <Text style={[styles.heroTitleText, { color: colors.text }, !isSupervisor && styles.employeeProfileText]} numberOfLines={isSupervisor ? 1 : undefined}>
                {user?.name || "Lumina User"}
              </Text>
              <Text style={[styles.heroHandleText, { color: colors.textTertiary }, !isSupervisor && styles.employeeProfileText]} numberOfLines={isSupervisor ? 1 : undefined}>
                {company?.name || user?.companyName || "Lumina FieldForce"}
              </Text>
              </View>
            </View>

            {isSupervisor ? <View
              style={[
                styles.heroInsightRow,
                {
                  backgroundColor: isDark ? "rgba(255,255,255,0.04)" : "rgba(255,255,255,0.72)",
                  borderColor: isDark ? "rgba(255,255,255,0.06)" : "rgba(15, 23, 42, 0.06)",
                },
              ]}
            >
              {heroInsights.map((item, index) => (
                <React.Fragment key={item.id}>
                  <View style={styles.heroInsightItem}>
                    <Text style={[styles.heroInsightValue, { color: colors.text }]} numberOfLines={1}>
                      {item.value}
                    </Text>
                    <Text style={[styles.heroInsightLabel, { color: colors.textSecondary }]} numberOfLines={1}>
                      {item.label}
                    </Text>
                  </View>
                  {index < heroInsights.length - 1 ? (
                    <View
                      style={[
                        styles.heroDivider,
                        { backgroundColor: isDark ? "rgba(255,255,255,0.12)" : "rgba(15, 23, 42, 0.08)" },
                      ]}
                    />
                  ) : null}
                </React.Fragment>
              ))}
            </View> : null}
          </View>
        </View>

        {error ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => void refresh(true)}
            style={[styles.syncWarning, { borderColor: `${colors.danger}33`, backgroundColor: `${colors.danger}12` }]}
          >
            <Ionicons name="warning-outline" size={18} color={colors.danger} />
            <Text style={[styles.syncWarningText, { color: colors.danger }]}>
              Refresh failed. {snapshot ? "Showing last confirmed data. " : ""}Tap to retry.
            </Text>
          </Pressable>
        ) : null}

        {!isSupervisor ? <EmployeeAttendanceOverview
          loaded={Boolean(snapshot)}
          checkedInAt={snapshot?.active ? formatMumbaiTime(snapshot.active.timestamp) : null}
          office={snapshot?.active?.geofenceName || company?.attendanceZoneLabel || ""}
          recordCount={snapshot?.records.length || 0}
          syncedAt={snapshot?.syncedAt || null}
          error={Boolean(error)}
          onAttendance={() => router.push("/(tabs)/attendance")}
        /> : <>
        <View style={styles.sectionHeaderRow}>
          <View>
            <Text style={[styles.sectionTitle, { color: colors.text }]}>
              {isSupervisor ? "Team attendance" : "My attendance"}
            </Text>
            <Text style={[styles.sectionSubtitle, { color: colors.textSecondary }]}>
              {isSupervisor ? "Today across your workspaces" : "Today’s shift"}
            </Text>
          </View>
          <Text style={[styles.lastSyncText, { color: colors.textTertiary }]}>
            {snapshot?.syncedAt || "Syncing..."}
          </Text>
        </View>

        <View style={styles.metricGrid}>
          {metricCards.map((metric) => (
            <View
              key={metric.id}
              style={[
                styles.metricCard,
                {
                  borderColor: colors.border,
                  backgroundColor: colors.backgroundElevated,
                  shadowColor: colors.cardShadow,
                },
              ]}
            >
              <View style={[styles.metricIconWrap, { backgroundColor: `${metric.tone}17` }]}>
                <Ionicons name={metric.icon} size={21} color={metric.tone} />
              </View>
              <Text style={[styles.metricLabel, { color: colors.textSecondary }]}>{metric.label}</Text>
              <Text style={[styles.metricValue, { color: colors.text }]} numberOfLines={1}>
                {metric.value}
              </Text>
              <Text style={[styles.metricHint, { color: colors.textTertiary }]} numberOfLines={2}>
                {metric.hint}
              </Text>
            </View>
          ))}
        </View>

        </>}

        {isSupervisor ? <View style={styles.sectionHeaderRow}>
          <View>
            <Text style={[styles.sectionTitle, { color: colors.text }]}>Quick Actions</Text>
            <Text style={[styles.sectionSubtitle, { color: colors.textSecondary }]}>
              Only attendance, geofencing, and account tools
            </Text>
          </View>
        </View> : null}

        <View style={styles.actionGrid}>
          {actions.filter(action => isSupervisor || action.id !== "attendance").map((action) => (
            <Pressable
              key={action.id}
              accessibilityRole="button"
              onPress={() => router.push(action.route)}
              style={({ pressed }) => [
                styles.actionCard,
                !isSupervisor && styles.employeeAction,
                {
                  borderColor: colors.border,
                  backgroundColor: colors.backgroundElevated,
                  opacity: pressed ? 0.82 : 1,
                  shadowColor: colors.cardShadow,
                },
              ]}
            >
              <View style={[styles.actionIconWrap, { backgroundColor: `${action.tone}16` }]}>
                <Ionicons name={action.icon} size={23} color={action.tone} />
              </View>
              <View style={styles.actionCopy}>
                <Text style={[styles.actionTitle, { color: colors.text }]}>{action.title}</Text>
                <Text style={[styles.actionSubtitle, { color: colors.textSecondary }]}>{action.subtitle}</Text>
              </View>
              <Ionicons name="chevron-forward" size={20} color={colors.textTertiary} />
            </Pressable>
          ))}
        </View>

        <View style={styles.sectionHeaderRow}>
          <View>
            <Text style={[styles.sectionTitle, { color: colors.text }]}>{isSupervisor ? "Attendance Timeline" : "Recent attendance"}</Text>
            <Text style={[styles.sectionSubtitle, { color: colors.textSecondary }]}>
              {isSupervisor ? "Latest team check-in and check-out events" : "Your latest check-in and check-out events"}
            </Text>
          </View>
        </View>

        <View style={[styles.timelineCard, { borderColor: colors.border, backgroundColor: colors.backgroundElevated }]}>
          {latestActivity.length ? (
            latestActivity.map((record, index) => (
              <View
                key={record.id}
                style={[
                  styles.timelineRow,
                  index < latestActivity.length - 1 && { borderBottomColor: colors.borderLight, borderBottomWidth: 1 },
                ]}
              >
                <View
                  style={[
                    styles.timelineIcon,
                    {
                      backgroundColor: record.type === "checkin" ? `${colors.success}16` : `${colors.warning}17`,
                    },
                  ]}
                >
                  <Ionicons
                    name={record.type === "checkin" ? "log-in-outline" : "log-out-outline"}
                    size={18}
                    color={record.type === "checkin" ? colors.success : colors.warning}
                  />
                </View>
                <View style={styles.timelineCopy}>
                  <Text style={[styles.timelineTitle, { color: colors.text }]}>
                    {formatRecordTitle(record, user?.id)}
                  </Text>
                  <Text style={[styles.timelineSubtitle, { color: colors.textSecondary }]} numberOfLines={2}>
                    {formatRecordSubtitle(record)}
                  </Text>
                </View>
                <Text style={[styles.timelineTime, { color: colors.textTertiary }]}>
                  {formatMumbaiTime(record.timestamp)}
                </Text>
              </View>
            ))
          ) : (
            <View style={styles.emptyTimeline}>
              <Ionicons name="finger-print-outline" size={30} color={colors.textTertiary} />
              <Text style={[styles.emptyTitle, { color: colors.text }]}>{!snapshot ? error ? 'Attendance unavailable' : 'Loading attendance…' : 'No attendance in this view'}</Text>
              <Text style={[styles.emptyBody, { color: colors.textSecondary }]}>
                {!snapshot ? error ? 'Use pull to refresh and try again.' : 'Waiting for attendance records.' : snapshot.syncedAt === 'Cached' ? 'Saved records only. Connect to confirm the latest attendance.' : 'Open attendance to check in or review your shifts.'}
              </Text>
            </View>
          )}
        </View>
      </ScrollView>
    </AppCanvas>
  );
}

const styles = StyleSheet.create({
  employeeProfile: { flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 0, paddingVertical: 6 },
  employeeProfileCopy: { flex: 1, minWidth: 0 },
  employeeProfileText: { textAlign: "left" },
  employeeAvatar: { width: 44, height: 44, borderRadius: 22, marginBottom: 0, marginTop: 0 },
  employeeAction: { minHeight: 64, padding: 12, borderRadius: 12, shadowOpacity: 0, elevation: 0 },
  scrollContent: {
    width: "100%",
    maxWidth: 1060,
    alignSelf: "center",
    paddingHorizontal: 18,
  },
  heroWrap: {
    marginHorizontal: -18,
    marginBottom: 18,
  },
  heroCard: {
    borderRadius: 0,
    paddingHorizontal: 16,
    paddingBottom: 18,
    position: "relative",
    overflow: "hidden",
  },
  heroHeaderRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    marginTop: 2,
    marginBottom: 6,
    gap: 8,
  },
  menuButton: {
    marginTop: 2,
  },
  heroDateChip: {
    minHeight: 36,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.22)",
    backgroundColor: "rgba(255,255,255,0.18)",
    paddingHorizontal: 13,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  heroDateText: {
    color: "#E8F4FF",
    fontFamily: "Inter_600SemiBold",
    fontSize: 11.8,
  },
  heroProfileStack: {
    alignItems: "center",
    marginTop: 4,
    paddingHorizontal: 6,
  },
  heroAvatarWrap: {
    width: 60,
    height: 60,
    borderRadius: 30,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
    marginTop: -2,
    marginBottom: 8,
  },
  heroAvatarImage: {
    width: "100%",
    height: "100%",
  },
  heroAvatarFallback: {
    fontSize: 24,
    fontFamily: "Inter_700Bold",
  },
  heroGreetingText: {
    fontFamily: "Inter_500Medium",
    fontSize: 12.5,
    textAlign: "center",
  },
  heroTitleText: {
    marginTop: 2,
    fontFamily: "Inter_700Bold",
    fontSize: 22,
    textAlign: "center",
  },
  heroHandleText: {
    marginTop: 4,
    fontFamily: "Inter_500Medium",
    fontSize: 13.5,
    textAlign: "center",
  },
  heroInsightRow: {
    marginTop: 18,
    minHeight: 58,
    borderRadius: 999,
    borderWidth: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  heroInsightItem: {
    flex: 1,
    alignItems: "center",
    minWidth: 0,
  },
  heroInsightValue: {
    fontFamily: "Inter_700Bold",
    fontSize: 16,
  },
  heroInsightLabel: {
    marginTop: 2,
    fontFamily: "Inter_500Medium",
    fontSize: 10.5,
    textTransform: "uppercase",
  },
  heroDivider: {
    width: 1,
    height: 32,
    marginHorizontal: 8,
  },
  syncWarning: {
    borderRadius: 16,
    borderWidth: 1,
    padding: 14,
    marginBottom: 18,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  syncWarningText: {
    flex: 1,
    fontFamily: "Inter_500Medium",
    fontSize: 13,
    lineHeight: 18,
  },
  sectionHeaderRow: {
    marginTop: 4,
    marginBottom: 12,
    flexDirection: "row",
    alignItems: "flex-end",
    justifyContent: "space-between",
    gap: 12,
  },
  sectionTitle: {
    fontFamily: "Inter_700Bold",
    fontSize: 20,
  },
  sectionSubtitle: {
    marginTop: 3,
    fontFamily: "Inter_400Regular",
    fontSize: 13,
  },
  lastSyncText: {
    fontFamily: "Inter_500Medium",
    fontSize: 11.5,
  },
  metricGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 12,
    marginBottom: 22,
  },
  metricCard: {
    flexGrow: 1,
    flexBasis: 180,
    minHeight: 154,
    borderRadius: 24,
    borderWidth: 1,
    padding: 16,
    shadowOpacity: 0.12,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: 10 },
    elevation: 4,
  },
  metricIconWrap: {
    width: 42,
    height: 42,
    borderRadius: 21,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: 12,
  },
  metricLabel: {
    fontFamily: "Inter_500Medium",
    fontSize: 12,
  },
  metricValue: {
    marginTop: 5,
    fontFamily: "Inter_700Bold",
    fontSize: 24,
  },
  metricHint: {
    marginTop: 6,
    fontFamily: "Inter_400Regular",
    fontSize: 12.5,
    lineHeight: 17,
  },
  actionGrid: {
    gap: 12,
    marginBottom: 24,
  },
  actionCard: {
    minHeight: 84,
    borderRadius: 24,
    borderWidth: 1,
    padding: 16,
    flexDirection: "row",
    alignItems: "center",
    gap: 14,
    shadowOpacity: 0.1,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 8 },
    elevation: 3,
  },
  actionIconWrap: {
    width: 48,
    height: 48,
    borderRadius: 24,
    alignItems: "center",
    justifyContent: "center",
  },
  actionCopy: {
    flex: 1,
    gap: 3,
  },
  actionTitle: {
    fontFamily: "Inter_700Bold",
    fontSize: 15.5,
  },
  actionSubtitle: {
    fontFamily: "Inter_400Regular",
    fontSize: 12.5,
    lineHeight: 17,
  },
  timelineCard: {
    borderRadius: 24,
    borderWidth: 1,
    overflow: "hidden",
    marginBottom: 22,
  },
  timelineRow: {
    minHeight: 82,
    paddingHorizontal: 16,
    paddingVertical: 14,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  timelineIcon: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: "center",
    justifyContent: "center",
  },
  timelineCopy: {
    flex: 1,
    gap: 3,
  },
  timelineTitle: {
    fontFamily: "Inter_700Bold",
    fontSize: 14.5,
  },
  timelineSubtitle: {
    fontFamily: "Inter_400Regular",
    fontSize: 12.5,
    lineHeight: 17,
  },
  timelineTime: {
    fontFamily: "Inter_500Medium",
    fontSize: 11.5,
  },
  emptyTimeline: {
    padding: 16,
    alignItems: "center",
    gap: 8,
  },
  emptyTitle: {
    fontFamily: "Inter_700Bold",
    fontSize: 16,
  },
  emptyBody: {
    fontFamily: "Inter_400Regular",
    fontSize: 13,
    textAlign: "center",
    lineHeight: 19,
  },
});
