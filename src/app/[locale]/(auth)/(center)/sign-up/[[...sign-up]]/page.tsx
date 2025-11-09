import { SignUp } from '@clerk/nextjs';
import { getTranslations } from 'next-intl/server';

import { AllLocales, AppConfig } from '@/utils/AppConfig';
import { getI18nPath } from '@/utils/Helpers';

export async function generateMetadata(props: { params: Promise<{ locale: string }> }) {
  const params = await props.params;
  const locale = AllLocales.includes(params.locale) ? params.locale : AppConfig.defaultLocale;
  const t = await getTranslations({
    locale,
    namespace: 'SignUp',
  });

  return {
    title: t('meta_title'),
    description: t('meta_description'),
  };
}

const SignUpPage = async (props: { params: Promise<{ locale: string }> }) => {
  const params = await props.params;
  const locale = AllLocales.includes(params.locale) ? params.locale : AppConfig.defaultLocale;
  return <SignUp path={getI18nPath('/sign-up', locale)} />;
};

export default SignUpPage;
