// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { eq } from 'drizzle-orm';
import { createElement } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

import GeneralAvailabilityForm from '@/features/onboarding/GeneralAvailabilityForm';
import { db } from '@/libs/DB';
import { availabilitySettingsSchema, organizationsSchema } from '@/models/Schema';
import { getAvailabilitySettings } from '@/services/availabilitySettings';
import { createServiceBookingDbFixture } from '@/services/serviceBookingDbFixture';

const { auth } = vi.hoisted(() => ({ auth: vi.fn() }));

vi.mock('@clerk/nextjs/server', () => ({ auth }));
vi.mock('@/app/actions/holidays', () => ({
  loadHolidays: async () => ({ success: true, data: [] }),
  saveHolidays: async () => ({ success: true }),
}));
vi.mock('@/app/actions/staff', () => ({
  loadStaff: async () => ({ success: true, data: [] }),
  saveStaff: async () => ({ success: true }),
}));

const organizations: number[] = [];

afterEach(async () => {
  cleanup();
  for (const id of organizations.splice(0)) {
    await db.delete(organizationsSchema).where(eq(organizationsSchema.id, id));
  }
});

it.skipIf(process.env.RUN_EXACT_CREATE_DB_TESTS !== '1')(
  'saves and reloads zero cancellation values and unconditional customer rescheduling denial in settings',
  async () => {
    const { payload: { organizationId } } = await createServiceBookingDbFixture(organizations);
    const [organization] = await db.select({ userId: organizationsSchema.userId })
      .from(organizationsSchema)
      .where(eq(organizationsSchema.id, organizationId));
    auth.mockResolvedValue({ userId: organization!.userId, orgId: null });

    const settings = await getAvailabilitySettings(organizationId);
    await db.update(availabilitySettingsSchema)
      .set({
        config: {
          ...settings!.config,
          cancellation_rules: { refundType: 'partial', cancelBeforeHours: 24, refundPercent: 30 },
          rescheduling_policy: { type: 'always', rescheduleBeforeHours: -1 },
        },
      })
      .where(eq(availabilitySettingsSchema.organizationId, organizationId));

    const editor = render(createElement(GeneralAvailabilityForm, { mode: 'settings' }));
    const refund = await screen.findByRole('spinbutton', { name: 'Refund percentage' });
    const cutoff = screen.getByRole('spinbutton', { name: 'Cancellation time limit in hours' });

    expect(cutoff).toHaveValue(24);
    expect(refund).toHaveValue(30);

    fireEvent.change(cutoff, { target: { value: '0' } });
    fireEvent.change(refund, { target: { value: '0' } });

    const hours = { name: 'Rescheduling time limit in hours' };
    const denial = { name: 'Customer rescheduling is never allowed' };

    expect(screen.getByRole('radio', { name: 'Rescheduling always allowed' })).toBeChecked();
    expect(screen.queryByRole('spinbutton', hours)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('radio', { name: 'Rescheduling allowed until time limit' }));

    expect(screen.getByRole('spinbutton', hours)).toHaveValue(-1);

    const save = screen.getByRole('button', { name: 'Save all changes' });
    fireEvent.click(save);

    expect(screen.getByRole('spinbutton', hours)).toHaveAttribute('aria-invalid', 'true');

    fireEvent.click(screen.getByRole('radio', denial));

    expect(screen.queryByRole('spinbutton', hours)).not.toBeInTheDocument();

    fireEvent.click(save);

    expect(await screen.findByRole('status')).toHaveTextContent('All settings saved successfully');
    expect((await getAvailabilitySettings(organizationId))?.config).toMatchObject({
      cancellation_rules: { refundType: 'partial', cancelBeforeHours: 0, refundPercent: 0 },
      rescheduling_policy: { type: 'not_allowed' },
    });

    editor.unmount();
    render(createElement(GeneralAvailabilityForm, { mode: 'settings' }));

    expect(await screen.findByRole('spinbutton', { name: 'Refund percentage' })).toHaveValue(0);
    expect(screen.getByRole('spinbutton', { name: 'Cancellation time limit in hours' })).toHaveValue(0);
    expect(screen.getByText(/0% refund eligibility when canceled at least 0 hours before the appointment/))
      .toBeInTheDocument();
    expect(screen.getByRole('radio', denial)).toBeChecked();
    expect(screen.getByText(/Customers cannot reschedule their appointment/)).toBeInTheDocument();
    expect(screen.queryByRole('spinbutton', hours)).not.toBeInTheDocument();
  },
);
