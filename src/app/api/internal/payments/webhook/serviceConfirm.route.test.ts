import { beforeEach, describe, expect, it, vi } from 'vitest';

const stripeMocks = vi.hoisted(() => ({
  constructEvent: vi.fn(),
}));

vi.mock('stripe', () => ({
  default: vi.fn().mockImplementation(() => ({
    webhooks: { constructEvent: stripeMocks.constructEvent },
  })),
}));

const dbMocks = vi.hoisted(() => ({
  insert: vi.fn(),
  transaction: vi.fn(),
  select: vi.fn(),
  update: vi.fn(),
}));

vi.mock('@/libs/DB', () => ({
  db: {
    insert: dbMocks.insert,
    transaction: dbMocks.transaction,
    select: dbMocks.select,
    update: dbMocks.update,
  },
}));

import { POST } from '@/app/api/internal/payments/webhook/route';

function makeWebhookRequest(payload: string, signature = 'sig_test') {
  return new Request('http://localhost/api/internal/payments/webhook', {
    method: 'POST',
    headers: { 'stripe-signature': signature },
    body: payload,
  });
}

describe('POST /api/internal/payments/webhook — service booking confirmation', () => {
  const intent = {
    id: 'pi_service_confirm_1',
    amount: 2500,
    amount_received: 2500,
    currency: 'usd',
    status: 'succeeded',
    metadata: {
      booking_id: '60',
      booking_type: 'service',
    },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    stripeMocks.constructEvent.mockReturnValue({
      id: 'evt_service_1',
      type: 'payment_intent.succeeded',
      data: { object: intent },
    });

    dbMocks.insert.mockReturnValue({
      values: vi.fn().mockResolvedValue(undefined),
    });

    dbMocks.select.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: vi.fn().mockResolvedValue([]),
        }),
      }),
    });
  });

  it('confirms a pending service booking on first successful payment webhook', async () => {
    const updateSet = vi.fn().mockReturnValue({
      where: vi.fn().mockResolvedValue([]),
    });
    const trxUpdate = vi.fn().mockReturnValue({ set: updateSet });
    const trxInsert = vi.fn().mockReturnValue({
      values: vi.fn().mockResolvedValue([]),
    });

    dbMocks.transaction.mockImplementation(async (cb) => {
      const trx = {
        execute: vi.fn().mockResolvedValue(undefined),
        select: vi.fn(() => ({
          from: () => ({
            where: () => ({
              for: vi.fn().mockReturnValue({
                limit: vi.fn().mockResolvedValue([{
                  id: 60,
                  organizationId: 1,
                  status: 'pending',
                  bookingType: 'service',
                  totalAmount: '80.00',
                  paidAmount: '0.00',
                  balanceDue: '80.00',
                  meta: {
                    payment_required_before_confirmation: true,
                    confirmation_reservation_fee: 25,
                  },
                }]),
              }),
            }),
          }),
        })),
        update: trxUpdate,
        insert: trxInsert,
      };
      return cb(trx as never);
    });

    const response = await POST(makeWebhookRequest('{}'));
    const json = await response.json();

    expect(response.status).toBe(200);
    expect(json.data).toEqual({ received: true, duplicate: false });
    expect(trxUpdate).toHaveBeenCalled();
    expect(updateSet).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'confirmed' }),
    );
  });

  it('ignores duplicate Stripe webhook events idempotently', async () => {
    dbMocks.insert.mockReturnValue({
      values: vi.fn().mockRejectedValue({ code: '23505' }),
    });

    const response = await POST(makeWebhookRequest('{}'));
    const json = await response.json();

    expect(response.status).toBe(200);
    expect(json.data).toEqual({ received: true, duplicate: true });
    expect(dbMocks.transaction).not.toHaveBeenCalled();
  });

  it('does not confirm service booking on payment failure webhook', async () => {
    stripeMocks.constructEvent.mockReturnValue({
      id: 'evt_service_fail_1',
      type: 'payment_intent.payment_failed',
      data: {
        object: {
          ...intent,
          id: 'pi_service_fail_1',
          last_payment_error: { message: 'Card declined', code: 'card_declined' },
        },
      },
    });

    const updateSet = vi.fn().mockReturnValue({
      where: vi.fn().mockResolvedValue([]),
    });
    dbMocks.select.mockReturnValue({
      from: () => ({
        where: () => ({
          limit: vi.fn().mockResolvedValue([{
            notes: null,
            meta: {},
            bookingType: 'service',
          }]),
        }),
      }),
    });
    dbMocks.update.mockReturnValue({
      set: updateSet,
    });

    const response = await POST(makeWebhookRequest('{}'));
    const json = await response.json();

    expect(response.status).toBe(200);
    expect(json.data.duplicate).toBe(false);
    expect(updateSet).not.toHaveBeenCalledWith(
      expect.objectContaining({ status: 'confirmed' }),
    );
    expect(updateSet).toHaveBeenCalled();
  });
});
