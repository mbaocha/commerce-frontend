import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { RefundModal, type RefundModalProps } from './RefundModal';

vi.mock('@/app/actions/dashboard', () => ({
  getBookingPayments: vi.fn().mockRejectedValue(new Error('Payment data unavailable')),
}));

const payments = [{ id: 8, amount: 100, currency: 'USD', paymentMethod: 'cash' }];
const initialRefundMethods = [{ refundMethod: 'cash', label: 'Cash' }] as const;

function props(): RefundModalProps {
  return {
    isOpen: true,
    bookingId: 42,
    bookingType: 'service',
    organizationId: 7,
    cancellationId: 2,
    payments,
    initialRefundMethods: [...initialRefundMethods],
    onClose: vi.fn(),
    onSuccess: vi.fn(),
  };
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('retries the saved submission across a remount and uses a new key for another equal refund', async () => {
  const submit = vi.fn()
    .mockRejectedValueOnce(new Error('Lost response'))
    .mockResolvedValueOnce(Response.json({ success: true, data: { refund: { operation_id: 8, status: 'processed' } } }))
    .mockResolvedValueOnce(Response.json({ success: true, data: { refund: { operation_id: 9, status: 'processed' } } }));
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => init.method === 'POST'
    ? submit(url, init)
    : Promise.resolve(Response.json({ success: true, data: { can_refund: true, max_refundable: 100 } })));
  const input = props();

  const { unmount } = render(<RefundModal {...input} />);
  fireEvent.change(screen.getByLabelText('Refund Amount'), { target: { value: '25.00' } });
  fireEvent.click(screen.getByRole('button', { name: 'Issue Refund' }));
  await screen.findByText('Failed to process refund. Please try again.');
  unmount();

  const retry = render(<RefundModal {...input} payments={[]} />);
  await screen.findByText('No payments found');
  expect((screen.getByLabelText('Refund Amount') as HTMLInputElement).value).toBe('');
  await screen.findByText('Retry the saved refund for USD 25.00.');
  fireEvent.click(screen.getByRole('button', { name: 'Retry Refund' }));
  await waitFor(() => expect(input.onSuccess).toHaveBeenCalledTimes(1));
  expect(submit.mock.calls[0]).toEqual(submit.mock.calls[1]);
  retry.unmount();
  render(<RefundModal {...input} />);

  fireEvent.change(screen.getByLabelText('Refund Amount'), { target: { value: '25.00' } });
  fireEvent.click(screen.getByRole('button', { name: 'Issue Refund' }));
  await waitFor(() => expect(input.onSuccess).toHaveBeenCalledTimes(2));
  expect(submit.mock.calls[2]?.[1].body).toEqual(submit.mock.calls[0]?.[1].body);
  expect(submit.mock.calls[2]?.[1].headers['Idempotency-Key']).not.toBe(submit.mock.calls[0]?.[1].headers['Idempotency-Key']);
});

it('displays the quote hold and disables submission', async () => {
  const reason = 'Refund balance is on hold because the payment or refund history requires reconciliation.';
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    success: true, data: { can_refund: false, reason, max_refundable: 0 },
  })));
  render(<RefundModal {...props()} />);
  fireEvent.change(screen.getByLabelText('Refund Amount'), { target: { value: '25.00' } });
  await screen.findByText(reason);
  expect((screen.getByRole('button', { name: 'Issue Refund' }) as HTMLButtonElement).disabled).toBe(true);
});
