import { createHash } from 'node:crypto';

import type { PoolClient } from 'pg';

type Sender = {
  organizationId: number;
  conversationId: string;
  actorId: string;
  // A WhatsApp sender's own thread: its messages are not "others".
  thread?: { installationId: string; threadId: string };
};

// One opaque value for a conversation and a sender: the latest message received from each other
// participant, whatever became of it. Only equality is meaningful. One statement, so one snapshot.
// A thread no grant of which still stands on the conversation counts only up to its latest revocation.
export async function othersValue(client: Pick<PoolClient, 'query'>, sender: Sender) {
  const { rows } = await client.query<{ kind: string; source: string; part: string; latest: string }>(`
    SELECT 'web' AS kind, w.actor_id::text AS source, '' AS part, w.token::text AS latest
    FROM chat_web_messages w
    WHERE w.organization_id=$1 AND w.conversation_id=$2::uuid AND w.actor_id<>$3::uuid
    UNION ALL
    SELECT 'whatsapp', t.installation_id::text, t.thread_id::text, m.seq::text
    FROM (
      SELECT installation_id, thread_id,
        CASE WHEN bool_or(revoked_at IS NULL) THEN NULL ELSE max(revoked_at) END AS until
      FROM chat_visitor_grants
      WHERE organization_id=$1 AND conversation_id=$2::uuid AND thread_id IS NOT NULL
        AND (installation_id, thread_id) IS DISTINCT FROM ($4::uuid, $5::uuid)
      GROUP BY installation_id, thread_id
    ) t
    CROSS JOIN LATERAL (
      SELECT e.seq FROM whatsapp_events e
      WHERE e.organization_id=$1 AND e.installation_id=t.installation_id AND e.thread_id=t.thread_id
        AND e.kind='message' AND (t.until IS NULL OR e.received_at<=t.until)
      ORDER BY e.seq DESC LIMIT 1
    ) m
    ORDER BY 1, 2, 3`, [sender.organizationId, sender.conversationId, sender.actorId, sender.thread?.installationId ?? null, sender.thread?.threadId ?? null]);
  return createHash('sha256')
    .update(JSON.stringify(['others-v1', ...rows.map(row => [row.kind, row.source, row.part, row.latest])]))
    .digest('hex');
}
