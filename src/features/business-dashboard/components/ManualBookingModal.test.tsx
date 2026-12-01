import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import type { ManualBookingForm } from '../business-dashboard.types';
import { ManualBookingModal } from './ManualBookingModal';

vi.mock('./RecordPaymentModal', () => ({ RecordPaymentModal: () => null }));

function openBooking(bookingType: ManualBookingForm['bookingType']) {
  const form: ManualBookingForm = {
    bookingType,
    customerName: '',
    serviceName: '',
    staffName: '',
    time: '',
    roomType: '',
    checkIn: '',
    checkOut: '',
    totalPrice: '',
    amountPaid: '',
    status: 'upcoming',
    adults: 1,
    children: 0,
    selectedExtras: [],
  };
  render(
    <ManualBookingModal
      isOpen
      form={form}
      availability={{ serviceSlots: [], roomConflicts: [] }}
      serviceOptions={[]}
      staffOptions={[]}
      roomOptions={[]}
      isHospitality={bookingType === 'room'}
      roomMeta={null}
      extras={[]}
      selectedExtras={[]}
      maxGuests={null}
      onChange={vi.fn()}
      onClose={vi.fn()}
      onSubmit={vi.fn()}
    />,
  );
}

it('exposes visible service-booking labels and the selected status to assistive technology', () => {
  openBooking('service');

  expect(screen.getByRole('dialog', { name: 'Manual Booking' })).toHaveAccessibleDescription(/log a booking override/i);

  expect(screen.getByLabelText(/contact name/i)).toBeVisible();
  expect(screen.getByLabelText(/booking for/i)).toBeVisible();
  expect(screen.getByLabelText(/email/i)).toBeVisible();
  expect(screen.getByLabelText('Customer phone number')).toBeVisible();
  expect(screen.getByLabelText('Service name')).toBeVisible();
  expect(screen.getByLabelText('Staff member')).toBeVisible();
  expect(screen.getByLabelText('Time slot')).toBeVisible();
  expect(screen.getByLabelText('Total price')).toBeVisible();
  expect(screen.getByRole('group', { name: 'Status' })).toBeVisible();
  expect(screen.getByRole('button', { name: 'upcoming' })).toHaveAttribute('aria-pressed', 'true');
});

it('associates visible room and date labels with the room booking controls', () => {
  openBooking('room');

  expect(screen.getByLabelText(/customer name/i)).toBeVisible();
  expect(screen.getByLabelText('Room type')).toBeVisible();
  expect(screen.getByLabelText('Check-in')).toHaveAttribute('type', 'date');
  expect(screen.getByLabelText('Check-out')).toHaveAttribute('type', 'date');
});
