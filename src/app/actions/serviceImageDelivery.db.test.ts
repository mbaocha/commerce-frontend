import { randomUUID } from 'node:crypto';

import { eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';

import { GET } from '@/app/api/internal/organizations/[organizationId]/services/route';
import { db } from '@/libs/DB';
import { resetInternalAuthForTests, setInternalAuthSecretForTests } from '@/libs/internalAuth';
import { catalogItemsSchema, organizationsSchema, serviceImagesSchema } from '@/models/Schema';

const sign = vi.hoisted(() => vi.fn());
vi.mock('@/utils/storage', () => ({ signImage: sign }));

it.runIf(process.env.RUN_EXACT_CREATE_DB_TESTS === '1' && /^dialogcart_test[a-z0-9_]*$/.test(process.env.DB_NAME ?? '')
  && process.env.DB_HOST?.startsWith('/') === true)('issues only current tenant service images through the trusted catalogue', async () => {
  const [org, other] = await db.insert(organizationsSchema).values(['dental', 'photography'].map(businessCategoryId => ({
    userId: randomUUID(),
    businessName: randomUUID(),
    businessCategoryId,
  }))).returning();
  const organizationId = org!.id;
  const revision = randomUUID();
  const [service] = await db.insert(catalogItemsSchema).values({
    organizationId,
    name: 'Example',
    type: 'service',
    imageRevision: revision,
  }).returning();
  const id = service!.id;
  const request = (tenant: number, selection = String(id), key = 'synthetic') => GET(
    new Request(`http://localhost/api/internal/organizations/${tenant}/services?image_services=${selection}`, {
      headers: key ? { 'x-internal-service-key': key } : {},
    }),
    { params: Promise.resolve({ organizationId: String(tenant) }) },
  );
  const asset = { organizationId, serviceId: id, alt: 'Example image', size: 30, contentType: 'image/png', status: 'current' };
  await db.insert(serviceImagesSchema).values({ ...asset, id: revision });
  try {
    vi.stubEnv('MEDIA_S3_BUCKET', 'fixture');
    setInternalAuthSecretForTests('');

    expect((await request(organizationId)).status).toBe(503);

    setInternalAuthSecretForTests('synthetic');
    for (const key of ['', 'invalid', 'other-caller']) {
      expect((await request(organizationId, String(id), key)).status).toBe(401);
    }

    expect((await request(organizationId, '1,1')).status).toBe(422);
    expect((await (await request(other!.id)).json()).data.images).toEqual([]);
    expect(sign).not.toHaveBeenCalled();

    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z/, 'Z');
    const signed = (tenant: number, assetId: string, ttl = 300) =>
      `https://fixture.invalid/media/${tenant}/${assetId}?X-Amz-Date=${stamp}&X-Amz-Expires=${ttl}&X-Amz-Signature=fixture`;
    sign.mockImplementation((tenant, assetId) => signed(tenant, assetId));
    const first = await request(organizationId);

    expect(first.headers.get('cache-control')).toContain('no-store');
    expect((await first.json()).data.images).toMatchObject([{ revision, service_id: id, label: 'Example', alt: asset.alt }]);
    expect(sign).toHaveBeenCalledWith(organizationId, revision);

    const replacement = randomUUID();
    await db.update(catalogItemsSchema).set({ imageRevision: replacement }).where(eq(catalogItemsSchema.id, id));

    expect((await (await request(organizationId)).json()).data.images).toEqual([]);
    expect(sign).toHaveBeenCalledTimes(1);

    await db.update(serviceImagesSchema).set({ status: 'retired' }).where(eq(serviceImagesSchema.id, revision));
    await db.insert(serviceImagesSchema).values({ ...asset, id: replacement });

    expect((await (await request(organizationId)).json()).data.images[0].revision).toBe(replacement);

    for (const url of [signed(other!.id, replacement), signed(organizationId, replacement, 301), signed(organizationId, replacement, 0)]) {
      sign.mockResolvedValueOnce(url);

      expect((await request(organizationId)).status).toBe(503);
    }
    sign.mockRejectedValueOnce(new Error('private failure'));

    expect((await request(organizationId)).status).toBe(503);

    await db.update(catalogItemsSchema).set({ isActive: false }).where(eq(catalogItemsSchema.id, id));

    expect((await (await request(organizationId)).json()).data.images).toEqual([]);
    expect(sign).toHaveBeenCalledTimes(6);
  } finally {
    resetInternalAuthForTests();
    vi.unstubAllEnvs();
  }
});
