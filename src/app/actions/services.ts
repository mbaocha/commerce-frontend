'use server';

import { auth } from '@clerk/nextjs/server';
import { and, eq, inArray } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { bookingsSchema, catalogItemsSchema, organizationsSchema } from '@/models/Schema';
import { catalogueServiceConfig } from '@/services/serviceCatalogueFields';
import { refreshServiceIndex } from '@/services/serviceCatalogueIndex';
import {
  categoryLabels,
  changeServiceCategory,
  invalidateServiceChunks,
  lockServiceCatalogue,
  organizationServiceScope,
  serviceLabelConflict,
} from '@/services/serviceCategories';
import { cleanImages, retireImages } from '@/services/serviceImages';
import { supportsAppointments } from '@/services/serviceScheduling';
import { getBusinessTypeForOrg } from '@/utils/businessType';
import { getOrganization } from '@/utils/organization';
import { categoryKey, categoryLabel } from '@/utils/serviceCategory';

export async function saveServices(services: any[], expected?: {
  organizationId: number;
  activeServices: { id: number; updatedAt: string }[];
}) {
  try {
    const authenticated = await getOrganization();
    if (!authenticated || (expected && expected.organizationId !== authenticated.id)) {
      return { success: false as const, error: 'The active organization changed. Reload the service list.' };
    }

    const result = await db.transaction(async (tx) => {
      const organization = await lockServiceCatalogue(tx, authenticated.id);
      const derivedBusinessType = getBusinessTypeForOrg(organization);
      if (derivedBusinessType !== 'services') {
        return { success: false as const, error: 'This organization is not configured for services.' };
      }

      // Get existing services
      const existingServices = await tx.select().from(catalogItemsSchema).where(organizationServiceScope(organization.id));
      if (expected) {
        const active = existingServices.filter(service => service.isActive);
        const versions = new Map(expected.activeServices.map(service => [service.id, service.updatedAt]));
        if (active.length !== versions.size || active.some(service => versions.get(service.id) !== service.updatedAt.toISOString())) {
          return { success: false as const, error: 'The service catalogue changed. Reload the service list before saving.' };
        }
      }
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
            previousConfig: previous?.config,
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
            ...service.previousConfig,
            ...catalogueServiceConfig({
              price: service.priceStr,
              duration: service.durationStr,
              details: service.details,
              reservationFee: service.reservationFeeStr,
              category: service.category,
            }),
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
      organizationId: organization.id,
      actorId: (await auth()).userId,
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
          isActive: service.isActive,
          supportsAppointments: supportsAppointments(service.config),
          completionOperation: config.completionOperation,
          updatedAt: service.updatedAt.toISOString(),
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
