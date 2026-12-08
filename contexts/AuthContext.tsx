import { stopAttendanceGeofence } from "@/lib/attendance-background";
import { stopFieldTrackingForSignOut } from "@/lib/field-tracking/tracking/tracker";
import React, { createContext, useContext, useState, useEffect, useCallback, useRef, ReactNode } from "react";
import { AppState } from "react-native";
import Constants from "expo-constants";
import type { AppUser, CompanyProfile, UserRole } from "@/lib/types";
import {
  getCurrentUser,
  logoutUser,
  seedDataIfNeeded,
  registerUser,
  deleteAuthUserByEmail,
  getCurrentCompanyProfile,
  getApiToken,
  syncBackendAuthenticatedUser,
  updateCompanyProfile,
} from "@/lib/storage";
import {
  getAuthenticatedApiUser,
  isDeviceSessionLockedError,
  isApiSessionInvalidError,
  issueApiToken,
  logoutApiSession,
  submitAccessRequestToBackend,
} from "@/lib/attendance-api";
import { clearLocalShiftReminders, unregisterEmployeePushNotifications } from "@/lib/employee-notifications";


interface SignupInput {
  name: string;
  email: string;
  password: string;
  companyName: string;
  role?: UserRole;
  department?: string;
  branch?: string;
  phone?: string;
  pincode?: string;
  industry?: string;
  headquarters?: string;
}

interface AuthContextValue {
  user: AppUser | null;
  company: CompanyProfile | null;
  isLoading: boolean;
  login: (identifier: string, password: string) => Promise<{ ok: boolean; message?: string }>;
  signup: (input: SignupInput) => Promise<{ ok: boolean; message?: string; authenticated?: boolean }>;
  updateCompany: (
    updates: Partial<Omit<CompanyProfile, "id" | "createdAt" | "updatedAt">>
  ) => Promise<CompanyProfile | null>;
  refreshSession: () => Promise<void>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AppUser | null>(null);
  const [company, setCompany] = useState<CompanyProfile | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const lastSessionValidationAtRef = useRef(0);
  const isStandaloneRuntime =
    !__DEV__ && Constants.appOwnership !== "expo" && !Constants.expoConfig?.hostUri;
  const backendAuthRequired = Boolean((process.env.EXPO_PUBLIC_API_URL || "").trim());

  const clearLocalSession = useCallback(async () => {
    await clearLocalShiftReminders().catch(console.warn);
    await stopFieldTrackingForSignOut().catch(console.warn);
    await stopAttendanceGeofence().catch(console.warn);
    await logoutUser();
    // A foreground reconciliation may have started while native shutdown yielded.
    await clearLocalShiftReminders().catch(console.warn);
    setUser(null);
    setCompany(null);
  }, []);

  const refreshSession = useCallback(async () => {
    const activeUser = await getCurrentUser();
    const token = activeUser ? await getApiToken() : null;
    // In a configured deployment, a locally cached profile is not a session.
    // This also clears sessions created by older app versions that used the
    // now-disabled offline/password fallback.
    if (activeUser && backendAuthRequired && !token) {
      await clearLocalSession();
      return;
    }
    if (activeUser && (isStandaloneRuntime || token)) {
      if (!token) {
        if (isStandaloneRuntime) {
          await clearLocalSession();
          return;
        }
      } else {
        try {
          const remoteUser = await getAuthenticatedApiUser({
            token,
            timeoutMs: isStandaloneRuntime ? 7000 : 3500,
            throwOnInvalidSession: true,
          });
          if (remoteUser) {
            const hydrated = await syncBackendAuthenticatedUser(remoteUser, token);
            setUser(hydrated);
            const activeCompany = await getCurrentCompanyProfile();
            setCompany(activeCompany);
            return;
          }
          const tokenAfterValidation = await getApiToken();
          if (!tokenAfterValidation) {
            await clearLocalSession();
            return;
          }
        } catch (error) {
          if (isApiSessionInvalidError(error)) {
            await clearLocalSession();
            return;
          }
        }
      }
    }
    setUser(activeUser);
    if (activeUser) {
      const activeCompany = await getCurrentCompanyProfile();
      setCompany(activeCompany);
    } else {
      setCompany(null);
    }
  }, [backendAuthRequired, clearLocalSession, isStandaloneRuntime]);

  useEffect(() => {
    const bootstrap = async () => {
      await seedDataIfNeeded();
      await refreshSession();
      setIsLoading(false);
    };
    void bootstrap();
  }, [refreshSession]);

  useEffect(() => {
    if (!user) return;

    const validateSessionSoon = () => {
      const now = Date.now();
      if (now - lastSessionValidationAtRef.current < 30_000) return;
      lastSessionValidationAtRef.current = now;
      void refreshSession();
    };

    const subscription = AppState.addEventListener("change", (nextState) => {
      if (nextState === "active") {
        validateSessionSoon();
      }
    });
    const interval = setInterval(validateSessionSoon, 120_000);

    return () => {
      subscription.remove();
      clearInterval(interval);
    };
  }, [refreshSession, user]);

  const login = async (identifier: string, password: string): Promise<{ ok: boolean; message?: string }> => {
    const rawIdentifier = identifier.trim();
    const normalizedIdentifier = rawIdentifier.includes("@")
      ? rawIdentifier.toLowerCase()
      : rawIdentifier;
    const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    const tokenTimeoutMs = isStandaloneRuntime ? 9000 : 4200;
    const remoteUserTimeoutMs = isStandaloneRuntime ? 7000 : 3200;
    let blockedByActiveDeviceSession = false;
    let lastErrorMessage = "Invalid email/username or password. Please try again or create an account.";
    
    const attemptToken = async (value: string): Promise<string | null> => {
      if (!value) return null;
      if (blockedByActiveDeviceSession) return null;

      const requestToken = async (): Promise<string | null> => {
        try {
          return await issueApiToken(value, password, {
            timeoutMs: tokenTimeoutMs,
            throwOnDeviceLock: true,
          });
        } catch (error) {
          if (error instanceof Error && error.message) {
            if (!/network request failed|failed to fetch|econn|enotfound|timed out/i.test(error.message)) {
              lastErrorMessage = error.message;
            }
          }
          if (isDeviceSessionLockedError(error)) {
            blockedByActiveDeviceSession = true;
            return null;
          }
          return null;
        }
      };

      let issued = await requestToken();
      if (blockedByActiveDeviceSession) {
        return null;
      }
      if (!issued) {
        await delay(isStandaloneRuntime ? 650 : 350);
        issued = await requestToken();
      }
      if (!issued && isStandaloneRuntime) {
        await delay(900);
        issued = await requestToken();
      }
      return issued;
    };

    let token = await attemptToken(normalizedIdentifier);
    if (!token && rawIdentifier && rawIdentifier !== normalizedIdentifier) {
      token = await attemptToken(rawIdentifier);
    }
    if (!token && rawIdentifier && !rawIdentifier.includes("@")) {
      token = await attemptToken(rawIdentifier.toLowerCase());
    }
    if (blockedByActiveDeviceSession) {
      return {
        ok: false,
        message:
          "This account is already signed in on another device. Sign out from that device first, then try again.",
      };
    }
    if (token) {
      let remoteUser = await getAuthenticatedApiUser({ timeoutMs: remoteUserTimeoutMs, token });
      if (!remoteUser) {
        await delay(isStandaloneRuntime ? 500 : 250);
        remoteUser = await getAuthenticatedApiUser({ timeoutMs: remoteUserTimeoutMs, token });
      }
      if (remoteUser) {
        const hydrated = await syncBackendAuthenticatedUser(remoteUser, token);
        setUser(hydrated);
        const activeCompany = await getCurrentCompanyProfile();
        setCompany(activeCompany);
        return { ok: true };
      }
    }

    if (isStandaloneRuntime || backendAuthRequired) {
      return {
        ok: false,
        message: lastErrorMessage || "Online sign-in is required. Please check backend access and try again.",
      };
    }
    return { ok: false, message: lastErrorMessage };
  };

  const signup = async (
    input: SignupInput
  ): Promise<{ ok: boolean; message?: string; authenticated?: boolean }> => {
    const result = await registerUser(input);
    if (!result.ok) {
      return { ok: false, message: result.message || "Registration failed" };
    }
    const backendResult = await submitAccessRequestToBackend(
      {
        name: input.name,
        email: input.email,
        password: input.password,
        companyName: input.companyName,
        role: input.role,
        department: input.department,
        branch: input.branch,
        phone: input.phone,
        pincode: input.pincode,
      },
      { timeoutMs: 3500 }
    );

    if (backendResult && !backendResult.ok) {
      await deleteAuthUserByEmail(input.email);
      return {
        ok: false,
        message: backendResult.message || "Signup request rejected by backend.",
        authenticated: false,
      };
    }

    // A local cache must never be allowed to create an authenticated user. The
    // backend is authoritative for every signup and approval decision.
    if (result.user) {
      await deleteAuthUserByEmail(input.email);
      return {
        ok: false,
        message: "Account setup must be completed by an administrator.",
        authenticated: false,
      };
    }

    return {
      ok: true,
      message: result.message || "Signup request submitted. Wait for admin approval.",
      authenticated: false,
    };
  };

  const updateCompany = async (
    updates: Partial<Omit<CompanyProfile, "id" | "createdAt" | "updatedAt">>
  ): Promise<CompanyProfile | null> => {
    if (!user?.companyId) return null;
    const updated = await updateCompanyProfile(user.companyId, updates);
    if (updated) {
      setCompany(updated);
      const refreshedUser = await getCurrentUser();
      setUser(refreshedUser);
    }
    return updated;
  };

  const logout = async () => {
    try {
      await unregisterEmployeePushNotifications().catch(console.warn);
      await logoutApiSession({ timeoutMs: isStandaloneRuntime ? 6000 : 1600 });
    } finally {
      await clearLocalSession();
    }
  };

  const value = { user, company, isLoading, login, signup, updateCompany, refreshSession, logout };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
}
