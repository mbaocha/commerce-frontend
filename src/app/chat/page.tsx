'use client';

import './widget.css';

import { type ThreadMessageLike, useExternalStoreRuntime } from '@assistant-ui/react';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';

import { ChatBody } from '@/components/ChatBody';
import { RecoveryView } from '@/components/RecoveryView';
import { ReplyContext } from '@/components/ReplyContext';
import { VisitorOptions } from '@/components/VisitorOptions';
import { VoiceTranscript } from '@/components/VoiceTranscript';

import { ReviewEntry } from './ReviewEntry';

type Site = { installation: string; origin: string };
type Row = { question?: import('@/services/chatReply').Question; voice?: import('@/services/chatVoice').VoiceStatus; ordinal: number; kind: 'visitor' | 'customer' | 'ai' | 'system' | 'staff'; body: string };
type Page = { discard?: { marker: string; seen: number }; control?: 'ai' | 'waiting' | 'joined'; messages: Row[]; revision: number | null; pending?: { retry: string; input: number }; read: number; unread: boolean; takeover?: false; enquiry?: false; return?: false };
type Submission = { contact_phone?: string; marker?: string; control?: 'discard' | 'takeover' | 'return' | 'message';seen?: number; slot: string; text: string; revision: number | null; retry: string; accepted?: number };
const labels = { visitor: 'You', customer: 'You', ai: 'DialogCart assistant', staff: 'Staff', system: 'Conversation update' };
const empty: Row[] = [];

function convertMessage(row: Row): ThreadMessageLike {
  return {
    id: String(row.ordinal),
    role: row.kind === 'system' ? 'system' : row.kind === 'customer' || row.kind === 'visitor' ? 'user' : 'assistant',
    content: row.body,
  };
}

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

export default function ChatFrame() {
  const [site, setSite] = useState<Site>();
  const [name, setName] = useState('');
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const query = new URLSearchParams(location.search);
    const origin = query.get('origin');
    const installation = query.get('installation');
    if (!origin || !installation || parent === window || parent !== top || origin === location.origin) {
      return;
    }
    const target = { installation, origin };
    function receive(event: MessageEvent) {
      if (event.source !== parent || event.origin !== origin || event.data !== 'dc-embed') {
        return;
      }
      window.removeEventListener('message', receive);
      request(target, { action: 'site' }).then((result) => {
        setName(result.name);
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
  return <Widget site={site} name={name} />;
}

function Widget({ site, name }: { site: Site; name: string }) {
  const key = `dc-slot-${site.installation}`;
  const [open, setOpen] = useState(false);
  const [slot, setSlot] = useState<string | null>(null);
  const [denied, setDenied] = useState(false);
  const [page, setPage] = useState<Page>();
  const [review, setReview] = useState<string>();
  const [phone, setPhone] = useState('');
  const contact = phone.replace(/[ ().-]/g, '');
  const invalidPhone = !!phone.trim() && !/^\+\d{7,15}$/.test(contact);
  const [draft, setDraft] = useState('');
  const [pending, setPending] = useState<Submission>();
  const [handover, setHandover] = useState<Handover>();
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const invalid = new TextEncoder().encode(draft).length > 4096;
  const running = useRef(false);
  const input = useRef<HTMLInputElement>(null);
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
  const popup = useRef<Window | null>(null);
  const jwt = useRef<string | null>(null);
  const wanted = useRef(false);
  // When each retry identity last went unanswered. Longer than the 60 s send deadline, that attempt can no longer
  // be applied, so history loaded afterwards is final.
  const unanswered = useRef(new Map<string, number>());
  const settled = (command: { retry: string }) => Date.now() - (unanswered.current.get(command.retry) ?? -Infinity) >= 65000;
  const usable = () => (lifetime(jwt.current) ?? 0) > 5000;
  const expired = () => !jwt.current || (lifetime(jwt.current) ?? Infinity) <= 5000;

  // 403, 409 and 429 are the only answers that prove this attempt was not applied later.
  function failed(command: { retry: string }, error: unknown) {
    if (!(error instanceof AccessDenied || error instanceof Conflict || error instanceof Throttled)) {
      unanswered.current.set(command.retry, Date.now());
    }
  }

  function anonymous(message: string) {
    localStorage.removeItem(key);
    setCustomer(false);
    setSlot(null);
    setPage(undefined);
    setPhone('');
    setDraft('');
    setPending(undefined);
    setHandover(undefined);
    setStatus(message);
  }

  async function customerHistory(active: string, held: boolean, read: number | null = null) {
    async function load(revision: number | null, mark: number | null) {
      let after = 0;
      const messages: Row[] = [];
      let result: Page;
      do {
        try {
          result = await request(site, { action: 'customer-history', slot: active, after, revision, read: after ? null : mark }, jwt.current ?? undefined);
        } catch (error) {
          if (error instanceof AccessDenied) {
            throw revision !== null ? new Stale() : expired() ? new TokenNeeded() : new SignInEnded();
          }
          throw error;
        }
        revision = result.revision;
        for (const row of result.messages) {
          if (row.ordinal <= after || !row.body.trim() || !Object.hasOwn(labels, row.kind)) {
            throw new Error('Invalid history');
          }
          messages.push(row);
          after = row.ordinal;
        }
      } while (result.messages.length === 50);
      if (result.discard && (messages.at(-1)?.kind !== 'ai' || messages.at(-1)?.ordinal !== result.discard.seen)) {
        throw new Error('Invalid presentation');
      }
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
    running.current = true;
    setBusy(true);
    try {
      await request(site, { action: 'customer-identify' }, jwt.current);
      setIdentified(true);
      setStatus('Signed in. You can use your account for a chat.');
    } catch (error) {
      setStatus(error instanceof AccessDenied
        ? 'This account can’t be used for customer chat. Business and staff accounts are not allowed.'
        : error instanceof Throttled
          ? 'Too many attempts. Please wait a few minutes and try again.'
          : 'Sign-in is unavailable right now. You can keep chatting without it.');
    } finally {
      running.current = false;
      setBusy(false);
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
        await request(site, { action: 'customer-end', slot: active });
        popup.current?.close();
        popup.current = null;
        jwt.current = null;
        setIdentified(false);
        anonymous('Signed out of this conversation. Start a new chat to continue.');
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
          await request(site, { action: 'customer-end', slot: active }).catch(() => {});
          anonymous('Your sign-in ended. Start a new chat to continue.');
        } else {
          setStatus('Sign-in could not be used for this chat.');
        }
      } else if (error instanceof TokenNeeded) {
        setStatus(signInAgain);
      } else if (error instanceof Conflict) {
        setStatus('This account is already open in another chat. Sign out there first.');
      } else if (error instanceof Unavailable) {
        setStatus(loading ? 'History unavailable. Refresh to check for replies.' : 'Sign-in is unavailable right now. You can keep chatting without it.');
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
      const data = event.data as { type?: unknown; jwt?: unknown } | null;
      if (!popup.current || event.source !== popup.current || event.origin !== location.origin
        || !data || typeof data.jwt !== 'string' || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(data.jwt)) {
        return;
      }
      if (data.type !== 'dc-customer-token') {
        return;
      }
      jwt.current = data.jwt;
      if (wanted.current) {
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
      setPhone('');
      setDraft('');
      setPage(undefined);
    }
  }

  async function history(active: string, read: number | null = null) {
    let after = 0;
    let revision: number | null = read ? page?.revision ?? null : null;
    const messages: Row[] = [];
    let result: Page;
    do {
      result = await request(site, { action: 'history', slot: active, after, revision, read: after ? null : read });
      revision = result.revision;
      for (const row of result.messages) {
        if (row.ordinal <= after || !row.body.trim() || !Object.hasOwn(labels, row.kind)) {
          throw new Error('Invalid history');
        }
        messages.push(row);
        after = row.ordinal;
      }
    } while (result.messages.length === 50);
    if (result.discard && (messages.at(-1)?.kind !== 'ai' || messages.at(-1)?.ordinal !== result.discard.seen)) {
      throw new Error('Invalid presentation');
    }
    return { ...result, messages };
  }

  function recover(active: string, latest: Page, prior?: Submission) {
    const marker = latest.pending;
    if (!marker) {
      return false;
    }
    if (prior && prior.retry !== marker.retry) {
      setStatus('An earlier reply is pending. Refresh before retrying your message.');
      return true;
    }
    const row = latest.messages.find(item => item.ordinal === marker.input && item.kind === 'visitor');
    if (!row || latest.revision === null || (prior && (prior.text !== row.body
      || (prior.revision !== null && prior.revision !== latest.revision)))) {
      throw new Error('Invalid retry');
    }
    setPending({ contact_phone: prior?.contact_phone, slot: active, text: row.body, retry: marker.retry, revision: latest.revision, accepted: marker.input });
    setStatus(waiting);
    return true;
  }

  // Applies an already loaded history; makes no request.
  function settle(active: string, latest: Page, prior: Submission | undefined, held: Handover | undefined, signedIn: boolean) {
    setPage(latest);
    let unresolved = prior;
    let dropped = false;
    // An acknowledged turn can finish in another tab. Never infer delivery
    // from matching prose alone or clear a command whose ACK was lost.
    if (unresolved?.accepted && unresolved.slot === active && latest.revision === unresolved.revision
      && latest.pending?.retry !== unresolved.retry
      && latest.messages.some(row => row.ordinal === prior!.accepted && row.kind === 'visitor' && row.body === prior!.text)
      && latest.messages.some(row => row.ordinal > prior!.accepted! && (row.kind === 'ai' || row.kind === 'system'))) {
      unresolved = undefined;
      setPending(undefined);
    }
    // Signed in, a request no attempt can still apply is dropped; `recover` restores what the server holds.
    if (signedIn && unresolved && settled(unresolved)) {
      dropped = !unresolved.accepted;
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
    return { unresolved, recovered: recover(active, latest, unresolved), dropped };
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
    let unresolved = pending;
    running.current = true;
    setBusy(true);
    try {
      await navigator.locks.request(key, async () => {
        const active = localStorage.getItem(key);
        if (active !== slot && slot !== null) {
          setDraft('');
          setPending(undefined);
          setPage(undefined);
          setSlot(null);
          setDenied(false);
          setStatus('Chat access changed. Reconnect to continue.');
          return;
        }
        if (action === 'issue' && (!active || denied)) {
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
          localStorage.setItem(key, next);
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
          if (!pending) {
            const latest = await load();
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
          }
          dispatched = true;
          const body = { slot: active, contact_phone: next.contact_phone, text: next.text, retry: next.retry, revision: next.revision };
          const receipt = await (customer
            ? request(site, { action: 'customer-send', ...body }, jwt.current ?? undefined)
            : request(site, { action: 'send', ...body })
          ).catch((error) => {
            failed(next, error);
            throw error;
          });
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
          await request(site, { action: 'customer-end', slot }).catch(() => {});
          anonymous('Your sign-in ended. Start a new chat to continue.');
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
        setDraft('');
      }
      if (error instanceof ControlChanged) {
        setPending(undefined);
        setStatus('Chat changed or unavailable. Refresh messages and review before continuing.');
      } else if (error instanceof Throttled) {
        setStatus(confirmed
          ? 'Message saved. Please wait a minute before refreshing replies.'
          : 'Chat limit reached. Please wait a minute and try again.');
      } else if (error instanceof AccessDenied) {
        setDenied(true);
        setPending(undefined);
        setStatus('Chat access unavailable. Check the site or start a new chat.');
      } else {
        setStatus(confirmed
          ? 'Message saved. Refresh to see replies.'
          : unresolved?.accepted
            ? waiting
            : dispatched
              ? 'Delivery or history unknown. Check messages before continuing.'
              : 'History unavailable. Refresh to check for replies.');
      }
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  useEffect(() => {
    if (!open) {
      return;
    }
    function close(event: KeyboardEvent) {
      if (event.key === 'Escape' && !document.querySelector('.dc-widget dialog[open]')) {
        parent.postMessage('dc-close', site.origin);
        setPage(undefined);
        setPhone('');
        setDraft('');
        setReview(undefined);
        setOpen(false);
      }
    }
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, [open, site.origin]);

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
      const command = { slot, contact_phone: contact || undefined, retry: crypto.randomUUID(), text: part.text, revision: page?.revision ?? null };
      await run('send', command);
    },
  });
  const thread = runtime.thread;
  const state = useSyncExternalStore(notify => thread.subscribe(notify), () => thread.getState(), () => thread.getState());
  const synced = state.messages.length === rows.length && state.messages.every((message, index) => {
    const row = rows[index];
    const part = message.content[0];
    return row && message.id === String(row.ordinal) && message.role === convertMessage(row).role
      && message.content.length === 1 && part?.type === 'text' && part.text === row.body;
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
  }, [open, synced, busy, pending, page, review]);

  if (!open) {
    return <button type="button" className="launcher" ref={launcher} onClick={() => toggle(true)}>Open chat</button>;
  }
  const starting = slot && !denied && page?.revision === null && synced && !rows.length
    && !busy && !pending && !draft && !status;
  return (
    <main
      className="dc-widget"
      aria-label="Customer chat"
    >
      <header>
        <span aria-hidden="true">{Array.from(name)[0]}</span>
        <div>
          <strong>{name}</strong>
          <small>{page?.control === 'waiting' ? 'Waiting for a team member' : page?.control === 'joined' ? 'Chatting with the team' : 'Customer chat'}</small>
        </div>
        <button type="button" aria-label="Close chat" onClick={() => toggle(false)}>×</button>
      </header>
      {!customer && !identified && (
        <div>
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
        </div>
      )}
      {!customer && denied && slot && identified && (
        <div>
          <button type="button" disabled={busy} onClick={() => account('start')}>Continue with your account</button>
        </div>
      )}
      {slot && customer && (
        <div>
          <button type="button" disabled={busy} onClick={() => account('refresh')}>Refresh messages</button>
          <button type="button" disabled={busy} onClick={() => account('end')}>Sign out</button>
          <button type="button" disabled={busy} onClick={() => account('unlink')}>Unlink my account</button>
          {handover
            ? <button type="button" disabled={busy} onClick={() => handOver(handover)}>Retry same action</button>
            : page?.control && page.revision !== null && rows.length > 0 && (page.control === 'ai' ? page.takeover !== false : page.return !== false) && (
              <button type="button" disabled={busy || !synced} onClick={() => handOver({ action: page.control === 'ai' ? 'takeover' : 'return', retry: crypto.randomUUID(), revision: page.revision!, seen: rows.at(-1)!.ordinal })}>
                {page.control === 'ai' ? 'Talk to a person' : 'Return to AI'}
              </button>
            )}
          {page?.unread && <button type="button" disabled={busy || !synced} onClick={() => run('read')}>Mark replies as read</button>}
          {(pending || handover || status === signInAgain) && <button type="button" disabled={busy} onClick={popupSignIn}>Sign in again</button>}
        </div>
      )}
      {slot && !denied && !customer && (
        <div>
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
        </div>
      )}
      {starting && (
        <section className="starters" aria-label="Start a message">
          <strong>How can we help?</strong>
          <p>Choose a draft or write your own. Edit it before you press Send.</p>
          {([
            ['Explore options', 'What services do you offer?'],
            ['Ask the team a question', 'Could the team tell me about '],
            ['Talk to a person', 'I’d like to talk to a person.'],
          ] as const).filter(([label]) => (label !== 'Talk to a person' || page?.takeover !== false) && (label !== 'Ask the team a question' || page?.enquiry !== false)).map(([label, text]) => (
            <button
              key={label}
              type="button"
              className="control"
              onClick={() => {
                setDraft(text);
                input.current?.focus();
              }}
            >
              {label}
            </button>
          ))}
        </section>
      )}
      <ol role="log" aria-label="Conversation" aria-live="polite" ref={log}>
        {synced && rows.map(row => (
          <li key={row.ordinal} data-kind={row.kind}>
            <div>
              {labels[row.kind]}
              {row.kind === 'ai' && <b>AI</b>}
              {row.kind === 'staff' && <b>Human</b>}
            </div>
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
      {customer && (
        <p className="customer-note">
          {page?.control && page.control !== 'ai'
            ? 'This chat is with our staff. Replies from them appear here, and you can reply below.'
            : 'You’re signed in. This conversation is saved to your account. Sign out to start a new chat.'}
        </p>
      )}
      {!customer && (!slot || denied)
        ? (
            <section>
              <p>We save ordinary chat messages for up to seven days. Please leave out private account or payment details.</p>
              {!busy && !pending && <RecoveryView key={slot} site={site} labels={labels} />}
              <button type="button" disabled={busy} onClick={() => run('issue')}>{denied ? 'Start new chat' : 'Agree and start chat'}</button>
            </section>
          )
        : (
            <>
              {pending && <button type="button" disabled={busy} ref={retry} onClick={() => run('send', pending)}>{pending.control ? 'Retry same action' : 'Retry same message'}</button>}
              {page && (!page.control || page.control === 'ai') && (
                <label>
                  Contact number for this booking (optional)
                  <input
                    type="tel"
                    autoComplete="off"
                    value={phone}
                    readOnly={busy || denied || !!pending}
                    onChange={event => setPhone(event.target.value)}
                    aria-invalid={invalidPhone}
                    aria-describedby={invalidPhone ? 'phone-error' : undefined}
                  />
                </label>
              )}
              {invalidPhone && page && (!page.control || page.control === 'ai') && (
                <p id="phone-error" role="alert">Enter the number with its country code, for example +44 7700 900123, or leave it empty.</p>
              )}
              <form onSubmit={(event) => {
                event.preventDefault();
                if (page && !busy && !denied && !pending && !invalid && draft.trim()) {
                  thread.append(draft);
                }
              }}
              >
                <input
                  ref={input}
                  aria-label="Message"
                  aria-describedby="voice"
                  placeholder="Write a message…"
                  maxLength={4096}
                  value={draft}
                  readOnly={!page || busy || denied || !!pending}
                  onChange={(event) => {
                    setReview(undefined);
                    setDraft(event.target.value);
                  }}
                />
                <button type="submit" disabled={!page || busy || denied || !!pending || invalid || !draft.trim()}>Send</button>
              </form>
            </>
          )}
      <footer id="voice">Voice input is unavailable. You can still type.</footer>
    </main>
  );
}
