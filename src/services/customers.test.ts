import { beforeEach, describe, expect, it, vi } from 'vitest';

import { db } from '@/libs/DB';
import { customersSchema } from '@/models/Schema';
import { updateCustomerName } from '@/services/customers';

vi.mock('@/libs/DB', () => ({
  db: {
    select: vi.fn(),
    update: vi.fn(),
    insert: vi.fn(),
  },
  connection: {},
}));

type CustomerRow = {
  id: number;
  organizationId: number;
  name: string;
  email: string | null;
  phone: string | null;
  dob: string | null;
  meta: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
};

function makeCustomer(overrides: Partial<CustomerRow> = {}): CustomerRow {
  return {
    id: 2,
    organizationId: 1,
    name: 'Unknown',
    email: null,
    phone: null,
    dob: null,
    meta: {},
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

function mockSelect(rows: CustomerRow[]) {
  const limit = vi.fn().mockResolvedValue(rows);
  const where = vi.fn().mockReturnValue({ limit });
  const from = vi.fn().mockReturnValue({ where });
  vi.mocked(db.select).mockReturnValue({ from } as never);
  return { from, where, limit };
}

function mockUpdate(rows: CustomerRow[]) {
  const returning = vi.fn().mockResolvedValue(rows);
  const where = vi.fn().mockReturnValue({ returning });
  const set = vi.fn().mockReturnValue({ where });
  vi.mocked(db.update).mockReturnValue({ set } as never);
  return { set, where, returning };
}

describe('updateCustomerName', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('updates the intended organization-scoped record and returns the persisted row', async () => {
    const existing = makeCustomer({ name: 'Unknown' });
    const persisted = makeCustomer({
      name: 'Godswill Mbaocha',
      updatedAt: new Date('2026-08-14T12:00:00.000Z'),
    });
    mockSelect([existing]);
    const update = mockUpdate([persisted]);

    const result = await updateCustomerName({
      organizationId: 1,
      customerId: 2,
      name: '  Godswill   Mbaocha  ',
    });

    expect(db.select).toHaveBeenCalledTimes(1);
    expect(db.update).toHaveBeenCalledWith(customersSchema);
    expect(update.set).toHaveBeenCalledWith({
      name: 'Godswill Mbaocha',
      updatedAt: expect.any(Date),
    });
    expect(Object.keys(update.set.mock.calls[0]![0] as object).sort()).toEqual(['name', 'updatedAt']);
    expect(db.insert).not.toHaveBeenCalled();
    expect(result).toEqual(persisted);
    expect(result?.name).toBe('Godswill Mbaocha');
  });

  it('is idempotent when the normalized name is already stored', async () => {
    const existing = makeCustomer({ name: 'Godswill Mbaocha' });
    mockSelect([existing]);

    const first = await updateCustomerName({
      organizationId: 1,
      customerId: 2,
      name: 'Godswill Mbaocha',
    });
    const second = await updateCustomerName({
      organizationId: 1,
      customerId: 2,
      name: '  Godswill   Mbaocha  ',
    });

    expect(first).toEqual(existing);
    expect(second).toEqual(existing);
    expect(db.update).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('returns null for a cross-organization id and does not write', async () => {
    mockSelect([]);

    const result = await updateCustomerName({
      organizationId: 1,
      customerId: 2,
      name: 'Godswill Mbaocha',
    });

    expect(result).toBeNull();
    expect(db.update).not.toHaveBeenCalled();
    expect(db.insert).not.toHaveBeenCalled();
  });

  it('does not create an unknown customer', async () => {
    mockSelect([]);

    const result = await updateCustomerName({
      organizationId: 1,
      customerId: 999,
      name: 'Godswill Mbaocha',
    });

    expect(result).toBeNull();
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
  });

  it('leaves phone, email and unrelated properties unchanged', async () => {
    const existing = makeCustomer({
      name: 'Unknown',
      phone: '+15555550100',
      email: 'keep@example.com',
      dob: '1990-01-01',
      meta: { address: '12 High St' },
    });
    const persisted = {
      ...existing,
      name: 'Godswill Mbaocha',
      updatedAt: new Date('2026-08-14T12:00:00.000Z'),
    };
    mockSelect([existing]);
    const update = mockUpdate([persisted]);

    const result = await updateCustomerName({
      organizationId: 1,
      customerId: 2,
      name: 'Godswill Mbaocha',
    });

    expect(update.set).toHaveBeenCalledWith({
      name: 'Godswill Mbaocha',
      updatedAt: expect.any(Date),
    });
    expect(result).toEqual(persisted);
    expect(result?.phone).toBe('+15555550100');
    expect(result?.email).toBe('keep@example.com');
    expect(result?.dob).toBe('1990-01-01');
    expect(result?.meta).toEqual({ address: '12 High St' });
  });
});
