import { describe, expect, it, vi } from 'vitest';

import { authoringSchema, publicationDocument } from './organizationEntityPublication';

vi.mock('@/libs/DB', () => ({ db: {} }));
vi.mock('@/services/organizationServices', () => ({ getOrganizationServices: vi.fn() }));
vi.mock('@/services/organizationStaff', () => ({ getOrganizationStaff: vi.fn() }));
vi.mock('@/services/serviceImages', () => ({ reconcileOptionImages: vi.fn() }));

const base = { schema_version: 1, entities: {}, service_overrides: {} } as const;

describe('publicationDocument retired service_assistance (ADR-012 D03)', () => {
  it('accepts the three published keys in schema versions 1 and 2', () => {
    expect(publicationDocument.parse(base)).toEqual(base);
    expect(publicationDocument.parse({ ...base, schema_version: 2 })).toEqual({ ...base, schema_version: 2 });
  });

  it.each([
    ['a formerly valid mandate map', { 7: { human_control: 'conversation' }, 9: { human_control: 'action' } }],
    ['an empty map', {}],
    ['a malformed value', [{ human_control: 'action' }]],
  ])('rejects new publication of %s', (_name, service_assistance) => {
    expect(publicationDocument.safeParse({ ...base, service_assistance }).success).toBe(false);
    expect(publicationDocument.safeParse({ ...base, schema_version: 2, service_assistance }).success).toBe(false);
  });

  it('still rejects an unrelated unknown key', () => {
    expect(publicationDocument.safeParse({ ...base, human_controls: {} }).success).toBe(false);
  });
});

describe('authoringSchema value objects', () => {
  const view = (values: unknown[]) => ({
    definitions: [{ name: 'room', type: 'enum', origin: 'business', values }],
    limits: { custom_fields: 10, enum_values: 10, enum_value_bytes: 80, description_bytes: 300 },
  });

  it('strips an unknown committed key rather than carrying it (booking enhancement deferred)', () => {
    expect(authoringSchema.parse(view([{ value: 'Sea view', committed: true }])).definitions[0]?.values).toEqual([{ value: 'Sea view' }]);
  });
});
