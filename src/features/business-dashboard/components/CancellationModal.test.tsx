import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import type { UniversalBooking } from '@/types/booking';

import { CancellationModal } from './CancellationModal';

const booking: UniversalBooking = {
  id: 42,
  bookingId: 42,
  organizationId: 1,
  customerId: 1,
  serviceId: 1,
  bookingType: 'service',
  status: 'confirmed',
  scheduledStart: new Date('2031-01-07T10:00:00Z'),
  scheduledEnd: new Date('2031-01-07T10:30:00Z'),
  totalAmount: 60,
  paidAmount: 60,
  balanceDue: 0,
  currency: 'GBP',
  metadata: {},
  createdAt: new Date('2031-01-01T09:00:00Z'),
  updatedAt: new Date('2031-01-02T09:00:00Z'),
};
const refreshed = {
  ...booking,
  updatedAt: new Date('2031-01-03T09:00:00Z'),
  scheduledStart: new Date('2031-01-08T10:00:00Z'),
};
const quote = (snapshot: UniversalBooking) => Response.json({
  data: { can_cancel: true, provider_revision: snapshot.updatedAt.toISOString() },
});
const submit = () => screen.getByRole('button', { name: 'Cancel Booking' });
const chooseReason = () => fireEvent.change(screen.getByLabelText(/reason for cancellation/i), {
  target: { value: 'customer_requested' },
});

afterEach(() => vi.unstubAllGlobals());

it('blocks a mismatched display and quote until a fresh booking and its quote are displayed', async () => {
  let resolveQuote!: (response: Response) => void;
  const fetch = vi.fn()
    .mockResolvedValueOnce(quote(refreshed))
    .mockImplementationOnce(() => new Promise<Response>((resolve) => {
      resolveQuote = resolve;
    }));
  vi.stubGlobal('fetch', fetch);
  const props = { isOpen: true, onClose: vi.fn(), onSuccess: vi.fn(), onRefreshBooking: vi.fn().mockResolvedValue(undefined) };
  const { rerender } = render(<CancellationModal {...props} booking={booking} />);
  chooseReason();

  await waitFor(() => expect(props.onRefreshBooking).toHaveBeenCalledTimes(1));

  expect(submit()).toBeDisabled();

  fireEvent.submit(submit().closest('form')!);

  expect(fetch).toHaveBeenCalledTimes(1);

  rerender(<CancellationModal {...props} booking={refreshed} />);

  expect(submit()).toBeDisabled();

  await act(async () => {
    resolveQuote(quote(refreshed));
  });

  expect(screen.getByText(/January 8, 2031/)).toBeVisible();
  expect(submit()).toBeEnabled();
});

it('ignores a late quote from a superseded display', async () => {
  let resolveOldQuote!: (response: Response) => void;
  const fetch = vi.fn()
    .mockImplementationOnce(() => new Promise<Response>((resolve) => {
      resolveOldQuote = resolve;
    }))
    .mockResolvedValueOnce(quote(refreshed));
  vi.stubGlobal('fetch', fetch);
  const props = { isOpen: true, onClose: vi.fn(), onSuccess: vi.fn(), onRefreshBooking: vi.fn() };
  const { rerender } = render(<CancellationModal {...props} booking={booking} />);
  chooseReason();
  rerender(<CancellationModal {...props} booking={refreshed} />);

  await waitFor(() => expect(submit()).toBeEnabled());
  await act(async () => {
    resolveOldQuote(quote(booking));
  });

  expect(props.onRefreshBooking).not.toHaveBeenCalled();
  expect(submit()).toBeEnabled();
});

it('reuses the reviewed request key after a lost response and refreshes on a stale conflict', async () => {
  let finishRefresh!: () => void;
  const onRefreshBooking = vi.fn(() => new Promise<void>((resolve) => {
    finishRefresh = resolve;
  }));
  const fetch = vi.fn()
    .mockResolvedValueOnce(quote(booking))
    .mockRejectedValueOnce(new Error('Response lost'))
    .mockResolvedValueOnce(Response.json({ data: { code: 'stale_revision' } }, { status: 409 }))
    .mockImplementation(async () => quote(refreshed));
  vi.stubGlobal('fetch', fetch);
  const props = { isOpen: true, onClose: vi.fn(), onSuccess: vi.fn(), onRefreshBooking };
  const { rerender } = render(<CancellationModal {...props} booking={booking} />);
  chooseReason();

  await waitFor(() => expect(submit()).toBeEnabled());
  fireEvent.click(submit());
  await screen.findByText('Response lost');
  await waitFor(() => expect(submit()).toBeEnabled());
  fireEvent.click(submit());
  await waitFor(() => expect(onRefreshBooking).toHaveBeenCalledTimes(1));
  const [first, retry] = fetch.mock.calls.slice(1, 3);

  expect(first).toEqual(retry);
  expect(first?.[1].headers['Idempotency-Key']).toBeTruthy();
  expect(JSON.parse(first?.[1].body)).toMatchObject({ expected_revision: booking.updatedAt.toISOString() });
  expect(await screen.findByRole('button', { name: 'Cancelling...' })).toBeDisabled();

  await act(async () => {
    rerender(<CancellationModal {...props} booking={refreshed} />);
    finishRefresh();
  });
  await waitFor(() => expect(submit()).toBeEnabled());

  expect(props.onSuccess).not.toHaveBeenCalled();
});
