import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { connection } from '@/libs/DB';

const host = process.env.DB_HOST;
const isolatedDatabase = process.env.RUN_EXACT_CREATE_DB_TESTS === '1'
  && /^dialogcart_test[a-z0-9_]*$/.test(process.env.DB_NAME ?? '')
  && host?.startsWith('/');

describe.skipIf(!isolatedDatabase)('service capacity migrations in isolated PostgreSQL', () => {
  it('releases historical slots in order and preserves enforcement after a rejected rebuild', async () => {
    const originalExclusions = readFileSync('migrations/legacy/0013_create_bookings_table.sql', 'utf8');
    const releaseCancelled = readFileSync('migrations/legacy/0042_release_cancelled_service_slots.sql', 'utf8');
    const releaseExpired = readFileSync('migrations/legacy/0043_release_expired_service_slots.sql', 'utf8');
    const client = await connection.connect();

    // A session-local table lets the committed SQL address bookings unchanged.
    // Each ALTER runs in autocommit so a failed rebuild can be checked immediately.
    async function exclusions() {
      const { rows } = await client.query<{ name: string; definition: string }>(`
        SELECT conname AS name, pg_get_constraintdef(oid) AS definition
        FROM pg_constraint
        WHERE conrelid = 'pg_temp.bookings'::regclass AND contype = 'x'
        ORDER BY conname
      `);

      expect(rows.map(row => row.name)).toEqual(['bookings_room_time_excl', 'bookings_staff_time_excl']);

      return rows;
    }

    function insertOverlap(id: number, originalId: number) {
      return client.query(`
        INSERT INTO bookings
          (id, organization_id, customer_id, catalog_item_id, booking_type, status,
           starts_at, ends_at, staff_id)
        SELECT $1, organization_id, customer_id, catalog_item_id, booking_type, 'pending',
               starts_at + interval '5 minutes', ends_at, staff_id
        FROM bookings WHERE id = $2
      `, [id, originalId]);
    }

    const staffConflict = { code: '23P01', constraint: 'bookings_staff_time_excl' };
    const history = ['cancelled', 'expired', 'pending', 'checked_in'].map((status, index) => ({
      id: index + 1,
      status,
      starts_at: `2030-01-01 1${index}:00:00.123456+00`,
      ends_at: `2030-01-01 1${index}:30:00.654321+00`,
    }));

    async function expectHistory() {
      const { rows } = await client.query(`
        SELECT id, status, starts_at::text, ends_at::text
        FROM bookings WHERE id BETWEEN 1 AND 4 ORDER BY id
      `);

      expect(rows).toEqual(history);
    }

    try {
      await client.query('CREATE TEMP TABLE bookings (LIKE public.bookings INCLUDING DEFAULTS)');
      await client.query(originalExclusions.slice(originalExclusions.indexOf('ALTER TABLE bookings')));
      const [room] = await exclusions();

      for (const { id, status, starts_at: start, ends_at: end } of history) {
        await client.query(`
          INSERT INTO bookings
            (id, organization_id, customer_id, catalog_item_id, booking_type, status,
             starts_at, ends_at, staff_id)
          VALUES ($1, 1, 1, 1, 'service', $2, $3, $4, 1)
        `, [id, status, start, end]);

        await expect(insertOverlap(id + 4, id)).rejects.toMatchObject(staffConflict);
      }
      await expectHistory();

      await client.query(releaseCancelled);

      expect((await exclusions())[0]).toEqual(room);

      await expectHistory();

      await expect(insertOverlap(5, 1)).resolves.toMatchObject({ rowCount: 1 });
      await expect(insertOverlap(6, 2)).rejects.toMatchObject(staffConflict);
      await expect(insertOverlap(7, 3)).rejects.toMatchObject(staffConflict);
      await expect(insertOverlap(8, 4)).rejects.toMatchObject(staffConflict);

      await client.query(releaseExpired);
      const currentExclusions = await exclusions();

      expect(currentExclusions[0]).toEqual(room);

      await expectHistory();

      await expect(insertOverlap(6, 2)).resolves.toMatchObject({ rowCount: 1 });
      await expect(insertOverlap(7, 3)).rejects.toMatchObject(staffConflict);
      await expect(insertOverlap(8, 4)).rejects.toMatchObject(staffConflict);

      await expect(client.query(releaseCancelled)).rejects.toMatchObject(staffConflict);
      expect(await exclusions()).toEqual(currentExclusions);

      await expectHistory();

      await expect(insertOverlap(7, 3)).rejects.toMatchObject(staffConflict);
      await expect(insertOverlap(8, 4)).rejects.toMatchObject(staffConflict);
    } finally {
      client.release(true);
      await connection.end();
    }
  });
});
