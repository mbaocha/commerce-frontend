import { auth, clerkClient } from '@clerk/nextjs/server';
import type { PoolClient } from 'pg';
import { z } from 'zod';

import { connection } from '@/libs/DB';

import { fetchInbox, type InboxInput, inboxInput } from './chatInbox';

const key = z.string().trim().min(1).max(255);
const rights = z.object({ reply: z.boolean(), triage: z.boolean(), history: z.boolean(), reassign: z.boolean() }).strict();
const change = z.object({ orgId: key, actor: key, user: key, membership: key, revision: z.string().uuid().nullable(), rights }).strict();
export type Change = z.infer<typeof change>;
type Grant = Change['rights'] & { user_id: string;membership_id: string;revision: string };
type Member = { membership: string; name: string; role: string };
type Scope = { client: PoolClient;id: number;actor: string;orgId: string };
const none = { reply: false, triage: false, history: false, reassign: false };
function required(value: unknown): asserts value {
  if (!value) {
    throw new Error('Access unavailable');
  }
}

async function directory(orgId: string, users?: string[]) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([readMembers(orgId, users), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Membership unavailable')), 5000);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function readMembers(orgId: string, users?: string[]) {
  const clerk = await clerkClient();
  const members = new Map<string, Member>();
  let total;
  do {
    const page = await clerk.organizations.getOrganizationMembershipList({ organizationId: orgId, limit: 100, offset: members.size, ...(users ? { userId: users } : {}) });
    total ??= page.totalCount;
    required(total === page.totalCount && (page.data.length || total === 0));
    for (const item of page.data) {
      const user = item.publicUserData?.userId;
      required(item.organization.id === orgId && item.id && user && !members.has(user) && (!users || users.includes(user)));
      members.set(user, { membership: item.id, name: [item.publicUserData?.firstName, item.publicUserData?.lastName].filter(Boolean).join(' ') || 'Member', role: item.role });
    }
  } while (members.size < total);
  required(members.size === total);
  return members;
}

async function transaction<T>(admin: boolean, run: (scope: Scope) => Promise<T>) {
  const { userId: actor, orgId, orgRole } = await auth();
  if (!actor || !orgId || (admin && orgRole !== 'org:admin')) {
    return null;
  }
  const client = await connection.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL lock_timeout=\'1s\'');
    const org = await client.query<{ id: number }>('SELECT id FROM organizations WHERE clerk_org_id=$1 FOR SHARE', [orgId]);
    required(org.rowCount === 1);
    const id = org.rows[0]!.id;
    if (admin) {
      const member = await client.query('SELECT public.lock_service_image_member($1,$2) AS locked', [id, actor]);
      required(member.rows[0]?.locked && (await client.query('SELECT 1 FROM organization_members WHERE organization_id=$1 AND clerk_user_id=$2 AND role IN (\'owner\',\'admin\')', [id, actor])).rowCount === 1);
    }
    const result = await run({ client, id, actor, orgId });
    await client.query('COMMIT');
    return result;
  } catch {
    await client.query('ROLLBACK');
    return null;
  } finally {
    client.release();
  }
}

export function operatorDirectory() {
  return transaction(true, async ({ client, id, actor, orgId }) => {
    const members = await directory(orgId);
    required(members.get(actor)?.role === 'org:admin');
    const stored = await client.query<Grant>('SELECT * FROM chat_operator_access WHERE organization_id=$1', [id]);
    const grants = new Map(stored.rows.map(row => [row.user_id, row]));
    const rows = Array.from(new Set([...members.keys(), ...grants.keys()]), (user) => {
      const member = members.get(user);
      const grant = grants.get(user);
      const stale = !!grant && grant.membership_id !== member?.membership && Object.keys(none).some(k => grant[k as keyof typeof none]);
      const permissions = grant ? rights.strip().parse(grant) : none;
      return { orgId, actor, user, name: member?.name ?? 'Former member', active: !!member && !stale, membership: stale ? grant!.membership_id : member?.membership ?? grant!.membership_id, revision: grant?.revision ?? null, rights: permissions };
    });
    return rows.filter(row => row.active || Object.values(row.rights).some(Boolean));
  });
}

export async function setOperator(input: Change) {
  const parsed = change.safeParse(input);
  if (!parsed.success) {
    return null;
  }
  const cmd = parsed.data;
  return transaction(true, async ({ client, id, actor, orgId }) => {
    required(cmd.orgId === orgId && cmd.actor === actor);
    const { user, membership, revision, rights: next } = cmd;
    const prior = (await client.query<Grant>('SELECT * FROM chat_operator_access WHERE organization_id=$1 AND user_id=$2 FOR UPDATE', [id, user])).rows[0];
    required((prior?.revision ?? null) === revision);
    const granting = Object.values(next).some(Boolean);
    const check = async () => {
      const current = await directory(orgId, [...new Set([actor, user])]);
      required(current.get(actor)?.role === 'org:admin');
      required(granting ? current.get(user)?.membership === membership : prior?.membership_id === membership);
      if (granting && prior && prior.membership_id !== membership) {
        required(!Object.values(rights.strip().parse(prior)).some(Boolean));
      }
    };
    await check();
    const values = [id, user, membership, next.reply, next.triage, next.history, next.reassign];
    const saved = await client.query<{ revision: string }>(prior
      ? 'UPDATE chat_operator_access SET membership_id=$3,reply=$4,triage=$5,history=$6,reassign=$7,revision=gen_random_uuid() WHERE organization_id=$1 AND user_id=$2 RETURNING revision'
      : 'INSERT INTO chat_operator_access(organization_id,user_id,membership_id,reply,triage,history,reassign) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING RETURNING revision', values);
    const updated = saved.rows[0]?.revision;
    required(updated);
    await client.query(`INSERT INTO audit_logs(organization_id,entity_type,entity_id,action,user_id,metadata,created_at)
      VALUES($1,'organization',$1,'chat_access_changed',$2,$3,clock_timestamp() AT TIME ZONE 'UTC')`, [id, actor, { target: user, membership, revision: updated, before: prior ? rights.strip().parse(prior) : none, after: next }]);
    await check();
    return updated;
  });
}

// Only database work on this transaction. No irreversible effects in run.
export function withOperator<T>(permission: keyof Change['rights'], run: (scope: Scope) => Promise<T>) {
  return authorized(permission, run);
}

function authorized<T>(permission: keyof Change['rights'], run: (scope: Scope, grant: Grant) => Promise<T>) {
  return transaction(false, async (scope) => {
    const { client, id, actor, orgId } = scope;
    const grant = (await client.query<Grant>('SELECT * FROM chat_operator_access WHERE organization_id=$1 AND user_id=$2 FOR SHARE', [id, actor])).rows[0];
    required(grant?.[permission] === true);
    const check = async () => required((await directory(orgId, [actor])).get(actor)?.membership === grant.membership_id);
    await check();
    const result = await run(scope, grant);
    await check();
    return result;
  });
}

// Only this scoped read marker can commit independently before confirmation.
export async function staffInbox(input: InboxInput) {
  const parsed = inboxInput.safeParse(input);
  if (!parsed.success) {
    return null;
  }
  const cmd = parsed.data;
  const page = await authorized('history', async ({ client, id, actor, orgId }, grant) => {
    required(cmd.user === actor && cmd.org === orgId && (cmd.action === 'open' || cmd.grant === grant.revision));
    const { result, deadline } = await fetchInbox(client, id, grant.membership_id, cmd);
    return { grant: grant.revision, result, deadline };
  });
  return page && Date.now() < page.deadline ? { grant: page.grant, result: page.result } : null;
}
