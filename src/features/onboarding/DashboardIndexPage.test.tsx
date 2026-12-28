import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import DashboardIndexPage from './DashboardIndexPage';

const { loadServices, saveServices, saveOnboardingStep, saveOrganization, readBookingRequirements, saveServiceScheduling } = vi.hoisted(() => ({
  loadServices: vi.fn(),
  saveServices: vi.fn(),
  saveOnboardingStep: vi.fn(),
  saveOrganization: vi.fn(),
  readBookingRequirements: vi.fn(),
  saveServiceScheduling: vi.fn(),
}));

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/app/actions/services', () => ({
  loadServices,
  saveServices,
  loadServiceCategories: async () => ({ success: true, categories: [] }),
}));
vi.mock('@/app/actions/organization', () => ({
  saveOnboardingStep,
  saveOrganization,
  loadOrganization: async () => ({ success: true, data: { country: 'GB' } }),
}));
vi.mock('@/app/actions/booking-requirements', () => ({ readBookingRequirements, saveServiceScheduling }));
vi.mock('@/app/actions/hotel-availability', () => ({ loadHotelAvailability: async () => ({ success: false }) }));
vi.mock('./ProfileForm', () => ({ default: () => <div>Profile fixture</div> }));
vi.mock('./GeneralAvailabilityForm', () => ({ default: () => <div>Appointment setup fixture</div> }));
vi.mock('./HotelAvailabilityForm', () => ({ default: () => null }));
vi.mock('./PaymentMethodsForm', () => ({ default: () => null }));
vi.mock('./RoomTypeForm', () => ({ default: () => null }));
vi.mock('./RoomExtrasForm', () => ({ default: () => null }));

const appointment = { id: 1, name: 'Appointment', isActive: true };
const information = { id: 2, name: 'Information', isActive: true, completionOperation: 'information' };

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  saveOnboardingStep.mockResolvedValue({ success: true });
  return () => vi.unstubAllGlobals();
});

function batch(services: object[], step: string, profileExists = true) {
  vi.stubGlobal('fetch', vi.fn(async () => ({
    json: async () => ({
      success: true,
      data: {
        organization: profileExists ? { id: 11, businessCategoryId: 'other_services', currentOnboardingStep: step } : null,
        services,
      },
    }),
  })));
}

it.each([
  { label: 'scheduled only', services: [appointment], next: 'availability' },
  { label: 'information only', services: [information], next: 'payments' },
  { label: 'mixed', services: [information, appointment], next: 'availability' },
])('advances $label onboarding from the saved catalogue without writing it again', async ({ services, next }) => {
  batch(services, 'services');
  loadServices.mockResolvedValue({ success: true, organizationId: 11, actorId: 'owner', data: services });
  render(<DashboardIndexPage initialStep="services" />);
  const catalogue = await screen.findByRole('heading', { name: 'Step 2: Add Your Services' });
  const controls = within(catalogue.closest('section')!);
  await waitFor(() => expect(controls.getByRole('button', { name: 'Add Service' })).toBeEnabled());
  const nextButton = controls.getByRole('button', { name: 'Save & Continue' });
  await waitFor(() => expect(nextButton).toBeEnabled());
  fireEvent.click(nextButton);

  await waitFor(() => expect(saveOnboardingStep).toHaveBeenCalledWith(next, 11));

  expect(saveServices).not.toHaveBeenCalled();

  if (next === 'payments') {
    expect(screen.queryByRole('button', { name: '3. Availability' })).not.toBeInTheDocument();
    expect(screen.queryByText('Appointment setup fixture')).not.toBeInTheDocument();
  } else {
    expect(screen.getByRole('button', { name: '3. Availability' })).toBeEnabled();
  }
});

it('resumes a saved availability checkpoint at billing when the catalogue has become information only', async () => {
  batch([information], 'availability');
  loadServices.mockResolvedValue({ success: true, organizationId: 11, actorId: 'owner', data: [information] });
  render(<DashboardIndexPage initialStep="availability" />);

  await waitFor(() => expect(screen.getByRole('button', { name: '4. Billing' })).toBeEnabled());

  expect(screen.queryByRole('button', { name: '3. Availability' })).not.toBeInTheDocument();
  expect(saveServices).not.toHaveBeenCalled();
});

it('binds the real service form after the first profile save in the default country', async () => {
  batch([], 'profile', false);
  saveOrganization.mockResolvedValue({ success: true, data: { id: 11, country: 'GB' } });
  loadServices.mockResolvedValue({ success: true, organizationId: 11, actorId: 'owner', data: [] });
  readBookingRequirements.mockResolvedValue({ ok: true, data: { organization_id: 11, revision: null } });
  saveServiceScheduling.mockResolvedValue({ ok: false, code: 'invalid', message: 'Synthetic failure' });
  render(<DashboardIndexPage initialStep="profile" />);
  const profile = await screen.findByText('Profile fixture');
  const profileButton = within(profile.closest('section')!).getByRole('button', { name: 'Save & Continue' });

  expect(loadServices).not.toHaveBeenCalled();

  fireEvent.click(profileButton);
  await waitFor(() => expect(saveOnboardingStep).toHaveBeenCalledWith('services'), { timeout: 2000 });
  const catalogue = await screen.findByRole('heading', { name: 'Step 2: Add Your Services' });
  const catalogueSetup = within(catalogue.closest('section')!);
  const add = catalogueSetup.getByRole('button', { name: 'Add Service' });
  await waitFor(() => expect(add).toBeEnabled());
  fireEvent.click(add);
  fireEvent.change(screen.getByLabelText('Service Name'), { target: { value: 'New information service' } });
  fireEvent.change(screen.getByLabelText('Service type'), { target: { value: 'information' } });
  fireEvent.click(catalogueSetup.getAllByRole('button', { name: 'Add Service' })[1]!);

  expect(await screen.findByRole('alert')).toHaveTextContent('Synthetic failure');
  expect(saveServiceScheduling).toHaveBeenCalledWith(expect.objectContaining({
    kind: 'create',
    organizationId: 11,
    operation: 'information',
  }), null);
  expect(saveServices).not.toHaveBeenCalled();
});
