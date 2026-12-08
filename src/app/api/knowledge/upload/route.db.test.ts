// @vitest-environment node
import { access, unlink } from 'node:fs/promises';

import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';

import { deleteDocument, loadDocuments } from '@/app/actions/knowledge';
import { db } from '@/libs/DB';
import { knowledgeChunksSchema, knowledgeDocumentsSchema, organizationsSchema } from '@/models/Schema';

import { POST } from './route';

const mocks = vi.hoisted(() => ({
  organization: vi.fn(),
  embedBatch: vi.fn(async (texts: string[]) => texts.map(() => [1, ...Array<number>(511).fill(0)])),
}));
vi.mock('@/utils/organization', () => ({ getOrganization: mocks.organization }));
vi.mock('@/utils/embeddings', () => ({ embedBatch: mocks.embedBatch }));

const isolated = process.env.RUN_EXACT_CREATE_DB_TESTS === '1'
  && /^dialogcart_test[a-z0-9_]*$/.test(process.env.DB_NAME ?? '')
  && process.env.DB_HOST?.startsWith('/') === true;

function upload(name: string, content: string | Uint8Array, type = 'text/plain') {
  const data = new FormData();
  data.append('file', new File([content], name, { type }));
  return POST(new Request('http://localhost/api/knowledge/upload', { method: 'POST', body: data }));
}

function faqPdf() {
  const stream = 'BT /F1 12 Tf 72 720 Td (Where can I park?) Tj 0 -18 Td (Behind the clinic.) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((object, i) => {
    const offset = pdf.length;
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = pdf.length;
  pdf += `xref\n0 6\n0000000000 65535 f \n${offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`;
  return new TextEncoder().encode(`${pdf}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
}

describe.skipIf(!isolated)('knowledge document publication against PostgreSQL', () => {
  it('indexes PDF and short TXT, keeps same-name uploads distinct, and reconciles failure and deletion', async () => {
    const [tenant, foreign] = await db.insert(organizationsSchema).values([
      { userId: crypto.randomUUID(), businessName: 'Synthetic Knowledge Tenant' },
      { userId: crypto.randomUUID(), businessName: 'Synthetic Foreign Tenant' },
    ]).returning();
    mocks.organization.mockResolvedValue(tenant);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const responses = await Promise.all([
        upload('same.txt', 'Where can I park?\nBehind the clinic.'),
        upload('same.txt', 'Is there a lift?\nYes.'),
        upload('guide.pdf', faqPdf(), 'application/pdf'),
      ]);
      const docs = await Promise.all(responses.map(async res => (await res.json()).data.document));
      expect(new Set(docs.map(doc => doc.id)).size).toBe(3);
      expect(new Set(docs.map(doc => doc.fileUrl)).size).toBe(3);
      expect(docs.every(doc => doc.status === 'indexed')).toBe(true);
      const chunks = await db.select().from(knowledgeChunksSchema).where(eq(knowledgeChunksSchema.orgId, tenant!.id));
      expect(chunks.find(chunk => chunk.sourceId === docs[2].id)?.content).toContain('Behind the clinic.');

      const empty = await (await upload('empty.txt', '\n')).json();
      expect(empty.data.document).toMatchObject({ status: 'failed', error: expect.stringContaining('No text') });
      mocks.embedBatch.mockRejectedValueOnce(new Error('provider outage'));
      const failed = await (await upload('retry.txt', 'Dogs are welcome in reception.')).json();
      expect(failed.data.document).toMatchObject({ status: 'failed', error: expect.stringContaining('Could not index') });
      const retried = await (await upload('retry.txt', 'Dogs are welcome in reception.')).json();
      expect(retried.data.document.status).toBe('indexed');

      mocks.organization.mockResolvedValue(foreign);
      expect(await deleteDocument(docs[0].id)).toMatchObject({ success: false });
      expect((await loadDocuments()).data).toEqual([]);
      mocks.organization.mockResolvedValue(tenant);
      expect(await deleteDocument(docs[0].id)).toEqual({ success: true });
      await expect(access(docs[0].fileUrl)).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await loadDocuments()).data?.some(doc => doc.id === docs[1].id)).toBe(true);
      await db.update(knowledgeDocumentsSchema).set({ fileUrl: process.cwd() })
        .where(eq(knowledgeDocumentsSchema.id, docs[1].id));
      expect(await deleteDocument(docs[1].id)).toMatchObject({
        success: true, warning: expect.stringContaining('storage cleanup failed'),
      });
      expect((await loadDocuments()).data?.some(doc => doc.id === docs[1].id)).toBe(false);
      await unlink(docs[1].fileUrl);

      let signalEntered!: () => void;
      let completeEmbedding!: (vectors: number[][]) => void;
      const entered = new Promise<void>((resolve) => { signalEntered = resolve; });
      const complete = new Promise<number[][]>((resolve) => { completeEmbedding = resolve; });
      mocks.embedBatch.mockImplementationOnce(() => {
        signalEntered();
        return complete;
      });
      const pending = upload('race.txt', 'Short document for concurrent deletion.');
      await entered;
      const processing = (await loadDocuments()).data?.find(doc => doc.name === 'race.txt');
      expect(processing?.status).toBe('processing');
      expect(await deleteDocument(processing!.id)).toEqual({ success: true });
      completeEmbedding([[1, ...Array<number>(511).fill(0)]]);
      expect((await pending).status).toBe(409);
      expect(await db.select().from(knowledgeChunksSchema).where(eq(knowledgeChunksSchema.sourceId, processing!.id))).toEqual([]);
    } finally {
      log.mockRestore();
      mocks.organization.mockResolvedValue(tenant);
      const documents = await db.select().from(knowledgeDocumentsSchema).where(eq(knowledgeDocumentsSchema.orgId, tenant!.id));
      await Promise.all(documents.map(doc => deleteDocument(doc.id)));
      await db.delete(organizationsSchema).where(eq(organizationsSchema.id, tenant!.id));
      await db.delete(organizationsSchema).where(eq(organizationsSchema.id, foreign!.id));
    }
  });
});
