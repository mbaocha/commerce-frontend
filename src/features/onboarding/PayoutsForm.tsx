'use client';

import { useEffect, useState } from 'react';

import StripeEmbeddedOnboarding from '@/components/StripeEmbeddedOnboarding';

type Status = 'loading' | 'not-started' | 'incomplete' | 'payments-only' | 'complete' | 'error';

export default function PayoutsForm() {
  const [status, setStatus] = useState<Status>('loading');
  const [accountId, setAccountId] = useState<string | null>(null);
  const [clientSecret, setClientSecret] = useState<string>('');
  const [showForm, setShowForm] = useState(false);
  const [isStarting, setIsStarting] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  useEffect(() => {
    async function checkStatus() {
      try {
        const { loadOrganization } = await import('@/app/actions/organization');
        const orgResult = await loadOrganization();
        const savedAccountId = orgResult.data?.stripeConnectAccountId;

        if (!savedAccountId) {
          setStatus('not-started');
          return;
        }

        setAccountId(savedAccountId);

        const res = await fetch(`/api/stripe/embedded-onboarding?accountId=${savedAccountId}`);
        if (res.ok) {
          const data = await res.json();
          const { payouts_enabled, charges_enabled, details_submitted } = data.accountStatus ?? {};
          if (payouts_enabled) {
            setStatus('complete');
          } else if (charges_enabled || details_submitted) {
            setStatus('payments-only');
          } else {
            setStatus('incomplete');
          }
        } else {
          setStatus('incomplete');
        }
      } catch {
        setStatus('error');
      }
    }
    checkStatus();
  }, []);

  const startOrResume = async () => {
    setIsStarting(true);
    setErrorMsg('');
    try {
      const res = await fetch('/api/stripe/embedded-onboarding', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accountId: accountId ?? undefined }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Failed to start payout setup');
      }
      // Save account ID immediately so we can resume if user abandons KYC
      if (data.accountId && data.accountId !== accountId) {
        const { saveStripeConnectAccount } = await import('@/app/actions/organization');
        await saveStripeConnectAccount(data.accountId, 'pending').catch(() => {});
      }
      setAccountId(data.accountId);
      setClientSecret(data.clientSecret);
      setShowForm(true);
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : 'Something went wrong');
    } finally {
      setIsStarting(false);
    }
  };

  const handleComplete = async () => {
    if (accountId) {
      const { saveStripeConnectAccount } = await import('@/app/actions/organization');
      await saveStripeConnectAccount(accountId, 'active').catch(() => {});
    }
    setShowForm(false);
    setStatus('complete');
  };

  const handleError = (error: string) => {
    setErrorMsg(error);
    setShowForm(false);
  };

  if (status === 'loading') {
    return <p className="text-sm text-muted-foreground">Loading payout status...</p>;
  }

  if (showForm && clientSecret) {
    return (
      <div>
        <h2 className="mb-4 text-lg font-semibold text-foreground">Set Up Payouts</h2>
        <StripeEmbeddedOnboarding
          clientSecret={clientSecret}
          accountId={accountId ?? undefined}
          onComplete={handleComplete}
          onError={handleError}
        />
      </div>
    );
  }

  if (status === 'complete') {
    return (
      <div className="rounded-lg border border-green-200 bg-green-50 p-6">
        <div className="flex items-center space-x-3">
          <div className="flex size-10 items-center justify-center rounded-full bg-green-100">
            <svg className="size-5 text-green-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
            </svg>
          </div>
          <div>
            <h3 className="font-semibold text-green-900">Payouts Active</h3>
            <p className="text-sm text-green-700">Your account is verified. Customer payments will transfer to your bank account.</p>
          </div>
        </div>
      </div>
    );
  }

  if (status === 'payments-only') {
    return (
      <div className="space-y-4">
        <div className="rounded-lg border border-amber-200 bg-amber-50 p-6">
          <div className="flex items-start space-x-3">
            <div className="flex size-10 shrink-0 items-center justify-center rounded-full bg-amber-100">
              <svg className="size-5 text-amber-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01M12 3a9 9 0 110 18A9 9 0 0112 3z" />
              </svg>
            </div>
            <div>
              <h3 className="font-semibold text-amber-900">Verification Required for Payouts</h3>
              <p className="mt-1 text-sm text-amber-800">
                You can collect payments from customers, but payouts to your bank are on hold until you complete identity verification.
              </p>
            </div>
          </div>
        </div>
        {errorMsg && (
          <div className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-700">{errorMsg}</div>
        )}
        <button
          type="button"
          onClick={startOrResume}
          disabled={isStarting}
          className="rounded-md bg-primary px-5 py-2.5 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
        >
          {isStarting ? 'Starting...' : 'Complete Verification'}
        </button>
      </div>
    );
  }

  return (
    <div>
      <h2 className="mb-1 text-lg font-semibold text-foreground">Payout Setup</h2>
      <p className="mb-6 text-sm text-muted-foreground">
        Verify your identity with Stripe to enable payouts to your bank account. This is a one-time process and takes a few minutes.
      </p>
      {errorMsg && (
        <div className="mb-4 rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-700">{errorMsg}</div>
      )}
      <button
        type="button"
        onClick={startOrResume}
        disabled={isStarting}
        className="rounded-md bg-primary px-5 py-2.5 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
      >
        {isStarting ? 'Starting...' : 'Verify Identity'}
      </button>
    </div>
  );
}
