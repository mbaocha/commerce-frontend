import { z } from 'zod';

import { linkedAnswer, question } from './chatReply';
import { staffTranscript, voiceStatus } from './chatVoice';

const position = z.number().int().safe().nonnegative();
export const page = z.object({
  revision: position.positive(),
  read: position,
  unread: z.boolean(),
  messages: z.array(z.object({
    question: question.optional(),
    voice: voiceStatus.optional(),
    ordinal: position.positive(),
    kind: z.enum(['visitor', 'customer', 'ai', 'staff', 'system']),
    body: z.string().min(1).max(65536),
  }).strict().refine(staffTranscript).refine(linkedAnswer)).max(50),
}).strict();

export const verifiedPage = page.refine(({ messages }) => messages.length > 0 && messages.every((m, i, rows) =>
  m.kind !== 'customer' && m.body.trim() && (!i || m.ordinal > rows[i - 1]!.ordinal)));
