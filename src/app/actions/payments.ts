'use server';

import { auth } from '@clerk/nextjs/server';
import { eq } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { organizationsSchema, paymentSettingsSchema } from '@/models/Schema';

export async function savePayments(plan: string, bankAccount: string, sortCode: string, provider?: string) {
  // Updated to remove provider parameter - only bank account needed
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

    // Check if payment settings already exist
    const [existingSettings] = await db
      .select()
      .from(paymentSettingsSchema)
      .where(eq(paymentSettingsSchema.organizationId, organization.id))
      .limit(1);

    if (existingSettings) {
      // Update existing settings
      await db
        .update(paymentSettingsSchema)
        .set({
          plan,
          bankAccount,
          sortCode,
          updatedAt: new Date(),
        })
        .where(eq(paymentSettingsSchema.organizationId, organization.id));

      // updated payment settings
    } else {
      // Create new settings
      await db
        .insert(paymentSettingsSchema)
        .values({
          organizationId: organization.id,
          plan,
          bankAccount,
          sortCode,
          provider: 'stripe',
        });

      // created payment settings
    }

    return {
      success: true,
      message: 'Payment settings saved successfully'
    };
  } catch (error) {
    console.error('Error saving payment settings:', error);
    return {
      success: false,
      error: 'Failed to save payment settings'
    };
  }
}

export async function loadPayments() {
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

    const [paymentSettings] = await db
      .select()
      .from(paymentSettingsSchema)
      .where(eq(paymentSettingsSchema.organizationId, organization.id))
      .limit(1);

    return {
      success: true,
      data: paymentSettings || null
    };
  } catch (error) {
    console.error('Error loading payment settings:', error);
    return {
      success: false,
      error: 'Failed to load payment settings'
    };
  }
}

export async function savePlan(plan: string) {
  try {
    const { userId } = await auth();
    if (!userId) {
      throw new Error('Unauthorized');
    }

    const [organization] = await db
      .select()
      .from(organizationsSchema)
      .where(eq(organizationsSchema.userId, userId))
      .limit(1);

    if (!organization) {
      throw new Error('Organization not found');
    }

    const [existingSettings] = await db
      .select()
      .from(paymentSettingsSchema)
      .where(eq(paymentSettingsSchema.organizationId, organization.id))
      .limit(1);

    if (existingSettings) {
      await db
        .update(paymentSettingsSchema)
        .set({ plan, updatedAt: new Date() })
        .where(eq(paymentSettingsSchema.organizationId, organization.id));
    } else {
      await db
        .insert(paymentSettingsSchema)
        .values({ organizationId: organization.id, plan, provider: 'stripe' });
    }

    return { success: true };
  } catch (error) {
    console.error('Error saving plan:', error);
    return { success: false, error: 'Failed to save plan' };
  }
}
