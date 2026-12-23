import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { recoveryPage } from './chatAdmission';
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

describe('ADR-012 5B voice history marker', () => {
  // The same bytes and digest as Core's copy of this fixture.
  const bytes = readFileSync('tests/contracts/multimodal/history-page.json');
  const fixture = JSON.parse(bytes.toString());

  it('parses the shared page with voice rows and a pending recording', () => {
    expect(createHash('sha256').update(bytes).digest('hex')).toBe('edd51c9c36b27e229858c1b0f0bc366a7ae1c09bcbb0fac6d17e8b272425f0af');
    expect(recoveryPage(0).parse(fixture)).toEqual(fixture);
  });

  it('leaves rows without the marker unchanged and accepts no other value', () => {
    expect(historyPage.parse(full).messages[0]).not.toHaveProperty('modality');

    for (const modality of ['text', 'choice', null]) {
      expect(historyPage.safeParse({ ...full, messages: [{ ...message, modality }] }).success).toBe(false);
    }
  });
});
