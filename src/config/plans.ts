/**
 * Central Subscription Plan Configuration
 * 
 * To enable/disable a plan, set the `enabled` property to true/false.
 * Plans are used throughout the application for subscription management.
 */

export type PlanId = 'basic' | 'professional' | 'premium';

export interface PlanConfig {
  id: PlanId;
  name: string;
  tagline: string;
  features: string[];
  enabled: boolean;
  recommended?: boolean; // For highlighting "Recommended" badge in UI
}

export const PLANS: PlanConfig[] = [
  {
    id: 'basic',
    name: 'Basic',
    tagline: 'Getting started',
    features: [
      'Up to 50 bookings/month',
      'Basic support',
      'Standard features',
      'Email notifications'
    ],
    enabled: true,
  },
  {
    id: 'professional',
    name: 'Professional',
    tagline: 'Best for growing businesses',
    features: [
      'Up to 200 bookings/month',
      'Priority support',
      'Advanced features',
      'SMS + Email notifications',
      'No platform fee',
      'Automations & integrations'
    ],
    enabled: true,
    recommended: true, // Shows "Recommended" badge
  },
  {
    id: 'premium',
    name: 'Premium',
    tagline: 'Scale without limits',
    features: [
      'Unlimited bookings',
      'White-label solution',
      'Custom features',
      'Dedicated support'
    ],
    enabled: true,
  },
];

// Export only enabled plans
export const ENABLED_PLANS = PLANS.filter(p => p.enabled);

// Helper to get plan config by ID
export const getPlanConfig = (planId: PlanId | string): PlanConfig | undefined => {
  return ENABLED_PLANS.find(p => p.id === planId);
};

// Helper to check if plan is valid
export const isValidPlan = (plan: string): plan is PlanId => {
  return ENABLED_PLANS.some(p => p.id === plan);
};

// Get all enabled plan IDs
export const getEnabledPlanIds = (): PlanId[] => {
  return ENABLED_PLANS.map(p => p.id);
};

