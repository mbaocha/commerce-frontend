'use server';

import { auth } from '@clerk/nextjs/server';
import { eq } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { organizationsSchema, whatsappIntegrationsSchema } from '@/models/Schema';

export async function saveWhatsApp(phoneNumber: string, integrationType: string) {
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
      throw new Error('Organization not found');
    }

    // Check if WhatsApp integration already exists
    const [existingIntegration] = await db
      .select()
      .from(whatsappIntegrationsSchema)
      .where(eq(whatsappIntegrationsSchema.organizationId, organization.id))
      .limit(1);

    if (existingIntegration) {
      // Update existing integration
      await db
        .update(whatsappIntegrationsSchema)
        .set({
          phoneNumber,
          integrationType,
          updatedAt: new Date(),
        })
        .where(eq(whatsappIntegrationsSchema.organizationId, organization.id));

      console.log('Updated WhatsApp integration successfully');
    } else {
      // Create new integration
      await db
        .insert(whatsappIntegrationsSchema)
        .values({
          organizationId: organization.id,
          phoneNumber,
          integrationType,
        });

      console.log('Created WhatsApp integration successfully');
    }

    return {
      success: true,
      message: 'WhatsApp integration saved successfully'
    };
  } catch (error) {
    console.error('Error saving WhatsApp integration:', error);
    return {
      success: false,
      error: 'Failed to save WhatsApp integration'
    };
  }
}

export async function loadWhatsApp() {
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
        data: null
      };
    }

    const [whatsappIntegration] = await db
      .select()
      .from(whatsappIntegrationsSchema)
      .where(eq(whatsappIntegrationsSchema.organizationId, organization.id))
      .limit(1);

    return {
      success: true,
      data: whatsappIntegration || null
    };
  } catch (error) {
    console.error('Error loading WhatsApp integration:', error);
    return {
      success: false,
      error: 'Failed to load WhatsApp integration'
    };
  }
}
