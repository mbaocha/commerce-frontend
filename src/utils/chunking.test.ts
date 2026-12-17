// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { chunkText } from './chunking';

describe('document question and answer content', () => {
  it('keeps short text and its question in both the stored text and vector input', () => {
    const chunks = chunkText('Where can I park?\nBehind the clinic.\n\nIs there a lift?\nYes.', 'guide.txt');

    expect(chunks.map(chunk => chunk.content)).toEqual([
      'Where can I park?\nBehind the clinic.',
      'Is there a lift?\nYes.',
    ]);

    for (const chunk of chunks) {
      expect(chunk.embedText).toContain(chunk.content);
    }

    expect(chunkText('Parking behind the clinic.')).toHaveLength(1);
  });

  it('keeps a question heading on every chunk of a long answer', () => {
    const chunks = chunkText(`## What should I bring?\n${'Bring the form to reception. '.repeat(50)}`);

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every(chunk => chunk.content.startsWith('What should I bring?\n'))).toBe(true);
  });
});
