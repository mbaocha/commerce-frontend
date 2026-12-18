'use server';

import { Buffer } from 'node:buffer';

import { auth } from '@clerk/nextjs/server';
import { and, eq } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { serviceImagesSchema as images } from '@/models/Schema';
import { cleanImages, currentImage, type OptionTarget, optionTarget, retireImages } from '@/services/serviceImages';
import { getOrganization } from '@/utils/organization';
import { prepareImage } from '@/utils/storage';

const failure = { success: false as const, error: 'Image unavailable. Reload the service and try again.' };

export async function loadServiceImage(serviceId: number, target?: OptionTarget) {
  try {
    const option = optionTarget.optional().parse(target);
    const actor = await auth();
    const organization = await getOrganization();
    if (!organization || !Number.isSafeInteger(serviceId) || serviceId < 1) {
      return failure;
    }
    const image = await db.transaction(tx => currentImage(tx, organization.id, serviceId, actor, option));
    return { success: true as const, ...image };
  } catch {
    return failure;
  }
}

export async function publishServiceImage(serviceId: number, expected: string | null, data: FormData | null, target?: OptionTarget) {
  let tenant: number | undefined;
  let pending: string | undefined;
  try {
    const option = optionTarget.optional().parse(target);
    const actor = await auth();
    const organization = await getOrganization();
    if (!organization || !Number.isSafeInteger(serviceId) || serviceId < 1
      || (expected !== null && typeof expected !== 'string') || (!expected && data === null)) {
      return failure;
    }
    const orgId = organization.id;
    const previous = await db.transaction(tx => currentImage(tx, orgId, serviceId, actor, option));
    if (previous.revision !== expected) {
      return failure;
    }
    tenant = orgId;
    if (data !== null) {
      const file = data.get('image');
      const alt = data.get('alt');
      if (!file || typeof file === 'string' || !file.size || file.size > 900000
        || typeof alt !== 'string' || !alt.trim() || alt.length > 300) {
        return failure;
      }
      const { asset, upload } = await prepareImage(orgId, file.type, Buffer.from(await file.arrayBuffer()));
      await db.insert(images).values({ ...asset, ...option, organizationId: orgId, serviceId, alt: alt.trim(), status: 'pending' });
      pending = asset.id;
      await upload();
    }
    const image = await db.transaction(async (tx) => {
      const current = await currentImage(tx, orgId, serviceId, actor, option);
      if (current.revision !== expected) {
        throw new Error('Changed publication');
      }
      await retireImages(tx, orgId, [serviceId], pending, option);
      if (!pending) {
        return currentImage(tx, orgId, serviceId, actor, option);
      }
      const [published] = await tx.update(images).set({ status: 'current', updatedAt: new Date() }).where(and(
        eq(images.id, pending),
        eq(images.organizationId, orgId),
        eq(images.serviceId, serviceId),
        eq(images.status, 'pending'),
      )).returning({ id: images.id, alt: images.alt });
      if (!published) {
        throw new Error('Expired upload');
      }
      return { image: published, revision: published.id };
    });
    return { success: true as const, ...image };
  } catch {
    if (pending && tenant) {
      await db.update(images).set({ status: 'retired' }).where(and(
        eq(images.organizationId, tenant),
        eq(images.id, pending),
        eq(images.status, 'pending'),
      )).catch(() => undefined);
    }
    return failure;
  } finally {
    if (tenant) {
      await cleanImages(tenant).catch(() => undefined);
    }
  }
}
