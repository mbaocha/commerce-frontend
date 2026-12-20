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
type Page = { discard?: { marker: string; seen: number }; control?: 'ai' | 'waiting' | 'joined'; messages: Row[]; revision: number | null; pending?: { retry: string; input: number }; read: number; unread: boolean };
type Submission = { marker?: string; control?: 'discard' | 'takeover' | 'return' | 'message';seen?: number; slot: string; text: string; revision: number | null; retry: string; accepted?: number };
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

async function request(site: Site, data: object) {
  const response = await fetch('/api/chat', {
    method: 'POST',
    redirect: 'error',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...site, ...data }),
    signal: AbortSignal.timeout(68000),
  });
  if (response.status === 409 && 'action' in data && data.action === 'control') {
    throw new ControlChanged();
  }
  if (response.status === 429) {
    throw new Throttled();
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
  const [draft, setDraft] = useState('');
  const [pending, setPending] = useState<Submission>();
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

  function toggle(value: boolean) {
    parent.postMessage(value ? 'dc-open' : 'dc-close', site.origin);
    setReview(undefined);
    setOpen(value);
    if (value) {
      opened.current = true;
      void run('connect');
    }
    if (!value) {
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

  const waiting = 'Message saved. A reply is still pending. Retry to check its status.';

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
    setPending({ slot: active, text: row.body, retry: marker.retry, revision: latest.revision, accepted: marker.input });
    setStatus(waiting);
    return true;
  }

  async function run(action: 'connect' | 'issue' | 'refresh' | 'read' | 'send', command?: Submission) {
    if (running.current) {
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
          setPage({ revision: null, messages: [], read: 0, unread: false });
          setStatus('');
          return;
        }
        if (!active) {
          setStatus('');
          return;
        }
        setSlot(active);
        if (action === 'connect' || action === 'issue') {
          await request(site, { action: 'check', slot: active });
        }
        if (command) {
          if (command.slot !== active) {
            throw new AccessDenied();
          }
          if (command.control) {
            if (!pending) {
              const fresh = await history(active);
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
            const result = await request(site, { action: 'control', slot: active, command: { action: command.control, retry: command.retry, revision: command.revision, seen: command.seen, ...(command.control === 'message' ? { text: command.text } : {}), ...(command.control === 'discard' ? { marker: command.marker, confirmed: true } : {}) } });
            if (result?.blocked === true && command.control === 'return') {
              setPending(undefined);
              unresolved = undefined;
              setPage(await history(active));
              setStatus('AI can’t resume this chat right now. You can keep messaging here.');
              return;
            }
            if (!command.seen || !command.revision || result?.ordinal !== command.seen + (command.control === 'discard' ? 2 : 1) || result?.revision !== command.revision + (command.control === 'message' || command.control === 'discard' ? 0 : 1)) {
              throw new Error('Unknown outcome');
            }
            setPending(undefined);
            unresolved = undefined;
            confirmed = true;
            setPage(await history(active));
            setStatus('');
            return;
          }
          let next = command;
          if (!pending) {
            const latest = await history(active);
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
          const receipt = await request(site, { action: 'send', slot: active, text: next.text, retry: next.retry, revision: next.revision });
          unresolved = receipt.reply === null ? { ...next, revision: receipt.revision, accepted: receipt.input } : undefined;
          confirmed = !!receipt.reply;
          setPending(unresolved);
        }
        const latest = await history(active, action === 'read' ? rows.at(-1)?.ordinal ?? null : null);
        if (page && page.revision !== latest.revision && !(page.revision === null && latest.revision === 1)) {
          setDraft('');
        }
        setPage(latest);
        setDenied(false);
        // An acknowledged turn can finish in another tab. Never infer delivery
        // from matching prose alone or clear a command whose ACK was lost.
        const acknowledged = unresolved;
        if (acknowledged?.accepted && acknowledged.slot === active && latest.revision === acknowledged.revision
          && latest.pending?.retry !== acknowledged.retry
          && latest.messages.some(row => row.ordinal === acknowledged.accepted && row.kind === 'visitor' && row.body === acknowledged.text)
          && latest.messages.some(row => row.ordinal > acknowledged.accepted! && (row.kind === 'ai' || row.kind === 'system'))) {
          unresolved = undefined;
          setPending(undefined);
        }
        if (!recover(active, latest, unresolved)) {
          setStatus(unresolved?.accepted ? waiting : unresolved ? 'Delivery unknown. Retry the same message.' : '');
        }
      });
    } catch (error) {
      // Keep only the original owner revision for an undispatched AI draft.
      if (page && command && !command.control && !pending && !dispatched
        && !(error instanceof AccessDenied) && !(error instanceof ControlChanged)) {
        setPage({ revision: page.revision, messages: [], read: 0, unread: false });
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
      const command = { slot, retry: crypto.randomUUID(), text: part.text, revision: page?.revision ?? null };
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
      {slot && !denied && (
        <div>
          <button type="button" disabled={busy} onClick={() => run('refresh')}>Refresh messages</button>
          {page?.control && rows.length > 0 && !pending && (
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
          ] as const).map(([label, text]) => (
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
            {slot && page?.discard && page.discard.seen === row.ordinal && !pending && !busy && !draft && (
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
      {(!slot || denied)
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
              <form onSubmit={(event) => {
                event.preventDefault();
                if (page && !busy && !pending && !invalid && draft.trim()) {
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
                  readOnly={!page || busy || !!pending}
                  onChange={(event) => {
                    setReview(undefined);
                    setDraft(event.target.value);
                  }}
                />
                <button type="submit" disabled={!page || busy || !!pending || invalid || !draft.trim()}>Send</button>
              </form>
            </>
          )}
      <footer id="voice">Voice input is unavailable. You can still type.</footer>
    </main>
  );
}
