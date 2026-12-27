'use client';

import './widget.css';

import { type ThreadMessageLike, useExternalStoreRuntime } from '@assistant-ui/react';
import { SendHorizontal } from 'lucide-react';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';

import { ChatBody } from '@/components/ChatBody';
import { RecoveryView } from '@/components/RecoveryView';
import { ReplyContext } from '@/components/ReplyContext';
import { VisitorOptions } from '@/components/VisitorOptions';
import { VoiceTranscript } from '@/components/VoiceTranscript';
import { frameHead } from '@/services/chatFrame';

import { Attachments, MAX_BYTES, MAX_FILES, type Picked, problem } from './Attachments';
import { endSession } from './endSession';
import { ChatHeader, ChatMenu, Composer, Starters } from './Presentation';
import { ReviewEntry } from './ReviewEntry';
import { type Clip, VoiceMessage } from './VoiceMessage';
import { type Health, webMemory } from './webMemory';

type Site = { installation: string; origin: string };
type Row = { question?: import('@/services/chatReply').Question; voice?: import('@/services/chatVoice').VoiceStatus; ordinal: number; kind: 'visitor' | 'customer' | 'ai' | 'system' | 'staff'; body: string; modality?: 'audio'; attachments?: { id: string; type: 'pdf' | 'png' | 'jpeg' | null; state: 'available' | 'removed' }[] };
type Page = { discard?: { marker: string; seen: number }; control?: 'ai' | 'waiting' | 'joined'; messages: Row[]; revision: number | null; pending?: { retry: string; input: number }; read: number; unread: boolean; takeover?: false; enquiry?: false; return?: false; voice?: true; attachments?: true | 'sign-in'; others?: string; recorded?: string[] };
// `voice`: a saved recording, or (`files`) a saved message with files, whose reply is pending. It is asked
// about and never resent.
type Submission = { composed?: number; voice?: true; files?: true; attachments?: string[]; contact_phone?: string; marker?: string; control?: 'discard' | 'takeover' | 'return' | 'message';seen?: number; slot: string; text: string; revision: number | null; retry: string; accepted?: number };
const labels = { visitor: 'You', customer: 'You', ai: 'DialogCart assistant', staff: 'Staff', system: 'Conversation update' };
const empty: Row[] = [];

// A message of files alone has no words; the thread still needs a text part.
const shownText = (row: Row) => row.body || '\u200B';

function convertMessage(row: Row): ThreadMessageLike {
  return {
    id: String(row.ordinal),
    role: row.kind === 'system' ? 'system' : row.kind === 'customer' || row.kind === 'visitor' ? 'user' : 'assistant',
    content: shownText(row),
  };
}

const invalidRow = (row: Row, after: number) => row.ordinal <= after || (!row.body.trim() && !row.attachments?.length) || !Object.hasOwn(labels, row.kind);

class Throttled extends Error {}

class AccessDenied extends Error {}
class ControlChanged extends Error {}
class Conflict extends Error {}
class Unavailable extends Error {}
// A verified history request refused with a current token: this sign-in no longer reaches the chat.
class SignInEnded extends Error {}
class TokenNeeded extends Error {}
class Stale extends Error {}

const signInAgain = 'Sign in again in the sign-in window.';
const unconfirmedSignOut = 'This chat is closed on this browser, but we couldn\'t end your account sign-in. You may still be signed in elsewhere, including WhatsApp.';
const unconfirmed = 'Your message wasn’t confirmed. Retry the same action or refresh.';
const waiting = 'Message saved. A reply is still pending. Retry to check its status.';

// `exp` is read only to avoid relying on a lapsed token; the server does the verification.
function lifetime(token: string | null) {
  try {
    const { exp } = JSON.parse(atob(token!.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/')));
    return typeof exp === 'number' ? exp * 1000 - Date.now() : null;
  } catch {
    return null;
  }
}
const notConfirmed = 'We couldn’t confirm your typed message. It’s back in the message box. Check the messages before sending it again.';
const typeInstead = 'Voice messages aren’t available right now. Please type your message.';
const checking = 'We couldn’t confirm your voice message. Check again before sending it.';
// A recording is kept at most 15 minutes.
const KEPT = 900_000;

type Outcome =
  | { revision: number; input: number; reply: number | null }
  | { failed: 'retry' | 'spent' | 'unavailable' | 'attachments' }
  | { rejected: string }
  | { resolved: 'none' };

async function audioRequest(header: object, audio: Blob | null, bearer?: string): Promise<Outcome> {
  const head = frameHead(header);
  const response = await fetch('/api/chat/audio', {
    method: 'POST',
    redirect: 'error',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/octet-stream', ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
    body: new Blob(audio ? [head, audio] : [head]),
    // The upload precedes the 60 s deadline.
    signal: AbortSignal.timeout(90000),
  });
  if (response.status === 429) {
    throw new Throttled();
  }
  if (!response.ok) {
    throw response.status === 403 ? new AccessDenied() : new Error('Request unavailable');
  }
  const result = await response.json();
  if (Number.isSafeInteger(result?.input) && Number.isSafeInteger(result.revision)
    ? result.reply !== null && !Number.isSafeInteger(result.reply)
    : !['retry', 'spent', 'unavailable', 'attachments'].includes(result?.failed) && typeof result?.rejected !== 'string' && result?.resolved !== 'none') {
    throw new Error('Request unavailable');
  }
  return result;
}

type Upload = { id: string } | { rejected: string };

async function attachmentRequest(header: object, file: Blob | null, bearer?: string) {
  const head = frameHead(header);
  const response = await fetch('/api/chat/attachments', {
    method: 'POST',
    redirect: 'error',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/octet-stream', ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
    body: new Blob(file ? [head, file] : [head]),
    signal: AbortSignal.timeout(90000),
  });
  if (response.status === 429) {
    throw new Throttled();
  }
  if (!response.ok) {
    throw new Error('Request unavailable');
  }
  return response.json();
}

type Handover = { action: 'takeover' | 'return'; retry: string; revision: number; seen: number };

async function request(site: Site, data: object, bearer?: string) {
  const response = await fetch('/api/chat', {
    method: 'POST',
    redirect: 'error',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json', ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
    body: JSON.stringify({ ...site, ...data }),
    signal: AbortSignal.timeout(68000),
  });
  if (response.status === 409 && 'action' in data && data.action === 'control') {
    throw new ControlChanged();
  }
  if (response.status === 429) {
    throw new Throttled();
  }
  if (bearer && response.status === 409) {
    throw new Conflict();
  }
  if (bearer && response.status === 503) {
    throw new Unavailable();
  }
  if (!response.ok) {
    throw response.status === 403 ? new AccessDenied() : new Error('Request unavailable');
  }
  return response.json();
}

type Layout = 'embedded' | 'page';

export default function ChatFrame() {
  const [site, setSite] = useState<Site>();
  const [name, setName] = useState('');
  const [linking, setLinking] = useState(false);
  const [failed, setFailed] = useState(false);
  const [layout, setLayout] = useState<Layout>('embedded');
  useEffect(() => {
    const query = new URLSearchParams(location.search);
    const origin = query.get('origin');
    const installation = query.get('installation');
    // ADR-012 6E-b: a chat continued from a link opens here as its own page, because its cookie is not the embed's.
    const continued = parent === window ? query.get('slot') : null;
    if (!origin || !installation || (parent === window && !continued) || parent !== top || origin === location.origin) {
      return;
    }
    const target = { installation, origin };
    if (continued) {
      if (/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(continued)) {
        request(target, { action: 'site' }).then((result) => {
          if (result.linking === true) {
            // Applied once: a reload must not undo "Sign out" or "Start new chat".
            const applied = `dc-continued-${installation}`;
            if (localStorage.getItem(applied) !== continued) {
              localStorage.setItem(`dc-chat-${installation}`, continued);
              localStorage.setItem(applied, continued);
            }
            setName(result.name);
            setLinking(true);
            // It is the whole tab, so it is shown as its own page.
            setLayout('page');
            setSite(target);
          }
        }).catch(() => setFailed(true));
      }
      return;
    }
    function receive(event: MessageEvent) {
      if (event.source !== parent || event.origin !== origin || event.data !== 'dc-embed') {
        return;
      }
      window.removeEventListener('message', receive);
      request(target, { action: 'site' }).then((result) => {
        setName(result.name);
        setLinking(result.linking === true);
        // Presentation only: never part of a request.
        setLayout(query.get('layout') === 'page' ? 'page' : 'embedded');
        setSite(target);
      }).catch(() => setFailed(true));
    }
    window.addEventListener('message', receive);
    parent.postMessage('dc-ready', origin);
    return () => window.removeEventListener('message', receive);
  }, []);
  if (!site) {
    return failed ? <p role="status">Chat unavailable</p> : null;
  }
  return <Widget site={site} name={name} linking={linking} layout={layout} />;
}

function Widget({ site, name, linking, layout }: { site: Site; name: string; linking: boolean; layout: Layout }) {
  const health = useRef<Health>({ broken: false, stuck: false });
  const memory = webMemory(site.installation, health.current);
  const [open, setOpen] = useState(false);
  // Page layout only: true once the first connection has settled, whatever its outcome.
  const [connected, setConnected] = useState(false);
  const [contactOpen, setContactOpen] = useState(false);
  const agree = useRef<HTMLButtonElement>(null);
  const loaded = useRef(false);
  const [slot, setSlot] = useState<string | null>(null);
  const [denied, setDenied] = useState(false);
  const [page, setPage] = useState<Page>();
  const [review, setReview] = useState<string>();
  const [phone, setPhone] = useState('');
  const contact = phone.replace(/[ ().-]/g, '');
  const invalidPhone = !!phone.trim() && !/^\+\d{7,15}$/.test(contact);
  const [draft, writeDraft] = useState('');
  const [composition, setComposition] = useState<{ slot: string; revision: number; ordinal: number }>();

  // Programmatic drafts (including restored and refused text) have no display proof.
  function setDraft(text: string) {
    setComposition(undefined);
    writeDraft(text);
  }

  function composedAt(text: string) {
    return composition && composition.slot === slot && composition.revision === page?.revision
      && text === draft && text.trim()
      ? composition.ordinal
      : undefined;
  }
  const [pending, setPending] = useState<Submission>();
  const [handover, setHandover] = useState<Handover>();
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const invalid = new TextEncoder().encode(draft).length > 4096;
  // Unconfirmed typed text put back in the box. Its notice lasts while the text is there unedited.
  const [kept, setKept] = useState<string>();
  const running = useRef(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const keep = useRef<HTMLButtonElement>(null);
  const retry = useRef<HTMLButtonElement>(null);
  const opened = useRef(false);
  const launcher = useRef<HTMLButtonElement>(null);
  const log = useRef<HTMLOListElement>(null);
  const rows = page?.messages ?? empty;
  // Customer mode (ADR-011 D05-A.1): sign-in identifies the customer with or without a chat; using it for
  // this chat is a separate explicit action. Verified history only, through the sign-in popup's JWTs.
  const [customer, setCustomer] = useState(false);
  const [identified, setIdentified] = useState(false);
  // ADR-012 6E-b, only while linking is on: the WhatsApp offer, and a sign-out the server has not confirmed.
  const [whatsapp, setWhatsapp] = useState<{ joined: boolean; offered: boolean; url?: string }>();
  const [unfinished, setUnfinished] = useState(false);
  const finishing = useRef(false);
  const popup = useRef<Window | null>(null);
  const jwt = useRef<string | null>(null);
  const wanted = useRef(false);
  // When each retry identity last went unanswered. Longer than the 60 s send deadline, that attempt can no longer
  // be applied, so history loaded afterwards is final.
  const unanswered = useRef(new Map<string, number>());
  const settled = (command: { retry: string }) => Date.now() - (unanswered.current.get(command.retry) ?? -Infinity) >= 65000;
  const usable = () => (lifetime(jwt.current) ?? 0) > 5000;
  const expired = () => !jwt.current || (lifetime(jwt.current) ?? Infinity) <= 5000;

  // ADR-012 5B: at most one recording, held until the server has it, refuses it for good, or it is let go.
  const [clip, setClipState] = useState<Clip>();
  const held = useRef<Clip | undefined>(undefined);
  const expiry = useRef<number | undefined>(undefined);
  const tokenWait = useRef<{ id: string; resolve: (jwt: string) => void } | undefined>(undefined);
  // Pending recordings already answered for; a reload asks once on its own.
  const asked = useRef(new Set<string>());

  // ADR-012 5C.1: files for the next message. Uploads run one at a time, outside the chat lock.
  const [files, setFilesState] = useState<Picked[]>([]);
  const picked = useRef<Picked[]>([]);
  const queue = useRef(Promise.resolve());
  // What a send took from the composer, so a refusal can give it back.
  const taken = useRef<Picked[]>([]);
  // The files that went with a recording, forgotten once its turn is confirmed.
  const spoken = useRef<{ retry: string; ids: string[] } | undefined>(undefined);
  const uploading = files.some(item => item.state === 'uploading');
  const attached = files.filter(item => item.state === 'ready').map(item => item.id!);

  function setFiles(next: Picked[]) {
    for (const item of picked.current) {
      if (item.url && !next.some(other => other.url === item.url)) {
        URL.revokeObjectURL(item.url);
      }
    }
    picked.current = next;
    setFilesState(next);
  }

  const change = (upload: string, update: Partial<Picked>) => setFiles(picked.current.map(item => item.upload === upload ? { ...item, ...update } : item));

  async function removeFile(active: string, id: string) {
    const token = customer ? jwt.current ?? undefined : undefined;
    const result = await attachmentRequest({ ...site, slot: active, mode: customer ? 'customer' : 'visitor', remove: id }, null, token);
    if (result?.removed !== true) {
      throw new Error('Request unavailable');
    }
    return result.retained === 'booking';
  }

  async function uploadFile(item: Picked) {
    if (!picked.current.some(other => other.upload === item.upload)) {
      return;
    }
    let result: Upload;
    try {
      if (customer) {
        const token = await freshToken();
        if (!token) {
          change(item.upload, { state: 'failed' });
          setStatus(signInAgain);
          return;
        }
        jwt.current = token;
      }
      result = await attachmentRequest({ ...site, slot: item.slot, mode: customer ? 'customer' : 'visitor', upload: item.upload, declared_type: item.file.type }, item.file, customer ? jwt.current ?? undefined : undefined);
    } catch (error) {
      change(item.upload, { state: 'failed' });
      setStatus(error instanceof Throttled ? 'Chat limit reached. Please wait a minute, then retry the upload.' : 'The upload wasn’t confirmed. Retry it, or remove the file.');
      return;
    }
    if (!('id' in result)) {
      change(item.upload, { state: 'failed', problem: problem(result.rejected) });
    } else if (picked.current.some(other => other.upload === item.upload)) {
      change(item.upload, { state: 'ready', id: result.id });
    } else {
      // Removed while it was uploading.
      await removeFile(item.slot, result.id).catch(() => {});
    }
  }

  function upload(item: Picked) {
    queue.current = queue.current.then(() => uploadFile(item)).catch(() => {});
  }

  function pick(chosen: File[]) {
    if (!slot) {
      return;
    }
    const added = chosen.slice(0, MAX_FILES - picked.current.length).map((file): Picked => {
      const oversize = file.size > MAX_BYTES;
      return {
        upload: crypto.randomUUID(),
        slot,
        file,
        url: file.type.startsWith('image/') ? URL.createObjectURL(file) : undefined,
        state: oversize ? 'failed' : 'uploading',
        problem: oversize ? problem('size') : undefined,
      };
    });
    setFiles([...picked.current, ...added]);
    added.filter(item => item.state === 'uploading').forEach(upload);
  }

  function dropFile(item: Picked) {
    setFiles(picked.current.filter(other => other.upload !== item.upload));
    if (item.id) {
      void removeFile(item.slot, item.id).catch(() => {});
    }
  }

  // Gives a refused message's words and files back, as the draft of a new message.
  function giveBack(text: string) {
    setPending(undefined);
    setDraft(text);
    setFiles(taken.current.map(item => ({ ...item, url: undefined })));
    taken.current = [];
  }

  // Says why the held files stopped a message. Only a file known to be unusable is marked.
  function filesRefused(result: { failed?: string; rejected?: string }, what: 'message' | 'recording') {
    if (result.failed === 'unavailable') {
      setStatus(`Files can’t be sent right now. Remove them, then send your ${what}.`);
    } else if (result.rejected === 'pages') {
      setStatus('PDFs can have up to 10 pages in one message. Remove a file, then send again.');
    } else if (result.rejected === 'text') {
      setStatus('These PDFs have too much text for one message. Remove a file, then send again.');
    } else if (picked.current.length === 1) {
      setFiles(picked.current.map(item => ({ ...item, state: 'again', problem: problem('removed') })));
      setStatus('A file is no longer available. Remove it, then add it again.');
    } else {
      setStatus('One of your files is no longer available. Remove the files, then add them again.');
    }
  }

  function refused(text: string, result: { failed?: string; rejected?: string }) {
    giveBack(text);
    if (result.failed === 'spent') {
      setStatus('That message wasn’t sent. Check the chat before sending again.');
    } else {
      filesRefused(result, 'message');
    }
  }

  // Removes a file a message already names.
  async function removeSent(id: string) {
    await voiceAction(async (active) => {
      let kept: boolean;
      try {
        kept = await removeFile(active, id);
      } catch {
        setStatus('We couldn’t remove that file. Try again.');
        return;
      }
      setPage(current => current && { ...current, messages: current.messages.map(row => row.attachments ? { ...row, attachments: row.attachments.map(item => item.id === id ? { ...item, state: 'removed' } : item) } : row) });
      setStatus(kept
        ? 'File removed from this chat. A copy is kept with your booking. Messages that already mention it stay until they expire.'
        : 'File removed. Messages that already mention it stay until they expire.');
    });
  }

  function setClip(next?: Clip) {
    if (held.current && held.current.url !== next?.url) {
      URL.revokeObjectURL(held.current.url);
    }
    if (!next) {
      clearTimeout(expiry.current);
    }
    held.current = next;
    setClipState(next);
  }

  function keepFor() {
    clearTimeout(expiry.current);
    expiry.current = window.setTimeout(() => {
      setClip(undefined);
      setStatus('Your recording expired. Record again or type.');
    }, KEPT);
  }

  useEffect(() => {
    const clear = () => setClip(undefined);
    window.addEventListener('pagehide', clear);
    return () => {
      window.removeEventListener('pagehide', clear);
      clearTimeout(expiry.current);
    };
  }, []);

  // A fresh token from the open sign-in window, or null.
  function freshToken() {
    const target = popup.current as (Window & { closed?: boolean }) | null;
    if (!target || target.closed) {
      return Promise.resolve(null);
    }
    const id = crypto.randomUUID();
    return new Promise<string | null>((resolve) => {
      const timer = window.setTimeout(() => {
        tokenWait.current = undefined;
        resolve(null);
      }, 5000);
      tokenWait.current = {
        id,
        resolve: (value) => {
          clearTimeout(timer);
          tokenWait.current = undefined;
          resolve(value);
        },
      };
      target.postMessage({ type: 'dc-customer-token-request', id }, location.origin);
    });
  }

  const loadHistory = async (active: string) => customer
    ? customerHistory(active, true)
    : { ...await history(active), reread: false };

  // Shows what the server holds after a receipt. The message is already saved.
  async function saved(active: string, receipt: { revision: number; input: number; reply: number | null }, retry: string) {
    memory.receipt(active, retry, receipt);
    asked.current.add(retry);
    setClip(undefined);
    taken.current = [];
    const went = spoken.current?.retry === retry ? spoken.current.ids : [];
    if (went.length) {
      setFiles(picked.current.filter(item => !item.id || !went.includes(item.id)));
    }
    const unresolved: Submission | undefined = receipt.reply === null
      ? { voice: true, slot: active, text: '', retry, revision: receipt.revision, accepted: receipt.input }
      : undefined;
    setPending(unresolved);
    try {
      const latest = await loadHistory(active);
      const outcome = settle(active, latest, unresolved, customer ? handover : undefined, customer);
      if (!outcome.recovered) {
        setStatus(outcome.unresolved ? waiting : '');
      }
    } catch {
      setStatus('Message saved. Refresh to see replies.');
    }
  }

  // Asks what became of a recording. It never sends audio, whatever the hints or the panel say.
  async function ask(active: string, retry: string) {
    const what = pending?.files ? 'message' : 'voice message';
    if (customer && !usable()) {
      setStatus(signInAgain);
      return;
    }
    const recorded = () => held.current?.retry === retry ? held.current : undefined;
    let result: Outcome;
    try {
      result = await audioRequest({ ...site, slot: active, retry, revision: null, mode: customer ? 'customer' : 'visitor', resolve: true }, null, customer ? jwt.current ?? undefined : undefined);
    } catch (error) {
      if (error instanceof AccessDenied) {
        if (customer && expired()) {
          setStatus(signInAgain);
          return;
        }
        if (!customer) {
          setClip(undefined);
          setPage(undefined);
          setPending(undefined);
          setDenied(true);
          setStatus('Chat access unavailable. Check the site or start a new chat.');
          return;
        }
        try {
          setPage(await customerHistory(active, true));
        } catch (reload) {
          if (reload instanceof SignInEnded) {
            await ended(active);
            return;
          }
        }
      }
      // Still unknown, including after a limit: nothing about the recording changes.
      setStatus(error instanceof Throttled
        ? 'Chat limit reached. Please wait a minute, then check again.'
        : `Still checking your ${what}. Check again.`);
      return;
    }
    if ('input' in result) {
      await saved(active, result, retry);
      return;
    }
    if (!('resolved' in result)) {
      setStatus(`Still checking your ${what}. Check again.`);
      return;
    }
    const item = recorded();
    if (item) {
      setClip({ ...item, state: 'unsaved' });
      setStatus('That recording wasn’t saved. Send it again, or discard it and type.');
      return;
    }
    setPending(undefined);
    try {
      setPage(await loadHistory(active));
      setStatus('Check the messages before continuing.');
    } catch {
      setStatus('History unavailable. Refresh to check for replies.');
    }
  }

  async function voiceAction(run: (active: string) => Promise<void>) {
    if (running.current) {
      return;
    }
    running.current = true;
    setBusy(true);
    try {
      await navigator.locks.request(memory.lock, async () => {
        memory.retire();
        const active = memory.slot();
        if (!active || active !== slot) {
          setClip(undefined);
          setStatus('Chat access changed. Reconnect to continue.');
          return;
        }
        await run(active);
      });
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  const checkVoice = (retry: string) => voiceAction(active => ask(active, retry));

  function recorded(audio: Blob) {
    if (!slot) {
      return;
    }
    setClip({ slot, retry: crypto.randomUUID(), audio, url: URL.createObjectURL(audio), state: 'draft' });
    keepFor();
    setStatus('Listen to your recording, then send or discard it.');
  }

  function sendVoice() {
    void voiceAction(async (active) => {
      const item = held.current;
      if (!item || item.slot !== active || item.state === 'unknown' || pending) {
        return;
      }
      setStatus('');
      // A signed-in upload, transcription and reply can outlive a cached token.
      if (customer) {
        const token = await freshToken();
        if (!token) {
          setStatus(signInAgain);
          return;
        }
        jwt.current = token;
      }
      let latest: Page;
      try {
        latest = await loadHistory(active);
      } catch (error) {
        if (error instanceof SignInEnded) {
          await ended(active);
        } else {
          setStatus(error instanceof TokenNeeded ? signInAgain : 'History unavailable. Your recording is kept. Try again.');
        }
        return;
      }
      setPage(latest);
      if (page && page.revision !== latest.revision && !(page.revision === null && latest.revision === 1)) {
        setStatus('The conversation changed. Review it before sending.');
        return;
      }
      if (recover(active, latest)) {
        return;
      }
      // Voice was switched off: no later attempt could send this recording.
      if (!latest.voice) {
        setClip(undefined);
        setStatus(typeInstead);
        return;
      }
      if (latest.control && latest.control !== 'ai') {
        setStatus('This chat is with our staff. Please type your message.');
        return;
      }
      if (customer && (lifetime(jwt.current) ?? 0) < 45000) {
        setStatus(signInAgain);
        return;
      }
      // The recording may have been let go while waiting.
      if (held.current !== item) {
        return;
      }
      if (invalidPhone) {
        return;
      }
      // A retry keeps the recording's identity; anything else is a new message.
      const again = item.sent && item.state !== 'unsaved';
      const next: Clip = item.state === 'unsaved'
        ? { ...item, retry: crypto.randomUUID(), supersedes: item.retry, state: 'unknown', sent: true }
        : { ...item, state: 'unknown', sent: true };
      setClip(next);
      if (!item.sent) {
        keepFor();
      }
      let result: Outcome;
      const sending = attached.length ? attached : undefined;
      try {
        spoken.current = { retry: next.retry, ids: attached };
        const said = again ? memory.again(active, next.retry) : memory.take(active, next.retry, latest);
        result = await audioRequest({ ...site, slot: active, retry: next.retry, revision: latest.revision, mode: customer ? 'customer' : 'visitor', supersedes: next.supersedes, contact_phone: contact || undefined, attachments: sending, ...said, ...memory.mark(active, next.retry) }, next.audio, customer ? jwt.current ?? undefined : undefined);
      } catch (error) {
        if (error instanceof Throttled) {
          // Refused before any reservation.
          if (held.current === next) {
            setClip({ ...next, state: 'retry' });
          }
          setStatus('Chat limit reached. Please wait a minute, then try again or type.');
          return;
        }
        setStatus(checking);
        await ask(active, next.retry);
        return;
      }
      if ('input' in result) {
        await saved(active, result, next.retry);
      } else if ('rejected' in result || ('failed' in result && result.failed === 'attachments')) {
        // Refused before any reservation: the recording stays; the files must be added again.
        if (held.current === next) {
          setClip({ ...next, state: 'retry' });
        }
        filesRefused(result, 'recording');
      } else if ('resolved' in result || result.failed === 'spent') {
        await ask(active, next.retry);
      } else if (result.failed === 'unavailable' && sending) {
        // Refused with files named: the recording stays, to be sent without them.
        if (held.current === next) {
          setClip({ ...next, state: 'unsaved' });
        }
        filesRefused(result, 'recording');
      } else if (result.failed === 'retry') {
        if (held.current === next) {
          setClip({ ...next, state: 'retry' });
        }
        setStatus('That didn’t go through. Try again or type.');
      } else {
        setClip(undefined);
        setStatus(typeInstead);
      }
    });
  }

  useEffect(() => {
    if (!pending?.voice || busy || running.current || asked.current.has(pending.retry)) {
      return;
    }
    asked.current.add(pending.retry);
    void checkVoice(pending.retry);
    // Once per pending recording: `checkVoice` is read from the render that saw it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending, busy]);

  // 403, 409 and 429 are the only answers that prove this attempt was not applied later.
  function failed(command: { retry: string }, error: unknown) {
    if (!(error instanceof AccessDenied || error instanceof Conflict || error instanceof Throttled)) {
      unanswered.current.set(command.retry, Date.now());
    }
  }

  function anonymous(message: string) {
    setClip(undefined);
    setFiles([]);
    memory.forget();
    setCustomer(false);
    setSlot(null);
    setPage(undefined);
    setPhone('');
    setDraft('');
    setPending(undefined);
    setHandover(undefined);
    setStatus(message);
  }

  // A sign-in the server no longer accepts. With linking the cookie is kept, so signing in again resumes the chat.
  async function ended(active: string | null) {
    if (!linking) {
      await request(site, { action: 'customer-end', slot: active }).catch(() => {});
      anonymous('Your sign-in ended. Start a new chat to continue.');
      return;
    }
    jwt.current = null;
    setIdentified(false);
    setCustomer(false);
    setDenied(true);
    setPage(undefined);
    setPending(undefined);
    setHandover(undefined);
    setStatus('Your sign-in ended. Sign in again to return to this chat.');
  }

  async function finishSignOut(token: string) {
    if (await endSession(token).catch(() => false)) {
      popup.current?.close();
      popup.current = null;
      jwt.current = null;
      setUnfinished(false);
      setStatus('Signed out. Start a new chat to continue.');
    } else {
      setStatus(unconfirmedSignOut);
    }
  }

  async function whatsappAction(action: 'link-status' | 'link-whatsapp' | 'link-detach') {
    if (!slot) {
      return;
    }
    try {
      const result = await request(site, { action, slot }, customer ? jwt.current ?? undefined : undefined);
      if (action === 'link-whatsapp') {
        if (result.status === 'return') {
          setWhatsapp({ joined: false, offered: true, url: result.url });
        } else {
          setStatus('WhatsApp can’t be added right now.');
        }
      } else if (action === 'link-detach') {
        setWhatsapp(undefined);
        setStatus('WhatsApp was removed from this chat.');
      } else {
        setWhatsapp(previous => ({ joined: !!result.joined, offered: !!result.offered, url: result.joined ? undefined : previous?.url }));
      }
    } catch {
      if (action === 'link-status') {
        setWhatsapp(undefined);
      } else {
        setStatus('WhatsApp status unknown. Refresh to check.');
      }
    }
  }

  async function customerHistory(active: string, held: boolean, read: number | null = null) {
    async function load(revision: number | null, mark: number | null) {
      let after = 0;
      const messages: Row[] = [];
      let result: Page;
      do {
        try {
          result = await request(site, { action: 'customer-history', slot: active, after, revision, read: after ? null : mark, markers: memory.report(active) }, jwt.current ?? undefined);
        } catch (error) {
          if (error instanceof AccessDenied) {
            throw revision !== null ? new Stale() : expired() ? new TokenNeeded() : new SignInEnded();
          }
          throw error;
        }
        revision = result.revision;
        memory.confirmed(result.recorded);
        for (const row of result.messages) {
          if (invalidRow(row, after)) {
            throw new Error('Invalid history');
          }
          messages.push(row);
          after = row.ordinal;
        }
      } while (result.messages.length === 50);
      if (result.discard && (messages.at(-1)?.kind !== 'ai' || messages.at(-1)?.ordinal !== result.discard.seen)) {
        throw new Error('Invalid presentation');
      }
      memory.shown(active, { ...result, messages });
      return { ...result, messages, reread: false };
    }
    try {
      return await load(read ? page?.revision ?? null : null, read);
    } catch (error) {
      if (!(error instanceof Stale)) {
        throw error;
      }
    }
    // The chat moved on, or the read position expired: load once more from the start and never resend `read`.
    if (held && !usable()) {
      throw new TokenNeeded();
    }
    try {
      return { ...await load(null, null), reread: !!read };
    } catch (error) {
      throw error instanceof Stale ? new Unavailable() : error;
    }
  }

  function popupSignIn() {
    popup.current = window.open('/chat/sign-in', 'dc-customer-sign-in', 'popup,width=480,height=680');
    setStatus(popup.current ? 'Complete sign-in in the new window.' : 'Allow pop-ups to sign in.');
  }

  async function identify() {
    if (running.current || !jwt.current) {
      return;
    }
    // With linking, signing in to a chat this browser can't read asks for that chat at once.
    const resume = linking && denied;
    let signed = false;
    running.current = true;
    setBusy(true);
    try {
      await request(site, { action: 'customer-identify' }, jwt.current);
      signed = true;
      setIdentified(true);
      setStatus('Signed in. You can use your account for a chat.');
    } catch (error) {
      setStatus(error instanceof AccessDenied
        ? 'This account can’t be used for customer chat. Business and staff accounts are not allowed.'
        : error instanceof Throttled
          ? 'Too many attempts. Please wait a few minutes and try again.'
          : `Sign-in is unavailable right now. ${page ? 'You can keep chatting without it.' : 'Please try again.'}`);
    } finally {
      running.current = false;
      setBusy(false);
    }
    if (resume && signed) {
      await account('start');
    }
  }

  // A staff reply advances the last message without changing ownership.
  const movedOn = (command: Handover, latest: Page) => latest.revision !== command.revision || latest.messages.at(-1)?.ordinal !== command.seen;

  async function account(action: 'start' | 'refresh' | 'end' | 'unlink') {
    const active = slot;
    if (running.current || !active) {
      return;
    }
    running.current = true;
    setBusy(true);
    let loading = false;
    try {
      if (action === 'end') {
        // The account session ends on the server first; this browser's chat is closed whatever the answer.
        let confirmed = true;
        if (linking) {
          const token = usable() ? jwt.current : await freshToken();
          confirmed = !!token && await endSession(token).catch(() => false);
        }
        await request(site, { action: 'customer-end', slot: active });
        popup.current?.close();
        popup.current = null;
        jwt.current = null;
        setIdentified(false);
        setUnfinished(!confirmed);
        anonymous(confirmed ? 'Signed out of this conversation. Start a new chat to continue.' : unconfirmedSignOut);
        return;
      }
      if (!jwt.current || (action === 'refresh' && (pending || handover) && !usable())) {
        setStatus(signInAgain);
        return;
      }
      if (action === 'unlink') {
        await request(site, { action: 'customer-unlink', slot: active }, jwt.current);
        setIdentified(false);
        if (customer) {
          anonymous('Account link removed. Start a new chat to continue.');
        } else {
          setStatus('Account link removed.');
        }
        return;
      }
      if (action !== 'refresh') {
        const started = await request(site, { action: 'customer-start', slot: active }, jwt.current);
        if (!started?.customer) {
          setIdentified(false);
          setStatus('Your sign-in is no longer active for this business. Sign in again.');
          return;
        }
        setCustomer(true);
      }
      loading = true;
      const history = await customerHistory(active, !!(pending || handover));
      setDenied(false);
      if (page && page.revision !== history.revision) {
        setDraft('');
      }
      const { unresolved, recovered, dropped } = settle(active, history, pending, handover, true);
      if (!recovered) {
        setStatus(dropped
          ? 'Check the messages before sending it again.'
          : unresolved
            ? unresolved.accepted ? waiting : unconfirmed
            : history.messages.length ? 'Signed in. Showing your saved conversation.' : 'Signed in. This chat has no messages yet.');
      }
    } catch (error) {
      if (error instanceof SignInEnded || error instanceof AccessDenied) {
        if (error instanceof AccessDenied && customer && expired()) {
          setStatus(signInAgain);
        } else if (customer || action === 'refresh') {
          await ended(active);
        } else {
          setStatus('Sign-in could not be used for this chat.');
        }
      } else if (error instanceof TokenNeeded) {
        setStatus(signInAgain);
      } else if (error instanceof Conflict) {
        setStatus('This account is already open in another chat. Sign out there first.');
      } else if (error instanceof Unavailable) {
        // Without a page there is no chat to read, so none to keep using.
        setStatus(loading ? 'History unavailable. Refresh to check for replies.' : `Sign-in is unavailable right now. ${page ? 'You can keep chatting without it.' : 'Please try again.'}`);
      } else if (error instanceof Throttled) {
        setStatus('Too many attempts. Please wait a few minutes and try again.');
      } else {
        setStatus('Sign-in status unknown. Refresh to check.');
      }
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  // Signed-in handover and return. Without an explicit answer the same retry identity is kept.
  async function handOver(command: Handover) {
    const active = slot;
    if (running.current || !active) {
      return;
    }
    if (!jwt.current || ((pending || handover) && !usable())) {
      setStatus(signInAgain);
      return;
    }
    running.current = true;
    setBusy(true);
    setStatus('');
    setHandover(command);
    try {
      const result = await request(site, { action: 'customer-control', slot: active, command }, jwt.current);
      const blocked = result?.blocked === true && command.action === 'return';
      if (!blocked && (result?.revision !== command.revision + 1 || result?.ordinal !== command.seen + 1)) {
        throw new Error('Unknown outcome');
      }
      setHandover(undefined);
      try {
        setPage(await customerHistory(active, !!pending));
        setStatus(blocked ? 'AI can’t resume this chat right now.' : '');
      } catch {
        setStatus('Saved. Refresh to see the latest messages.');
      }
    } catch (error) {
      failed(command, error);
      if (error instanceof AccessDenied) {
        // Drop the command only once history shows where the chat stands.
        try {
          setPage(await customerHistory(active, true));
          setHandover(undefined);
          setStatus('That isn’t available for this chat right now.');
        } catch (reload) {
          setStatus(reload instanceof TokenNeeded || expired() ? signInAgain : 'We couldn’t confirm that. Retry the same action or refresh.');
        }
      } else if (error instanceof Conflict) {
        const latest = await customerHistory(active, true).catch(() => undefined);
        if (latest) {
          setPage(latest);
          if (movedOn(command, latest)) {
            setHandover(undefined);
          }
        }
        setStatus('The chat changed. Check the messages, then retry or refresh.');
      } else if (error instanceof Throttled) {
        setStatus('Chat limit reached. Please wait a minute and try again.');
      } else {
        setStatus('We couldn’t confirm that. Retry the same action or refresh.');
      }
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  useEffect(() => {
    function receive(event: MessageEvent) {
      const data = event.data as { type?: unknown; jwt?: unknown; id?: unknown } | null;
      if (!popup.current || event.source !== popup.current || event.origin !== location.origin
        || !data || typeof data.jwt !== 'string' || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(data.jwt)) {
        return;
      }
      if (data.type !== 'dc-customer-token') {
        return;
      }
      jwt.current = data.jwt;
      if (tokenWait.current && data.id === tokenWait.current.id) {
        tokenWait.current.resolve(data.jwt);
      }
      if (finishing.current) {
        finishing.current = false;
        void finishSignOut(data.jwt);
      } else if (wanted.current) {
        wanted.current = false;
        void identify();
      }
    }
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  });

  function toggle(value: boolean) {
    parent.postMessage(value ? 'dc-open' : 'dc-close', site.origin);
    setReview(undefined);
    setOpen(value);
    if (value) {
      opened.current = true;
      void (customer ? account('refresh') : run('connect'));
    }
    if (!value) {
      discardUnsent();
      setPhone('');
      setDraft('');
      setPage(undefined);
    }
  }

  // Closing the widget drops a draft; a sent, unconfirmed recording keeps its copy.
  function discardUnsent() {
    if (held.current && !held.current.sent) {
      setClip(undefined);
    }
    setFiles([]);
  }

  async function history(active: string, read: number | null = null) {
    let after = 0;
    let revision: number | null = read ? page?.revision ?? null : null;
    const messages: Row[] = [];
    let result: Page;
    do {
      result = await request(site, { action: 'history', slot: active, after, revision, read: after ? null : read, markers: memory.report(active) });
      revision = result.revision;
      memory.confirmed(result.recorded);
      for (const row of result.messages) {
        if (invalidRow(row, after)) {
          throw new Error('Invalid history');
        }
        messages.push(row);
        after = row.ordinal;
      }
    } while (result.messages.length === 50);
    if (result.discard && (messages.at(-1)?.kind !== 'ai' || messages.at(-1)?.ordinal !== result.discard.seen)) {
      throw new Error('Invalid presentation');
    }
    memory.shown(active, { ...result, messages });
    return { ...result, messages };
  }

  function recover(active: string, latest: Page, prior?: Submission, dropped?: string) {
    const marker = latest.pending;
    if (!marker) {
      return false;
    }
    const row = latest.messages.find(item => item.ordinal === marker.input && item.kind === 'visitor');
    const stored = !!row?.attachments?.length;
    const voice = row?.modality === 'audio' || stored;
    // A pending recording is closed only by asking. An unacknowledged typed message must not hide it; the server
    // may or may not have received that message.
    const replaced = voice && !!prior && !prior.accepted && !prior.control && prior.retry !== marker.retry;
    if (prior && prior.retry !== marker.retry && !replaced) {
      setStatus('An earlier reply is pending. Refresh before retrying your message.');
      return true;
    }
    if (!row || latest.revision === null || (prior && !replaced && ((!voice && prior.text !== row.body)
      || (prior.revision !== null && prior.revision !== latest.revision)))) {
      throw new Error('Invalid retry');
    }
    if (voice) {
      // The server has the recording or the files. Nothing of it is ever resent as typed text.
      if (held.current?.retry === marker.retry) {
        setClip(undefined);
      }
      const typed = replaced ? prior.text : dropped;
      if (typed) {
        setDraft(typed);
        setKept(typed);
      }
      setPending({ voice: true, files: stored || undefined, slot: active, text: '', retry: marker.retry, revision: latest.revision, accepted: marker.input });
      setStatus(waiting);
      return true;
    }
    setPending({ composed: prior?.composed, contact_phone: prior?.contact_phone, slot: active, text: row.body, retry: marker.retry, revision: latest.revision, accepted: marker.input });
    setStatus(waiting);
    return true;
  }

  // Applies an already loaded history; makes no request.
  function settle(active: string, latest: Page, prior: Submission | undefined, held: Handover | undefined, signedIn: boolean) {
    setPage(latest);
    let unresolved = prior;
    let dropped = false;
    let lost: string | undefined;
    // An acknowledged turn can finish in another tab. Never infer delivery
    // from matching prose alone or clear a command whose ACK was lost.
    if (unresolved?.accepted && unresolved.slot === active && latest.revision === unresolved.revision
      && latest.pending?.retry !== unresolved.retry
      && (unresolved.voice || latest.messages.some(row => row.ordinal === prior!.accepted && row.kind === 'visitor' && row.body === prior!.text))
      && latest.messages.some(row => row.ordinal > prior!.accepted! && (row.kind === 'ai' || row.kind === 'system'))) {
      unresolved = undefined;
      setPending(undefined);
    }
    // Signed in, a request no attempt can still apply is dropped; `recover` restores what the server holds.
    if (signedIn && unresolved && settled(unresolved)) {
      dropped = !unresolved.accepted;
      lost = dropped && !unresolved.voice && !unresolved.control ? unresolved.text : undefined;
      unresolved = undefined;
      setPending(undefined);
    }
    // A chat that has moved on makes an unconfirmed handover or return obsolete.
    if (held && movedOn(held, latest)) {
      setHandover(undefined);
    } else if (signedIn && held && settled(held)) {
      setHandover(undefined);
      dropped = true;
    }
    return { unresolved, recovered: recover(active, latest, unresolved, lost), dropped };
  }

  async function run(action: 'connect' | 'issue' | 'refresh' | 'read' | 'send', command?: Submission) {
    if (running.current) {
      return;
    }
    if (customer && (pending || handover) && !usable()) {
      setStatus(signInAgain);
      return;
    }
    setReview(undefined);
    let dispatched = false;
    let confirmed = false;
    let unstarted = false;
    let unresolved = pending;
    running.current = true;
    setBusy(true);
    try {
      await navigator.locks.request(memory.lock, async () => {
        memory.retire();
        const active = memory.slot();
        if (active !== slot && slot !== null) {
          setDraft('');
          setClip(undefined);
          setFiles([]);
          setPending(undefined);
          setPage(undefined);
          setSlot(null);
          setDenied(false);
          setStatus('Chat access changed. Reconnect to continue.');
          return;
        }
        if (action === 'issue' && (!active || denied)) {
          unstarted = true;
          if (active) {
            try {
              await request(site, { action: 'check', slot: active });
              setDenied(false);
              setStatus('Access restored. Refresh messages.');
              return;
            } catch (error) {
              if (!(error instanceof AccessDenied)) {
                throw error;
              }
            }
          }
          const next = crypto.randomUUID();
          await request(site, { action: 'issue', slot: next, consent: true });
          await request(site, { action: 'check', slot: next });
          memory.keep(next);
          setSlot(next);
          setDenied(false);
          setPage({ revision: null, messages: [], read: 0, unread: false, takeover: false, enquiry: false });
          setStatus('');
          // A new chat has no messages; this load only brings the capability hints. Keep the empty page if it fails.
          try {
            setPage(await history(next));
          } catch {}
          return;
        }
        if (!active) {
          setStatus('');
          return;
        }
        setSlot(active);
        const load = async (read: number | null = null) => customer
          ? customerHistory(active, !!(unresolved || handover), read)
          : { ...await history(active, read), reread: false };
        if (action === 'connect' || action === 'issue') {
          await request(site, { action: 'check', slot: active });
        }
        if (command) {
          if (command.slot !== active) {
            throw new AccessDenied();
          }
          if (command.control) {
            if (!pending) {
              const fresh = await load();
              setPage(fresh);
              if (fresh.revision !== command.revision || fresh.messages.at(-1)?.ordinal !== command.seen || !fresh.control || fresh.pending
                || (command.control === 'discard' && (!command.marker || fresh.discard?.marker !== command.marker))) {
                setDraft('');
                setStatus('The conversation changed. Review it before continuing.');
                return;
              }
              setPending(command);
              setDraft('');
            }
            dispatched = true;
            const body = { slot: active, command: { action: command.control, retry: command.retry, revision: command.revision, seen: command.seen, ...(command.control === 'message' ? { text: command.text } : {}), ...(command.control === 'discard' ? { marker: command.marker, confirmed: true } : {}) } };
            const result = await (customer
              ? request(site, { action: 'customer-control', ...body }, jwt.current ?? undefined)
              : request(site, { action: 'control', ...body })
            ).catch((error) => {
              failed(command, error);
              throw error;
            });
            if (result?.blocked === true && command.control === 'return') {
              setPending(undefined);
              unresolved = undefined;
              setPage(await load());
              setStatus('AI can’t resume this chat right now. You can keep messaging here.');
              return;
            }
            if (!command.seen || !command.revision || result?.ordinal !== command.seen + (command.control === 'discard' ? 2 : 1) || result?.revision !== command.revision + (command.control === 'message' || command.control === 'discard' ? 0 : 1)) {
              unanswered.current.set(command.retry, Date.now());
              throw new Error('Unknown outcome');
            }
            setPending(undefined);
            unresolved = undefined;
            confirmed = true;
            setPage(await load());
            setStatus('');
            return;
          }
          let next = command;
          let fresh: Page | undefined;
          if (!pending) {
            const latest = await load();
            fresh = latest;
            setPage(latest);
            if (command.revision !== latest.revision
              && !(command.revision === null && latest.revision === 1)) {
              setDraft('');
              setStatus('The conversation changed. Review it before sending.');
              return;
            }
            if (recover(active, latest)) {
              return;
            }
            next = { ...command, revision: latest.revision };
            setPending(next);
            setDraft('');
            if (next.attachments) {
              taken.current = picked.current;
              setFiles([]);
            }
          }
          dispatched = true;
          const said = fresh ? memory.take(active, next.retry, fresh) : memory.again(active, next.retry);
          const body = { slot: active, contact_phone: next.contact_phone, text: next.text, retry: next.retry, revision: next.revision, attachments: next.attachments, composed_at_ordinal: said.continuous ? next.composed : undefined, displayed: linking ? rows.at(-1)?.ordinal : undefined, ...said, ...memory.mark(active, next.retry) };
          const receipt = await (customer
            ? request(site, { action: 'customer-send', ...body }, jwt.current ?? undefined)
            : request(site, { action: 'send', ...body })
          ).catch((error) => {
            failed(next, error);
            throw error;
          });
          // Nothing was accepted: keep the request only when the same identity can still succeed.
          if (receipt.rejected || (receipt.failed && receipt.failed !== 'retry')) {
            refused(next.text, receipt);
            return;
          }
          if (receipt.failed) {
            setStatus('That didn’t go through. Retry the same message.');
            return;
          }
          memory.receipt(active, next.retry, receipt);
          taken.current = [];
          unresolved = receipt.reply === null ? { ...next, revision: receipt.revision, accepted: receipt.input } : undefined;
          confirmed = !!receipt.reply;
          setPending(unresolved);
        }
        const latest = await load(action === 'read' ? rows.at(-1)?.ordinal ?? null : null);
        if (page && page.revision !== latest.revision && !(page.revision === null && latest.revision === 1)) {
          setDraft('');
        }
        setDenied(false);
        const outcome = settle(active, latest, unresolved, customer ? handover : undefined, customer);
        unresolved = outcome.unresolved;
        if (!outcome.recovered) {
          setStatus(outcome.dropped
            ? 'Check the messages before sending it again.'
            : unresolved?.accepted ? waiting : unresolved ? customer ? unconfirmed : 'Delivery unknown. Retry the same message.' : '');
        }
        if (latest.reread) {
          setStatus('The chat changed. Review it, then mark replies as read again.');
        }
      });
    } catch (error) {
      if (customer) {
        // A signed-in failure keeps the sign-in, the page and any unresolved request.
        if (error instanceof SignInEnded) {
          await ended(slot);
        } else if (error instanceof TokenNeeded || (error instanceof AccessDenied && expired())) {
          setStatus(signInAgain);
        } else if (error instanceof Throttled) {
          setStatus(confirmed
            ? 'Message saved. Please wait a minute before refreshing replies.'
            : 'Chat limit reached. Please wait a minute and try again.');
        } else {
          setStatus(confirmed
            ? 'Message saved. Refresh to see replies.'
            : unresolved?.accepted
              ? waiting
              : dispatched ? unconfirmed : 'History unavailable. Refresh to check for replies.');
        }
        return;
      }
      // Keep only the original owner revision for an undispatched AI draft.
      if (page && command && !command.control && !pending && !dispatched
        && !(error instanceof AccessDenied) && !(error instanceof ControlChanged)) {
        setPage({ revision: page.revision, messages: [], read: 0, unread: false, takeover: false, enquiry: false });
      } else {
        setPage(undefined);
        // A draft written before consent survives a failed start, but not a refused one.
        if (action !== 'issue' || error instanceof AccessDenied) {
          setDraft('');
        }
      }
      if (error instanceof ControlChanged) {
        setPending(undefined);
        setStatus('Chat changed or unavailable. Refresh messages and review before continuing.');
      } else if (error instanceof Throttled) {
        setStatus(confirmed
          ? 'Message saved. Please wait a minute before refreshing replies.'
          : 'Chat limit reached. Please wait a minute and try again.');
      } else if (error instanceof AccessDenied) {
        setClip(undefined);
        setDenied(true);
        setPending(undefined);
        setStatus(linking
          ? 'Chat access unavailable. Sign in if you were signed in before, or start a new chat.'
          : 'Chat access unavailable. Check the site or start a new chat.');
      } else {
        setStatus(confirmed
          ? 'Message saved. Refresh to see replies.'
          : unresolved?.accepted
            ? waiting
            : dispatched
              ? 'Delivery or history unknown. Check messages before continuing.'
              // Nothing to refresh yet: the start button is still the way on.
              : unstarted ? 'We couldn’t start the chat. Please try again.' : 'History unavailable. Refresh to check for replies.');
      }
    } finally {
      running.current = false;
      setBusy(false);
      if (action === 'connect') {
        setConnected(true);
      }
    }
  }

  useEffect(() => {
    if (!open) {
      return;
    }
    function close(event: KeyboardEvent) {
      if (event.key === 'Escape' && !document.querySelector('.dc-widget dialog[open]')) {
        const menu = document.querySelector<HTMLDetailsElement>('.dc-widget details.menu[open]');
        if (menu) {
          menu.open = false;
          menu.querySelector('summary')?.focus();
          return;
        }
        // The page layout has nothing behind it to close to, so the draft stays.
        if (layout === 'page') {
          return;
        }
        parent.postMessage('dc-close', site.origin);
        discardUnsent();
        setPage(undefined);
        setPhone('');
        setDraft('');
        setReview(undefined);
        setOpen(false);
      }
    }
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
    // `discardUnsent` reads only refs and state setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, site.origin, layout]);

  // The page layout has no launcher: it opens itself once, by the launcher's own path.
  useEffect(() => {
    if (layout === 'page' && !loaded.current) {
      loaded.current = true;
      toggle(true);
    }
    // `toggle` is recreated on each render; the ref keeps this to one call.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layout]);

  const runtime = useExternalStoreRuntime<Row>({
    messages: rows,
    convertMessage,
    isRunning: false,
    isDisabled: !page || !open || !slot || busy || denied || !!pending,
    async onNew(message) {
      const part = message.content[0];
      if (!page || !slot || denied || pending || running.current || message.role !== 'user'
        || message.content.length !== 1 || part?.type !== 'text' || !part.text.trim()) {
        return;
      }
      if (page?.control && page.control !== 'ai') {
        await run('send', { slot, retry: crypto.randomUUID(), text: part.text, revision: page.revision, seen: rows.at(-1)?.ordinal, control: 'message' });
        return;
      }
      if (invalidPhone) {
        return;
      }
      const command = { slot, composed: composedAt(part.text), contact_phone: contact || undefined, retry: crypto.randomUUID(), text: part.text, revision: page?.revision ?? null };
      await run('send', command);
    },
  });
  const thread = runtime.thread;
  const state = useSyncExternalStore(notify => thread.subscribe(notify), () => thread.getState(), () => thread.getState());
  const synced = state.messages.length === rows.length && state.messages.every((message, index) => {
    const row = rows[index];
    const part = message.content[0];
    return row && message.id === String(row.ordinal) && message.role === convertMessage(row).role
      && message.content.length === 1 && part?.type === 'text' && part.text === shownText(row);
  });
  useEffect(() => {
    if (!synced || busy) {
      return;
    }
    if (!open) {
      if (opened.current) {
        launcher.current?.focus();
      }
      return;
    }
    if (review) {
      keep.current?.focus();
    } else if (pending) {
      retry.current?.focus();
    } else {
      input.current?.focus();
    }
    if (log.current) {
      log.current.scrollTop = log.current.scrollHeight;
    }
  }, [open, synced, busy, pending, page, review, connected]);

  useEffect(() => {
    if (linking && open && slot && !denied) {
      void whatsappAction('link-status');
    } else {
      setWhatsapp(undefined);
    }
    // Asked again when the chat, its sign-in or its revision changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linking, open, slot, denied, customer, page?.revision]);

  if (layout === 'page' ? !open || !connected : !open) {
    return layout === 'page'
      ? (
          <main className="dc-widget" data-layout="page" data-view="connecting" aria-label="Customer chat">
            <p role="status">Connecting…</p>
          </main>
        )
      : <button type="button" className="launcher" ref={launcher} onClick={() => toggle(true)}>Open chat</button>;
  }
  // Offered only on the server's hint and only while the AI holds the chat.
  const voiceOffered = !!page?.voice && (!page.control || page.control === 'ai') && !denied;
  const withAi = !page?.control || page.control === 'ai';
  const filesOffered = page?.attachments === true && withAi && !denied;
  // Files not yet ready hold the message back rather than being left behind.
  const filesWaiting = withAi && files.length !== attached.length;
  const starting = slot && !denied && page?.revision === null && synced && !rows.length
    && !busy && !pending && !draft && !status;
  // Before a session or sign-in exists, or after access is refused, consent comes first.
  const gate = !customer && (!slot || denied);
  const welcome = layout === 'page' && gate && !denied;
  // The one rule behind both the Send button and the Enter key.
  const canSend = !!page && !busy && !denied && !pending && !invalid && !uploading && !filesWaiting
    && (!!draft.trim() || !!(filesOffered && attached.length));

  function send() {
    if (!canSend || !page || running.current) {
      return;
    }
    // A held file is never left behind: the server says whether it may be sent.
    if (withAi && attached.length) {
      if (!slot || invalidPhone) {
        return;
      }
      void run('send', { slot, composed: composedAt(draft), contact_phone: contact || undefined, retry: crypto.randomUUID(), text: draft.trim() ? draft : '', revision: page.revision, attachments: attached });
    } else if (draft.trim()) {
      thread.append(draft);
    }
  }

  const startDraft = (text: string) => {
    setDraft(text);
    input.current?.focus();
  };
  const consentNotice = (
    <p>
      We save ordinary chat messages for up to seven days. Please leave out private account or payment details.
      {linking && ' If you sign in, this browser remembers that chat for up to 30 days so you can sign in again and return to it; saved messages still expire after seven days.'}
    </p>
  );
  const earlierChat = !busy && !pending && <RecoveryView key={slot} site={site} labels={labels} />;

  return (
    <main
      className="dc-widget"
      data-layout={layout}
      data-view={welcome ? 'welcome' : 'chat'}
      aria-label="Customer chat"
    >
      <ChatHeader
        name={name}
        state={page?.control === 'waiting' ? 'Waiting for a team member' : page?.control === 'joined' ? 'Chatting with the team' : 'Customer chat'}
        onClose={layout === 'page' ? undefined : () => toggle(false)}
      />
      <div className="actions">
        {!customer && !identified && (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              wanted.current = true;
              popupSignIn();
            }}
          >
            Sign in
          </button>
        )}
        {!customer && denied && slot && identified && (
          <button type="button" disabled={busy} onClick={() => account('start')}>Continue with your account</button>
        )}
        {unfinished && (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              finishing.current = true;
              popupSignIn();
            }}
          >
            Finish signing out
          </button>
        )}
        {linking && slot && whatsapp && (whatsapp.joined || whatsapp.offered) && (
          whatsapp.joined
            ? (
                <>
                  <span>WhatsApp is joined to this chat.</span>
                  <button type="button" disabled={busy} onClick={() => whatsappAction('link-detach')}>Remove WhatsApp</button>
                </>
              )
            : whatsapp.url
              ? <a href={whatsapp.url} target="_blank" rel="noopener noreferrer">Open WhatsApp</a>
              : <button type="button" disabled={busy} onClick={() => whatsappAction('link-whatsapp')}>Continue on WhatsApp</button>
        )}
        {slot && customer && (
          <>
            <button type="button" disabled={busy} onClick={() => account('refresh')}>Refresh messages</button>
            {handover
              ? <button type="button" disabled={busy} onClick={() => handOver(handover)}>Retry same action</button>
              : page?.control && page.revision !== null && rows.length > 0 && (page.control === 'ai' ? page.takeover !== false : page.return !== false) && (
                <button type="button" disabled={busy || !synced} onClick={() => handOver({ action: page.control === 'ai' ? 'takeover' : 'return', retry: crypto.randomUUID(), revision: page.revision!, seen: rows.at(-1)!.ordinal })}>
                  {page.control === 'ai' ? 'Talk to a person' : 'Return to AI'}
                </button>
              )}
            {page?.unread && <button type="button" disabled={busy || !synced} onClick={() => run('read')}>Mark replies as read</button>}
            {(pending || handover || status === signInAgain) && <button type="button" disabled={busy} onClick={popupSignIn}>Sign in again</button>}
            <ChatMenu>
              <button type="button" disabled={busy} onClick={() => account('end')}>Sign out</button>
              <button type="button" disabled={busy} onClick={() => account('unlink')}>Unlink my account</button>
            </ChatMenu>
          </>
        )}
        {slot && !denied && !customer && (
          <>
            <button type="button" disabled={busy} onClick={() => run('refresh')}>Refresh messages</button>
            {page && !pending && identified && (
              <button type="button" disabled={busy} onClick={() => account('start')}>Use my account for this chat</button>
            )}
            {page?.control && rows.length > 0 && !pending && (page.control === 'ai' ? page.takeover !== false : page.return !== false) && (
              <button type="button" disabled={busy || !synced || !!draft} onClick={() => run('send', { slot, text: '', retry: crypto.randomUUID(), revision: page.revision, seen: rows.at(-1)?.ordinal, control: page.control === 'ai' ? 'takeover' : 'return' })}>
                {page.control === 'ai' ? 'Talk to a person' : 'Return to AI'}
              </button>
            )}
            {page?.unread && <button type="button" disabled={busy || !synced} onClick={() => run('read')}>Mark replies as read</button>}
            {page?.revision && page.revision > 0 && Number.isSafeInteger(page.revision) && synced && !busy && !pending && !review && (
              <VisitorOptions key={JSON.stringify([site.origin, site.installation, slot, page.revision])} locator={{ ...site, slot, revision: page.revision }} />
            )}
          </>
        )}
      </div>
      {welcome && (
        <div className="welcome">
          <h1>{`How can ${name} help you?`}</h1>
          <p>Write your question below, or pick a starting point.</p>
        </div>
      )}
      {starting && (
        <Starters
          heading="How can we help?"
          hint="Choose a draft or write your own. Edit it before you press Send."
          items={([
            ['Explore options', 'What services do you offer?'],
            ['Ask the team a question', 'Could the team tell me about '],
            ['Talk to a person', 'I’d like to talk to a person.'],
          ] as const).filter(([label]) => (label !== 'Talk to a person' || page?.takeover !== false) && (label !== 'Ask the team a question' || page?.enquiry !== false))}
          onPick={startDraft}
        />
      )}
      <ol role="log" aria-label="Conversation" aria-live="polite" ref={log}>
        {synced && rows.map(row => (
          <li key={row.ordinal} data-kind={row.kind}>
            <div>
              {labels[row.kind]}
              {row.kind === 'ai' && <b>AI</b>}
              {row.kind === 'staff' && <b>Human</b>}
              {row.modality === 'audio' && <span className="voice-mark">Voice message</span>}
            </div>
            {row.attachments && (
              <ul aria-label="Attached files">
                {row.attachments.map((item, index) => (
                  <li key={item.id}>
                    {item.state === 'removed'
                      ? `File ${index + 1} removed`
                      : (
                          <>
                            {`File ${index + 1} (${item.type?.toUpperCase()})`}
                            <button type="button" aria-label={`Remove file ${index + 1}`} disabled={busy || !slot || denied} onClick={() => removeSent(item.id)}>Remove</button>
                          </>
                        )}
                  </li>
                ))}
              </ul>
            )}
            {row.question && <ReplyContext question={row.question} />}
            {row.voice && <VoiceTranscript voice={row.voice} locator={slot && page?.revision && !busy && !denied && !pending ? { ...site, slot, revision: page.revision, ordinal: row.ordinal } : undefined} />}
            <p><ChatBody kind={row.kind} body={row.body} /></p>
            {slot && !denied && !busy && !pending && !draft && !review && !page?.discard && page?.control === 'ai' && page.revision !== null && Number.isSafeInteger(page.revision) && page.revision > 0 && row.kind === 'ai' && row === rows.at(-1) && (
              <ReviewEntry source={{ ...site, slot, revision: page.revision, ordinal: row.ordinal }} />
            )}
            {slot && page?.discard && page.return !== false && page.discard.seen === row.ordinal && !pending && !busy && !draft && (
              review === page.discard.marker
                ? (
                    <section aria-label="Review draft withdrawal">
                      <p>Withdraw all conditions and discard this booking draft? You’ll need to start again. This won’t cancel an existing booking.</p>
                      <button ref={keep} type="button" onClick={() => setReview(undefined)}>Keep draft</button>
                      <button type="button" onClick={() => run('send', { slot, text: '', retry: crypto.randomUUID(), revision: page.revision, seen: row.ordinal, control: 'discard', marker: review })}>Withdraw conditions and discard</button>
                    </section>
                  )
                : <button type="button" onClick={() => setReview(page.discard?.marker)}>Review draft withdrawal</button>
            )}
          </li>
        ))}
      </ol>
      <p role="status">{busy ? 'Connecting…' : invalid ? 'Shorten your message to send it.' : status}</p>
      {!!kept && draft === kept && <p role="alert">{notConfirmed}</p>}
      {customer && (
        <p className="customer-note">
          {page?.control && page.control !== 'ai'
            ? 'This chat is with our staff. Replies from them appear here, and you can reply below.'
            : 'You’re signed in. This conversation is saved to your account. Sign out to start a new chat.'}
        </p>
      )}
      <div className="dock">
        {gate && !welcome && (
          <section className="consent">
            {consentNotice}
            {earlierChat}
            <button type="button" disabled={busy} onClick={() => run('issue')}>{denied ? 'Start new chat' : 'Agree and start chat'}</button>
          </section>
        )}
        {!gate && pending && <button type="button" className="retry" disabled={busy} ref={retry} onClick={() => pending.voice ? checkVoice(pending.retry) : run('send', pending)}>{pending.voice ? 'Check for the reply' : pending.control ? 'Retry same action' : 'Retry same message'}</button>}
        {!gate && page && (!page.control || page.control === 'ai') && (
          <details
            className="contact"
            open={contactOpen || !!phone}
            onToggle={(event) => {
              // A filled number stays in view.
              if (phone && !event.currentTarget.open) {
                event.currentTarget.open = true;
              } else {
                setContactOpen(event.currentTarget.open);
              }
            }}
          >
            <summary>Add a phone number</summary>
            <label>
              Contact number for this booking (optional)
              <input
                type="tel"
                autoComplete="off"
                value={phone}
                readOnly={busy || denied || !!pending}
                onChange={(event) => {
                  setContactOpen(true);
                  setPhone(event.target.value);
                }}
                aria-invalid={invalidPhone}
                aria-describedby={invalidPhone ? 'phone-error' : undefined}
              />
            </label>
          </details>
        )}
        {!gate && invalidPhone && page && (!page.control || page.control === 'ai') && (
          <p id="phone-error" role="alert">Enter the number with its country code, for example +44 7700 900123, or leave it empty.</p>
        )}
        {(welcome || !gate) && (
          <Composer
            input={input}
            value={draft}
            readOnly={welcome ? busy : !page || busy || denied || !!pending}
            describedBy={welcome ? undefined : 'voice'}
            onChange={(value) => {
              setReview(undefined);
              setKept(undefined);
              // Capture before prefetch. Another tab may advance shared memory while typing.
              if (!draft || !value) {
                const ordinal = rows.at(-1)?.ordinal;
                setComposition(value && slot && open && synced && !busy && withAi && page?.revision && ordinal
                  ? { slot, revision: page.revision, ordinal }
                  : undefined);
              }
              writeDraft(value);
            }}
            // Enter never agrees for the customer: it only moves to the button.
            onSubmit={welcome ? () => agree.current?.focus() : send}
            files={!gate && slot && !denied && (filesOffered || !!files.length) && (
              <Attachments
                canAdd={filesOffered}
                files={files}
                disabled={busy || !!pending}
                onPick={pick}
                onRemove={dropFile}
                onRetry={(item) => {
                  change(item.upload, { state: 'uploading' });
                  upload(item);
                }}
              />
            )}
            tools={(
              <>
                {!gate && page?.attachments === 'sign-in' && !customer && !identified && withAi && !denied && (
                  <button
                    type="button"
                    className="quiet"
                    disabled={busy}
                    onClick={() => {
                      wanted.current = true;
                      popupSignIn();
                    }}
                  >
                    Sign in to attach files
                  </button>
                )}
                {slot && !denied && (clip || voiceOffered) && (
                  <VoiceMessage
                    offered={voiceOffered}
                    clip={clip}
                    busy={busy}
                    blocked={!page || !!pending || invalidPhone || filesWaiting || (!!page.control && page.control !== 'ai')}
                    onRecorded={recorded}
                    onSend={sendVoice}
                    onCheck={() => held.current && checkVoice(held.current.retry)}
                    onDiscard={() => {
                      setClip(undefined);
                      setStatus('Recording discarded.');
                    }}
                  />
                )}
              </>
            )}
            action={welcome
              ? <button key="agree" ref={agree} type="button" disabled={busy} onClick={() => run('issue')}>Agree and start chat</button>
              : <button key="send" type="submit" className="send" aria-label="Send" title="Send" disabled={!canSend}><SendHorizontal size={20} aria-hidden="true" /></button>}
          />
        )}
        {welcome && (
          <div className="consent">
            {consentNotice}
            {!draft && (
              <Starters
                items={[
                  ['Explore options', 'What services do you offer?'],
                  ['See what I can ask', 'What can you help me with?'],
                ]}
                onPick={startDraft}
              />
            )}
            {earlierChat}
          </div>
        )}
        {filesOffered && !gate && slot && <p className="hint">Files: PDF, PNG or JPEG, up to 5 MB each.</p>}
        {!welcome && <footer id="voice">{voiceOffered ? 'Record a voice message, or type.' : 'Voice input is unavailable. You can still type.'}</footer>}
      </div>
    </main>
  );
}
