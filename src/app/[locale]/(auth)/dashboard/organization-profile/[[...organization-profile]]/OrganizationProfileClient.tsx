'use client';

import { OrganizationProfile } from '@clerk/nextjs';
import { useEffect, useRef } from 'react';

interface OrganizationProfileClientProps {
  afterLeaveOrganizationUrl: string;
}

export function OrganizationProfileClient({
  afterLeaveOrganizationUrl,
}: OrganizationProfileClientProps) {
  const hasNavigatedRef = useRef(false);

  // Force navigation to Members page on mount and when hash changes
  useEffect(() => {
    const navigateToMembers = () => {
      if (typeof window !== 'undefined') {
        const currentHash = window.location.hash;
        // If no hash or hash is not members, navigate to members
        if (!currentHash || !currentHash.includes('members')) {
          window.location.hash = '#/organization-members';
          hasNavigatedRef.current = true;
        }
      }
    };

    // Navigate immediately
    navigateToMembers();

    // Also listen for hash changes to ensure we stay on members
    const handleHashChange = () => {
      const currentHash = window.location.hash;
      if (currentHash && !currentHash.includes('members') && !currentHash.includes('invitations')) {
        navigateToMembers();
      }
    };

    window.addEventListener('hashchange', handleHashChange);
    return () => window.removeEventListener('hashchange', handleHashChange);
  }, []);

  return (
    <OrganizationProfile
      routing="hash" // Use hash routing to prevent POST requests to the route (hash routing doesn't use path prop)
      afterLeaveOrganizationUrl={afterLeaveOrganizationUrl}
      appearance={{
        elements: {
          rootBox: 'w-full',
          cardBox: 'w-full flex',
          // Try multiple ways to hide the General tab button
          navbarButtonGeneral: {
            display: 'none',
          },
          navbarButton: {
            '&[data-variant="general"]': {
              display: 'none !important',
            },
            '&:first-child:not([href*="members"])': {
              display: 'none !important',
            },
          },
          // Hide General page content
          card: {
            '& > div:has([data-page="general"])': {
              display: 'none !important',
            },
          },
        },
      }}
    >
      {/* Only render the Members page - this should prevent General from appearing */}
      <OrganizationProfile.Page label="members" />
    </OrganizationProfile>
  );
}

