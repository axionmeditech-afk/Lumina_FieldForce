import React, { type ReactNode } from "react";
import { View, type ViewStyle } from "react-native";
import { useAppTheme } from "@/contexts/ThemeContext";

export function AppCanvas({ children, style }: { children: ReactNode; style?: ViewStyle }) {
  const { colors } = useAppTheme();
  return <View style={[{ flex: 1, backgroundColor: colors.background }, style]}>{children}</View>;
}
