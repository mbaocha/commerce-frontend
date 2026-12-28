import { describe, expect, it, vi } from 'vitest';

import { db } from '@/libs/DB';

import { authoringSchema, expectedSchemaVersion, publicationDocument, validatePublication } from './organizationEntityPublication';

vi.mock('@/libs/DB', () => ({ db: {}, connection: {} }));
const { enabled, policy } = vi.hoisted(() => ({ enabled: vi.fn(), policy: vi.fn() }));
vi.mock('@/services/attachmentGate', () => ({ attachmentsEnabled: enabled, attachmentPolicy: policy }));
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

// ADR-012 5C.4: what a business may publish as a document requirement.
describe('document requirements', () => {
  const field = { type: 'document', formats: ['pdf'], retention_class: 'short', category: 'referral' };
  const document = (change: object = {}) => publicationDocument.parse({ ...base, schema_version: 3, entities: { referral: { ...field, ...change } } });

  it('accepts schema version 3', () => {
    expect(document().schema_version).toBe(3);
  });

  it.each([
    ['files are off for the business', false, {}, 'need customer file uploads'],
    ['the retention class is not configured', true, { retention_class: 'forever' }, 'available retention period'],
    ['the category is unknown', true, { category: 'passport' }, 'available document category'],
  ])('is refused when %s', async (_, on, change, message) => {
    enabled.mockResolvedValue(on);
    policy.mockReturnValue({ classes: { short: { seconds: 60, label: '1 minute' } }, categories: ['referral'] });

    await expect(validatePublication(1, null, document(change), 3)).rejects.toThrow(message);
  });
});

// ADR-012 Phase 6 6H: publication version 4 carries the channel restriction flag.
describe('channel restriction flag', () => {
  const entities = { detail: { type: 'text', channel_restricted: true } };

  it('accepts schema version 4 and keeps the flag', () => {
    expect(publicationDocument.parse({ ...base, schema_version: 4, entities })).toEqual({ ...base, schema_version: 4, entities });
    expect(expectedSchemaVersion.parse(4)).toBe(4);
  });

  it('keeps the flag in the authoring view', () => {
    const view = authoringSchema.parse({
      definitions: [{ name: 'detail', type: 'text', origin: 'business', channel_restricted: true }],
      limits: { custom_fields: 10, enum_values: 10, enum_value_bytes: 80, description_bytes: 300 },
    });

    expect(view.definitions[0]?.channel_restricted).toBe(true);
  });

  it.each([undefined, 2, 3] as const)('refuses a writer expecting version %s over a published version 4', async (expected) => {
    Object.assign(db, { transaction: vi.fn().mockResolvedValue({ state: { entity_configuration: { schema_version: 4 } }, catalogue: {} }) });

    await expect(validatePublication(1, 'current', publicationDocument.parse(base), expected)).rejects.toThrow('compatible publisher');
  });

  it('lets a version 4 writer past the compatibility check', async () => {
    Object.assign(db, { transaction: vi.fn().mockResolvedValue({ state: { entity_configuration: { schema_version: 4 } }, catalogue: {} }) });

    // No serving validator is configured here, so reaching it is the evidence that the check passed.
    await expect(validatePublication(1, 'current', publicationDocument.parse(base), 4)).rejects.toThrow('validator is currently unavailable');
  });
});

// Questionnaire batching: publication version 5 carries the question group number.
describe('question groups', () => {
  const entities = { detail: { type: 'text', question_batch: 1 } };

  it('accepts schema version 5 and keeps the group', () => {
    expect(publicationDocument.parse({ ...base, schema_version: 5, entities })).toEqual({ ...base, schema_version: 5, entities });
    expect(expectedSchemaVersion.parse(5)).toBe(5);

    const view = authoringSchema.parse({
      definitions: [{ name: 'detail', type: 'text', origin: 'business', question_batch: 1 }],
      limits: { custom_fields: 10, enum_values: 10, enum_value_bytes: 80, description_bytes: 300 },
    });

    expect(view.definitions[0]?.question_batch).toBe(1);
  });

  it.each([undefined, 2, 3, 4] as const)('refuses a writer expecting version %s over a published version 5', async (expected) => {
    Object.assign(db, { transaction: vi.fn().mockResolvedValue({ state: { entity_configuration: { schema_version: 5 } }, catalogue: {} }) });

    await expect(validatePublication(1, 'current', publicationDocument.parse(base), expected)).rejects.toThrow('compatible publisher');
  });
});
