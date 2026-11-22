/**
 * Policy Engine
 * 
 * Modular policy system that resolves cancellation and refund rules
 * based on business type and context. Policies plug in cleanly without
 * changing core cancellation/refund logic.
 */

import type {
  CancellationPolicyResult,
  PolicyContext,
  PolicyPlugin,
  RefundContext,
  RefundPolicyResult,
} from '@/types/policy';

class PolicyEngine {
  private plugins: Map<string, PolicyPlugin> = new Map();
  private defaultPlugin: PolicyPlugin | null = null;

  /**
   * Register a policy plugin
   */
  registerPlugin(plugin: PolicyPlugin): void {
    if (plugin.businessCategory === 'default') {
      this.defaultPlugin = plugin;
    } else {
      this.plugins.set(plugin.businessCategory.toLowerCase(), plugin);
    }
  }

  /**
   * Get the appropriate plugin for a business category
   */
  private getPlugin(businessCategory?: string | null): PolicyPlugin {
    if (!businessCategory) {
      return this.defaultPlugin || this.getFallbackPlugin();
    }

    const category = businessCategory.toLowerCase();
    const plugin = this.plugins.get(category);
    
    if (plugin) {
      return plugin;
    }

    // Try partial matches (e.g., "beauty salon" matches "salon")
    for (const [key, value] of this.plugins.entries()) {
      if (category.includes(key) || key.includes(category)) {
        return value;
      }
    }

    return this.defaultPlugin || this.getFallbackPlugin();
  }

  /**
   * Initialize plugins (called automatically when plugins are imported)
   */
  initialize(): void {
    // This will be called when plugins are imported
    // See src/services/policy/plugins/index.ts
  }

  /**
   * Fallback plugin when no specific plugin is found
   */
  private getFallbackPlugin(): PolicyPlugin {
    return {
      businessCategory: 'default',
      evaluateCancellationPolicy: (context: PolicyContext): CancellationPolicyResult => {
        const hoursUntilStart = (context.scheduledStart.getTime() - context.cancelledAt.getTime()) / (1000 * 60 * 60);
        
        // Default: Free cancellation if more than 24 hours before start
        if (hoursUntilStart >= 24) {
          return {
            canCancel: true,
            refundType: 'free',
            refundPercentage: 100,
          };
        }
        
        // Partial refund if 12-24 hours before
        if (hoursUntilStart >= 12) {
          return {
            canCancel: true,
            refundType: 'partial',
            refundPercentage: 50,
          };
        }
        
        // No refund if less than 12 hours
        return {
          canCancel: true,
          refundType: 'none',
          refundPercentage: 0,
          message: 'Cancellation is allowed but no refund is available due to late cancellation.',
        };
      },
      evaluateRefundPolicy: (context: RefundContext): RefundPolicyResult => {
        const totalPaid = context.payments.reduce((sum, p) => sum + p.amount, 0);
        
        return {
          canRefund: true,
          refundableAmount: Math.min(context.requestedRefundAmount, totalPaid),
          refundPercentage: 100,
        };
      },
    };
  }

  /**
   * Evaluate cancellation policy for a booking
   */
  evaluateCancellationPolicy(context: PolicyContext): CancellationPolicyResult {
    const plugin = this.getPlugin(context.businessCategory);
    return plugin.evaluateCancellationPolicy(context);
  }

  /**
   * Evaluate refund policy for a booking
   */
  evaluateRefundPolicy(context: RefundContext): RefundPolicyResult {
    const plugin = this.getPlugin(context.businessCategory);
    return plugin.evaluateRefundPolicy(context);
  }
}

// Singleton instance
export const policyEngine = new PolicyEngine();

