import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';

// ADR-012 6F-1: turns one WhatsApp voice note (mono Ogg/Opus) into the accepted voice-v1 WAV.
// Called by the WhatsApp worker (whatsappTurn). The worker image pins the opus-tools package;
// without opusdec or prlimit every note is refused. opusdec skips a damaged packet or page and
// still exits zero, so a note damaged in places decodes to shortened audio.

export type VoiceRefusal = 'unavailable' | 'too_long' | 'unclear';
export type DecodedVoice = { ok: true; wav: Buffer } | { ok: false; reason: VoiceRefusal };
export type DecoderTools = { opusdec: string; prlimit: string; timeout: number };

export const DECODER_TOOLS: DecoderTools = { opusdec: '/usr/bin/opusdec', prlimit: '/usr/bin/prlimit', timeout: 10_000 };
export const MAX_VOICE_FILE = 1024 * 1024;

// The voice-v1 envelope and signal rules of Core's adapters/speech.py (duration_ms, CUSTOMER_BYTES).
const RATE = 16000;
const HEADER = 44;
const MAX_WAV = 1_920_044;
const MIN_PCM = RATE; // 0.5 s of 16-bit samples
const MAX_PCM = MAX_WAV - HEADER; // 60 s
const EDGE_SAMPLES = 320; // 20 ms
const EDGE_PEAK = 1024;
const ACTIVE_PEAK = 512;
const ACTIVE_SAMPLES = 800;

// CPU seconds and address space; no file writes, no child processes, few descriptors, no core dump.
const RLIMITS = ['--cpu=5', `--as=${256 * 1024 * 1024}`, '--fsize=0', '--nofile=16', '--nproc=0', '--core=0'];

const refused = (reason: VoiceRefusal): DecodedVoice => ({ ok: false, reason });

// Exactly one logical stream of complete pages, opening with a one-channel OpusHead.
// A truncated file, or a second (chained or multiplexed) stream, is refused.
export function isMonoOggOpus(input: Buffer): boolean {
  if (!input.length || input.length > MAX_VOICE_FILE) {
    return false;
  }
  let offset = 0;
  while (offset < input.length) {
    if (offset + 27 > input.length || input.toString('latin1', offset, offset + 4) !== 'OggS' || input[offset + 4] !== 0) {
      return false;
    }
    const data = offset + 27 + input[offset + 26]!;
    if (data > input.length) {
      return false;
    }
    let end = data;
    for (let i = offset + 27; i < data; i++) {
      end += input[i]!;
    }
    if (end > input.length || Boolean(input[offset + 5]! & 0x02) !== (offset === 0)) {
      return false;
    }
    if (offset === 0 && (end - data < 19 || input.toString('latin1', data, data + 8) !== 'OpusHead' || input[data + 9] !== 1)) {
      return false;
    }
    offset = end;
  }
  return true;
}

function loud(pcm: Buffer, from: number) {
  for (let i = from; i < from + EDGE_SAMPLES * 2; i += 2) {
    if (Math.abs(pcm.readInt16LE(i)) > EDGE_PEAK) {
      return true;
    }
  }
  return false;
}

// Limits apply to the decoded audio. Zeros are then added only at an edge that fails Core's quiet
// check; no sample is trimmed or altered. The caller owns, and zeroes, the returned WAV.
export function voiceWav(pcm: Buffer): DecodedVoice {
  if (pcm.length > MAX_PCM) {
    return refused('too_long');
  }
  if (pcm.length % 2 || pcm.length < MIN_PCM) {
    return refused('unclear');
  }
  let active = 0;
  for (let i = 0; i < pcm.length && active < ACTIVE_SAMPLES; i += 2) {
    if (Math.abs(pcm.readInt16LE(i)) > ACTIVE_PEAK) {
      active++;
    }
  }
  if (active < ACTIVE_SAMPLES) {
    return refused('unclear');
  }
  const head = loud(pcm, 0) ? EDGE_SAMPLES * 2 : 0;
  const tail = loud(pcm, pcm.length - EDGE_SAMPLES * 2) ? EDGE_SAMPLES * 2 : 0;
  const size = head + pcm.length + tail;
  if (size > MAX_PCM) {
    return refused('too_long');
  }
  const wav = Buffer.alloc(HEADER + size);
  wav.write('RIFF', 0, 'latin1');
  wav.writeUInt32LE(HEADER + size - 8, 4);
  wav.write('WAVEfmt ', 8, 'latin1');
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); // PCM
  wav.writeUInt16LE(1, 22); // mono
  wav.writeUInt32LE(RATE, 24);
  wav.writeUInt32LE(RATE * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36, 'latin1');
  wav.writeUInt32LE(size, 40);
  pcm.copy(wav, HEADER + head);
  return { ok: true, wav };
}

// No shell, empty environment, input only on stdin, output only on stdout, no temporary files.
// The child runs as the worker's own user: these are resource limits, not isolation from it.
function decode(input: Buffer, tools: DecoderTools): Promise<DecodedVoice> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let failure: VoiceRefusal | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const child = spawn(
      tools.prlimit,
      [...RLIMITS, '--', tools.opusdec, '--quiet', '--no-dither', '--rate', String(RATE), '-', '-'],
      { cwd: '/', env: {} as NodeJS.ProcessEnv, stdio: ['pipe', 'pipe', 'ignore'] },
    );
    const stop = (reason: VoiceRefusal) => {
      failure ??= reason;
      child.kill('SIGKILL');
    };
    child.on('error', () => {
      failure ??= 'unavailable';
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      child.stdin.destroy();
      let result: DecodedVoice;
      if (failure || code !== 0) {
        result = refused(failure ?? 'unclear');
      } else {
        const pcm = Buffer.concat(chunks);
        result = voiceWav(pcm);
        pcm.fill(0);
      }
      chunks.forEach(chunk => chunk.fill(0));
      resolve(result);
    });
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      chunks.push(chunk);
      if (size > MAX_PCM) {
        stop('too_long');
      }
    });
    child.stdout.on('error', () => stop('unclear'));
    // The decoder may exit before reading all of its input.
    child.stdin.on('error', () => {});
    timer = setTimeout(stop, tools.timeout, 'unclear');
    child.stdin.end(input);
  });
}

// Takes ownership of `input`: it is zeroed before this returns, whatever the outcome.
export async function decodeVoice(input: Buffer, tools: DecoderTools = DECODER_TOOLS): Promise<DecodedVoice> {
  try {
    try {
      await Promise.all([access(tools.opusdec, constants.X_OK), access(tools.prlimit, constants.X_OK)]);
    } catch {
      return refused('unavailable');
    }
    if (!isMonoOggOpus(input)) {
      return refused('unclear');
    }
    return await decode(input, tools);
  } catch {
    // spawn itself can throw.
    return refused('unavailable');
  } finally {
    input.fill(0);
  }
}
