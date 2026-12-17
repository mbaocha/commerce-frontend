'use server';

import { and, eq } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { knowledgeChunksSchema, knowledgeDocumentsSchema } from '@/models/Schema';
import { getOrganizationServices } from '@/services/organizationServices';
import { getBusinessTypeForOrg } from '@/utils/businessType';
import { getOrganization } from '@/utils/organization';
import { deleteFile } from '@/utils/storage';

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

    const services = getBusinessTypeForOrg(organization) === 'services'
      ? (await getOrganizationServices(organization.id)).services.map(({ id, name }) => ({ id, name }))
      : [];
    return { success: true, data: docs, services };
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

    const scope = and(
      eq(knowledgeDocumentsSchema.id, docId),
      eq(knowledgeDocumentsSchema.orgId, organization.id),
    );
    const doc = await db.transaction(async (tx) => {
      const [current] = await tx.select({ fileUrl: knowledgeDocumentsSchema.fileUrl })
        .from(knowledgeDocumentsSchema).where(scope).for('update');
      if (!current) {
        return null;
      }

      await tx.delete(knowledgeChunksSchema).where(and(
        eq(knowledgeChunksSchema.orgId, organization.id),
        eq(knowledgeChunksSchema.sourceType, 'document'),
        eq(knowledgeChunksSchema.sourceId, docId),
      ));
      await tx.delete(knowledgeDocumentsSchema).where(scope);
      return current;
    });
    if (!doc) {
      return { success: false, error: 'Document not found' };
    }

    try {
      await deleteFile(organization.id, doc.fileUrl);
      return { success: true };
    } catch (error) {
      console.error('[deleteDocument] Failed to remove stored file for document', docId, error);
      return { success: true, warning: 'The document is no longer searchable, but storage cleanup failed.' };
    }
  } catch (err) {
    console.error('[deleteDocument]', err);
    return { success: false, error: 'Failed to delete document' };
  }
}
