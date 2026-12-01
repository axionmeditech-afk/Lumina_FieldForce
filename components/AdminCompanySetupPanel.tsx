import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  Alert,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import * as ExpoLocation from "expo-location";
import Ionicons from "@expo/vector-icons/Ionicons";
import { useAuth } from "@/contexts/AuthContext";
import { useAppTheme } from "@/contexts/ThemeContext";
import {
  createCompanyProfileRemote,
  createGeofence,
  getCompanyGeofences,
  getCompanyProfilesRemote,
  searchMapplsAutosuggest,
  searchMapplsTextSearch,
  updateCompanyProfileRemote,
  updateGeofence,
} from "@/lib/attendance-api";
import { ensureLocationServicesEnabled, requestLocationPermissionBundle } from "@/lib/location-service";
import type { CompanyProfile, Geofence, WorkspaceShiftSettings } from "@/lib/types";

const OFFICE_RADIUS_METERS = 500;
const SEARCH_LIMIT = 10;
const MIN_SEARCH_CHARS = 2;
const SHIFT_DAYS = [{ value: 1, label: "Mon" }, { value: 2, label: "Tue" }, { value: 3, label: "Wed" }, { value: 4, label: "Thu" }, { value: 5, label: "Fri" }, { value: 6, label: "Sat" }, { value: 0, label: "Sun" }];
const NEW_WORKSPACE_SHIFT: WorkspaceShiftSettings = { active: true, startTime: "09:00", endTime: "18:00", workingDays: [1, 2, 3, 4, 5, 6], checkInReminderMinutes: 15, checkoutReminderMinutes: 10, autoCloseMinutes: 120 };

function sameShift(left: WorkspaceShiftSettings | undefined, right: WorkspaceShiftSettings): boolean {
  return Boolean(left && left.active === right.active && left.startTime === right.startTime && left.endTime === right.endTime
    && left.checkInReminderMinutes === right.checkInReminderMinutes && left.checkoutReminderMinutes === right.checkoutReminderMinutes
    && left.autoCloseMinutes === right.autoCloseMinutes
    && [...left.workingDays].sort().join(",") === [...right.workingDays].sort().join(","));
}

type OfficeLocation = {
  id: string;
  label: string;
  address: string | null;
  latitude: number;
  longitude: number;
};

type AdminCompanySetupPanelProps = {
  onSaved?: () => void;
};

function isValidCoordinate(latitude: unknown, longitude: unknown): boolean {
  return (
    typeof latitude === "number" &&
    typeof longitude === "number" &&
    Number.isFinite(latitude) &&
    Number.isFinite(longitude) &&
    Math.abs(latitude) <= 90 &&
    Math.abs(longitude) <= 180
  );
}

function makeLocationId(prefix: string, index: number): string {
  return `${prefix}_${Date.now()}_${index}`;
}

function mergeLocations(current: OfficeLocation[], next: OfficeLocation[]): OfficeLocation[] {
  const byKey = new Map<string, OfficeLocation>();
  for (const item of [...current, ...next]) {
    byKey.set(`${item.latitude.toFixed(6)}:${item.longitude.toFixed(6)}:${item.label.toLowerCase()}`, item);
  }
  return Array.from(byKey.values()).slice(0, SEARCH_LIMIT);
}

export function AdminCompanySetupPanel({ onSaved }: AdminCompanySetupPanelProps = {}) {
  const { user, refreshSession } = useAuth();
  const { colors } = useAppTheme();
  const [companies, setCompanies] = useState<CompanyProfile[]>([]);
  const [editingCompanyId, setEditingCompanyId] = useState<string | null>(null);
  const [editingGeofence, setEditingGeofence] = useState<Geofence | null>(null);
  const [name, setName] = useState("");
  const [branch, setBranch] = useState("");
  const [headquarters, setHeadquarters] = useState("");
  const [officeName, setOfficeName] = useState("");
  const [attendanceShift, setAttendanceShift] = useState<WorkspaceShiftSettings>(NEW_WORKSPACE_SHIFT);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<OfficeLocation[]>([]);
  const [selectedLocation, setSelectedLocation] = useState<OfficeLocation | null>(null);
  const [loadingCompanies, setLoadingCompanies] = useState(false);
  const [searching, setSearching] = useState(false);
  const [locating, setLocating] = useState(false);
  const [saving, setSaving] = useState(false);
  const isAdmin = user?.role === "admin";
  const isEditing = Boolean(editingCompanyId);

  const loadCompanies = useCallback(async () => {
    if (!isAdmin) return;
    setLoadingCompanies(true);
    try {
      setCompanies(await getCompanyProfilesRemote());
    } catch (error) {
      Alert.alert("Companies", error instanceof Error ? error.message : "Unable to load companies.");
    } finally {
      setLoadingCompanies(false);
    }
  }, [isAdmin]);

  useEffect(() => {
    const timer = setTimeout(() => {
      void loadCompanies();
    }, 0);
    return () => clearTimeout(timer);
  }, [loadCompanies]);

  const canSave = useMemo(
    () => Boolean(name.trim() && selectedLocation && !saving),
    [name, saving, selectedLocation],
  );

  const resetForm = useCallback(() => {
    setEditingCompanyId(null);
    setEditingGeofence(null);
    setName("");
    setBranch("");
    setHeadquarters("");
    setOfficeName("");
    setAttendanceShift(NEW_WORKSPACE_SHIFT);
    setQuery("");
    setResults([]);
    setSelectedLocation(null);
  }, []);

  const selectLocation = useCallback((location: OfficeLocation) => {
    setSelectedLocation(location);
    setQuery(location.label);
    setOfficeName((current) => current.trim() || location.label);
    setResults([]);
  }, []);

  const searchLocations = useCallback(async () => {
    const text = query.trim();
    if (text.length < MIN_SEARCH_CHARS) {
      Alert.alert("Search required", "Enter at least 2 characters of office name, area, or address.");
      return;
    }
    setSearching(true);
    try {
      let merged: OfficeLocation[] = [];

      const [autosuggest, textSearch] = await Promise.all([
        searchMapplsAutosuggest(text, { region: "ind", limit: SEARCH_LIMIT }).catch(() => null),
        searchMapplsTextSearch(text, { region: "ind", limit: SEARCH_LIMIT }).catch(() => null),
      ]);

      for (const payload of [autosuggest, textSearch]) {
        const mapped = (payload?.suggestions || [])
          .map((suggestion, index): OfficeLocation | null => {
            if (!isValidCoordinate(suggestion.latitude, suggestion.longitude)) return null;
            return {
              id: suggestion.id || makeLocationId("mappls", index),
              label: suggestion.label,
              address: suggestion.address,
              latitude: suggestion.latitude as number,
              longitude: suggestion.longitude as number,
            };
          })
          .filter((item): item is OfficeLocation => Boolean(item));
        merged = mergeLocations(merged, mapped);
      }

      if (text.length >= 4 && merged.length < SEARCH_LIMIT) {
        try {
          const params = new URLSearchParams({
            q: text,
            format: "jsonv2",
            addressdetails: "1",
            limit: String(SEARCH_LIMIT),
            countrycodes: "in",
          });
          const response = await fetch(`https://nominatim.openstreetmap.org/search?${params.toString()}`, {
            method: "GET",
            headers: {
              Accept: "application/json",
              "Accept-Language": "en-IN,en",
              "User-Agent": "LuminaFieldForce/1.0 (company-office-geofence)",
            },
          });
          if (response.ok) {
            const payload = (await response.json()) as {
              lat?: string;
              lon?: string;
              name?: string;
              display_name?: string;
            }[];
            const osmResults = payload
              .map((item, index): OfficeLocation | null => {
                const latitude = Number.parseFloat(item.lat || "");
                const longitude = Number.parseFloat(item.lon || "");
                if (!isValidCoordinate(latitude, longitude)) return null;
                const displayName = (item.display_name || "").trim();
                return {
                  id: makeLocationId("osm", index),
                  label: (item.name || "").trim() || displayName.split(",")[0]?.trim() || text,
                  address: displayName || null,
                  latitude,
                  longitude,
                };
              })
              .filter((item): item is OfficeLocation => Boolean(item));
            merged = mergeLocations(merged, osmResults);
          }
        } catch {
          // Mappls or current GPS can still provide a location.
        }
      }

      setResults(merged);
      if (!merged.length) {
        Alert.alert("No results", "Try a more specific office, landmark, or full address.");
      }
    } catch (error) {
      Alert.alert("Search failed", error instanceof Error ? error.message : "Unable to search office location.");
    } finally {
      setSearching(false);
    }
  }, [query]);

  const applyCurrentLocation = useCallback(async () => {
    setLocating(true);
    try {
      const permission = await requestLocationPermissionBundle();
      if (!permission.foreground) {
        Alert.alert("Location required", "Allow location permission to set office from current GPS.");
        return;
      }
      if (!(await ensureLocationServicesEnabled())) {
        Alert.alert("Turn on GPS", "Please enable device location services and try again.");
        return;
      }
      const position = await ExpoLocation.getCurrentPositionAsync({
        accuracy: ExpoLocation.Accuracy.High,
        mayShowUserSettingsDialog: true,
      });
      const accuracy =
        typeof position.coords.accuracy === "number" && Number.isFinite(position.coords.accuracy)
          ? Math.round(position.coords.accuracy)
          : null;
      selectLocation({
        id: "current_gps",
        label: officeName.trim() || name.trim() || "Current Location Office",
        address: accuracy === null ? "Device GPS location" : `Device GPS location, accuracy +/-${accuracy}m`,
        latitude: position.coords.latitude,
        longitude: position.coords.longitude,
      });
    } catch (error) {
      Alert.alert("Current location failed", error instanceof Error ? error.message : "Unable to fetch current location.");
    } finally {
      setLocating(false);
    }
  }, [name, officeName, selectLocation]);

  const editCompany = useCallback(async (company: CompanyProfile) => {
    let current: CompanyProfile;
    try {
      const latest = await getCompanyProfilesRemote();
      const saved = latest.find((item) => item.id === company.id);
      if (!saved) throw new Error("Workspace could not be found on the server.");
      current = saved;
      setCompanies(latest);
    } catch (error) {
      Alert.alert("Workspace edit", error instanceof Error ? error.message : "Unable to load saved workspace settings.");
      return;
    }
    company = current;
    setEditingCompanyId(company.id);
    setEditingGeofence(null);
    setName(company.name || "");
    setBranch(company.primaryBranch || "");
    setHeadquarters(company.headquarters || "");
    setOfficeName(company.attendanceZoneLabel || `${company.name} Main Office`);
    setAttendanceShift(company.attendanceShift || { ...NEW_WORKSPACE_SHIFT, active: false });
    setQuery(company.attendanceZoneLabel || company.name || "");
    setResults([]);
    setSelectedLocation(null);
    try {
      const zones = await getCompanyGeofences(company.id).catch(() => [] as Geofence[]);
      const officeZone =
        zones.find((zone) => zone.id === `office_${company.id}`) ||
        zones.find((zone) => zone.isActive !== false) ||
        zones[0] ||
        null;
      if (officeZone && isValidCoordinate(officeZone.latitude, officeZone.longitude)) {
        setEditingGeofence(officeZone);
        const officeLabel = officeZone.name || company.attendanceZoneLabel || `${company.name} Main Office`;
        const locationLabel =
          officeZone.locationLabel?.trim() ||
          officeZone.locationAddress?.trim() ||
          company.headquarters?.trim() ||
          `${officeZone.latitude.toFixed(6)}, ${officeZone.longitude.toFixed(6)}`;
        const locationAddress =
          officeZone.locationAddress?.trim() ||
          `${officeZone.latitude.toFixed(6)}, ${officeZone.longitude.toFixed(6)} / ${Math.round(officeZone.radiusMeters || OFFICE_RADIUS_METERS)}m`;
        setOfficeName(officeLabel);
        setQuery(locationLabel);
        setSelectedLocation({
          id: `saved_${officeZone.id}`,
          label: locationLabel,
          address: locationAddress,
          latitude: officeZone.latitude,
          longitude: officeZone.longitude,
        });
      }
    } catch (error) {
      Alert.alert("Workspace edit", error instanceof Error ? error.message : "Unable to load saved office geofence.");
    }
  }, []);

  const saveCompany = useCallback(async () => {
    if (!canSave || !selectedLocation || !user) return;
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(attendanceShift.startTime) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(attendanceShift.endTime) || !attendanceShift.workingDays.length || !Number.isInteger(attendanceShift.checkInReminderMinutes) || attendanceShift.checkInReminderMinutes < 10 || attendanceShift.checkInReminderMinutes > 60 || !Number.isInteger(attendanceShift.checkoutReminderMinutes) || attendanceShift.checkoutReminderMinutes < 1 || attendanceShift.checkoutReminderMinutes > 60 || !Number.isInteger(attendanceShift.autoCloseMinutes) || attendanceShift.autoCloseMinutes < 30 || attendanceShift.autoCloseMinutes > 720) {
      Alert.alert("Invalid shift", "Use HH:MM times, select working days, and enter reminder/cutoff minutes within the shown limits."); return;
    }
    const cleanName = name.trim();
    const cleanOfficeName = officeName.trim() || selectedLocation.label || `${cleanName} Main Office`;
    setSaving(true);
    try {
      const companyPayload = {
        name: cleanName,
        legalName: cleanName,
        industry: "Field Operations",
        headquarters: headquarters.trim() || "India",
        primaryBranch: branch.trim() || "Main Branch",
        attendanceZoneLabel: cleanOfficeName,
        attendanceShift,
      };
      const company = editingCompanyId
        ? await updateCompanyProfileRemote(editingCompanyId, companyPayload)
        : await createCompanyProfileRemote(companyPayload);
      if (!sameShift(company.attendanceShift, attendanceShift)) {
        throw new Error("Server did not save the workspace shift. Update the server and try again.");
      }
      const savedProfiles = await getCompanyProfilesRemote();
      const savedProfile = savedProfiles.find((item) => item.id === company.id);
      if (!savedProfile || !sameShift(savedProfile.attendanceShift, attendanceShift)) {
        throw new Error("Workspace shift was not retained in the database. Please retry after updating the server.");
      }
      const now = new Date().toISOString();
      const geofence: Geofence = {
        id: editingGeofence?.id || `office_${company.id}`,
        companyId: company.id,
        name: cleanOfficeName,
        locationLabel: selectedLocation.label,
        locationAddress: selectedLocation.address,
        radiusMeters: editingGeofence?.radiusMeters || OFFICE_RADIUS_METERS,
        latitude: selectedLocation.latitude,
        longitude: selectedLocation.longitude,
        assignedEmployeeIds: editingGeofence?.assignedEmployeeIds || [],
        isActive: true,
        allowOverride: editingGeofence?.allowOverride || false,
        workingHoursStart: editingGeofence?.workingHoursStart || null,
        workingHoursEnd: editingGeofence?.workingHoursEnd || null,
        createdAt: editingGeofence?.createdAt || now,
        updatedAt: now,
      };
      if (editingGeofence?.id) {
        await updateGeofence(editingGeofence.id, geofence);
      } else {
        try {
          await createGeofence(geofence);
        } catch {
          await updateGeofence(geofence.id, geofence);
        }
      }
      setCompanies(savedProfiles);
      resetForm();
      await refreshSession();
      onSaved?.();
      Alert.alert(
        isEditing ? "Workspace updated" : "Company ready",
        `${company.name} ${isEditing ? "was updated" : "was created"} with a ${Math.round(geofence.radiusMeters)}m office geofence.`,
      );
    } catch (error) {
      Alert.alert(isEditing ? "Update failed" : "Create failed", error instanceof Error ? error.message : "Unable to save company and office geofence.");
    } finally {
      setSaving(false);
    }
  }, [
    attendanceShift,
    branch,
    canSave,
    editingCompanyId,
    editingGeofence,
    headquarters,
    isEditing,
    name,
    onSaved,
    officeName,
    refreshSession,
    resetForm,
    selectedLocation,
    user,
  ]);

  if (!isAdmin) return null;

  return (
    <View style={[styles.panel, { borderColor: colors.border, backgroundColor: colors.backgroundElevated }]}>
      <View style={styles.headerRow}>
        <View style={styles.headerIcon}>
          <Ionicons name="business-outline" size={20} color={colors.primary} />
        </View>
        <View style={styles.headerCopy}>
          <Text style={[styles.title, { color: colors.text }]}>Company & Office Geofence</Text>
          <Text style={[styles.subtitle, { color: colors.textSecondary }]}>
            Create or edit a workspace and lock attendance to its office location.
          </Text>
        </View>
      </View>

      {isEditing ? (
        <View style={[styles.editNotice, { borderColor: `${colors.primary}44`, backgroundColor: `${colors.primary}10` }]}>
          <View style={styles.editNoticeCopy}>
            <Text style={[styles.editNoticeTitle, { color: colors.text }]}>Editing workspace</Text>
            <Text style={[styles.companyMeta, { color: colors.textSecondary }]} numberOfLines={1}>
              Changes update the workspace and its office geofence.
            </Text>
          </View>
          <Pressable onPress={resetForm}>
            <Text style={[styles.linkText, { color: colors.primary }]}>Cancel</Text>
          </Pressable>
        </View>
      ) : null}

      <View style={styles.formGrid}>
        <TextInput
          value={name}
          onChangeText={setName}
          placeholder="Company / workspace name"
          placeholderTextColor={colors.textTertiary}
          style={[styles.input, { color: colors.text, borderColor: colors.border, backgroundColor: colors.surface }]}
        />
        <TextInput
          value={branch}
          onChangeText={setBranch}
          placeholder="Primary branch"
          placeholderTextColor={colors.textTertiary}
          style={[styles.input, { color: colors.text, borderColor: colors.border, backgroundColor: colors.surface }]}
        />
        <TextInput
          value={headquarters}
          onChangeText={setHeadquarters}
          placeholder="Headquarters"
          placeholderTextColor={colors.textTertiary}
          style={[styles.input, { color: colors.text, borderColor: colors.border, backgroundColor: colors.surface }]}
        />
        <TextInput
          value={officeName}
          onChangeText={setOfficeName}
          placeholder="Office geofence name"
          placeholderTextColor={colors.textTertiary}
          style={[styles.input, { color: colors.text, borderColor: colors.border, backgroundColor: colors.surface }]}
        />
      </View>

      <View style={[styles.shiftBox, { borderColor: colors.border, backgroundColor: colors.surface }]}>
        <View style={styles.shiftHeader}>
          <View style={{ flex: 1 }}>
            <Text style={[styles.shiftTitle, { color: colors.text }]}>Workspace attendance shift</Text>
            <Text style={[styles.shiftHelp, { color: colors.textSecondary }]}>Applies automatically to every employee assigned to this workspace.</Text>
          </View>
          <Pressable onPress={() => setAttendanceShift((current) => ({ ...current, active: !current.active }))} style={[styles.shiftToggle, { backgroundColor: attendanceShift.active ? colors.success + "18" : colors.borderLight }]}>
            <Text style={{ color: attendanceShift.active ? colors.success : colors.textSecondary, fontFamily: "Inter_700Bold", fontSize: 11 }}>{attendanceShift.active ? "ON" : "OFF"}</Text>
          </Pressable>
        </View>
        <View style={styles.shiftInputRow}>
          <View style={styles.shiftField}><Text style={[styles.shiftLabel, { color: colors.textSecondary }]}>Start (HH:MM)</Text><TextInput value={attendanceShift.startTime} onChangeText={(startTime) => setAttendanceShift((current) => ({ ...current, startTime }))} maxLength={5} placeholder="09:00" style={[styles.shiftInput, { color: colors.text, borderColor: colors.border }]} /></View>
          <View style={styles.shiftField}><Text style={[styles.shiftLabel, { color: colors.textSecondary }]}>End (HH:MM)</Text><TextInput value={attendanceShift.endTime} onChangeText={(endTime) => setAttendanceShift((current) => ({ ...current, endTime }))} maxLength={5} placeholder="18:00" style={[styles.shiftInput, { color: colors.text, borderColor: colors.border }]} /></View>
        </View>
        <View style={styles.shiftDays}>{SHIFT_DAYS.map((day) => <Pressable key={day.value} onPress={() => setAttendanceShift((current) => ({ ...current, workingDays: current.workingDays.includes(day.value) ? current.workingDays.filter((value) => value !== day.value) : [...current.workingDays, day.value] }))} style={[styles.shiftDay, { borderColor: attendanceShift.workingDays.includes(day.value) ? colors.primary : colors.border, backgroundColor: attendanceShift.workingDays.includes(day.value) ? colors.primary + "16" : colors.backgroundElevated }]}><Text style={{ color: attendanceShift.workingDays.includes(day.value) ? colors.primary : colors.textSecondary, fontFamily: "Inter_600SemiBold", fontSize: 11 }}>{day.label}</Text></Pressable>)}</View>
        <View style={styles.shiftInputRow}>
          {([["Check-in reminder (+min)", "checkInReminderMinutes"], ["Checkout reminder (+min)", "checkoutReminderMinutes"], ["Auto-close (+min)", "autoCloseMinutes"]] as const).map(([label, key]) => <View key={key} style={styles.shiftField}><Text style={[styles.shiftLabel, { color: colors.textSecondary }]}>{label}</Text><TextInput value={String(attendanceShift[key])} onChangeText={(value) => setAttendanceShift((current) => ({ ...current, [key]: Number(value) }))} keyboardType="number-pad" maxLength={3} style={[styles.shiftInput, { color: colors.text, borderColor: colors.border }]} /></View>)}
        </View>
        <Text style={[styles.shiftHelp, { color: colors.textSecondary }]}>Checkout reminder is sent after shift end. Auto-close is marked for HR review, not a normal checkout.</Text>
      </View>

      <View style={styles.searchRow}>
        <TextInput
          value={query}
          onChangeText={(value) => {
            setQuery(value);
            setSelectedLocation(null);
          }}
          placeholder="Search office, area, landmark, address"
          placeholderTextColor={colors.textTertiary}
          style={[styles.searchInput, { color: colors.text, borderColor: colors.border, backgroundColor: colors.surface }]}
        />
        <Pressable
          disabled={searching}
          onPress={() => void searchLocations()}
          style={({ pressed }) => [
            styles.iconButton,
            { backgroundColor: colors.primary, opacity: pressed || searching ? 0.75 : 1 },
          ]}
        >
          {searching ? <ActivityIndicator color="#FFFFFF" /> : <Ionicons name="search" size={19} color="#FFFFFF" />}
        </Pressable>
      </View>

      <Pressable
        disabled={locating}
        onPress={() => void applyCurrentLocation()}
        style={({ pressed }) => [
          styles.secondaryButton,
          { borderColor: colors.border, backgroundColor: colors.surface, opacity: pressed || locating ? 0.78 : 1 },
        ]}
      >
        <Ionicons name="navigate-outline" size={18} color={colors.primary} />
        <Text style={[styles.secondaryButtonText, { color: colors.text }]}>
          {locating ? "Reading current GPS..." : "Use current GPS as office"}
        </Text>
      </Pressable>

      {results.length ? (
        <View style={styles.results}>
          {results.map((item) => (
            <Pressable
              key={item.id}
              onPress={() => selectLocation(item)}
              style={({ pressed }) => [
                styles.resultCard,
                {
                  borderColor: colors.borderLight,
                  backgroundColor: selectedLocation?.id === item.id ? `${colors.primary}12` : colors.surface,
                  opacity: pressed ? 0.8 : 1,
                },
              ]}
            >
              <Ionicons name="location-outline" size={18} color={colors.primary} />
              <View style={styles.resultCopy}>
                <Text style={[styles.resultTitle, { color: colors.text }]}>{item.label}</Text>
                <Text style={[styles.resultMeta, { color: colors.textSecondary }]} numberOfLines={2}>
                  {item.address || `${item.latitude.toFixed(6)}, ${item.longitude.toFixed(6)}`}
                </Text>
              </View>
            </Pressable>
          ))}
        </View>
      ) : null}

      {selectedLocation ? (
        <View style={[styles.selectedBox, { borderColor: `${colors.success}55`, backgroundColor: `${colors.success}12` }]}>
          <Ionicons name="checkmark-circle-outline" size={20} color={colors.success} />
          <Text style={[styles.selectedText, { color: colors.text }]}>
            {selectedLocation.label} - {selectedLocation.latitude.toFixed(6)}, {selectedLocation.longitude.toFixed(6)} / {OFFICE_RADIUS_METERS}m
          </Text>
        </View>
      ) : null}

      <Pressable
        disabled={!canSave}
        onPress={() => void saveCompany()}
        style={({ pressed }) => [
          styles.primaryButton,
          { backgroundColor: colors.primary, opacity: !canSave ? 0.45 : pressed ? 0.82 : 1 },
        ]}
      >
        <Text style={styles.primaryButtonText}>
          {saving ? (isEditing ? "Saving..." : "Creating...") : isEditing ? "Save workspace changes" : "Create company with office geofence"}
        </Text>
      </Pressable>

      <View style={styles.companyListHeader}>
        <Text style={[styles.listTitle, { color: colors.text }]}>Existing Workspaces</Text>
        <Pressable disabled={loadingCompanies} onPress={() => void loadCompanies()}>
          <Text style={[styles.linkText, { color: colors.primary }]}>{loadingCompanies ? "Loading" : "Refresh"}</Text>
        </Pressable>
      </View>
      {companies.map((company) => (
        <View key={company.id} style={[styles.companyRow, { borderColor: colors.borderLight }]}>
          <View style={styles.companyCopy}>
            <Text style={[styles.companyName, { color: colors.text }]}>{company.name}</Text>
            <Text style={[styles.companyMeta, { color: colors.textSecondary }]}>
              {company.primaryBranch || "Main Branch"} - {company.attendanceZoneLabel || "Office geofence not named"}
            </Text>
          </View>
          <Pressable
            onPress={() => void editCompany(company)}
            style={({ pressed }) => [
              styles.editButton,
              {
                borderColor: editingCompanyId === company.id ? colors.primary : colors.border,
                backgroundColor: editingCompanyId === company.id ? `${colors.primary}12` : colors.surface,
                opacity: pressed ? 0.75 : 1,
              },
            ]}
          >
            <Ionicons name="create-outline" size={15} color={colors.primary} />
            <Text style={[styles.editButtonText, { color: colors.primary }]}>Edit</Text>
          </Pressable>
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  panel: {
    borderRadius: 24,
    borderWidth: 1,
    padding: 18,
    gap: 14,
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
  editNotice: {
    borderRadius: 16,
    borderWidth: 1,
    padding: 12,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  editNoticeCopy: {
    flex: 1,
    gap: 2,
  },
  editNoticeTitle: {
    fontFamily: "Inter_700Bold",
    fontSize: 13.5,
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
  formGrid: {
    gap: 10,
  },
  shiftBox: { borderWidth: 1, borderRadius: 14, padding: 12, gap: 10 },
  shiftHeader: { flexDirection: "row", alignItems: "center", gap: 10 },
  shiftTitle: { fontFamily: "Inter_700Bold", fontSize: 13 },
  shiftHelp: { fontFamily: "Inter_400Regular", fontSize: 11, lineHeight: 16 },
  shiftToggle: { minWidth: 42, minHeight: 28, borderRadius: 999, alignItems: "center", justifyContent: "center" },
  shiftInputRow: { flexDirection: "row", gap: 8 },
  shiftField: { flex: 1, gap: 4 },
  shiftLabel: { fontFamily: "Inter_600SemiBold", fontSize: 10 },
  shiftInput: { minHeight: 35, borderWidth: 1, borderRadius: 9, paddingHorizontal: 8, fontFamily: "Inter_600SemiBold", fontSize: 12 },
  shiftDays: { flexDirection: "row", flexWrap: "wrap", gap: 5 },
  shiftDay: { minHeight: 28, minWidth: 39, borderRadius: 7, borderWidth: 1, paddingHorizontal: 5, alignItems: "center", justifyContent: "center" },
  input: {
    minHeight: 48,
    borderRadius: 16,
    borderWidth: 1,
    paddingHorizontal: 14,
    fontFamily: "Inter_500Medium",
  },
  searchRow: {
    flexDirection: "row",
    gap: 10,
  },
  searchInput: {
    flex: 1,
    minHeight: 48,
    borderRadius: 16,
    borderWidth: 1,
    paddingHorizontal: 14,
    fontFamily: "Inter_500Medium",
  },
  iconButton: {
    width: 48,
    height: 48,
    borderRadius: 16,
    alignItems: "center",
    justifyContent: "center",
  },
  secondaryButton: {
    minHeight: 46,
    borderRadius: 16,
    borderWidth: 1,
    paddingHorizontal: 14,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
  },
  secondaryButtonText: {
    fontFamily: "Inter_600SemiBold",
    fontSize: 13,
  },
  results: {
    gap: 8,
  },
  resultCard: {
    borderWidth: 1,
    borderRadius: 16,
    padding: 12,
    flexDirection: "row",
    gap: 10,
  },
  resultCopy: {
    flex: 1,
    gap: 3,
  },
  resultTitle: {
    fontFamily: "Inter_700Bold",
    fontSize: 13.5,
  },
  resultMeta: {
    fontFamily: "Inter_400Regular",
    fontSize: 12,
    lineHeight: 17,
  },
  selectedBox: {
    borderRadius: 16,
    borderWidth: 1,
    padding: 12,
    flexDirection: "row",
    gap: 8,
    alignItems: "center",
  },
  selectedText: {
    flex: 1,
    fontFamily: "Inter_500Medium",
    fontSize: 12.5,
    lineHeight: 18,
  },
  primaryButton: {
    minHeight: 50,
    borderRadius: 18,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 14,
  },
  primaryButtonText: {
    color: "#FFFFFF",
    fontFamily: "Inter_700Bold",
    fontSize: 14,
  },
  companyListHeader: {
    marginTop: 4,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  listTitle: {
    fontFamily: "Inter_700Bold",
    fontSize: 15,
  },
  linkText: {
    fontFamily: "Inter_700Bold",
    fontSize: 13,
  },
  companyRow: {
    borderTopWidth: 1,
    paddingTop: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  companyCopy: {
    flex: 1,
  },
  companyName: {
    fontFamily: "Inter_700Bold",
    fontSize: 14,
  },
  companyMeta: {
    marginTop: 2,
    fontFamily: "Inter_400Regular",
    fontSize: 12,
  },
  editButton: {
    minHeight: 34,
    borderRadius: 12,
    borderWidth: 1,
    paddingHorizontal: 10,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  editButtonText: {
    fontFamily: "Inter_700Bold",
    fontSize: 12,
  },
});
