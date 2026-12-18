'use server';

import { auth } from '@clerk/nextjs/server';
import { and, eq } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { knowledgeChunksSchema, knowledgeDocumentsSchema } from '@/models/Schema';
import { retireKnowledgeImage } from '@/services/knowledgeMedia';
import { getOrganizationServices } from '@/services/organizationServices';
import { qualifyServiceName } from '@/services/serviceCategories';
import { cleanImages, lockImagePublisher } from '@/services/serviceImages';
import { getBusinessTypeForOrg } from '@/utils/businessType';
import { getOrganization } from '@/utils/organization';
import { servicePhraseKey } from '@/utils/serviceCategory';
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
      ? (await getOrganizationServices(organization.id)).services.map(({ id, name, category }, _, rows) => ({
          id,
          name: rows.filter(row => servicePhraseKey(row.name) === servicePhraseKey(name)).length > 1 ? qualifyServiceName(name, category) : name,
        }))
      : [];
    return { success: true, data: docs, services };
  } catch (err) {
    console.error('[loadDocuments]', err);
    return { success: false, error: 'Failed to load documents', data: [] };
  }
}

export async function deleteDocument(docId: number, expectedRevision?: string) {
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
      if (expectedRevision) {
        await lockImagePublisher(tx, organization.id, await auth());
      }
      const [current] = await tx.select()
        .from(knowledgeDocumentsSchema).where(scope).for('update');
      if (!current || current.mediaRevision !== (expectedRevision ?? null)) {
        return null;
      }

      if (current.fileType === 'image') {
        await retireKnowledgeImage(tx, organization.id, current.fileUrl);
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
      if (doc.fileType === 'image') {
        await cleanImages(organization.id);
      } else if (!doc.mediaRevision) {
        await deleteFile(organization.id, doc.fileUrl);
      }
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
