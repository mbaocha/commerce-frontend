'use client';

import { loadConnectAndInitialize } from '@stripe/connect-js/pure';
import { useEffect, useRef, useState } from 'react';

export type StripeOnboardingStatus = {
  details_submitted: boolean;
  charges_enabled: boolean;
  payouts_enabled: boolean;
  card_payments_active: boolean;
  transfers_active: boolean;
  additional_information_required: boolean | null;
  verification: 'pending' | 'action-required' | 'complete' | 'restricted' | 'unknown';
  onboarding_complete: boolean;
};

type Props = {
  clientSecret: string;
  accountId: string;
  onStatus: (status: StripeOnboardingStatus) => void;
  onClose: () => void;
  onError: (error: string) => void;
};

const onboardingUrl = '/api/stripe/embedded-onboarding';
const loadError = 'Stripe onboarding could not load. Try again. If the problem persists, reload the page.';

export default function StripeEmbeddedOnboarding({
  clientSecret,
  accountId,
  onStatus,
  onClose,
  onError,
}: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const container = containerRef.current;
    const publishableKey = process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY;
    if (!container || !publishableKey) {
      onError('Stripe onboarding is unavailable. Contact support if the problem persists.');
      return;
    }

    const lifetime = new AbortController();
    const { signal } = lifetime;
    let firstSecret: string | undefined = clientSecret;
    let pollTimeout: ReturnType<typeof setTimeout> | undefined;
    let remainingPolls = 60;

    function fail(message: string) {
      if (!signal.aborted) {
        lifetime.abort();
        onError(message);
      }
    }

    const loadTimeout = setTimeout(() => fail(loadError), 20_000);

    async function pollStatus() {
      if (signal.aborted) {
        return;
      }
      remainingPolls -= 1;
      const response = await fetch(`${onboardingUrl}?${new URLSearchParams({ accountId })}`, {
        cache: 'no-store',
        signal: AbortSignal.any?.([signal, AbortSignal.timeout(10_000)]) ?? signal,
      });
      if (response.status === 401 || response.status === 403) {
        fail('Access to this Stripe account changed. Reopen Payouts and try again.');
        return;
      }
      if (response.ok) {
        const { accountStatus } = await response.json() as { accountStatus: StripeOnboardingStatus };
        if (signal.aborted) {
          return;
        }
        onStatus(accountStatus);
        if (accountStatus.onboarding_complete) {
          lifetime.abort();
          onClose();
        }
      }
    }

    async function schedulePoll() {
      try {
        await pollStatus();
      } catch {
        // Transient status failures do not interrupt Stripe's form.
      }
      if (!signal.aborted && remainingPolls > 0) {
        pollTimeout = setTimeout(schedulePoll, 2500);
      }
    }

    // Skip a discarded effect before ConnectJS can consume its single-use secret.
    queueMicrotask(() => {
      if (signal.aborted) {
        return;
      }
      try {
        const connect = loadConnectAndInitialize({
          publishableKey,
          fetchClientSecret: async () => {
            // ConnectJS requests the initial secret eagerly and requests later sessions when needed.
            signal.throwIfAborted();
            if (firstSecret) {
              const secret = firstSecret;
              firstSecret = undefined;
              return secret;
            }
            try {
              const response = await fetch(onboardingUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ accountId }),
                signal: AbortSignal.any?.([signal, AbortSignal.timeout(15_000)]) ?? signal,
              });
              if (!response.ok) {
                throw new Error('Stripe session request failed');
              }
              const data = await response.json();
              if (data.accountId !== accountId || typeof data.clientSecret !== 'string' || !data.clientSecret) {
                throw new Error('Invalid Stripe session response');
              }
              return data.clientSecret;
            } catch (error) {
              fail('Could not refresh your Stripe session. Try again.');
              throw error;
            }
          },
          appearance: { overlays: 'dialog', variables: { colorPrimary: '#0070f3' } },
          locale: 'en',
        });
        const onboarding = connect.create('account-onboarding');
        onboarding.setOnLoaderStart(() => {
          if (signal.aborted) {
            return;
          }
          clearTimeout(loadTimeout);
          setLoading(false);
          pollTimeout ??= setTimeout(schedulePoll, 2500);
        });
        onboarding.setOnLoadError(() => fail(loadError));
        onboarding.setOnExit(() => {
          if (!signal.aborted) {
            lifetime.abort();
            onClose();
          }
        });
        container.appendChild(onboarding);
      } catch {
        fail(loadError);
      }
    });

    return () => {
      lifetime.abort();
      clearTimeout(loadTimeout);
      clearTimeout(pollTimeout);
      container.replaceChildren();
    };
  }, [accountId, clientSecret, onClose, onError, onStatus]);

  return (
    <div className="rounded-lg border p-4">
      {loading && <p role="status" className="text-sm text-muted-foreground">Loading Stripe onboarding form…</p>}
      <div ref={containerRef} />
    </div>
  );
}
