// @vitest-environment node
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { connection } from '@/libs/DB';
import { bookingSearchSchema } from '@/libs/validation/booking-search';

import { searchBookings } from './bookingSearch';

vi.mock('@/libs/DB', async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const { drizzle } = await import('drizzle-orm/pglite');
  const connection = new PGlite();
  return {
    connection: { query: (statement: string) => connection.exec(statement), end: () => connection.close() },
    db: drizzle(connection),
  };
});
vi.mock('@/utils/whatsapp-formatting', () => ({ getOrganizationTimezone: async () => 'UTC' }));
vi.mock('./customers', () => ({ getCustomerByContact: vi.fn() }));

beforeAll(async () => {
  await connection.query(`
    CREATE TABLE catalog_items (id int, name text, type text, canonical_key text, config jsonb);
    CREATE TABLE customers (id int, name text, phone text, email text);
    CREATE TABLE staff (id int, name text);
    CREATE TABLE payments (booking_id int, organization_id int, amount numeric, currency text);
    CREATE TABLE bookings (
      id int, booking_code text, booking_type text, status text, starts_at timestamptz, ends_at timestamptz,
      total_amount numeric, paid_amount numeric, balance_due numeric, created_at timestamp, updated_at timestamp,
      organization_id int, meta jsonb, booking_subject jsonb, customer_id int, catalog_item_id int, staff_id int
    );
    INSERT INTO catalog_items VALUES (1, 'Haircut', 'service', 'legacy-family', '{}');
    INSERT INTO customers VALUES (7, 'Fixture', null, null), (8, 'Other', null, null);
    INSERT INTO bookings
    SELECT id, 'B' || id, 'service', status, now() + day * interval '1 day',
      now() + day * interval '1 day' + interval '30 minutes', 10, 0, 10,
      timezone('UTC', now()) - age * interval '1 minute', timezone('UTC', now()),
      1, meta, null, customer_id, 1, null
    FROM (VALUES
      (1, 'cancelled', -5, 30, '{}'::jsonb, 7),
      (2, 'confirmed', -4, 30, '{}', 7),
      (3, 'completed', -3, 30, '{}', 7),
      (4, 'no-show', -2, 30, '{}', 7),
      (5, 'pending', -1, 2, '{}', 7),
      (6, 'pending', 1, 2, '{"hold_expires_at":"2000-01-01T00:00:00Z","checkout_issuance_started":true}', 7),
      (7, 'pending', 2, 30, '{"hold_expires_at":"2099-01-01T00:00:00Z"}', 7),
      (8, 'upcoming', 3, 30, '{}', 7),
      (9, 'pending', 4, 2, '{"hold_expires_at":"invalid"}', 7),
      (10, 'pending', 5, 30, '{}', 7),
      (11, 'abandoned', 6, 30, '{}', 7),
      (12, 'expired', 7, 30, '{}', 7),
      (13, 'confirmed', 8, 30, '{}', 8),
      (14, 'no_show', -6, 30, '{}', 7),
      (15, 'confirmed', 9, 30, '{}', 7)
    ) AS fixture(id, status, day, age, meta, customer_id);
    INSERT INTO payments VALUES (6, 1, 5, 'GBP'), (6, 1, 5, 'USD');
  `);
});

it('projects hold deadlines and keeps mixed and missing currencies unknown', async () => {
  const result = await searchBookings(bookingSearchSchema.parse({
    organization_id: 1,
    customer_id: 7,
    include_inquiry_facts: 'true',
    appointment_ids: '6,7,9',
  }));
  const rows = new Map(result.appointments.map(row => [row.appointment_id, row]));

  expect(rows.get(6)).toMatchObject({ currency: null, hold_expires_at: '2000-01-01T00:00:00.000Z' });
  expect(rows.get(7)).toMatchObject({ currency: null, paid_amount: '0', hold_expires_at: '2099-01-01T00:00:00.000Z' });
  expect(rows.get(9)).toMatchObject({ hold_expires_at: null, item: { id: 1, canonical_key: null } });
});

afterAll(async () => {
  await connection.end();
});

it('filters routine visibility before counting and pagination without changing stored statuses', async () => {
  const input = bookingSearchSchema.parse({
    organization_id: 1,
    customer_id: 7,
    routine_appointments: 'true',
    sort_order: 'asc',
    limit: 4,
  });
  const past = await searchBookings(input);

  expect(past.total).toBe(8);
  expect(past.has_more).toBe(true);
  expect(past.appointments.map(row => row.appointment_id)).toEqual([14, 2, 3, 4]);

  const upcoming = await searchBookings({ ...input, offset: 4 });

  expect(upcoming.has_more).toBe(false);
  expect(upcoming.appointments.map(row => row.appointment_id)).toEqual([7, 8, 9, 15]);

  const history = await searchBookings({ ...input, routine_appointments: undefined, limit: 20 });

  expect(history.total).toBe(14);
  expect(history.appointments.find(row => row.appointment_id === 6)?.status).toBe('pending');
});
