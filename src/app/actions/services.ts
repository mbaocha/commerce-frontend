'use server';

import { isDeepStrictEqual } from 'node:util';

import { and, eq, inArray } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { bookingsSchema, catalogItemsSchema, knowledgeChunksSchema, organizationsSchema } from '@/models/Schema';
import {
  categoryLabels,
  changeServiceCategory,
  invalidateServiceChunks,
  lockServiceCatalogue,
  organizationServiceScope,
  serviceChunkScope,
  serviceLabelConflict,
} from '@/services/serviceCategories';
import { cleanImages, retireImages } from '@/services/serviceImages';
import { getBusinessTypeForOrg } from '@/utils/businessType';
import { embedBatch } from '@/utils/embeddings';
import { getOrganization } from '@/utils/organization';
import { categoryKey, categoryLabel } from '@/utils/serviceCategory';

export async function saveServices(services: any[]) {
  try {
    const authenticated = await getOrganization();
    if (!authenticated) {
      return { success: false as const, error: 'Organization not found' };
    }

    const result = await db.transaction(async (tx) => {
      const organization = await lockServiceCatalogue(tx, authenticated.id);
      const derivedBusinessType = getBusinessTypeForOrg(organization);
      if (derivedBusinessType !== 'services') {
        return { success: false as const, error: 'This organization is not configured for services.' };
      }

      // Get existing services
      const existingServices = await tx.select().from(catalogItemsSchema).where(organizationServiceScope(organization.id));
      const labels = new Map(categoryLabels(organization.serviceCategories, existingServices).map(label => [categoryKey(label), label]));
      const changedIndexInputs: number[] = [];

      // Get services that are referenced by appointments (cannot be deleted)
      const referencedServiceIds = await tx
        .selectDistinct({ catalogItemId: bookingsSchema.catalogItemId })
        .from(bookingsSchema)
        .where(
          and(
            eq(bookingsSchema.organizationId, organization.id),
            eq(bookingsSchema.bookingType, 'service'),
          ),
        );

      const referencedIds = new Set(
        referencedServiceIds.map(r => r.catalogItemId).filter((id): id is number => id !== null),
      );

      // Normalize and filter incoming services
      const existingById = new Map(existingServices.map(service => [service.id, service]));
      if (services.some(service => Object.hasOwn(service ?? {}, 'completionOperation')
        || Object.hasOwn(service ?? {}, 'completion_operation'))
        || existingServices.some(row => !row.config || typeof row.config !== 'object' || Array.isArray(row.config))) {
        return { success: false as const, error: 'Use the requirements publication process to manage scheduling.' };
      }
      const servicesToSave = services
        .map((service: any) => {
          const name = String(service?.name ?? '').trim();
          const priceStr = String(service?.price ?? '').trim();
          const durationStr = String(service?.duration ?? service?.durationMinutes ?? '').trim();
          const details = String(service?.details ?? '').trim();
          const reservationFeeStr = String(service?.reservationFee ?? '').trim();
          const id = service?.id == null ? null : Number(service.id);
          const previous = id === null ? undefined : existingById.get(id);
          let category = previous?.config.category;
          if (service?.category !== undefined) {
            if (service.category === null) {
              category = undefined;
            } else {
              category = typeof service.category === 'string' ? labels.get(categoryKey(service.category)) : undefined;
              if (category === undefined) {
                throw new Error('Please select an existing category or Uncategorized.');
              }
            }
          }
          if (previous && (
            name !== previous.name
            || details !== previous.config.details
            || category !== previous.config.category
            || (Number.parseFloat(priceStr) || 0) !== previous.config.price
          )) {
            changedIndexInputs.push(previous.id);
          }

          return {
            id,
            operation: previous && Object.hasOwn(previous.config, 'completionOperation')
              ? { completionOperation: previous.config.completionOperation }
              : {},
            category,
            name,
            priceStr,
            durationStr,
            details,
            reservationFeeStr,
          };
        })
        // Keep services even if price/duration are empty to avoid unintended deletions;
        // only drop rows with no name.
        .filter(s => s.name !== '');

      const incomingIds = servicesToSave.flatMap(service => service.id === null ? [] : [service.id]);
      if (new Set(incomingIds).size !== incomingIds.length || incomingIds.some(id => !existingById.has(id))) {
        return { success: false as const, error: 'Select distinct services from this catalogue.' };
      }
      const retained = existingServices.filter(service =>
        service.isActive && !incomingIds.includes(service.id) && referencedIds.has(service.id));
      const conflict = serviceLabelConflict([
        ...servicesToSave,
        ...retained.map(service => ({ name: service.name, category: service.config.category })),
      ]);
      if (conflict) {
        return { success: false as const, error: conflict };
      }

      const servicesToInsert: (typeof catalogItemsSchema.$inferInsert)[] = [];
      for (const service of servicesToSave) {
        const fields = {
          name: service.name,
          config: {
            ...service.operation,
            price: Number.parseFloat(service.priceStr) || 0,
            durationMinutes: Number.parseInt(service.durationStr, 10) || 0,
            details: service.details,
            reservationFee: Number.parseFloat(service.reservationFeeStr) || 0,
            ...(service.category === undefined ? {} : { category: service.category }),
          },
          isActive: true,
        };
        if (service.id) {
          await tx.update(catalogItemsSchema).set({ ...fields, updatedAt: new Date() })
            .where(and(eq(catalogItemsSchema.id, service.id), organizationServiceScope(organization.id)));
        } else {
          servicesToInsert.push({ ...fields, organizationId: organization.id, type: 'service' });
        }
      }
      const created = servicesToInsert.length
        ? await tx.insert(catalogItemsSchema).values(servicesToInsert).returning({ id: catalogItemsSchema.id })
        : [];

      // Soft-delete services that are no longer in the list, BUT only if they're not referenced by appointments
      const servicesToDelete = existingServices
        .filter(existing => !incomingIds.includes(existing.id))
        .filter(existing => !referencedIds.has(existing.id));

      if (servicesToDelete.length > 0) {
        const idsToDelete = servicesToDelete.map(s => s.id);
        await retireImages(tx, organization.id, idsToDelete, undefined, undefined, true);
        await tx
          .update(catalogItemsSchema)
          .set({
            isActive: false,
            updatedAt: new Date(),
          })
          .where(and(organizationServiceScope(organization.id), inArray(catalogItemsSchema.id, idsToDelete)));
      }

      await invalidateServiceChunks(tx, organization.id, changedIndexInputs);
      return { success: true as const, message: 'Services saved successfully', createdServiceIds: created.map(row => row.id), retired: servicesToDelete.length };
    });
    if (result.success) {
      const { retired, ...saved } = result;
      if (retired) {
        await cleanImages(authenticated.id).catch(() => undefined);
      }
      refreshServiceIndex(authenticated.id);
      return saved;
    }
    return result;
  } catch (error) {
    console.error('Error saving services:', error);
    return {
      success: false as const,
      error: error instanceof Error && error.message === 'Please select an existing category or Uncategorized.'
        ? error.message
        : 'Failed to save services',
    };
  }
}

export async function loadServiceCategories() {
  const organization = await getOrganization();
  if (!organization) {
    return { success: false as const, error: 'Organization not found' };
  }
  return db.transaction(async (tx) => {
    const [row] = await tx.select({ categories: organizationsSchema.serviceCategories })
      .from(organizationsSchema).where(eq(organizationsSchema.id, organization.id));
    const services = await tx.select({ config: catalogItemsSchema.config })
      .from(catalogItemsSchema).where(organizationServiceScope(organization.id));
    return { success: true as const, categories: categoryLabels(row?.categories ?? [], services) };
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' });
}

export async function saveServiceCategory(operation: 'create' | 'rename' | 'delete', name: string, newName?: string) {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return { success: false as const, error: 'Organization not found' };
    }
    const { reindex, ...result } = await changeServiceCategory(organization.id, operation, name, newName);
    if (reindex) {
      refreshServiceIndex(organization.id);
    }
    return { success: true as const, ...result };
  } catch (error) {
    return { success: false as const, error: error instanceof Error && !('query' in error)
      ? error.message
      : 'Could not save category' };
  }
}

function refreshServiceIndex(organizationId: number) {
  void indexServiceChunks(organizationId).catch(error =>
    console.error('[services] Service index refresh failed:', error),
  );
}

async function indexServiceChunks(organizationId: number) {
  async function readRows(executor: Pick<typeof db, 'select'>) {
    const services = await executor.select({
      id: catalogItemsSchema.id,
      name: catalogItemsSchema.name,
      config: catalogItemsSchema.config,
    }).from(catalogItemsSchema)
      .where(and(organizationServiceScope(organizationId), eq(catalogItemsSchema.isActive, true)))
      .orderBy(catalogItemsSchema.id);
    return services.flatMap(({ id, name, config }) => {
      if (typeof config.details !== 'string' || !config.details.trim()) {
        return [];
      }
      const details = config.details.trim();
      const parts = [`Service: ${name}`];
      if (config.category) {
        parts.push(`Category: ${config.category}`);
      }
      if (config.price) {
        parts.push(`Price: ${config.price}`);
      }
      return [{ id, details, embedText: `[${parts.join(' | ')}]\n${details}` }];
    });
  }

  const rows = await readRows(db);
  const embeddings = rows.length ? await embedBatch(rows.map(row => row.embedText)) : [];
  await db.transaction(async (tx) => {
    await lockServiceCatalogue(tx, organizationId);
    if (!isDeepStrictEqual(rows, await readRows(tx))) {
      return;
    }
    await tx.delete(knowledgeChunksSchema).where(serviceChunkScope(organizationId));
    if (rows.length) {
      await tx.insert(knowledgeChunksSchema).values(rows.map((row, index) => ({
        orgId: organizationId,
        sourceType: 'service' as const,
        sourceId: row.id,
        content: row.details,
        embedding: embeddings[index]!,
      })));
    }
  });
}

export async function loadServices() {
  try {
    // Get organization
    const organization = await getOrganization();
    if (!organization) {
      return { success: true, data: [] };
    }
    const services = await db
      .select()
      .from(catalogItemsSchema)
      .where(
        and(
          eq(catalogItemsSchema.organizationId, organization.id),
          eq(catalogItemsSchema.type, 'service'),
        ),
      );
    return {
      success: true,
      data: services.map((service) => {
        const config = (service.config ?? {}) as Record<string, any>;
        return {
          id: service.id,
          name: service.name,
          price: config.price ?? '',
          durationMinutes: config.durationMinutes ?? '',
          duration: config.durationMinutes ?? '',
          details: config.details ?? '',
          reservationFee: config.reservationFee ?? '',
          category: categoryLabel(config.category),
        };
      }),
    };
  } catch (error) {
    console.error('Error loading services:', error);
    return {
      success: false,
      error: 'Failed to load services',
    };
  }
}
