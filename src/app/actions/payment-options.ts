'use server';

import { auth } from '@clerk/nextjs/server';
import { eq } from 'drizzle-orm';
import { v4 as uuidv4 } from 'uuid';

import { db } from '@/libs/DB';
import { paymentOptionsSettingsSchema } from '@/models/Schema';
import { getOrganization } from '@/utils/organization';
import { getDefaultPaymentMethods, type PaymentMethodConfig } from '@/config/defaults';

export type PaymentOptionsConfig = {
  paymentMethods: PaymentMethodConfig[];
};

// Re-export PaymentMethodConfig for convenience
export type { PaymentMethodConfig };

export async function getPaymentOptionsSettings() {
  try {
    const { userId } = await auth();
    if (!userId) {
      return { success: false, error: 'Unauthorized' };
    }

    const organization = await getOrganization();
    if (!organization) {
      return { success: false, error: 'Organization not found' };
    }

    const [settings] = await db
      .select()
      .from(paymentOptionsSettingsSchema)
      .where(eq(paymentOptionsSettingsSchema.organizationId, organization.id))
      .limit(1);

    if (!settings) {
      // Return default configuration
      const defaultConfig: PaymentOptionsConfig = {
        paymentMethods: getDefaultPaymentMethods(),
      };
      return { success: true, data: { id: '', config: defaultConfig } };
    }

    return { success: true, data: settings };
  } catch (error) {
    console.error('[getPaymentOptionsSettings] Error:', error);
    return { success: false, error: 'Failed to load payment options settings' };
  }
}

export async function savePaymentOptionsSettings(config: PaymentOptionsConfig) {
  try {
    const { userId } = await auth();
    if (!userId) {
      return { success: false, error: 'Unauthorized' };
    }

    const organization = await getOrganization();
    if (!organization) {
      return { success: false, error: 'Organization not found' };
    }

    const now = new Date();

    // Check if settings already exist
    const [existing] = await db
      .select()
      .from(paymentOptionsSettingsSchema)
      .where(eq(paymentOptionsSettingsSchema.organizationId, organization.id))
      .limit(1);

    if (existing) {
      // Update existing settings
      const [updated] = await db
        .update(paymentOptionsSettingsSchema)
        .set({
          config: config as any,
          updatedAt: now,
        })
        .where(eq(paymentOptionsSettingsSchema.id, existing.id))
        .returning();

      return { success: true, data: updated };
    } else {
      // Create new settings
      const [created] = await db
        .insert(paymentOptionsSettingsSchema)
        .values({
          id: uuidv4(),
          organizationId: organization.id,
          config: config as any,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      return { success: true, data: created };
    }
  } catch (error) {
    console.error('[savePaymentOptionsSettings] Error:', error);
    return { success: false, error: 'Failed to save payment options settings' };
  }
}

