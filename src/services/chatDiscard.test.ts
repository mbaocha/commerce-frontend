import { expect, it, vi } from 'vitest';

import { matchesControl, recoveryPage, visitorControl } from './chatAdmission';

vi.mock('@clerk/nextjs/server', () => ({}));
vi.mock('@/libs/DB', () => ({ connection: {} }));

it('binds a final empty recovery page to the preceding 50 messages', () => {
  const discard = { seen: 50, marker: 'a'.repeat(64) };
  const page = { revision: 1, read: 0, unread: true, control: 'ai', messages: Array.from({ length: 50 }, (_, i) => ({ ordinal: i + 1, kind: 'ai', body: 'Test' })) };

  expect(recoveryPage(0).parse(page)).toEqual(page);
  expect(recoveryPage(0).safeParse({ ...page, discard }).success).toBe(false);

  const last = { ...page, discard, messages: [] };

  expect(recoveryPage(50).parse(last)).toEqual(last);
  expect(recoveryPage(50).parse({ ...last, revision: 3 }).revision).toBe(3);
  expect(recoveryPage(49).safeParse(last).success).toBe(false);

  for (const change of [{ messages: [{ ordinal: 51, kind: 'visitor', body: 'Newer' }] }, { revision: 2 }, { control: 'waiting' }]) {
    expect(recoveryPage(50).safeParse({ ...last, ...change }).success).toBe(false);
  }
});

it('keeps control receipts distinct and requires deliberate withdrawal', () => {
  const command = { action: 'discard', seen: 4, marker: 'b'.repeat(64), retry: 'cfc204cd-eaaa-4c63-81cc-d135d18491ca', revision: 1, confirmed: true };

  expect(visitorControl.parse(command)).toEqual(command);
  expect(visitorControl.parse({ ...command, revision: 4 }).revision).toBe(4);

  for (const change of [{ confirmed: false }, { actor: 'other' }, { marker: 'x' }, { revision: 2 }]) {
    expect(visitorControl.safeParse({ ...command, ...change }).success).toBe(false);
  }
  for (const action of ['takeover', 'return', 'message', 'discard'] as const) {
    for (const ordinal of [5, 6]) {
      for (const revision of [1, 2]) {
        expect(matchesControl(action, 4, 1, { ordinal, revision })).toBe(
          ordinal === (action === 'discard' ? 6 : 5) && revision === (['takeover', 'return'].includes(action) ? 2 : 1),
        );
      }
    }
  }
});
