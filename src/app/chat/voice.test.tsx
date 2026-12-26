import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import ChatFrame from './page';

// ADR-012 5B: the widget's voice states, with mocked media and authentication.
vi.mock('@/components/RecoveryView', () => ({ RecoveryView: () => null }));
vi.mock('@/components/VisitorOptions', () => ({ VisitorOptions: () => null }));
vi.mock('@/components/VoiceTranscript', () => ({ VoiceTranscript: () => null }));
vi.mock('./ReviewEntry', () => ({ ReviewEntry: () => null }));

const shop = 'https://shop.example';
const jwtFor = (seconds: number) => `aaa.${btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + seconds }))}.ccc`.replace(/=/g, '');
type Frame = { header: Record<string, any>; size: number; auth: string | null };
type Answer = [number, object];

let messages: object[];
let pending: { retry: string; input: number } | undefined;
let hints: object;
let audios: Frame[];
let sent: string[];
let typed: Record<string, any>[];
let typedAnswer: (body: Record<string, any>) => object;
let audio: (header: Record<string, any>) => Answer;
let tracks: { stop: ReturnType<typeof vi.fn> }[];
let nodes: { options: any }[];
let revoked: string[];
let popup: { close: ReturnType<typeof vi.fn>; postMessage: ReturnType<typeof vi.fn>; closed: boolean };

const snapshot = () => ({ messages, revision: 3, control: 'ai', read: 0, unread: false, pending, ...hints });
const accepted = () => {
  messages = [...messages, { ordinal: 3, kind: 'visitor', body: 'A haircut please', modality: 'audio' }, { ordinal: 4, kind: 'ai', body: 'Which day?' }];
  return [200, { revision: 3, input: 3, reply: 4 }] as Answer;
};
const saving = (header: Record<string, any>) => {
  pending = { retry: header.retry, input: 3 };
  messages = [...messages, { ordinal: 3, kind: 'visitor', body: 'A haircut please', modality: 'audio' }];
  return [200, { revision: 3, input: 3, reply: null }] as Answer;
};
const read = (blob: Blob) => new Promise<Uint8Array>((resolve) => {
  const reader = new FileReader();
  reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
  reader.readAsArrayBuffer(blob);
});

function deliver(data: unknown, origin: string, source: unknown) {
  const event = new MessageEvent('message', { data, origin });
  Object.defineProperty(event, 'source', { value: source });
  act(() => {
    window.dispatchEvent(event);
  });
}

beforeEach(() => {
  messages = [{ ordinal: 1, kind: 'visitor', body: 'Hello' }, { ordinal: 2, kind: 'ai', body: 'Hi, how can I help?' }];
  pending = undefined;
  hints = { voice: true };
  audios = [];
  sent = [];
  typed = [];
  typedAnswer = () => ({ customer: true });
  tracks = [];
  nodes = [];
  revoked = [];
  audio = accepted;
  popup = { close: vi.fn(), postMessage: vi.fn(), closed: false };
  const top = { postMessage: vi.fn() };
  vi.stubGlobal('parent', top);
  vi.stubGlobal('top', top);
  vi.stubGlobal('open', vi.fn(() => popup));
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const auth = new Headers(init.headers).get('Authorization');
    if (url === '/api/chat/audio') {
      const data = await read(init.body as Blob);
      const length = new DataView(data.buffer).getUint32(0, false);
      const header = JSON.parse(new TextDecoder().decode(data.slice(4, 4 + length)));
      audios.push({ header, size: data.length - 4 - length, auth });
      const [status, body] = audio(header);
      return new Response(JSON.stringify(body), { status });
    }
    const request = JSON.parse(String(init.body));
    const { action } = request;
    sent.push(action);
    if (action.endsWith('send')) {
      typed.push(request);
    }
    const body = action === 'site' ? { name: 'Shop' } : action.endsWith('history') ? snapshot() : action.endsWith('send') ? typedAnswer(request) : { customer: true };
    return new Response(JSON.stringify(body), { status: 200 });
  }));
  vi.stubGlobal('isSecureContext', true);
  vi.stubGlobal('AudioContext', class {
    sampleRate = 16000;
    state = 'running';
    destination = {};
    audioWorklet = { addModule: async () => {} };
    resume = async () => {};
    close = async () => {};
    createMediaStreamSource = () => ({ connect: (node: unknown) => node });
  });
  vi.stubGlobal('AudioWorkletNode', class {
    port: { onmessage: null | ((event: { data: unknown }) => void); postMessage: (value: string) => void; close: () => void };
    connect = () => {};
    disconnect = () => {};
    options: any;
    constructor(_context: unknown, _name: string, options: any) {
      this.options = options;
      nodes.push(this);
      this.port = {
        onmessage: null,
        close: () => {},
        postMessage: (value) => {
          if (value === 'stop') {
            const samples = new Float32Array(16000);
            samples.fill(0.1, 320, 8000);
            this.port.onmessage?.({ data: samples });
          }
        },
      };
    }
  });
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => {
    const track = { stop: vi.fn(), muted: false, readyState: 'live' };
    tracks.push(track);
    return { getTracks: () => [track], getAudioTracks: () => [track] };
  } } });
  URL.createObjectURL = vi.fn(() => `blob:${Math.random()}`);
  URL.revokeObjectURL = vi.fn((url: string) => {
    revoked.push(url);
  });
  Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: (_key: string, run: () => Promise<unknown>) => run() } });
  localStorage.setItem('dc-slot-inst-1', 'slot-1');
  window.history.pushState({}, '', `/chat?origin=${encodeURIComponent(shop)}&installation=inst-1`);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
  window.history.pushState({}, '', '/');
});

async function opened() {
  render(<ChatFrame />);
  deliver('dc-embed', shop, window.parent);
  fireEvent.click(await screen.findByRole('button', { name: 'Open chat' }));
  await screen.findByText('Hi, how can I help?');
}

async function press(name: string) {
  const button = await screen.findByRole('button', { name });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
}

async function recorded() {
  await press('Record voice message');
  await press('Stop recording');
  await screen.findByLabelText('Your recording');
}

async function sentVoice() {
  await recorded();
  await press('Send voice message');
}

const gone = () => waitFor(() => expect(screen.queryByLabelText('Your recording')).not.toBeInTheDocument());

describe('recording', () => {
  it.each([['the hint is absent', {}], ['staff hold the chat', { voice: true, control: 'waiting' }]])('is not offered when %s', async (_, value) => {
    hints = value;
    await opened();
    await screen.findByLabelText('Message');

    expect(screen.queryByRole('button', { name: 'Record voice message' })).not.toBeInTheDocument();
    expect(screen.getByText('Voice input is unavailable. You can still type.')).toBeVisible();
  });

  it('says a recording continues the chat, and a retry repeats what it was first sent with', async () => {
    hints = { voice: true, others: 'v1' };
    await opened();
    await sentVoice();
    await gone();
    audio = () => [200, { failed: 'retry' }];
    await sentVoice();
    await press('Try again');
    await waitFor(() => expect(audios).toHaveLength(3));

    const [first, second, third] = audios.map(item => item.header);

    expect(first).toMatchObject({ continuous: false });
    expect(first).not.toHaveProperty('others');
    expect(second).toMatchObject({ continuous: true, others: 'v1' });
    expect(third).toMatchObject({ retry: second!.retry, continuous: true, others: 'v1', markers: [{ retry: second!.retry, attempt: second!.attempt }] });
    expect(third!.attempt).not.toBe(second!.attempt);
  });

  it('does not let a throttled recording, resent after a refused typed change, continue the chat', async () => {
    hints = { voice: true, others: 'v1' };
    await opened();
    const exchange = (question: string) => {
      const next = messages.length + 1;
      messages = [...messages, { ordinal: next, kind: 'visitor', body: question }, { ordinal: next + 1, kind: 'ai', body: `Reply ${next}` }];
      return { revision: 3, input: next, reply: next + 1 };
    };
    const say = async (text: string) => {
      const count = typed.length;
      fireEvent.change(await screen.findByRole('textbox', { name: 'Message' }), { target: { value: text } });
      await press('Send');
      await waitFor(() => expect(typed).toHaveLength(count + 1));
      await waitFor(() => expect(screen.queryByText('Connecting…')).not.toBeInTheDocument());
    };
    typedAnswer = request => exchange(request.text);
    await say('book me in');
    await screen.findByText('Reply 3');
    audio = () => [429, {}];
    await sentVoice();
    await screen.findByText('Chat limit reached. Please wait a minute, then try again or type.');
    typedAnswer = () => ({ rejected: 'text' });
    await say('make it Friday');
    await screen.findByText('These PDFs have too much text for one message. Remove a file, then send again.');
    audio = () => [200, exchange('A haircut please')];
    await press('Try again');
    await gone();

    expect(audios).toHaveLength(2);
    expect(audios[0]!.header).toMatchObject({ continuous: true, others: 'v1' });
    expect(audios[1]!.header).toMatchObject({ retry: audios[0]!.header.retry, continuous: false });
    expect(audios[1]!.header).not.toHaveProperty('others');

    typedAnswer = request => exchange(request.text);
    await screen.findByText('Reply 5');
    await say('yes');
    await screen.findByText('Reply 7');
    await say('yes');

    expect(typed.slice(2).map(body => body.continuous)).toEqual([false, true]);
  });

  it('previews, sends the shared browser header with the recording, then releases it and marks the row', async () => {
    await opened();
    await recorded();

    expect(nodes[0]!.options.processorOptions).toEqual({ max: 960000 });
    expect(tracks[0]!.stop).toHaveBeenCalled();
    expect(audios).toHaveLength(0);

    await press('Send voice message');
    await gone();

    const contract = readFileSync('tests/contracts/multimodal/voice-send.json');

    expect(createHash('sha256').update(contract).digest('hex')).toBe('83341ab23f6cb8961e588d750fbb90fff465d549e2f30887727b68f2c25a0e98');
    expect(audios).toHaveLength(1);
    // Every new send also carries its attempt and whether it continues the chat; neither is in the shared contract.
    expect(Object.keys(audios[0]!.header).sort()).toEqual([...Object.keys(JSON.parse(contract.toString()).browser), 'attempt', 'continuous'].sort());
    expect(audios[0]!.header).toMatchObject({ mode: 'visitor', revision: 3, slot: 'slot-1', installation: 'inst-1', origin: shop });
    expect(audios[0]!.size).toBe(32044);
    expect(revoked).toHaveLength(1);
    expect(await screen.findByText('Voice message')).toBeVisible();
    expect(sent).not.toContain('send');
  });

  it('stops by itself half a second before the minute', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await opened();
    await press('Record voice message');
    await screen.findByRole('button', { name: 'Stop recording' });
    await act(async () => vi.advanceTimersByTime(59_400));

    expect(screen.queryByLabelText('Your recording')).not.toBeInTheDocument();

    await act(async () => vi.advanceTimersByTime(200));

    expect(await screen.findByLabelText('Your recording')).toBeInTheDocument();
  });

  it.each([['closing the widget', 'Close chat'], ['cancelling', 'Cancel recording']])('turns the microphone off on %s', async (_, name) => {
    await opened();
    await press('Record voice message');
    await screen.findByRole('button', { name: 'Stop recording' });
    fireEvent.click(screen.getByRole('button', { name }));

    expect(tracks[0]!.stop).toHaveBeenCalled();
    expect(audios).toHaveLength(0);
  });

  it('drops an unsent draft on close, and every recording after 15 minutes', async () => {
    await opened();
    await recorded();
    fireEvent.click(screen.getByRole('button', { name: 'Close chat' }));

    expect(revoked).toHaveLength(1);

    vi.useFakeTimers({ shouldAdvanceTime: true });
    await press('Open chat');
    await recorded();
    await act(async () => vi.advanceTimersByTime(900_000));
    await gone();

    expect(screen.getByText('Your recording expired. Record again or type.')).toBeVisible();
    expect(revoked).toHaveLength(2);
  });
});

describe('send outcomes', () => {
  it.each([['a retryable failure', [200, { failed: 'retry' }], 'That didn’t go through. Try again or type.'], ['a limit', [429, {}], 'Chat limit reached. Please wait a minute, then try again or type.']] as [string, Answer, string][])('keeps the identity after %s', async (_, answer, text) => {
    audio = () => answer;
    await opened();
    await sentVoice();

    expect(await screen.findByText(text)).toBeVisible();

    audio = accepted;
    await press('Try again');
    await gone();

    expect(audios.map(item => item.header.resolve)).toEqual([undefined, undefined]);
    expect(audios[1]!.header.retry).toBe(audios[0]!.header.retry);
  });

  it('stops offering a recording again once voice is switched off', async () => {
    audio = () => [200, { failed: 'retry' }];
    await opened();
    await sentVoice();
    await screen.findByText('That didn’t go through. Try again or type.');
    hints = {};
    await press('Try again');

    expect(await screen.findByText('Voice messages aren’t available right now. Please type your message.')).toBeVisible();

    await gone();

    expect(audios).toHaveLength(1);

    for (const name of ['Try again', 'Send again', 'Record voice message']) {
      expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
    }
  });

  it('releases the recording and offers no retry when voice is unavailable', async () => {
    audio = () => [200, { failed: 'unavailable' }];
    await opened();
    await sentVoice();

    expect(await screen.findByText('Voice messages aren’t available right now. Please type your message.')).toBeVisible();

    await gone();

    expect(audios).toHaveLength(1);
    expect(screen.getByLabelText('Message')).toBeEnabled();
  });

  it.each([['spent', [200, { failed: 'spent' }]], ['a 500', [500, {}]], ['a 403', [403, {}]], ['a 409', [409, {}]], ['an unreadable body', [200, { nope: 1 }]]] as [string, Answer][])(
    'asks before anything else after %s, and sends again only when told, replacing the old identity',
    async (name, answer) => {
      // A refused anonymous resolve is the access-denied path, tested below.
      audio = header => header.resolve ? [200, { resolved: 'none' }] : answer;
      await opened();
      await sentVoice();

      expect(await screen.findByText('That recording wasn’t saved. Send it again, or discard it and type.')).toBeVisible();
      expect(audios, name).toHaveLength(2);
      expect(audios[1]).toMatchObject({ size: 0, header: { resolve: true, retry: audios[0]!.header.retry, revision: null } });

      audio = accepted;
      await press('Send again');
      await gone();

      expect(audios).toHaveLength(3);
      expect(audios[2]!.header.supersedes).toBe(audios[0]!.header.retry);
      expect(audios[2]!.header.retry).not.toBe(audios[0]!.header.retry);
    },
  );

  it('stays unknown while a resolve is limited or unanswered, and never resends on its own', async () => {
    audio = header => header.resolve ? [429, {}] : [500, {}];
    await opened();
    await sentVoice();

    expect(await screen.findByText('Chat limit reached. Please wait a minute, then check again.')).toBeVisible();

    for (const name of ['Send voice message', 'Try again', 'Send again']) {
      expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
    }

    audio = () => [503, {}];
    await press('Check again');

    expect(await screen.findByText('Still checking your voice message. Check again.')).toBeVisible();

    audio = accepted;
    await press('Check again');
    await gone();

    expect(audios.map(item => !!item.header.resolve)).toEqual([false, true, true, true]);
  });

  it('releases the recording when an anonymous resolve is refused', async () => {
    audio = () => [403, {}];
    await opened();
    await sentVoice();

    expect(await screen.findByText('Chat access unavailable. Check the site or start a new chat.')).toBeVisible();
    expect(revoked).toHaveLength(1);
  });

  it('keeps a saved message pending and checks it by asking, never by resending', async () => {
    audio = saving;
    await opened();
    await sentVoice();
    await gone();

    expect(await screen.findByText('Message saved. A reply is still pending. Retry to check its status.')).toBeVisible();
    expect(audios).toHaveLength(1);

    audio = () => {
      pending = undefined;
      messages = [...messages, { ordinal: 4, kind: 'ai', body: 'Which day?' }];
      return [200, { revision: 3, input: 3, reply: 4 }];
    };
    await press('Check for the reply');

    expect(await screen.findByText('Which day?')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Check for the reply' })).not.toBeInTheDocument();
    expect(audios[1]).toMatchObject({ size: 0, header: { resolve: true, retry: audios[0]!.header.retry } });
    expect(sent).not.toContain('send');
  });

  const notice = 'We couldn’t confirm your typed message. It’s back in the message box. Check the messages before sending it again.';
  // Answers the typed send with `status`, counting each time it is asked for.
  const refuseTyped = (action: string, status: number) => {
    const original = fetch;
    const typed = vi.fn(async () => new Response('null', { status }));
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => url === '/api/chat' && JSON.parse(String(init.body)).action === action
      ? typed()
      : original(url, init)));
    return typed;
  };

  async function typedUnconfirmed(action: string, status: number) {
    const typed = refuseTyped(action, status);
    const input = screen.getByLabelText('Message');
    await waitFor(() => expect(input).not.toHaveAttribute('readonly'));
    fireEvent.change(input, { target: { value: 'typed' } });
    await press('Send');
    await screen.findByRole('button', { name: 'Retry same message' });
    return { typed, input };
  }

  it('asks about a pending recording even while a typed message is unconfirmed, keeping the typed text', async () => {
    audio = () => [200, { revision: 3, input: 3, reply: null }];
    await opened();
    const { typed, input } = await typedUnconfirmed('send', 409);
    saving({ retry: '3d9e5a71-8c24-4b6f-a1d0-59e2c7b84a33' });
    await press('Refresh messages');
    await waitFor(() => expect(audios).toHaveLength(1));

    expect(audios[0]).toMatchObject({ size: 0, header: { resolve: true, retry: '3d9e5a71-8c24-4b6f-a1d0-59e2c7b84a33' } });
    expect(await screen.findByRole('button', { name: 'Check for the reply' })).toBeVisible();
    expect(input).toHaveValue('typed');
    expect(screen.getByText(notice)).toBeVisible();

    // The reply arrives: the status is replaced, the notice and the text stay.
    audio = () => {
      pending = undefined;
      messages = [...messages, { ordinal: 4, kind: 'ai', body: 'Which day?' }];
      return [200, { revision: 3, input: 3, reply: 4 }];
    };
    await press('Check for the reply');
    await waitFor(() => expect(input).not.toHaveAttribute('readonly'));

    expect(input).toHaveValue('typed');
    expect(screen.getByText(notice)).toBeVisible();
    expect(typed).toHaveBeenCalledTimes(1);
    expect(sent).not.toContain('send');

    fireEvent.change(input, { target: { value: 'typed again' } });

    expect(screen.queryByText(notice)).not.toBeInTheDocument();
  });

  it.each([['with voice off', {}], ['with voice on', { voice: true }]])('asks once for a pending recording found on reload %s', async (_, value) => {
    hints = value;
    const retry = '3d9e5a71-8c24-4b6f-a1d0-59e2c7b84a33';
    saving({ retry });
    audio = () => [200, { revision: 3, input: 3, reply: null }];
    render(<ChatFrame />);
    deliver('dc-embed', shop, window.parent);
    fireEvent.click(await screen.findByRole('button', { name: 'Open chat' }));

    await waitFor(() => expect(audios).toHaveLength(1));

    expect(audios[0]).toMatchObject({ size: 0, header: { resolve: true, retry, revision: null, mode: 'visitor' } });

    await press('Check for the reply');
    await waitFor(() => expect(audios).toHaveLength(2));

    expect(sent).not.toContain('send');
  });
});

describe('signed-in recording', () => {
  const first = jwtFor(3600);
  const asked = () => popup.postMessage.mock.calls.at(-1)! as [{ type: string; id: string }, string];
  const audioRequests = () => audios.filter(item => !item.header.resolve);

  async function signedIn() {
    await opened();
    await press('Sign in');
    deliver({ type: 'dc-customer-token', jwt: first }, window.location.origin, popup);
    await press('Use my account for this chat');
    await screen.findByText(/^You’re signed in\./);
    await recorded();
  }

  const reply = (seconds: number, change: { origin?: string; source?: unknown; id?: string } = {}) => {
    const jwt = jwtFor(seconds);
    deliver({ type: 'dc-customer-token', jwt, id: change.id ?? asked()[0].id }, change.origin ?? window.location.origin, change.source ?? popup);
    return jwt;
  };

  it('asks the sign-in window for a fresh token and sends once with it', async () => {
    await signedIn();
    await press('Send voice message');
    await waitFor(() => expect(popup.postMessage).toHaveBeenCalledTimes(1));

    expect(asked()).toEqual([{ type: 'dc-customer-token-request', id: expect.any(String) }, window.location.origin]);
    expect(audios).toHaveLength(0);

    const jwt = reply(50);
    await gone();

    expect(audios).toHaveLength(1);
    expect(audios[0]).toMatchObject({ auth: `Bearer ${jwt}`, header: { mode: 'customer' } });
  });

  it('ignores a foreign reply and keeps the recording after 5 s without an answer', async () => {
    await signedIn();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await press('Send voice message');
    await waitFor(() => expect(popup.postMessage).toHaveBeenCalled());
    reply(3600, { origin: 'https://evil.example' });
    reply(3600, { source: {} });
    reply(3600, { id: 'other' });
    await act(async () => vi.advanceTimersByTime(5000));

    expect(await screen.findByText('Sign in again in the sign-in window.')).toBeVisible();
    expect(screen.getByLabelText('Your recording')).toBeInTheDocument();
    expect(audios).toHaveLength(0);
    expect(screen.getByRole('button', { name: 'Sign in again' })).toBeVisible();
  });

  it.each(['closed window', 'token under 45 s'])('sends nothing with a %s', async (mode) => {
    await signedIn();
    popup.closed = mode === 'closed window';
    const send = await screen.findByRole('button', { name: 'Send voice message' });
    await waitFor(() => expect(send).toBeEnabled());
    await act(async () => {
      fireEvent.click(send);
    });
    if (!popup.closed) {
      await waitFor(() => expect(popup.postMessage).toHaveBeenCalled());
      reply(30);
    }

    expect(await screen.findByText('Sign in again in the sign-in window.')).toBeVisible();

    await waitFor(() => expect(screen.getByRole('button', { name: 'Send voice message' })).toBeEnabled());

    expect(audios).toHaveLength(0);
  });

  it.each([403, 409])('resolves after a %s before letting the recording go', async (status) => {
    audio = header => header.resolve ? [200, { resolved: 'none' }] : [status, {}];
    await signedIn();
    await press('Send voice message');
    await waitFor(() => expect(popup.postMessage).toHaveBeenCalled());
    reply(3600);

    expect(await screen.findByRole('button', { name: 'Send again' })).toBeInTheDocument();
    expect(audios.map(item => !!item.header.resolve)).toEqual([false, true]);
    expect(audioRequests()).toHaveLength(1);
  });

  it('keeps typed text that expired unconfirmed when a pending recording is found', async () => {
    audio = () => [200, { revision: 3, input: 3, reply: null }];
    await opened();
    await press('Sign in');
    deliver({ type: 'dc-customer-token', jwt: first }, window.location.origin, popup);
    await press('Use my account for this chat');
    await screen.findByText(/^You’re signed in\./);
    const original = fetch;
    const typed = vi.fn(async () => new Response('null', { status: 500 }));
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => url === '/api/chat' && JSON.parse(String(init.body)).action === 'customer-send'
      ? typed()
      : original(url, init)));
    const input = screen.getByLabelText('Message');
    await waitFor(() => expect(input).not.toHaveAttribute('readonly'));
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fireEvent.change(input, { target: { value: 'typed' } });
    await press('Send');
    await screen.findByRole('button', { name: 'Retry same message' });
    await act(async () => vi.advanceTimersByTime(66000));
    saving({ retry: '3d9e5a71-8c24-4b6f-a1d0-59e2c7b84a33' });
    await press('Refresh messages');

    await waitFor(() => expect(input).toHaveValue('typed'));

    expect(screen.getByText('We couldn’t confirm your typed message. It’s back in the message box. Check the messages before sending it again.')).toBeVisible();
    expect(typed).toHaveBeenCalledTimes(1);
  });

  it('releases the recording on sign-out', async () => {
    await signedIn();
    await press('Sign out');
    await gone();

    expect(revoked).toHaveLength(1);
  });
});

it('lets the widget frame use the microphone', () => {
  const frame = { style: {} } as { allow?: string; style: object };
  const script = { dataset: { installation: '0a7b3c5d-9e1f-4a2b-8c4d-6e8f0a1b2c3d', revision: '6f1c2b9a-0d3e-4c57-9a41-2b7f5e8d1c10' }, src: 'https://chat.example/dialogcart-chat.js' };
  const host = { addEventListener: () => {} } as { addEventListener: () => void; top?: unknown };
  host.top = host;
  // eslint-disable-next-line no-new-func
  new Function('document', 'window', 'location', readFileSync('public/dialogcart-chat.js', 'utf8'))(
    { currentScript: script, createElement: () => frame, body: { append: () => {} } },
    host,
    { protocol: 'https:', origin: shop },
  );

  expect(frame.allow).toBe('microphone');
});
