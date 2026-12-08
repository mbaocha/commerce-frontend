'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

import type { StripeOnboardingStatus } from '@/components/StripeEmbeddedOnboarding';
import StripeEmbeddedOnboarding from '@/components/StripeEmbeddedOnboarding';

type Session = {
  accountId: string;
  clientSecret: string;
  accountStatus: StripeOnboardingStatus;
};

const onboardingUrl = '/api/stripe/embedded-onboarding';

export default function PayoutsForm() {
  const [accountId, setAccountId] = useState<string | null>(null);
  const [accountStatus, setAccountStatus] = useState<StripeOnboardingStatus | null>(null);
  const [statusCheck, setStatusCheck] = useState<'loading' | 'ready' | 'error'>('loading');
  const [statusRetry, setStatusRetry] = useState(0);
  const [session, setSession] = useState<Session | null>(null);
  const [isStarting, setIsStarting] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const startRequest = useRef<AbortController | null>(null);

  useEffect(() => () => startRequest.current?.abort(), []);

  useEffect(() => {
    if (session) {
      return;
    }
    const request = new AbortController();
    const { signal } = request;

    async function checkStatus() {
      try {
        const { loadOrganization } = await import('@/app/actions/organization');
        const result = await loadOrganization();
        if (signal.aborted) {
          return;
        }
        if (!result.success || !result.data) {
          throw new Error('Could not load organization');
        }
        const savedAccountId = result.data.stripeConnectAccountId;
        let status: StripeOnboardingStatus | null = null;

        if (savedAccountId) {
          const res = await fetch(`${onboardingUrl}?${new URLSearchParams({ accountId: savedAccountId })}`, {
            cache: 'no-store',
            signal: AbortSignal.any?.([signal, AbortSignal.timeout(10_000)]) ?? signal,
          });
          if (!res.ok) {
            throw new Error('Could not load Stripe account status');
          }
          const data = await res.json() as { accountStatus: StripeOnboardingStatus };
          status = data.accountStatus;
        }

        if (!signal.aborted) {
          setAccountId(savedAccountId ?? null);
          setAccountStatus(status);
          setStatusCheck('ready');
        }
      } catch {
        if (!signal.aborted) {
          setStatusCheck('error');
        }
      }
    }

    void checkStatus();
    return () => request.abort();
  }, [session, statusRetry]);

  const startOrResume = async () => {
    if (startRequest.current) {
      return;
    }
    const request = new AbortController();
    startRequest.current = request;
    setIsStarting(true);
    setErrorMsg('');
    try {
      const res = await fetch(onboardingUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId: accountId ?? undefined }),
        signal: AbortSignal.any?.([request.signal, AbortSignal.timeout(15_000)]) ?? request.signal,
      });
      if (!res.ok) {
        throw new Error('Session request failed');
      }
      const data = await res.json() as Session;
      if (!data.accountId || (accountId && data.accountId !== accountId) || !data.clientSecret || !data.accountStatus) {
        throw new Error('Invalid session response');
      }
      if (request.signal.aborted) {
        return;
      }
      setAccountId(data.accountId);
      setAccountStatus(data.accountStatus);
      if (!data.accountStatus.payouts_enabled) {
        setSession(data);
      }
    } catch {
      if (!request.signal.aborted) {
        setErrorMsg('Could not start Stripe onboarding. Try again. If the problem persists, contact support.');
      }
    } finally {
      startRequest.current = null;
      if (!request.signal.aborted) {
        setIsStarting(false);
      }
    }
  };

  const closeOnboarding = useCallback(() => {
    setStatusCheck('loading');
    setSession(null);
  }, []);
  const handleError = useCallback((error: string) => {
    setErrorMsg(error);
    closeOnboarding();
  }, [closeOnboarding]);

  if (statusCheck === 'loading') {
    return <p role="status" className="text-sm text-muted-foreground">Loading payout status…</p>;
  }

  if (statusCheck === 'error') {
    return (
      <div className="space-y-3">
        <p role="alert">Could not load the current Stripe payout status.</p>
        <button
          type="button"
          className="text-sm underline"
          onClick={() => {
            setStatusCheck('loading');
            setStatusRetry(attempt => attempt + 1);
          }}
        >
          Retry status check
        </button>
      </div>
    );
  }

  if (session) {
    return (
      <div>
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-lg font-semibold text-foreground">Set Up Payouts</h2>
          <button type="button" className="text-sm underline" onClick={closeOnboarding}>Close onboarding</button>
        </div>
        <StripeEmbeddedOnboarding
          accountId={session.accountId}
          clientSecret={session.clientSecret}
          detailsSubmitted={session.accountStatus.details_submitted}
          onStatus={setAccountStatus}
          onClose={closeOnboarding}
          onError={handleError}
        />
      </div>
    );
  }

  const payoutsEnabled = accountStatus?.payouts_enabled === true;
  const paymentsEnabled = accountStatus?.charges_enabled && accountStatus.card_payments_active;
  const detailsSubmitted = accountStatus?.details_submitted === true;

  return (
    <div className="space-y-4">
      <h2 className="text-lg font-semibold text-foreground">{payoutsEnabled ? 'Payouts Active' : 'Payout Setup'}</h2>
      {accountStatus
        ? (
            <div className="space-y-1 text-sm text-muted-foreground">
              <p>{`Stripe card payments: ${paymentsEnabled ? 'Enabled' : 'Unavailable'}`}</p>
              <p>{`Onboarding details: ${detailsSubmitted ? 'Submitted' : 'Not submitted'}`}</p>
              <p>{`Bank payouts: ${payoutsEnabled ? 'Enabled' : 'Unavailable'}`}</p>
            </div>
          )
        : (
            <p className="text-sm text-muted-foreground">
              Verify your identity with Stripe to enable payouts to your bank account.
            </p>
          )}
      {errorMsg && (
        <p role="alert" className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-700">{errorMsg}</p>
      )}
      {!payoutsEnabled && (
        <button
          type="button"
          onClick={startOrResume}
          disabled={isStarting}
          className="rounded-md bg-primary px-5 py-2.5 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
        >
          {isStarting ? 'Starting…' : errorMsg ? 'Retry Stripe onboarding' : detailsSubmitted ? 'Review Stripe onboarding' : 'Verify Identity'}
        </button>
      )}
    </div>
  );
}
