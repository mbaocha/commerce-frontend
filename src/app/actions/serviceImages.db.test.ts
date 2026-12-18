import { randomUUID } from 'node:crypto';

import { eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';

import { GET } from '@/app/api/internal/organizations/[organizationId]/services/route';
import { db } from '@/libs/DB';
import { resetInternalAuthForTests, setInternalAuthSecretForTests } from '@/libs/internalAuth';
import { bookingsSchema, catalogItemsSchema, customersSchema, organizationMembersSchema, organizationsSchema, serviceImagesSchema } from '@/models/Schema';
import { cleanImages, currentImage } from '@/services/serviceImages';

import { loadServiceImage, publishServiceImage } from './serviceImages';
import { saveServices } from './services';

const { organization, upload, remove, prepare } = vi.hoisted(() => ({
  organization: vi.fn(),
  upload: vi.fn(),
  remove: vi.fn(),
  prepare: vi.fn(),
}));
vi.mock('@clerk/nextjs/server', () => ({ auth: organization }));
vi.mock('@/utils/storage', () => ({ prepareImage: prepare, deleteImage: remove, signImage: (tenant: number, key: string) => {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z/, 'Z');
  return `https://fixture.invalid/media/${tenant}/${key}?X-Amz-Date=${stamp}&X-Amz-Expires=300&X-Amz-Signature=fixture`;
} }));
vi.mock('@/utils/embeddings', () => ({ embedBatch: vi.fn(async () => []) }));

const isolated = process.env.RUN_EXACT_CREATE_DB_TESTS === '1'
  && /^dialogcart_test[a-z0-9_]*$/.test(process.env.DB_NAME ?? '') && process.env.DB_HOST?.startsWith('/') === true;

it.runIf(isolated)('publishes only current tenant images and reconciles replacement, failure and retirement', async () => {
  const [org, other] = await db.insert(organizationsSchema).values(['dental', 'photography'].map(businessCategoryId => ({
    userId: randomUUID(),
    businessName: randomUUID(),
    clerkOrgId: randomUUID(),
    businessCategoryId,
  }))).returning();
  const organizationId = org!.id;
  const [service, retained] = await db.insert(catalogItemsSchema).values(['First', 'Second'].map(name => ({
    organizationId,
    name,
    type: 'service' as const,
    config: { price: 45 },
  }))).returning();
  const id = service!.id;
  const data = new FormData();
  data.set('image', new Blob(['fixture'], { type: 'image/png' }), 'file.png');
  data.set('alt', 'A published example');
  const objects = new Map<string, Uint8Array>();
  let serial = 0;
  prepare.mockImplementation((tenant: number) => {
    const key = randomUUID();
    const body = new Uint8Array(++serial * 17);
    return {
      asset: { id: key, contentType: 'image/png', size: body.byteLength },
      upload: async () => {
        objects.set(`${tenant}/${key}`, body);
        await upload();
      },
    };
  });
  remove.mockImplementation(async (tenant: number, key: string) => objects.delete(`${tenant}/${key}`));
  async function reconcile(tenant: number, current: number, retired = 0) {
    const rows = await db.select().from(serviceImagesSchema).where(eq(serviceImagesSchema.organizationId, tenant));
    const stored = [...objects].filter(([key]) => key.startsWith(`${tenant}/`));
    const active = rows.filter(row => row.status !== 'deleted');

    expect(active.filter(row => row.status === 'current')).toHaveLength(current);
    expect(active.filter(row => row.status === 'retired')).toHaveLength(retired);
    expect(active).toHaveLength(current + retired);
    expect(stored).toHaveLength(active.length);

    for (const row of active) {
      expect(objects.get(`${tenant}/${row.id}`)?.byteLength).toBe(row.size);
    }

    expect(active.reduce((sum, row) => sum + row.size, 0))
      .toBe(stored.reduce((sum, [, body]) => sum + body.byteLength, 0));
  }
  const publish = (expected: string | null) => publishServiceImage(id, expected, data);
  const read = async () => {
    const result = await loadServiceImage(id);
    if (!result.success) {
      throw new Error('Expected authorized read');
    }
    return result.image;
  };
  const userId = randomUUID();
  await db.insert(organizationMembersSchema).values([organizationId, other!.id].map(id => ({
    organizationId: id,
    clerkUserId: userId,
    role: 'owner',
  })));
  organization.mockResolvedValue({ userId: null });

  expect((await publish(null)).success).toBe(false);

  organization.mockResolvedValue({ userId, orgId: other!.clerkOrgId });

  expect((await publish(null)).success).toBe(false);
  expect((await loadServiceImage(id)).success).toBe(false);
  expect(prepare).not.toHaveBeenCalled();

  organization.mockResolvedValue({ userId, orgId: org!.clerkOrgId });

  expect((await publish(null)).success).toBe(true);

  const first = (await read())!;

  expect(first.alt).toBe('A published example');
  expect((await publish(null)).success).toBe(false);
  expect(upload).toHaveBeenCalledTimes(1);

  await reconcile(organizationId, 1);
  organization.mockResolvedValue({ userId, orgId: other!.clerkOrgId });
  const [second] = await db.insert(catalogItemsSchema).values({
    name: 'Portrait',
    type: 'service',
    organizationId: other!.id,
  }).returning();

  expect((await publishServiceImage(second!.id, null, data)).success).toBe(true);

  await reconcile(other!.id, 1);
  organization.mockResolvedValue({ userId, orgId: org!.clerkOrgId });
  upload.mockRejectedValueOnce(new Error('lost PUT'));
  remove.mockRejectedValueOnce(new Error('unavailable'));

  expect((await publish(first.id)).success).toBe(false);
  expect(await read()).toEqual(first);

  await reconcile(organizationId, 1, 1);
  const failed = remove.mock.calls[0]![1];
  await cleanImages(organizationId);
  await reconcile(organizationId, 1);

  expect(remove).toHaveBeenLastCalledWith(organizationId, failed);

  // Use the isolated fixture owner for the out-of-band revocation only.
  const { Client } = await import('pg');
  const admin = new Client({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: 'postgres', database: process.env.DB_NAME });
  await admin.connect();
  try {
    await db.transaction(async (tx) => {
      const locked = await currentImage(tx, organizationId, id, { userId, orgId: org!.clerkOrgId });

      expect(locked.image).toEqual(first);

      await admin.query('SET lock_timeout = \'250ms\'');

      await expect(admin.query('DELETE FROM organization_members WHERE organization_id = $1 AND clerk_user_id = $2', [organizationId, userId]))
        .rejects.toMatchObject({ code: '55P03' });
    });
    upload.mockImplementationOnce(async () => {
      await admin.query('DELETE FROM organization_members WHERE organization_id = $1 AND clerk_user_id = $2', [organizationId, userId]);
    });

    expect((await publish(first.id)).success).toBe(false);
    expect((await loadServiceImage(id)).success).toBe(false);

    await db.insert(organizationMembersSchema).values({ organizationId, clerkUserId: userId, role: 'owner' });

    expect(await read()).toEqual(first);
  } finally {
    await admin.end();
  }
  const results = await Promise.all([publish(first.id), publish(first.id)]);

  expect(results.filter(r => r.success)).toHaveLength(1);

  await reconcile(organizationId, 1);
  const next = (await read())!;

  expect(next.id).not.toBe(first.id);
  expect(remove).not.toHaveBeenCalledWith(organizationId, next.id);
  expect((await publishServiceImage(id, first.id, null)).success).toBe(false);
  expect((await publishServiceImage(id, next.id, null)).success).toBe(true);
  expect(await read()).toBeNull();

  await reconcile(organizationId, 0);
  await reconcile(other!.id, 1);
  const revision = async () => {
    const result = await loadServiceImage(id);
    if (!result.success) {
      throw new Error('Expected revision');
    }
    return result.revision;
  };
  const delayed = async (intervene: () => Promise<void>) => {
    const initial = await revision();
    let resume!: () => void;
    let entered!: () => void;
    const wait = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    upload.mockImplementationOnce(async () => {
      entered();
      await wait;
    });
    const late = publish(initial);
    await ready;
    try {
      await intervene();
    } finally {
      resume();
    }

    expect((await late).success).toBe(false);
    expect(await read()).toBeNull();
    expect(await revision()).not.toBe(initial);
  };
  await delayed(async () => {
    expect((await publish(await revision())).success).toBe(true);
    expect((await publishServiceImage(id, await revision(), null)).success).toBe(true);
  });
  await delayed(async () => {
    expect((await saveServices([{ id: retained!.id, name: 'Second', price: '45' }])).success).toBe(true);

    await db.update(catalogItemsSchema).set({ isActive: true }).where(eq(catalogItemsSchema.id, id));
  });

  expect((await publish(await revision())).success).toBe(true);

  const beforeLoss = (await read())!;
  const transaction = db.transaction.bind(db);
  const spy = vi.spyOn(db, 'transaction');
  upload.mockImplementationOnce(async () => {
    spy.mockImplementationOnce(async (work) => {
      await transaction(work);
      throw new Error('lost commit reply');
    });
  });
  try {
    expect((await publish(beforeLoss.id)).success).toBe(false);
  } finally {
    spy.mockRestore();
  }
  const committed = (await read())!;

  expect(committed.id).not.toBe(beforeLoss.id);
  expect(remove).not.toHaveBeenCalledWith(organizationId, committed.id);
  expect((await publishServiceImage(retained!.id, null, data)).success).toBe(true);

  const [customer] = await db.insert(customersSchema).values({ organizationId, name: 'Synthetic' }).returning();
  await db.insert(bookingsSchema).values({
    organizationId,
    customerId: customer!.id,
    catalogItemId: retained!.id,
    bookingType: 'service',
    status: 'confirmed',
    startsAt: new Date(),
    endsAt: new Date(Date.now() + 60000),
  });

  expect((await saveServices([])).success).toBe(true);
  expect((await loadServiceImage(id)).success).toBe(false);
  expect(await loadServiceImage(retained!.id)).toMatchObject({ success: true, image: { alt: 'A published example' } });

  await db.update(catalogItemsSchema).set({ isActive: true }).where(eq(catalogItemsSchema.id, id));

  expect(await read()).toBeNull();

  await reconcile(organizationId, 1);
  await reconcile(other!.id, 1);
  const rows = await db.select().from(serviceImagesSchema).where(eq(serviceImagesSchema.serviceId, id));

  expect(rows.every(row => row.status === 'deleted')).toBe(true);
});

it.runIf(isolated).each(['dental', 'photography'])('scopes option images to effective published values for %s', async (businessCategoryId) => {
  const { publishBookingRequirements } = await import('./booking-requirements');
  const userId = randomUUID();
  const orgId = randomUUID();
  const [tenant] = await db.insert(organizationsSchema).values({ userId, clerkOrgId: orgId, businessName: randomUUID(), businessCategoryId }).returning();
  const organizationId = tenant!.id;
  const member = randomUUID();
  await db.insert(organizationMembersSchema).values([
    { organizationId, clerkUserId: userId, role: 'owner' },
    { organizationId, clerkUserId: member, role: 'member' },
  ]);
  const [one, two] = await db.insert(catalogItemsSchema).values(['Example', 'Other'].map(name => ({
    organizationId,
    type: 'service' as const,
    name,
    config: { durationMinutes: 30, price: 40 },
  }))).returning();
  await db.execute((await import('drizzle-orm')).sql`INSERT INTO staff (organization_id,name,role) VALUES (${organizationId},'Example','provider')`);
  organization.mockResolvedValue({ userId, orgId });
  const publish = async (revision: string | null, optionValue: string) => {
    const result = await publishBookingRequirements({
      schema_version: 1,
      entities: { finish_choice: { type: 'enum', role: 'booking_subject', values: [{ value: optionValue }, { value: 'Plain' }] } },
      service_overrides: { [two!.id]: { finish_choice: { applicable: false } } },
    }, revision);
    if (!result.ok) {
      throw new Error(result.message);
    }
    return result.data.revision;
  };
  const revision = await publish(null, 'Fine');
  const target = { fieldName: 'finish_choice', optionValue: 'Fine', publicationRevision: revision };
  const file = new FormData();
  file.set('image', new Blob(['sample'], { type: 'image/png' }), 'image.png');
  file.set('alt', 'Fine example');
  const id = one!.id;
  const save = () => publishServiceImage(id, null, file, target);
  prepare.mockImplementation(() => ({ asset: { id: randomUUID(), contentType: 'image/png', size: 6 }, upload }));
  upload.mockReset();
  organization.mockResolvedValue({ userId: member, orgId });

  expect((await save()).success).toBe(false);

  organization.mockResolvedValue({ userId, orgId });

  expect((await publishServiceImage(two!.id, null, file, target)).success).toBe(false);
  expect(upload).not.toHaveBeenCalled();
  expect((await save()).success).toBe(true);
  expect((await publishServiceImage(id, null, file, { ...target, optionValue: 'Other' })).success).toBe(false);

  const initial = await loadServiceImage(id, target);
  if (!initial.success || !initial.image) {
    throw new Error('Image not published');
  }

  expect((await publishServiceImage(id, null, file)).success).toBe(true);
  expect(await loadServiceImage(id, target)).toEqual(initial);

  upload.mockRejectedValueOnce(new Error('lost write'));

  expect((await publishServiceImage(id, initial.revision, file, target)).success).toBe(false);
  expect(await loadServiceImage(id, target)).toEqual(initial);

  const { Client } = await import('pg');
  const admin = new Client({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: 'postgres', database: process.env.DB_NAME });
  await admin.connect();
  try {
    const changeRole = (role: string) => admin.query('UPDATE organization_members SET role=$1 WHERE organization_id=$2 AND clerk_user_id=$3', [role, organizationId, userId]);
    upload.mockImplementationOnce(async () => {
      await changeRole('member');
    });

    expect((await publishServiceImage(id, initial.revision, file, target)).success).toBe(false);
    expect((await loadServiceImage(id, target)).success).toBe(false);

    await changeRole('owner');

    expect(await loadServiceImage(id, target)).toEqual(initial);
  } finally {
    await admin.end();
  }
  const next = await publish(revision, 'Fine');

  expect((await loadServiceImage(id, target)).success).toBe(false);

  const fresh = { ...target, publicationRevision: next };
  const query = (service: number, rev: string = next) => `image_services=${service}&image_field=finish_choice&image_revision=${rev}`;
  const request = (params: string, tenant = organizationId) => GET(
    new Request(`http://localhost/api/internal/organizations/${tenant}/services?${params}`, { headers: { 'x-internal-service-key': 'synthetic' } }),
    { params: Promise.resolve({ organizationId: String(tenant) }) },
  );
  const delivery = async (params: string, tenant = organizationId) => {
    const result = await request(params, tenant);

    expect(result.status).toBe(200);
    expect(result.headers.get('cache-control')).toContain('no-store');

    return (await result.json()).data;
  };
  vi.stubEnv('MEDIA_S3_BUCKET', 'fixture');
  setInternalAuthSecretForTests('synthetic');
  try {
    for (const invalid of ['image_field=finish_choice', 'image_revision=x', `${query(id)}&image_field=x`, `${query(id)}&image_services=1`, query(id, 'bad')]) {
      expect((await request(invalid)).status).toBe(422);
    }

    expect(await delivery(query(id))).toMatchObject({
      field: 'finish_choice',
      publication_revision: next,
      values: ['Fine', 'Plain'],
      images: [{ label: 'Fine', service_id: id, revision: initial.image.id }],
    });
    expect(await delivery(query(id, revision))).toEqual({ images: [] });
    expect(await delivery(query(two!.id))).toEqual({ images: [] });

    const [foreign] = await db.insert(organizationsSchema).values({ userId: randomUUID(), businessName: randomUUID(), businessCategoryId }).returning();

    expect(await delivery(query(id), foreign!.id)).toEqual({ images: [] });
  } finally {
    resetInternalAuthForTests();
    vi.unstubAllEnvs();
  }

  expect(await loadServiceImage(id, fresh)).toEqual(initial);

  let changed = next;
  upload.mockImplementationOnce(async () => {
    changed = await publish(next, 'New');
  });

  expect((await publishServiceImage(id, initial.revision, file, fresh)).success).toBe(false);

  vi.stubEnv('MEDIA_S3_BUCKET', 'fixture');
  setInternalAuthSecretForTests('synthetic');
  try {
    expect((await delivery(query(id, changed))).images).toEqual([]);
  } finally {
    resetInternalAuthForTests();
    vi.unstubAllEnvs();
  }
  const rows = await db.select().from(serviceImagesSchema).where(eq(serviceImagesSchema.serviceId, id));

  expect(rows.filter(row => row.status === 'current').map(row => row.fieldName)).toEqual([null]);
  expect((await publishServiceImage(id, initial.revision, file, { ...fresh, publicationRevision: changed, optionValue: 'New' })).success).toBe(true);
  expect((await saveServices([])).success).toBe(true);

  const retired = await db.select().from(serviceImagesSchema).where(eq(serviceImagesSchema.serviceId, id));

  expect(retired.some(row => row.status === 'current')).toBe(false);
}, 30000);
