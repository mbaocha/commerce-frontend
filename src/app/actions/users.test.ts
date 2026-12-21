import { beforeEach, describe, expect, it, vi } from 'vitest';

import { getUsersInfo } from './users';

// ADR-011 Phase 2 D4: getUsersInfo resolves names only for members of the caller's organisation.
const { getOrganization, getUserList, members, where } = vi.hoisted(() => ({
  getOrganization: vi.fn(),
  getUserList: vi.fn(),
  members: { rows: [] as Array<{ clerkUserId: string }> },
  where: vi.fn(),
}));

vi.mock('@/utils/organization', () => ({ getOrganization }));
vi.mock('@clerk/nextjs/server', () => ({ clerkClient: async () => ({ users: { getUserList } }) }));
vi.mock('@/libs/DB', () => ({
  db: { select: () => ({ from: () => ({ where: (predicate: unknown) => {
    where(predicate);
    return Promise.resolve(members.rows);
  } }) }) },
}));

const clerkUser = (id: string, firstName: string | null = 'First', lastName: string | null = 'Last') => ({
  id,
  firstName,
  lastName,
  username: null,
  primaryEmailAddress: { emailAddress: `${id}@example.test` },
});

beforeEach(() => {
  vi.clearAllMocks();
  members.rows = [];
  getOrganization.mockResolvedValue({ id: 7, userId: 'user_owner' });
  getUserList.mockImplementation(async ({ userId }: { userId: string[] }) => ({ data: userId.map(id => clerkUser(id)) }));
});

describe('getUsersInfo authorisation', () => {
  it('returns nothing and calls no provider when unauthenticated', async () => {
    getOrganization.mockRejectedValue(new Error('Unauthorized'));

    await expect(getUsersInfo(['user_a'])).resolves.toEqual({});
    expect(where).not.toHaveBeenCalled();
    expect(getUserList).not.toHaveBeenCalled();
  });

  it('returns nothing and calls no provider without an organisation', async () => {
    getOrganization.mockResolvedValue(null);

    await expect(getUsersInfo(['user_a', 'user_owner'])).resolves.toEqual({});
    expect(where).not.toHaveBeenCalled();
    expect(getUserList).not.toHaveBeenCalled();
  });

  it('resolves members only and never asks the provider about non-members', async () => {
    members.rows = [{ clerkUserId: 'user_a' }];

    const result = await getUsersInfo(['user_a', 'user_other_tenant']);

    expect(Object.keys(result)).toEqual(['user_a']);
    expect(result.user_a).toEqual({ firstName: 'First', lastName: 'Last', fullName: 'First Last', email: null });
    expect(getUserList).toHaveBeenCalledWith({ userId: ['user_a'], limit: 1 });
  });

  it('ignores member rows for ids that were not requested', async () => {
    members.rows = [{ clerkUserId: 'user_a' }, { clerkUserId: 'user_unrequested' }];

    await getUsersInfo(['user_a']);

    expect(getUserList).toHaveBeenCalledWith({ userId: ['user_a'], limit: 1 });
  });

  it('includes the legacy owner only when requested', async () => {
    await expect(getUsersInfo(['user_owner'])).resolves.toHaveProperty('user_owner');
    expect(getUserList).toHaveBeenCalledWith({ userId: ['user_owner'], limit: 1 });

    getUserList.mockClear();

    await expect(getUsersInfo(['user_stranger'])).resolves.toEqual({});
    expect(getUserList).not.toHaveBeenCalled();
  });

  it('drops provider records outside the allowed set', async () => {
    members.rows = [{ clerkUserId: 'user_a' }];
    getUserList.mockResolvedValue({ data: [clerkUser('user_a'), clerkUser('user_b')] });

    await expect(getUsersInfo(['user_a', 'user_b'])).resolves.toEqual({
      user_a: { firstName: 'First', lastName: 'Last', fullName: 'First Last', email: null },
    });
  });

  it('fails closed on provider errors instead of echoing ids', async () => {
    members.rows = [{ clerkUserId: 'user_a' }];
    getUserList.mockRejectedValue(new Error('clerk down'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(getUsersInfo(['user_a'])).resolves.toEqual({});
  });

  it('dedupes, drops non-strings and caps the request at 50 ids', async () => {
    const ids = Array.from({ length: 60 }, (_, index) => `user_${index}`);
    members.rows = ids.map(clerkUserId => ({ clerkUserId }));

    await getUsersInfo([...ids, 'user_0', null as unknown as string, 5 as unknown as string]);

    const call = getUserList.mock.calls[0]![0];

    expect(call.userId).toHaveLength(50);
    expect(new Set(call.userId).size).toBe(50);
    expect(call.limit).toBe(50);
    await expect(getUsersInfo([])).resolves.toEqual({});
    await expect(getUsersInfo(null as unknown as string[])).resolves.toEqual({});
  });
});
