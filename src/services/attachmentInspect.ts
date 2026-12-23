import { Buffer } from 'node:buffer';
import { execFile } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';

import { z } from 'zod';

// ADR-012 5C.1: runs scripts/attachment-inspect.mjs on one file under time, memory and count bounds.

export type FileType = 'pdf' | 'png' | 'jpeg';
export type RejectCode = 'type' | 'size' | 'pixels' | 'pages' | 'text' | 'encrypted' | 'active' | 'malformed' | 'quota' | 'unsupported' | 'removed';

export const MAX_FILE = 5_242_880;
export const INSPECT_LIMITS = { timeout: 10_000, memory: 512 * 1024 * 1024 };

const result = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(false), code: z.enum(['type', 'size', 'pixels', 'pages', 'text', 'encrypted', 'active', 'malformed', 'unsupported']) }),
  z.object({ ok: z.literal(true), type: z.enum(['pdf', 'png', 'jpeg']), pages: z.number().int().min(1).max(10), chars: z.number().int().min(0).max(60000), text: z.array(z.string()).optional(), data: z.string().optional() }),
]);

export type Inspected = { type: FileType; pages: number; chars: number; data: Buffer; text?: string[] };

const signatures: Record<FileType, Buffer> = {
  pdf: Buffer.from('%PDF-'),
  png: Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
  jpeg: Buffer.from([0xFF, 0xD8, 0xFF]),
};

let running = 0;

export class InspectionBusy extends Error {}

function run(type: FileType, bytes: Buffer, limits: typeof INSPECT_LIMITS) {
  const script = path.join(process.cwd(), 'scripts', 'attachment-inspect.mjs');
  const modules = path.join(process.cwd(), 'node_modules');
  // The PDF reader also runs without writes, child processes, workers or addons. Images need the addon.
  const permission = type === 'pdf'
    // Node checks real paths, so a linked install must be named where it really is.
    ? ['--experimental-permission', ...[...new Set([modules, realpathSync(modules)])].map(folder => `--allow-fs-read=${folder}`), `--allow-fs-read=${script}`]
    : [];
  return new Promise<string>((resolve, reject) => {
    let watch: ReturnType<typeof setInterval> | undefined;
    const child = execFile(process.execPath, ['--max-old-space-size=256', ...permission, script, type], {
      env: { PATH: process.env.PATH, NODE_ENV: process.env.NODE_ENV },
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      timeout: limits.timeout,
      killSignal: 'SIGKILL',
    }, (error, stdout) => {
      clearInterval(watch);
      if (error) {
        reject(error);
      } else {
        resolve(stdout);
      }
    });
    // Heap flags do not bound native memory, so resident size is sampled (Linux).
    watch = setInterval(() => {
      try {
        if (Number(readFileSync(`/proc/${child.pid}/statm`, 'utf8').split(' ')[1]) * 4096 > limits.memory) {
          child.kill('SIGKILL');
        }
      } catch {
        // The child has exited.
      }
    }, 100);
    child.stdin?.on('error', () => {});
    child.stdin?.end(bytes);
  });
}

// A rejected file is an answer; only a full queue throws.
export async function inspectAttachment(type: FileType, bytes: Buffer, limits = INSPECT_LIMITS): Promise<Inspected | { rejected: RejectCode }> {
  if (!bytes.length || bytes.length > MAX_FILE) {
    return { rejected: 'size' };
  }
  if (!bytes.subarray(0, signatures[type].length).equals(signatures[type])) {
    return { rejected: 'type' };
  }
  if (running >= 2) {
    throw new InspectionBusy();
  }
  running++;
  try {
    const parsed = result.parse(JSON.parse(await run(type, bytes, limits)));
    if (!parsed.ok) {
      return { rejected: parsed.code };
    }
    const { pages, chars, text } = parsed;
    return { type: parsed.type, pages, chars, text, data: parsed.data === undefined ? bytes : Buffer.from(parsed.data, 'base64') };
  } catch {
    // Crash, timeout, memory kill or unreadable output.
    return { rejected: 'malformed' };
  } finally {
    running--;
  }
}
