import { describe, expect, it, vi } from 'vitest';

import { inboundContent, LIMITS } from './whatsappIngress';
import { splitText } from './whatsappQueue';

vi.mock('@/libs/DB', () => ({ connection: {} }));

describe('whatsApp pure functions', () => {
  it('stores only bounded, non-empty text', () => {
    expect(inboundContent({ type: 'text', text: { body: 'hi' } })).toEqual({ type: 'text', text: 'hi' });

    for (const message of [{ type: 'image' }, { type: 'text', text: { body: '' } }, { type: 'text', text: { body: 'a\0b' } }, { type: 'text', text: { body: 'x'.repeat(LIMITS.text + 1) } }]) {
      expect(inboundContent(message)).toEqual({ type: 'unsupported' });
    }
  });

  it.each([
    ['a late blank line', 'aaaaaa\n\nbb\ncc dd', 12, ['aaaaaa', 'bb\ncc dd']],
    ['a late newline over an early blank line', 'a\n\nbbbbbbb\nccc ddd', 14, ['a\n\nbbbbbbb', 'ccc ddd']],
    ['a late space over an early newline', 'ab:\ncccc dddd eeee', 14, ['ab:\ncccc dddd', 'eeee']],
    ['an early separator rather than cutting a word', 'ab cccccccccc', 10, ['ab', 'cccccccccc']],
    ['a leading separator rather than cutting a word', ' cccccccccc', 10, ['cccccccccc']],
    ['a hard cut only for a token over the limit', 'ab cccccccccccc', 10, ['ab', 'cccccccccc', 'cc']],
  ])('splits at %s', (_, text, limit, parts) => {
    expect(splitText(text, limit)).toEqual(parts);
  });

  it('cuts no word or link that fits, loses no text and keeps surrogate pairs', () => {
    const link = 'https://example.com/booking-terms/cancellation-policy';
    const texts = [
      `${'word '.repeat(815)}See ${link} for the terms.`,
      `Here are the terms:\n\n${Array.from({ length: 200 }, (_, i) => `${i + 1}. A numbered term that the customer must read`).join('\n')}`,
      `Intro:\n${'😀 word '.repeat(900)}${link}\n\n${'x'.repeat(9000)} ${'😀'.repeat(3000)} end`,
    ];
    for (const text of texts) {
      const parts = splitText(text);
      const squeeze = (value: string) => value.replace(/\s+/g, '');
      const tokens = (value: string) => value.split(/\s+/).filter(token => token && token.length <= 4096);

      expect(squeeze(parts.join(''))).toBe(squeeze(text));
      expect(parts.every(part => part.length <= 4096 && !/\p{Surrogate}/u.test(part))).toBe(true);

      const received = new Set(parts.flatMap(tokens));

      expect(tokens(text).filter(token => !received.has(token))).toEqual([]);
    }
  });

  it('splits only above the limit, preferring paragraphs and keeping surrogate pairs', () => {
    expect(splitText('short')).toEqual(['short']);
    expect(splitText('aaa\n\nbbb', 5)).toEqual(['aaa', 'bbb']);
    expect(splitText('abcdefg', 3)).toEqual(['abc', 'def', 'g']);
    expect(splitText('ab😀cd', 3)).toEqual(['ab', '😀c', 'd']);
    expect(splitText('   ')).toEqual([]);
  });
});
