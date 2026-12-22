'use client';

import { useAuth } from '@clerk/nextjs';
import { Fragment, type ReactNode } from 'react';

export function AccountKeyed({ children }: { children: ReactNode }) {
  const { isLoaded, userId, orgId } = useAuth();
  if (!isLoaded) {
    return null;
  }

  return <Fragment key={JSON.stringify([userId, orgId])}>{children}</Fragment>;
}
