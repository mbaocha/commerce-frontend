import { describe, expect, it } from 'vitest';

import { emptyPage, historyPage, page } from './chatPage';

// ADR-011 Phase 2 D1: the history read schema accepts Core's exact empty page and nothing looser.
const message = { ordinal: 1, kind: 'visitor', body: 'hello' };
const full = { revision: 1, read: 0, unread: false, messages: [message] };
const empty = { revision: null, read: 0, unread: false, messages: [] };

describe('historyPage', () => {
  it('accepts the exact empty page and a non-empty page', () => {
    expect(historyPage.parse(empty)).toEqual(empty);
    expect(historyPage.parse(full)).toEqual(full);
    expect(emptyPage.parse(empty)).toEqual(empty);
  });

  it.each([
    ['revision null with messages', { ...empty, messages: [message] }],
    ['null revision with a read position', { ...empty, read: 1 }],
    ['null revision, unread', { ...empty, unread: true }],
    ['extra keys on the empty page', { ...empty, extra: 1 }],
    ['extra keys on a page', { ...full, extra: 1 }],
    ['revision zero', { ...full, revision: 0 }],
    ['missing revision', { read: 0, unread: false, messages: [] }],
  ])('rejects %s', (_name, value) => {
    expect(historyPage.safeParse(value).success).toBe(false);
  });

  it('keeps the non-empty page schema strict about null revisions', () => {
    expect(page.safeParse(empty).success).toBe(false);
  });
});
