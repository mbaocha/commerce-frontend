'use server';

import { auth } from '@clerk/nextjs/server';
import { and, eq, inArray, sql } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { appointmentsSchema, organizationsSchema, servicesSchema } from '@/models/Schema';

export async function saveServices(services: any[]) {
  try {
    const { userId } = await auth();
    if (!userId) {
      console.error('No userId found - user not authenticated');
      throw new Error('Unauthorized');
    }

    // Get organization ID
    const [organization] = await db
      .select()
      .from(organizationsSchema)
      .where(eq(organizationsSchema.userId, userId))
      .limit(1);

    if (!organization) {
      console.error('No organization found for userId:', userId);
      throw new Error('Organization not found');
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
    const { userId } = await auth();
    if (!userId) {
      throw new Error('Unauthorized');
    }

    // Get organization ID
    const [organization] = await db
      .select()
      .from(organizationsSchema)
      .where(eq(organizationsSchema.userId, userId))
      .limit(1);

    if (!organization) {
      console.warn('[services.load] No organization for userId=', userId);
      return {
        success: true,
        data: []
      };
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
