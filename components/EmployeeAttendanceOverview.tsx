import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useAppTheme } from '@/contexts/ThemeContext';
import Ionicons from '@expo/vector-icons/Ionicons';

type Props = {
  loaded: boolean;
  checkedInAt: string | null;
  office: string;
  recordCount: number;
  syncedAt: string | null;
  error: boolean;
  onAttendance: () => void;
};

/** A snapshot summary, not a claim that GPS or a live connection is healthy. */
export function EmployeeAttendanceOverview({ loaded, checkedInAt, office, recordCount, syncedAt, error, onAttendance }: Props) {
  const { colors } = useAppTheme();
  const cached = syncedAt === 'Cached';
  const status = checkedInAt ? `Checked in since ${checkedInAt}` : loaded ? 'Checked out' : 'Checking attendance…';
  const sync = error ? 'Refresh needed' : cached ? 'Saved on this phone' : syncedAt ? `Updated ${syncedAt}` : 'Not updated yet';
  return <View style={[styles.card, { backgroundColor: colors.backgroundElevated, borderColor: colors.border }]}>
    <View style={styles.headingRow}>
      <View style={[styles.headingIcon, { backgroundColor: colors.primary + '12' }]}><Ionicons name="finger-print-outline" size={18} color={colors.primary} /></View>
      <Text style={[styles.heading, { color: colors.text }]}>My attendance</Text>
    </View>
    <Text style={[styles.status, { color: colors.text }]}>{status}</Text>
    {office ? <Text style={[styles.office, { color: colors.textSecondary }]}>{office}</Text> : null}
    {cached ? <Text style={[styles.note, { color: colors.textSecondary }]}>Saved attendance; connect to confirm the latest status.</Text> : null}
    <Pressable accessibilityRole="button" onPress={onAttendance} style={[styles.action, { backgroundColor: colors.primary }]}>
      <Text style={styles.actionText}>{checkedInAt ? 'Check out' : 'Open attendance'}</Text>
    </Pressable>
    <View style={[styles.summary, { borderColor: colors.borderLight, backgroundColor: colors.surfaceSecondary }]}>
      <View style={styles.summaryItem}>
        <Text style={[styles.label, { color: colors.textSecondary }]}>Today&apos;s records</Text>
        <Text style={[styles.value, { color: colors.text }]}>{loaded ? String(recordCount) : '—'}</Text>
      </View>
      <View style={styles.summaryItem}>
        <Text style={[styles.label, { color: colors.textSecondary }]}>Attendance update</Text>
        <Text style={[styles.value, { color: error ? colors.danger : colors.text }]}>{sync}</Text>
      </View>
    </View>
  </View>;
}

const styles = StyleSheet.create({
  card: { borderWidth: 1, borderRadius: 14, padding: 14, marginBottom: 12, gap: 8 },
  heading: { fontSize: 14, fontWeight: '600' },
  headingRow: { flexDirection: 'row', alignItems: 'center', gap: 9 },
  headingIcon: { width: 32, height: 32, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  status: { fontSize: 18, fontWeight: '700' },
  office: { fontSize: 13, lineHeight: 19 },
  note: { fontSize: 12, lineHeight: 18 },
  action: { minHeight: 48, borderRadius: 10, paddingHorizontal: 14, paddingVertical: 12, justifyContent: 'center', alignItems: 'center', marginVertical: 4 },
  actionText: { color: '#FFFFFF', fontWeight: '700', fontSize: 15 },
  summary: { borderWidth: 1, borderRadius: 10, padding: 10, flexDirection: 'row', flexWrap: 'wrap', gap: 12 },
  summaryItem: { flexGrow: 1, flexBasis: 125, minWidth: 0, gap: 3 },
  label: { fontSize: 12 },
  value: { fontSize: 13, fontWeight: '600' },
});
