import { withVisitAssignment, VisitAssignmentScopeError } from '../services/visit-assignment';
import { readHistoryPage, HistoryPageError } from "../services/history-pagination";
import { registerTrackingDiagnosticRoutes } from './tracking-diagnostics.routes';
import { normalizeTimezoneOffset, localDateKey, localDateBounds, monthDateBounds, mapDailyActivity, asDateMillis, asIsoDate, mapKpiPoint, isValidKpiPoint, isHistoricalRoutePoint, haversineMetres, summarizeTrackingDay, evaluateSignificantMovement } from "@/lib/field-tracking/history-metrics";
import { diagnoseTrackingGaps } from '@/lib/field-tracking/gap-diagnostics';
import { recoverAccountIdentity, loadIdentityEvidence, IdentityRecoveryError } from "../services/identity-recovery";
import { AccountDisabledError } from '../services/account-controls';
import { projectLiveDirectory } from "../services/live-directory-identity";
import { attendanceConnection, getAttendanceIdentity, withAttendanceLock } from '../services/attendance-lock';
import { groupHistoryByDate, limitHistoryRows } from "../services/history-completeness";
import type { Express, Request } from 'express';
import type { Pool } from 'mysql2/promise';
import { randomUUID } from 'crypto';
import { z } from 'zod';
import type { AppNotification, AttendanceRecord } from '@/lib/types';
import { toMumbaiDateKey } from '@/lib/ist-time';
import { simplifyDisplayRoute } from '@/lib/field-tracking/route-display';
import {
  computeRoute,
  getConfiguredRouteSource,
  getGeospatialProvider,
  isGeocoderConfigured,
  isRouterConfigured,
  matchTrace,
  searchPlaces,
} from '@/server/services/field-geospatial';
import { sendPushToCompanySupervisors, sendPushToUsers } from '@/server/services/push-notifications';
import { isTrackingEnabled, listTrackingPolicies } from '@/server/services/tracking-policy';
import {
  VISIT_GEOFENCE_RADIUS_METRES,
  VISIT_MAX_ACCURACY_METRES,
  VISIT_MIN_EVIDENCE_SAMPLES,
  VISIT_MIN_SAMPLE_WINDOW_MS,
  evaluateVisitSchedulePolicy,
  isVisitEvidenceFresh,
  type VisitLocationEvidence,
} from '@/lib/field-tracking/visit-policy';

export { summarizeTrackingDay, evaluateSignificantMovement } from "@/lib/field-tracking/history-metrics";

type Deps = {
  requireAuth: (req: any, res: any, next: any) => void;
  getMySqlPool: () => Promise<Pool>;
  isMySqlStateEnabled: () => boolean;
  resolveRequestCompanyId: (req: Request) => Promise<string | null>;
  getRequestUser: (req: Request) => { companyId?: string | null; companyIds?: string[] | null } | null;
  findActiveAttendance: (userId: string) => Promise<AttendanceRecord | null>;
  withAttendanceLock?: typeof withAttendanceLock;
  insertNotificationInMySql?: (notification: AppNotification) => Promise<void>;
};

async function notifyCompanySupervisors(
  pool: Pool,
  deps: Deps,
  input: {
    companyId: string;
    employeeId: string;
    employeeName: string;
    title: string;
    body: string;
    kind: string;
    data?: Record<string, string | number | boolean | null>;
  },
): Promise<void> {
  if (deps.insertNotificationInMySql) {
    await deps.insertNotificationInMySql({
      id: randomUUID(),
      companyId: input.companyId,
      title: input.title,
      body: input.body,
      kind: 'alert',
      audience: 'admin',
      createdById: input.employeeId,
      createdByName: input.employeeName,
      createdAt: new Date().toISOString(),
      readByIds: [],
      audienceUserIds: [],
    }).catch((error) => console.warn('[field-tracking] supervisor inbox alert failed', error));
  }
  await sendPushToCompanySupervisors(pool, {
    companyId: input.companyId,
    payload: {
      title: input.title,
      body: input.body,
      data: { screen: 'field-tracking', kind: input.kind, employeeId: input.employeeId, ...(input.data || {}) },
    },
  }).catch((error) => console.warn('[field-tracking] supervisor push failed', error));
}

const pointSchema = z.object({
  pointId: z.string().uuid(),
  sessionId: z.string().uuid(),
  sequence: z.number().int().positive(),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  accuracy: z.number().min(0).max(10_000).nullable(),
  speed: z.number().min(-1).max(300).nullable(),
  heading: z.number().min(-1).max(360).nullable(),
  battery: z.number().int().min(0).max(100).nullable(),
  mocked: z.boolean(),
  capturedAt: z.string().datetime(),
  syncedAt: z.string().datetime().nullable().optional(),
  routeEligible: z.boolean(),
  rejectionReason: z.string().max(64).nullable(),
});

export function trackingEmployeeIdMatches(expected: string, actual: string): boolean {
  const normalize = (id: string) => id.trim().replace(/^dolibarr_(?=\d+$)/i, '');
  return Boolean(expected.trim() && actual.trim()) && normalize(expected) === normalize(actual);
}

const batchSchema = z.object({
  sessionId: z.string().uuid(),
  // Optional for older APKs; new clients bind offline evidence to its owner.
  employeeId: z.string().trim().min(1).max(128).optional(),
  companyId: z.string().trim().min(1).max(64),
  recoverHistoricalIdentity: z.boolean().optional(),
  sessionStartedAt: z.string().datetime(),
  points: z.array(pointSchema).min(1).max(100),
}).superRefine((value, context) => {
  value.points.forEach((point, index) => {
    if (point.sessionId !== value.sessionId) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['points', index, 'sessionId'],
        message: 'Point session does not match its batch.',
      });
    }
  });
});

const heartbeatSchema = z.object({
  sessionId: z.string().uuid(),
  companyId: z.string().trim().min(1).max(64),
  runtimeState: z.enum([
    'starting',
    'tracking',
    'stationary',
    'offline_buffering',
    'gps_degraded',
    'permission_blocked',
    'sync_blocked',
    'stopping',
  ]),
  pendingPoints: z.number().int().min(0).max(1_000_000),
  lastCapturedAt: z.string().datetime().nullable(),
  accuracy: z.number().min(0).max(10_000).nullable(),
  lastError: z.string().trim().max(255).nullable(),
  samplingProfile: z.enum(['navigation', 'moving', 'stationary', 'degraded']),
});

const coordinateSchema = z.object({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
});

const routeSchema = z.object({
  origin: coordinateSchema,
  destination: coordinateSchema.extend({
    placeId: z.string().max(256).optional(),
    name: z.string().min(1).max(200),
    address: z.string().max(500).optional().default(''),
  }),
  travelMode: z.enum(['auto', 'pedestrian', 'bicycle']).default('auto'),
  assignmentId: z.string().uuid().optional(),
});

const visitLocationEvidenceSchema = coordinateSchema.extend({
  accuracy: z.number().positive().max(VISIT_MAX_ACCURACY_METRES),
  capturedAt: z.string().datetime(),
  mocked: z.boolean().optional().default(false),
});

const visitEvidenceSchema = z.object({
  activeAttendanceId: z.string().min(1).max(128).optional(),
  samples: z.array(visitLocationEvidenceSchema).min(VISIT_MIN_EVIDENCE_SAMPLES).max(5),
});

const scheduledDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
  const parsed = new Date(`${value}T00:00:00+05:30`);
  return Number.isFinite(parsed.getTime()) && toMumbaiDateKey(parsed) === value;
}, 'Choose a valid visit date.');

const scheduledTimeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Choose a valid 24-hour visit time.');

const assignmentSchema = z.object({
  employeeId: z.string().trim().min(1).max(64),
  companyId: z.string().trim().min(1).max(64).optional(),
  place: coordinateSchema.extend({
    placeId: z.string().trim().min(1).max(256),
    name: z.string().trim().min(1).max(200),
    address: z.string().trim().max(500).default(''),
  }),
  scheduledDate: scheduledDateSchema,
  scheduledTime: scheduledTimeSchema,
  notes: z.string().trim().max(500).optional().default(''),
});

let tablePromise: Promise<void> | null = null;
let healthCache: { checkedAt: number; routerReachable: boolean; geocoderReachable: boolean } | null = null;

export function registerFieldTrackingRoutes(app: Express, deps: Deps) {
  const requireStore = async (req: Request, res: any, next: any) => {
    if (!deps.isMySqlStateEnabled()) {
      res.status(503).json({ message: 'Field tracking storage is not configured.' });
      return;
    }
    try {
      await ensureTables(await deps.getMySqlPool());
      next();
    } catch (error) {
      console.error('[field-tracking] schema setup failed', error);
      res.status(503).json({ message: 'Field tracking storage is unavailable.' });
    }
  };

  registerTrackingDiagnosticRoutes(app,{requireAuth:deps.requireAuth,requireStore,getMySqlPool:deps.getMySqlPool,
    resolveWorkspace:(req,companyId)=>resolveAuthorizedCompanyId(req,companyId,deps)});

  app.get('/api/field-tracking/health', deps.requireAuth, async (_req, res) => {
    if (healthCache && Date.now() - healthCache.checkedAt < 20_000) {
      res.json({ apiReachable: true, provider: getGeospatialProvider(), routerReachable: healthCache.routerReachable, geocoderReachable: healthCache.geocoderReachable });
      return;
    }
    // Hosted Stadia readiness is configuration-based. The mobile app polls this
    // endpoint frequently, so health checks must not consume geocoding credits.
    const hosted = getGeospatialProvider() === 'stadia';
    const [routerReachable, geocoderReachable] = hosted
      ? [isRouterConfigured(), isGeocoderConfigured()]
      : await Promise.all([
          probe(process.env.VALHALLA_URL || process.env.ROUTER_BASE_URL || '', '/status'),
          // Some Nominatim images expose /status inconsistently while their actual
          // search API is healthy. Probe the same lightweight endpoint the app uses.
          probe(process.env.NOMINATIM_URL || process.env.GEOCODER_BASE_URL || '', '/search?q=Ahmedabad&format=jsonv2&limit=1'),
        ]);
    healthCache = { checkedAt: Date.now(), routerReachable, geocoderReachable };
    res.json({ apiReachable: true, provider: getGeospatialProvider(), routerReachable, geocoderReachable });
  });

  app.get('/api/field-tracking/places/search', deps.requireAuth, async (req, res) => {
    const query = String(req.query.q || '').trim();
    if (query.length < 3 || query.length > 120) {
      res.status(400).json({ message: 'Enter at least 3 characters to search.' });
      return;
    }
    const latitude = Number(req.query.lat);
    const longitude = Number(req.query.lon);
    const bias = Number.isFinite(latitude) && Number.isFinite(longitude)
      ? { latitude, longitude }
      : undefined;
    try {
      res.json({ places: await searchPlaces(query, bias) });
    } catch (error) {
      res.status(503).json({ message: messageOf(error) });
    }
  });

  app.post('/api/field-tracking/route', deps.requireAuth, requireStore, async (req, res) => {
    const parsed = routeSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ message: 'Invalid route request.' });
      return;
    }
    try {
      let destination = parsed.data.destination;
      if (['employee', 'salesperson'].includes(req.auth?.role || '')) {
        const employeeId = String(req.auth?.sub || '').trim();
        const active = await requireActiveAttendance(employeeId, res, deps);
        if (!active) return;
        if (!parsed.data.assignmentId) {
          res.status(400).json({ code: 'ASSIGNMENT_REQUIRED', message: 'Choose an assigned visit before starting directions.' });
          return;
        }
        const pool = await deps.getMySqlPool();
        const identity = await requireIdentity(pool, employeeId, res);
        if (!identity) return;
        const aliases = identity.aliases;
        const owners = aliases.map(() => '?').join(',');
        const [rows] = await pool.execute<any[]>(
          `SELECT id, company_id, place_id, place_name, place_address, latitude, longitude,
                  scheduled_date, scheduled_time
           FROM lff_place_assignments
           WHERE id=? AND employee_id IN (${owners}) AND status='pending' LIMIT 1`,
          [parsed.data.assignmentId, ...aliases],
        );
        const assignment = rows[0];
        if (!assignment) {
          res.status(404).json({ code: 'VISIT_NOT_AVAILABLE', message: 'This visit is no longer pending for your account.' });
          return;
        }
        if (active.companyId && String(assignment.company_id) !== active.companyId) {
          res.status(403).json({ code: 'CHECK_IN_WORKSPACE_MISMATCH', message: 'Check in to the visit workspace before starting directions.' });
          return;
        }
        if (toSqlDateKey(assignment.scheduled_date) > toMumbaiDateKey(new Date())) {
          res.status(409).json({ code: 'VISIT_NOT_SCHEDULED_TODAY', message: 'Directions become available on the assigned visit date.' });
          return;
        }
        const schedulePolicy = evaluateVisitSchedulePolicy(
          req.auth?.role,
          toSqlDateKey(assignment.scheduled_date),
          toSqlTime(assignment.scheduled_time),
        );
        if (!schedulePolicy.directionsAllowed) {
          res.status(409).json({
            code: 'VISIT_DIRECTIONS_NOT_OPEN',
            message: `Directions open ${formatIstDateTime(schedulePolicy.directionsAvailableAt)}.`,
            directionsAvailableAt: schedulePolicy.directionsAvailableAt,
          });
          return;
        }
        if (toSqlDateKey(assignment.scheduled_date) < toMumbaiDateKey(new Date())) {
          // Starting directions is the employee's explicit, authenticated
          // activation of overdue work for today's checked-in shift. Preserve
          // scheduled_date for audit; execution_date drives today's attendance
          // protection and reporting.
          await pool.execute(
            `UPDATE lff_place_assignments SET execution_date=?, updated_at=NOW(3)
             WHERE id=? AND employee_id IN (${owners}) AND status='pending'`,
            [toMumbaiDateKey(new Date()), parsed.data.assignmentId, ...aliases],
          );
        }
        destination = {
          placeId: String(assignment.place_id),
          name: String(assignment.place_name),
          address: String(assignment.place_address || ''),
          latitude: Number(assignment.latitude),
          longitude: Number(assignment.longitude),
        };
      }
      const plan = await computeRoute(parsed.data.origin, destination, parsed.data.travelMode);
      if (plan.source === 'unavailable' || plan.coordinates.length < 2) {
        res.status(422).json({ message: 'No route was found inside the installed map region.' });
        return;
      }
      res.json({
        source: plan.source,
        distanceMetres: plan.distanceMetres,
        durationSeconds: plan.durationSeconds,
        coordinates: plan.coordinates,
        maneuvers: plan.maneuvers,
      });
    } catch (error) {
      const message = messageOf(error);
      res.status(/not_configured|unavailable/.test(message) ? 503 : 502).json({ message });
    }
  });

  // A visit is deliberately stored separately from the live GPS session. This
  // lets an admin assign work before the employee checks in, and preserves the
  // visit queue across app restarts and devices.
  app.get('/api/field-tracking/assignments', deps.requireAuth, requireStore, async (req, res) => {
    const employeeId = String(req.auth?.sub || '').trim();
    if (!employeeId) {
      res.status(403).json({ message: 'Workspace access is required for visit assignments.' });
      return;
    }
    const supervisor = ['admin', 'hr', 'manager'].includes(req.auth?.role || '');
    const wantsAllCompanies = req.auth?.role === 'admin'
      && (req.query.allCompanies === '1' || req.query.allCompanies === 'true');
    const requestedCompanyId = String(req.query.companyId || '').trim();
    const requestedScope = requestedCompanyId
      ? await resolveAuthorizedCompanyId(req, requestedCompanyId, deps)
      : await deps.resolveRequestCompanyId(req);
    if (!wantsAllCompanies && !requestedScope) {
      res.status(403).json({ message: 'Workspace access is required for visit assignments.' });
      return;
    }
    const pool = await deps.getMySqlPool();
    const identity = supervisor ? null : await requireIdentity(pool, employeeId, res);
    if (!supervisor && !identity) return;
    const aliases = identity?.aliases || [];
    const scopeSql = wantsAllCompanies
      ? ''
      : `WHERE company_id=? ${supervisor ? '' : `AND employee_id IN (${aliases.map(() => '?').join(',')})`}`;
    const scopeParams = wantsAllCompanies
      ? []
      : supervisor ? [requestedScope] : [requestedScope, ...aliases];
    const [rows] = await pool.execute<any[]>(
      `SELECT id, company_id, employee_id, assigned_by, place_id, place_name, place_address,
              latitude, longitude, queue_order, scheduled_date, scheduled_time, execution_date, notes, status, created_at, arrived_at, started_at, completed_at,
              arrival_latitude, arrival_longitude, arrival_accuracy,
              completion_latitude, completion_longitude, completion_accuracy
       FROM lff_place_assignments
       ${scopeSql}
       ORDER BY scheduled_date ASC, scheduled_time ASC,
                CASE status WHEN 'in_progress' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END,
                employee_id, queue_order, created_at DESC
       LIMIT 2000`,
      scopeParams,
    );
    res.json({ assignments: rows.map(mapAssignment) });
  });

  app.post('/api/field-tracking/assignments', deps.requireAuth, requireStore, async (req, res) => {
    if (!['admin', 'hr', 'manager'].includes(req.auth?.role || '')) {
      res.status(403).json({ message: 'Supervisor access is required to assign a visit.' });
      return;
    }
    const parsed = assignmentSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ message: 'Invalid visit assignment.', issues: parsed.error.issues });
      return;
    }
    const companyId = parsed.data.companyId
      ? await resolveAuthorizedCompanyId(req, parsed.data.companyId, deps)
      : await deps.resolveRequestCompanyId(req);
    if (!companyId) {
      res.status(403).json({ message: 'Select an authorised workspace first.' });
      return;
    }
    const today = toMumbaiDateKey(new Date());
    if (parsed.data.scheduledDate < today) {
      res.status(400).json({ message: 'A field visit cannot be assigned in the past.' });
      return;
    }
    const pool = await deps.getMySqlPool();
    const id = randomUUID();
    let employeeId: string, queueOrder: number;
    try {
      const created = await withVisitAssignment(pool, parsed.data.employeeId, companyId, parsed.data.scheduledDate, async (conn, identity, queueOrder) => {
        const employeeId = identity.canonicalId;
        await conn.execute(
          `INSERT INTO lff_place_assignments
            (id, company_id, employee_id, assigned_by, place_id, place_name, place_address,
             latitude, longitude, queue_order, scheduled_date, scheduled_time, notes, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NOW(3), NOW(3))`,
          [
            id, companyId, employeeId, String(req.auth?.sub || ''),
            parsed.data.place.placeId, parsed.data.place.name, parsed.data.place.address,
            parsed.data.place.latitude, parsed.data.place.longitude, queueOrder,
            parsed.data.scheduledDate, `${parsed.data.scheduledTime}:00`, parsed.data.notes || null,
          ],
        );
        return { employeeId, queueOrder };
      });
      employeeId = created.employeeId; queueOrder = created.queueOrder;
    } catch (error) {
      const status = error instanceof VisitAssignmentScopeError || error instanceof AccountDisabledError ? 403 : error instanceof IdentityRecoveryError ? 409 : 503;
      res.status(status).json({ code: status === 403 ? 'ASSIGNMENT_WORKSPACE_FORBIDDEN' : 'ASSIGNMENT_RETRY', message: status === 403 ? 'Employee is inactive or no longer assigned to this workspace. Reload the roster.' : 'Visit assignment could not be confirmed. Reload visits before retrying.' });
      return;
    }
    const alertTitle = 'New field visit assigned';
    const alertBody = `${parsed.data.place.name} on ${parsed.data.scheduledDate} at ${parsed.data.scheduledTime}`;
    if (deps.insertNotificationInMySql) {
      await deps.insertNotificationInMySql({
        id: randomUUID(),
        companyId,
        title: alertTitle,
        body: alertBody,
        kind: 'alert',
        audience: 'employee',
        audienceUserIds: [employeeId],
        createdById: String(req.auth?.sub || ''),
        createdByName: 'FieldForce supervisor',
        createdAt: new Date().toISOString(),
        readByIds: [],
      }).catch((error) => console.warn('[field-tracking] assignment inbox alert failed', error));
    }
    res.status(201).json({
      assignment: {
        assignmentId: id, companyId, employeeId,
        assignedBy: String(req.auth?.sub || ''), placeId: parsed.data.place.placeId,
        placeName: parsed.data.place.name, placeAddress: parsed.data.place.address,
        latitude: parsed.data.place.latitude, longitude: parsed.data.place.longitude,
        queueOrder, scheduledDate: parsed.data.scheduledDate, scheduledTime: parsed.data.scheduledTime,
        executionDate: null,
        notes: parsed.data.notes || '', status: 'pending',
        createdAt: new Date().toISOString(), arrivedAt: null, startedAt: null, completedAt: null,
        arrivalLocation: null, completionLocation: null,
      },
    });
    // Delivery is best effort after the assignment is durable. A temporary
    // push-provider outage must never roll back or duplicate the field visit.
    void sendPushToUsers(pool, {
      userIds: [employeeId],
      companyId,
      payload: {
        title: alertTitle,
        body: alertBody,
        data: { screen: 'field-visits', kind: 'visit_assigned', assignmentId: id },
      },
    }).catch((error) => console.warn('[field-tracking] assignment push failed', error));
  });

  app.get('/api/field-tracking/check-in-eligibility', deps.requireAuth, requireStore, async (req, res) => {
    const scheduledDate = toMumbaiDateKey(new Date());
    const companyId = await deps.resolveRequestCompanyId(req);
    const employeeId = String(req.auth?.sub || '').trim();
    if (!companyId || !employeeId || !['employee', 'salesperson'].includes(req.auth?.role || '')) {
      res.json({ remoteCheckInAllowed: false, visitCount: 0, scheduledDate, reason: 'not_eligible', remoteCheckInOpensAt: null, remoteCheckInExpiresAt: null });
      return;
    }
    const eligibility = await getFieldVisitRemoteCheckInEligibility(
      await deps.getMySqlPool(),
      employeeId,
      scheduledDate,
      companyId,
      req.auth?.role || 'employee',
    );
    res.json({ ...eligibility, scheduledDate });
  });

  app.delete('/api/field-tracking/assignments/:assignmentId', deps.requireAuth, requireStore, async (req, res) => {
    if (!['admin', 'hr', 'manager'].includes(req.auth?.role || '')) {
      res.status(403).json({ message: 'Supervisor access is required to delete an assigned visit.' });
      return;
    }
    const assignmentId = String(req.params.assignmentId || '').trim();
    if (!assignmentId) {
      res.status(400).json({ message: 'A valid visit assignment is required.' });
      return;
    }
    const pool = await deps.getMySqlPool();
    const [rows] = await pool.execute<any[]>(
      `SELECT id, company_id, employee_id, place_name, scheduled_date, scheduled_time, status
       FROM lff_place_assignments
       WHERE id=? LIMIT 1`,
      [assignmentId],
    );
    const assignment = rows[0];
    const companyId = assignment
      ? await resolveAuthorizedCompanyId(req, String(assignment.company_id || ''), deps)
      : null;
    if (!assignment || !['pending', 'in_progress'].includes(String(assignment.status))) {
      res.status(404).json({ message: 'This active assigned visit was not found or can no longer be deleted.' });
      return;
    }
    if (!companyId) {
      res.status(403).json({ message: 'You do not have access to this visit workspace.' });
      return;
    }
    const [result] = await pool.execute<any>(
      `UPDATE lff_place_assignments
       SET status='cancelled', updated_at=NOW(3)
       WHERE id=? AND company_id=? AND status IN ('pending','in_progress')`,
      [assignmentId, companyId],
    );
    if (!result.affectedRows) {
      res.status(409).json({ message: 'The visit changed while it was being deleted. Refresh and try again.' });
      return;
    }
    const employeeId = String(assignment.employee_id || '');
    const alertTitle = 'Field visit cancelled';
    const alertBody = `${String(assignment.place_name || 'Assigned visit')} has been removed from your visit queue.`;
    if (deps.insertNotificationInMySql && employeeId) {
      await deps.insertNotificationInMySql({
        id: randomUUID(),
        companyId,
        title: alertTitle,
        body: alertBody,
        kind: 'alert',
        audience: 'employee',
        audienceUserIds: [employeeId],
        createdById: String(req.auth?.sub || ''),
        createdByName: 'FieldForce supervisor',
        createdAt: new Date().toISOString(),
        readByIds: [],
      }).catch((error) => console.warn('[field-tracking] cancellation inbox alert failed', error));
    }
    res.json({ ok: true, assignmentId, status: 'cancelled' });
    if (employeeId) {
      void sendPushToUsers(pool, {
        userIds: [employeeId],
        companyId,
        payload: {
          title: alertTitle,
          body: alertBody,
          data: { screen: 'field-visits', kind: 'visit_cancelled', assignmentId },
        },
      }).catch((error) => console.warn('[field-tracking] cancellation push failed', error));
    }
  });

  // Share the canonical attendance lock with checkout, cutoff and Save Access.
  // The current shift and identity are resolved only after that lock is acquired.
  const lockedVisit = (work: (req: any, res: any) => Promise<void>) => async (req: any, res: any) => {
    if (!req.auth?.sub) { res.status(401).json({ message: 'Sign in again.' }); return; }
    try { await (deps.withAttendanceLock || withAttendanceLock)(req.auth.sub, () => work(req, res)); }
    catch (error) {
      if (res.headersSent) return;
      const status = error instanceof AccountDisabledError ? 403 : error instanceof IdentityRecoveryError ? 409 : 503;
      res.status(status).json({ message: 'Visit access or attendance changed. Reload and retry.' });
    }
  };

  app.post('/api/field-tracking/assignments/:assignmentId/arrive', deps.requireAuth, requireStore, lockedVisit(async (req, res) => {
    const assignmentId = String(req.params.assignmentId || '').trim();
    const parsed = visitEvidenceSchema.safeParse(req.body || {});
    if (!assignmentId || !parsed.success) {
      res.status(400).json({ message: 'Fresh, precise GPS evidence is required to confirm arrival.' });
      return;
    }
    const employeeId = String(req.auth?.sub || '').trim();
    const active = await requireActiveAttendance(employeeId, res, deps, parsed.data.activeAttendanceId);
    if (!active) return;
    const pool = await deps.getMySqlPool();
    const identity = await requireIdentity(pool, employeeId, res);
    if (!identity) return;
    const aliases = identity.aliases;
    const owners = aliases.map(() => '?').join(',');
    const [rows] = await pool.execute<any[]>(
      `SELECT * FROM lff_place_assignments WHERE id=? AND employee_id IN (${owners}) AND status='pending' LIMIT 1`,
      [assignmentId, ...aliases],
    );
    const assignment = rows[0];
    if (!assignment) {
      res.status(404).json({ message: 'This pending visit was not found for your account.' });
      return;
    }
    if (active.companyId && String(assignment.company_id) !== active.companyId) {
      res.status(403).json({ code: 'CHECK_IN_WORKSPACE_MISMATCH', message: 'This visit does not belong to your active check-in workspace.' });
      return;
    }
    const policy = evaluateVisitSchedulePolicy(req.auth?.role, toSqlDateKey(assignment.scheduled_date), toSqlTime(assignment.scheduled_time));
    if (!policy.directionsAllowed) {
      res.status(409).json({ code: 'VISIT_ARRIVAL_NOT_OPEN', message: `Arrival can be confirmed after ${formatIstDateTime(policy.directionsAvailableAt)}.` });
      return;
    }
    const evidence = validateVisitEvidence(parsed.data.samples, assignment);
    if (!evidence.ok) {
      res.status(409).json({ code: evidence.code, message: evidence.message, distanceMetres: evidence.distanceMetres, radiusMetres: VISIT_GEOFENCE_RADIUS_METRES });
      return;
    }
    const firstVerifiedArrival = !assignment.arrived_at;
    const [arrivalUpdate] = await pool.execute<any>(
      `UPDATE lff_place_assignments
       SET arrived_at=COALESCE(arrived_at, NOW(3)),
           execution_date=CASE WHEN scheduled_date<? THEN ? ELSE execution_date END,
           arrival_latitude=?, arrival_longitude=?, arrival_accuracy=?, updated_at=NOW(3)
       WHERE id=? AND employee_id IN (${owners}) AND status='pending'`,
      [toMumbaiDateKey(new Date()), toMumbaiDateKey(new Date()), evidence.sample.latitude, evidence.sample.longitude, evidence.sample.accuracy, assignmentId, ...aliases],
    );
    if (!arrivalUpdate.affectedRows) { res.status(409).json({ message: 'The visit changed. Reload before confirming arrival.' }); return; }
    const [updatedRows] = await pool.execute<any[]>(
      `SELECT * FROM lff_place_assignments WHERE id=? AND employee_id IN (${owners}) LIMIT 1`,
      [assignmentId, ...aliases],
    );
    res.json({ assignment: mapAssignment(updatedRows[0]), arrival: { distanceMetres: evidence.distanceMetres, radiusMetres: VISIT_GEOFENCE_RADIUS_METRES } });
    if (firstVerifiedArrival) {
      void notifyCompanySupervisors(pool, deps, {
        companyId: String(assignment.company_id),
        employeeId,
        employeeName: active.userName || employeeId,
        title: 'Field visit arrival verified',
        body: `${active.userName || employeeId} reached ${String(assignment.place_name || 'the assigned visit')}.`,
        kind: 'visit_arrived',
        data: { assignmentId },
      });
    }
  }));

  app.post('/api/field-tracking/assignments/:assignmentId/start', deps.requireAuth, requireStore, lockedVisit(async (req, res) => {
    const assignmentId = String(req.params.assignmentId || '').trim();
    const parsed = visitEvidenceSchema.safeParse(req.body);
    if (!assignmentId || !parsed.success) {
      res.status(400).json({ message: 'Fresh, precise GPS evidence is required to start the visit.' });
      return;
    }
    const employeeId = String(req.auth?.sub || '').trim();
    const active = await requireActiveAttendance(employeeId, res, deps, parsed.data.activeAttendanceId);
    if (!active) return;
    const pool = await deps.getMySqlPool();
    const identity = await requireIdentity(pool, employeeId, res);
    if (!identity) return;
    const aliases = identity.aliases;
    const owners = aliases.map(() => '?').join(',');
    const heldConnection = attendanceConnection.getStore();
    const connection = heldConnection || await pool.getConnection();
    try {
      await connection.beginTransaction();
      const [rows] = await connection.execute<any[]>(
        `SELECT * FROM lff_place_assignments WHERE id=? AND employee_id IN (${owners}) LIMIT 1 FOR UPDATE`,
        [assignmentId, ...aliases],
      );
      const assignment = rows[0];
      if (!assignment || String(assignment.status) !== 'pending') {
        await connection.rollback();
        res.status(404).json({ message: 'This pending visit was not found for your account.' });
        return;
      }
      if (active.companyId && String(assignment.company_id) !== active.companyId) {
        await connection.rollback();
        res.status(403).json({ code: 'CHECK_IN_WORKSPACE_MISMATCH', message: 'This visit does not belong to your active check-in workspace.' });
        return;
      }
      if (toSqlDateKey(assignment.scheduled_date) > toMumbaiDateKey(new Date())) {
        await connection.rollback();
        res.status(409).json({ code: 'VISIT_NOT_SCHEDULED_TODAY', message: 'This visit becomes available on its assigned date.' });
        return;
      }
      const schedulePolicy = evaluateVisitSchedulePolicy(req.auth?.role, toSqlDateKey(assignment.scheduled_date), toSqlTime(assignment.scheduled_time));
      if (!schedulePolicy.directionsAllowed) {
        await connection.rollback();
        res.status(409).json({ code: 'VISIT_NOT_OPEN', message: `This visit can be started after ${formatIstDateTime(schedulePolicy.directionsAvailableAt)}.` });
        return;
      }
      const [activeVisitRows] = await connection.execute<any[]>(
        `SELECT id FROM lff_place_assignments
         WHERE employee_id IN (${owners}) AND status='in_progress' AND id<>? LIMIT 1 FOR UPDATE`,
        [...aliases, assignmentId],
      );
      if (activeVisitRows.length) {
        await connection.rollback();
        res.status(409).json({ code: 'VISIT_ALREADY_ACTIVE', message: 'Complete your active visit before starting another one.' });
        return;
      }
      const evidence = validateVisitEvidence(parsed.data.samples, assignment);
      if (!evidence.ok) {
        await connection.rollback();
        res.status(409).json({
          code: evidence.code,
          message: evidence.message,
          distanceMetres: evidence.distanceMetres,
          radiusMetres: VISIT_GEOFENCE_RADIUS_METRES,
        });
        return;
      }
      const location = evidence.sample;
      await connection.execute(
        `UPDATE lff_place_assignments
         SET status='in_progress', arrived_at=COALESCE(arrived_at, NOW(3)), started_at=NOW(3),
             execution_date=CASE WHEN scheduled_date<? THEN ? ELSE execution_date END, arrival_latitude=?, arrival_longitude=?,
             arrival_accuracy=?, updated_at=NOW(3)
         WHERE id=? AND employee_id IN (${owners}) AND status='pending'`,
        [toMumbaiDateKey(new Date()), toMumbaiDateKey(new Date()), location.latitude, location.longitude, location.accuracy ?? null, assignmentId, ...aliases],
      );
      const [updatedRows] = await connection.execute<any[]>(
        `SELECT id, company_id, employee_id, assigned_by, place_id, place_name, place_address,
                latitude, longitude, queue_order, scheduled_date, scheduled_time, execution_date, notes, status, created_at, arrived_at, started_at, completed_at,
                arrival_latitude, arrival_longitude, arrival_accuracy,
                completion_latitude, completion_longitude, completion_accuracy
         FROM lff_place_assignments WHERE id=? LIMIT 1`,
        [assignmentId],
      );
      await connection.commit();
      res.json({ assignment: mapAssignment(updatedRows[0]) });
      void notifyCompanySupervisors(pool, deps, {
        companyId: String(assignment.company_id),
        employeeId,
        employeeName: active.userName || employeeId,
        title: 'Field visit started',
        body: `${active.userName || employeeId} started work at ${String(assignment.place_name || 'the assigned visit')}.`,
        kind: 'visit_started',
        data: { assignmentId },
      });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      console.error('[field-tracking] start visit failed', error);
      res.status(503).json({ message: 'Could not start this visit. Please retry.' });
    } finally {
      if (!heldConnection) connection.release();
    }
  }));

  app.post('/api/field-tracking/assignments/:assignmentId/complete', deps.requireAuth, requireStore, lockedVisit(async (req, res) => {
    const assignmentId = String(req.params.assignmentId || '').trim();
    if (!assignmentId) {
      res.status(400).json({ message: 'Visit assignment id is required.' });
      return;
    }
    const parsed = visitEvidenceSchema.safeParse(req.body || {});
    if (!parsed.success) {
      res.status(400).json({ message: 'Invalid visit completion location.' });
      return;
    }
    const employeeId = String(req.auth?.sub || '').trim();
    const active = await requireActiveAttendance(employeeId, res, deps, parsed.data.activeAttendanceId);
    if (!active) return;
    const pool = await deps.getMySqlPool();
    const identity = await requireIdentity(pool, employeeId, res);
    if (!identity) return;
    const aliases = identity.aliases;
    const owners = aliases.map(() => '?').join(',');
    const heldConnection = attendanceConnection.getStore();
    const connection = heldConnection || await pool.getConnection();
    try {
      await connection.beginTransaction();
      const [assignmentRows] = await connection.execute<any[]>(
        `SELECT * FROM lff_place_assignments WHERE id=? AND employee_id IN (${owners}) LIMIT 1 FOR UPDATE`,
        [assignmentId, ...aliases],
      );
      const assignment = assignmentRows[0];
      if (!assignment || String(assignment.status) !== 'in_progress') {
        await connection.rollback();
        res.status(404).json({ message: 'Start this visit before marking it complete.' });
        return;
      }
      if (active.companyId && String(assignment.company_id) !== active.companyId) {
        await connection.rollback();
        res.status(403).json({ code: 'CHECK_IN_WORKSPACE_MISMATCH', message: 'This visit does not belong to your active check-in workspace.' });
        return;
      }
      const evidence = validateVisitEvidence(parsed.data.samples, assignment);
      if (!evidence.ok) {
        await connection.rollback();
        res.status(409).json({ code: evidence.code, message: evidence.message, distanceMetres: evidence.distanceMetres, radiusMetres: VISIT_GEOFENCE_RADIUS_METRES });
        return;
      }
      const location = evidence.sample;
      const [result] = await connection.execute<any>(
        `UPDATE lff_place_assignments
         SET status='completed', completed_at=NOW(3), completion_latitude=?, completion_longitude=?,
             completion_accuracy=?, updated_at=NOW(3)
         WHERE id=? AND employee_id IN (${owners}) AND status='in_progress'`,
        [location.latitude, location.longitude, location.accuracy, assignmentId, ...aliases],
      );
      if (!result.affectedRows) {
        await connection.rollback();
        res.status(409).json({ message: 'The visit changed while completion was being verified. Refresh and retry.' });
        return;
      }
      const [nextRows] = await connection.execute<any[]>(
        `SELECT * FROM lff_place_assignments
         WHERE employee_id IN (${owners}) AND company_id=? AND scheduled_date<=? AND status='pending'
         ORDER BY CASE WHEN scheduled_date=? THEN 0 ELSE 1 END,
                  scheduled_date ASC, scheduled_time ASC, queue_order ASC, created_at ASC LIMIT 1`,
        [...aliases, active.companyId || await deps.resolveRequestCompanyId(req), toMumbaiDateKey(new Date()), toMumbaiDateKey(new Date())],
      );
      await connection.commit();
      res.json({ ok: true, nextAssignment: nextRows[0] ? mapAssignment(nextRows[0]) : null });
      void notifyCompanySupervisors(pool, deps, {
        companyId: String(assignment.company_id),
        employeeId,
        employeeName: active.userName || employeeId,
        title: 'Field visit completed',
        body: `${active.userName || employeeId} completed ${String(assignment.place_name || 'the assigned visit')}.`,
        kind: 'visit_completed',
        data: { assignmentId },
      });
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      console.error('[field-tracking] complete visit failed', error);
      res.status(503).json({ message: 'Could not securely complete this visit. Please retry.' });
    } finally {
      if (!heldConnection) connection.release();
    }
  }));

  app.get('/api/field-tracking/outbox/identity', deps.requireAuth, requireStore, async (req, res) => {
    if (!req.auth?.sub) { res.status(401).json({ message: 'Sign in again.' }); return; }
    try {
      const identity = await recoverAccountIdentity(await deps.getMySqlPool(), req.auth.sub);
      res.set('Cache-Control', 'no-store').json({ aliases: identity.aliases });
    } catch { res.status(503).json({ message: 'Historical queue ownership could not be verified. Queued points are retained.' }); }
  });
  app.get('/api/field-tracking/restoration', deps.requireAuth, requireStore, async (req, res) => {
    if (!req.auth?.sub) { res.status(401).json({ message: 'Sign in again.' }); return; }
    try {
      const context = await withAttendanceLock(req.auth.sub, async () => {
        const identity = await getAttendanceIdentity(req.auth!.sub);
        const connection = attendanceConnection.getStore() || await deps.getMySqlPool();
        const enabled = await isTrackingEnabled(connection as Pool, identity.canonicalId);
        const active = await deps.findActiveAttendance(identity.canonicalId);
        return { aliases: identity.aliases, enabled, active: active ? {
          id: active.id, userId: active.userId, companyId: active.companyId, timestamp: active.timestamp,
        } : null };
      });
      res.set('Cache-Control', 'no-store').json(context);
    } catch (error) {
      if (error instanceof IdentityRecoveryError) {
        res.status(409).json({ code: 'IDENTITY_CONFLICT', message: 'Tracking identity needs administrator review. Saved points are retained.' });
      } else if (error instanceof AccountDisabledError) {
        res.status(403).json({ code: 'ACCOUNT_DISABLED', message: 'This account was deactivated. Contact your administrator.' });
      } else {
        res.status(503).json({ message: 'Tracking could not be reconciled. Reopen the app and retry tracking.' });
      }
    }
  });
  app.post('/api/field-tracking/locations/batch', deps.requireAuth, requireStore, async (req, res) => {
    const parsed = batchSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ message: 'Invalid location batch.', issues: parsed.error.issues });
      return;
    }
    let companyId = await resolveAuthorizedCompanyId(req, parsed.data.companyId, deps);
    const employeeId = req.auth?.sub || '';
    const queueOwner = parsed.data.employeeId || employeeId;
    const recovery = parsed.data.recoverHistoricalIdentity === true;
    if (!employeeId || (!recovery && !trackingEmployeeIdMatches(queueOwner, employeeId))) {
      res.status(409).json({ message: 'Queued tracking belongs to another account. Sign in with the original account to upload it.' }); return;
    }
    const pool = await deps.getMySqlPool();
    let ownerAliases = [employeeId];
    if (recovery) {
      try { ownerAliases = (await recoverAccountIdentity(pool, employeeId)).aliases; }
      catch { res.status(503).json({ message: 'Queue identity verification failed. Points remain on the device.' }); return; }
      if (!ownerAliases.includes(queueOwner)) { res.status(409).json({ message: 'Queued tracking belongs to another account.' }); return; }
      if (!companyId) {
        // Former workspace recovery needs an already established server session.
        // Entirely unsynced historical workspaces stay queued for admin review.
        const [existing] = await pool.execute<any[]>('SELECT employee_id, company_id FROM lff_tracking_sessions WHERE id=? LIMIT 1', [parsed.data.sessionId]);
        if (existing[0] && ownerAliases.includes(String(existing[0].employee_id)) && String(existing[0].company_id) === parsed.data.companyId) companyId = parsed.data.companyId;
      }
    }
    if (!companyId) { res.status(403).json({ message: 'Workspace access or an established historical session is required. Points remain queued.' }); return; }
    if (!(await isTrackingEnabled(pool, employeeId))) {
      res.status(403).json({ code: 'TRACKING_DISABLED', message: 'Tracking disabled by administrator.' });
      return;
    }
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      await connection.execute(
        `INSERT INTO lff_tracking_sessions
          (id, company_id, employee_id, started_at, status, last_heartbeat_at, runtime_state, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'active', NULL, 'starting', NOW(3), NOW(3))
         ON DUPLICATE KEY UPDATE id=id`,
        [parsed.data.sessionId, companyId, queueOwner, toSqlDate(parsed.data.sessionStartedAt)],
      );
      const [ownerRows] = await connection.execute<any[]>(
        `SELECT employee_id, company_id, movement_metres_since_alert, last_movement_alert_at
         FROM lff_tracking_sessions WHERE id=? LIMIT 1 FOR UPDATE`,
        [parsed.data.sessionId],
      );
      const owner = ownerRows[0];
      if (!owner || !(recovery ? ownerAliases.includes(String(owner.employee_id)) : trackingEmployeeIdMatches(String(owner.employee_id), employeeId)) || String(owner.company_id) !== companyId) {
        await connection.rollback();
        res.status(409).json({ message: 'Tracking session ownership does not match this account.' });
        return;
      }
      const committedAt = new Date().toISOString();
      const accepted: { pointId: string }[] = [];
      const rejected: { pointId: string; reason: string }[] = [];
      const insertedRoutePoints: Array<{ latitude: number; longitude: number; capturedAt: Date }> = [];
      const [previousRows] = await connection.execute<any[]>(
        `SELECT latitude, longitude, captured_at
         FROM lff_tracking_points
         WHERE session_id=? AND route_eligible=1
         ORDER BY sequence_no DESC LIMIT 1`,
        [parsed.data.sessionId],
      );
      const previousPoint = previousRows[0] ? {
        latitude: Number(previousRows[0].latitude),
        longitude: Number(previousRows[0].longitude),
        capturedAt: previousRows[0].captured_at,
      } : null;
      for (const point of parsed.data.points) {
        const [insertResult] = await connection.execute<any>(
          `INSERT IGNORE INTO lff_tracking_points
            (point_id, session_id, company_id, employee_id, sequence_no, latitude, longitude,
             accuracy, speed, heading, battery, mocked, captured_at, route_eligible,
             rejection_reason, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(3))`,
          [
            point.pointId, point.sessionId, companyId, String(owner.employee_id), point.sequence,
            point.latitude, point.longitude, point.accuracy, point.speed, point.heading,
            point.battery, point.mocked ? 1 : 0, toSqlDate(point.capturedAt),
            point.routeEligible ? 1 : 0, point.rejectionReason,
          ],
        );
        if (insertResult.affectedRows > 0) {
          accepted.push({ pointId: point.pointId });
          if (point.routeEligible) insertedRoutePoints.push({
            latitude: point.latitude,
            longitude: point.longitude,
            capturedAt: toSqlDate(point.capturedAt),
          });
          continue;
        }
        const [existingRows] = await connection.execute<any[]>(
          `SELECT point_id FROM lff_tracking_points
           WHERE session_id=? AND (point_id=? OR sequence_no=?) LIMIT 1`,
          [point.sessionId, point.pointId, point.sequence],
        );
        if (String(existingRows[0]?.point_id || '') === point.pointId) accepted.push({ pointId: point.pointId });
        else rejected.push({ pointId: point.pointId, reason: 'sequence_conflict' });
      }
      const movement = evaluateSignificantMovement({
        accumulatedMetres: Number(owner.movement_metres_since_alert || 0),
        lastAlertAt: owner.last_movement_alert_at || null,
        previousPoint,
        points: insertedRoutePoints,
      });
      const latestPoint = parsed.data.points.at(-1)!;
      // An upload proves delivery, not native execution. Preserve heartbeat/runtime
      // and never move last_location_at backwards while draining historical points.
      const recentMovement = Date.now() - Date.parse(latestPoint.capturedAt) <= 120_000;
      movement.shouldAlert = movement.shouldAlert && recentMovement;
      await connection.execute(
        `UPDATE lff_tracking_sessions
         SET last_accuracy=IF(last_location_at IS NULL OR last_location_at<=?, ?, last_accuracy),
             last_location_at=IF(last_location_at IS NULL OR last_location_at<?, ?, last_location_at),
             movement_metres_since_alert=?, last_movement_alert_at=IF(?, NOW(3), last_movement_alert_at)
         WHERE id=?`,
        [toSqlDate(latestPoint.capturedAt), latestPoint.accuracy, toSqlDate(latestPoint.capturedAt), toSqlDate(latestPoint.capturedAt), movement.accumulatedMetres, movement.shouldAlert ? 1 : 0, parsed.data.sessionId],
      );
      await connection.commit();
      res.status(201).json({ accepted, rejected, committedAt });
      if (movement.shouldAlert) {
        const [nameRows] = await pool.execute<any[]>(
          `SELECT COALESCE(NULLIF(user_name,''), ?) AS employee_name
           FROM lff_attendance WHERE company_id=? AND user_id=?
           ORDER BY \`timestamp\` DESC LIMIT 1`,
          [employeeId, companyId, employeeId],
        ).catch(() => [[]] as any);
        const employeeName = String(nameRows[0]?.employee_name || employeeId);
        void notifyCompanySupervisors(pool, deps, {
          companyId,
          employeeId,
          employeeName,
          title: 'Significant field movement detected',
          body: `${employeeName} travelled about ${(movement.alertDistanceMetres / 1000).toFixed(1)} km since the previous movement alert.`,
          kind: 'significant_movement',
          data: { sessionId: parsed.data.sessionId, distanceMetres: movement.alertDistanceMetres },
        });
      }
    } catch (error) {
      await connection.rollback().catch(() => undefined);
      console.error('[field-tracking] batch commit failed', error);
      res.status(503).json({ message: 'Location points are safely queued on the device; server sync will retry.' });
    } finally {
      connection.release();
    }
  });

  app.post('/api/field-tracking/heartbeat', deps.requireAuth, requireStore, async (req, res) => {
    const parsed = heartbeatSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ message: 'Invalid tracking heartbeat.', issues: parsed.error.issues });
      return;
    }
    const employeeId = req.auth?.sub || '';
    const companyId = await resolveAuthorizedCompanyId(req, parsed.data.companyId, deps);
    if (!employeeId || !companyId) {
      res.status(403).json({ message: 'Workspace access is required for field tracking.' });
      return;
    }
    const pool = await deps.getMySqlPool();
    if (!(await isTrackingEnabled(pool, employeeId))) {
      res.set('Cache-Control', 'no-store').json({ ok: true, trackingEnabled: false, receivedAt: new Date().toISOString() });
      return;
    }
    const identity = await requireIdentity(pool, employeeId, res);
    if (!identity) return;
    const [result] = await pool.execute<any>(
      `UPDATE lff_tracking_sessions
       SET last_gap_started_at=IF(last_heartbeat_at IS NOT NULL AND TIMESTAMPDIFF(SECOND,last_heartbeat_at,NOW(3))>120, DATE_ADD(last_heartbeat_at, INTERVAL 45 SECOND), last_gap_started_at),
           last_gap_seconds=IF(last_heartbeat_at IS NOT NULL AND TIMESTAMPDIFF(SECOND,last_heartbeat_at,NOW(3))>120, TIMESTAMPDIFF(SECOND,last_heartbeat_at,NOW(3)), last_gap_seconds),
           gap_count=gap_count+IF(last_heartbeat_at IS NOT NULL AND TIMESTAMPDIFF(SECOND,last_heartbeat_at,NOW(3))>120,1,0),
           last_heartbeat_at=NOW(3),
           last_accuracy=IF(? IS NOT NULL AND (last_location_at IS NULL OR ?>=last_location_at), COALESCE(?, last_accuracy), last_accuracy),
           last_location_at=GREATEST(COALESCE(last_location_at, ?), COALESCE(?, last_location_at)),
           runtime_state=?, pending_points=?, last_error=?, sampling_profile=?, updated_at=NOW(3)
       WHERE id=? AND employee_id IN (${identity.aliases.map(() => '?').join(',')}) AND company_id=? AND status='active'`,
      [
        parsed.data.lastCapturedAt ? toSqlDate(parsed.data.lastCapturedAt) : null,
        parsed.data.lastCapturedAt ? toSqlDate(parsed.data.lastCapturedAt) : null,
        parsed.data.accuracy,
        parsed.data.lastCapturedAt ? toSqlDate(parsed.data.lastCapturedAt) : null,
        parsed.data.lastCapturedAt ? toSqlDate(parsed.data.lastCapturedAt) : null,
        parsed.data.runtimeState,
        parsed.data.pendingPoints,
        parsed.data.lastError || null,
        parsed.data.samplingProfile,
        parsed.data.sessionId,
        ...identity.aliases,
        companyId,
      ],
    );
    if (!result.affectedRows) {
      res.status(404).json({ message: 'Active tracking session was not found.' });
      return;
    }
    res.set('Cache-Control', 'no-store').json({ ok: true, receivedAt: new Date().toISOString() });
  });

  app.post('/api/field-tracking/sessions/:sessionId/complete', deps.requireAuth, requireStore, async (req, res) => {
    const sessionId = String(req.params.sessionId || '');
    const parsed = z.object({ endedAt: z.string().datetime(), recoverHistoricalIdentity: z.boolean().optional() }).safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ message: 'Invalid field shift end time.' });
      return;
    }
    const pool = await deps.getMySqlPool();
    let aliases = [req.auth?.sub || ''];
    if (parsed.data.recoverHistoricalIdentity) {
      try { aliases = (await recoverAccountIdentity(pool, req.auth?.sub || '')).aliases; }
      catch { res.status(503).json({ message: 'Session owner could not be verified. Completion remains queued.' }); return; }
    }
    const [result] = await pool.execute<any>(
      `UPDATE lff_tracking_sessions
       SET ended_at=COALESCE(ended_at, ?), status='completed', updated_at=NOW(3)
       WHERE id=? AND employee_id IN (${aliases.map(() => '?').join(',')})`,
      [toSqlDate(parsed.data.endedAt), sessionId, ...aliases],
    );
    if (!result.affectedRows) {
      res.status(404).json({ message: 'Field tracking session was not found.' });
      return;
    }
    res.json({ ok: true });
  });

  app.get('/api/field-tracking/employees', deps.requireAuth, requireStore, async (req, res) => {
    if (!['admin', 'hr', 'manager'].includes(req.auth?.role || '')) {
      res.status(403).json({ message: 'Supervisor access is required.' });
      return;
    }
    const wantsAllCompanies = req.auth?.role === 'admin'
      && (req.query.allCompanies === '1' || req.query.allCompanies === 'true');
    const requestedCompanyId = String(req.query.companyId || '').trim();
    const selectedCompanyId = requestedCompanyId
      ? await resolveAuthorizedCompanyId(req, requestedCompanyId, deps)
      : await deps.resolveRequestCompanyId(req);

    if (!wantsAllCompanies && !selectedCompanyId) {
      res.status(403).json({ message: 'Workspace access is required for field history.' });
      return;
    }

    const pool = await deps.getMySqlPool();
    const trackingPolicies = await listTrackingPolicies(pool);
    const today = toMumbaiDateKey(new Date());
    const todayStart = new Date(`${today}T00:00:00+05:30`);
    const tomorrowStart = new Date(todayStart.getTime() + 24 * 60 * 60 * 1000);
    const todayStartSql = todayStart.toISOString().slice(0, 19).replace('T', ' ');
    const tomorrowStartSql = tomorrowStart.toISOString().slice(0, 19).replace('T', ' ');

    // Attendance is the source of truth for this directory. In particular,
    // an old open tracking session must never make an employee appear checked
    // in on a later date. This is deliberately the same "latest event today"
    // rule used by the Team Attendance screen.
    const attendanceSql = wantsAllCompanies
      ? `SELECT id AS attendance_id, company_id, user_id AS employee_id,
                COALESCE(NULLIF(user_name, ''), user_id) AS employee_name,
                type AS attendance_type, lat, lng, \`timestamp\`, timestamp_server
         FROM lff_attendance
         WHERE \`timestamp\`>=? AND \`timestamp\`<?
         ORDER BY \`timestamp\` ASC, timestamp_server ASC, id ASC`
      : `SELECT id AS attendance_id, company_id, user_id AS employee_id,
                COALESCE(NULLIF(user_name, ''), user_id) AS employee_name,
                type AS attendance_type, lat, lng, \`timestamp\`, timestamp_server
         FROM lff_attendance
         WHERE company_id=? AND \`timestamp\`>=? AND \`timestamp\`<?
         ORDER BY \`timestamp\` ASC, timestamp_server ASC, id ASC`;
    const attendanceParams = wantsAllCompanies
      ? [todayStartSql, tomorrowStartSql]
      : [selectedCompanyId, todayStartSql, tomorrowStartSql];

    const [attendanceRows] = await pool.execute<any[]>(attendanceSql, attendanceParams);
    let resolveIdentity: Awaited<ReturnType<typeof loadIdentityEvidence>>;
    let checkedInRows: any[];
    try {
      resolveIdentity = await loadIdentityEvidence(pool);
      ({ checkedInRows } = projectLiveDirectory(attendanceRows, [], resolveIdentity));
    } catch {
      res.status(503).json({ code: 'IDENTITY_REVIEW_REQUIRED', message: 'Live account identities could not be verified. Review Account & Access or retry.' }); return;
    }
    if (!checkedInRows.length) {
      res.set('Cache-Control', 'no-store').json({ employees: [] });
      return;
    }

    const sessionSql = wantsAllCompanies
      ? `SELECT s.id AS session_id, s.company_id, s.employee_id, s.started_at, s.updated_at,
                s.last_heartbeat_at, s.last_location_at, s.runtime_state, s.pending_points, s.last_error,
                s.sampling_profile, s.last_gap_seconds, s.gap_count,
                p.latitude, p.longitude, p.accuracy, p.speed, p.heading,
                p.battery, p.captured_at, p.created_at AS received_at, p.sequence_no
         FROM lff_tracking_sessions s
         LEFT JOIN lff_tracking_points p ON p.point_id=(
           SELECT p2.point_id FROM lff_tracking_points p2
           WHERE p2.session_id=s.id AND (p2.route_eligible=1 OR p2.rejection_reason='stationary_noise')
           ORDER BY p2.sequence_no DESC LIMIT 1
         )
         WHERE s.status='active' AND s.started_at>=? AND s.started_at<? AND s.id=(
           SELECT s2.id FROM lff_tracking_sessions s2
           WHERE s2.company_id=s.company_id
             AND s2.status='active'
             AND s2.employee_id=s.employee_id
           ORDER BY s2.started_at DESC, s2.updated_at DESC, s2.id DESC LIMIT 1
         )
         ORDER BY p.captured_at DESC LIMIT 1000`
      : `SELECT s.id AS session_id, s.company_id, s.employee_id, s.started_at, s.updated_at,
                s.last_heartbeat_at, s.last_location_at, s.runtime_state, s.pending_points, s.last_error,
                s.sampling_profile, s.last_gap_seconds, s.gap_count,
                p.latitude, p.longitude, p.accuracy, p.speed, p.heading,
                p.battery, p.captured_at, p.created_at AS received_at, p.sequence_no
         FROM lff_tracking_sessions s
         LEFT JOIN lff_tracking_points p ON p.point_id=(
           SELECT p2.point_id FROM lff_tracking_points p2
           WHERE p2.session_id=s.id AND (p2.route_eligible=1 OR p2.rejection_reason='stationary_noise')
           ORDER BY p2.sequence_no DESC LIMIT 1
         )
         WHERE s.company_id=? AND s.status='active' AND s.started_at>=? AND s.started_at<? AND s.id=(
           SELECT s2.id FROM lff_tracking_sessions s2
           WHERE s2.company_id=s.company_id
             AND s2.status='active'
             AND s2.employee_id=s.employee_id
           ORDER BY s2.started_at DESC, s2.updated_at DESC, s2.id DESC LIMIT 1
         )
         ORDER BY p.captured_at DESC LIMIT 1000`;
    const sessionParams = wantsAllCompanies
      ? [todayStartSql, tomorrowStartSql]
      : [selectedCompanyId, todayStartSql, tomorrowStartSql];

    const [sessionRows] = await pool.execute<any[]>(sessionSql, sessionParams);
    let directory: ReturnType<typeof projectLiveDirectory>;
    try { directory = projectLiveDirectory(attendanceRows, sessionRows, resolveIdentity); }
    catch { res.status(503).json({ code: 'IDENTITY_REVIEW_REQUIRED', message: 'Live session ownership needs administrator review.' }); return; }
    const employees: any[] = [];
    for (const attendance of checkedInRows) {
      const session = directory.sessionFor(attendance);
      employees.push({
        session_id: session?.session_id || `attendance:${attendance.attendance_id}`,
        company_id: attendance.company_id,
        employee_id: attendance.employee_id,
        employee_name: attendance.employee_name,
        session_status: session ? 'active' : 'waiting',
        tracking_active: session ? 1 : 0,
        tracking_enabled: trackingPolicies[String(attendance.employee_id).replace(/^dolibarr_/, '')] !== false,
        attendance_type: 'checkin',
        attendance_active: 1,
        latitude: session?.latitude ?? attendance.lat,
        longitude: session?.longitude ?? attendance.lng,
        accuracy: session?.accuracy ?? null,
        speed: session?.speed ?? null,
        heading: session?.heading ?? null,
        battery: session?.battery ?? null,
        captured_at: session?.captured_at ?? null,
        received_at: session?.received_at ?? null,
        device_captured_at: session?.last_location_at ?? null,
        heartbeat_at: session?.last_heartbeat_at ?? null,
        runtime_state: session?.runtime_state ?? null,
        pending_points: session?.pending_points ?? 0,
        runtime_error: session?.last_error ?? null,
        sampling_profile: session?.sampling_profile ?? null,
        heartbeat_gap_seconds: session?.last_heartbeat_at
          ? Math.max(0, Math.floor((Date.now() - new Date(session.last_heartbeat_at).getTime()) / 1000))
          : null,
        location_gap_seconds: session?.last_location_at
          ? Math.max(0, Math.floor((Date.now() - new Date(session.last_location_at).getTime()) / 1000))
          : null,
        recovered_gap_seconds: session?.last_gap_seconds ?? null,
        gap_count: session?.gap_count ?? 0,
        sequence_no: session?.sequence_no ?? 0,
      });
    }
    employees.sort((left, right) => {
      const leftRank = left.tracking_active ? 0 : 1;
      const rightRank = right.tracking_active ? 0 : 1;
      if (leftRank !== rightRank) return leftRank - rightRank;
      return new Date(right.captured_at || 0).getTime() - new Date(left.captured_at || 0).getTime();
    });
    res.set('Cache-Control', 'no-store').json({ employees });
  });

  app.get('/api/field-tracking/employees/:employeeId/calendar', deps.requireAuth, requireStore, async (req, res) => {
    if (!['admin', 'hr', 'manager'].includes(req.auth?.role || '')) {
      res.status(403).json({ message: 'Supervisor access is required.' });
      return;
    }
    const employeeId = String(req.params.employeeId || '').trim();
    const month = String(req.query.month || '').trim();
    const offsetMinutes = normalizeTimezoneOffset(req.query.tzOffsetMinutes);
    let bounds: ReturnType<typeof monthDateBounds>;
    try {
      bounds = monthDateBounds(month, offsetMinutes);
    } catch {
      res.status(400).json({ message: 'Choose a valid calendar month.' });
      return;
    }
    const requestedCompanyId = String(req.query.companyId || '').trim();
    const companyId = requestedCompanyId
      ? await resolveAuthorizedCompanyId(req, requestedCompanyId, deps)
      : await deps.resolveRequestCompanyId(req);
    if (!companyId || !employeeId) {
      res.status(403).json({ message: 'Workspace access is required for field history.' });
      return;
    }
    const pool = await deps.getMySqlPool();
    let identity;
    try { identity = await recoverAccountIdentity(pool, employeeId); }
    catch (error) { res.status(503).json({ message: error instanceof Error ? error.message : "Unable to verify historical account identity." }); return; }
    const { aliases } = identity;
    const identitySlots = aliases.map(() => "?").join(",");
    if (req.query.summary === 'availability') {
      // Date availability uses bounded aggregate results rather than monthly raw geometry.
      const dateExpression = (column: string) => "DATE_FORMAT(DATE_ADD(" + column + ", INTERVAL " + offsetMinutes + " MINUTE), '%Y-%m-%d')";
      const [pointDays] = await pool.execute<any[]>(
        'SELECT ' + dateExpression('captured_at') + ' AS date, COUNT(*) AS pointCount FROM lff_tracking_points WHERE company_id=? AND employee_id IN (' + identitySlots + ') AND captured_at>=? AND captured_at<? GROUP BY date',
        [companyId, ...aliases, bounds.start, bounds.end]);
      const [attendanceDays] = await pool.execute<any[]>(
        'SELECT DISTINCT ' + dateExpression('`timestamp`') + ' AS date FROM lff_attendance WHERE company_id=? AND user_id IN (' + identitySlots + ') AND `timestamp`>=? AND `timestamp`<? AND type IN (\'checkin\',\'checkout\')',
        [companyId, ...aliases, bounds.start, bounds.end]);
      const [visitDays] = await pool.execute<any[]>(
        'SELECT DISTINCT COALESCE(execution_date, scheduled_date) AS date FROM lff_place_assignments WHERE company_id=? AND employee_id IN (' + identitySlots + ') AND COALESCE(execution_date, scheduled_date)>=? AND COALESCE(execution_date, scheduled_date)<? AND status<>\'cancelled\'',
        [companyId, ...aliases, bounds.firstDate, bounds.nextDate]);
      const available = new Map<string, number>();
      for (const row of [...attendanceDays, ...visitDays]) available.set(toSqlDateKey(row.date), 0);
      for (const row of pointDays) available.set(String(row.date), Number(row.pointCount));
      res.json({ employeeId, month, timezoneOffsetMinutes: offsetMinutes, days: [],
        availability: [...available].filter(([date]) => Boolean(date)).sort(([a], [b]) => a.localeCompare(b)).map(([date, pointCount]) => ({ date, pointCount })),
        coverage: { complete: true, pointLimit: 0, returnedRawPoints: 0, reason: null } }); return;
    }
    const [fetchedRows] = await pool.execute<any[]>(
      `SELECT session_id, sequence_no, latitude, longitude, accuracy, speed, captured_at, route_eligible, rejection_reason
       FROM lff_tracking_points
       WHERE company_id=?
         AND employee_id IN (${identitySlots})
         AND captured_at>=? AND captured_at<?
       ORDER BY captured_at ASC, session_id ASC, sequence_no ASC
       LIMIT 120001`,
      [companyId, ...aliases, bounds.start, bounds.end],
    );
    const { rows, coverage } = limitHistoryRows(fetchedRows, 120000);
    const [attendanceRows] = await pool.execute<any[]>(
      `SELECT type, \`timestamp\` AS captured_at
       FROM lff_attendance
       WHERE company_id=?
         AND user_id IN (${identitySlots})
         AND \`timestamp\`>=? AND \`timestamp\`<?
         AND type IN ('checkin','checkout')
       ORDER BY \`timestamp\` ASC, id ASC`,
      [companyId, ...aliases, bounds.start, bounds.end],
    );
    const points = rows.map(mapKpiPoint).filter(isValidKpiPoint);
    const pointsByDate = groupHistoryByDate(points, (point) => localDateKey(point.capturedAt, offsetMinutes));
    const routeDates = [...pointsByDate.keys()];
    const attendanceDates = attendanceRows.map((row) => localDateKey(asDateMillis(row.captured_at), offsetMinutes));
    const [visitRows] = await pool.execute<any[]>(
      `SELECT status, scheduled_date, execution_date FROM lff_place_assignments
       WHERE company_id=?
         AND employee_id IN (${identitySlots})
         AND status<>'cancelled'
         AND COALESCE(execution_date, scheduled_date)>=?
         AND COALESCE(execution_date, scheduled_date)<DATE_ADD(?, INTERVAL 1 MONTH)`,
      [companyId, ...aliases, `${month}-01`, `${month}-01`],
    );
    const visitCounts = new Map<string, { total: number; completed: number }>();
    for (const visit of visitRows) {
      const date = toSqlDateKey(visit.execution_date || visit.scheduled_date);
      if (!date) continue;
      const counts = visitCounts.get(date) ?? { total: 0, completed: 0 };
      counts.total += 1;
      if (String(visit.status) === 'completed') counts.completed += 1;
      visitCounts.set(date, counts);
    }
    const dates = [...new Set([...routeDates, ...attendanceDates, ...visitCounts.keys()])];
    const days = dates.map((date) => {
      const summary = summarizeTrackingDay(pointsByDate.get(date) || [], date, offsetMinutes);
      const visits = visitCounts.get(date) ?? { total: 0, completed: 0 };
      return {
        date,
        sessionCount: summary.sessionCount,
        shiftSeconds: summary.shiftSeconds,
        movingSeconds: summary.movingSeconds,
        haltSeconds: summary.haltSeconds,
        haltCount: summary.haltCount,
        distanceMetres: summary.distanceMetres,
        visitTotal: visits.total,
        visitCompleted: visits.completed,
        acceptedPoints: summary.acceptedPoints,
        lastCapturedAt: summary.lastCapturedAt,
      };
    }).sort((left, right) => left.date.localeCompare(right.date));
    res.json({ employeeId, month, timezoneOffsetMinutes: offsetMinutes, days, coverage });
  });

  app.get('/api/field-tracking/employees/:employeeId/daily', deps.requireAuth, requireStore, async (req, res) => {
    if (!['admin', 'hr', 'manager'].includes(req.auth?.role || '')) {
      res.status(403).json({ message: 'Supervisor access is required.' });
      return;
    }
    const employeeId = String(req.params.employeeId || '').trim();
    const date = String(req.query.date || '').trim();
    const offsetMinutes = normalizeTimezoneOffset(req.query.tzOffsetMinutes);
    let bounds: ReturnType<typeof localDateBounds>;
    try {
      bounds = localDateBounds(date, offsetMinutes);
    } catch {
      res.status(400).json({ message: 'Choose a valid tracking date.' });
      return;
    }
    const requestedCompanyId = String(req.query.companyId || '').trim();
    const companyId = requestedCompanyId
      ? await resolveAuthorizedCompanyId(req, requestedCompanyId, deps)
      : await deps.resolveRequestCompanyId(req);
    if (!companyId || !employeeId) {
      res.status(403).json({ message: 'Workspace access is required for field history.' });
      return;
    }
    const pool = await deps.getMySqlPool();
    let identity;
    try { identity = await recoverAccountIdentity(pool, employeeId); }
    catch (error) { res.status(503).json({ message: error instanceof Error ? error.message : "Unable to verify historical account identity." }); return; }
    const { aliases } = identity;
    const identitySlots = aliases.map(() => "?").join(",");
    const incremental = req.query.incremental === '1';
    const explicitPage = req.query.pageSize != null || req.query.cursor != null;
    const delta = req.query.delta === '1';
    const paged = explicitPage || incremental || delta;
    const requestedSize = Number(req.query.pageSize ?? (incremental && !delta ? 30000 : 2000));
    if (paged && (!Number.isInteger(requestedSize) || requestedSize < 1 || requestedSize > (explicitPage || delta ? 5000 : 30000))) {
      res.status(400).json({ message: 'Page size must be between 1 and 5000.' }); return;
    }
    let rows: any[], coverage: { complete: boolean; pointLimit: number; returnedRawPoints: number; reason: 'point_limit' | null };
    let pagination: Awaited<ReturnType<typeof readHistoryPage>>['pagination'] | undefined;
    let routeUnchanged = false;
    if (paged) {
      try {
        const page = await readHistoryPage(pool, { companyId, aliases, ...bounds, pageSize: requestedSize,
          cursor: req.query.cursor == null ? undefined : String(req.query.cursor),
          revision: req.query.revision == null ? undefined : String(req.query.revision), delta });
        rows = page.rows; pagination = page.pagination;
        routeUnchanged = page.unchanged && !explicitPage && !delta;
        coverage = { complete: pagination.total === rows.length, pointLimit: requestedSize, returnedRawPoints: rows.length, reason: pagination.total > rows.length ? 'point_limit' : null };
      } catch (error) {
        res.status(error instanceof HistoryPageError ? error.status : 503).json({ code: error instanceof HistoryPageError ? error.code : 'HISTORY_UNAVAILABLE', message: error instanceof HistoryPageError ? error.message : 'Route page could not be loaded. Retry.' }); return;
      }
    } else {
    const [fetchedRows] = await pool.execute<any[]>(
      `SELECT session_id, sequence_no, latitude, longitude, accuracy, speed, captured_at, route_eligible, rejection_reason
       FROM lff_tracking_points
       WHERE company_id=?
         AND employee_id IN (${identitySlots})
         AND captured_at>=? AND captured_at<?
       ORDER BY captured_at ASC, session_id ASC, sequence_no ASC
       LIMIT 30001`,
      [companyId, ...aliases, bounds.start, bounds.end],
    );
    ({ rows, coverage } = limitHistoryRows(fetchedRows, 30000));
    }
    if (pagination && req.query.cursor) {
      res.json({ date, coverage, pagination, rawPoints: rows.map(mapKpiPoint).filter(isValidKpiPoint) }); return;
    }
    const [attendanceRows] = await pool.execute<any[]>(
      `SELECT type, \`timestamp\` AS captured_at
       FROM lff_attendance
       WHERE company_id=?
         AND user_id IN (${identitySlots})
         AND \`timestamp\`>=? AND \`timestamp\`<?
         AND type IN ('checkin','checkout')
       ORDER BY \`timestamp\` ASC, id ASC`,
      [companyId, ...aliases, bounds.start, bounds.end],
    );
    // Opt-in v2 keeps calendar-day attendance unchanged while supplying bounded
    // neighboring events for overnight diagnostics. Never synthesize checkout.
    let attendanceContext: { events: { type: string; capturedAt: string }[]; complete: boolean } | undefined;
    if (req.query.attendanceCoverage === '2') {
      const [contextRows] = await pool.execute<any[]>(
        `SELECT type, \`timestamp\` AS captured_at FROM lff_attendance
         WHERE company_id=? AND user_id IN (${identitySlots})
           AND \`timestamp\`>=? AND \`timestamp\`<? AND type IN ('checkin','checkout')
         ORDER BY \`timestamp\` ASC, id ASC LIMIT 2001`,
        [companyId, ...aliases, new Date(bounds.start.getTime() - 86400000), new Date(bounds.end.getTime() + 86400000)],
      );
      attendanceContext = { complete: contextRows.length <= 2000,
        events: contextRows.length <= 2000 ? contextRows.map(row => ({ type: String(row.type), capturedAt: asIsoDate(row.captured_at) })) : [] };
    }
    const points = rows.map(mapKpiPoint).filter(isValidKpiPoint);
    const summary = summarizeTrackingDay(points, date, offsetMinutes);
    const [visitRows] = await pool.execute<any[]>(
      `SELECT status, scheduled_date, scheduled_time, execution_date, created_at, started_at, completed_at,
              place_name, place_address, latitude, longitude
       FROM lff_place_assignments
       WHERE company_id=?
         AND employee_id IN (${identitySlots})
         AND COALESCE(execution_date, scheduled_date)=? AND status<>'cancelled'
       ORDER BY scheduled_time ASC, queue_order ASC, created_at ASC`,
      [companyId, ...aliases, date],
    );
    const today = localDateKey(Date.now(), offsetMinutes);
    const dayVisits = visitRows;
    const nextVisit = date === today
      ? dayVisits.find((visit) => ['pending', 'in_progress'].includes(String(visit.status)))
      : null;
    const latest = points.filter(isHistoricalRoutePoint).at(-1) ?? null;
    const nextLatitude = Number(nextVisit?.latitude);
    const nextLongitude = Number(nextVisit?.longitude);
    const distanceToNext = latest && Number.isFinite(nextLatitude) && Number.isFinite(nextLongitude)
      ? haversineMetres(latest, { latitude: nextLatitude, longitude: nextLongitude })
      : null;
    const routePoints = routeUnchanged ? [] : simplifyDisplayRoute(points.filter(isHistoricalRoutePoint));
    res.json({
      date,
      coverage,
      ...(pagination && (explicitPage || delta) ? { pagination, rawPoints: points, nextVisitCoordinate: nextVisit && Number.isFinite(nextLatitude) && Number.isFinite(nextLongitude) ? { latitude: nextLatitude, longitude: nextLongitude } : null } : {}),
      ...(pagination ? { revision: pagination.revision } : {}),
      ...(routeUnchanged ? { routeUnchanged: true } : {}),
      attendance: attendanceRows.map((row) => ({ type: String(row.type), capturedAt: asIsoDate(row.captured_at) })),
      ...(attendanceContext ? { attendanceContext } : {}),
      points: (routeUnchanged ? [] : routePoints).map((point) => ({
        pointId: `${point.sessionId}:${point.sequence}`,
        sessionId: point.sessionId,
        sequence: point.sequence,
        latitude: point.latitude,
        longitude: point.longitude,
        accuracy: point.accuracy,
        speed: point.speed,
        heading: null,
        battery: null,
        mocked: false,
        capturedAt: new Date(point.capturedAt).toISOString(),
        syncedAt: null,
        routeEligible: true,
        rejectionReason: null,
      })),
      kpis: {
        gapDiagnosticsIncludeAttendance: ['1', '2'].includes(String(req.query.attendanceCoverage)) && coverage.complete && !pagination?.delta,
        gapDiagnosticsIncludeOvernight: Boolean(attendanceContext?.complete && coverage.complete && !pagination?.delta),
        gapDiagnostics: diagnoseTrackingGaps(points, 300_000, ['1', '2'].includes(String(req.query.attendanceCoverage)) && coverage.complete && !pagination?.delta
          ? attendanceContext?.complete ? attendanceContext.events : attendanceRows.map(row => ({ type: String(row.type), capturedAt: asIsoDate(row.captured_at) })) : [],
          { start: bounds.start.getTime(), end: bounds.end.getTime() }),
        sessionCount: summary.sessionCount,
        sessionId: `${employeeId}:${date}`,
        employeeId,
        sessionStartedAt: points[0] ? new Date(points[0].capturedAt).toISOString() : bounds.start.toISOString(),
        shiftSeconds: summary.shiftSeconds,
        movingSeconds: summary.movingSeconds,
        haltSeconds: summary.haltSeconds,
        haltCount: summary.haltCount,
        activeHalt: summary.activeHalt,
        distanceMetres: summary.distanceMetres,
        averageMovingSpeedKmh: summary.averageMovingSpeedKmh,
        totalPoints: summary.totalPoints,
        acceptedPoints: summary.acceptedPoints,
        gpsAccuracyMetres: summary.gpsAccuracyMetres,
        lastCapturedAt: summary.lastCapturedAt,
        lastPointAgeSeconds: summary.lastPointAgeSeconds,
        visitTotal: dayVisits.length,
        visitCompleted: dayVisits.filter((visit) => String(visit.status) === 'completed').length,
        nextVisit: nextVisit ? {
          name: String(nextVisit.place_name || 'Next visit'),
          address: String(nextVisit.place_address || ''),
          distanceMetres: distanceToNext == null ? null : Math.round(distanceToNext),
          status: String(nextVisit.status) === 'in_progress' ? 'arrived' : 'en_route',
        } : null,
        activity: mapDailyActivity(summary.activity),
      },
    });
  });

  app.get('/api/field-tracking/sessions/:sessionId/matched-route', deps.requireAuth, requireStore, async (req, res) => {
    const sessionId = String(req.params.sessionId || '');
    const pool = await deps.getMySqlPool();
    const [sessions] = await pool.execute<any[]>(
      `SELECT employee_id, company_id FROM lff_tracking_sessions WHERE id=? LIMIT 1`,
      [sessionId],
    );
    const session = sessions[0];
    const identity = await requireIdentity(pool, req.auth?.sub || '', res);
    if (!identity) return;
    const ownsSession = identity.aliases.includes(String(session?.employee_id || ''));
    const supervisor = ['admin', 'hr', 'manager'].includes(req.auth?.role || '')
      && getAuthorizedCompanyIds(req, deps).has(String(session?.company_id || ''));
    if (!session || (!ownsSession && !supervisor)) {
      res.status(404).json({ message: 'Tracking session was not found.' });
      return;
    }
    const [rows] = await pool.execute<any[]>(
      `SELECT sequence_no, latitude, longitude, accuracy
       FROM lff_tracking_points
       WHERE session_id=? AND route_eligible=1 AND accuracy<=80
       ORDER BY sequence_no DESC LIMIT 80`,
      [sessionId],
    );
    const ordered = rows.reverse();
    const points = ordered.map((row) => ({
      latitude: Number(row.latitude),
      longitude: Number(row.longitude),
      accuracy: row.accuracy == null ? null : Number(row.accuracy),
    }));
    const lastSequence = Number(ordered.at(-1)?.sequence_no || 0);
    if (points.length < 2) {
      res.json({ source: 'raw', points, lastSequence });
      return;
    }
    // The supervisor dashboard polls this endpoint every few seconds. Returning
    // the accepted GPS trace keeps live monitoring current without spending a
    // paid map-matching request on every poll. Explicit matching remains
    // available for a deliberate audit/export request only.
    const wantsMatched = req.query.match === '1' || req.query.match === 'true';
    if (!wantsMatched) {
      res.json({ source: 'raw', points, lastSequence });
      return;
    }
    const matched = await matchTrace(points).catch(() => points);
    res.json({ source: matched === points ? 'raw' : getConfiguredRouteSource(), points: matched, lastSequence });
  });

  app.get('/api/field-tracking/sessions/:sessionId/kpis', deps.requireAuth, requireStore, async (req, res) => {
    const sessionId = String(req.params.sessionId || '');
    const pool = await deps.getMySqlPool();
    const [sessions] = await pool.execute<any[]>(
      `SELECT id, employee_id, company_id, started_at, ended_at, status
       FROM lff_tracking_sessions WHERE id=? LIMIT 1`,
      [sessionId],
    );
    const session = sessions[0];
    const identity = await requireIdentity(pool, req.auth?.sub || '', res);
    if (!identity) return;
    const ownsSession = identity.aliases.includes(String(session?.employee_id || ''));
    const supervisor = ['admin', 'hr', 'manager'].includes(req.auth?.role || '')
      && getAuthorizedCompanyIds(req, deps).has(String(session?.company_id || ''));
    if (!session || (!ownsSession && !supervisor)) {
      res.status(404).json({ message: 'Tracking session was not found.' });
      return;
    }

    const [pointRows] = await pool.execute<any[]>(
      `SELECT sequence_no, latitude, longitude, accuracy, speed, captured_at, route_eligible, rejection_reason
       FROM lff_tracking_points
       WHERE session_id=?
       ORDER BY sequence_no ASC
       LIMIT 10000`,
      [sessionId],
    );
    const allPoints = pointRows.map((row) => mapKpiPoint({ ...row, session_id: sessionId })).filter(isValidKpiPoint);
    const offsetMinutes = normalizeTimezoneOffset(req.query.tzOffsetMinutes);
    const requestedDate = String(req.query.date || '').trim();
    const latestPoint = allPoints.filter(isHistoricalRoutePoint).at(-1) ?? allPoints.at(-1) ?? null;
    const selectedDate = /^\d{4}-\d{2}-\d{2}$/.test(requestedDate)
      ? requestedDate
      : localDateKey(latestPoint?.capturedAt ?? Date.now(), offsetMinutes);
    const owner = ownsSession ? identity : await requireIdentity(pool, String(session.employee_id), res);
    if (!owner) return;
    const [visitRows] = await pool.execute<any[]>(
      `SELECT COUNT(*) AS total_count, SUM(status='completed') AS completed_count
       FROM lff_place_assignments
       WHERE company_id=? AND employee_id IN (${owner.aliases.map(() => '?').join(',')}) AND COALESCE(execution_date, scheduled_date)=? AND status<>'cancelled'`,
      [session.company_id, ...owner.aliases, selectedDate],
    );
    const [nextVisitRows] = await pool.execute<any[]>(
      `SELECT place_name, place_address, latitude, longitude, status
       FROM lff_place_assignments
       WHERE company_id=? AND employee_id IN (${owner.aliases.map(() => '?').join(',')}) AND COALESCE(execution_date, scheduled_date)=? AND status IN ('pending','in_progress')
       ORDER BY CASE status WHEN 'in_progress' THEN 0 ELSE 1 END, scheduled_time ASC, queue_order ASC, created_at ASC
       LIMIT 1`,
      [session.company_id, ...owner.aliases, selectedDate],
    );
    const points = allPoints.filter((point) => localDateKey(point.capturedAt, offsetMinutes) === selectedDate);
    const accepted = points.filter(isHistoricalRoutePoint);
    const latest = accepted.at(-1) ?? null;
    const now = Date.now();
    const daySummary = summarizeTrackingDay(points, selectedDate, offsetMinutes, now);
    const nextVisit = nextVisitRows[0];
    const nextLatitude = Number(nextVisit?.latitude);
    const nextLongitude = Number(nextVisit?.longitude);
    const distanceToNext = latest && Number.isFinite(nextLatitude) && Number.isFinite(nextLongitude)
      ? haversineMetres(latest, { latitude: nextLatitude, longitude: nextLongitude })
      : null;
    const arrivalRadius = latest?.accuracy != null ? Math.max(50, Math.min(100, latest.accuracy * 2)) : 75;

    res.json({
      sessionId,
      employeeId: String(session.employee_id),
      sessionStartedAt: points[0] ? new Date(points[0].capturedAt).toISOString() : asIsoDate(session.started_at),
      shiftSeconds: daySummary.shiftSeconds,
      movingSeconds: daySummary.movingSeconds,
      haltSeconds: daySummary.haltSeconds,
      haltCount: daySummary.haltCount,
      activeHalt: daySummary.activeHalt,
      distanceMetres: daySummary.distanceMetres,
      averageMovingSpeedKmh: daySummary.averageMovingSpeedKmh,
      totalPoints: daySummary.totalPoints,
      acceptedPoints: daySummary.acceptedPoints,
      gpsAccuracyMetres: daySummary.gpsAccuracyMetres,
      lastCapturedAt: daySummary.lastCapturedAt,
      lastPointAgeSeconds: daySummary.lastPointAgeSeconds,
      visitTotal: Number(visitRows[0]?.total_count || 0),
      visitCompleted: Number(visitRows[0]?.completed_count || 0),
      nextVisit: nextVisit ? {
        name: String(nextVisit.place_name || 'Next visit'),
        address: String(nextVisit.place_address || ''),
        distanceMetres: distanceToNext == null ? null : Math.round(distanceToNext),
        status: String(nextVisit.status) === 'in_progress' || (distanceToNext != null && distanceToNext <= arrivalRadius) ? 'arrived' : 'en_route',
      } : null,
      activity: mapDailyActivity(daySummary.activity).slice(0, 8),
    });
  });

  app.get('/api/field-tracking/live', deps.requireAuth, requireStore, async (req, res) => {
    if (!['admin', 'hr', 'manager'].includes(req.auth?.role || '')) {
      res.status(403).json({ message: 'Supervisor access is required.' });
      return;
    }
    const requestedCompanyId = String(req.query.companyId || '').trim();
    const companyId = requestedCompanyId
      ? await resolveAuthorizedCompanyId(req, requestedCompanyId, deps)
      : await deps.resolveRequestCompanyId(req);
    if (!companyId) {
      res.status(403).json({ message: 'Workspace access is required for live tracking.' });
      return;
    }
    const pool = await deps.getMySqlPool();
    const [rows] = await pool.execute<any[]>(
      `SELECT s.id AS session_id, s.employee_id,
              COALESCE(a.user_name, s.employee_id) AS employee_name,
              s.last_heartbeat_at AS heartbeat_at, s.last_location_at, s.runtime_state, s.pending_points,
              s.last_error AS runtime_error, s.sampling_profile, s.last_gap_seconds,
              s.gap_count,
              TIMESTAMPDIFF(SECOND, s.last_heartbeat_at, NOW(3)) AS heartbeat_gap_seconds,
              TIMESTAMPDIFF(SECOND, s.last_location_at, NOW(3)) AS location_gap_seconds,
              s.last_gap_seconds AS recovered_gap_seconds,
              p.latitude, p.longitude, p.accuracy,
              p.speed, p.heading, p.captured_at, p.sequence_no
       FROM lff_tracking_sessions s
       JOIN lff_tracking_points p ON p.point_id=(
         SELECT p2.point_id FROM lff_tracking_points p2
         WHERE p2.session_id=s.id AND (p2.route_eligible=1 OR p2.rejection_reason='stationary_noise')
         ORDER BY p2.sequence_no DESC LIMIT 1
       )
       LEFT JOIN lff_attendance a ON a.id=(
         SELECT a2.id FROM lff_attendance a2
         WHERE a2.user_id=s.employee_id AND a2.type='checkin' AND a2.timestamp<=s.started_at
         ORDER BY a2.timestamp DESC LIMIT 1
       )
       WHERE s.company_id=? AND s.status='active'
       ORDER BY p.captured_at DESC LIMIT 500`,
      [companyId || ''],
    );
    res.json({ employees: rows });
  });
}

function getAuthorizedCompanyIds(req: Request, deps: Deps): Set<string> {
  const user = deps.getRequestUser(req);
  return new Set(
    [...(user?.companyIds || []), user?.companyId || '']
      .map((value) => String(value || '').trim())
      .filter(Boolean),
  );
}

export async function resolveCanonicalEmployeeId(pool: Pool, value: string): Promise<string> {
  return (await recoverAccountIdentity(pool, value)).canonicalId;
}

async function requireIdentity(pool: Pool, employeeId: string, res: any) {
  try { return await recoverAccountIdentity(pool, employeeId); }
  catch {
    res.status(503).json({ code: 'IDENTITY_UNAVAILABLE', message: 'Account identity could not be verified. Retry or ask your administrator to review this account.' });
    return null;
  }
}

async function resolveAuthorizedCompanyId(req: Request, requestedCompanyId: string, deps: Deps): Promise<string | null> {
  const normalized = requestedCompanyId.trim();
  if (!normalized) return null;
  if (req.auth?.role === 'admin') return normalized;
  if (getAuthorizedCompanyIds(req, deps).has(normalized)) return normalized;

  // Some authenticated Dolibarr users are resolved on demand rather than being
  // present in the in-memory user cache. Match their server-resolved workspace
  // before rejecting a legitimate location upload.
  const resolvedCompanyId = await deps.resolveRequestCompanyId(req);
  return resolvedCompanyId === normalized ? normalized : null;
}

async function requireActiveAttendance(employeeId: string, res: any, deps: Deps, expectedAttendanceId?: string): Promise<AttendanceRecord | null> {
  if (!employeeId) {
    res.status(401).json({ code: 'AUTH_REQUIRED', message: 'Sign in again before starting field work.' });
    return null;
  }
  const active = await deps.findActiveAttendance(employeeId);
  if (!active) {
    res.status(403).json({ code: 'CHECK_IN_REQUIRED', message: 'Check in before starting directions or a visit.' });
    return null;
  }
  if (!active.companyId || (expectedAttendanceId && expectedAttendanceId !== active.id)) {
    res.status(409).json({ code: 'ATTENDANCE_CHANGED', message: 'Your active shift or workspace changed. Reload attendance.' }); return null;
  }
  return active;
}

async function ensureTables(pool: Pool): Promise<void> {
  if (!tablePromise) {
    tablePromise = (async () => {
      await pool.execute(
        `CREATE TABLE IF NOT EXISTS lff_tracking_sessions (
          id VARCHAR(64) NOT NULL,
          company_id VARCHAR(64) NOT NULL,
          employee_id VARCHAR(64) NOT NULL,
          started_at DATETIME(3) NOT NULL,
          ended_at DATETIME(3) NULL,
          status ENUM('active','completed') NOT NULL DEFAULT 'active',
          last_heartbeat_at DATETIME(3) NULL,
          last_location_at DATETIME(3) NULL,
          last_accuracy DECIMAL(8,2) NULL,
          runtime_state VARCHAR(32) NOT NULL DEFAULT 'starting',
          pending_points INT UNSIGNED NOT NULL DEFAULT 0,
          last_error VARCHAR(255) NULL,
          sampling_profile VARCHAR(24) NOT NULL DEFAULT 'moving',
          last_gap_started_at DATETIME(3) NULL,
          last_gap_seconds INT UNSIGNED NULL,
          gap_count INT UNSIGNED NOT NULL DEFAULT 0,
          movement_metres_since_alert DECIMAL(12,2) NOT NULL DEFAULT 0,
          last_movement_alert_at DATETIME(3) NULL,
          created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
          updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
          PRIMARY KEY (id),
          KEY idx_lff_tracking_sessions_company_status (company_id, status),
          KEY idx_lff_tracking_sessions_employee_started (employee_id, started_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      );
      await pool.execute(
        `CREATE TABLE IF NOT EXISTS lff_tracking_points (
          point_id VARCHAR(64) NOT NULL,
          session_id VARCHAR(64) NOT NULL,
          company_id VARCHAR(64) NOT NULL,
          employee_id VARCHAR(64) NOT NULL,
          sequence_no INT UNSIGNED NOT NULL,
          latitude DECIMAL(10,7) NOT NULL,
          longitude DECIMAL(10,7) NOT NULL,
          accuracy DECIMAL(8,2) NULL,
          speed DECIMAL(8,3) NULL,
          heading DECIMAL(7,2) NULL,
          battery TINYINT UNSIGNED NULL,
          mocked TINYINT(1) NOT NULL DEFAULT 0,
          captured_at DATETIME(3) NOT NULL,
          route_eligible TINYINT(1) NOT NULL DEFAULT 0,
          rejection_reason VARCHAR(64) NULL,
          created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
          PRIMARY KEY (point_id),
          UNIQUE KEY uq_lff_tracking_points_session_sequence (session_id, sequence_no),
          KEY idx_lff_tracking_points_company_time (company_id, captured_at),
          KEY idx_lff_tracking_points_employee_time (employee_id, captured_at),
          CONSTRAINT fk_lff_tracking_points_session FOREIGN KEY (session_id)
            REFERENCES lff_tracking_sessions(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      );
      await ensureColumn(pool, 'lff_tracking_sessions', 'last_heartbeat_at', 'DATETIME(3) NULL AFTER status');
      await ensureColumn(pool, 'lff_tracking_sessions', 'last_location_at', 'DATETIME(3) NULL AFTER last_heartbeat_at');
      await ensureColumn(pool, 'lff_tracking_sessions', 'last_accuracy', 'DECIMAL(8,2) NULL AFTER last_location_at');
      await ensureColumn(pool, 'lff_tracking_sessions', 'runtime_state', "VARCHAR(32) NOT NULL DEFAULT 'starting' AFTER last_accuracy");
      await ensureColumn(pool, 'lff_tracking_sessions', 'pending_points', 'INT UNSIGNED NOT NULL DEFAULT 0 AFTER runtime_state');
      await ensureColumn(pool, 'lff_tracking_sessions', 'last_error', 'VARCHAR(255) NULL AFTER pending_points');
      await ensureColumn(pool, 'lff_tracking_sessions', 'sampling_profile', "VARCHAR(24) NOT NULL DEFAULT 'moving' AFTER last_error");
      await ensureColumn(pool, 'lff_tracking_sessions', 'last_gap_started_at', 'DATETIME(3) NULL AFTER sampling_profile');
      await ensureColumn(pool, 'lff_tracking_sessions', 'last_gap_seconds', 'INT UNSIGNED NULL AFTER last_gap_started_at');
      await ensureColumn(pool, 'lff_tracking_sessions', 'gap_count', 'INT UNSIGNED NOT NULL DEFAULT 0 AFTER last_gap_seconds');
      await ensureColumn(pool, 'lff_tracking_sessions', 'movement_metres_since_alert', 'DECIMAL(12,2) NOT NULL DEFAULT 0 AFTER gap_count');
      await ensureColumn(pool, 'lff_tracking_sessions', 'last_movement_alert_at', 'DATETIME(3) NULL AFTER movement_metres_since_alert');
      await pool.execute(
        `CREATE TABLE IF NOT EXISTS lff_place_assignments (
          id VARCHAR(64) NOT NULL,
          company_id VARCHAR(64) NOT NULL,
          employee_id VARCHAR(64) NOT NULL,
          assigned_by VARCHAR(64) NOT NULL,
          place_id VARCHAR(256) NOT NULL,
          place_name VARCHAR(200) NOT NULL,
          place_address VARCHAR(500) NOT NULL DEFAULT '',
          latitude DECIMAL(10,7) NOT NULL,
          longitude DECIMAL(10,7) NOT NULL,
          queue_order INT UNSIGNED NOT NULL,
          scheduled_date DATE NOT NULL,
          scheduled_time TIME NOT NULL,
          execution_date DATE NULL,
          notes VARCHAR(500) NULL,
          status ENUM('pending','in_progress','completed','cancelled') NOT NULL DEFAULT 'pending',
          created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
          updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
          arrived_at DATETIME(3) NULL,
          started_at DATETIME(3) NULL,
          completed_at DATETIME(3) NULL,
          arrival_latitude DECIMAL(10,7) NULL,
          arrival_longitude DECIMAL(10,7) NULL,
          arrival_accuracy DECIMAL(8,2) NULL,
          completion_latitude DECIMAL(10,7) NULL,
          completion_longitude DECIMAL(10,7) NULL,
          completion_accuracy DECIMAL(8,2) NULL,
          PRIMARY KEY (id),
          KEY idx_lff_place_assignments_employee_queue (company_id, employee_id, status, queue_order),
          KEY idx_lff_place_assignments_company_status (company_id, status),
          KEY idx_lff_place_assignments_employee_schedule (company_id, employee_id, scheduled_date, status)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
      );
      // Add the visit lifecycle fields to databases created by earlier builds.
      await pool.execute(
        `ALTER TABLE lff_place_assignments
         MODIFY COLUMN status ENUM('pending','in_progress','completed','cancelled') NOT NULL DEFAULT 'pending'`,
      );
      await ensureColumn(pool, 'lff_place_assignments', 'scheduled_date', 'DATE NULL AFTER queue_order');
      await ensureColumn(pool, 'lff_place_assignments', 'scheduled_time', 'TIME NULL AFTER scheduled_date');
      await ensureColumn(pool, 'lff_place_assignments', 'execution_date', 'DATE NULL AFTER scheduled_time');
      await ensureColumn(pool, 'lff_place_assignments', 'arrived_at', 'DATETIME(3) NULL AFTER updated_at');
      await ensureColumn(pool, 'lff_place_assignments', 'started_at', 'DATETIME(3) NULL AFTER updated_at');
      // Legacy assignments predate scheduling. Give them a deterministic local
      // work date/time before enforcing the new non-null contract.
      await pool.execute(
        `UPDATE lff_place_assignments
         SET scheduled_date=COALESCE(scheduled_date,
               CASE WHEN status IN ('pending','in_progress')
                    THEN DATE(CONVERT_TZ(UTC_TIMESTAMP(3), '+00:00', '+05:30'))
                    ELSE DATE(CONVERT_TZ(COALESCE(started_at, completed_at, created_at), '+00:00', '+05:30')) END),
             scheduled_time=COALESCE(scheduled_time,
               TIME(CONVERT_TZ(COALESCE(started_at, created_at), '+00:00', '+05:30')))
         WHERE scheduled_date IS NULL OR scheduled_time IS NULL`,
      );
      await pool.execute(
        `ALTER TABLE lff_place_assignments
         MODIFY COLUMN scheduled_date DATE NOT NULL,
         MODIFY COLUMN scheduled_time TIME NOT NULL`,
      );
      await ensureColumn(pool, 'lff_place_assignments', 'arrival_latitude', 'DECIMAL(10,7) NULL AFTER completed_at');
      await ensureColumn(pool, 'lff_place_assignments', 'arrival_longitude', 'DECIMAL(10,7) NULL AFTER arrival_latitude');
      await ensureColumn(pool, 'lff_place_assignments', 'arrival_accuracy', 'DECIMAL(8,2) NULL AFTER arrival_longitude');
      await ensureColumn(pool, 'lff_place_assignments', 'completion_latitude', 'DECIMAL(10,7) NULL AFTER arrival_accuracy');
      await ensureColumn(pool, 'lff_place_assignments', 'completion_longitude', 'DECIMAL(10,7) NULL AFTER completion_latitude');
      await ensureColumn(pool, 'lff_place_assignments', 'completion_accuracy', 'DECIMAL(8,2) NULL AFTER completion_longitude');
      await ensureIndex(
        pool,
        'lff_place_assignments',
        'idx_lff_place_assignments_employee_schedule',
        '(company_id, employee_id, scheduled_date, status)',
      );
      // Historical ownership is preserved. Reads and employee actions use
      // verified aliases; an email join must never rewrite ownership at startup.
    })().catch((error) => {
      tablePromise = null;
      throw error;
    });
  }
  await tablePromise;
}

async function ensureColumn(pool: Pool, table: string, column: string, definition: string): Promise<void> {
  const [rows] = await pool.execute<any[]>(
    `SELECT 1 FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME=? LIMIT 1`,
    [table, column],
  );
  if (!rows.length) await pool.execute(`ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${definition}`);
}

async function ensureIndex(pool: Pool, table: string, index: string, columns: string): Promise<void> {
  const [rows] = await pool.execute<any[]>(
    `SELECT 1 FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND INDEX_NAME=? LIMIT 1`,
    [table, index],
  );
  if (!rows.length) await pool.execute(`CREATE INDEX \`${index}\` ON \`${table}\` ${columns}`);
}

/**
 * An employee-facing user may begin a scheduled field-work day from their current
 * location. The server, rather than the mobile client, owns this exception so
 * an arbitrary employee cannot bypass the office attendance boundary.
 */
export async function getFieldVisitRemoteCheckInEligibility(
  pool: Pool,
  employeeId: string,
  scheduledDate: string,
  companyId: string,
  role: string = 'employee',
  nowMs = Date.now(),
): Promise<{
  remoteCheckInAllowed: boolean;
  visitCount: number;
  reason: 'available' | 'not_open' | 'remote_window_expired' | 'no_active_visit';
  remoteCheckInOpensAt: string | null;
  remoteCheckInExpiresAt: string | null;
}> {
  if (!employeeId || !companyId || !/^\d{4}-\d{2}-\d{2}$/.test(scheduledDate)) {
    return { remoteCheckInAllowed: false, visitCount: 0, reason: 'no_active_visit', remoteCheckInOpensAt: null, remoteCheckInExpiresAt: null };
  }
  await ensureTables(pool);
  const { aliases } = await recoverAccountIdentity(pool, employeeId);
  const [rows] = await pool.execute<any[]>(
    `SELECT scheduled_date, scheduled_time
     FROM lff_place_assignments
     WHERE employee_id IN (${aliases.map(() => '?').join(',')}) AND company_id=? AND scheduled_date=? AND status IN ('pending','in_progress')
     ORDER BY scheduled_time ASC, queue_order ASC, created_at ASC`,
    [...aliases, companyId, scheduledDate],
  );
  const visitCount = rows.length;
  if (!visitCount) {
    return { remoteCheckInAllowed: false, visitCount: 0, reason: 'no_active_visit', remoteCheckInOpensAt: null, remoteCheckInExpiresAt: null };
  }
  const policies = rows.map((row) => evaluateVisitSchedulePolicy(
    role,
    toSqlDateKey(row.scheduled_date),
    toSqlTime(row.scheduled_time),
    nowMs,
  ));
  const allowed = policies.find((policy) => policy.remoteCheckInAllowed);
  if (allowed) {
    return {
      remoteCheckInAllowed: true,
      visitCount,
      reason: 'available',
      remoteCheckInOpensAt: role === 'salesperson' ? null : allowed.directionsAvailableAt,
      remoteCheckInExpiresAt: role === 'salesperson' ? null : allowed.scheduledAt,
    };
  }
  const upcoming = policies.find((policy) => policy.reason === 'not_open');
  return {
    remoteCheckInAllowed: false,
    visitCount,
    reason: upcoming ? 'not_open' : 'remote_window_expired',
    remoteCheckInOpensAt: upcoming?.directionsAvailableAt ?? null,
    remoteCheckInExpiresAt: upcoming?.scheduledAt ?? policies.at(-1)?.scheduledAt ?? null,
  };
}

function mapAssignment(row: Record<string, unknown>) {
  return {
    assignmentId: String(row.id || ''),
    companyId: String(row.company_id || ''),
    employeeId: String(row.employee_id || ''),
    assignedBy: String(row.assigned_by || ''),
    placeId: String(row.place_id || ''),
    placeName: String(row.place_name || 'Assigned place'),
    placeAddress: String(row.place_address || ''),
    latitude: Number(row.latitude),
    longitude: Number(row.longitude),
    queueOrder: Number(row.queue_order || 0),
    scheduledDate: toSqlDateKey(row.scheduled_date),
    scheduledTime: toSqlTime(row.scheduled_time),
    executionDate: row.execution_date ? toSqlDateKey(row.execution_date) : null,
    notes: String(row.notes || ''),
    status: String(row.status || 'pending'),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at || ''),
    arrivedAt: row.arrived_at instanceof Date ? row.arrived_at.toISOString() : row.arrived_at ? String(row.arrived_at) : null,
    startedAt: row.started_at instanceof Date ? row.started_at.toISOString() : row.started_at ? String(row.started_at) : null,
    completedAt: row.completed_at instanceof Date ? row.completed_at.toISOString() : row.completed_at ? String(row.completed_at) : null,
    arrivalLocation: row.arrival_latitude == null || row.arrival_longitude == null ? null : {
      latitude: Number(row.arrival_latitude),
      longitude: Number(row.arrival_longitude),
      accuracy: row.arrival_accuracy == null ? null : Number(row.arrival_accuracy),
    },
    completionLocation: row.completion_latitude == null || row.completion_longitude == null ? null : {
      latitude: Number(row.completion_latitude),
      longitude: Number(row.completion_longitude),
      accuracy: row.completion_accuracy == null ? null : Number(row.completion_accuracy),
    },
  };
}

function toSqlDateKey(value: unknown): string {
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.toISOString().slice(0, 10);
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(String(value || ''));
  return match?.[1] || '';
}

function toSqlTime(value: unknown): string {
  const match = /^(\d{2}:\d{2})/.exec(String(value || ''));
  return match?.[1] || '09:00';
}

function formatIstDateTime(value: string | null): string {
  if (!value) return 'the assigned visit window';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return 'the assigned visit window';
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit',
  }).format(date);
}

type VisitEvidenceResult =
  | { ok: true; sample: VisitLocationEvidence; distanceMetres: number }
  | { ok: false; code: string; message: string; distanceMetres: number | null };

/**
 * Require multiple recent, precise, non-mocked fixes whose complete accuracy
 * circles fit inside the visit geofence. Expanding the geofence for weak GPS
 * would let a distant employee appear to have arrived, so uncertainty makes
 * this check stricter instead of more permissive.
 */
export function validateVisitEvidence(
  samples: VisitLocationEvidence[],
  destination: { latitude: unknown; longitude: unknown },
  nowMs = Date.now(),
): VisitEvidenceResult {
  const ordered = [...samples].sort((left, right) => Date.parse(left.capturedAt) - Date.parse(right.capturedAt));
  if (ordered.length < VISIT_MIN_EVIDENCE_SAMPLES || ordered.some((sample) => !isVisitEvidenceFresh(sample, nowMs))) {
    return { ok: false, code: 'VISIT_GPS_STALE', message: 'Get a fresh GPS lock at the assigned destination and retry.', distanceMetres: null };
  }
  if (ordered.some((sample) => sample.mocked)) {
    return { ok: false, code: 'VISIT_MOCK_LOCATION', message: 'Disable mock location before confirming this visit.', distanceMetres: null };
  }
  const sampleWindowMs = Date.parse(ordered.at(-1)!.capturedAt) - Date.parse(ordered[0].capturedAt);
  if (sampleWindowMs < VISIT_MIN_SAMPLE_WINDOW_MS) {
    return { ok: false, code: 'VISIT_GPS_UNSTABLE', message: 'Wait a few seconds for stable GPS verification and retry.', distanceMetres: null };
  }
  const target = { latitude: Number(destination.latitude), longitude: Number(destination.longitude) };
  if (!Number.isFinite(target.latitude) || !Number.isFinite(target.longitude)) {
    return { ok: false, code: 'VISIT_DESTINATION_INVALID', message: 'The assigned destination is invalid. Ask your supervisor to update it.', distanceMetres: null };
  }
  let latestDistance = 0;
  for (const sample of ordered) {
    const distance = haversineMetres(sample, target);
    latestDistance = distance;
    if (distance + sample.accuracy > VISIT_GEOFENCE_RADIUS_METRES) {
      return {
        ok: false,
        code: 'VISIT_LOCATION_REQUIRED',
        message: `Move securely inside the ${VISIT_GEOFENCE_RADIUS_METRES}-metre destination geofence and wait for precise GPS.`,
        distanceMetres: Math.round(distance),
      };
    }
  }
  return { ok: true, sample: ordered.at(-1)!, distanceMetres: Math.round(latestDistance) };
}

async function probe(baseValue: string, path: string): Promise<boolean> {
  const base = baseValue.trim().replace(/\/$/, '');
  if (!base) return false;
  try {
    const token = (process.env.GEOSPATIAL_API_TOKEN || '').trim();
    const response = await fetch(`${base}${path}`, {
      headers: token ? { authorization: `Bearer ${token}` } : undefined,
      signal: AbortSignal.timeout(3_000),
    });
    return response.ok;
  } catch {
    return false;
  }
}

function toSqlDate(value: string): Date {
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) throw new Error('invalid_date');
  return parsed;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : 'Geospatial service request failed.';
}
