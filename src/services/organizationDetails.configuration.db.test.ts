import { eq, sql } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';

import { GET } from '@/app/api/internal/organizations/[organizationId]/details/route';
import { connection, db } from '@/libs/DB';
import { resetInternalAuthForTests, setInternalAuthSecretForTests } from '@/libs/internalAuth';
import { organizationsSchema } from '@/models/Schema';
import { createServiceBookingDbFixture } from '@/services/serviceBookingDbFixture';

const isolatedDatabase = process.env.RUN_EXACT_CREATE_DB_TESTS === '1'
  && /^dialogcart_test[a-z0-9_]*$/.test(process.env.DB_NAME ?? '')
  && Boolean(process.env.DB_HOST);

describe.skipIf(!isolatedDatabase)('organization entity configuration publication', () => {
  const organizations: number[] = [];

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

  it('publishes only the current authenticated tenant document on the details contract', async () => {
    const fixture = await createServiceBookingDbFixture(organizations, 0);
    const control = await createServiceBookingDbFixture(organizations, 0);
    const org = fixture.payload.organizationId;
    const controlOrg = control.payload.organizationId;
    const secret = 'isolated-details-test';
    setInternalAuthSecretForTests(secret);
    const get = (id: number, authenticated = true) => GET(
      new Request(`http://localhost/api/internal/organizations/${id}/details`, {
        headers: authenticated ? { 'x-internal-service-key': secret } : {},
      }),
      { params: Promise.resolve({ organizationId: String(id) }) },
    );
    const read = async (id: number) => {
      const result = await get(id);
      expect(result.status).toBe(200);
      return (await result.json()).data;
    };

    expect((await read(org)).organization).not.toHaveProperty('entity_configuration');
    expect((await get(org, false)).ok).toBe(false);
    const document = { schema_version: 1, revision: 'revision-a', entities: {}, service_overrides: {} };
    await db.execute(sql`UPDATE organizations SET entity_configuration = ${JSON.stringify(document)}::jsonb WHERE id = ${org}`);
    expect((await read(org)).organization.entity_configuration).toEqual(document);
    expect((await read(org)).organization.booking_domain).toBe('service');
    expect((await read(org)).organization).not.toHaveProperty('entityConfiguration');
    expect((await read(controlOrg)).organization).not.toHaveProperty('entity_configuration');

    document.revision = 'revision-b';
    await db.execute(sql`UPDATE organizations SET entity_configuration = ${JSON.stringify(document)}::jsonb WHERE id = ${org}`);
    expect((await read(org)).organization.entity_configuration).toEqual(document);
  });
});
