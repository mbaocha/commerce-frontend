import { readFileSync } from 'node:fs';

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { VisitorOptionsContext } from '@/components/VisitorOptions';

import ChatFrame from './page';

// The `embedded` and `page` presentations of the one chat engine. VisitorOptions is real here.
vi.mock('@/components/RecoveryView', () => ({ RecoveryView: () => <button type="button" className="control">Earlier chat</button> }));
vi.mock('@/components/VoiceTranscript', () => ({ VoiceTranscript: () => null }));
vi.mock('./ReviewEntry', () => ({ ReviewEntry: () => null }));

const shop = 'https://shop.example';
const slotKey = 'dc-slot-inst-1';
const token = `aaa.${btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 }))}.ccc`.replace(/=/g, '');
const layouts = ['embedded', 'page'] as const;
type Layout = typeof layouts[number];
type Answer = [number, object] | Promise<[number, object]>;

let chat: { control: string; revision: number | null; messages: object[] };
let hints: Record<string, unknown>;
let handlers: Record<string, (body: Record<string, any>) => Answer>;
let requests: { url: string; body: Record<string, any>; auth: string | null }[];
let upload: () => Answer;
let top: { postMessage: ReturnType<typeof vi.fn> };
const popup = { close: vi.fn(), postMessage: vi.fn(), closed: false };

const snapshot = () => ({ messages: chat.messages, revision: chat.revision, control: chat.control, read: 0, unread: false, ...hints });
const history = [{ ordinal: 1, kind: 'visitor', body: 'Hello' }, { ordinal: 2, kind: 'ai', body: 'Hi, how can I help?' }];
const saved = (body: Record<string, any>): Answer => {
  chat.messages = [...history, { ordinal: 3, kind: 'visitor', body: body.text, attachments: body.attachments?.map((id: string) => ({ id, type: 'pdf', state: 'available' })) }, { ordinal: 4, kind: 'ai', body: 'Noted.' }];
  return [200, { revision: 3, input: 3, reply: 4 }];
};
const never = () => new Promise<[number, object]>(() => {});
const sentActions = () => requests.map(item => item.body.action ?? item.url);
const count = (action: string) => sentActions().filter(value => value === action).length;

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

const visit = (query = '') => window.history.pushState({}, '', `/chat?origin=${encodeURIComponent(shop)}&installation=inst-1${query}`);

beforeEach(() => {
  chat = { control: 'ai', revision: 3, messages: history };
  hints = {};
  requests = [];
  handlers = {
    'site': () => [200, { name: 'Shop' }],
    'check': () => [200, {}],
    'issue': () => {
      chat = { control: 'ai', revision: null, messages: [] };
      return [200, {}];
    },
    'history': () => [200, snapshot()],
    'send': saved,
    'control': () => [200, { revision: 4, ordinal: 3 }],
    'customer-identify': () => [200, {}],
    'customer-start': () => [200, { customer: true }],
    'customer-history': () => [200, snapshot()],
    'customer-end': () => [200, {}],
  };
  upload = () => [200, { id: '3d9e5a71-8c24-4b6f-a1d0-59e2c7b84a31', revision: 1, type: 'pdf', bytes: 3, pages: 1, expires: Date.now() + 600_000 }];
  top = { postMessage: vi.fn() };
  vi.stubGlobal('parent', top);
  vi.stubGlobal('top', top);
  vi.stubGlobal('open', vi.fn(() => popup));
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const auth = new Headers(init.headers).get('Authorization');
    let body: Record<string, any>;
    let answer: Answer;
    if (url === '/api/chat') {
      body = JSON.parse(String(init.body));
      requests.push({ url, body, auth });
      answer = handlers[body.action]?.(body) ?? [404, {}];
    } else {
      const data = await read(init.body as Blob);
      const length = new DataView(data.buffer).getUint32(0, false);
      body = JSON.parse(new TextDecoder().decode(data.slice(4, 4 + length)));
      requests.push({ url, body, auth });
      answer = url === '/api/chat/attachments' ? upload() : [200, { revision: 3, input: 3, reply: null }];
    }
    const [status, data] = await answer;
    return new Response(JSON.stringify(data), { status });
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
    constructor() {
      this.port = {
        onmessage: null,
        close: () => {},
        postMessage: (value) => {
          if (value === 'stop') {
            this.port.onmessage?.({ data: new Float32Array(16000).fill(0.1, 320, 8000) });
          }
        },
      };
    }
  });
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => {
    const track = { stop: vi.fn(), muted: false, readyState: 'live' };
    return { getTracks: () => [track], getAudioTracks: () => [track] };
  } } });
  URL.createObjectURL = vi.fn(() => 'blob:local');
  URL.revokeObjectURL = vi.fn();
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: (_key: string, run: () => Promise<unknown>) => run() } });
  localStorage.setItem(slotKey, 'slot-1');
  visit();
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  window.history.pushState({}, '', '/');
});

const message = () => screen.getByLabelText('Message') as HTMLTextAreaElement;
const sendButton = () => screen.getByRole('button', { name: 'Send' });
const type = (value: string) => fireEvent.change(message(), { target: { value } });
const enter = (options: object = {}) => fireEvent.keyDown(message(), { key: 'Enter', ...options });
const picker = () => screen.getByLabelText(/^Attach a file/);
const pick = () => fireEvent.change(picker(), { target: { files: [new File(['abc'], 'form.pdf', { type: 'application/pdf' })] } });

async function press(name: string) {
  const button = await screen.findByRole('button', { name });
  await waitFor(() => expect(button).toBeEnabled());
  // Async, so work the click starts that needs no request also settles inside act.
  await act(async () => {
    fireEvent.click(button);
  });
}

async function start(layout: Layout | 'other', element = <ChatFrame />) {
  if (layout !== 'embedded') {
    visit(`&layout=${layout}`);
  }
  const view = render(element);
  deliver('dc-embed', shop, window.parent);
  if (layout !== 'page') {
    await press('Open chat');
  }
  return view;
}

async function ready(layout: Layout) {
  const view = await start(layout);
  await screen.findByText('Hi, how can I help?');
  await waitFor(() => expect(screen.queryByText('Connecting…')).not.toBeInTheDocument());
  return view;
}

async function signedIn(layout: Layout) {
  await ready(layout);
  await press('Sign in');
  deliver({ type: 'dc-customer-token', jwt: token }, window.location.origin, popup);
  await press('Use my account for this chat');
  await screen.findByText(/^(You’re signed in\.|This chat is with our staff)/);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh messages' })).toBeEnabled());
}

describe('page layout', () => {
  it('opens and connects once, even under strict effects, with no launcher or close control', async () => {
    await start('page', <StrictMode><ChatFrame /></StrictMode>);
    await screen.findByText('Hi, how can I help?');

    expect(top.postMessage.mock.calls.filter(([data]) => data === 'dc-open')).toHaveLength(1);
    expect(count('history')).toBe(1);
    expect(screen.queryByRole('button', { name: 'Open chat' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Close chat' })).not.toBeInTheDocument();
    expect(screen.getByRole('main')).toHaveAttribute('data-layout', 'page');
  });

  it('keeps the chat and the draft on Escape', async () => {
    await ready('page');
    type('half written');
    fireEvent.keyDown(document, { key: 'Escape' });

    expect(message()).toHaveValue('half written');
    expect(top.postMessage.mock.calls.map(([data]) => data)).not.toContain('dc-close');
  });

  it('closes the embedded chat on Escape and returns focus to the launcher', async () => {
    await ready('embedded');
    fireEvent.keyDown(document, { key: 'Escape' });

    await waitFor(() => expect(screen.getByRole('button', { name: 'Open chat' })).toHaveFocus());
  });

  it('treats an unknown layout as embedded', async () => {
    await start('other');

    expect(await screen.findByRole('button', { name: 'Close chat' })).toBeInTheDocument();
    expect(screen.getByRole('main')).toHaveAttribute('data-layout', 'embedded');
  });

  it('renders and requests nothing outside a frame', () => {
    vi.stubGlobal('parent', window);
    visit('&layout=page');
    const { container } = render(<ChatFrame />);

    expect(container).toBeEmptyDOMElement();
    expect(requests).toHaveLength(0);
  });

  it('never opens the frame when the site is refused', async () => {
    handlers.site = () => [500, {}];
    visit('&layout=page');
    render(<ChatFrame />);
    deliver('dc-embed', shop, window.parent);

    expect(await screen.findByText('Chat unavailable')).toBeVisible();
    expect(top.postMessage.mock.calls.map(([data]) => data)).toEqual(['dc-ready']);
  });

  it('shows a returning visitor Connecting, never the welcome', async () => {
    let answer!: (value: [number, object]) => void;
    handlers.history = () => new Promise((resolve) => {
      answer = resolve;
    });
    await start('page');

    expect(await screen.findByText('Connecting…')).toBeVisible();
    expect(screen.queryByRole('heading')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Message')).not.toBeInTheDocument();

    await waitFor(() => expect(count('history')).toBe(1));
    await act(async () => answer([200, snapshot()]));

    expect(await screen.findByText('Hi, how can I help?')).toBeVisible();
    expect(screen.queryByRole('heading')).not.toBeInTheDocument();
  });
});

describe('consent', () => {
  beforeEach(() => localStorage.clear());

  const welcome = async () => {
    await start('page');
    await screen.findByRole('heading', { name: 'How can Shop help you?' });
  };
  const onlySite = () => expect(sentActions()).toEqual(['site']);

  it('sends nothing before an explicit agree, including Enter and the starters', async () => {
    await welcome();

    expect(screen.getByText(/We save ordinary chat messages/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Earlier chat' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'See what I can ask' }));

    expect(message()).toHaveValue('What can you help me with?');

    enter();

    expect(screen.getByRole('button', { name: 'Agree and start chat' })).toHaveFocus();

    fireEvent.submit(message().closest('form')!);
    onlySite();
  });

  it('keeps the draft, the text box and focus through agree, and sends only on Send', async () => {
    await welcome();
    type('Do you open on Sunday?');
    const field = message();
    await press('Agree and start chat');
    await waitFor(() => expect(screen.queryByRole('heading')).not.toBeInTheDocument());
    await waitFor(() => expect(sendButton()).toBeEnabled());

    expect(message()).toBe(field);
    expect(field).toHaveValue('Do you open on Sunday?');

    await waitFor(() => expect(field).toHaveFocus());

    expect(count('send')).toBe(0);

    fireEvent.click(sendButton());
    await waitFor(() => expect(count('send')).toBe(1));
    await screen.findByText('Noted.');
  });

  it('keeps the draft and shows the status when agreeing fails', async () => {
    handlers.issue = () => [500, {}];
    await welcome();
    type('Still here');
    await press('Agree and start chat');

    expect(await screen.findByText('We couldn’t start the chat. Please try again.')).toBeVisible();
    expect(screen.queryByText(/History unavailable/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Agree and start chat' })).toBeEnabled();
    expect(message()).toHaveValue('Still here');
  });

  it('clears the draft when access is refused and shows the refused state without a welcome', async () => {
    handlers.issue = () => [403, {}];
    await welcome();
    type('Secret');
    await press('Agree and start chat');

    expect(await screen.findByRole('button', { name: 'Start new chat' })).toBeInTheDocument();
    expect(screen.queryByRole('heading')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Message')).not.toBeInTheDocument();
    expect(screen.getByText(/We save ordinary chat messages/)).toBeVisible();

    // The refused text is gone, not only hidden: a new chat starts with an empty field.
    handlers.issue = () => {
      chat = { control: 'ai', revision: null, messages: [] };
      return [200, {}];
    };
    await press('Start new chat');

    expect(await screen.findByLabelText('Message')).toHaveValue('');
  });

  it('keeps gated starters hidden when the server hints are off, after a draft written before consent', async () => {
    hints = { takeover: false, enquiry: false };
    await welcome();
    type('Early draft');
    await press('Agree and start chat');
    await waitFor(() => expect(sendButton()).toBeEnabled());
    type('');

    expect(await screen.findByRole('button', { name: 'Explore options' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Talk to a person' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Ask the team a question' })).not.toBeInTheDocument();
  });

  it('keeps the embedded consent step: no text box, notice and agree together', async () => {
    await start('embedded');

    const agree = await screen.findByRole('button', { name: 'Agree and start chat' });

    expect(agree).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Earlier chat' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Message')).not.toBeInTheDocument();

    onlySite();
  });
});

// Identities are random per run; everything else must match.
const comparable = () => requests.map(({ url, body, auth }) => ({
  url,
  auth,
  body: JSON.parse(JSON.stringify(body).replace(/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/g, 'uuid')),
}));

const flows: Record<string, (layout: Layout) => Promise<void>> = {
  send: async (layout) => {
    await ready(layout);
    type('A haircut please');
    fireEvent.click(sendButton());
    await screen.findByText('Noted.');
  },
  files: async (layout) => {
    hints = { attachments: true };
    await ready(layout);
    pick();
    await waitFor(() => expect(sendButton()).toBeEnabled());
    fireEvent.click(sendButton());
    await screen.findByText('Noted.');
  },
  voice: async (layout) => {
    hints = { voice: true };
    await ready(layout);
    await press('Record voice message');
    await press('Stop recording');
    await press('Send voice message');
    await waitFor(() => expect(count('/api/chat/audio')).toBe(1));
    await waitFor(() => expect(count('history')).toBeGreaterThanOrEqual(2));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh messages' })).toBeEnabled());
  },
  takeover: async (layout) => {
    await ready(layout);
    await press('Talk to a person');
    await waitFor(() => expect(count('history')).toBeGreaterThanOrEqual(3));
  },
  signIn: signedIn,
};

describe('same requests in both layouts', () => {
  it.each(Object.keys(flows))('%s', async (name) => {
    const seen = [];
    for (const layout of layouts) {
      // Each layout starts from the same browser: what one run left unanswered is not the other's.
      localStorage.clear();
      localStorage.setItem(slotKey, 'slot-1');
      requests = [];
      chat = { control: 'ai', revision: 3, messages: history };
      visit();
      const view = await (async () => {
        await flows[name]!(layout);
        await waitFor(() => expect(screen.queryByText('Connecting…')).not.toBeInTheDocument());
        return comparable();
      })();
      seen.push(view);
      document.body.innerHTML = '';
    }

    expect(seen[1]).toEqual(seen[0]);
    expect(seen[0]!.length).toBeGreaterThan(2);
  });
});

describe('composer', () => {
  it.each(layouts)('sends on Enter, not on Shift+Enter or while composing (%s)', async (layout) => {
    await ready(layout);
    type('One');
    enter({ shiftKey: true });
    enter({ isComposing: true });
    enter({ keyCode: 229 });

    expect(count('send')).toBe(0);

    enter();
    await waitFor(() => expect(count('send')).toBe(1));
    await screen.findByText('Noted.');
  });

  // The button and the key follow one rule.
  async function held() {
    expect(sendButton()).toBeDisabled();

    const before = requests.length;
    enter();
    await act(async () => {});

    expect(requests).toHaveLength(before);
  }

  it('holds an empty message', async () => {
    await ready('embedded');
    await held();
    type('   ');
    await held();
  });

  it('holds a message over 4096 bytes', async () => {
    await ready('embedded');
    type('é'.repeat(2049));
    await held();
  });

  it('holds while busy', async () => {
    await ready('embedded');
    type('Text');
    handlers.history = never;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh messages' }));
    await held();
  });

  it('holds while a message is unconfirmed', async () => {
    handlers.send = () => [500, {}];
    await ready('embedded');
    type('Text');
    enter();
    await screen.findByRole('button', { name: 'Retry same message' });
    await held();
  });

  it('holds while an invalid phone number is entered, and keeps that number in view', async () => {
    await ready('embedded');
    type('Text');
    const phone = screen.getByLabelText('Contact number for this booking (optional)');
    const details = phone.closest('details')!;
    act(() => {
      details.open = true;
    });
    fireEvent.change(phone, { target: { value: '07700' } });
    act(() => {
      details.open = false;
    });
    await waitFor(() => expect(details.open).toBe(true));
    // The guard is in the handler, so the button and the key both send nothing.
    const before = requests.length;
    fireEvent.click(sendButton());
    enter();
    await act(async () => {});

    expect(requests).toHaveLength(before);
    expect(message()).toHaveValue('Text');
  });

  it.each(['ai', 'waiting'])('holds while a file uploads, with the chat %s', async (control) => {
    hints = { attachments: true };
    upload = never;
    await ready('embedded');
    pick();
    type('Text');
    if (control === 'waiting') {
      chat = { ...chat, control: 'waiting' };
      await press('Refresh messages');
      await screen.findByText('Waiting for a team member');
      await waitFor(() => expect(screen.queryByText('Connecting…')).not.toBeInTheDocument());
      type('Text');
    }
    await held();
  });

  it('holds while a file has not uploaded', async () => {
    hints = { attachments: true };
    upload = () => [500, {}];
    await ready('embedded');
    pick();
    await screen.findByRole('button', { name: /^Retry/ });
    type('Text');
    await held();
  });

  it('sends files with no text on Enter', async () => {
    hints = { attachments: true };
    await ready('embedded');
    pick();
    await waitFor(() => expect(sendButton()).toBeEnabled());
    enter();
    await waitFor(() => expect(count('send')).toBe(1));

    expect(requests.find(item => item.body.action === 'send')!.body).toMatchObject({ text: '', attachments: [expect.any(String)] });

    await screen.findByText('Noted.');
  });
});

describe('header and action row', () => {
  const menu = () => screen.getByLabelText('Chat options').closest('details')!;
  const refreshes = () => screen.queryAllByRole('button', { name: /refresh/i });

  it.each(layouts.flatMap(layout => ['ai', 'waiting', 'joined'].map(control => [layout, control] as const)))('keeps one Refresh control outside the menu (%s, %s)', async (layout, control) => {
    chat.control = control;
    await ready(layout);

    expect(refreshes()).toHaveLength(1);
    expect(refreshes()[0]!.closest('details, header')).toBeNull();
    expect(refreshes()[0]).toBeVisible();
  });

  it.each(['waiting', 'joined'])('keeps one Refresh control for a signed-in customer (%s)', async (control) => {
    chat.control = control;
    await signedIn('page');

    expect(refreshes()).toHaveLength(1);
    expect(refreshes()[0]!.closest('details, header')).toBeNull();
    expect(refreshes()[0]).toBeVisible();
  });

  it.each(layouts)('keeps every signed-in action, with one visible Refresh (%s)', async (layout) => {
    await signedIn(layout);

    expect(refreshes()).toHaveLength(1);
    expect(refreshes()[0]!.closest('details, header')).toBeNull();
    expect(screen.getByRole('button', { name: 'Talk to a person' }).closest('details, header')).toBeNull();

    fireEvent.click(screen.getByLabelText('Chat options'));

    expect(within(menu()).getAllByRole('button').map(button => button.textContent)).toEqual(['Sign out', 'Unlink my account']);

    handlers['customer-history'] = never;
    fireEvent.click(refreshes()[0]!);

    within(menu()).getAllByRole('button').forEach(button => expect(button).toBeDisabled());
  });

  it('closes only the menu on Escape and returns focus to it', async () => {
    await signedIn('embedded');
    type('kept');
    act(() => {
      menu().open = true;
    });
    fireEvent.keyDown(document, { key: 'Escape' });

    expect(menu().open).toBe(false);
    expect(screen.getByLabelText('Chat options')).toHaveFocus();
    expect(message()).toHaveValue('kept');
    expect(screen.getByRole('button', { name: 'Close chat' })).toBeInTheDocument();
  });

  it('opens and closes email settings from outside the menu and header', async () => {
    const host = vi.fn(async () => ({ generation: '6f1c2b9a-0d3e-4c57-9a41-2b7f5e8d1c10', alerts: false, recovery: false }));
    await start('page', <VisitorOptionsContext.Provider value={host}><ChatFrame /></VisitorOptionsContext.Provider>);
    const open = await screen.findByRole('button', { name: 'Email settings' });

    expect(open.closest('details, header')).toBeNull();

    fireEvent.click(open);
    const dialog = screen.getByRole('dialog', { name: 'Email settings' });
    await within(dialog).findByRole('button', { name: 'Verify email and save' });

    expect(dialog.closest('details, header')).toBeNull();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Close settings' }));

    expect(dialog).not.toHaveAttribute('open');
  });
});

describe('access and styling', () => {
  it('names the icon controls', async () => {
    hints = { voice: true, attachments: true };
    await ready('embedded');

    expect(sendButton()).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Record voice message' })).toBeInTheDocument();
    expect(screen.getByLabelText('Attach a file (PDF, PNG or JPEG, up to 5 MB)')).toBeInTheDocument();
    expect(message()).toHaveAccessibleDescription('Record a voice message, or type.');
  });

  it('keeps 44px targets, a focus ring and reduced motion in the stylesheet', () => {
    const css = readFileSync('src/app/chat/widget.css', 'utf8');

    expect(css).toMatch(/:is\(button, input, textarea, summary\)\s*\{[^}]*min-height:\s*44px/);
    expect(css).toMatch(/textarea:focus-visible, summary:focus-visible\)\s*\{[^}]*outline:\s*3px solid var\(--dc-focus\)/);
    expect(css).toMatch(/:is\(input, textarea\)\s*\{[^}]*font-size:\s*16px/);
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
    expect(css).not.toContain('gradient');
  });

  it('has no selector list item that a browser would silently drop', () => {
    const css = readFileSync('src/app/chat/widget.css', 'utf8');

    // `:is()` and `:where()` discard an item that starts with a combinator.
    expect(css).not.toMatch(/:(?:is|where)\((?:[^{]*,)?\s*[>+~]/);
    expect(css).toMatch(/\.dc-widget\[data-layout='page'\] > p\[role\]/);
  });
});

describe('embed script', () => {
  const service = 'https://chat.example';
  function mount(dataset: Record<string, string>) {
    const frame = { style: {} as Record<string, string>, contentWindow: { postMessage: vi.fn() } } as any;
    const listeners: ((event: object) => void)[] = [];
    const appended: unknown[] = [];
    const script = { dataset: { installation: '0a7b3c5d-9e1f-4a2b-8c4d-6e8f0a1b2c3d', revision: '6f1c2b9a-0d3e-4c57-9a41-2b7f5e8d1c10', ...dataset }, src: `${service}/dialogcart-chat.js` };
    const host = { addEventListener: (_: string, listener: (event: object) => void) => listeners.push(listener) } as any;
    host.top = host;
    // eslint-disable-next-line no-new-func
    new Function('document', 'window', 'location', readFileSync('public/dialogcart-chat.js', 'utf8'))(
      { currentScript: script, createElement: () => frame, body: { append: (node: unknown) => appended.push(node) } },
      host,
      { protocol: 'https:', origin: shop },
    );
    const receive = (data: string, origin = service, source = frame.contentWindow) => listeners.forEach(listener => listener({ data, origin, source }));
    const size = () => [frame.style.width || /width:([^;]+)/.exec(frame.style.cssText)?.[1], frame.style.height || /height:([^;]+)/.exec(frame.style.cssText)?.[1]];
    return { frame, appended, receive, size };
  }

  it.each([
    ['the default', {}, null, ['min(400px,100vw)', 'min(680px,100dvh)']],
    ['an unknown', { layout: 'wide' }, null, ['min(400px,100vw)', 'min(680px,100dvh)']],
    ['the page', { layout: 'page' }, 'page', ['100%', '100dvh']],
  ] as [string, Record<string, string>, string | null, string[]][])('sizes %s layout only after a verified open', (_, dataset, query, full) => {
    const { frame, receive, size } = mount(dataset);

    expect(new URL(frame.src).searchParams.get('layout')).toBe(query);
    expect(size()).toEqual(['168px', '72px']);

    receive('dc-open', 'https://other.example');
    receive('dc-open', service, {});

    expect(size()).toEqual(['168px', '72px']);

    receive('dc-open');

    expect(size()).toEqual(full);

    receive('dc-close');

    expect(size()).toEqual(['168px', '72px']);
  });

  it('stays inert on bad configuration', () => {
    expect(mount({ installation: 'nope', layout: 'page' }).appended).toHaveLength(0);
  });
});

describe('a chat continued as its own page', () => {
  const slot = '5f0c6f8e-6f9a-4c57-9f59-2b1d7a9c4e10';

  beforeEach(() => {
    handlers.site = () => [200, { name: 'Shop', linking: true }];
    handlers.check = () => [403, {}];
    handlers['link-status'] = () => [200, { joined: false, offered: false }];
    vi.stubGlobal('parent', window);
    vi.stubGlobal('top', window);
    visit(`&slot=${slot}`);
  });

  it('keeps the business name, the conversation and the customer’s progress after one sign-in', async () => {
    chat.control = 'staff';
    const view = render(<ChatFrame />);

    await screen.findByText(/^Chat access unavailable\. Sign in if you were signed in before/);

    expect(view.container.querySelector('[data-layout="page"]')).toBeInTheDocument();
    expect(screen.getByText('Shop')).toBeInTheDocument();

    await press('Sign in');
    deliver({ type: 'dc-customer-token', jwt: token }, window.location.origin, popup);
    await screen.findByText('Hi, how can I help?');
    await screen.findByText(/^This chat is with our staff/);

    expect(requests.filter(item => item.body.action === 'customer-start').map(item => item.body.slot)).toEqual([slot]);
    expect(count('issue')).toBe(0);
  });

  it('does not bring back the slot it came with once another chat has replaced it', async () => {
    const first = render(<ChatFrame />);
    await screen.findByText(/^Chat access unavailable/);
    first.unmount();
    localStorage.setItem('dc-chat-inst-1', 'slot-later');
    requests = [];
    render(<ChatFrame />);
    await screen.findByText(/^Chat access unavailable/);

    expect(localStorage.getItem('dc-chat-inst-1')).toBe('slot-later');
    expect(requests.find(item => item.body.action === 'check')?.body.slot).toBe('slot-later');
  });
});
