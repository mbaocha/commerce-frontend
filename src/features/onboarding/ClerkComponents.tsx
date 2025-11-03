'use client';

import dynamic from 'next/dynamic';

// Dynamically import Clerk components with SSR disabled
// They will only render on client after ClerkProvider is mounted
export const OrganizationSwitcher = dynamic(
  async () => {
    const mod = await import('@clerk/nextjs');
    return mod.OrganizationSwitcher;
  },
  {
    ssr: false,
  },
);

export const UserButton = dynamic(
  async () => {
    const mod = await import('@clerk/nextjs');
    return mod.UserButton;
  },
  {
    ssr: false,
  },
);

