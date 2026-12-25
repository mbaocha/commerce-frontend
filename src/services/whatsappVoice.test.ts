import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import { inboundContent } from './whatsappIngress';

const audio = (changes: Record<string, unknown> = {}) => ({
  type: 'audio',
  audio: { id: '123', mime_type: 'audio/ogg; codecs=opus', sha256: createHash('sha256').update(Buffer.from('x')).digest('base64'), ...changes },
});

describe('inbound voice content', () => {
  it('keeps only the media id, digest and type, in either digest encoding', () => {
    const hex = createHash('sha256').update('x').digest('hex');

    expect(inboundContent(audio({ sha256: hex, voice: true }), false, true)).toEqual({ type: 'audio', id: '123', sha256: hex, mime: 'audio/ogg; codecs=opus' });
    expect(inboundContent(audio(), false, true)).toMatchObject({ type: 'audio' });
  });

  it.each([
    ['another codec', { mime_type: 'audio/mpeg' }],
    ['a path as id', { id: '../1' }],
    ['no digest', { sha256: undefined }],
    ['a short digest', { sha256: 'abcd' }],
  ])('refuses %s', (_, changes) => {
    expect(inboundContent(audio(changes), false, true)).toEqual({ type: 'unsupported' });
  });

  it('is off unless the flag is on', () => {
    vi.stubEnv('WHATSAPP_VOICE', '');

    expect(inboundContent(audio())).toEqual({ type: 'unsupported' });
  });
});
