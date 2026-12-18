// @vitest-environment node
import { access, unlink } from 'node:fs/promises';

import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';

import { deleteDocument, loadDocuments } from '@/app/actions/knowledge';
import { POST as deliver } from '@/app/api/internal/faq/media/route';
import { POST as retrieve } from '@/app/api/internal/faq/retrieve/route';
import { db } from '@/libs/DB';
import { resetInternalAuthForTests, setInternalAuthSecretForTests } from '@/libs/internalAuth';
import { catalogItemsSchema, knowledgeChunksSchema, knowledgeDocumentsSchema, organizationMembersSchema, organizationsSchema } from '@/models/Schema';

import { POST } from './route';

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  put: vi.fn(),
  remove: vi.fn(),
  embed: vi.fn(async () => [1, ...Array<number>(511).fill(0)]),
  embedBatch: vi.fn(async (texts: string[]) => texts.map(() => [1, ...Array<number>(511).fill(0)])),
}));
vi.mock('@/utils/storage', async importOriginal => ({
  ...await importOriginal<typeof import('@/utils/storage')>(),
  prepareImage: async () => ({ asset: { id: crypto.randomUUID(), size: 7, contentType: 'image/png' }, upload: mocks.put }),
  deleteImage: mocks.remove,
  signImage: async (tenant: number, id: string) => {
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z/, 'Z');
    return `https://fixture.invalid/media/${tenant}/${id}?X-Amz-Date=${stamp}&X-Amz-Expires=300&X-Amz-Signature=fixture`;
  },
}));
vi.mock('@clerk/nextjs/server', () => ({ auth: mocks.auth }));
vi.mock('@/utils/embeddings', () => ({ embed: mocks.embed, embedBatch: mocks.embedBatch }));

const isolated = process.env.RUN_EXACT_CREATE_DB_TESTS === '1'
  && /^dialogcart_test[a-z0-9_]*$/.test(process.env.DB_NAME ?? '')
  && process.env.DB_HOST?.startsWith('/') === true;

function upload(name: string, content: string | Uint8Array, type = 'text/plain', scope: unknown = { type: 'tenant' }) {
  const data = new FormData();
  if (scope !== null) {
    data.append('scope', JSON.stringify(scope));
  }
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
  it('publishes scoped authored media, rechecks after I/O and retires only the matched revision', async () => {
    const [tenant] = await db.insert(organizationsSchema).values({
      userId: crypto.randomUUID(),
      businessName: 'Synthetic knowledge',
      businessCategoryId: 'photography',
    }).returning();
    const org = tenant!.id;
    mocks.auth.mockResolvedValue({ userId: tenant!.userId });
    const [foreign] = await db.insert(organizationsSchema).values({
      userId: crypto.randomUUID(),
      businessName: 'Foreign',
      businessCategoryId: 'dental',
    }).returning();
    const [local, other, second, third] = await db.insert(catalogItemsSchema).values([org, foreign!.id, org, org].map((organizationId, index) => ({
      organizationId,
      type: 'service' as const,
      name: index === 3 ? 'Synthetic 2' : `Synthetic ${index}`,
      config: { category: index === 3 ? 'Layout' : 'Editing' },
    }))).returning();
    const scoped = (id: number) => ({ type: 'services', service_ids: [id] });
    const media = (metadata: unknown, image = false) => {
      const body = new FormData();
      body.set('operation', 'media');
      body.set('metadata', JSON.stringify(metadata));
      if (image) {
        body.set('file', new File(['fixture'], 'synthetic.png', { type: 'image/png' }));
      }
      return POST(new Request('http://localhost/api/knowledge/upload', { method: 'POST', body }));
    };
    const common = { title: 'Preparing', description: 'Wear plain colours', scope: { type: 'tenant' } };
    const video = { ...common, scope: scoped(local!.id), kind: 'video', url: 'https://www.youtube.com/watch?v=1234567890_', transcript: 'Avoid stripes' };
    const image = { ...common, kind: 'image', alt: 'Plain shirt' };
    const key = 'isolated-media-read';
    setInternalAuthSecretForTests(key);
    try {
      for (const url of ['http://localhost/', `${video.url}&next=1`, 'https://vimeo.com@invalid.test/1', 'https://vimeo.com/0']) {
        expect((await media({ ...video, url })).status).toBe(422);
      }

      expect((await media({ ...video, scope: { type: 'services', service_ids: [2147483647] } })).status).toBe(409);

      expect((await media({ ...video, scope: scoped(other!.id) })).status).toBe(409);

      const search = async (ids?: number[]) => (await (await retrieve(new Request('http://localhost/api/internal/faq/retrieve', {
        method: 'POST',
        headers: { 'x-internal-service-key': key },
        body: JSON.stringify({ organization_id: org, query: 'Preparing', include_media: true, service_ids: ids, booking_domains: ['service'] }),
      }))).json()).data.chunks;
      const issue = (binding: object, secret = key) => deliver(new Request('http://localhost/api/internal/faq/media', {
        method: 'POST',
        headers: { 'x-internal-service-key': secret },
        body: JSON.stringify(binding),
      }));

      expect((await loadDocuments()).services).toEqual(expect.arrayContaining([
        { id: second!.id, name: 'Synthetic 2 (Editing)' },
        { id: third!.id, name: 'Synthetic 2 (Layout)' },
      ]));

      const clip = (await (await media(video)).json()).data.document;
      const query = await retrieve(new Request('http://localhost/api/internal/faq/retrieve', {
        method: 'POST',
        headers: { 'x-internal-service-key': key },
        body: JSON.stringify({ organization_id: org, query: 'Preparing', service_ids: [local!.id], booking_domains: ['service'] }),
      }));

      expect((await query.json()).data.chunks).toEqual([]);
      expect(mocks.embedBatch.mock.lastCall?.[0].join(' ')).toContain(video.transcript);
      expect(mocks.embedBatch.mock.lastCall?.[0].join(' ')).not.toContain(video.url);

      expect(await search()).toEqual([]);
      expect(await search([second!.id])).toEqual([]);

      const [hit] = await search([local!.id]);

      expect(hit).toMatchObject({ media_kind: 'video', media_revision: clip.mediaRevision, source_id: clip.id });
      expect(JSON.stringify(hit)).not.toContain(video.url);

      const binding = { organization_id: org, service_ids: [local!.id], source_id: clip.id, chunk_id: hit.id, revision: clip.mediaRevision, kind: 'video' };

      expect((await (await issue(binding)).json()).data.media.url).toBe(video.url);
      expect((await issue(binding, 'invalid')).ok).toBe(false);
      expect((await issue({ ...binding, organization_id: foreign!.id, service_ids: [other!.id] })).status).toBe(404);
      expect((await issue({ ...binding, service_ids: [second!.id] })).status).toBe(404);
      expect((await issue({ ...binding, chunk_id: hit.id + 1 })).status).toBe(404);

      const previous = { id: clip.id, revision: clip.mediaRevision };
      const edit = { ...video, previous, url: 'https://vimeo.com/123', transcript: 'Updated' };
      mocks.auth.mockResolvedValue({ userId: foreign!.userId });

      expect((await media({ ...edit, scope: scoped(other!.id) })).status).toBe(409);
      expect(await deleteDocument(clip.id, clip.mediaRevision)).toMatchObject({ success: false });

      mocks.auth.mockResolvedValue({ userId: tenant!.userId });
      const indexed = () => db.select().from(knowledgeChunksSchema).where(eq(knowledgeChunksSchema.orgId, org));
      const original = await indexed();
      mocks.embedBatch.mockImplementationOnce(async (texts) => {
        await db.update(catalogItemsSchema).set({ isActive: false }).where(eq(catalogItemsSchema.id, local!.id));
        return texts.map(() => [1, ...Array<number>(511).fill(0)]);
      });

      expect((await media(edit)).status).toBe(409);
      expect(await indexed()).toEqual(original);
      expect((await issue(binding)).status).toBe(404);
      expect((await loadDocuments()).data?.[0]?.mediaRevision).toBe(clip.mediaRevision);

      await db.update(catalogItemsSchema).set({ isActive: true }).where(eq(catalogItemsSchema.id, local!.id));
      mocks.embedBatch.mockResolvedValueOnce([]);

      expect((await media(edit)).status).toBe(409);

      const edits = await Promise.all([media(edit), media(edit)]);

      expect(edits.filter(res => res.ok)).toHaveLength(1);
      expect(edits.filter(res => res.status === 409)).toHaveLength(1);
      expect(await deleteDocument(clip.id, previous.revision)).toMatchObject({ success: false });

      const updated = (await edits.find(res => res.ok)!.json()).data.document;

      expect((await issue(binding)).status).toBe(404);
      expect(await deleteDocument(clip.id, updated.mediaRevision)).toEqual({ success: true });
      expect(await search([local!.id])).toEqual([]);

      const pair = [local!.id, second!.id];
      const comparison = (await (await media({ ...video, transcript: undefined, scope: { type: 'services', service_ids: pair, comparison: true } })).json()).data.document;
      const [side] = await search(pair);
      const compare = { ...binding, service_ids: pair, source_id: comparison.id, chunk_id: side.id, revision: comparison.mediaRevision };

      expect((await issue(compare)).ok).toBe(true);
      expect((await issue({ ...compare, service_ids: [local!.id, third!.id] })).status).toBe(404);
      expect(await deleteDocument(comparison.id, comparison.mediaRevision)).toEqual({ success: true });

      mocks.put.mockRejectedValueOnce(new Error('Lost response'));

      expect((await media(image, true)).status).toBe(409);
      expect(mocks.remove).toHaveBeenCalledTimes(1);

      const photo = (await (await media(image, true)).json()).data.document;
      const [picture] = await search();
      const pictureBinding = { organization_id: org, source_id: photo.id, chunk_id: picture.id, revision: photo.mediaRevision, kind: 'image' };
      const delivery = await issue(pictureBinding);

      expect(delivery.headers.get('Cache-Control')).toContain('no-store');
      expect((await delivery.json()).data.media).toMatchObject({ alt: image.alt, revision: photo.mediaRevision });

      const change = { ...image, previous: { id: photo.id, revision: photo.mediaRevision } };
      const replacement = (await (await media(change, true)).json()).data.document;

      expect((await issue(pictureBinding)).status).toBe(404);
      expect(mocks.remove).toHaveBeenCalledWith(org, photo.fileUrl);
      expect(replacement.fileUrl).not.toEqual(photo.fileUrl);
      expect(await deleteDocument(photo.id)).toMatchObject({ success: false });

      mocks.put.mockImplementationOnce(async () => {
        await db.update(organizationsSchema).set({ userId: crypto.randomUUID() }).where(eq(organizationsSchema.id, org));
      });

      expect((await media(image, true)).status).toBe(409);

      await db.update(organizationsSchema).set({ userId: tenant!.userId }).where(eq(organizationsSchema.id, org));

      expect(await deleteDocument(photo.id, replacement.mediaRevision)).toEqual({ success: true });
      expect(mocks.remove).toHaveBeenCalledWith(org, replacement.fileUrl);
      expect(await db.select().from(knowledgeChunksSchema).where(eq(knowledgeChunksSchema.orgId, org))).toEqual([]);
    } finally {
      resetInternalAuthForTests();
      // Only fixture teardown requires privileges beyond the application role.
      const { Client } = await import('pg');
      const admin = new Client({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT), user: 'postgres', database: process.env.DB_NAME });
      await admin.connect();
      try {
        await admin.query('DELETE FROM service_images WHERE organization_id = $1', [org]);
        await admin.query('DELETE FROM catalog_items WHERE organization_id IN ($1, $2)', [org, foreign!.id]);
        await admin.query('DELETE FROM organizations WHERE id IN ($1, $2)', [org, foreign!.id]);
      } finally {
        await admin.end();
      }
    }
  });

  it('indexes PDF and short TXT, keeps same-name uploads distinct, and reconciles failure and deletion', async () => {
    const [tenant, foreign] = await db.insert(organizationsSchema).values([
      { userId: crypto.randomUUID(), businessName: 'Synthetic Knowledge Tenant' },
      { userId: crypto.randomUUID(), businessName: 'Synthetic Foreign Tenant' },
    ]).returning();
    mocks.auth.mockResolvedValue({ userId: tenant!.userId });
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

      mocks.auth.mockResolvedValue({ userId: foreign!.userId });

      expect(await deleteDocument(docs[0].id)).toMatchObject({ success: false });
      expect((await loadDocuments()).data).toEqual([]);

      mocks.auth.mockResolvedValue({ userId: tenant!.userId });

      expect(await deleteDocument(docs[0].id)).toEqual({ success: true });
      await expect(access(docs[0].fileUrl)).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await loadDocuments()).data?.some(doc => doc.id === docs[1].id)).toBe(true);

      await db.update(knowledgeDocumentsSchema).set({ fileUrl: process.cwd() })
        .where(eq(knowledgeDocumentsSchema.id, docs[1].id));

      expect(await deleteDocument(docs[1].id)).toMatchObject({
        success: true,
        warning: expect.stringContaining('storage cleanup failed'),
      });
      expect((await loadDocuments()).data?.some(doc => doc.id === docs[1].id)).toBe(false);

      await unlink(docs[1].fileUrl);

      let signalEntered!: () => void;
      let completeEmbedding!: (vectors: number[][]) => void;
      const entered = new Promise<void>((resolve) => {
        signalEntered = resolve;
      });
      const complete = new Promise<number[][]>((resolve) => {
        completeEmbedding = resolve;
      });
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
      mocks.auth.mockResolvedValue({ userId: tenant!.userId });
      const documents = await db.select().from(knowledgeDocumentsSchema).where(eq(knowledgeDocumentsSchema.orgId, tenant!.id));
      await Promise.all(documents.map(doc => deleteDocument(doc.id)));
      await db.delete(organizationsSchema).where(eq(organizationsSchema.id, tenant!.id));
      await db.delete(organizationsSchema).where(eq(organizationsSchema.id, foreign!.id));
    }
  });

  it('publishes current authorized service guides, preserves legacy scope and withdraws comparisons', async () => {
    const [tenant, foreign] = await db.insert(organizationsSchema).values(['dental', 'photography'].map(category => ({
      userId: crypto.randomUUID(),
      clerkOrgId: crypto.randomUUID(),
      businessName: category,
      businessCategoryId: category,
    }))).returning();
    const org = tenant!.id;
    const [a, b, other, room, retired] = (await db.insert(catalogItemsSchema).values([
      { organizationId: org, type: 'service', name: 'A', config: { details: 'Current A' } },
      { organizationId: org, type: 'service', name: 'B' },
      { organizationId: foreign!.id, type: 'service', name: 'Foreign' },
      { organizationId: org, type: 'reservation', name: 'Room', canonicalKey: 'room' },
      { organizationId: org, type: 'service', name: 'Retired', isActive: false },
    ]).returning()).map(item => item.id) as [number, number, number, number, number];
    await db.insert(organizationMembersSchema).values([tenant!, foreign!].map(item => ({
      clerkUserId: item.userId,
      organizationId: item.id,
      role: 'owner',
    })));
    const identity = { userId: tenant!.userId, orgId: tenant!.clerkOrgId };
    const common = { type: 'tenant' };
    const services = (...ids: number[]) => ({ type: 'services', service_ids: ids });
    const compare = { ...services(a, b), comparison: true };
    const classify = async (id: number, scope: unknown) => {
      const body = new FormData();
      body.append('operation', 'classify');
      body.append('document_id', String(id));
      body.append('scope', JSON.stringify(scope));
      return POST(new Request('http://localhost/api/knowledge/upload', { method: 'POST', body }));
    };
    const guide = async (name: string, scope: unknown) =>
      (await (await upload(name, name, 'text/plain', scope)).json()).data.document;
    const key = 'isolated-faq-read';
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    setInternalAuthSecretForTests(key);
    const read = async (ids?: unknown, structured_only = false, booking_domains?: string[]) => {
      const response = await retrieve(new Request('http://localhost/api/internal/faq/retrieve', {
        method: 'POST',
        headers: { 'x-internal-service-key': key },
        body: JSON.stringify({ organization_id: org, query: 'Synthetic guide', service_ids: ids, structured_only, booking_domains }),
      }));
      return { status: response.status, ...await response.json() };
    };
    const sources = async (ids?: number[]) => (await read(ids)).data.chunks.map((row: { source_id: number }) => row.source_id);
    mocks.auth.mockResolvedValue(identity);
    try {
      mocks.auth.mockResolvedValueOnce({ ...identity, orgId: foreign!.clerkOrgId });

      expect((await upload('private.txt', 'Test')).status).toBe(401);

      mocks.embedBatch.mockClear();
      for (const scope of [services(), services(a, a), services(other), services(room), services(retired), { ...services(a), comparison: true }, { ...common, organization_id: foreign!.id }]) {
        expect((await upload('invalid.txt', 'Test', 'text/plain', scope)).status).toBe(422);
      }

      expect(mocks.embedBatch).not.toHaveBeenCalled();
      expect((await loadDocuments()).data).toEqual([]);

      mocks.embed.mockClear();
      for (const ids of [null, [], [a, a], [a, other], [room], [retired], [String(a)]]) {
        expect((await read(ids)).status).toBe(422);
      }

      expect((await read([a], false, ['reservation'])).status).toBe(422);
      expect(mocks.embed).not.toHaveBeenCalled();

      const legacy = await guide('legacy', common);
      await db.update(knowledgeDocumentsSchema).set({ serviceIds: null }).where(eq(knowledgeDocumentsSchema.id, legacy.id));
      const stage = await guide('staged', null);

      expect(stage.status).toBe('pending');
      expect(await sources()).toEqual([legacy.id]);
      expect((await read([a])).data.retrieval_status).toBe('miss');

      mocks.auth.mockResolvedValueOnce({ userId: foreign!.userId, orgId: foreign!.clerkOrgId });

      expect((await classify(stage.id, common)).status).toBe(404);
      expect((await classify(stage.id, services(other))).status).toBe(422);
      expect((await classify(stage.id, common)).status).toBe(200);
      expect(await sources([a])).toEqual([stage.id]);
      expect((await classify(legacy.id, services(b))).status).toBe(200);
      expect(await sources()).toEqual([stage.id]);

      await db.update(catalogItemsSchema).set({ config: { details: 'Current A', category: 'uncategorized' } })
        .where(eq(catalogItemsSchema.id, a));
      await db.update(catalogItemsSchema).set({ name: 'A' }).where(eq(catalogItemsSchema.id, b));

      expect((await read([a], true)).status).toBe(422);
      expect((await read(undefined, true)).data.structured_context.services[0]).not.toHaveProperty('scoped_label');

      await db.update(catalogItemsSchema).set({ config: { category: 'Layout' } }).where(eq(catalogItemsSchema.id, b));

      expect((await read([a], true)).data.structured_context.services).toMatchObject([
        { id: a, scoped_label: 'A (Uncategorized)', scoped_peer_count: 2, config: { category: null } },
      ]);
      expect((await read([b])).data.structured_context.services).toMatchObject([
        { id: b, scoped_label: 'A (Layout)', scoped_peer_count: 2 },
      ]);

      const shared = await guide('shared', services(a, b));

      expect((await read([a])).data.chunks.find((c: any) => c.source_id === shared.id))
        .toMatchObject({ service_ids: [a], comparison: false });

      await deleteDocument(shared.id);
      await deleteDocument(stage.id);
      for (let i = 0; i < 6; i++) {
        await guide(`Same side ${i}`, services(a));
      }
      const [third] = await db.insert(catalogItemsSchema).values({
        organizationId: org,
        type: 'service',
        name: 'C',
      }).returning();
      const stronger = await guide('Unrelated A/C distinction', { ...services(a, third!.id), comparison: true });
      mocks.embedBatch.mockResolvedValueOnce([[0.8, 0.6, ...Array<number>(510).fill(0)]]);
      const link = await guide('Approved distinction', compare);
      const named = (await read([a], false, ['service', 'reservation'])).data;

      expect(named.structured_context.services.map((s: any) => s.id)).toEqual([a]);
      expect(named.structured_context.reservations).toEqual([]);
      expect(named.chunks).toHaveLength(5);
      expect(named.chunks).toContainEqual(expect.objectContaining({ source_id: stronger.id, service_ids: [a, third!.id], comparison: true }));
      expect(await sources([b])).toEqual([legacy.id, link.id]);

      const pair = await sources([b, a]);

      expect(pair).toEqual(expect.arrayContaining([legacy.id, link.id]));
      expect(pair).not.toContain(stronger.id);
      expect((await read([a], true)).data).toMatchObject({ chunks: [], retrieval_status: 'skipped' });

      mocks.embed.mockImplementationOnce(async () => {
        await classify(link.id, services(b));
        await db.update(catalogItemsSchema).set({ config: { details: 'Changed A' } }).where(eq(catalogItemsSchema.id, a));
        return [1, ...Array<number>(511).fill(0)];
      });
      const revised = (await read([a])).data;

      expect(revised.structured_context.services[0].config.details).toBe('Changed A');
      expect(revised.chunks.some((c: any) => c.source_id === link.id)).toBe(false);

      const withdrawn = (await read([a, b])).data.chunks;

      expect(withdrawn.some((c: any) => c.comparison || c.source_id === stronger.id)).toBe(false);
      expect(await deleteDocument(stronger.id)).toEqual({ success: true });
      expect((await classify(link.id, compare)).status).toBe(200);
      expect((await read([a])).data.chunks).toContainEqual(expect.objectContaining({
        source_id: link.id,
        service_ids: [a, b],
        comparison: true,
      }));

      mocks.embed.mockImplementationOnce(async () => {
        await db.update(catalogItemsSchema).set({ isActive: false }).where(eq(catalogItemsSchema.id, b));
        throw new Error('Synthetic outage');
      });

      expect((await read([b])).status).toBe(422);
      expect(await sources([a])).not.toContain(link.id);
      expect(await deleteDocument(link.id)).toEqual({ success: true });
      expect((await classify(link.id, common)).status).toBe(404);

      mocks.embedBatch.mockImplementationOnce(async () => {
        await db.update(catalogItemsSchema).set({ isActive: false }).where(eq(catalogItemsSchema.id, a));
        return [[1, ...Array<number>(511).fill(0)]];
      });
      const failed = await guide('Retired during indexing', services(a));

      expect(failed.status).toBe('failed');
      expect(log).toHaveBeenCalledWith('[knowledge retrieval] Supplementary search unavailable', expect.any(Error));
      expect(log).toHaveBeenCalledWith('[knowledge/upload] Processing failed:', expect.any(Error));
      expect((await classify(failed.id, common)).status).toBe(404);
      expect(await sources()).toEqual([]);
    } finally {
      log.mockRestore();
      resetInternalAuthForTests();
      mocks.auth.mockResolvedValue(identity);
      for (const doc of (await loadDocuments()).data) {
        await deleteDocument(doc.id);
      }
      await db.delete(organizationsSchema).where(eq(organizationsSchema.id, org));
      await db.delete(organizationsSchema).where(eq(organizationsSchema.id, foreign!.id));
    }
  });
});
