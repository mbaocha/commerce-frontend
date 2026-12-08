import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const UPLOADS_DIR = path.join(process.cwd(), 'uploads', 'knowledge');

export async function storeFile(orgId: number, filename: string, buffer: Buffer): Promise<string> {
  const dir = path.join(UPLOADS_DIR, String(orgId));
  await fs.mkdir(dir, { recursive: true });
  const safeName = `${randomUUID()}-${filename.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
  const filePath = path.join(dir, safeName);
  await fs.writeFile(filePath, buffer);
  return filePath;
}

export async function deleteFile(filePath: string): Promise<void> {
  try {
    await fs.unlink(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export async function readFile(filePath: string): Promise<Buffer> {
  return fs.readFile(filePath);
}
