const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

function scheduleFormatter(timeZone: string) {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
}

export function bookingHours(value: unknown): number | null {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) {
    return null;
  }
  const hours = Number(value);
  return Number.isFinite(hours) ? hours : null;
}

function scheduleWallTime(formatter: Intl.DateTimeFormat, instant: number): string {
  const parts = Object.fromEntries(formatter.formatToParts(instant).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`;
}

export function scheduleDate(instant: Date, timezone: string): string {
  return scheduleWallTime(scheduleFormatter(timezone), instant.getTime()).slice(0, 10);
}

export function nextScheduleDate(date: string, days = 1): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);
}

export function scheduleMinutes(clock: unknown): number | null {
  if (typeof clock !== 'string' || !/^\d{2}:\d{2}(?::\d{2})?$/.test(clock)) {
    return null;
  }
  const [hour, minute, second = 0] = clock.split(':').map(Number);
  if (hour === undefined || minute === undefined || hour > 24 || minute > 59 || second > 59
    || (hour === 24 && (minute || second))) {
    return null;
  }
  return hour * 60 + minute + second / 60;
}

export function scheduleInstants(date: string, clock: string, timezone: string): Date[] {
  const minute = scheduleMinutes(clock);
  if (minute === null || minute >= 1440) {
    return [];
  }
  const local = `${date}T${clock.length === 5 ? `${clock}:00` : clock}`;
  const wall = Date.parse(`${local}Z`);
  if (!Number.isFinite(wall)) {
    return [];
  }
  const formatter = scheduleFormatter(timezone);
  const candidates = new Set<number>();
  for (const sample of [wall - DAY, wall, wall + DAY]) {
    const projected = scheduleWallTime(formatter, sample);
    const candidate = wall - (Date.parse(`${projected}Z`) - sample);
    if (scheduleWallTime(formatter, candidate) === local) {
      candidates.add(candidate);
    }
  }
  return [...candidates].sort((a, b) => a - b).map(value => new Date(value));
}

export function scheduleDayStart(date: string, timezone: string): Date {
  const midnight = scheduleInstants(date, '00:00', timezone)[0];
  if (midnight) {
    return midnight;
  }
  // Some zones advance at midnight or skip an entire civil date.
  let before = Date.parse(`${date}T00:00:00Z`) - DAY;
  let after = before + 2 * DAY;
  while (after - before > 1) {
    const middle = Math.floor((before + after) / 2);
    if (scheduleDate(new Date(middle), timezone) < date) {
      before = middle;
    } else {
      after = middle;
    }
  }
  return new Date(after);
}

export function scheduleIntervalFits(
  start: Date,
  end: Date,
  date: string,
  timezone: string,
  open: number,
  close: number,
  breakStart?: number | null,
  breakEnd?: number | null,
): boolean {
  if (end <= start) {
    return false;
  }
  const first = start.getTime();
  const last = end.getTime() - 1;
  const formatter = scheduleFormatter(timezone);
  const firstWall = scheduleWallTime(formatter, first);
  const lastWall = scheduleWallTime(formatter, last);
  const localMinute = (value: number, wall = scheduleWallTime(formatter, value)) => {
    const [hour = 0, minute = 0, second = 0] = wall.slice(11).split(':').map(Number);
    return hour * 60 + minute + (second + ((value % 1000 + 1000) % 1000) / 1000) / 60;
  };
  const offset = (wall: string, instant: number) => Date.parse(`${wall}Z`) - Math.floor(instant / 1000) * 1000;
  if (firstWall.slice(0, 10) !== date || lastWall.slice(0, 10) !== date) {
    return false;
  }
  const firstMinute = localMinute(first, firstWall);
  const lastMinute = localMinute(last, lastWall);
  if (offset(firstWall, first) === offset(lastWall, last)) {
    return firstMinute >= open && lastMinute < close
      && !(breakStart != null && breakEnd != null && breakStart < breakEnd
        && firstMinute < breakEnd && lastMinute >= breakStart);
  }
  // On a transition, check both sides of each minute boundary in elapsed time.
  for (let instant = first; instant <= last; instant = Math.floor(instant / MINUTE) * MINUTE + MINUTE) {
    const minute = localMinute(instant);
    if (minute < open || minute >= close
      || (breakStart != null && breakEnd != null && minute >= breakStart && minute < breakEnd)) {
      return false;
    }
  }
  return lastMinute >= open && lastMinute < close
    && !(breakStart != null && breakEnd != null && lastMinute >= breakStart && lastMinute < breakEnd);
}
