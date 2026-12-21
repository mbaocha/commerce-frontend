import { randomBytes } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { getUsersInfo } from './users';

// ADR-011 Phase 2 D4: a member of organisation A cannot resolve organisation B's staff through getUsersInfo.
const { auth, getUserList } = vi.hoisted(() => ({ auth: vi.fn(), getUserList: vi.fn() }));
vi.mock('@clerk/nextjs/server', () => ({ auth, clerkClient: async () => ({ users: { getUserList } }) }));

const isolated = process.env.RUN_EXACT_CREATE_DB_TESTS === '1' && process.env.DB_NAME === 'dialogcart_test_chat'
  && process.env.DB_HOST?.startsWith('/') && process.env.CHAT_FIXTURE_USER;
// Fixtures are written by the test cluster owner; the action itself runs as the application role.
const fixture = new Client({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: process.env.CHAT_FIXTURE_USER, database: 'dialogcart_test_chat' });
const tag = randomBytes(4).toString('hex');
const orgA = `d4-a-${tag}`;
const orgB = `d4-b-${tag}`;
const staffA = `user_d4a_${tag}`;
const staffB = `user_d4b_${tag}`;
const outsider = `user_d4x_${tag}`;
let idA = 0;
let idB = 0;

describe.skipIf(!isolated)('getUsersInfo across two organisations', () => {
  beforeAll(async () => {
    await fixture.connect();
    // Explicit ids: the runner seeds organizations 1 and 2 with explicit keys, so the sequence is not advanced.
    const next = await fixture.query<{ id: number }>('SELECT COALESCE(MAX(id), 0) + 1 AS id FROM organizations');
    idA = next.rows[0]!.id;
    idB = idA + 1;
    await fixture.query(
      'INSERT INTO organizations(id,user_id,business_name,clerk_org_id) VALUES ($1,$2,\'D4 A\',$3),($4,$5,\'D4 B\',$6)',
      [idA, `legacy-a-${tag}`, orgA, idB, `legacy-b-${tag}`, orgB],
    );
    await fixture.query(
      'INSERT INTO organization_members(organization_id,clerk_user_id,role) VALUES ($1,$2,\'owner\'),($3,$4,\'owner\')',
      [idA, staffA, idB, staffB],
    );
    getUserList.mockImplementation(async ({ userId }: { userId: string[] }) => ({
      data: userId.map(id => ({ id, firstName: 'Name', lastName: id, username: null })),
    }));
  });

  afterAll(async () => {
    await fixture.query('DELETE FROM organizations WHERE id = ANY($1::int[])', [[idA, idB]]);
    await fixture.end();
  });

  it('a member of A resolves A staff only', async () => {
    auth.mockResolvedValue({ userId: staffA, orgId: orgA });
    getUserList.mockClear();

    const result = await getUsersInfo([staffA, staffB, outsider]);

    expect(Object.keys(result)).toEqual([staffA]);
    expect(getUserList).toHaveBeenCalledWith({ userId: [staffA], limit: 1 });
  });

  it('a member of B resolves B staff only', async () => {
    auth.mockResolvedValue({ userId: staffB, orgId: orgB });

    await expect(getUsersInfo([staffA, staffB])).resolves.toHaveProperty(staffB);
    await expect(getUsersInfo([staffA])).resolves.toEqual({});
  });

  it('an org-less account resolves nobody and calls no provider', async () => {
    auth.mockResolvedValue({ userId: outsider, orgId: null });
    getUserList.mockClear();

    await expect(getUsersInfo([staffA, staffB])).resolves.toEqual({});
    expect(getUserList).not.toHaveBeenCalled();
  });

  it('an unauthenticated caller resolves nobody', async () => {
    auth.mockResolvedValue({ userId: null, orgId: null });

    await expect(getUsersInfo([staffA])).resolves.toEqual({});
  });
});
