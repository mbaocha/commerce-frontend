import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PATCH } from '@/app/api/internal/organizations/[organizationId]/customers/[customerId]/route';
import { INTERNAL_SERVICE_KEY_HEADER, resetInternalAuthForTests, setInternalAuthSecretForTests } from '@/libs/internalAuth';
import { updateCustomerName } from '@/services/customers';

vi.mock('@/services/customers', () => ({
  updateCustomerName: vi.fn(),
}));

function makeRequest(body: unknown) {
  return new Request('http://localhost/api/internal/organizations/1/customers/2', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', [INTERNAL_SERVICE_KEY_HEADER]: 'customer-update-test-only' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function context(organizationId: string, customerId: string) {
  return {
    params: Promise.resolve({ organizationId, customerId }),
  };
}

describe('PATCH /api/internal/organizations/{organizationId}/customers/{customerId}', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setInternalAuthSecretForTests('customer-update-test-only');
  });

  afterEach(resetInternalAuthForTests);

  it('returns the persisted customer projection for a valid name update', async () => {
    const persisted = {
      id: 2,
      organizationId: 1,
      name: 'Godswill Mbaocha',
      email: null,
      phone: null,
      dob: null,
      meta: {},
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-08-14T12:00:00.000Z'),
    };
    vi.mocked(updateCustomerName).mockResolvedValue(persisted as never);

    const response = await PATCH(
      makeRequest({ name: '  Godswill   Mbaocha  ' }),
      context('1', '2'),
    );
    const json = await response.json();

    expect(response.status).toBe(200);
    expect(json.success).toBe(true);
    expect(json.data.customer).toEqual({
      ...persisted,
      createdAt: persisted.createdAt.toISOString(),
      updatedAt: persisted.updatedAt.toISOString(),
    });
    expect(json.data.customer.name).toBe('Godswill Mbaocha');
    expect(updateCustomerName).toHaveBeenCalledWith({
      organizationId: 1,
      customerId: 2,
      name: 'Godswill Mbaocha',
    });
  });

  it('returns not found when the customer is missing in that organization', async () => {
    vi.mocked(updateCustomerName).mockResolvedValue(null);

    const response = await PATCH(
      makeRequest({ name: 'Godswill Mbaocha' }),
      context('1', '2'),
    );
    const json = await response.json();

    expect(response.status).toBe(404);
    expect(json).toEqual({
      success: false,
      data: null,
      message: 'Customer not found',
    });
    expect(updateCustomerName).toHaveBeenCalledTimes(1);
  });

  it('rejects malformed organization and customer ids before writing', async () => {
    const response = await PATCH(
      makeRequest({ name: 'Godswill Mbaocha' }),
      context('abc', 'xyz'),
    );
    const json = await response.json();

    expect(response.status).toBe(422);
    expect(json.success).toBe(false);
    expect(updateCustomerName).not.toHaveBeenCalled();
  });

  it('rejects missing, non-string, empty, whitespace and placeholder names', async () => {
    const invalidBodies = [
      {},
      { name: 1 },
      { name: '' },
      { name: '   ' },
      { name: 'Guest' },
      { name: 'anonymous' },
    ];

    for (const body of invalidBodies) {
      const response = await PATCH(makeRequest(body), context('1', '2'));

      expect(response.status).toBe(422);
    }

    expect(updateCustomerName).not.toHaveBeenCalled();
  });

  it('does not pass extra request properties into the update', async () => {
    vi.mocked(updateCustomerName).mockResolvedValue({
      id: 2,
      organizationId: 1,
      name: 'Godswill Mbaocha',
      email: 'keep@example.com',
      phone: '+15555550100',
    } as never);

    await PATCH(
      makeRequest({
        name: 'Godswill Mbaocha',
        phone: '+19999999999',
        email: 'attacker@example.com',
        meta: { address: 'injected' },
      }),
      context('1', '2'),
    );

    expect(updateCustomerName).toHaveBeenCalledWith({
      organizationId: 1,
      customerId: 2,
      name: 'Godswill Mbaocha',
    });
  });

  it('rejects invalid JSON', async () => {
    const response = await PATCH(
      makeRequest('{'),
      context('1', '2'),
    );
    const json = await response.json();

    expect(response.status).toBe(400);
    expect(json.message).toBe('Invalid JSON payload');
    expect(updateCustomerName).not.toHaveBeenCalled();
  });
});
