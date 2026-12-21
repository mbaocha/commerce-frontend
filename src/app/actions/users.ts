'use server';

import { clerkClient } from '@clerk/nextjs/server';
import { and, eq, inArray } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { organizationMembersSchema } from '@/models/Schema';
import { getOrganization } from '@/utils/organization';

type UserInfo = { firstName: string | null; lastName: string | null; fullName: string; email: string | null };

const MAX_IDS = 50;

/**
 * Resolve staff display names for the caller's active organisation (ADR-011 Phase 2 D4).
 *
 * Fails closed: an unauthenticated or organisation-less caller gets `{}`. Only ids that are members of the
 * caller's organisation (local `organization_members`, plus the legacy owner `organizations.user_id` when
 * that id was requested) are resolved; any other id is omitted so the UI falls back to a short id.
 * `email` is always null: no consumer displays it.
 */
export async function getUsersInfo(userIds: string[]): Promise<Record<string, UserInfo>> {
  const requested = Array.isArray(userIds)
    ? [...new Set(userIds.filter((id): id is string => typeof id === 'string' && id.length > 0))].slice(0, MAX_IDS)
    : [];
  if (requested.length === 0) {
    return {};
  }

  try {
    const organization = await getOrganization().catch(() => null);
    if (!organization) {
      return {};
    }

    const members = await db
      .select({ clerkUserId: organizationMembersSchema.clerkUserId })
      .from(organizationMembersSchema)
      .where(and(
        eq(organizationMembersSchema.organizationId, organization.id),
        inArray(organizationMembersSchema.clerkUserId, requested),
      ));
    const allowed = new Set(members.map(member => member.clerkUserId).filter(id => requested.includes(id)));
    if (organization.userId && requested.includes(organization.userId)) {
      allowed.add(organization.userId);
    }
    if (allowed.size === 0) {
      return {};
    }

    const clerk = await clerkClient();
    const users = await clerk.users.getUserList({ userId: [...allowed], limit: allowed.size });

    const result: Record<string, UserInfo> = {};
    for (const user of users.data) {
      if (!allowed.has(user.id)) {
        continue;
      }
      const firstName = user.firstName || null;
      const lastName = user.lastName || null;
      const fullName = firstName && lastName
        ? `${firstName} ${lastName}`
        : firstName || lastName || user.username || user.id.slice(0, 8);
      result[user.id] = { firstName, lastName, fullName, email: null };
    }
    return result;
  } catch (error) {
    console.error('Error resolving staff names:', error);
    return {};
  }
}
