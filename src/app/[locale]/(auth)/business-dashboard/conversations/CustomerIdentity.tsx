'use client';

import { useState } from 'react';

import { Button } from '@/components/ui/button';

// ADR-011 D05-A.1 operator surface: list and revoke customer sign-ins. Customers sign in themselves with
// a passwordless code; no contact details are stored or shown. Requires the Customer identity right.
type Binding = { id: string; issuer: string; state: string; created_at: string; revoked_at: string | null };

async function call(body: object) {
  const response = await fetch('/api/customer-binding', {
    method: 'POST',
    redirect: 'error',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(String(response.status));
  }
  return response.json();
}

export default function CustomerIdentity() {
  const [bindings, setBindings] = useState<Binding[]>();
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');

  async function run(body: object, done: (result: never) => void, message: string) {
    if (busy) {
      return;
    }
    setBusy(true);
    setStatus('');
    try {
      done(await call(body) as never);
      setStatus(message);
    } catch {
      setStatus('Unavailable. Check your Customer identity access.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="space-y-4 rounded-xl border p-5">
      <h2 className="font-semibold">Customer sign-ins</h2>
      <p>Customers sign in to chat themselves with a one-time email code. Revoking a sign-in ends its access to chats now, but the customer can sign in again later and start fresh.</p>
      <Button disabled={busy} onClick={() => run({ action: 'list' }, setBindings, 'Sign-ins loaded.')}>Show sign-ins</Button>
      <p role="status">{status}</p>
      {bindings && (bindings.length === 0
        ? <p>No customer sign-ins yet.</p>
        : (
            <ul className="space-y-2">
              {bindings.map(binding => (
                <li key={binding.id} className="flex items-center gap-2">
                  <span>{`${binding.issuer} · ${binding.state} · ${new Date(binding.created_at).toLocaleDateString()}`}</span>
                  {binding.state === 'active' && (
                    <Button disabled={busy} onClick={() => run({ action: 'revoke', bindingId: binding.id }, () => setBindings(bindings.map(b => b.id === binding.id ? { ...b, state: 'revoked' } : b)), 'Sign-in revoked. Any signed-in chat for it ends on its next use.')}>Revoke</Button>
                  )}
                </li>
              ))}
            </ul>
          ))}
    </section>
  );
}
