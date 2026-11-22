import { getBusinessTypeForCategory } from '@/config/globalConfig';

type OrgLike = {
  businessCategoryId?: string | null;
};

export function getBusinessTypeForOrg(org: OrgLike | null | undefined): 'reservations' | 'services' | null {
  if (!org) {
    return null;
  }
  if (org.businessCategoryId) {
    const derived = getBusinessTypeForCategory(org.businessCategoryId);
    if (derived) {
      return derived as 'reservations' | 'services';
    }
  }
  return null;
}
