import { readFileSync } from 'node:fs';

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { SettingsPanel } from './SettingsPanel';

const mocks = vi.hoisted(() => ({
  loadOrganization: vi.fn(),
  hasHotelSettings: vi.fn(),
  loadSpeechSettings: vi.fn(),
}));
vi.mock('@/app/[locale]/(auth)/business-dashboard/conversations/actions', () => ({ loadWebsiteChat: async () => ({ service: null, sites: [] }), configureChat: vi.fn() }));
vi.mock('@clerk/nextjs', () => ({ useAuth: () => ({ userId: 'user', orgId: 'org' }) }));
vi.mock('@/app/actions/organization', () => ({ loadOrganization: mocks.loadOrganization }));
vi.mock('@/app/actions/availability-settings', () => ({ hasHotelSettings: mocks.hasHotelSettings }));
vi.mock('@/app/actions/speech', () => ({ loadSpeechSettings: mocks.loadSpeechSettings, saveSpeechSettings: vi.fn() }));
vi.mock('@/features/onboarding/GeneralAvailabilityForm', () => ({ default: () => null }));
vi.mock('@/features/onboarding/GuestRequirementsForm', () => ({ default: () => null }));
vi.mock('@/features/onboarding/HotelAvailabilityForm', () => ({ default: () => null }));
vi.mock('@/features/onboarding/KnowledgeDocuments', () => ({ default: () => null }));
vi.mock('@/features/onboarding/PaymentMethodsForm', () => ({ default: () => null }));
vi.mock('@/features/onboarding/PaymentOptionsForm', () => ({ default: () => null }));
vi.mock('@/features/onboarding/PayoutsForm', () => ({ default: () => null }));
vi.mock('@/features/onboarding/ProfileForm', () => ({ default: () => <p>Profile form</p> }));
vi.mock('@/features/onboarding/RoomExtrasForm', () => ({ default: () => null }));
vi.mock('@/features/onboarding/RoomTypeForm', () => ({ default: () => null }));
vi.mock('@/features/onboarding/ServicesForm', () => ({ default: () => null }));
vi.mock('./BookingRequirementsEditor', () => ({ default: () => null }));

beforeEach(() => {
  mocks.loadOrganization.mockResolvedValue({ success: false });
  mocks.hasHotelSettings.mockResolvedValue({ success: false });
  mocks.loadSpeechSettings.mockResolvedValue({ incoming: false, attachments: false });
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it('offers a Customer Messages tab and keeps those settings out of Profile', async () => {
  const onSelectTab = vi.fn();
  render(<SettingsPanel activeTab="profile" onSelectTab={onSelectTab} />);

  await screen.findByText('Profile form');

  expect(screen.queryByRole('switch')).not.toBeInTheDocument();
  expect(mocks.loadSpeechSettings).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('button', { name: 'Customer Messages' }));

  expect(onSelectTab).toHaveBeenCalledWith('customer-messages');
});

it('shows the tab without waiting for the business category', async () => {
  mocks.loadOrganization.mockReturnValue(new Promise(() => {}));
  render(<SettingsPanel activeTab="customer-messages" onSelectTab={vi.fn()} />);

  expect(await screen.findAllByRole('switch')).toHaveLength(2);
  expect(screen.getByRole('button', { name: 'Customer Messages' })).toHaveAttribute('aria-current', 'page');
  expect(screen.queryByText('Profile form')).not.toBeInTheDocument();
});

// The dashboard is too costly to mount here, so the deep link is checked at its source.
it('accepts the tab in the dashboard deep link', () => {
  const source = readFileSync('src/features/business-dashboard/BusinessDashboard2.tsx', 'utf8');

  expect(source).toMatch(/if \(tabParam && \[[^\]]*'customer-messages'[^\]]*\]\.includes\(tabParam\)\)/);
});
