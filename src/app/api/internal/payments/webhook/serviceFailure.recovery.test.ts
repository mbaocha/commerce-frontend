import { randomUUID } from 'node:crypto';

import { eq, sql } from 'drizzle-orm';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { POST } from '@/app/api/internal/payments/webhook/route';
import { connection, db } from '@/libs/DB';
import { bookingsSchema, organizationsSchema, staffSchema, webhookEventsSchema } from '@/models/Schema';
import { createBooking } from '@/services/bookings';
import { findAvailableServiceSlots } from '@/services/serviceAvailability';
import { createServiceBookingDbFixture } from '@/services/serviceBookingDbFixture';

const stripeMocks = vi.hoisted(() => ({
  constructEvent: vi.fn(),
  retrieveCheckout: vi.fn(),
}));

vi.mock('stripe', () => ({
  default: vi.fn().mockImplementation(() => ({
    webhooks: { constructEvent: stripeMocks.constructEvent },
    checkout: { sessions: { retrieve: stripeMocks.retrieveCheckout } },
  })),
}));

const isolatedDatabase = process.env.RUN_EXACT_CREATE_DB_TESTS === '1'
  && /^dialogcart_test[a-z0-9_]*$/.test(process.env.DB_NAME ?? '')
  && process.env.DB_HOST?.startsWith('/');

describe.skipIf(!isolatedDatabase)('service payment failure recovery in isolated PostgreSQL', () => {
  const organizations: number[] = [];
  const eventIds: string[] = [];

  afterAll(async () => {
    try {
      for (const eventId of eventIds) {
        await db.delete(webhookEventsSchema).where(eq(webhookEventsSchema.stripeEventId, eventId));
      }
      for (const id of organizations) {
        await db.delete(bookingsSchema).where(eq(bookingsSchema.organizationId, id));
        await db.delete(organizationsSchema).where(eq(organizationsSchema.id, id));
      }
    } finally {
      await connection.end();
    }
  });

  it.each([
    { name: 'a linked checkout', reference: { checkout_session_id: 'cs_failure_race', stripe_account: 'acct_test' } },
    { name: 'a marker-only checkout', reference: undefined },
    { name: 'a marker-only checkout with a null reference', reference: null },
  ])('merges only an associated failure while retaining capacity for $name', async ({ reference }) => {
    stripeMocks.retrieveCheckout.mockClear();
    const { payload, staff, options } = await createServiceBookingDbFixture(organizations, 5);
    const strict = { ...payload, staffId: staff[0]!.id };
    const { booking } = await createBooking(strict, options);
    const condition = eq(bookingsSchema.id, booking.id);
    const [original] = await db.select().from(bookingsSchema).where(condition);

    expect(original?.status).toBe('pending');

    await db.update(staffSchema).set({ isAvailable: false }).where(eq(staffSchema.id, staff[1]!.id));

    const eventId = `evt_failure_${randomUUID()}`;
    eventIds.push(eventId);
    stripeMocks.constructEvent.mockReturnValue({
      id: eventId,
      type: 'payment_intent.payment_failed',
      account: 'acct_test',
      livemode: false,
      created: Math.floor(Date.now() / 1000),
      data: {
        object: {
          id: 'pi_failure_race',
          amount: 500,
          currency: 'usd',
          livemode: false,
          metadata: { booking_id: String(booking.id), booking_type: 'service' },
          last_payment_error: { message: 'Card declined', code: 'card_declined' },
        },
      },
    });

    stripeMocks.retrieveCheckout.mockResolvedValue({
      id: 'cs_failure_race',
      mode: 'payment',
      livemode: false,
      metadata: { booking_id: String(booking.id), booking_type: 'service' },
      amount_total: 500,
      currency: 'usd',
      payment_status: 'unpaid',
      payment_intent: 'pi_failure_race',
    });
    const elapsedMeta = {
      ...original!.meta,
      service_checkout: true,
      hold_expires_at: '2000-01-01T00:00:00Z',
    };
    await db.update(bookingsSchema).set({ meta: elapsedMeta }).where(condition);

    const committedMeta = {
      ...elapsedMeta,
      checkout_issuance_started: true,
      ...(reference === undefined ? {} : { payment_reference: reference }),
    };
    const committedNotes = { operator_note: 'Checkout issuance in progress' };
    let webhook: Promise<Response> | undefined;
    try {
      await db.transaction(async (tx) => {
        await tx.update(bookingsSchema).set({
          notes: JSON.stringify(committedNotes),
          meta: committedMeta,
        }).where(condition);

        webhook = POST(new Request('http://localhost/api/internal/payments/webhook', {
          method: 'POST',
          headers: { 'stripe-signature': 'sig_test' },
          body: '{}',
        }));

        // The old handler blocks at UPDATE after reading stale data. The fixed
        // handler blocks at SELECT FOR UPDATE, before reading the booking.
        await vi.waitFor(async () => {
          await tx.execute(sql`SELECT pg_stat_clear_snapshot()`);
          const { rows } = await tx.execute(sql`
            SELECT EXISTS (
              SELECT 1 FROM pg_stat_activity
              WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))
            ) AS blocked
          `);

          expect(rows[0]?.blocked).toBe(true);
        }, { timeout: 2000 });
      });
    } finally {
      // Let the handler finish after the competing writer releases the row.
      await webhook;
    }

    const response = await webhook!;

    expect(response.status).toBe(reference ? 200 : 503);

    if (reference) {
      expect((await response.json()).data).toEqual({ received: true, duplicate: false });
    }
    const [updated] = await db.select().from(bookingsSchema).where(condition);
    const failure = expect.objectContaining({ failure_message: 'Card declined', failure_code: 'card_declined' });

    expect(JSON.parse(updated!.notes!)).toEqual(reference ? { ...committedNotes, last_failure: failure } : committedNotes);
    expect(updated!.meta).toEqual(reference ? { ...committedMeta, last_payment_failure: failure } : committedMeta);

    const readReceipt = () => db.select().from(webhookEventsSchema).where(eq(webhookEventsSchema.stripeEventId, eventId));

    expect(await readReceipt()).toHaveLength(reference ? 1 : 0);

    if (!reference) {
      await db.update(bookingsSchema).set({
        meta: { ...committedMeta, payment_reference: { checkout_session_id: 'cs_failure_race', stripe_account: 'acct_test' } },
      }).where(condition);
      const retry = () => POST(new Request('http://localhost/api/internal/payments/webhook', {
        method: 'POST',
        headers: { 'stripe-signature': 'sig_test' },
        body: '{}',
      }));

      expect((await (await retry()).json()).data).toMatchObject({ duplicate: false });
      expect((await (await retry()).json()).data).toMatchObject({ duplicate: true });
      expect(await readReceipt()).toHaveLength(1);

      await db.update(bookingsSchema).set({ meta: committedMeta }).where(condition);
      stripeMocks.retrieveCheckout.mockClear();
    }

    expect(updated).toMatchObject({
      status: original!.status,
      totalAmount: original!.totalAmount,
      paidAmount: original!.paidAmount,
      balanceDue: original!.balanceDue,
      startsAt: original!.startsAt,
      endsAt: original!.endsAt,
    });

    if (!reference) {
      const offers = await findAvailableServiceSlots({
        organizationId: strict.organizationId,
        serviceId: strict.itemId,
        dateString: strict.startTime.toISOString().slice(0, 10),
        date: undefined,
      });
      if (!('data' in offers)) {
        throw new Error(offers.violation.message);
      }

      expect(offers.data.available_slots.some(slot =>
        new Date(slot.start_time) < strict.expectedEndTime && strict.startTime < new Date(slot.end_time),
      )).toBe(false);

      const [afterBrowse] = await db.select().from(bookingsSchema).where(condition);

      expect(afterBrowse?.status).toBe('pending');
      expect(stripeMocks.retrieveCheckout).not.toHaveBeenCalled();
    }
  });
});
