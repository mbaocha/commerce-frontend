import { expect, it, vi } from 'vitest';

import OnboardingIndexPage from './page';

const { auth, getOrganization, redirect } = vi.hoisted(() => ({
  auth: vi.fn(),
  getOrganization: vi.fn(),
  redirect: vi.fn((path: string) => {
    throw new Error(path);
  }),
}));

vi.mock('@clerk/nextjs/server', () => ({ auth }));
vi.mock('next/navigation', () => ({ redirect }));
vi.mock('@/utils/organization', () => ({ getOrganization }));
vi.mock('@/features/onboarding/DashboardIndexPage', () => ({ default: () => null }));

const request = { params: Promise.resolve({ locale: 'en' }), searchParams: Promise.resolve({}) };

it('sends a new business without an active Clerk organization to existing selection', async () => {
  auth.mockResolvedValue({ userId: 'owner', orgId: null });
  getOrganization.mockResolvedValue(null);

  await expect(OnboardingIndexPage(request)).rejects.toThrow('/onboarding/organization-selection');
  expect(redirect).toHaveBeenCalledWith('/onboarding/organization-selection');
});

it('keeps existing unlinked appointment onboarding and resumes the selected tenant independently', async () => {
  auth.mockResolvedValueOnce({ userId: 'legacy-owner', orgId: null })
    .mockResolvedValueOnce({ userId: 'multi-tenant-owner', orgId: 'active' });
  getOrganization.mockResolvedValueOnce({ id: 9, clerkOrgId: null, currentOnboardingStep: 'services' })
    .mockResolvedValueOnce({ id: 12, clerkOrgId: 'active', currentOnboardingStep: 'availability' });

  expect((await OnboardingIndexPage(request)).props.initialStep).toBe('services');
  expect((await OnboardingIndexPage(request)).props.initialStep).toBe('availability');
});
