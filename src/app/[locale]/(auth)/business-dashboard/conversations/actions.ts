'use server';

import { manageInstallation } from '@/services/chatAdmission';
import { allowedSite, commerceOrigin } from '@/services/chatEmbed';
import { type Change, operatorDirectory, setOperator, staffInbox } from '@/services/chatOperators';

export async function configureChat(input: Parameters<typeof manageInstallation>[0]) {
  if (input?.action !== 'disable' && (typeof input?.origin !== 'string' || !allowedSite(input.origin))) {
    return null;
  }
  const site = await manageInstallation(input);
  return site && { ...site, service: commerceOrigin() };
}

export async function loadStaff() {
  return operatorDirectory();
}
export async function saveStaff(change: Change) {
  return setOperator(change);
}

export async function browseInbox(input: Parameters<typeof staffInbox>[0]) {
  return staffInbox(input);
}
