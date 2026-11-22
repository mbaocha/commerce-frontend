'use server';

import { and, eq } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { knowledgeChunksSchema, knowledgeDocumentsSchema } from '@/models/Schema';
import { deleteFile } from '@/utils/storage';
import { getOrganization } from '@/utils/organization';

export async function loadDocuments() {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return { success: true, data: [] };
    }

    const docs = await db
      .select()
      .from(knowledgeDocumentsSchema)
      .where(eq(knowledgeDocumentsSchema.orgId, organization.id))
      .orderBy(knowledgeDocumentsSchema.createdAt);

    return { success: true, data: docs };
  } catch (err) {
    console.error('[loadDocuments]', err);
    return { success: false, error: 'Failed to load documents', data: [] };
  }
}

export async function deleteDocument(docId: number) {
  try {
    const organization = await getOrganization();
    if (!organization) {
      return { success: false, error: 'Unauthorized' };
    }

    const [doc] = await db
      .select()
      .from(knowledgeDocumentsSchema)
      .where(
        and(
          eq(knowledgeDocumentsSchema.id, docId),
          eq(knowledgeDocumentsSchema.orgId, organization.id),
        ),
      )
      .limit(1);

    if (!doc) {
      return { success: false, error: 'Document not found' };
    }

    // Delete chunks first, then file, then record
    await db
      .delete(knowledgeChunksSchema)
      .where(
        and(
          eq(knowledgeChunksSchema.orgId, organization.id),
          eq(knowledgeChunksSchema.sourceType, 'document'),
          eq(knowledgeChunksSchema.sourceId, docId),
        ),
      );

    await deleteFile(doc.fileUrl);

    await db
      .delete(knowledgeDocumentsSchema)
      .where(eq(knowledgeDocumentsSchema.id, docId));

    return { success: true };
  } catch (err) {
    console.error('[deleteDocument]', err);
    return { success: false, error: 'Failed to delete document' };
  }
}
