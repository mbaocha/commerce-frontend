import { and, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';

import { db } from '@/libs/DB';
import { catalogItemsSchema as services, organizationEntityPublicationsSchema as publications, organizationsSchema, serviceImagesSchema as images } from '@/models/Schema';
import { lockServiceCatalogue, organizationServiceScope, qualifyServiceName } from '@/services/serviceCategories';
import { getBusinessTypeForOrg } from '@/utils/businessType';
import { servicePhraseKey } from '@/utils/serviceCategory';
import { deleteImage, signImage } from '@/utils/storage';

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

export const optionTarget = z.object({
  fieldName: z.string().min(1),
  optionValue: z.string().min(1),
  publicationRevision: z.string().uuid(),
}).strict();
export type OptionTarget = z.infer<typeof optionTarget>;

const choice = z.object({
  type: z.string().optional(),
  enabled: z.boolean().optional(),
  applicable: z.boolean().optional(),
  values: z.array(z.object({ value: z.string() })).optional(),
});
const publishedFields = z.object({
  entities: z.record(z.string(), choice),
  service_overrides: z.record(z.string(), z.record(z.string(), choice)),
});

function includesOption(configuration: z.infer<typeof publishedFields>, serviceId: number, name: string, value: string) {
  if (!Object.hasOwn(configuration.entities, name)) {
    return false;
  }
  const base = configuration.entities[name];
  const override = configuration.service_overrides[String(serviceId)]?.[name];
  const applicable = override?.applicable ?? base?.applicable;
  return base?.type === 'enum' && base.enabled !== false
    && applicable !== false && base.values?.some(item => item.value === value) === true;
}

function imageScope(option?: OptionTarget) {
  return option
    ? and(eq(images.fieldName, option.fieldName), eq(images.optionValue, option.optionValue))
    : isNull(images.fieldName);
}

// Run inside the existing locked publication. Never revive a withdrawn value.
export async function reconcileOptionImages(tx: Transaction, organizationId: number, document: unknown, revision: string) {
  const active = await tx.select().from(images).where(and(eq(images.organizationId, organizationId), isNotNull(images.fieldName), eq(images.status, 'current')));
  if (!active.length) {
    return;
  }
  const config = publishedFields.safeParse(document);
  const retained = active.filter(row => row.serviceId !== null && config.success && includesOption(config.data, row.serviceId, row.fieldName!, row.optionValue!));
  const keep = new Set(retained.map(row => row.id));
  for (const status of ['current', 'retired'] as const) {
    const ids = active.filter(row => keep.has(row.id) === (status === 'current')).map(row => row.id);
    if (ids.length) {
      await tx.update(images).set(status === 'current' ? { publicationRevision: revision } : { status, updatedAt: new Date() })
        .where(and(eq(images.organizationId, organizationId), inArray(images.id, ids)));
    }
  }
}

export async function lockImagePublisher(tx: Transaction, organizationId: number, actor: { userId: string | null; orgId?: string | null }) {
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
  return organization;
}

export async function currentImage(tx: Transaction, organizationId: number, serviceId: number, actor: { userId: string | null; orgId?: string | null }, option?: OptionTarget) {
  const organization = await lockImagePublisher(tx, organizationId, actor);
  if (option) {
    if (!actor.orgId) {
      throw new Error('Active owner required');
    }
    const lock = await tx.execute(sql`SELECT public.lock_owner_entity_publication(
      ${organizationId}, ${actor.userId}, ${actor.orgId}, false) AS authorized`);
    if (lock.rows[0]?.authorized !== true) {
      throw new Error('Owner required');
    }
    const [publication] = await tx.select().from(publications).where(eq(publications.organizationId, organizationId));
    if (!publication || publication.revision !== option.publicationRevision
      || !includesOption(publishedFields.parse(publication.entityConfiguration), serviceId, option.fieldName, option.optionValue)) {
      throw new Error('Unavailable choice');
    }
  }
  const [service] = await tx.select({ revision: option ? services.optionImageRevision : services.imageRevision }).from(services).where(and(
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
    imageScope(option),
    eq(images.status, 'current'),
  ));
  if (!option && image && service.revision !== image.id) {
    throw new Error('Inconsistent publication');
  }
  return { image: image ?? null, revision: service.revision };
}

export async function retireImages(tx: Transaction, organizationId: number, ids: number[], replacement?: string, option?: OptionTarget, retireService = false) {
  const revision = replacement ?? sql`gen_random_uuid()`;
  await tx.update(services).set(retireService
    ? { imageRevision: revision, optionImageRevision: sql`gen_random_uuid()` }
    : option ? { optionImageRevision: revision } : { imageRevision: revision })
    .where(and(organizationServiceScope(organizationId), inArray(services.id, ids)));
  await tx.update(images).set({ status: 'retired', updatedAt: new Date() }).where(and(
    eq(images.organizationId, organizationId),
    inArray(images.serviceId, ids),
    retireService ? undefined : imageScope(option),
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

// Only called by the authenticated Core catalogue reader. Never put signed
// URLs in the catalogue cache. Lock against publication until signing ends.
export async function serviceImageDelivery(organizationId: number, ids: number[]) {
  return db.transaction(async (tx) => {
    const organization = await lockServiceCatalogue(tx, organizationId);
    if (getBusinessTypeForOrg(organization) !== 'services') {
      return [];
    }
    const catalogue = await tx.select({
      id: services.id,
      name: services.name,
      config: services.config,
      revision: services.imageRevision,
    }).from(services).where(and(organizationServiceScope(organizationId), eq(services.isActive, true)));
    const published = await tx.select().from(images).where(and(
      eq(images.organizationId, organizationId),
      eq(images.status, 'current'),
      inArray(images.serviceId, ids),
      isNull(images.fieldName),
    ));
    const ordered = ids.flatMap((id) => {
      const service = catalogue.find(row => row.id === id);
      const image = published.find(row => row.serviceId === id);
      if (!service || !image || service.revision !== image.id) {
        return [];
      }
      const ambiguous = catalogue.some(row => row.id !== id && servicePhraseKey(row.name) === servicePhraseKey(service.name));
      const label = ambiguous ? qualifyServiceName(service.name, service.config.category) : service.name.trim();
      return [{ service_id: id, label, revision: image.id, alt: image.alt }];
    });
    return signRows(organizationId, ordered);
  });
}

async function signRows(organizationId: number, ordered: { service_id: number; label: string; revision: string; alt: string }[]) {
  return Promise.all(ordered.map(async (row) => {
    return { ...row, ...await signedImage(organizationId, row.revision) };
  }));
}

export async function signedImage(organizationId: number, revision: string) {
  const url = new URL(await signImage(organizationId, revision));
  const query = url.searchParams;
  const stamp = query.get('X-Amz-Date') ?? '';
  const ttl = Number(query.get('X-Amz-Expires'));
  const issued = Date.parse(stamp.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, '$1-$2-$3T$4:$5:$6Z'));
  const now = Date.now();
  if (!url.pathname.endsWith(`/media/${organizationId}/${revision}`)
    || !query.get('X-Amz-Signature') || !Number.isInteger(ttl) || ttl < 1 || ttl > 300
    || !Number.isFinite(issued) || issued > now || issued + ttl * 1000 <= now) {
    throw new Error('Invalid signed image');
  }
  return { organization_id: organizationId, url: url.href, expires_at: issued / 1000 + ttl };
}

export async function optionImageDelivery(organizationId: number, serviceId: number, field: string, revision: string) {
  return db.transaction(async (tx) => {
    const organization = await lockServiceCatalogue(tx, organizationId);
    const [service] = await tx.select({ id: services.id }).from(services).where(and(
      organizationServiceScope(organizationId),
      eq(services.id, serviceId),
      eq(services.isActive, true),
    ));
    const [publication] = await tx.select().from(publications).where(and(
      eq(publications.organizationId, organizationId),
      eq(publications.revision, revision),
    ));
    const config = publishedFields.safeParse(publication?.entityConfiguration);
    if (!service || getBusinessTypeForOrg(organization) !== 'services' || !config.success) {
      return { images: [] };
    }
    const values = config.data.entities[field]?.values?.map(item => item.value);
    if (!values?.length || values.length > 8 || new Set(values).size !== values.length
      || !values.every(value => includesOption(config.data, serviceId, field, value))) {
      return { images: [] };
    }
    const rows = await tx.select().from(images).where(and(
      eq(images.organizationId, organizationId),
      eq(images.serviceId, serviceId),
      eq(images.fieldName, field),
      eq(images.publicationRevision, revision),
      eq(images.status, 'current'),
    ));
    const ordered = values.flatMap((label) => {
      const match = rows.find(row => row.optionValue === label);
      return match ? [{ service_id: serviceId, label, revision: match.id, alt: match.alt }] : [];
    });
    return { field, publication_revision: revision, values, images: await signRows(organizationId, ordered) };
  });
}
