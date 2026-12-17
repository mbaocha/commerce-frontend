import { randomUUID } from 'node:crypto';

import { db } from '@/libs/DB';
import {
  availabilitySettingsSchema,
  catalogItemsSchema,
  customersSchema,
  organizationsSchema,
  staffSchema,
  staffServicesSchema,
} from '@/models/Schema';

export async function createServiceBookingDbFixture(organizations: number[], fee = 0) {
  const suffix = randomUUID();
  const [organization] = await db.insert(organizationsSchema).values({
    userId: `exact-create-${suffix}`,
    businessName: 'Exact create fixture',
    bookingCodePrefix: suffix.slice(0, 8),
  }).returning();
  const organizationId = organization!.id;
  organizations.push(organizationId);

  const [customer] = await db.insert(customersSchema).values({
    organizationId,
    name: 'Exact create fixture customer',
  }).returning();
  const [service] = await db.insert(catalogItemsSchema).values({
    organizationId,
    type: 'service',
    name: 'Exact create fixture service',
    config: { durationMinutes: 30, price: 60, reservationFee: fee },
  }).returning();
  const staff = await db.insert(staffSchema).values(['Staff A', 'Staff B'].map(name => ({
    organizationId,
    name,
    role: 'stylist',
    isAvailable: true,
    workStartTime: '08:00',
    workEndTime: '18:00',
  }))).returning();
  await db.insert(staffServicesSchema).values(staff.map(member => ({
    staffId: member.id,
    serviceId: service!.id,
  })));
  const start = new Date();
  start.setUTCDate(start.getUTCDate() + 7);
  start.setUTCHours(9, 0, 0, 0);
  await db.insert(availabilitySettingsSchema).values({
    id: randomUUID(),
    organizationId,
    config: {
      business_hours: [{
        dayOfWeek: start.getUTCDay(),
        isOpen: true,
        startTime: '08:00',
        endTime: '18:00',
      }],
      booking_rules: { earliestBookingHours: 0, latestBookingHours: 24 * 14 },
      cancellation_rules: { refundType: 'none', cancelBeforeHours: 0, refundPercent: 0 },
      rescheduling_policy: { type: 'always' },
    },
  });

  const payload = {
    type: 'service' as const,
    organizationId,
    customerId: customer!.id,
    itemId: service!.id,
    staffId: null as number | null,
    startTime: start,
    expectedEndTime: new Date(start.getTime() + 30 * 60000),
    windowEndTime: null,
    addons: [],
    bookedFor: null,
  };
  return { payload, staff, options: { idempotencyKey: randomUUID() } };
}
