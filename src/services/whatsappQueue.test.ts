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

  it('splits only above the limit, preferring paragraphs and keeping surrogate pairs', () => {
    expect(splitText('short')).toEqual(['short']);
    expect(splitText('aaa\n\nbbb', 5)).toEqual(['aaa', 'bbb']);
    expect(splitText('abcdefg', 3)).toEqual(['abc', 'def', 'g']);
    expect(splitText('ab😀cd', 3)).toEqual(['ab', '😀c', 'd']);
    expect(splitText('   ')).toEqual([]);
  });
});
