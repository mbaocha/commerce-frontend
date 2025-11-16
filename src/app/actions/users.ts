'use server';

import { clerkClient } from '@clerk/nextjs/server';

/**
 * Get user information from Clerk user IDs
 * Returns a map of userId -> { firstName, lastName, fullName, email }
 */
export async function getUsersInfo(userIds: string[]): Promise<Record<string, { firstName: string | null; lastName: string | null; fullName: string; email: string | null }>> {
  try {
    if (!userIds || userIds.length === 0) {
      return {};
    }

    // Filter out null/undefined values
    const validUserIds = userIds.filter((id): id is string => Boolean(id));

    if (validUserIds.length === 0) {
      return {};
    }

    const clerk = await clerkClient();
    const users = await clerk.users.getUserList({ userId: validUserIds });

    const result: Record<string, { firstName: string | null; lastName: string | null; fullName: string; email: string | null }> = {};

    for (const user of users.data) {
      const firstName = user.firstName || null;
      const lastName = user.lastName || null;
      const fullName = firstName && lastName
        ? `${firstName} ${lastName}`
        : firstName || lastName || user.username || user.id.slice(0, 8);
      const email = user.primaryEmailAddress?.emailAddress || null;

      result[user.id] = {
        firstName,
        lastName,
        fullName,
        email,
      };
    }

    // For any userIds not found, add a fallback entry
    for (const userId of validUserIds) {
      if (!result[userId]) {
        result[userId] = {
          firstName: null,
          lastName: null,
          fullName: userId.slice(0, 8), // Show first 8 chars of ID as fallback
          email: null,
        };
      }
    }

    return result;
  } catch (error) {
    console.error('Error fetching user info from Clerk:', error);
    // Return fallback entries for all userIds
    const result: Record<string, { firstName: string | null; lastName: string | null; fullName: string; email: string | null }> = {};
    for (const userId of userIds.filter((id): id is string => Boolean(id))) {
      result[userId] = {
        firstName: null,
        lastName: null,
        fullName: userId.slice(0, 8),
        email: null,
      };
    }
    return result;
  }
}


