import { getI18nPath } from '@/utils/Helpers';

import { SettingsRedirect } from './SettingsRedirect';

export default async function BusinessDashboardSettingsPage({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string }>;
  searchParams: Promise<{ tab?: string | string[] }>;
}) {
  const [{ locale }, { tab }] = await Promise.all([params, searchParams]);
  const query = new URLSearchParams({ section: 'settings' });
  if (typeof tab === 'string') {
    query.set('tab', tab);
  }

  return <SettingsRedirect href={`${getI18nPath('/business-dashboard/v2', locale)}?${query}`} />;
}
