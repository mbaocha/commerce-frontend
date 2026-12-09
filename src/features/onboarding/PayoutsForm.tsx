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
        const res = await fetch(onboardingUrl, {
          cache: 'no-store',
          signal: AbortSignal.any?.([signal, AbortSignal.timeout(20_000)]) ?? signal,
        });
        if (!res.ok) {
          throw new Error('Could not load Stripe account status');
        }
        const data = await res.json() as { accountId: string | null; accountStatus: StripeOnboardingStatus | null };

        if (!signal.aborted) {
          setAccountId(data.accountId);
          setAccountStatus(data.accountStatus);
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
      if (!data.accountStatus.onboarding_complete) {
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

  const refreshStatus = () => {
    setStatusCheck('loading');
    setStatusRetry(attempt => attempt + 1);
  };

  if (statusCheck === 'loading') {
    return <p role="status" className="text-sm text-muted-foreground">Loading payout status…</p>;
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
          onStatus={setAccountStatus}
          onClose={closeOnboarding}
          onError={handleError}
        />
      </div>
    );
  }

  const paymentsEnabled = accountStatus?.charges_enabled && accountStatus.card_payments_active;
  const verificationLabels = {
    'pending': 'Pending Stripe review',
    'action-required': 'Action required',
    'complete': 'Complete',
    'restricted': 'Restricted',
    'unknown': 'Awaiting confirmation',
  };
  const canResume = !accountStatus || (accountStatus.verification !== 'restricted'
    && (accountStatus.additional_information_required
      || (!accountStatus.details_submitted && accountStatus.verification !== 'pending')));
  const informationRequired = accountStatus?.additional_information_required;

  return (
    <div className="space-y-4">
      <h2 className="text-lg font-semibold text-foreground">
        {accountStatus?.onboarding_complete ? 'Stripe onboarding complete' : 'Payout Setup'}
      </h2>
      {statusCheck === 'error' && (
        <div className="space-y-2">
          <p role="alert">Could not load the current Stripe payout status. Try the status check again.</p>
          <button type="button" className="text-sm underline" onClick={refreshStatus}>Retry status check</button>
        </div>
      )}
      {accountStatus && (
        <div className="space-y-1 text-sm text-muted-foreground">
          {statusCheck === 'error' && <p>Last confirmed Stripe status</p>}
          <p>{`Onboarding details: ${accountStatus.details_submitted ? 'Submitted' : 'Not submitted'}`}</p>
          <p>{`Identity verification: ${verificationLabels[accountStatus.verification]}`}</p>
          <p>{`Additional information required: ${informationRequired == null ? 'Unknown' : informationRequired ? 'Yes' : 'No'}`}</p>
          <p>{`Online card payments: ${paymentsEnabled ? 'Enabled' : 'Disabled'}`}</p>
          <p>{`Bank payouts: ${accountStatus.payouts_enabled ? 'Enabled' : 'Disabled'}`}</p>
        </div>
      )}
      {statusCheck === 'ready' && (
        <>
          {accountStatus?.verification === 'restricted' && (
            <p className="text-sm text-muted-foreground">Contact Stripe support for help with the restriction on your account.</p>
          )}
          {errorMsg && (
            <p role="alert" className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-700">{errorMsg}</p>
          )}
          {canResume && (
            <button
              type="button"
              onClick={startOrResume}
              disabled={isStarting}
              className="rounded-md bg-primary px-5 py-2.5 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
            >
              {isStarting ? 'Starting…' : errorMsg ? 'Retry Stripe onboarding' : accountStatus?.details_submitted ? 'Provide additional information' : 'Verify Identity'}
            </button>
          )}
          {accountStatus && !accountStatus.onboarding_complete && (
            <button type="button" className="text-sm underline" disabled={isStarting} onClick={refreshStatus}>Refresh Stripe status</button>
          )}
        </>
      )}
    </div>
  );
}
