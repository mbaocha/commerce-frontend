'use client';

import { createContext, useContext, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { z } from 'zod';

import { ChatBody } from '@/components/ChatBody';
import { verifiedPage } from '@/services/chatPage';

import { ReplyContext } from './ReplyContext';
import { VoiceTranscript } from './VoiceTranscript';

// Allow time for timer scheduling and removal before the host deadline.
const dismissalLeadMs = 150;

type Site = { installation: string; origin: string };
type History = z.infer<typeof verifiedPage>;
type Receive = (site: Site, data: unknown, until: number) => boolean;
type Host = (site: Site, signal: AbortSignal, receive: Receive, revoke: () => void) => Promise<void>;
export const RecoveryContext = createContext<Host | null>(null);

export function RecoveryView({ site, labels }: { site: Site; labels: Record<History['messages'][number]['kind'], string> }) {
  const host = useContext(RecoveryContext);
  const panel = useRef<HTMLDialogElement>(null);
  const attempted = useRef(false);
  const active = useRef<AbortController | null>(null);
  const [messages, setMessages] = useState<History['messages']>();
  const [status, setStatus] = useState('');

  function reset() {
    const prior = active.current;
    active.current = null;
    prior?.abort();
    setMessages(undefined);
    setStatus('');
  }

  function close() {
    reset();
    panel.current?.close();
  }

  useLayoutEffect(() => {
    const dialog = panel.current;
    function clear() {
      reset();
      dialog?.close();
    }
    window.addEventListener('pagehide', clear);
    document.addEventListener('visibilitychange', clear);
    return () => {
      window.removeEventListener('pagehide', clear);
      document.removeEventListener('visibilitychange', clear);
      clear();
    };
  }, [host, site.installation, site.origin]);

  if (!host || process.env.NODE_ENV === 'production') {
    return null;
  }

  async function verify() {
    if (!host || attempted.current || active.current || document.hidden || !panel.current?.open) {
      return;
    }
    attempted.current = true;
    const attempt = new AbortController();
    active.current = attempt;
    setStatus('Waiting for verification…');
    function revoke() {
      if (active.current === attempt) {
        reset();
        setStatus('This view is unavailable. You can close it and start a new chat.');
      }
    }
    let received = false;
    try {
      await host({ ...site }, attempt.signal, (target, data, until) => {
        const result = verifiedPage.safeParse(data);
        const remaining = until - Date.now();
        if (received || attempt.signal.aborted || !panel.current?.open || document.hidden
          || target.installation !== site.installation || target.origin !== site.origin
          || !result.success || !Number.isSafeInteger(until) || remaining <= dismissalLeadMs || remaining > 60000) {
          revoke();
          return false;
        }
        received = true;
        const timer = window.setTimeout(() => flushSync(revoke), remaining - dismissalLeadMs);
        attempt.signal.addEventListener('abort', () => window.clearTimeout(timer), { once: true });
        flushSync(() => {
          setMessages(result.data.messages);
          setStatus('Read-only view of up to 50 recent messages. Messages disappear within a minute.');
        });
        if (attempt.signal.aborted || document.hidden || !panel.current?.open || Date.now() >= until - dismissalLeadMs) {
          flushSync(revoke);
          return false;
        }
        return true;
      }, revoke);
      if (!received) {
        revoke();
      }
    } catch {
      revoke();
    }
  }

  return (
    <>
      <button
        className="control"
        type="button"
        onClick={() => {
          if (!panel.current?.open) {
            attempted.current = false;
            panel.current?.showModal();
          }
        }}
      >
        View an earlier chat
      </button>
      <dialog className="earlier" ref={panel} aria-label="Earlier chat" onCancel={close}>
        <strong>Earlier chat</strong>
        {!status && (
          <>
            <p>If you enabled recovery, verify your email again to see up to 50 recent messages as text.</p>
            <p>Verification can end access on the old device and turn off email alerts, even if the messages don’t load.</p>
            <button type="button" onClick={verify}>Verify email to view</button>
          </>
        )}
        <p role="status">{status}</p>
        {messages && (
          <ol aria-label="Earlier messages">
            {messages.map(row => (
              <li key={row.ordinal} data-kind={row.kind}>
                <div>
                  {labels[row.kind]}
                  {row.kind === 'staff' && <b>Human</b>}
                </div>
                {row.question && <ReplyContext question={row.question} />}
                {row.voice && <VoiceTranscript voice={row.voice} />}
                <p><ChatBody kind={row.kind} body={row.body} /></p>
              </li>
            ))}
          </ol>
        )}
        <button type="button" onClick={close}>Close earlier chat</button>
      </dialog>
    </>
  );
}
