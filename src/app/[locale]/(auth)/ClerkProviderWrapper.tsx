'use client';

import type { enUS } from '@clerk/localizations';
import { ClerkProvider } from '@clerk/nextjs';

type ClerkProviderWrapperProps = {
  localization: typeof enUS;
  signInUrl: string;
  signUpUrl: string;
  signInFallbackRedirectUrl: string;
  signUpFallbackRedirectUrl: string;
  afterSignOutUrl: string;
  children: React.ReactNode;
};

export function ClerkProviderWrapper({
  localization,
  signInUrl,
  signUpUrl,
  signInFallbackRedirectUrl,
  signUpFallbackRedirectUrl,
  afterSignOutUrl,
  children,
}: ClerkProviderWrapperProps) {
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
