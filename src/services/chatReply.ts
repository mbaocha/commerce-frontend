import { z } from 'zod';

export const question = z.object({
  source: z.number().int().positive().safe(),
  position: z.union([z.literal(1), z.literal(2)]),
  preview: z.string().min(1).max(240).refine(text => Array.from(text).length <= 120),
  truncated: z.boolean(),
}).strict();
export type Question = z.infer<typeof question>;
export function linkedAnswer(row: { ordinal: number; kind: string; question?: Question }) {
  return !row.question || (row.kind === 'staff' && row.question.source < row.ordinal
    && (!row.question.truncated || Array.from(row.question.preview).length === 120));
}
