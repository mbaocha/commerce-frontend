'use server';

import { manageInstallation } from '@/services/chatAdmission';
import { allowedSite, commerceOrigin } from '@/services/chatEmbed';

export async function configureChat(input: Parameters<typeof manageInstallation>[0]) {
  if (input?.action !== 'disable' && (typeof input?.origin !== 'string' || !allowedSite(input.origin))) {
    return null;
  }
  const site = await manageInstallation(input);
  return site && { ...site, service: commerceOrigin() };
}
