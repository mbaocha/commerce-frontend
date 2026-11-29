import { beforeEach, describe, expect, it, vi } from 'vitest';

import { GET, PATCH } from '@/app/api/internal/bookings/[bookingCode]/route';
import { GET as getQuote } from '@/app/api/internal/bookings/[bookingCode]/cancellation-quote/route';
import { POST as postCancel } from '@/app/api/internal/bookings/[bookingCode]/cancel/route';
import {
  INTERNAL_SERVICE_KEY_HEADER,
  setInternalAuthSecretForTests,
} from '@/libs/internalAuth';
import { getCanonicalAppointment } from '@/services/appointments';
import {
  cancelAppointmentByCode,
  getCanonicalCancellationQuote,
} from '@/services/cancelAppointment';
import { rescheduleBooking } from '@/services/rescheduleBooking';

vi.mock('@/services/appointments', () => ({
  getCanonicalAppointment: vi.fn(),
}));

vi.mock('@/services/cancelAppointment', () => ({
  cancelAppointmentByCode: vi.fn(),
  getCanonicalCancellationQuote: vi.fn(),
}));

vi.mock('@/services/rescheduleBooking', () => ({
  rescheduleBooking: vi.fn(),
}));

vi.mock('@/utils/whatsapp-formatting', () => ({
  formatBookingSummaryFull: vi.fn(() => 'full'),
  formatBookingSummaryShort: vi.fn(() => 'short'),
  getOrganizationTimezone: vi.fn(async () => 'UTC'),
}));

const appointment = {
  appointment_id: 42,
  booking_code: '12345',
  organization_id: 1,
  customer_id: 7,
  booking_type: 'service',
  status: 'pending',
  starts_at: '2026-09-01T10:00:00.000Z',
  ends_at: '2026-09-01T11:00:00.000Z',
  timezone: 'UTC',
  item: { id: 9, name: 'Cut', canonical_key: 'service' },
  provider_revision: '2026-08-01T00:00:00.000Z',
};

function ctx(bookingCode: string) {
  return { params: Promise.resolve({ bookingCode }) };
}

describe('Core booking routes Phase C', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setInternalAuthSecretForTests('phase-c-secret');
  });

  it('rejects unauthenticated lookup', async () => {
    const res = await GET(
      new Request('http://localhost/api/internal/bookings/12345?organization_id=1&customer_id=7'),
      ctx('12345'),
    );
    expect(res.status).toBe(401);
  });

  it('treats numeric bookingCode as a public code (not DB id dispatch)', async () => {
    const financials = {
      paid_amount: '5.00',
      balance_due: '29.00',
      currency: 'GBP',
      payment_required_before_confirmation: true,
      reservation_fee: 5,
    };
    vi.mocked(getCanonicalAppointment).mockResolvedValue({ ...appointment, ...financials });

    const res = await GET(
      new Request('http://localhost/api/internal/bookings/12345?organization_id=1&customer_id=7', {
        headers: { [INTERNAL_SERVICE_KEY_HEADER]: 'phase-c-secret' },
      }),
      ctx('12345'),
    );
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.data.appointment.booking_code).toBe('12345');
    expect(json.data.appointment.appointment_id).toBe(42);
    expect(json.data.appointment).toMatchObject(financials);
    expect(getCanonicalAppointment).toHaveBeenCalledWith({
      organizationId: 1,
      customerId: 7,
      bookingCode: '12345',
    });
  });

  it('requires customer_id for lookup (ownership)', async () => {
    const res = await GET(
      new Request('http://localhost/api/internal/bookings/ABC?organization_id=1', {
        headers: { [INTERNAL_SERVICE_KEY_HEADER]: 'phase-c-secret' },
      }),
      ctx('ABC'),
    );
    expect(res.status).toBe(422);
    expect(getCanonicalAppointment).not.toHaveBeenCalled();
  });

  it('returns unified quote without refund promise', async () => {
    vi.mocked(getCanonicalCancellationQuote).mockResolvedValue({
      ok: true,
      quote: {
        ...appointment,
        eligible: true,
        reason_code: 'eligible',
        policy_summary: {
          can_cancel: true,
          refund_policy_type: 'free',
          refund_policy_percent: 100,
          message: 'Policy only',
          automatic_refund: false,
        },
        expires_at: '2026-08-27T12:00:00.000Z',
        financial_evidence: {
          paid_amount: 50,
          currency: 'USD',
          automatic_refund_available: false,
          note: 'informational',
        },
      },
    } as never);

    const res = await getQuote(
      new Request(
        'http://localhost/api/internal/bookings/12345/cancellation-quote?organization_id=1&customer_id=7',
        { headers: { [INTERNAL_SERVICE_KEY_HEADER]: 'phase-c-secret' } },
      ),
      ctx('12345'),
    );
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.data.quote.policy_summary.automatic_refund).toBe(false);
    expect(json.data.quote.financial_evidence.automatic_refund_available).toBe(false);
  });

  it('requires Idempotency-Key on cancel', async () => {
    const res = await postCancel(
      new Request('http://localhost/api/internal/bookings/12345/cancel', {
        method: 'POST',
        headers: {
          [INTERNAL_SERVICE_KEY_HEADER]: 'phase-c-secret',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          organization_id: 1,
          customer_id: 7,
          cancellation_type: 'cancelled',
        }),
      }),
      ctx('12345'),
    );
    expect(res.status).toBe(422);
    expect(cancelAppointmentByCode).not.toHaveBeenCalled();
  });

  it('replays cancel success via service result', async () => {
    vi.mocked(cancelAppointmentByCode).mockResolvedValue({
      ok: true,
      status: 200,
      replayed: true,
      data: {
        appointment_id: 42,
        booking_code: '12345',
        organization_id: 1,
        customer_id: 7,
        status: 'cancelled',
        cancellation_id: 9,
        cancellation_type: 'cancelled',
        cancelled_at: '2026-08-27T10:00:00.000Z',
        provider_revision: '2026-08-27T10:00:00.000Z',
        side_effects: {
          refund_executed: false,
          notification_dispatched: false,
          audit_recorded: false,
        },
      },
    });

    const res = await postCancel(
      new Request('http://localhost/api/internal/bookings/12345/cancel', {
        method: 'POST',
        headers: {
          [INTERNAL_SERVICE_KEY_HEADER]: 'phase-c-secret',
          'Idempotency-Key': 'op-1',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          organization_id: 1,
          customer_id: 7,
          cancellation_type: 'cancelled',
          expected_revision: appointment.provider_revision,
        }),
      }),
      ctx('12345'),
    );
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.data.replayed).toBe(true);
    expect(json.data.cancellation.side_effects.refund_executed).toBe(false);
    expect(json.data.cancellation.side_effects.notification_dispatched).toBe(false);
  });

  it('requires customer_id on PATCH reschedule (ownership gate; still not Core-safe)', async () => {
    const res = await PATCH(
      new Request('http://localhost/api/internal/bookings/ABC?organization_id=1', {
        method: 'PATCH',
        headers: {
          [INTERNAL_SERVICE_KEY_HEADER]: 'phase-c-secret',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ updates: { notes: 'x' } }),
      }),
      ctx('ABC'),
    );
    expect(res.status).toBe(422);
  });

  it('passes the owned service row and server-read revision to legacy PATCH', async () => {
    vi.mocked(getCanonicalAppointment).mockResolvedValue(appointment);
    const message = 'The booking changed or the requested time is no longer available.';
    vi.mocked(rescheduleBooking).mockResolvedValue({ success: false, error: { type: 'conflict', message } });

    const res = await PATCH(
      new Request('http://localhost/api/internal/bookings/12345?organization_id=1&customer_id=7', {
        method: 'PATCH',
        headers: { [INTERNAL_SERVICE_KEY_HEADER]: 'phase-c-secret' },
        body: JSON.stringify({ expected_revision: 'caller-supplied', updates: { notes: 'Move requested' } }),
      }),
      ctx('12345'),
    );

    expect(getCanonicalAppointment).toHaveBeenCalledWith({ organizationId: 1, customerId: 7, bookingCode: '12345' });
    expect(rescheduleBooking).toHaveBeenCalledWith(1, '12345', {
      bookingId: 42, customerId: 7, bookingType: 'service', expectedRevision: appointment.provider_revision,
    }, { notes: 'Move requested' });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ success: false, data: null, message });
  });
});
