import { eq, inArray } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { GET as getBookingByCode } from '@/app/api/internal/bookings/[bookingCode]/route';
import { GET as searchBookingsRoute } from '@/app/api/internal/organizations/[organizationId]/bookings/search/route';
import { db } from '@/libs/DB';
import {
  INTERNAL_SERVICE_KEY_HEADER,
  setInternalAuthSecretForTests,
} from '@/libs/internalAuth';
import {
  bookingsSchema,
  catalogItemsSchema,
  customersSchema,
  organizationsSchema,
  staffSchema,
} from '@/models/Schema';

vi.mock('@/utils/whatsapp-formatting', () => ({
  getOrganizationTimezone: vi.fn(async () => 'UTC'),
  formatBookingSummaryFull: vi.fn(() => 'full'),
  formatBookingSummaryShort: vi.fn(() => 'short'),
}));

const SECRET = 'booking-search-regression-secret';
const MARKER = `search-reg-${Date.now()}`;

type FixtureIds = {
  orgId: number;
  otherOrgId: number;
  customerId: number;
  otherCustomerId: number;
  otherOrgCustomerId: number;
  catalogItemId: number;
  staffId: number;
  futurePendingId: number;
  futurePendingCode: string;
  pastPendingId: number;
  futureCancelledId: number;
};

const hasDbConfig = Boolean(process.env.DB_HOST && process.env.DB_NAME && process.env.DB_USER);

describe.skipIf(!hasDbConfig)(
  'customer-scoped booking search — subtype canonical_key regression (live DB)',
  () => {
    let fx: FixtureIds;

    beforeAll(async () => {
      setInternalAuthSecretForTests(SECRET);

      const [org] = await db
        .insert(organizationsSchema)
        .values({
          userId: `user_${MARKER}`,
          businessName: `Search Reg Org ${MARKER}`,
          bookingCodePrefix: 'SRG',
        })
        .returning({ id: organizationsSchema.id });
      if (!org) {
        throw new Error('Failed to insert primary organization fixture');
      }

      const [otherOrg] = await db
        .insert(organizationsSchema)
        .values({
          userId: `user_other_${MARKER}`,
          businessName: `Search Reg Other Org ${MARKER}`,
          bookingCodePrefix: 'SRO',
        })
        .returning({ id: organizationsSchema.id });
      if (!otherOrg) {
        throw new Error('Failed to insert other organization fixture');
      }

      const [customer] = await db
        .insert(customersSchema)
        .values({
          organizationId: org.id,
          name: 'Search Owner',
          phone: `+1555${String(Date.now()).slice(-7)}`,
        })
        .returning({ id: customersSchema.id });
      if (!customer) {
        throw new Error('Failed to insert owner customer fixture');
      }

      const [otherCustomer] = await db
        .insert(customersSchema)
        .values({
          organizationId: org.id,
          name: 'Search Sibling',
          phone: `+1556${String(Date.now()).slice(-7)}`,
        })
        .returning({ id: customersSchema.id });
      if (!otherCustomer) {
        throw new Error('Failed to insert sibling customer fixture');
      }

      const [otherOrgCustomer] = await db
        .insert(customersSchema)
        .values({
          organizationId: otherOrg.id,
          name: 'Other Org Customer',
          phone: `+1557${String(Date.now()).slice(-7)}`,
        })
        .returning({ id: customersSchema.id });
      if (!otherOrgCustomer) {
        throw new Error('Failed to insert other-org customer fixture');
      }

      // Production-shaped: type=service, canonical_key=haircut (NOT 'service')
      const [catalogItem] = await db
        .insert(catalogItemsSchema)
        .values({
          organizationId: org.id,
          type: 'service',
          canonicalKey: 'haircut',
          name: `Premium haircut ${MARKER}`,
          config: { currency: 'GBP', duration_minutes: 30 },
          isActive: true,
        })
        .returning({ id: catalogItemsSchema.id, canonicalKey: catalogItemsSchema.canonicalKey });
      if (!catalogItem) {
        throw new Error('Failed to insert haircut catalog item fixture');
      }

      expect(catalogItem.canonicalKey).toBe('haircut');

      // Preserve a staff assignment in this fixture.
      const [staff] = await db
        .insert(staffSchema)
        .values({
          organizationId: org.id,
          name: `Stylist ${MARKER}`,
          role: 'stylist',
          isAvailable: true,
        })
        .returning({ id: staffSchema.id });
      if (!staff) {
        throw new Error('Failed to insert staff fixture');
      }

      const futureStart = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
      const futureEnd = new Date(futureStart.getTime() + 30 * 60 * 1000);
      const cancelledStart = new Date(futureStart.getTime() + 2 * 60 * 60 * 1000);
      const cancelledEnd = new Date(cancelledStart.getTime() + 30 * 60 * 1000);
      const pastStart = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
      const pastEnd = new Date(pastStart.getTime() + 30 * 60 * 1000);

      const futurePendingCode = `SRG-${MARKER.slice(-6)}-FUT`;
      const bookingBase = {
        organizationId: org.id,
        customerId: customer.id,
        catalogItemId: catalogItem.id,
        bookingType: 'service' as const,
        staffId: staff.id,
        totalAmount: '34.00',
        paidAmount: '0.00',
        balanceDue: '34.00',
        meta: {},
      };

      const [futurePending] = await db
        .insert(bookingsSchema)
        .values({
          ...bookingBase,
          status: 'pending',
          startsAt: futureStart,
          endsAt: futureEnd,
          bookingCode: futurePendingCode,
          bookingSubject: { name: 'Maya', engine_type: 'Petrol' },
        })
        .returning({ id: bookingsSchema.id });
      if (!futurePending) {
        throw new Error('Failed to insert future pending booking fixture');
      }

      const [pastPending] = await db
        .insert(bookingsSchema)
        .values({
          ...bookingBase,
          status: 'pending',
          startsAt: pastStart,
          endsAt: pastEnd,
          bookingCode: `SRG-${MARKER.slice(-6)}-PAST`,
        })
        .returning({ id: bookingsSchema.id });
      if (!pastPending) {
        throw new Error('Failed to insert past pending booking fixture');
      }

      const [futureCancelled] = await db
        .insert(bookingsSchema)
        .values({
          ...bookingBase,
          status: 'cancelled',
          startsAt: cancelledStart,
          endsAt: cancelledEnd,
          bookingCode: `SRG-${MARKER.slice(-6)}-CXL`,
        })
        .returning({ id: bookingsSchema.id });
      if (!futureCancelled) {
        throw new Error('Failed to insert future cancelled booking fixture');
      }

      fx = {
        orgId: org.id,
        otherOrgId: otherOrg.id,
        customerId: customer.id,
        otherCustomerId: otherCustomer.id,
        otherOrgCustomerId: otherOrgCustomer.id,
        catalogItemId: catalogItem.id,
        staffId: staff.id,
        futurePendingId: futurePending.id,
        futurePendingCode,
        pastPendingId: pastPending.id,
        futureCancelledId: futureCancelled.id,
      };
    }, 60_000);

    afterAll(async () => {
      if (!fx) {
        return;
      }
      await db
        .delete(bookingsSchema)
        .where(inArray(bookingsSchema.id, [fx.futurePendingId, fx.pastPendingId, fx.futureCancelledId]));
      await db.delete(catalogItemsSchema).where(eq(catalogItemsSchema.id, fx.catalogItemId));
      await db.delete(staffSchema).where(eq(staffSchema.id, fx.staffId));
      await db
        .delete(customersSchema)
        .where(
          inArray(customersSchema.id, [
            fx.customerId,
            fx.otherCustomerId,
            fx.otherOrgCustomerId,
          ]),
        );
      await db
        .delete(organizationsSchema)
        .where(inArray(organizationsSchema.id, [fx.orgId, fx.otherOrgId]));
    }, 60_000);

    function searchUrl(orgId: number, query: Record<string, string>) {
      const params = new URLSearchParams(query);
      return `http://localhost/api/internal/organizations/${orgId}/bookings/search?${params}`;
    }

    function authHeaders() {
      return { [INTERNAL_SERVICE_KEY_HEADER]: SECRET };
    }

    function orgCtx(organizationId: number) {
      return { params: Promise.resolve({ organizationId: String(organizationId) }) };
    }

    it('customer-only search returns haircut subtype appointment', async () => {
      const res = await searchBookingsRoute(
        new Request(searchUrl(fx.orgId, { customer_id: String(fx.customerId) }), {
          headers: authHeaders(),
        }),
        orgCtx(fx.orgId),
      );
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.success).toBe(true);
      expect(json.data.total).toBeGreaterThanOrEqual(1);

      const appointment = json.data.appointments.find(
        (a: { appointment_id: number }) => a.appointment_id === fx.futurePendingId,
      );

      expect(appointment).toMatchObject({
        appointment_id: fx.futurePendingId,
        booking_code: fx.futurePendingCode,
        organization_id: fx.orgId,
        customer_id: fx.customerId,
        booking_type: 'service',
        status: 'pending',
        item: expect.objectContaining({
          id: fx.catalogItemId,
          canonical_key: null,
          name: `Premium haircut ${MARKER}`,
        }),
      });

      expect(appointment).not.toHaveProperty('booking_subject');
      expect(appointment).not.toHaveProperty('total_amount');

      const booking = json.data.bookings.find((b: { id: number }) => b.id === fx.futurePendingId);

      expect(booking?.item).toMatchObject({ id: fx.catalogItemId, canonical_key: '' });
    });

    it('returns bounded inquiry facts only within the owned presentation IDs', async () => {
      const query = {
        customer_id: String(fx.customerId),
        appointment_ids: String(fx.futurePendingId),
        include_inquiry_facts: 'true',
      };
      const request = (orgId: number, customerId: number, headers: Record<string, string>) =>
        searchBookingsRoute(new Request(searchUrl(orgId, {
          ...query,
          customer_id: String(customerId),
        }), { headers }), orgCtx(orgId));

      const res = await request(fx.orgId, fx.customerId, authHeaders());
      const body = await res.json();

      expect(res.status).toBe(200);
      expect(body.data.has_more).toBe(false);
      expect(body.data.appointments).toHaveLength(1);
      expect(body.data.appointments[0]).toMatchObject({
        appointment_id: fx.futurePendingId,
        status: 'pending',
        total_amount: '34.00',
        paid_amount: '0.00',
        balance_due: '34.00',
        currency: 'GBP',
        booking_subject: { service_recipient: 'Maya', engine_type: 'Petrol' },
      });

      for (const [orgId, customerId] of [[fx.orgId, fx.otherCustomerId], [fx.otherOrgId, fx.otherOrgCustomerId]]) {
        const foreign = await request(orgId!, customerId!, authHeaders());

        expect(foreign.status).toBe(200);
        expect((await foreign.json()).data.appointments).toEqual([]);
      }

      expect((await request(fx.orgId, fx.customerId, {})).status).toBe(401);
    });

    it('canonical Core query (date_from + status_in) returns the future pending haircut booking', async () => {
      const res = await searchBookingsRoute(
        new Request(
          searchUrl(fx.orgId, {
            customer_id: String(fx.customerId),
            date_from: new Date().toISOString(),
            status_in: 'pending,confirmed,upcoming',
            sort_by: 'starts_at',
            sort_order: 'asc',
          }),
          { headers: authHeaders() },
        ),
        orgCtx(fx.orgId),
      );
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.data.total).toBeGreaterThanOrEqual(1);

      const ids = json.data.appointments.map((a: { appointment_id: number }) => a.appointment_id);

      expect(ids).toContain(fx.futurePendingId);
      expect(ids).not.toContain(fx.pastPendingId);
      expect(ids).not.toContain(fx.futureCancelledId);

      const hit = json.data.appointments.find(
        (a: { appointment_id: number }) => a.appointment_id === fx.futurePendingId,
      );

      expect(hit.item).toMatchObject({ id: fx.catalogItemId, name: `Premium haircut ${MARKER}`, canonical_key: null });
    });

    it('another customer in the same org cannot retrieve the booking', async () => {
      const res = await searchBookingsRoute(
        new Request(searchUrl(fx.orgId, { customer_id: String(fx.otherCustomerId) }), {
          headers: authHeaders(),
        }),
        orgCtx(fx.orgId),
      );
      const json = await res.json();

      expect(res.status).toBe(200);

      const ids = json.data.appointments.map((a: { appointment_id: number }) => a.appointment_id);

      expect(ids).not.toContain(fx.futurePendingId);
    });

    it('another organization cannot retrieve the booking', async () => {
      const res = await searchBookingsRoute(
        new Request(
          searchUrl(fx.otherOrgId, { customer_id: String(fx.otherOrgCustomerId) }),
          { headers: authHeaders() },
        ),
        orgCtx(fx.otherOrgId),
      );
      const json = await res.json();

      expect(res.status).toBe(200);

      const ids = json.data.appointments.map((a: { appointment_id: number }) => a.appointment_id);

      expect(ids).not.toContain(fx.futurePendingId);
    });

    it('past and cancelled rows stay excluded when Core filters are applied', async () => {
      const res = await searchBookingsRoute(
        new Request(
          searchUrl(fx.orgId, {
            customer_id: String(fx.customerId),
            date_from: new Date().toISOString(),
            status_in: 'pending,confirmed,upcoming',
          }),
          { headers: authHeaders() },
        ),
        orgCtx(fx.orgId),
      );
      const json = await res.json();
      const ids = json.data.appointments.map((a: { appointment_id: number }) => a.appointment_id);

      expect(ids).not.toContain(fx.pastPendingId);
      expect(ids).not.toContain(fx.futureCancelledId);
    });

    it('direct customer-scoped lookup by booking code remains unchanged', async () => {
      const res = await getBookingByCode(
        new Request(
          `http://localhost/api/internal/bookings/${fx.futurePendingCode}?organization_id=${fx.orgId}&customer_id=${fx.customerId}`,
          { headers: authHeaders() },
        ),
        { params: Promise.resolve({ bookingCode: fx.futurePendingCode }) },
      );
      const json = await res.json();

      expect(res.status).toBe(200);
      expect(json.data.appointment).toMatchObject({
        appointment_id: fx.futurePendingId,
        booking_code: fx.futurePendingCode,
        organization_id: fx.orgId,
        customer_id: fx.customerId,
        item: expect.objectContaining({ canonical_key: null, name: `Premium haircut ${MARKER}` }),
      });
    });
  },
);
