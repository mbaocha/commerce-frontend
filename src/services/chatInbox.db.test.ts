import { randomUUID } from 'node:crypto';

import { afterEach, expect, it, vi } from 'vitest';

import { browseInbox, chatAlerts } from '@/app/[locale]/(auth)/business-dashboard/conversations/actions';
import { connection } from '@/libs/DB';
import { fetchInbox } from '@/services/chatInbox';

const { auth, list } = vi.hoisted(() => ({ auth: vi.fn(), list: vi.fn() }));
vi.mock('@clerk/nextjs/server', () => ({ auth, clerkClient: async () => ({ organizations: { getOrganizationMembershipList: list } }) }));
const isolated = process.env.RUN_EXACT_CREATE_DB_TESTS === '1' && process.env.DB_NAME === 'dialogcart_test_chat' && process.env.DB_HOST?.startsWith('/');

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it.skipIf(!isolated)('bounds operator disclosure and independent read dispatch', async () => {
  const org = 'shop';
  const user = 'reader';
  const conversation = randomUUID();
  const grant = randomUUID();
  const open = { action: 'open' as const, user, org };
  const detail = { ...open, action: 'detail' as const, conversation, grant, revision: 1, after: 0 };
  const read = { ...open, action: 'read' as const, conversation, grant, revision: 1, read: 1 };
  auth.mockResolvedValue({ orgId: org, userId: user, orgRole: 'org:member' });
  let membership = 'one';
  list.mockImplementation(async () => membership ? { totalCount: 1, data: [{ id: membership, role: 'org:member', organization: { id: org }, publicUserData: { userId: user } }] } : { totalCount: 0, data: [] });
  await connection.query('UPDATE organizations SET clerk_org_id=\'shop\' WHERE id=1');
  vi.stubEnv('CORE_BASE_URL', 'https://core:8000');
  vi.stubEnv('COMMERCE_TO_CORE_CHAT_KEY', 'a'.repeat(64));
  vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '1');
  const actors = new Set<string>();
  let mode = 'ok';
  let marked = 0;
  const send = vi.fn(async (url: string, options: RequestInit) => {
    const data = JSON.parse(String(options.body));

    expect(url).toBe('https://core:8000/api/conversations/inbox');
    expect(options.redirect).toBe('error');
    expect(options.cache).toBe('no-store');
    expect(data.organization).toBe(1);
    expect(data.deadline - data.issued).toBe(2000);
    expect(data.actor).not.toBe(user);

    actors.add(data.actor);
    if (mode === 'removed') {
      membership = '';
    }
    if (data.read) {
      marked = Math.max(marked, data.read);
      if (mode === 'lost') {
        throw new Error('timeout');
      }
      return Response.json({ read: marked });
    }
    if (mode === 'invalid') {
      return Response.json({ rows: [], more: false, token: 'never' });
    }
    const archive = data.archive ? { archive: { closed: false, version: 0 } } : {};
    const attention = data.attention ? { attention: { alerts: { unknown: false, pending: false, failed: false, skipped: false }, open: 0, unassigned: 0 } } : {};
    return Response.json(data.conversation ? { revision: 1, owner: 'ai', more: false, ...archive, messages: [{ ordinal: 1, stamp: 1, body: 'hello', kind: 'visitor' }] } : { rows: [{ revision: 1, owner: 'ai', stamp: 1, preview: 'hello', kind: 'visitor', unread: marked === 0, conversation, ...archive, ...attention }], more: false });
  });
  vi.stubGlobal('fetch', send);

  expect(await browseInbox(open)).toBeNull();

  await connection.query('INSERT INTO chat_operator_access(organization_id,user_id,membership_id,revision,reply,triage) VALUES(1,\'reader\',\'one\',$1,true,true)', [grant]);

  expect(await browseInbox(open)).toBeNull();

  await connection.query('UPDATE chat_operator_access SET history=true');

  expect(await browseInbox({ ...open, org: 'other' })).toBeNull();
  expect(await browseInbox({ ...open, user: 'other' })).toBeNull();
  expect(await browseInbox({ ...read, grant: randomUUID() })).toBeNull();
  expect(await browseInbox({ ...read, read: -1 })).toBeNull();

  vi.stubEnv('CORE_BASE_URL', 'https://untrusted.invalid');

  expect(await browseInbox(open)).toBeNull();

  vi.stubEnv('CORE_BASE_URL', 'https://core:8000');
  membership = '';

  expect(await browseInbox(read)).toBeNull();
  expect(send).not.toHaveBeenCalled();

  membership = 'one';

  expect(await browseInbox(open)).toMatchObject({ grant, result: { rows: [{ unread: true }] } });
  expect(await browseInbox(detail)).toMatchObject({ result: { messages: [{ body: 'hello' }] } });

  const setting = await chatAlerts({ user, org });

  expect(setting).toMatchObject({ grant, enabled: false });
  expect(await chatAlerts({ user, org, ...setting!, enabled: true })).toMatchObject({ grant, enabled: true });
  expect(await browseInbox(detail)).toMatchObject({ grant, result: { messages: [{ body: 'hello' }] } });

  mode = 'invalid';

  expect(await browseInbox(open)).toBeNull();

  mode = 'removed';

  expect(await browseInbox(detail)).toBeNull();

  membership = 'one';

  expect(await browseInbox(read)).toBeNull();
  expect(marked).toBe(1);

  membership = 'one';
  mode = 'lost';

  expect(await browseInbox(read)).toBeNull();

  mode = 'ok';

  expect(await browseInbox(read)).toMatchObject({ result: { read: 1 } });
  expect(await browseInbox(open)).toMatchObject({ result: { rows: [{ unread: false }] } });

  await connection.query('UPDATE chat_operator_access SET reply=false,revision=gen_random_uuid()');

  expect(await browseInbox(detail)).toBeNull();
  expect(await browseInbox(open)).toBeTruthy();

  await connection.query('UPDATE chat_operator_access SET history=false,revision=gen_random_uuid()');

  expect(await browseInbox(open)).toBeNull();

  await connection.query('UPDATE chat_operator_access SET history=true,revision=gen_random_uuid()');

  expect(await browseInbox(open)).toBeTruthy();
  expect(actors.size).toBe(1);

  membership = 'two';

  expect(await browseInbox(open)).toBeNull();

  await connection.query('UPDATE chat_operator_access SET membership_id=\'two\',revision=gen_random_uuid()');

  expect(await browseInbox(open)).toBeTruthy();
  expect(actors.size).toBe(2);
}, 12000);

it.skipIf(!isolated)('checks current triage and holds revocation through an uncertain archive write', async () => {
  const org = 'local';
  const user = 'triage';
  const grant = randomUUID();
  auth.mockResolvedValue({ orgId: org, userId: user, orgRole: 'org:member' });
  list.mockResolvedValue({ totalCount: 1, data: [{ id: 'membership', role: 'org:member', organization: { id: org }, publicUserData: { userId: user } }] });
  await connection.query('UPDATE organizations SET clerk_org_id=\'local\' WHERE id=1');
  await connection.query('INSERT INTO chat_operator_access(organization_id,user_id,membership_id,revision,history) VALUES(1,\'triage\',\'membership\',$1,true)', [grant]);
  const cmd = { action: 'archive' as const, org, user, grant, conversation: randomUUID(), ordinal: 2, revision: 1, version: 0, closed: true, retry: randomUUID() };
  vi.stubEnv('CORE_BASE_URL', 'https://core:8000');
  vi.stubEnv('COMMERCE_TO_CORE_CHAT_KEY', 'a'.repeat(64));
  const send = vi.fn(async () => Response.json({ version: 1, closed: true }));
  vi.stubGlobal('fetch', send);
  vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '1');

  expect(await browseInbox(cmd)).toBeNull();

  await connection.query('UPDATE chat_operator_access SET triage=true WHERE user_id=\'triage\'');
  vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '2');

  expect(await browseInbox(cmd)).toBeNull();

  // The local sender settings alone never open staff operations.
  vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '');
  vi.stubEnv('DIALOGCART_LOCAL_DEVELOPMENT', '1');
  vi.stubEnv('DIALOGCART_LOCAL_CHAT_ORG', '1');

  expect(await browseInbox(cmd)).toBeNull();

  vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '1');

  expect(await browseInbox({ ...cmd, grant: randomUUID() })).toBeNull();
  expect(await browseInbox({ ...cmd, version: -1 })).toBeNull();
  expect(send).not.toHaveBeenCalled();
  expect(await browseInbox(cmd)).toMatchObject({ triage: true, result: { version: 1, closed: true } });

  let released = 0;
  let revoke: Promise<void> | undefined;
  send.mockImplementationOnce(async () => {
    revoke = connection.query('UPDATE chat_operator_access SET triage=false, revision=gen_random_uuid() WHERE user_id=\'triage\'').then(() => {
      released = Date.now();
    });
    return Response.json({ closed: false, version: 1 });
  });
  const started = Date.now();

  expect(await browseInbox(cmd)).toBeNull();

  await revoke;

  expect(released - started).toBeGreaterThanOrEqual(1900);
  expect(await browseInbox(cmd)).toBeNull();
  expect(send).toHaveBeenCalledTimes(2);
}, 10000);

it.skipIf(!isolated)('binds transfer to a locked current recipient and withholds a stale acknowledgement', async () => {
  const org = 'routing';
  const user = 'router';
  const grant = randomUUID();
  const recipient = randomUUID();
  const cmd = { action: 'transfer' as const, user, org, grant, recipient, conversation: randomUUID(), revision: 3, seen: 4, retry: randomUUID() };
  auth.mockResolvedValue({ orgId: org, userId: user, orgRole: 'org:member' });
  let membership = 'target';
  list.mockImplementation(async ({ userId }) => {
    const data = (userId ?? [user, 'target']).map((id: string) => ({ id: id === user ? user : membership, role: 'org:member', organization: { id: org }, publicUserData: { userId: id, firstName: id } }));
    return { totalCount: data.length, data };
  });
  await connection.query('UPDATE organizations SET clerk_org_id=\'routing\' WHERE id=1');
  await connection.query('INSERT INTO chat_operator_access(organization_id,user_id,membership_id,revision,history,triage,reassign,reply) VALUES(1,\'router\',\'router\',$1,true,true,false,false),(1,\'target\',\'target\',$2,false,false,false,true)', [grant, recipient]);
  vi.stubEnv('CORE_BASE_URL', 'https://core:8000');
  vi.stubEnv('COMMERCE_TO_CORE_CHAT_KEY', 'b'.repeat(64));
  vi.stubEnv('DIALOGCART_ASSISTANCE_DRAIN_TENANTS', '1');
  const send = vi.fn(async () => {
    membership = 'replaced';
    return Response.json({ revision: 4, ordinal: 5 });
  });
  vi.stubGlobal('fetch', send);

  expect(await browseInbox(cmd)).toBeNull();

  await connection.query('UPDATE chat_operator_access SET history=true WHERE user_id=\'target\'');

  expect(await browseInbox(cmd)).toBeNull();

  await connection.query('UPDATE chat_operator_access SET reassign=true WHERE user_id=\'router\'');

  expect(await browseInbox({ ...cmd, org: 'other' })).toBeNull();
  expect(await browseInbox({ ...cmd, recipient: randomUUID() })).toBeNull();

  membership = 'replaced';

  expect(await browseInbox(cmd)).toBeNull();
  expect(send).not.toHaveBeenCalled();

  membership = 'target';

  expect(await browseInbox(cmd)).toBeNull();
  expect(send).toHaveBeenCalledTimes(1);
  expect(await browseInbox(cmd)).toBeNull();
  expect(send).toHaveBeenCalledTimes(1);

  // Routing data is offered only for a listed (on or draining) tenant.
  membership = 'target';
  const thread = { control: 'waiting', owner: 'human', revision: 4, messages: [{ ordinal: 1, kind: 'visitor', body: 'Hello', stamp: 1 }], more: false };
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ...thread, archive: { closed: false, version: 0 } })));
  const detail = { action: 'detail' as const, user, org, grant, conversation: cmd.conversation, revision: 4, after: 0 };

  expect((await browseInbox(detail))?.result).toMatchObject({ recipients: [{ revision: recipient }] });

  vi.stubEnv('DIALOGCART_ASSISTANCE_DRAIN_TENANTS', '');
  vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '');
  const off = vi.fn(async () => Response.json(thread));
  vi.stubGlobal('fetch', off);

  expect(await browseInbox(detail)).toBeNull();
  expect(off).not.toHaveBeenCalled();
});

it.skipIf(!isolated)('limits counted summaries to history with active triage and validates both pages', async () => {
  const user = 'counter';
  const grant = randomUUID();
  const conversation = randomUUID();
  const org = 'shop';
  const open = { action: 'open' as const, user, org };
  const next = { ...open, action: 'next' as const, before: 10, cursor: conversation, grant };
  auth.mockResolvedValue({ orgId: org, userId: user, orgRole: 'org:member' });
  list.mockResolvedValue({ totalCount: 1, data: [{ id: user, role: 'org:member', organization: { id: org }, publicUserData: { userId: user } }] });
  await connection.query('UPDATE organizations SET clerk_org_id=$1 WHERE id=1', [org]);
  await connection.query('INSERT INTO chat_operator_access(organization_id,user_id,membership_id,revision,history) VALUES(1,$1,$1,$2,true)', [user, grant]);
  vi.stubEnv('CORE_BASE_URL', 'https://core:8000');
  vi.stubEnv('COMMERCE_TO_CORE_CHAT_KEY', 'a'.repeat(64));
  vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '1');
  let counts: unknown;
  const send = vi.fn(async (_url: string, _options: RequestInit) => Response.json({
    rows: [{ conversation, revision: 1, owner: 'ai', stamp: 1, preview: 'hello', kind: 'visitor', unread: true, attention: counts, archive: { closed: true, version: 1 } }],
    more: false,
  }));
  vi.stubGlobal('fetch', send);

  expect(await browseInbox(open)).toBeTruthy();
  expect(JSON.parse(String(send.mock.calls[0]![1].body))).not.toHaveProperty('attention');

  const alerts = { unknown: true, pending: true, failed: false, skipped: false };
  counts = { open: 2, unassigned: 1, alerts };

  expect(await browseInbox(open)).toBeNull();

  await connection.query('UPDATE chat_operator_access SET triage=true WHERE user_id=$1', [user]);

  expect(await browseInbox(open)).toMatchObject({ result: { rows: [{ attention: counts }] } });
  expect(await browseInbox(next)).toMatchObject({ result: { rows: [{ attention: counts }] } });
  expect(JSON.parse(String(send.mock.calls.at(-1)![1].body))).toMatchObject({ attention: true, before: 10, cursor: conversation });

  for (const review of ['human', 'action', 'unknown']) {
    counts = { open: 2, unassigned: 1, alerts, review };

    expect(await browseInbox(open)).toMatchObject({ result: { rows: [{ attention: counts }] } });
  }

  for (counts of [{ open: 2, unassigned: 1, alerts, review: 'clear' }, { open: 2, unassigned: 1, alerts, review: { private: true } }, undefined, { open: 2, unassigned: 1 }, { open: 2, unassigned: 1, alerts: { ...alerts, pending: 1 } }, { open: 2, unassigned: 1, alerts: { ...alerts, recipient: user } }, { open: 0, unassigned: 1, alerts }, { open: -1, unassigned: 0, alerts }, { open: 2, unassigned: 1, alerts, actor: 'private' }]) {
    expect(await browseInbox(open)).toBeNull();
  }
  await connection.query('UPDATE chat_operator_access SET triage=false, revision=gen_random_uuid() WHERE user_id=$1', [user]);
  send.mockClear();

  expect(await browseInbox(next)).toBeNull();
  expect(send).not.toHaveBeenCalled();
});

it.skipIf(!isolated)('passes the Active or Closed listing to Core only for the local inbox and checks returned rows', async () => {
  const user = 'lister';
  const grant = randomUUID();
  const conversation = randomUUID();
  const org = 'listing';
  const open = { action: 'open' as const, user, org };
  const next = { ...open, action: 'next' as const, before: 10, cursor: conversation, grant };
  auth.mockResolvedValue({ orgId: org, userId: user, orgRole: 'org:member' });
  list.mockResolvedValue({ totalCount: 1, data: [{ id: user, role: 'org:member', organization: { id: org }, publicUserData: { userId: user } }] });
  await connection.query('UPDATE organizations SET clerk_org_id=$1 WHERE id=2', [org]);
  await connection.query('INSERT INTO chat_operator_access(organization_id,user_id,membership_id,revision,history) VALUES(2,$1,$1,$2,true)', [user, grant]);
  vi.stubEnv('CORE_BASE_URL', 'https://core:8000');
  vi.stubEnv('COMMERCE_TO_CORE_CHAT_KEY', 'a'.repeat(64));
  vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '2');
  const send = vi.fn(async (_url: string, options: RequestInit) => {
    const { archive } = JSON.parse(String(options.body));
    return Response.json({ rows: [{ conversation, revision: 1, owner: 'ai', stamp: 1, preview: 'hello', kind: 'visitor', unread: true, ...(archive ? { archive: { closed: true, version: 1 } } : {}) }], more: false });
  });
  vi.stubGlobal('fetch', send);
  const body = () => JSON.parse(String(send.mock.calls.at(-1)![1].body));

  expect(await browseInbox({ ...open, listing: 'closed' })).toBeTruthy();
  expect(body()).toMatchObject({ archive: true, trial_grant: grant, listing: 'closed' });
  expect(await browseInbox({ ...next, listing: 'closed' })).toBeTruthy();
  expect(body()).toMatchObject({ archive: true, listing: 'closed', before: 10, cursor: conversation });
  expect(await browseInbox(open)).toBeTruthy();
  expect(body()).not.toHaveProperty('listing');
  expect(await browseInbox({ ...open, listing: 'open' })).toBeNull();
  expect(body().listing).toBe('open');

  send.mockClear();

  expect(await browseInbox({ ...open, listing: 'all' } as never)).toBeNull();

  vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '');

  expect(await browseInbox({ ...open, listing: 'closed' })).toBeNull();
  expect(await browseInbox({ ...next, listing: 'open' })).toBeNull();
  expect(await browseInbox(open)).toBeNull();
  expect(send).not.toHaveBeenCalled();
});

it.skipIf(!isolated)('drains staff actions without starting a takeover or return, and closes everything when unlisted', async () => {
  vi.stubEnv('CORE_BASE_URL', 'https://core:8000');
  vi.stubEnv('COMMERCE_TO_CORE_CHAT_KEY', 'a'.repeat(64));
  const send = vi.fn(async () => Response.json({}));
  vi.stubGlobal('fetch', send);
  const rights = { revision: randomUUID(), reply: true, triage: true, reassign: true };
  const base = { org: 'drain', user: 'staff', grant: rights.revision, conversation: randomUUID(), revision: 1 };
  const client = await connection.connect();
  const attempt = async (action: 'takeover' | 'return' | 'claim' | 'reply' | 'transfer' | 'archive') => {
    send.mockClear();
    const input = { ...base, action, seen: 2, retry: randomUUID(), text: 'Yes.', recipient: randomUUID(), ordinal: 2, version: 0, closed: true };
    await fetchInbox(client, 1, 'member', input as never, rights, 'recipient').catch(() => null);
    return send.mock.calls.length === 1;
  };
  const matrix = async () => {
    const allowed: string[] = [];
    for (const action of ['takeover', 'return', 'claim', 'reply', 'transfer', 'archive'] as const) {
      if (await attempt(action)) {
        allowed.push(action);
      }
    }
    return allowed;
  };

  try {
    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '1');

    expect(await matrix()).toEqual(['takeover', 'return', 'claim', 'reply', 'transfer', 'archive']);

    vi.stubEnv('DIALOGCART_ASSISTANCE_DRAIN_TENANTS', '1');

    expect(await matrix()).toEqual(['claim', 'reply', 'transfer', 'archive']);

    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '');
    vi.stubEnv('DIALOGCART_ASSISTANCE_DRAIN_TENANTS', '');

    expect(await matrix()).toEqual([]);
  } finally {
    client.release();
  }
}, 30000);

it.skipIf(!isolated)('ADR-012 3E: accepts a takeover waiting time only as a positive integer on a waiting row', async () => {
  vi.stubEnv('CORE_BASE_URL', 'https://core:8000');
  vi.stubEnv('COMMERCE_TO_CORE_CHAT_KEY', 'a'.repeat(64));
  vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '1');
  const row = { conversation: randomUUID(), revision: 1, owner: 'human', stamp: 1, preview: 'hello', kind: 'visitor', unread: true, control: 'waiting', since: 1_700_000_000_000_000, archive: { closed: false, version: 0 }, attention: { alerts: { unknown: false, pending: false, failed: false, skipped: false }, open: 0, unassigned: 0 } };
  let extra: object = {};
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ rows: [{ ...row, ...extra }], more: false })));
  const client = await connection.connect();
  const input = { action: 'open' as const, user: 'staff', org: 'shop' };
  const rights = { revision: randomUUID(), reply: true, triage: true, reassign: true };
  const open = () => fetchInbox(client, 1, 'member', input, rights);

  try {
    expect((await open()).result).toMatchObject({ rows: [{ since: row.since }] });

    for (const invalid of [{ since: 0 }, { since: -1 }, { since: 1.5 }, { since: '1' }, { control: 'joined' }, { control: 'ai' }]) {
      extra = invalid;

      await expect(open(), JSON.stringify(invalid)).rejects.toThrow();
    }
  } finally {
    client.release();
  }
});

it.skipIf(!isolated)('ADR-012 5A: an off tenant opens, reads and marks nothing, and Core is never called', async () => {
  const user = 'offreader';
  const org = 'offshop';
  const grant = randomUUID();
  const conversation = randomUUID();
  const open = { action: 'open' as const, user, org };
  const commands = [
    open,
    { ...open, action: 'next' as const, before: 10, cursor: conversation, grant },
    { ...open, action: 'detail' as const, conversation, grant, revision: 1, after: 0 },
    { ...open, action: 'read' as const, conversation, grant, revision: 1, read: 1 },
  ];
  auth.mockResolvedValue({ orgId: org, userId: user, orgRole: 'org:member' });
  list.mockResolvedValue({ totalCount: 1, data: [{ id: user, role: 'org:member', organization: { id: org }, publicUserData: { userId: user } }] });
  await connection.query('UPDATE organizations SET clerk_org_id=$1 WHERE id=2', [org]);
  await connection.query('DELETE FROM chat_operator_access WHERE organization_id=2');
  await connection.query('INSERT INTO chat_operator_access(organization_id,user_id,membership_id,revision,history,triage,reply) VALUES(2,$1,$1,$2,true,true,true)', [user, grant]);
  vi.stubEnv('CORE_BASE_URL', 'https://core:8000');
  vi.stubEnv('COMMERCE_TO_CORE_CHAT_KEY', 'a'.repeat(64));
  const send = vi.fn(async () => Response.json({ rows: [], more: false, read: 1 }));
  vi.stubGlobal('fetch', send);
  const client = await connection.connect();
  try {
    for (const [on, drain] of [['', ''], ['1', ''], ['2,x', ''], ['2', '0']] as const) {
      vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', on);
      vi.stubEnv('DIALOGCART_ASSISTANCE_DRAIN_TENANTS', drain);
      for (const command of commands) {
        expect(await browseInbox(command), `${on}/${drain} ${command.action}`).toBeNull();
        await expect(fetchInbox(client, 2, user, command, { revision: grant, reply: true, triage: true, reassign: true }), `${on}/${drain} ${command.action}`).rejects.toThrow('Inbox unavailable');
      }
    }
  } finally {
    client.release();
  }

  expect(send).not.toHaveBeenCalled();
}, 15000);
