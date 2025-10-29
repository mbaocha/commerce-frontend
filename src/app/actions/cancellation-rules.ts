'use server';

import { auth } from '@clerk/nextjs/server';
import { eq } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { organizationsSchema, cancellationRulesSchema } from '@/models/Schema';

export async function saveCancellationRules(rules: {
  policy: string;
  timeLimit: number;
  refundPercentage: number;
  reschedulingPolicy: string;
  reschedulingTimeLimit: number;
}) {
  try {
    console.log('Saving cancellation rules:', rules);
    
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
    
    // Check if cancellation rules already exist
    const existingRules = await db
      .select()
      .from(cancellationRulesSchema)
      .where(eq(cancellationRulesSchema.organizationId, organization.id))
      .limit(1);

    if (existingRules.length > 0) {
      // Update existing rules
      await db
        .update(cancellationRulesSchema)
        .set({
          policy: rules.policy,
          timeLimit: rules.timeLimit,
          refundPercentage: rules.refundPercentage,
          reschedulingPolicy: rules.reschedulingPolicy,
          reschedulingTimeLimit: rules.reschedulingTimeLimit,
          updatedAt: new Date()
        })
        .where(eq(cancellationRulesSchema.organizationId, organization.id));
    } else {
      // Insert new rules
      await db.insert(cancellationRulesSchema).values({
        organizationId: organization.id,
        policy: rules.policy,
        timeLimit: rules.timeLimit,
        refundPercentage: rules.refundPercentage,
        reschedulingPolicy: rules.reschedulingPolicy,
        reschedulingTimeLimit: rules.reschedulingTimeLimit,
        createdAt: new Date(),
        updatedAt: new Date()
      });
    }
    
    console.log('Cancellation rules saved successfully');
    return { 
      success: true, 
      data: rules,
      message: 'Cancellation rules saved successfully'
    };
  } catch (error) {
    console.error('Error saving cancellation rules:', error);
    return {
      success: false,
      error: 'Failed to save cancellation rules'
    };
  }
}

export async function getCancellationRules() {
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
      // Return default values if no organization found
      return {
        success: true,
        data: {
          policy: 'free',
          timeLimit: 24,
          refundPercentage: 50,
          reschedulingPolicy: 'allowed',
          reschedulingTimeLimit: 4
        }
      };
    }
    
    const [rules] = await db
      .select()
      .from(cancellationRulesSchema)
      .where(eq(cancellationRulesSchema.organizationId, organization.id))
      .limit(1);
    
    if (rules) {
      return {
        success: true,
        data: {
          policy: rules.policy,
          timeLimit: rules.timeLimit,
          refundPercentage: rules.refundPercentage,
          reschedulingPolicy: rules.reschedulingPolicy,
          reschedulingTimeLimit: rules.reschedulingTimeLimit
        }
      };
    }
    
    // Return default values if no rules found
    return {
      success: true,
      data: {
        policy: 'free',
        timeLimit: 24,
        refundPercentage: 50,
        reschedulingPolicy: 'allowed',
        reschedulingTimeLimit: 4
      }
    };
  } catch (error) {
    console.error('Error fetching cancellation rules:', error);
    return {
      success: false,
      error: 'Failed to fetch cancellation rules'
    };
  }
}
