import { expect, it } from 'vitest';

import { linkedAnswer, question } from './chatReply';

it('keeps only scoped, earlier question references with bounded previews', () => {
  const item = { source: 1, position: 2 as const, preview: '🌸'.repeat(120), truncated: true };
  const reply = { ordinal: 3, kind: 'staff', question: question.parse(item) };

  expect(linkedAnswer(reply)).toBe(true);
  expect(linkedAnswer({ ...reply, ordinal: 1 })).toBe(false);
  expect(linkedAnswer({ ...reply, kind: 'ai' })).toBe(false);
  expect(linkedAnswer({ ...reply, question: { ...item, preview: 'short' } })).toBe(false);

  for (const invalid of [{ category: 'private' }, { preview: 'a'.repeat(121) }, { position: 3 }, { source: 0 }]) {
    expect(question.safeParse({ ...item, ...invalid }).success).toBe(false);
  }
});
