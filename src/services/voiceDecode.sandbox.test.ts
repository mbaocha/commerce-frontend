import { Buffer } from 'node:buffer';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { DECODER_TOOLS, decodeVoice } from './voiceDecode';
import { note, page } from './voiceDecode.fixtures';

// ADR-012 6F-1 (W-21): the real module and the real prlimit. Stub programs stand in for opusdec
// except in the last block, which needs the opus-tools package and is skipped without it.

const folder = mkdtempSync(path.join(tmpdir(), 'voice-decode-'));
const stubs: string[] = [];

function stub(body: string, timeout = DECODER_TOOLS.timeout) {
  const file = path.join(folder, `stub-${stubs.length}`);
  writeFileSync(file, `#!/usr/bin/python3 -IS\nimport os, sys\n${body}\n`);
  chmodSync(file, 0o755);
  stubs.push(file);
  return { ...DECODER_TOOLS, opusdec: file, timeout };
}

afterAll(() => {
  stubs.forEach(file => unlinkSync(file));
  rmdirSync(folder);
});

// One second of loud samples, as the decoder would write them.
const SPEAK = 'sys.stdout.buffer.write(bytes([0, 32]) * 16000)';
const unclear = { ok: false, reason: 'unclear' };

describe.runIf(existsSync(DECODER_TOOLS.prlimit))('decodeVoice with stub decoders', () => {
  it('returns the WAV and zeroes the input', async () => {
    const input = note();
    const result = await decodeVoice(input, stub(`sys.stdin.buffer.read()\n${SPEAK}`));

    expect(result.ok && result.wav.length).toBe(44 + 640 + 32000 + 640);
    expect(input.every(byte => byte === 0)).toBe(true);
  });

  it('runs without a shell, environment or files and under the limits', async () => {
    const tools = stub(`
import hashlib, json, resource
def refused(action):
    try:
        action()
        return False
    except OSError:
        return True
def write():
    with open(${JSON.stringify(path.join(folder, 'written'))}, 'w') as target:
        target.write('x')
report = {
    'argv': sys.argv[1:],
    'env': open('/proc/self/environ', 'rb').read().decode(),
    'cwd': os.getcwd(),
    'input': hashlib.sha256(sys.stdin.buffer.read()).hexdigest(),
    'limits': {name: resource.getrlimit(getattr(resource, 'RLIMIT_' + name)) for name in ['CPU', 'AS', 'FSIZE', 'NOFILE', 'NPROC', 'CORE']},
    'write_refused': refused(write),
    'fork_refused': refused(lambda: os.fork() or os._exit(0)),
}
sys.stdout.buffer.write(json.dumps(report).encode().ljust(32000))`);
    const input = note();
    const digest = createHash('sha256').update(input).digest('hex');
    const result = await decodeVoice(input, tools);
    // The test creates this file empty when only the write is refused.
    const written = path.join(folder, 'written');
    if (existsSync(written)) {
      stubs.push(written);
    }
    if (!result.ok) {
      throw new Error(result.reason);
    }
    // Text reads as loud samples, so both edges were padded.
    const report = JSON.parse(result.wav.toString('utf8', 44 + 640, 44 + 640 + 32000));
    const both = (value: number) => [value, value];

    expect(report).toEqual({
      argv: ['--quiet', '--no-dither', '--rate', '16000', '-', '-'],
      env: '',
      cwd: '/',
      input: digest,
      limits: { CPU: both(5), AS: both(256 * 1024 * 1024), FSIZE: both(0), NOFILE: both(16), NPROC: both(0), CORE: both(0) },
      write_refused: true,
      // Linux does not apply the process limit to root.
      fork_refused: process.getuid?.() !== 0,
    });
  });

  it('kills a decompression overrun at the duration limit', async () => {
    const tools = stub('while True:\n    sys.stdout.buffer.write(bytes([0, 32]) * 32768)');
    const started = Date.now();

    expect(await decodeVoice(note(), tools)).toEqual({ ok: false, reason: 'too_long' });
    expect(Date.now() - started).toBeLessThan(tools.timeout);
  });

  it('accepts exactly the duration limit of output and no sample more', async () => {
    const quiet = (samples: number) => stub(`sys.stdout.buffer.write(bytes(640) + bytes([0, 32]) * ${samples - 640} + bytes(640))`);
    const exact = await decodeVoice(note(), quiet(960000));

    expect(exact.ok && exact.wav.length).toBe(1_920_044);
    expect(await decodeVoice(note(), quiet(960001))).toEqual({ ok: false, reason: 'too_long' });
  });

  it('kills a decoder that outlasts the wall clock, even after it has written audio', async () => {
    const tools = stub(`import time\n${SPEAK}\nsys.stdout.flush()\ntime.sleep(30)`, 500);
    const started = Date.now();

    expect(await decodeVoice(note(), tools)).toEqual(unclear);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('stops a decoder at the CPU limit', async () => {
    const started = Date.now();

    expect(await decodeVoice(note(), stub('while True:\n    pass', 30_000))).toEqual(unclear);
    expect(Date.now() - started).toBeLessThan(20_000);
  }, 40_000);

  it('refuses a decoder that exceeds the address space limit', async () => {
    expect(await decodeVoice(note(), stub(`held = bytearray(512 * 1024 * 1024)\n${SPEAK}`))).toEqual(unclear);
  });

  it('discards audio from a decoder that fails or crashes', async () => {
    expect(await decodeVoice(note(), stub(`${SPEAK}\nsys.exit(1)`))).toEqual(unclear);
    expect(await decodeVoice(note(), stub(`import signal\n${SPEAK}\nsys.stdout.flush()\nos.kill(os.getpid(), signal.SIGSEGV)`))).toEqual(unclear);
  });

  it('tolerates a decoder that exits without reading its input', async () => {
    // Far more than a pipe buffer holds.
    const input = Buffer.concat([note(), ...Array.from({ length: 14 }, () => page(Buffer.alloc(65000)))]);

    expect(input.length).toBeGreaterThan(900_000);
    expect((await decodeVoice(input, stub(SPEAK))).ok).toBe(true);
  });

  it('never starts the decoder for input that is not a mono Opus note', async () => {
    for (const input of [note(2), Buffer.alloc(100, 7), note().subarray(0, 40)]) {
      expect(await decodeVoice(Buffer.from(input), stub(SPEAK))).toEqual(unclear);
    }
  });

  it('refuses voice when either program is missing or not executable', async () => {
    const tools = stub(SPEAK);
    const missing = path.join(folder, 'missing');
    const plain = path.join(folder, 'plain');
    writeFileSync(plain, '');
    stubs.push(plain);

    for (const changed of [{ opusdec: missing }, { prlimit: missing }, { opusdec: plain }]) {
      const input = note();

      expect(await decodeVoice(input, { ...tools, ...changed })).toEqual({ ok: false, reason: 'unavailable' });
      expect(input.every(byte => byte === 0)).toBe(true);
    }
  });
});

const OPUSENC = '/usr/bin/opusenc';

// A 440 Hz tone. The fixtures' alternating samples are at 8 kHz, which Opus filters out.
function speech(samples: number, quiet = 0) {
  const pcm = Buffer.alloc(samples * 2);
  for (let i = quiet; i < samples - quiet; i++) {
    pcm.writeInt16LE(Math.round(8000 * Math.sin(2 * Math.PI * 440 * i / 16000)), i * 2);
  }
  return pcm;
}

// The Ogg page checksum, taken with the checksum field zeroed.
function checksum(data: Buffer) {
  let crc = 0;
  for (const byte of data) {
    crc ^= byte << 24;
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 0x80000000 ? (crc << 1) ^ 0x04C11DB7 : crc << 1;
    }
  }
  return crc >>> 0;
}

// Makes the chosen packets of the first audio page onwards invalid Opus (a count-coded packet with
// no frames) and recomputes each page checksum, so only the Opus data is bad. Pages 0 and 1 are the
// headers; libopusenc does not split a packet of this size across pages.
function corrupt(ogg: Buffer, chosen: (packet: number) => boolean) {
  const copy = Buffer.from(ogg);
  let packet = 0;
  for (let offset = 0, index = 0; offset < copy.length; index++) {
    const data = offset + 27 + copy[offset + 26]!;
    let end = data;
    let start = true;
    for (let i = offset + 27; i < data; i++) {
      if (index >= 2 && start && chosen(packet++)) {
        copy[end] = copy[end]! | 0x03;
        copy[end + 1] = 0;
      }
      start = copy[i]! < 255;
      end += copy[i]!;
    }
    copy.writeUInt32LE(0, offset + 22);
    copy.writeUInt32LE(checksum(copy.subarray(offset, end)), offset + 22);
    offset = end;
  }
  return copy;
}

describe.runIf([DECODER_TOOLS.opusdec, DECODER_TOOLS.prlimit, OPUSENC].every(file => existsSync(file)))('decodeVoice with opusdec', () => {
  const encode = (pcm: Buffer, channels = 1) => execFileSync(OPUSENC, ['--quiet', '--raw', '--raw-rate', '16000', '--raw-chan', String(channels), '-', '-'], { input: pcm, maxBuffer: 4 * 1024 * 1024 });
  const exitCode = (input: Buffer) => spawnSync(DECODER_TOOLS.opusdec, ['--quiet', '--rate', '16000', '-', '-'], { input }).status;

  it('decodes a note to the same number of 16 kHz samples', async () => {
    const result = await decodeVoice(encode(speech(48000, 3200)));
    if (!result.ok) {
      throw new Error(result.reason);
    }

    expect(result.wav.length).toBe(44 + 96000);
    expect(result.wav.toString('latin1', 44, 48)).not.toBe('RIFF');
  });

  it('refuses silence, stereo, truncation and over-long audio', async () => {
    const good = encode(speech(48000));

    expect(await decodeVoice(encode(Buffer.alloc(96000)))).toEqual(unclear);
    expect(await decodeVoice(encode(speech(48000), 2))).toEqual(unclear);
    expect(await decodeVoice(Buffer.from(good.subarray(0, -10)))).toEqual(unclear);
    expect(await decodeVoice(encode(speech(61 * 16000)))).toEqual({ ok: false, reason: 'too_long' });
  });

  it('exits non-zero, and is refused, when no audio packet in valid Ogg pages can be decoded', async () => {
    const bad = corrupt(encode(speech(48000)), () => true);

    expect(exitCode(bad)).toBeGreaterThan(0);
    expect(await decodeVoice(bad)).toEqual(unclear);
  });

  // A known gap, recorded so that a change in the decoder's behaviour is noticed.
  it('skips one corrupt packet in a valid Ogg page, exits zero and returns shortened audio', async () => {
    // Quiet edges, so nothing is padded and the length is the decoder's own.
    const good = encode(speech(48000, 3200));
    const bad = corrupt(good, index => index === 60);

    expect(exitCode(good)).toBe(0);
    expect(exitCode(bad)).toBe(0);

    const result = await decodeVoice(bad);
    if (!result.ok) {
      throw new Error(result.reason);
    }
    const samples = (result.wav.length - 44) / 2;

    expect(samples).toBeLessThan(48000);
    expect(samples).toBeGreaterThan(47000);
  });
});
