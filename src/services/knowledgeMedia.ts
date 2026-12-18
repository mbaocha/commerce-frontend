import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';

import { auth } from '@clerk/nextjs/server';
import { and, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';

import { db } from '@/libs/DB';
import { fail, ok } from '@/libs/http/responses';
import { knowledgeChunksSchema as chunks, knowledgeDocumentsSchema as docs, serviceImagesSchema as images } from '@/models/Schema';
import { canonicalId, knowledgeScope, validScope } from '@/services/knowledgeScope';
import { cleanImages, lockImagePublisher } from '@/services/serviceImages';
import { chunkText } from '@/utils/chunking';
import { embedBatch } from '@/utils/embeddings';
import { prepareImage } from '@/utils/storage';

export const videoReference = z.string().regex(/^https:\/\/(?:www\.youtube\.com\/watch\?v=[\w-]{11}|vimeo\.com\/[1-9]\d{0,15})$/);
const common = {
  title: z.string().trim().min(1).max(255),
  description: z.string().trim().min(1).max(4000),
  scope: knowledgeScope,
  previous: z.object({ id: canonicalId, revision: z.string().uuid() }).strict().optional(),
};
const metadata = z.discriminatedUnion('kind', [
  z.object({ ...common, kind: z.literal('image'), alt: z.string().trim().min(1).max(300) }).strict(),
  z.object({ ...common, kind: z.literal('video'), url: videoReference, transcript: z.string().trim().min(1).max(24000).optional() }).strict(),
]);
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function updateAsset(tx: Transaction, tenant: number, id: string, from: string, status: string, alt?: string) {
  const [asset] = await tx.update(images).set({ status, alt, updatedAt: new Date() }).where(and(
    eq(images.organizationId, tenant),
    eq(images.id, id),
    isNull(images.serviceId),
    eq(images.status, from),
  )).returning();
  if (!asset) {
    throw new Error('Unavailable knowledge image');
  }
  return asset;
}

export function retireKnowledgeImage(tx: Transaction, tenant: number, id: string) {
  return updateAsset(tx, tenant, id, 'current', 'retired');
}

export async function publishMedia(org: { id: number; businessCategoryId: string | null }, form: FormData) {
  for (const key of form.keys()) {
    if (!['operation', 'metadata', 'file'].includes(key) || form.getAll(key).length !== 1) {
      return fail('Invalid media request', 422);
    }
  }
  const parsed = metadata.safeParse(await Promise.resolve().then(() => JSON.parse(String(form.get('metadata')))).catch(() => null));
  const file = form.get('file');
  if (!parsed.success || typeof file === 'string'
    || (file && (parsed.data.kind !== 'image' || !file.size || file.size > 900000))
    || (!file && parsed.data.kind === 'image' && !parsed.data.previous)) {
    return fail('Invalid media', 422);
  }
  const input = parsed.data;
  const { previous, scope, kind } = input;
  const actor = await auth();
  const tenant = org.id;
  async function check(tx: Transaction) {
    await lockImagePublisher(tx, tenant, actor);
    if (!await validScope(org, scope.serviceIds, tx)) {
      throw new Error('Unavailable scope');
    }
    if (previous) {
      const [old] = await tx.select().from(docs).where(and(
        eq(docs.orgId, tenant),
        eq(docs.id, previous.id),
        eq(docs.fileType, kind),
        eq(docs.mediaRevision, previous.revision),
      )).for('update');
      if (!old) {
        throw new Error('Unavailable revision');
      }
      return old;
    }
    return null;
  }
  let pending: string | undefined;
  try {
    await db.transaction(check);
    if (file && input.kind === 'image') {
      const { asset, upload } = await prepareImage(tenant, file.type, Buffer.from(await file.arrayBuffer()));
      await db.insert(images).values({ ...asset, organizationId: tenant, alt: input.alt, status: 'pending' });
      pending = asset.id;
      await upload();
    }
    const transcript = input.kind === 'video' ? input.transcript ?? null : null;
    const parts = chunkText([input.title, input.description, transcript].filter(Boolean).join('\n\n'), input.title);
    const vectors = await embedBatch(parts.map(part => part.embedText));
    if (!parts.length || vectors.length !== parts.length || vectors.some(v => v.length !== 512 || !v.every(Number.isFinite))) {
      throw new Error('Invalid index');
    }
    const document = await db.transaction(async (tx) => {
      const old = await check(tx);
      const asset = input.kind === 'image'
        ? await updateAsset(tx, tenant, pending ?? old!.fileUrl, pending ? 'pending' : 'current', 'current', input.alt)
        : null;
      if (pending && old) {
        await retireKnowledgeImage(tx, tenant, old.fileUrl);
      }
      const values = {
        orgId: tenant,
        name: input.title,
        description: input.description,
        transcript,
        ...scope,
        fileType: kind,
        fileSizeBytes: asset?.size ?? 0,
        alt: asset?.alt ?? null,
        fileUrl: input.kind === 'video' ? input.url : asset!.id,
        mediaRevision: randomUUID(),
        status: 'indexed',
        updatedAt: new Date(),
        chunkCount: parts.length,
      };
      const [published] = old
        ? await tx.update(docs).set(values).where(and(eq(docs.orgId, tenant), eq(docs.id, old.id))).returning()
        : await tx.insert(docs).values(values).returning();
      if (old) {
        await tx.delete(chunks).where(and(eq(chunks.orgId, tenant), eq(chunks.sourceType, 'document'), eq(chunks.sourceId, old.id)));
      }
      await tx.insert(chunks).values(parts.map((part, index) => ({
        orgId: tenant,
        sourceType: 'document',
        sourceId: published!.id,
        content: part.content,
        embedding: vectors[index]!,
      })));
      return published;
    });
    return ok({ document });
  } catch {
    if (pending) {
      await db.update(images).set({ status: 'retired' }).where(and(
        eq(images.organizationId, tenant),
        eq(images.id, pending),
        eq(images.status, 'pending'),
      )).catch(() => {});
    }
    return fail('Media unavailable or changed. Reload and retry.', 409);
  } finally {
    if (pending) {
      await cleanImages(tenant).catch(() => {});
    }
  }
}
