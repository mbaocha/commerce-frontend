'use server';

import { auth } from '@clerk/nextjs/server';
import { and, desc, eq } from 'drizzle-orm';

import { db } from '@/libs/DB';
import {
  organizationMembersSchema,
  organizationsSchema,
} from '@/models/Schema';

/**
 * Get the current user's organization from Clerk org context
 * Falls back to legacy userId lookup for backward compatibility
 */
export async function getOrganization() {
  const { userId, orgId } = await auth();
  if (!userId) {
    throw new Error('Unauthorized');
  }

  console.log('[getOrganization] auth context', { userId, orgId });

  // Try to get organization by Clerk orgId first (multi-tenant)
  if (orgId) {
    const [organization] = await db
      .select()
      .from(organizationsSchema)
      .where(eq(organizationsSchema.clerkOrgId, orgId))
      .limit(1);

    console.log('[getOrganization] lookup by clerkOrgId', {
      orgId,
      found: Boolean(organization),
      organizationId: organization?.id,
    });

    if (organization) {
      // Verify user is a member of this organization
      const [member] = await db
        .select()
        .from(organizationMembersSchema)
        .where(
          and(
            eq(organizationMembersSchema.organizationId, organization.id),
            eq(organizationMembersSchema.clerkUserId, userId),
          ),
        )
        .limit(1);

      console.log('[getOrganization] membership check', {
        organizationId: organization.id,
        memberFound: Boolean(member),
      });

      if (member) {
        console.log('[getOrganization] returning organization via clerkOrgId branch', {
          organizationId: organization.id,
        });
        return organization;
      }
      console.warn('[getOrganization] clerk org found but no matching membership; falling back to userId lookup', {
        organizationId: organization.id,
        userId,
      });
    }
  }

  // Fallback: Try legacy userId lookup for backward compatibility
  // This will be removed after migration is complete
  const [organization] = await db
    .select()
    .from(organizationsSchema)
    .where(eq(organizationsSchema.userId, userId))
    .orderBy(desc(organizationsSchema.updatedAt))
    .limit(1);

  console.log('[getOrganization] fallback lookup by userId', {
    userId,
    organizationId: organization?.id,
  });

  if (!organization) {
    console.warn('[getOrganization] no organization found for user', { userId });
    return null;
  }

  console.log('[getOrganization] returning organization via userId fallback', {
    organizationId: organization.id,
  });
  return organization;
}

/**
 * Create a database organization linked to a Clerk Organization
 */
export async function createOrganizationForClerkOrg(
  clerkOrgId: string,
  userId: string,
  data: {
    businessType?: string;
    businessName: string;
    firstName?: string;
    lastName?: string;
    businessCategory?: string;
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
      businessCategory: data.businessCategory,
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
