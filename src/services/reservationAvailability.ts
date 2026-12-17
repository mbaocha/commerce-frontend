import { and, eq, gte, lt, sql } from 'drizzle-orm';

import { db } from '@/libs/DB';
import type { ReservationAvailabilityInput } from '@/libs/validation/availability';
import {
  availabilitySettingsSchema,
  catalogItemsSchema,
  holidaysSchema,
} from '@/models/Schema';
import { getOrganizationTimezone } from '@/utils/whatsapp-formatting';

import { scheduleDate, scheduleInstants } from './scheduleTime';

export async function bindReservationDates<T extends Record<string, unknown>>(input: T): Promise<T> {
  const dateOnly = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
  if (!dateOnly(input.check_in) && !dateOnly(input.check_out)) {
    return input;
  }
  const organizationId = Number(input.organization_id);
  if (!Number.isSafeInteger(organizationId) || organizationId <= 0) {
    return input;
  }
  const timezone = await getOrganizationTimezone(organizationId);
  const [settings] = await db.select({ config: availabilitySettingsSchema.config })
    .from(availabilitySettingsSchema).where(eq(availabilitySettingsSchema.organizationId, organizationId)).limit(1);
  const hotel = settings?.config.hotel_settings;
  const bound = (value: unknown, clock: string) => {
    if (!dateOnly(value)) {
      return value;
    }
    const parsed = new Date(`${value}T00:00:00Z`);
    if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
      return value;
    }
    const instants = scheduleInstants(value, clock, timezone);
    return instants.length === 1 ? instants[0]!.toISOString() : value;
  };
  return {
    ...input,
    check_in: bound(input.check_in, hotel?.checkInTime ?? '14:00'),
    check_out: bound(input.check_out, hotel?.checkOutTime ?? '11:00'),
  };
}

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
      const inventory = extractNumber((room.config ?? {}).inventoryCount ?? (room.config ?? {}).inventory_count) ?? 1;
      if ((bookedRoomIds.get(room.id) ?? 0) >= inventory) {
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

  const timezone = await getOrganizationTimezone(params.organizationId);
  const arrival = scheduleDate(params.checkIn, timezone);
  const departure = scheduleDate(params.checkOut, timezone);
  const blackoutConflict = hasBlackoutConflict(config, arrival, departure);
  if (blackoutConflict) {
    return {
      type: 'blocked',
      message: 'Requested dates fall within blackout dates.',
    };
  }

  const holidayConflict = await hasHolidayConflict(
    params.organizationId,
    arrival,
    departure,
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
    SELECT catalog_item_id, COUNT(*) AS occupied
    FROM bookings
    WHERE organization_id = ${params.organizationId}
      AND booking_type IN ('room', 'reservation')
      AND status = ANY(ARRAY['pending','confirmed','upcoming','checked_in']::text[])
      AND tstzrange(starts_at, ends_at, '[)') && tstzrange(${params.checkIn}, ${params.checkOut}, '[)')
    GROUP BY catalog_item_id
  `);

  return new Map((result.rows ?? []).flatMap((row: Record<string, unknown>) => {
    const id = extractNumber(row.catalog_item_id);
    const count = extractNumber(row.occupied);
    return id === null || count === null ? [] : [[id, count] as const];
  }));
}

async function hasHolidayConflict(
  organizationId: number,
  arrival: string,
  departure: string,
) {
  const holidays = await db
    .select({ date: holidaysSchema.date })
    .from(holidaysSchema)
    .where(
      and(
        eq(holidaysSchema.organizationId, organizationId),
        gte(holidaysSchema.date, arrival),
        lt(holidaysSchema.date, departure),
      ),
    );

  return holidays.length > 0;
}

function hasBlackoutConflict(
  config: AvailabilityConfig,
  arrival: string,
  departure: string,
): boolean {
  return (config.hotel_settings?.blackoutDates ?? []).some(
    range => range?.dateFrom && range.dateFrom < departure && (range.dateTo || range.dateFrom) >= arrival,
  );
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
