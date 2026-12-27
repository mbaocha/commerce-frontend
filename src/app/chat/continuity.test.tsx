import { execFileSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { act, fireEvent, render, waitFor, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import ChatFrame from './page';

// Approval limitation 7: what the page tells Commerce about whether anything was lost since Core's last
// reply to this browser. Two page instances share one storage and one lock.
vi.mock('@/components/RecoveryView', () => ({ RecoveryView: () => null }));
vi.mock('@/components/VisitorOptions', () => ({ VisitorOptions: () => null }));
vi.mock('@/components/VoiceTranscript', () => ({ VoiceTranscript: () => null }));
vi.mock('./ReviewEntry', () => ({ ReviewEntry: () => null }));

const shop = 'https://shop.example';
const chatKey = 'dc-chat-inst-1';
const oldKey = 'dc-slot-inst-1';
const entryKey = 'dc-reply-inst-1';
const markerKey = 'dc-sent-inst-1';

type Row = { ordinal: number; kind: string; body: string };
type Body = Record<string, any>;
// What the server does with the next send: answer it, never get it, get it and lose the response, refuse
// its content, or accept it without a reply yet.
type Fate = 'reply' | 'unsent' | 'unheard' | 'refused' | 'waiting';

let rows: Row[];
let others: string | undefined;
let waiting: { retry: string; input: number } | undefined;
let fate: Fate[];
let sends: Body[];
let histories: Body[];
let recorded: Set<string>;
let accepted: Map<string, { revision: number; input: number; reply: number | null }>;
let locks: Map<string, Promise<unknown>>;
let lockNames: string[];

const add = (kind: string, body: string) => {
  rows = [...rows, { ordinal: rows.length + 1, kind, body }];
  return rows.length;
};

function answer(body: Body): [number, object] {
  if (body.action === 'site') {
    return [200, { name: 'Shop' }];
  }
  if (body.action.endsWith('history')) {
    histories.push(body);
    const told = (body.markers ?? []).map((item: Body) => item.attempt);
    told.forEach((id: string) => recorded.add(id));
    return [200, { messages: rows, revision: 1, control: 'ai', read: 0, unread: false, pending: waiting, others, recorded: told.length ? told : undefined }];
  }
  if (!body.action.endsWith('send')) {
    return [200, {}];
  }
  sends.push(body);
  const next = fate.shift() ?? 'reply';
  if (next === 'unsent') {
    throw new TypeError('offline');
  }
  recorded.add(body.attempt);
  if (next === 'refused') {
    return [200, { rejected: 'Please shorten your message.' }];
  }
  let receipt = accepted.get(body.retry);
  if (!receipt) {
    const input = add('visitor', body.text);
    receipt = next === 'waiting' ? { revision: 1, input, reply: null } : { revision: 1, input, reply: add('ai', `Reply to ${body.text}`) };
    if (next === 'waiting') {
      waiting = { retry: body.retry, input };
    }
    accepted.set(body.retry, receipt);
  }
  if (next === 'unheard') {
    throw new TypeError('connection lost');
  }
  return [200, receipt];
}

beforeEach(() => {
  rows = [];
  add('visitor', 'Hello');
  add('ai', 'Hi, how can I help?');
  others = 'v1';
  waiting = undefined;
  fate = [];
  sends = [];
  histories = [];
  recorded = new Set();
  accepted = new Map();
  locks = new Map();
  lockNames = [];
  const top = { postMessage: vi.fn() };
  vi.stubGlobal('parent', top);
  vi.stubGlobal('top', top);
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    const [status, data] = answer(JSON.parse(String(init.body)));
    return new Response(JSON.stringify(data), { status });
  }));
  // One holder per name at a time, as the browser gives.
  Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: (name: string, run: () => Promise<unknown>) => {
    lockNames.push(name);
    const held = (locks.get(name) ?? Promise.resolve()).then(run);
    locks.set(name, held.catch(() => {}));
    return held;
  } } });
  localStorage.setItem(chatKey, 'slot-1');
  window.history.pushState({}, '', `/chat?origin=${encodeURIComponent(shop)}&installation=inst-1`);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  window.history.pushState({}, '', '/');
});

// One browser tab: its own page instance over the shared storage.
async function open(Frame: () => React.ReactNode = ChatFrame) {
  const view = render(<Frame />);
  const event = new MessageEvent('message', { data: 'dc-embed', origin: shop });
  Object.defineProperty(event, 'source', { value: window.parent });
  act(() => {
    window.dispatchEvent(event);
  });
  const tab = within(view.container);
  fireEvent.click(await tab.findByRole('button', { name: 'Open chat' }));
  await tab.findByText('Hi, how can I help?');
  const idle = () => waitFor(() => expect(tab.queryByText('Connecting…')).not.toBeInTheDocument());
  await idle();
  const press = async (name: string) => {
    const button = await tab.findByRole('button', { name });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    await idle();
  };
  return {
    tab,
    press,
    close: view.unmount,
    async say(text: string) {
      fireEvent.change(tab.getByRole('textbox', { name: 'Message' }), { target: { value: text } });
      await press('Send');
    },
    retry: () => press('Retry same message'),
  };
}

const last = () => sends.at(-1)!;
const entry = () => JSON.parse(localStorage.getItem(entryKey) ?? 'null');
const markers = () => JSON.parse(localStorage.getItem(markerKey) ?? '[]') as Body[];

describe('a new message', () => {
  it('is continuous only after this browser received the last message as its own reply', async () => {
    const chat = await open();
    await chat.say('book me in');

    expect(last()).toMatchObject({ continuous: false });
    expect(last()).not.toHaveProperty('others');
    expect(last()).not.toHaveProperty('composed_at_ordinal');
    expect(entry()).toEqual({ slot: 'slot-1', ordinal: 4, others: 'v1' });
    expect(markers()).toEqual([]);

    await chat.say('yes');

    expect(last()).toMatchObject({ continuous: true, others: 'v1', composed_at_ordinal: 4 });
  });

  it('keeps the original composition ordinal when a different tab advances shared memory', async () => {
    const first = await open();
    const other = await open();
    await first.say('start');
    fireEvent.change(first.tab.getByRole('textbox', { name: 'Message' }), { target: { value: 'y' } });
    await other.say('change the time');

    expect(entry().ordinal).toBe(6);

    await first.say('yes');

    expect(last()).toMatchObject({ continuous: true, composed_at_ordinal: 4 });
  });

  it('sends the value saved before the previous send, never the one just loaded', async () => {
    const chat = await open();
    await chat.say('book me in');
    // Something was received elsewhere after that send.
    others = 'v2';
    await chat.say('yes');

    expect(last()).toMatchObject({ continuous: true, others: 'v1' });
    expect(entry()).toMatchObject({ others: 'v2' });
  });

  it('is not continuous after a staff message or another browser\'s message follows the reply', async () => {
    const chat = await open();
    await chat.say('book me in');
    add('staff', 'One moment');
    await chat.say('yes');

    expect(last().continuous).toBe(false);
  });

  it('is not continuous after a message that never arrived, before or after a reload', async () => {
    const chat = await open();
    await chat.say('book me in');
    fate = ['unsent'];
    await chat.say('change it');
    const lost = last();
    chat.close();

    expect(markers()).toEqual([{ slot: 'slot-1', retry: lost.retry, attempt: lost.attempt }]);

    histories = [];
    const again = await open();

    expect(histories[0]!.markers).toEqual([{ retry: lost.retry, attempt: lost.attempt }]);
    expect(markers()).toEqual([]);

    await again.say('yes');

    expect(last()).toMatchObject({ continuous: false });
  });

  it('keeps a marker until a reply to its retry identity or a confirmation, ten at most', async () => {
    localStorage.setItem(markerKey, JSON.stringify(Array.from({ length: 10 }, (_, index) => ({ slot: 'other', retry: `r${index}`, attempt: `a${index}` }))));
    const chat = await open();
    fate = ['unsent'];
    await chat.say('one');

    expect(markers()).toHaveLength(10);
    expect(markers()[0]).toMatchObject({ retry: 'r1' });
    expect(markers()[9]).toMatchObject({ retry: last().retry });
  });

  it('reports an unconfirmed attempt with the next send, and each retry press is a new attempt', async () => {
    const chat = await open();
    fate = ['unsent', 'unsent'];
    await chat.say('change it');
    const first = last();
    // The page reloads nothing before a retry, so the earlier attempt goes with it.
    await chat.retry();

    expect(last().retry).toBe(first.retry);
    expect(last().attempt).not.toBe(first.attempt);
    expect(last().markers).toEqual([{ retry: first.retry, attempt: first.attempt }]);
    expect(markers()).toEqual([{ slot: 'slot-1', retry: first.retry, attempt: last().attempt }]);

    await chat.retry();

    expect(markers()).toEqual([]);
  });

  it('leaves the entry alone when the page never sends the message', async () => {
    const chat = await open();
    await chat.say('book me in');
    const held = localStorage.getItem(entryKey);
    fireEvent.change(chat.tab.getByRole('textbox', { name: 'Message' }), { target: { value: 'x'.repeat(5000) } });
    fireEvent.submit(chat.tab.getByRole('textbox', { name: 'Message' }).closest('form')!);

    expect(sends).toHaveLength(1);
    expect(localStorage.getItem(entryKey)).toBe(held);
  });

  it('is not continuous after the server refused the content of the one before', async () => {
    const chat = await open();
    await chat.say('book me in');
    fate = ['refused'];
    await chat.say('too much');
    await chat.say('yes');

    expect(last().continuous).toBe(false);
  });

  it('keeps the second loss counted after the first of two lost messages is retried and answered', async () => {
    const first = await open();
    const second = await open();
    await first.say('book me in');
    fate = ['unsent', 'unsent'];
    await first.say('yes');
    const one = last();
    await second.say('change the day');
    const two = last();
    await first.retry();

    expect(last()).toMatchObject({ retry: one.retry, continuous: false });
    expect([recorded.has(one.attempt), recorded.has(two.attempt)]).toEqual([true, true]);
    expect(entry()).not.toHaveProperty('ordinal');

    await first.say('yes');

    expect(last().continuous).toBe(false);

    await first.say('yes');

    expect(last().continuous).toBe(true);
  });

  it('restates once, not twice, after a message answered on another channel', async () => {
    const chat = await open();
    await chat.say('book me in');
    add('visitor', 'On the other channel');
    add('ai', 'Answered there');
    others = 'v2';
    await chat.say('yes');

    expect(last()).toMatchObject({ continuous: false });

    await chat.say('yes');

    expect(last()).toMatchObject({ continuous: true, others: 'v2' });
  });
});

describe('a same-identity retry', () => {
  it('repeats what it was first sent with while its place in the entry is still its own', async () => {
    const chat = await open();
    await chat.say('book me in');
    // Received elsewhere before this message: it is first sent with the older saved value.
    others = 'v2';
    fate = ['unsent'];
    await chat.say('yes');

    expect(last()).toMatchObject({ continuous: true, others: 'v1' });

    const first = last();
    others = 'v3';
    await chat.retry();

    expect(last()).toMatchObject({ retry: first.retry, continuous: true, others: 'v1', composed_at_ordinal: 4 });

    await chat.say('thanks');

    // The retry's reply is the reply to the most recent new message, with the value loaded before it.
    expect(last()).toMatchObject({ continuous: true, others: 'v2' });
  });

  it('is not continuous when another tab\'s later message, itself continuous, holds the place', async () => {
    const first = await open();
    const second = await open();
    await first.say('book me in');
    fate = ['unsent'];
    await first.say('yes');
    const stuck = last();
    await second.say('hello again');
    fate = ['unsent'];
    await second.say('change the day');

    expect(last().continuous).toBe(true);

    await first.retry();

    expect(last()).toMatchObject({ retry: stuck.retry, continuous: false });
    expect(last()).not.toHaveProperty('others');
    expect(last()).not.toHaveProperty('composed_at_ordinal');
  });

  it('is not continuous once another tab has sent a new message, and writes no entry', async () => {
    const first = await open();
    const second = await open();
    await first.say('book me in');
    fate = ['unsent'];
    await first.say('yes');
    const stuck = last();
    fate = ['unheard'];
    await second.say('change the day');

    expect(last().continuous).toBe(false);

    const held = localStorage.getItem(entryKey);
    await first.retry();

    expect(last()).toMatchObject({ retry: stuck.retry, continuous: false });
    expect(last()).not.toHaveProperty('others');
    expect(entry()).not.toHaveProperty('ordinal');
    expect(JSON.parse(held!).retry).toBe(entry().retry);
  });

  it.each([
    ['nothing is there', () => localStorage.removeItem(entryKey)],
    ['the entry cannot be read', () => localStorage.setItem(entryKey, '{')],
  ])('is not continuous when %s', async (_name, break_) => {
    const chat = await open();
    await chat.say('book me in');
    fate = ['unsent'];
    await chat.say('yes');
    break_();
    await chat.retry();

    expect(last().continuous).toBe(false);
  });
});

describe('the entry and history', () => {
  it('is rebuilt from history with the value saved before the send, after a reload', async () => {
    const chat = await open();
    fate = ['unheard'];
    await chat.say('book me in');
    others = 'v2';
    waiting = undefined;
    chat.close();
    // The server identified the input as accepted and then answered it.
    const { input } = accepted.get(last().retry)!;
    const reply = rows.pop()!;
    waiting = { retry: last().retry, input };
    const again = await open();
    again.close();
    waiting = undefined;
    rows = [...rows, reply];
    const later = await open();

    expect(entry()).toEqual({ slot: 'slot-1', ordinal: reply.ordinal, others: 'v1' });

    await later.say('yes');

    expect(last()).toMatchObject({ continuous: true, others: 'v1' });
  });

  it('stays absent when the server gave no value before the send', async () => {
    others = undefined;
    const chat = await open();
    await chat.say('book me in');
    others = 'v2';
    await chat.say('yes');

    expect(last().continuous).toBe(false);
  });

  it('is left to a page that shows a reply another tab never saw', async () => {
    const chat = await open();
    fate = ['unheard'];
    await chat.say('book me in');
    chat.close();
    await open();

    // Nothing identified this input as accepted here, so this history writes nothing.
    expect(entry()).not.toHaveProperty('ordinal');
  });
});

describe('storage', () => {
  it('is not continuous once cleared, and keeps sending', async () => {
    const chat = await open();
    await chat.say('book me in');
    localStorage.removeItem(entryKey);
    await chat.say('yes');

    expect(last().continuous).toBe(false);
  });

  it('sends false and still sends when the entry cannot be written', async () => {
    const chat = await open();
    await chat.say('book me in');
    const write = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === entryKey || key === markerKey) {
        throw new DOMException('full', 'QuotaExceededError');
      }
      write.call(this, key, value);
    });
    await chat.say('yes');

    expect(last().continuous).toBe(false);
    expect(localStorage.getItem(entryKey)).toBeNull();

    await chat.say('again');

    expect(last().continuous).toBe(false);

    vi.restoreAllMocks();
    await chat.say('once more');
    await chat.say('yes');

    expect(last().continuous).toBe(true);
  });

  it('sends false while the entry cannot be read or removed', async () => {
    const chat = await open();
    await chat.say('book me in');
    const read = Storage.prototype.getItem;
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key: string) {
      if (key === entryKey) {
        throw new DOMException('blocked', 'SecurityError');
      }
      return read.call(this, key);
    });
    await chat.say('yes');

    expect(last().continuous).toBe(false);
  });
});

describe('the previous release\'s key', () => {
  it('is moved to the new key under the same lock name, taking the entry with it', async () => {
    const chat = await open();
    await chat.say('book me in');
    localStorage.setItem(oldKey, 'slot-1');
    await chat.say('yes');

    expect(last().continuous).toBe(false);
    expect(localStorage.getItem(oldKey)).toBeNull();
    expect(localStorage.getItem(chatKey)).toBe('slot-1');
    expect(new Set(lockNames)).toEqual(new Set([oldKey]));
  });

  it('is adopted when the new key is empty', async () => {
    localStorage.removeItem(chatKey);
    localStorage.setItem(oldKey, 'slot-1');
    await open();

    expect(localStorage.getItem(chatKey)).toBe('slot-1');
    expect(localStorage.getItem(oldKey)).toBeNull();
  });

  it('sends false for as long as it cannot be removed', async () => {
    const chat = await open();
    await chat.say('book me in');
    localStorage.setItem(oldKey, 'slot-1');
    const remove = Storage.prototype.removeItem;
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (this: Storage, key: string) {
      if (key !== oldKey) {
        remove.call(this, key);
      }
    });
    await chat.say('yes');

    expect(last().continuous).toBe(false);

    await chat.say('again');

    expect(last().continuous).toBe(false);
  });
});

// The page as it was before this change, taken from the repository it was built on.
const previous = (() => {
  try {
    return execFileSync('git', ['show', '012e2887:src/app/chat/page.tsx'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return undefined;
  }
})();

describe.skipIf(!previous)('a tab of the previous release beside this one', () => {
  const file = join(process.cwd(), 'src/app/chat/previousPage.generated.tsx');
  let Old: () => React.ReactNode;

  beforeAll(async () => {
    writeFileSync(file, previous!);
    const path = './previousPage.generated';
    Old = (await import(/* @vite-ignore */ path)).default;
  });

  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem(oldKey, 'slot-1');
  });

  afterAll(() => rmSync(file, { force: true }));

  it('loses a message before this page acts: the next "yes" here is not continuous', async () => {
    // What this browser held before a rollback and roll forward.
    localStorage.setItem(entryKey, JSON.stringify({ slot: 'slot-1', ordinal: 2, others: 'v1' }));
    const old = await open(Old);
    fate = ['unsent'];
    await old.say('change it');

    expect(last()).not.toHaveProperty('continuous');

    const fresh = await open();
    await fresh.say('yes');

    expect(last().continuous).toBe(false);
  });

  it('can send nothing once this page has acted, by text or from a reload of its chat', async () => {
    const old = await open(Old);
    const fresh = await open();
    await fresh.say('book me in');
    sends = [];
    await old.say('change it');

    expect(sends).toEqual([]);
    expect(old.tab.getByText('Chat access changed. Reconnect to continue.')).toBeInTheDocument();

    await fresh.say('yes');

    expect(last()).toMatchObject({ continuous: true });
  });

  it('finishes a send already in flight, and this page does not call the next message continuous', async () => {
    const old = await open(Old);
    fate = ['unsent'];
    const sending = old.say('change it');
    const fresh = await open();
    await sending;
    await fresh.say('yes');

    expect(last()).toMatchObject({ text: 'yes', continuous: false });
  });

  it('writing its key again takes the entry away again', async () => {
    const fresh = await open();
    await fresh.say('book me in');
    localStorage.setItem(oldKey, 'slot-1');
    await fresh.say('yes');

    expect(last().continuous).toBe(false);
  });
});
