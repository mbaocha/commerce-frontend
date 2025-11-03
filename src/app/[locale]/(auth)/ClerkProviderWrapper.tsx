'use client';

import { type LocalizationResource } from '@clerk/localizations';
import dynamic from 'next/dynamic';
import { useEffect, useState } from 'react';

interface ClerkProviderWrapperProps {
  localization: LocalizationResource;
  signInUrl: string;
  signUpUrl: string;
  signInFallbackRedirectUrl: string;
  signUpFallbackRedirectUrl: string;
  afterSignOutUrl: string;
  children: React.ReactNode;
}

// Dynamically import ClerkProvider with SSR disabled to avoid "document is not defined" error
// This will return null during SSR and load the component only on the client
const ClerkProvider = dynamic(
  async () => {
    const mod = await import('@clerk/nextjs');
    return { default: mod.ClerkProvider };
  },
  {
    ssr: false,
    loading: () => null,
  },
);

export function ClerkProviderWrapper({
  localization,
  signInUrl,
  signUpUrl,
  signInFallbackRedirectUrl,
  signUpFallbackRedirectUrl,
  afterSignOutUrl,
  children,
}: ClerkProviderWrapperProps) {
  const [isMounted, setIsMounted] = useState(false);

  useEffect(() => {
    setIsMounted(true);
  }, []);

  // During SSR or before mount, render children without ClerkProvider
  // The dynamic import with ssr: false ensures ClerkProvider won't be evaluated during SSR
  if (!isMounted || typeof window === 'undefined') {
    return <>{children}</>;
  }

  return (
    <ClerkProvider
      localization={localization}
      signInUrl={signInUrl}
      signUpUrl={signUpUrl}
      signInFallbackRedirectUrl={signInFallbackRedirectUrl}
      signUpFallbackRedirectUrl={signUpFallbackRedirectUrl}
      afterSignOutUrl={afterSignOutUrl}
    >
      {children}
    </ClerkProvider>
  );
}

