import { afterEach, expect, it, vi } from 'vitest';

import { fetchInbox } from './chatInbox';

vi.mock('@/libs/DB', () => ({ connection: {} }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

// ADR-012 5C.1: a message of files alone has no words. A staff thread within its retention stays readable.
it('reads a thread with an empty customer message, and refuses an empty message of anyone else', async () => {
  vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '1');
  vi.stubEnv('CORE_BASE_URL', 'https://core:8000');
  vi.stubEnv('COMMERCE_TO_CORE_CHAT_KEY', 'a'.repeat(64));
  let kind = 'visitor';
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ owner: 'human', revision: 3, control: 'mine', archive: { closed: false, version: 0 }, more: false, messages: [{ ordinal: 1, kind, body: '', stamp: 1 }] })));
  const input = { action: 'detail' as const, user: 'u', org: 'o', grant: '3d9e5a71-8c24-4b6f-a1d0-59e2c7b84a33', conversation: '6f1c2b9a-0d3e-4c57-9a41-2b7f5e8d1c10', revision: 3, after: 0 };
  const read = () => fetchInbox({} as never, 1, 'm', input, { revision: input.grant, reply: true, triage: false, reassign: false });

  await expect(read()).resolves.toMatchObject({ result: { messages: [{ body: '' }] } });

  kind = 'staff';

  await expect(read()).rejects.toThrow('Inbox unavailable');
});
