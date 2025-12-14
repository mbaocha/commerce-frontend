import { getTranslations } from 'next-intl/server';

import UserProfilePage from '@/app/[locale]/(auth)/dashboard/user-profile/[[...user-profile]]/page';

export async function generateMetadata(props: { params: Promise<{ locale: string }> }) {
  const params = await props.params;
  const t = await getTranslations({
    locale: params.locale,
    namespace: 'UserProfile',
  });

  return {
    title: t('title_bar'),
    description: t('title_bar_description'),
  };
}

export default UserProfilePage;
