import { defineConfig } from 'next-intl';

import { AppConfig } from './src/utils/AppConfig';

export default defineConfig({
  defaultLocale: AppConfig.defaultLocale,
  locales: AppConfig.locales.map(locale => locale.id),
  localePrefix: AppConfig.localePrefix,
});

