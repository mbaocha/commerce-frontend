'use client';

import { createContext, useContext, useLayoutEffect, useRef, useState } from 'react';
import { z } from 'zod';

type Locator = { origin: string; installation: string; slot: string; revision: number };
const settings = z.object({
  generation: z.string().uuid().refine(id => id !== '00000000-0000-0000-0000-000000000000'),
  alerts: z.boolean(),
  recovery: z.boolean(),
}).strict();
type Settings = z.infer<typeof settings>;
type Command = { action: 'read' | 'disable' } | ({ action: 'verify' } & Settings);

// A controlled host resolves the current visitor and verifies each requested purpose.
// The widget never receives a mailbox identifier or a recovery credential.
type Host = (locator: Locator, command: Command, signal: AbortSignal) => Promise<unknown>;
export const VisitorOptionsContext = createContext<Host | null>(null);

export function VisitorOptions({ locator }: { locator: Locator }) {
  const host = useContext(VisitorOptionsContext);
  const dialog = useRef<HTMLDialogElement>(null);
  const request = useRef<{ controller: AbortController; action: Command['action'] } | null>(null);
  const [active, setActive] = useState<Command['action']>();
  const busy = !!active;
  const [saved, setSaved] = useState<Settings>();
  const [alerts, setAlerts] = useState(false);
  const [recovery, setRecovery] = useState(false);
  const [status, setStatus] = useState('');

  useLayoutEffect(() => {
    const panel = dialog.current;
    function reset() {
      request.current?.controller.abort();
      request.current = null;
      panel?.close();
      setSaved(undefined);
      setStatus('');
      setActive(undefined);
    }
    window.addEventListener('pagehide', reset);
    return () => {
      window.removeEventListener('pagehide', reset);
      reset();
    };
  }, [host]);

  if (!host || process.env.NODE_ENV === 'production') {
    return null;
  }

  function close() {
    request.current?.controller.abort();
    request.current = null;
    setActive(undefined);
    setSaved(undefined);
    setStatus('');
    dialog.current?.close();
  }

  async function run(command: Command) {
    if (command.action === 'disable' && request.current && request.current.action !== 'disable') {
      request.current.controller.abort();
      request.current = null;
    }
    if (!host || request.current) {
      return;
    }
    const controller = new AbortController();
    request.current = { controller, action: command.action };
    setActive(command.action);
    setStatus(command.action === 'read' ? 'Checking settings…' : 'Waiting for confirmation…');
    try {
      const value = settings.parse(await host(locator, command, controller.signal));
      if (controller.signal.aborted) {
        return;
      }
      if ((command.action === 'disable' && (value.alerts || value.recovery || value.generation === saved?.generation))
        || (command.action === 'verify' && (value.generation === command.generation
          || value.alerts !== command.alerts || value.recovery !== command.recovery))) {
        throw new Error('Unconfirmed settings');
      }
      setSaved(value);
      setAlerts(value.alerts);
      setRecovery(value.recovery);
      setStatus(command.action === 'read' ? '' : command.action === 'disable' ? 'Both options are off.' : 'Email settings saved.');
    } catch {
      if (!controller.signal.aborted) {
        setSaved(undefined);
        setStatus('Could not confirm your settings. Check again or turn both options off.');
      }
    } finally {
      if (!controller.signal.aborted) {
        request.current = null;
        setActive(undefined);
      }
    }
  }

  return (
    <>
      <button
        type="button"
        onClick={() => {
          dialog.current?.showModal();
          void run({ action: 'read' });
        }}
      >
        Email settings
      </button>
      <dialog
        ref={dialog}
        className="email-options"
        aria-label="Email settings"
        onCancel={close}
      >
        <strong>Email settings</strong>
        <p>You can chat without email. Verified choices last up to seven days.</p>
        {saved && (
          <>
            <label>
              <input
                type="checkbox"
                disabled={busy}
                checked={alerts}
                onChange={(event) => {
                  setAlerts(event.target.checked);
                  setStatus('');
                }}
              />
              Email me when staff reply. Emails omit the conversation.
            </label>
            <label>
              <input
                type="checkbox"
                disabled={busy}
                checked={recovery}
                onChange={(event) => {
                  setRecovery(event.target.checked);
                  setStatus('');
                }}
              />
              Let me recover this chat by verifying my email again. A link alone cannot open it.
            </label>
            <button
              type="button"
              disabled={busy || !(alerts || recovery) || (alerts === saved.alerts && recovery === saved.recovery)}
              onClick={() => run({ action: 'verify', generation: saved.generation, alerts, recovery })}
            >
              Verify email and save
            </button>
          </>
        )}
        <p role="status">{status}</p>
        {!saved && !busy && <button type="button" onClick={() => run({ action: 'read' })}>Check again</button>}
        <button type="button" disabled={active === 'disable'} onClick={() => run({ action: 'disable' })}>Turn both off</button>
        <button type="button" onClick={close}>Close settings</button>
      </dialog>
    </>
  );
}
