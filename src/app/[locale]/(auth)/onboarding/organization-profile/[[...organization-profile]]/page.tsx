import { getTranslations } from 'next-intl/server';
import OrganizationProfilePage from '@/app/[locale]/(auth)/dashboard/organization-profile/[[...organization-profile]]/page';

export async function generateMetadata(props: { params: Promise<{ locale: string }> }) {
  const params = await props.params;
  const t = await getTranslations({
    locale: params.locale,
    namespace: 'OrganizationProfile',
  });

  return {
    title: t('title_bar'),
    description: t('title_bar_description'),
  };
}

export default OrganizationProfilePage;
