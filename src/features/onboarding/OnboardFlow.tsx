'use client';

import { useSearchParams } from 'next/navigation';
import { useEffect, useState } from 'react';

export default function OnboardFlow() {
  const [isLoading, setIsLoading] = useState(true);
  const [paymentVerified, setPaymentVerified] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const searchParams = useSearchParams();
  const sessionId = searchParams.get('session_id');

  useEffect(() => {
    const verifyPayment = async () => {
      try {
        const response = await fetch(`/api/stripe/verify-session?session_id=${sessionId}`, { method: 'GET' });
        if (!response.ok) {
          throw new Error('Payment verification failed');
        }
        const data = await response.json();
        if (data.verified) {
          setPaymentVerified(true);
        } else {
          setError('Payment verification failed');
        }
      } catch (error) {
        console.error('Payment verification error:', error);
        setError('Failed to verify payment. Please try again.');
      } finally {
        setIsLoading(false);
      }
    };

    if (sessionId) {
      verifyPayment();
    } else {
      setError('No session ID provided');
      setIsLoading(false);
    }
  }, [sessionId]);

  const handleStripeConnect = async () => {
    try {
      setIsLoading(true);
      const response = await fetch('/api/stripe/connect', { method: 'POST', headers: { 'Content-Type': 'application/json' } });
      if (!response.ok) {
        throw new Error('Failed to start Stripe Connect onboarding');
      }
      const data = await response.json();
      if (data.onboardingUrl) {
        window.location.href = data.onboardingUrl;
      } else {
        throw new Error('No onboarding URL received');
      }
    } catch (error) {
      console.error('Stripe Connect error:', error);
      setError('Failed to start account setup. Please try again.');
    } finally {
      setIsLoading(false);
    }
  };

  if (isLoading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background">
        <div className="text-center">
          <div className="mx-auto mb-4 size-8 animate-spin rounded-full border-4 border-primary border-t-transparent"></div>
          <p className="text-muted-foreground">Verifying payment...</p>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background">
        <div className="mx-auto max-w-md text-center">
          <div className="mx-auto mb-4 flex size-16 items-center justify-center rounded-full bg-red-100">
            <svg className="size-8 text-red-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </div>
          <h1 className="mb-2 text-2xl font-bold text-foreground">Payment Verification Failed</h1>
          <p className="mb-6 text-muted-foreground">{error}</p>
          <button type="button" onClick={() => (window.location.href = '/dashboard')} className="rounded-md bg-primary px-6 py-3 text-primary-foreground transition-colors hover:bg-primary/90">Return to Dashboard</button>
        </div>
      </div>
    );
  }

  if (!paymentVerified) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background">
        <div className="mx-auto max-w-md text-center">
          <div className="mx-auto mb-4 flex size-16 items-center justify-center rounded-full bg-yellow-100">
            <svg className="size-8 text-yellow-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-2.5L13.732 4c-.77-.833-1.732-.833-2.5 0L4.268 19.5c-.77.833.192 2.5 1.732 2.5z" />
            </svg>
          </div>
          <h1 className="mb-2 text-2xl font-bold text-foreground">Payment Not Verified</h1>
          <p className="mb-6 text-muted-foreground">We couldn't verify your payment. Please contact support if this issue persists.</p>
          <button type="button" onClick={() => (window.location.href = '/dashboard')} className="rounded-md bg-primary px-6 py-3 text-primary-foreground transition-colors hover:bg-primary/90">Return to Dashboard</button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-background">
      <div className="mx-auto max-w-md text-center">
        <div className="mb-6">
          <div className="mb-4 inline-flex size-16 items-center justify-center rounded-full bg-green-100">
            <svg className="size-8 text-green-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
            </svg>
          </div>
          <h1 className="mb-2 text-2xl font-bold text-foreground">Payment Successful 🎉</h1>
          <p className="text-muted-foreground">Your subscription has been activated. Now let's complete your account setup to start accepting payments.</p>
        </div>
        <div className="mb-6 rounded-lg bg-muted/50 p-4">
          <h3 className="mb-2 font-semibold text-foreground">Next Steps:</h3>
          <ul className="space-y-1 text-sm text-muted-foreground">
            <li>• Complete Stripe Connect onboarding</li>
            <li>• Verify your business information</li>
            <li>• Set up your payout schedule</li>
            <li>• Start accepting payments from customers</li>
          </ul>
        </div>
        <button type="button" onClick={handleStripeConnect} disabled={isLoading} className="w-full rounded-md bg-primary px-6 py-3 text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50">
          {isLoading
            ? (
                <div className="flex items-center justify-center space-x-2">
                  <div className="size-4 animate-spin rounded-full border-2 border-primary-foreground border-t-transparent"></div>
                  <span>Starting Setup...</span>
                </div>
              )
            : (
                'Finish Account Setup'
              )}
        </button>
      </div>
    </div>
  );
}
