// @vitest-environment jsdom

import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ENABLED_COUNTRIES } from '@/config/countries';

import ProfileForm, { type ProfileFormData } from './ProfileForm';

const loadOrganization = vi.hoisted(() => vi.fn());
vi.mock('@/app/actions/organization', () => ({ loadOrganization }));

const initialData: ProfileFormData = {
  businessType: 'company',
  businessName: 'Example Studio',
  businessCategory: '',
  businessPhone: '',
  businessAbout: '',
  country: 'GB',
};

beforeEach(() => {
  loadOrganization.mockReset();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  return () => vi.restoreAllMocks();
});

it('waits for the stored profile before showing inputs in Settings', async () => {
  loadOrganization.mockResolvedValue({
    success: true,
    data: { ...initialData, id: 42, businessCategoryId: 'dental', businessAbout: 'Stored description' },
  });
  render(<ProfileForm mode="settings" />);

  expect(screen.getByRole('status')).toHaveTextContent('Loading profile');
  expect(screen.queryByLabelText('Business Name')).not.toBeInTheDocument();
  expect(await screen.findByLabelText('Business Name')).toHaveValue('Example Studio');
  expect(screen.getByLabelText('Tell us about your business')).toHaveValue('Stored description');
});

it('shows a load error without suggesting the profile is empty', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  loadOrganization.mockResolvedValue({ success: false, error: 'Failed to load profile data' });
  render(<ProfileForm mode="settings" />);

  expect(await screen.findByRole('alert')).toHaveTextContent('Failed to load profile data');
  expect(screen.queryByLabelText('Business Name')).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Save Changes' })).not.toBeInTheDocument();
});

describe('business timezone selection', () => {
  it('supports every enabled country with IANA zones recognized by Intl', () => {
    for (const { timezones } of ENABLED_COUNTRIES) {
      expect(timezones.length).toBeGreaterThan(0);

      for (const timeZone of timezones) {
        expect(() => new Intl.DateTimeFormat('en', { timeZone })).not.toThrow();
      }
    }
  });

  it('shows timezone choices only for onboarding countries with multiple zones', () => {
    const onChange = vi.fn();
    render(<ProfileForm initialData={initialData} mode="onboarding" onChange={onChange} />);
    const country = screen.getByLabelText('Country');

    expect(screen.queryByLabelText('Business timezone')).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Tell us about your business'), {
      target: { value: 'Example description' },
    });

    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({
      country: 'GB',
      timezone: 'Europe/London',
    }));

    fireEvent.change(country, { target: { value: 'US' } });
    const timezone = screen.getByLabelText('Business timezone');

    expect(timezone).toBeEnabled();
    expect(timezone).toHaveValue('');
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({
      country: 'US',
      timezone: '',
    }));
    expect(within(timezone).getByRole('option', { name: 'Los Angeles' })).toBeInTheDocument();
    expect(within(timezone).queryByRole('option', { name: 'London' })).not.toBeInTheDocument();

    fireEvent.change(timezone, { target: { value: 'America/Los_Angeles' } });

    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({
      country: 'US',
      timezone: 'America/Los_Angeles',
    }));

    fireEvent.change(country, { target: { value: 'SG' } });

    expect(screen.queryByLabelText('Business timezone')).not.toBeInTheDocument();
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({
      country: 'SG',
      timezone: 'Asia/Singapore',
    }));
  });

  it('preserves a saved timezone when onboarding hides the selector', () => {
    const onChange = vi.fn();
    render(<ProfileForm initialData={{ ...initialData, timezone: 'UTC' }} mode="onboarding" onChange={onChange} />);

    expect(screen.queryByLabelText('Business timezone')).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Tell us about your business'), {
      target: { value: 'Example description' },
    });

    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({
      country: 'GB',
      timezone: 'UTC',
    }));
  });

  it('shows the only supported timezone in business settings', () => {
    render(<ProfileForm initialData={initialData} mode="settings" />);
    const timezone = screen.getByLabelText('Business timezone');

    expect(timezone).toHaveValue('Europe/London');
    expect(timezone).toBeDisabled();
  });

  it.each(['America/Vancouver', 'US/Pacific'])('preserves a saved profile timezone %s', async (saved) => {
    const onSubmit = vi.fn();
    render(<ProfileForm initialData={{ ...initialData, country: 'CA', timezone: saved }} onSubmit={onSubmit} />);
    const timezone = screen.getByLabelText('Business timezone');

    expect(timezone).toHaveValue(saved);
    expect(within(timezone).getByRole('option', { name: 'Toronto' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));

    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ timezone: saved }));
    expect(await screen.findByText(/Saved successfully/)).toBeInTheDocument();
  });
});
