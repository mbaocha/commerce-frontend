'use client';

import React, { useEffect, useState, useRef } from 'react';
import { getCurrencyFromCountry, getPlanPriceConfig, formatPrice } from '@/utils/currency';
import { type PlanId, getPlanConfig, getEnabledPlanIds } from '@/config/plans';

type Mode = 'onboarding' | 'settings';

interface PaymentMethodsFormProps {
  mode?: Mode;
  onSubmit?: (plan: string) => Promise<void> | void;
  onPlanChanged?: (plan: string) => void;
  onCanceled?: () => void;
}

// Use PlanId type from centralized config
type Plan = PlanId;

// Sub-component: PlanSelector (for onboarding - choose plan)
interface PlanSelectorProps {
  selectedPlan: Plan | '';
  onSelectPlan: (plan: Plan) => void;
  currency?: string;
}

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
    <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
      {(getEnabledPlanIds() as Plan[]).map(plan => (
        <div
          key={plan}
          onClick={() => onSelectPlan(plan)}
          className={`relative border-2 rounded-lg p-6 cursor-pointer transition-all ${
            selectedPlan === plan
              ? 'border-primary bg-primary/5 shadow-[0_0_0_3px_rgba(59,130,246,0.15)]'
              : plan === 'basic'
              ? 'border-border hover:border-primary/40 opacity-95'
              : 'border-border hover:border-primary/50'
          } ${plan === 'professional' ? 'md:scale-[1.03]' : ''}`}
        >
          <div className="text-center">
          {getPlanConfig(plan)?.recommended && (
            <span className="absolute -top-3 left-1/2 -translate-x-1/2 text-xs font-semibold bg-amber-100 text-amber-800 px-2 py-1 rounded-full border border-amber-200">Recommended</span>
          )}
            <h4 className="text-xl font-semibold text-foreground capitalize">{getPlanConfig(plan)?.name || plan}</h4>
            <p className="text-xs text-muted-foreground mt-1">{getPlanConfig(plan)?.tagline || ''}</p>
            <div className="mt-2">
              <span className="text-3xl font-bold text-foreground">{prices[plan]}</span>
              <span className="text-muted-foreground">/month</span>
            </div>
            <ul className="mt-4 space-y-2 text-sm text-muted-foreground text-left inline-block">
              {(getPlanConfig(plan)?.features || []).map((feature, idx) => (
                <li key={idx} className="flex items-center gap-2">
                  <svg className={`w-4 h-4 ${plan === 'basic' ? 'text-muted-foreground' : 'text-green-600'}`} fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                  </svg>
                  <span>{feature}</span>
                </li>
              ))}
            </ul>
            {plan === 'professional' && (
              <div className="mt-3 text-xs text-muted-foreground">
                <div>
                  <span className="line-through mr-1">~{smsSavings}/mo</span> SMS add-on included
                </div>
                <div>
                  <span className="line-through mr-1">~{autoSavings}/mo</span> Automations included
                </div>
              </div>
            )}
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
  );
}

// Sub-component: CurrentPlanCard (for settings - show current plan)
interface CurrentPlanCardProps {
  plan: Plan;
  currency?: string;
}

function CurrentPlanCard({ plan, currency = 'gbp' }: CurrentPlanCardProps) {
  const priceConfig = getPlanPriceConfig(plan, currency);
  return (
    <div className="bg-card border border-border rounded-lg p-6">
      <div className="flex items-center justify-between mb-4">
        <div>
          <h4 className="text-lg font-semibold text-foreground capitalize">Current Plan: {plan}</h4>
          <p className="text-muted-foreground mt-1">{priceConfig.displayPrice}/month</p>
        </div>
        <div className="text-right">
          <span className="inline-flex items-center px-3 py-1 rounded-full text-sm bg-green-100 text-green-800">Active</span>
        </div>
      </div>
      <ul className="space-y-2 text-sm text-muted-foreground">
        {(getPlanConfig(plan)?.features || []).map((feature, idx) => (
          <li key={idx} className="flex items-center">
            <svg className="w-4 h-4 mr-2 text-green-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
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
interface ChangePlanGridProps {
  currentPlan: Plan | '';
  selectedPlan: Plan | '';
  onSelectPlan: (plan: Plan) => void;
  currency?: string;
}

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
    <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
      {(getEnabledPlanIds() as Plan[]).map(plan => (
        <div
          key={plan}
          onClick={() => onSelectPlan(plan)}
          className={`relative border-2 rounded-lg p-6 cursor-pointer transition-all ${
            selectedPlan === plan
              ? 'border-primary bg-primary/5'
              : plan === currentPlan
              ? 'border-green-500 bg-green-50'
              : 'border-border hover:border-primary/50'
          }`}
        >
          <div className="text-center">
            <h5 className="text-xl font-semibold text-foreground capitalize mb-1">{plan}</h5>
            <div className="mb-2">
              <span className="text-3xl font-bold text-foreground">{prices[plan]}</span>
              <span className="text-muted-foreground">/month</span>
            </div>
            {plan === currentPlan && (
              <span className="inline-block mb-3 text-xs text-green-700 font-medium bg-green-100 px-2 py-1 rounded-full">Current</span>
            )}
            {selectedPlan === plan && plan !== currentPlan && (
              <span className="inline-block mb-3 text-xs text-blue-700 font-medium bg-blue-100 px-2 py-1 rounded-full">Selected</span>
            )}
            <ul className="mt-4 space-y-2 text-sm text-muted-foreground text-left">
              {(getPlanConfig(plan)?.features || []).map((feature, idx) => (
                <li key={idx}>• {feature}</li>
              ))}
            </ul>
            <div
              className={`mt-6 w-full py-2 px-4 rounded-md text-sm font-medium transition-colors ${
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
interface CancelSubscriptionCardProps {
  onCancel: () => void;
  isCanceling: boolean;
}

    function CancelSubscriptionCard({ onCancel, isCanceling }: CancelSubscriptionCardProps) {
  return (
    <div className="bg-card border border-border rounded-lg p-6">
      <h4 className="text-lg font-semibold text-foreground mb-2">Cancel Subscription</h4>
      <p className="text-muted-foreground mb-4">
        Cancel your subscription at any time. You'll retain access to premium features until the end of your billing period.
      </p>
          <div className="grid gap-3 mb-4">
            <label className="text-sm text-muted-foreground">Reason</label>
            <select id="cancel-reason" className="border rounded-md px-3 py-2 text-sm">
              <option value="">Select a reason</option>
              <option value="too_expensive">Too expensive</option>
              <option value="missing_features">Missing features</option>
              <option value="temporary_use">Temporary use</option>
              <option value="switching_provider">Switching provider</option>
              <option value="other">Other</option>
            </select>
            <label className="text-sm text-muted-foreground">Comment (optional)</label>
            <textarea id="cancel-comment" className="border rounded-md px-3 py-2 text-sm min-h-[80px]" placeholder="Tell us more..." />
          </div>
          <button
        onClick={onCancel}
        disabled={isCanceling}
        className="inline-flex items-center justify-center whitespace-nowrap rounded-md text-sm font-medium ring-offset-background transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50 bg-destructive text-destructive-foreground hover:bg-destructive/90 h-10 px-4 py-2"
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
          const age = Date.now() - parseInt(cachedTimestamp, 10);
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
              console.log('[PaymentMethodsForm] using cached data');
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
          import('@/app/actions/organization').then(m => m.loadOrganization())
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
    return () => { cancelled = true; };
  }, [mode]);

  const createCheckoutSession = async (plan: Plan) => {
    const userCurrency = getCurrencyFromCountry(userCountry);
    const config = getPlanPriceConfig(plan, userCurrency);
    
    if (!config.priceId) {
      throw new Error(`Price ID not configured for ${plan} plan in ${userCurrency.toUpperCase()} currency.`);
    }

    console.log(`Creating checkout for ${plan} plan using ${userCurrency.toUpperCase()} price: ${config.priceId}`);

    const response = await fetch('/api/stripe/create-checkout-session', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        plan: plan,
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
    if (!confirm('Are you sure you want to cancel your subscription? You will lose access to premium features at the end of your billing period.')) {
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
          <p className="text-muted-foreground mt-1">Select a plan that best fits your business needs.</p>
        </header>
      )}
      
      {mode === 'settings' && (
        <h3 className="text-lg font-semibold text-foreground mb-4">{title}</h3>
      )}
      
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
          <PlanSelector selectedPlan={selectedPlan} onSelectPlan={handleSelectPlan} currency={userCurrency} />
        </div>
      ) : (
        <div className="space-y-6">
          {/* Current Plan Display */}
          {currentPlan && (
            <CurrentPlanCard plan={currentPlan} currency={userCurrency} />
          )}

          {/* Change Plan */}
          <div className="bg-card border border-border rounded-lg p-6">
            <h4 className="text-lg font-semibold text-foreground mb-4">Change Plan</h4>
            <p className="text-muted-foreground mb-4">Select a different plan that better suits your needs.</p>
            <ChangePlanGrid 
              currentPlan={currentPlan} 
              selectedPlan={selectedPlan} 
              onSelectPlan={setSelectedPlan}
              currency={userCurrency}
            />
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
