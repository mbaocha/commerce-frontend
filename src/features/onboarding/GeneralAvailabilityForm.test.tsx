import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import GeneralAvailabilityForm from './GeneralAvailabilityForm';

const { loadServices, loadStaff, saveStaff } = vi.hoisted(() => ({
  loadServices: vi.fn(),
  loadStaff: vi.fn(),
  saveStaff: vi.fn(),
}));
vi.mock('@/app/actions/services', () => ({ loadServices }));
vi.mock('@/app/actions/staff', () => ({ loadStaff, saveStaff }));
vi.mock('@/app/actions/holidays', () => ({ loadHolidays: async () => ({ success: true, data: [] }) }));
vi.mock('@/app/actions/availability-settings', () => ({
  loadAvailabilitySettingsAction: async () => ({ success: true, data: null }),
}));

beforeEach(() => vi.resetAllMocks());

it('filters mixed service choices and retries a rejected staff addition without duplicating it', async () => {
  loadServices.mockResolvedValue({ success: true, data: [
    { id: 21, name: 'Appointment', isActive: true, supportsAppointments: true },
    { id: 22, name: 'Information', isActive: true, supportsAppointments: false },
  ] });
  loadStaff.mockResolvedValueOnce({ success: true, data: [] })
    .mockResolvedValue({ success: true, data: [{ id: 15, name: 'Adviser', serviceIds: [] }] });
  saveStaff.mockResolvedValueOnce({ success: false, error: 'Service is no longer scheduled' })
    .mockResolvedValue({ success: true });

  render(<GeneralAvailabilityForm mode="onboarding" />);
  const add = await screen.findByRole('button', { name: 'Add new staff member' });
  await waitFor(() => expect(add).toBeEnabled());
  fireEvent.click(add);
  const modal = (await screen.findByRole('heading', { name: 'Add Staff Member' })).parentElement!;
  const setup = within(modal);

  expect(setup.queryByRole('checkbox', { name: 'Select Information' })).not.toBeInTheDocument();

  const appointment = setup.getByRole('checkbox', { name: /appointment/i });
  fireEvent.change(setup.getByLabelText('Staff name'), { target: { value: 'Adviser' } });
  fireEvent.click(appointment);
  fireEvent.click(setup.getByRole('button', { name: /add/i }));

  expect(await screen.findByText('Service is no longer scheduled')).toBeVisible();
  expect(screen.queryByRole('cell', { name: 'Adviser' })).not.toBeInTheDocument();

  fireEvent.click(appointment);
  fireEvent.click(setup.getByRole('button', { name: /add/i }));

  expect(await screen.findByRole('cell', { name: 'Adviser' })).toBeVisible();
  expect(saveStaff).toHaveBeenLastCalledWith([expect.objectContaining({ name: 'Adviser', serviceIds: [] })]);
});

it('keeps further writes blocked when the staff write succeeds but its readback fails', async () => {
  loadServices.mockResolvedValue({ success: true, data: [] });
  loadStaff.mockResolvedValueOnce({ success: true, data: [] })
    .mockResolvedValueOnce({ success: false })
    .mockResolvedValue({ success: true, data: [{ id: 19, name: 'Adviser', serviceIds: [] }] });
  saveStaff.mockResolvedValue({ success: true });
  const submit = vi.fn();
  const registerSubmit = vi.fn();
  render(<GeneralAvailabilityForm mode="onboarding" onSubmit={submit} onRegisterSubmit={registerSubmit} />);
  const add = await screen.findByRole('button', { name: 'Add new staff member' });
  await waitFor(() => expect(add).toBeEnabled());
  fireEvent.click(add);
  const modal = (await screen.findByRole('heading', { name: 'Add Staff Member' })).parentElement!;
  const setup = within(modal);
  fireEvent.change(setup.getByLabelText('Staff name'), { target: { value: 'Adviser' } });
  fireEvent.click(setup.getByRole('button', { name: 'Add staff member' }));

  expect(await screen.findByRole('alert')).toHaveTextContent('The staff list could not be verified');
  expect(setup.getByRole('button', { name: 'Add staff member' })).toBeDisabled();

  await act(async () => registerSubmit.mock.lastCall?.[0]());

  expect(submit).not.toHaveBeenCalled();

  fireEvent.click(setup.getByRole('button', { name: 'Refresh staff' }));

  expect(await screen.findByRole('cell', { name: 'Adviser' })).toBeVisible();
  expect(saveStaff).toHaveBeenCalledTimes(1);
});

it('blocks parent submission on a failed initial read and enables staff controls after refresh', async () => {
  loadStaff.mockResolvedValueOnce({ success: false }).mockResolvedValue({ success: true, data: [] });
  const submit = vi.fn();
  const registerSubmit = vi.fn();
  render(<GeneralAvailabilityForm mode="onboarding" onSubmit={submit} onRegisterSubmit={registerSubmit} />);

  expect(await screen.findByRole('alert')).toHaveTextContent('Availability and staff could not be verified');
  expect(screen.getByRole('button', { name: 'Add new staff member' })).toBeDisabled();

  await act(async () => registerSubmit.mock.lastCall?.[0]());

  expect(submit).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('button', { name: 'Refresh availability settings' }));
  await screen.findByText('No staff members configured');

  expect(screen.getByRole('button', { name: 'Add new staff member' })).toBeEnabled();
});
