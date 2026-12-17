import { nextScheduleDate, scheduleDate, scheduleDayStart } from './scheduleTime';

export type ReportPeriod = 'today' | 'last7days' | 'last30days' | 'custom' | 'latest';

function isCivilDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(Date.parse(`${value}T00:00:00Z`))
    && nextScheduleDate(value, 0) === value;
}

export function reportDateRange(
  period: ReportPeriod | undefined,
  timezone: string,
  now: Date,
  customStartDate?: string,
  customEndDate?: string,
): { startDate: Date; endDate: Date } | null {
  const today = scheduleDate(now, timezone);
  let start = today;
  let end = today;
  if (period === 'custom' && customStartDate && customEndDate) {
    if (!isCivilDate(customStartDate) || !isCivilDate(customEndDate) || customStartDate > customEndDate) {
      return null;
    }
    start = customStartDate;
    end = customEndDate;
  } else if (period === 'last7days') {
    start = nextScheduleDate(today, -6);
  } else if (period === 'last30days' || !period) {
    start = nextScheduleDate(today, -29);
  } else if (period === 'latest') {
    start = nextScheduleDate(today, -1);
  }

  return {
    startDate: scheduleDayStart(start, timezone),
    endDate: scheduleDayStart(nextScheduleDate(end), timezone),
  };
}
