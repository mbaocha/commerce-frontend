import { Buffer } from 'node:buffer';
import { execFile } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';

import { z } from 'zod';

// ADR-012 5C.1: runs scripts/attachment-inspect.mjs on one file under time, memory and count bounds.

export type FileType = 'pdf' | 'png' | 'jpeg';
export type RejectCode = 'type' | 'size' | 'pixels' | 'pages' | 'text' | 'encrypted' | 'active' | 'malformed' | 'quota' | 'unsupported' | 'removed' | 'font';

export const MAX_FILE = 5_242_880;
export const INSPECT_LIMITS = { timeout: 10_000, memory: 512 * 1024 * 1024 };

const result = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(false), code: z.enum(['type', 'size', 'pixels', 'pages', 'text', 'encrypted', 'active', 'malformed', 'unsupported']) }),
  z.object({ ok: z.literal(true), type: z.enum(['pdf', 'png', 'jpeg']), pages: z.number().int().min(1).max(10), chars: z.number().int().min(0).max(60000), text: z.array(z.string()).optional(), data: z.string().optional() }),
]);

// ADR-012 5C.4: whether staff can be shown the file. 'font': the font allow rule refused a page. 'no':
// anything else stopped the render, a rule error, time, memory and crash included.
export type Showable = 'yes' | 'font' | 'no';
export type Inspected = { type: FileType; pages: number; chars: number; data: Buffer; text?: string[]; showable: Showable };

const signatures: Record<FileType, Buffer> = {
  pdf: Buffer.from('%PDF-'),
  png: Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
  jpeg: Buffer.from([0xFF, 0xD8, 0xFF]),
};

// The copy sent to a model: never stored.
export const DERIVE_LIMITS = { ...INSPECT_LIMITS, sent: 5 * 1024 * 1024 };
// Page images: up to 16 MiB of them, about 21.4 MiB as base64.
export const RENDER_LIMITS = { ...INSPECT_LIMITS, timeout: 8_000 };
const OUTPUT = 16 * 1024 * 1024;
const RENDER_OUTPUT = 24 * 1024 * 1024;

let running = 0;

export class InspectionBusy extends Error {}

function run(type: FileType, bytes: Buffer, limits: typeof INSPECT_LIMITS, extra: string[] = []) {
  const script = path.join(process.cwd(), 'scripts', 'attachment-inspect.mjs');
  const modules = path.join(process.cwd(), 'node_modules');
  const render = extra[0]?.startsWith('render:') === true;
  // The PDF reader also runs without writes, child processes, workers or addons. Images need the addon.
  // Page rendering keeps the same restriction and adds the canvas addon, which the model does not confine.
  const permission = type === 'pdf'
    // Node checks real paths, so a linked install must be named where it really is.
    ? ['--experimental-permission', ...(render ? ['--allow-addons'] : []), ...[...new Set([modules, realpathSync(modules)])].map(folder => `--allow-fs-read=${folder}`), `--allow-fs-read=${script}`]
    : [];
  return new Promise<string>((resolve, reject) => {
    let watch: ReturnType<typeof setInterval> | undefined;
    const child = execFile(process.execPath, ['--max-old-space-size=256', ...permission, script, type, ...extra], {
      env: { PATH: process.env.PATH, NODE_ENV: process.env.NODE_ENV },
      encoding: 'utf8',
      maxBuffer: render ? RENDER_OUTPUT : OUTPUT,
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

const rendered = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(false), code: z.enum(['size', 'pages', 'malformed', 'font']) }),
  z.object({ ok: z.literal(true), pages: z.array(z.object({ page: z.number().int().min(1).max(10), data: z.string().min(1) })).min(1).max(10) }),
]);

// The staff render, run over all pages at intake with its images discarded: the same code, rule and bounds
// as a staff view. A separate run, inside the slot already held, so its failure cannot reject the upload.
async function showableAsStaffSee(bytes: Buffer, pages: number, limits: typeof INSPECT_LIMITS): Promise<Showable> {
  try {
    const numbers = Array.from({ length: pages }, (_, index) => index + 1);
    const parsed = rendered.parse(JSON.parse(await run('pdf', bytes, limits, [`render:${numbers.join(',')}`])));
    return parsed.ok ? 'yes' : parsed.code === 'font' ? 'font' : 'no';
  } catch {
    return 'no';
  }
}

// A rejected file is an answer; only a full queue throws.
export async function inspectAttachment(type: FileType, bytes: Buffer, limits = INSPECT_LIMITS, renderLimits = RENDER_LIMITS): Promise<Inspected | { rejected: RejectCode }> {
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
    // Stored images are re-encoded copies and are shown to staff as stored.
    const showable = parsed.type === 'pdf' ? await showableAsStaffSee(bytes, pages, renderLimits) : 'yes';
    return { type: parsed.type, pages, chars, text, showable, data: parsed.data === undefined ? bytes : Buffer.from(parsed.data, 'base64') };
  } catch {
    // Crash, timeout, memory kill or unreadable output.
    return { rejected: 'malformed' };
  } finally {
    running--;
  }
}

const derived = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(false), code: z.enum(['size', 'pixels', 'malformed']) }),
  z.object({ ok: z.literal(true), type: z.enum(['png', 'jpeg']), data: z.string().optional() }),
]);

// ADR-012 5C.2: the same child makes the copy a model may receive from a stored image. `data` is the input
// itself when it is already within bounds; `size` means it cannot be brought under `limits.sent`.
export async function deriveImage(type: 'png' | 'jpeg', bytes: Buffer, limits = DERIVE_LIMITS): Promise<{ type: 'png' | 'jpeg'; data: Buffer } | { rejected: RejectCode }> {
  if (running >= 2) {
    throw new InspectionBusy();
  }
  running++;
  try {
    const parsed = derived.parse(JSON.parse(await run(type, bytes, limits, [String(limits.sent)])));
    if (!parsed.ok) {
      return { rejected: parsed.code };
    }
    return { type: parsed.type, data: parsed.data === undefined ? bytes : Buffer.from(parsed.data, 'base64') };
  } catch {
    return { rejected: 'malformed' };
  } finally {
    running--;
  }
}

// ADR-012 5C.2: page images of a stored PDF, made in memory by the same child and the same two slots. All the
// pages asked for, or a rejection; nothing is stored. A failure leaves the file unread.
export async function renderPages(bytes: Buffer, pages: number[], limits = RENDER_LIMITS): Promise<{ pages: { page: number; data: string }[] } | { rejected: RejectCode }> {
  if (running >= 2) {
    throw new InspectionBusy();
  }
  running++;
  try {
    const parsed = rendered.parse(JSON.parse(await run('pdf', bytes, limits, [`render:${pages.join(',')}`])));
    return parsed.ok ? { pages: parsed.pages } : { rejected: parsed.code };
  } catch {
    // Crash, timeout, memory kill or unreadable output.
    return { rejected: 'malformed' };
  } finally {
    running--;
  }
}
