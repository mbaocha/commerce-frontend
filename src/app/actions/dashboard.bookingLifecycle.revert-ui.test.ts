// @vitest-environment jsdom

import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { createElement } from 'react';
import { expect, it, vi } from 'vitest';

import { BusinessDashboard } from '@/features/business-dashboard/BusinessDashboard';

const { getDashboardData, revertNoShow } = vi.hoisted(() => ({
  getDashboardData: vi.fn(),
  revertNoShow: vi.fn(),
}));

vi.mock('@/app/actions/dashboard', () => ({
  getDashboardData,
  revertNoShow,
  getPaymentStatistics: vi.fn().mockResolvedValue({ success: false }),
  getReportsData: vi.fn(),
}));
vi.mock('@/app/actions/payments-dashboard', () => ({}));
vi.mock('next/navigation', () => {
  const searchParams = new URLSearchParams();
  return { useSearchParams: () => searchParams, useParams: () => ({ locale: 'en' }) };
});
vi.mock('@/components/DashboardFooter', () => ({ DashboardFooter: () => null }));
vi.mock('@/components/DashboardNavigationTabs', () => ({ DashboardNavigationTabs: () => null }));
vi.mock('@/features/onboarding/DashboardHeader', () => ({ DashboardHeader: () => null }));
vi.mock('@/features/business-dashboard/components/BookingSearchBar', () => ({ BookingSearchBar: () => null }));
vi.mock('@/features/business-dashboard/components/SettingsPanel', () => ({ default: () => null }));

function dashboardSnapshot(updatedAt: Date, customer: string, id = 42) {
  return {
    success: true,
    data: {
      stats: {
        todayRevenue: 0,
        revenueChange: 0,
        outstandingBalancesAmount: 0,
      },
      cancellations: [{
        cancellationType: 'no_show',
        appointment: {
          id,
          bookingType: 'service',
          status: 'no_show',
          updatedAt,
          customer: { name: customer },
          totalAmount: 60,
          paidAmount: 20,
          balanceDue: 40,
        },
      }],
    },
  };
}

it('submits the displayed no-show revision and waits for a fresh display after a stale response', async () => {
  const reviewedAt = new Date('2031-01-07T10:00:00Z');
  const refreshedAt = new Date('2031-01-07T10:01:00Z');
  const original = dashboardSnapshot(reviewedAt, 'Original customer');
  original.data.cancellations.push(...dashboardSnapshot(reviewedAt, 'Other customer', 43).data.cancellations);
  const older = dashboardSnapshot(reviewedAt, 'Customer from overlapping refresh');
  const refreshed = dashboardSnapshot(refreshedAt, 'Refreshed customer');
  let resolveOlderRefresh!: (snapshot: typeof older) => void;
  let resolveRefresh!: (snapshot: typeof refreshed) => void;
  getDashboardData
    .mockResolvedValueOnce(original)
    .mockImplementationOnce(() => new Promise((resolve) => {
      resolveOlderRefresh = resolve;
    }))
    .mockImplementationOnce(() => new Promise((resolve) => {
      resolveRefresh = resolve;
    }));
  revertNoShow
    .mockResolvedValueOnce({ success: true })
    .mockResolvedValueOnce({ success: false, stale: true, error: 'Review the latest entry before reverting.' })
    .mockResolvedValueOnce({ success: false, error: 'No-show history not found' });

  render(createElement(BusinessDashboard));
  const otherRow = within(await screen.findByRole('row', { name: /Other customer.*Revert/ }));
  const noShowRow = within(screen.getByRole('row', { name: /Original customer.*Revert/ }));
  await act(async () => {
    fireEvent.click(otherRow.getByRole('button', { name: 'Revert' }));
  });

  expect(getDashboardData).toHaveBeenCalledTimes(2);

  fireEvent.click(noShowRow.getByRole('button', { name: 'Revert' }));

  expect(revertNoShow).toHaveBeenNthCalledWith(2, 42, reviewedAt.toISOString());

  expect(await screen.findByText('Review the latest entry before reverting.')).toBeVisible();
  expect(noShowRow.getByText('Original customer')).toBeVisible();
  expect(noShowRow.queryByRole('button', { name: 'Revert' })).not.toBeInTheDocument();

  await act(async () => {
    resolveOlderRefresh(older);
  });

  expect(noShowRow.getByText('Customer from overlapping refresh')).toBeVisible();
  expect(noShowRow.queryByRole('button', { name: 'Revert' })).not.toBeInTheDocument();
  expect(revertNoShow).toHaveBeenCalledTimes(2);

  await act(async () => {
    resolveRefresh(refreshed);
  });

  expect(noShowRow.getByText('Refreshed customer')).toBeVisible();

  fireEvent.click(noShowRow.getByRole('button', { name: 'Revert' }));

  expect(revertNoShow).toHaveBeenNthCalledWith(3, 42, refreshedAt.toISOString());
  expect(await screen.findByText('No-show history not found')).toBeVisible();
});
