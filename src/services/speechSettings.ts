import { eq } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { speechSettingsSchema } from '@/models/Schema';

export async function speechSettings(organizationId: number, reader: Pick<typeof db, 'select'> = db) {
  const [row] = await reader.select().from(speechSettingsSchema)
    .where(eq(speechSettingsSchema.organizationId, organizationId));
  return row ?? { organizationId, incoming: false, outgoing: false, defaultAudio: false, language: 'en', voice: 'british-1', revision: null, attachments: false };
}
