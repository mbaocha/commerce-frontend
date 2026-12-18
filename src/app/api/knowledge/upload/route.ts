import { Buffer } from 'node:buffer';

import { and, eq, gt, isNull, or } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { knowledgeChunksSchema, knowledgeDocumentsSchema } from '@/models/Schema';
import { publishMedia } from '@/services/knowledgeMedia';
import { canonicalId, knowledgeScope, validScope } from '@/services/knowledgeScope';
import { chunkText } from '@/utils/chunking';
import { embedBatch } from '@/utils/embeddings';
import { getOrganization } from '@/utils/organization';
import { deleteFile, storeFile } from '@/utils/storage';
import { extractText } from '@/utils/text-extraction';

export const runtime = 'nodejs';

const ALLOWED_TYPES: Record<string, string> = {
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'text/plain': 'txt',
};

const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB

export async function POST(request: Request) {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return fail('Unauthorized', 401);
    }

    const formData = await request.formData();
    if (formData.get('operation') === 'media') {
      return await publishMedia(organization, formData);
    }
    const classify = formData.get('operation') === 'classify';
    const allowed = classify ? ['operation', 'document_id', 'scope'] : ['file', 'scope'];
    for (const key of formData.keys()) {
      if (!allowed.includes(key) || formData.getAll(key).length !== 1) {
        return fail('Invalid knowledge request', 422);
      }
    }

    let classification: { serviceIds: number[] | null; comparison: boolean } = { serviceIds: null, comparison: false };
    if (formData.has('scope') || classify) {
      let raw: unknown;
      try {
        raw = JSON.parse(String(formData.get('scope')));
      } catch {
        return fail('Invalid knowledge scope', 422);
      }
      const parsed = knowledgeScope.safeParse(raw);
      if (!parsed.success) {
        return fail('Invalid knowledge scope', 422);
      }
      classification = parsed.data;
    }

    if (classify) {
      const rawId = formData.get('document_id');
      const id = canonicalId.safeParse(Number(rawId));
      if (!id.success || String(id.data) !== rawId) {
        return fail('Invalid document', 422);
      }
      return await db.transaction(async (tx) => {
        if (!await validScope(organization, classification.serviceIds, tx)) {
          return fail('Invalid knowledge scope', 422);
        }
        const docs = knowledgeDocumentsSchema;
        const [document] = await tx.update(docs).set({ ...classification, status: 'indexed', updatedAt: new Date() })
          .where(and(isNull(docs.mediaRevision), eq(docs.orgId, organization.id), eq(docs.id, id.data), or(eq(docs.status, 'indexed'), and(eq(docs.status, 'pending'), gt(docs.chunkCount, 0)))))
          .returning();
        return document ? ok({ document }) : fail('Document unavailable', 404);
      });
    }

    if (!await validScope(organization, classification.serviceIds)) {
      return fail('Invalid knowledge scope', 422);
    }
    const file = formData.get('file');

    if (!file || typeof file === 'string') {
      return fail('No file provided', 400);
    }

    if (file.size > MAX_FILE_SIZE) {
      return fail('File too large (max 10MB)', 400);
    }

    const fileType = ALLOWED_TYPES[file.type];
    if (!fileType) {
      return fail('Unsupported file type. Allowed: PDF, DOCX, TXT', 400);
    }

    const buffer = Buffer.from(await file.arrayBuffer());

    const fileUrl = await storeFile(organization.id, file.name, buffer);

    const [doc] = await db.insert(knowledgeDocumentsSchema).values({
      orgId: organization.id,
      name: file.name,
      fileUrl,
      fileType,
      fileSizeBytes: file.size,
      status: 'processing',
      ...classification,
    }).returning().catch(async (error) => {
      await deleteFile(organization.id, fileUrl).catch(cleanup => console.error('[knowledge/upload] Failed to clean up upload', cleanup));
      throw error;
    });

    if (!doc) {
      await deleteFile(organization.id, fileUrl);
      return fail('Failed to create document record', 500);
    }

    const scope = and(
      eq(knowledgeDocumentsSchema.id, doc.id),
      eq(knowledgeDocumentsSchema.orgId, organization.id),
      eq(knowledgeDocumentsSchema.status, 'processing'),
    );
    let failure = 'Could not extract text from this file.';
    try {
      const chunks = chunkText(await extractText(buffer, fileType), file.name);
      if (!chunks.length) {
        failure = 'No text could be extracted from this file.';
        throw new Error(failure);
      }

      failure = 'Could not index this document. Try uploading it again.';
      const embeddings = await embedBatch(chunks.map(chunk => chunk.embedText));
      const updated = await db.transaction(async (tx) => {
        if (!await validScope(organization, classification.serviceIds, tx)) {
          failure = 'Service scope changed during indexing.';
          throw new Error(failure);
        }
        const [current] = await tx.select({ id: knowledgeDocumentsSchema.id })
          .from(knowledgeDocumentsSchema).where(scope).for('update');
        if (!current) {
          return null;
        }

        await tx.insert(knowledgeChunksSchema).values(chunks.map((chunk, index) => ({
          orgId: organization.id,
          sourceType: 'document',
          sourceId: doc.id,
          content: chunk.content,
          embedding: embeddings[index]!,
        })));
        const [published] = await tx.update(knowledgeDocumentsSchema)
          .set({
            status: classification.serviceIds === null ? 'pending' : 'indexed',
            chunkCount: chunks.length,
            updatedAt: new Date(),
          })
          .where(scope).returning();
        return published;
      });
      return updated ? ok({ document: updated }) : fail('Document was removed during processing', 409);
    } catch (processingErr) {
      console.error('[knowledge/upload] Processing failed:', processingErr);
      const [failed] = await db.update(knowledgeDocumentsSchema)
        .set({ status: 'failed', error: failure, updatedAt: new Date() })
        .where(scope).returning();
      return failed ? ok({ document: failed }) : fail('Document was removed during processing', 409);
    }
  } catch (err) {
    console.error('[POST /api/knowledge/upload]', err);
    return errorResponse(err);
  }
}
