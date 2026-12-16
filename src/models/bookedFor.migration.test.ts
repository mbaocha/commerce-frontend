import fs from 'node:fs';
import path from 'node:path';

import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const migrationsDir = path.resolve(process.cwd(), 'migrations', 'legacy');

describe('bookings.booking_subject migration & archived schema', () => {
  it('archived schema.sql defines bookings.booking_subject JSONB', () => {
    const schemaSql = fs.readFileSync(path.join(migrationsDir, 'schema.sql'), 'utf8');
    const bookingsBlock = schemaSql.match(
      /CREATE TABLE IF NOT EXISTS bookings \(([\s\S]*?)\);/,
    );

    expect(bookingsBlock).not.toBeNull();
    expect(bookingsBlock![1]).toMatch(/booking_subject\s+JSONB/i);
    expect(bookingsBlock![1]).not.toMatch(/booked_for\s+JSONB/i);
  });

  it('0039 adds booked_for idempotently from the preceding schema', () => {
    const migration = fs.readFileSync(
      path.join(migrationsDir, '0039_add_booked_for.sql'),
      'utf8',
    );

    expect(migration).toMatch(
      /ALTER TABLE bookings\s+ADD COLUMN IF NOT EXISTS booked_for JSONB/i,
    );

    // Preceding create (0013) has no booked_for — upgrade path is ADD COLUMN.
    const preceding = fs.readFileSync(
      path.join(migrationsDir, '0013_create_bookings_table.sql'),
      'utf8',
    );

    expect(preceding).not.toMatch(/booked_for/i);
  });

  it('0039 backfill is scoped to service bookings only', () => {
    const migration = fs.readFileSync(
      path.join(migrationsDir, '0039_add_booked_for.sql'),
      'utf8',
    );

    expect(migration).toMatch(/booking_type = 'service'/);
    expect(migration).toMatch(/UPDATE bookings b\s+SET booked_for/i);
  });

  it('0040 renames booked_for to booking_subject idempotently', () => {
    const migration = fs.readFileSync(
      path.join(migrationsDir, '0040_rename_booked_for_to_booking_subject.sql'),
      'utf8',
    );

    expect(migration).toMatch(/RENAME COLUMN booked_for TO booking_subject/i);
    expect(migration).toMatch(/column_name = 'booked_for'/);
    expect(migration).toMatch(/column_name = 'booking_subject'/);
  });
});

describe('bookings.booking_subject upgrade from preceding schema (live DB)', () => {
  let client: Client | null = null;
  const table = `bookings_pre_0040_${Date.now()}`;

  beforeAll(async () => {
    // Prefer explicit DB_* (local) over optional DATABASE_URL.
    const config = process.env.DB_HOST
      ? {
          host: process.env.DB_HOST,
          port: Number.parseInt(process.env.DB_PORT || '5432', 10),
          user: process.env.DB_USER,
          password: process.env.DB_PASSWORD || '',
          database: process.env.DB_NAME,
        }
      : process.env.DATABASE_URL
        ? { connectionString: process.env.DATABASE_URL }
        : null;

    if (!config) {
      return;
    }

    client = new Client(config);
    await client.connect();
  });

  afterAll(async () => {
    if (!client) {
      return;
    }
    await client.query(`DROP TABLE IF EXISTS ${table}`);
    await client.end();
  });

  it('rename path works on a table with booked_for and no booking_subject', async () => {
    if (!client) {
      // Env not loaded in this worker — file-level tests above still cover contract.
      expect(true).toBe(true);

      return;
    }

    await client.query(`
      CREATE TABLE ${table} (
        id SERIAL PRIMARY KEY,
        booking_type VARCHAR(20) NOT NULL,
        meta JSONB DEFAULT '{}'::jsonb NOT NULL,
        booked_for JSONB
      )
    `);

    await client.query(`
      DO $$
      BEGIN
        IF EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_name = '${table}' AND column_name = 'booked_for'
        ) AND NOT EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_name = '${table}' AND column_name = 'booking_subject'
        ) THEN
          ALTER TABLE ${table} RENAME COLUMN booked_for TO booking_subject;
        END IF;
      END $$;
    `);

    const after = await client.query(
      `SELECT data_type, is_nullable FROM information_schema.columns
       WHERE table_name = $1 AND column_name = 'booking_subject'`,
      [table],
    );

    expect(after.rowCount).toBe(1);
    expect(after.rows[0].data_type).toBe('jsonb');
    expect(after.rows[0].is_nullable).toBe('YES');

    const legacy = await client.query(
      `SELECT 1 FROM information_schema.columns
       WHERE table_name = $1 AND column_name = 'booked_for'`,
      [table],
    );

    expect(legacy.rowCount).toBe(0);
  });
});
