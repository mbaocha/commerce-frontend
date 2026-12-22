import { redirect } from 'next/navigation';
import type { ReactNode } from 'react';

import { customerDashboardRedirect } from '@/services/customerDashboardRoute';

import { AccountKeyed } from './AccountKeyed';

// ADR-011 D-P4: customer accounts are sent to the public landing page; everyone else is unchanged.
export default async function BusinessDashboardLayout(props: { children: ReactNode; params: Promise<{ locale: string }> }) {
  const target = await customerDashboardRedirect((await props.params).locale);
  if (target) {
    redirect(target);
  }

  return <AccountKeyed>{props.children}</AccountKeyed>;
}
