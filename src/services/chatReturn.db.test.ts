import { randomUUID } from 'node:crypto';

import { afterEach, expect, it, vi } from 'vitest';

import { browseInbox } from '@/app/[locale]/(auth)/business-dashboard/conversations/actions';
import { connection } from '@/libs/DB';

const { auth, list } = vi.hoisted(() => ({ auth: vi.fn(), list: vi.fn() }));
vi.mock('@clerk/nextjs/server', () => ({ auth, clerkClient: async () => ({ organizations: { getOrganizationMembershipList: list } }) }));
const isolated = process.env.RUN_EXACT_CREATE_DB_TESTS === '1' && process.env.DB_NAME === 'dialogcart_test_chat' && process.env.DB_HOST?.startsWith('/');

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

// ADR-011 P3-1: the return receipt keeps its exact shape and current triage is required before dispatch.
it.skipIf(!isolated)('accepts only the exact blocked return receipt and withholds return after triage revocation', async () => {
  const org = 'shop';
  const user = 'returner';
  const grant = randomUUID();
  const cmd = { action: 'return' as const, user, org, grant, conversation: randomUUID(), revision: 2, seen: 3, retry: randomUUID() };
  auth.mockResolvedValue({ orgId: org, userId: user, orgRole: 'org:member' });
  list.mockImplementation(async () => ({ totalCount: 1, data: [{ id: user, role: 'org:member', organization: { id: org }, publicUserData: { userId: user } }] }));
  await connection.query('UPDATE organizations SET clerk_org_id=\'shop\' WHERE id=1');
  await connection.query('INSERT INTO chat_operator_access(organization_id,user_id,membership_id,revision,history,triage,reassign,reply) VALUES(1,$1,$1,$2,true,true,false,false)', [user, grant]);
  vi.stubEnv('CORE_BASE_URL', 'https://core:8000');
  vi.stubEnv('COMMERCE_TO_CORE_CHAT_KEY', 'c'.repeat(64));
  vi.stubEnv('DIALOGCART_LOCAL_CHAT_ORG', '1');
  vi.stubEnv('DIALOGCART_LOCAL_DEVELOPMENT', '1');
  let receipt: object = { blocked: true };
  const send = vi.fn(async (_url: string, options: RequestInit) => {
    expect(JSON.parse(String(options.body)).control).toMatchObject({ action: 'return', triage: true, seen: 3 });

    return Response.json(receipt);
  });
  vi.stubGlobal('fetch', send);

  expect(await browseInbox(cmd)).toMatchObject({ result: { blocked: true } });

  receipt = { blocked: true, review: 'human' };

  expect(await browseInbox({ ...cmd, retry: randomUUID() })).toBeNull();

  receipt = { revision: 3, ordinal: 4 };

  expect(await browseInbox({ ...cmd, retry: randomUUID() })).toMatchObject({ result: { revision: 3, ordinal: 4 } });
  expect(send).toHaveBeenCalledTimes(3);

  await connection.query('UPDATE chat_operator_access SET triage=false WHERE user_id=$1', [user]);

  expect(await browseInbox({ ...cmd, retry: randomUUID() })).toBeNull();
  expect(send).toHaveBeenCalledTimes(3);

  await connection.query('UPDATE chat_operator_access SET triage=true, revision=gen_random_uuid() WHERE user_id=$1', [user]);

  expect(await browseInbox({ ...cmd, retry: randomUUID() })).toBeNull();
  expect(send).toHaveBeenCalledTimes(3);
});
