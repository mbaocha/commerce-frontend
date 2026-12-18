import { and, eq, inArray, sql } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { catalogItemsSchema as services, organizationsSchema, serviceImagesSchema as images } from '@/models/Schema';
import { lockServiceCatalogue, organizationServiceScope } from '@/services/serviceCategories';
import { getBusinessTypeForOrg } from '@/utils/businessType';
import { deleteImage } from '@/utils/storage';

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export async function currentImage(tx: Transaction, organizationId: number, serviceId: number, actor: { userId: string | null; orgId?: string | null }) {
  const organization = await lockServiceCatalogue(tx, organizationId);
  // getOrganization is request-cached. Recheck the admitted actor against
  // the locked catalogue after storage I/O, including the legacy owner path.
  if (!actor.userId || (actor.orgId && actor.orgId !== organization.clerkOrgId)) {
    throw new Error('Unavailable organization');
  }
  if (!actor.orgId) {
    const owned = await tx.select({ id: organizationsSchema.id }).from(organizationsSchema)
      .where(eq(organizationsSchema.userId, actor.userId)).limit(2);
    if (owned.length !== 1 || owned[0]?.id !== organizationId) {
      throw new Error('Unavailable owner');
    }
  }
  if (organization.clerkOrgId) {
    const { rows: [member] } = await tx.execute(sql`
      SELECT public.lock_service_image_member(${organizationId}, ${actor.userId}) AS authorized
    `);
    if (member?.authorized !== true) {
      throw new Error('Unavailable membership');
    }
  }
  const [service] = await tx.select({ revision: services.imageRevision }).from(services).where(and(
    organizationServiceScope(organizationId),
    eq(services.id, serviceId),
    eq(services.isActive, true),
  )).for('update');
  if (!service || getBusinessTypeForOrg(organization) !== 'services') {
    throw new Error('Unavailable service');
  }
  const [image] = await tx.select({ id: images.id, alt: images.alt }).from(images).where(and(
    eq(images.organizationId, organizationId),
    eq(images.serviceId, serviceId),
    eq(images.status, 'current'),
  ));
  if (image && service.revision !== image.id) {
    throw new Error('Inconsistent publication');
  }
  return { image: image ?? null, revision: service.revision };
}

export async function retireImages(tx: Transaction, organizationId: number, ids: number[], replacement?: string) {
  await tx.update(services).set({ imageRevision: replacement ?? sql`gen_random_uuid()` })
    .where(and(organizationServiceScope(organizationId), inArray(services.id, ids)));
  await tx.update(images).set({ status: 'retired', updatedAt: new Date() }).where(and(
    eq(images.organizationId, organizationId),
    inArray(images.serviceId, ids),
    eq(images.status, 'current'),
  ));
}

// Retired rows never become current again. An ambiguous commit must never
// cause deletion of a current asset. Only reap abandoned uploads after timeout.
export async function cleanImages(organizationId: number) {
  await db.update(images).set({ status: 'retired' }).where(and(
    eq(images.organizationId, organizationId),
    eq(images.status, 'pending'),
    sql`${images.updatedAt} < now() - interval '15 minutes'`,
  ));
  const removed = await db.select({ id: images.id }).from(images).where(and(
    eq(images.organizationId, organizationId),
    eq(images.status, 'retired'),
  )).orderBy(images.updatedAt).limit(5);
  for (const { id } of removed) {
    try {
      await deleteImage(organizationId, id);
      await db.update(images).set({ status: 'deleted', updatedAt: new Date() })
        .where(and(eq(images.organizationId, organizationId), eq(images.id, id), eq(images.status, 'retired')));
    } catch {
      // A subsequent cleanup can safely retry the same tenant key.
      await db.update(images).set({ updatedAt: new Date() })
        .where(and(eq(images.organizationId, organizationId), eq(images.id, id), eq(images.status, 'retired')));
    }
  }
}
