'use server';

import { auth } from '@clerk/nextjs/server';
import { eq } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { organizationsSchema, servicesSchema } from '@/models/Schema';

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

    // Delete existing services
    await db
      .delete(servicesSchema)
      .where(eq(servicesSchema.organizationId, organization.id));

    // Insert new services - normalize inputs and filter out empty services
    if (services && services.length > 0) {
      const servicesToInsert = services
        .map((service: any) => {
          const name = String(service?.name ?? '').trim();
          const role = String(service?.role ?? '').trim();
          const priceStr = String(service?.price ?? '').trim();
          const durationStr = String(service?.duration ?? service?.durationMinutes ?? '').trim();
          const details = String(service?.details ?? '').trim();

          return {
            name,
            role,
            priceStr,
            durationStr,
            details,
          };
        })
        .filter((s) => s.name !== '' && s.role !== '' && s.priceStr !== '' && s.durationStr !== '')
        .map((s) => ({
          organizationId: organization.id,
          name: s.name,
          role: s.role,
          // Drizzle decimal accepts string; ensure valid numeric format
          price: s.priceStr,
          durationMinutes: parseInt(s.durationStr) || 0,
          details: s.details,
        }));


      if (servicesToInsert.length > 0) {
        await db.insert(servicesSchema).values(servicesToInsert);
        // inserted services
      } else {
        // nothing valid to insert
      }
    } else {
      // nothing to save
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
