import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import ChatFrame from './page';

// ADR-012 5C.1: the widget's file states, with a stand-in for the routes.
vi.mock('@/components/RecoveryView', () => ({ RecoveryView: () => null }));
vi.mock('@/components/VisitorOptions', () => ({ VisitorOptions: () => null }));
vi.mock('@/components/VoiceTranscript', () => ({ VoiceTranscript: () => null }));
vi.mock('./ReviewEntry', () => ({ ReviewEntry: () => null }));

const shop = 'https://shop.example';
const fileId = (n: number) => `3d9e5a71-8c24-4b6f-a1d0-59e2c7b84a3${n}`;
type Answer = [number, object] | 'lost';

let messages: object[];
let pending: { retry: string; input: number } | undefined;
let hints: Record<string, unknown>;
let uploads: { header: Record<string, any>; size: number }[];
let sends: Record<string, any>[];
let asks: Record<string, any>[];
let audios: Record<string, any>[];
let audio: (header: Record<string, any>) => Answer;
let tracks: { stop: ReturnType<typeof vi.fn> }[];
let nodes: { options: any }[];
let upload: (header: Record<string, any>) => Answer | Promise<Answer>;
let send: (body: Record<string, any>) => Answer;
let revoked: string[];
let removal: object;

const snapshot = () => ({ messages, revision: 3, control: 'ai', read: 0, unread: false, pending, ...hints });
const read = (blob: Blob) => new Promise<Uint8Array>((resolve) => {
  const reader = new FileReader();
  reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
  reader.readAsArrayBuffer(blob);
});
const framed = async (init: RequestInit) => {
  const data = await read(init.body as Blob);
  const length = new DataView(data.buffer).getUint32(0, false);
  return { header: JSON.parse(new TextDecoder().decode(data.slice(4, 4 + length))), size: data.length - 4 - length };
};
const respond = (answer: Answer) => {
  if (answer === 'lost') {
    throw new TypeError('lost');
  }
  return new Response(JSON.stringify(answer[1]), { status: answer[0] });
};
const accepted = (body: Record<string, any>): Answer => {
  messages = [...messages, { ordinal: 3, kind: 'visitor', body: body.text, attachments: body.attachments?.map((id: string) => ({ id, type: 'pdf', state: 'available' })) }, { ordinal: 4, kind: 'ai', body: 'I haven’t read your file yet.' }];
  return [200, { revision: 3, input: 3, reply: 4 }];
};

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
  hints = { attachments: true };
  uploads = [];
  sends = [];
  asks = [];
  audios = [];
  tracks = [];
  nodes = [];
  audio = () => [200, { revision: 3, input: 3, reply: null }];
  revoked = [];
  let next = 0;
  upload = () => [200, { id: fileId(++next), revision: 1, type: 'pdf', bytes: 3, pages: 1, expires: Date.now() + 600_000 }];
  send = accepted;
  removal = { removed: true };
  const top = { postMessage: vi.fn() };
  vi.stubGlobal('parent', top);
  vi.stubGlobal('top', top);
  vi.stubGlobal('open', vi.fn(() => ({ close: vi.fn(), postMessage: vi.fn(), closed: false })));
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    if (url === '/api/chat/attachments') {
      const request = await framed(init);
      uploads.push(request);
      return respond(request.header.remove ? [200, removal] : await upload(request.header));
    }
    if (url === '/api/chat/audio') {
      const { header } = await framed(init);
      (header.resolve ? asks : audios).push(header);
      return respond(audio(header));
    }
    const body = JSON.parse(String(init.body));
    if (body.action === 'send') {
      sends.push(body);
      return respond(send(body));
    }
    return respond([200, body.action === 'site' ? { name: 'Shop' } : snapshot()]);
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

const input = () => screen.getByLabelText('Message');
const picker = () => screen.getByLabelText(/^Attach a file/);
const pick = (...names: string[]) => fireEvent.change(picker(), { target: { files: names.map(name => new File(['abc'], name, { type: name.endsWith('.png') ? 'image/png' : 'application/pdf' })) } });
const ready = () => waitFor(() => expect(screen.queryByText('Uploading…')).not.toBeInTheDocument());
async function attach(...names: string[]) {
  await opened();
  await screen.findByLabelText(/^Attach a file/);
  pick(...names);
  await ready();
}

describe('adding files', () => {
  it.each([['the hint is absent', {}], ['staff hold the chat', { attachments: true, control: 'waiting' }]])('is not offered when %s', async (_, value) => {
    hints = value;
    await opened();

    expect(screen.queryByLabelText(/^Attach a file/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Sign in to attach files' })).not.toBeInTheDocument();
  });

  it('offers sign-in instead when anonymous files are off', async () => {
    hints = { attachments: 'sign-in' };
    await opened();
    await press('Sign in to attach files');

    expect(window.open).toHaveBeenCalled();
    expect(screen.queryByLabelText(/^Attach a file/)).not.toBeInTheDocument();
  });

  it('uploads one at a time with its own identity, previews images locally and releases them on remove', async () => {
    await attach('form.pdf', 'photo.png');

    expect(uploads.map(item => item.header)).toEqual([
      expect.objectContaining({ installation: 'inst-1', origin: shop, slot: 'slot-1', mode: 'visitor', declared_type: 'application/pdf' }),
      expect.objectContaining({ declared_type: 'image/png' }),
    ]);
    expect(uploads[0]!.header.upload).not.toBe(uploads[1]!.header.upload);
    expect(uploads[0]!.size).toBe(3);
    expect(screen.getByText('form.pdf')).toBeVisible();

    await press('Remove photo.png');

    expect(revoked).toHaveLength(1);

    await waitFor(() => expect(uploads[2]!.header).toMatchObject({ remove: fileId(2) }));
  });

  it('releases local previews when the widget closes', async () => {
    await attach('photo.png');
    await press('Close chat');

    expect(revoked).toHaveLength(1);
  });

  it('refuses an oversized file without sending it', async () => {
    await opened();
    await screen.findByLabelText(/^Attach a file/);
    fireEvent.change(picker(), { target: { files: [new File([new Uint8Array(5_242_881)], 'big.pdf', { type: 'application/pdf' })] } });

    expect(await screen.findByRole('alert')).toHaveTextContent('Files can be up to 5 MB. You can type instead.');
    expect(uploads).toHaveLength(0);
  });

  it.each([['encrypted', /encrypted PDFs aren’t supported/], ['unsupported', /Save HEIC photos as JPEG first/], ['quota', /file limit/]])('explains a %s refusal and keeps typing available', async (code, words) => {
    upload = () => [200, { rejected: code }];
    await attach('form.pdf');

    expect(await screen.findByRole('alert')).toHaveTextContent(words);
    expect(screen.getByRole('alert')).toHaveTextContent('You can type instead.');
    expect(input()).not.toHaveAttribute('readonly');
  });

  it('retries an unconfirmed upload with the same identity', async () => {
    const answer = upload;
    upload = () => 'lost';
    await attach('form.pdf');
    fireEvent.change(input(), { target: { value: 'here' } });

    // The message waits for the file rather than leaving it behind.
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();

    upload = answer;
    await press('Retry upload');
    await ready();

    expect(uploads[1]!.header.upload).toBe(uploads[0]!.header.upload);

    await waitFor(() => expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled());
  });

  it('removes a file that finished uploading after it was removed', async () => {
    let finish!: (answer: Answer) => void;
    upload = () => new Promise<Answer>(resolve => finish = resolve);
    await opened();
    await screen.findByLabelText(/^Attach a file/);
    pick('form.pdf');
    await waitFor(() => expect(uploads).toHaveLength(1));
    await press('Remove form.pdf');
    await act(async () => finish([200, { id: fileId(1), revision: 1, type: 'pdf' }]));

    await waitFor(() => expect(uploads[1]?.header).toMatchObject({ remove: fileId(1) }));
  });
});

describe('sending files', () => {
  it.each([['with words', 'Here is my form'], ['without words', '']])('sends the file ids %s', async (_, text) => {
    await attach('form.pdf');
    fireEvent.change(input(), { target: { value: text } });
    await press('Send');

    expect(await screen.findByText('I haven’t read your file yet.')).toBeVisible();
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({ text, attachments: [fileId(1)], revision: 3 });
    expect(screen.queryByText('form.pdf')).not.toBeInTheDocument();
    expect(screen.getByRole('list', { name: 'Attached files' })).toHaveTextContent('File 1 (PDF)');
    expect(input()).toHaveValue('');
  });

  it('retries a lost acknowledgement with the same request and files', async () => {
    send = () => 'lost';
    await attach('form.pdf');
    await press('Send');
    await screen.findByRole('button', { name: 'Retry same message' });
    send = accepted;
    await press('Retry same message');
    await waitFor(() => expect(sends).toHaveLength(2));

    // The same request again, under its own attempt, reporting the attempt that was never answered.
    const { attempt, ...first } = sends[0]!;
    const { attempt: repeated, markers, ...second } = sends[1]!;

    expect(second).toEqual(first);
    expect(repeated).not.toBe(attempt);
    expect(markers).toEqual([{ retry: first.retry, attempt }]);
  });

  it('keeps the words and marks the files to add again when a file is gone', async () => {
    send = () => [200, { failed: 'attachments' }];
    await attach('form.pdf');
    fireEvent.change(input(), { target: { value: 'here' } });
    await press('Send');

    expect(await screen.findByRole('alert')).toHaveTextContent('no longer available');
    expect(input()).toHaveValue('here');
    expect(screen.queryByRole('button', { name: 'Retry same message' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();

    await press('Remove form.pdf');

    await waitFor(() => expect(uploads.at(-1)!.header).toMatchObject({ remove: fileId(1) }));

    send = accepted;
    await press('Send');
    await waitFor(() => expect(sends).toHaveLength(2));

    expect(sends[1]!.retry).not.toBe(sends[0]!.retry);
    expect(sends[1]).not.toHaveProperty('attachments');
  });

  it('keeps words and files as a new message after a spent request', async () => {
    send = () => [200, { failed: 'spent' }];
    await attach('form.pdf');
    fireEvent.change(input(), { target: { value: 'here' } });
    await press('Send');

    expect(await screen.findByText('That message wasn’t sent. Check the chat before sending again.')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Retry same message' })).not.toBeInTheDocument();
    expect(input()).toHaveValue('here');

    send = accepted;
    await press('Send');
    await waitFor(() => expect(sends).toHaveLength(2));

    expect(sends[1]).toMatchObject({ text: 'here', attachments: [fileId(1)] });
    expect(sends[1]!.retry).not.toBe(sends[0]!.retry);
  });

  it('asks about a pending message with files after a reload and never resends it', async () => {
    const retry = '6f1c2b9a-0d3e-4c57-9a41-2b7f5e8d1c10';
    messages = [...messages, { ordinal: 3, kind: 'visitor', body: '', attachments: [{ id: fileId(1), type: 'pdf', state: 'available' }] }];
    pending = { retry, input: 3 };
    await opened();
    await waitFor(() => expect(asks).toHaveLength(1));

    expect(asks[0]).toMatchObject({ resolve: true, retry, revision: null });

    await press('Check for the reply');
    await waitFor(() => expect(asks).toHaveLength(2));

    expect(sends).toHaveLength(0);
  });

  it('removes a sent file and says what stays', async () => {
    messages = [...messages, { ordinal: 3, kind: 'visitor', body: 'here', attachments: [{ id: fileId(1), type: 'png', state: 'available' }, { id: fileId(2), type: null, state: 'removed' }] }];
    await opened();

    expect(screen.getByText('File 2 removed')).toBeVisible();

    await press('Remove file 1');

    expect(await screen.findByText('File removed. Messages that already mention it stay until they expire.')).toBeVisible();
    expect(uploads[0]!.header).toMatchObject({ remove: fileId(1), mode: 'visitor' });
  });

  it('says a copy is kept when the file belongs to a booking', async () => {
    messages = [...messages, { ordinal: 3, kind: 'visitor', body: 'here', attachments: [{ id: fileId(1), type: 'png', state: 'available' }] }];
    removal = { removed: true, retained: 'booking' };
    await opened();
    await press('Remove file 1');

    expect(await screen.findByText('File removed from this chat. A copy is kept with your booking. Messages that already mention it stay until they expire.')).toBeVisible();
  });
});

async function recorded() {
  await press('Record voice message');
  await press('Stop recording');
  await screen.findByLabelText('Your recording');
}

const removals = () => uploads.filter(item => item.header.remove).map(item => item.header.remove);
const sendButton = () => screen.getByRole('button', { name: 'Send' });
const answered = () => {
  messages = [...messages, { ordinal: 3, kind: 'visitor', body: 'A haircut please', modality: 'audio' }, { ordinal: 4, kind: 'ai', body: 'Which day?' }];
  return [200, { revision: 3, input: 3, reply: 4 }] as Answer;
};

async function filesSwitchedOff() {
  hints = { voice: true };
  await press('Refresh messages');
  await waitFor(() => expect(picker()).toBeDisabled());
}

describe('files switched off while a file is held', () => {
  beforeEach(() => {
    hints = { attachments: true, voice: true };
  });

  it('keeps a failed file removable, so typing and voice are never stuck', async () => {
    upload = () => 'lost';
    await attach('form.pdf');
    await filesSwitchedOff();
    fireEvent.change(input(), { target: { value: 'typed' } });

    expect(screen.getByRole('button', { name: 'Retry upload' })).toBeDisabled();
    expect(sendButton()).toBeDisabled();

    await press('Remove form.pdf');

    expect(sendButton()).toBeEnabled();
    expect(screen.queryByLabelText(/^Attach a file/)).not.toBeInTheDocument();

    await recorded();

    expect(screen.getByRole('button', { name: 'Send voice message' })).toBeEnabled();
  });

  it('keeps the words of a typed message with a ready file, which can then be removed', async () => {
    send = () => [200, { failed: 'unavailable' }];
    await attach('form.pdf');
    await filesSwitchedOff();
    fireEvent.change(input(), { target: { value: 'typed' } });
    await press('Send');

    expect(await screen.findByText('Files can’t be sent right now. Remove them, then send your message.')).toBeVisible();
    expect(sends[0]).toMatchObject({ attachments: [fileId(1)] });
    expect(input()).toHaveValue('typed');

    await press('Remove form.pdf');

    await waitFor(() => expect(removals()).toEqual([fileId(1)]));

    send = accepted;
    await press('Send');
    await waitFor(() => expect(sends).toHaveLength(2));

    expect(sends[1]).toMatchObject({ text: 'typed' });
    expect(sends[1]).not.toHaveProperty('attachments');
  });

  it('keeps the recording when its ready file is refused', async () => {
    audio = () => [200, { failed: 'unavailable' }];
    await attach('form.pdf');
    await recorded();
    await filesSwitchedOff();
    await press('Send voice message');

    expect(await screen.findByText('Files can’t be sent right now. Remove them, then send your recording.')).toBeVisible();
    expect(screen.getByLabelText('Your recording')).toBeInTheDocument();

    await press('Remove form.pdf');
    audio = answered;
    await press('Send again');
    await waitFor(() => expect(audios).toHaveLength(2));

    expect(audios[1]).not.toHaveProperty('attachments');
  });
});

describe('too many pages for one message', () => {
  const reason = 'PDFs can have up to 10 pages in one message. Remove a file, then send again.';

  it('says so for a typed message, keeps both files usable and removes one on the server', async () => {
    send = () => [200, { rejected: 'pages' }];
    await attach('one.pdf', 'two.pdf');
    fireEvent.change(input(), { target: { value: 'here' } });
    await press('Send');

    expect(await screen.findByText(reason)).toBeVisible();
    expect(screen.queryByText(/no longer available/)).not.toBeInTheDocument();
    expect(input()).toHaveValue('here');

    await press('Remove two.pdf');

    await waitFor(() => expect(removals()).toEqual([fileId(2)]));

    send = accepted;
    await press('Send');
    await waitFor(() => expect(sends).toHaveLength(2));

    expect(sends[1]).toMatchObject({ attachments: [fileId(1)] });
  });

  it('says so for a recording, which is kept', async () => {
    hints = { attachments: true, voice: true };
    audio = () => [200, { rejected: 'pages' }];
    await attach('one.pdf', 'two.pdf');
    await recorded();
    await press('Send voice message');

    expect(await screen.findByText(reason)).toBeVisible();
    expect(screen.queryByText(/no longer available/)).not.toBeInTheDocument();
    expect(screen.getByLabelText('Your recording')).toBeInTheDocument();

    await press('Remove two.pdf');

    await waitFor(() => expect(removals()).toEqual([fileId(2)]));
  });
});

describe('a lost acknowledgement of a recording with a file', () => {
  it('forgets the file once the turn is confirmed by asking', async () => {
    hints = { attachments: true, voice: true };
    audio = () => 'lost';
    await attach('form.pdf');
    await recorded();
    await press('Send voice message');
    await waitFor(() => expect(asks).toHaveLength(1));

    // Unconfirmed: the file is still held.
    expect(screen.getByText('form.pdf')).toBeVisible();

    audio = answered;
    await press('Check again');

    await waitFor(() => expect(screen.queryByText('form.pdf')).not.toBeInTheDocument());

    fireEvent.change(input(), { target: { value: 'thanks' } });
    await press('Send');
    await waitFor(() => expect(sends).toHaveLength(1));

    expect(sends[0]).not.toHaveProperty('attachments');
  });
});
