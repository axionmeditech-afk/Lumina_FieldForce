import {rememberConfirmedCheckout} from './attendance-checkout-cleanup';
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Crypto from "expo-crypto";
import type { AppUser, AttendanceCheckPayload, AttendanceRecord, AttendanceShift, CompanyProfile, Geofence, UserAccessRequest, UserRole } from "@/lib/types";
import Constants from "expo-constants";
import {
  getApiToken,
  getAttendanceQueue,
  getOrCreateDeviceId,
  getSettings,
  setApiToken,
  setPendingApiToken,
  setAttendanceQueue,
  getCurrentUser,
  addAttendance,
  setCheckedIn,
} from "@/lib/storage";
import { notifyAutoCheckoutSynced } from "./attendance-notifications";
import { beginGlobalLoading } from "@/lib/global-loading";

const FALLBACK_API_BASE = "http://localhost:5000/api";
const RELEASE_FALLBACK_API_BASE = "https://lumina-fieldforce-api.onrender.com/api";
const RELEASE_SECONDARY_API_BASE = "https://lumina-fieldforce.onrender.com/api";

interface QueueItem {
  type: "checkin" | "checkout";
  payload: AttendanceCheckPayload;
  queuedAt?: string;
}

let queueMutation: Promise<unknown> = Promise.resolve();
function updateQueue(update: (items: QueueItem[]) => QueueItem[]): Promise<void> {
  const operation = queueMutation.then(async () => {
    const current = await getAttendanceQueue<QueueItem>();
    await setAttendanceQueue(update(current));
  });
  queueMutation = operation.catch(() => undefined);
  return operation;
}
let queueFlush: Promise<void> | null = null;

export interface DolibarrUser {
  id?: number | string;
  rowid?: number | string;
  user_id?: number | string;
  firstname?: string;
  lastname?: string;
  name?: string;
  login?: string;
  email?: string;
  zip?: string;
  town?: string;
  address?: string;
  statut?: number | string;
  status?: number | string;
  companyId?: string;
  companyName?: string;
  assignedCompanyIds?: string[];
  admin?: boolean | number | string | null;
  employee?: boolean | number | string | null;
  role?: UserRole;
  employeeCategory?: "on_field" | "fixed_location" | string | null;
  employee_category?: "on_field" | "fixed_location" | string | null;
  department?: string;
  phone?: string;
  branch?: string;
}

export type AutoCheckoutPolicy = { enabled: boolean };

export interface RemoteStateResponse<T> {
  key: string;
  value: T | null;
  updatedAt: string | null;
  source?: string | null;
}

const PUBLIC_API_PATH_PATTERNS = [
  /^\/health\b/i,
  /^\/auth\/(login|token|register|access-request)\b/i,
  /^\/salaries\b/i,
];

export class ApiAuthRequiredError extends Error {
  readonly code = "api_auth_required" as const;

  constructor(message = "API session token is missing. Sign in online to enable backend sync.") {
    super(message);
    this.name = "ApiAuthRequiredError";
  }
}

export function isApiAuthRequiredError(error: unknown): error is ApiAuthRequiredError {
  return (
    error instanceof ApiAuthRequiredError ||
    (error instanceof Error &&
      (error.name === "ApiAuthRequiredError" ||
        (typeof (error as { code?: unknown }).code === "string" &&
          (error as { code?: string }).code === "api_auth_required")))
  );
}

export class DeviceSessionLockedError extends Error {
  readonly code = "device_session_locked" as const;

  constructor(message = "This account is already signed in on another device. Sign out from the previous device before signing in here.") {
    super(message);
    this.name = "DeviceSessionLockedError";
  }
}

export class ApiSessionInvalidError extends Error {
  readonly code = "api_session_invalid" as const;

  constructor(message = "Session is no longer active. Please sign in again.") {
    super(message);
    this.name = "ApiSessionInvalidError";
  }
}

export function isApiSessionInvalidError(error: unknown): error is ApiSessionInvalidError {
  return (
    error instanceof ApiSessionInvalidError ||
    (error instanceof Error &&
      (error.name === "ApiSessionInvalidError" ||
        (typeof (error as { code?: unknown }).code === "string" &&
          (error as { code?: string }).code === "api_session_invalid")))
  );
}

export function isDeviceSessionLockedError(error: unknown): error is DeviceSessionLockedError {
  return (
    error instanceof DeviceSessionLockedError ||
    (error instanceof Error &&
      (error.name === "DeviceSessionLockedError" ||
        (typeof (error as { code?: unknown }).code === "string" &&
          (error as { code?: string }).code === "device_session_locked")))
  );
}

function isDeviceSessionLockedMessage(message: string): boolean {
  return /already (?:active|signed in) on another device|(?:log|sign) ?out from (?:that|the previous) device/i.test(message);
}

function isPublicApiPath(path: string): boolean {
  return PUBLIC_API_PATH_PATTERNS.some((pattern) => pattern.test(path));
}

function isProtectedApiPath(path: string): boolean {
  return !isPublicApiPath(path);
}

function isPrivateOrLocalHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase();
  if (!host) return false;
  if (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host.endsWith(".local")
  ) {
    return true;
  }

  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!ipv4) return false;
  const octets = ipv4.slice(1).map((value) => Number(value));
  if (octets.some((part) => Number.isNaN(part) || part < 0 || part > 255)) {
    return false;
  }

  const [a, b] = octets;
  if (a === 10) return true;
  if (a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function toApiBaseUrls(rawUrl: string): string[] {
  const cleaned = rawUrl.trim().replace(/\/+$/, "");
  if (!cleaned) return [];

  const hasProtocol = /^https?:\/\//i.test(cleaned);
  const normalizedInput = hasProtocol ? cleaned : `https://${cleaned}`;
  let parsed: URL;
  try {
    parsed = new URL(normalizedInput);
  } catch {
    return [];
  }

  const isPrivateHost = isPrivateOrLocalHost(parsed.hostname);
  const pathWithoutSlash = parsed.pathname.replace(/\/+$/, "");
  const hasApiSuffix = /\/api$/i.test(pathWithoutSlash);
  const basePath = hasApiSuffix ? pathWithoutSlash : `${pathWithoutSlash || ""}/api`;

  const allowedProtocol =
    parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.protocol : "https:";
  const protocols: Array<"http:" | "https:"> = isPrivateHost
    ? ["http:", "https:"]
    : allowedProtocol === "http:"
      ? ["http:"]
      : ["https:"];

  const candidates = new Set<string>();
  for (const protocol of protocols) {
    const next = new URL(parsed.toString());
    next.protocol = protocol;
    next.pathname = basePath;
    next.search = "";
    next.hash = "";
    candidates.add(next.toString().replace(/\/+$/, ""));
  }

  return Array.from(candidates);
}

function isPrivateApiBaseUrl(value: string): boolean {
  const cleaned = value.trim();
  if (!cleaned) return false;
  try {
    const parsed = new URL(cleaned);
    return isPrivateOrLocalHost(parsed.hostname);
  } catch {
    return false;
  }
}

function getExpoLanApiBaseUrl(): string | null {
  const hostUriCandidates = [
    Constants.expoConfig?.hostUri,
    (Constants as any)?.expoGoConfig?.debuggerHost,
    (Constants as any)?.manifest?.debuggerHost,
    (Constants as any)?.manifest2?.extra?.expoGo?.debuggerHost,
  ];

  for (const hostUri of hostUriCandidates) {
    if (typeof hostUri !== "string" || !hostUri.trim()) continue;
    const host = hostUri.split(":")[0]?.trim();
    if (!host) continue;
    return `http://${host}:5000/api`;
  }
  return null;
}

export async function getApiBaseUrlCandidates(): Promise<string[]> {
  const settings = await getSettings();
  const settingsUrl = (settings.backendApiUrl || "").trim();
  const envUrl = (
    process.env.EXPO_PUBLIC_API_URL ||
    process.env.EXPO_PUBLIC_BACKEND_URL ||
    process.env.EXPO_PUBLIC_DOMAIN ||
    ""
  ).trim();
  const candidates = new Set<string>();
  const expoLanApiBase = getExpoLanApiBaseUrl();
  const isExpoDevRuntime =
    __DEV__ ||
    Constants.appOwnership === "expo" ||
    Boolean(Constants.expoConfig?.hostUri);
  const envApiBases = envUrl ? toApiBaseUrls(envUrl) : [];
  const publicHttpsEnvApiBases = envApiBases.filter((base) => {
    try {
      const parsed = new URL(base);
      return parsed.protocol === "https:" && !isPrivateApiBaseUrl(base);
    } catch {
      return false;
    }
  });
  const publicHttpsSettingsApiBases = settingsUrl
    ? toApiBaseUrls(settingsUrl).filter((base) => {
        try {
          const parsed = new URL(base);
          return parsed.protocol === "https:" && !isPrivateApiBaseUrl(base);
        } catch {
          return false;
        }
      })
    : [];

  // If a public HTTPS backend is configured, hard-pin to public API bases even in Expo/dev.
  // This avoids stale LAN/localhost settings hijacking production traffic inside preview builds.
  if (publicHttpsEnvApiBases.length > 0) {
    return [...new Set([...publicHttpsEnvApiBases, RELEASE_FALLBACK_API_BASE, RELEASE_SECONDARY_API_BASE, ...publicHttpsSettingsApiBases])];
  }

  // In production, prefer a user-provided public HTTPS API base if available.
  if (!isExpoDevRuntime) {
    if (publicHttpsSettingsApiBases.length > 0) {
      return [...new Set([RELEASE_FALLBACK_API_BASE, RELEASE_SECONDARY_API_BASE, ...publicHttpsSettingsApiBases])];
    }
    return [RELEASE_FALLBACK_API_BASE, RELEASE_SECONDARY_API_BASE];
  }

  // In dev runtime keep env URL first, but still allow LAN/localhost fallback.
  for (const publicApiBase of publicHttpsEnvApiBases) {
    candidates.add(publicApiBase);
  }

  // Production hard-pin fallback: if env API URL exists, use only HTTPS variants.
  if (!isExpoDevRuntime && envApiBases.length > 0) {
    const httpsOnly = envApiBases.filter((base) => {
      try {
        return new URL(base).protocol === "https:";
      } catch {
        return false;
      }
    });
    if (httpsOnly.length > 0) {
      return httpsOnly;
    }
  }

  if (isExpoDevRuntime && expoLanApiBase) {
    candidates.add(expoLanApiBase);
  }

  if (settingsUrl) {
    const settingsApiBases = toApiBaseUrls(settingsUrl);
    for (const settingsApiBase of settingsApiBases) {
      if (!isExpoDevRuntime && isPrivateApiBaseUrl(settingsApiBase)) continue;
      candidates.add(settingsApiBase);
    }
  }

  for (const envApiBase of envApiBases) {
    if (!isExpoDevRuntime && isPrivateApiBaseUrl(envApiBase)) continue;
    candidates.add(envApiBase);
  }

  if (isExpoDevRuntime) {
    candidates.add(FALLBACK_API_BASE);
  }
  return Array.from(candidates);
}

function buildHeaders(token: string | null, extra?: HeadersInit): HeadersInit {
  return {
    "Content-Type": "application/json",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...extra,
  };
}

function parseJsonBody(text: string): { parsed: unknown | null; isValid: boolean } {
  const trimmed = text.trim();
  if (!trimmed) {
    return { parsed: null, isValid: true };
  }
  try {
    return { parsed: JSON.parse(text), isValid: true };
  } catch {
    return { parsed: null, isValid: false };
  }
}

function buildBodyPreview(text: string): string {
  const trimmed = text.trim().replace(/\s+/g, " ");
  if (!trimmed) return "";
  return trimmed.length > 140 ? `${trimmed.slice(0, 140)}...` : trimmed;
}

let cachedLastWorkingApiBase: string | null = null;

/** Share only a configured, recently successful host with tracking requests. */
export async function getPreferredApiBaseUrlCandidates(): Promise<string[]> {
  const bases = await getApiBaseUrlCandidates();
  return cachedLastWorkingApiBase && bases.includes(cachedLastWorkingApiBase)
    ? [cachedLastWorkingApiBase, ...bases.filter(base => base !== cachedLastWorkingApiBase)] : bases;
}

class ApiHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null = null,
    readonly details: Record<string, unknown> | null = null,
  ) { super(message); }
}

export class AutoCheckoutDisabledError extends Error {
  readonly code = "AUTO_CHECKOUT_DISABLED" as const;
  constructor(message: string) { super(message); this.name = "AutoCheckoutDisabledError"; }
}

export function isAutoCheckoutDisabledError(error: unknown): error is AutoCheckoutDisabledError {
  return error instanceof AutoCheckoutDisabledError || (
    error instanceof Error &&
    (error as { code?: unknown }).code === "AUTO_CHECKOUT_DISABLED"
  );
}

type ApiRequestInit = RequestInit & {
  authToken?: string;
  expectedUserId?: string;
  skipGlobalLoading?: boolean;
  allowMutationFallback?: boolean;
};

async function fetchJson<T>(path: string, init: ApiRequestInit = {}): Promise<T> {
  const { skipGlobalLoading, allowMutationFallback, expectedUserId, authToken, ...requestInit } = init;
  let requestToken: string | null | undefined;
  const assertOwner = async () => {
    if (expectedUserId && (await getCurrentUser())?.id !== expectedUserId) throw new Error('Account changed. Reopen attendance and retry.');
    if (expectedUserId && requestToken !== undefined && await getApiToken() !== requestToken) throw new Error('Session changed. Reopen attendance and retry.');
  };
  const endGlobalLoading = skipGlobalLoading ? () => {} : beginGlobalLoading();
  try {
  let apiBases = await getPreferredApiBaseUrlCandidates();
  const token = authToken || await getApiToken();
  requestToken = token;
  await assertOwner();
  const headers = buildHeaders(token, init.headers);
  const networkFailures: string[] = [];
  const applicationFailures: string[] = [];
  const authenticationFailures: Array<{ apiBase: string; message: string }> = [];
  const isAuthRoute = /^\/auth\/(login|token|register|access-request)\b/i.test(path);
  if (!token && !isAuthRoute && isProtectedApiPath(path)) {
    throw new ApiAuthRequiredError();
  }

  if (
    requestInit.method &&
    !["GET", "HEAD"].includes(requestInit.method.toUpperCase()) &&
    !allowMutationFallback
  ) {
    apiBases = apiBases.slice(0, 1);
  }
  for (const apiBase of apiBases) {
    await assertOwner();
    if (requestInit.signal?.aborted) {
      throw new Error("Request aborted.");
    }
    const url = `${apiBase}${path}`;
    try {
      const response = await fetch(url, {
        ...requestInit,
        headers,
      });
      const text = await response.text();
      await assertOwner();
      const contentType = response.headers.get("content-type") || "";
      const { parsed, isValid } = parseJsonBody(text);
      if (!response.ok) {
        const messageFromJson =
          parsed && typeof parsed === "object" && "message" in parsed
            ? String((parsed as { message?: unknown }).message ?? "")
            : "";
        const normalized = (messageFromJson || text || "").toLowerCase();
        const isTokenError =
          response.status === 401 &&
          /invalid or expired token|missing authorization bearer token|missing authorization/i.test(
            normalized
          );
        const isSessionInvalid =
          Boolean(token) &&
          !isAuthRoute &&
          (response.status === 401 || response.status === 403 || response.status === 404) &&
          /session|not authenticated|user not found|user inactive|access request|pending admin approval|rejected by admin|no longer active|disabled/i.test(
            messageFromJson || text || ""
          );

        if (isTokenError || isSessionInvalid) {
          // A release can have more than one API base for availability. Never
          // destroy a valid local session because one Render service restarted,
          // has a different JWT secret, or temporarily lost its DB connection.
          // Only invalidate after every available backend definitively rejects
          // the same token.
          authenticationFailures.push({
            apiBase,
            message:
              messageFromJson ||
              (isTokenError
                ? "Session token was rejected."
                : "Session is no longer active. Please sign in again."),
          });
          continue;
        }

        if (isAuthRoute && response.status === 503 && messageFromJson) {
          const details = parsed as Record<string, unknown>;
          throw new ApiHttpError(messageFromJson, 503, typeof details.code === 'string' ? details.code : null, details);
        }

        const shouldTryNextBase =
          response.status === 404 ||
          response.status === 502 ||
          response.status === 503 ||
          response.status === 504;
        if (shouldTryNextBase) {
          const failureBody = buildBodyPreview(messageFromJson || text || "");
          applicationFailures.push(
            `${apiBase} -> HTTP ${response.status}: ${failureBody || "empty body"}`
          );
          continue;
        }
        const errorDetails = parsed && typeof parsed === "object"
          ? parsed as Record<string, unknown>
          : null;
        const errorCode = typeof errorDetails?.code === "string" ? errorDetails.code : null;
        throw new ApiHttpError(messageFromJson || text || `HTTP ${response.status}`, response.status, errorCode, errorDetails);
      }
      if (!isValid) {
        const preview = buildBodyPreview(text);
        const inferredType =
          contentType.split(";")[0] ||
          (preview.startsWith("<") ? "text/html" : "text/plain");
        applicationFailures.push(
          `${apiBase} -> Expected JSON but received ${inferredType}${preview ? `: ${preview}` : ""}`
        );
        continue;
      }
      cachedLastWorkingApiBase = apiBase;
      return (parsed ?? null) as T;
    } catch (error) {
      if (requestInit.signal?.aborted) {
        throw error instanceof Error ? error : new Error("Request aborted.");
      }
      const message =
        error instanceof Error ? error.message : "Request failed unexpectedly.";
      if (/network request failed|failed to fetch|econn|enotfound|timed out|ssl|certificate/i.test(message.toLowerCase())) {
        networkFailures.push(`${apiBase} -> ${message}`);
        continue;
      }
      throw error instanceof Error ? error : new Error(message);
    }
  }

  if (
    token &&
    !isAuthRoute &&
    authenticationFailures.length > 0 &&
    authenticationFailures.length === apiBases.length
  ) {
    if (await getApiToken() === token) await setApiToken(null, token);
    throw new ApiSessionInvalidError(
      authenticationFailures[authenticationFailures.length - 1]?.message ||
        "Session is no longer active. Please sign in again."
    );
  }
  for (const failure of authenticationFailures) {
    applicationFailures.push(`${failure.apiBase} -> Authentication: ${failure.message}`);
  }

  if (networkFailures.length > 0) {
    const appPart = applicationFailures.length ? ` | API: ${applicationFailures.join(" | ")}` : "";
    throw new Error(`Backend request failed. Tried: ${networkFailures.join(" | ")}${appPart}`);
  }
  if (applicationFailures.length > 0) {
    throw new Error(`Backend request rejected across API bases. Tried: ${applicationFailures.join(" | ")}`);
  }
  throw new Error("Backend request failed.");
  } finally {
    endGlobalLoading();
  }
}

interface AuthRequestOptions {
  throwOnError?: boolean;
  token?: string;
  timeoutMs?: number;
  throwOnDeviceLock?: boolean;
  throwOnInvalidSession?: boolean;
  replaceSession?: boolean;
}

export interface AccessRequestPayload {
  name: string;
  email: string;
  password: string;
  companyName: string;
  role?: UserRole;
  department?: string;
  branch?: string;
  phone?: string;
  pincode?: string;
}

async function fetchJsonWithTimeout<T>(
  path: string,
  init: ApiRequestInit,
  timeoutMs: number
): Promise<T> {
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const request = fetchJson<T>(path, {
      ...init,
      signal: controller.signal,
    });
    const hardTimeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new Error(
          `Backend did not respond within ${Math.ceil(timeoutMs / 1000)} seconds. Check your connection and retry.`
        ));
      }, timeoutMs);
    });
    // AbortController alone can leave a release APK waiting forever inside
    // React Native fetch. Promise.race guarantees that attendance and the
    // directions preflight always return control to the screen.
    return await Promise.race([request, hardTimeout]);
  } catch (error) {
    if (timedOut) {
      throw new Error(
        `Backend did not respond within ${Math.ceil(timeoutMs / 1000)} seconds. Check your connection and retry.`
      );
    }
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function getRemoteState<T>(
  key: string,
  options?: { skipGlobalLoading?: boolean }
): Promise<RemoteStateResponse<T>> {
  const encodedKey = encodeURIComponent(key);
  return fetchJson<RemoteStateResponse<T>>(`/state/${encodedKey}`, {
    method: "GET",
    skipGlobalLoading: options?.skipGlobalLoading,
  });
}

export async function setRemoteState<T>(key: string, value: T): Promise<void> {
  const encodedKey = encodeURIComponent(key);
  await fetchJson<Record<string, unknown>>(`/state/${encodedKey}`, {
    method: "PUT",
    body: JSON.stringify({ value }),
  });
}

export async function issueApiToken(
  identifier: string,
  password: string,
  options?: AuthRequestOptions
): Promise<string | null> {
  const timeoutMs = Math.max(300, options?.timeoutMs ?? 90_000);
  const cleanIdentifier = identifier.trim();
  if (!cleanIdentifier) {
    return null;
  }
  const deviceId = await getOrCreateDeviceId();
  const payload = cleanIdentifier.includes("@")
    ? { email: cleanIdentifier, password, deviceId, replaceSession: options?.replaceSession === true }
    : {
        email: cleanIdentifier,
        login: cleanIdentifier,
        username: cleanIdentifier,
        password,
        deviceId,
        replaceSession: options?.replaceSession === true,
      };
  try {
    const result = await fetchJsonWithTimeout<{ token: string }>(
      "/auth/token",
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
      timeoutMs
    );
    if (typeof result?.token !== 'string' || !result.token.trim()) throw new Error('Sign-in did not return a session token.');
    await setPendingApiToken(result.token);
    return result.token;
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (options?.throwOnDeviceLock && isDeviceSessionLockedMessage(message)) {
      throw new DeviceSessionLockedError(message);
    }
    if (options?.throwOnError) throw error;
    return null;
  }
}

export async function getAuthenticatedApiUser(
  options?: AuthRequestOptions
): Promise<AppUser | null> {
  const timeoutMs = Math.max(400, options?.timeoutMs ?? 30_000);
  try {
    const response = await fetchJsonWithTimeout<{ user: AppUser }>(
      "/auth/me",
      { method: "GET", authToken: options?.token },
      timeoutMs
    );
    return response.user;
  } catch (error) {
    if (options?.throwOnInvalidSession && isApiSessionInvalidError(error)) {
      throw error;
    }
    return null;
  }
}

export async function logoutApiSession(options?: AuthRequestOptions): Promise<void> {
  const timeoutMs = Math.max(300, options?.timeoutMs ?? 1800);
  try {
    const deviceId = await getOrCreateDeviceId();
    await fetchJsonWithTimeout<{ ok: boolean }>(
      "/auth/logout",
      {
        method: "POST",
        body: JSON.stringify({ deviceId }),
      },
      timeoutMs
    );
  } catch {
    // Local logout should continue even when backend is unreachable.
  }
}

export async function submitAccessRequestToBackend(
  payload: AccessRequestPayload,
  options?: AuthRequestOptions
): Promise<{ ok: boolean; message?: string; request?: UserAccessRequest } | null> {
  const timeoutMs = Math.max(400, options?.timeoutMs ?? 90_000);
  try {
    return await fetchJsonWithTimeout<{ ok: boolean; message?: string; request?: UserAccessRequest }>(
      "/auth/access-request",
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
      timeoutMs
    );
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : "Access request failed.",
    };
  }
}

export async function getAdminAccessRequests(
  status?: UserAccessRequest["status"]
): Promise<UserAccessRequest[]> {
  const query = status ? `?status=${encodeURIComponent(status)}` : "";
  return fetchJson<UserAccessRequest[]>(`/admin/access-requests${query}`, {
    method: "GET",
  });
}

export async function reviewAdminAccessRequest(payload: {
  requestId: string;
  action: "approved" | "rejected";
  role?: UserRole;
  companyIds?: string[];
  companyProfiles?: Array<{ id: string; name: string; primaryBranch?: string }>;
  managerId?: string;
  managerName?: string;
  stockistId?: string;
  stockistName?: string;
  comment?: string;
}): Promise<UserAccessRequest> {
  return fetchJson<UserAccessRequest>(
    `/admin/access-requests/${encodeURIComponent(payload.requestId)}/review`,
    {
      method: "POST",
      body: JSON.stringify({
        action: payload.action,
        role: payload.role,
        companyIds: payload.companyIds,
        companyProfiles: payload.companyProfiles,
        managerId: payload.managerId,
        managerName: payload.managerName,
        stockistId: payload.stockistId,
        stockistName: payload.stockistName,
        comment: payload.comment,
      }),
    }
  );
}

export async function getCompanyProfilesRemote(): Promise<CompanyProfile[]> {
  return fetchJson<CompanyProfile[]>("/companies", {
    method: "GET",
    cache: "no-store",
  });
}

export async function createCompanyProfileRemote(
  payload: Partial<CompanyProfile> & { name: string }
): Promise<CompanyProfile> {
  return fetchJson<CompanyProfile>("/companies", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export async function updateCompanyProfileRemote(
  companyId: string,
  payload: Partial<CompanyProfile>
): Promise<CompanyProfile> {
  return fetchJson<CompanyProfile>(`/companies/${encodeURIComponent(companyId)}`, {
    method: "PUT",
    body: JSON.stringify(payload),
  });
}

export async function getUserGeofences(userId: string): Promise<Geofence[]> {
  return fetchJsonWithTimeout<Geofence[]>(
    `/geofences/user/${encodeURIComponent(userId)}`,
    { method: "GET" },
    8000
  );
}

export async function getCompanyGeofences(companyId?: string | null): Promise<Geofence[]> {
  const query = companyId ? `?companyId=${encodeURIComponent(companyId)}` : "";
  return fetchJsonWithTimeout<Geofence[]>(`/geofences${query}`, { method: "GET" }, 10000);
}

export async function createGeofence(payload: Partial<Geofence>): Promise<Geofence> {
  return fetchJson<Geofence>("/geofences", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export async function updateGeofence(zoneId: string, payload: Partial<Geofence>): Promise<Geofence> {
  return fetchJson<Geofence>(`/geofences/${encodeURIComponent(zoneId)}`, {
    method: "PUT",
    body: JSON.stringify(payload),
  });
}

let attendanceRevision = 0;

async function submitAttendanceAction(type: "checkin" | "checkout", payload: AttendanceCheckPayload): Promise<AttendanceRecord> {
  const key = `@attendance_request:${payload.userId}:${type}${type === "checkout" && payload.activeAttendanceId ? ":" + payload.activeAttendanceId : ""}`;
  attendanceRevision++;
  const automatic = payload.actionSource === "geofence_exit";
  const saved = automatic ? null : await AsyncStorage.getItem(key);
  const requestId = saved || payload.requestId || Crypto.randomUUID();
  if (!automatic) await AsyncStorage.setItem(key, requestId);
  try {
    const record = await fetchJsonWithTimeout<AttendanceRecord>(`/attendance/${type}`, {
      method: "POST", skipGlobalLoading: automatic, allowMutationFallback: true,
      expectedUserId: payload.userId,
      body: JSON.stringify({ ...payload, requestId }),
    }, automatic ? 30000 : 45000);
    if (type === "checkout" && payload.activeAttendanceId) await rememberConfirmedCheckout(payload.userId, payload.activeAttendanceId);
    if (!automatic) await AsyncStorage.removeItem(key);
    return record;
  } catch (error) {
    if (automatic && error instanceof ApiHttpError && error.code === "AUTO_CHECKOUT_DISABLED") {
      if (payload.requestId) await removeQueuedAttendanceAction(type, payload.requestId);
      throw new AutoCheckoutDisabledError(error.message);
    }
    if (!automatic && error instanceof ApiHttpError && error.status >= 400 && error.status < 500) await AsyncStorage.removeItem(key);
    throw error;
  } finally { attendanceRevision++; }
}

export async function attendanceCheckIn(payload: AttendanceCheckPayload): Promise<AttendanceRecord> {
  return submitAttendanceAction("checkin", payload);
}
export async function attendanceCheckOut(payload: AttendanceCheckPayload): Promise<AttendanceRecord> {
  return submitAttendanceAction("checkout", payload);
}

export async function enqueueAttendanceAction(
  type: "checkin" | "checkout",
  payload: AttendanceCheckPayload
): Promise<AttendanceCheckPayload> {
  const requestId = payload.requestId || Crypto.randomUUID();
  let storedPayload = { ...payload, requestId };
  await updateQueue(queue => {
    const existing = queue.find(entry => entry.type === type && entry.payload.requestId === requestId);
    if (existing && payload.actionSource === "geofence_exit") {
      storedPayload = { ...existing.payload, requestId };
      return queue;
    }
    return [...queue.filter(entry => !(entry.type === type && entry.payload.requestId === requestId)), {
      type, payload: storedPayload, queuedAt: new Date().toISOString(),
    }];
  });
  return storedPayload;
}

export async function removeQueuedAttendanceAction(
  type: "checkin" | "checkout",
  requestId: string
): Promise<void> {
  await updateQueue(queue => queue.filter(entry => !(entry.type === type && entry.payload.requestId === requestId)));
}

export async function getCompanyAttendanceToday(
  companyId?: string,
  date?: string,
  allCompanies = false,
): Promise<AttendanceRecord[]> {
  const params: string[] = [];
  if (companyId) params.push(`company_id=${encodeURIComponent(companyId)}`);
  if (date) params.push(`date=${encodeURIComponent(date)}`);
  if (allCompanies) params.push("allCompanies=1");
  const query = params.length > 0 ? `?${params.join("&")}` : "";
  return fetchJsonWithTimeout<AttendanceRecord[]>(`/attendance/company/today${query}`, { method: "GET", skipGlobalLoading: true }, 25000);
}

export interface MapplsPlaceSuggestion {
  id: string;
  label: string;
  address: string | null;
  latitude: number | null;
  longitude: number | null;
  eloc: string | null;
}

export interface MapplsPlaceSearchResponse {
  provider: "mappls";
  mode: "autosuggest" | "text";
  query: string;
  suggestions: MapplsPlaceSuggestion[];
  source: string | null;
  error: string | null;
}

export async function searchMapplsAutosuggest(
  query: string,
  opts?: {
    latitude?: number | null;
    longitude?: number | null;
    region?: string | null;
    limit?: number;
  }
): Promise<MapplsPlaceSearchResponse> {
  const params = new URLSearchParams({ query: query.trim() });
  if (typeof opts?.latitude === "number" && typeof opts?.longitude === "number") {
    params.set("latitude", String(opts.latitude));
    params.set("longitude", String(opts.longitude));
    params.set("location", `${opts.latitude},${opts.longitude}`);
  }
  if (opts?.region) params.set("region", opts.region);
  if (typeof opts?.limit === "number" && Number.isFinite(opts.limit)) {
    params.set("limit", String(Math.max(1, Math.min(20, Math.floor(opts.limit)))));
  }
  return fetchJson<MapplsPlaceSearchResponse>(`/mappls/places/autosuggest?${params.toString()}`, {
    method: "GET",
  });
}

export async function searchMapplsTextSearch(
  query: string,
  opts?: {
    latitude?: number | null;
    longitude?: number | null;
    region?: string | null;
    limit?: number;
  }
): Promise<MapplsPlaceSearchResponse> {
  const params = new URLSearchParams({ query: query.trim() });
  if (typeof opts?.latitude === "number" && typeof opts?.longitude === "number") {
    params.set("latitude", String(opts.latitude));
    params.set("longitude", String(opts.longitude));
    params.set("location", `${opts.latitude},${opts.longitude}`);
  }
  if (opts?.region) params.set("region", opts.region);
  if (typeof opts?.limit === "number" && Number.isFinite(opts.limit)) {
    params.set("limit", String(Math.max(1, Math.min(20, Math.floor(opts.limit)))));
  }
  return fetchJson<MapplsPlaceSearchResponse>(`/mappls/places/text-search?${params.toString()}`, {
    method: "GET",
  });
}

const MAX_QUEUE_RETRIES = 5;
const MAX_AUTO_CHECKOUT_QUEUE_AGE_MS = 30 * 60 * 60 * 1000;

export async function flushAttendanceQueue(): Promise<void> {
  if (queueFlush) return queueFlush;
  queueFlush = flushAttendanceQueueOnce().finally(() => { queueFlush = null; });
  return queueFlush;
}

async function flushAttendanceQueueOnce(): Promise<void> {
  const settings = await getSettings();
  if (settings.offlineMode === "true") {
    return;
  }

  await queueMutation;
  const currentUser = await getCurrentUser();
  if (!currentUser || !await getApiToken()) return;
  const queue = await getAttendanceQueue<QueueItem & { _retries?: number }>();
  if (!queue.length) return;

  for (let index = 0; index < queue.length; index += 1) {
    const entry = queue[index];
    if (entry.payload.userId !== currentUser.id) continue;
    const retries = entry._retries ?? 0;
    const automatic = entry.type === "checkout" && entry.payload.actionSource === "geofence_exit";
    if (!automatic && settings.autoSync === "false") continue;
    const queuedAtMs = Date.parse(entry.queuedAt || "");
    const tooOld =
      automatic &&
      Number.isFinite(queuedAtMs) &&
      Date.now() - queuedAtMs > MAX_AUTO_CHECKOUT_QUEUE_AGE_MS;
    // Manual items are short-lived to prevent accidental stale submissions. Automatic
    // geofence checkout is bounded by age instead, because it may need to sync when
    // the employee opens the app later after poor network/background restrictions.
    if ((!automatic && retries >= MAX_QUEUE_RETRIES) || tooOld) {
      if (!automatic && entry.payload.requestId) await removeQueuedAttendanceAction(entry.type, entry.payload.requestId);
      // Keep expired automatic evidence for recovery/review instead of discarding it.
      continue;
    }
    try {
      if (entry.type === "checkin") {
        await attendanceCheckIn(entry.payload);
      } else {
        const record = await attendanceCheckOut(entry.payload);
        await addAttendance(record);
        // Keep the idempotent queue entry until local cleanup succeeds. A delayed
        // prior-shift acknowledgement cannot stop a replacement tracker/navigation
        // or overwrite its checked-in flag.
        const applies = await import("./field-tracking/attendance-lifecycle")
          .then(({ stopFieldTrackingForCheckOut }) => stopFieldTrackingForCheckOut(entry.payload.userId, entry.payload.activeAttendanceId));
        if (applies && (await getCurrentUser())?.id === entry.payload.userId) await setCheckedIn(false);
        if (automatic && applies) await notifyAutoCheckoutSynced({ detectedAt: entry.payload.capturedAtClient }).catch(console.warn);
      }
      if (entry.payload.requestId) await removeQueuedAttendanceAction(entry.type, entry.payload.requestId);
    } catch (error) {
      if (isAutoCheckoutDisabledError(error)) {
        // The admin policy keeps attendance open. The stale exit was removed.
        continue;
      }
      await updateQueue(items => items.map(item => item.type === entry.type && item.payload.requestId === entry.payload.requestId
        ? { ...item, _retries: retries + 1 } : item));
      console.warn("Attendance sync pending", error instanceof Error ? error.message : error);
      break;
    }
  }
}


// --- Users ---
export async function getMyAutoCheckoutPolicyRemote(): Promise<AutoCheckoutPolicy> {
  const result = await fetchJsonWithTimeout<AutoCheckoutPolicy>("/attendance/auto-checkout-policy", { method: "GET", cache: "no-store", skipGlobalLoading: true }, 8000);
  if (typeof result?.enabled !== "boolean") throw new Error("Server returned an invalid auto-checkout setting.");
  const user = await getCurrentUser();
  if (user?.id) await AsyncStorage.setItem(`@auto_checkout_policy:${user.id}`, result.enabled ? "1" : "0");
  return result;
}

export async function getCachedAutoCheckoutPolicy(): Promise<AutoCheckoutPolicy> {
  const user = await getCurrentUser();
  const value = user?.id ? await AsyncStorage.getItem(`@auto_checkout_policy:${user.id}`) : null;
  return { enabled: value !== "0" };
}

export async function getAdminAutoCheckoutPoliciesRemote(): Promise<Record<string, boolean>> {
  const result = await fetchJson<{ policies: Record<string, boolean> }>("/admin/auto-checkout-policies", { method: "GET", cache: "no-store" });
  if (!result?.policies || typeof result.policies !== "object") throw new Error("Server returned invalid auto-checkout settings.");
  return result.policies;
}

export async function saveAdminAutoCheckoutPolicyRemote(userId: string, enabled: boolean): Promise<AutoCheckoutPolicy> {
  const saved = await fetchJson<AutoCheckoutPolicy>(`/admin/auto-checkout-policies/${encodeURIComponent(userId)}`, {
    method: "PUT", body: JSON.stringify({ enabled }),
  });
  if (saved?.enabled !== enabled) throw new Error("Auto-checkout setting did not persist. Please update the server and retry.");
  const policies = await getAdminAutoCheckoutPoliciesRemote();
  if (policies[userId] !== enabled) throw new Error("Auto-checkout setting was not retained in the database.");
  return saved;
}

export async function getAdminTrackingPoliciesRemote(): Promise<Record<string, boolean>> {
  const result = await fetchJson<{ policies: Record<string, boolean> }>("/admin/tracking-policies", { method: "GET", cache: "no-store" });
  if (!result?.policies || typeof result.policies !== "object") throw new Error("Server returned invalid tracking settings.");
  return result.policies;
}

export async function saveAdminTrackingPolicyRemote(userId: string, enabled: boolean): Promise<void> {
  const saved = await fetchJson<{ enabled: boolean }>(`/admin/tracking-policies/${encodeURIComponent(userId)}`, {
    method: "PUT", body: JSON.stringify({ enabled }),
  });
  if (saved?.enabled !== enabled) throw new Error("Tracking setting did not persist. Please retry.");
  const policies = await getAdminTrackingPoliciesRemote();
  const canonicalId = /^dolibarr_(\d+)$/i.exec(userId)?.[1] || userId;
  if (policies[canonicalId] !== enabled && policies[userId] !== enabled) {
    throw new Error("Tracking setting was not retained in the database.");
  }
}

export async function getUsersRemote(options?: { companyId?: string | null; allCompanies?: boolean }): Promise<DolibarrUser[]> {
  const params = new URLSearchParams();
  if (options?.companyId) params.set("companyId", options.companyId);
  if (options?.allCompanies) params.set("allCompanies", "1");
  const query = params.toString();
  const data = await fetchJson<{ items?: DolibarrUser[] }>(`/users${query ? `?${query}` : ""}`, { method: "GET", cache: "no-store" });
  return Array.isArray(data.items) ? data.items : [];
}

export async function deleteUserRemote(
  userId: string,
  payload?: {
    requestId?: string;
    email?: string | null;
    login?: string | null;
    companyId?: string | null;
    name?: string | null;
  }
): Promise<{ ok: boolean; deleted?: { id?: string; email?: string | null; name?: string | null } }> {
  return fetchJson(`/users/${encodeURIComponent(userId)}`, {
    method: "DELETE",
    body: JSON.stringify({
      requestId: payload?.requestId,
      email: payload?.email || undefined,
      login: payload?.login || undefined,
      companyId: payload?.companyId || undefined,
      name: payload?.name || undefined,
    }),
  });
}

export async function resetUserSessionRemote(
  userId: string,
  payload?: {
    requestId?: string;
    email?: string | null;
    login?: string | null;
    name?: string | null;
  }
): Promise<{ ok: boolean; reset?: { id?: string; email?: string | null; name?: string | null } }> {
  return fetchJson(`/users/${encodeURIComponent(userId)}/reset-session`, {
    method: "POST",
    body: JSON.stringify({
      requestId: payload?.requestId,
      email: payload?.email || undefined,
      login: payload?.login || undefined,
      name: payload?.name || undefined,
    }),
  });
}

export async function updateUserAccessRemote(
  userId: string,
  payload: {
    email?: string | null;
    login?: string | null;
    name?: string | null;
    role: UserRole;
    companyIds: string[];
    autoCheckoutEnabled: boolean;
    trackingEnabled: boolean;
  }
): Promise<{ ok: boolean; warning?: string; user?: DolibarrUser & { autoCheckoutEnabled?: boolean; trackingEnabled?: boolean } }> {
  return fetchJson(`/users/${encodeURIComponent(userId)}/access`, {
    method: "PATCH",
    body: JSON.stringify(payload),
  });
}

export async function getAttendanceStatus(date?: string): Promise<{ records: AttendanceRecord[]; active: AttendanceRecord | null }> {
  const owner = await getCurrentUser();
  const revision = attendanceRevision;
  let status = await fetchJsonWithTimeout<{ records: AttendanceRecord[]; active: AttendanceRecord | null }>(
    `/attendance/status${date ? `?date=${encodeURIComponent(date)}` : ""}`,
    { method: "GET", skipGlobalLoading: true, expectedUserId: owner?.id },
    35000,
  );
  if (!status.active) {
    // Older deployed servers scoped `active` to the currently selected
    // workspace. Recover the authenticated user's real open session from the
    // unscoped history endpoint so a workspace switch can never strand an
    // employee in an uncloseable check-in. The server-side status route now
    // returns this directly, but this fallback keeps the APK compatible while
    // a rolling Render deployment is still replacing instances.
    const currentUser = owner;
    if (currentUser?.id) {
      const history = await fetchJsonWithTimeout<AttendanceRecord[]>(
        `/attendance/history?user_id=${encodeURIComponent(currentUser.id)}&limit=50`,
        { method: "GET", skipGlobalLoading: true, expectedUserId: owner?.id },
        12000,
      ).catch(() => []);
      const latestCheckIn = history
        .filter((record) => record.type === "checkin")
        .sort((left, right) => Date.parse(right.timestamp) - Date.parse(left.timestamp))[0] ?? null;
      const hasLaterCheckout = latestCheckIn
        ? history.some((record) => record.type === "checkout" && (!latestCheckIn.companyId || !record.companyId || record.companyId === latestCheckIn.companyId) && Date.parse(record.timestamp) >= Date.parse(latestCheckIn.timestamp))
        : false;
      if (latestCheckIn && !hasLaterCheckout) status = { ...status, active: latestCheckIn };
    }
  }
  // The backend is the attendance source of truth. Keeping the scoped local
  // flag in sync prevents the attendance, dashboard and visit screens from
  // presenting three different states after a failed or delayed request.
  if (revision !== attendanceRevision) throw new Error('Attendance changed while loading. Refresh attendance.');
  if (!owner?.id || (await getCurrentUser())?.id !== owner.id) throw new Error('Account changed. Reload attendance.');
  await setCheckedIn(Boolean(status.active), owner.id);
  return status;
}

export async function updateAttendanceApprovalRemote(attendanceId: string, status: "approved" | "rejected", reviewerName: string, comment?: string): Promise<AttendanceRecord> {
  return fetchJson<AttendanceRecord>(`/attendance/${encodeURIComponent(attendanceId)}/approval`, {
    method: "PATCH",
    body: JSON.stringify({ status, reviewerName, comment }),
  });
}

export async function getMyAttendanceShiftRemote(): Promise<AttendanceShift | null> {
  const result = await fetchJson<{ shift: AttendanceShift | null }>("/attendance/shift", { method: "GET", cache: "no-store", skipGlobalLoading: true });
  return result.shift || null;
}

export async function getCompanyAttendanceMonth(companyId: string | undefined, month: string, allCompanies = false): Promise<AttendanceRecord[]> {
  return fetchJsonWithTimeout(`/attendance/company/today?month=${encodeURIComponent(month)}${companyId ? `&company_id=${encodeURIComponent(companyId)}` : ""}${allCompanies ? "&allCompanies=1" : ""}`, { method: "GET", skipGlobalLoading: true }, 30000);
}

export type AttendanceDeliveryStatus = {
  counts: Record<string, number>;
  items: { attendanceId: string; companyId: string | null; userId: string; status: string; attempts: number; reason: string | null }[];
};
export function getAttendanceDeliveryStatus(attendanceId?:string): Promise<AttendanceDeliveryStatus> {
  return fetchJsonWithTimeout('/attendance/delivery'+(attendanceId ? '?attendanceId='+encodeURIComponent(attendanceId) : ''), { method: 'GET', skipGlobalLoading: true, cache: 'no-store' }, 12000);
}

export type AttendanceDeliveryDecision = { requestId:string; expectedAttempts:number; action:'confirm_received' | 'retry_not_received'; evidenceReference:string; reason:string; confirmed:true };
export function reconcileAttendanceDeliveryRemote(id:string,decision:AttendanceDeliveryDecision): Promise<{ status:string;replayed:boolean;requestId:string }> {
  return fetchJsonWithTimeout(`/attendance/delivery/${encodeURIComponent(id)}/reconcile`,{ method:'POST',skipGlobalLoading:true,body:JSON.stringify(decision) },15000);
}
export type AttendanceDeliveryAudit = { requestId:string;actorId:string;action:string;evidenceReference:string;reason:string;createdAt:string };
export function getAttendanceDeliveryHistory(id:string): Promise<{ items:AttendanceDeliveryAudit[] }> {
  return fetchJsonWithTimeout(`/attendance/delivery/${encodeURIComponent(id)}/history`,{ method:'GET',skipGlobalLoading:true,cache:'no-store' },12000);
}

export type IdentityResolutionPreview={ sourceId:string;email:string;evidenceHash:string;current:{ canonicalId:string;decisionId:string;evidenceHash:string }|null;
  candidates:{ id:string;email:string }[];history:{ requestId:string;canonicalId:string;actorId:string;evidenceReference:string;reason:string;createdAt:string }[] };
export function previewIdentityResolutionRemote(sourceId:string):Promise<IdentityResolutionPreview> {
  return fetchJsonWithTimeout('/admin/identity-resolution/'+encodeURIComponent(sourceId),{ method:'GET',skipGlobalLoading:true,cache:'no-store' },15000);
}
export function saveIdentityResolutionRemote(input:{ requestId:string;sourceId:string;canonicalId:string;evidenceHash:string;expectedDecisionId:string|null;evidenceReference:string;reason:string;confirmed:true }):Promise<{ canonicalId:string;replayed:boolean }> {
  return fetchJsonWithTimeout('/admin/identity-resolution',{ method:'POST',body:JSON.stringify(input),skipGlobalLoading:true },20000);
}
export function getPushReceiptStatusRemote():Promise<{ counts:Record<string,number>;windowDays:number }> {
  return fetchJsonWithTimeout('/notifications/receipts/status',{ method:'GET',skipGlobalLoading:true,cache:'no-store' },12000);
}

export type CredentialRecoveryPreview={userId:string;login:string;email:string;generation:string;version:string|null};
export function previewUserCredentialRemote(id:string):Promise<CredentialRecoveryPreview> {
  return fetchJson(`/users/${encodeURIComponent(id)}/credentials`);
}
export function recoverUserCredentialRemote(id:string,input:{requestId:string;generation:string;expectedVersion:string|null;password:string;reason:string;confirmed:true}):Promise<{userId:string;replayed:boolean;superseded?:boolean}> {
  return fetchJson(`/users/${encodeURIComponent(id)}/credentials`,{method:'POST',body:JSON.stringify(input)});
}
