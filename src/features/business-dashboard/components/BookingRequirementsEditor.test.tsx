import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';

import { publishBookingRequirements, readBookingRequirementsEditor } from '@/app/actions/booking-requirements';

import BookingRequirementsEditor from './BookingRequirementsEditor';

vi.mock('@/app/actions/booking-requirements', () => ({
  publishBookingRequirements: vi.fn(),
  readBookingRequirementsEditor: vi.fn(),
}));

const loadImage = vi.hoisted(() => vi.fn());
vi.mock('@/app/actions/serviceImages', () => ({ loadServiceImage: loadImage, publishServiceImage: vi.fn() }));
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
    1: { patient_name: { required: true }, shared_service_field: { applicable: true } },
    2: { shared_service_field: { applicable: true } },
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
  services: [
    { id: 1, name: 'Consultation', category: 'General' },
    { id: 2, name: 'Cleaning', category: null },
    { id: 3, name: 'Follow-up', category: null },
  ],
  limits: { custom_fields: 10, enum_values: 10, enum_value_bytes: 80, description_bytes: 300 },
};

beforeEach(() => {
  vi.resetAllMocks();
  read.mockResolvedValue({ ok: true, data: snapshot });
  save.mockResolvedValue({ ok: true, data: { organization_id: 1, revision: 'b12889ff-8518-4f4d-8ed3-77cc297b61ee', retired_override_service_ids: [] } });
});

it('locks standard fields and discards locally without changing previously saved configuration', async () => {
  render(<BookingRequirementsEditor />);
  const standard = await screen.findByRole('region', { name: 'Standard booking information' });

  expect(within(standard).getByText('Legacy patient name')).toBeVisible();
  expect(within(standard).queryByRole('button')).not.toBeInTheDocument();
  expect(screen.getAllByText('Selected services')[0]).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'Delete Registration number' }));

  expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled();

  fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }));

  expect(screen.getByRole('button', { name: 'Edit Registration number' })).toBeVisible();
  expect(save).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledTimes(1);
});

it('retains edits after a save failure and reloads the latest revision when a conflict is discarded', async () => {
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

it('deletes a shared service field together with its own overrides', async () => {
  render(<BookingRequirementsEditor />);
  fireEvent.click(await screen.findByRole('button', { name: 'Delete Shared service field' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await screen.findByText('Changes saved.');
  const { shared_service_field: _removed, ...entities } = configuration.entities;

  expect(save).toHaveBeenCalledWith({
    ...configuration,
    entities,
    service_overrides: { 1: { patient_name: { required: true } } },
  }, 'original');
});

it('assigns one new definition to several services in a single revisioned save', async () => {
  render(<BookingRequirementsEditor />);
  fireEvent.click(await screen.findByRole('button', { name: /add information/i }));
  const drawer = screen.getByRole('dialog');
  fireEvent.change(within(drawer).getByRole('textbox', { name: 'Name' }), { target: { value: 'Preferred time' } });
  fireEvent.click(within(drawer).getByRole('radio', { name: 'Selected services' }));
  fireEvent.change(within(drawer).getByRole('searchbox'), { target: { value: 'general' } });

  expect(within(drawer).queryByRole('checkbox', { name: 'Cleaning' })).not.toBeInTheDocument();

  fireEvent.click(within(drawer).getByRole('checkbox', { name: 'Consultation (General)' }));
  fireEvent.change(within(drawer).getByRole('searchbox'), { target: { value: '' } });
  fireEvent.click(within(drawer).getByRole('checkbox', { name: 'Cleaning' }));
  fireEvent.click(within(drawer).getByRole('button', { name: 'Save' }));

  expect(save).not.toHaveBeenCalled();

  const row = screen.getByText('Preferred time').closest('li')!;

  expect(within(row).getByText('Consultation (General), Cleaning')).toBeVisible();

  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await screen.findByText('Changes saved.');

  expect(save).toHaveBeenCalledTimes(1);

  const [payload, revision] = save.mock.calls[0]!;
  const draft = payload as { entities: Record<string, { applicable?: boolean }>; service_overrides: unknown };
  const key = Object.keys(draft.entities).find(name => name.startsWith('requirement_preferred_time_'))!;

  expect(draft.entities[key]).toMatchObject({ applicable: false, display_label: 'Preferred time' });
  expect(draft.service_overrides).toEqual({
    1: { ...configuration.service_overrides['1'], [key]: { applicable: true } },
    2: { ...configuration.service_overrides['2'], [key]: { applicable: true } },
  });
  expect(revision).toBe('original');
});

it('preserves a dormant override and clears an inherited condition for one active service', async () => {
  const dormant = { shared_service_field: { applicable: true }, registration_number: { required: false } };
  read.mockResolvedValue({
    ok: true,
    data: { ...snapshot, entity_configuration: {
      ...configuration,
      service_overrides: { ...configuration.service_overrides, 99: dormant },
    } },
  });
  render(<BookingRequirementsEditor />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit Registration number' }));
  const drawer = screen.getByRole('dialog');
  fireEvent.click(within(drawer).getByText('Service-specific exceptions'));
  fireEvent.change(within(drawer).getByRole('combobox', { name: 'Service' }), { target: { value: '1' } });
  const exceptions = within(drawer).getByText('Service-specific exceptions').closest('details')!;
  fireEvent.click(within(exceptions).getByRole('radio', { name: /every booking/i }));
  fireEvent.click(within(drawer).getByRole('button', { name: 'Save' }));

  const row = screen.getByText('Registration number').closest('li')!;

  expect(within(row).getByText('Varies by service')).toBeVisible();
  expect(within(row).getByText('+1 more')).toBeVisible();
  expect(within(row).getByText('Follow-up')).not.toBeVisible();

  fireEvent.click(within(row).getByText('+1 more'));

  expect(within(row).getByText('Follow-up')).toBeVisible();

  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await screen.findByText('Changes saved.');

  expect(save).toHaveBeenCalledWith({
    ...configuration,
    entities: expect.objectContaining({ registration_number: expect.objectContaining({
      applicable_when: { patient_type: ['Existing patient'] },
    }) }),
    service_overrides: {
      ...configuration.service_overrides,
      1: { ...configuration.service_overrides['1'], registration_number: { applicable_when: null } },
      99: dormant,
    },
  }, 'original');
});

it('resetting a selected service to shared rules preserves membership and other override properties', async () => {
  read.mockResolvedValue({
    ok: true,
    data: {
      ...snapshot,
      entity_configuration: {
        ...configuration,
        service_overrides: {
          ...configuration.service_overrides,
          1: {
            ...configuration.service_overrides['1'],
            shared_service_field: { applicable: true, required: true, availability_criteria: true },
          },
        },
      },
    },
  });
  render(<BookingRequirementsEditor />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit Shared service field' }));
  const drawer = screen.getByRole('dialog');

  expect(within(drawer).getByRole('radio', { name: 'Selected services' })).toBeChecked();

  fireEvent.click(within(drawer).getByText('Service-specific exceptions'));
  fireEvent.change(within(drawer).getByRole('combobox', { name: 'Service' }), { target: { value: '1' } });
  fireEvent.click(within(drawer).getByRole('button', { name: 'Reset to shared rules' }));
  fireEvent.click(within(drawer).getByRole('checkbox', { name: 'Cleaning' }));
  fireEvent.click(within(drawer).getByRole('button', { name: 'Save' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await screen.findByText('Changes saved.');

  expect(save).toHaveBeenCalledWith(expect.objectContaining({
    service_overrides: {
      1: {
        ...configuration.service_overrides['1'],
        shared_service_field: { applicable: true, availability_criteria: true },
      },
    },
  }), 'original');
});

it('all services sets the business default while supporting active service exclusions', async () => {
  render(<BookingRequirementsEditor />);
  fireEvent.click(await screen.findByRole('button', { name: /add information/i }));
  const drawer = screen.getByRole('dialog');

  expect(within(drawer).getByRole('radio', { name: /all services/i })).toBeChecked();

  fireEvent.change(within(drawer).getByRole('textbox', { name: 'Name' }), { target: { value: 'Access instructions' } });
  fireEvent.click(within(drawer).getByText('Service-specific exceptions'));
  fireEvent.change(within(drawer).getByRole('combobox', { name: 'Service' }), { target: { value: '2' } });
  const exceptions = within(within(drawer).getByText('Service-specific exceptions').closest('details')!);
  fireEvent.click(exceptions.getByRole('radio', { name: /required only when a condition is met/i }));
  fireEvent.click(within(drawer).getByRole('checkbox', { name: 'Collect for this service' }));
  fireEvent.click(within(drawer).getByRole('button', { name: 'Save' }));

  const row = screen.getByText('Access instructions').closest('li')!;

  expect(within(row).getByText('All services by default')).toBeVisible();
  expect(within(row).getByText('Consultation (General), Follow-up')).toBeVisible();

  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await screen.findByText('Changes saved.');
  const draft = save.mock.calls[0]![0] as { entities: Record<string, { applicable?: boolean }>; service_overrides: unknown };
  const key = Object.keys(draft.entities).find(name => name.startsWith('requirement_access_instructions_'))!;

  expect(draft.entities[key]?.applicable).not.toBe(false);
  expect(draft.service_overrides).toEqual({
    ...configuration.service_overrides,
    2: { ...configuration.service_overrides['2'], [key]: { applicable: false } },
  });
});

it.each([false, true])('handles an incomplete exception when reselected is %s', async (reselect) => {
  const existing = { applicable: true, required: true, availability_criteria: true };
  read.mockResolvedValue({
    ok: true,
    data: {
      ...snapshot,
      entity_configuration: {
        ...configuration,
        service_overrides: {
          ...configuration.service_overrides,
          1: { ...configuration.service_overrides['1'], shared_service_field: existing },
        },
      },
    },
  });
  render(<BookingRequirementsEditor />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit Shared service field' }));
  const drawer = screen.getByRole('dialog');
  const controls = within(drawer);
  fireEvent.click(controls.getByText('Service-specific exceptions'));
  const exceptions = within(controls.getByText('Service-specific exceptions').closest('details')!);
  const service = exceptions.getByRole('combobox', { name: 'Service' });
  fireEvent.change(service, { target: { value: '1' } });
  fireEvent.click(exceptions.getByRole('radio', { name: /required only when a condition is met/i }));
  const consultation = controls.getByRole('checkbox', { name: 'Consultation (General)' });
  fireEvent.click(consultation);

  if (reselect) {
    fireEvent.click(consultation);
    fireEvent.change(service, { target: { value: '1' } });

    expect(exceptions.getByRole('radio', { name: /required only when a condition is met/i })).toBeChecked();

    fireEvent.click(controls.getByRole('button', { name: 'Save' }));

    expect(controls.getByRole('alert')).toHaveTextContent('Select at least one answer for each condition.');

    fireEvent.click(consultation);
  }

  fireEvent.click(controls.getByRole('button', { name: 'Save' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await screen.findByText('Changes saved.');

  expect(save).toHaveBeenCalledWith(expect.objectContaining({
    service_overrides: {
      ...configuration.service_overrides,
      1: {
        ...configuration.service_overrides['1'],
        shared_service_field: { required: true, availability_criteria: true },
      },
    },
  }), 'original');
});

it.each([
  ['Yes or no', 'boolean'],
  ['Whole number', 'integer'],
  ['Decimal', 'decimal'],
  ['Money', 'money'],
  ['Calendar date', 'calendar_date'],
])('publishes %s only on selected non-scheduled services', async (label, kind) => {
  render(<BookingRequirementsEditor />);
  fireEvent.change(await screen.findByRole('combobox', { name: 'Cleaning' }), { target: { value: 'information' } });
  fireEvent.click(screen.getByRole('button', { name: /add information/i }));
  const drawer = within(screen.getByRole('dialog'));
  fireEvent.change(drawer.getByRole('textbox', { name: 'Name' }), { target: { value: 'Details' } });
  fireEvent.click(drawer.getByRole('button', { name: label }));

  expect(drawer.getByRole('checkbox', { name: 'Consultation (General)' })).toBeDisabled();

  fireEvent.click(drawer.getByRole('checkbox', { name: 'Cleaning' }));
  if (kind === 'money') {
    fireEvent.change(drawer.getByRole('combobox', { name: 'Currency' }), { target: { value: 'EUR' } });
  }
  if (kind === 'integer' || kind === 'decimal') {
    fireEvent.change(drawer.getByRole('textbox', { name: 'Unit (optional)' }), { target: { value: 'kg' } });
  }
  fireEvent.click(drawer.getByRole('button', { name: 'Save' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await screen.findByText('Changes saved.');
  const [document, revision, changes] = save.mock.calls[0]!;
  const { entities, service_overrides } = document as { entities: Record<string, unknown>; service_overrides: Record<string, unknown> };
  const key = Object.keys(entities).find(name => name.startsWith('requirement_details_'))!;

  expect(document).toMatchObject({ schema_version: 2 });
  expect(revision).toBe('original');
  expect(changes).toEqual([{ service_id: 2, completion_operation: 'information' }]);
  expect(entities[key]).not.toHaveProperty('role');
  expect(entities[key]).toMatchObject({
    type: kind,
    applicable: false,
    ...(kind === 'money' ? { currency: 'EUR' } : {}),
    ...(['integer', 'decimal'].includes(kind!) ? { unit: 'kg' } : {}),
  });
  expect(service_overrides[2]).toMatchObject({ [key]: { applicable: true } });
});

it.each(['rename', 'exclude', 'restore'])('preserves a v2 selection marker only for an uninterrupted assignment on %s', async (action) => {
  const rule = { applicable: true, applicable_when: { patient_type: ['New patient'] }, activate_on_selection: true };
  read.mockResolvedValue({
    ok: true,
    data: {
      ...snapshot,
      services: [{ id: 1, name: 'Consultation', category: null, completion_operation: 'information' }],
      entity_configuration: {
        ...configuration,
        entities: {
          ...configuration.entities,
          patient_type: { ...configuration.entities.patient_type, role: 'booking_subject' },
          shared_service_field: { type: 'text', role: 'booking_subject', applicable: true },
        },
        schema_version: 2,
        service_overrides: { 1: { shared_service_field: rule } },
      },
    },
  });
  render(<BookingRequirementsEditor />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit Shared service field' }));
  const drawer = within(screen.getByRole('dialog'));
  fireEvent.change(drawer.getByRole('textbox', { name: 'Name' }), { target: { value: 'Changed' } });
  fireEvent.click(drawer.getByText('Service-specific exceptions'));
  fireEvent.change(drawer.getByRole('combobox', { name: 'Service' }), { target: { value: '1' } });

  const marker = { name: /activate this optional component/i };

  expect(drawer.getByRole('checkbox', marker)).toBeChecked();

  if (action !== 'rename') {
    const collect = drawer.getByRole('checkbox', { name: 'Collect for this service' });
    fireEvent.click(collect);

    expect(drawer.queryByRole('checkbox', marker)).not.toBeInTheDocument();

    if (action === 'restore') {
      fireEvent.click(collect);

      expect(drawer.getByRole('checkbox', marker)).not.toBeChecked();
    }
  }

  fireEvent.click(drawer.getByRole('button', { name: 'Save' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await screen.findByText('Changes saved.');

  expect(save).toHaveBeenCalledWith(expect.objectContaining({
    schema_version: 2,
    service_overrides: { 1: { shared_service_field: action === 'rename'
      ? rule
      : { applicable_when: rule.applicable_when, ...(action === 'exclude' ? { applicable: false } : {}) } } },
  }), 'original', [], 2);
});

it('edits the canonical choice on its published service only', async () => {
  loadImage.mockResolvedValue({ success: true, image: null, revision: null });
  render(<BookingRequirementsEditor />);
  const select = await screen.findByLabelText(/Option images/);
  fireEvent.change(select, { target: { value: JSON.stringify([1, 'New patient']) } });
  await waitFor(() => expect(loadImage).toHaveBeenCalledWith(1, {
    fieldName: 'patient_type', optionValue: 'New patient', publicationRevision: 'original',
  }));
  expect(save).not.toHaveBeenCalled();
});

// ADR-011 P3-4: service assistance mandates (O-2) and committed enum values (O-3).
// The exact wire payload is mirrored in the campaign fixture p3-4-payload.json for a Core validate_publication test.
const assisted = {
  ...configuration,
  entities: {
    ...configuration.entities,
    patient_type: { type: 'enum', values: [{ value: 'New patient', committed: true }, { value: 'Existing patient' }] },
  },
  service_assistance: { 1: { human_control: 'conversation' }, 99: { human_control: 'action' } },
};

it('preserves mandates, including a retired service, and committed values across an unrelated edit at schema version 1', async () => {
  read.mockResolvedValue({ ok: true, data: { ...snapshot, entity_configuration: assisted } });
  render(<BookingRequirementsEditor />);

  expect(await screen.findByRole('combobox', { name: 'Chat handling for Consultation (General)' })).toHaveValue('conversation');
  expect(screen.getByRole('combobox', { name: 'Chat handling for Cleaning' })).toHaveValue('');

  fireEvent.click(screen.getByRole('button', { name: 'Delete Shared service field' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await screen.findByText('Changes saved.');
  const { shared_service_field: _removed, ...entities } = assisted.entities;

  expect(save).toHaveBeenCalledWith({
    ...assisted,
    entities,
    service_overrides: { 1: { patient_name: { required: true } } },
  }, 'original');
});

it('never writes an empty mandate map', async () => {
  read.mockResolvedValue({ ok: true, data: { ...snapshot, entity_configuration: { ...configuration, service_assistance: {} } } });
  render(<BookingRequirementsEditor />);
  fireEvent.click(await screen.findByRole('button', { name: 'Delete Shared service field' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await screen.findByText('Changes saved.');

  expect(save.mock.calls[0]?.[0]).not.toHaveProperty('service_assistance');
});

it('saves the exact chat handling wire shape and removes a mandate reset to the default', async () => {
  render(<BookingRequirementsEditor />);
  const cleaning = await screen.findByRole('combobox', { name: 'Chat handling for Cleaning' });
  const consultation = screen.getByRole('combobox', { name: 'Chat handling for Consultation (General)' });
  const fieldset = cleaning.closest('fieldset')!;

  for (const select of within(fieldset).getAllByRole('combobox')) {
    expect(within(select).getAllByRole('option').map(option => [option.getAttribute('value'), option.textContent])).toEqual([
      ['', 'AI assistant (default)'],
      ['conversation', 'Staff handle every conversation about this service'],
      ['action', 'Staff complete bookings and changes for this service'],
    ]);
  }

  expect(fieldset).not.toHaveTextContent(/condition|satisf|approved/i);

  fireEvent.change(cleaning, { target: { value: 'action' } });
  fireEvent.change(consultation, { target: { value: 'conversation' } });
  fireEvent.change(consultation, { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await screen.findByText('Changes saved.');

  expect(save).toHaveBeenCalledWith({ ...configuration, service_assistance: { 2: { human_control: 'action' } } }, 'original');

  fireEvent.change(cleaning, { target: { value: '' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await waitFor(() => expect(save).toHaveBeenCalledTimes(2));

  expect(save.mock.calls[1]).toEqual([configuration, 'b12889ff-8518-4f4d-8ed3-77cc297b61ee']);
});

it('marks and unmarks an honoured term without changing the schema version', async () => {
  read.mockResolvedValue({ ok: true, data: { ...snapshot, entity_configuration: assisted } });
  render(<BookingRequirementsEditor />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit Patient type' }));
  const drawer = within(screen.getByRole('dialog'));
  const first = drawer.getByRole('checkbox', { name: 'Honoured term for answer option 1' });
  const second = drawer.getByRole('checkbox', { name: 'Honoured term for answer option 2' });

  expect(first).toBeChecked();
  expect(second).not.toBeChecked();
  expect(first.closest('label')).toHaveTextContent(/^Honoured term: your business commits to this choice for the booked service$/);
  expect(first.closest('label')).not.toHaveTextContent(/condition|satisf|approved/i);

  fireEvent.click(first);
  fireEvent.click(second);
  fireEvent.click(drawer.getByRole('button', { name: 'Save' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  await screen.findByText('Changes saved.');
  const [document, revision, ...rest] = save.mock.calls[0] as [{ entities: Record<string, { values?: unknown }> }, ...unknown[]];

  expect(revision).toBe('original');
  expect(rest).toEqual([]);
  expect(document).toMatchObject({ schema_version: 1, service_assistance: assisted.service_assistance });
  expect(document.entities.patient_type?.values).toStrictEqual([
    { value: 'New patient' },
    { value: 'Existing patient', committed: true },
  ]);
});
