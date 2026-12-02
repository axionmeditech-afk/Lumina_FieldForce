export type ThemeMode = "system" | "light" | "dark";

export interface ThemePalette {
  primary: string;
  primaryLight: string;
  secondary: string;
  accent: string;
  success: string;
  warning: string;
  danger: string;
  background: string;
  backgroundElevated: string;
  backgroundTint: string;
  surface: string;
  surfaceSecondary: string;
  glass: string;
  text: string;
  textSecondary: string;
  textTertiary: string;
  border: string;
  borderLight: string;
  tint: string;
  tabIconDefault: string;
  tabIconSelected: string;
  statusActive: string;
  statusIdle: string;
  statusOffline: string;
  cardShadow: string;
  overlay: string;
  heroStart: string;
  heroEnd: string;
}

const Colors: { light: ThemePalette; dark: ThemePalette } = {
  light: {
    primary: "#175CD3",
    primaryLight: "#EAF3FF",
    secondary: "#2E5B8F",
    accent: "#0B1E3A",
    success: "#00A870",
    warning: "#E8891A",
    danger: "#E0474C",
    background: "#F6F6F7",
    backgroundElevated: "#FFFFFF",
    backgroundTint: "#F6F6F7",
    surface: "#FFFFFF",
    surfaceSecondary: "#F1F2F3",
    glass: "rgba(255, 255, 255, 0.96)",
    text: "#181C22",
    textSecondary: "#4B5563",
    textTertiary: "#667085",
    border: "#DDE0E4",
    borderLight: "#ECEEF0",
    tint: "#175CD3",
    tabIconDefault: "#7B92AB",
    tabIconSelected: "#175CD3",
    statusActive: "#00A870",
    statusIdle: "#E8891A",
    statusOffline: "#E0474C",
    cardShadow: "rgba(8, 32, 63, 0.14)",
    overlay: "rgba(9, 20, 38, 0.45)",
    heroStart: "#175CD3",
    heroEnd: "#175CD3",
  },
  dark: {
    primary: "#63A6FF",
    primaryLight: "#1B2E47",
    secondary: "#9BC2F9",
    accent: "#E2EEFF",
    success: "#20C88F",
    warning: "#F2B45C",
    danger: "#F17D82",
    background: "#121416",
    backgroundElevated: "#191C20",
    backgroundTint: "#121416",
    surface: "#1D2024",
    surfaceSecondary: "#272B30",
    glass: "rgba(29, 32, 36, 0.96)",
    text: "#F4F5F6",
    textSecondary: "#C2C6CE",
    textTertiary: "#989FA9",
    border: "#353A42",
    borderLight: "#2C3036",
    tint: "#63A6FF",
    tabIconDefault: "#5E7598",
    tabIconSelected: "#63A6FF",
    statusActive: "#20C88F",
    statusIdle: "#F2B45C",
    statusOffline: "#F17D82",
    cardShadow: "rgba(0, 0, 0, 0.44)",
    overlay: "rgba(2, 6, 12, 0.72)",
    heroStart: "#20242A",
    heroEnd: "#20242A",
  },
};

export default Colors;
