'use server';

import { and, eq, inArray, sql } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { appointmentsSchema, servicesSchema } from '@/models/Schema';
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
      .from(servicesSchema)
      .where(eq(servicesSchema.organizationId, organization.id));

    // Get services that are referenced by appointments (cannot be deleted)
    const referencedServiceIds = await db
      .selectDistinct({ serviceId: appointmentsSchema.serviceId })
      .from(appointmentsSchema)
      .where(
        and(
          eq(appointmentsSchema.organizationId, organization.id),
          sql`${appointmentsSchema.serviceId} IS NOT NULL`
        )
      );

    const referencedIds = new Set(
      referencedServiceIds.map((r) => r.serviceId).filter((id): id is number => id !== null)
    );

    // Normalize and filter incoming services
    const servicesToSave = services
      .map((service: any) => {
        const name = String(service?.name ?? '').trim();
        const role = String(service?.role ?? '').trim();
        const priceStr = String(service?.price ?? '').trim();
        const durationStr = String(service?.duration ?? service?.durationMinutes ?? '').trim();
        const details = String(service?.details ?? '').trim();

        return {
          id: service?.id ? parseInt(String(service.id)) : null,
          name,
          role,
          priceStr,
          durationStr,
          details,
        };
      })
      .filter((s) => s.name !== '' && s.role !== '' && s.priceStr !== '' && s.durationStr !== '');

    const servicesToInsert = servicesToSave
      .filter((s) => !s.id) // New services without ID
      .map((s) => ({
        organizationId: organization.id,
        name: s.name,
        role: s.role,
        price: s.priceStr,
        durationMinutes: parseInt(s.durationStr) || 0,
        details: s.details,
      }));

    const servicesToUpdate = servicesToSave.filter((s) => s.id); // Existing services with ID

    // Update existing services
    for (const service of servicesToUpdate) {
      await db
        .update(servicesSchema)
        .set({
          name: service.name,
          role: service.role,
          price: service.priceStr,
          durationMinutes: parseInt(service.durationStr) || 0,
          details: service.details,
        })
        .where(eq(servicesSchema.id, service.id!));
    }

    // Insert new services
    if (servicesToInsert.length > 0) {
      await db.insert(servicesSchema).values(servicesToInsert);
    }

    // Delete services that are no longer in the list, BUT only if they're not referenced by appointments
    const incomingIds = new Set(
      servicesToSave.map((s) => s.id).filter((id): id is number => id !== null)
    );
    const servicesToDelete = existingServices
      .filter((existing) => !incomingIds.has(existing.id))
      .filter((existing) => !referencedIds.has(existing.id));

    if (servicesToDelete.length > 0) {
      const idsToDelete = servicesToDelete.map((s) => s.id);
      await db
        .delete(servicesSchema)
        .where(inArray(servicesSchema.id, idsToDelete));
    }

    return {
      success: true,
      message: 'Services saved successfully'
    };
  } catch (error) {
    console.error('Error saving services:', error);
    return {
      success: false,
      error: 'Failed to save services'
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
      .from(servicesSchema)
      .where(eq(servicesSchema.organizationId, organization.id));
    console.log('[services.load] rows=', services.length);
    return {
      success: true,
      data: services
    };
  } catch (error) {
    console.error('Error loading services:', error);
    return {
      success: false,
      error: 'Failed to load services'
    };
  }
}
