'use client';

import { useTranslations } from 'next-intl';
import dynamic from 'next/dynamic';
import { useParams, usePathname, useRouter } from 'next/navigation';
import { useEffect } from 'react';

import { TitleBar } from '@/features/onboarding/TitleBar';
import { getI18nPath } from '@/utils/Helpers';

import { OrganizationProfileClient } from './OrganizationProfileClient';

// Dynamically import OrganizationProfileClient with SSR disabled to avoid "document is not defined" error
const DynamicOrganizationProfile = dynamic(
  () => Promise.resolve(OrganizationProfileClient),
  {
    ssr: false,
  },
);

const OrganizationProfilePage = () => {
  const params = useParams();
  const pathname = usePathname();
  const router = useRouter();
  const t = useTranslations('OrganizationProfile');
  const locale = params.locale as string;

  // Redirect from base route to members route
  useEffect(() => {
    const basePath = getI18nPath('/dashboard/organization-profile', locale);
    if (pathname === basePath || pathname === `${basePath}/`) {
      router.replace(`${basePath}/organization-members`);
    }
  }, [pathname, locale, router]);

  return (
    <>
      <TitleBar
        title={t('title_bar')}
        description={t('title_bar_description')}
      />

      <DynamicOrganizationProfile
        path={getI18nPath(
          '/dashboard/organization-profile',
          locale,
        )}
        afterLeaveOrganizationUrl="/onboarding/organization-selection"
      />
    </>
  );
};

export default OrganizationProfilePage;
