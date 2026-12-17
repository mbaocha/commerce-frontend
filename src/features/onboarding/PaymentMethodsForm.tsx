'use client';

import React, { useEffect, useRef, useState } from 'react';

import { operatorDialog } from '@/components/ui/operatorDialog';
import { getEnabledPlanIds, getPlanConfig, type PlanId } from '@/config/plans';
import { formatPrice, getCurrencyFromCountry, getPlanPriceConfig } from '@/utils/currency';

type Mode = 'onboarding' | 'settings';

type PaymentMethodsFormProps = {
  mode?: Mode;
  onSubmit?: (plan: string) => Promise<void> | void;
  onPlanChanged?: (plan: string) => void;
  onCanceled?: () => void;
};

// Use PlanId type from centralized config
type Plan = PlanId;

// Sub-component: PlanSelector (for onboarding - choose plan)
type PlanSelectorProps = {
  selectedPlan: Plan | '';
  onSelectPlan: (plan: Plan) => void;
  currency?: string;
};

function PlanSelector({ selectedPlan, onSelectPlan, currency = 'gbp' }: PlanSelectorProps) {
  // Get currency-specific prices
  const basicPrice = getPlanPriceConfig('basic', currency);
  const professionalPrice = getPlanPriceConfig('professional', currency);
  const premiumPrice = getPlanPriceConfig('premium', currency);

  const prices = {
    basic: basicPrice.displayPrice,
    professional: professionalPrice.displayPrice,
    premium: premiumPrice.displayPrice,
  };

  // Convert hardcoded savings amounts to user's currency (rough estimate)
  const currencyRates: Record<string, number> = {
    gbp: 1.0,
    usd: 1.26,
    eur: 1.16,
    aud: 1.93,
    cad: 1.72,
    nzd: 2.10,
    sgd: 1.68,
  };
  const rate = currencyRates[currency.toLowerCase()] || 1.0;
  const smsSavings = formatPrice(Math.round(1000 * rate), currency); // ~£10 converted
  const autoSavings = formatPrice(Math.round(1500 * rate), currency); // ~£15 converted
  return (
    <div className="grid grid-cols-1 gap-6 md:grid-cols-3">
      {(getEnabledPlanIds() as Plan[]).map(plan => (
        <div
          key={plan}
          role="button"
          tabIndex={0}
          onKeyDown={(event) => {
            if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
              event.preventDefault();
              onSelectPlan(plan);
            }
          }}
          onClick={() => onSelectPlan(plan)}
          className={`relative cursor-pointer rounded-lg border-2 p-6 transition-all ${
            selectedPlan === plan
              ? 'border-primary bg-primary/5 shadow-[0_0_0_3px_rgba(59,130,246,0.15)]'
              : plan === 'basic'
                ? 'border-border opacity-95 hover:border-primary/40'
                : 'border-border hover:border-primary/50'
          } ${plan === 'professional' ? 'md:scale-[1.03]' : ''}`}
        >
          <div className="text-center">
            {getPlanConfig(plan)?.recommended && (
              <span className="absolute -top-3 left-1/2 -translate-x-1/2 rounded-full border border-amber-200 bg-amber-100 px-2 py-1 text-xs font-semibold text-amber-800">Recommended</span>
            )}
            <h4 className="text-xl font-semibold capitalize text-foreground">{getPlanConfig(plan)?.name || plan}</h4>
            <p className="mt-1 text-xs text-muted-foreground">{getPlanConfig(plan)?.tagline || ''}</p>
            <div className="mt-2">
              <span className="text-3xl font-bold text-foreground">{prices[plan]}</span>
              <span className="text-muted-foreground">/month</span>
            </div>
            <ul className="mt-4 inline-block space-y-2 text-left text-sm text-muted-foreground">
              {(getPlanConfig(plan)?.features || []).map(feature => (
                <li key={feature} className="flex items-center gap-2">
                  <svg className={`size-4 ${plan === 'basic' ? 'text-muted-foreground' : 'text-green-600'}`} fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                  </svg>
                  <span>{feature}</span>
                </li>
              ))}
            </ul>
            {plan === 'professional' && (
              <div className="mt-3 text-xs text-muted-foreground">
                <div>
                  <span className="mr-1 line-through">
                    ~
                    {smsSavings}
                    /mo
                  </span>
                  {' '}
                  SMS add-on included
                </div>
                <div>
                  <span className="mr-1 line-through">
                    ~
                    {autoSavings}
                    /mo
                  </span>
                  {' '}
                  Automations included
                </div>
              </div>
            )}
            <div
              className={`mt-6 w-full rounded-md px-4 py-2 text-sm font-medium transition-colors ${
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
  );
}

// Sub-component: CurrentPlanCard (for settings - show current plan)
type CurrentPlanCardProps = {
  plan: Plan;
  currency?: string;
};

function CurrentPlanCard({ plan, currency = 'gbp' }: CurrentPlanCardProps) {
  const priceConfig = getPlanPriceConfig(plan, currency);
  return (
    <div className="rounded-lg border border-border bg-card p-6">
      <div className="mb-4 flex items-center justify-between">
        <div>
          <h4 className="text-lg font-semibold capitalize text-foreground">
            Current Plan:
            {plan}
          </h4>
          <p className="mt-1 text-muted-foreground">
            {priceConfig.displayPrice}
            /month
          </p>
        </div>
        <div className="text-right">
          <span className="inline-flex items-center rounded-full bg-green-100 px-3 py-1 text-sm text-green-800">Active</span>
        </div>
      </div>
      <ul className="space-y-2 text-sm text-muted-foreground">
        {(getPlanConfig(plan)?.features || []).map(feature => (
          <li key={feature} className="flex items-center">
            <svg className="mr-2 size-4 text-green-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
            </svg>
            {feature}
          </li>
        ))}
      </ul>
    </div>
  );
}

// Sub-component: ChangePlanGrid (for settings - change plan)
type ChangePlanGridProps = {
  currentPlan: Plan | '';
  selectedPlan: Plan | '';
  onSelectPlan: (plan: Plan) => void;
  currency?: string;
};

function ChangePlanGrid({ currentPlan, selectedPlan, onSelectPlan, currency = 'gbp' }: ChangePlanGridProps) {
  // Get currency-specific prices
  const basicPrice = getPlanPriceConfig('basic', currency);
  const professionalPrice = getPlanPriceConfig('professional', currency);
  const premiumPrice = getPlanPriceConfig('premium', currency);

  const prices = {
    basic: basicPrice.displayPrice,
    professional: professionalPrice.displayPrice,
    premium: premiumPrice.displayPrice,
  };
  return (
    <div className="grid grid-cols-1 gap-6 md:grid-cols-3">
      {(getEnabledPlanIds() as Plan[]).map(plan => (
        <div
          key={plan}
          role="button"
          tabIndex={0}
          onKeyDown={(event) => {
            if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
              event.preventDefault();
              onSelectPlan(plan);
            }
          }}
          onClick={() => onSelectPlan(plan)}
          className={`relative cursor-pointer rounded-lg border-2 p-6 transition-all ${
            selectedPlan === plan
              ? 'border-primary bg-primary/5'
              : plan === currentPlan
                ? 'border-green-500 bg-green-50'
                : 'border-border hover:border-primary/50'
          }`}
        >
          <div className="text-center">
            <h5 className="mb-1 text-xl font-semibold capitalize text-foreground">{plan}</h5>
            <div className="mb-2">
              <span className="text-3xl font-bold text-foreground">{prices[plan]}</span>
              <span className="text-muted-foreground">/month</span>
            </div>
            {plan === currentPlan && (
              <span className="mb-3 inline-block rounded-full bg-green-100 px-2 py-1 text-xs font-medium text-green-700">Current</span>
            )}
            {selectedPlan === plan && plan !== currentPlan && (
              <span className="mb-3 inline-block rounded-full bg-blue-100 px-2 py-1 text-xs font-medium text-blue-700">Selected</span>
            )}
            <ul className="mt-4 space-y-2 text-left text-sm text-muted-foreground">
              {(getPlanConfig(plan)?.features || []).map(feature => (
                <li key={feature}>
                  •
                  {feature}
                </li>
              ))}
            </ul>
            <div
              className={`mt-6 w-full rounded-md px-4 py-2 text-sm font-medium transition-colors ${
                selectedPlan === plan
                  ? 'bg-primary text-primary-foreground'
                  : plan === currentPlan
                    ? 'bg-green-100 text-green-800'
                    : 'bg-muted text-muted-foreground'
              }`}
            >
              {selectedPlan === plan ? 'Selected' : plan === currentPlan ? 'Current Plan' : 'Select Plan'}
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}

// Sub-component: CancelSubscriptionCard (for settings - cancel subscription)
type CancelSubscriptionCardProps = {
  onCancel: () => void;
  isCanceling: boolean;
};

function CancelSubscriptionCard({ onCancel, isCanceling }: CancelSubscriptionCardProps) {
  return (
    <div className="rounded-lg border border-border bg-card p-6">
      <h4 className="mb-2 text-lg font-semibold text-foreground">Cancel Subscription</h4>
      <p className="mb-4 text-muted-foreground">
        Cancel your subscription at any time. You'll retain access to premium features until the end of your billing period.
      </p>
      <div className="mb-4 grid gap-3">
        <label className="text-sm text-muted-foreground">
          Reason
          <select id="cancel-reason" className="rounded-md border px-3 py-2 text-sm">
            <option value="">Select a reason</option>
            <option value="too_expensive">Too expensive</option>
            <option value="missing_features">Missing features</option>
            <option value="temporary_use">Temporary use</option>
            <option value="switching_provider">Switching provider</option>
            <option value="other">Other</option>
          </select>
        </label>
        <label className="text-sm text-muted-foreground">
          Comment (optional)
          <textarea id="cancel-comment" className="min-h-[80px] rounded-md border px-3 py-2 text-sm" placeholder="Tell us more..." />
        </label>
      </div>
      <button
        type="button"
        onClick={onCancel}
        disabled={isCanceling}
        className="inline-flex h-10 items-center justify-center whitespace-nowrap rounded-md bg-destructive px-4 py-2 text-sm font-medium text-destructive-foreground ring-offset-background transition-colors hover:bg-destructive/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50"
      >
        {isCanceling ? 'Canceling...' : 'Cancel Subscription'}
      </button>
    </div>
  );
}

export default function PaymentMethodsForm(props: PaymentMethodsFormProps) {
  const { mode = 'settings', onSubmit, onPlanChanged, onCanceled } = props;
  const [selectedPlan, setSelectedPlan] = useState<Plan | ''>(mode === 'onboarding' ? 'professional' : '');
  const [currentPlan, setCurrentPlan] = useState<Plan | ''>('');
  const [isLoading, setIsLoading] = useState(false);
  const [isCanceling, setIsCanceling] = useState(false);
  const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [userCountry, setUserCountry] = useState<string>('GB');
  const userCurrency = getCurrencyFromCountry(userCountry);

  // Track if we've loaded data to prevent duplicate loads
  const hasLoadedRef = useRef(false);
  const cacheKey = 'payment_methods_form_data';
  const cacheTimestampKey = 'payment_methods_form_timestamp';
  const cacheTTL = 30000; // 30 seconds

  useEffect(() => {
    let cancelled = false;
    async function loadCurrentPlan() {
      if (mode === 'onboarding') {
        // Load country for onboarding mode
        try {
          const { loadOrganization } = await import('@/app/actions/organization');
          const result = await loadOrganization();
          if (!cancelled && result?.success && result.data?.country) {
            setUserCountry(result.data.country);
          }
        } catch (error) {
          console.error('Error loading organization country:', error);
        }
        return;
      }

      // Settings mode: prevent duplicate loads
      if (hasLoadedRef.current) {
        return;
      }

      // Check cache first (only in settings mode)
      if (mode === 'settings' && typeof window !== 'undefined') {
        const cachedData = sessionStorage.getItem(cacheKey);
        const cachedTimestamp = sessionStorage.getItem(cacheTimestampKey);

        if (cachedData && cachedTimestamp) {
          const age = Date.now() - Number.parseInt(cachedTimestamp, 10);
          if (age < cacheTTL && !cancelled) {
            try {
              const parsed = JSON.parse(cachedData);
              if (parsed.currentPlan && getEnabledPlanIds().includes(parsed.currentPlan as PlanId)) {
                setCurrentPlan(parsed.currentPlan);
                setSelectedPlan(parsed.currentPlan);
              }
              if (parsed.userCountry) {
                setUserCountry(parsed.userCountry);
              }
              hasLoadedRef.current = true;

              return; // Skip API call
            } catch (e) {
              console.error('Error parsing cached payment data:', e);
            }
          }
        }
      }

      // Settings mode: load current plan and country
      try {
        const [paymentsResult, orgResult] = await Promise.all([
          import('@/app/actions/payments').then(m => m.loadPayments()),
          import('@/app/actions/organization').then(m => m.loadOrganization()),
        ]);

        if (!cancelled) {
          if (paymentsResult.success && paymentsResult.data) {
            const plan = paymentsResult.data.plan as Plan | undefined;
            if (plan && getEnabledPlanIds().includes(plan as PlanId)) {
              setCurrentPlan(plan);
              setSelectedPlan(plan);
            }
          }

          if (orgResult?.success && orgResult.data?.country) {
            setUserCountry(orgResult.data.country);
          }

          hasLoadedRef.current = true;

          // Cache the data
          if (mode === 'settings' && typeof window !== 'undefined') {
            try {
              sessionStorage.setItem(cacheKey, JSON.stringify({
                currentPlan: paymentsResult.success && paymentsResult.data ? paymentsResult.data.plan : null,
                userCountry: orgResult?.success && orgResult.data?.country ? orgResult.data.country : null,
              }));
              sessionStorage.setItem(cacheTimestampKey, Date.now().toString());
            } catch (e) {
              console.error('Error caching payment data:', e);
            }
          }
        }
      } catch (error) {
        if (!cancelled) {
          console.error('Error loading current plan or country:', error);
        }
      }
    }
    loadCurrentPlan();
    return () => {
      cancelled = true;
    };
  }, [mode]);

  const createCheckoutSession = async (plan: Plan) => {
    const userCurrency = getCurrencyFromCountry(userCountry);
    const config = getPlanPriceConfig(plan, userCurrency);

    if (!config.priceId) {
      throw new Error(`Price ID not configured for ${plan} plan in ${userCurrency.toUpperCase()} currency.`);
    }

    const response = await fetch('/api/stripe/create-checkout-session', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        plan,
        priceId: config.priceId,
      }),
    });

    if (!response.ok) {
      const errorData = await response.json();
      throw new Error(errorData.error || 'Failed to create checkout session');
    }

    const { url } = await response.json();
    return url;
  };

  const handlePlanChange = async () => {
    if (!selectedPlan || selectedPlan === currentPlan) {
      return;
    }

    setIsLoading(true);
    setMessage(null);

    try {
      if (onSubmit) {
        await onSubmit(selectedPlan);
      } else {
        const url = await createCheckoutSession(selectedPlan);
        if (url) {
          window.location.href = url;
        }
      }
      onPlanChanged?.(selectedPlan);
    } catch (error: any) {
      setMessage({ type: 'error', text: error.message || 'Failed to change plan' });
    } finally {
      setIsLoading(false);
    }
  };

  const handleCancelSubscription = async () => {
    if (!await operatorDialog('Cancel your subscription? Premium features end after this billing period.', 'Cancel subscription')) {
      return;
    }

    setIsCanceling(true);
    setMessage(null);

    try {
      const reason = (document.getElementById('cancel-reason') as HTMLSelectElement | null)?.value || '';
      const comment = (document.getElementById('cancel-comment') as HTMLTextAreaElement | null)?.value || '';
      const response = await fetch('/api/stripe/cancel-subscription', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ reason, comment }),
      });

      if (!response.ok) {
        const errorData = await response.json();
        throw new Error(errorData.error || 'Failed to cancel subscription');
      }

      setMessage({ type: 'success', text: 'Subscription canceled successfully. You will retain access until the end of your billing period.' });
      setCurrentPlan('');
      setSelectedPlan('');
      onCanceled?.();
    } catch (error: any) {
      setMessage({ type: 'error', text: error.message || 'Failed to cancel subscription' });
    } finally {
      setIsCanceling(false);
    }
  };

  const handleSelectPlan = (plan: Plan) => {
    setSelectedPlan(plan);
    onPlanChanged?.(plan);
  };

  // In onboarding, emit the default preselected plan so parent buttons enable
  useEffect(() => {
    if (mode === 'onboarding' && selectedPlan) {
      onPlanChanged?.(selectedPlan as Plan);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode]);

  const title = mode === 'onboarding' ? 'Step 4: Choose Your Plan' : 'Billing & Subscription';

  return (
    <div>
      {mode === 'onboarding' && (
        <header className="mb-6">
          <h1 className="text-xl font-semibold text-foreground">{title}</h1>
          <p className="mt-1 text-muted-foreground">Select a plan that best fits your business needs.</p>
        </header>
      )}

      {mode === 'settings' && (
        <h3 className="mb-4 text-lg font-semibold text-foreground">{title}</h3>
      )}

      {message && (
        <div className={`mb-4 rounded-md p-3 text-sm ${
          message.type === 'success'
            ? 'border border-green-200 bg-green-50 text-green-800'
            : 'border border-red-200 bg-red-50 text-red-800'
        }`}
        >
          {message.text}
        </div>
      )}

      {mode === 'onboarding'
        ? (
            <div className="space-y-4">
              <PlanSelector selectedPlan={selectedPlan} onSelectPlan={handleSelectPlan} currency={userCurrency} />
            </div>
          )
        : (
            <div className="space-y-6">
              {/* Current Plan Display */}
              {currentPlan && (
                <CurrentPlanCard plan={currentPlan} currency={userCurrency} />
              )}

              {/* Change Plan */}
              <div className="rounded-lg border border-border bg-card p-6">
                <h4 className="mb-4 text-lg font-semibold text-foreground">Change Plan</h4>
                <p className="mb-4 text-muted-foreground">Select a different plan that better suits your needs.</p>
                <ChangePlanGrid
                  currentPlan={currentPlan}
                  selectedPlan={selectedPlan}
                  onSelectPlan={setSelectedPlan}
                  currency={userCurrency}
                />
                {selectedPlan && selectedPlan !== currentPlan && (
                  <button
                    type="button"
                    onClick={handlePlanChange}
                    disabled={isLoading}
                    className="mt-4 inline-flex h-10 items-center justify-center whitespace-nowrap rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground ring-offset-background transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50"
                  >
                    {isLoading ? 'Processing...' : `Switch to ${selectedPlan.charAt(0).toUpperCase() + selectedPlan.slice(1)} Plan`}
                  </button>
                )}
              </div>

              {/* Cancel Subscription */}
              {currentPlan && (
                <CancelSubscriptionCard
                  onCancel={handleCancelSubscription}
                  isCanceling={isCanceling}
                />
              )}
            </div>
          )}
    </div>
  );
}
