import { AppState } from "react-native";
import { reconcileAttendanceGeofence, retryPendingAttendanceExit } from "@/lib/attendance-background";
import { flushAttendanceQueue } from "@/lib/attendance-api";
import { ensureAttendanceNotificationChannel } from "@/lib/attendance-notifications";
import { requestMissingAppPermissions } from "@/lib/app-permissions";
import { restoreFieldTrackingForActiveAttendance } from "@/lib/field-tracking/attendance-lifecycle";
import React, { useEffect, useState } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { Stack, useRouter } from "expo-router";
import * as SplashScreen from "expo-splash-screen";
import { StatusBar } from "expo-status-bar";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { queryClient } from "@/lib/query-client";
import { AuthProvider, useAuth } from "@/contexts/AuthContext";
import { ThemeProvider, useAppTheme } from "@/contexts/ThemeContext";
import { VisitNavigationMiniCard, VisitNavigationProvider } from "@/contexts/VisitNavigationContext";
import { retireLegacyLocationTracking } from "@/lib/retire-legacy-tracking";
import {
  ensureEmployeeNotificationChannel,
  installEmployeeNotificationTapHandler,
  refreshLocalShiftReminders,
  registerEmployeePushNotifications,
} from "@/lib/employee-notifications";
import "@/lib/field-tracking/background-task";
import { useFonts } from "expo-font";
import { Inter_400Regular } from "@expo-google-fonts/inter/400Regular";
import { Inter_500Medium } from "@expo-google-fonts/inter/500Medium";
import { Inter_600SemiBold } from "@expo-google-fonts/inter/600SemiBold";
import { Inter_700Bold } from "@expo-google-fonts/inter/700Bold";
SplashScreen.preventAutoHideAsync();
function AppShell() {
  const { user } = useAuth();
  const router = useRouter();
  const userId = user?.id || "";
  useEffect(() => {
    if (!userId) return;
    let running = false;
    let disposed = false;
    // One permission sequence per signed-in app launch. Already-granted
    // permissions return immediately and never open another system prompt.
    const permissionsReady = requestMissingAppPermissions().catch((error) => {
      console.warn("Unable to complete startup permissions", error);
      return null;
    });
    const reconcile = (refreshSession = true) => {
      if (disposed || running || AppState.currentState !== "active") return;
      running = true;
      void (async () => {
        await permissionsReady;
        if (disposed || AppState.currentState !== "active") return;
        await flushAttendanceQueue().catch(console.warn);
        if (disposed || AppState.currentState !== "active") return;
        if (refreshSession) {
          // Each subsystem owns its server proof and offline safeguards. A
          // geofence/status outage must not bypass bound tracker recovery.
          await Promise.allSettled([
            reconcileAttendanceGeofence().catch(console.warn),
            restoreFieldTrackingForActiveAttendance(user).catch(console.warn),
            refreshLocalShiftReminders().catch(console.warn),
          ]);
        } else await retryPendingAttendanceExit();
      })().catch(console.warn).finally(() => { running = false; });
    };
    reconcile();
    const sub = AppState.addEventListener("change", state => { if (state === "active") reconcile(); });
    const timer = setInterval(() => reconcile(false), 30_000);
    // Admin tracking switches take effect for an already checked-in user
    // without requiring another check-in or an app restart.
    const trackingPolicyTimer = setInterval(() => {
      if (disposed || running || AppState.currentState !== "active") return;
      running = true;
      void restoreFieldTrackingForActiveAttendance(user)
        .catch((error) => console.warn("Tracking policy reconciliation pending", error))
        .finally(() => { running = false; });
    }, 60_000);
    return () => { disposed = true; sub.remove(); clearInterval(timer); clearInterval(trackingPolicyTimer); };
  }, [user, userId]);
  const { colors, isDark } = useAppTheme();
  useEffect(() => { void ensureAttendanceNotificationChannel().catch(console.warn); }, []);
  useEffect(() => { void ensureEmployeeNotificationChannel().catch(console.warn); }, []);
  useEffect(() => {
    if (!userId) return;
    const register = () => { void registerEmployeePushNotifications(userId); };
    register();
    const appStateSubscription = AppState.addEventListener("change", (state) => {
      if (state === "active") register();
    });
    let cancelled = false;
    let dispose: () => void = () => {};
    void installEmployeeNotificationTapHandler((screen, intent) => {
      if (screen === "field-visits") router.push("/(tabs)/field-visits" as never);
      else if (screen === "field-tracking") router.push("/(tabs)/field-tracking" as never);
      else if (screen === "attendance") router.push({ pathname: "/(tabs)/attendance", params: intent ? { intent } : {} } as never);
      else router.push("/(tabs)" as never);
    }).then((cleanup) => {
      if (cancelled) cleanup();
      else dispose = cleanup;
    });
    return () => { cancelled = true; appStateSubscription.remove(); dispose(); };
  }, [router, userId]);
  useEffect(() => { void retireLegacyLocationTracking().catch(console.warn); }, []);
  return <GestureHandlerRootView style={{ flex: 1, backgroundColor: colors.background }}>
    <VisitNavigationProvider userId={user?.id || null}>
      <StatusBar style={isDark ? "light" : "dark"} />
      <Stack screenOptions={{ headerShown: false }}>
        <Stack.Screen name="index" /><Stack.Screen name="login" /><Stack.Screen name="(tabs)" />
      </Stack>
      <VisitNavigationMiniCard />
    </VisitNavigationProvider>
  </GestureHandlerRootView>;
}
export default function RootLayout() {
  const [fontsLoaded] = useFonts({
    Inter_400Regular,
    Inter_500Medium,
    Inter_600SemiBold,
    Inter_700Bold,
  });
  const [fallbackReady, setFallbackReady] = useState(false);
  const appReady = fontsLoaded || fallbackReady;

  useEffect(() => {
    const fallback = setTimeout(() => setFallbackReady(true), 4000);
    return () => clearTimeout(fallback);
  }, []);

  useEffect(() => {
    if (appReady) {
      SplashScreen.hideAsync();
    }
  }, [appReady]);

  if (!appReady) return null;

  return (
    <ThemeProvider>
      <ErrorBoundary>
        <QueryClientProvider client={queryClient}>
          <AuthProvider>
            <AppShell />
          </AuthProvider>
        </QueryClientProvider>
      </ErrorBoundary>
    </ThemeProvider>
  );
}
