import { AppState } from "react-native";
import { useIsFocused } from "expo-router";
import { startVisiblePolling } from "./visible-polling";
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  FieldTrackingCalendar,
  FieldTrackingDaily,
  LiveConnectionState,
  LiveEmployee,
  RoutePoint,
} from '../types';
import { getFieldHealth } from '../api';
import { getApiToken } from '@/lib/storage';
import { getApiBaseUrlCandidates } from '@/lib/attendance-api';
import { toMumbaiDateKey } from '@/lib/ist-time';
import { deriveLiveTrackingStatus } from '../live-health';
import { createRequestGate } from './request-gate';
import { loadDailyHistory } from './history-loader';

const timezoneOffsetMinutes = 5 * 60 + 30;

function localDateKey(date = new Date()): string {
  return toMumbaiDateKey(date);
}

async function fetchJsonFast<T>(url: string, token: string, timeoutMs = 8_000): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const request = (async () => {
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${token}` },
      signal: controller.signal,
    });
    const body = await response.json().catch(() => null) as T | { message?: string } | null;
    if (!response.ok) throw Object.assign(new Error((body as { message?: string } | null)?.message || `tracking_${response.status}`), { code: (body as { code?: string } | null)?.code });
    return body as T;
  })();
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('Field history request timed out.'));
    }, timeoutMs);
  });
  try {
    return await Promise.race([request, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function mapEmployee(row: any): LiveEmployee {
  const name = String(row.employee_name || row.name || row.employee_id || 'Employee');
  const words = name.trim().split(/\s+/).filter(Boolean);
  const capturedAt = row.captured_at ? new Date(row.captured_at).toISOString() : new Date(0).toISOString();
  const heartbeatAt = row.heartbeat_at ? new Date(row.heartbeat_at).toISOString() : null;
  const receivedAt = row.received_at ? new Date(row.received_at).toISOString() : null;
  const deviceCapturedAt = row.device_captured_at ? new Date(row.device_captured_at).toISOString() : null;
  // A stationary employee may correctly produce no route geometry. Liveness is
  // therefore driven by the explicit engine heartbeat, with the last GPS point
  // retained only as a compatibility fallback for pre-heartbeat deployments.
  const sessionStatus: LiveEmployee['sessionStatus'] = row.session_status === 'active'
    ? 'active'
    : row.session_status === 'waiting' ? 'waiting' : 'completed';
  const attendanceActive = row.attendance_active === true
    || Number(row.attendance_active) === 1
    || String(row.attendance_type || '').toLowerCase() === 'checkin';
  const trackingActive = sessionStatus === 'active' && row.tracking_active !== 0 && String(row.tracking_active) !== '0';
  const status = deriveLiveTrackingStatus({
    attendanceActive,
    trackingActive,
    heartbeatAt,
    capturedAt,
    runtimeState: row.runtime_state || null,
    runtimeError: row.runtime_error || null,
  });
  return {
    employeeId: String(row.employee_id),
    companyId: String(row.company_id || ''),
    sessionId: String(row.session_id),
    name,
    initials: (words.length > 1 ? `${words[0]![0]}${words.at(-1)![0]}` : name.slice(0, 2)).toUpperCase(),
    roleLabel: String(row.role || 'Employee'),
    sequence: Number(row.sequence_no || 0),
    latitude: Number(row.latitude || 0),
    longitude: Number(row.longitude || 0),
    accuracy: row.accuracy == null ? null : Number(row.accuracy),
    speed: row.speed == null ? null : Number(row.speed),
    heading: row.heading == null ? null : Number(row.heading),
    battery: row.battery == null ? null : Number(row.battery),
    capturedAt,
    heartbeatAt,
    receivedAt,
    deviceCapturedAt,
    runtimeState: row.runtime_state || null,
    pendingPoints: Math.max(0, Number(row.pending_points || 0)),
    runtimeError: row.runtime_error || null,
    samplingProfile: row.sampling_profile || null,
    heartbeatGapSeconds: row.heartbeat_gap_seconds == null
      ? (heartbeatAt ? Math.max(0, Math.floor((Date.now() - Date.parse(heartbeatAt)) / 1000)) : null)
      : Math.max(0, Number(row.heartbeat_gap_seconds)),
    locationGapSeconds: row.location_gap_seconds == null
      ? (capturedAt ? Math.max(0, Math.floor((Date.now() - Date.parse(capturedAt)) / 1000)) : null)
      : Math.max(0, Number(row.location_gap_seconds)),
    recoveredGapSeconds: row.recovered_gap_seconds == null ? null : Math.max(0, Number(row.recovered_gap_seconds)),
    gapCount: Math.max(0, Number(row.gap_count || 0)),
    status,
    sessionStatus,
    attendanceActive,
    trackingActive,
    trackingEnabled: row.tracking_enabled !== false && Number(row.tracking_enabled) !== 0,
    offRoute: false,
  };
}

export function useLiveRoute(companyId?: string | null, allCompanies = false) {
  const isFocused = useIsFocused();
  const visibleRef = useRef(isFocused);
  useEffect(() => { visibleRef.current = isFocused; }, [isFocused]);
  const today = localDateKey();
  const [employee, setEmployee] = useState<LiveEmployee | null>(null);
  const [employees, setEmployees] = useState<LiveEmployee[]>([]);
  const [points, setPoints] = useState<RoutePoint[]>([]);
  const [attendanceEvents, setAttendanceEvents] = useState<FieldTrackingDaily['attendance']>([]);
  const [connectionState, setConnectionState] = useState<LiveConnectionState>('connecting');
  const [error, setError] = useState<string | null>(null);
  const [historyWarning, setHistoryWarning] = useState<string | null>(null);
  const [rosterError, setRosterError] = useState<string | null>(null);
  const [calendarError, setCalendarError] = useState<string | null>(null);
  const [calendarWarning, setCalendarWarning] = useState<string | null>(null);
  const [serverHealth, setServerHealth] = useState({ apiReachable: false, routerReachable: false, geocoderReachable: false });
  const [kpis, setKpis] = useState<FieldTrackingDaily['kpis'] | null>(null);
  const [kpiState, setKpiState] = useState<'idle' | 'loading' | 'ready' | 'unavailable'>('idle');
  const [selectedDate, setSelectedDateState] = useState(today);
  const [calendarMonth, setCalendarMonthState] = useState(today.slice(0, 7));
  const [calendarDays, setCalendarDays] = useState<FieldTrackingCalendar['days']>([]);
  const [calendarAvailability, setCalendarAvailability] = useState<FieldTrackingCalendar['availability']>();
  const [calendarState, setCalendarState] = useState<'loading' | 'ready' | 'unavailable'>('loading');
  const mountedRef = useRef(true);
  const employeeRef = useRef<LiveEmployee | null>(null);
  const employeesRef = useRef<LiveEmployee[]>([]);
  const selectedEmployeeKeyRef = useRef<string | null>(null);
  const selectedDateRef = useRef(today);
  const calendarMonthRef = useRef(today.slice(0, 7));
  const [requestGate] = useState(createRequestGate);
  const rosterCacheRef = useRef<{ key: string; fetchedAt: number; rows: any[] } | null>(null);
  const calendarCacheRef = useRef<{ key: string; fetchedAt: number; value: FieldTrackingCalendar } | null>(null);
  const dailyCacheRef = useRef<{ key: string; fetchedAt: number; value: FieldTrackingDaily } | null>(null);
  const healthFetchedAtRef = useRef(0);

  const refresh = useCallback(async function refreshCurrent(force = false) {
    if (!visibleRef.current || AppState.currentState !== "active") return;
    const ticket = requestGate.begin(force);
    if (!ticket) return;
    const isCurrent = () => mountedRef.current && requestGate.isCurrent(ticket);
    if (force || Date.now() - healthFetchedAtRef.current > 60_000) {
      healthFetchedAtRef.current = Date.now();
      void getFieldHealth().then((nextHealth) => {
        if (isCurrent()) setServerHealth(nextHealth);
      }).catch(() => undefined);
    }
    try {
      const token = await getApiToken();
      if (!token) throw new Error('admin_login_failed');
      const bases = await getApiBaseUrlCandidates();
      if (!bases.length) throw new Error('Backend is not configured.');
      const base = bases[0]!;
      const encodedCompanyId = companyId ? encodeURIComponent(companyId) : '';
      const companyQuery = allCompanies
        ? '?allCompanies=1'
        : encodedCompanyId ? `?companyId=${encodedCompanyId}` : '';
      const rosterKey = allCompanies ? 'all' : (companyId || 'current');
      const cachedRoster = rosterCacheRef.current;
      const rosterPromise = !force && cachedRoster?.key === rosterKey && Date.now() - cachedRoster.fetchedAt < 5 * 60_000
        ? Promise.resolve(cachedRoster.rows)
        : fetchJsonFast<{ items: any[] }>(`${base}/users${companyQuery}`, token, 12_000)
          .then((response) => {
            if (!Array.isArray(response?.items)) throw new Error('Assigned users response is invalid.');
            const rows = response.items;
            if (isCurrent()) {
              rosterCacheRef.current = { key: rosterKey, fetchedAt: Date.now(), rows };
              setRosterError(null);
            }
            return rows;
          }).catch((failure) => {
            const message = failure instanceof Error ? failure.message : 'Assigned users could not be loaded.';
            if (cachedRoster?.key !== rosterKey) throw new Error('Roster unavailable: ' + message);
            if (isCurrent()) setRosterError('Roster refresh failed. Showing previously loaded users. ' + message);
            return cachedRoster.rows;
          });
      const [directory, rosterRows] = await Promise.all([
        fetchJsonFast<{ employees: any[] }>(`${base}/field-tracking/employees${companyQuery}`, token),
        rosterPromise,
      ]);
      if (!isCurrent()) return;
      if (!Array.isArray(directory?.employees)) throw new Error('Tracking directory response is invalid.');
      const identityKey = (workspace: unknown, id: unknown) =>
        `${String(workspace || '').trim()}:${String(id || '').trim().toLowerCase().replace(/^dolibarr_/, '')}`;
      const combined = new Map<string, any>();
      for (const member of rosterRows) {
        const id = String(member.rowid || member.id || member.user_id || '').trim();
        const workspace = String(member.companyId || member.company_id || '').trim();
        if (!id || !workspace) continue;
        combined.set(identityKey(workspace, id), {
          employee_id: id,
          company_id: workspace,
          employee_name: member.name || `${member.firstname || ''} ${member.lastname || ''}`.trim() || member.login || id,
          role: member.role,
          session_id: `roster:${workspace}:${id}`,
          session_status: 'completed',
          attendance_active: 0,
          tracking_active: 0,
        });
      }
      for (const live of directory.employees || []) combined.set(identityKey(live.company_id, live.employee_id), live);
      const incomingEmployees = [...combined.values()].map(mapEmployee).sort((a, b) =>
        Number(b.attendanceActive) - Number(a.attendanceActive) || a.name.localeCompare(b.name));
      employeesRef.current = incomingEmployees;
      if (isCurrent()) setEmployees(incomingEmployees);
      if (!incomingEmployees.length) {
        employeeRef.current = null;
        selectedEmployeeKeyRef.current = null;
        if (isCurrent()) {
          setEmployee(null);
          setPoints([]);
          setHistoryWarning(null);
          setAttendanceEvents([]);
          setKpis(null);
          setCalendarDays([]);
          setCalendarAvailability(undefined);
          setCalendarError(null);
          setCalendarWarning(null);
          setKpiState('idle');
          setCalendarState('ready');
          setConnectionState('waiting');
          setError(null);
        }
        return;
      }
      const selected = (selectedEmployeeKeyRef.current
        ? incomingEmployees.find((item) => `${item.companyId}:${item.employeeId}` === selectedEmployeeKeyRef.current)
        : null)
        ?? incomingEmployees.find((item) => item.sessionStatus === 'active')
        ?? incomingEmployees[0]!;
      selectedEmployeeKeyRef.current = `${selected.companyId}:${selected.employeeId}`;
      const employeeChanged = employeeRef.current?.employeeId !== selected.employeeId
        || employeeRef.current?.companyId !== selected.companyId;
      employeeRef.current = selected;
      if (isCurrent()) {
        setEmployee(selected);
        if (employeeChanged) {
          setCalendarDays([]);
          setCalendarAvailability(undefined);
          setCalendarError(null);
          setCalendarWarning(null);
          setKpis(null);
          setPoints([]);
          setHistoryWarning(null);
          setAttendanceEvents([]);
          setKpiState('loading');
          setCalendarState('loading');
        }
      }
      const encodedEmployee = encodeURIComponent(selected.employeeId);
      const offset = encodeURIComponent(String(timezoneOffsetMinutes));
      const selectedCompanyId = encodeURIComponent(selected.companyId || companyId || '');
      const companyParam = selectedCompanyId ? `&companyId=${selectedCompanyId}` : '';
      const calendarUrl = `${base}/field-tracking/employees/${encodedEmployee}/calendar?month=${encodeURIComponent(calendarMonthRef.current)}&tzOffsetMinutes=${offset}${companyParam}&summary=availability`;
      const dailyUrl = `${base}/field-tracking/employees/${encodedEmployee}/daily?date=${encodeURIComponent(selectedDateRef.current)}&tzOffsetMinutes=${offset}${companyParam}`;
      const requestedMonth = calendarMonthRef.current;
      const requestedDate = selectedDateRef.current;
      const calendarKey = `${selected.companyId}:${selected.employeeId}:${requestedMonth}`;
      const dailyKey = `${selected.companyId}:${selected.employeeId}:${requestedDate}`;
      const cachedCalendar = calendarCacheRef.current;
      const cachedDaily = dailyCacheRef.current;
      const selectionIsCurrent = () => isCurrent()
        && selectedEmployeeKeyRef.current === selected.companyId + ':' + selected.employeeId
        && calendarMonthRef.current === requestedMonth && selectedDateRef.current === requestedDate;
      const calendarRequest = !force && cachedCalendar?.key === calendarKey && Date.now() - cachedCalendar.fetchedAt < 60_000
        ? Promise.resolve(cachedCalendar.value)
        : fetchJsonFast<FieldTrackingCalendar>(calendarUrl, token, 10_000);
      const dailyRequest = !force && requestedDate !== localDateKey() && cachedDaily?.key === dailyKey && Date.now() - cachedDaily.fetchedAt < 60_000
        ? Promise.resolve(cachedDaily.value)
        : loadDailyHistory(dailyUrl, token, fetchJsonFast, selectionIsCurrent, !force && cachedDaily?.key === dailyKey ? cachedDaily.value : undefined);
      // Publish each result independently: monthly work must never delay a usable day.
      // Keep the gate until both settle so polling cannot pile up duplicate requests.
      await Promise.allSettled([
        calendarRequest.then((calendar) => {
          if (!selectionIsCurrent()) return;
          // A cache hit must retain its original age, or polling could keep it fresh forever.
          if (calendar !== cachedCalendar?.value) calendarCacheRef.current = { key: calendarKey, fetchedAt: Date.now(), value: calendar };
          setCalendarDays(calendar.days);
          setCalendarAvailability(calendar.availability);
          setCalendarState('ready');
          setCalendarError(null);
          setCalendarWarning(calendar.coverage?.complete === false
            ? 'Partial calendar: monthly totals cover only the loaded points.' : null);
        }).catch((failure) => {
          if (!selectionIsCurrent()) return;
          setCalendarState('unavailable');
          setCalendarError(failure instanceof Error ? failure.message : 'Calendar could not be loaded.');
        }),
        dailyRequest.then((daily) => {
          if (!selectionIsCurrent()) return;
          if (daily !== cachedDaily?.value) dailyCacheRef.current = { key: dailyKey, fetchedAt: Date.now(), value: daily };
          setHistoryWarning(daily.coverage?.complete === false
            ? daily.coverage.reason === 'server_version'
              ? 'This server version cannot confirm route completeness. The backend needs updating before this day can be verified.'
              : 'Partial route: this day exceeds the point limit. Later points are omitted; distance, time and gap totals cover only the loaded portion.' : null);
          setPoints((current) => current.length === daily.points.length
            && current.every((point, index) => point.pointId === daily.points[index]?.pointId
              && point.routeEligible === daily.points[index]?.routeEligible)
            ? current : daily.points);
          setAttendanceEvents(daily.attendance || []);
          setKpis(daily.kpis);
          setKpiState('ready');
          setConnectionState('live');
          setError(null);
        }).catch((failure) => {
          if (!selectionIsCurrent()) return;
          setConnectionState('offline');
          setError(failure instanceof Error ? failure.message : 'Daily route could not be loaded.');
          setKpiState('unavailable');
        }),
      ]);
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : 'field_history_failed';
      if (isCurrent()) {
        setConnectionState('offline');
        setError(message);
        setKpiState((current) => current === 'loading' ? 'unavailable' : current);
        setCalendarState((current) => current === 'loading' ? 'unavailable' : current);
      }
    } finally {
      if (requestGate.finish(ticket) && mountedRef.current) {
        void refreshCurrent(true);
      }
    }
  }, [allCompanies, companyId, requestGate]);

  useEffect(() => {
    mountedRef.current = true;
    requestGate.invalidate();
    employeeRef.current = null;
    employeesRef.current = [];
    selectedEmployeeKeyRef.current = null;
    const initialRefresh = setTimeout(() => {
      setEmployees([]);
      setRosterError(null);
      setEmployee(null);
      setPoints([]);
      setHistoryWarning(null);
      setAttendanceEvents([]);
      setCalendarDays([]);
      setCalendarAvailability(undefined);
      setCalendarError(null);
      setCalendarWarning(null);
      setKpis(null);
      setConnectionState('connecting');
      void refresh();
    }, 0);
    const stopPolling = startVisiblePolling({
      active: () => visibleRef.current && AppState.currentState === "active",
      refresh: () => { void refresh(); },
      interval: (callback, ms) => setInterval(callback, ms),
      clear: (timer) => clearInterval(timer as ReturnType<typeof setInterval>),
      subscribe: (callback) => {
        const subscription = AppState.addEventListener("change", callback);
        return () => subscription.remove();
      },
    }, 15_000);
    return () => {
      mountedRef.current = false;
      requestGate.invalidate();
      clearTimeout(initialRefresh);
      stopPolling();
    };
  }, [refresh, requestGate]);

  useEffect(() => {
    if (!isFocused) { requestGate.invalidate(); return; }
    const timer = setTimeout(() => { void refresh(); }, 0);
    return () => clearTimeout(timer);
  }, [isFocused, refresh, requestGate]);

  const selectEmployee = useCallback((employeeId: string, selectedCompanyId?: string) => {
    const selected = employeesRef.current.find((item) => item.employeeId === employeeId
      && (!selectedCompanyId || item.companyId === selectedCompanyId));
    if (!selected) return;
    requestGate.invalidate();
    selectedEmployeeKeyRef.current = `${selected.companyId}:${selected.employeeId}`;
    employeeRef.current = selected;
    const nextToday = localDateKey();
    selectedDateRef.current = nextToday;
    calendarMonthRef.current = nextToday.slice(0, 7);
    if (mountedRef.current) {
      setEmployee(selected);
      setCalendarDays([]);
      setCalendarAvailability(undefined);
      setCalendarError(null);
      setCalendarWarning(null);
      setError(null);
      setSelectedDateState(nextToday);
      setCalendarMonthState(nextToday.slice(0, 7));
      setPoints([]);
      setHistoryWarning(null);
      setAttendanceEvents([]);
      setKpis(null);
      setKpiState('loading');
      setCalendarState('loading');
      setConnectionState('recovering');
    }
    void refresh();
  }, [refresh, requestGate]);

  const selectDate = useCallback((date: string) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date === selectedDateRef.current) return;
    requestGate.invalidate();
    selectedDateRef.current = date;
    if (date.slice(0, 7) !== calendarMonthRef.current) {
      calendarMonthRef.current = date.slice(0, 7);
      setCalendarMonthState(date.slice(0, 7));
      setCalendarDays([]);
      setCalendarAvailability(undefined);
      setCalendarError(null);
      setCalendarWarning(null);
      setCalendarState('loading');
    }
    setSelectedDateState(date);
    setError(null);
    setPoints([]);
    setHistoryWarning(null);
    setAttendanceEvents([]);
    setKpis(null);
    setKpiState('loading');
    setConnectionState('recovering');
    void refresh();
  }, [refresh, requestGate]);

  const selectMonth = useCallback((month: string) => {
    if (!/^\d{4}-\d{2}$/.test(month) || month === calendarMonthRef.current) return;
    requestGate.invalidate();
    calendarMonthRef.current = month;
    const nextDate = month === localDateKey().slice(0, 7) ? localDateKey() : `${month}-01`;
    selectedDateRef.current = nextDate;
    setCalendarMonthState(month);
    setError(null);
    setSelectedDateState(nextDate);
    setCalendarDays([]);
    setCalendarAvailability(undefined);
    setCalendarError(null);
    setCalendarWarning(null);
    setPoints([]);
    setHistoryWarning(null);
    setAttendanceEvents([]);
    setKpis(null);
    setCalendarState('loading');
    setKpiState('loading');
    setConnectionState('recovering');
    void refresh();
  }, [refresh, requestGate]);

  // Today remains the live/last-known view while attendance is open. A delayed
  // GPS feed must be shown as delayed/offline, not mislabeled as route history.
  const viewingLive = selectedDate === today && Boolean(employee?.attendanceActive);
  const latest = [...points].reverse().find((point) => point.routeEligible || point.rejectionReason === 'stationary_noise') ?? null;
  return {
    employee,
    employees,
    points,
    attendanceEvents,
    latest,
    connectionState,
    error,
    serverHealth,
    historyWarning,
    calendarError,
    rosterError,
    calendarWarning,
    kpis,
    kpiState,
    refresh,
    selectEmployee,
    selectedDate,
    selectDate,
    calendarMonth,
    selectMonth,
    calendarDays,
    calendarAvailability,
    calendarState,
    viewingLive,
  };
}
