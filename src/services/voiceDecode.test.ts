import { Buffer } from 'node:buffer';

import { describe, expect, it } from 'vitest';

import { isMonoOggOpus, MAX_VOICE_FILE, voiceWav } from './voiceDecode';
import { note, opusHead, page, tone } from './voiceDecode.fixtures';

// ADR-012 6F-1 (W-21): format and limit rules.

const SECOND = 16000;
const EDGE = 320;

// Core's adapters/speech.py duration_ms, restated to check what the module produces.
function coreAccepts(wav: Buffer) {
  const size = wav.length - 44;
  const samples = Array.from({ length: size / 2 }, (_, i) => Math.abs(wav.readInt16LE(44 + i * 2)));
  return wav.length >= 16044 && wav.length <= 1_920_044 && size % 2 === 0
    && wav.toString('latin1', 0, 4) === 'RIFF' && wav.readUInt32LE(4) === wav.length - 8
    && wav.toString('latin1', 8, 16) === 'WAVEfmt ' && wav.readUInt32LE(16) === 16
    && wav.readUInt16LE(20) === 1 && wav.readUInt16LE(22) === 1
    && wav.readUInt32LE(24) === SECOND && wav.readUInt32LE(28) === SECOND * 2
    && wav.readUInt16LE(32) === 2 && wav.readUInt16LE(34) === 16
    && wav.toString('latin1', 36, 40) === 'data' && wav.readUInt32LE(40) === size
    && Math.max(...samples.slice(0, EDGE), ...samples.slice(-EDGE)) <= 1024
    && samples.filter(value => value > 512).length >= 800;
}

function padded(pcm: Buffer, head: number, tail: number) {
  const result = voiceWav(pcm);
  if (!result.ok) {
    throw new Error(result.reason);
  }

  expect(coreAccepts(result.wav)).toBe(true);
  expect(result.wav.length).toBe(44 + head + pcm.length + tail);
  expect(result.wav.subarray(44, 44 + head).every(byte => byte === 0)).toBe(true);
  expect(result.wav.subarray(44 + head, 44 + head + pcm.length).equals(pcm)).toBe(true);
  expect(result.wav.subarray(44 + head + pcm.length).every(byte => byte === 0)).toBe(true);
}

describe('voiceWav', () => {
  it('pads only an edge that fails the quiet check and alters no sample', () => {
    padded(tone(SECOND, 8000, EDGE, EDGE), 0, 0);
    padded(tone(SECOND, 8000, 0, EDGE), 640, 0);
    padded(tone(SECOND, 8000, EDGE, 0), 0, 640);
    padded(tone(SECOND), 640, 640);
    // 1024 is quiet, 1025 is not.
    padded(tone(SECOND, 1024), 0, 0);
    padded(tone(SECOND, 1025), 640, 640);
  });

  it('measures the limits before padding', () => {
    expect(voiceWav(tone(SECOND / 2 - 1))).toEqual({ ok: false, reason: 'unclear' });

    padded(tone(SECOND / 2), 640, 640);
    padded(tone(60 * SECOND, 8000, EDGE, EDGE), 0, 0);

    expect(voiceWav(tone(60 * SECOND + 1, 8000, EDGE, EDGE))).toEqual({ ok: false, reason: 'too_long' });
  });

  it('refuses a loud-edged note that no longer fits after padding', () => {
    expect(voiceWav(tone(60 * SECOND))).toEqual({ ok: false, reason: 'too_long' });

    padded(tone(60 * SECOND - 2 * EDGE), 640, 640);
    padded(tone(60 * SECOND - EDGE, 8000, EDGE, 0), 0, 640);

    expect(voiceWav(tone(60 * SECOND - 2 * EDGE + 1))).toEqual({ ok: false, reason: 'too_long' });
    expect(voiceWav(tone(60 * SECOND - EDGE + 1, 8000, EDGE, 0))).toEqual({ ok: false, reason: 'too_long' });
  });

  it('refuses silence and half a sample', () => {
    expect(voiceWav(Buffer.alloc(SECOND * 2))).toEqual({ ok: false, reason: 'unclear' });
    expect(voiceWav(tone(SECOND, 512))).toEqual({ ok: false, reason: 'unclear' });
    expect(voiceWav(tone(SECOND, 8000, SECOND - 799, 0))).toEqual({ ok: false, reason: 'unclear' });
    expect(voiceWav(tone(SECOND, 8000, SECOND - 800, 0)).ok).toBe(true);
    expect(voiceWav(Buffer.alloc(SECOND + 1))).toEqual({ ok: false, reason: 'unclear' });
  });
});

describe('isMonoOggOpus', () => {
  it('accepts one mono stream', () => {
    expect(isMonoOggOpus(note())).toBe(true);
  });

  it.each([
    ['empty', Buffer.alloc(0)],
    ['random bytes', Buffer.from(Array.from({ length: 4000 }, (_, i) => (i * 131 + 17) % 256))],
    ['stereo', note(2)],
    ['not Opus', page(Buffer.concat([Buffer.from('\x01vorbis'), Buffer.alloc(30)]), 0x02)],
    ['short OpusHead', page(opusHead().subarray(0, 18), 0x02)],
    ['no beginning-of-stream flag', page(opusHead())],
    ['truncated page body', note().subarray(0, -1)],
    ['truncated page header', Buffer.concat([note(), Buffer.from('OggS')])],
    ['trailing bytes', Buffer.concat([note(), Buffer.alloc(40)])],
    ['chained stereo stream', Buffer.concat([note(), note(2)])],
    ['oversize', Buffer.concat([note(), ...Array.from({ length: 17 }, () => page(Buffer.alloc(65000)))])],
  ])('refuses %s', (_name, input) => {
    expect(isMonoOggOpus(input)).toBe(false);
  });

  it('has an oversize case that is actually over the limit', () => {
    expect(17 * 65000).toBeGreaterThan(MAX_VOICE_FILE);
  });
});
