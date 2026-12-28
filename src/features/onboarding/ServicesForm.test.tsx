import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import { isAppointmentService, isInformationOnlyCatalogue } from '@/services/serviceScheduling';

import ServicesForm from './ServicesForm';

const { loadServices, saveServices } = vi.hoisted(() => ({
  loadServices: vi.fn<typeof import('@/app/actions/services').loadServices>(),
  saveServices: vi.fn<typeof import('@/app/actions/services').saveServices>(),
}));

const { readBookingRequirements, saveServiceScheduling } = vi.hoisted(() => ({
  readBookingRequirements: vi.fn(),
  saveServiceScheduling: vi.fn(),
}));
vi.mock('@/app/actions/booking-requirements', () => ({ readBookingRequirements, saveServiceScheduling }));

beforeEach(() => {
  vi.resetAllMocks();
  sessionStorage.clear();
});

const { publishImage } = vi.hoisted(() => ({ publishImage: vi.fn() }));
vi.mock('@/app/actions/serviceImages', () => ({
  loadServiceImage: async () => ({ success: true, revision: null, image: null }),
  publishServiceImage: publishImage,
}));

vi.mock('@/app/actions/organization', () => ({
  loadOrganization: async () => ({ success: true, data: { country: 'GB' } }),
}));

vi.mock('@/app/actions/services', () => ({
  loadServices,
  loadServiceCategories: async () => ({ success: true, categories: ['Consultations'] }),
  saveServices,
}));

it('creates and edits services without a separate booking-information action', async () => {
  const savedService = {
    id: 42,
    name: 'Consultation',
    price: 50,
    duration: 30,
    durationMinutes: 30,
    details: '',
    reservationFee: 0,
    category: null,
    isActive: true,
    supportsAppointments: true,
    completionOperation: undefined,
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  loadServices
    .mockResolvedValueOnce({ success: true, organizationId: 42, actorId: 'owner', data: [] })
    .mockResolvedValue({ success: true, organizationId: 42, actorId: 'owner', data: [savedService] });
  saveServices.mockResolvedValue({
    success: true,
    message: 'Services saved successfully',
    createdServiceIds: [savedService.id],
  });

  render(<ServicesForm mode="settings" />);
  await screen.findByRole('option', { name: 'Consultations' });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Add Service' }));
  });

  expect(screen.getByRole('heading', { name: 'Add New Service' })).toBeVisible();
  expect(screen.queryByText('Booking information', { exact: true })).not.toBeInTheDocument();
  expect(screen.queryByText('Save service and add information')).not.toBeInTheDocument();

  fireEvent.change(screen.getByLabelText('Service Name'), { target: { value: 'Consultation' } });
  fireEvent.change(screen.getByLabelText('Price'), { target: { value: '50' } });
  fireEvent.change(screen.getByLabelText('Duration (minutes)'), { target: { value: '30' } });
  const [, addService] = screen.getAllByRole('button', { name: 'Add Service' });
  fireEvent.click(addService!);

  expect(await screen.findByText('Service added')).toBeVisible();
  expect(saveServices).toHaveBeenCalledTimes(1);
  expect(saveServices).toHaveBeenCalledWith([{
    name: 'Consultation',
    price: '50',
    duration: '30',
    details: '',
    reservationFee: '',
    category: null,
  }], { organizationId: 42, activeServices: [] });
  expect(screen.queryByRole('button', { name: /Booking information for/ })).not.toBeInTheDocument();

  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  });

  expect(screen.getByRole('heading', { name: 'Edit Service' })).toBeVisible();
  expect(screen.getByLabelText('Service Name')).toHaveValue('Consultation');

  publishImage.mockRejectedValueOnce(new Error('lost response'))
    .mockResolvedValueOnce({ success: true, revision: 'test', image: { id: 'test', alt: 'Example' } })
    .mockResolvedValueOnce({ success: true, revision: null, image: null });
  fireEvent.change(screen.getByLabelText(/PNG or JPEG/), { target: { files: [new File(['test'], 'a.png', { type: 'image/png' })] } });
  fireEvent.change(screen.getByLabelText('Image description'), { target: { value: 'Example' } });
  fireEvent.click(screen.getByRole('button', { name: 'Publish image' }));

  expect(await screen.findByText(/Unable to verify publication/)).toBeVisible();

  fireEvent.click(screen.getByRole('button', { name: 'Publish image' }));

  expect(await screen.findByText('Image published.')).toBeVisible();
  expect(screen.getByText('Published description: Example')).toBeVisible();
  expect(publishImage).toHaveBeenCalledWith(42, null, expect.any(FormData));

  fireEvent.click(screen.getByRole('button', { name: 'Remove image' }));

  expect(await screen.findByText('Image removed.')).toBeVisible();
  expect(publishImage).toHaveBeenLastCalledWith(42, 'test', null);

  fireEvent.click(screen.getByRole('button', { name: 'Update Service' }));

  expect(await screen.findByText('Service updated')).toBeVisible();
  expect(saveServices).toHaveBeenLastCalledWith([{
    id: 42,
    name: 'Consultation',
    price: '50',
    duration: '30',
    details: '',
    reservationFee: '0',
  }], { organizationId: 42, activeServices: [{ id: savedService.id, updatedAt: savedService.updatedAt }] });
});

it('restores an unpublished choice after failure and reload, then retries with the same identity', async () => {
  const scope = { success: true as const, actorId: 'owner', organizationId: 13 };
  const enquiry = {
    id: 71,
    name: 'Written assessment',
    price: 0,
    duration: 0,
    durationMinutes: 0,
    details: '',
    reservationFee: 0,
    category: null,
    isActive: true,
    supportsAppointments: false,
    completionOperation: 'information',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  loadServices.mockResolvedValue({ ...scope, data: [] });
  readBookingRequirements.mockResolvedValue({ ok: true, data: { organization_id: 13, revision: null } });
  saveServiceScheduling.mockResolvedValueOnce({ ok: false, code: 'invalid', message: 'Publication failed' })
    .mockResolvedValueOnce({ ok: true, data: { serviceId: enquiry.id } });

  const first = render(<ServicesForm mode="onboarding" />);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Add Service' })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: 'Add Service' }));
  fireEvent.change(screen.getByLabelText('Service Name'), { target: { value: enquiry.name } });
  fireEvent.change(screen.getByLabelText('Service type'), { target: { value: 'information' } });

  expect(screen.queryByLabelText('Duration (minutes)')).not.toBeInTheDocument();
  expect(screen.queryByLabelText('Reservation Fee')).not.toBeInTheDocument();

  fireEvent.click(screen.getAllByRole('button', { name: 'Add Service' })[1]!);

  expect(await screen.findByRole('alert')).toHaveTextContent('Publication failed');

  const [originalInput] = saveServiceScheduling.mock.calls[0]!;

  expect(originalInput).toMatchObject({ organizationId: 13, operation: 'information', kind: 'create', name: enquiry.name });
  expect(originalInput.creationKey).toEqual(expect.any(String));

  first.unmount();

  render(<ServicesForm mode="onboarding" />);

  expect(await screen.findByLabelText('Service type')).toHaveValue('information');
  expect(screen.getByLabelText('Service Name')).toHaveValue(enquiry.name);

  loadServices.mockResolvedValue({ ...scope, data: [enquiry] });
  fireEvent.click(screen.getAllByRole('button', { name: 'Add Service' })[1]!);

  expect(await screen.findByText('Service added')).toBeVisible();
  expect(saveServiceScheduling).toHaveBeenLastCalledWith(originalInput, null);
  expect(saveServices).not.toHaveBeenCalled();

  await waitFor(() => expect(sessionStorage.getItem('service-scheduling:owner:13')).toBeNull());
});

it('does not restore or submit a scheduling draft under a different actor or tenant', async () => {
  sessionStorage.setItem('service-scheduling:other:13', JSON.stringify({
    form: { name: 'Other business draft' },
    operation: 'information',
    originalOperation: 'appointment',
  }));
  loadServices.mockResolvedValue({ success: true, organizationId: 13, actorId: 'current', data: [] });
  readBookingRequirements.mockResolvedValue({ ok: true, data: { organization_id: 14, revision: null } });
  render(<ServicesForm mode="onboarding" />);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Add Service' })).toBeEnabled());

  expect(screen.queryByDisplayValue('Other business draft')).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'Add Service' }));
  fireEvent.change(screen.getByLabelText('Service Name'), { target: { value: 'New enquiry' } });
  fireEvent.change(screen.getByLabelText('Service type'), { target: { value: 'information' } });
  fireEvent.click(screen.getAllByRole('button', { name: 'Add Service' })[1]!);

  expect(await screen.findByRole('alert')).toHaveTextContent('The active organization changed');
  expect(saveServiceScheduling).not.toHaveBeenCalled();
  expect(saveServices).not.toHaveBeenCalled();
});

it('skips appointment setup only for a confirmed information-only catalogue', () => {
  const appointment = { isActive: true, supportsAppointments: true };
  const information = { isActive: true, supportsAppointments: false, completionOperation: 'information' };
  const retired = { ...appointment, isActive: false };
  const malformed = { isActive: true, supportsAppointments: false, completionOperation: null };

  expect(isInformationOnlyCatalogue([])).toBe(false);
  expect(isInformationOnlyCatalogue([appointment])).toBe(false);
  expect(isInformationOnlyCatalogue([information, retired])).toBe(true);
  expect(isInformationOnlyCatalogue([information, appointment])).toBe(false);
  expect(isInformationOnlyCatalogue([information, malformed])).toBe(false);
  expect([information, appointment, retired, malformed].filter(isAppointmentService)).toEqual([appointment]);
});

const informationRow = {
  id: 71,
  name: 'Written assessment',
  price: 0,
  duration: 30,
  durationMinutes: 30,
  details: '',
  reservationFee: 0,
  category: null,
  isActive: true,
  supportsAppointments: false,
  completionOperation: 'information',
  updatedAt: '2026-01-01T00:00:00.000Z',
};
const publishingScope = { success: true as const, actorId: 'owner', organizationId: 13 };

it('keeps an uncertain conversion bound to the original intent until receipt or refreshed readback', async () => {
  loadServices.mockResolvedValue({ ...publishingScope, data: [informationRow] });
  readBookingRequirements.mockResolvedValue({ ok: true, data: { organization_id: 13, revision: null } });
  saveServiceScheduling.mockRejectedValueOnce(new Error('Lost publication response'))
    .mockResolvedValueOnce({ ok: true, data: { serviceId: informationRow.id } });

  const first = render(<ServicesForm mode="onboarding" />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
  fireEvent.change(screen.getByLabelText('Service type'), { target: { value: 'appointment' } });
  fireEvent.click(screen.getByRole('button', { name: 'Update Service' }));

  expect(await screen.findByRole('alert')).toHaveTextContent('Lost publication response');
  expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();

  const [original] = saveServiceScheduling.mock.calls[0]!;
  first.unmount();

  loadServices.mockResolvedValue({ ...publishingScope, data: [{
    ...informationRow,
    supportsAppointments: true,
    completionOperation: 'appointment',
    updatedAt: '2026-01-02T00:00:00.000Z',
  }] });
  render(<ServicesForm mode="onboarding" />);

  const serviceType = await screen.findByLabelText('Service type');

  expect(serviceType).toHaveValue('appointment');
  expect(serviceType).toBeDisabled();

  fireEvent.click(screen.getByRole('button', { name: 'Retry scheduling change' }));

  expect(await screen.findByText('Service updated')).toBeInTheDocument();
  expect(saveServiceScheduling).toHaveBeenLastCalledWith(original, null);
  expect(saveServices).not.toHaveBeenCalled();
});

it('requires catalogue readback before discarding an uncertain create', async () => {
  loadServices.mockResolvedValue({ ...publishingScope, data: [] });
  readBookingRequirements.mockResolvedValue({ ok: true, data: { organization_id: 13, revision: null } });
  saveServiceScheduling.mockRejectedValueOnce(new Error('Lost create response'));
  render(<ServicesForm mode="onboarding" />);

  await waitFor(() => expect(screen.getByRole('button', { name: 'Add Service' })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: 'Add Service' }));
  fireEvent.change(screen.getByLabelText('Service Name'), { target: { value: informationRow.name } });
  fireEvent.change(screen.getByLabelText('Service type'), { target: { value: 'information' } });
  fireEvent.click(screen.getAllByRole('button', { name: 'Add Service' })[1]!);

  expect(await screen.findByRole('alert')).toHaveTextContent('Lost create response');
  expect(screen.getByRole('button', { name: 'Add Service' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();

  loadServices.mockResolvedValue({ ...publishingScope, data: [informationRow] });
  fireEvent.click(screen.getByRole('button', { name: 'Refresh and discard draft' }));

  expect(await screen.findByText(informationRow.name)).toBeVisible();
  expect(screen.getByRole('button', { name: 'Add Service' })).toBeEnabled();
  expect(sessionStorage.getItem('service-scheduling:owner:13')).toBeNull();
  expect(saveServices).not.toHaveBeenCalled();
});

it('keeps ordinary writes disabled after a failed catalogue load until a scoped refresh', async () => {
  loadServices.mockResolvedValueOnce({ success: false, error: 'Unavailable' })
    .mockResolvedValue({ ...publishingScope, data: [informationRow] });
  const onEditingChange = vi.fn();
  render(<ServicesForm mode="settings" onEditingChange={onEditingChange} />);

  expect(await screen.findByRole('alert')).toHaveTextContent('Failed to load services');
  expect(screen.getByRole('button', { name: 'Add Service' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Save Services' })).toBeDisabled();
  expect(onEditingChange).toHaveBeenLastCalledWith(true);

  fireEvent.click(screen.getByRole('button', { name: 'Refresh service list' }));

  expect(await screen.findByText(informationRow.name)).toBeVisible();
  expect(screen.getByRole('button', { name: 'Add Service' })).toBeEnabled();
  expect(onEditingChange).toHaveBeenLastCalledWith(false);
  expect(saveServices).not.toHaveBeenCalled();
});
