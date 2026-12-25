import type { PoolClient } from 'pg';

// ADR-012 6E-a: one record per upgraded conversation; a null binding_id means closed. A grant may use its
// conversation while no record exists, or while the record names that grant's own binding.
type Query = Pick<PoolClient, 'query'>;

/** The same rule for a grant row aliased `g`, for reads that take no lock. */
export const conversationOpenSql = `NOT EXISTS (SELECT 1 FROM chat_conversation_bindings b
  WHERE b.organization_id=g.organization_id AND b.conversation_id=g.conversation_id
    AND (b.binding_id IS NULL OR b.binding_id IS DISTINCT FROM g.customer_binding_id))`;

/**
 * ADR-012 6E-b: orders record writers against turn-path revocations. Taken immediately before the record,
 * last in the lock order, and held to commit.
 */
export async function lockConversation(client: Query, organizationId: number, conversationId: string) {
  await client.query(
    'SELECT pg_advisory_xact_lock(hashtextextended($1,0))',
    [`chat-conversation:${organizationId}:${conversationId.toLowerCase()}`],
  );
}

/** A record (a binding, or closed) protects a conversation from detaching, whoever may act in it. */
export async function conversationRecorded(client: Query, organizationId: number, conversationId: string) {
  const { rowCount } = await client.query(
    'SELECT 1 FROM chat_conversation_bindings WHERE organization_id=$1 AND conversation_id=$2',
    [organizationId, conversationId],
  );
  return rowCount === 1;
}

/** The turn path's only way to detach: `revoke` runs while the conversation has no record. False means protected. */
export async function revokeUnrecorded(client: Query, organizationId: number, conversationId: string, revoke: () => Promise<unknown>) {
  await lockConversation(client, organizationId, conversationId);
  // A new statement, so a record committed by the holder that was waited for is visible.
  if (await conversationRecorded(client, organizationId, conversationId)) {
    return false;
  }
  await revoke();
  return true;
}

/**
 * Call in its own statement after the grant lock is held, never joined into the FOR UPDATE: a waiter
 * under READ COMMITTED must see a record committed by the transaction it waited for.
 */
export async function conversationAllows(client: Query, organizationId: number, conversationId: string, bindingId: string | null) {
  const { rows: [record] } = await client.query<{ binding_id: string | null }>(
    'SELECT binding_id FROM chat_conversation_bindings WHERE organization_id=$1 AND conversation_id=$2',
    [organizationId, conversationId],
  );
  return !record || (record.binding_id !== null && record.binding_id === bindingId);
}

/** The customer a conversation's record names, or null while unrecorded or closed. */
export async function recordedBinding(client: Query, organizationId: number, conversationId: string) {
  const { rows: [record] } = await client.query<{ binding_id: string | null }>(
    'SELECT binding_id FROM chat_conversation_bindings WHERE organization_id=$1 AND conversation_id=$2',
    [organizationId, conversationId],
  );
  return record?.binding_id ?? null;
}

/** Sign-in: insert or compare. False means the caller must roll back. */
export async function recordConversationBinding(client: Query, organizationId: number, conversationId: string, bindingId: string) {
  await lockConversation(client, organizationId, conversationId);
  await client.query(`INSERT INTO chat_conversation_bindings (organization_id, conversation_id, binding_id)
    VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [organizationId, conversationId, bindingId]);
  const { rows: [record] } = await client.query<{ binding_id: string | null }>(
    'SELECT binding_id FROM chat_conversation_bindings WHERE organization_id=$1 AND conversation_id=$2 FOR SHARE',
    [organizationId, conversationId],
  );
  return record?.binding_id === bindingId;
}

/** Erasure and purge. Closing is the only change a record ever takes; ids are locked and written in order. */
export async function closeConversations(client: Query, organizationId: number, conversationIds: string[]) {
  for (const id of conversationIds.map(value => value.toLowerCase()).sort()) {
    await lockConversation(client, organizationId, id);
  }
  await client.query(`INSERT INTO chat_conversation_bindings AS stored (organization_id, conversation_id, binding_id)
    SELECT $1, id, NULL FROM unnest($2::uuid[]) AS id ORDER BY id
    ON CONFLICT (organization_id, conversation_id) DO UPDATE SET binding_id=NULL
      WHERE stored.binding_id IS NOT NULL`, [organizationId, conversationIds]);
}
