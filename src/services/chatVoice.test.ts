import { expect, it } from 'vitest';

import { staffTranscript, voiceStatus } from './chatVoice';

it('limits voice metadata to staff and excludes private storage fields', () => {
  const voice = { expires: 1900000000, unavailable: false };

  expect(voiceStatus.parse(voice)).toEqual(voice);

  for (const change of [{ expires: 0 }, { expires: 1.4 }, { unavailable: 0 }, { key: 'private' }, { url: 'private' }]) {
    expect(voiceStatus.safeParse({ ...voice, ...change }).success).toBe(false);
  }

  expect(staffTranscript({ kind: 'staff', voice })).toBe(true);

  for (const kind of ['visitor', 'customer', 'system', 'ai']) {
    expect(staffTranscript({ kind, voice })).toBe(false);
    expect(staffTranscript({ kind })).toBe(true);
  }
});
