import { beforeEach, describe, expect, it, vi } from 'vitest';

import { GET } from '@/app/api/internal/organizations/[organizationId]/services/route';
import { db } from '@/libs/DB';
import { getOrganizationServices } from '@/services/organizationServices';

vi.mock('@/libs/internalAuth', () => ({ assertInternalServiceAuth: () => null }));
vi.mock('@/libs/DB', () => ({ db: { select: vi.fn() } }));

function fixture(config: unknown, country: string | null = 'GB', isActive = true, missing = false) {
  const items = [{ id: 41, name: 'Consultation', isActive, config }];
  vi.mocked(db.select).mockImplementation(((fields?: Record<string, unknown>) => ({
    from: () => ({
      where: () => fields?.businessCategoryId
        ? { limit: () => missing ? [] : [{ businessCategoryId: 1, country }] }
        : fields?.maxUpdatedAt ? [{ maxUpdatedAt: null }] : items,
    }),
  })) as unknown as typeof db.select);
}

describe('scheduled catalogue display', () => {
  beforeEach(() => vi.clearAllMocks());

  it('supplies the fee on the internal route without changing the publication snapshot', async () => {
    fixture({ price: '25.00', durationMinutes: 30, reservationFee: 0 });
    const publication = await getOrganizationServices(1, { includeRetired: true });

    expect(publication).toEqual({
      business_category_id: 1,
      retired_service_ids: [],
      services: [{ id: 41, name: 'Consultation', duration: 30, price: '25.00', description: null, category: null, is_active: true }],
    });

    const result = await GET(new Request('http://localhost/api/internal/organizations/1/services?include_retired=true'), { params: Promise.resolve({ organizationId: '1' }) });

    expect(result.status).toBe(200);
    expect((await result.json()).data.services).toEqual([{
      ...publication.services[0],
      appointment_terms: { price: 25, currency: 'GBP', reservationFee: 0 },
    }]);
  });

  it.each([
    [{ price: 0 }, 'US', 0, 'USD', 0],
    [{ price: 10.126, deposit: '3.145', currencyCode: 'eur' }, 'US', 10.13, 'EUR', 3.15],
    [{ price: '85', reservation_fee: '5', completionOperation: 'appointment' }, 'NG', 85, 'NGN', 5],
  ] as const)('matches scheduled amounts and currency for %j', async (config, country, price, currency, reservationFee) => {
    fixture(config, country);
    const { services } = await getOrganizationServices(1, { includeAppointmentTerms: true });

    expect(services[0]?.appointment_terms).toEqual({ price, currency, reservationFee });
  });

  it.each([
    {},
    { price: -1 },
    { price: 'invalid' },
    { price: 'Infinity' },
    { price: 20, reservationFee: 'unknown' },
    { price: 20, deposit: 25 },
    { price: 25, currency: 'zzz' },
    { price: 25, currency: 'JPY', deposit: 1 },
    { price: 20, completionOperation: 'information' },
    { price: 20, completionOperation: null },
    { price: 20, completionOperation: 'unknown' },
  ])('withholds unsupported terms for %j', async (config) => {
    fixture(config);
    const { services } = await getOrganizationServices(1, { includeAppointmentTerms: true });

    expect(services[0]).not.toHaveProperty('appointment_terms');
  });

  it('skips inactive rows and missing organizations', async () => {
    fixture({ price: 20 }, 'GB', false);
    const options = { includeAppointmentTerms: true };

    expect((await getOrganizationServices(1, options)).services[0]).not.toHaveProperty('appointment_terms');
    expect(await getOrganizationServices(1, { ...options, includeRetired: true }))
      .toMatchObject({ services: [], retired_service_ids: [41] });

    fixture({ price: 20 }, 'GB', true, true);

    expect((await getOrganizationServices(1, options)).services[0]).not.toHaveProperty('appointment_terms');
  });
});
