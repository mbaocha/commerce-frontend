'use client';

import { OrganizationProfile } from '@clerk/nextjs';

interface OrganizationProfileClientProps {
  path: string;
  afterLeaveOrganizationUrl: string;
}

export function OrganizationProfileClient({
  path,
  afterLeaveOrganizationUrl,
}: OrganizationProfileClientProps) {
  return (
    <OrganizationProfile
      routing="path"
      path={path}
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
        },
      }}
    >
      {/* Only render the Members page - this should prevent General from appearing */}
      <OrganizationProfile.Page label="members" />
    </OrganizationProfile>
  );
}

