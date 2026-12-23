'use client';

import { ClerkProvider, SignIn, useAuth } from '@clerk/nextjs';
import { useEffect, useState } from 'react';

// First-party Commerce popup opened by the chat widget (ADR-011 D05-A.1): passwordless customer sign-in.
// The only place Clerk runs for customers. It keeps the session fresh and posts
// short-lived session JWTs to its opener on this origin only.
export default function CustomerSignIn() {
  return (
    <ClerkProvider>
      <main className="mx-auto max-w-md space-y-4 p-4">
        <h1 className="text-xl font-semibold">Sign in with a one-time code</h1>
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
    // ADR-012 5B: the chat that opened this window may ask for a fresh token before a long request.
    // Nobody else gets a token call or a reply.
    async function answer(event: MessageEvent) {
      const data = event.data as { type?: unknown; id?: unknown } | null;
      if (!window.opener || event.source !== window.opener || event.origin !== location.origin
        || data?.type !== 'dc-customer-token-request' || typeof data.id !== 'string') {
        return;
      }
      const jwt = await getToken({ skipCache: true }).catch(() => null);
      if (!stopped && jwt) {
        post({ type: 'dc-customer-token', jwt, id: data.id });
      }
    }
    window.addEventListener('message', answer);
    return () => {
      stopped = true;
      clearInterval(timer);
      window.removeEventListener('message', answer);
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
      <p>Business and staff accounts cannot sign in to customer chat.</p>
      <button type="button" className="rounded-md border px-3 py-1" onClick={() => void signOut({ redirectUrl: '/chat/sign-in' })}>Sign out</button>
    </section>
  );
}
