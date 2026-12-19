import { z } from 'zod';

export const voiceStatus = z.object({ expires: z.number().int().positive().max(253402300799), unavailable: z.boolean() }).strict();
export type VoiceStatus = z.infer<typeof voiceStatus>;
export function staffTranscript(row: { kind: string; voice?: VoiceStatus }) {
  return !row.voice || row.kind === 'staff';
}
