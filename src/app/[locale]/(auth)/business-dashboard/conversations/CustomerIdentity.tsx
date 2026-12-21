'use client';

import { useState } from 'react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

// ADR-011 D05-A operator surface: issue a one-time link code for an existing customer,
// cancel it, list and revoke bindings. Requires the Customer identity right.
type Claim = { claimId: string; code: string; expiresAt: string; customer: { id: number; name: string; email: string | null; phone: string | null } };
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
  const [customerId, setCustomerId] = useState('');
  const [claim, setClaim] = useState<Claim>();
  const [bindings, setBindings] = useState<Binding[]>();
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const id = Number(customerId);
  const valid = Number.isSafeInteger(id) && id > 0;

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
      setStatus('Unavailable. Check your Customer identity access and the customer number.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="space-y-4 rounded-xl border p-5">
      <h2 className="font-semibold">Customer sign-in links</h2>
      <p>Give a customer a one-time link code so they can sign in to chat. Only the recorded contact details are shown; check them with the customer before sharing the code.</p>
      <label htmlFor="customer-id">Customer number</label>
      <Input
        id="customer-id"
        inputMode="numeric"
        disabled={busy}
        value={customerId}
        onChange={(event) => {
          setCustomerId(event.target.value.trim());
          setClaim(undefined);
          setBindings(undefined);
          setStatus('');
        }}
      />
      <div className="flex gap-2">
        <Button disabled={busy || !valid} onClick={() => run({ action: 'issue', customerId: id }, setClaim, 'Link code issued. It expires in 30 minutes and works once.')}>Issue link code</Button>
        <Button disabled={busy || !valid} onClick={() => run({ action: 'list', customerId: id }, setBindings, 'Links loaded.')}>Show links</Button>
      </div>
      <p role="status">{status}</p>
      {claim && (
        <div className="space-y-2 break-all">
          <p>
            {`Recorded contact (attested by you, not verified): ${claim.customer.name}`}
            {claim.customer.email ? `, ${claim.customer.email}` : ''}
            {claim.customer.phone ? `, ${claim.customer.phone}` : ''}
          </p>
          <code>{claim.code}</code>
          <p>{`Expires ${new Date(claim.expiresAt).toLocaleString()}`}</p>
          <Button disabled={busy} onClick={() => run({ action: 'cancel', claimId: claim.claimId }, () => setClaim(undefined), 'Link code cancelled.')}>Cancel code</Button>
        </div>
      )}
      {bindings && (bindings.length === 0
        ? <p>No sign-in links for this customer.</p>
        : (
            <ul className="space-y-2">
              {bindings.map(binding => (
                <li key={binding.id} className="flex items-center gap-2">
                  <span>{`${binding.issuer} · ${binding.state} · ${new Date(binding.created_at).toLocaleDateString()}`}</span>
                  {binding.state === 'active' && (
                    <Button disabled={busy} onClick={() => run({ action: 'revoke', bindingId: binding.id }, () => setBindings(bindings.map(b => b.id === binding.id ? { ...b, state: 'revoked' } : b)), 'Link revoked. Any signed-in chat for it ends on its next use.')}>Revoke</Button>
                  )}
                </li>
              ))}
            </ul>
          ))}
    </section>
  );
}
