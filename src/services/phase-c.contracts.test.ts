import { describe, expect, it } from 'vitest';

import { bookingSearchSchema, CORE_ACTIVE_STATUS_IN } from '@/libs/validation/booking-search';
import { fingerprintCancelRequest } from '@/services/appointments';
import {
  ACTIVE_CANCELLABLE_STATUSES,
  CANONICAL_CORE_SEARCH_DOC,
} from '@/types/appointment';

describe('Phase C appointment contracts', () => {
  it('documents active cancellable statuses including pending and confirmed', () => {
    expect(ACTIVE_CANCELLABLE_STATUSES).toContain('pending');
    expect(ACTIVE_CANCELLABLE_STATUSES).toContain('confirmed');
    expect(CORE_ACTIVE_STATUS_IN).toBe('pending,confirmed,upcoming');
    expect(CANONICAL_CORE_SEARCH_DOC).toContain('date_from=');
  });

  it('requires customer_id when require_customer_id is set', () => {
    const missing = bookingSearchSchema.safeParse({
      organization_id: 1,
      require_customer_id: true,
    });

    expect(missing.success).toBe(false);

    const ok = bookingSearchSchema.safeParse({
      organization_id: 1,
      customer_id: 7,
      require_customer_id: true,
      status_in: CORE_ACTIVE_STATUS_IN,
      date_from: new Date().toISOString(),
      sort_by: 'starts_at',
      sort_order: 'asc',
    });

    expect(ok.success).toBe(true);
  });

  it('defaults sort_order to asc for deterministic Core listing', () => {
    const parsed = bookingSearchSchema.parse({
      organization_id: 1,
      customer_id: 7,
    });

    expect(parsed.sort_order).toBe('asc');
    expect(parsed.sort_by).toBe('starts_at');
  });

  it('fingerprints cancel and reschedule requests stably', () => {
    const cancelBase = {
      organizationId: 1,
      customerId: 7,
      bookingCode: '12345',
      cancellationType: 'cancelled',
      reason: null,
      notes: null,
      expectedRevision: 'rev-1',
    };
    const a = fingerprintCancelRequest(cancelBase);
    const b = fingerprintCancelRequest(cancelBase);
    const c = fingerprintCancelRequest({ ...cancelBase, reason: 'changed' });

    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });
});
