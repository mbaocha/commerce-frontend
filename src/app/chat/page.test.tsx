import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import ChatFrame from './page';

vi.mock('@/components/RecoveryView', () => ({ RecoveryView: () => null }));
vi.mock('@/components/VisitorOptions', () => ({ VisitorOptions: () => null }));
vi.mock('@/components/VoiceTranscript', () => ({ VoiceTranscript: () => null }));
vi.mock('./ReviewEntry', () => ({ ReviewEntry: () => <span>Review entry</span> }));

const shop = 'https://shop.example';
const slot = 'dc-slot-inst-1';
const jwtFor = (seconds: number) => `aaa.${btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + seconds }))}.ccc`.replace(/=/g, '');
const token = jwtFor(3600);
type Control = 'ai' | 'waiting' | 'joined';
type Message = { ordinal: number; kind: 'visitor' | 'customer' | 'ai' | 'staff' | 'system'; body: string };
type Answer = [number, object];
type Sent = { action: string; body: Record<string, any>; auth: string | null };

let chat: { control: Control; revision: number; messages: Message[] };
let handlers: Record<string, (body: Record<string, any>) => Answer>;
let sent: Sent[];
const popup = { close: vi.fn() };

const ai = (): Message[] => [{ ordinal: 1, kind: 'customer', body: 'Hello' }, { ordinal: 2, kind: 'ai', body: 'Hi, how can I help?' }];
const snapshot = () => ({ messages: chat.messages, revision: chat.revision, control: chat.control, read: 0, unread: false });
const controls = () => sent.filter(item => item.action === 'customer-control');

function deliver(data: unknown, origin: string, source: unknown) {
  const event = new MessageEvent('message', { data, origin });
  Object.defineProperty(event, 'source', { value: source });
  act(() => {
    window.dispatchEvent(event);
  });
}

beforeEach(() => {
  sent = [];
  chat = { control: 'ai', revision: 3, messages: ai() };
  handlers = {
    'site': () => [200, { name: 'Shop' }],
    'check': () => [200, {}],
    'history': () => [200, snapshot()],
    'customer-identify': () => [200, {}],
    'customer-start': () => [200, { customer: true }],
    'customer-history': () => [200, snapshot()],
  };
  popup.close.mockReset();
  const top = { postMessage: vi.fn() };
  vi.stubGlobal('parent', top);
  vi.stubGlobal('top', top);
  vi.stubGlobal('open', vi.fn(() => popup));
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    sent.push({ action: body.action, body, auth: new Headers(init.headers).get('Authorization') });
    const [status, data] = handlers[body.action]?.(body) ?? [404, {}];
    return new Response(JSON.stringify(data), { status });
  }));
  Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: (_key: string, run: () => Promise<unknown>) => run() } });
  localStorage.setItem(slot, 'slot-1');
  window.history.pushState({}, '', `/chat?origin=${encodeURIComponent(shop)}&installation=inst-1`);
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  window.history.pushState({}, '', '/');
});

// Sign-in is ignored while the first connection is still running, so wait for the history to load.
async function signIn() {
  await screen.findByText('Hi, how can I help?');
  const start = await screen.findByRole('button', { name: 'Sign in' });
  await waitFor(() => expect(start).toBeEnabled());
  fireEvent.click(start);
  deliver({ type: 'dc-customer-token', jwt: token }, window.location.origin, popup);
  const use = await screen.findByRole('button', { name: 'Use my account for this chat' });
  await waitFor(() => expect(use).toBeEnabled());
  fireEvent.click(use);
}

async function embedded() {
  render(<ChatFrame />);
  deliver('dc-embed', shop, window.parent);
  fireEvent.click(await screen.findByRole('button', { name: 'Open chat' }));
  await signIn();
}

async function customer(control: Control, messages: Message[] = ai()) {
  chat = { control, revision: 3, messages };
  await embedded();
  await screen.findByText(/^(You’re signed in\.|This chat is with our staff)/);
  const handover = await screen.findByRole('button', { name: control === 'ai' ? 'Talk to a person' : 'Return to AI' });
  await waitFor(() => expect(handover).toBeEnabled());
  return handover;
}

const staffChat = (): Message[] => [...ai(), { ordinal: 3, kind: 'staff', body: 'Staff are here' }];
const failing = (): Answer => [500, {}];

describe('customer widget handover and return (P3-5, W1-W6)', () => {
  it('asks to talk to a person with the current revision and last seen message, then shows the waiting chat', async () => {
    handlers['customer-control'] = () => {
      chat = { control: 'waiting', revision: 4, messages: [...chat.messages, { ordinal: 3, kind: 'system', body: 'You asked for a person' }] };
      return [200, { revision: 4, ordinal: 3 }];
    };
    fireEvent.click(await customer('ai'));

    expect(await screen.findByRole('button', { name: 'Return to AI' })).toBeVisible();

    expect(controls()).toHaveLength(1);
    expect(controls()[0]!.auth).toBe(`Bearer ${token}`);
    expect(controls()[0]!.body).toMatchObject({ slot: 'slot-1', command: { action: 'takeover', revision: 3, seen: 2 } });
    expect(controls()[0]!.body.command.retry).toMatch(/^[\w-]{36}$/);
    expect(screen.getByText('Waiting for a team member')).toBeVisible();
  });

  it('keeps the same retry identity when an unknown outcome is retried', async () => {
    handlers['customer-control'] = () => failing();
    fireEvent.click(await customer('ai'));

    expect(await screen.findByText('We couldn’t confirm that. Retry the same action or refresh.')).toBeVisible();

    handlers['customer-control'] = () => {
      chat = { control: 'waiting', revision: 4, messages: [...chat.messages, { ordinal: 3, kind: 'system', body: 'You asked for a person' }] };
      return [200, { revision: 4, ordinal: 3 }];
    };
    fireEvent.click(screen.getByRole('button', { name: 'Retry same action' }));

    expect(await screen.findByRole('button', { name: 'Return to AI' })).toBeVisible();

    expect(controls()).toHaveLength(2);
    expect(controls()[1]!.body.command).toEqual(controls()[0]!.body.command);
    expect(screen.queryByRole('button', { name: 'Retry same action' })).not.toBeInTheDocument();
  });

  it('drops a held Return overtaken by a staff reply when messages are refreshed, and returns with the new last message (F1)', async () => {
    handlers['customer-control'] = () => failing();
    fireEvent.click(await customer('joined', staffChat()));
    const held = await screen.findByRole('button', { name: 'Retry same action' });

    expect(controls()[0]!.body.command).toMatchObject({ action: 'return', revision: 3, seen: 3 });
    expect(held).toBeVisible();

    chat.messages.push({ ordinal: 4, kind: 'staff', body: 'One more thing' });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh messages' }));
    await screen.findByText('One more thing');

    expect(screen.queryByRole('button', { name: 'Retry same action' })).not.toBeInTheDocument();

    handlers['customer-control'] = () => [200, { blocked: true }];
    fireEvent.click(await screen.findByRole('button', { name: 'Return to AI' }));
    await waitFor(() => expect(controls()).toHaveLength(2));

    expect(controls()[1]!.body.command).toMatchObject({ action: 'return', revision: 3, seen: 4 });
    expect(controls()[1]!.body.command.retry).not.toBe(controls()[0]!.body.command.retry);
  });

  it('keeps a held Return when a refresh shows the chat unchanged', async () => {
    handlers['customer-control'] = () => failing();
    await customer('joined', staffChat());
    fireEvent.click(screen.getByRole('button', { name: 'Return to AI' }));
    await screen.findByRole('button', { name: 'Retry same action' });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh messages' }));
    await screen.findByText('Signed in. Showing your saved conversation.');

    expect(screen.getByRole('button', { name: 'Retry same action' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Return to AI' })).not.toBeInTheDocument();
  });

  it('drops a held Return on a conflict when a staff reply moved the chat on', async () => {
    handlers['customer-control'] = () => [409, {}];
    await customer('joined', staffChat());
    chat.messages = [...staffChat(), { ordinal: 4, kind: 'staff', body: 'Newer staff reply' }];
    fireEvent.click(screen.getByRole('button', { name: 'Return to AI' }));
    await screen.findByText('Newer staff reply');

    expect(screen.getByText('The chat changed. Check the messages, then retry or refresh.')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Retry same action' })).not.toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Return to AI' })).toBeVisible();
  });

  it('keeps a held Return on a conflict when the history is unchanged', async () => {
    handlers['customer-control'] = () => [409, {}];
    await customer('joined', staffChat());
    fireEvent.click(screen.getByRole('button', { name: 'Return to AI' }));
    await screen.findByText('The chat changed. Check the messages, then retry or refresh.');

    expect(await screen.findByRole('button', { name: 'Retry same action' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Return to AI' })).not.toBeInTheDocument();
  });

  it('explains a blocked return and offers the control again', async () => {
    handlers['customer-control'] = () => [200, { blocked: true }];
    fireEvent.click(await customer('joined', staffChat()));
    await screen.findByText('AI can’t resume this chat right now.');

    expect(screen.queryByRole('button', { name: 'Retry same action' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Return to AI' })).toBeVisible();
  });

  it('clears the held command when the request is refused with a 403', async () => {
    handlers['customer-control'] = () => [403, {}];
    fireEvent.click(await customer('joined', staffChat()));
    await screen.findByText('That isn’t available for this chat right now.');

    expect(screen.queryByRole('button', { name: 'Retry same action' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Return to AI' })).toBeVisible();
  });
});

describe('customer-mode notice (D-P3, N1-N4)', () => {
  it('describes staff control and AI control differently, in the customer-note paragraph', async () => {
    await customer('joined', staffChat());
    const staff = screen.getByText('This chat is with our staff. Replies from them appear here, and you can reply below.');

    expect(staff).toHaveClass('customer-note');
    expect(screen.queryByText(/You’re signed in\. This conversation is saved/)).not.toBeInTheDocument();
  });

  it('shows the saved-conversation note while the AI is in control', async () => {
    await customer('ai');
    const note = screen.getByText('You’re signed in. This conversation is saved to your account. Sign out to start a new chat.');

    expect(note).toHaveClass('customer-note');
    expect(screen.queryByText(/This chat is with our staff/)).not.toBeInTheDocument();
  });

  it('offers typing, send and the voice hint to anonymous visitors and signed-in customers', async () => {
    render(<ChatFrame />);
    deliver('dc-embed', shop, window.parent);
    fireEvent.click(await screen.findByRole('button', { name: 'Open chat' }));

    expect(await screen.findByLabelText('Message')).toBeVisible();
    expect(screen.getByText('Voice input is unavailable. You can still type.')).toBeVisible();
    expect(screen.queryByText(/signed in/i)).not.toBeInTheDocument();

    await signIn();
    await screen.findByText(/You’re signed in\./);

    expect(screen.getByLabelText('Message')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Send' })).toBeVisible();
    expect(screen.getByText('Voice input is unavailable. You can still type.')).toBeVisible();
  });

  it('defines the customer-note style in the widget stylesheet (jsdom does not apply it; the visual check stays in browser acceptance)', () => {
    const css = readFileSync(join(__dirname, 'widget.css'), 'utf8');

    expect(css).toMatch(/\.dc-widget :is\([^)]*\.customer-note(?![\w-])[^)]*\)\s*\{[^}]*padding:[^}]*\}/);
  });
});

type Pending = { retry: string; input: number };
const refused = (status: number) => (): Answer => [status, {}];
const actions = (name: string) => sent.filter(item => item.action === name);
const unconfirmed = 'Your message wasn’t confirmed. Retry the same action or refresh.';
const again = 'Sign in again in the sign-in window.';
const checkFirst = 'Check the messages before sending it again.';
const retryMessage = () => screen.queryByRole('button', { name: 'Retry same message' });

async function press(name: string) {
  const button = await screen.findByRole('button', { name });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
}

async function type(text: string) {
  const input = screen.getByLabelText('Message');
  await waitFor(() => expect(input).not.toHaveAttribute('readonly'));
  fireEvent.change(input, { target: { value: text } });
  await press('Send');
}

async function sendRefused(status: number) {
  await customer('ai');
  handlers['customer-send'] = refused(status);
  await type('Book me in');
  await screen.findByRole('button', { name: 'Retry same message' });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh messages' })).toBeEnabled());
}

async function refresh() {
  const before = actions('customer-history').length;
  await press('Refresh messages');
  await waitFor(() => expect(actions('customer-history').length).toBeGreaterThan(before));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh messages' })).toBeEnabled());
}

const later = (ms: number) => {
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now + ms);
};

describe('signed-in conversation (ADR-012 B2)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps an invalid contact draft, then retries the captured number outside the message', async () => {
    await customer('ai');
    handlers['customer-send'] = refused(503);
    const field = screen.getByLabelText('Contact number for this booking (optional)');
    fireEvent.change(field, { target: { value: '123' } });
    await type('Book me in');

    expect(screen.getByText(/Enter the number with its country code/)).toBeVisible();
    expect(screen.getByLabelText('Message')).toHaveValue('Book me in');
    expect(actions('customer-send')).toHaveLength(0);

    fireEvent.change(field, { target: { value: '+44 (7700) 900-12.3' } });
    await press('Send');
    await press('Retry same message');
    await waitFor(() => expect(actions('customer-send')).toHaveLength(2));

    for (const call of actions('customer-send')) {
      expect(call.body).toMatchObject({ text: 'Book me in', contact_phone: '+447700900123' });
    }

    // Kept for the next send: a sign-in reply saves nothing on the server.
    expect(field).toHaveValue('+44 (7700) 900-12.3');
    expect(JSON.stringify(localStorage)).not.toContain('7700');
  });

  it('sends with the current revision and token, and forgets the retry identity on a receipt', async () => {
    await customer('ai');
    handlers['customer-send'] = (body) => {
      chat = { ...chat, revision: 4, messages: [...chat.messages, { ordinal: 3, kind: 'customer', body: body.text }, { ordinal: 4, kind: 'ai', body: 'Booked' }] };
      return [200, { reply: 'Booked', revision: 4, input: 3 }];
    };
    await type('Book me in');
    await screen.findByText('Booked');

    expect(actions('customer-send')[0]!.body).toMatchObject({ slot: 'slot-1', text: 'Book me in', revision: 3 });
    expect(actions('customer-send')[0]!.auth).toBe(`Bearer ${token}`);
    expect(retryMessage()).not.toBeInTheDocument();
    expect(actions('send')).toHaveLength(0);
  });

  it('omits a contact number cleared since the previous send', async () => {
    await customer('ai');
    handlers['customer-send'] = (body) => {
      chat = { ...chat, revision: chat.revision + 1, messages: [...chat.messages, { ordinal: chat.messages.length + 1, kind: 'customer', body: body.text }] };
      return [200, { reply: 'Noted', revision: chat.revision, input: chat.messages.length }];
    };
    const field = screen.getByLabelText('Contact number for this booking (optional)');
    fireEvent.change(field, { target: { value: '+44 7700 900123' } });
    await type('Book me in');
    await waitFor(() => expect(actions('customer-send')).toHaveLength(1));
    await waitFor(() => expect(field).not.toHaveAttribute('readonly'));
    fireEvent.change(field, { target: { value: '' } });
    await type('yes');
    await waitFor(() => expect(actions('customer-send')).toHaveLength(2));

    expect(actions('customer-send')[0]!.body).toMatchObject({ contact_phone: '+447700900123' });
    expect(actions('customer-send')[1]!.body).not.toHaveProperty('contact_phone');
  });

  it.each([false, true])('says a signed-in send continues the chat, linking %s, and sign-out forgets it', async (linking) => {
    handlers.site = () => [200, { name: 'Shop', linking }];
    handlers['link-status'] = () => [200, { joined: false, offered: false }];
    handlers['customer-history'] = () => [200, { ...snapshot(), others: 'v1' }];
    handlers['customer-end'] = () => [200, {}];
    await customer('ai');
    handlers['customer-send'] = (body) => {
      const input = chat.messages.length + 1;
      chat = { ...chat, messages: [...chat.messages, { ordinal: input, kind: 'customer', body: body.text }, { ordinal: input + 1, kind: 'ai', body: `Noted ${input}` }] };
      return [200, { revision: 3, input, reply: input + 1 }];
    };
    await type('Book me in');
    await screen.findByText('Noted 3');
    await waitFor(() => expect(screen.getByLabelText('Message')).toBeEnabled());
    await type('yes');
    await screen.findByText('Noted 5');

    expect(actions('customer-send').map(item => [item.body.continuous, item.body.others])).toEqual([[false, undefined], [true, 'v1']]);

    fireEvent.click(screen.getByLabelText('Chat options'));
    await press('Sign out');
    await screen.findByRole('button', { name: 'Agree and start chat' });

    for (const key of ['dc-chat-inst-1', 'dc-slot-inst-1', 'dc-reply-inst-1']) {
      expect(localStorage.getItem(key)).toBeNull();
    }
  });

  it('posts a message to staff and a draft discard as signed-in controls', async () => {
    await customer('joined', staffChat());
    handlers['customer-control'] = (body) => {
      chat.messages = [...chat.messages, { ordinal: 4, kind: 'customer', body: body.command.text }];
      return [200, { revision: 3, ordinal: 4 }];
    };
    await type('Thanks');
    await screen.findByText('Thanks');

    expect(controls()[0]!.body.command).toMatchObject({ action: 'message', text: 'Thanks', revision: 3, seen: 3 });
    expect(actions('control')).toHaveLength(0);
  });

  it.each([403, 409, 429, 503, 500])('keeps the sign-in and the retry identity after a %s, and repeats it on retry', async (status) => {
    await sendRefused(status);

    expect(screen.getByText(status === 429 ? 'Chat limit reached. Please wait a minute and try again.' : unconfirmed)).toBeVisible();

    fireEvent.click(screen.getByLabelText('Chat options'));

    expect(screen.getByRole('button', { name: 'Sign out' })).toBeVisible();

    await press('Retry same message');
    await waitFor(() => expect(actions('customer-send')).toHaveLength(2));

    // The same request again, under its own attempt, reporting the attempt that was never answered.
    const { attempt, ...first } = actions('customer-send')[0]!.body;
    const { attempt: repeated, markers, ...second } = actions('customer-send')[1]!.body;

    expect(second).toEqual(first);
    expect(repeated).not.toBe(attempt);
    expect(markers).toEqual([{ retry: first.retry, attempt }]);
    expect(actions('customer-end')).toHaveLength(0);
  });

  it.each([403, 409, 429])('drops a send answered %s on the next successful history load', async (status) => {
    await sendRefused(status);
    await refresh();

    await waitFor(() => expect(retryMessage()).not.toBeInTheDocument());

    expect(screen.getByText(checkFirst)).toBeVisible();
  });

  it.each([500, 503])('keeps a send that answered %s until 65 seconds have passed', async (status) => {
    await sendRefused(status);
    await refresh();

    expect(retryMessage()).toBeVisible();

    later(66000);
    await refresh();

    await waitFor(() => expect(retryMessage()).not.toBeInTheDocument());
  });

  it('keeps an unanswered send even when a later retry is answered', async () => {
    await sendRefused(500);
    handlers['customer-send'] = refused(429);
    await press('Retry same message');
    await waitFor(() => expect(actions('customer-send')).toHaveLength(2));
    await refresh();

    expect(retryMessage()).toBeVisible();
  });

  it('restores the pending turn the server still holds after dropping the retry identity', async () => {
    await sendRefused(409);
    const marker: Pending = { retry: actions('customer-send')[0]!.body.retry, input: 3 };
    chat.messages = [...ai(), { ordinal: 3, kind: 'visitor', body: 'Book me in' }];
    handlers['customer-history'] = () => [200, { ...snapshot(), pending: marker }];
    await refresh();

    expect(await screen.findByText('Message saved. A reply is still pending. Retry to check its status.')).toBeVisible();
    expect(retryMessage()).toBeVisible();
  });

  it.each([[429, 'Too many attempts. Please wait a few minutes and try again.'], [503, 'History unavailable. Refresh to check for replies.']])('keeps everything when history answers %s', async (status, text) => {
    await sendRefused(409);
    handlers['customer-history'] = refused(status);
    await refresh();

    expect(await screen.findByText(text)).toBeVisible();
    expect(retryMessage()).toBeVisible();
    expect(actions('customer-end')).toHaveLength(0);

    handlers['customer-history'] = () => [200, snapshot()];
    await refresh();

    await waitFor(() => expect(retryMessage()).not.toBeInTheDocument());
  });

  it('makes no history call with a lapsed token while a send is unresolved, and offers sign-in again', async () => {
    await sendRefused(500);
    const calls = sent.length;
    later(3600000);
    await press('Refresh messages');

    expect(await screen.findByText(again)).toBeVisible();

    await press('Retry same message');

    expect(sent).toHaveLength(calls);
    expect(retryMessage()).toBeVisible();

    await press('Sign in again');
    const fresh = jwtFor(7200);
    deliver({ type: 'dc-customer-token', jwt: fresh }, window.location.origin, popup);
    await refresh();

    expect(actions('customer-history').at(-1)!.auth).toBe(`Bearer ${fresh}`);

    await waitFor(() => expect(retryMessage()).not.toBeInTheDocument());
  });

  it('asks to sign in again, without ending the sign-in, when an idle chat has a lapsed token', async () => {
    await customer('ai');
    later(3600000);
    handlers['customer-history'] = refused(403);
    await refresh();

    expect(await screen.findByText(again)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Sign in again' })).toBeVisible();
    expect(actions('customer-end')).toHaveLength(0);
  });

  it('lets a refused takeover go on the next refresh', async () => {
    handlers['customer-control'] = refused(409);
    fireEvent.click(await customer('ai'));
    await screen.findByRole('button', { name: 'Retry same action' });
    await refresh();

    expect(await screen.findByRole('button', { name: 'Talk to a person' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Retry same action' })).not.toBeInTheDocument();
  });

  it('keeps the sign-in when a refused handover cannot yet reload history', async () => {
    handlers['customer-control'] = refused(403);
    const handover = await customer('joined', staffChat());
    handlers['customer-history'] = refused(503);
    fireEvent.click(handover);

    expect(await screen.findByRole('button', { name: 'Retry same action' })).toBeVisible();
    expect(actions('customer-end')).toHaveLength(0);
  });
});

describe('signed-in history refused on a stale request (ADR-012 B2)', () => {
  const unread = () => ({ ...snapshot(), unread: true });
  const reread = 'The chat changed. Review it, then mark replies as read again.';

  async function markRead(answer: (body: Record<string, any>) => Answer) {
    handlers['customer-history'] = () => [200, unread()];
    await sendRefused(500);
    handlers['customer-history'] = answer;
    const before = actions('customer-history').length;
    await press('Mark replies as read');
    await waitFor(() => expect(actions('customer-history').length).toBeGreaterThan(before + 1));
    await waitFor(() => expect(screen.queryByText('Connecting…')).not.toBeInTheDocument());
    return () => actions('customer-history').slice(before).map(item => [item.body.revision, item.body.read]);
  }

  it('loads once more from the start, without resending the read position', async () => {
    const reads = await markRead(body => body.revision === null ? [200, unread()] : [403, {}]);

    expect(await screen.findByText(reread)).toBeVisible();
    expect(reads()).toEqual([[3, 2], [null, null]]);
    expect(retryMessage()).toBeVisible();
    expect(actions('customer-end')).toHaveLength(0);
  });

  it('ends the sign-in when the fresh load is refused too', async () => {
    await markRead(refused(403));

    expect(await screen.findByText('Your sign-in ended. Start a new chat to continue.')).toBeVisible();
    expect(actions('customer-end')).toHaveLength(1);
  });

  it('does not restart, or end the sign-in, when the token lapsed and a send is unresolved', async () => {
    handlers['customer-history'] = () => [200, unread()];
    await sendRefused(500);
    handlers['customer-history'] = () => {
      later(3600000);
      return [403, {}];
    };
    const before = actions('customer-history').length;
    await press('Mark replies as read');

    expect(await screen.findByText(again)).toBeVisible();
    expect(actions('customer-history')).toHaveLength(before + 1);
    expect(actions('customer-end')).toHaveLength(0);
    expect(retryMessage()).toBeVisible();
  });

  const long = (): Message[] => Array.from({ length: 51 }, (_, index) => ({ ordinal: index + 1, kind: 'staff', body: `Note ${index + 1}` }));
  const paged = (body: Record<string, any>): Answer => [200, { ...snapshot(), messages: chat.messages.slice(body.after, body.after + 50) }];

  async function longChat() {
    chat = { control: 'joined', revision: 3, messages: [...ai()] };
    handlers['customer-history'] = paged;
    await embedded();
    await screen.findByText(/This chat is with our staff/);
    chat.messages = long();
  }

  it('keeps the sign-in when a later page is refused once', async () => {
    await longChat();
    let refusals = 1;
    handlers['customer-history'] = body => body.after && refusals-- ? [403, {}] : paged(body);
    await refresh();

    expect(await screen.findByText('Note 51')).toBeVisible();
    expect(actions('customer-end')).toHaveLength(0);
  });

  it('stops and keeps the sign-in when a later page is refused twice', async () => {
    await longChat();
    handlers['customer-history'] = body => body.after ? [403, {}] : paged(body);
    const before = actions('customer-history').length;
    await refresh();

    expect(await screen.findByText('History unavailable. Refresh to check for replies.')).toBeVisible();
    expect(actions('customer-history')).toHaveLength(before + 4);
    expect(actions('customer-end')).toHaveLength(0);
  });
});

describe('resuming a signed-in chat after reload (ADR-012 B2)', () => {
  async function reload() {
    handlers.check = refused(403);
    handlers.history = refused(403);
    render(<ChatFrame />);
    deliver('dc-embed', shop, window.parent);
    await press('Open chat');
    await press('Sign in');
    deliver({ type: 'dc-customer-token', jwt: token }, window.location.origin, popup);
  }

  it('continues the same thread with the account', async () => {
    await reload();
    await press('Continue with your account');

    expect(await screen.findByText('Hi, how can I help?')).toBeVisible();
    expect(screen.getByLabelText('Message')).not.toHaveAttribute('readonly');
    expect(actions('customer-start')[0]!.body.slot).toBe('slot-1');
    expect(actions('issue')).toHaveLength(0);
  });

  it('keeps refresh and sign-out, with typing disabled, until history loads', async () => {
    handlers['customer-history'] = refused(503);
    await reload();
    await press('Continue with your account');

    expect(await screen.findByText('History unavailable. Refresh to check for replies.')).toBeVisible();

    fireEvent.click(screen.getByLabelText('Chat options'));

    expect(screen.getByRole('button', { name: 'Sign out' })).toBeVisible();
    expect(screen.getByLabelText('Message')).toHaveAttribute('readonly');

    handlers['customer-history'] = () => [200, snapshot()];
    await refresh();

    expect(await screen.findByText('Hi, how can I help?')).toBeVisible();

    await waitFor(() => expect(screen.getByLabelText('Message')).not.toHaveAttribute('readonly'));
  });

  it('asks to try again, without offering the unreadable chat, while sign-in cannot be checked', async () => {
    handlers['customer-start'] = refused(503);
    await reload();
    await press('Continue with your account');

    expect(await screen.findByText('Sign-in is unavailable right now. Please try again.')).toBeVisible();
  });

  it('stays denied for another account', async () => {
    handlers['customer-start'] = refused(403);
    await reload();
    await press('Continue with your account');

    expect(await screen.findByText('Sign-in could not be used for this chat.')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Sign out' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start new chat' })).toBeVisible();
  });
});

async function signInHeld() {
  const start = await screen.findByRole('button', { name: 'Sign in' });
  await waitFor(() => expect(start).toBeEnabled());
  fireEvent.click(start);
  deliver({ type: 'dc-customer-token', jwt: token }, window.location.origin, popup);
  const use = await screen.findByRole('button', { name: 'Use my account for this chat' });
  await waitFor(() => expect(use).toBeEnabled());
  fireEvent.click(use);
  await screen.findByText(/^This chat is with our staff/);
}

describe('ADR-012 disabled capabilities in the customer widget', () => {
  const off = { takeover: false, enquiry: false };
  const empty = { revision: null, read: 0, unread: false, messages: [] };
  const button = (name: string) => screen.queryByRole('button', { name });

  async function anonymous() {
    render(<ChatFrame />);
    deliver('dc-embed', shop, window.parent);
    fireEvent.click(await screen.findByRole('button', { name: 'Open chat' }));
  }

  it.each([['neither hint', {}, true, true], ['takeover off', { takeover: false }, false, true], ['enquiry off', { enquiry: false }, true, false]])('with %s offers only the enabled starters', async (_, hints, person, team) => {
    handlers.history = () => [200, { ...empty, ...hints }];
    await anonymous();
    await screen.findByRole('button', { name: 'Explore options' });

    expect(!!button('Talk to a person')).toBe(person);
    expect(!!button('Ask the team a question')).toBe(team);
  });

  it('hides Talk to a person on an AI chat and keeps the review entry, for anonymous and signed-in', async () => {
    handlers.history = () => [200, { ...snapshot(), ...off }];
    handlers['customer-history'] = () => [200, { ...snapshot(), ...off }];
    await anonymous();
    await screen.findByText('Hi, how can I help?');

    expect(button('Talk to a person')).not.toBeInTheDocument();
    expect(screen.getByText('Review entry')).toBeInTheDocument();

    await signIn();
    await screen.findByText(/^You’re signed in\./);
    await waitFor(() => expect(button('Refresh messages')).toBeEnabled());

    expect(button('Talk to a person')).not.toBeInTheDocument();
    expect(screen.getByText('Review entry')).toBeInTheDocument();
  });

  it('sends the optional booking contact on an anonymous send and omits an empty one', async () => {
    handlers.history = () => [200, snapshot()];
    handlers.send = () => [503, {}];
    await anonymous();
    await screen.findByText('Hi, how can I help?');
    fireEvent.change(screen.getByLabelText('Contact number for this booking (optional)'), { target: { value: '+44 7700 900123' } });
    await type('Book me in');
    await waitFor(() => expect(actions('send')).toHaveLength(1));

    expect(actions('send')[0]!.body).toMatchObject({ contact_phone: '+447700900123' });
  });

  it.each(['anonymous', 'signed-in'])('offers no Return to AI on a held chat when the server withholds it (%s)', async (mode) => {
    chat = { control: 'joined', revision: 3, messages: staffChat() };
    handlers.history = () => [200, { ...snapshot(), ...off, return: false }];
    handlers['customer-history'] = handlers.history;
    await anonymous();
    await screen.findByText('Staff are here');
    if (mode === 'signed-in') {
      await signInHeld();
    }
    await waitFor(() => expect(button('Refresh messages')).toBeEnabled());

    expect(button('Return to AI')).not.toBeInTheDocument();
  });

  it.each([['offers', {}, true], ['withholds', { return: false }, false]])('%s draft withdrawal with the Return hint', async (_, hint, shown) => {
    handlers.history = () => [200, { ...snapshot(), ...hint, discard: { marker: 'm1', seen: 2 } }];
    await anonymous();
    await screen.findByText('Hi, how can I help?');
    await waitFor(() => expect(button('Refresh messages')).toBeEnabled());

    expect(!!button('Review draft withdrawal')).toBe(shown);
  });

  it('keeps Return to AI for a chat staff already hold', async () => {
    handlers['customer-history'] = () => [200, { ...snapshot(), ...off }];
    handlers.history = () => [200, { ...snapshot(), ...off }];

    expect(await customer('joined', staffChat())).toBeVisible();
  });

  it.each([['loads the hints', () => [200, { ...empty, ...off }] as Answer, false], ['offers no assistance when that load fails', failing, false]])('a new chat %s', async (_, history, offered) => {
    localStorage.clear();
    handlers.issue = () => [200, {}];
    handlers.history = history;
    render(<ChatFrame />);
    deliver('dc-embed', shop, window.parent);
    const open = await screen.findByRole('button', { name: 'Open chat' });
    // With no chat to load, the first connection settles at once; keep it inside act.
    await act(async () => {
      fireEvent.click(open);
    });
    const agree = await screen.findByRole('button', { name: 'Agree and start chat' });
    await waitFor(() => expect(agree).toBeEnabled());
    fireEvent.click(agree);
    // The empty chat shows before the hint load settles; wait for the whole run.
    await waitFor(() => {
      expect(sent.filter(item => item.action === 'history')).toHaveLength(1);
      expect(screen.getByRole('button', { name: 'Refresh messages' })).toBeEnabled();
    });

    expect(sent.filter(item => item.action === 'history')).toHaveLength(1);
    expect(!!button('Talk to a person')).toBe(offered);
    expect(!!button('Ask the team a question')).toBe(offered);
  });
});
