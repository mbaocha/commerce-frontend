import { describe, expect, it } from 'vitest';

import { parseStoredBookingSubject, projectPublicBookedFor } from '@/libs/validation/bookedFor';
import { resolveServiceRecipient } from '@/services/serviceRecipient';

/**
 * Confirmation messages use contact (customer) for ownership and
 * service_recipient_name for display when booking for someone else.
 * This mirrors getBookingConfirmation without DB access.
 */
function buildRecipientLabels(input: {
  bookingType: 'service' | 'room';
  customerName: string;
  serviceRecipientName?: string;
  bookedFor?: { name: string } | null;
}) {
  const isService = input.bookingType === 'service';
  const recipientName = isService
    ? (input.serviceRecipientName ?? input.customerName)
    : input.customerName;

  return {
    customer_name: input.customerName,
    service_recipient_name: isService ? recipientName : undefined,
    booked_for: isService
      ? (input.bookedFor ? { name: input.bookedFor.name } : null)
      : undefined,
    displayLabel: isService ? 'Service for' : 'Customer',
    displayName: recipientName,
  };
}

describe('booking confirmation recipient vs contact', () => {
  it('keeps customer_name as contact for service bookings booked for another person', () => {
    const labels = buildRecipientLabels({
      bookingType: 'service',
      customerName: 'Jane Parent',
      serviceRecipientName: 'Maya Mbaocha',
      bookedFor: { name: 'Maya Mbaocha' },
    });

    expect(labels.customer_name).toBe('Jane Parent');
    expect(labels.service_recipient_name).toBe('Maya Mbaocha');
    expect(labels.displayName).toBe('Maya Mbaocha');
    expect(labels.booked_for).toEqual({ name: 'Maya Mbaocha' });
  });

  it('uses contact as recipient for self-booking', () => {
    const labels = buildRecipientLabels({
      bookingType: 'service',
      customerName: 'Jane Parent',
    });

    expect(labels.customer_name).toBe('Jane Parent');
    expect(labels.service_recipient_name).toBe('Jane Parent');
  });

  it('does not apply service recipient label to room bookings', () => {
    const labels = buildRecipientLabels({
      bookingType: 'room',
      customerName: 'Jane Parent',
      serviceRecipientName: 'Should Be Ignored',
    });

    expect(labels.displayLabel).toBe('Customer');
    expect(labels.displayName).toBe('Jane Parent');
    expect(labels.service_recipient_name).toBeUndefined();
  });

  it('never dumps arbitrary subject properties into confirmation fields', () => {
    const stored = parseStoredBookingSubject({
      name: 'Maya Mbaocha',
      date_of_birth: '2019-05-10',
      registration_number: 'AB12 CDE',
    });
    const publicProjection = projectPublicBookedFor(stored);
    const recipient = resolveServiceRecipient({
      bookingType: 'service',
      bookedFor: stored,
      contactName: 'Jane Parent',
    });

    const labels = buildRecipientLabels({
      bookingType: 'service',
      customerName: 'Jane Parent',
      serviceRecipientName: recipient.name,
      bookedFor: publicProjection,
    });

    expect(labels.booked_for).toEqual({ name: 'Maya Mbaocha' });
    expect(labels.booked_for).not.toHaveProperty('date_of_birth');
    expect(labels.booked_for).not.toHaveProperty('registration_number');
    expect(labels.service_recipient_name).toBe('Maya Mbaocha');
  });

  it('does not expose non-person subjects via confirmation person fields', () => {
    const stored = parseStoredBookingSubject({
      registration_number: 'AB12 CDE',
    });
    const publicProjection = projectPublicBookedFor(stored);
    const recipient = resolveServiceRecipient({
      bookingType: 'service',
      bookedFor: stored,
      contactName: 'Jane Parent',
    });

    expect(publicProjection).toBeNull();
    expect(recipient.name).toBe('Jane Parent');
    expect(recipient.source).toBe('contact');
  });
});
