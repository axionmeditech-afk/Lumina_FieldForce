import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
  const [formOpen, setFormOpen] = useState(false);
  const [workspaceListOpen, setWorkspaceListOpen] = useState(false);
  const [loadingEdit, setLoadingEdit] = useState(false);
  const [editReady, setEditReady] = useState(true);
  const [formError, setFormError] = useState('');
  const editSequence = useRef(0), savingRef = useRef(false);
  const listSequence = useRef(0), searchSequence = useRef(0);
  const isAdmin = user?.role === "admin";
  const isEditing = Boolean(editingCompanyId);

  const loadCompanies = useCallback(async () => {
    if (!isAdmin) return;
    const sequence = ++listSequence.current;
    setLoadingCompanies(true);
    try {
      const latest = await getCompanyProfilesRemote();
      if (sequence === listSequence.current) setCompanies(latest);
    } catch (error) {
      if (sequence === listSequence.current) Alert.alert("Companies", error instanceof Error ? error.message : "Unable to load companies.");
    } finally {
      if (sequence === listSequence.current) setLoadingCompanies(false);
    }
  }, [isAdmin]);

  useEffect(() => {
    const edits = editSequence, lists = listSequence;
    const timer = setTimeout(() => {
      void loadCompanies();
    }, 0);
    return () => { clearTimeout(timer); edits.current++; lists.current++; };
  }, [loadCompanies]);

  const canSave = useMemo(
    () => Boolean(name.trim() && selectedLocation && !saving && !loadingEdit && editReady),
    [name, saving, selectedLocation, loadingEdit, editReady],
  );

  const resetForm = useCallback(() => {
    editSequence.current++; setLoadingEdit(false); setEditReady(true); setSearching(false); setLocating(false); setFormError('');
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
    const sequence = editSequence.current, search = ++searchSequence.current;
    const current = () => sequence === editSequence.current && search === searchSequence.current;
    setSearching(true);
    try {
      let merged: OfficeLocation[] = [];

      const [autosuggest, textSearch] = await Promise.all([
        searchMapplsAutosuggest(text, { region: "ind", limit: SEARCH_LIMIT }).catch(() => null),
        searchMapplsTextSearch(text, { region: "ind", limit: SEARCH_LIMIT }).catch(() => null),
      ]);

      if (!current()) return;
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

      if (!current()) return;
      setResults(merged);
      if (!merged.length) {
        Alert.alert("No results", "Try a more specific office, landmark, or full address.");
      }
    } catch (error) {
      if (current()) Alert.alert("Search failed", error instanceof Error ? error.message : "Unable to search office location.");
    } finally {
      if (current()) setSearching(false);
    }
  }, [query]);

  const applyCurrentLocation = useCallback(async () => {
    const sequence = editSequence.current;
    setLocating(true);
    try {
      const permission = await requestLocationPermissionBundle();
      if (sequence !== editSequence.current) return;
      if (!permission.foreground) {
        Alert.alert("Location required", "Allow location permission to set office from current GPS.");
        return;
      }
      if (!(await ensureLocationServicesEnabled())) {
        Alert.alert("Turn on GPS", "Please enable device location services and try again.");
        return;
      }
      if (sequence !== editSequence.current) return;
      const position = await ExpoLocation.getCurrentPositionAsync({
        accuracy: ExpoLocation.Accuracy.High,
        mayShowUserSettingsDialog: true,
      });
      if (sequence !== editSequence.current) return;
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
      if (sequence === editSequence.current) Alert.alert("Current location failed", error instanceof Error ? error.message : "Unable to fetch current location.");
    } finally {
      if (sequence === editSequence.current) setLocating(false);
    }
  }, [name, officeName, selectLocation]);

  const editCompany = useCallback(async (company: CompanyProfile) => {
    if (savingRef.current) return;
    const sequence = ++editSequence.current;
    setFormOpen(true); setLoadingEdit(true); setSearching(false); setLocating(false); setEditReady(false); setFormError(''); setSelectedLocation(null);
    try {
      const [latest, zones] = await Promise.all([getCompanyProfilesRemote(), getCompanyGeofences(company.id)]);
      if (sequence !== editSequence.current) return;
      const saved = latest.find(item => item.id === company.id);
      if (!saved) throw new Error('Workspace could not be found on the server.');
      company = saved; setCompanies(latest);
      setEditReady(true);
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
      if (sequence === editSequence.current) setFormError(error instanceof Error ? error.message : 'Unable to load workspace settings. Retry Edit.');
    } finally { if (sequence === editSequence.current) setLoadingEdit(false); }
  }, []);

  const saveCompany = useCallback(async () => {
    if (!canSave || !selectedLocation || !user || savingRef.current) return;
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(attendanceShift.startTime) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(attendanceShift.endTime) || !attendanceShift.workingDays.length || !Number.isInteger(attendanceShift.checkInReminderMinutes) || attendanceShift.checkInReminderMinutes < 10 || attendanceShift.checkInReminderMinutes > 60 || !Number.isInteger(attendanceShift.checkoutReminderMinutes) || attendanceShift.checkoutReminderMinutes < 1 || attendanceShift.checkoutReminderMinutes > 60 || !Number.isInteger(attendanceShift.autoCloseMinutes) || attendanceShift.autoCloseMinutes < 30 || attendanceShift.autoCloseMinutes > 720) {
      Alert.alert("Invalid shift", "Use HH:MM times, select working days, and enter reminder/cutoff minutes within the shown limits."); return;
    }
    const cleanName = name.trim();
    const cleanOfficeName = officeName.trim() || selectedLocation.label || `${cleanName} Main Office`;
    savingRef.current = true; setSaving(true); setFormError('');
    const sequence = editSequence.current;
    let workspaceSaved = false, officeSaved = false;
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
      if (sequence !== editSequence.current) return;
      workspaceSaved = true; setEditingCompanyId(company.id);
      if (!sameShift(company.attendanceShift, attendanceShift)) {
        throw new Error("Server did not save the workspace shift. Update the server and try again.");
      }
      const savedProfiles = await getCompanyProfilesRemote();
      if (sequence !== editSequence.current) return;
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
          if (sequence !== editSequence.current) return;
          await updateGeofence(geofence.id, geofence);
        }
      }
      if (sequence !== editSequence.current) return;
      officeSaved = true; setCompanies(savedProfiles);
      await refreshSession();
      if (sequence !== editSequence.current) return;
      resetForm(); setFormOpen(false);
      onSaved?.();
      Alert.alert(
        isEditing ? "Workspace updated" : "Company ready",
        `${company.name} ${isEditing ? "was updated" : "was created"} with a ${Math.round(geofence.radiusMeters)}m office geofence.`,
      );
    } catch (error) {
      if (sequence !== editSequence.current) return;
      setFormError((officeSaved ? "Workspace and office saved. Refresh your account to load the changes. " : workspaceSaved ? "Workspace saved, but office setup or verification is incomplete. Retry Save. " : "") + (error instanceof Error ? error.message : "Unable to save workspace."));
    } finally {
      savingRef.current = false; setSaving(false);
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
      <Pressable accessibilityRole="button" accessibilityLabel="Show workspaces" accessibilityState={{ expanded: workspaceListOpen }}
        onPress={() => setWorkspaceListOpen(current => !current)} style={[styles.headerRow, { minHeight: 44 }]}>
        <Ionicons name="business-outline" size={20} color={colors.textSecondary} />
        <View style={styles.headerCopy}>
          <Text style={[styles.title, { color: colors.text }]}>Workspaces</Text>
        </View>
        <Text style={{ color: colors.textSecondary }}>{loadingCompanies ? '…' : companies.length}</Text>
        <Ionicons name={workspaceListOpen ? 'chevron-up' : 'chevron-down'} size={18} color={colors.textSecondary} />
      </Pressable>

      <Pressable accessibilityRole="button" disabled={saving} onPress={() => { if (formOpen) { editSequence.current++; setLoadingEdit(false); setSearching(false); setLocating(false); setFormOpen(false); } else { setFormOpen(true); } }} style={{minHeight:44,justifyContent:'center'}}><Text style={{color:colors.primary}}>{formOpen ? 'Close form' : name || editingCompanyId ? 'Resume workspace draft' : 'Add workspace'}</Text></Pressable>
      {formError ? <Text accessibilityRole="alert" style={{color:colors.danger}}>{formError}</Text> : null}
      {formOpen ? <>
      {loadingEdit ? <ActivityIndicator color={colors.primary}/> : null}
      {!loadingEdit && editReady ? <>
      {isEditing ? (
        <View style={[styles.editNotice, { borderColor: `${colors.primary}44`, backgroundColor: `${colors.primary}10` }]}>
          <View style={styles.editNoticeCopy}>
            <Text style={[styles.editNoticeTitle, { color: colors.text }]}>Editing workspace</Text>
          </View>
          <Pressable disabled={saving} onPress={() => { resetForm(); setFormOpen(false); }} style={{minHeight:44,justifyContent:"center"}}>
            <Text style={[styles.linkText, { color: colors.primary }]}>Cancel</Text>
          </Pressable>
        </View>
      ) : null}

      <View style={styles.formGrid}>
        <TextInput
          editable={!saving}
          value={name}
          onChangeText={setName}
          placeholder="Company / workspace name"
          placeholderTextColor={colors.textTertiary}
          style={[styles.input, { color: colors.text, borderColor: colors.border, backgroundColor: colors.surface }]}
        />
        <TextInput
          editable={!saving}
          value={branch}
          onChangeText={setBranch}
          placeholder="Primary branch"
          placeholderTextColor={colors.textTertiary}
          style={[styles.input, { color: colors.text, borderColor: colors.border, backgroundColor: colors.surface }]}
        />
        <TextInput
          editable={!saving}
          value={headquarters}
          onChangeText={setHeadquarters}
          placeholder="Headquarters"
          placeholderTextColor={colors.textTertiary}
          style={[styles.input, { color: colors.text, borderColor: colors.border, backgroundColor: colors.surface }]}
        />
        <TextInput
          editable={!saving}
          value={officeName}
          onChangeText={setOfficeName}
          placeholder="Office geofence name"
          placeholderTextColor={colors.textTertiary}
          style={[styles.input, { color: colors.text, borderColor: colors.border, backgroundColor: colors.surface }]}
        />
      </View>

      <View style={[styles.shiftBox, { borderColor: colors.border, backgroundColor: colors.surface }]}>
        <View style={styles.shiftHeader}>
          <Text style={[styles.shiftTitle, { color: colors.text, flex: 1 }]}>Workspace attendance shift</Text>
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
      </View>

      <View style={styles.searchRow}>
        <TextInput
          editable={!saving}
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
          {saving ? (isEditing ? "Saving..." : "Creating...") : isEditing ? "Save workspace changes" : "Create workspace"}
        </Text>
      </Pressable>

      </> : null}
      </> : null}

      {workspaceListOpen ? <>
      <View style={styles.companyListHeader}>
        <Text style={[styles.listTitle, { color: colors.text }]}>Existing Workspaces</Text>
        <Pressable disabled={loadingCompanies} onPress={() => void loadCompanies()}>
          <Text style={[styles.linkText, { color: colors.primary }]}>{loadingCompanies ? "Loading" : "Refresh"}</Text>
        </Pressable>
      </View>
      {!loadingCompanies && !companies.length ? <Text style={{color:colors.textSecondary}}>No workspaces yet. Add your first workspace.</Text> : null}
      {companies.map((company) => (
        <View key={company.id} style={[styles.companyRow, { borderColor: colors.borderLight }]}>
          <View style={styles.companyCopy}>
            <Text style={[styles.companyName, { color: colors.text }]}>{company.name}</Text>
            <Text style={[styles.companyMeta, { color: colors.textSecondary }]}>
              {company.primaryBranch || "Main Branch"} - {company.attendanceZoneLabel || "Office geofence not named"}
            </Text>
          </View>
          <Pressable
            accessibilityRole="button" accessibilityLabel={`Edit ${company.name}`} disabled={saving}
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
      </> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  panel: {
    borderRadius: 14,
    borderWidth: 1,
    padding: 14,
    gap: 8,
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
  formGrid: {
    gap: 10,
  },
  shiftBox: { borderWidth: 1, borderRadius: 14, padding: 12, gap: 10 },
  shiftHeader: { flexDirection: "row", alignItems: "center", gap: 10 },
  shiftTitle: { fontFamily: "Inter_700Bold", fontSize: 13 },
  shiftToggle: { minWidth: 48, minHeight: 44, borderRadius: 999, alignItems: "center", justifyContent: "center" },
  shiftInputRow: { flexDirection: "row", gap: 8 },
  shiftField: { flex: 1, gap: 4 },
  shiftLabel: { fontFamily: "Inter_600SemiBold", fontSize: 10 },
  shiftInput: { minHeight: 44, borderWidth: 1, borderRadius: 9, paddingHorizontal: 8, fontFamily: "Inter_600SemiBold", fontSize: 12 },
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
    minHeight: 44,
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
