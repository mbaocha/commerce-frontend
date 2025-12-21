'use server';

// TODO: cancellationRulesSchema has been migrated to availability_settings
// Cancellation rules are now stored in availability_settings.config.cancellation_rules
// import { eq } from 'drizzle-orm';
// import { db } from '@/libs/DB';
// import { cancellationRulesSchema, organizationsSchema } from '@/models/Schema';

export async function saveCancellationRules(_rules: {
  policy: string;
  timeLimit: number;
  refundPercentage: number;
  reschedulingPolicy: string;
  reschedulingTimeLimit: number;
}) {
  // TODO: cancellationRulesSchema has been migrated to availability_settings
  // Cancellation rules are now stored in availability_settings.config.cancellation_rules
  // This function is deprecated and should use availability_settings instead
  throw new Error('This function is deprecated. Use availability_settings instead.');
}

export async function getCancellationRules() {
  // TODO: cancellationRulesSchema has been migrated to availability_settings
  // Cancellation rules are now stored in availability_settings.config.cancellation_rules
  // This function is deprecated and should use availability_settings instead
  // Return default values for backward compatibility
  return {
    success: true,
    data: {
      policy: 'free',
      timeLimit: 24,
      refundPercentage: 50,
      reschedulingPolicy: 'allowed',
      reschedulingTimeLimit: 4,
    },
  };
}
