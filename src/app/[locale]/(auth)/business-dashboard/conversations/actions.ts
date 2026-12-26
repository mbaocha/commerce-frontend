'use server';

import { listInstallations, manageInstallation } from '@/services/chatAdmission';
import { allowedSite, commerceOrigin } from '@/services/chatEmbed';
import { assistanceEnabled, type CapabilityEdit, type CategoryEdit, type Change, editCategory, emailPreference, listCategories, operatorDirectory, setCapabilities, setOperator, staffInbox, staffWork } from '@/services/chatOperators';

export async function configureChat(input: Parameters<typeof manageInstallation>[0]) {
  if (input?.action !== 'disable' && (typeof input?.origin !== 'string' || !allowedSite(input.origin))) {
    return null;
  }
  const site = await manageInstallation(input);
  return site && { ...site, service: commerceOrigin() };
}

export async function loadWebsiteChat() {
  const sites = await listInstallations();
  return sites && { service: commerceOrigin(), sites: sites.map(site => ({ ...site, available: allowedSite(site.origin) })) };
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

export async function loadAssistance() {
  return assistanceEnabled();
}

export async function loadCategories() {
  return listCategories();
}
export async function saveCategory(input: CategoryEdit) {
  return editCategory(input);
}

export async function saveCapabilities(input: CapabilityEdit) {
  return setCapabilities(input);
}

export async function chatAlerts(input: Parameters<typeof emailPreference>[0]) {
  return emailPreference(input);
}

export async function handleEnquiry(input: Parameters<typeof staffWork>[0]) {
  return staffWork(input);
}
