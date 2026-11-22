import { and, eq, gte, lt, sql } from 'drizzle-orm';

import { db } from '@/libs/DB';
import type { ReservationAvailabilityInput } from '@/libs/validation/availability';
import {
  availabilitySettingsSchema,
  catalogItemsSchema,
  holidaysSchema,
} from '@/models/Schema';

const HOUR_IN_MS = 1000 * 60 * 60;

type AvailabilityConfig = typeof availabilitySettingsSchema.$inferSelect['config'];

type AvailabilityCheckResult =
  | { type: 'violation'; message: string }
  | { type: 'blocked'; message: string }
  | { type: 'ok' };

export type ReservationAvailabilityRoom = {
  id: number;
  name: string;
  price_per_night: number | null;
  currency: string | null;
  max_occupancy: number | null;
  extras: Array<{
    id: number;
    name: string;
    price: number | null;
    charge_type?: string | null;
  }>;
  images: string[];
  config?: Record<string, unknown>;
};

export type ReservationAvailabilityResult =
  | {
    violation: string;
    rooms: never[];
    message?: undefined;
  }
  | {
    violation?: undefined;
    rooms: ReservationAvailabilityRoom[];
    message?: string;
  };

export async function findAvailableReservations(
  params: ReservationAvailabilityInput,
): Promise<ReservationAvailabilityResult> {
  const availabilityCheck = await ensureAvailabilityRules(params);
  if (availabilityCheck.type === 'violation') {
    return {
      violation: availabilityCheck.message,
      rooms: [],
    };
  }

  if (availabilityCheck.type === 'blocked') {
    return {
      rooms: [],
      message: availabilityCheck.message,
    };
  }

  const rooms = await getActiveRoomTypes(params.organizationId);
  if (rooms.length === 0) {
    return {
      rooms: [],
      message: 'No active room types found for this organization.',
    };
  }

  const bookedRoomIds = await getBookedRoomIds(params);
  const extras = await getActiveExtras(params.organizationId);

  const availableRooms = rooms
    .filter((room) => {
      if (bookedRoomIds.has(room.id)) {
        return false;
      }

      const config = (room.config ?? {}) as Record<string, unknown>;
      const maxGuests = extractNumber(config.maxGuests ?? config.max_occupancy);

      if (maxGuests !== null && maxGuests < params.guests) {
        return false;
      }

      return true;
    })
    .map<ReservationAvailabilityRoom>((room) => {
      const config = (room.config ?? {}) as Record<string, unknown>;
      const maxGuests = extractNumber(config.maxGuests ?? config.max_occupancy);
      const pricePerNight = extractNumber(config.pricePerNight ?? config.price_per_night);
      const currency = typeof config.currency === 'string'
        ? config.currency
        : typeof config.currency === 'number'
          ? String(config.currency)
          : null;

      const roomExtras = extras
        .filter(extra => extra.appliesToAll || extra.applicableRooms.has(room.id))
        .map(extra => ({
          id: extra.id,
          name: extra.name,
          price: extra.price,
          charge_type: extra.chargeType ?? null,
        }));

      return {
        id: room.id,
        name: room.name,
        price_per_night: pricePerNight,
        currency,
        max_occupancy: maxGuests,
        extras: roomExtras,
        images: Array.isArray(config.images) ? config.images.filter(isString) : [],
        config,
      };
    });

  return {
    rooms: availableRooms,
    message: availableRooms.length === 0 ? 'No available rooms for the requested period.' : undefined,
  };
}

async function ensureAvailabilityRules(
  params: ReservationAvailabilityInput,
): Promise<AvailabilityCheckResult> {
  const [settings] = await db
    .select()
    .from(availabilitySettingsSchema)
    .where(eq(availabilitySettingsSchema.organizationId, params.organizationId))
    .limit(1);

  if (!settings) {
    return { type: 'ok' };
  }

  const config = settings.config as AvailabilityConfig;
  const now = new Date();
  const diffHours = (params.checkIn.getTime() - now.getTime()) / HOUR_IN_MS;

  const earliest = extractNumber(config?.booking_rules?.earliestBookingHours);
  if (earliest !== null && diffHours < earliest) {
    return {
      type: 'violation',
      message: `Bookings must be made at least ${earliest} hours in advance.`,
    };
  }

  const latest = extractNumber(config?.booking_rules?.latestBookingHours);
  if (latest !== null && latest > 0 && diffHours > latest) {
    return {
      type: 'violation',
      message: `Bookings can only be made up to ${latest} hours ahead.`,
    };
  }

  const blackoutConflict = hasBlackoutConflict(config, params.checkIn, params.checkOut);
  if (blackoutConflict) {
    return {
      type: 'blocked',
      message: 'Requested dates fall within blackout dates.',
    };
  }

  const holidayConflict = await hasHolidayConflict(
    params.organizationId,
    params.checkIn,
    params.checkOut,
  );
  if (holidayConflict) {
    return {
      type: 'blocked',
      message: 'Requested dates fall within organization holidays.',
    };
  }

  return { type: 'ok' };
}

async function getActiveRoomTypes(organizationId: number) {
  const rooms = await db
    .select()
    .from(catalogItemsSchema)
    .where(
      and(
        eq(catalogItemsSchema.organizationId, organizationId),
        eq(catalogItemsSchema.type, 'reservation'),
        eq(catalogItemsSchema.canonicalKey, 'room'),
        eq(catalogItemsSchema.isActive, true),
      ),
    );

  return rooms;
}

async function getActiveExtras(organizationId: number) {
  const extras = await db
    .select()
    .from(catalogItemsSchema)
    .where(
      and(
        eq(catalogItemsSchema.organizationId, organizationId),
        eq(catalogItemsSchema.type, 'reservation'),
        eq(catalogItemsSchema.canonicalKey, 'extra'),
        eq(catalogItemsSchema.isActive, true),
      ),
    );

  return extras.map((extra) => {
    const config = (extra.config ?? {}) as Record<string, unknown>;
    const appliesToAll = Boolean(config.appliesToAll ?? config.applies_to_all);
    const applicableRoomsRaw = Array.isArray(config.applicableRooms)
      ? config.applicableRooms
      : Array.isArray(config.applicable_rooms)
        ? config.applicable_rooms
        : [];
    const applicableRooms = new Set<number>(
      applicableRoomsRaw
        .map(value => extractNumber(value))
        .filter((value): value is number => value !== null),
    );

    return {
      id: extra.id,
      name: extra.name,
      price: extractNumber(config.price),
      chargeType: typeof config.chargeType === 'string'
        ? config.chargeType
        : typeof config.charge_type === 'string'
          ? config.charge_type
          : null,
      appliesToAll,
      applicableRooms,
    };
  });
}

async function getBookedRoomIds(params: ReservationAvailabilityInput) {
  const result = await db.execute(sql`
    SELECT DISTINCT catalog_item_id
    FROM bookings
    WHERE organization_id = ${params.organizationId}
      AND booking_type = 'reservation'
      AND status = ANY(ARRAY['pending','confirmed','checked_in']::text[])
      AND tstzrange(starts_at, ends_at, '[)') && tstzrange(${params.checkIn}, ${params.checkOut}, '[)')
  `);

  return new Set<number>(
    (result.rows ?? [])
      .map((row: Record<string, unknown>) => extractNumber(row.catalog_item_id))
      .filter((value): value is number => value !== null),
  );
}

async function hasHolidayConflict(
  organizationId: number,
  checkIn: Date,
  checkOut: Date,
) {
  const startDate = startOfDay(checkIn);
  const endDate = startOfDay(checkOut);
  const startDateStr = startDate.toISOString().slice(0, 10);
  const endDateStr = endDate.toISOString().slice(0, 10);

  const holidays = await db
    .select({ date: holidaysSchema.date })
    .from(holidaysSchema)
    .where(
      and(
        eq(holidaysSchema.organizationId, organizationId),
        gte(holidaysSchema.date, startDateStr),
        lt(holidaysSchema.date, endDateStr),
      ),
    );

  return holidays.length > 0;
}

function hasBlackoutConflict(
  config: AvailabilityConfig,
  checkIn: Date,
  checkOut: Date,
) {
  const blackoutDates = config?.hotel_settings?.blackoutDates ?? [];
  if (!Array.isArray(blackoutDates) || blackoutDates.length === 0) {
    return false;
  }

  const requestStart = startOfDay(checkIn);
  const requestEnd = startOfDay(checkOut);

  return blackoutDates.some((range) => {
    if (!range?.dateFrom) {
      return false;
    }

    const start = parseDate(range.dateFrom);
    const end = range.dateTo ? addDays(parseDate(range.dateTo), 1) : addDays(start, 1);

    return rangesOverlap(requestStart, requestEnd, start, end);
  });
}

function startOfDay(date: Date) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function addDays(date: Date, days: number) {
  return new Date(date.getTime() + days * 24 * HOUR_IN_MS);
}

function parseDate(value: string) {
  return new Date(`${value}T00:00:00.000Z`);
}

function rangesOverlap(
  startA: Date,
  endA: Date,
  startB: Date,
  endB: Date,
) {
  return startA < endB && startB < endA;
}

function extractNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim() !== '' && !Number.isNaN(Number(value))) {
    return Number(value);
  }
  return null;
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}
