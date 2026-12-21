'use client';

import { ClerkProvider, SignIn, useAuth } from '@clerk/nextjs';
import { useEffect, useState } from 'react';

// First-party Commerce popup opened by the chat widget (ADR-011 D05-A, A02 R3).
// The only place Clerk runs for customers. It keeps the session fresh and posts
// short-lived session JWTs to its opener on this origin only.
export default function CustomerSignIn() {
  return (
    <ClerkProvider>
      <main className="mx-auto max-w-md space-y-4 p-4">
        <h1 className="text-xl font-semibold">Sign in to keep your conversation</h1>
        <Keeper />
      </main>
    </ClerkProvider>
  );
}

function post(data: object) {
  const target = window.opener as Window | null;
  if (!target || target === window) {
    return false;
  }
  target.postMessage(data, location.origin);
  return true;
}

function Keeper() {
  const { isLoaded, isSignedIn, getToken, signOut } = useAuth();
  const [code, setCode] = useState('');
  const [status, setStatus] = useState('');
  const [attached, setAttached] = useState(true);

  useEffect(() => {
    if (!isLoaded || !isSignedIn) {
      return;
    }
    let stopped = false;
    async function keep() {
      const jwt = await getToken().catch(() => null);
      if (stopped) {
        return;
      }
      if (!jwt || !post({ type: 'dc-customer-token', jwt })) {
        setAttached(false);
        return;
      }
      setAttached(true);
    }
    void keep();
    const timer = setInterval(() => void keep(), 30_000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [isLoaded, isSignedIn, getToken]);

  if (!isLoaded) {
    return <p role="status">Loading…</p>;
  }
  if (!isSignedIn) {
    return <SignIn routing="hash" forceRedirectUrl="/chat/sign-in" signUpForceRedirectUrl="/chat/sign-in" />;
  }
  return (
    <section className="space-y-3">
      <p role="status">
        {attached
          ? 'Signed in. Keep this window open while you use the chat. Closing it signs the chat out within a minute.'
          : 'Open this window from the chat to sign in there.'}
      </p>
      <form
        className="space-y-2"
        onSubmit={async (event) => {
          event.preventDefault();
          const jwt = await getToken().catch(() => null);
          if (jwt && /^[\w-]{22}$/.test(code.trim()) && post({ type: 'dc-customer-claim', jwt, code: code.trim() })) {
            setCode('');
            setStatus('Link code sent to the chat. Check the chat window.');
          } else {
            setStatus('Enter the 22-character link code from the business.');
          }
        }}
      >
        <label htmlFor="claim" className="block">First time here? Enter the link code the business gave you.</label>
        <input id="claim" className="w-full rounded-md border p-2" autoComplete="off" maxLength={22} value={code} onChange={event => setCode(event.target.value)} />
        <button type="submit" className="rounded-md border px-3 py-1">Link my account</button>
      </form>
      <p role="status">{status}</p>
      <p>Staff accounts cannot sign in to customer chat.</p>
      <button type="button" className="rounded-md border px-3 py-1" onClick={() => void signOut({ redirectUrl: '/chat/sign-in' })}>Sign out</button>
    </section>
  );
}
