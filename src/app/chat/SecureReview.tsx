'use client';

import { useLayoutEffect, useRef, useState } from 'react';
import { z } from 'zod';

const target = z.string().length(64).regex(/^[0-9a-f]+$/);
const recap = z.object({
  text: z.string().min(1).max(8192).refine(value => !!value.trim()),
  presentation: z.object({
    id: target,
    kind: z.literal('confirm_create'),
    labels: z.tuple([z.literal('Confirm appointment')]),
  }).strict(),
  until: z.number().int().safe(),
}).strict();
const receipt = z.object({ id: target, status: z.literal('confirmed') }).strict();

// A trusted top-level host owns a single immutable presentation, revocation,
// independent admission and the authorized receipt. Never pass it into chat.
type Host = {
  read: () => unknown;
  current: (id: string) => boolean;
  subscribe: (revoke: () => void) => () => void;
  confirm: (id: string) => Promise<unknown>;
};
const unavailable = 'This review is no longer available.';
const uncertain = 'We can’t show the booking result. Check with the team before trying again.';

export function SecureReview({ host }: { host: Host }) {
  const [message, setMessage] = useState('');
  const [offer, setOffer] = useState<z.infer<typeof recap>>();
  const submit = useRef<() => void>();
  const cancel = useRef<() => void>();

  useLayoutEffect(() => {
    let ended = false;
    let sent = false;
    let timer: number | undefined;
    let unsubscribe: (() => void) | undefined;
    function end() {
      if (ended) {
        return;
      }
      ended = true;
      submit.current = undefined;
      cancel.current = undefined;
      setOffer(undefined);
      setMessage(sent ? uncertain : unavailable);
    }
    function visibility() {
      if (document.hidden) {
        end();
      }
    }
    function start() {
      if (window !== window.top || document.hidden) {
        return end();
      }
      unsubscribe = host.subscribe(end);
      if (ended) {
        return;
      }
      const data = recap.parse(host.read());
      const id = data.presentation.id;
      const remaining = data.until - Date.now();
      const deadline = performance.now() + remaining;
      function current() {
        try {
          return !ended && host.current(id) === true && !ended && !document.hidden && Date.now() < data.until && performance.now() < deadline;
        } catch {
          return false;
        }
      }
      if (remaining > 60000 || !current()) {
        return end();
      }
      timer = window.setTimeout(end, remaining);
      setOffer(data);
      setMessage('');
      cancel.current = end;
      submit.current = async () => {
        if (sent || !current()) {
          return end();
        }
        sent = true;
        submit.current = undefined;
        cancel.current = undefined;
        setOffer(undefined);
        setMessage('Checking the booking result…');
        try {
          const result = receipt.parse(await host.confirm(id));
          if (result.id === id && current()) {
            setMessage('Your appointment is confirmed.');
            return;
          }
        } catch {
          // A lost response can follow a successful commit.
        }
        end();
      };
    }
    window.addEventListener('pagehide', end);
    document.addEventListener('visibilitychange', visibility);
    try {
      start();
    } catch {
      end();
    }
    return () => {
      end();
      window.clearTimeout(timer);
      window.removeEventListener('pagehide', end);
      document.removeEventListener('visibilitychange', visibility);
      unsubscribe?.();
    };
  }, [host]);

  return (
    <main className="dc-widget" style={{ maxWidth: 520, margin: 'auto', height: 'auto', overflow: 'visible', padding: 16 }}>
      <h1>Review your appointment</h1>
      {offer && (
        <>
          <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{offer.text}</p>
          <button key={offer.presentation.id} type="button" onClick={event => event.isTrusted && submit.current?.()}>{offer.presentation.labels[0]}</button>
          <button className="control" type="button" onClick={() => cancel.current?.()}>Cancel review</button>
        </>
      )}
      <p role="status">{message}</p>
    </main>
  );
}
