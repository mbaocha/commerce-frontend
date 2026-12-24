import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { ACCESS_TOKEN, fakeMeta, secretDirectory } from './whatsapp.fixtures';
import { classify, createMetaClient, GRAPH_VERSION } from './whatsappMeta';

vi.mock('@/libs/DB', () => ({ connection: {} }));

describe('whatsApp Meta client', () => {
  let meta: Awaited<ReturnType<typeof fakeMeta>>;
  const input = { credentialRef: 'wa-first', phoneNumberId: '123', address: { userId: 'US.1', waId: '447700900000' }, text: 'hello', deliveryId: 'delivery-1' };
  const client = (options: Parameters<typeof createMetaClient>[0] = {}) => createMetaClient({ baseUrl: meta.url, ...options });

  beforeAll(async () => {
    vi.stubEnv('DIALOGCART_WHATSAPP_SECRET_DIR', (await secretDirectory()).dir);
    meta = await fakeMeta();
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await meta.close();
  });

  it('sends to the number when stored, else to the user id, with the delivery id echoed', async () => {
    expect(await client().send(input)).toMatchObject({ kind: 'accepted' });
    expect(await client().send({ ...input, address: { userId: 'US.1' } })).toMatchObject({ kind: 'accepted' });

    const [first, second] = meta.requests.splice(0);

    expect(first).toMatchObject({ method: 'POST', url: `/${GRAPH_VERSION}/123/messages`, authorization: `Bearer ${ACCESS_TOKEN}` });
    expect(first!.body).toEqual({ messaging_product: 'whatsapp', to: '447700900000', type: 'text', text: { body: 'hello' }, biz_opaque_callback_data: 'delivery-1' });
    expect(second!.body).toMatchObject({ recipient: 'US.1' });
    expect(second!.body.to).toBeUndefined();
  });

  it('classifies responses', () => {
    const error = (code: number) => ({ error: { code, message: 'x' } });

    expect(classify(200, { messages: [{ id: 'w' }] })).toEqual({ kind: 'accepted', messageId: 'w' });
    expect(classify(200, {})).toMatchObject({ kind: 'unknown' });
    expect(classify(302, error(100))).toMatchObject({ kind: 'unknown' });
    expect(classify(503, error(100))).toMatchObject({ kind: 'unknown' });
    expect(classify(400, {})).toMatchObject({ kind: 'unknown' });

    for (const code of [4, 80007, 130429, 131048, 131056, 190]) {
      expect(classify(400, error(code))).toEqual({ kind: 'retry', code });
    }
    for (const code of [1, 2, 131000, 131016]) {
      expect(classify(400, error(code))).toEqual({ kind: 'unknown', code });
    }

    expect(classify(400, error(131047))).toEqual({ kind: 'window_closed', code: 131047 });
    expect(classify(400, error(100))).toEqual({ kind: 'failed', code: 100 });
    // A code the column cannot hold is no code, so the outcome is not known.
    expect(classify(400, error(2 ** 31))).toEqual({ kind: 'unknown', code: null });
    expect(classify(400, error(2 ** 31 - 1))).toEqual({ kind: 'failed', code: 2 ** 31 - 1 });
  });

  it('never follows a redirect, and treats unreadable answers and timeouts as unknown', async () => {
    const original = meta.state.reply;
    for (const reply of [{ status: 307, headers: { Location: `${meta.url}/elsewhere` } }, { body: 'not json' }, { body: 'x'.repeat(300_000) }]) {
      meta.state.reply = () => reply;

      expect(await client().send(input)).toEqual({ kind: 'unknown', code: null });
      expect(meta.requests.splice(0)).toHaveLength(1);
    }
    meta.state.reply = () => ({ hang: true });

    expect(await client({ timeoutMs: 200 }).send(input)).toEqual({ kind: 'unknown', code: null });
    expect(meta.requests.splice(0)).toHaveLength(1);

    meta.state.reply = original;
  });

  it('retries only what was provably never transmitted', async () => {
    const closed = await fakeMeta();
    await closed.close();

    expect(await createMetaClient({ baseUrl: closed.url }).send(input)).toEqual({ kind: 'retry', code: null });

    const failing = (code: string) => createMetaClient({ fetch: () => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code } })) });

    expect(await failing('ENOTFOUND').send(input)).toEqual({ kind: 'retry', code: null });
    expect(await failing('ECONNRESET').send(input)).toEqual({ kind: 'unknown', code: null });
    expect(await client().send({ ...input, credentialRef: 'wa-absent' })).toEqual({ kind: 'retry', code: null });
    expect(await client().send({ ...input, ready: async () => false })).toEqual({ kind: 'aborted' });
    expect(meta.requests).toHaveLength(0);
  });

  it('verifies that the credential sees the number, across pages', async () => {
    const original = meta.state.reply;
    meta.state.reply = request => request.url.includes('after=next')
      ? { body: { data: [{ id: '123', verified_name: 'Shop', display_phone_number: '+44 7700 900-123' }] } }
      : { body: { data: [{ id: '999' }], paging: { next: 'x', cursors: { after: 'next' } } } };
    const target = { appRef: 'main', wabaId: '900', phoneNumberId: '123', credentialRef: 'wa-first' };

    expect(await client().verify(target)).toEqual({ ok: true, displayName: 'Shop', displayPhoneNumber: '+447700900123' });
    expect(meta.requests.splice(0).map(request => request.method)).toEqual(['GET', 'GET']);
    expect(await client().verify({ ...target, phoneNumberId: '124' })).toMatchObject({ ok: false });

    meta.state.reply = () => ({ status: 401, body: { error: { code: 190 } } });

    expect(await client().verify(target)).toEqual({ ok: false, displayName: '', displayPhoneNumber: '' });
    expect(await client().verify({ ...target, credentialRef: 'wa-absent' })).toMatchObject({ ok: false });

    meta.state.reply = original;
    meta.requests.splice(0);
  });
});
