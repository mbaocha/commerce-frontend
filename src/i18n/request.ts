import { getRequestConfig } from 'next-intl/server';
import { notFound } from 'next/navigation';

import { AllLocales } from '@/utils/AppConfig';

export default getRequestConfig(async ({ locale }) => {
  // Validate locale
  if (!AllLocales.includes(locale)) {
    notFound();
  }

  // Dynamically import messages for the locale
  return {
    messages: (await import(`../../messages/${locale}.json`)).default,
  };
});

