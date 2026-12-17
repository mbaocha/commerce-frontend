'use client';

import { useAuth } from '@clerk/nextjs';
import { Fragment, type ReactNode } from 'react';

export default function BusinessDashboardLayout({ children }: { children: ReactNode }) {
  const { isLoaded, userId, orgId } = useAuth();
  if (!isLoaded) {
    return null;
  }

  return <Fragment key={JSON.stringify([userId, orgId])}>{children}</Fragment>;
}
