'use server';

import { auth } from '@clerk/nextjs/server';
import { and, desc, eq } from 'drizzle-orm';
import { cache } from 'react';

import { db } from '@/libs/DB';
import {
  organizationMembersSchema,
  organizationsSchema,
} from '@/models/Schema';

/**
 * Get the current user's organization from Clerk org context
 * Falls back to legacy userId lookup for backward compatibility
 *
 * Uses Next.js cache() for request-scoped caching to ensure
 * organization is resolved once per request, even when called
 * from multiple parallel server actions.
 */
export const getOrganization = cache(async () => {
  const { userId, orgId } = await auth();
  if (!userId) {
    throw new Error('Unauthorized');
  }

  // Optimized: Single query with JOIN for multi-tenant path
  if (orgId) {
    const [result] = await db
      .select({
        organization: organizationsSchema,
      })
      .from(organizationsSchema)
      .innerJoin(
        organizationMembersSchema,
        and(
          eq(organizationMembersSchema.organizationId, organizationsSchema.id),
          eq(organizationMembersSchema.clerkUserId, userId),
        ),
      )
      .where(eq(organizationsSchema.clerkOrgId, orgId))
      .limit(1);

    if (result?.organization) {
      return result.organization;
    }
  }

  // Fallback: Legacy userId lookup for backward compatibility
  const [organization] = await db
    .select()
    .from(organizationsSchema)
    .where(eq(organizationsSchema.userId, userId))
    .orderBy(desc(organizationsSchema.updatedAt))
    .limit(1);

  return organization || null;
});

/**
 * Create a database organization linked to a Clerk Organization
 */
export async function createOrganizationForClerkOrg(
  clerkOrgId: string,
  userId: string,
  data: {
    businessType?: string;
    businessCategoryId?: string;
    businessName: string;
    firstName?: string;
    lastName?: string;
    businessAddress?: string;
    businessPhone?: string;
    businessAbout?: string;
    country?: string;
  },
) {
  // Check if organization already exists
  const [existing] = await db
    .select()
    .from(organizationsSchema)
    .where(eq(organizationsSchema.clerkOrgId, clerkOrgId))
    .limit(1);

  if (existing) {
    return existing;
  }

  if (!data.businessCategoryId || data.businessCategoryId.trim() === '') {
    throw new Error('businessCategoryId is required to create an organization');
  }

  // Create the organization
  const [newOrg] = await db
    .insert(organizationsSchema)
    .values({
      clerkOrgId,
      userId,
      businessType: data.businessType,
      businessName: data.businessName,
      firstName: data.firstName,
      lastName: data.lastName,
      businessCategoryId: data.businessCategoryId,
      businessAddress: data.businessAddress,
      businessPhone: data.businessPhone,
      businessAbout: data.businessAbout,
      country: data.country,
    });

  // Add the creator as owner
  await db.insert(organizationMembersSchema).values({
    organizationId: newOrg.id,
    clerkUserId: userId,
    role: 'owner',
  });

  // Get the full organization record
  const [fullOrg] = await db
    .select()
    .from(organizationsSchema)
    .where(eq(organizationsSchema.id, newOrg.id))
    .limit(1);

  return fullOrg!;
}
