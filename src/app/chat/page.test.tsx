import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import ChatFrame from './page';

vi.mock('@/components/RecoveryView', () => ({ RecoveryView: () => null }));
vi.mock('@/components/VisitorOptions', () => ({ VisitorOptions: () => null }));
vi.mock('@/components/VoiceTranscript', () => ({ VoiceTranscript: () => null }));
vi.mock('./ReviewEntry', () => ({ ReviewEntry: () => null }));

const shop = 'https://shop.example';
const slot = 'dc-slot-inst-1';
const token = 'aaa.bbb.ccc';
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
    const staff = screen.getByText('This chat is with our staff. Replies from them appear here. You can’t send messages while signed in.');

    expect(staff).toHaveClass('customer-note');
    expect(screen.queryByText(/You’re signed in\. This conversation is saved/)).not.toBeInTheDocument();
  });

  it('shows the saved-conversation note while the AI is in control', async () => {
    await customer('ai');
    const note = screen.getByText('You’re signed in. This conversation is saved to your account. Sign out to start a new chat.');

    expect(note).toHaveClass('customer-note');
    expect(screen.queryByText(/This chat is with our staff/)).not.toBeInTheDocument();
  });

  it('offers no typing, send or voice hint in customer mode but does for an anonymous visitor', async () => {
    render(<ChatFrame />);
    deliver('dc-embed', shop, window.parent);
    fireEvent.click(await screen.findByRole('button', { name: 'Open chat' }));

    expect(await screen.findByLabelText('Message')).toBeVisible();
    expect(screen.getByText('Voice input is unavailable. You can still type.')).toBeVisible();
    expect(screen.queryByText(/signed in/i)).not.toBeInTheDocument();

    await signIn();
    await screen.findByText(/You’re signed in\./);

    expect(screen.queryByLabelText('Message')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send' })).not.toBeInTheDocument();
    expect(screen.queryByText('Voice input is unavailable. You can still type.')).not.toBeInTheDocument();
  });

  it('defines the customer-note style in the widget stylesheet (jsdom does not apply it; the visual check stays in browser acceptance)', () => {
    const css = readFileSync(join(__dirname, 'widget.css'), 'utf8');

    expect(css).toMatch(/\.dc-widget :is\([^)]*\.customer-note(?![\w-])[^)]*\)\s*\{[^}]*padding:[^}]*\}/);
  });
});
