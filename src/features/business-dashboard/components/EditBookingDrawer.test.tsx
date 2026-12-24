import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { getBookingPayments, reversePayment } from '@/app/actions/dashboard';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';

import { EditBookingDrawer, type SchedulerBooking } from './EditBookingDrawer';

vi.mock('@/app/actions/dashboard', () => ({
  getBookingPayments: vi.fn(async () => ({ success: true, data: [] })),
  getBookingRefundRecords: async () => ({ success: true, data: [] }),
  getBookingRefundTotals: async () => ({ success: true, data: null }),
  reversePayment: vi.fn(),
}));
vi.mock('@/app/actions/users', () => ({ getUsersInfo: vi.fn() }));
vi.mock('@/app/actions/booking-documents', () => ({ loadBookingDocuments: async () => null, removeBookingDocument: vi.fn() }));

vi.mock('./RecordPaymentModal', () => ({
  RecordPaymentModal: ({ isOpen, balanceDue, onRecord }: {
    isOpen: boolean;
    balanceDue: number;
    onRecord: (payload: { amount: number; paymentMethod: string }) => Promise<void>;
  }) => (
    <Dialog open={isOpen}>
      <DialogContent>
        <DialogTitle>Record Payment</DialogTitle>
        <DialogDescription>
          Balance due
          {balanceDue}
        </DialogDescription>
        <button type="button" onClick={() => void onRecord({ amount: 10, paymentMethod: 'cash' })}>
          Pay against
          {' '}
          {balanceDue}
        </button>
      </DialogContent>
    </Dialog>
  ),
}));

const booking: SchedulerBooking = {
  id: 'upcoming-42',
  bookingId: 42,
  bookingType: 'service',
  start: new Date('2031-01-07T10:00:00Z'),
  updatedAt: new Date('2031-01-01T09:00:00Z'),
  dateKey: '2031-01-07',
  dateLabel: 'Tue, Jan 7',
  timeLabel: '10:00 AM',
  groupKey: '2031-01-07T10:00Z',
  status: 'upcoming',
  customerName: 'Maya',
  contactName: 'Maya',
  customerPhone: '+447700900001',
  serviceName: 'Consultation',
  staffName: 'Jo',
  paidAmount: 0,
  totalAmount: 60,
  balanceDue: 60,
  notes: 'Original note',
};

afterEach(() => vi.restoreAllMocks());

it('displays a booking-only phone separately for a customer with no canonical contacts', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  render(
    <EditBookingDrawer
      isOpen
      organizationId={1}
      booking={{ ...booking, customerEmail: null, customerPhone: null, bookingContactPhone: '+447700900003' }}
      onClose={vi.fn()}
      onSubmit={vi.fn()}
      onReload={vi.fn()}
      isSaving={false}
      serviceOptions={['Consultation']}
      staffOptions={['Jo']}
      roomOptions={[]}
      roomPricing={{}}
      roomExtras={[]}
      isHospitality={false}
    />,
  );

  // Let the drawer's lookups settle.
  await act(async () => {});

  expect(screen.getByText('+447700900003')).toBeInTheDocument();
  expect(screen.queryByDisplayValue('+447700900003')).not.toBeInTheDocument();
});

it('blocks stale drafts through refreshes until the explicitly reloaded snapshot is displayed', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const refreshed: SchedulerBooking = {
    ...booking,
    start: new Date('2031-01-07T11:00:00Z'),
    updatedAt: new Date('2031-01-02T09:00:00Z'),
    notes: 'Current note',
  };
  const later = {
    ...refreshed,
    updatedAt: new Date('2031-01-03T09:00:00Z'),
    notes: 'Later note',
  };
  const onSubmit = vi.fn().mockResolvedValueOnce({ stale: true }).mockResolvedValue({ stale: false });
  const onReload = vi.fn()
    .mockResolvedValueOnce({ booking: refreshed, timezone: 'UTC' })
    .mockResolvedValueOnce({ booking: later, timezone: 'UTC' });
  const props = {
    isOpen: true,
    organizationId: 1,
    onClose: vi.fn(),
    onSubmit,
    onReload,
    isSaving: false,
    serviceOptions: ['Consultation'],
    staffOptions: ['Jo'],
    roomOptions: [],
    roomPricing: {},
    roomExtras: [],
    isHospitality: false,
  };
  const save = () => screen.getByRole('button', { name: 'Save Changes' });
  const reload = () => screen.getByRole('button', { name: 'Reload booking for review' });
  const notes = () => screen.getByPlaceholderText('Internal notes about this booking');
  const { rerender } = render(<EditBookingDrawer {...props} booking={booking} />);

  fireEvent.change(notes(), { target: { value: 'Stale draft' } });
  fireEvent.click(save());
  await waitFor(() => expect(save()).toBeDisabled());

  expect(onSubmit).toHaveBeenNthCalledWith(1, expect.objectContaining({
    expectedRevision: booking.updatedAt!.toISOString(),
    adminNotes: 'Stale draft',
  }));
  expect(onSubmit.mock.calls[0]![0]).not.toHaveProperty('time');

  await act(async () => {
    fireEvent.click(reload());
  });

  expect(save()).toBeDisabled();
  expect(notes()).toHaveValue('Stale draft');

  rerender(<EditBookingDrawer {...props} booking={refreshed} />);

  expect(save()).toBeEnabled();
  expect(notes()).toHaveValue('Current note');
  expect(screen.getByDisplayValue('11:00')).toBeInTheDocument();

  rerender(<EditBookingDrawer {...props} booking={refreshed} timezone="America/New_York" />);

  expect(screen.getByDisplayValue('06:00')).toBeInTheDocument();
  expect(save()).toBeDisabled();

  rerender(<EditBookingDrawer {...props} booking={later} />);

  expect(save()).toBeDisabled();

  await act(async () => {
    fireEvent.click(reload());
  });

  expect(save()).toBeEnabled();
  expect(notes()).toHaveValue('Later note');

  fireEvent.change(notes(), { target: { value: 'Reviewed note' } });
  await act(async () => {
    fireEvent.click(save());
  });

  expect(onSubmit).toHaveBeenNthCalledWith(2, expect.objectContaining({
    expectedRevision: later.updatedAt.toISOString(),
    adminNotes: 'Reviewed note',
  }));
  expect(onSubmit).toHaveBeenCalledTimes(2);
});

it('submits the displayed payment revision and requires an explicit reload after a conflict', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const refreshed = {
    ...booking,
    paidAmount: 20,
    balanceDue: 40,
    updatedAt: new Date('2031-01-02T09:00:00Z'),
  };
  const onRecordPayment = vi.fn()
    .mockResolvedValueOnce({ success: false, stale: true })
    .mockResolvedValueOnce({ success: true });
  const onReload = vi.fn().mockResolvedValue({ booking: refreshed, timezone: 'UTC' });
  const props = {
    isOpen: true,
    organizationId: 1,
    onClose: vi.fn(),
    onSubmit: vi.fn(),
    onReload,
    onRecordPayment,
    isSaving: false,
    serviceOptions: ['Consultation'],
    staffOptions: ['Jo'],
    roomOptions: [],
    roomPricing: {},
    roomExtras: [],
    isHospitality: false,
  };
  const record = () => screen.getByRole('button', { name: 'Record Payment' });
  const { rerender } = render(<EditBookingDrawer {...props} booking={booking} />);

  fireEvent.click(record());
  rerender(<EditBookingDrawer {...props} booking={refreshed} />);
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Pay against 60' }));
  });

  expect(onRecordPayment).toHaveBeenNthCalledWith(1, {
    amount: 10,
    paymentMethod: 'cash',
    expectedRevision: booking.updatedAt!.toISOString(),
  });
  expect(screen.queryByText('Pay against 60')).not.toBeInTheDocument();
  expect(record()).toBeDisabled();

  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Reload booking for review' }));
  });

  expect(onReload).toHaveBeenCalledWith(booking.updatedAt!.toISOString());

  fireEvent.click(record());
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Pay against 40' }));
  });

  expect(onRecordPayment).toHaveBeenNthCalledWith(2, {
    amount: 10,
    paymentMethod: 'cash',
    expectedRevision: refreshed.updatedAt.toISOString(),
  });
});

it('keeps the revision reviewed in a reversal confirmation and requires a fresh review after a conflict', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const paid = { ...booking, paidAmount: 10, balanceDue: 50 };
  const refreshed = { ...paid, updatedAt: new Date('2031-01-02T09:00:00Z') };
  const payment = {
    id: 7,
    amount: 10,
    amountMinor: 1000,
    currency: 'GBP',
    persistedCurrency: 'GBP',
    paymentMethod: 'cash',
    paymentDate: booking.start,
    createdAt: booking.start,
    status: 'succeeded',
    stripePaymentIntentId: null,
    reference: null,
    source: null,
    reversedPaymentId: null,
    reconciliationRequired: false,
    notes: null,
    createdBy: null,
    updatedBy: null,
  };
  const evidence = {
    ...payment,
    id: 8,
    amount: 5,
    amountMinor: 500,
    persistedCurrency: null,
    paymentMethod: 'stripe',
    stripePaymentIntentId: 'pi_confirmed',
    source: 'stripe_webhook',
    reconciliationRequired: true,
  };
  const reversal = {
    ...payment,
    id: 9,
    amount: -3,
    amountMinor: -300,
    persistedCurrency: 'EUR',
    source: 'reversal',
    reversedPaymentId: 6,
  };
  vi.mocked(getBookingPayments).mockResolvedValue({ success: true, serviceMoney: undefined, data: [payment, evidence, reversal] });
  vi.mocked(reversePayment)
    .mockResolvedValueOnce({ success: false, stale: true, error: 'Booking has changed.' })
    .mockResolvedValueOnce({ success: true, data: { paidAmount: 0, balanceDue: 60, payments: [] } });
  const onReload = vi.fn().mockResolvedValue({ booking: refreshed, timezone: 'UTC' });
  const props = {
    isOpen: true,
    organizationId: 1,
    onClose: vi.fn(),
    onSubmit: vi.fn(),
    onReload,
    isSaving: false,
    serviceOptions: ['Consultation'],
    staffOptions: ['Jo'],
    roomOptions: [],
    roomPricing: {},
    roomExtras: [],
    isHospitality: false,
  };
  const { rerender } = render(<EditBookingDrawer {...props} booking={paid} />);
  const confirm = () => screen.getByRole('button', { name: 'Reverse Payment' });
  const reverse = () => screen.findByRole('button', { name: 'Reverse' });

  expect(await screen.findByText('stripe webhook')).toBeVisible();
  expect(screen.getByText('10.00 GBP')).toBeVisible();
  expect(screen.getByText('5.00 (currency unavailable)')).toBeVisible();
  expect(screen.getByText('-3.00 EUR')).toBeVisible();
  expect(screen.getAllByRole('button', { name: 'Reverse' })).toHaveLength(1);

  fireEvent.click(await reverse());
  rerender(<EditBookingDrawer {...props} booking={refreshed} />);
  await act(async () => {
    fireEvent.click(confirm());
  });

  expect(reversePayment).toHaveBeenNthCalledWith(1, paid.bookingId, payment.id, paid.updatedAt!.toISOString());
  expect(screen.queryByRole('button', { name: 'Reverse Payment' })).not.toBeInTheDocument();
  expect(await reverse()).toBeDisabled();

  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Reload booking for review' }));
  });

  expect(onReload).toHaveBeenCalledWith(paid.updatedAt!.toISOString());
  expect(await reverse()).toBeEnabled();

  fireEvent.click(await reverse());
  await act(async () => {
    fireEvent.click(confirm());
  });

  expect(reversePayment).toHaveBeenNthCalledWith(2, paid.bookingId, payment.id, refreshed.updatedAt.toISOString());
});

it('requires an authoritative reload before another service payment after an unknown outcome', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const onRecordPayment = vi.fn().mockResolvedValueOnce({ success: false, outcomeUnknown: true });
  const reloaded = { ...booking };
  const onReload = vi.fn().mockResolvedValue({ booking: reloaded, timezone: 'UTC' });
  const props = {
    isOpen: true,
    organizationId: 1,
    onClose: vi.fn(),
    onSubmit: vi.fn(),
    onReload,
    onRecordPayment,
    isSaving: false,
    serviceOptions: ['Consultation'],
    staffOptions: ['Jo'],
    roomOptions: [],
    roomPricing: {},
    roomExtras: [],
    isHospitality: false,
  };
  const record = () => screen.getByRole('button', { name: 'Record Payment' });
  const { rerender } = render(<EditBookingDrawer {...props} booking={booking} />);
  fireEvent.click(record());
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Pay against 60' }));
  });

  expect(screen.getByText(/payment outcome is unknown/i)).toBeInTheDocument();
  expect(record()).toBeDisabled();
  expect(onRecordPayment).toHaveBeenCalledTimes(1);

  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Reload booking for review' }));
  });

  expect(onReload).toHaveBeenCalledWith(undefined);

  await act(async () => {
    rerender(<EditBookingDrawer {...props} booking={reloaded} />);
  });

  expect(onRecordPayment).toHaveBeenCalledTimes(1);

  expect(record()).toBeEnabled();
});
