'use client';

import './widget.css';

import { type ThreadMessageLike, useExternalStoreRuntime } from '@assistant-ui/react';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';

type Site = { installation: string; origin: string };
type Row = { ordinal: number; kind: 'visitor' | 'customer' | 'ai' | 'system' | 'staff'; body: string };
type Page = { messages: Row[]; revision: number | null; pending?: { retry: string; input: number }; read: number; unread: boolean };
type Submission = { slot: string; text: string; revision: number | null; retry: string; accepted?: number };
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

async function request(site: Site, data: object) {
  const response = await fetch('/api/chat', {
    method: 'POST',
    redirect: 'error',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...site, ...data }),
    signal: AbortSignal.timeout(68000),
  });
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
  const [draft, setDraft] = useState('');
  const [pending, setPending] = useState<Submission>();
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const invalid = new TextEncoder().encode(draft).length > 4096;
  const running = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  const retry = useRef<HTMLButtonElement>(null);
  const opened = useRef(false);
  const launcher = useRef<HTMLButtonElement>(null);
  const log = useRef<HTMLOListElement>(null);
  const rows = page?.messages ?? empty;

  function toggle(value: boolean) {
    parent.postMessage(value ? 'dc-open' : 'dc-close', site.origin);
    setOpen(value);
    if (value) {
      opened.current = true;
      void run('connect');
    }
    if (!value) {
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
          setPage(undefined);
          setStatus('Chat ready. How can we help?');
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
          let next = command;
          if (!pending) {
            const latest = await history(active);
            setPage(latest);
            if (recover(active, latest)) {
              return;
            }
            if (command.revision !== latest.revision
              && !(command.revision === null && latest.revision === 1)) {
              setStatus('The conversation changed. Review it before sending.');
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
      setPage(undefined);
      if (error instanceof Throttled) {
        setStatus(confirmed
          ? 'Message saved. Please wait a minute before refreshing replies.'
          : 'Chat limit reached. Please wait a minute and try again.');
      } else if (error instanceof AccessDenied) {
        setDenied(true);
        setDraft('');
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
      if (event.key === 'Escape') {
        parent.postMessage('dc-close', site.origin);
        setPage(undefined);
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
    isDisabled: !open || !slot || busy || denied || !!pending,
    async onNew(message) {
      const part = message.content[0];
      if (!slot || denied || pending || running.current || message.role !== 'user'
        || message.content.length !== 1 || part?.type !== 'text' || !part.text.trim()) {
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
    if (pending) {
      retry.current?.focus();
    } else {
      input.current?.focus();
    }
    if (log.current) {
      log.current.scrollTop = log.current.scrollHeight;
    }
  }, [open, synced, busy, pending, page]);

  if (!open) {
    return <button type="button" className="launcher" ref={launcher} onClick={() => toggle(true)}>Open chat</button>;
  }
  return (
    <main
      className="dc-widget"
      aria-label="Customer chat"
    >
      <header>
        <span aria-hidden="true">{Array.from(name)[0]}</span>
        <div>
          <strong>{name}</strong>
          <small>Customer chat</small>
        </div>
        <button type="button" aria-label="Close chat" onClick={() => toggle(false)}>×</button>
      </header>
      {slot && !denied && (
        <div>
          <button type="button" disabled={busy} onClick={() => run('refresh')}>Refresh messages</button>
          {page?.unread && <button type="button" disabled={busy || !synced} onClick={() => run('read')}>Mark replies as read</button>}
        </div>
      )}
      <ol role="log" aria-label="Conversation" aria-live="polite" ref={log}>
        {synced && rows.map(row => (
          <li key={row.ordinal} data-kind={row.kind}>
            <div>
              {labels[row.kind]}
              {row.kind === 'ai' && <b>AI</b>}
              {row.kind === 'staff' && <b>Human</b>}
            </div>
            <p>{row.body}</p>
          </li>
        ))}
      </ol>
      <p role="status">{busy ? 'Connecting…' : invalid ? 'Shorten your message to send it.' : status}</p>
      {(!slot || denied)
        ? (
            <section>
              <p>We save ordinary chat messages for up to seven days. Please leave out private account or payment details.</p>
              <button type="button" disabled={busy} onClick={() => run('issue')}>{denied ? 'Start new chat' : 'Agree and start chat'}</button>
            </section>
          )
        : (
            <>
              {pending && <button type="button" disabled={busy} ref={retry} onClick={() => run('send', pending)}>Retry same message</button>}
              <form onSubmit={(event) => {
                event.preventDefault();
                if (!busy && !pending && !invalid && draft.trim()) {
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
                  readOnly={busy || !!pending}
                  onChange={event => setDraft(event.target.value)}
                />
                <button type="submit" disabled={busy || !!pending || invalid || !draft.trim()}>Send</button>
              </form>
            </>
          )}
      <footer id="voice">Voice unavailable. You can still type.</footer>
    </main>
  );
}
