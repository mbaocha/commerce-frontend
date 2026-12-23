import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { POST } from '@/app/api/internal/customers/route';
import { GET } from '@/app/api/internal/organizations/[organizationId]/customers/route';
import { connection, db } from '@/libs/DB';
import { resetInternalAuthForTests, setInternalAuthSecretForTests } from '@/libs/internalAuth';
import { customersSchema, organizationsSchema } from '@/models/Schema';
import { createServiceBookingDbFixture } from '@/services/serviceBookingDbFixture';

const isolatedDatabase = process.env.RUN_EXACT_CREATE_DB_TESTS === '1'
  && /^dialogcart_test[a-z0-9_]*$/.test(process.env.DB_NAME ?? '')
  && Boolean(process.env.DB_HOST);

describe.skipIf(!isolatedDatabase)('customer creation in isolated PostgreSQL', () => {
  const organizations: number[] = [];

  beforeAll(() => setInternalAuthSecretForTests('test-key'));

  afterAll(async () => {
    resetInternalAuthForTests();
    try {
      for (const id of organizations) {
        await db.delete(organizationsSchema).where(eq(organizationsSchema.id, id));
      }
    } finally {
      await connection.end();
    }
  });

  const create = (organizationId: number, name: string, contact: { contactless?: true; phone?: string; email?: string }) =>
    POST(new Request('http://localhost/api/internal/customers', {
      method: 'POST',
      headers: { 'x-internal-service-key': 'test-key' },
      body: JSON.stringify({ create_only: { organization_id: organizationId, name, ...contact } }),
    }));

  it('creates a fresh customer without contacts only when explicitly requested', async () => {
    const { payload: { organizationId } } = await createServiceBookingDbFixture(organizations);
    const createOne = async () => {
      const response = await create(organizationId, 'Alex', { contactless: true });

      expect(response.status).toBe(201);

      const { data: { customer } } = await response.json();

      expect(customer).toMatchObject({ organizationId, name: 'Alex', email: null, phone: null });

      return customer.id;
    };

    expect(await createOne()).not.toBe(await createOne());
  });

  it('reads back a mixed-case email and protects its owner against duplicate registration', async () => {
    const { payload: { organizationId } } = await createServiceBookingDbFixture(organizations);
    const email = 'Owner+Test@Example.COM';
    const response = await create(organizationId, 'Alex McKay', { email });

    expect(response.status).toBe(201);

    const { data: { customer } } = await response.json();

    expect(customer).toMatchObject({
      id: expect.any(Number),
      organizationId,
      name: 'Alex McKay',
      email: email.toLowerCase(),
      phone: null,
    });

    for (const candidate of [email, email.toLowerCase()]) {
      const url = new URL(`http://localhost/api/internal/organizations/${organizationId}/customers`);
      url.searchParams.set('email', candidate);
      const read = await GET(new Request(url, { headers: { 'x-internal-service-key': 'test-key' } }), {
        params: Promise.resolve({ organizationId: String(organizationId) }),
      });

      expect(read.status).toBe(200);
      expect((await read.json()).data.customer).toEqual(customer);

      if (candidate === email) {
        const duplicate = await create(organizationId, 'Someone Else', { email: email.toLowerCase() });

        expect(duplicate.status).toBe(409);
        expect((await duplicate.json()).data).toBeNull();
      }
    }
  });

  it.each(['Guest', 'Existing Customer'])('preserves an existing %s even when requests overlap', async (name) => {
    const { payload: { organizationId } } = await createServiceBookingDbFixture(organizations);
    const phone = '+12025550120';
    const [prior] = await db.insert(customersSchema).values({ organizationId, name, phone }).returning();
    const attempts = await Promise.all(['Alex', 'Sam'].map(candidate => create(organizationId, candidate, { phone })));

    expect(attempts.map(r => r.status)).toEqual([409, 409]);
    expect(await db.select().from(customersSchema).where(eq(customersSchema.id, prior!.id))).toEqual([prior]);
  });

  it.each([
    [{ phone: '+12025550120' }, { phone: '+12025550120' }],
    [{ email: 'Example@example.com' }, { email: 'example@example.com' }],
  ])('allows one winner per tenant even if the reply is lost', async (first, second) => {
    const { payload: { organizationId } } = await createServiceBookingDbFixture(organizations);
    const { payload: other } = await createServiceBookingDbFixture(organizations);
    const responses = await Promise.all([
      create(organizationId, 'Alex', first),
      create(organizationId, 'Sam', second),
    ]);

    expect(responses.map(r => r.status).sort()).toEqual([201, 409]);

    const winner = responses[0]!.status === 201 ? { name: 'Alex', ...first } : { name: 'Sam', ...second };
    if ('email' in winner) {
      winner.email = winner.email.toLowerCase();
    }

    expect((await create(organizationId, 'Alex', first)).status).toBe(409);

    const rows = await db.select().from(customersSchema).where(eq(customersSchema.organizationId, organizationId));

    expect(rows.filter(row => row.phone || row.email)).toEqual([expect.objectContaining(winner)]);
    expect((await create(other.organizationId, 'Alex', first)).status).toBe(201);
  });
});
