'use server';

import { auth } from '@clerk/nextjs/server';
import { eq } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { billingSubscriptionsSchema } from '@/models/Schema';
import { getOrganization } from '@/utils/organization';

export async function savePayments(plan: string, bankAccount: string, sortCode: string, _provider?: string) {
  // Updated to remove provider parameter - only bank account needed
  try {
    const { userId } = await auth();
    if (!userId) {
      throw new Error('Unauthorized');
    }

    // Get organization ID
    const organization = await getOrganization();

    if (!organization || organization.userId !== userId) {
      throw new Error('Organization not found');
    }

    // Check if billing subscription already exists
    const [existingSubscription] = await db
      .select()
      .from(billingSubscriptionsSchema)
      .where(eq(billingSubscriptionsSchema.organizationId, organization.id))
      .limit(1);

    if (existingSubscription) {
      // Update existing billing subscription
      await db
        .update(billingSubscriptionsSchema)
        .set({
          plan,
          bankAccount,
          sortCode,
          isActive: true,
          updatedAt: new Date(),
        })
        .where(eq(billingSubscriptionsSchema.organizationId, organization.id));

      // updated billing subscription
    } else {
      // Create new billing subscription record
      await db
        .insert(billingSubscriptionsSchema)
        .values({
          organizationId: organization.id,
          plan,
          bankAccount,
          sortCode,
          provider: 'stripe',
          isActive: true,
        });

      // created billing subscription
    }

    return {
      success: true,
      message: 'Billing subscription saved successfully',
    };
  } catch (error) {
    console.error('Error saving billing subscription:', error);
    return {
      success: false,
      error: 'Failed to save billing subscription',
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
    const organization = await getOrganization();

    if (!organization || organization.userId !== userId) {
      return {
        success: true,
        data: null,
      };
    }

    const [billingSubscription] = await db
      .select()
      .from(billingSubscriptionsSchema)
      .where(eq(billingSubscriptionsSchema.organizationId, organization.id))
      .limit(1);

    return {
      success: true,
      data: billingSubscription || null,
    };
  } catch (error) {
    console.error('Error loading billing subscription:', error);
    return {
      success: false,
      error: 'Failed to load billing subscription',
    };
  }
}

export async function savePlan(plan: string) {
  try {
    const { userId } = await auth();
    if (!userId) {
      throw new Error('Unauthorized');
    }

    const organization = await getOrganization();

    if (!organization || organization.userId !== userId) {
      throw new Error('Organization not found');
    }

    const [existingSubscription] = await db
      .select()
      .from(billingSubscriptionsSchema)
      .where(eq(billingSubscriptionsSchema.organizationId, organization.id))
      .limit(1);

    if (existingSubscription) {
      await db
        .update(billingSubscriptionsSchema)
        .set({ plan, isActive: true, updatedAt: new Date() })
        .where(eq(billingSubscriptionsSchema.organizationId, organization.id));
    } else {
      await db
        .insert(billingSubscriptionsSchema)
        .values({ organizationId: organization.id, plan, provider: 'stripe', isActive: true });
    }

    return { success: true };
  } catch (error) {
    console.error('Error saving plan:', error);
    return { success: false, error: 'Failed to save plan' };
  }
}
