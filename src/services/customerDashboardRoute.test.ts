import { beforeEach, expect, it, vi } from 'vitest';

import { customerDashboardRedirect } from './customerDashboardRoute';

// ADR-011 D-P4: routing decision for /business-dashboard (DB behaviour is in customerBinding.db.test.ts).
const { auth, isCustomerAccount, businessAccount } = vi.hoisted(() => ({ auth: vi.fn(), isCustomerAccount: vi.fn(), businessAccount: vi.fn() }));
vi.mock('@clerk/nextjs/server', () => ({ auth, clerkClient: vi.fn(() => {
  throw new Error('no Clerk Backend call');
}) }));
vi.mock('@/libs/DB', () => ({ connection: { query: vi.fn() } }));
vi.mock('./customerBinding', () => ({ isCustomerAccount, businessAccount }));

beforeEach(() => {
  vi.clearAllMocks();
  isCustomerAccount.mockResolvedValue(false);
  businessAccount.mockResolvedValue(false);
});

it('never looks up an account with an active organisation', async () => {
  auth.mockResolvedValue({ userId: 'user_1', orgId: 'org_1' });

  expect(await customerDashboardRedirect('en')).toBeNull();
  expect(isCustomerAccount).not.toHaveBeenCalled();
  expect(businessAccount).not.toHaveBeenCalled();
});

it('leaves a signed-out request to the existing auth guard', async () => {
  auth.mockResolvedValue({ userId: null, orgId: null });

  expect(await customerDashboardRedirect('en')).toBeNull();
  expect(isCustomerAccount).not.toHaveBeenCalled();
});

it('sends an org-less marked customer to the landing page, locale-aware', async () => {
  auth.mockResolvedValue({ userId: 'user_c', orgId: null });
  isCustomerAccount.mockResolvedValue(true);

  expect(await customerDashboardRedirect('en')).toBe('/');
  expect(await customerDashboardRedirect('fr')).toBe('/fr');
  expect(await customerDashboardRedirect('xx/../evil')).toBe('/');
  expect(isCustomerAccount).toHaveBeenCalledWith('clerk', 'user_c');
});

it('does not redirect an org-less non-customer (new business sign-up) and skips the business lookup', async () => {
  auth.mockResolvedValue({ userId: 'user_new', orgId: null });

  expect(await customerDashboardRedirect('en')).toBeNull();
  expect(businessAccount).not.toHaveBeenCalled();
});

it('does not redirect a marked customer that is also a business account (C1)', async () => {
  auth.mockResolvedValue({ userId: 'user_mixed', orgId: null });
  isCustomerAccount.mockResolvedValue(true);
  businessAccount.mockResolvedValue(true);

  expect(await customerDashboardRedirect('fr')).toBeNull();
  expect(businessAccount).toHaveBeenCalledWith(expect.anything(), 'user_mixed');
});

it('fails open on lookup errors and logs nothing (C5)', async () => {
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map(level => vi.spyOn(console, level).mockImplementation(() => {}));
  auth.mockResolvedValue({ userId: 'user_c', orgId: null });
  isCustomerAccount.mockRejectedValue(new Error('Customer identity digest key is not configured'));

  expect(await customerDashboardRedirect('en')).toBeNull();

  isCustomerAccount.mockResolvedValue(true);
  businessAccount.mockRejectedValue(new Error('db down'));

  expect(await customerDashboardRedirect('en')).toBeNull();

  for (const spy of spies) {
    expect(spy).not.toHaveBeenCalled();
  }
});
