'use client';

import { ClerkProvider, SignIn, useAuth } from '@clerk/nextjs';
import { useEffect, useState } from 'react';

import { endSession } from '../endSession';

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

// Whether channel linking is on. The server answers only then; anything else keeps the earlier behaviour.
function useLinking() {
  const [linking, setLinking] = useState(false);
  useEffect(() => {
    void (async () => {
      try {
        const response = await fetch('/api/chat', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'linking' }) });
        setLinking(response.ok && (await response.json() as { linking?: unknown }).linking === true);
      } catch {}
    })();
  }, []);
  return linking;
}

function Keeper() {
  const { isLoaded, isSignedIn, getToken, signOut } = useAuth();
  const [attached, setAttached] = useState(true);
  const [unfinished, setUnfinished] = useState(false);
  const linking = useLinking();

  async function leave() {
    setUnfinished(false);
    // ADR-012 6E §1: the server ends the session first; the browser signs out only once that is confirmed.
    if (linking && !await endSession(await getToken({ skipCache: true }).catch(() => null))) {
      setUnfinished(true);
      return;
    }
    await signOut({ redirectUrl: '/chat/sign-in' });
  }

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
    const form = <SignIn routing="hash" forceRedirectUrl="/chat/sign-in" signUpForceRedirectUrl="/chat/sign-in" />;
    return linking
      ? (
          <section className="space-y-3">
            <p>Signing in again ends your earlier sign-in. A WhatsApp chat that used it will pause until you verify it again.</p>
            {form}
          </section>
        )
      : form;
  }
  return (
    <section className="space-y-3">
      <p role="status">
        {attached
          ? 'Signed in. Keep this window open while you use the chat. Closing it signs the chat out within a minute.'
          : 'Open this window from the chat to sign in there.'}
      </p>
      <p>Business and staff accounts cannot sign in to customer chat.</p>
      <button type="button" className="rounded-md border px-3 py-1" onClick={() => void leave()}>Sign out</button>
      {unfinished && <p role="alert">Sign-out didn’t finish. You’re still signed in. Try again.</p>}
    </section>
  );
}
