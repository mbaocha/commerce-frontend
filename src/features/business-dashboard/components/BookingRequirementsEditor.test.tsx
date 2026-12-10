import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';

import { publishBookingRequirements, readBookingRequirementsEditor } from '@/app/actions/booking-requirements';

vi.mock('@/app/actions/booking-requirements', () => ({
  publishBookingRequirements: vi.fn(),
  readBookingRequirementsEditor: vi.fn(),
}));

import BookingRequirementsEditor, { exclusiveToService } from './BookingRequirementsEditor';

test('base editing is exclusive to one service, including dormant overrides and condition references', () => {
  const exclusive = {
    schema_version: 1 as const,
    entities: { finish: { type: 'enum' as const, applicable: false } },
    service_overrides: { '1': { finish: { applicable: true } } },
  };
  expect(exclusiveToService(exclusive, 'finish', '1')).toBe(true);
  expect(exclusiveToService({
    ...exclusive, service_overrides: { ...exclusive.service_overrides, '2': { finish: { applicable: false } } },
  }, 'finish', '1')).toBe(false);
  expect(exclusiveToService({
    ...exclusive, entities: { ...exclusive.entities, detail: { required_when: { finish: ['White'] } } },
  }, 'finish', '1')).toBe(false);
});

const read = vi.mocked(readBookingRequirementsEditor);
const save = vi.mocked(publishBookingRequirements);
type Snapshot = Extract<Awaited<ReturnType<typeof read>>, { ok: true }>['data'];
const configuration = {
  schema_version: 1,
  entities: {
    patient_name: { display_label: 'Legacy patient name', required: false },
    patient_type: { type: 'enum', values: [{ value: 'New patient' }, { value: 'Existing patient' }] },
    registration_number: { type: 'text', applicable_when: { patient_type: ['Existing patient'] }, required: true },
    shared_service_field: { type: 'text', applicable: false },
  },
  service_overrides: {
    '1': { patient_name: { required: true }, shared_service_field: { applicable: true } },
    '2': { shared_service_field: { applicable: true } },
  },
};
const snapshot: Snapshot = {
  organization_id: 1,
  business_category_id: 'dental',
  revision: 'original',
  entity_configuration: configuration,
  definitions: [
    { name: 'service', origin: 'platform', type: 'catalog' },
    { name: 'patient_name', origin: 'vertical', type: 'text', required: true },
    { name: 'patient_type', origin: 'business', type: 'enum' },
    { name: 'registration_number', origin: 'business', type: 'text' },
    { name: 'shared_service_field', origin: 'business', type: 'text' },
  ],
  limits: { custom_fields: 10, enum_values: 10, enum_value_bytes: 80, description_bytes: 300 },
};

beforeEach(() => {
  vi.resetAllMocks();
  read.mockResolvedValue({ ok: true, data: snapshot });
  save.mockResolvedValue({ ok: true, data: { organization_id: 1, revision: 'b12889ff-8518-4f4d-8ed3-77cc297b61ee', retired_override_service_ids: [] } });
});

test('locks standard fields and discards locally without changing previously saved configuration', async () => {
  render(<BookingRequirementsEditor />);
  const standard = await screen.findByRole('region', { name: 'Standard booking information' });
  expect(within(standard).getByText('Legacy patient name')).toBeVisible();
  expect(within(standard).queryByRole('button')).not.toBeInTheDocument();
  expect(screen.getAllByText('Selected services only')[0]).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Delete Registration number' }));
  expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled();
  fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }));
  expect(screen.getByRole('button', { name: 'Edit Registration number' })).toBeVisible();
  expect(save).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledTimes(1);
});

test('clears a service condition explicitly and keeps legacy standard overrides and other services intact', async () => {
  render(<BookingRequirementsEditor serviceId={1} serviceName="Consultation" />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit Registration number' }));
  const drawer = screen.getByRole('dialog');
  expect(within(drawer).getByRole('textbox', { name: 'Name' })).toHaveAttribute('readonly');
  fireEvent.click(within(drawer).getByRole('radio', { name: /every booking for this service/i }));
  fireEvent.click(within(drawer).getByRole('button', { name: 'Save' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await screen.findByText('Changes saved.');
  expect(save).toHaveBeenCalledWith({
    ...configuration,
    service_overrides: {
      ...configuration.service_overrides,
      '1': { ...configuration.service_overrides['1'], registration_number: { applicable_when: null } },
    },
  }, 'original');
});

test('retains edits after a save failure and reloads the latest revision when a conflict is discarded', async () => {
  save.mockResolvedValueOnce({ ok: false, code: 'validator', message: 'Publication validator is currently unavailable' })
    .mockResolvedValueOnce({ ok: false, code: 'stale', message: 'Stale expected revision' });
  render(<BookingRequirementsEditor />);
  fireEvent.click(await screen.findByRole('button', { name: 'Delete Registration number' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t save changes. Try again.');
  expect(screen.queryByRole('button', { name: 'Edit Registration number' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Someone else saved changes.'));
  expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
  read.mockResolvedValueOnce({ ok: true, data: { ...snapshot, revision: 'latest' } });
  fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }));
  expect(await screen.findByRole('button', { name: 'Edit Registration number' })).toBeVisible();
  expect(read).toHaveBeenCalledTimes(2);
});

test('deletes a shared service field together with its own overrides', async () => {
  render(<BookingRequirementsEditor />);
  fireEvent.click(await screen.findByRole('button', { name: 'Delete Shared service field' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await screen.findByText('Changes saved.');
  const { shared_service_field: _removed, ...entities } = configuration.entities;
  expect(save).toHaveBeenCalledWith({
    ...configuration,
    entities,
    service_overrides: { '1': { patient_name: { required: true } } },
  }, 'original');
});
