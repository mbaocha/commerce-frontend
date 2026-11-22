import { beforeEach, describe, expect, it, vi } from 'vitest';

import { saveAvailabilitySettingsAction } from '@/app/actions/availability-settings';
import { buildDefaultAvailabilityConfig } from '@/services/availabilitySettings';

vi.mock('@/utils/organization', () => ({
  getOrganization: vi.fn(),
}));

vi.mock('@/services/availabilitySettings', () => ({
  buildDefaultAvailabilityConfig: vi.fn(),
  getAvailabilitySettings: vi.fn(),
  saveAvailabilitySettings: vi.fn(),
}));

const { getOrganization } = await import('@/utils/organization');
const { getAvailabilitySettings, saveAvailabilitySettings } = await import('@/services/availabilitySettings');

const basePayload = {
  businessHours: [{
    dayOfWeek: 1,
    isOpen: true,
    startTime: '09:00',
    endTime: '17:00',
  }],
  bookingRules: {
    earliestBookingValue: 2,
    earliestBookingUnit: 'hours' as const,
    latestBookingValue: 30,
    latestBookingUnit: 'days' as const,
  },
  cancellationRules: {
    policy: 'free' as const,
    timeLimit: 24,
    refundPercentage: 100,
    reschedulingPolicy: 'allowed' as const,
    reschedulingTimeLimit: 4,
  },
};

describe('saveAvailabilitySettingsAction — service payment hold', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getOrganization).mockResolvedValue({ id: 42 } as never);
    vi.mocked(buildDefaultAvailabilityConfig).mockReturnValue({
      business_hours: [],
      booking_rules: { earliestBookingHours: 2, latestBookingHours: 720 },
      cancellation_rules: { refundType: 'free', cancelBeforeHours: 24, refundPercent: 100 },
      rescheduling_policy: { type: 'always' },
    });
    vi.mocked(getAvailabilitySettings).mockResolvedValue({
      id: 'settings-1',
      organizationId: 42,
      config: {
        business_hours: [{ dayOfWeek: 0, isOpen: false, startTime: '09:00', endTime: '17:00' }],
        booking_rules: { earliestBookingHours: 1, latestBookingHours: 48 },
        cancellation_rules: { refundType: 'partial', cancelBeforeHours: 12, refundPercent: 50 },
        rescheduling_policy: { type: 'allowed_until', rescheduleBeforeHours: 6 },
        hotel_settings: {
          checkInTime: '15:00',
          checkOutTime: '11:00',
          blackoutDates: [],
        },
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    vi.mocked(saveAvailabilitySettings).mockResolvedValue({} as never);
  });

  it('rejects invalid administrator hold values without clamping', async () => {
    const result = await saveAvailabilitySettingsAction({
      ...basePayload,
      servicePaymentSettings: { serviceBookingHoldMinutes: 0 },
    });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/greater than zero/i);
    expect(saveAvailabilitySettings).not.toHaveBeenCalled();
  });

  it('persists validated hold minutes while preserving unrelated configuration', async () => {
    const result = await saveAvailabilitySettingsAction({
      ...basePayload,
      servicePaymentSettings: { serviceBookingHoldMinutes: 30 },
    });

    expect(result.success).toBe(true);
    expect(saveAvailabilitySettings).toHaveBeenCalledWith(42, expect.objectContaining({
      hotel_settings: expect.objectContaining({
        checkInTime: '15:00',
        checkOutTime: '11:00',
      }),
      service_payment_settings: {
        serviceBookingHoldMinutes: 30,
      },
      cancellation_rules: expect.objectContaining({
        refundType: 'free',
      }),
    }));
  });
});
