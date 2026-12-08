import AsyncStorage from '@react-native-async-storage/async-storage';
import Ionicons from '@expo/vector-icons/Ionicons';
import * as Location from 'expo-location';
import * as Speech from 'expo-speech';
import { router, usePathname } from 'expo-router';
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { PanResponder, Pressable, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { getAttendanceStatus } from '@/lib/attendance-api';
import { confirmFieldVisitArrival, getFieldVisitAssignments, planFieldRoute, type FieldVisitAssignment } from '@/lib/field-tracking/api';
import { formatDistance, formatDuration } from '@/lib/field-tracking/geo';
import { advanceRouteDistance, buildRouteMetrics, headingDifference, projectOnRoute, remainingRoute } from '@/lib/field-tracking/navigation-geometry';
import type { Coordinate, RoutePlan } from '@/lib/field-tracking/types';
import { subscribeToVisitNavigationCheckout } from '@/lib/field-tracking/visit-navigation-lifecycle';
import { appendArrivalEvidence } from '@/lib/field-tracking/visit-evidence-core';
import { isEvidenceInsideVisitGeofence, toVisitLocationEvidence } from '@/lib/field-tracking/visit-evidence';
import type { VisitLocationEvidence } from '@/lib/field-tracking/visit-policy';
import { notifyRouteUpdated, notifyVisitArrived, notifyVisitNavigationStarted } from '@/lib/employee-notifications';

type NavigationStatus = 'preview' | 'active' | 'arrived';
type StoredSession = {
  visit: FieldVisitAssignment;
  route: RoutePlan;
  position: Coordinate | null;
  heading: number | null;
  speed: number | null;
  accuracy: number | null;
  status: NavigationStatus;
  attendanceId?: string;
  updatedAt: string;
  routeDistanceMetres?: number;
};
type NavigationProgress = {
  instruction: string;
  maneuverIndex: number;
  distanceToManeuver: number;
  remainingDistance: number;
  remainingDuration: number;
  remainingRoute: Coordinate[];
  snappedPosition: Coordinate | null;
  routeHeading: number | null;
  distanceFromRoute: number;
};
type NavigationContextValue = {
  session: StoredSession | null;
  progress: NavigationProgress | null;
  busy: boolean;
  expandNonce: number;
  screenExpanded: boolean;
  setPreview: (session: Omit<StoredSession, 'status' | 'updatedAt'>) => Promise<void>;
  start: (session?: Omit<StoredSession, 'status' | 'updatedAt'>) => Promise<void>;
  stop: (announce?: boolean) => void;
  clear: () => Promise<void>;
  requestExpand: () => void;
  setScreenExpanded: (expanded: boolean) => void;
};

// Serialize writes across provider remounts so a late GPS snapshot cannot undo clear.
let storageWrites: Promise<void> = Promise.resolve();
function storeNavigation(key: string, value: StoredSession | null): Promise<void> {
  const next = storageWrites.then(() => value ? AsyncStorage.setItem(key, JSON.stringify(value)) : AsyncStorage.removeItem(key));
  storageWrites = next.catch(() => undefined);
  return next;
}

const VisitNavigationContext = createContext<NavigationContextValue | null>(null);

export function VisitNavigationProvider({ userId, children }: { userId: string | null; children: ReactNode }) {
  // Account changes reset state synchronously and dispose the previous user's watchers.
  return <VisitNavigationSessionProvider key={userId || 'signed-out'} userId={userId}>{children}</VisitNavigationSessionProvider>;
}

export function VisitNavigationSessionProvider({ userId, children }: { userId: string | null; children: ReactNode }) {
  const [session, setSessionState] = useState<StoredSession | null>(null);
  const setSession = useCallback((update: React.SetStateAction<StoredSession | null>) => {
    setSessionState((current) => {
      const next = typeof update === 'function' ? update(current) : update;
      if (!next || next === current) return next;
      const previous = next.route === current?.route ? current.routeDistanceMetres ?? 0 : next.routeDistanceMetres ?? 0;
      return { ...next, routeDistanceMetres: advanceRouteDistance(next.route.coordinates, next.position, previous) };
    });
  }, []);
  const [hydrated, setHydrated] = useState(!userId);
  const [busy, setBusy] = useState(false);
  const [expandNonce, setExpandNonce] = useState(0);
  const [screenExpanded, setScreenExpanded] = useState(false);
  const watchRef = useRef<Location.LocationSubscription | null>(null);
  const spokenRef = useRef(new Set<string>());
  const offRouteSamplesRef = useRef(0);
  const wrongWaySamplesRef = useRef(0);
  const deviationStartedAtRef = useRef(0);
  const lastRerouteRef = useRef(0);
  const navigationGenerationRef = useRef(0);
  const voiceActiveRef = useRef(false);
  const arrivalEvidenceRef = useRef<VisitLocationEvidence[]>([]);
  const arrivalVerificationRef = useRef(false);

  const storageKey = userId ? `@lumina_visit_navigation:v1:${userId}` : null;
  const stopWatch = useCallback(() => {
    watchRef.current?.remove();
    watchRef.current = null;
  }, []);

  useEffect(() => {
    let disposed = false;
    const generation = navigationGenerationRef.current;
    const current = () => !disposed && generation === navigationGenerationRef.current;
    if (!storageKey) return;
    void storageWrites.then(() => AsyncStorage.getItem(storageKey)).then(async (raw) => {
      if (!raw || !current()) return;
      try {
        const saved = JSON.parse(raw) as StoredSession;
        if (!saved?.visit?.assignmentId || saved?.route?.coordinates?.length < 2) return;
        const attendance = await getAttendanceStatus();
        if (!current()) return;
        if (!attendance.active) {
          await storeNavigation(storageKey, null);
          return;
        }
        if (saved.attendanceId && saved.attendanceId !== attendance.active.id) { await storeNavigation(storageKey, null); return; }
        setSession({ ...saved, attendanceId: attendance.active.id, status: saved.attendanceId ? saved.status : 'preview', speed: saved.speed ?? null, accuracy: saved.accuracy ?? null });
      } catch { /* An offline status read must not erase the saved route. */ }
    }).catch(() => undefined).finally(() => { if (!disposed) setHydrated(true); });
    return () => {
      disposed = true;
      navigationGenerationRef.current += 1;
      voiceActiveRef.current = false;
      stopWatch();
      void Speech.stop();
    };
  }, [storageKey, stopWatch, setSession]);

  useEffect(() => {
    if (!hydrated || !storageKey) return;
    // Null is removed explicitly by clear/confirmed checkout, not by a failed hydration.
    if (session) void storeNavigation(storageKey, session).catch(() => undefined);
  }, [hydrated, session, storageKey]);

  const progress = useMemo<NavigationProgress | null>(() => {
    if (!session || !session.route.coordinates.length) return null;
    const position = session.position;
    const metrics = buildRouteMetrics(session.route.coordinates);
    const projection = position
      ? projectOnRoute(position, session.route.coordinates, metrics, session.routeDistanceMetres ?? 0)
      : null;
    const shapePosition = projection?.shapePosition ?? 0;
    const maneuverIndex = session.route.maneuvers.findIndex((item) => item.beginShapeIndex > shapePosition + 0.15);
    const selectedIndex = maneuverIndex >= 0 ? maneuverIndex : Math.max(0, session.route.maneuvers.length - 1);
    const maneuver = session.route.maneuvers[selectedIndex];
    const total = Math.max(1, metrics.totalMetres);
    const covered = Math.min(total, session.routeDistanceMetres ?? 0);
    const scale = session.route.distanceMetres ? session.route.distanceMetres / total : 1;
    const remainingDistance = Math.max(0, Math.round((total - covered) * scale));
    const distanceToManeuver = maneuver
      ? Math.max(0, Math.round(((metrics.cumulativeMetres[Math.min(maneuver.beginShapeIndex, metrics.cumulativeMetres.length - 1)] ?? total) - covered) * scale))
      : 0;
    return {
      instruction: maneuver?.instruction || 'Continue on the route',
      maneuverIndex: selectedIndex,
      distanceToManeuver,
      remainingDistance,
      remainingDuration: session.route.distanceMetres && session.route.durationSeconds
        ? Math.round(session.route.durationSeconds * (remainingDistance / session.route.distanceMetres))
        : session.route.durationSeconds || 0,
      remainingRoute: remainingRoute(session.route.coordinates, projection),
      snappedPosition: projection && projection.distanceFromRouteMetres <= Math.max(45, Math.min(110, (session.accuracy ?? 25) * 1.7))
        ? projection.coordinate
        : null,
      routeHeading: projection && projection.distanceFromRouteMetres <= Math.max(45, Math.min(110, (session.accuracy ?? 25) * 1.7))
        ? projection.routeHeading
        : null,
      distanceFromRoute: projection?.distanceFromRouteMetres ?? Number.POSITIVE_INFINITY,
    };
  }, [session]);

  const announce = useCallback((text: string) => {
    if (!voiceActiveRef.current) return;
    void Speech.speak(text, { language: 'en-IN', rate: 0.95, pitch: 1 });
  }, []);

  const setPreview = useCallback(async (next: Omit<StoredSession, 'status' | 'updatedAt'>) => {
    setBusy(false);
    stopWatch();
    navigationGenerationRef.current += 1;
    voiceActiveRef.current = false;
    void Speech.stop();
    spokenRef.current.clear();
    offRouteSamplesRef.current = 0;
    wrongWaySamplesRef.current = 0;
    arrivalEvidenceRef.current = [];
    arrivalVerificationRef.current = false;
    deviationStartedAtRef.current = 0;
    setSession({ ...next, routeDistanceMetres: 0, status: 'preview', updatedAt: new Date().toISOString() });
  }, [setSession, stopWatch]);

  const startWatch = useCallback(async (visit: FieldVisitAssignment, generation: number) => {
    const assertCurrent = () => { if (generation !== navigationGenerationRef.current) throw Error('Directions changed. Select the visit again.'); };
    assertCurrent();
    let permission = await Location.getForegroundPermissionsAsync();
    assertCurrent();
    if (permission.status !== 'granted' && permission.canAskAgain) {
      permission = await Location.requestForegroundPermissionsAsync();
    }
    assertCurrent();
    if (permission.status !== 'granted') throw new Error('Allow precise location for turn-by-turn directions.');
    stopWatch();
    let timedOut = false;
    let timeout: ReturnType<typeof setTimeout> | null = null;
    const watchPromise = Location.watchPositionAsync(
      { accuracy: Location.Accuracy.High, distanceInterval: 5, timeInterval: 3_000 },
      (location) => {
        if (generation !== navigationGenerationRef.current) return;
        const evidence = toVisitLocationEvidence(location);
        arrivalEvidenceRef.current = evidence
          ? appendArrivalEvidence(arrivalEvidenceRef.current, evidence, visit)
          : [];
        setSession((current) => current ? {
          ...current,
          position: { latitude: location.coords.latitude, longitude: location.coords.longitude },
          heading: Number.isFinite(location.coords.heading) ? location.coords.heading : null,
          speed: Number.isFinite(location.coords.speed) ? location.coords.speed : null,
          accuracy: Number.isFinite(location.coords.accuracy) ? location.coords.accuracy : null,
          updatedAt: new Date().toISOString(),
        } : null);
      },
    ).then((subscription) => {
      if (timedOut || generation !== navigationGenerationRef.current) { subscription.remove(); assertCurrent(); }
      return subscription;
    });
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timeout = setTimeout(() => {
        timedOut = true;
        reject(new Error('Live location watcher could not start. Turn on Precise Location and retry.'));
      }, 10_000);
    });
    try {
      const subscription = await Promise.race([watchPromise, timeoutPromise]);
      if (generation !== navigationGenerationRef.current) { subscription.remove(); assertCurrent(); }
      watchRef.current = subscription;
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }, [setSession, stopWatch]);

  const start = useCallback(async (next?: Omit<StoredSession, 'status' | 'updatedAt'>) => {
    const candidate = next || session;
    if (!candidate || candidate.route.coordinates.length < 2) throw new Error('Route is still loading.');
    const generation = ++navigationGenerationRef.current;
    setBusy(true);
    try {
      // Bind directions to the current shift after route planning. This replaces
      // the old active-state effect which started a second watcher/request.
      const attendance = await getAttendanceStatus();
      if (generation !== navigationGenerationRef.current) return;
      if (!attendance.active || (candidate.attendanceId && candidate.attendanceId !== attendance.active.id)) throw Error('Your active shift changed. Check attendance before starting directions.');
      await startWatch(candidate.visit, generation);
      if (generation !== navigationGenerationRef.current) return;
      voiceActiveRef.current = true;
      spokenRef.current.clear();
      offRouteSamplesRef.current = 0;
      wrongWaySamplesRef.current = 0;
      arrivalEvidenceRef.current = [];
      arrivalVerificationRef.current = false;
      deviationStartedAtRef.current = 0;
      setSession({ ...candidate, attendanceId: attendance.active.id, routeDistanceMetres: 0, status: 'active', updatedAt: new Date().toISOString() });
      announce('Directions started. Follow the highlighted route.');
      void notifyVisitNavigationStarted(candidate.visit.assignmentId, candidate.visit.placeName).catch(() => undefined);
    } finally { if (generation === navigationGenerationRef.current) setBusy(false); }
  }, [announce, session, setSession, startWatch]);

  const stop = useCallback((_announce = false) => {
    setBusy(false);
    voiceActiveRef.current = false;
    navigationGenerationRef.current += 1;
    void Speech.stop();
    stopWatch();
    offRouteSamplesRef.current = 0;
    wrongWaySamplesRef.current = 0;
    arrivalEvidenceRef.current = [];
    arrivalVerificationRef.current = false;
    deviationStartedAtRef.current = 0;
    setSession((current) => current ? { ...current, status: 'preview', updatedAt: new Date().toISOString() } : null);
  }, [setSession, stopWatch]);

  const clear = useCallback(async () => {
    setBusy(false);
    stopWatch();
    voiceActiveRef.current = false;
    navigationGenerationRef.current += 1;
    void Speech.stop();
    arrivalEvidenceRef.current = [];
    arrivalVerificationRef.current = false;
    setSession(null);
    if (storageKey) await storeNavigation(storageKey, null);
  }, [storageKey, setSession, stopWatch]);

  useEffect(() => subscribeToVisitNavigationCheckout(() => clear()), [clear]);

  // A supervisor can cancel a pending or active visit. Revalidate the durable
  // assignment while a route is open so a cancelled job also stops location,
  // voice guidance and the floating navigator on the employee device.
  useEffect(() => {
    const assignmentId = session?.visit.assignmentId;
    if (!assignmentId) return;
    let disposed = false;
    const verifyAssignment = async () => {
      try {
        const assignments = await getFieldVisitAssignments();
        const active = assignments.some((item) => item.assignmentId === assignmentId && ['pending', 'in_progress'].includes(item.status));
        if (!disposed && !active) await clear();
      } catch {
        // A transient network failure must not stop valid directions.
      }
    };
    const initial = setTimeout(() => void verifyAssignment(), 2_000);
    const timer = setInterval(() => void verifyAssignment(), 30_000);
    return () => {
      disposed = true;
      clearTimeout(initial);
      clearInterval(timer);
    };
  }, [clear, session?.visit.assignmentId]);

  useEffect(() => {
    if (session?.status !== 'active' || watchRef.current) return;
    // Only hydration needs to attach a watcher; start() already owns one.
    const generation = navigationGenerationRef.current;
    void startWatch(session.visit, generation).catch(() => {
      if (navigationGenerationRef.current === generation) stop();
    });
  }, [session?.status, session?.visit, startWatch, stop]);

  useEffect(() => {
    if (!session || session.status !== 'active' || !session.position || !progress) return;
    const arrivalEvidence = arrivalEvidenceRef.current;
    if (isEvidenceInsideVisitGeofence(arrivalEvidence, session.visit) && !arrivalVerificationRef.current) {
      arrivalVerificationRef.current = true;
      const assignmentId = session.visit.assignmentId;
      const generation = navigationGenerationRef.current;
      void confirmFieldVisitArrival(assignmentId, { samples: arrivalEvidence, activeAttendanceId: session.attendanceId }).then((result) => {
        if (generation !== navigationGenerationRef.current) return;
        stopWatch();
        setSession((current) => current && current.visit.assignmentId === assignmentId
          ? { ...current, visit: result.assignment, status: 'arrived', updatedAt: new Date().toISOString() }
          : current);
        announce(`You have reached ${session.visit.placeName}. Start the visit when ready.`);
        void notifyVisitArrived(assignmentId, session.visit.placeName).catch(() => undefined);
        voiceActiveRef.current = false;
      }).catch(() => {
        // The server is authoritative for arrival. Keep navigating after a
        // transient failure and retry when another stable GPS sample arrives.
      }).finally(() => { if (generation === navigationGenerationRef.current) arrivalVerificationRef.current = false; });
      return;
    }
    if (progress.distanceToManeuver <= 180) {
      const spokenKey = String(progress.maneuverIndex);
      if (!spokenRef.current.has(spokenKey)) {
        spokenRef.current.add(spokenKey);
        announce(`In ${Math.max(1, Math.round(progress.distanceToManeuver))} metres, ${progress.instruction}`);
      }
    }
    const rerouteThreshold = Math.max(45, Math.min(110, (session.accuracy ?? 25) * 1.7));
    const offRoute = progress.distanceFromRoute > rerouteThreshold;
    const heading = session.heading != null && session.heading >= 0 ? session.heading : null;
    const moving = (session.speed ?? 0) >= 1.8;
    const wrongWay = !offRoute && moving && heading != null && progress.routeHeading != null
      && headingDifference(heading, progress.routeHeading) >= 125;
    offRouteSamplesRef.current = offRoute ? offRouteSamplesRef.current + 1 : 0;
    wrongWaySamplesRef.current = wrongWay ? wrongWaySamplesRef.current + 1 : 0;
    const deviating = offRouteSamplesRef.current >= 3 || wrongWaySamplesRef.current >= 4;
    if (!deviating) {
      deviationStartedAtRef.current = 0;
      return;
    }
    if (!deviationStartedAtRef.current) deviationStartedAtRef.current = Date.now();
    if (Date.now() - deviationStartedAtRef.current < 5_000 || busy || Date.now() - lastRerouteRef.current < 15_000) return;
    lastRerouteRef.current = Date.now();
    offRouteSamplesRef.current = 0;
    wrongWaySamplesRef.current = 0;
    deviationStartedAtRef.current = 0;
    const generation = navigationGenerationRef.current;
    const assignmentId = session.visit.assignmentId;
    setBusy(true);
    void planFieldRoute(session.position, toPlace(session.visit), 'auto', session.visit.assignmentId).then((nextRoute) => {
      if (nextRoute.source !== 'unavailable' && nextRoute.coordinates.length >= 2) {
        setSession((current) => {
          if (!current || current.status !== 'active' || current.visit.assignmentId !== assignmentId || navigationGenerationRef.current !== generation) return current;
          return { ...current, route: nextRoute, routeDistanceMetres: 0, updatedAt: new Date().toISOString() };
        });
        spokenRef.current.clear();
        if (navigationGenerationRef.current === generation) announce('Route updated.');
        if (navigationGenerationRef.current === generation) {
          void notifyRouteUpdated(assignmentId, session.visit.placeName).catch(() => undefined);
        }
      }
    }).catch(() => undefined).finally(() => {
      if (navigationGenerationRef.current === generation) setBusy(false);
    });
  }, [announce, busy, progress, session, setSession, stopWatch]);

  const value = useMemo<NavigationContextValue>(() => ({
    session, progress, busy, expandNonce, screenExpanded,
    setPreview, start, stop, clear,
    requestExpand: () => { setScreenExpanded(true); setExpandNonce((value) => value + 1); router.push('/(tabs)/field-visits'); },
    setScreenExpanded,
  }), [busy, clear, expandNonce, progress, screenExpanded, session, setPreview, start, stop]);

  return <VisitNavigationContext.Provider value={value}>{children}</VisitNavigationContext.Provider>;
}

export function useVisitNavigation() {
  const value = useContext(VisitNavigationContext);
  if (!value) throw new Error('useVisitNavigation must be used within VisitNavigationProvider.');
  return value;
}

export function VisitNavigationMiniCard() {
  const { session, progress, requestExpand, screenExpanded, setScreenExpanded } = useVisitNavigation();
  const pathname = usePathname();
  const { width, height } = useWindowDimensions();
  const [position, setPosition] = useState({ x: 10, y: 76, dx: 0, dy: 0 });
  const panResponder = useMemo(() => {
    return PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: () => true,
    onPanResponderGrant: () => setPosition((current) => ({ ...current, dx: 0, dy: 0 })),
    onPanResponderMove: (_event, gesture) => {
      setPosition((current) => ({
        dx: gesture.dx, dy: gesture.dy,
        x: clamp(current.x + gesture.dx - current.dx, 8, Math.max(8, width - FLOATING_CARD_WIDTH - 8)),
        y: clamp(current.y + gesture.dy - current.dy, 48, Math.max(48, height - FLOATING_CARD_HEIGHT - 16)),
      }));
    },
  });
  }, [height, width]);
  useEffect(() => {
    if (!pathname.includes('field-visits') && screenExpanded) setScreenExpanded(false);
  }, [pathname, screenExpanded, setScreenExpanded]);
  if (!session || session.status !== 'active' || screenExpanded || !pathname) return null;
  return <View pointerEvents="box-none" style={[styles.overlay, { left: position.x, top: position.y }]}>
    <Pressable onPress={requestExpand} style={({ pressed }) => [styles.card, pressed && styles.pressed]}>
      <View style={styles.icon}><Ionicons name={turnIcon(progress?.instruction || '')} size={27} color="#FFFFFF" /></View>
      <View style={styles.copy}><Text style={styles.instruction} numberOfLines={1}>{progress?.instruction || 'Continue on the route'}</Text><Text style={styles.meta}>{formatDistance(progress?.distanceToManeuver || 0)} to turn · {formatDistance(progress?.remainingDistance || 0)} left · {formatDuration(progress?.remainingDuration || 0)}</Text></View>
      <View style={styles.expand}><Ionicons name="expand" size={20} color="#1769D2" /><Text style={styles.expandText}>Open</Text></View>
    </Pressable>
    <View {...panResponder.panHandlers} style={styles.dragHandle} accessibilityLabel="Drag directions card">
      <Ionicons name="reorder-two" size={19} color="#64748B" />
    </View>
  </View>;
}

function toPlace(visit: FieldVisitAssignment) {
  return { placeId: visit.placeId, name: visit.placeName, address: visit.placeAddress, latitude: visit.latitude, longitude: visit.longitude, primaryType: null };
}
function turnIcon(instruction: string): keyof typeof Ionicons.glyphMap { const text = instruction.toLowerCase(); if (text.includes('left') || text.includes('u-turn')) return 'return-down-back'; if (text.includes('right')) return 'return-down-forward'; if (text.includes('roundabout')) return 'sync'; return 'arrow-up'; }
function clamp(value: number, minimum: number, maximum: number) { return Math.min(maximum, Math.max(minimum, value)); }

const FLOATING_CARD_WIDTH = 286;
const FLOATING_CARD_HEIGHT = 92;

const styles = StyleSheet.create({
  overlay: { position: 'absolute', width: FLOATING_CARD_WIDTH, zIndex: 1000, elevation: 1000 },
  card: { minHeight: FLOATING_CARD_HEIGHT, borderRadius: 20, paddingHorizontal: 12, paddingVertical: 14, paddingRight: 10, flexDirection: 'row', alignItems: 'center', gap: 10, backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: '#D5E0EE', elevation: 12, shadowColor: '#0F172A', shadowOpacity: .22, shadowRadius: 15, shadowOffset: { width: 0, height: 7 } },
  pressed: { opacity: .86 }, icon: { width: 48, height: 48, borderRadius: 15, alignItems: 'center', justifyContent: 'center', backgroundColor: '#1769D2' }, copy: { flex: 1, minWidth: 0 }, instruction: { color: '#14233C', fontSize: 13, fontWeight: '900' }, meta: { color: '#64748B', fontSize: 10, marginTop: 4 }, expand: { minWidth: 52, alignItems: 'center' }, expandText: { color: '#1769D2', fontSize: 10, fontWeight: '800', marginTop: 1 },
  dragHandle: { position: 'absolute', right: 12, top: -10, width: 38, height: 22, borderRadius: 11, alignItems: 'center', justifyContent: 'center', backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: '#D5E0EE', elevation: 14 },
});
