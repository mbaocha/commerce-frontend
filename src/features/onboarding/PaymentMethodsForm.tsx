'use client';

import React, { useEffect, useState } from 'react';

type Mode = 'onboarding' | 'settings';

interface PaymentMethodsFormProps {
  mode?: Mode;
}

type Plan = 'basic' | 'professional' | 'premium';

const planConfig = {
  basic: {
    price: '£19',
    features: [
      'Up to 50 bookings/month',
      'Basic support',
      'Standard features',
      'Email notifications'
    ]
  },
  professional: {
    price: '£49',
    features: [
      'Up to 200 bookings/month',
      'Priority support',
      'Advanced features',
      'SMS + Email notifications'
    ]
  },
  premium: {
    price: '£99',
    features: [
      'Unlimited bookings',
      'White-label solution',
      'Custom features',
      'Dedicated support'
    ]
  }
};

export default function PaymentMethodsForm(props: PaymentMethodsFormProps) {
  const { mode = 'settings' } = props;
  const [selectedPlan, setSelectedPlan] = useState<Plan | ''>('');
  const [currentPlan, setCurrentPlan] = useState<Plan | ''>('');
  const [isLoading, setIsLoading] = useState(false);
  const [isCanceling, setIsCanceling] = useState(false);
  const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  useEffect(() => {
    async function loadCurrentPlan() {
      try {
        const { loadPayments } = await import('@/app/actions/payments');
        const result = await loadPayments();
        if (result.success && result.data) {
          const plan = result.data.plan as Plan;
          setCurrentPlan(plan);
          setSelectedPlan(plan);
        }
      } catch (error) {
        console.error('Error loading current plan:', error);
      }
    }
    loadCurrentPlan();
  }, []);

  const handlePlanChange = async () => {
    if (!selectedPlan || selectedPlan === currentPlan) {
      return;
    }

    setIsLoading(true);
    setMessage(null);

    try {
      const planConfigs: Record<string, { priceId?: string; amount?: string }> = {
        basic: {
          priceId: process.env.NEXT_PUBLIC_STRIPE_BASIC_MONTHLY_PRICE_ID,
          amount: process.env.NEXT_PUBLIC_STRIPE_BASIC_MONTHLY_PRICE_AMOUNT
        },
        professional: {
          priceId: process.env.NEXT_PUBLIC_STRIPE_PROFESSIONAL_MONTHLY_PRICE_ID,
          amount: process.env.NEXT_PUBLIC_STRIPE_PROFESSIONAL_MONTHLY_PRICE_AMOUNT
        },
        premium: {
          priceId: process.env.NEXT_PUBLIC_STRIPE_PREMIUM_MONTHLY_PRICE_ID,
          amount: process.env.NEXT_PUBLIC_STRIPE_PREMIUM_MONTHLY_PRICE_AMOUNT
        }
      };

      const planConfig = planConfigs[selectedPlan];
      if (!planConfig?.priceId) {
        throw new Error(`Price ID not configured for ${selectedPlan} plan.`);
      }

      const response = await fetch('/api/stripe/create-checkout-session', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          plan: selectedPlan,
          priceId: planConfig.priceId,
        }),
      });

      if (!response.ok) {
        const errorData = await response.json();
        throw new Error(errorData.error || 'Failed to create checkout session');
      }

      const { url } = await response.json();
      if (url) {
        window.location.href = url;
      }
    } catch (error: any) {
      setMessage({ type: 'error', text: error.message || 'Failed to change plan' });
    } finally {
      setIsLoading(false);
    }
  };

  const handleCancelSubscription = async () => {
    if (!confirm('Are you sure you want to cancel your subscription? You will lose access to premium features at the end of your billing period.')) {
      return;
    }

    setIsCanceling(true);
    setMessage(null);

    try {
      const response = await fetch('/api/stripe/cancel-subscription', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
      });

      if (!response.ok) {
        const errorData = await response.json();
        throw new Error(errorData.error || 'Failed to cancel subscription');
      }

      setMessage({ type: 'success', text: 'Subscription canceled successfully. You will retain access until the end of your billing period.' });
      setCurrentPlan('');
      setSelectedPlan('');
    } catch (error: any) {
      setMessage({ type: 'error', text: error.message || 'Failed to cancel subscription' });
    } finally {
      setIsCanceling(false);
    }
  };

  const title = mode === 'onboarding' ? 'Payment Methods' : 'Billing & Subscription';

  return (
    <div>
      <h3 className="text-lg font-semibold text-foreground mb-4">{title}</h3>
      
      {message && (
        <div className={`mb-4 p-3 rounded-md text-sm ${
          message.type === 'success' 
            ? 'bg-green-50 text-green-800 border border-green-200' 
            : 'bg-red-50 text-red-800 border border-red-200'
        }`}>
          {message.text}
        </div>
      )}

      {mode === 'onboarding' ? (
        <div className="space-y-4">
          <p className="text-muted-foreground">Select a plan that best fits your business needs.</p>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
            {(['basic', 'professional', 'premium'] as Plan[]).map(plan => (
              <div
                key={plan}
                onClick={() => setSelectedPlan(plan)}
                className={`relative border-2 rounded-lg p-6 cursor-pointer transition-all ${
                  selectedPlan === plan
                    ? 'border-primary bg-primary/5'
                    : 'border-border hover:border-primary/50'
                }`}
              >
                <div className="text-center">
                  <h4 className="text-xl font-semibold text-foreground capitalize">{plan}</h4>
                  <div className="mt-2">
                    <span className="text-3xl font-bold text-foreground">{planConfig[plan].price}</span>
                    <span className="text-muted-foreground">/month</span>
                  </div>
                  <ul className="mt-4 space-y-2 text-sm text-muted-foreground">
                    {planConfig[plan].features.map((feature, idx) => (
                      <li key={idx}>• {feature}</li>
                    ))}
                  </ul>
                  <div
                    className={`mt-6 w-full py-2 px-4 rounded-md text-sm font-medium transition-colors ${
                      selectedPlan === plan
                        ? 'bg-primary text-primary-foreground'
                        : 'bg-muted text-muted-foreground'
                    }`}
                  >
                    {selectedPlan === plan ? 'Selected' : 'Select Plan'}
                  </div>
                </div>
              </div>
            ))}
          </div>
          <button
            onClick={handlePlanChange}
            disabled={isLoading || !selectedPlan}
            className="inline-flex items-center justify-center whitespace-nowrap rounded-md text-sm font-medium ring-offset-background transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50 bg-primary text-primary-foreground hover:bg-primary/90 h-10 px-4 py-2"
          >
            {isLoading ? 'Processing...' : 'Select Plan & Continue'}
          </button>
        </div>
      ) : (
        <div className="space-y-6">
          {/* Current Plan Display */}
          {currentPlan && (
            <div className="bg-card border border-border rounded-lg p-6">
              <div className="flex items-center justify-between mb-4">
                <div>
                  <h4 className="text-lg font-semibold text-foreground capitalize">Current Plan: {currentPlan}</h4>
                  <p className="text-muted-foreground mt-1">{planConfig[currentPlan as Plan].price}/month</p>
                </div>
                <div className="text-right">
                  <span className="inline-flex items-center px-3 py-1 rounded-full text-sm bg-green-100 text-green-800">Active</span>
                </div>
              </div>
              <ul className="space-y-2 text-sm text-muted-foreground">
                {planConfig[currentPlan as Plan].features.map((feature, idx) => (
                  <li key={idx} className="flex items-center">
                    <svg className="w-4 h-4 mr-2 text-green-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                    </svg>
                    {feature}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* Change Plan */}
          <div className="bg-card border border-border rounded-lg p-6">
            <h4 className="text-lg font-semibold text-foreground mb-4">Change Plan</h4>
            <p className="text-muted-foreground mb-4">Select a different plan that better suits your needs.</p>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              {(['basic', 'professional', 'premium'] as Plan[]).map(plan => (
                <div
                  key={plan}
                  onClick={() => setSelectedPlan(plan)}
                  className={`relative border-2 rounded-lg p-4 cursor-pointer transition-all ${
                    selectedPlan === plan
                      ? 'border-primary bg-primary/5'
                      : plan === currentPlan
                      ? 'border-green-500 bg-green-50'
                      : 'border-border hover:border-primary/50'
                  }`}
                >
                  <div className="text-center">
                    <h5 className="font-semibold text-foreground capitalize mb-1">{plan}</h5>
                    <div className="mb-2">
                      <span className="text-2xl font-bold text-foreground">{planConfig[plan].price}</span>
                      <span className="text-muted-foreground">/month</span>
                    </div>
                    {plan === currentPlan && (
                      <span className="text-xs text-green-700 font-medium">Current</span>
                    )}
                  </div>
                </div>
              ))}
            </div>
            {selectedPlan && selectedPlan !== currentPlan && (
              <button
                onClick={handlePlanChange}
                disabled={isLoading}
                className="mt-4 inline-flex items-center justify-center whitespace-nowrap rounded-md text-sm font-medium ring-offset-background transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50 bg-primary text-primary-foreground hover:bg-primary/90 h-10 px-4 py-2"
              >
                {isLoading ? 'Processing...' : `Switch to ${selectedPlan.charAt(0).toUpperCase() + selectedPlan.slice(1)} Plan`}
              </button>
            )}
          </div>

          {/* Cancel Subscription */}
          {currentPlan && (
            <div className="bg-card border border-border rounded-lg p-6">
              <h4 className="text-lg font-semibold text-foreground mb-2">Cancel Subscription</h4>
              <p className="text-muted-foreground mb-4">
                Cancel your subscription at any time. You'll retain access to premium features until the end of your billing period.
              </p>
              <button
                onClick={handleCancelSubscription}
                disabled={isCanceling}
                className="inline-flex items-center justify-center whitespace-nowrap rounded-md text-sm font-medium ring-offset-background transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50 bg-destructive text-destructive-foreground hover:bg-destructive/90 h-10 px-4 py-2"
              >
                {isCanceling ? 'Canceling...' : 'Cancel Subscription'}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

