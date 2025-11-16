/**
 * Client-side utility for formatting user names
 */
export function formatUserName(
  userInfo: { firstName: string | null; lastName: string | null; fullName: string } | undefined,
  userId: string | null | undefined,
): string {
  if (userInfo) {
    return userInfo.fullName;
  }
  if (userId) {
    return userId.slice(0, 8);
  }
  return 'Unknown';
}

