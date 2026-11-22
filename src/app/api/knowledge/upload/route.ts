import { eq } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { error as errorResponse, fail, ok } from '@/libs/http/responses';
import { knowledgeChunksSchema, knowledgeDocumentsSchema } from '@/models/Schema';
import { chunkText } from '@/utils/chunking';
import { embedBatch } from '@/utils/embeddings';
import { storeFile } from '@/utils/storage';
import { extractText } from '@/utils/text-extraction';
import { getOrganization } from '@/utils/organization';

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
    const file = formData.get('file') as File | null;

    if (!file) {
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

    // Store file on disk
    const fileUrl = await storeFile(organization.id, file.name, buffer);

    // Create knowledge_documents row (status: processing)
    const [doc] = await db
      .insert(knowledgeDocumentsSchema)
      .values({
        orgId: organization.id,
        name: file.name,
        fileUrl,
        fileType,
        fileSizeBytes: file.size,
        status: 'processing',
      })
      .returning();

    if (!doc) {
      return fail('Failed to create document record', 500);
    }

    // Extract → chunk → embed → insert (synchronous for local dev)
    try {
      const text = await extractText(buffer, fileType);
      const chunks = chunkText(text, file.name);

      if (chunks.length === 0) {
        await db
          .update(knowledgeDocumentsSchema)
          .set({ status: 'failed', error: 'No text could be extracted from this file', updatedAt: new Date() })
          .where(eq(knowledgeDocumentsSchema.id, doc.id));

        return ok({ document: { ...doc, status: 'failed' } });
      }

      // Embed all chunks in one API call; store clean content
      const embeddings = await embedBatch(chunks.map(c => c.embedText));
      const chunkRows = chunks.map((chunk, i) => ({
        orgId: organization.id,
        sourceType: 'document' as const,
        sourceId: doc.id,
        content: chunk.content,
        embedding: embeddings[i]!,
      }));

      await db.insert(knowledgeChunksSchema).values(chunkRows);

      // Mark indexed
      const [updated] = await db
        .update(knowledgeDocumentsSchema)
        .set({ status: 'indexed', chunkCount: chunkRows.length, updatedAt: new Date() })
        .where(eq(knowledgeDocumentsSchema.id, doc.id))
        .returning();

      return ok({ document: updated });
    } catch (processingErr) {
      console.error('[knowledge/upload] Processing failed:', processingErr);
      const errMsg = processingErr instanceof Error ? processingErr.message : 'Processing failed';

      await db
        .update(knowledgeDocumentsSchema)
        .set({ status: 'failed', error: errMsg, updatedAt: new Date() })
        .where(eq(knowledgeDocumentsSchema.id, doc.id));

      return ok({
        document: { ...doc, status: 'failed', error: errMsg },
      });
    }
  } catch (err) {
    console.error('[POST /api/knowledge/upload]', err);
    return errorResponse(err);
  }
}
