'use server';

import { auth } from '@clerk/nextjs/server';
import { and, eq } from 'drizzle-orm';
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
    return null;
  }

  // Fallback: Legacy userId lookup for backward compatibility
  const organizations = await db
    .select()
    .from(organizationsSchema)
    .where(eq(organizationsSchema.userId, userId))
    .limit(2);

  const organization = organizations[0];
  if (organizations.length !== 1 || !organization) {
    return null;
  }
  if (!organization.clerkOrgId) {
    return organization;
  }

  const [membership] = await db.select({ id: organizationMembersSchema.id })
    .from(organizationMembersSchema)
    .where(and(
      eq(organizationMembersSchema.organizationId, organization.id),
      eq(organizationMembersSchema.clerkUserId, userId),
    ))
    .limit(1);
  return membership ? organization : null;
});
