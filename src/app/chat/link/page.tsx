'use client';

import { ClerkProvider, SignIn, useAuth, useReverification } from '@clerk/nextjs';
import { useEffect, useState } from 'react';

import { endSession } from '../endSession';

// ADR-012 6E-b continuation page for a link sent to or from WhatsApp. The secret arrives in the URL
// fragment, is removed from the address at once and only ever POSTed. Nothing happens until the customer
// has read what the link does, signed in and confirmed.
const STORE = 'dc-link';
const LINK_FAILED = 'That link can\u2019t be used. Please start again.';
const EARLIER = 'Signing in again ends your earlier sign-in. A WhatsApp chat that used it will pause until you verify it again.';
const STUCK = 'We couldn\u2019t end your earlier sign-in. Try again.';
const RETRY = 'We couldn\u2019t check your sign-in just now. Please try again.';
// Clerk's own shape for "verify the first factor again" (10 minutes).
const REVERIFY = { clerk_error: { type: 'forbidden', reason: 'reverification-error', metadata: { reverification: 'strict' } } } as const;

type Opened = { business: string; purpose: 'whatsapp_verify' | 'join_web' };
type Result = { status?: string; url?: string; origin?: string; installation?: string; slot?: string };

async function call(body: object, jwt?: string | null): Promise<Result & Partial<Opened>> {
  const response = await fetch('/api/chat', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', ...(jwt ? { Authorization: `Bearer ${jwt}` } : {}) }, body: JSON.stringify(body) });
  return response.ok ? await response.json() as Result : { status: 'failed' };
}

export default function ChannelLink() {
  return (
    <ClerkProvider>
      <main className="mx-auto max-w-md space-y-4 p-4">
        <Continuation />
      </main>
    </ClerkProvider>
  );
}

function Continuation() {
  const { isLoaded, isSignedIn, getToken, signOut } = useAuth();
  const [secret, setSecret] = useState<string | null>(null);
  const [link, setLink] = useState<Opened | 'failed' | null>(null);
  const [again, setAgain] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [url, setUrl] = useState('');

  useEffect(() => {
    // Sign-in routes through the fragment too, so only a fresh secret replaces the stored one.
    const fragment = location.hash.slice(1);
    if (/^[\w-]{20,128}$/.test(fragment)) {
      sessionStorage.setItem(STORE, fragment);
      history.replaceState(null, '', location.pathname);
    }
    const stored = sessionStorage.getItem(STORE);
    setSecret(stored);
    if (!stored) {
      setLink('failed');
      return;
    }
    void call({ action: 'link-open', secret: stored })
      .then(found => setLink(found.business && found.purpose ? { business: found.business, purpose: found.purpose } : 'failed'))
      .catch(() => setLink('failed'));
  }, []);

  const redeem = useReverification(async (action: 'link-verify' | 'link-join') => {
    const result = await call({ action, secret }, await getToken({ skipCache: true }));
    return result.status === 'reverify' ? { ...result, ...REVERIFY } : result;
  });

  async function confirm(purpose: Opened['purpose']) {
    setBusy(true);
    setNotice('');
    try {
      const result = await redeem(purpose === 'join_web' ? 'link-join' : 'link-verify') as Result | null;
      if (result?.status === 'return' && result.url) {
        sessionStorage.removeItem(STORE);
        setUrl(result.url);
        location.assign(result.url);
      } else if (result?.status === 'joined' && result.origin && result.installation && result.slot) {
        sessionStorage.removeItem(STORE);
        location.assign(`/chat?${new URLSearchParams({ origin: result.origin, installation: result.installation, slot: result.slot, layout: 'page' })}`);
      } else if (result?.status === 'sign-in-again' || result?.status === 'reverify') {
        setAgain(true);
      } else if (result?.status === 'unavailable') {
        setNotice(RETRY);
      } else {
        setLink('failed');
      }
    } catch {
      // Reverification was closed or could not be used, including an existing-session answer.
      setAgain(true);
    } finally {
      setBusy(false);
    }
  }

  // Also how an account is switched: the earlier sign-in ends, confirmed, before the next one.
  async function signInAgain() {
    setBusy(true);
    setNotice('');
    if (await endSession(await getToken({ skipCache: true }).catch(() => null))) {
      setAgain(false);
      await signOut({ redirectUrl: '/chat/link' });
    } else {
      setNotice(STUCK);
    }
    setBusy(false);
  }

  if (url) {
    return (
      <p role="status">
        Now send the prepared message in WhatsApp.
        {' '}
        <a className="underline" href={url}>Open WhatsApp</a>
      </p>
    );
  }
  if (link === 'failed') {
    return <p role="alert">{LINK_FAILED}</p>;
  }
  if (!link || !isLoaded) {
    return <p role="status">Loading…</p>;
  }
  const web = link.purpose === 'join_web';
  return (
    <section className="space-y-3">
      <h1 className="text-xl font-semibold">{web ? `Continue your ${link.business} chat on the web` : `Confirm your WhatsApp chat with ${link.business}`}</h1>
      <p>
        {web
          ? 'After you sign in and confirm, your WhatsApp chat and this page share one conversation. This switches this browser to it; a chat already open here without signing in is left behind.'
          : `After you sign in and confirm, this WhatsApp chat is connected to your ${link.business} account, so it can show and manage your details there.`}
      </p>
      <p>{EARLIER}</p>
      {notice && <p role="alert">{notice}</p>}
      {!isSignedIn && <SignIn routing="hash" forceRedirectUrl="/chat/link" signUpForceRedirectUrl="/chat/link" />}
      {isSignedIn && !again && <button type="button" disabled={busy} className="rounded-md border px-3 py-1" onClick={() => void confirm(link.purpose)}>Confirm</button>}
      {isSignedIn && again && <p role="status">Please sign in again to continue.</p>}
      {isSignedIn && <button type="button" disabled={busy} className="rounded-md border px-3 py-1" onClick={() => void signInAgain()}>{again ? 'Sign in again' : 'Use a different account'}</button>}
    </section>
  );
}
