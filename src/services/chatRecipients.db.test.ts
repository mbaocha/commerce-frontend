import { randomUUID } from 'node:crypto';

import { expect, it, vi } from 'vitest';

import { connection } from '@/libs/DB';

import { changeVisitorBinding, issueVisitor } from './chatAdmission';
import { staffActor } from './chatInbox';
import { projectRecipients } from './chatOperators';

const isolated = process.env.RUN_EXACT_CREATE_DB_TESTS === '1' && process.env.DB_NAME === 'dialogcart_test_chat' && process.env.DB_HOST?.startsWith('/');
type Target = Parameters<Parameters<typeof projectRecipients>[2]>[0];

it.skipIf(!isolated)('projects only currently observed preferences under lock', async () => {
  vi.stubEnv('DIALOGCART_LOCAL_DEVELOPMENT', '1');
  vi.stubEnv('DIALOGCART_LOCAL_CHAT_ORG', '1');
  vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '1');
  const installation = randomUUID();
  const origin = 'https://mail.invalid';
  const revision = randomUUID();
  await connection.query('UPDATE organizations SET clerk_org_id=\'one\' WHERE id=1');
  await connection.query('INSERT INTO chat_installations VALUES(1,$1,$2,$3,true,now())', [installation, origin, revision]);
  const visitor = await issueVisitor({ installation, origin }, true);
  if (!visitor) {
    throw new Error('no visitor');
  }
  const { conversationId: conversation, actorId: actor, token } = visitor;
  const state = async () => (await connection.query('SELECT * FROM chat_visitor_grants WHERE installation_id=$1', [installation])).rows[0];
  const mailbox = randomUUID();
  const verified = Date.now() - 30000;
  const enroll = async () => {
    const row = await state();
    const generation = row.binding_revision;
    const cmd = { action: 'enroll', generation, mailbox, token, alerts: true, recovery: false };
    return changeVisitorBinding({ installation, origin }, cmd, () => ({ installation, origin, organizationId: 1, conversationId: conversation, actorId: actor, revision, digest: row.token_digest, generation, mailbox, alerts: true, recovery: false, consent: true, ordinary: true, protected: false, erased: false, purpose: 'enroll', verified, until: verified + 3600000 }));
  };
  const pre = Date.now() - 1;

  expect(await enroll()).toBeTruthy();

  const old = await state();

  expect(old.alert_observed_at >= old.alert_activated_at).toBe(true);
  expect(await changeVisitorBinding({ installation, origin }, { action: 'disable', token })).toBeTruthy();
  expect((await state()).alert_observed_at).toBeNull();

  await connection.query('SELECT pg_sleep(0.005)');
  const withdrawn = Date.now();
  await connection.query('SELECT pg_sleep(0.005)');

  expect(await enroll()).toBeTruthy();

  const current = await state();
  const scope = { organization: 1, conversation, installation, origin, event: randomUUID(), customer: true, after: null };
  const proof = { organization: 1, installation, revision, conversation, event: scope.event, actor, grant: revision, preference: current.binding_revision, customer: true, binding: mailbox, member: null as string | null, user: null as string | null, org: null as string | null, ordinary: true, verified: true, current: true, since: verified, expires: verified + 3600000 };
  const targets: Target[] = [];
  const collect = (t: Target) => {
    targets.push(t);
  };
  for (const delta of [{ current: false }, { binding: randomUUID() }, { actor: randomUUID() }, { preference: old.binding_revision }, { expires: Date.now() - 1 }, { organization: 2 }]) {
    await projectRecipients(scope, () => ({ ...proof, ...delta }), collect);
  }
  let pass = true;
  await projectRecipients(scope, () => {
    const current = pass;
    pass = false;
    return { ...proof, current };
  }, collect);

  expect(targets).toHaveLength(0);

  await projectRecipients(scope, () => proof, collect);

  expect(targets).toHaveLength(1);

  const customer = targets[0]!;

  expect(customer.verifiedSince).toBeGreaterThan(withdrawn);
  expect(customer.verifiedSince).toBeGreaterThan(pre);
  expect(JSON.stringify(customer)).not.toContain(token);

  const interrupted = randomUUID();
  await connection.query('UPDATE chat_visitor_grants SET binding_revision=$1', [interrupted]);
  const gap = Date.now();
  await connection.query('SELECT pg_sleep(0.005)');
  const recovery = vi.fn(() => ({ ...proof, preference: interrupted }));
  const recovered: Target[] = [];

  expect((await state()).alert_observed_at).toBeNull();
  expect(await projectRecipients(scope, recovery, collect)).toEqual({ next: null });
  expect(recovery).not.toHaveBeenCalled();
  expect(targets).toHaveLength(1);

  const observed = await state();

  expect(observed.binding_revision).toBe(interrupted);
  expect(observed.alert_observed_at.getTime()).toBeGreaterThan(gap);

  await connection.query('SELECT pg_sleep(0.005)');
  for (let pass = 0; pass < 2; pass++) {
    await projectRecipients(scope, recovery, (t) => {
      recovered.push(t);
    });
  }

  expect(recovered).toHaveLength(2);
  expect(recovered[0]!.verifiedSince).toBeGreaterThan(gap);
  expect(recovered[1]).toEqual(recovered[0]);
  expect((await state()).alert_observed_at).toEqual(observed.alert_observed_at);

  const category = randomUUID();
  await connection.query('INSERT INTO chat_categories VALUES(1,gen_random_uuid(),$1)', [JSON.stringify([{ id: category, name: 'Help', description: 'Details', members: ['member1'] }])]);
  await connection.query('INSERT INTO chat_operator_access(organization_id,user_id,membership_id,reply,history,triage) SELECT 1,\'user\'||n,\'member\'||n,true,true,true FROM generate_series(1,18) n');
  await connection.query('UPDATE chat_operator_access SET email_alert_grant=revision,alert_revision=gen_random_uuid()');
  const operator = async () => (await connection.query('SELECT * FROM chat_operator_access WHERE user_id=\'user1\'')).rows[0];
  const g = await operator();

  expect(g.alert_observed_at).toBeNull();

  const staff = { ...scope, customer: false, event: randomUUID() };
  const member = { ...proof, customer: false, event: staff.event, actor: staffActor('one', 'user1', 'member1'), grant: g.revision, preference: g.alert_revision, member: 'member1', user: 'user1', org: 'one', binding: randomUUID() };
  const during = Date.now();
  await connection.query('SELECT pg_sleep(0.005)');
  await connection.query('UPDATE chat_operator_access SET alert_observed_at=clock_timestamp() WHERE user_id=$1', ['user10']);
  const mixed = vi.fn((_actor: string) => member);
  const repaired = await projectRecipients(staff, mixed, collect);

  expect(repaired?.next).toBeTruthy();
  expect(mixed.mock.calls).toEqual([[staffActor('one', 'user10', 'member10')]]);
  expect((await operator()).alert_revision).toBe(g.alert_revision);
  expect((await operator()).alert_observed_at.getTime()).toBeGreaterThan(during);
  expect((await connection.query('SELECT user_id FROM chat_operator_access WHERE alert_observed_at IS NULL ORDER BY user_id')).rows).toEqual([{ user_id: 'user8' }, { user_id: 'user9' }]);
  expect(await projectRecipients({ ...staff, after: repaired?.next }, mixed, collect)).toEqual({ next: null });
  expect(mixed).toHaveBeenCalledTimes(1);
  expect((await connection.query('SELECT user_id FROM chat_operator_access WHERE alert_observed_at IS NULL')).rowCount).toBe(0);
  expect(targets).toHaveLength(1);

  await connection.query('UPDATE chat_operator_access SET alert_observed_at=clock_timestamp()');
  const seen = (await operator()).alert_observed_at;
  await connection.query('UPDATE chat_operator_access SET alert_observed_at=now()+interval \'1 hour\'');

  expect((await operator()).alert_observed_at).toEqual(seen);

  for (const delta of [{ member: 'other' }, { org: 'two' }, { grant: randomUUID() }, { preference: randomUUID() }]) {
    await projectRecipients(staff, () => ({ ...member, ...delta }), collect);
  }

  expect(targets).toHaveLength(1);

  await connection.query('UPDATE chat_visitor_grants SET binding_until=now()');

  expect(await projectRecipients(scope, recovery, collect)).toBeNull();

  const scan = vi.fn(() => member);
  const page = await projectRecipients(staff, scan, collect);

  expect(page?.next).toBeTruthy();
  expect(await projectRecipients({ ...staff, after: page?.next }, scan, collect)).toEqual({ next: null });
  expect(scan).toHaveBeenCalledTimes(19);
  expect(targets).toHaveLength(2);
  expect(targets[1]!.eligible).toEqual([category]);
  expect(targets[1]!.verifiedSince).toBeGreaterThan(during);
  expect(JSON.stringify(targets)).not.toMatch(/member1|user1|mail\.invalid/);

  await connection.query('UPDATE chat_visitor_grants SET binding_until=now()+interval \'1 hour\',expires_at=now()');

  expect(await projectRecipients(scope, recovery, collect)).toBeNull();
  expect(await projectRecipients(staff, () => member, collect)).toBeNull();
  expect(targets).toHaveLength(2);

  await connection.query('UPDATE chat_visitor_grants SET expires_at=now()+interval \'1 hour\'');
  const hold = await connection.connect();
  try {
    await hold.query('BEGIN');
    await hold.query('UPDATE chat_operator_access SET email_alert_grant=NULL WHERE user_id=\'user1\'');
    const waiting = projectRecipients(staff, () => member, collect);
    await hold.query('SELECT pg_sleep(0.05)');
    await hold.query('COMMIT');
    await waiting;
  } finally {
    await hold.query('ROLLBACK');
    hold.release();
  }

  expect((await operator()).alert_observed_at).toBeNull();

  await connection.query('UPDATE chat_operator_access SET email_alert_grant=revision,alert_revision=gen_random_uuid() WHERE user_id=\'user1\'');
  await connection.query('UPDATE chat_operator_access SET revision=gen_random_uuid() WHERE user_id=\'user1\'');

  expect((await operator()).alert_activated_at).toBeNull();

  await projectRecipients(staff, () => member, collect);
  await connection.query('UPDATE chat_visitor_grants SET token_digest=repeat(\'a\',64)');

  expect((await state()).alert_observed_at).toBeNull();

  recovery.mockClear();
  await projectRecipients(scope, recovery, collect);

  expect(recovery).not.toHaveBeenCalled();

  expect(targets).toHaveLength(2);

  vi.unstubAllEnvs();
});
