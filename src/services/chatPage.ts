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
    modality: z.literal('audio').optional(),
    kind: z.enum(['visitor', 'customer', 'ai', 'staff', 'system']),
    body: z.string().max(65536),
    // ADR-012 5C.1: ids from Core; only a customer's message with files may have no words.
    attachments: z.array(z.string().uuid()).min(1).max(3).optional(),
    // ADR-012 6E: Core adds this to history that names its channel. The webchat does not draw it.
    presentation: z.object({ kind: z.string() }).passthrough().optional(),
  }).strict().refine(staffTranscript).refine(linkedAnswer)
    .refine(row => !row.attachments || row.kind === 'visitor' || row.kind === 'customer')
    .refine(row => !!row.body || !!row.attachments)).max(50),
}).strict();

// Core's contract for a conversation with no messages yet (ADR-011 Phase 2 D1).
export const emptyPage = z.object({ revision: z.null(), read: z.literal(0), unread: z.literal(false), messages: z.tuple([]) }).strict();
export const historyPage = z.union([page, emptyPage]);

export const verifiedPage = page.refine(({ messages }) => messages.length > 0 && messages.every((m, i, rows) =>
  m.kind !== 'customer' && m.body.trim() && (!i || m.ordinal > rows[i - 1]!.ordinal)));
