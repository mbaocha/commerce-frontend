'use server';

import { auth } from '@clerk/nextjs/server';
import { eq } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { organizationsSchema, servicesSchema } from '@/models/Schema';

export async function saveServices(services: any[]) {
  console.log('saveServices server action called with services:', services);
  try {
    const { userId } = await auth();
    if (!userId) {
      console.error('No userId found - user not authenticated');
      throw new Error('Unauthorized');
    }
    console.log('Authenticated userId:', userId);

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
    console.log('Found organization:', organization.id);

    // Delete existing services
    await db
      .delete(servicesSchema)
      .where(eq(servicesSchema.organizationId, organization.id));
    console.log('Deleted existing services for organization:', organization.id);

    // Insert new services - filter out empty services
    if (services && services.length > 0) {
      console.log('Processing services, count:', services.length);
      const servicesToInsert = services
        .filter((service: any) => 
          service.name && service.name.trim() !== '' && 
          service.role && service.role.trim() !== '' &&
          service.price && service.price.trim() !== '' &&
          service.duration && service.duration.trim() !== ''
        )
        .map((service: any) => ({
          organizationId: organization.id,
          name: service.name.trim(),
          role: service.role.trim(),
          price: service.price.trim(),
          durationMinutes: parseInt(service.duration) || 0,
          details: service.details?.trim() || '',
        }));

      console.log('Services to insert after filtering:', servicesToInsert);

      if (servicesToInsert.length > 0) {
        await db.insert(servicesSchema).values(servicesToInsert);
        console.log(`Successfully inserted ${servicesToInsert.length} services`);
      } else {
        console.log('No valid services to insert after filtering');
      }
    } else {
      console.log('No services provided or services array is empty');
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
      return {
        success: true,
        data: []
      };
    }

    const services = await db
      .select()
      .from(servicesSchema)
      .where(eq(servicesSchema.organizationId, organization.id));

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
