// ADR-012 Phase 6 (6D-1): native interactions from Core's reply to the customer's tap.
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { connection } from '@/libs/DB';

import type { MetaReply, MetaRequest, User } from './whatsapp.fixtures';
import { captureConsole, database, entry, fakeMeta, isolated, payload, secretDirectory, text, user } from './whatsapp.fixtures';
import { ingest } from './whatsappIngress';
import { createMetaClient } from './whatsappMeta';
import { ABANDONED_REPLY, STALE_TAP_REPLY, UNSUPPORTED_REPLY, WITHHELD_REPLY } from './whatsappOutgoing';
import { ATTEMPTS, claimDelivery, claimEvent, reapLeases, sendDelivery } from './whatsappQueue';
import { runTurn } from './whatsappTurn';

describe.skipIf(!isolated)('whatsApp native interactions on PostgreSQL', () => {
  let db: ReturnType<typeof database>;
  let secrets: Awaited<ReturnType<typeof secretDirectory>>;
  let meta: Awaited<ReturnType<typeof fakeMeta>>;
  let core: Awaited<ReturnType<typeof fakeMeta>>;
  let echoed: Awaited<ReturnType<typeof fakeMeta>>['state']['reply'];
  let ordinal = 0;
  let sendStatus: number[] = [];
  let receipt: Record<string, unknown> = {};
  let answer = '';
  let kind = 'ai';
  // null is Core without DIALOGCART_SERVICE_IMAGES: no reply carries a presentation.
  let options: string[] | null = null;
  // A webchat visitor's create recap, in place of options.
  let recapReply = false;
  let onSend: (() => Promise<void>) | null = null;

  const LABELS = ['Haircut', 'Wash'];

  function fakeCore(request: MetaRequest): MetaReply | Promise<MetaReply> {
    const body = request.body;
    if (request.url.endsWith('/history')) {
      // Like Core, a presentation goes only to a read that names a channel.
      const offered = recapReply
        ? { kind: 'confirm', operation: 'create', recap: true, reference: 'r1', labels: ['Confirm appointment'] }
        : options ? { kind: 'options', reference: 'r1', options } : undefined;
      const presentation = body.channel ? offered : undefined;
      return { body: { messages: [{ ordinal: body.after + 1, kind, body: answer, presentation }] } };
    }
    const failure = sendStatus.shift();
    const reply = async (): Promise<MetaReply> => {
      await onSend?.();
      if (failure) {
        return { status: failure };
      }
      ordinal += 2;
      return { body: { revision: ordinal, input: ordinal - 1, reply: ordinal, withhold: false, ...receipt } };
    };
    return reply();
  }

  beforeAll(async () => {
    secrets = await secretDirectory();
    meta = await fakeMeta();
    core = await fakeMeta();
    echoed = meta.state.reply;
    core.state.reply = fakeCore;
    vi.stubEnv('DIALOGCART_WHATSAPP_SECRET_DIR', secrets.dir);
    db = database();

    expect((await connection.query('SELECT current_user AS name')).rows[0].name).toBe('dcart_app');
  });

  beforeEach(async () => {
    captureConsole();
    vi.stubEnv('WHATSAPP_NATIVE_INTERACTIONS', '1');
    vi.stubEnv('DIALOGCART_ASSISTANCE_TENANTS', '');
    vi.stubEnv('DIALOGCART_ASSISTANCE_DRAIN_TENANTS', '');
    vi.stubEnv('DIALOGCART_LOCAL_DEVELOPMENT', '1');
    vi.stubEnv('CORE_BASE_URL', core.url);
    vi.stubEnv('COMMERCE_TO_CORE_CHAT_KEY', 'ab'.repeat(32));
    vi.stubEnv('WHATSAPP_RESTRICTED_POLICY', JSON.stringify({ version: 1, fields: ['card_number'] }));
    vi.stubEnv('WHATSAPP_NOTICE', JSON.stringify({ version: 'n1', text: 'the notice' }));
    await db.clear();
    meta.requests.splice(0);
    core.requests.splice(0);
    meta.state.reply = echoed;
    [sendStatus, receipt, kind, onSend, recapReply] = [[], {}, 'ai', null, false];
    options = LABELS;
    answer = 'Which one: Haircut or Wash?';
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await meta?.close();
    await core?.close();
    await db?.operator.end();
  });

  type Target = Awaited<ReturnType<ReturnType<typeof database>['endpoint']>>;
  type Offer = { ids: string[]; titles: string[] };

  const deliver = (target: Target, ...messages: unknown[]) => ingest(target.appRef, payload(entry(target, { messages })));
  const due = () => db.rows('UPDATE whatsapp_events SET available_at=clock_timestamp() - interval \'1 second\'');
  const turn = async () => {
    await due();
    const claim = await claimEvent();

    expect(claim).not.toBeNull();

    return runTurn(claim!);
  };
  // Sends everything due and returns what Meta received since the last call.
  const flush = async () => {
    const client = createMetaClient({ baseUrl: meta.url, timeoutMs: 1000 });
    for (let claim = await claimDelivery(); claim; claim = await claimDelivery()) {
      await sendDelivery(claim, client);
    }
    return meta.requests.splice(0).map(request => request.body);
  };
  const bodies = (sent: any[]) => sent.map(body => (body.type === 'text' ? body.text.body : body.interactive.body.text) as string);
  const sends = () => core.requests.filter(request => request.url.endsWith('/send')).map(request => request.body);
  const events = () => db.rows('SELECT state, outcome, attempts, dispatch_count AS dispatched FROM whatsapp_events ORDER BY seq');
  const replies = () => db.rows('SELECT id, state, unaltered, content IS NULL AS cleared FROM whatsapp_deliveries WHERE reply_ordinal IS NOT NULL ORDER BY reply_ordinal, part');
  const say = async (target: Target, from: User, body: string) => {
    await deliver(target, text(from, body));
    return turn();
  };
  const tapMessage = (from: User, id: string, title: string, type = 'button_reply') => (
    { ...text(from, 'x'), type: 'interactive', text: undefined, interactive: { type, [type]: { id, title } } });
  const tap = async (target: Target, from: User, id: string, title: string) => {
    await deliver(target, tapMessage(from, id, title));
    return turn();
  };
  const controls = (sent: any[]): Offer => {
    const { action } = sent.find(body => body.type === 'interactive')!.interactive;
    const rows = action.buttons ? action.buttons.map((button: any) => button.reply) : action.sections[0].rows;
    return { ids: rows.map((row: any) => row.id), titles: rows.map((row: any) => row.title) };
  };

  async function start(name: string) {
    return { target: await db.endpoint(), from: user(name) };
  }

  // A conversation whose latest reply offers LABELS as buttons.
  async function offered(name: string) {
    const conversation = await start(name);
    await say(conversation.target, conversation.from, 'book');
    const offer = controls(await flush());
    core.requests.splice(0);
    return { ...conversation, ...offer };
  }

  async function expectStale(target: Target, from: User, id: string) {
    core.requests.splice(0);

    expect(await tap(target, from, id, 'Haircut')).toBe('settled');
    expect(sends()).toEqual([]);
    expect(bodies(await flush())).toContain(STALE_TAP_REPLY);
  }

  async function expectAbandoned(target: Target, from: User, id: string) {
    core.requests.splice(0);

    expect(await tap(target, from, id, 'Haircut')).toBe('settled');
    expect(sends()).toEqual([]);
    expect(bodies(await flush())).toContain(ABANDONED_REPLY);
  }

  it('sends Core\'s options as buttons from encrypted content, cleared once sent', async () => {
    const { target, from } = await start('native-offer');
    await say(target, from, 'book');
    const stored = await db.rows('SELECT content FROM whatsapp_deliveries WHERE reply_ordinal IS NOT NULL');

    expect(Buffer.from(stored[0]!.content).includes('Haircut')).toBe(false);
    expect(core.requests.find(request => request.url.endsWith('/history'))!.body.channel).toBe('whatsapp');

    const sent = await flush();
    const [reply] = await replies();

    expect(sent.map(body => body.type)).toEqual(['text', 'interactive']);
    expect(sent[1].interactive.body.text).toBe(answer);
    expect(controls(sent)).toEqual({ ids: [`c1.${reply!.id}.0`, `c1.${reply!.id}.1`], titles: LABELS });
    expect(reply).toMatchObject({ unaltered: true, cleared: true });
  });

  it('sends four options as a list, and takes its reply', async () => {
    const { target, from } = await start('native-list');
    options = ['One', 'Two', 'Three', 'Four'];
    answer = options.join(', ');
    await say(target, from, 'book');
    const sent = await flush();

    expect(sent[1].interactive.type).toBe('list');

    core.requests.splice(0);
    await deliver(target, tapMessage(from, controls(sent).ids[2]!, 'Three', 'list_reply'));

    expect(await turn()).toBe('settled');
    expect(sends().map(body => body.text)).toEqual(['Three']);
  });

  it('when off, sends plain text, names its channel and reads a tap as unsupported', async () => {
    vi.stubEnv('WHATSAPP_NATIVE_INTERACTIONS', '');
    const { target, from } = await start('native-off');
    await say(target, from, 'book');

    expect((await flush()).map(body => body.type)).toEqual(['text', 'text']);
    expect(core.requests.find(request => request.url.endsWith('/history'))!.body.channel).toBe('whatsapp');

    core.requests.splice(0);
    await tap(target, from, `c1.${(await replies())[0]!.id}.0`, 'Haircut');

    expect(sends()).toEqual([]);
    expect(bodies(await flush())).toEqual([UNSUPPORTED_REPLY]);
  });

  it('resolves a tap stored while on after the flag is turned off', async () => {
    const { target, from, ids } = await offered('native-rollback');
    await deliver(target, tapMessage(from, ids[0]!, 'Haircut'));
    vi.stubEnv('WHATSAPP_NATIVE_INTERACTIONS', '');

    expect(await turn()).toBe('settled');
    expect(sends().map(body => body.text)).toEqual(['Haircut']);
  });

  it('a current tap is one Core turn with its title, and no marker reaches Core', async () => {
    const { target, from, ids } = await offered('native-tap');
    answer = 'Done';
    options = null;

    expect(await tap(target, from, ids[1]!, 'Wash')).toBe('settled');
    expect(sends().map(body => body.text)).toEqual(['Wash']);
    expect(bodies(await flush())).toEqual(['Done']);
  });

  it('offers a create recap one Confirm button, and its tap names the recap to Core', async () => {
    recapReply = true;
    answer = 'Haircut tomorrow at 10. Would you like me to go ahead?';
    const { target, from, ids, titles } = await offered('native-recap');
    const recap = ordinal;

    expect(titles).toEqual(['Confirm appointment']);
    expect(await tap(target, from, ids[0]!, 'Confirm appointment')).toBe('settled');
    // Only WhatsApp has written this conversation, and Core is still told which reply was tapped.
    expect(sends()).toMatchObject([{ text: 'Confirm appointment', tapped: recap }]);

    await flush();
    await expectStale(target, from, ids[0]!);
  });

  it('sends a create recap as plain text when off', async () => {
    vi.stubEnv('WHATSAPP_NATIVE_INTERACTIONS', '');
    recapReply = true;
    const { target, from } = await start('native-recap-off');
    await say(target, from, 'book');

    expect((await flush()).map(body => body.type)).toEqual(['text', 'text']);
  });

  it('the same button twice acts once', async () => {
    const { target, from, ids } = await offered('native-twice');
    await tap(target, from, ids[0]!, 'Haircut');
    await flush();

    await expectStale(target, from, ids[0]!);
  });

  it('a label that reads "new chat" is sent to Core, not obeyed', async () => {
    const { target, from, ids } = await offered('native-label');

    expect(await tap(target, from, ids[0]!, 'New chat')).toBe('settled');
    expect(sends().map(body => body.text)).toEqual(['New chat']);
  });

  it('a tap from before "new chat" is stale, also at an equal reply ordinal', async () => {
    const { target, from, ids } = await offered('native-newchat');
    await say(target, from, 'new chat');
    await flush();
    await expectStale(target, from, ids[0]!);

    ordinal = 0;
    await say(target, from, 'book');
    await flush();

    await expectStale(target, from, ids[0]!);
  });

  it('a tap is stale in another thread, endpoint or organization, or for an unknown delivery', async () => {
    const { target, from, ids } = await offered('native-scope');

    await expectStale(target, user('native-other'), ids[0]!);
    await expectStale(await db.endpoint(), from, ids[0]!);
    await expectStale(await db.endpoint({ org: 2 }), from, ids[0]!);
    await expectStale(target, from, `c1.${randomUUID()}.0`);
    await db.rows('DELETE FROM whatsapp_deliveries');
    await expectStale(target, from, ids[0]!);
  });

  it('an expired grant is renewed and the tap still counts; a replaced one does not', async () => {
    const { target, from, ids } = await offered('native-expired');
    await db.rows('UPDATE chat_visitor_grants SET issued_at=issued_at - interval \'2 hours\', expires_at=clock_timestamp() - interval \'1 hour\' WHERE thread_id IS NOT NULL');

    expect(await tap(target, from, ids[0]!, 'Haircut')).toBe('settled');
    expect(sends().map(body => body.text)).toEqual(['Haircut']);

    const next = controls(await flush());
    await db.rows('UPDATE chat_installations SET revision=gen_random_uuid() WHERE id=$1', [target.installationId]);

    await expectStale(target, from, next.ids[0]!);
  });

  it.each([409, 400])('after a %i the tap is checked again, and resubmitted while still current', async (status) => {
    const still = await offered(`native-again-${status}`);
    sendStatus = [status];

    expect(await tap(still.target, still.from, still.ids[0]!, 'Haircut')).toBe('released');
    expect((await events()).at(-1)).toMatchObject({ dispatched: 0 });
    expect(await turn()).toBe('settled');
    expect(sends().map(body => body.text)).toEqual(['Haircut', 'Haircut']);

    await flush();
    const changed = await offered(`native-changed-${status}`);
    sendStatus = [status];
    await tap(changed.target, changed.from, changed.ids[0]!, 'Haircut');
    await db.rows('UPDATE whatsapp_deliveries SET unaltered=false WHERE id=$1', [changed.ids[0]!.split('.')[1]]);
    core.requests.splice(0);

    expect(await turn()).toBe('settled');
    expect(sends()).toEqual([]);
    expect(bodies(await flush())).toEqual([STALE_TAP_REPLY]);
  });

  it('once dispatched, the same identity and title are sent again without the check', async () => {
    const { target, from, ids } = await offered('native-dispatched');
    sendStatus = [500];

    expect(await tap(target, from, ids[0]!, 'Haircut')).toBe('released');

    await db.rows('UPDATE whatsapp_deliveries SET unaltered=false WHERE id=$1', [ids[0]!.split('.')[1]]);

    expect(await turn()).toBe('settled');
    expect(sends().map(body => body.text)).toEqual(['Haircut', 'Haircut']);
    expect(sends()[1].retry).toBe(sends()[0].retry);
  });

  it('a crash before dispatch is checked on the next claim; one after it resubmits', async () => {
    const lapse = () => db.rows('UPDATE whatsapp_events SET lease_until=clock_timestamp() - interval \'1 second\' WHERE state=\'claimed\'');
    const { target, from, ids } = await offered('native-crash');
    await deliver(target, tapMessage(from, ids[0]!, 'Haircut'));
    await due();
    await claimEvent();
    await lapse();
    await reapLeases();
    onSend = async () => {
      await db.rows('UPDATE whatsapp_events SET lease_token=$1 WHERE state=\'claimed\'', [randomUUID()]);
    };

    expect(await turn()).toBe('lost');

    onSend = null;
    await lapse();
    await reapLeases();

    expect(await turn()).toBe('settled');
    expect(sends().map(body => body.text)).toEqual(['Haircut', 'Haircut']);
    expect(sends()[1].retry).toBe(sends()[0].retry);
  });

  it('a first dispatch that finds the conversation gone leaves the tap stale', async () => {
    const { target, from, ids } = await offered('native-gone');
    sendStatus = [410];

    expect(await tap(target, from, ids[0]!, 'Haircut')).toBe('released');
    expect(await turn()).toBe('settled');
    expect(sends()).toHaveLength(1);
    expect(bodies(await flush())).toEqual([STALE_TAP_REPLY]);
  });

  it('after a system notice the next tap is abandoned without a send', async () => {
    const { target, from, ids } = await offered('native-system');
    kind = 'system';
    await say(target, from, 'hello');
    await flush();

    await expectAbandoned(target, from, ids[0]!);
  });

  it('after a failed event the next tap is abandoned without a send', async () => {
    const { target, from, ids } = await offered('native-failed');
    sendStatus = [500];
    await say(target, from, 'hello');
    await db.rows('UPDATE whatsapp_events SET state=\'done\', outcome=\'failed\', content=NULL, content_key_id=NULL, lease_token=NULL, lease_until=NULL WHERE state=\'pending\'');

    await expectAbandoned(target, from, ids[0]!);
  });

  it.each([['failed', { failed: 'no' }], ['reply-null', { reply: null }], ['exhausted', {}]])('after a turn ends in %s, an older button does nothing', async (name, answered) => {
    const { target, from, ids } = await offered(`native-end-${name}`);
    receipt = answered;
    sendStatus = name === 'exhausted' ? [500] : [];
    await deliver(target, text(from, 'hello'));
    if (name !== 'failed') {
      await db.rows('UPDATE whatsapp_events SET attempts=$1 WHERE state=\'pending\'', [ATTEMPTS - 1]);
    }

    expect(await turn()).toBe('settled');
    expect(bodies(await flush())).toContain(ABANDONED_REPLY);

    receipt = {};

    await expectStale(target, from, ids[0]!);
  });

  it.each([
    ['withheld', () => {
      receipt = { withhold: true };
    }, () => [WITHHELD_REPLY]],
    ['masked', () => {
      answer = 'card 4111 1111 1111 1111';
    }, () => ['card **** 11']],
    ['split', () => {
      answer = `${'x'.repeat(4090)}\n\nHaircut or Wash`;
    }, () => ['x'.repeat(4090), 'Haircut or Wash']],
    ['duplicate', () => {
      options = ['Wash', 'Wash'];
    }, () => [answer]],
  ])('a %s reply is plain text and makes older buttons stale', async (name, change, expected) => {
    const { target, from, ids } = await offered(`native-plain-${name}`);
    change();
    await say(target, from, 'more');
    const sent = await flush();

    expect(sent.map(body => body.type)).toEqual(sent.map(() => 'text'));
    expect(bodies(sent)).toEqual(expected());

    await expectStale(target, from, ids[0]!);
  });

  it('without Core service images the reply is its own text, with every label in order', async () => {
    options = null;
    const { target, from } = await start('native-images-off');
    await say(target, from, 'book');
    const sent = await flush();

    expect(sent.map(body => body.type)).toEqual(['text', 'text']);
    expect(bodies(sent)[1]).toBe(answer);
  });

  it('a blank reply still replaces the latest, so an older button is stale', async () => {
    const { target, from, ids } = await offered('native-blank');
    answer = '   ';
    options = null;

    expect(await say(target, from, 'more')).toBe('settled');
    expect(await flush()).toEqual([]);
    expect((await replies()).at(-1)).toMatchObject({ state: 'expired', unaltered: false, cleared: true });

    await expectStale(target, from, ids[0]!);
  });

  it('a reply that failed to send leaves older buttons stale, and typing still works', async () => {
    const { target, from, ids } = await offered('native-unsent');
    options = null;
    await say(target, from, 'more');
    meta.state.reply = () => ({ status: 400, body: { error: { code: 100 } } });
    await flush();
    meta.state.reply = echoed;

    expect((await replies()).at(-1)).toMatchObject({ state: 'failed' });

    await expectStale(target, from, ids[0]!);
    core.requests.splice(0);
    await say(target, from, 'Haircut');

    expect(sends().map(body => body.text)).toEqual(['Haircut']);
  });

  it('retries refused buttons once as the same text', async () => {
    const { target, from } = await start('native-refused');
    await say(target, from, 'book');
    meta.state.reply = request => request.body.type === 'interactive'
      ? { status: 400, body: { error: { code: 100 } } }
      : echoed(request);
    const first = await flush();
    await db.rows('UPDATE whatsapp_deliveries SET available_at=clock_timestamp() - interval \'1 second\' WHERE state=\'pending\'');
    const second = await flush();

    expect(first.map(body => body.type)).toEqual(['text', 'interactive']);
    expect(second.map(body => body.type)).toEqual(['text']);
    expect(bodies(second)).toEqual([answer]);
    expect((await replies())[0]).toMatchObject({ state: 'accepted' });
  });

  it('never resends buttons whose outcome is unknown', async () => {
    const { target, from } = await start('native-unknown');
    await say(target, from, 'book');
    meta.state.reply = request => request.body.type === 'interactive' ? { status: 500 } : echoed(request);
    await flush();
    await db.rows('UPDATE whatsapp_deliveries SET available_at=clock_timestamp() - interval \'1 second\'');

    expect(await flush()).toEqual([]);
    expect((await replies())[0]).toMatchObject({ state: 'unknown' });
  });

  it.each([['policy', 'WHATSAPP_RESTRICTED_POLICY', ''], ['assistance', 'DIALOGCART_ASSISTANCE_TENANTS', '1']])('sends no tap to Core while gated by %s', async (name, variable, value) => {
    const { target, from, ids } = await offered(`native-gate-${name}`);
    vi.stubEnv(variable, value);

    // Assistance is gated at the claim itself; policy at the turn.
    if (name === 'assistance') {
      await deliver(target, tapMessage(from, ids[0]!, 'Haircut'));
      await due();

      expect(await claimEvent()).toBeNull();
    } else {
      expect(await tap(target, from, ids[0]!, 'Haircut')).toBe('released');
    }

    expect(core.requests).toEqual([]);
  });
});
