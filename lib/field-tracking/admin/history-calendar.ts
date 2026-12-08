import type { FieldTrackingCalendar } from '../types';

/** Reject malformed presentation data before it replaces a usable cache. */
export function isTrackingCalendar(value: unknown): value is FieldTrackingCalendar {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const calendar = value as Record<string, unknown>;
  const validDay = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object'
    && !Array.isArray(value) && typeof (value as Record<string, unknown>).date === 'string'
    && /^\d{4}-\d{2}-\d{2}$/.test((value as Record<string, unknown>).date as string));
  const numericFields = ['sessionCount', 'shiftSeconds', 'movingSeconds', 'haltSeconds', 'haltCount',
    'distanceMetres', 'visitTotal', 'visitCompleted', 'acceptedPoints'];
  if (!Array.isArray(calendar.days) || !calendar.days.every(day => validDay(day)
    && numericFields.every(key => day[key] == null || (typeof day[key] === 'number' && Number.isFinite(day[key]) && day[key] >= 0)))) return false;
  return calendar.availability === undefined || (Array.isArray(calendar.availability)
    && calendar.availability.every(day => validDay(day) && Number.isSafeInteger(day.pointCount) && (day.pointCount as number) >= 0));
}
