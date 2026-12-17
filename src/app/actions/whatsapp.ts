'use server';

import { eq } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { whatsappIntegrationsSchema } from '@/models/Schema';
import { getOrganization } from '@/utils/organization';

export async function saveWhatsApp(phoneNumber: string, integrationType: string) {
  try {
    const organization = await getOrganization();

    if (!organization) {
      return { success: false, error: 'Organization not found' };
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
    } else {
      // Create new integration
      await db
        .insert(whatsappIntegrationsSchema)
        .values({
          organizationId: organization.id,
          phoneNumber,
          integrationType,
        });
    }

    return {
      success: true,
      message: 'WhatsApp integration saved successfully',
    };
  } catch (error) {
    console.error('Error saving WhatsApp integration:', error);
    return {
      success: false,
      error: 'Failed to save WhatsApp integration',
    };
  }
}

export async function loadWhatsApp() {
  try {
    const organization = await getOrganization();

    if (!organization) {
      return { success: true, data: null };
    }

    const [whatsappIntegration] = await db
      .select()
      .from(whatsappIntegrationsSchema)
      .where(eq(whatsappIntegrationsSchema.organizationId, organization.id))
      .limit(1);

    return {
      success: true,
      data: whatsappIntegration || null,
    };
  } catch (error) {
    console.error('Error loading WhatsApp integration:', error);
    return {
      success: false,
      error: 'Failed to load WhatsApp integration',
    };
  }
}
