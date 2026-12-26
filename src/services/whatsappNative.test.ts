// ADR-012 Phase 6 (6D-1): the pure parts of WhatsApp native interactions.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { fakeMeta, secretDirectory } from './whatsapp.fixtures';
import { decodeTap, inboundContent, LIMITS } from './whatsappIngress';
import { createMetaClient } from './whatsappMeta';
import { nativeControls } from './whatsappOutgoing';
import { splitText } from './whatsappQueue';

vi.mock('@/libs/DB', () => ({ connection: {} }));

const names = (count: number) => Array.from({ length: count }, (_, index) => `Choice ${index + 1}`);
const offer = (options: unknown, kind = 'options') => ({ kind, reference: 'r1', options });
const listed = (options: string[], filler = '') => `${filler}Pick one: ${options.join(', ')}`;
const form = (options: string[], body = listed(options)) => nativeControls(body, offer(options))?.form ?? 'text';
// A body of exactly `length` characters that ends by naming the options.
const sized = (options: string[], length: number) => listed(options, 'x'.repeat(length - listed(options).length));

describe('outbound controls', () => {
  it('uses buttons up to three short labels, a list up to eight, else plain text', () => {
    expect(form(names(1))).toBe('buttons');
    expect(form(names(3))).toBe('buttons');
    expect(form(names(4))).toBe('list');
    expect(form(names(8))).toBe('list');
    expect(form(names(9))).toBe('text');
    expect(form([])).toBe('text');
  });

  it('moves between the forms at the label and body limits, without truncating', () => {
    expect(form(['a'.repeat(20)])).toBe('buttons');
    expect(form(['a'.repeat(21)])).toBe('list');
    expect(form(['a'.repeat(24)])).toBe('list');
    expect(form(['a'.repeat(25)])).toBe('text');
    expect(form(['Cut'], sized(['Cut'], 1024))).toBe('buttons');
    expect(form(['Cut'], sized(['Cut'], 1025))).toBe('list');
    expect(form(['Cut'], sized(['Cut'], 4096))).toBe('list');
    expect(form(['Cut'], sized(['Cut'], 4097))).toBe('text');
    expect(nativeControls('Pick 💇 Cut', offer(['💇 Cut']))).toEqual({ form: 'buttons', labels: ['💇 Cut'] });
    // Length is counted in UTF-16 units, which is never more lenient than Meta's characters.
    expect(form(['💇'.repeat(10)])).toBe('buttons');
    expect(form(['💇'.repeat(13)])).toBe('text');
  });

  it('refuses duplicate, blank, changed or malformed options and other presentations', () => {
    expect(form(['Cut', 'Cut'])).toBe('text');
    expect(form(['Cut', ' '])).toBe('text');
    expect(form(['Cut', 'a\0b'])).toBe('text');
    expect(form(['Card 4111 1111 1111 1111'])).toBe('text');
    expect(nativeControls('Cut', offer(['Cut'], 'confirm'))).toBeNull();
    expect(nativeControls('Cut', offer([1]))).toBeNull();
    expect(nativeControls('Cut', offer('Cut'))).toBeNull();
    expect(nativeControls('Cut', undefined)).toBeNull();
  });
});

describe('create recap confirmation', () => {
  const recap = { kind: 'confirm', operation: 'create', recap: true, reference: 'r1', labels: ['Confirm appointment'] };

  it('is one button, or a one-row list when the recap is too long for one', () => {
    expect(nativeControls('Shall I?', recap)).toEqual({ form: 'buttons', labels: ['Confirm appointment'] });
    expect(nativeControls('x'.repeat(1025), recap)).toEqual({ form: 'list', labels: ['Confirm appointment'] });
    expect(nativeControls('x'.repeat(4097), recap)).toBeNull();
  });

  it('gives no button to another operation, a reply without the recap or a missing label', () => {
    for (const operation of ['cancel', 'reschedule', 'payment_link']) {
      expect(nativeControls('Shall I?', { ...recap, operation })).toBeNull();
    }

    expect(nativeControls('Shall I?', { ...recap, recap: false })).toBeNull();
    expect(nativeControls('Shall I?', { ...recap, labels: undefined })).toBeNull();
    expect(nativeControls('Shall I?', { ...recap, labels: ['Confirm', 'Cancel'] })).toBeNull();
  });
});

describe('long replies', () => {
  it('keep a link at the limit whole by preferring a line break to a hard cut', () => {
    const link = 'https://shop.example.org/pay/0123456789';
    const body = `${'x'.repeat(20)}\n${link}`;

    expect(splitText(body, 45)).toEqual(['x'.repeat(20), link]);
    expect(splitText('aaaa\nbb\n\ncc', 10)).toEqual(['aaaa\nbb', 'cc']);
    expect(splitText('\nabcdef', 4)).toEqual(['abcd', 'ef']);
  });
});

describe('inbound taps', () => {
  const id = 'c1.0f8fad5b-d9cb-469f-a165-70867728950e.2';
  const reply = (type: string, value: unknown) => ({ type: 'interactive', interactive: { type, [type]: value } });

  it('stores a button or list reply as a tap when on', () => {
    for (const type of ['button_reply', 'list_reply']) {
      const stored = inboundContent(reply(type, { id, title: 'Haircut' }), true);

      expect(stored.type).toBe('text');
      expect(decodeTap(stored.type === 'text' ? stored.text : '')).toEqual({ deliveryId: id.slice(3, -2), title: 'Haircut' });
    }
  });

  it('is unsupported when off, malformed or of another type', () => {
    const tap = reply('button_reply', { id, title: 'Haircut' });

    expect(inboundContent(tap, false)).toEqual({ type: 'unsupported' });
    expect(inboundContent(tap)).toEqual({ type: 'unsupported' });

    for (const message of [
      reply('button_reply', { id: `c2${id.slice(2)}`, title: 'Haircut' }),
      reply('button_reply', { id: id.toUpperCase(), title: 'Haircut' }),
      reply('button_reply', { id: `${id}0`, title: 'Haircut' }),
      reply('button_reply', { id, title: '' }),
      reply('button_reply', { id, title: 'a\0b' }),
      reply('button_reply', { id, title: 'x'.repeat(LIMITS.text + 1) }),
      reply('button_reply', { id }),
      reply('nfm_reply', { id, title: 'Haircut' }),
      { type: 'interactive' },
      { type: 'button', button: { text: 'Haircut', payload: id } },
    ]) {
      expect(inboundContent(message, true)).toEqual({ type: 'unsupported' });
    }
  });

  it('never reads a tap out of typed text', () => {
    expect(inboundContent({ type: 'text', text: { body: `\0tap:${id.slice(3, -2)}\0Haircut` } }, true)).toEqual({ type: 'unsupported' });
    expect(decodeTap(`tap:${id.slice(3, -2)} Haircut`)).toBeNull();
    expect(decodeTap('Haircut')).toBeNull();
  });
});

describe('interactive sends', () => {
  let meta: Awaited<ReturnType<typeof fakeMeta>>;
  const input = { credentialRef: 'wa-first', phoneNumberId: '123', address: { userId: 'US.1' }, text: 'Pick one', deliveryId: 'delivery-1' };
  const buttons = { form: 'buttons' as const, labels: ['Cut', 'Wash'], ids: ['c1.d.0', 'c1.d.1'] };
  const send = (controls?: typeof buttons | (Omit<typeof buttons, 'form'> & { form: 'list' })) => createMetaClient({ baseUrl: meta.url, timeoutMs: 200 }).send({ ...input, controls });

  beforeAll(async () => {
    vi.stubEnv('DIALOGCART_WHATSAPP_SECRET_DIR', (await secretDirectory()).dir);
    meta = await fakeMeta();
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await meta.close();
  });

  it('shapes buttons and a one-section list', async () => {
    await send(buttons);
    await send({ ...buttons, form: 'list' });

    const [first, second] = meta.requests.splice(0).map(request => request.body);

    expect(first).toEqual({
      messaging_product: 'whatsapp',
      recipient: 'US.1',
      type: 'interactive',
      interactive: { body: { text: 'Pick one' }, type: 'button', action: { buttons: [{ type: 'reply', reply: { id: 'c1.d.0', title: 'Cut' } }, { type: 'reply', reply: { id: 'c1.d.1', title: 'Wash' } }] } },
      biz_opaque_callback_data: 'delivery-1',
    });
    expect(second.interactive).toEqual({ body: { text: 'Pick one' }, type: 'list', action: { button: 'Choose', sections: [{ rows: [{ id: 'c1.d.0', title: 'Cut' }, { id: 'c1.d.1', title: 'Wash' }] }] } });
  });

  it('turns only a definite refusal of controls into a retry', async () => {
    meta.state.reply = () => ({ status: 400, body: { error: { code: 100 } } });

    expect(await send(buttons)).toEqual({ kind: 'retry', code: 100 });
    expect(await send()).toEqual({ kind: 'failed', code: 100 });

    meta.state.reply = () => ({ status: 500 });

    expect(await send(buttons)).toEqual({ kind: 'unknown', code: null });

    meta.state.reply = () => ({ status: 400, body: { error: { code: 131047 } } });

    expect(await send(buttons)).toEqual({ kind: 'window_closed', code: 131047 });
  });
});
