import { describe, expect, it, vi } from 'vitest';

import { authoringSchema, publicationDocument } from './organizationEntityPublication';

vi.mock('@/libs/DB', () => ({ db: {} }));
vi.mock('@/services/organizationServices', () => ({ getOrganizationServices: vi.fn() }));
vi.mock('@/services/organizationStaff', () => ({ getOrganizationStaff: vi.fn() }));
vi.mock('@/services/serviceImages', () => ({ reconcileOptionImages: vi.fn() }));

const base = { schema_version: 1, entities: {}, service_overrides: {} } as const;

describe('publicationDocument service_assistance (ADR-011 O-2)', () => {
  it('accepts an absent map and valid mandates in schema versions 1 and 2', () => {
    expect(publicationDocument.parse(base)).toEqual(base);

    const mandates = { 7: { human_control: 'conversation' }, 9: { human_control: 'action' } };

    expect(publicationDocument.parse({ ...base, service_assistance: mandates })).toEqual({ ...base, service_assistance: mandates });
    expect(publicationDocument.parse({ ...base, schema_version: 2, service_assistance: mandates }).service_assistance).toEqual(mandates);
  });

  it.each([
    ['an unknown control', { 7: { human_control: 'human' } }],
    ['an extra key', { 7: { human_control: 'action', note: 'x' } }],
    ['a missing control', { 7: {} }],
    ['a non-decimal id', { abc: { human_control: 'action' } }],
    ['a zero-prefixed id', { '07': { human_control: 'action' } }],
    ['a non-object map', [{ human_control: 'action' }]],
  ])('rejects %s', (_name, service_assistance) => {
    expect(publicationDocument.safeParse({ ...base, service_assistance }).success).toBe(false);
  });
});

describe('authoringSchema committed marker (ADR-011 O-3)', () => {
  const view = (values: unknown[]) => ({
    definitions: [{ name: 'room', type: 'enum', origin: 'business', values }],
    limits: { custom_fields: 10, enum_values: 10, enum_value_bytes: 80, description_bytes: 300 },
  });

  it('keeps a true marker and leaves unmarked values unchanged', () => {
    const values = [{ value: 'Sea view', committed: true }, { value: 'Any room' }];

    expect(authoringSchema.parse(view(values)).definitions[0]?.values).toEqual(values);
  });

  it.each([false, 'true', null])('rejects committed=%s (true-only)', (committed) => {
    expect(authoringSchema.safeParse(view([{ value: 'Sea view', committed }])).success).toBe(false);
  });
});
