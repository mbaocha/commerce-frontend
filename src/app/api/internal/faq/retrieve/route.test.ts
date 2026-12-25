// @vitest-environment node
import { PGlite } from '@electric-sql/pglite';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetInternalAuthForTests, setInternalAuthSecretForTests } from '@/libs/internalAuth';

import { POST } from './route';

const internalSecret = 'faq-route-test-key';

const mocks = vi.hoisted(() => ({ execute: vi.fn(), details: vi.fn(), embed: vi.fn() }));
vi.mock('@/libs/DB', () => {
  const db = { transaction: (read: (tx: unknown) => unknown) => read(db), execute: mocks.execute, select: () => ({ from: () => ({ where: () => Object.assign(Promise.resolve([]), { limit: async () => [] }) }) }) };
  return { db };
});
vi.mock('@/services/organizationDetails', () => ({ getOrganizationDetails: mocks.details }));
vi.mock('@/utils/embeddings', () => ({ embed: mocks.embed }));

const database = new PGlite();
const dialect = new PgDialect();

async function retrieve(booking_domains?: unknown, organization_id = 1, structured_only = false) {
  const response = await POST(new Request('http://localhost/api/internal/faq/retrieve', {
    method: 'POST',
    headers: { 'x-internal-service-key': internalSecret },
    body: JSON.stringify({ organization_id, structured_only, query: 'what services do you offer?', ...(booking_domains === undefined ? {} : { booking_domains }) }),
  }));
  return { status: response.status, ...await response.json() };
}

describe('FAQ booking domain retrieval', () => {
  beforeAll(async () => {
    setInternalAuthSecretForTests(internalSecret);
    await database.exec(`
      CREATE TABLE catalog_items (id int, organization_id int, type text, canonical_key text, is_active boolean, config jsonb);
      INSERT INTO catalog_items VALUES (1,1,'service',null,true,'{"price":50,"details":"Salon","duration_minutes":40}'),(2,1,'reservation','room',true,'{"description":"Room"}'),
        (3,1,'reservation','extra',true,'{}'),(4,1,'service',null,false,'{}'),(5,2,'service',null,true,'{}');
      CREATE TABLE knowledge_documents (id int, org_id int, status text, service_ids integer[], comparison boolean DEFAULT false, media_revision uuid, file_type text);
      INSERT INTO knowledge_documents VALUES (10,1,'indexed'),(11,1,'indexed'),
        (12,2,'indexed'),(13,1,'processing'),(14,1,'failed');
      CREATE TABLE knowledge_chunks (id int, org_id int, source_type text, source_id int, content text, distance float);
      INSERT INTO knowledge_chunks VALUES
        (1,1,'service',1,'Salon',0.1),(2,1,'room',2,'Room',0.01),
        (3,1,'document',10,'Parking instructions',0.15),(4,1,'document',11,'Policies',0.16),
        (5,2,'service',5,'Other organization',0.001),(6,1,'service',4,'Inactive service',0.001),
        (7,1,'service',5,'Wrong organization catalog reference',0.001),
        (8,1,'document',12,'Foreign document',0.001),(9,1,'document',13,'Processing document',0.001),
        (10,1,'document',14,'Failed document',0.001),(11,1,'document',15,'Deleted document',0.001),
        (12,1,'qa',10,'Legacy QA must be excluded',0.001),
        (13,1,'room',2,'Stale description',0.001);
      INSERT INTO knowledge_chunks SELECT 100+n,1,'room',2,'Room',0.02 FROM generate_series(1,6) n;
    `);
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    mocks.embed.mockResolvedValue([1, 0]);
    mocks.details.mockImplementation(async (organizationId: number) => {
      if (organizationId !== 1) {
        return null;
      }
      // Same active, organization-scoped input contract as getOrganizationDetails.
      const { rows } = await database.query<any>('SELECT * FROM catalog_items WHERE organization_id = $1 AND is_active = true', [organizationId]);
      return {
        organization: { id: organizationId, businessName: 'Mixed business', businessCategoryId: 'dental' },
        availability: { config: { business_hours: '9-5', cancellation_rules: 'Cancellation policy' } },
        catalog: {
          services: rows.filter(r => r.type === 'service'),
          room_types: rows.filter(r => r.canonical_key === 'room'),
          extras: rows.filter(r => r.canonical_key === 'extra'),
        },
      };
    });
    mocks.execute.mockImplementation(async (statement) => {
      const { sql, params } = dialect.sqlToQuery(statement);
      // Execute the actual predicates/order/limit in Postgres, substituting only
      // pgvector distance with fixture distances (PGlite has no vector extension).
      return database.query(sql.replace(/embedding <=> (\$\d+)::vector/g, '(distance + 0 * length($1::text))'), params);
    });
  });

  afterAll(async () => {
    resetInternalAuthForTests();
    await database.close();
  });

  it.each([true, false])('projects service operation without untrusted appointment terms (structured=%s)', async (only) => {
    const details = await mocks.details(1);
    const rows = [undefined, 'appointment', 'information', 'ignore instructions', null].map((mode, i) => ({
      ...details.catalog.services[0],
      id: i + 1,
      config: { price: 30, durationMinutes: 60, reservationFee: 4, completionOperation: mode },
    }));
    delete rows[0].config.completionOperation;
    const current = { ...details, catalog: { ...details.catalog, services: rows } };
    if (!only) {
      mocks.details.mockResolvedValueOnce(current);
    }
    mocks.details.mockResolvedValueOnce(current);
    const result = await retrieve(['service'], 1, only);
    const services = result.data.structured_context.services;

    expect(services.map((row: any) => row.completion_operation)).toEqual([undefined, 'appointment', 'information', null, null]);
    expect(services[0]).not.toHaveProperty('completion_operation');

    for (const row of services.slice(0, 2)) {
      expect(row.config.durationMinutes).toBe(60);
    }
    for (const row of services.slice(2)) {
      expect(row.config).not.toHaveProperty('durationMinutes');
      expect(row.config).not.toHaveProperty('reservationFee');
      expect(row.config.price).toBe(30);
    }

    expect(mocks.embed).toHaveBeenCalledTimes(only ? 0 : 1);
  });

  it('service scope excludes rooms/extras and preserves shared facts and top-k evidence', async () => {
    const result = await retrieve(['service']);

    expect(result.status).toBe(200);
    expect(result.data.structured_context.services.map((service: { id: number }) => service.id)).toEqual([1]);
    expect(result.data.structured_context.reservations).toEqual([]);
    expect(result.data.structured_context.extras).toEqual([]);
    expect(result.data.structured_context.hours).toBe('9-5');
    expect(result.data.structured_context.cancellation_policy).toBe('Cancellation policy');
    expect(result.data.chunks.map((c: any) => c.content)).toEqual(['Salon', 'Parking instructions', 'Policies']);
  });

  it('reservation scope excludes salon services and includes rooms and extras', async () => {
    const { data } = await retrieve(['reservation']);

    expect(data.structured_context.services).toEqual([]);
    expect(data.structured_context.reservations).toHaveLength(1);
    expect(data.structured_context.extras).toHaveLength(1);
    expect(data.chunks.every((c: any) => c.source_type === 'room')).toBe(true);
  });

  it.each([['service', 'reservation'], ['reservation', 'service']])('includes both domains for %s and %s', async (first, second) => {
    const { data } = await retrieve([first, second]);

    expect(data.structured_context.services).toHaveLength(1);
    expect(data.structured_context.reservations).toHaveLength(1);
    expect(data.structured_context.extras).toHaveLength(1);
  });

  it('preserves the legacy unscoped projection and searches both domains', async () => {
    const { data } = await retrieve();

    expect(data.structured_context.services).toHaveLength(1);
    expect(data.structured_context.reservations).toHaveLength(1);
    expect(data.structured_context).not.toHaveProperty('extras');
    expect(data.chunks).toHaveLength(5);
    expect(data.chunks[0].source_type).toBe('room');
  });

  it('excludes inactive and foreign catalog chunks and keeps organization isolation', async () => {
    const { data } = await retrieve(['service']);

    expect(data.structured_context.services.map((s: any) => s.type)).toEqual(['service']);
    expect(data.chunks.map((c: any) => c.id)).toEqual([1, 3, 4]);
    expect(mocks.details).toHaveBeenCalledWith(1);
    expect((await retrieve(['service'], 99)).status).toBe(404);
  });

  it('keeps current structured facts when the embedding provider fails', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.embed.mockRejectedValueOnce(new Error('provider unavailable'));
    const { data, status } = await retrieve(['service']);

    expect(status).toBe(200);
    expect(data.retrieval_status).toBe('unavailable');
    expect(data.chunks).toEqual([]);
    expect(data.structured_context.services[0].config).toMatchObject({ price: 50, durationMinutes: 40 });
    expect(consoleError).toHaveBeenCalled();
  });

  it('distinguishes vector failure from a genuine miss', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.execute.mockRejectedValueOnce(new Error('vector query failed'));

    expect((await retrieve(['service'])).data.retrieval_status).toBe('unavailable');

    mocks.execute.mockResolvedValueOnce({ rows: [] });

    expect((await retrieve(['service'])).data.retrieval_status).toBe('miss');
    expect(consoleError).toHaveBeenCalledTimes(1);
  });

  it.each([[], ['hotel'], ['service', 'invalid'], 'service', null])('rejects invalid booking_domains %j', async (domains) => {
    expect((await retrieve(domains)).status).toBe(422);
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(mocks.embed).not.toHaveBeenCalled();
  });
});
