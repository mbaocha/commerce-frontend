export function getEarlyCheckIn(scheduled: Date, now: number, timezone: string) {
  const instant = scheduled.getTime();
  if (!Number.isFinite(instant) || now >= instant) {
    return null;
  }
  return {
    scheduledCheckInDate: scheduled,
    checkInTime: new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(scheduled),
  };
}
