import { describe, expect, it } from 'vitest';

import {
  CUSTOMER_NAME_MAX_LENGTH,
  validateCustomerLookup,
  validateCustomerNameUpdate,
  validateCustomerRegistration,
  validateCustomerScopedIds,
} from '@/libs/validation/customer';

describe('validateCustomerNameUpdate', () => {
  it('accepts a valid name and returns the persisted normalization', () => {
    const result = validateCustomerNameUpdate({ name: '  Godswill   Mbaocha  ' });

    expect(result.success).toBe(true);

    if (result.success) {
      expect(result.data).toEqual({ name: 'Godswill Mbaocha' });
    }
  });

  it('accepts valid international and single names', () => {
    expect(validateCustomerNameUpdate({ name: 'José García' }).success).toBe(true);
    expect(validateCustomerNameUpdate({ name: 'François Müller' }).success).toBe(true);
    expect(validateCustomerNameUpdate({ name: '李娜' }).success).toBe(true);
    expect(validateCustomerNameUpdate({ name: 'Godswill' }).success).toBe(true);

    const single = validateCustomerNameUpdate({ name: 'Godswill' });

    expect(single.success).toBe(true);

    if (single.success) {
      expect(single.data.name).toBe('Godswill');
    }
  });

  it('rejects missing, non-string, empty and whitespace names', () => {
    expect(validateCustomerNameUpdate({}).success).toBe(false);
    expect(validateCustomerNameUpdate({ name: 123 }).success).toBe(false);
    expect(validateCustomerNameUpdate({ name: null }).success).toBe(false);
    expect(validateCustomerNameUpdate({ name: '' }).success).toBe(false);
    expect(validateCustomerNameUpdate({ name: '   ' }).success).toBe(false);
    expect(validateCustomerNameUpdate('Godswill Mbaocha').success).toBe(false);
    expect(validateCustomerNameUpdate(['Godswill Mbaocha']).success).toBe(false);
    expect(validateCustomerNameUpdate(null).success).toBe(false);
  });

  it('rejects placeholder names', () => {
    for (const name of ['Guest', 'anonymous', 'Unknown', 'none', 'n/a', 'N/A', '  GUEST  ']) {
      const result = validateCustomerNameUpdate({ name });

      expect(result.success).toBe(false);
    }
  });

  it('rejects names longer than the customer column limit', () => {
    expect(validateCustomerNameUpdate({ name: 'A'.repeat(CUSTOMER_NAME_MAX_LENGTH) }).success).toBe(true);
    expect(validateCustomerNameUpdate({ name: 'A'.repeat(CUSTOMER_NAME_MAX_LENGTH + 1) }).success).toBe(false);
  });

  it('strips extra request properties so they cannot mass-assign customer fields', () => {
    const result = validateCustomerNameUpdate({
      name: 'Godswill Mbaocha',
      phone: '+15555550100',
      email: 'attacker@example.com',
      id: 99,
      organization_id: 9,
      meta: { address: 'injected' },
    });

    expect(result.success).toBe(true);

    if (result.success) {
      expect(result.data).toEqual({ name: 'Godswill Mbaocha' });
      expect(result.data).not.toHaveProperty('phone');
      expect(result.data).not.toHaveProperty('email');
      expect(result.data).not.toHaveProperty('id');
      expect(result.data).not.toHaveProperty('meta');
    }
  });
});

describe('validateCustomerScopedIds', () => {
  it('accepts matching organization and customer ids', () => {
    const result = validateCustomerScopedIds({
      organization_id: '1',
      customer_id: '2',
    });

    expect(result.success).toBe(true);

    if (result.success) {
      expect(result.data).toEqual({ organizationId: 1, customerId: 2 });
    }
  });

  it('rejects malformed organization and customer ids', () => {
    expect(validateCustomerScopedIds({ organization_id: 'abc', customer_id: '2' }).success).toBe(false);
    expect(validateCustomerScopedIds({ organization_id: '1', customer_id: 'abc' }).success).toBe(false);
    expect(validateCustomerScopedIds({ organization_id: '0', customer_id: '2' }).success).toBe(false);
    expect(validateCustomerScopedIds({ organization_id: '1', customer_id: '0' }).success).toBe(false);
    expect(validateCustomerScopedIds({ organization_id: '-1', customer_id: '2' }).success).toBe(false);
    expect(validateCustomerScopedIds({ organization_id: '1', customer_id: '1.5' }).success).toBe(false);
    expect(validateCustomerScopedIds({ organization_id: '', customer_id: '2' }).success).toBe(false);
  });
});

describe('existing channel-based upsert behaviour', () => {
  it('still requires phone or email and does not identify by customer_id', () => {
    expect(validateCustomerRegistration({
      organization_id: 1,
      name: 'Godswill Mbaocha',
    }).success).toBe(false);

    expect(validateCustomerRegistration({
      organization_id: 1,
      name: 'Godswill Mbaocha',
      customer_id: 2,
    }).success).toBe(false);

    expect(validateCustomerRegistration({
      organization_id: 1,
      name: 'Godswill Mbaocha',
      phone: '+15555550100',
    }).success).toBe(true);

    expect(validateCustomerRegistration({
      organization_id: 1,
      name: 'Godswill Mbaocha',
      email: 'person@example.com',
    }).success).toBe(true);
  });

  it('still accepts placeholder names and does not apply the name-update contract', () => {
    const result = validateCustomerRegistration({
      organization_id: 1,
      name: 'Guest',
      phone: '+15555550100',
    });

    expect(result.success).toBe(true);

    if (result.success) {
      expect(result.data.name).toBe('Guest');
      expect(result.data.phone).toBe('+15555550100');
    }
  });

  it('lookup still requires phone or email', () => {
    expect(validateCustomerLookup({ organization_id: 1 }).success).toBe(false);
    expect(validateCustomerLookup({
      organization_id: 1,
      email: 'person@example.com',
    }).success).toBe(true);
  });
});
