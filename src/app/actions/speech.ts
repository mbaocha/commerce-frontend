'use server';

import { auth } from '@clerk/nextjs/server';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';

import { db } from '@/libs/DB';
import { organizationsSchema, speechSettingsSchema } from '@/models/Schema';
import { speechSettings } from '@/services/speechSettings';

const policy = z.object({
  organizationId: z.number().int().positive(),
  revision: z.string().uuid().nullable(),
  incoming: z.boolean(),
  outgoing: z.boolean(),
  defaultAudio: z.boolean(),
  language: z.literal('en'),
  voice: z.enum(['british-1', 'british-2']),
  attachments: z.boolean(),
}).strict().refine(value => value.outgoing || !value.defaultAudio);

async function ownerSettings(change?: z.infer<typeof policy>) {
  try {
    const { userId, orgId } = await auth();
    if (!userId || !orgId) {
      return null;
    }
    return await db.transaction(async (tx) => {
      const [owner] = await tx.select({ id: organizationsSchema.id }).from(organizationsSchema)
        .where(eq(organizationsSchema.clerkOrgId, orgId)).limit(1);
      if (!owner || (change && owner.id !== change.organizationId)) {
        return null;
      }
      const lock = await tx.execute(sql`SELECT public.lock_owner_entity_publication(
        ${owner.id}, ${userId}, ${orgId}, false
      ) AS authorized`);
      if (lock.rows[0]?.authorized !== true) {
        return null;
      }
      const current = await speechSettings(owner.id, tx);
      if (!change) {
        return current;
      }
      if (current.revision !== change.revision) {
        return null;
      }
      const values = { ...change, revision: crypto.randomUUID() };
      await tx.insert(speechSettingsSchema).values(values)
        .onConflictDoUpdate({ target: speechSettingsSchema.organizationId, set: values });
      return values;
    });
  } catch {
    return null;
  }
}

export async function loadSpeechSettings() {
  return ownerSettings();
}

export async function saveSpeechSettings(input: unknown) {
  const change = policy.safeParse(input);
  return change.success ? ownerSettings(change.data) : null;
}
