import { auth } from '@clerk/nextjs/server';

import { connection } from '@/libs/DB';
import { AllLocales, AppConfig } from '@/utils/AppConfig';

import { businessAccount, isCustomerAccount } from './customerBinding';

// ADR-011 D-P4: where a customer account landing on the business dashboard is sent instead, or null to
// render the dashboard. Routing only: every dashboard action and API keeps its own server-side check.
// No Clerk Backend call (auth() verifies the session locally). An account with an active organisation
// is never looked up. A marked customer that is also a business account (membership, operator record or
// legacy business) is never redirected. Any lookup error renders the dashboard as before (fail open).
export async function customerDashboardRedirect(locale: string): Promise<string | null> {
  const { userId, orgId } = await auth();
  if (!userId || orgId) {
    return null;
  }
  try {
    if (!await isCustomerAccount('clerk', userId) || await businessAccount(connection, userId)) {
      return null;
    }
  } catch {
    return null;
  }
  return AllLocales.includes(locale) && locale !== AppConfig.defaultLocale ? `/${locale}` : '/';
}
