import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';

import { auth, clerkClient } from '@clerk/nextjs/server';
import type { PoolClient } from 'pg';
import { z } from 'zod';

import { connection } from '@/libs/DB';

import { assistanceState } from './chatAssistance';
import { conversationAllows } from './chatConversationBinding';
import { dispatchInbox, fetchInbox, type InboxInput, inboxInput, localInbox, staffActor } from './chatInbox';
import { linkingEnabled } from './chatLinks';

const key = z.string().trim().min(1).max(255);
const rights = z.object({ reply: z.boolean(), triage: z.boolean(), history: z.boolean(), reassign: z.boolean(), customer_identity: z.boolean(), documents: z.boolean() }).strict();
const change = z.object({ orgId: key, actor: key, user: key, membership: key, revision: z.string().uuid().nullable(), rights }).strict();
export type Change = z.infer<typeof change>;
type Grant = Change['rights'] & { user_id: string;membership_id: string;revision: string;email_alert_grant: string | null;alert_revision: string };
type Member = { membership: string; name: string; role: string };
type Scope = { client: PoolClient;id: number;actor: string;orgId: string };
const none = { reply: false, triage: false, history: false, reassign: false, customer_identity: false, documents: false };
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

function recipientNames(targets: Grant[], members: Map<string, Member>) {
  const names = new Map<Grant, string>();
  const keys = new Map<string, Grant>();
  for (const g of targets) {
    const member = members.get(g.user_id);
    if (member?.membership !== g.membership_id) {
      continue;
    }
    const name = member.name.normalize('NFKC').trim().replace(/ +/gu, ' ');
    const normalized = name.toUpperCase();
    if (!name || normalized === 'MEMBER' || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name)) {
      continue;
    }
    const prior = keys.get(normalized);
    if (prior) {
      names.delete(prior);
    } else {
      keys.set(normalized, g);
      names.set(g, name);
    }
  }
  return names;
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
    // Off: conversation rights may be kept or removed, never added. Customer identity and documents stay grantable.
    required(assistanceState(id) !== 'off' || (['reply', 'triage', 'history', 'reassign'] as const).every(right => !next[right] || prior?.[right]));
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
    const values = [id, user, membership, next.reply, next.triage, next.history, next.reassign, next.customer_identity, next.documents];
    const saved = await client.query<{ revision: string }>(prior
      ? 'UPDATE chat_operator_access SET membership_id=$3,reply=$4,triage=$5,history=$6,reassign=$7,customer_identity=$8,documents=$9,email_alert_grant=NULL,revision=gen_random_uuid() WHERE organization_id=$1 AND user_id=$2 RETURNING revision'
      : 'INSERT INTO chat_operator_access(organization_id,user_id,membership_id,reply,triage,history,reassign,customer_identity,documents) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING RETURNING revision', values);
    const updated = saved.rows[0]?.revision;
    required(updated);
    await client.query(`INSERT INTO audit_logs(organization_id,entity_type,entity_id,action,user_id,metadata,created_at)
      VALUES($1,'organization',$1,'chat_access_changed',$2,$3,clock_timestamp() AT TIME ZONE 'UTC')`, [id, actor, { target: user, membership, revision: updated, resetEmailAlerts: prior ? optedIn(prior) : false, before: prior ? rights.strip().parse(prior) : none, after: next }]);
    await check();
    return updated;
  });
}

// The same administrator and membership check as a permission change, for another administrator action
// (ADR-012 5C.4 document deletion). `required` denies; anything thrown rolls back and returns null.
export function asAdministrator<T>(run: (scope: Scope & { membership: string }) => Promise<T>) {
  return transaction(true, async (scope) => {
    const check = async () => {
      const member = (await directory(scope.orgId, [scope.actor])).get(scope.actor);
      required(member?.role === 'org:admin');
      return member.membership;
    };
    const membership = await check();
    const result = await run({ ...scope, membership });
    required(await check() === membership);
    return result;
  });
}

// Only database work on this transaction. No irreversible effects in run.
export function withOperator<T>(permission: keyof Change['rights'], run: (scope: Scope, grant: Grant) => Promise<T>) {
  return authorized(permission, run);
}

function authorized<T>(permission: keyof Change['rights'] | 'alerts' | 'work', run: (scope: Scope, grant: Grant) => Promise<T>) {
  return transaction(false, async (scope) => {
    const { client, id, actor, orgId } = scope;
    const grant = (await client.query<Grant>(`SELECT * FROM chat_operator_access WHERE organization_id=$1 AND user_id=$2 FOR ${permission === 'alerts' ? 'UPDATE' : 'SHARE'}`, [id, actor])).rows[0];
    required(grant && (permission === 'alerts' || permission === 'work' ? grant.reply || grant.triage : grant[permission]));
    const check = async () => required((await directory(orgId, [actor])).get(actor)?.membership === grant.membership_id);
    await check();
    const result = await run(scope, grant);
    await check();
    return result;
  });
}

// Scoped progress or archival may commit even if the acknowledgement is lost.
export async function staffInbox(input: InboxInput) {
  const parsed = inboxInput.safeParse(input);
  if (!parsed.success) {
    return null;
  }
  const cmd = parsed.data;
  const page = await authorized('history', async ({ client, id, actor, orgId }, grant) => {
    required(cmd.user === actor && cmd.org === orgId && (cmd.action === 'open' || cmd.grant === grant.revision));
    required(cmd.action !== 'archive' || grant.triage);
    const routing = assistanceState(id) !== 'off' && grant.triage && grant.reassign;
    const transfer = cmd.action === 'transfer';
    required(!transfer || routing);
    const targets = routing && (transfer || cmd.action === 'detail')
      ? (await client.query<Grant>('SELECT * FROM chat_operator_access WHERE organization_id=$1 AND reply AND history FOR SHARE', [id])).rows
      : [];
    const members = targets.length ? await directory(orgId) : new Map<string, Member>();
    const current = targets.filter(g => members.get(g.user_id)?.membership === g.membership_id);
    const names = recipientNames(targets, members);
    const identity = (g: Grant) => staffActor(orgId, g.user_id, g.membership_id);
    const target = transfer ? current.find(g => g.revision === cmd.recipient && names.has(g)) : undefined;
    required(!transfer || target);
    // Only a new takeover needs the business capability; reply, claim, transfer and return finish existing work.
    required(cmd.action !== 'takeover' || (await lockedChatCategories(client, id)).capabilities.takeover_enabled);
    const { result, deadline } = await fetchInbox(client, id, grant.membership_id, cmd, grant, target && identity(target));
    if (target) {
      required(recipientNames(targets, await directory(orgId)).get(target) === names.get(target));
    }
    if ('messages' in result) {
      const { exclude, ...thread } = result;
      required(!!exclude === (routing && (thread.control === 'joined' || thread.control === 'mine')));
      const eligible = thread.control && thread.control !== 'ai'
        ? current.filter(g => !exclude || createHash('sha256').update([identity(g), g.revision].join(':')).digest('hex') !== exclude)
        : [];
      const visible = eligible.filter(g => names.has(g));
      if (visible.length) {
        const fresh = recipientNames(targets, await directory(orgId));
        required(visible.every(g => fresh.get(g) === names.get(g)));
      }
      const recipients = visible.map(g => ({ revision: g.revision, name: names.get(g)! }));
      return { grant: grant.revision, result: { ...thread, ...await capabilityHints(client, id), recipients, withheld: eligible.length !== visible.length }, deadline, reply: grant.reply, triage: grant.triage };
    }
    return { grant: grant.revision, result, deadline, reply: grant.reply, triage: grant.triage };
  });
  return page && Date.now() < page.deadline ? { grant: page.grant, result: page.result, reply: page.reply, triage: page.triage } : null;
}

const categoryText = (max: number) => z.string().max(max).regex(/^[^\p{Cc}\p{Cf}]+$/u).trim().min(1);
const category = z.object({
  id: z.string().uuid(),
  name: categoryText(60),
  description: categoryText(240),
  members: z.array(key).max(100).refine(ids => new Set(ids).size === ids.length),
}).strict();
const catalog = z.array(category).max(16).refine(items =>
  new Set(items.map(item => item.id)).size === items.length
    && new Set(items.map(item => item.name.normalize('NFKC').toLowerCase())).size === items.length);
// ADR-012 business capabilities share the category row and revision. An absent row means both disabled.
function capabilities(stored?: { enquiry_enabled?: boolean; takeover_enabled?: boolean }) {
  return { enquiry_enabled: stored?.enquiry_enabled === true, takeover_enabled: stored?.takeover_enabled === true };
}
// Unlocked presentation hints for pages, present only when disabled. Admission takes the locked read above.
// Offers, including Return to AI, need the tenant to be on.
export async function capabilityHints(client: PoolClient, organization: number) {
  const { enquiry_enabled, takeover_enabled } = capabilities((await client.query('SELECT enquiry_enabled,takeover_enabled FROM chat_categories WHERE organization_id=$1', [organization])).rows[0]);
  const on = assistanceState(organization) === 'on';
  return { ...(on && enquiry_enabled ? {} : { enquiry: false as const }), ...(on && takeover_enabled ? {} : { takeover: false as const }), ...(on ? {} : { return: false as const }) };
}
export async function lockedChatCategories(client: PoolClient, organization: number) {
  await client.query('SELECT pg_advisory_xact_lock_shared(11007, $1)', [organization]);
  const stored = (await client.query('SELECT categories,enquiry_enabled,takeover_enabled FROM chat_categories WHERE organization_id=$1 FOR SHARE', [organization])).rows[0];
  return {
    categories: catalog.parse(stored?.categories ?? []).map(({ id, name, description }) => ({ id, name, description })),
    capabilities: capabilities(stored),
  };
}

const version = z.object({ orgId: key, actor: key, revision: z.string().uuid().nullable() });
const edit = z.discriminatedUnion('action', [
  version.extend({ action: z.literal('save'), item: category.extend({ id: z.string().uuid().nullable() }) }).strict(),
  version.extend({ action: z.literal('retire'), id: z.string().uuid() }).strict(),
]);
export type CategoryEdit = z.infer<typeof edit>;

// Only decides what the dashboard shows. Every operation checks the tenant again.
export async function assistanceEnabled() {
  return transaction(false, async ({ id }) => assistanceState(id) !== 'off');
}

export async function listCategories() {
  return transaction(true, async ({ client, id, actor, orgId }) => {
    const members = await directory(orgId);
    required(members.get(actor)?.role === 'org:admin');
    required(assistanceState(id) !== 'off');
    const eligible = await client.query<Grant>('SELECT * FROM chat_operator_access WHERE organization_id=$1 AND reply', [id]);
    const responders = eligible.rows.flatMap((row) => {
      const member = members.get(row.user_id);
      return member?.membership === row.membership_id ? [{ name: member.name, user: row.user_id, membership: member.membership }] : [];
    });
    const stored = (await client.query('SELECT revision,categories,enquiry_enabled,takeover_enabled FROM chat_categories WHERE organization_id=$1', [id])).rows[0];
    return { orgId, actor, revision: (stored?.revision ?? null) as string | null, items: catalog.parse(stored?.categories ?? []), responders, routing: assistanceState(id) !== 'off', capabilities: capabilities(stored) };
  });
}

const capabilityEdit = version.extend({ enquiry_enabled: z.boolean(), takeover_enabled: z.boolean() }).strict();
export type CapabilityEdit = z.infer<typeof capabilityEdit>;

// ADR-012: records the business preference, which admission and staff takeover enforce. Denied for an off
// tenant, which keeps its stored flags. Shares the category revision (lost-update guard).
export async function setCapabilities(input: CapabilityEdit) {
  const parsed = capabilityEdit.safeParse(input);
  if (!parsed.success) {
    return null;
  }
  const cmd = parsed.data;
  return transaction(true, async ({ client, id, actor, orgId }) => {
    required(assistanceState(id) !== 'off' && actor === cmd.actor && orgId === cmd.orgId);
    await client.query('SELECT pg_advisory_xact_lock(11007, $1)', [id]);
    const stored = (await client.query('SELECT revision,enquiry_enabled,takeover_enabled FROM chat_categories WHERE organization_id=$1 FOR UPDATE', [id])).rows[0];
    required((stored?.revision ?? null) === cmd.revision);
    async function check() {
      required((await directory(orgId)).get(actor)?.role === 'org:admin');
    }
    await check();
    const saved = await client.query<{ revision: string }>(stored
      ? 'UPDATE chat_categories SET enquiry_enabled=$2,takeover_enabled=$3,revision=gen_random_uuid() WHERE organization_id=$1 RETURNING revision'
      : 'INSERT INTO chat_categories(organization_id,categories,enquiry_enabled,takeover_enabled) VALUES($1,\'[]\',$2,$3) ON CONFLICT DO NOTHING RETURNING revision', [id, cmd.enquiry_enabled, cmd.takeover_enabled]);
    const revision = saved.rows[0]?.revision;
    required(revision);
    await client.query(`INSERT INTO audit_logs(organization_id,entity_type,entity_id,action,user_id,metadata,created_at)
   VALUES($1,'organization',$1,'chat_capabilities_changed',$2,$3,clock_timestamp() AT TIME ZONE 'UTC')`, [id, actor, { prior: cmd.revision, revision, before: capabilities(stored), after: { enquiry_enabled: cmd.enquiry_enabled, takeover_enabled: cmd.takeover_enabled } }]);
    await check();
    return revision;
  });
}
export async function editCategory(input: CategoryEdit) {
  const parsed = edit.safeParse(input);
  if (!parsed.success) {
    return null;
  }
  const cmd = parsed.data;
  return transaction(true, async ({ client, id, actor, orgId }) => {
    required(assistanceState(id) === 'on' && actor === cmd.actor && orgId === cmd.orgId);
    await client.query('SELECT pg_advisory_xact_lock(11007, $1)', [id]);
    const stored = (await client.query('SELECT revision,categories FROM chat_categories WHERE organization_id=$1 FOR UPDATE', [id])).rows[0];
    required((stored?.revision ?? null) === cmd.revision);
    const items = catalog.parse(stored?.categories ?? []);
    const target = cmd.action === 'save' ? cmd.item.id : cmd.id;
    const index = items.findIndex(item => item.id === target);
    required(!target || index >= 0);
    const categoryId = target ?? randomUUID();
    const previous = items[index]?.members ?? [];
    const selected = cmd.action === 'save' ? cmd.item.members : [];
    const grants = await client.query<Grant>('SELECT * FROM chat_operator_access WHERE organization_id=$1 AND reply AND membership_id=ANY($2::text[]) FOR SHARE', [id, selected]);
    required(grants.rows.length === selected.length && new Set(grants.rows.map(g => g.membership_id)).size === selected.length);
    async function check() {
      const current = await directory(orgId);
      required(current.get(actor)?.role === 'org:admin');
      for (const grant of grants.rows) {
        required(current.get(grant.user_id)?.membership === grant.membership_id);
      }
    }
    await check();
    if (cmd.action === 'retire') {
      items.splice(index, 1);
    } else {
      if (items[index]?.name !== cmd.item.name) {
        const name = cmd.item.name.normalize('NFKC').toUpperCase();
        required(!items.some((item, i) => i !== index && item.name.normalize('NFKC').toUpperCase() === name));
      }
      items[index < 0 ? items.length : index] = { ...cmd.item, id: categoryId };
    }
    const document = JSON.stringify(catalog.parse(items));
    const saved = await client.query<{ revision: string }>(stored
      ? 'UPDATE chat_categories SET categories=$2,revision=gen_random_uuid() WHERE organization_id=$1 RETURNING revision'
      : 'INSERT INTO chat_categories(organization_id,categories) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING revision', [id, document]);
    const revision = saved.rows[0]?.revision;
    required(revision);
    await client.query(`INSERT INTO audit_logs(organization_id,entity_type,entity_id,action,user_id,metadata,created_at)
   VALUES($1,'organization',$1,'chat_category_changed',$2,$3,clock_timestamp() AT TIME ZONE 'UTC')`, [id, actor, { target: categoryId, action: cmd.action, prior: cmd.revision, revision, added: selected.filter(m => !previous.includes(m)), removed: previous.filter(m => !selected.includes(m)) }]);
    await check();
    return revision;
  });
}

function optedIn(grant: Grant) {
  return grant.email_alert_grant === grant.revision && (grant.reply || grant.triage);
}

const self = z.object({ user: key, org: key }).strict();
const preference = z.union([
  self,
  self.extend({ grant: z.string().uuid(), version: z.string().uuid(), enabled: z.boolean() }),
]);

export async function emailPreference(input: z.infer<typeof preference>) {
  const parsed = preference.safeParse(input);
  if (!parsed.success) {
    return null;
  }
  const cmd = parsed.data;
  const saved = await authorized('alerts', async ({ client, actor, id, orgId }, grant) => {
    required(cmd.user === actor && cmd.org === orgId);
    const before = optedIn(grant);
    if (!('enabled' in cmd)) {
      return { grant: grant.revision, version: grant.alert_revision, enabled: before };
    }
    required(cmd.grant === grant.revision && cmd.version === grant.alert_revision);
    // Withdrawal stays available when off; opting in does not.
    required(!cmd.enabled || assistanceState(id) !== 'off');
    const version = randomUUID();
    const updated = await client.query(`UPDATE chat_operator_access
      SET email_alert_grant=CASE WHEN $3 THEN revision ELSE NULL END,alert_revision=$4
      WHERE organization_id=$1 AND user_id=$2`, [id, actor, cmd.enabled, version]);
    required(updated.rowCount === 1);
    await client.query(`INSERT INTO audit_logs(organization_id,entity_type,entity_id,action,user_id,metadata,created_at)
      VALUES($1,'organization',$1,'chat_preference_changed',$2,$3,clock_timestamp() AT TIME ZONE 'UTC')`, [id, actor, { membership: grant.membership_id, grant: grant.revision, version, before, after: cmd.enabled }]);
    return { grant: grant.revision, version, enabled: cmd.enabled };
  });
  if (saved?.enabled && 'enabled' in cmd) {
    await connection.query(`UPDATE chat_operator_access SET alert_observed_at=clock_timestamp()
      WHERE organization_id=(SELECT id FROM organizations WHERE clerk_org_id=$1) AND user_id=$2
        AND revision=$3 AND alert_revision=$4 AND alert_activated_at IS NOT NULL AND alert_observed_at IS NULL`, [cmd.org, cmd.user, saved.grant, saved.version]);
  }
  return saved;
}

const uuid = z.string().uuid();
const positive = z.number().int().positive().safe();
const nonnegative = z.number().int().nonnegative().safe();
const expected = z.object({ user: key, org: key, grant: uuid, catalogue: uuid.nullable() });
const mutation = expected.extend({ conversation: uuid, enquiry: uuid, revision: positive, version: nonnegative, seen: positive, retry: uuid });
const workInput = z.discriminatedUnion('action', [
  expected.pick({ user: true, org: true }).extend({ action: z.literal('queue'), conversation: uuid.optional() }).strict(),
  expected.extend({ action: z.literal('next'), conversation: uuid.optional(), stamp: positive, cursor: uuid }).strict(),
  mutation.extend({ action: z.literal('claim') }).strict(),
  mutation.extend({ action: z.literal('assign'), recipient: uuid }).strict(),
  mutation.extend({ action: z.literal('reclassify'), category: uuid, reason: z.enum(['routing', 'retired', 'coverage']) }).strict(),
  mutation.extend({ action: z.literal('resolve') }).strict(),
  mutation.extend({ action: z.literal('reply'), text: z.string().min(1).max(4096).refine(v => !!v.trim() && !v.includes('\0') && Buffer.byteLength(v) <= 4096) }).strict(),
]);
export type WorkInput = z.infer<typeof workInput>;
const projection = z.object({ more: z.boolean(), rows: z.array(z.object({
  conversation: uuid,
  enquiry: uuid,
  revision: positive,
  version: nonnegative,
  seen: positive,
  stamp: positive,
  question: z.string().min(1).max(65536),
  category: uuid.nullable(),
  assigned: z.boolean(),
  mine: z.boolean(),
  claimable: z.boolean(),
  restricted: z.literal(true).optional(),
  receipt: positive.nullable(),
  exclude: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}).strict()).max(20) }).strict();
const receipt = z.object({ version: positive, ordinal: positive.nullable() }).strict();

export async function staffWork(input: WorkInput) {
  const parsed = workInput.safeParse(input);
  if (!parsed.success) {
    return null;
  }
  const cmd = parsed.data;
  const response = await authorized('work', async ({ client, id, actor, orgId }, grant) => {
    required(assistanceState(id) !== 'off' && cmd.user === actor && cmd.org === orgId);
    await client.query('SELECT pg_advisory_xact_lock_shared(11007,$1)', [id]);
    const stored = (await client.query<{ revision: string;categories: unknown }>('SELECT revision,categories FROM chat_categories WHERE organization_id=$1 FOR SHARE', [id])).rows[0];
    const catalogue = stored?.revision ?? null;
    required(cmd.action === 'queue' || (cmd.grant === grant.revision && cmd.catalogue === catalogue));
    const items = catalog.parse(stored?.categories ?? []);
    const scope = (g: Grant) => ({ actor: staffActor(orgId, g.user_id, g.membership_id), grant: g.revision, reply: g.reply, triage: g.triage, reassign: g.reassign, eligible: items.filter(x => x.members.includes(g.membership_id)).map(x => x.id) });
    const operator = scope(grant);
    const work = { categories: items.map(x => x.id), operator };
    const read = cmd.action === 'queue' || cmd.action === 'next';
    const assignment = grant.triage && grant.reassign;
    const targets = assignment && (read || cmd.action === 'assign') ? (await client.query<Grant>('SELECT * FROM chat_operator_access WHERE organization_id=$1 AND reply FOR SHARE', [id])).rows : [];
    const members = targets.length ? await directory(orgId) : new Map<string, Member>();
    const current = targets.filter(g => members.get(g.user_id)?.membership === g.membership_id);
    const names = recipientNames(targets, members);
    const check = async (rows: Grant[]) => {
      if (rows.length) {
        const fresh = await directory(orgId);
        const confirmed = recipientNames(targets, fresh);
        required(rows.every(g => fresh.get(g.user_id)?.membership === g.membership_id && (g === grant || (names.has(g) && confirmed.get(g) === names.get(g)))));
      }
    };
    if (cmd.action === 'queue' || cmd.action === 'next') {
      const command = { action: 'queue', ...(cmd.conversation ? { conversation: cmd.conversation } : {}), stamp: cmd.action === 'next' ? cmd.stamp : 0, cursor: cmd.action === 'next' ? cmd.cursor : '00000000-0000-0000-0000-000000000000' };
      const { result, deadline } = await dispatchInbox(client, id, operator.actor, { work: { ...work, command } }, false, data => projection.parse(data));
      required(!result.more || result.rows.length === 20);
      const visible = new Set<Grant>();
      const rows = result.rows.map(({ exclude, ...row }) => {
        required(!cmd.conversation || row.conversation === cmd.conversation);
        required((assignment && row.assigned) === !!exclude);
        const item = items.find(x => x.id === row.category);
        const eligible = !!(grant.reply && (item?.members.includes(grant.membership_id) || (!row.category && !items.length)));
        required(grant.triage || (eligible && (row.mine || row.claimable)));
        required(!row.mine || (row.assigned && eligible));
        required(!row.claimable || (!row.assigned && eligible && !!item));
        required(!row.receipt || row.mine);
        required(!row.restricted || (grant.triage && !row.category && !row.assigned && !row.claimable));
        const candidates = current.filter((g) => {
          if (row.restricted || !(item?.members.includes(g.membership_id) || (!row.category && !items.length))) {
            return false;
          }
          return !exclude || createHash('sha256').update([scope(g).actor, g.revision].join(':')).digest('hex') !== exclude;
        });
        const recipients = candidates.filter(g => names.has(g)).map((g) => {
          visible.add(g);
          return { name: names.get(g)!, revision: g.revision };
        });
        return { ...row, label: item?.name ?? (row.category ? 'Unavailable category' : 'Manual routing'), recipients, withheld: candidates.length !== recipients.length };
      });
      await check([...visible]);
      return { deadline, page: { rows, more: result.more, grant: grant.revision, catalogue, categories: grant.triage ? items.map(({ id, name }) => ({ id, name })) : [] } };
    }
    required(cmd.action === 'reclassify' ? grant.triage : cmd.action === 'assign' ? assignment : grant.reply);
    const target = cmd.action === 'assign' ? current.find(g => g.revision === cmd.recipient && names.has(g)) : undefined;
    required(cmd.action !== 'assign' || target);
    const command = { action: cmd.action, conversation: cmd.conversation, enquiry: cmd.enquiry, revision: cmd.revision, seen: cmd.seen, version: cmd.version, retry: cmd.retry, ...(target ? { target: scope(target) } : {}), ...(cmd.action === 'reclassify' ? { category: cmd.category, reason: cmd.reason } : {}), ...(cmd.action === 'reply' ? { text: cmd.text } : {}) };
    await check(target ? [grant, target] : [grant]);
    const { deadline } = await dispatchInbox(client, id, operator.actor, { work: { ...work, command } }, true, (data) => {
      const ack = receipt.parse(data);
      required(ack.version === cmd.version + 1 && ack.ordinal === (cmd.action === 'reply' ? cmd.seen + 1 : null));
      return ack;
    });
    if (target) {
      await check([target]);
    }
    return { deadline, page: null };
  });
  return response && Date.now() < response.deadline ? { page: response.page } : null;
}

const noticeScope = z.object({
  organization: positive,
  installation: uuid,
  origin: z.string().url().max(512),
  conversation: uuid,
  event: uuid,
  customer: z.boolean(),
  after: key.nullable(),
}).strict();
const mailAuthority = z.object({
  organization: positive,
  installation: uuid,
  revision: uuid,
  conversation: uuid,
  event: uuid,
  actor: uuid,
  grant: uuid,
  preference: uuid,
  customer: z.boolean(),
  binding: uuid,
  member: z.string().nullable(),
  user: z.string().nullable(),
  org: z.string().nullable(),
  ordinary: z.literal(true),
  verified: z.literal(true),
  current: z.literal(true),
  since: positive,
  expires: positive,
}).strict();
type NoticeProjection = Pick<z.infer<typeof mailAuthority>, 'organization' | 'conversation' | 'event' | 'actor' | 'grant' | 'preference' | 'customer' | 'binding' | 'expires'> & {
  verifiedSince: number;
  history: boolean;
  reply: boolean;
  triage: boolean;
  eligible: string[];
  unconfigured: boolean;
};

// No transport. Both callbacks must be synchronous, trusted in-memory fixtures.
export async function projectRecipients(input: unknown, verify: (actor: string) => unknown, capture: (target: NoticeProjection) => void) {
  const parsed = noticeScope.safeParse(input);
  if (!parsed.success || !localInbox(parsed.data.organization)) {
    return null;
  }
  const { organization, conversation, installation, origin, event, customer, after } = parsed.data;
  if ((customer && after !== null) || !origin.startsWith('https://') || new URL(origin).origin !== origin) {
    return null;
  }
  const client = await connection.connect();
  try {
    await client.query('BEGIN; SET LOCAL lock_timeout=\'1s\'');
    const sites = await client.query(`SELECT organization_id,revision FROM chat_installations
      WHERE id=$1 AND origin=$2 AND enabled AND verified_at<=clock_timestamp() FOR SHARE`, [installation, origin]);
    const site = sites.rows[0];
    required(sites.rowCount === 1 && site.organization_id === organization);
    const revision: string = site.revision;
    const grants = await client.query(`SELECT actor_id,customer_binding_id,mailbox_id,binding_revision,alert_observed_at,token_digest,
      ceil(extract(epoch FROM greatest(alert_activated_at,alert_observed_at,binding_verified_at))*1000)::float8 AS since,
      floor(extract(epoch FROM least(expires_at,CASE WHEN $5 THEN binding_until END))*1000)::float8 AS deadline
      FROM chat_visitor_grants WHERE organization_id=$1 AND installation_id=$2 AND installation_revision=$3
      AND conversation_id=$4 AND thread_id IS NULL AND revoked_at IS NULL AND issued_at<=clock_timestamp() AND expires_at>clock_timestamp()
      AND (NOT $5 OR (email_alerts AND binding_digest=token_digest AND binding_until>clock_timestamp()
        AND alert_activated_at<=clock_timestamp() AND (alert_observed_at IS NULL OR alert_observed_at>=alert_activated_at))) FOR NO KEY UPDATE`, [organization, installation, revision, conversation, customer]);
    // A joined chat may hold several web grants, only ever under one customer binding.
    const guest = grants.rows[0];
    required(grants.rows.length === 1 || (linkingEnabled() && grants.rows.length > 1
      && guest.customer_binding_id !== null && grants.rows.every(row => row.customer_binding_id === guest.customer_binding_id)));
    required(await conversationAllows(client, organization, conversation, guest.customer_binding_id));
    const latest = Math.max(...grants.rows.map(row => row.deadline));
    const offer = async (candidate: Omit<NoticeProjection, 'binding' | 'expires'>, user: string | null, member: string | null, org: string | null, own?: { mailbox_id: string | null; deadline: number }) => {
      const check = () => mailAuthority.safeParse(verify(candidate.actor));
      const first = check();
      if (!first.success) {
        return false;
      }
      const proof = first.data;
      if (proof.organization !== organization || proof.installation !== installation || proof.revision !== revision
        || proof.conversation !== conversation || proof.event !== event || proof.customer !== customer || proof.actor !== candidate.actor
        || proof.grant !== candidate.grant || proof.preference !== candidate.preference || proof.member !== member || proof.user !== user
        || proof.org !== org || (customer && proof.binding !== own?.mailbox_id)) {
        return false;
      }
      const verifiedSince = Math.max(candidate.verifiedSince, proof.since);
      const expires = Math.min(proof.expires, own?.deadline ?? latest);
      const clock = (await client.query('SELECT extract(epoch FROM clock_timestamp())::float8*1000 AS now')).rows[0].now;
      const fresh = check();
      const now = Date.now();
      if (fresh.success && JSON.stringify(fresh.data) === JSON.stringify(proof)
        && verifiedSince <= Math.min(clock, now) && expires > Math.max(clock, now)) {
        capture({ ...candidate, verifiedSince, expires, binding: proof.binding });
        return true;
      }
      return false;
    };
    let next: string | null = null;
    if (customer) {
      const offered = new Set<string>();
      for (const grant of grants.rows) {
        // A crash after consent commit can interrupt observation. Never offer
        // the recovered generation in the same transaction that observes it.
        if (grant.alert_observed_at === null) {
          const observed = await client.query(`UPDATE chat_visitor_grants SET alert_observed_at=clock_timestamp()
            WHERE organization_id=$1 AND conversation_id=$2 AND actor_id=$3 AND binding_revision=$4 AND thread_id IS NULL
              AND token_digest=$5 AND alert_observed_at IS NULL AND binding_until>clock_timestamp() AND expires_at>clock_timestamp()
            RETURNING alert_observed_at>=alert_activated_at AS ready`, [organization, conversation, grant.actor_id, grant.binding_revision, grant.token_digest]);
          required(observed.rowCount === 1 && observed.rows[0].ready === true);
        } else if (!offered.has(grant.actor_id)) {
          if (await offer({ organization, conversation, event, customer, actor: grant.actor_id, grant: revision, preference: grant.binding_revision, verifiedSince: grant.since, history: false, reply: false, triage: false, eligible: [], unconfigured: false }, null, null, null, grant)) {
            offered.add(grant.actor_id);
          }
        }
      }
    } else {
      const org = key.parse((await client.query('SELECT clerk_org_id FROM organizations WHERE id=$1 FOR SHARE', [organization])).rows[0]?.clerk_org_id);
      const rows = await client.query<Grant & { since: number | null }>(`SELECT *,ceil(extract(epoch FROM alert_observed_at)*1000)::float8 AS since
        FROM chat_operator_access WHERE organization_id=$1 AND email_alert_grant=revision AND (reply OR triage)
        AND alert_activated_at<=clock_timestamp() AND (alert_observed_at IS NULL OR alert_observed_at>=alert_activated_at) AND ($2::text IS NULL OR user_id>$2)
        ORDER BY user_id LIMIT 17 FOR NO KEY UPDATE`, [organization, after]);
      await client.query('SELECT pg_advisory_xact_lock_shared(11007,$1)', [organization]);
      const items = catalog.parse((await client.query('SELECT categories FROM chat_categories WHERE organization_id=$1 FOR SHARE', [organization])).rows[0]?.categories ?? []);
      const page = rows.rows.slice(0, 16);
      for (const grant of page) {
        if (grant.since === null) {
          const observed = await client.query(`UPDATE chat_operator_access SET alert_observed_at=clock_timestamp()
            WHERE organization_id=$1 AND user_id=$2 AND revision=$3 AND alert_revision=$4 AND alert_observed_at IS NULL
            RETURNING alert_observed_at>=alert_activated_at AS ready`, [organization, grant.user_id, grant.revision, grant.alert_revision]);
          required(observed.rowCount === 1 && observed.rows[0].ready === true);
        }
      }
      for (const g of page) {
        if (g.since === null) {
          continue;
        }
        await offer({ organization, conversation, event, customer, actor: staffActor(org, g.user_id, g.membership_id), grant: g.revision, preference: g.alert_revision, verifiedSince: g.since, history: g.history, reply: g.reply, triage: g.triage, eligible: items.filter(item => item.members.includes(g.membership_id)).map(item => item.id), unconfigured: items.length === 0 }, g.user_id, g.membership_id, org);
      }
      next = rows.rows.length > 16 ? rows.rows[15]!.user_id : null;
    }
    await client.query('COMMIT');
    return { next };
  } catch {
    await client.query('ROLLBACK');
    return null;
  } finally {
    client.release();
  }
}
