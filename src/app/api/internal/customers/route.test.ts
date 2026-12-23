import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { POST } from '@/app/api/internal/customers/route';
import { db } from '@/libs/DB';
import { resetInternalAuthForTests, setInternalAuthSecretForTests } from '@/libs/internalAuth';
import { upsertCustomer } from '@/services/customers';

vi.mock('@/libs/DB', () => ({ db: { insert: vi.fn() } }));
vi.mock('@/services/customers', async original => ({
  ...await original<typeof import('@/services/customers')>(),
  upsertCustomer: vi.fn(),
}));

const phone = '+12025550120';
const email = 'Owner@example.com';
const base = { organization_id: 10, name: 'Alex McKay' };
const valid = { ...base, phone };

function post(body: unknown, key = 'test-key') {
  return POST(new Request('http://localhost/api/internal/customers', {
    method: 'POST',
    headers: { 'x-internal-service-key': key },
    body: JSON.stringify(body),
  }));
}

describe('internal create-only customer admission', () => {
  const returning = vi.fn();
  const onConflictDoNothing = vi.fn(() => ({ returning }));
  const values = vi.fn(() => ({ onConflictDoNothing }));

  beforeEach(() => {
    vi.clearAllMocks();
    setInternalAuthSecretForTests('test-key');
    vi.mocked(db.insert).mockReturnValue({ values } as never);
  });

  afterEach(() => resetInternalAuthForTests());

  it('requires the existing service authority for either mode', async () => {
    for (const payload of [valid, { create_only: valid }]) {
      expect((await post(payload, 'wrong')).status).toBe(401);
    }

    expect(db.insert).not.toHaveBeenCalled();
    expect(upsertCustomer).not.toHaveBeenCalled();
  });

  it('retains ordinary registration', async () => {
    vi.mocked(upsertCustomer).mockResolvedValueOnce({ customer: { id: 7 } } as never);

    expect((await post(valid)).status).toBe(201);
    expect(upsertCustomer).toHaveBeenCalledWith({ organizationId: 10, name: base.name, phone });
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('never falls through to upsert on malformed or mixed input', async () => {
    for (const body of [
      { ...valid, create_only: null },
      { ...valid, create_only: valid },
      ...[null, false, {}, base, { ...base, contactless: false }, { ...valid, contactless: true }, { ...base, email, contactless: true }, { ...valid, email }, { ...valid, phone: '123' }, { ...base, email: 'invalid' }, { ...valid, name: 'gUEst' }, { ...valid, name: 'Unknown' }, { ...valid, name: ' Alex' }, { ...valid, customer_id: 2 }, { ...valid, organization_id: '10' }, { ...valid, organization_id: -2 }].map(create_only => ({ create_only })),
    ]) {
      expect((await post(body)).status).toBe(422);
    }

    expect(db.insert).not.toHaveBeenCalled();
    expect(upsertCustomer).not.toHaveBeenCalled();
  });

  it.each([{ phone }, { email }])('inserts canonical contact and exact name once', async (contact) => {
    const customer = {
      organizationId: 10,
      name: base.name,
      ...('email' in contact ? { email: email.toLowerCase() } : contact),
    };
    returning.mockResolvedValueOnce([{ ...customer, id: 27 }]);
    const response = await post({ create_only: { ...base, ...contact } });

    expect(response.status).toBe(201);
    expect((await response.json()).data.customer).toEqual({ ...customer, id: 27 });
    expect(values).toHaveBeenCalledWith(customer);
    expect(onConflictDoNothing).toHaveBeenCalledTimes(1);
    expect(upsertCustomer).not.toHaveBeenCalled();
  });

  it('does not disclose an existing customer or retry uncertain insertions', async () => {
    returning.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error(phone));
    for (const status of [409, 500]) {
      const response = await post({ create_only: valid });

      expect(response.status).toBe(status);
      expect(await response.text()).not.toContain(phone);
    }

    expect(db.insert).toHaveBeenCalledTimes(2);
    expect(upsertCustomer).not.toHaveBeenCalled();
  });
});
