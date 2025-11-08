'use server';

import { and, eq, inArray } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { appointmentsSchema, catalogItemsSchema } from '@/models/Schema';
import { getOrganization } from '@/utils/organization';

export async function saveServices(services: any[]) {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return { success: false, error: 'Organization not found' };
    }

    // Get existing services
    const existingServices = await db
      .select()
      .from(catalogItemsSchema)
      .where(
        and(
          eq(catalogItemsSchema.organizationId, organization.id),
          eq(catalogItemsSchema.type, 'service'),
        ),
      );

    // Get services that are referenced by appointments (cannot be deleted)
    const referencedServiceIds = await db
      .selectDistinct({ catalogItemId: appointmentsSchema.catalogItemId })
      .from(appointmentsSchema)
      .innerJoin(
        catalogItemsSchema,
        and(
          eq(appointmentsSchema.catalogItemId, catalogItemsSchema.id),
          eq(catalogItemsSchema.organizationId, organization.id),
          eq(catalogItemsSchema.type, 'service'),
        ),
      );

    const referencedIds = new Set(
      referencedServiceIds.map(r => r.catalogItemId).filter((id): id is number => id !== null),
    );

    // Normalize and filter incoming services
    const servicesToSave = services
      .map((service: any) => {
        const name = String(service?.name ?? '').trim();
        const role = String(service?.role ?? '').trim();
        const priceStr = String(service?.price ?? '').trim();
        const durationStr = String(service?.duration ?? service?.durationMinutes ?? '').trim();
        const details = String(service?.details ?? '').trim();
        const reservationFeeStr = String(service?.reservationFee ?? '').trim();

        return {
          id: service?.id ? Number.parseInt(String(service.id)) : null,
          name,
          role,
          priceStr,
          durationStr,
          details,
          reservationFeeStr,
        };
      })
      .filter(s => s.name !== '' && s.role !== '' && s.priceStr !== '' && s.durationStr !== '');

    const servicesToInsert = servicesToSave
      .filter(s => !s.id) // New services without ID
      .map(s => ({
        organizationId: organization.id,
        name: s.name,
        type: 'service' as const,
        config: {
          role: s.role,
          price: Number.parseFloat(s.priceStr) || 0,
          durationMinutes: Number.parseInt(s.durationStr, 10) || 0,
          details: s.details,
          reservationFee: Number.parseFloat(s.reservationFeeStr) || 0,
        },
        isActive: true,
      }));

    const servicesToUpdate = servicesToSave.filter(s => s.id); // Existing services with ID

    // Update existing services
    for (const service of servicesToUpdate) {
      await db
        .update(catalogItemsSchema)
        .set({
          name: service.name,
          config: {
            role: service.role,
            price: Number.parseFloat(service.priceStr) || 0,
            durationMinutes: Number.parseInt(service.durationStr, 10) || 0,
            details: service.details,
            reservationFee: Number.parseFloat(service.reservationFeeStr) || 0,
          },
        })
        .where(
          and(
            eq(catalogItemsSchema.id, service.id!),
            eq(catalogItemsSchema.organizationId, organization.id),
            eq(catalogItemsSchema.type, 'service'),
          ),
        );
    }

    // Insert new services
    if (servicesToInsert.length > 0) {
      await db.insert(catalogItemsSchema).values(servicesToInsert);
    }

    // Delete services that are no longer in the list, BUT only if they're not referenced by appointments
    const incomingIds = new Set(
      servicesToSave.map(s => s.id).filter((id): id is number => id !== null),
    );
    const servicesToDelete = existingServices
      .filter(existing => !incomingIds.has(existing.id))
      .filter(existing => !referencedIds.has(existing.id));

    if (servicesToDelete.length > 0) {
      const idsToDelete = servicesToDelete.map(s => s.id);
      await db
        .delete(catalogItemsSchema)
        .where(inArray(catalogItemsSchema.id, idsToDelete));
    }

    return {
      success: true,
      message: 'Services saved successfully',
    };
  } catch (error) {
    console.error('Error saving services:', error);
    return {
      success: false,
      error: 'Failed to save services',
    };
  }
}

export async function loadServices() {
  try {
    // Get organization
    const organization = await getOrganization();
    if (!organization) {
      return { success: true, data: [] };
    }
    console.log('[services.load] orgId=', organization.id);
    const services = await db
      .select()
      .from(catalogItemsSchema)
      .where(
        and(
          eq(catalogItemsSchema.organizationId, organization.id),
          eq(catalogItemsSchema.type, 'service'),
        ),
      );
    console.log('[services.load] rows=', services.length);
    return {
      success: true,
      data: services.map((service) => {
        const config = (service.config ?? {}) as Record<string, any>;
        return {
          id: service.id,
          name: service.name,
          role: config.role ?? '',
          price: config.price ?? '',
          durationMinutes: config.durationMinutes ?? '',
          duration: config.durationMinutes ?? '',
          details: config.details ?? '',
          reservationFee: config.reservationFee ?? '',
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
