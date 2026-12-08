import React, { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import Ionicons from '@expo/vector-icons/Ionicons';
import { useAppTheme } from '@/contexts/ThemeContext';

/** Presentation only. Submission still obtains its own fresh verified fix. */
export function AttendanceLocationDetails({ evidence, savedLocation }: { evidence: string; savedLocation: string | null }) {
  const { colors } = useAppTheme();
  const [expanded, setExpanded] = useState(false);
  return <View style={styles.container}>
    <Pressable accessibilityRole="button" accessibilityLabel="Location details" accessibilityState={{ expanded }} onPress={() => setExpanded(value => !value)} style={styles.toggle}>
      <Ionicons name="locate-outline" size={16} color={colors.primary} />
      <Text style={[styles.label, { color: colors.textSecondary }]}>Location details</Text>
      <Ionicons name={expanded ? 'chevron-up' : 'chevron-down'} size={15} color={colors.textSecondary} />
    </Pressable>
    {expanded ? <View style={[styles.details, { backgroundColor: colors.surfaceSecondary, borderColor: colors.borderLight }]}>
      <Text style={[styles.copy, { color: colors.textSecondary }]}>{evidence || 'Waiting for current location evidence.'}</Text>
      {savedLocation ? <Text style={[styles.copy, { color: colors.textSecondary }]}>Last saved GPS: {savedLocation}</Text> : null}
      <Text style={[styles.copy, { color: colors.textSecondary }]}>Check-in and checkout verify a fresh location before saving.</Text>
    </View> : null}
  </View>;
}
const styles = StyleSheet.create({
  container: { marginBottom: 10 },
  toggle: { minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 7 },
  label: { flex: 1, fontSize: 12, fontWeight: '600' },
  details: { borderRadius: 10, borderWidth: 1, padding: 12, gap: 6 },
  copy: { fontSize: 12, lineHeight: 18 },
});
