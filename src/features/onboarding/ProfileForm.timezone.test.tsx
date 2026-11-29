// @vitest-environment jsdom

import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ENABLED_COUNTRIES } from '@/config/countries';

import ProfileForm, { type ProfileFormData } from './ProfileForm';

const initialData: ProfileFormData = {
  businessType: 'company',
  businessName: 'Example Studio',
  businessCategory: '',
  businessPhone: '',
  businessAbout: '',
  country: 'GB',
};

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  return () => vi.restoreAllMocks();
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

  it('automatically selects the only timezone and updates choices on country change', () => {
    const onChange = vi.fn();
    render(<ProfileForm initialData={initialData} mode="onboarding" onChange={onChange} />);
    const country = screen.getByLabelText('Country');
    const timezone = screen.getByLabelText('Business timezone');

    expect(timezone).toHaveValue('Europe/London');
    expect(timezone).toBeDisabled();
    fireEvent.change(country, { target: { value: 'US' } });
    expect(timezone).toBeEnabled();
    expect(timezone).toHaveValue('');
    expect(within(timezone).getByRole('option', { name: 'Los Angeles' })).toBeInTheDocument();
    expect(within(timezone).queryByRole('option', { name: 'London' })).not.toBeInTheDocument();

    fireEvent.change(timezone, { target: { value: 'America/Los_Angeles' } });
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({
      country: 'US',
      timezone: 'America/Los_Angeles',
    }));

    fireEvent.change(country, { target: { value: 'SG' } });
    expect(timezone).toHaveValue('Asia/Singapore');
    expect(timezone).toBeDisabled();
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({
      country: 'SG',
      timezone: 'Asia/Singapore',
    }));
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
