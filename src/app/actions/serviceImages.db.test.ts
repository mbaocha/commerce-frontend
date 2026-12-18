import { randomUUID } from 'node:crypto';

import { eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';

import { db } from '@/libs/DB';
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
vi.mock('@/utils/storage', () => ({ prepareImage: prepare, deleteImage: remove }));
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
  prepare.mockImplementation(() => ({ asset: { id: randomUUID(), contentType: 'image/png', size: 7 }, upload }));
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

  upload.mockRejectedValueOnce(new Error('lost PUT'));
  remove.mockRejectedValueOnce(new Error('unavailable'));

  expect((await publish(first.id)).success).toBe(false);
  expect(await read()).toEqual(first);

  const failed = remove.mock.calls[0]![1];
  await cleanImages(organizationId);

  expect(remove).toHaveBeenLastCalledWith(organizationId, failed);

  // Use the isolated fixture owner for the out-of-band revocation only.
  const { Client } = await import('pg');
  const admin = new Client({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: 'postgres', database: process.env.DB_NAME });
  await admin.connect();
  try {
    await db.transaction(async (tx) => {
      const locked = await currentImage(tx, organizationId, id, { userId, orgId: org!.clerkOrgId });
      expect(locked.image).toEqual(first);
      await admin.query("SET lock_timeout = '250ms'");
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

  const next = (await read())!;

  expect(next.id).not.toBe(first.id);
  expect(remove).not.toHaveBeenCalledWith(organizationId, next.id);
  expect((await publishServiceImage(id, first.id, null)).success).toBe(false);
  expect((await publishServiceImage(id, next.id, null)).success).toBe(true);
  expect(await read()).toBeNull();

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

  const rows = await db.select().from(serviceImagesSchema).where(eq(serviceImagesSchema.serviceId, id));

  expect(rows.every(row => row.status === 'deleted')).toBe(true);
});
